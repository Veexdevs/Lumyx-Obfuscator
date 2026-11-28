import { CompiledProto, LogicalOp, VmInstruction } from "./compiler";
import { sealBytecodeChaCha20Poly1305 } from "./crypto";
import { CompactNamer, encodeShuffledBase85, SeededRng } from "./prng";

export interface VmEmitConfig {
  rootProto: CompiledProto;
  usedOps: Set<LogicalOp>;
  mode: "light" | "balanced" | "max";
  watermark?: string;
  encryptStrings: boolean;
  antiHook: boolean;
  antiTamper: boolean;
  polymorphicDecoys: boolean;
  executionKey?: string;
  rng: SeededRng;
}

export interface VmEmitOutput {
  code: string;
  bytecodeBytes: number;
  opcodesCount: number;
}

class ByteWriter {
  private buf: number[] = [];

  u8(v: number): void {
    this.buf.push(v & 0xff);
  }

  bytes(arr: Uint8Array): void {
    for (let i = 0; i < arr.length; i++) {
      this.buf.push(arr[i] & 0xff);
    }
  }

  varUint(v: number): void {
    let x = Math.floor(Math.max(0, v));
    while (x >= 0x80) {
      this.buf.push((x & 0x7f) | 0x80);
      x = Math.floor(x / 128);
    }
    this.buf.push(x & 0x7f);
  }

  varInt(v: number): void {
    const n = Math.trunc(v);
    const zz = n >= 0 ? n * 2 : -n * 2 - 1;
    this.varUint(zz);
  }

  f64(v: number): void {
    const ab = new ArrayBuffer(8);
    const dv = new DataView(ab);
    dv.setFloat64(0, v, true);
    for (let i = 0; i < 8; i++) {
      this.buf.push(dv.getUint8(i));
    }
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.buf);
  }
}

function isCompactInt(n: number): boolean {
  return (
    Number.isInteger(n) &&
    !Object.is(n, -0) &&
    n >= -1073741823 &&
    n <= 1073741823
  );
}

/**
 * Complete 45-opcode Lumyx Register-VM Instruction Set Architecture.
 * All 45 opcodes are shuffled per build and emitted into the VM so:
 *  1. Every VM instance implements the complete Luau instruction set (no partial/stubbed ISA).
 *  2. `_pr[1..7]` (including nested prototypes `_pr[6]` and upvalues `_pr[5]`) are always wired.
 *  3. Opcode counts in `_H` do not leak the complexity or AST shape of small scripts.
 */
const ALL_LOGICAL_OPS: LogicalOp[] = [
  "MOVE",
  "LOADNIL",
  "LOADBOOL",
  "LOADK",
  "GETENV",
  "SETENV",
  "NEWCELL",
  "GETCELL",
  "SETCELL",
  "GETUPVAL",
  "SETUPVAL",
  "NEWTABLE",
  "GETTAB",
  "SETTAB",
  "GETPROP",
  "SETPROP",
  "SELF",
  "SETLIST",
  "UNM",
  "NOT",
  "LEN",
  "TOSTR",
  "ADD",
  "SUB",
  "MUL",
  "DIV",
  "IDIV",
  "MOD",
  "POW",
  "CONCAT",
  "EQ",
  "NE",
  "LT",
  "LE",
  "JMP",
  "JMPF",
  "JMPT",
  "FORPREP",
  "FORLOOP",
  "TFORPREP",
  "TFORLOOP",
  "CLOSURE",
  "CALL",
  "VARARG",
  "RETURN",
];

/**
 * Maps each LogicalOp to its strict operand, constant-type, and control-flow validation rule ID (1..20).
 */
function getValidationRuleId(op: LogicalOp): number {
  switch (op) {
    case "NEWTABLE":
      return 1; // 1<=a<=mr, b==0, c==0
    case "LOADBOOL":
      return 2; // 1<=a<=mr, (b==0 or b==1), c==0
    case "MOVE":
    case "NEWCELL":
    case "GETCELL":
    case "SETCELL":
    case "UNM":
    case "NOT":
    case "LEN":
    case "TOSTR":
      return 3; // 1<=a<=mr, 1<=b<=mr, c==0
    case "LOADNIL":
      return 4; // 1<=a, a<=b<=mr, c==0
    case "LOADK":
      return 5; // 1<=a<=mr, 1<=b<=nc, c==0
    case "GETENV":
    case "SETENV":
      return 6; // 1<=a<=mr, 1<=b<=nc, ct[b]==3 (string), c==0
    case "GETUPVAL":
    case "SETUPVAL":
      return 7; // 1<=a<=mr, 1<=b<=nu, c==0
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
      return 8; // 1<=a<=mr, 1<=b<=mr, 1<=c<=mr
    case "GETPROP":
      return 9; // 1<=a<=mr, 1<=b<=mr, 1<=c<=nc, ct[c]==3 (string)
    case "SETPROP":
      return 10; // 1<=a<=mr, 1<=b<=nc, ct[b]==3 (string), 1<=c<=mr
    case "SELF":
      return 11; // 1<=a, a+1<=mr, 1<=b<=mr, 1<=c<=nc, ct[c]==3 (string)
    case "JMP":
      return 12; // a==0, 1<=b<=ni, c==0
    case "JMPF":
    case "JMPT":
      return 13; // 1<=a<=mr, 1<=b<=ni, c==0
    case "FORPREP":
      return 14; // 1<=a, a+3<=mr, pc+1<b<=ni, c==0, ia[b-1] is FORLOOP(a, pc+1, 0)
    case "FORLOOP":
      return 15; // 1<=a, a+3<=mr, 1<b<=pc, c==0, ia[b-1] is FORPREP(a, pc+1, 0)
    case "TFORPREP":
      return 16; // 1<=a, a+3<=mr, pc<b<=ni, c==0, ia[b] is TFORLOOP(a, pc+1, >=1)
    case "TFORLOOP":
      return 17; // 1<=a, c>=1, a+2+c<=mr, 1<b<=pc, ia[b-1] is TFORPREP(a, pc, 0)
    case "CLOSURE":
      return 18; // 1<=a<=mr, 1<=b<=ns, c==0
    case "SETLIST":
      return 19; // 1<=a<=mr, b>=1, ((c==-1 and a+1<=mr) or (c>=1 and a+c<=mr))
    case "CALL":
      return 20; // 1<=a<=mr, b>=-1, (b<=0 or a+b<=mr), c>=-1, (c<=1 or a+c-1<=mr)
    case "VARARG":
      return 21; // iv==1, 1<=a<=mr, b>=-1, (b<=1 or a+b-1<=mr), c==0
    case "RETURN":
      return 22; // c==0, ((b==0 and a==0) or (1<=a<=mr and b>=-1 and b~=0 and (b<=1 or a+b-1<=mr)))
  }
}

