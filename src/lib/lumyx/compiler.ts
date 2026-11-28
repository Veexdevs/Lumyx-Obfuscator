import { CompoundOp, Expr, LValue, parseLuau, Stmt } from "./parser";

export type LogicalOp =
  | "MOVE"
  | "LOADNIL"
  | "LOADBOOL"
  | "LOADK"
  | "GETENV"
  | "SETENV"
  | "NEWCELL"
  | "GETCELL"
  | "SETCELL"
  | "GETUPVAL"
  | "SETUPVAL"
  | "NEWTABLE"
  | "GETTAB"
  | "SETTAB"
  | "GETPROP"
  | "SETPROP"
  | "SELF"
  | "SETLIST"
  | "UNM"
  | "NOT"
  | "LEN"
  | "TOSTR"
  | "ADD"
  | "SUB"
  | "MUL"
  | "DIV"
  | "IDIV"
  | "MOD"
  | "POW"
  | "CONCAT"
  | "EQ"
  | "NE"
  | "LT"
  | "LE"
  | "JMP"
  | "JMPF"
  | "JMPT"
  | "FORPREP"
  | "FORLOOP"
  | "TFORPREP"
  | "TFORLOOP"
  | "CLOSURE"
  | "CALL"
  | "VARARG"
  | "RETURN";

export interface VmInstruction {
  op: LogicalOp;
  a: number;
  b: number;
  c: number;
}

export type ConstantVal =
  | { kind: "number"; value: number }
  | { kind: "string"; bytes: Uint8Array };

export interface UpvalDesc {
  /** 1 = captures parent's register R[idx] (which holds a cell), 0 = captures parent's upval U[idx] */
  isLocal: 0 | 1;
  idx: number;
}

export interface CompiledProto {
  numParams: number;
  isVararg: boolean;
  maxRegs: number;
  constants: ConstantVal[];
  instructions: VmInstruction[];
  upvals: UpvalDesc[];
  protos: CompiledProto[];
}

const utf8Encoder = new TextEncoder();

// ============================================================================
// Pass 1: Lexical Scope & Upvalue Escape Analysis
// Identifies the exact AST local declarations captured by nested closures.
// We key captured status by (stmtRef/funcRef + slotIndex) via a WeakMap.
// ============================================================================

interface EscapeBinding {
  funcDepth: number;
  markCaptured: () => void;
}

export interface EscapeMap {
  capturedParams: WeakMap<object, Set<number>>;
  capturedLocals: WeakMap<Stmt, Set<number>>;
}

function analyzeEscapes(rootStmts: Stmt[]): EscapeMap {
  const capturedParams = new WeakMap<object, Set<number>>();
  const capturedLocals = new WeakMap<Stmt, Set<number>>();

  type Scope = Map<string, EscapeBinding>;
  const scopes: Scope[] = [new Map()];

  const pushScope = () => scopes.push(new Map());
  const popScope = () => scopes.pop();

  const declareInCurrentScope = (
    name: string,
    funcDepth: number,
    markCaptured: () => void
  ) => {
    scopes[scopes.length - 1].set(name, { funcDepth, markCaptured });
  };

  const useVar = (name: string, curFuncDepth: number) => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      const b = scopes[s].get(name);
      if (b) {
        if (b.funcDepth < curFuncDepth) {
          b.markCaptured();
        }
        return;
      }
    }
  };

  const visitFunc = (
    ownerNode: object,
    params: string[],
    body: Stmt[],
    funcDepth: number
  ) => {
    pushScope();
    params.forEach((p, idx) => {
      declareInCurrentScope(p, funcDepth, () => {
        let set = capturedParams.get(ownerNode);
        if (!set) {
          set = new Set();
          capturedParams.set(ownerNode, set);
        }
        set.add(idx);
      });
    });
    visitBlock(body, funcDepth);
    popScope();
  };

  const visitExpr = (expr: Expr, fd: number): void => {
    switch (expr.kind) {
      case "var":
        useVar(expr.name, fd);
        break;
      case "paren":
        visitExpr(expr.expr, fd);
        break;
      case "unop":
        visitExpr(expr.arg, fd);
        break;
      case "binop":
        visitExpr(expr.left, fd);
        visitExpr(expr.right, fd);
        break;
      case "member":
        visitExpr(expr.object, fd);
        break;
      case "index":
        visitExpr(expr.object, fd);
        visitExpr(expr.index, fd);
        break;
      case "call":
        visitExpr(expr.callee, fd);
        for (const a of expr.args) visitExpr(a, fd);
        break;
      case "method_call":
        visitExpr(expr.object, fd);
        for (const a of expr.args) visitExpr(a, fd);
        break;
      case "table":
        for (const f of expr.fields) {
          if (f.kind === "general") visitExpr(f.key, fd);
          visitExpr(f.value, fd);
        }
        break;
      case "func":
        visitFunc(expr, expr.params, expr.body, fd + 1);
        break;
      case "if_expr":
        for (const br of expr.branches) {
          visitExpr(br.cond, fd);
          visitExpr(br.value, fd);
        }
        visitExpr(expr.elseValue, fd);
        break;
      case "interp":
        for (const e of expr.exprs) visitExpr(e, fd);
        break;
    }
  };

  const visitLValue = (lv: LValue, fd: number) => {
    if (lv.kind === "var") useVar(lv.name, fd);
    else if (lv.kind === "member") visitExpr(lv.object, fd);
    else {
      visitExpr(lv.object, fd);
      visitExpr(lv.index, fd);
    }
  };

  const markStmtSlot = (stmt: Stmt, idx: number) => {
    let set = capturedLocals.get(stmt);
    if (!set) {
      set = new Set();
      capturedLocals.set(stmt, set);
    }
    set.add(idx);
  };

  const visitStmt = (stmt: Stmt, fd: number): void => {
    switch (stmt.kind) {
      case "local": {
        // RHS evaluated BEFORE new locals enter scope
        for (const v of stmt.values) visitExpr(v, fd);
        stmt.names.forEach((name, idx) => {
          declareInCurrentScope(name, fd, () => markStmtSlot(stmt, idx));
        });
        break;
      }
      case "local_func": {
        // Local function name enters scope BEFORE its body
        declareInCurrentScope(stmt.name, fd, () => markStmtSlot(stmt, 0));
        visitFunc(stmt, stmt.params, stmt.body, fd + 1);
        break;
      }
      case "assign": {
        for (const t of stmt.targets) visitLValue(t, fd);
        for (const v of stmt.values) visitExpr(v, fd);
        break;
      }
      case "compound": {
        visitLValue(stmt.target, fd);
        visitExpr(stmt.value, fd);
        break;
      }
      case "expr_stmt":
        visitExpr(stmt.expr, fd);
        break;
      case "do":
        pushScope();
        visitBlock(stmt.body, fd);
        popScope();
        break;
      case "while":
        visitExpr(stmt.cond, fd);
        pushScope();
        visitBlock(stmt.body, fd);
        popScope();
        break;
      case "repeat":
        // In Lua/Luau, repeat body locals ARE in scope inside `until cond`!
        pushScope();
        visitBlock(stmt.body, fd);
        visitExpr(stmt.cond, fd);
        popScope();
        break;
      case "if":
        for (const br of stmt.branches) {
          visitExpr(br.cond, fd);
          pushScope();
          visitBlock(br.body, fd);
          popScope();
        }
        if (stmt.elseBody) {
          pushScope();
          visitBlock(stmt.elseBody, fd);
          popScope();
        }
        break;
      case "for_num":
        visitExpr(stmt.init, fd);
        visitExpr(stmt.limit, fd);
        if (stmt.step) visitExpr(stmt.step, fd);
        pushScope();
        declareInCurrentScope(stmt.varName, fd, () => markStmtSlot(stmt, 0));
        visitBlock(stmt.body, fd);
        popScope();
        break;
      case "for_in":
        for (const it of stmt.iterators) visitExpr(it, fd);
        pushScope();
        stmt.names.forEach((n, idx) => {
          declareInCurrentScope(n, fd, () => markStmtSlot(stmt, idx));
        });
        visitBlock(stmt.body, fd);
        popScope();
        break;
      case "return":
        for (const v of stmt.values) visitExpr(v, fd);
        break;
    }
  };

  const visitBlock = (stmts: Stmt[], fd: number) => {
    for (const st of stmts) visitStmt(st, fd);
  };

  visitBlock(rootStmts, 0);
  return { capturedParams, capturedLocals };
}

