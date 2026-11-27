import { HomoglyphGenerator, obfuscateIntExpr, SeededRng } from "./identifiers";
import { xorshift32 } from "./cipher";

export type TokenKind =
  | "keyword"
  | "ident"
  | "number"
  | "string"
  | "interp_string"
  | "symbol";

export interface LuauToken {
  kind: TokenKind;
  raw: string;
  /** Decoded raw bytes (0..255) when kind === 'string' */
  stringBytes?: Uint8Array;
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

const NON_GLOBAL_IDENTS = new Set([
  "continue",
  "self",
  "_ENV",
  "_G",
  "shared",
  "script",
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

function decodeQuotedLuauString(rawLiteral: string): Uint8Array {
  const inner = rawLiteral.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch !== "\\") {
      let end = i + 1;
      while (end < inner.length && inner[end] !== "\\") end++;
      const utf8 = utf8Encoder.encode(inner.slice(i, end));
      for (let k = 0; k < utf8.length; k++) bytes.push(utf8[k]);
      i = end;
      continue;
    }

    i++;
    if (i >= inner.length) break;
    const esc = inner[i];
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
      case "\r":
        if (inner[i + 1] === "\n") i++;
        bytes.push(10);
        i++;
        break;
      case "\n":
        bytes.push(10);
        i++;
        break;
      case "z":
        i++;
        while (i < inner.length && /\s/.test(inner[i])) i++;
        break;
      case "x": {
        const hex = inner.slice(i + 1, i + 3);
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
        if (inner[i + 1] === "{") {
          const close = inner.indexOf("}", i + 2);
          if (close !== -1) {
            const hex = inner.slice(i + 2, close);
            const cp = parseInt(hex, 16);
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
          let digits = esc;
          let adv = 1;
          if (i + 1 < inner.length && inner[i + 1] >= "0" && inner[i + 1] <= "9") {
            digits += inner[i + 1];
            adv++;
            if (i + 2 < inner.length && inner[i + 2] >= "0" && inner[i + 2] <= "9") {
              digits += inner[i + 2];
              adv++;
            }
          }
          const val = parseInt(digits, 10);
          bytes.push(val & 0xff);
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
  let eqCount = 0;
  let p = pos + 1;
  while (p < src.length && src[p] === "=") {
    eqCount++;
    p++;
  }
  if (p < src.length && src[p] === "[") {
    return eqCount;
  }
  return -1;
}

function findLongBracketClose(src: string, startAfterOpen: number, eqCount: number): number {
  const closePattern = "]" + "=".repeat(eqCount) + "]";
  return src.indexOf(closePattern, startAfterOpen);
}

export function tokenizeLuau(source: string): LuauToken[] {
  const tokens: LuauToken[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }

    if (ch === "-" && source[i + 1] === "-") {
      const eq = matchLongBracketOpen(source, i + 2);
      if (eq >= 0) {
        const bodyStart = i + 2 + eq + 2;
        const closeIdx = findLongBracketClose(source, bodyStart, eq);
        if (closeIdx === -1) break;
        i = closeIdx + eq + 2;
        continue;
      }
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    if (ch === "[") {
      const eq = matchLongBracketOpen(source, i);
      if (eq >= 0) {
        const openLen = eq + 2;
        let contentStart = i + openLen;
        const closeIdx = findLongBracketClose(source, contentStart, eq);
        if (closeIdx !== -1) {
          const rawFull = source.slice(i, closeIdx + openLen);
          if (source[contentStart] === "\r" && source[contentStart + 1] === "\n") {
            contentStart += 2;
          } else if (source[contentStart] === "\n") {
            contentStart += 1;
          }
          const innerContent = source.slice(contentStart, closeIdx);
          tokens.push({
            kind: "string",
            raw: rawFull,
            stringBytes: utf8Encoder.encode(innerContent),
          });
          i = closeIdx + openLen;
          continue;
        }
      }
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let p = i + 1;
      while (p < len) {
        if (source[p] === "\\") {
          if (source[p + 1] === "\r" && source[p + 2] === "\n") {
            p += 3;
          } else {
            p += 2;
          }
          continue;
        }
        if (source[p] === quote) {
          p++;
          break;
        }
        p++;
      }
      const rawLit = source.slice(i, p);
      tokens.push({
        kind: "string",
        raw: rawLit,
        stringBytes: decodeQuotedLuauString(rawLit),
      });
      i = p;
      continue;
    }

    if (ch === "`") {
      let p = i + 1;
      let braceDepth = 0;
      while (p < len) {
        const c = source[p];
        if (c === "\\") {
          p += 2;
          continue;
        }
        if (braceDepth === 0 && c === "`") {
          p++;
          break;
        }
        if (c === "{") {
          braceDepth++;
          p++;
          continue;
        }
        if (c === "}" && braceDepth > 0) {
          braceDepth--;
          p++;
          continue;
        }
        if (braceDepth > 0 && (c === '"' || c === "'" || c === "`")) {
          const q = c;
          p++;
          while (p < len) {
            if (source[p] === "\\") {
              p += 2;
              continue;
            }
            if (source[p] === q) {
              p++;
              break;
            }
            p++;
          }
          continue;
        }
        p++;
      }
      tokens.push({
        kind: "interp_string",
        raw: source.slice(i, p),
      });
      i = p;
      continue;
    }

    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && source[i + 1] >= "0" && source[i + 1] <= "9")
    ) {
      let p = i;
      if (ch === "0" && (source[p + 1] === "x" || source[p + 1] === "X")) {
        p += 2;
        while (p < len && /[0-9a-fA-F_]/.test(source[p])) p++;
      } else if (ch === "0" && (source[p + 1] === "b" || source[p + 1] === "B")) {
        p += 2;
        while (p < len && /[01_]/.test(source[p])) p++;
      } else {
        while (p < len && /[0-9_]/.test(source[p])) p++;
        if (source[p] === "." && source[p + 1] !== ".") {
          p++;
          while (p < len && /[0-9_]/.test(source[p])) p++;
        }
        if (source[p] === "e" || source[p] === "E") {
          p++;
          if (source[p] === "+" || source[p] === "-") p++;
          while (p < len && /[0-9_]/.test(source[p])) p++;
        }
      }
      tokens.push({
        kind: "number",
        raw: source.slice(i, p),
      });
      i = p;
      continue;
    }

    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      let p = i + 1;
      while (
        p < len &&
        ((source[p] >= "a" && source[p] <= "z") ||
          (source[p] >= "A" && source[p] <= "Z") ||
          (source[p] >= "0" && source[p] <= "9") ||
          source[p] === "_")
      ) {
        p++;
      }
      const word = source.slice(i, p);
      tokens.push({
        kind: KEYWORDS.has(word) ? "keyword" : "ident",
        raw: word,
      });
      i = p;
      continue;
    }

    const three = source.slice(i, i + 3);
    if (three === "..." || three === "..=" || three === "//=") {
      tokens.push({ kind: "symbol", raw: three });
      i += 3;
      continue;
    }

    const two = source.slice(i, i + 2);
    if (
      two === "==" ||
      two === "~=" ||
      two === "<=" ||
      two === ">=" ||
      two === ".." ||
      two === "//" ||
      two === "::" ||
      two === "->" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "%=" ||
      two === "^="
    ) {
      tokens.push({ kind: "symbol", raw: two });
      i += 2;
      continue;
    }

    tokens.push({ kind: "symbol", raw: ch });
    i++;
  }

  return tokens;
}

function isWordChar(c: string): boolean {
  return (
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9") ||
    c === "_"
  );
}

export function joinLuauTokens(pieces: string[]): string {
  let out = "";
  for (let i = 0; i < pieces.length; i++) {
    const cur = pieces[i];
    if (!cur) continue;
    if (out.length > 0) {
      const prevLast = out[out.length - 1];
      const curFirst = cur[0];
      const needSpace =
        (isWordChar(prevLast) && isWordChar(curFirst)) ||
        (prevLast >= "0" && prevLast <= "9" && curFirst === ".") ||
        (prevLast === "." && curFirst === ".") ||
        (prevLast === "-" && curFirst === "-") ||
        (prevLast === "[" && (curFirst === "[" || curFirst === "="));
      if (needSpace) out += " ";
    }
    out += cur;
  }
  return out;
}

function skipTypeExpression(tokens: LuauToken[], start: number): number {
  let i = start;
  let paren = 0;
  let brace = 0;
  let angle = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    const r = t.raw;

    if (r === "(") {
      paren++;
      i++;
      continue;
    }
    if (r === ")") {
      if (paren === 0) break;
      paren--;
      i++;
      continue;
    }
    if (r === "{") {
      brace++;
      i++;
      continue;
    }
    if (r === "}") {
      if (brace === 0) break;
      brace--;
      i++;
      continue;
    }
    if (r === "<") {
      angle++;
      i++;
      continue;
    }
    if (r === ">") {
      if (angle > 0) {
        angle--;
        i++;
        continue;
      }
      break;
    }

    if (paren === 0 && brace === 0 && angle === 0) {
      if (
        r === "=" ||
        r === "," ||
        r === ";" ||
        r === "do" ||
        r === "then" ||
        r === "in" ||
        r === "end" ||
        r === "else" ||
        r === "elseif" ||
        r === "until" ||
        r === "return" ||
        r === "local" ||
        r === "for" ||
        r === "while" ||
        r === "if" ||
        r === "repeat"
      ) {
        break;
      }
      const prev = i > start ? tokens[i - 1].raw : "";
      const isTypeContinuation =
        i === start ||
        prev === "|" ||
        prev === "&" ||
        prev === "->" ||
        prev === "." ||
        prev === "::" ||
        prev === ":";

      if (r === "?" || r === "|" || r === "&" || r === "->" || r === ".") {
        i++;
        continue;
      }

      if (!isTypeContinuation) {
        break;
      }
    }

    i++;
  }

  return i;
}

function isInlineIfToken(tokens: LuauToken[], idx: number): boolean {
  if (idx <= 0) return false;
  const prev = tokens[idx - 1].raw;
  return (
    prev === "=" ||
    prev === "(" ||
    prev === "," ||
    prev === "[" ||
    prev === "{" ||
    prev === "return" ||
    prev === "and" ||
    prev === "or" ||
    prev === "not" ||
    prev === "+" ||
    prev === "-" ||
    prev === "*" ||
    prev === "/" ||
    prev === "//" ||
    prev === "%" ||
    prev === "^" ||
    prev === ".." ||
    prev === "==" ||
    prev === "~=" ||
    prev === "<" ||
    prev === "<=" ||
    prev === ">" ||
    prev === ">=" ||
    prev === "+=" ||
    prev === "-=" ||
    prev === "*=" ||
    prev === "/=" ||
    prev === "..="
  );
}

function isDirectlyInsideTableBraces(tokens: LuauToken[], targetIdx: number): boolean {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let blockDepth = 0;

  for (let k = targetIdx - 1; k >= 0; k--) {
    const tk = tokens[k];
    const r = tk.raw;

    if (tk.kind === "keyword") {
      if (r === "end" || r === "until") {
        blockDepth++;
        continue;
      }
      if (r === "function" || r === "do" || r === "repeat") {
        if (blockDepth > 0) {
          blockDepth--;
          continue;
        }
        return false;
      }
      if (r === "if" && !isInlineIfToken(tokens, k)) {
        if (blockDepth > 0) {
          blockDepth--;
          continue;
        }
        return false;
      }
      if (blockDepth === 0 && (r === "then" || r === "else" || r === "elseif" || r === "local" || r === "return")) {
        return false;
      }
    }

    if (blockDepth > 0) continue;

    if (r === ")") paren++;
    else if (r === "(") {
      if (paren > 0) paren--;
      else return false;
    } else if (r === "]") bracket++;
    else if (r === "[") {
      if (bracket > 0) bracket--;
      else return false;
    } else if (r === "}") brace++;
    else if (r === "{") {
      if (brace > 0) brace--;
      else return true;
    }
  }
  return false;
}

export interface TransformStageResult {
  code: string;
  encryptedStringsCount: number;
  renamedLocalsCount: number;
  hiddenGlobalsCount: number;
}

interface ScopeFrame {
  kind: "chunk" | "function" | "if" | "block" | "repeat";
  map: Map<string, string>;
}

export function transformLuauAst(
  source: string,
  options: {
    encryptStrings: boolean;
    hideGlobals: boolean;
    renameVariables: boolean;
    opaquePredicates: boolean;
    sculptColumns: number;
    namer: HomoglyphGenerator;
    rng: SeededRng;
  }
): TransformStageResult {
  const {
    encryptStrings,
    hideGlobals,
    renameVariables,
    opaquePredicates,
    sculptColumns,
    namer,
    rng,
  } = options;

  const tokens = tokenizeLuau(source);
  if (tokens.length === 0) {
    return {
      code: "",
      encryptedStringsCount: 0,
      renamedLocalsCount: 0,
      hiddenGlobalsCount: 0,
    };
  }

  const vaultEntries: Uint8Array[] = [];
  const vaultIndexByHex = new Map<string, number>();

  const fnVaultGetter = namer.next(8);
  const idEnvProxy = namer.next(8);

  let encryptedStringsCount = 0;
  let renamedLocalsCount = 0;
  let hiddenGlobalsCount = 0;

  const indexXorMask = rng.int(0x101, 0x7fff);

  function registerVaultBytes(bytes: Uint8Array): string {
    let hex = "";
    for (let k = 0; k < bytes.length; k++) {
      hex += bytes[k].toString(16).padStart(2, "0");
    }
    let idx1 = vaultIndexByHex.get(hex);
    if (idx1 === undefined) {
      vaultEntries.push(bytes);
      idx1 = vaultEntries.length;
      vaultIndexByHex.set(hex, idx1);
    }
    encryptedStringsCount++;
    const maskedArg = idx1 + indexXorMask;
    return `${fnVaultGetter}(${obfuscateIntExpr(maskedArg, rng)})`;
  }

  const scopes: ScopeFrame[] = [{ kind: "chunk", map: new Map() }];

  function resolveLocal(name: string): string | undefined {
    for (let s = scopes.length - 1; s >= 0; s--) {
      const found = scopes[s].map.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  function declareLocal(name: string): string {
    if (!renameVariables || name === "_" || name === "self" || name === "_ENV") {
      scopes[scopes.length - 1].map.set(name, name);
      return name;
    }
    const mangled = namer.next(8);
    scopes[scopes.length - 1].map.set(name, mangled);
    renamedLocalsCount++;
    return mangled;
  }

  const emitted: string[] = [];

  function emitRawRange(start: number, end: number) {
    for (let k = start; k < end && k < tokens.length; k++) {
      emitted.push(tokens[k].raw);
    }
  }

  /**
   * Unified statement/block processor.
   * When `stopAtMatchingEnd` is true, stops right after consuming the `end` that closes `targetScopeDepth`.
   */
  function processStatements(startIdx: number, targetScopeDepth?: number): number {
    let i = startIdx;

    while (i < tokens.length) {
      const tok = tokens[i];
      const raw = tok.raw;

      // 1. Luau `export type` / `type` declarations
      if (
        tok.kind === "ident" &&
        raw === "export" &&
        tokens[i + 1]?.kind === "ident" &&
        tokens[i + 1]?.raw === "type"
      ) {
        emitted.push("export", "type");
        i += 2;
        if (tokens[i]?.kind === "ident") {
          emitted.push(tokens[i].raw);
          i++;
        }
        if (tokens[i]?.raw === "<") {
          const afterGen = skipTypeExpression(tokens, i);
          emitRawRange(i, afterGen);
          i = afterGen;
        }
        if (tokens[i]?.raw === "=") {
          emitted.push("=");
          i++;
          const afterType = skipTypeExpression(tokens, i);
          emitRawRange(i, afterType);
          i = afterType;
        }
        continue;
      }

      if (
        tok.kind === "ident" &&
        raw === "type" &&
        tokens[i + 1]?.kind === "ident" &&
        (tokens[i + 2]?.raw === "=" || tokens[i + 2]?.raw === "<")
      ) {
        const prevRaw = i > 0 ? tokens[i - 1].raw : "";
        if (prevRaw !== "." && prevRaw !== ":") {
          emitted.push("type", tokens[i + 1].raw);
          i += 2;
          if (tokens[i]?.raw === "<") {
            const afterGen = skipTypeExpression(tokens, i);
            emitRawRange(i, afterGen);
            i = afterGen;
          }
          if (tokens[i]?.raw === "=") {
            emitted.push("=");
            i++;
            const afterType = skipTypeExpression(tokens, i);
            emitRawRange(i, afterType);
            i = afterType;
          }
          continue;
        }
      }

      // 2. `local function ...` or `local a, b = ...`
      if (tok.kind === "keyword" && raw === "local") {
        emitted.push("local");
        i++;

        if (tokens[i]?.kind === "keyword" && tokens[i].raw === "function") {
          emitted.push("function");
          i++;
          if (tokens[i]?.kind === "ident") {
            emitted.push(declareLocal(tokens[i].raw));
            i++;
          }
          const fnDepth = scopes.length;
          scopes.push({ kind: "function", map: new Map() });
          i = processFunctionSignature(i);
          i = processStatements(i, fnDepth);
          continue;
        }

        const pendingNames: Array<{ orig: string; emitSlot: number }> = [];
        while (i < tokens.length && tokens[i].kind === "ident") {
          pendingNames.push({ orig: tokens[i].raw, emitSlot: emitted.length });
          emitted.push(tokens[i].raw);
          i++;

          if (tokens[i]?.raw === ":") {
            emitted.push(":");
            i++;
            const afterT = skipTypeExpression(tokens, i);
            emitRawRange(i, afterT);
            i = afterT;
          }

          if (tokens[i]?.raw === ",") {
            emitted.push(",");
            i++;
          } else {
            break;
          }
        }

        if (tokens[i]?.raw === "=") {
          emitted.push("=");
          i++;
          i = processExpressionList(i);
        }

        for (const item of pendingNames) {
          emitted[item.emitSlot] = declareLocal(item.orig);
        }
        continue;
      }

      // 3. `function` (named or anonymous)
      if (tok.kind === "keyword" && raw === "function") {
        i = processFunctionConstruct(i);
        continue;
      }

      // 4. `for` loop
      if (tok.kind === "keyword" && raw === "for") {
        emitted.push("for");
        i++;
        const loopVars: Array<{ orig: string; slot: number }> = [];
        while (i < tokens.length && tokens[i].kind === "ident") {
          loopVars.push({ orig: tokens[i].raw, slot: emitted.length });
          emitted.push(tokens[i].raw);
          i++;

          if (tokens[i]?.raw === ":") {
            emitted.push(":");
            i++;
            const afterT = skipTypeExpression(tokens, i);
            emitRawRange(i, afterT);
            i = afterT;
          }

          if (tokens[i]?.raw === ",") {
            emitted.push(",");
            i++;
          } else {
            break;
          }
        }

        while (i < tokens.length && !(tokens[i].kind === "keyword" && tokens[i].raw === "do")) {
          if (tokens[i].kind === "keyword" && tokens[i].raw === "function") {
            i = processFunctionConstruct(i);
          } else {
            i = processSingleToken(i);
          }
        }

        if (tokens[i]?.raw === "do") {
          emitted.push("do");
          i++;
        }

        const loopDepth = scopes.length;
        scopes.push({ kind: "block", map: new Map() });
        for (const lv of loopVars) {
          emitted[lv.slot] = declareLocal(lv.orig);
        }
        i = processStatements(i, loopDepth);
        continue;
      }

      // 5. `if` statement vs inline `if` expression
      if (tok.kind === "keyword" && raw === "if") {
        const inlineExpr = isInlineIfToken(tokens, i);
        emitted.push("if");
        i++;
        if (!inlineExpr) {
          while (
            i < tokens.length &&
            !(tokens[i].kind === "keyword" && tokens[i].raw === "then")
          ) {
            if (tokens[i].kind === "keyword" && tokens[i].raw === "function") {
              i = processFunctionConstruct(i);
            } else {
              i = processSingleToken(i);
            }
          }
          if (tokens[i]?.raw === "then") {
            emitted.push("then");
            i++;
            const ifDepth = scopes.length;
            scopes.push({ kind: "if", map: new Map() });
            i = processStatements(i, ifDepth);
          }
        }
        continue;
      }

      if (tok.kind === "keyword" && raw === "elseif") {
        if (scopes.length > 1 && scopes[scopes.length - 1].kind === "if") {
          scopes.pop();
          emitted.push("elseif");
          i++;
          while (
            i < tokens.length &&
            !(tokens[i].kind === "keyword" && tokens[i].raw === "then")
          ) {
            if (tokens[i].kind === "keyword" && tokens[i].raw === "function") {
              i = processFunctionConstruct(i);
            } else {
              i = processSingleToken(i);
            }
          }
          if (tokens[i]?.raw === "then") {
            emitted.push("then");
            i++;
            scopes.push({ kind: "if", map: new Map() });
          }
          continue;
        }
        emitted.push("elseif");
        i++;
        continue;
      }

      if (tok.kind === "keyword" && raw === "else") {
        if (scopes.length > 1 && scopes[scopes.length - 1].kind === "if") {
          scopes.pop();
          scopes.push({ kind: "if", map: new Map() });
        }
        emitted.push("else");
        i++;
        continue;
      }

      // 6. `while cond do ... end`
      if (tok.kind === "keyword" && raw === "while") {
        emitted.push("while");
        i++;
        while (
          i < tokens.length &&
          !(tokens[i].kind === "keyword" && tokens[i].raw === "do")
        ) {
          if (tokens[i].kind === "keyword" && tokens[i].raw === "function") {
            i = processFunctionConstruct(i);
          } else {
            i = processSingleToken(i);
          }
        }
        if (tokens[i]?.raw === "do") {
          emitted.push("do");
          i++;
          const whileDepth = scopes.length;
          scopes.push({ kind: "block", map: new Map() });
          i = processStatements(i, whileDepth);
        }
        continue;
      }

      // 7. Standalone `do ... end`
      if (tok.kind === "keyword" && raw === "do") {
        emitted.push("do");
        i++;
        const doDepth = scopes.length;
        scopes.push({ kind: "block", map: new Map() });
        i = processStatements(i, doDepth);
        continue;
      }

      // 8. `repeat ... until expr`
      if (tok.kind === "keyword" && raw === "repeat") {
        emitted.push("repeat");
        i++;
        const repDepth = scopes.length;
        scopes.push({ kind: "repeat", map: new Map() });
        i = processStatements(i, repDepth);
        continue;
      }

      if (tok.kind === "keyword" && raw === "until") {
        emitted.push("until");
        i++;
        i = processExpressionList(i);
        if (scopes.length > 1 && scopes[scopes.length - 1].kind === "repeat") {
          scopes.pop();
          if (targetScopeDepth !== undefined && scopes.length === targetScopeDepth) {
            return i;
          }
        }
        continue;
      }

      // 9. `end`
      if (tok.kind === "keyword" && raw === "end") {
        if (scopes.length > 1) {
          scopes.pop();
        }
        emitted.push("end");
        i++;

        if (opaquePredicates && scopes.length === 1 && rng.int(0, 5) === 0) {
          const dVar = namer.next(8);
          const kVal = rng.int(11, 251);
          emitted.push(
            `if(0x${kVal.toString(16)}-0x${kVal.toString(16)})>0 then local ${dVar}=nil end`
          );
        }

        if (targetScopeDepth !== undefined && scopes.length === targetScopeDepth) {
          return i;
        }
        continue;
      }

      i = processSingleToken(i);
    }

    return i;
  }

  function processFunctionConstruct(idx: number): number {
    emitted.push("function");
    let p = idx + 1;
    let isMethodColon = false;

    if (tokens[p]?.kind === "ident") {
      const firstOrig = tokens[p].raw;
      const localMapped = resolveLocal(firstOrig);
      emitted.push(localMapped ?? firstOrig);
      p++;

      while (
        p < tokens.length &&
        (tokens[p].raw === "." || tokens[p].raw === ":")
      ) {
        if (tokens[p].raw === ":") isMethodColon = true;
        emitted.push(tokens[p].raw);
        p++;
        if (tokens[p]?.kind === "ident") {
          emitted.push(tokens[p].raw);
          p++;
        }
      }
    }

    const fnDepth = scopes.length;
    const fnScope: ScopeFrame = { kind: "function", map: new Map() };
    if (isMethodColon) {
      fnScope.map.set("self", "self");
    }
    scopes.push(fnScope);
    p = processFunctionSignature(p);
    p = processStatements(p, fnDepth);
    return p;
  }

  function processFunctionSignature(idx: number): number {
    let p = idx;
    if (tokens[p]?.raw === "<") {
      const afterGen = skipTypeExpression(tokens, p);
      emitRawRange(p, afterGen);
      p = afterGen;
    }
    if (tokens[p]?.raw === "(") {
      emitted.push("(");
      p++;
      while (p < tokens.length && tokens[p].raw !== ")") {
        if (tokens[p].raw === "...") {
          emitted.push("...");
          p++;
          if (tokens[p]?.raw === ":") {
            emitted.push(":");
            p++;
            const afterT = skipTypeExpression(tokens, p);
            emitRawRange(p, afterT);
            p = afterT;
          }
        } else if (tokens[p].kind === "ident") {
          const pName = declareLocal(tokens[p].raw);
          emitted.push(pName);
          p++;
          if (tokens[p]?.raw === ":") {
            emitted.push(":");
            p++;
            const afterT = skipTypeExpression(tokens, p);
            emitRawRange(p, afterT);
            p = afterT;
          }
        } else {
          emitted.push(tokens[p].raw);
          p++;
        }
        if (tokens[p]?.raw === ",") {
          emitted.push(",");
          p++;
        }
      }
      if (tokens[p]?.raw === ")") {
        emitted.push(")");
        p++;
      }
    }
    if (tokens[p]?.raw === ":") {
      emitted.push(":");
      p++;
      const afterRet = skipTypeExpression(tokens, p);
      emitRawRange(p, afterRet);
      p = afterRet;
    }
    return p;
  }

  function processExpressionList(startIdx: number): number {
    let p = startIdx;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inlineIfDepth = 0;
    let expectOperand = true;

    while (p < tokens.length) {
      const t = tokens[p];
      const r = t.raw;

      if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        inlineIfDepth === 0
      ) {
        if (!expectOperand) {
          const isContinuation =
            r === "," ||
            r === "." ||
            r === ":" ||
            r === "+" ||
            r === "-" ||
            r === "*" ||
            r === "/" ||
            r === "//" ||
            r === "%" ||
            r === "^" ||
            r === ".." ||
            r === "==" ||
            r === "~=" ||
            r === "<" ||
            r === "<=" ||
            r === ">" ||
            r === ">=" ||
            r === "and" ||
            r === "or" ||
            r === "::" ||
            r === "(" ||
            r === "[" ||
            r === "{" ||
            t.kind === "string";

          if (!isContinuation) {
            break;
          }
        }
      }

      if (t.kind === "keyword" && r === "function") {
        p = processFunctionConstruct(p);
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && inlineIfDepth === 0) {
          expectOperand = false;
        }
        continue;
      }

      // Luau inline `if cond then a elseif cond2 then b else c` inside an expression!
      if (t.kind === "keyword" && r === "if") {
        inlineIfDepth++;
        emitted.push("if");
        p++;
        expectOperand = true;
        continue;
      }
      if (inlineIfDepth > 0 && t.kind === "keyword" && (r === "then" || r === "elseif")) {
        emitted.push(r);
        p++;
        expectOperand = true;
        continue;
      }
      if (inlineIfDepth > 0 && t.kind === "keyword" && r === "else") {
        inlineIfDepth--;
        emitted.push("else");
        p++;
        expectOperand = true;
        continue;
      }

      if (r === "(") parenDepth++;
      else if (r === ")" && parenDepth > 0) parenDepth--;
      else if (r === "[") bracketDepth++;
      else if (r === "]" && bracketDepth > 0) bracketDepth--;
      else if (r === "{") braceDepth++;
      else if (r === "}" && braceDepth > 0) braceDepth--;

      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && inlineIfDepth === 0) {
        if (
          r === "," ||
          r === "+" ||
          r === "-" ||
          r === "*" ||
          r === "/" ||
          r === "//" ||
          r === "%" ||
          r === "^" ||
          r === ".." ||
          r === "==" ||
          r === "~=" ||
          r === "<" ||
          r === "<=" ||
          r === ">" ||
          r === ">=" ||
          r === "and" ||
          r === "or" ||
          r === "not" ||
          r === "#" ||
          r === "." ||
          r === ":"
        ) {
          expectOperand = true;
        } else if (r === "::") {
          emitted.push("::");
          p++;
          const afterCast = skipTypeExpression(tokens, p);
          emitRawRange(p, afterCast);
          p = afterCast;
          expectOperand = false;
          continue;
        } else {
          expectOperand = false;
        }
      }

      p = processSingleToken(p);
    }

    return p;
  }

