export type TokenKind =
  | "keyword"
  | "ident"
  | "number"
  | "string"
  | "interp_simple"
  | "interp_begin"
  | "interp_mid"
  | "interp_end"
  | "symbol"
  | "eof";

export interface LuauToken {
  kind: TokenKind;
  raw: string;
  numValue?: number;
  bytes?: Uint8Array;
  line: number;
  col: number;
}

const KEYWORDS = new Set([
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "false",
  "for",
  "function",
  "if",
  "in",
  "local",
  "nil",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "true",
  "until",
  "while",
]);

const utf8Encoder = new TextEncoder();

function encodeCodePointUtf8(cp: number): number[] {
  if (cp <= 0x7f) return [cp];
  if (cp <= 0x7ff) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp <= 0xffff) {
    return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  }
  return [
    0xf0 | (cp >> 18),
    0x80 | ((cp >> 12) & 0x3f),
    0x80 | ((cp >> 6) & 0x3f),
    0x80 | (cp & 0x3f),
  ];
}

function parseLuauNumber(raw: string): number {
  const clean = raw.replace(/_/g, "");
  if (/^0[bB]/.test(clean)) {
    return parseInt(clean.slice(2), 2);
  }
  if (/^0[xX]/.test(clean)) {
    // Support hex floats like 0x1.8p+2 as well as standard hex ints
    if (/[pP.]/.test(clean)) {
      const m = clean
        .slice(2)
        .match(/^([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?(?:[pP]([+-]?\d+))?$/);
      if (m) {
        const intPart = m[1] ? parseInt(m[1], 16) : 0;
        const fracStr = m[2] || "";
        let fracPart = 0;
        for (let i = 0; i < fracStr.length; i++) {
          fracPart += parseInt(fracStr[i], 16) / Math.pow(16, i + 1);
        }
        const exp = m[3] ? parseInt(m[3], 10) : 0;
        return (intPart + fracPart) * Math.pow(2, exp);
      }
    }
    // Parse large unsigned 32/64-bit hex accurately as IEEE-754 double
    let val = 0;
    const digits = clean.slice(2);
    for (let i = 0; i < digits.length; i++) {
      val = val * 16 + parseInt(digits[i], 16);
    }
    return val;
  }
  return Number(clean);
}

function decodeEscapes(rawSegment: string, isInterp = false): Uint8Array {
  const bytes: number[] = [];
  let i = 0;
  while (i < rawSegment.length) {
    const ch = rawSegment[i];
    if (ch !== "\\") {
      if (isInterp && ch === "}" && rawSegment[i + 1] === "}") {
        // Double '}}' in Luau interpolated string escapes '}'
        bytes.push(125);
        i += 2;
        continue;
      }
      const utf8 = utf8Encoder.encode(ch);
      for (let k = 0; k < utf8.length; k++) bytes.push(utf8[k]);
      i++;
      continue;
    }

    i++;
    if (i >= rawSegment.length) break;
    const esc = rawSegment[i];
    switch (esc) {
      case "a":
        bytes.push(7);
        i++;
        break;
      case "b":
        bytes.push(8);
        i++;
        break;
      case "f":
        bytes.push(12);
        i++;
        break;
      case "n":
        bytes.push(10);
        i++;
        break;
      case "r":
        bytes.push(13);
        i++;
        break;
      case "t":
        bytes.push(9);
        i++;
        break;
      case "v":
        bytes.push(11);
        i++;
        break;
      case "\\":
        bytes.push(92);
        i++;
        break;
      case '"':
        bytes.push(34);
        i++;
        break;
      case "'":
        bytes.push(39);
        i++;
        break;
      case "`":
        bytes.push(96);
        i++;
        break;
      case "{":
        bytes.push(123);
        i++;
        break;
      case "}":
        bytes.push(125);
        i++;
        break;
      case "\r":
        if (rawSegment[i + 1] === "\n") i++;
        bytes.push(10);
        i++;
        break;
      case "\n":
        bytes.push(10);
        i++;
        break;
      case "z":
        i++;
        while (i < rawSegment.length && /\s/.test(rawSegment[i])) i++;
        break;
      case "x": {
        const hex = rawSegment.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16));
          i += 3;
        } else {
          bytes.push(esc.charCodeAt(0));
          i++;
        }
        break;
      }
      case "u": {
        if (rawSegment[i + 1] === "{") {
          const close = rawSegment.indexOf("}", i + 2);
          if (close !== -1) {
            const cp = parseInt(rawSegment.slice(i + 2, close), 16);
            if (!Number.isNaN(cp) && cp >= 0 && cp <= 0x10ffff) {
              bytes.push(...encodeCodePointUtf8(cp));
              i = close + 1;
              break;
            }
          }
        }
        bytes.push(esc.charCodeAt(0));
        i++;
        break;
      }
      default: {
        if (esc >= "0" && esc <= "9") {
          let dec = esc;
          let adv = 1;
          while (
            adv < 3 &&
            i + adv < rawSegment.length &&
            rawSegment[i + adv] >= "0" &&
            rawSegment[i + adv] <= "9"
          ) {
            dec += rawSegment[i + adv];
            adv++;
          }
          bytes.push(Math.min(255, parseInt(dec, 10)));
          i += adv;
        } else {
          const utf8 = utf8Encoder.encode(esc);
          for (let k = 0; k < utf8.length; k++) bytes.push(utf8[k]);
          i++;
        }
      }
    }
  }
  return new Uint8Array(bytes);
}