// ============================================================================
// Pass 2: 1-Based Register-Allocated Bytecode Compiler
// ============================================================================

interface LocalSym {
  name: string;
  reg: number;
  isCell: boolean;
}

interface BlockMark {
  localCount: number;
  localTop: number;
}

interface LoopCtx {
  breakJumps: number[];
  continueJumps: number[];
}

class ProtoBuilder {
  readonly parent: ProtoBuilder | null;
  readonly escapes: EscapeMap;
  readonly numParams: number;
  readonly isVararg: boolean;

  constants: ConstantVal[] = [];
  private numConstMap = new Map<string, number>();
  private strConstMap = new Map<string, number>();

  instructions: VmInstruction[] = [];
  upvals: UpvalDesc[] = [];
  private upvalKeyMap = new Map<string, number>();
  protos: CompiledProto[] = [];

  locals: LocalSym[] = [];
  blocks: BlockMark[] = [];
  loops: LoopCtx[] = [];
  localTop = 0;
  regTop = 0;

  readonly usedOps: Set<LogicalOp>;

  constructor(
    parent: ProtoBuilder | null,
    escapes: EscapeMap,
    usedOps: Set<LogicalOp>,
    numParams: number,
    isVararg: boolean
  ) {
    this.parent = parent;
    this.escapes = escapes;
    this.usedOps = usedOps;
    this.numParams = numParams;
    this.isVararg = isVararg;
  }

  emit(op: LogicalOp, a = 0, b = 0, c = 0): number {
    this.usedOps.add(op);
    this.instructions.push({ op, a, b, c });
    return this.instructions.length; // 1-based PC
  }

  currentPc(): number {
    return this.instructions.length;
  }

  nextPc(): number {
    return this.instructions.length + 1;
  }

  patchB(instrPc1Based: number, targetPc1Based: number): void {
    this.instructions[instrPc1Based - 1].b = targetPc1Based;
  }

  allocTemp(count = 1): number {
    const start = this.regTop + 1;
    this.regTop += count;
    return start;
  }

  resetTemps(): void {
    if (this.regTop < this.localTop) {
      this.regTop = this.localTop;
    } else {
      this.regTop = this.localTop;
    }
  }

  pushBlock(): void {
    this.blocks.push({
      localCount: this.locals.length,
      localTop: this.localTop,
    });
  }

  popBlock(): void {
    const mark = this.blocks.pop()!;
    this.locals.length = mark.localCount;
    this.localTop = mark.localTop;
    this.regTop = this.localTop;
  }

  bindLocal(name: string, reg: number, isCell: boolean): void {
    this.locals.push({ name, reg, isCell });
    if (reg > this.localTop) this.localTop = reg;
    if (this.regTop < this.localTop) this.regTop = this.localTop;
  }