  function processSingleToken(idx: number): number {
    const tk = tokens[idx];
    const r = tk.raw;

    if (tk.kind === "symbol" && r === "::") {
      emitted.push("::");
      const afterCast = skipTypeExpression(tokens, idx + 1);
      emitRawRange(idx + 1, afterCast);
      return afterCast;
    }

    if (tk.kind === "string" && encryptStrings && tk.stringBytes) {
      const expr = registerVaultBytes(tk.stringBytes);
      emitted.push(`(${expr})`);
      return idx + 1;
    }

    if (tk.kind === "number" && /^[0-9]+$/.test(r)) {
      const val = Number(r);
      if (Number.isSafeInteger(val) && val >= 0 && val <= 0xffffff && rng.int(0, 1) === 0) {
        emitted.push(obfuscateIntExpr(val, rng));
        return idx + 1;
      }
    }

    if (tk.kind === "ident") {
      const prevRaw = idx > 0 ? tokens[idx - 1].raw : "";
      const nextRaw = idx + 1 < tokens.length ? tokens[idx + 1].raw : "";

      if (prevRaw === "." || prevRaw === ":") {
        emitted.push(r);
        return idx + 1;
      }

      if (
        nextRaw === "=" &&
        (prevRaw === "{" || prevRaw === "," || prevRaw === ";") &&
        isDirectlyInsideTableBraces(tokens, idx)
      ) {
        if (encryptStrings) {
          const keyExpr = registerVaultBytes(utf8Encoder.encode(r));
          emitted.push(`[${keyExpr}]`);
        } else {
          emitted.push(r);
        }
        return idx + 1;
      }

      const localName = resolveLocal(r);
      if (localName !== undefined) {
        emitted.push(localName);
        return idx + 1;
      }

      if (hideGlobals && encryptStrings && !NON_GLOBAL_IDENTS.has(r)) {
        const keyExpr = registerVaultBytes(utf8Encoder.encode(r));
        hiddenGlobalsCount++;
        emitted.push(`${idEnvProxy}[${keyExpr}]`);
        return idx + 1;
      }

      emitted.push(r);
      return idx + 1;
    }

    emitted.push(r);
    return idx + 1;
  }