function matchLongBracketOpen(src: string, pos: number): number {
  if (src[pos] !== "[") return -1;
  let k = pos + 1;
  while (k < src.length && src[k] === "=") k++;
  if (src[k] === "[") return k - (pos + 1);
  return -1;
}

export function tokenizeLuau(source: string): LuauToken[] {
  const tokens: LuauToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  // Stack tracking brace depth inside interpolated string `{ ... }` expressions
  const interpBraceStack: number[] = [];

  const advanceChar = () => {
    if (source[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
    i++;
  };

  const scanInterpTail = (isFromStart: boolean) => {
    const startLine = line;
    const startCol = i - lineStart + 1;
    let seg = "";
    while (i < len) {
      const c = source[i];
      if (c === "`") {
        i++;
        tokens.push({
          kind: isFromStart ? "interp_simple" : "interp_end",
          raw: seg,
          bytes: decodeEscapes(seg, true),
          line: startLine,
          col: startCol,
        });
        return;
      }
      if (c === "\\") {
        seg += c;
        advanceChar();
        if (i < len) {
          // Handle \u{...} inside interpolated string so '}' inside \u{...} doesn't split!
          if (source[i] === "u" && source[i + 1] === "{") {
            while (i < len && source[i] !== "}") {
              seg += source[i];
              advanceChar();
            }
            if (i < len) {
              seg += source[i];
              advanceChar();
            }
          } else {
            seg += source[i];
            advanceChar();
          }
        }
        continue;
      }
      if (c === "{") {
        if (source[i + 1] === "{") {
          throw new Error(
            `Erro de sintaxe Luau (linha ${line}): '{{' inválido em string interpolada (use '\\{').`
          );
        }
        i++;
        tokens.push({
          kind: isFromStart ? "interp_begin" : "interp_mid",
          raw: seg,
          bytes: decodeEscapes(seg, true),
          line: startLine,
          col: startCol,
        });
        interpBraceStack.push(0);
        return;
      }
      seg += c;
      advanceChar();
    }
    throw new Error(
      `Erro de sintaxe Luau (linha ${startLine}): string interpolada (\`...\`) não fechada.`
    );
  };

  // Optional shebang at line 1
  if (source.startsWith("#!")) {
    while (i < len && source[i] !== "\n") i++;
  }

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      advanceChar();
      continue;
    }

    // Comments
    if (ch === "-" && source[i + 1] === "-") {
      i += 2;
      const eq = matchLongBracketOpen(source, i);
      if (eq >= 0) {
        i += eq + 2;
        const closeSeq = "]" + "=".repeat(eq) + "]";
        const endPos = source.indexOf(closeSeq, i);
        const stop = endPos === -1 ? len : endPos + closeSeq.length;
        while (i < stop) advanceChar();
      } else {
        while (i < len && source[i] !== "\n") i++;
      }
      continue;
    }

    const tokLine = line;
    const tokCol = i - lineStart + 1;

    // Closing '}' of an interpolated string expression
    if (
      ch === "}" &&
      interpBraceStack.length > 0 &&
      interpBraceStack[interpBraceStack.length - 1] === 0
    ) {
      interpBraceStack.pop();
      i++;
      scanInterpTail(false);
      continue;
    }

    // Track nested '{' and '}' inside an interpolated expression
    if (ch === "{" && interpBraceStack.length > 0) {
      interpBraceStack[interpBraceStack.length - 1]++;
      i++;
      tokens.push({ kind: "symbol", raw: "{", line: tokLine, col: tokCol });
      continue;
    }
    if (ch === "}" && interpBraceStack.length > 0) {
      interpBraceStack[interpBraceStack.length - 1]--;
      i++;
      tokens.push({ kind: "symbol", raw: "}", line: tokLine, col: tokCol });
      continue;
    }

    // Backtick interpolated string
    if (ch === "`") {
      i++;
      scanInterpTail(true);
      continue;
    }

    // Long bracket string [[...]] or [=[...]=]
    if (ch === "[") {
      const eq = matchLongBracketOpen(source, i);
      if (eq >= 0) {
        i += eq + 2;
        // Lua spec: strip immediate newline right after opening long bracket
        if (source[i] === "\r" && source[i + 1] === "\n") {
          i += 2;
          line++;
          lineStart = i;
        } else if (source[i] === "\n") {
          i++;
          line++;
          lineStart = i;
        }
        const contentStart = i;
        const closeSeq = "]" + "=".repeat(eq) + "]";
        const closePos = source.indexOf(closeSeq, i);
        if (closePos === -1) {
          throw new Error(
            `Erro de sintaxe Luau (linha ${tokLine}): string longa [[...]] não fechada.`
          );
        }
        const rawContent = source.slice(contentStart, closePos);
        const stop = closePos + closeSeq.length;
        while (i < stop) advanceChar();
        // Lua spec: normalize \r\n and \r inside long strings to \n
        const normalized = rawContent.replace(/\r\n?/g, "\n");
        tokens.push({
          kind: "string",
          raw: normalized,
          bytes: utf8Encoder.encode(normalized),
          line: tokLine,
          col: tokCol,
        });
        continue;
      }
    }

    // Quoted string '...' or "..."
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let inner = "";
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          inner += c;
          advanceChar();
          if (i < len) {
            if (source[i] === "\r" && source[i + 1] === "\n") {
              inner += "\r\n";
              i++;
              advanceChar();
            } else {
              inner += source[i];
              advanceChar();
            }
          }
          continue;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        if (c === "\n" || c === "\r") {
          throw new Error(
            `Erro de sintaxe Luau (linha ${tokLine}): quebra de linha dentro de string ${quote}...${quote}.`
          );
        }
        inner += c;
        i++;
      }
      if (!closed) {
        throw new Error(
          `Erro de sintaxe Luau (linha ${tokLine}): string ${quote}...${quote} não fechada.`
        );
      }
      tokens.push({
        kind: "string",
        raw: inner,
        bytes: decodeEscapes(inner, false),
        line: tokLine,
        col: tokCol,
      });
      continue;
    }

    // Numbers: 0x..., 0b..., 123_456.78e-9, .5
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && source[i + 1] >= "0" && source[i + 1] <= "9")
    ) {
      const start = i;
      if (ch === "0" && (source[i + 1] === "x" || source[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9a-fA-F_.]/.test(source[i])) i++;
        if (i < len && (source[i] === "p" || source[i] === "P")) {
          i++;
          if (source[i] === "+" || source[i] === "-") i++;
          while (i < len && /[0-9_]/.test(source[i])) i++;
        }
      } else if (ch === "0" && (source[i + 1] === "b" || source[i + 1] === "B")) {
        i += 2;
        while (i < len && /[01_]/.test(source[i])) i++;
      } else {
        while (i < len && /[0-9_]/.test(source[i])) i++;
        if (source[i] === "." && source[i + 1] !== ".") {
          i++;
          while (i < len && /[0-9_]/.test(source[i])) i++;
        }
        if (source[i] === "e" || source[i] === "E") {
          i++;
          if (source[i] === "+" || source[i] === "-") i++;
          while (i < len && /[0-9_]/.test(source[i])) i++;
        }
      }
      const raw = source.slice(start, i);
      const numValue = parseLuauNumber(raw);
      if (Number.isNaN(numValue)) {
        throw new Error(
          `Erro de sintaxe Luau (linha ${tokLine}): número inválido '${raw}'.`
        );
      }
      tokens.push({
        kind: "number",
        raw,
        numValue,
        line: tokLine,
        col: tokCol,
      });
      continue;
    }

    // Identifiers & Keywords
    if (
      (ch >= "a" && ch <= "z") ||
      (ch >= "A" && ch <= "Z") ||
      ch === "_"
    ) {
      const start = i;
      i++;
      while (
        i < len &&
        ((source[i] >= "a" && source[i] <= "z") ||
          (source[i] >= "A" && source[i] <= "Z") ||
          (source[i] >= "0" && source[i] <= "9") ||
          source[i] === "_")
      ) {
        i++;
      }
      const word = source.slice(start, i);
      tokens.push({
        kind: KEYWORDS.has(word) ? "keyword" : "ident",
        raw: word,
        line: tokLine,
        col: tokCol,
      });
      continue;
    }

    // Multi-character operators & symbols
    const s3 = source.slice(i, i + 3);
    if (s3 === "..." || s3 === "..=" || s3 === "//=") {
      tokens.push({ kind: "symbol", raw: s3, line: tokLine, col: tokCol });
      i += 3;
      continue;
    }

    const s2 = source.slice(i, i + 2);
    if (
      s2 === "==" ||
      s2 === "~=" ||
      s2 === "<=" ||
      s2 === ">=" ||
      s2 === ".." ||
      s2 === "//" ||
      s2 === "::" ||
      s2 === "->" ||
      s2 === "+=" ||
      s2 === "-=" ||
      s2 === "*=" ||
      s2 === "/=" ||
      s2 === "%=" ||
      s2 === "^="
    ) {
      tokens.push({ kind: "symbol", raw: s2, line: tokLine, col: tokCol });
      i += 2;
      continue;
    }

    tokens.push({ kind: "symbol", raw: ch, line: tokLine, col: tokCol });
    i++;
  }

  tokens.push({
    kind: "eof",
    raw: "",
    line,
    col: i - lineStart + 1,
  });

  return tokens;
}
