import { LuauToken, tokenizeLuau } from "./lexer";

export type Expr =
  | { kind: "nil" }
  | { kind: "bool"; value: boolean }
  | { kind: "number"; value: number }
  | { kind: "string"; bytes: Uint8Array }
  | { kind: "vararg" }
  | { kind: "var"; name: string }
  | { kind: "paren"; expr: Expr }
  | { kind: "unop"; op: "-" | "not" | "#"; arg: Expr }
  | { kind: "binop"; op: BinOp; left: Expr; right: Expr }
  | { kind: "member"; object: Expr; prop: string }
  | { kind: "index"; object: Expr; index: Expr }
  | { kind: "call"; callee: Expr; args: Expr[] }
  | { kind: "method_call"; object: Expr; method: string; args: Expr[] }
  | { kind: "table"; fields: TableField[] }
  | { kind: "func"; params: string[]; isVararg: boolean; body: Stmt[] }
  | {
      kind: "if_expr";
      branches: { cond: Expr; value: Expr }[];
      elseValue: Expr;
    }
  | {
      kind: "interp";
      segments: Uint8Array[]; // length = exprs.length + 1
      exprs: Expr[];
    };

export type BinOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "//"
  | "%"
  | "^"
  | ".."
  | "=="
  | "~="
  | "<"
  | "<="
  | ">"
  | ">="
  | "and"
  | "or";

export type CompoundOp = "+=" | "-=" | "*=" | "/=" | "//=" | "%=" | "^=" | "..=";

export type TableField =
  | { kind: "array"; value: Expr }
  | { kind: "record"; key: string; value: Expr }
  | { kind: "general"; key: Expr; value: Expr };

export type LValue =
  | { kind: "var"; name: string }
  | { kind: "member"; object: Expr; prop: string }
  | { kind: "index"; object: Expr; index: Expr };

export type Stmt =
  | { kind: "local"; names: string[]; values: Expr[] }
  | {
      kind: "local_func";
      name: string;
      params: string[];
      isVararg: boolean;
      body: Stmt[];
    }
  | { kind: "assign"; targets: LValue[]; values: Expr[] }
  | { kind: "compound"; op: CompoundOp; target: LValue; value: Expr }
  | { kind: "expr_stmt"; expr: Expr }
  | { kind: "do"; body: Stmt[] }
  | { kind: "while"; cond: Expr; body: Stmt[] }
  | { kind: "repeat"; body: Stmt[]; cond: Expr }
  | {
      kind: "if";
      branches: { cond: Expr; body: Stmt[] }[];
      elseBody: Stmt[] | null;
    }
  | {
      kind: "for_num";
      varName: string;
      init: Expr;
      limit: Expr;
      step: Expr | null;
      body: Stmt[];
    }
  | {
      kind: "for_in";
      names: string[];
      iterators: Expr[];
      body: Stmt[];
    }
  | { kind: "return"; values: Expr[] }
  | { kind: "break" }
  | { kind: "continue" };

const COMPOUND_OPS = new Set<string>([
  "+=",
  "-=",
  "*=",
  "/=",
  "//=",
  "%=",
  "^=",
  "..=",
]);

const BLOCK_ENDERS = new Set(["end", "else", "elseif", "until"]);

function getBinOpInfo(op: string): { prec: number; rightAssoc: boolean } | null {
  switch (op) {
    case "or":
      return { prec: 1, rightAssoc: false };
    case "and":
      return { prec: 2, rightAssoc: false };
    case "<":
    case ">":
    case "<=":
    case ">=":
    case "~=":
    case "==":
      return { prec: 3, rightAssoc: false };
    case "..":
      return { prec: 4, rightAssoc: true };
    case "+":
    case "-":
      return { prec: 5, rightAssoc: false };
    case "*":
    case "/":
    case "//":
    case "%":
      return { prec: 6, rightAssoc: false };
    case "^":
      return { prec: 10, rightAssoc: true };
    default:
      return null;
  }
}