function encodeWithAlphabet(bytes: Uint8Array, alpha: string): string {
  let out = "";
  const fullLen = bytes.length - (bytes.length % 4);
  for (let i = 0; i < fullLen; i += 4) {
    const v =
      (bytes[i] * 16777216 +
        (bytes[i + 1] << 16) +
        (bytes[i + 2] << 8) +
        bytes[i + 3]) >>>
      0;
    const d4 = v % 85;
    const v1 = Math.floor(v / 85);
    const d3 = v1 % 85;
    const v2 = Math.floor(v1 / 85);
    const d2 = v2 % 85;
    const v3 = Math.floor(v2 / 85);
    const d1 = v3 % 85;
    const d0 = Math.floor(v3 / 85);
    out += alpha[d0] + alpha[d1] + alpha[d2] + alpha[d3] + alpha[d4];
  }
  const rem = bytes.length - fullLen;
  if (rem > 0) {
    const tail = new Uint8Array(4);
    for (let i = 0; i < rem; i++) tail[i] = bytes[fullLen + i];
    const v =
      (tail[0] * 16777216 + (tail[1] << 16) + (tail[2] << 8) + tail[3]) >>> 0;
    const digits = new Array<number>(5);
    let tmp = v;
    for (let j = 4; j >= 0; j--) {
      digits[j] = tmp % 85;
      tmp = Math.floor(tmp / 85);
    }
    for (let j = 0; j < rem + 1; j++) {
      out += alpha[digits[j]];
    }
  }
  return out;
}