  processStatements(0);

  let bodyCode = joinLuauTokens(emitted);

  const preambles: string[] = [];

  if (vaultEntries.length > 0) {
    preambles.push(
      buildPolymorphicConstantVault({
        entries: vaultEntries,
        fnVaultGetter,
        indexXorMask,
        sculptColumns,
        namer,
        rng,
      })
    );
  }

  if (hiddenGlobalsCount > 0) {
    preambles.push(
      `local ${idEnvProxy}=(getgenv and getgenv())or(getfenv and getfenv())or _ENV`
    );
  }

  if (preambles.length > 0) {
    bodyCode = preambles.join(";") + ";" + bodyCode;
  }

  return {
    code: bodyCode,
    encryptedStringsCount,
    renamedLocalsCount,
    hiddenGlobalsCount,
  };
}

function buildPolymorphicConstantVault(params: {
  entries: Uint8Array[];
  fnVaultGetter: string;
  indexXorMask: number;
  sculptColumns: number;
  namer: HomoglyphGenerator;
  rng: SeededRng;
}): string {
  const { entries, fnVaultGetter, indexXorMask, namer, rng } = params;

  const glyphAlphabet = rng.shuffle(["/", "\\", "|", "!"]);
  const glyphCodes = glyphAlphabet.map((g) => g.charCodeAt(0));

  let totalBytes = 0;
  for (const e of entries) totalBytes += e.length;

  const vaultKey = rng.int(0x10001, 0x7fffffff) >>> 0;
  let state = vaultKey;
  const offsets: number[] = [];
  const lengths: number[] = [];

  let encodedBlob = "";
  let cursor = 0;
  let posMod = 0;

  for (const e of entries) {
    offsets.push(cursor + 1);
    lengths.push(e.length);
    for (let b = 0; b < e.length; b++) {
      // Exact 32-bit LCG (max product 7.148e15 < 2^53 IEEE-754 exact integer limit)
      state = ((state * 1664525 + 1013904223) % 4294967296) >>> 0;
      const ks = ((state >>> 16) ^ state) & 0xff ? (state % 256) : (state % 256);
      const v = (e[b] + ks) & 0xff;
      encodedBlob +=
        glyphAlphabet[((v >> 6) + posMod) & 3] +
        glyphAlphabet[(((v >> 4) & 3) + posMod + 1) & 3] +
        glyphAlphabet[(((v >> 2) & 3) + posMod + 2) & 3] +
        glyphAlphabet[((v & 3) + posMod + 3) & 3];
      posMod = (posMod + 1) & 3;
      cursor++;
    }
  }

  const idBlob = namer.next(7);
  const idLut = namer.next(7);
  const idPlain = namer.next(7);
  const idCache = namer.next(7);
  const idOffs = namer.next(7);
  const idLens = namer.next(7);
  const idSt = namer.next(7);
  const idIdx = namer.next(7);
  const idArg = namer.next(7);
  const idReal = namer.next(7);
  const idByte = namer.next(7);
  const idChar = namer.next(7);
  const idSub = namer.next(7);

  // Note: registerVaultBytes passed `idx1 ^ indexXorMask`; use bit32.bxor if available or simple arithmetic
  // Even cleaner: if we change registerVaultBytes to pass `idx1 + indexXorMask`, unmasking is `arg - indexXorMask` (1 CPU instruction, zero bit32 needed)!
  return [
    `local ${fnVaultGetter} do`,
    `local ${idByte},${idChar},${idSub}=string.byte,string.char,string.sub`,
    `local ${idBlob}=[=[${encodedBlob}]=]`,
    `local ${idLut}={[${glyphCodes[0]}]=0,[${glyphCodes[1]}]=1,[${glyphCodes[2]}]=2,[${glyphCodes[3]}]=3}`,
    `local ${idOffs},${idLens}={${offsets.join(",")}},{${lengths.join(",")}}`,
    `local ${idPlain},${idCache},${idSt}={},{},${vaultKey}`,
    `for ${idIdx}=1,${totalBytes} do`,
    `local j=${idIdx}-1 local o=j*4+1`,
    `local a,b,c,d=${idByte}(${idBlob},o,o+3)`,
    `local v=((${idLut}[a]-j)%4)*64+((${idLut}[b]-j-1)%4)*16+((${idLut}[c]-j-2)%4)*4+((${idLut}[d]-j-3)%4)`,
    `${idSt}=(${idSt}*1664525+1013904223)%4294967296`,
    `${idPlain}[${idIdx}]=${idChar}((v-${idSt}%256)%256)`,
    `end`,
    `${idPlain}=table.concat(${idPlain})`,
    `${fnVaultGetter}=function(${idArg})`,
    `local ${idReal}=${idArg}-${indexXorMask}`,
    `local c=${idCache}[${idReal}]`,
    `if c~=nil then return c end`,
    `local s=${idOffs}[${idReal}]`,
    `c=${idSub}(${idPlain},s,s+${idLens}[${idReal}]-1)`,
    `${idCache}[${idReal}]=c`,
    `return c`,
    `end end`,
  ].join(" ");
}