  findLocal(name: string): LocalSym | null {
    for (let i = this.locals.length - 1; i >= 0; i--) {
      if (this.locals[i].name === name) return this.locals[i];
    }
    return null;
  }

  resolveUpval(name: string): number | null {
    if (!this.parent) return null;

    const parentLocal = this.parent.findLocal(name);
    if (parentLocal) {
      const key = `L:${parentLocal.reg}`;
      const existing = this.upvalKeyMap.get(key);
      if (existing !== undefined) return existing;
      this.upvals.push({ isLocal: 1, idx: parentLocal.reg });
      const idx1Based = this.upvals.length;
      this.upvalKeyMap.set(key, idx1Based);
      return idx1Based;
    }

    const parentUpval = this.parent.resolveUpval(name);
    if (parentUpval !== null) {
      const key = `U:${parentUpval}`;
      const existing = this.upvalKeyMap.get(key);
      if (existing !== undefined) return existing;
      this.upvals.push({ isLocal: 0, idx: parentUpval });
      const idx1Based = this.upvals.length;
      this.upvalKeyMap.set(key, idx1Based);
      return idx1Based;
    }

    return null;
  }

  addNumberConst(val: number): number {
    // Distinguish -0 from +0
    const key = Object.is(val, -0) ? "-0" : String(val);
    const existing = this.numConstMap.get(key);
    if (existing !== undefined) return existing;
    this.constants.push({ kind: "number", value: val });
    const idx = this.constants.length; // 1-based
    this.numConstMap.set(key, idx);
    return idx;
  }

  addBytesConst(bytes: Uint8Array): number {
    let key = "";
    for (let i = 0; i < bytes.length; i++) {
      key += String.fromCharCode(bytes[i]);
    }
    const existing = this.strConstMap.get(key);
    if (existing !== undefined) return existing;
    this.constants.push({ kind: "string", bytes });
    const idx = this.constants.length; // 1-based
    this.strConstMap.set(key, idx);
    return idx;
  }

  addStringConst(str: string): number {
    return this.addBytesConst(utf8Encoder.encode(str));
  }

  isOpenMultretExpr(expr: Expr): boolean {
    // Note: ParenExpr `(f())` explicitly forces 1 value!
    return (
      expr.kind === "call" ||
      expr.kind === "method_call" ||
      expr.kind === "vararg"
    );
  }

  /**
   * Compiles an expression list into contiguous registers `baseReg .. baseReg + needed - 1`
   * when `needed >= 0`, OR with open trailing MULTRET when `needed === -1` (returns fixed count before open tail, or -2 if no open tail).
   */
  compileFixedExprList(exprs: Expr[], baseReg: number, needed: number): void {
    if (needed === 0) {
      for (const e of exprs) {
        const tmp = this.allocTemp();
        this.compileExprTo(e, tmp, 0);
      }
      return;
    }

    if (exprs.length === 0) {
      this.emit("LOADNIL", baseReg, baseReg + needed - 1, 0);
      return;
    }

    const lastIdx = exprs.length - 1;
    for (let i = 0; i < lastIdx; i++) {
      if (i < needed) {
        this.compileExprTo(exprs[i], baseReg + i, 1);
      } else {
        const tmp = this.allocTemp();
        this.compileExprTo(exprs[i], tmp, 0);
      }
    }

    const lastExpr = exprs[lastIdx];
    if (lastIdx < needed) {
      const rem = needed - lastIdx;
      if (rem > 1 && this.isOpenMultretExpr(lastExpr)) {
        this.compileExprTo(lastExpr, baseReg + lastIdx, rem);
      } else {
        this.compileExprTo(lastExpr, baseReg + lastIdx, 1);
        if (rem > 1) {
          this.emit("LOADNIL", baseReg + lastIdx + 1, baseReg + needed - 1, 0);
        }
      }
    } else {
      const tmp = this.allocTemp();
      this.compileExprTo(lastExpr, tmp, 0);
    }
  }