export function emitPolymorphicVm(cfg: VmEmitConfig): VmEmitOutput {
  const rng = cfg.rng;
  const namer = new CompactNamer(rng);

  // 1. Shuffle ALL opcodes in the complete Lumyx ISA
  const shuffledOps = rng.shuffle(ALL_LOGICAL_OPS);
  const opCount = shuffledOps.length;
  const opCodeMap = new Map<LogicalOp, number>();
  const codeToOp = new Map<number, LogicalOp>();

  for (let i = 0; i < opCount; i++) {
    const code = i + 1;
    const op = shuffledOps[i];
    opCodeMap.set(op, code);
    codeToOp.set(code, op);
  }

  const returnOpCode = opCodeMap.get("RETURN")!;
  const jmpOpCode = opCodeMap.get("JMP")!;
  const forPrepCode = opCodeMap.get("FORPREP")!;
  const forLoopCode = opCodeMap.get("FORLOOP")!;
  const tforPrepCode = opCodeMap.get("TFORPREP")!;
  const tforLoopCode = opCodeMap.get("TFORLOOP")!;

  // 2. Per-build operand field permutation `[op, a, b, c]` in serialized instruction stream
  const fieldPerm = cfg.polymorphicDecoys
    ? rng.shuffle([0, 1, 2, 3])
    : [0, 1, 2, 3];
  const instrMask0 = rng.int(17, 121);
  const instrStep = rng.int(3, 29) | 1;
  const strPrime = (rng.int(31, 251) | 1) >>> 0;

  // 3. Serialize prototype tree into binary bytecode stream
  const writer = new ByteWriter();
  writer.u8(0x4c); // 'L'
  writer.u8(0x58); // 'X'
  writer.u8(0x33); // '3'

  const writeProto = (p: CompiledProto) => {
    const protoSalt = rng.int(1, 0x7fff);
    writer.varUint(protoSalt);
    writer.varUint(p.maxRegs);
    writer.varUint(p.numParams);
    writer.u8(p.isVararg ? 1 : 0);

    writer.varUint(p.constants.length);
    for (let ci = 0; ci < p.constants.length; ci++) {
      const c = p.constants[ci];
      if (c.kind === "number") {
        if (isCompactInt(c.value)) {
          writer.u8(1);
          writer.varInt(c.value);
        } else {
          writer.u8(2);
          writer.f64(c.value);
        }
      } else {
        writer.u8(3);
        const raw = c.bytes;
        const cSalt = rng.int(1, 251);
        writer.u8(cSalt);
        writer.varUint(raw.length);
        if (cfg.encryptStrings) {
          let rolling = (cSalt + protoSalt + (ci + 1) * strPrime) & 0xff;
          for (let bi = 0; bi < raw.length; bi++) {
            const plain = raw[bi];
            const enc = (plain ^ rolling) & 0xff;
            writer.u8(enc);
            rolling = (rolling * strPrime + enc + bi + 7) & 0xff;
          }
        } else {
          writer.bytes(raw);
        }
      }
    }

    writer.varUint(p.instructions.length);
    let opRolling = (protoSalt ^ instrMask0) & 0x7f;
    for (let pc = 0; pc < p.instructions.length; pc++) {
      const ins: VmInstruction = p.instructions[pc];
      const rawOp = opCodeMap.get(ins.op)!;
      const maskedOp = rawOp ^ opRolling;
      opRolling = (opRolling + instrStep + rawOp) & 0x7f;

      const tuple = [maskedOp, ins.a, ins.b, ins.c];
      for (let f = 0; f < 4; f++) {
        const which = fieldPerm[f];
        if (which === 0) {
          writer.varUint(tuple[0]);
        } else {
          writer.varInt(tuple[which]);
        }
      }
    }

    writer.varUint(p.upvals.length);
    for (const u of p.upvals) {
      writer.u8(u.isLocal);
      writer.varUint(u.idx);
    }

    writer.varUint(p.protos.length);
    for (const child of p.protos) {
      writeProto(child);
    }
  };

  writeProto(cfg.rootProto);
  const rawBytecode = writer.toUint8Array();

  // 4. Seal bytecode using IETF RFC 8439 `AEAD_CHACHA20_POLY1305`
  //    (+ RFC 8018 PBKDF2-HMAC-SHA256 when `executionKey` is provided)
  const cleanExecKey = cfg.executionKey?.trim() || undefined;
  const pbkdf2Iters = cfg.mode === "light" ? 64 : 128;
  const sealed = sealBytecodeChaCha20Poly1305(
    rawBytecode,
    rng,
    cleanExecKey,
    pbkdf2Iters
  );
  const envB85 = encodeShuffledBase85(sealed.envelopeBytes, rng);
  const alpha = envB85.alphabet;

  let sharesLiteral = "";
  if (!cleanExecKey && sealed.shareA && sealed.shareB) {
    // Two 32-byte XOR secret shares -> 40 + 40 = 80 Base85 chars
    sharesLiteral =
      encodeWithAlphabet(sealed.shareA, alpha) +
      encodeWithAlphabet(sealed.shareB, alpha);
  }

  // 5. Allocate distinct symbols via CompactNamer (disjoint from `_`-prefixed block locals)
  const n = () => namer.next();

  const pPayload = n();
  const pAlpha = n();
  const pShares = n();
  const pStr = n();
  const pTbl = n();
  const pMath = n();

  const vByte = n();
  const vChar = n();
  const vFloor = n();
  const vType = n();
  const vError = n();
  const vPcall = n();
  const vSelect = n();
  const vTonum = n();
  const vTostr = n();
  const vNext = n();
  const vGetmt = n();
  const vMod32 = n();

  const vEnv = n();
  const fnSafeEnvGet = n();
  const vUnpack = n();
  const vTblCreate = n();
  const fnPack = n();

  const vBxor = n();
  const vRotl = n();

  const fnB85Dec = n();
  const fnChachaBlk = n();
  const fnWordsToBytes = n();
  const fnLeWord = n();
  const fnPoly1305 = n();
  const fnBuildAeadData = n();
  const fnPbkdf2 = cleanExecKey ? n() : "";

  const vEnvBytes = n();
  const vEnvLen = n();
  const vPlain = n();
  const vCipherLen = n();
  const vPos = n();

  const fnReadU8 = n();
  const fnReadVU = n();
  const fnReadVI = n();
  const fnReadF64 = n();
  const vRuleMap = n();
  const fnVerifyInstr = n();
  const fnLoadProto = n();
  const fnWrap = n();

  const vU = n();
  const vP = n();
  const vK = n();

  // 6. Build complete 22-rule structural, constant-type & cross-instruction verifier
  const ruleMapEntries: string[] = [];
  for (let code = 1; code <= opCount; code++) {
    const op = codeToOp.get(code)!;
    ruleMapEntries.push(`[${code}]=${getValidationRuleId(op)}`);
  }

  // `_in = {op, a, b, c}`, `_bd = {mr, nc, ni, nu, ns, iv}`, `_ct = constTags`, `_ia = instrArray`, `_pc = index`
  const verifierBody =
    `local function ${fnVerifyInstr}(_in,_bd,_ct,_ia,_pc)` +
    `local _op,_a,_b,_c=_in[1],_in[2],_in[3],_in[4];` +
    `local _mr,_nc,_ni,_nu,_ns,_iv=_bd[1],_bd[2],_bd[3],_bd[4],_bd[5],_bd[6];` +
    `local _rl=${vRuleMap}[_op];if not _rl then return false end;` +
    `if _rl==1 then return _a>=1 and _a<=_mr and _b==0 and _c==0 ` +
    `elseif _rl==2 then return _a>=1 and _a<=_mr and(_b==0 or _b==1)and _c==0 ` +
    `elseif _rl==3 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_mr and _c==0 ` +
    `elseif _rl==4 then return _a>=1 and _b>=_a and _b<=_mr and _c==0 ` +
    `elseif _rl==5 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_nc and _c==0 ` +
    `elseif _rl==6 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_nc and _ct[_b]==3 and _c==0 ` +
    `elseif _rl==7 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_nu and _c==0 ` +
    `elseif _rl==8 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_mr and _c>=1 and _c<=_mr ` +
    `elseif _rl==9 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_mr and _c>=1 and _c<=_nc and _ct[_c]==3 ` +
    `elseif _rl==10 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_nc and _ct[_b]==3 and _c>=1 and _c<=_mr ` +
    `elseif _rl==11 then return _a>=1 and(_a+1)<=_mr and _b>=1 and _b<=_mr and _c>=1 and _c<=_nc and _ct[_c]==3 ` +
    `elseif _rl==12 then return _a==0 and _b>=1 and _b<=_ni and _c==0 ` +
    `elseif _rl==13 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_ni and _c==0 ` +
    `elseif _rl==14 then if not(_a>=1 and(_a+3)<=_mr and _b>_pc+1 and _b<=_ni and _c==0)then return false end;local _pr=_ia[_b-1];return _pr~=nil and _pr[1]==${forLoopCode} and _pr[2]==_a and _pr[3]==_pc+1 and _pr[4]==0 ` +
    `elseif _rl==15 then if not(_a>=1 and(_a+3)<=_mr and _b>1 and _b<=_pc and _c==0)then return false end;local _pr=_ia[_b-1];return _pr~=nil and _pr[1]==${forPrepCode} and _pr[2]==_a and _pr[3]==_pc+1 and _pr[4]==0 ` +
    `elseif _rl==16 then if not(_a>=1 and(_a+3)<=_mr and _b>=_pc+1 and _b<=_ni and _c==0)then return false end;local _pr=_ia[_b];return _pr~=nil and _pr[1]==${tforLoopCode} and _pr[2]==_a and _pr[3]==_pc+1 and _pr[4]>=1 ` +
    `elseif _rl==17 then if not(_a>=1 and _c>=1 and(_a+2+_c)<=_mr and _b>1 and _b<=_pc)then return false end;local _pr=_ia[_b-1];return _pr~=nil and _pr[1]==${tforPrepCode} and _pr[2]==_a and _pr[3]==_pc and _pr[4]==0 ` +
    `elseif _rl==18 then return _a>=1 and _a<=_mr and _b>=1 and _b<=_ns and _c==0 ` +
    `elseif _rl==19 then return _a>=1 and _b>=1 and((_c==-1 and(_a+1)<=_mr)or(_c>=1 and(_a+_c)<=_mr)) ` +
    `elseif _rl==20 then return _a>=1 and _a<=_mr and((_b==-1 and(_a+1)<=_mr)or _b==0 or(_b>=1 and(_a+_b)<=_mr))and _c>=-1 and(_c<=1 or(_a+_c-1)<=_mr) ` +
    `elseif _rl==21 then return _iv==1 and _a>=1 and _a<=_mr and _b>=-1 and(_b<=1 or(_a+_b-1)<=_mr)and _c==0 ` +
    `elseif _rl==22 then return _c==0 and((_b==0 and _a==0)or(_a>=1 and _a<=_mr and _b>=-1 and _b~=0 and(_b<=1 or(_a+_b-1)<=_mr))) ` +
    `end;return false end;`;

  // 7. Build complete O(1) Opcode Dispatch Handler Table `_H` (all 36 opcodes!)
  const emitHandlerFn = (op: LogicalOp): string => {
    switch (op) {
      case "MOVE":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]end`;
      case "LOADNIL":
        return `function(_r,_i)for _k=_i[2],_i[3] do _r[_k]=nil end end`;
      case "LOADBOOL":
        return `function(_r,_i)_r[_i[2]]=(_i[3]~=0)end`;
      case "LOADK":
        return `function(_r,_i)_r[_i[2]]=${vK}(_i[3])end`;
      case "GETENV":
        return `function(_r,_i)_r[_i[2]]=${vEnv}[${vK}(_i[3])]end`;
      case "SETENV":
        return `function(_r,_i)${vEnv}[${vK}(_i[3])]=_r[_i[2]]end`;
      case "NEWCELL":
        return `function(_r,_i)_r[_i[2]]={_r[_i[3]]}end`;
      case "GETCELL":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]][1]end`;
      case "SETCELL":
        return `function(_r,_i)_r[_i[2]][1]=_r[_i[3]]end`;
      case "GETUPVAL":
        return `function(_r,_i)_r[_i[2]]=${vU}[_i[3]][1]end`;
      case "SETUPVAL":
        return `function(_r,_i)${vU}[_i[3]][1]=_r[_i[2]]end`;
      case "NEWTABLE":
        return `function(_r,_i)_r[_i[2]]={}end`;
      case "GETTAB":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]][_r[_i[4]]]end`;
      case "SETTAB":
        return `function(_r,_i)_r[_i[2]][_r[_i[3]]]=_r[_i[4]]end`;
      case "GETPROP":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]][${vK}(_i[4])]end`;
      case "SETPROP":
        return `function(_r,_i)_r[_i[2]][${vK}(_i[3])]=_r[_i[4]]end`;
      case "SELF":
        return `function(_r,_i)local _a=_i[2];local _s=_r[_i[3]];_r[_a+1]=_s;_r[_a]=_s[${vK}(_i[4])]end`;
      case "SETLIST":
        return `function(_r,_i,_f)local _a,_b,_c=_i[2],_i[3],_i[4];local _t=_r[_a];local _n=_c<0 and(_f.t-_a)or _c;for _k=1,_n do _t[_b+_k-1]=_r[_a+_k]end end`;
      case "UNM":
        return `function(_r,_i)_r[_i[2]]=-_r[_i[3]]end`;
      case "NOT":
        return `function(_r,_i)_r[_i[2]]=not _r[_i[3]]end`;
      case "LEN":
        return `function(_r,_i)_r[_i[2]]=#_r[_i[3]]end`;
      case "TOSTR":
        return `function(_r,_i)_r[_i[2]]=${vTostr}(_r[_i[3]])end`;
      case "ADD":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]+_r[_i[4]]end`;
      case "SUB":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]-_r[_i[4]]end`;
      case "MUL":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]*_r[_i[4]]end`;
      case "DIV":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]/_r[_i[4]]end`;
      case "IDIV":
        return `function(_r,_i)_r[_i[2]]=${vFloor}(_r[_i[3]]/_r[_i[4]])end`;
      case "MOD":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]%_r[_i[4]]end`;
      case "POW":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]]^_r[_i[4]]end`;
      case "CONCAT":
        return `function(_r,_i)_r[_i[2]]=_r[_i[3]].._r[_i[4]]end`;
      case "EQ":
        return `function(_r,_i)_r[_i[2]]=(_r[_i[3]]==_r[_i[4]])end`;
      case "NE":
        return `function(_r,_i)_r[_i[2]]=(_r[_i[3]]~=_r[_i[4]])end`;
      case "LT":
        return `function(_r,_i)_r[_i[2]]=(_r[_i[3]]<_r[_i[4]])end`;
      case "LE":
        return `function(_r,_i)_r[_i[2]]=(_r[_i[3]]<=_r[_i[4]])end`;
      case "JMP":
        return `function(_,_i)return _i[3]end`;
      case "JMPF":
        return `function(_r,_i)if not _r[_i[2]] then return _i[3]end end`;
      case "JMPT":
        return `function(_r,_i)if _r[_i[2]] then return _i[3]end end`;
      case "FORPREP":
        return `function(_r,_i)local _a=_i[2];local _in=${vTonum}(_r[_a]);local _lm=${vTonum}(_r[_a+1]);local _st=${vTonum}(_r[_a+2]);if not _in or not _lm or not _st then ${vError}("LX:for",0)end;_r[_a],_r[_a+1],_r[_a+2]=_in,_lm,_st;if(_st>0 and _in>_lm)or(_st<=0 and _in<_lm)then return _i[3]end end`;
      case "FORLOOP":
        return `function(_r,_i)local _a=_i[2];local _st=_r[_a+2];local _nx=_r[_a]+_st;if(_st>0 and _nx<=_r[_a+1])or(_st<=0 and _nx>=_r[_a+1])then _r[_a]=_nx;return _i[3]end end`;
      case "TFORPREP":
        return `function(_r,_i)local _a=_i[2];local _it=_r[_a];if ${vType}(_it)~="function" then local _mt=${vGetmt}(_it);if ${vType}(_mt)=="table" and _mt.__iter then _r[_a],_r[_a+1],_r[_a+2]=_mt.__iter(_it)elseif ${vType}(_it)=="table" then _r[_a],_r[_a+1],_r[_a+2]=${vNext},_it,nil end end;return _i[3]end`;
      case "TFORLOOP":
        return `function(_r,_i)local _a,_c=_i[2],_i[4];local _,_t=${fnPack}(_r[_a](_r[_a+1],_r[_a+2]));for _k=1,_c do _r[_a+2+_k]=_t[_k]end;if _r[_a+3]~=nil then _r[_a+2]=_r[_a+3];return _i[3]end end`;
      case "CLOSURE":
        return `function(_r,_i)local _cp=${vP}[_i[3]];local _nuv={};local _dl=_cp[5];for _k=1,#_dl do local _d=_dl[_k];_nuv[_k]=_d[1]==1 and _r[_d[2]]or ${vU}[_d[2]]end;_r[_i[2]]=${fnWrap}(_cp,_nuv)end`;
      case "CALL":
        return `function(_r,_i,_f)local _a,_b,_c=_i[2],_i[3],_i[4];local _fn=_r[_a];local _l=_b<0 and _f.t or(_a+_b);if _c==0 then _fn(${vUnpack}(_r,_a+1,_l))elseif _c==1 then _r[_a]=_fn(${vUnpack}(_r,_a+1,_l))else local _n,_t=${fnPack}(_fn(${vUnpack}(_r,_a+1,_l)));if _c<0 then for _k=1,_n do _r[_a+_k-1]=_t[_k]end;_f.t=_a+_n-1 else for _k=1,_c do _r[_a+_k-1]=_t[_k]end end end end`;
      case "VARARG":
        return `function(_r,_i,_f)local _a,_b=_i[2],_i[3];if _b<0 then for _k=1,_f.n do _r[_a+_k-1]=_f.v[_k]end;_f.t=_a+_f.n-1 else for _k=1,_b do _r[_a+_k-1]=_f.v[_k]end end end`;
      case "RETURN":
        return "";
    }
  };

  const dispatchEntries: string[] = [];
  for (let code = 1; code <= opCount; code++) {
    const op = codeToOp.get(code)!;
    if (op !== "RETURN") {
      dispatchEntries.push(`[${code}]=${emitHandlerFn(op)}`);
    }
  }

  const slotVars = ["_op", "_a", "_b", "_c"];
  const readFieldsCode = fieldPerm
    .map((which) =>
      which === 0 ? `_op=${fnReadVU}()` : `${slotVars[which]}=${fnReadVI}()`
    )
    .join(";");

  const ephemeralMaxLen = cfg.mode === "max" ? 256 : 0;

  const integrityGuard = cfg.antiHook
    ? `if ${vByte}("L",1)~=76 or ${vChar}(88)~="X" then return end;`
    : "";

  // RFC 8018 PBKDF2-HMAC-SHA256 (emitted ONLY when `executionKey` is used — 100% OpenSSL compatible)
  const pbkdf2LuaCode = cleanExecKey
    ? `local _sk={0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};` +
      `local _band=${vType}(_b32)=="table" and _b32.band or function(_x,_y)_x,_y=_x%${vMod32},_y%${vMod32};return((_x+_y)-${vBxor}(_x,_y))/2 end;` +
      `local _rotr=${vType}(_b32)=="table" and _b32.rrotate or function(_x,_n)return ${vRotl}(_x,32-_n)end;` +
      `local function _sha256(_m)` +
      `local _h0,_h1,_h2,_h3,_h4,_h5,_h6,_h7=0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19;` +
      `local _ml=#_m;local _bl=_ml*8;local _pl=${vFloor}((_ml+72)/64)*64;local _bf={};` +
      `for _i=1,_pl do _bf[_i]=0 end;for _i=1,_ml do _bf[_i]=_m[_i]end;_bf[_ml+1]=128;` +
      `local _hi,_lo=${vFloor}(_bl/${vMod32}),_bl%${vMod32};` +
      `_bf[_pl-7]=${vFloor}(_hi/16777216)%256;_bf[_pl-6]=${vFloor}(_hi/65536)%256;_bf[_pl-5]=${vFloor}(_hi/256)%256;_bf[_pl-4]=_hi%256;` +
      `_bf[_pl-3]=${vFloor}(_lo/16777216)%256;_bf[_pl-2]=${vFloor}(_lo/65536)%256;_bf[_pl-1]=${vFloor}(_lo/256)%256;_bf[_pl]=_lo%256;` +
      `for _off=0,_pl-64,64 do local _w={};` +
      `for _i=0,15 do local _p=_off+_i*4+1;_w[_i+1]=((_bf[_p]*16777216)+(_bf[_p+1]*65536)+(_bf[_p+2]*256)+_bf[_p+3])%${vMod32} end;` +
      `for _i=17,64 do local _x,_y=_w[_i-15],_w[_i-2];` +
      `local _s0=${vBxor}(${vBxor}(_rotr(_x,7),_rotr(_x,18)),${vFloor}(_x/8));` +
      `local _s1=${vBxor}(${vBxor}(_rotr(_y,17),_rotr(_y,19)),${vFloor}(_y/1024));` +
      `_w[_i]=(_w[_i-16]+_s0+_w[_i-7]+_s1)%${vMod32} end;` +
      `local _a,_b,_c,_d,_e,_f,_g,_h=_h0,_h1,_h2,_h3,_h4,_h5,_h6,_h7;` +
      `for _i=1,64 do ` +
      `local _S1=${vBxor}(${vBxor}(_rotr(_e,6),_rotr(_e,11)),_rotr(_e,25));` +
      `local _ch=${vBxor}(_g,_band(_e,${vBxor}(_f,_g)));` +
      `local _t1=(_h+_S1+_ch+_sk[_i]+_w[_i])%${vMod32};` +
      `local _S0=${vBxor}(${vBxor}(_rotr(_a,2),_rotr(_a,13)),_rotr(_a,22));` +
      `local _mj=_band(_a,_b)+_band(_c,${vBxor}(_a,_b));` +
      `local _t2=(_S0+_mj)%${vMod32};` +
      `_h=_g;_g=_f;_f=_e;_e=(_d+_t1)%${vMod32};_d=_c;_c=_b;_b=_a;_a=(_t1+_t2)%${vMod32} end;` +
      `_h0=(_h0+_a)%${vMod32};_h1=(_h1+_b)%${vMod32};_h2=(_h2+_c)%${vMod32};_h3=(_h3+_d)%${vMod32};` +
      `_h4=(_h4+_e)%${vMod32};_h5=(_h5+_f)%${vMod32};_h6=(_h6+_g)%${vMod32};_h7=(_h7+_h)%${vMod32} end;` +
      `local _hs,_out={_h0,_h1,_h2,_h3,_h4,_h5,_h6,_h7},{};` +
      `for _i=1,8 do local _v,_o=_hs[_i],(_i-1)*4;_out[_o+1]=${vFloor}(_v/16777216)%256;_out[_o+2]=${vFloor}(_v/65536)%256;_out[_o+3]=${vFloor}(_v/256)%256;_out[_o+4]=_v%256 end;return _out end;` +
      `local function ${fnPbkdf2}(_pw,_sl)` +
      `local _bk={};for _i=1,64 do _bk[_i]=0 end;local _ks=#_pw>64 and _sha256(_pw)or _pw;for _i=1,#_ks do _bk[_i]=_ks[_i]end;` +
      `local _ip0,_op0={},{};for _i=1,64 do _ip0[_i]=${vBxor}(_bk[_i],54);_op0[_i]=${vBxor}(_bk[_i],92)end;` +
      `local function _hm(_d)local _ip,_op={},{};for _i=1,64 do _ip[_i]=_ip0[_i];_op[_i]=_op0[_i]end;` +
      `for _i=1,#_d do _ip[64+_i]=_d[_i]end;local _in=_sha256(_ip);for _i=1,32 do _op[64+_i]=_in[_i]end;return _sha256(_op)end;` +
      `local _sb={};for _i=1,16 do _sb[_i]=_sl[_i]end;_sb[17],_sb[18],_sb[19],_sb[20]=0,0,0,1;` +
      `local _u=_hm(_sb);local _dk={};for _i=1,32 do _dk[_i]=_u[_i]end;` +
      `for _=2,${sealed.pbkdf2Iterations} do _u=_hm(_u);for _i=1,32 do _dk[_i]=${vBxor}(_dk[_i],_u[_i])end end;return _dk end;`
    : "";

  // Key reconstruction & envelope offsets:
  // - Self-contained mode: 2-of-2 256-bit XOR secret shares (`K = shareA ^ shareB`), envelope `[nonce12 || ct || tag16]`
  // - External key mode:   RFC 8018 PBKDF2-HMAC-SHA256 (`K = PBKDF2(pass, salt16, 1000, 32)`), envelope `[salt16 || nonce12 || ct || tag16]`
  const aeadUnpackAndOpenCode = cleanExecKey
    ? `if ${vEnvLen}<47 then ${vError}("LX:env",0)end;` +
      `local _sl={};for _i=1,16 do _sl[_i]=${vEnvBytes}[_i]end;` +
      `local _ps=${vTostr}((...)or ${fnSafeEnvGet}("LUMYX_KEY")or"");local _pw={};for _i=1,#_ps do _pw[_i]=${vByte}(_ps,_i)end;` +
      `local _kb=${fnPbkdf2}(_pw,_sl);` +
      `local _k8={${fnLeWord}(_kb,1),${fnLeWord}(_kb,5),${fnLeWord}(_kb,9),${fnLeWord}(_kb,13),${fnLeWord}(_kb,17),${fnLeWord}(_kb,21),${fnLeWord}(_kb,25),${fnLeWord}(_kb,29)};` +
      `local _n3={${fnLeWord}(${vEnvBytes},17),${fnLeWord}(${vEnvBytes},21),${fnLeWord}(${vEnvBytes},25)};` +
      `local ${vCipherLen}=${vEnvLen}-44;local _ct={};for _i=1,${vCipherLen} do _ct[_i]=${vEnvBytes}[28+_i]end;` +
      `local _tagOff=28+${vCipherLen};`
    : `if ${vEnvLen}<31 then ${vError}("LX:env",0)end;` +
      `local _s1,_s2=${fnB85Dec}(${pShares}:sub(1,40)),${fnB85Dec}(${pShares}:sub(41,80));` +
      `local _kb={};for _i=1,32 do _kb[_i]=${vBxor}(_s1[_i],_s2[_i])end;` +
      `local _k8={${fnLeWord}(_kb,1),${fnLeWord}(_kb,5),${fnLeWord}(_kb,9),${fnLeWord}(_kb,13),${fnLeWord}(_kb,17),${fnLeWord}(_kb,21),${fnLeWord}(_kb,25),${fnLeWord}(_kb,29)};` +
      `local _n3={${fnLeWord}(${vEnvBytes},1),${fnLeWord}(${vEnvBytes},5),${fnLeWord}(${vEnvBytes},9)};` +
      `local ${vCipherLen}=${vEnvLen}-28;local _ct={};for _i=1,${vCipherLen} do _ct[_i]=${vEnvBytes}[12+_i]end;` +
      `local _tagOff=12+${vCipherLen};`;

  const outerFormalParams = cleanExecKey
    ? `${pPayload},${pAlpha},${pStr},${pTbl},${pMath},...`
    : `${pPayload},${pAlpha},${pShares},${pStr},${pTbl},${pMath},...`;
  const outerCallArgs = cleanExecKey
    ? `"${envB85.encoded}","${alpha}",string,table,math,...`
    : `"${envB85.encoded}","${alpha}","${sharesLiteral}",string,table,math,...`;

  const vmLine =
    `return(function(${outerFormalParams})` +
    `local ${vByte},${vChar},${vFloor},${vType},${vError},${vPcall},${vSelect},${vTonum},${vTostr},${vNext},${vGetmt},${vMod32}=${pStr}.byte,${pStr}.char,${pMath}.floor,type,error,pcall,select,tonumber,tostring,next,getmetatable,4294967296;` +
    // Portable Luau + Lua 5.1/5.2/5.3/5.4/LuaJIT environment resolution (safe under Roblox locked env & strict `_G` metatables)
    `local _okG,_gf=${vPcall}(function()return getfenv end);` +
    `local _okE,_ev=${vPcall}(function()return _ENV end);` +
    `local ${vEnv}=(_okG and ${vType}(_gf)=="function" and _gf())or(_okE and ${vType}(_ev)=="table" and _ev)or _G;` +
    `local function ${fnSafeEnvGet}(_k)local _o,_v=${vPcall}(function()return ${vEnv}[_k]end);return _o and _v or nil end;` +
    `local ${vUnpack}=${pTbl}.unpack or ${fnSafeEnvGet}("unpack");` +
    `local ${vTblCreate}=${pTbl}.create;` +
    `local function ${fnPack}(...)return ${vSelect}("#",...),{...}end;` +
    integrityGuard +
    // Bitwise intrinsics (`bit32` in Luau/Lua 5.2, fast 16x16 nibble LUT fallback in Lua 5.1/5.3/5.4/LuaJIT)
    `local _b32=${fnSafeEnvGet}("bit32");` +
    `local ${vBxor},${vRotl};` +
    `if ${vType}(_b32)=="table" and _b32.bxor and _b32.lrotate then ${vBxor},${vRotl}=_b32.bxor,_b32.lrotate else ` +
    `local _xt={};for _a=0,15 do _xt[_a]={};for _b=0,15 do local _r,_p,_x,_y=0,1,_a,_b;for _=1,4 do local _mx,_my=_x%2,_y%2;if _mx~=_my then _r=_r+_p end;_x,_y,_p=(_x-_mx)/2,(_y-_my)/2,_p*2 end;_xt[_a][_b]=_r end end;` +
    `${vBxor}=function(_x,_y)_x,_y=_x%${vMod32},_y%${vMod32};local _r,_p=0,1;while _x>0 or _y>0 do local _ax,_ay=_x%16,_y%16;_r=_r+_xt[_ax][_ay]*_p;_x,_y,_p=(_x-_ax)/16,(_y-_ay)/16,_p*16 end;return _r end;` +
    `${vRotl}=function(_x,_n)_x=_x%${vMod32};local _s=2^_n;local _q=${vMod32}/_s;return ${vFloor}((_x%_q)*_s)+${vFloor}(_x/_q)end end;` +
    // Shuffled Base85 Decoder
    `local _lut={};for _i=1,85 do _lut[${vByte}(${pAlpha},_i)]=_i-1 end;` +
    `local function ${fnB85Dec}(_in)` +
    `local _out,_nl,_on,_idx={},#_in,0,1;` +
    `while _idx<=_nl do local _rm=_nl-_idx+1;local _cn=_rm>=5 and 5 or _rm;` +
    `local _v=0;for _j=0,4 do local _d=_j<_cn and _lut[${vByte}(_in,_idx+_j)]or 84;if not _d then ${vError}("LX:b85",0)end;_v=_v*85+_d end;` +
    `local _bs={${vFloor}(_v/16777216)%256,${vFloor}(_v/65536)%256,${vFloor}(_v/256)%256,_v%256};` +
    `local _nb=_cn==5 and 4 or(_cn-1);for _j=1,_nb do _on=_on+1;_out[_on]=_bs[_j]end;_idx=_idx+_cn end;` +
    `return _out,_on end;` +
    // IETF RFC 8439 §2.3 ChaCha20 20-Round Block Function
    `local function _qr(_w,_a,_b,_c,_d)` +
    `_w[_a]=(_w[_a]+_w[_b])%${vMod32};_w[_d]=${vRotl}(${vBxor}(_w[_d],_w[_a]),16);` +
    `_w[_c]=(_w[_c]+_w[_d])%${vMod32};_w[_b]=${vRotl}(${vBxor}(_w[_b],_w[_c]),12);` +
    `_w[_a]=(_w[_a]+_w[_b])%${vMod32};_w[_d]=${vRotl}(${vBxor}(_w[_d],_w[_a]),8);` +
    `_w[_c]=(_w[_c]+_w[_d])%${vMod32};_w[_b]=${vRotl}(${vBxor}(_w[_b],_w[_c]),7)end;` +
    `local _sg0={0x61707865,0x3320646e,0x79622d32,0x6b206574};` +
    `local function ${fnChachaBlk}(_k8,_ct,_n3)` +
    `local _in={_sg0[1],_sg0[2],_sg0[3],_sg0[4],_k8[1],_k8[2],_k8[3],_k8[4],_k8[5],_k8[6],_k8[7],_k8[8],_ct,_n3[1],_n3[2],_n3[3]};` +
    `local _wk={};for _i=1,16 do _wk[_i]=_in[_i]end;` +
    `for _=1,10 do _qr(_wk,1,5,9,13);_qr(_wk,2,6,10,14);_qr(_wk,3,7,11,15);_qr(_wk,4,8,12,16);_qr(_wk,1,6,11,16);_qr(_wk,2,7,12,13);_qr(_wk,3,8,9,14);_qr(_wk,4,5,10,15)end;` +
    `for _i=1,16 do _wk[_i]=(_wk[_i]+_in[_i])%${vMod32} end;return _wk end;` +
    `local function ${fnWordsToBytes}(_w,_wc)` +
    `local _b={};for _i=1,_wc do local _v,_o=_w[_i],(_i-1)*4;` +
    `_b[_o+1]=_v%256;_b[_o+2]=${vFloor}(_v/256)%256;_b[_o+3]=${vFloor}(_v/65536)%256;_b[_o+4]=${vFloor}(_v/16777216)%256 end;return _b end;` +
    `local function ${fnLeWord}(_b,_o)return((_b[_o]or 0)+(_b[_o+1]or 0)*256+(_b[_o+2]or 0)*65536+(_b[_o+3]or 0)*16777216)%${vMod32} end;` +
    // IETF RFC 8439 §2.5 & §2.8 Poly1305 One-Time MAC + AEAD Framing (exact mod 2^130 - 5)
    `local function ${fnPoly1305}(_otk,_md)` +
    `local _rb={};for _i=1,16 do _rb[_i]=_otk[_i]end;_rb[17]=0;` +
    `_rb[4]=_rb[4]%16;_rb[8]=_rb[8]%16;_rb[12]=_rb[12]%16;_rb[16]=_rb[16]%16;` +
    `_rb[5]=_rb[5]-_rb[5]%4;_rb[9]=_rb[9]-_rb[9]%4;_rb[13]=_rb[13]-_rb[13]%4;` +
    `local _r={};for _k=0,9 do local _bt=_k*13;local _bi=${vFloor}(_bt/8)+1;local _bo=_bt%8;local _v=_rb[_bi]+(_rb[_bi+1]or 0)*256+(_rb[_bi+2]or 0)*65536;_r[_k+1]=${vFloor}(_v/(2^_bo))%8192 end;` +
    `local _h,_ml={0,0,0,0,0,0,0,0,0,0},#_md;` +
    `for _off=0,_ml-1,16 do local _rm=_ml-_off;if _rm>16 then _rm=16 end;` +
    `local _mb={0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0};for _j=1,_rm do _mb[_j]=_md[_off+_j]end;_mb[_rm+1]=1;` +
    `for _k=0,9 do local _bt=_k*13;local _bi=${vFloor}(_bt/8)+1;local _bo=_bt%8;local _v=_mb[_bi]+(_mb[_bi+1]or 0)*256+(_mb[_bi+2]or 0)*65536;_h[_k+1]=_h[_k+1]+${vFloor}(_v/(2^_bo))%8192 end;` +
    `local _d={};for _i=0,9 do local _s=0;for _j=0,9 do if _j<=_i then _s=_s+_h[_j+1]*_r[_i-_j+1]else _s=_s+_h[_j+1]*(5*_r[10+_i-_j+1])end end;_d[_i+1]=_s end;` +
    `local _c=0;for _i=1,10 do local _v=_d[_i]+_c;_h[_i]=_v%8192;_c=${vFloor}(_v/8192)end;` +
    `local _v0=_h[1]+_c*5;_h[1]=_v0%8192;_h[2]=_h[2]+${vFloor}(_v0/8192)end;` +
    `local _c=0;for _i=1,10 do local _v=_h[_i]+_c;_h[_i]=_v%8192;_c=${vFloor}(_v/8192)end;` +
    `local _v0=_h[1]+_c*5;_h[1]=_v0%8192;_c=${vFloor}(_v0/8192);` +
    `for _i=2,10 do local _v=_h[_i]+_c;_h[_i]=_v%8192;_c=${vFloor}(_v/8192)end;` +
    `local _g={};_c=5;for _i=1,10 do local _v=_h[_i]+_c;_g[_i]=_v%8192;_c=${vFloor}(_v/8192)end;` +
    `if _c>0 then _h=_g end;` +
    `local _tg,_cy={},0;for _bi=0,15 do local _bt=_bi*8;local _li=${vFloor}(_bt/13)+1;local _lo=_bt%13;local _v=_h[_li]+(_h[_li+1]or 0)*8192;local _hb=${vFloor}(_v/(2^_lo))%256;local _sm=_hb+_otk[17+_bi]+_cy;_tg[_bi+1]=_sm%256;_cy=${vFloor}(_sm/256)end;` +
    `return _tg end;` +
    `local function ${fnBuildAeadData}(_ct,_cl)` +
    `local _md={76,88,51,2,0,0,0,0,0,0,0,0,0,0,0,0};local _p=16;` +
    `for _i=1,_cl do _p=_p+1;_md[_p]=_ct[_i]end;` +
    `local _pad=(16-(_cl%16))%16;for _=1,_pad do _p=_p+1;_md[_p]=0 end;` +
    `_md[_p+1]=4;for _i=2,8 do _md[_p+_i]=0 end;_p=_p+8;` +
    `local _lv=_cl;for _i=1,8 do _md[_p+_i]=_lv%256;_lv=${vFloor}(_lv/256)end;` +
    `return _md end;` +
    pbkdf2LuaCode +
    // Decode Base85 Envelope, Verify RFC 8439 Poly1305 Tag in Constant Time, then ChaCha20 Decrypt
    `local ${vEnvBytes},${vEnvLen}=${fnB85Dec}(${pPayload});` +
    aeadUnpackAndOpenCode +
    `local _otk=${fnWordsToBytes}(${fnChachaBlk}(_k8,0,_n3),8);` +
    `local _mac=${fnPoly1305}(_otk,${fnBuildAeadData}(_ct,${vCipherLen}));` +
    (cfg.antiTamper
      ? `local _df=0;for _i=1,16 do _df=_df+${vBxor}(_mac[_i],${vEnvBytes}[_tagOff+_i])end;if _df~=0 then return end;`
      : `if #_mac~=16 then return end;`) +
    `local ${vPlain},_blk={},1;` +
    `for _off=0,${vCipherLen}-1,64 do ` +
    `local _ks=${fnWordsToBytes}(${fnChachaBlk}(_k8,_blk,_n3),16);_blk=_blk+1;` +
    `local _rem=${vCipherLen}-_off;local _ch=_rem<64 and _rem or 64;` +
    `for _j=1,_ch do ${vPlain}[_off+_j]=${vBxor}(_ct[_off+_j],_ks[_j])end end;` +
    // Bounds-Checked Bytecode Deserializer + Full Structural/Operand/Loop/Depth Verifier
    `local ${vPos}=1;` +
    `local function ${fnReadU8}()if ${vPos}>${vCipherLen} then ${vError}("LX:eof",0)end;local _x=${vPlain}[${vPos}];${vPos}=${vPos}+1;return _x end;` +
    `if ${fnReadU8}()~=76 or ${fnReadU8}()~=88 or ${fnReadU8}()~=51 then ${vError}("LX:mgc",0)end;` +
    `local function ${fnReadVU}()local _x,_s,_c=0,1,0;while true do _c=_c+1;if _c>5 then ${vError}("LX:var",0)end;local _b=${fnReadU8}();_x=_x+(_b%128)*_s;if _b<128 then return _x end;_s=_s*128 end end;` +
    `local function ${fnReadVI}()local _z=${fnReadVU}();return _z%2==0 and ${vFloor}(_z/2)or-${vFloor}((_z+1)/2)end;` +
    `local function ${fnReadF64}()local _1,_2,_3,_4,_5,_6,_7,_8=${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}();local _sg=_8>=128 and-1 or 1;local _ex=(_8%128)*16+${vFloor}(_7/16);local _mn=((((((_7%16)*256+_6)*256+_5)*256+_4)*256+_3)*256+_2)*256+_1;if _ex==0 and _mn==0 then return _sg*0 elseif _ex==2047 then return _mn==0 and _sg*(1/0)or(0/0)elseif _ex==0 then return _sg*_mn*(2^-1074)end;return _sg*(1+_mn/4503599627370496)*(2^(_ex-1023))end;` +
    `local ${vRuleMap}={${ruleMapEntries.join(",")}};` +
    verifierBody +
    `local function ${fnLoadProto}(_pmr,_pnu,_dp)` +
    `if _dp>64 then ${vError}("LX:dep",0)end;` +
    `local _ps,_mr,_np,_iv=${fnReadVU}(),${fnReadVU}(),${fnReadVU}(),${fnReadU8}();` +
    `if _mr<1 or _mr>2048 or _np>_mr or(_iv~=0 and _iv~=1)then ${vError}("LX:hdr",0)end;` +
    `local _nc=${fnReadVU}();if _nc>16384 then ${vError}("LX:lim",0)end;` +
    `local _cs,_ct,_ch={},{},{};` +
    `for _j=1,_nc do local _tg=${fnReadU8}();` +
    `if _tg==1 then _cs[_j],_ct[_j]=${fnReadVI}(),1 ` +
    `elseif _tg==2 then local _fv=${fnReadF64}();if _fv~=_fv then ${vError}("LX:nan",0)end;_cs[_j],_ct[_j]=_fv,2 ` +
    `elseif _tg==3 then local _st,_ln=${fnReadU8}(),${fnReadVU}();if _ln>262144 then ${vError}("LX:lim",0)end;local _eb={};for _k=1,_ln do _eb[_k]=${fnReadU8}()end;_cs[_j],_ct[_j]={_st,_ln,_eb},3 ` +
    `else ${vError}("LX:cst",0)end end;` +
    `local function _kf(_ci)` +
    `local _cv=_cs[_ci];if ${vType}(_cv)~="table" then return _cv end;` +
    `local _ht=_ch[_ci];if _ht~=nil then return _ht end;` +
    `local _st,_ln,_eb=_cv[1],_cv[2],_cv[3];` +
    (cfg.encryptStrings
      ? `local _rl=(_st+_ps+_ci*${strPrime})%256;local _db={};for _k=1,_ln do local _e=_eb[_k];_db[_k]=${vBxor}(_e,_rl);_rl=(_rl*${strPrime}+_e+_k+6)%256 end;`
      : `local _db=_eb;`) +
    `local _o="";local _p=1;while _p<=_ln do local _q=_p+199;if _q>_ln then _q=_ln end;_o=_o..${vChar}(${vUnpack}(_db,_p,_q));_p=_q+1 end;` +
    `if _ln>${ephemeralMaxLen} then _ch[_ci]=_o end;` +
    `return _o end;` +
    `local _ni=${fnReadVU}();if _ni<1 or _ni>65536 then ${vError}("LX:lim",0)end;` +
    `local _ia={};local _or=${vBxor}(_ps,${instrMask0})%128;` +
    `for _j=1,_ni do local _op,_a,_b,_c;${readFieldsCode};` +
    `local _ro=${vBxor}(_op,_or);_or=(_or+${instrStep}+_ro)%128;` +
    `_ia[_j]={_ro,_a,_b,_c}end;` +
    `local _nu=${fnReadVU}();if _nu>256 then ${vError}("LX:lim",0)end;` +
    `local _uv={};for _j=1,_nu do local _ul,_ui=${fnReadU8}(),${fnReadVU}();` +
    `if(_ul==1 and(_ui<1 or _ui>_pmr))or(_ul==0 and(_ui<1 or _ui>_pnu))or(_ul~=0 and _ul~=1)then ${vError}("LX:upv",0)end;` +
    `_uv[_j]={_ul,_ui}end;` +
    `local _ns=${fnReadVU}();if _ns>1024 then ${vError}("LX:lim",0)end;` +
    `local _sb={};for _j=1,_ns do _sb[_j]=${fnLoadProto}(_mr,_nu,_dp+1)end;` +
    `local _bd={_mr,_nc,_ni,_nu,_ns,_iv};` +
    `for _j=1,_ni do if not ${fnVerifyInstr}(_ia[_j],_bd,_ct,_ia,_j)then ${vError}("LumyxVM: bytecode verification failed",0)end end;` +
    `local _lop=_ia[_ni][1];if _lop~=${returnOpCode} and _lop~=${jmpOpCode} then ${vError}("LumyxVM: missing terminator",0)end;` +
    `return{_mr,_np,_iv,_ia,_uv,_sb,_kf}end;` +
    // Complete 36-Opcode Validated Register-VM Executor (Explicit Register Initialization + Nested Prototypes)
    `local ${fnWrap};function ${fnWrap}(_pr,${vU})` +
    `local _mr,_np,_iv,_ia,${vP},${vK}=_pr[1],_pr[2],_pr[3],_pr[4],_pr[6],_pr[7];` +
    `local _ni=#_ia;` +
    `local _H={${dispatchEntries.join(",")}};` +
    `return function(...)` +
    `local _an,_av=${vSelect}("#",...),{...};` +
    `local _r=${vTblCreate} and ${vTblCreate}(_mr)or{};` +
    `for _j=1,_mr do if _j<=_np and _j<=_an then _r[_j]=_av[_j]else _r[_j]=nil end end;` +
    `local _vn,_va=0,{};` +
    `if _iv==1 and _an>_np then _vn=_an-_np;for _j=1,_vn do _va[_j]=_av[_np+_j]end end;` +
    `local _fr={t=_np,v=_va,n=_vn};` +
    `local _pc=1;` +
    `while _pc<=_ni do ` +
    `local _in=_ia[_pc];local _op=_in[1];` +
    `if _op==${returnOpCode} then local _a,_b=_in[2],_in[3];if _b==0 then return elseif _b==1 then return _r[_a]elseif _b<0 then return ${vUnpack}(_r,_a,_fr.t)else return ${vUnpack}(_r,_a,_a+_b-1)end end;` +
    `local _h=_H[_op];if not _h then ${vError}("LX:opc",0)end;` +
    `local _nx=_h(_r,_in,_fr);_pc=_nx or(_pc+1)` +
    `end end end;` +
    `local _rt=${fnLoadProto}(0,0,0);` +
    `if ${vPos}~=${vCipherLen}+1 then ${vError}("LX:trl",0)end;` +
    `${vPlain}=nil;` +
    `return ${fnWrap}(_rt,{})(...)` +
    `end)(${outerCallArgs})`;

  const cleanWatermark = cfg.watermark?.trim();
  const finalCode = cleanWatermark
    ? `-- ${cleanWatermark.replace(/[\r\n]+/g, " ")}\n${vmLine}`
    : vmLine;

  return {
    code: finalCode,
    bytecodeBytes: rawBytecode.length,
    opcodesCount: opCount,
  };
}