export function parseLuau(source: string): Stmt[] {
  const tokens = tokenizeLuau(source);
  let pos = 0;

  const peek = (offset = 0): LuauToken => {
    const idx = pos + offset;
    return idx < tokens.length ? tokens[idx] : tokens[tokens.length - 1];
  };

  const next = (): LuauToken => {
    const t = peek();
    if (pos < tokens.length - 1) pos++;
    return t;
  };

  const fail = (msg: string, tok = peek()): never => {
    throw new Error(
      `Erro de sintaxe Luau (linha ${tok.line}, col ${tok.col}): ${msg} (encontrado '${tok.raw || "EOF"}')`
    );
  };

  const isCodeTok = (t: LuauToken): boolean =>
    t.kind === "symbol" || t.kind === "keyword" || t.kind === "ident";

  const isSym = (t: LuauToken, raw: string): boolean =>
    t.kind === "symbol" && t.raw === raw;

  const matchRaw = (raw: string): boolean => {
    const t = peek();
    if (isCodeTok(t) && t.raw === raw) {
      next();
      return true;
    }
    return false;
  };

  const expectRaw = (raw: string): LuauToken => {
    const t = peek();
    if (isCodeTok(t) && t.raw === raw) {
      return next();
    }
    return fail(`esperado '${raw}'`, t);
  };

  const expectIdent = (): string => {
    const t = peek();
    if (t.kind === "ident") {
      next();
      return t.raw;
    }
    return fail("esperado identificador", t);
  };

  // --- Luau Type Annotation Erasure ---
  const skipTypeParams = () => {
    if (!matchRaw("<")) return;
    let depth = 1;
    while (depth > 0 && peek().kind !== "eof") {
      const r = next().raw;
      if (r === "<") depth++;
      else if (r === ">") depth--;
    }
  };

  const skipTypeAnnotation = (): void => {
    // Leading | or & in Luau union/intersection types
    while (peek().raw === "|" || peek().raw === "&") next();
    skipSingleTypeAtom();
    while (true) {
      if (matchRaw("?")) continue;
      if (matchRaw("|") || matchRaw("&")) {
        skipSingleTypeAtom();
        continue;
      }
      if (matchRaw("->")) {
        skipTypeAnnotation();
        continue;
      }
      break;
    }
  };

  const skipSingleTypeAtom = (): void => {
    const t = peek();
    if (t.kind === "ident" && t.raw === "typeof" && peek(1).raw === "(") {
      next();
      expectRaw("(");
      parseExpr();
      expectRaw(")");
      return;
    }
    if (t.raw === "<") {
      skipTypeParams();
      if (peek().raw === "(") {
        skipParenType();
        if (matchRaw("->")) skipTypeAnnotation();
      }
      return;
    }
    if (t.raw === "(") {
      skipParenType();
      if (matchRaw("->")) skipTypeAnnotation();
      return;
    }
    if (t.raw === "{") {
      next();
      while (peek().raw !== "}" && peek().kind !== "eof") {
        // Optional 'read' / 'write' modifier in Luau table types
        if (
          peek().kind === "ident" &&
          (peek().raw === "read" || peek().raw === "write") &&
          peek(1).raw !== ":" &&
          peek(1).raw !== "," &&
          peek(1).raw !== ";" &&
          peek(1).raw !== "}"
        ) {
          next();
        }
        if (matchRaw("[")) {
          skipTypeAnnotation();
          expectRaw("]");
          expectRaw(":");
          skipTypeAnnotation();
        } else if (peek().kind === "ident" && peek(1).raw === ":") {
          next();
          expectRaw(":");
          skipTypeAnnotation();
        } else {
          skipTypeAnnotation();
        }
        if (!matchRaw(",") && !matchRaw(";")) break;
      }
      expectRaw("}");
      return;
    }
    if (matchRaw("...")) {
      skipTypeAnnotation();
      return;
    }
    if (
      t.kind === "string" ||
      t.raw === "nil" ||
      t.raw === "true" ||
      t.raw === "false"
    ) {
      next();
      return;
    }
    if (t.kind === "ident") {
      next();
      while (matchRaw(".")) {
        expectIdent();
      }
      if (peek().raw === "<") {
        next();
        while (peek().raw !== ">" && peek().kind !== "eof") {
          skipTypeAnnotation();
          if (!matchRaw(",")) break;
        }
        expectRaw(">");
      }
      matchRaw("...");
      return;
    }
    fail("tipo Luau inválido", t);
  };

  const skipParenType = () => {
    expectRaw("(");
    while (peek().raw !== ")" && peek().kind !== "eof") {
      if (matchRaw("...")) {
        if (peek().raw !== ")" && peek().raw !== ",") {
          skipTypeAnnotation();
        }
      } else if (peek().kind === "ident" && peek(1).raw === ":") {
        next();
        expectRaw(":");
        skipTypeAnnotation();
      } else {
        skipTypeAnnotation();
      }
      if (!matchRaw(",")) break;
    }
    expectRaw(")");
  };

  // --- Function Parameters & Body ---
  const parseFuncBody = (implicitSelf = false): {
    params: string[];
    isVararg: boolean;
    body: Stmt[];
  } => {
    skipTypeParams();
    expectRaw("(");
    const params: string[] = [];
    if (implicitSelf) params.push("self");
    let isVararg = false;

    if (peek().raw !== ")") {
      while (true) {
        if (matchRaw("...")) {
          isVararg = true;
          if (matchRaw(":")) skipTypeAnnotation();
          break;
        }
        const pName = expectIdent();
        params.push(pName);
        if (matchRaw(":")) skipTypeAnnotation();
        if (!matchRaw(",")) break;
      }
    }
    expectRaw(")");
    if (matchRaw(":")) {
      skipTypeAnnotation();
    }
    const body = parseBlock();
    expectRaw("end");
    return { params, isVararg, body };
  };

  // --- Expressions ---
  const parseExpr = (minPrec = 1): Expr => {
    let left = parseUnaryExpr();

    while (true) {
      const tok = peek();
      if (!isCodeTok(tok)) break;
      if (isSym(tok, "::")) {
        next();
        skipTypeAnnotation();
        continue;
      }
      const info = getBinOpInfo(tok.raw);
      if (!info || info.prec < minPrec) break;

      const op = next().raw as BinOp;
      const nextMinPrec = info.rightAssoc ? info.prec : info.prec + 1;
      const right = parseExpr(nextMinPrec);
      left = { kind: "binop", op, left, right };
    }

    return left;
  };

  const parseUnaryExpr = (): Expr => {
    const tok = peek();
    if (
      (tok.kind === "keyword" && tok.raw === "not") ||
      (tok.kind === "symbol" && (tok.raw === "-" || tok.raw === "#"))
    ) {
      const op = next().raw as "-" | "not" | "#";
      // Unary binds looser than '^' (prec 10) and tighter than '*' (prec 6): prec 8
      const arg = parseExpr(8);
      return { kind: "unop", op, arg };
    }
    let expr = parseSuffixedExpr();
    while (isSym(peek(), "::")) {
      next();
      skipTypeAnnotation();
    }
    return expr;
  };

  const parseCallArgs = (): Expr[] => {
    const t = peek();
    if (isSym(t, "(")) {
      next();
      const args: Expr[] = [];
      if (!isSym(peek(), ")")) {
        args.push(parseExpr());
        while (matchRaw(",")) {
          args.push(parseExpr());
        }
      }
      expectRaw(")");
      return args;
    }
    if (t.kind === "string" || t.kind === "interp_simple") {
      next();
      return [{ kind: "string", bytes: t.bytes! }];
    }
    if (t.kind === "interp_begin") {
      return [parseInterpExpr()];
    }
    if (isSym(t, "{")) {
      return [parseTableExpr()];
    }
    return fail("esperado argumentos de função", t);
  };

  const canStartCallArgs = (t: LuauToken): boolean => {
    return (
      isSym(t, "(") ||
      isSym(t, "{") ||
      t.kind === "string" ||
      t.kind === "interp_simple" ||
      t.kind === "interp_begin"
    );
  };

  const parseTableExpr = (): Expr => {
    expectRaw("{");
    const fields: TableField[] = [];
    while (!isSym(peek(), "}") && peek().kind !== "eof") {
      if (matchRaw("[")) {
        const key = parseExpr();
        expectRaw("]");
        expectRaw("=");
        const value = parseExpr();
        fields.push({ kind: "general", key, value });
      } else if (peek().kind === "ident" && isSym(peek(1), "=")) {
        const key = expectIdent();
        expectRaw("=");
        const value = parseExpr();
        fields.push({ kind: "record", key, value });
      } else {
        const value = parseExpr();
        fields.push({ kind: "array", value });
      }
      if (!matchRaw(",") && !matchRaw(";")) break;
    }
    expectRaw("}");
    return { kind: "table", fields };
  };

  const parseInterpExpr = (): Expr => {
    const first = next(); // interp_begin
    const segments: Uint8Array[] = [first.bytes!];
    const exprs: Expr[] = [];

    while (true) {
      exprs.push(parseExpr());
      const sep = peek();
      if (sep.kind === "interp_mid") {
        next();
        segments.push(sep.bytes!);
        continue;
      }
      if (sep.kind === "interp_end") {
        next();
        segments.push(sep.bytes!);
        break;
      }
      fail("esperado '}' fechando expressão interpolada", sep);
    }

    return { kind: "interp", segments, exprs };
  };

  const parseIfExpr = (): Expr => {
    expectRaw("if");
    const branches: { cond: Expr; value: Expr }[] = [];
    const firstCond = parseExpr();
    expectRaw("then");
    const firstVal = parseExpr();
    branches.push({ cond: firstCond, value: firstVal });

    while (matchRaw("elseif")) {
      const c = parseExpr();
      expectRaw("then");
      const v = parseExpr();
      branches.push({ cond: c, value: v });
    }

    expectRaw("else");
    const elseValue = parseExpr();
    return { kind: "if_expr", branches, elseValue };
  };

  const parsePrimaryExpr = (): Expr => {
    const t = peek();

    if (t.kind === "keyword") {
      switch (t.raw) {
        case "nil":
          next();
          return { kind: "nil" };
        case "true":
          next();
          return { kind: "bool", value: true };
        case "false":
          next();
          return { kind: "bool", value: false };
        case "function": {
          next();
          const fn = parseFuncBody(false);
          return {
            kind: "func",
            params: fn.params,
            isVararg: fn.isVararg,
            body: fn.body,
          };
        }
        case "if":
          return parseIfExpr();
      }
    }

    if (t.kind === "number") {
      next();
      return { kind: "number", value: t.numValue! };
    }

    if (t.kind === "string" || t.kind === "interp_simple") {
      next();
      return { kind: "string", bytes: t.bytes! };
    }

    if (t.kind === "interp_begin") {
      return parseInterpExpr();
    }

    if (isSym(t, "...")) {
      next();
      return { kind: "vararg" };
    }

    if (isSym(t, "{")) {
      return parseTableExpr();
    }

    if (isSym(t, "(")) {
      next();
      const inner = parseExpr();
      expectRaw(")");
      return { kind: "paren", expr: inner };
    }

    if (t.kind === "ident") {
      next();
      return { kind: "var", name: t.raw };
    }

    return fail("expressão inesperada", t);
  };

  const parseSuffixedExpr = (): Expr => {
    let expr = parsePrimaryExpr();

    // Only certain primaries allow postfix chains directly in Lua/Luau,
    // though Luau allows postfix on parenthesized, var, table/call results, etc.
    while (true) {
      const t = peek();
      if (isSym(t, ".")) {
        next();
        // Allow identifier (or keyword property name in edge-case generated Luau if ident)
        const propTok = peek();
        if (propTok.kind === "ident" || propTok.kind === "keyword") {
          next();
          expr = { kind: "member", object: expr, prop: propTok.raw };
          continue;
        }
        fail("esperado nome da propriedade após '.'", propTok);
      }

      if (isSym(t, "[")) {
        // Distinguish index `[expr]` from long string `[[...]]` (already tokenized as kind === 'string')
        next();
        const idx = parseExpr();
        expectRaw("]");
        expr = { kind: "index", object: expr, index: idx };
        continue;
      }

      if (isSym(t, ":")) {
        next();
        const mTok = peek();
        if (mTok.kind !== "ident" && mTok.kind !== "keyword") {
          fail("esperado nome do método após ':'", mTok);
        }
        next();
        const args = parseCallArgs();
        expr = {
          kind: "method_call",
          object: expr,
          method: mTok.raw,
          args,
        };
        continue;
      }

      if (canStartCallArgs(t)) {
        const args = parseCallArgs();
        expr = { kind: "call", callee: expr, args };
        continue;
      }

      break;
    }

    return expr;
  };

  const parseExprList = (): Expr[] => {
    const list: Expr[] = [parseExpr()];
    while (matchRaw(",")) {
      list.push(parseExpr());
    }
    return list;
  };

  const toLValue = (expr: Expr, errTok: LuauToken): LValue => {
    if (expr.kind === "var") return { kind: "var", name: expr.name };
    if (expr.kind === "member") {
      return { kind: "member", object: expr.object, prop: expr.prop };
    }
    if (expr.kind === "index") {
      return { kind: "index", object: expr.object, index: expr.index };
    }
    return fail("alvo de atribuição inválido", errTok);
  };

  // --- Statements ---
  const skipAttributes = () => {
    while (peek().raw === "@") {
      next();
      if (peek().kind === "ident") next();
      if (peek().raw === "(") {
        next();
        let d = 1;
        while (d > 0 && peek().kind !== "eof") {
          const r = next().raw;
          if (r === "(") d++;
          else if (r === ")") d--;
        }
      }
    }
  };

  const isContextualContinueStmt = (): boolean => {
    const t = peek();
    if (t.kind !== "ident" || t.raw !== "continue") return false;
    const nxt = peek(1);
    if (
      nxt.raw === "=" ||
      nxt.raw === "," ||
      nxt.raw === "." ||
      nxt.raw === ":" ||
      nxt.raw === "[" ||
      nxt.raw === "(" ||
      nxt.raw === "{" ||
      nxt.kind === "string" ||
      COMPOUND_OPS.has(nxt.raw)
    ) {
      return false;
    }
    return true;
  };

  const isTypeAliasStmt = (): boolean => {
    const t0 = peek(0);
    const t1 = peek(1);
    const t2 = peek(2);
    if (
      t0.kind === "ident" &&
      t0.raw === "export" &&
      t1.kind === "ident" &&
      t1.raw === "type" &&
      t2.kind === "ident"
    ) {
      return true;
    }
    if (
      t0.kind === "ident" &&
      t0.raw === "type" &&
      t1.kind === "ident" &&
      (t2.raw === "=" || t2.raw === "<")
    ) {
      return true;
    }
    return false;
  };

  const parseStmt = (): Stmt | null => {
    while (matchRaw(";")) {
      // skip empty statements
    }

    const t = peek();
    if (t.kind === "eof" || (t.kind === "keyword" && BLOCK_ENDERS.has(t.raw))) {
      return null;
    }

    // Luau @native / @[attr] before function or local function
    if (t.raw === "@") {
      skipAttributes();
    }

    // Luau type / export type declaration (erased at compile time)
    if (isTypeAliasStmt()) {
      if (peek().raw === "export") next();
      expectRaw("type");
      expectIdent();
      skipTypeParams();
      expectRaw("=");
      skipTypeAnnotation();
      return parseStmt();
    }

    // Luau contextual 'continue'
    if (isContextualContinueStmt()) {
      next();
      return { kind: "continue" };
    }

    const cur = peek();
    if (cur.kind === "keyword") {
      switch (cur.raw) {
        case "local": {
          next();
          if (peek().raw === "@") skipAttributes();
          if (matchRaw("function")) {
            const name = expectIdent();
            const fn = parseFuncBody(false);
            return {
              kind: "local_func",
              name,
              params: fn.params,
              isVararg: fn.isVararg,
              body: fn.body,
            };
          }
          const names: string[] = [];
          while (true) {
            names.push(expectIdent());
            if (matchRaw(":")) skipTypeAnnotation();
            if (!matchRaw(",")) break;
          }
          const values = matchRaw("=") ? parseExprList() : [];
          return { kind: "local", names, values };
        }

        case "function": {
          next();
          const baseName = expectIdent();
          const chain: string[] = [];
          while (matchRaw(".")) {
            chain.push(expectIdent());
          }
          let methodName: string | null = null;
          if (matchRaw(":")) {
            methodName = expectIdent();
          }
          const fn = parseFuncBody(methodName !== null);
          const fnExpr: Expr = {
            kind: "func",
            params: fn.params,
            isVararg: fn.isVararg,
            body: fn.body,
          };

          if (chain.length === 0 && methodName === null) {
            return {
              kind: "assign",
              targets: [{ kind: "var", name: baseName }],
              values: [fnExpr],
            };
          }

          let obj: Expr = { kind: "var", name: baseName };
          for (let i = 0; i < chain.length - (methodName ? 0 : 1); i++) {
            obj = { kind: "member", object: obj, prop: chain[i] };
          }
          const finalProp = methodName ?? chain[chain.length - 1];
          return {
            kind: "assign",
            targets: [{ kind: "member", object: obj, prop: finalProp }],
            values: [fnExpr],
          };
        }

        case "if": {
          next();
          const branches: { cond: Expr; body: Stmt[] }[] = [];
          const cond = parseExpr();
          expectRaw("then");
          const body = parseBlock();
          branches.push({ cond, body });

          while (matchRaw("elseif")) {
            const c = parseExpr();
            expectRaw("then");
            const b = parseBlock();
            branches.push({ cond: c, body: b });
          }

          let elseBody: Stmt[] | null = null;
          if (matchRaw("else")) {
            elseBody = parseBlock();
          }
          expectRaw("end");
          return { kind: "if", branches, elseBody };
        }

        case "while": {
          next();
          const cond = parseExpr();
          expectRaw("do");
          const body = parseBlock();
          expectRaw("end");
          return { kind: "while", cond, body };
        }

        case "repeat": {
          next();
          const body = parseBlock();
          expectRaw("until");
          const cond = parseExpr();
          return { kind: "repeat", body, cond };
        }

        case "do": {
          next();
          const body = parseBlock();
          expectRaw("end");
          return { kind: "do", body };
        }

        case "for": {
          next();
          const firstName = expectIdent();
          if (matchRaw(":")) skipTypeAnnotation();
          if (matchRaw("=")) {
            const init = parseExpr();
            expectRaw(",");
            const limit = parseExpr();
            const step = matchRaw(",") ? parseExpr() : null;
            expectRaw("do");
            const body = parseBlock();
            expectRaw("end");
            return {
              kind: "for_num",
              varName: firstName,
              init,
              limit,
              step,
              body,
            };
          }

          const names: string[] = [firstName];
          while (matchRaw(",")) {
            names.push(expectIdent());
            if (matchRaw(":")) skipTypeAnnotation();
          }
          expectRaw("in");
          const iterators = parseExprList();
          expectRaw("do");
          const body = parseBlock();
          expectRaw("end");
          return { kind: "for_in", names, iterators, body };
        }

        case "return": {
          next();
          const nxt = peek();
          if (
            nxt.kind === "eof" ||
            nxt.raw === ";" ||
            (nxt.kind === "keyword" && BLOCK_ENDERS.has(nxt.raw))
          ) {
            matchRaw(";");
            return { kind: "return", values: [] };
          }
          const values = parseExprList();
          matchRaw(";");
          return { kind: "return", values };
        }

        case "break": {
          next();
          matchRaw(";");
          return { kind: "break" };
        }
      }
    }

    // Expression-led statement: Call, Compound Assignment, or Assignment
    const startTok = peek();
    const firstExpr = parseSuffixedExpr();

    if (COMPOUND_OPS.has(peek().raw)) {
      const op = next().raw as CompoundOp;
      const target = toLValue(firstExpr, startTok);
      const value = parseExpr();
      return { kind: "compound", op, target, value };
    }

    if (peek().raw === "=" || peek().raw === ",") {
      const targets: LValue[] = [toLValue(firstExpr, startTok)];
      while (matchRaw(",")) {
        const lTok = peek();
        const lExpr = parseSuffixedExpr();
        targets.push(toLValue(lExpr, lTok));
      }
      expectRaw("=");
      const values = parseExprList();
      return { kind: "assign", targets, values };
    }

    if (firstExpr.kind === "call" || firstExpr.kind === "method_call") {
      return { kind: "expr_stmt", expr: firstExpr };
    }

    return fail("instrução inválida (esperado atribuição ou chamada de função)", startTok);
  };

  const parseBlock = (): Stmt[] => {
    const stmts: Stmt[] = [];
    while (true) {
      const stmt = parseStmt();
      if (!stmt) break;
      stmts.push(stmt);
      if (
        stmt.kind === "return" ||
        stmt.kind === "break" ||
        stmt.kind === "continue"
      ) {
        // Optional trailing ';' already consumed; in Luau return/break/continue ends the block
        while (matchRaw(";")) {}
        break;
      }
    }
    return stmts;
  };

  const rootStmts = parseBlock();
  if (peek().kind !== "eof") {
    fail("token inesperado fora de bloco", peek());
  }
  return rootStmts;
}