  /**
   * Compiles `expr` placing `nResults` (`0`, `1`, `k > 1`, or `-1` MULTRET) starting at `dst`.
   */
  compileExprTo(expr: Expr, dst: number, nResults = 1): void {
    const savedRegTop = this.regTop;
    if (dst > this.regTop) this.regTop = dst;

    switch (expr.kind) {
      case "nil": {
        if (nResults !== 0) {
          const count = nResults > 1 ? nResults : 1;
          this.emit("LOADNIL", dst, dst + count - 1, 0);
        }
        break;
      }

      case "bool": {
        if (nResults !== 0) {
          this.emit("LOADBOOL", dst, expr.value ? 1 : 0, 0);
          if (nResults > 1) this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "number": {
        if (nResults !== 0) {
          const k = this.addNumberConst(expr.value);
          this.emit("LOADK", dst, k, 0);
          if (nResults > 1) this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "string": {
        if (nResults !== 0) {
          const k = this.addBytesConst(expr.bytes);
          this.emit("LOADK", dst, k, 0);
          if (nResults > 1) this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "paren": {
        // `(e)` truncates multi-return to exactly 1 value!
        this.compileExprTo(expr.expr, dst, nResults === 0 ? 0 : 1);
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "vararg": {
        if (nResults === 0) break;
        if (nResults === -1) {
          this.emit("VARARG", dst, -1, 0);
        } else {
          this.emit("VARARG", dst, nResults, 0);
        }
        break;
      }

      case "var": {
        if (nResults === 0) break;
        const loc = this.findLocal(expr.name);
        if (loc) {
          if (loc.isCell) {
            this.emit("GETCELL", dst, loc.reg, 0);
          } else if (loc.reg !== dst) {
            this.emit("MOVE", dst, loc.reg, 0);
          }
        } else {
          const up = this.resolveUpval(expr.name);
          if (up !== null) {
            this.emit("GETUPVAL", dst, up, 0);
          } else {
            const k = this.addStringConst(expr.name);
            this.emit("GETENV", dst, k, 0);
          }
        }
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "member": {
        const objReg = this.allocTemp();
        this.compileExprTo(expr.object, objReg, 1);
        const k = this.addStringConst(expr.prop);
        this.emit("GETPROP", dst, objReg, k);
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "index": {
        const objReg = this.allocTemp();
        const keyReg = this.allocTemp();
        this.compileExprTo(expr.object, objReg, 1);
        this.compileExprTo(expr.index, keyReg, 1);
        this.emit("GETTAB", dst, objReg, keyReg);
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "unop": {
        const argReg = this.allocTemp();
        this.compileExprTo(expr.arg, argReg, 1);
        const opMap: Record<"-" | "not" | "#", LogicalOp> = {
          "-": "UNM",
          not: "NOT",
          "#": "LEN",
        };
        this.emit(opMap[expr.op], dst, argReg, 0);
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "binop": {
        if (expr.op === "and") {
          this.compileExprTo(expr.left, dst, 1);
          const jmpPc = this.emit("JMPF", dst, 0, 0);
          this.compileExprTo(expr.right, dst, 1);
          this.patchB(jmpPc, this.nextPc());
        } else if (expr.op === "or") {
          this.compileExprTo(expr.left, dst, 1);
          const jmpPc = this.emit("JMPT", dst, 0, 0);
          this.compileExprTo(expr.right, dst, 1);
          this.patchB(jmpPc, this.nextPc());
        } else {
          const lReg = this.allocTemp();
          const rReg = this.allocTemp();
          this.compileExprTo(expr.left, lReg, 1);
          this.compileExprTo(expr.right, rReg, 1);
          switch (expr.op) {
            case "+":
              this.emit("ADD", dst, lReg, rReg);
              break;
            case "-":
              this.emit("SUB", dst, lReg, rReg);
              break;
            case "*":
              this.emit("MUL", dst, lReg, rReg);
              break;
            case "/":
              this.emit("DIV", dst, lReg, rReg);
              break;
            case "//":
              this.emit("IDIV", dst, lReg, rReg);
              break;
            case "%":
              this.emit("MOD", dst, lReg, rReg);
              break;
            case "^":
              this.emit("POW", dst, lReg, rReg);
              break;
            case "..":
              this.emit("CONCAT", dst, lReg, rReg);
              break;
            case "==":
              this.emit("EQ", dst, lReg, rReg);
              break;
            case "~=":
              this.emit("NE", dst, lReg, rReg);
              break;
            case "<":
              this.emit("LT", dst, lReg, rReg);
              break;
            case "<=":
              this.emit("LE", dst, lReg, rReg);
              break;
            case ">":
              this.emit("LT", dst, rReg, lReg);
              break;
            case ">=":
              this.emit("LE", dst, rReg, lReg);
              break;
          }
        }
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "if_expr": {
        const endJumps: number[] = [];
        for (const br of expr.branches) {
          const cReg = this.allocTemp();
          this.compileExprTo(br.cond, cReg, 1);
          const falseJmp = this.emit("JMPF", cReg, 0, 0);
          this.compileExprTo(br.value, dst, 1);
          endJumps.push(this.emit("JMP", 0, 0, 0));
          this.patchB(falseJmp, this.nextPc());
        }
        this.compileExprTo(expr.elseValue, dst, 1);
        const endTarget = this.nextPc();
        for (const j of endJumps) this.patchB(j, endTarget);
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "interp": {
        // Desugar `seg0{e0}seg1{e1}...segN` into tostring() + CONCAT
        const parts: number[] = [];
        for (let i = 0; i < expr.segments.length; i++) {
          const seg = expr.segments[i];
          if (seg.length > 0 || (expr.exprs.length === 0 && i === 0)) {
            const r = this.allocTemp();
            const k = this.addBytesConst(seg);
            this.emit("LOADK", r, k, 0);
            parts.push(r);
          }
          if (i < expr.exprs.length) {
            const rawR = this.allocTemp();
            this.compileExprTo(expr.exprs[i], rawR, 1);
            const strR = this.allocTemp();
            this.emit("TOSTR", strR, rawR, 0);
            parts.push(strR);
          }
        }
        if (parts.length === 0) {
          const k = this.addBytesConst(new Uint8Array(0));
          this.emit("LOADK", dst, k, 0);
        } else if (parts.length === 1) {
          if (parts[0] !== dst) this.emit("MOVE", dst, parts[0], 0);
        } else {
          let acc = parts[parts.length - 1];
          for (let i = parts.length - 2; i >= 0; i--) {
            const outReg = i === 0 ? dst : parts[i];
            this.emit("CONCAT", outReg, parts[i], acc);
            acc = outReg;
          }
        }
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "table": {
        // Build table in a temp above current uses if dst might be referenced, then move if needed
        const tblReg = this.allocTemp();
        this.emit("NEWTABLE", tblReg, 0, 0);

        let arrayIdx = 1;
        const nFields = expr.fields.length;

        for (let i = 0; i < nFields; i++) {
          const f = expr.fields[i];
          const isVeryLast = i === nFields - 1;
          if (f.kind === "record") {
            const vReg = this.allocTemp();
            this.compileExprTo(f.value, vReg, 1);
            const k = this.addStringConst(f.key);
            this.emit("SETPROP", tblReg, k, vReg);
            this.regTop = tblReg;
          } else if (f.kind === "general") {
            const kReg = this.allocTemp();
            const vReg = this.allocTemp();
            this.compileExprTo(f.key, kReg, 1);
            this.compileExprTo(f.value, vReg, 1);
            this.emit("SETTAB", tblReg, kReg, vReg);
            this.regTop = tblReg;
          } else {
          // Array positional element
            const elemReg = tblReg + 1;
            this.regTop = tblReg;
            if (isVeryLast && this.isOpenMultretExpr(f.value)) {
              this.compileExprTo(f.value, elemReg, -1);
              this.emit("SETLIST", tblReg, arrayIdx, -1);
              this.regTop = tblReg;
            } else {
              this.compileExprTo(f.value, elemReg, 1);
              this.emit("SETLIST", tblReg, arrayIdx, 1);
              arrayIdx++;
              this.regTop = tblReg;
            }
          }
        }

        if (tblReg !== dst && nResults !== 0) {
          this.emit("MOVE", dst, tblReg, 0);
        }
        if (nResults > 1) {
          this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
        }
        break;
      }

      case "func": {
        const childIdx = this.compileChildFunc(
          expr,
          expr.params,
          expr.isVararg,
          expr.body
        );
        if (nResults !== 0) {
          this.emit("CLOSURE", dst, childIdx, 0);
          if (nResults > 1) {
            this.emit("LOADNIL", dst + 1, dst + nResults - 1, 0);
          }
        }
        break;
      }

      case "call": {
        const callBase = dst >= savedRegTop + 1 ? dst : this.allocTemp();
        this.regTop = callBase - 1;
        this.compileExprTo(expr.callee, callBase, 1);

        const nArgs = expr.args.length;
        let bOperand = nArgs;

        for (let i = 0; i < nArgs; i++) {
          const argReg = callBase + 1 + i;
          this.regTop = argReg - 1;
          const isLast = i === nArgs - 1;
          if (isLast && this.isOpenMultretExpr(expr.args[i])) {
            this.compileExprTo(expr.args[i], argReg, -1);
            bOperand = -1;
          } else {
            this.compileExprTo(expr.args[i], argReg, 1);
          }
        }

        this.emit("CALL", callBase, bOperand, nResults);
        if (callBase !== dst && nResults > 0) {
          for (let r = 0; r < nResults; r++) {
            this.emit("MOVE", dst + r, callBase + r, 0);
          }
        }
        break;
      }

      case "method_call": {
        const callBase = dst >= savedRegTop + 1 ? dst : this.allocTemp();
        const objTmp = callBase + 1;
        this.regTop = callBase;
        this.compileExprTo(expr.object, objTmp, 1);
        const kMethod = this.addStringConst(expr.method);
        this.emit("SELF", callBase, objTmp, kMethod);

        const nArgs = expr.args.length;
        let bOperand = 1 + nArgs;

        for (let i = 0; i < nArgs; i++) {
          const argReg = callBase + 2 + i;
          this.regTop = argReg - 1;
          const isLast = i === nArgs - 1;
          if (isLast && this.isOpenMultretExpr(expr.args[i])) {
            this.compileExprTo(expr.args[i], argReg, -1);
            bOperand = -1;
          } else {
            this.compileExprTo(expr.args[i], argReg, 1);
          }
        }

        this.emit("CALL", callBase, bOperand, nResults);
        if (callBase !== dst && nResults > 0) {
          for (let r = 0; r < nResults; r++) {
            this.emit("MOVE", dst + r, callBase + r, 0);
          }
        }
        break;
      }
    }

    if (nResults !== -1) {
      this.regTop = Math.max(
        savedRegTop,
        nResults > 0 ? dst + nResults - 1 : savedRegTop
      );
    }
  }

  storeVar(name: string, valReg: number): void {
    const loc = this.findLocal(name);
    if (loc) {
      if (loc.isCell) {
        this.emit("SETCELL", loc.reg, valReg, 0);
      } else if (loc.reg !== valReg) {
        this.emit("MOVE", loc.reg, valReg, 0);
      }
      return;
    }
    const up = this.resolveUpval(name);
    if (up !== null) {
      this.emit("SETUPVAL", valReg, up, 0);
      return;
    }
    const k = this.addStringConst(name);
    this.emit("SETENV", valReg, k, 0);
  }

  compileStmt(stmt: Stmt): void {
    this.resetTemps();

    switch (stmt.kind) {
      case "local": {
        const k = stmt.names.length;
        const baseNewReg = this.localTop + 1;
        this.regTop = this.localTop + k;
        this.compileFixedExprList(stmt.values, baseNewReg, k);

        const capSet = this.escapes.capturedLocals.get(stmt);
        for (let i = 0; i < k; i++) {
          const reg = baseNewReg + i;
          const isCap = capSet ? capSet.has(i) : false;
          if (isCap) {
            this.emit("NEWCELL", reg, reg, 0);
          }
          this.bindLocal(stmt.names[i], reg, isCap);
        }
        break;
      }

      case "local_func": {
        const reg = this.localTop + 1;
        const capSet = this.escapes.capturedLocals.get(stmt);
        const isCap = capSet ? capSet.has(0) : false;

        this.emit("LOADNIL", reg, reg, 0);
        if (isCap) {
          this.emit("NEWCELL", reg, reg, 0);
        }
        this.bindLocal(stmt.name, reg, isCap);

        const childIdx = this.compileChildFunc(
          stmt,
          stmt.params,
          stmt.isVararg,
          stmt.body
        );
        if (isCap) {
          const tmp = this.allocTemp();
          this.emit("CLOSURE", tmp, childIdx, 0);
          this.emit("SETCELL", reg, tmp, 0);
        } else {
          this.emit("CLOSURE", reg, childIdx, 0);
        }
        break;
      }

      case "assign": {
        const nTargets = stmt.targets.length;
        // Fast path for single variable/member/index assignment
        if (nTargets === 1 && stmt.values.length === 1) {
          const tgt = stmt.targets[0];
          const val = stmt.values[0];
          if (tgt.kind === "var") {
            const loc = this.findLocal(tgt.name);
            if (loc && !loc.isCell) {
              this.compileExprTo(val, loc.reg, 1);
            } else {
              const vReg = this.allocTemp();
              this.compileExprTo(val, vReg, 1);
              this.storeVar(tgt.name, vReg);
            }
            break;
          }
          if (tgt.kind === "member") {
            const oReg = this.allocTemp();
            const vReg = this.allocTemp();
            this.compileExprTo(tgt.object, oReg, 1);
            this.compileExprTo(val, vReg, 1);
            const k = this.addStringConst(tgt.prop);
            this.emit("SETPROP", oReg, k, vReg);
            break;
          }
          if (tgt.kind === "index") {
            const oReg = this.allocTemp();
            const kReg = this.allocTemp();
            const vReg = this.allocTemp();
            this.compileExprTo(tgt.object, oReg, 1);
            this.compileExprTo(tgt.index, kReg, 1);
            this.compileExprTo(val, vReg, 1);
            this.emit("SETTAB", oReg, kReg, vReg);
            break;
          }
        }

        // General multi-assignment: evaluate LHS object/key temps first, then RHS values, then assign
        const prepared = stmt.targets.map((tgt) => {
          if (tgt.kind === "var") {
            return { kind: "var" as const, name: tgt.name };
          }
          if (tgt.kind === "member") {
            const oReg = this.allocTemp();
            this.compileExprTo(tgt.object, oReg, 1);
            return { kind: "member" as const, oReg, prop: tgt.prop };
          }
          const oReg = this.allocTemp();
          const kReg = this.allocTemp();
          this.compileExprTo(tgt.object, oReg, 1);
          this.compileExprTo(tgt.index, kReg, 1);
          return { kind: "index" as const, oReg, kReg };
        });

        const valBase = this.allocTemp(nTargets);
        this.compileFixedExprList(stmt.values, valBase, nTargets);

        for (let i = 0; i < nTargets; i++) {
          const p = prepared[i];
          const vReg = valBase + i;
          if (p.kind === "var") {
            this.storeVar(p.name, vReg);
          } else if (p.kind === "member") {
            const k = this.addStringConst(p.prop);
            this.emit("SETPROP", p.oReg, k, vReg);
          } else {
            this.emit("SETTAB", p.oReg, p.kReg, vReg);
          }
        }
        break;
      }

      case "compound": {
        const opMap: Record<CompoundOp, LogicalOp> = {
          "+=": "ADD",
          "-=": "SUB",
          "*=": "MUL",
          "/=": "DIV",
          "//=": "IDIV",
          "%=": "MOD",
          "^=": "POW",
          "..=": "CONCAT",
        };
        const binOp = opMap[stmt.op];
        const tgt = stmt.target;

        if (tgt.kind === "var") {
          const lhsReg = this.allocTemp();
          this.compileExprTo({ kind: "var", name: tgt.name }, lhsReg, 1);
          const rhsReg = this.allocTemp();
          this.compileExprTo(stmt.value, rhsReg, 1);
          this.emit(binOp, lhsReg, lhsReg, rhsReg);
          this.storeVar(tgt.name, lhsReg);
        } else if (tgt.kind === "member") {
          // Evaluate object ONCE per Luau spec
          const oReg = this.allocTemp();
          this.compileExprTo(tgt.object, oReg, 1);
          const kProp = this.addStringConst(tgt.prop);
          const curReg = this.allocTemp();
          this.emit("GETPROP", curReg, oReg, kProp);
          const rhsReg = this.allocTemp();
          this.compileExprTo(stmt.value, rhsReg, 1);
          this.emit(binOp, curReg, curReg, rhsReg);
          this.emit("SETPROP", oReg, kProp, curReg);
        } else {
          // Evaluate object AND index ONCE per Luau spec
          const oReg = this.allocTemp();
          const kReg = this.allocTemp();
          this.compileExprTo(tgt.object, oReg, 1);
          this.compileExprTo(tgt.index, kReg, 1);
          const curReg = this.allocTemp();
          this.emit("GETTAB", curReg, oReg, kReg);
          const rhsReg = this.allocTemp();
          this.compileExprTo(stmt.value, rhsReg, 1);
          this.emit(binOp, curReg, curReg, rhsReg);
          this.emit("SETTAB", oReg, kReg, curReg);
        }
        break;
      }

      case "expr_stmt": {
        const tmp = this.allocTemp();
        this.compileExprTo(stmt.expr, tmp, 0);
        break;
      }

      case "do": {
        this.pushBlock();
        this.compileBlock(stmt.body);
        this.popBlock();
        break;
      }

      case "if": {
        const endJumps: number[] = [];
        for (let i = 0; i < stmt.branches.length; i++) {
          const br = stmt.branches[i];
          this.resetTemps();
          const cReg = this.allocTemp();
          this.compileExprTo(br.cond, cReg, 1);
          const falseJmp = this.emit("JMPF", cReg, 0, 0);

          this.pushBlock();
          this.compileBlock(br.body);
          this.popBlock();

          if (i < stmt.branches.length - 1 || stmt.elseBody) {
            endJumps.push(this.emit("JMP", 0, 0, 0));
          }
          this.patchB(falseJmp, this.nextPc());
        }
        if (stmt.elseBody) {
          this.pushBlock();
          this.compileBlock(stmt.elseBody);
          this.popBlock();
        }
        const endPc = this.nextPc();
        for (const j of endJumps) this.patchB(j, endPc);
        break;
      }

      case "while": {
        const condPc = this.nextPc();
        const cReg = this.allocTemp();
        this.compileExprTo(stmt.cond, cReg, 1);
        const exitJmp = this.emit("JMPF", cReg, 0, 0);

        const loopCtx: LoopCtx = { breakJumps: [], continueJumps: [] };
        this.loops.push(loopCtx);
        this.pushBlock();
        this.compileBlock(stmt.body);
        this.popBlock();
        this.loops.pop();

        for (const cj of loopCtx.continueJumps) this.patchB(cj, condPc);
        this.emit("JMP", 0, condPc, 0);
        const afterLoopPc = this.nextPc();
        this.patchB(exitJmp, afterLoopPc);
        for (const bj of loopCtx.breakJumps) this.patchB(bj, afterLoopPc);
        break;
      }

      case "repeat": {
        const startPc = this.nextPc();
        const loopCtx: LoopCtx = { breakJumps: [], continueJumps: [] };
        this.loops.push(loopCtx);
        // Keep block open across `until cond`!
        this.pushBlock();
        this.compileBlock(stmt.body);

        const condPc = this.nextPc();
        for (const cj of loopCtx.continueJumps) this.patchB(cj, condPc);

        this.resetTemps();
        const cReg = this.allocTemp();
        this.compileExprTo(stmt.cond, cReg, 1);
        this.emit("JMPF", cReg, startPc, 0);

        this.popBlock();
        this.loops.pop();

        const afterLoopPc = this.nextPc();
        for (const bj of loopCtx.breakJumps) this.patchB(bj, afterLoopPc);
        break;
      }

      case "for_num": {
        this.pushBlock();
        // Reserve 3 internal loop state registers + 1 user loop variable register
        const base = this.localTop + 1;
        this.localTop += 3;
        this.regTop = this.localTop;

        this.compileExprTo(stmt.init, base, 1);
        this.compileExprTo(stmt.limit, base + 1, 1);
        if (stmt.step) {
          this.compileExprTo(stmt.step, base + 2, 1);
        } else {
          const kOne = this.addNumberConst(1);
          this.emit("LOADK", base + 2, kOne, 0);
        }

        const prepPc = this.emit("FORPREP", base, 0, 0);
        const bodyPc = this.nextPc();

        const userReg = base + 3;
        const capSet = this.escapes.capturedLocals.get(stmt);
        const isCap = capSet ? capSet.has(0) : false;
        if (isCap) {
          this.emit("NEWCELL", userReg, base, 0);
        } else {
          this.emit("MOVE", userReg, base, 0);
        }
        this.bindLocal(stmt.varName, userReg, isCap);

        const loopCtx: LoopCtx = { breakJumps: [], continueJumps: [] };
        this.loops.push(loopCtx);
        this.compileBlock(stmt.body);
        this.loops.pop();

        const stepPc = this.nextPc();
        for (const cj of loopCtx.continueJumps) this.patchB(cj, stepPc);
        this.emit("FORLOOP", base, bodyPc, 0);

        const afterLoopPc = this.nextPc();
        this.patchB(prepPc, afterLoopPc);
        for (const bj of loopCtx.breakJumps) this.patchB(bj, afterLoopPc);
        this.popBlock();
        break;
      }

      case "for_in": {
        this.pushBlock();
        const base = this.localTop + 1;
        const nVars = stmt.names.length;
        this.localTop += 3;
        this.regTop = this.localTop;

        this.compileFixedExprList(stmt.iterators, base, 3);
        const prepPc = this.emit("TFORPREP", base, 0, 0);
        const bodyPc = this.nextPc();

        const capSet = this.escapes.capturedLocals.get(stmt);
        for (let i = 0; i < nVars; i++) {
          const vReg = base + 3 + i;
          const isCap = capSet ? capSet.has(i) : false;
          if (isCap) {
            this.emit("NEWCELL", vReg, vReg, 0);
          }
          this.bindLocal(stmt.names[i], vReg, isCap);
        }

        const loopCtx: LoopCtx = { breakJumps: [], continueJumps: [] };
        this.loops.push(loopCtx);
        this.compileBlock(stmt.body);
        this.loops.pop();

        const stepPc = this.nextPc();
        this.patchB(prepPc, stepPc);
        for (const cj of loopCtx.continueJumps) this.patchB(cj, stepPc);
        this.emit("TFORLOOP", base, bodyPc, nVars);

        const afterLoopPc = this.nextPc();
        for (const bj of loopCtx.breakJumps) this.patchB(bj, afterLoopPc);
        this.popBlock();
        break;
      }

      case "break": {
        if (this.loops.length === 0) {
          throw new Error("Erro Luau: 'break' fora de loop.");
        }
        const jmp = this.emit("JMP", 0, 0, 0);
        this.loops[this.loops.length - 1].breakJumps.push(jmp);
        break;
      }

      case "continue": {
        if (this.loops.length === 0) {
          throw new Error("Erro Luau: 'continue' fora de loop.");
        }
        const jmp = this.emit("JMP", 0, 0, 0);
        this.loops[this.loops.length - 1].continueJumps.push(jmp);
        break;
      }

      case "return": {
        const n = stmt.values.length;
        if (n === 0) {
          this.emit("RETURN", 0, 0, 0);
          break;
        }
        const retBase = this.allocTemp();
        const lastIdx = n - 1;
        for (let i = 0; i < lastIdx; i++) {
          const r = retBase + i;
          this.regTop = r - 1;
          this.compileExprTo(stmt.values[i], r, 1);
        }
        const lastR = retBase + lastIdx;
        this.regTop = lastR - 1;
        if (this.isOpenMultretExpr(stmt.values[lastIdx])) {
          this.compileExprTo(stmt.values[lastIdx], lastR, -1);
          this.emit("RETURN", retBase, -1, 0);
        } else {
          this.compileExprTo(stmt.values[lastIdx], lastR, 1);
          this.emit("RETURN", retBase, n, 0);
        }
        break;
      }
    }

    this.resetTemps();
  }

  compileBlock(stmts: Stmt[]): void {
    for (const st of stmts) {
      this.compileStmt(st);
    }
  }

  compileChildFunc(
    ownerNode: object,
    params: string[],
    isVararg: boolean,
    body: Stmt[]
  ): number {
    const child = new ProtoBuilder(
      this,
      this.escapes,
      this.usedOps,
      params.length,
      isVararg
    );

    const capParams = this.escapes.capturedParams.get(ownerNode);
    params.forEach((pName, idx) => {
      const reg = idx + 1; // 1-based parameter registers 1 .. numParams
      const isCap = capParams ? capParams.has(idx) : false;
      child.bindLocal(pName, reg, isCap);
      if (isCap) {
        child.emit("NEWCELL", reg, reg, 0);
      }
    });

    child.compileBlock(body);
    child.ensureTrailingReturn(body);

    this.protos.push(child.toProto());
    return this.protos.length; // 1-based child proto index
  }

  ensureTrailingReturn(topBody: Stmt[]): void {
    const endPc = this.instructions.length + 1;
    const hasJumpToEnd = this.instructions.some(
      (ins) =>
        (ins.op === "JMP" ||
          ins.op === "JMPF" ||
          ins.op === "JMPT" ||
          ins.op === "FORPREP") &&
        ins.b === endPc
    );
    const lastInstr = this.instructions[this.instructions.length - 1];
    const lastStmt = topBody[topBody.length - 1];
    if (
      hasJumpToEnd ||
      !lastInstr ||
      lastInstr.op !== "RETURN" ||
      !lastStmt ||
      lastStmt.kind !== "return"
    ) {
      this.emit("RETURN", 0, 0, 0);
    }
  }

  toProto(): CompiledProto {
    let maxRegs = Math.max(1, this.numParams, this.localTop);
    for (const ins of this.instructions) {
      const { op, a, b, c } = ins;
      let hi = 0;
      switch (op) {
        case "JMP":
          hi = 0;
          break;
        case "RETURN":
          hi = b === 0 ? 0 : b < 0 ? a : a + b - 1;
          break;
        case "LOADBOOL":
        case "LOADK":
        case "GETENV":
        case "SETENV":
        case "GETUPVAL":
        case "SETUPVAL":
        case "NEWTABLE":
        case "JMPF":
        case "JMPT":
        case "CLOSURE":
          hi = a;
          break;
        case "MOVE":
        case "LOADNIL":
        case "NEWCELL":
        case "GETCELL":
        case "SETCELL":
        case "UNM":
        case "NOT":
        case "LEN":
        case "TOSTR":
        case "GETPROP":
          hi = Math.max(a, b);
          break;
        case "SETPROP":
          hi = Math.max(a, c);
          break;
        case "GETTAB":
        case "SETTAB":
        case "ADD":
        case "SUB":
        case "MUL":
        case "DIV":
        case "IDIV":
        case "MOD":
        case "POW":
        case "CONCAT":
        case "EQ":
        case "NE":
        case "LT":
        case "LE":
          hi = Math.max(a, b, c);
          break;
        case "SELF":
          hi = Math.max(a + 1, b);
          break;
        case "SETLIST":
          hi = c > 0 ? a + c : a + 1;
          break;
        case "FORPREP":
        case "FORLOOP":
          hi = a + 3;
          break;
        case "TFORPREP":
          hi = a + 2;
          break;
        case "TFORLOOP":
          hi = a + 2 + c;
          break;
        case "CALL":
          hi = Math.max(a, b > 0 ? a + b : a + 1, c > 1 ? a + c - 1 : a);
          break;
        case "VARARG":
          hi = b > 1 ? a + b - 1 : a;
          break;
      }
      if (hi > maxRegs) maxRegs = hi;
    }

    return {
      numParams: this.numParams,
      isVararg: this.isVararg,
      maxRegs,
      constants: this.constants,
      instructions: this.instructions,
      upvals: this.upvals,
      protos: this.protos,
    };
  }
}

export interface CompilationOutput {
  rootProto: CompiledProto;
  usedOps: Set<LogicalOp>;
  totalInstructions: number;
  totalConstants: number;
  totalProtos: number;
}

function countStats(p: CompiledProto): {
  instr: number;
  consts: number;
  protos: number;
} {
  let instr = p.instructions.length;
  let consts = p.constants.length;
  let protos = 1;
  for (const child of p.protos) {
    const sub = countStats(child);
    instr += sub.instr;
    consts += sub.consts;
    protos += sub.protos;
  }
  return { instr, consts, protos };
}

export function compileLuauToBytecode(source: string): CompilationOutput {
  const ast = parseLuau(source);
  const escapes = analyzeEscapes(ast);
  const usedOps = new Set<LogicalOp>();

  // Top-level Luau chunk is always a variadic function `(...)` with 0 fixed params
  const root = new ProtoBuilder(null, escapes, usedOps, 0, true);
  root.compileBlock(ast);
  root.ensureTrailingReturn(ast);

  const rootProto = root.toProto();
  const stats = countStats(rootProto);

  return {
    rootProto,
    usedOps,
    totalInstructions: stats.instr,
    totalConstants: stats.consts,
    totalProtos: stats.protos,
  };
}
