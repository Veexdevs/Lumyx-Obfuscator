import { CompiledProto, LogicalOp, VmInstruction } from "./compiler";
import { sealBytecodeChaCha20 } from "./crypto";
import { CompactNamer, encodeShuffledBase85, SeededRng } from "./prng";

export interface EmitVmConfig {
  rootProto: CompiledProto;
  usedOps: Set<LogicalOp>;
  mode: "light" | "balanced" | "max";
  watermark?: string;
  executionKey?: string;
  encryptStrings: boolean;
  antiHook: boolean;
  antiTamper: boolean;
  polymorphicDecoys: boolean;
  rng: SeededRng;
}

export interface EmitVmOutput {
  code: string;
  bytecodeBytes: number;
  opcodesCount: number;
}

class ByteWriter {
  private buf: number[] = [];

  u8(v: number): void {
    this.buf.push(v & 0xff);
  }

  varUint(v: number): void {
    let n = v >>> 0;
    while (n >= 0x80) {
      this.buf.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    this.buf.push(n & 0x7f);
  }

  varInt(v: number): void {
    const z = v >= 0 ? (v * 2) >>> 0 : ((-v * 2 - 1) >>> 0);
    this.varUint(z);
  }

  f64(val: number): void {
    const ab = new ArrayBuffer(8);
    const dv = new DataView(ab);
    dv.setFloat64(0, val, true);
    for (let i = 0; i < 8; i++) {
      this.buf.push(dv.getUint8(i));
    }
  }

  bytes(arr: Uint8Array): void {
    for (let i = 0; i < arr.length; i++) {
      this.buf.push(arr[i]);
    }
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.buf);
  }
}

function isCompactInt(val: number): boolean {
  return (
    Number.isInteger(val) &&
    val >= -0x3fffffff &&
    val <= 0x3fffffff &&
    !Object.is(val, -0)
  );
}

/**
 * Operand validation rule IDs enforced by the Load-Time Bytecode Verifier:
 *  1: a in 1..mr
 *  2: a in 1..mr, b in {0,1}
 *  3: a in 1..mr, b in 1..mr
 *  4: 1 <= a <= b <= mr (LOADNIL)
 *  5: a in 1..mr, b in 1..nc (LOADK, GETENV, SETENV)
 *  6: a in 1..mr, b in 1..nu (GETUPVAL, SETUPVAL)
 *  7: a,b,c in 1..mr (3-reg ops)
 *  8: a,b in 1..mr, c in 1..nc (GETPROP)
 *  9: a,c in 1..mr, b in 1..nc (SETPROP)
 * 10: a>=1, a+1<=mr, b in 1..mr, c in 1..nc (SELF)
 * 11: b in 1..ni (JMP)
 * 12: a in 1..mr, b in 1..ni (JMPF, JMPT)
 * 13: a>=1, a+3<=mr, b in 1..ni (FORPREP, FORLOOP)
 * 14: a>=1, c>=0, a+2+c<=mr, b in 1..ni (TFORPREP, TFORLOOP)
 * 15: a in 1..mr, b in 1..ns (CLOSURE)
 * 16: a>=1, b>=1, (c>0 ? a+c<=mr : a+1<=mr) (SETLIST)
 * 17: a in 1..mr, (b<=0 or a+b<=mr), (c<=1 or a+c-1<=mr) (CALL)
 * 18: a in 1..mr, (b<=1 or a+b-1<=mr) (VARARG)
 * 19: b==0 or (a in 1..mr and (b<=1 or a+b-1<=mr)) (RETURN)
 */
function getValidationRuleId(op: LogicalOp): number {
  switch (op) {
    case "NEWTABLE":
      return 1;
    case "LOADBOOL":
      return 2;
    case "MOVE":
    case "NEWCELL":
    case "GETCELL":
    case "SETCELL":
    case "UNM":
    case "NOT":
    case "LEN":
    case "TOSTR":
      return 3;
    case "LOADNIL":
      return 4;
    case "LOADK":
    case "GETENV":
    case "SETENV":
      return 5;
    case "GETUPVAL":
    case "SETUPVAL":
      return 6;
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
      return 7;
    case "GETPROP":
      return 8;
    case "SETPROP":
      return 9;
    case "SELF":
      return 10;
    case "JMP":
      return 11;
    case "JMPF":
    case "JMPT":
      return 12;
    case "FORPREP":
    case "FORLOOP":
      return 13;
    case "TFORPREP":
    case "TFORLOOP":
      return 14;
    case "CLOSURE":
      return 15;
    case "SETLIST":
      return 16;
    case "CALL":
      return 17;
    case "VARARG":
      return 18;
    case "RETURN":
      return 19;
  }
}

interface ProtoFeatures {
  hasFloatConst: boolean;
  hasStringConst: boolean;
  hasSubProtos: boolean;
  hasUpvals: boolean;
  hasParams: boolean;
  hasMultiCall: boolean;
  hasOpenTop: boolean;
  hasVarargOp: boolean;
}

function inspectProtoFeatures(p: CompiledProto, out: ProtoFeatures): void {
  if (p.protos.length > 0) out.hasSubProtos = true;
  if (p.upvals.length > 0) out.hasUpvals = true;
  if (p.numParams > 0) out.hasParams = true;

  for (const c of p.constants) {
    if (c.kind === "number" && !isCompactInt(c.value)) {
      out.hasFloatConst = true;
    } else if (c.kind === "string") {
      out.hasStringConst = true;
    }
  }

  for (const ins of p.instructions) {
    if (ins.op === "CALL" && (ins.b < 0 || ins.c < 0 || ins.c > 1)) {
      out.hasMultiCall = true;
    }
    if (
      (ins.op === "CALL" && (ins.b < 0 || ins.c < 0)) ||
      (ins.op === "SETLIST" && ins.c < 0) ||
      (ins.op === "VARARG" && ins.b < 0) ||
      (ins.op === "RETURN" && ins.b < 0)
    ) {
      out.hasOpenTop = true;
    }
    if (ins.op === "VARARG") {
      out.hasVarargOp = true;
    }
  }

  for (const child of p.protos) {
    inspectProtoFeatures(child, out);
  }
}

export function emitPolymorphicVm(cfg: EmitVmConfig): EmitVmOutput {
  const { rng } = cfg;
  const namer = new CompactNamer(rng);

  const features: ProtoFeatures = {
    hasFloatConst: false,
    hasStringConst: false,
    hasSubProtos: false,
    hasUpvals: false,
    hasParams: false,
    hasMultiCall: false,
    hasOpenTop: false,
    hasVarargOp: false,
  };
  inspectProtoFeatures(cfg.rootProto, features);

  // 1. Build per-build Shuffled Opcode Map (1-based: 1 .. realOps.length)
  const realOps = Array.from(cfg.usedOps);
  if (!cfg.usedOps.has("RETURN")) realOps.push("RETURN");

  const shuffledCodes = rng.shuffle(
    Array.from({ length: realOps.length }, (_, idx) => idx + 1)
  );
  const opCodeMap = new Map<LogicalOp, number>();
  const codeToOp = new Map<number, LogicalOp>();
  const usedRuleIds = new Set<number>();

  for (let i = 0; i < realOps.length; i++) {
    const op = realOps[i];
    const code = shuffledCodes[i];
    opCodeMap.set(op, code);
    codeToOp.set(code, op);
    usedRuleIds.add(getValidationRuleId(op));
  }

  const returnOpCode = opCodeMap.get("RETURN")!;

  // 2. Per-build operand permutation `[op, a, b, c]` in serialized instruction stream
  const fieldPerm = cfg.polymorphicDecoys
    ? rng.shuffle([0, 1, 2, 3])
    : [0, 1, 2, 3];
  const instrMask0 = rng.int(17, 121);
  const instrStep = rng.int(3, 29) | 1;
  const strPrime = (rng.int(31, 251) | 1) >>> 0;

  // 3. First pre-generate ChaCha20 key material by sealing a probe or deriving subkey:
  // Wait — we want string constants inside the bytecode to ALSO be keyed by ChaCha20 Block-0 subkey!
  // Actually, the entire `rawBytecode` is ALREADY encrypted by 256-bit ChaCha20 + 128-bit MAC!
  // On top of outer 256-bit ChaCha20 AEAD, encrypting string slices in memory with `protoSalt + cSalt`
  // + ChaCha block-0 derived subkey `skByte` ensures strings stay encrypted in RAM until accessed!
  // Let's serialize bytecode with per-constant salt + rolling mask, then seal the entire bytecode
  // with 256-bit ChaCha20 + 128-bit Encrypt-then-MAC!

  const writer = new ByteWriter();
  // Magic header "LX3" (verified after ChaCha20 decryption)
  writer.u8(0x4c);
  writer.u8(0x58);
  writer.u8(0x33);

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

  // 4. Seal entire bytecode with 256-bit ChaCha20 + 128-bit Encrypt-then-MAC
  const cleanExecKey = cfg.executionKey?.trim() || undefined;
  const sealed = sealBytecodeChaCha20(rawBytecode, rng, cleanExecKey);

  // Encode envelope (and key shares if self-contained) using per-build Shuffled Base85
  const envB85 = encodeShuffledBase85(sealed.envelopeBytes, rng);

  let shareAB85 = "";
  let shareBB85 = "";
  let sharesAlphabet = envB85.alphabet;
  if (!cleanExecKey && sealed.shareA && sealed.shareB) {
    // Encode shares using the SAME Base85 alphabet so one decoder decodes everything cleanly!
    const alpha = envB85.alphabet;
    const encodeWithAlpha = (bytes: Uint8Array): string => {
      let s = "";
      for (let i = 0; i < bytes.length; i += 4) {
        const v =
          ((bytes[i] * 16777216) +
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
        s += alpha[d0] + alpha[d1] + alpha[d2] + alpha[d3] + alpha[d4];
      }
      return s;
    };
    shareAB85 = encodeWithAlpha(sealed.shareA); // 16B -> 20 chars
    shareBB85 = encodeWithAlpha(sealed.shareB); // 16B -> 20 chars
    sharesAlphabet = alpha;
  }

  // 5. Emit Clean, Zero-Dead-Variable, Fully-Validated Lua/Luau VM
  const n = () => namer.next();

  const pPayload = n();
  const pAlpha = n();
  const pShareOrSalt = n();
  const pStr = n();
  const pTbl = n();
  const pMath = n();

  const vByte = n();
  const vFloor = n();
  const vRawget = n();
  const vEnv = n();
  const vUnpack = n();
  const vError = n();
  const vBxor = n();
  const vRotl = n();

  const needsK =
    features.hasStringConst ||
    cfg.usedOps.has("LOADK") ||
    cfg.usedOps.has("GETENV") ||
    cfg.usedOps.has("SETENV") ||
    cfg.usedOps.has("GETPROP") ||
    cfg.usedOps.has("SETPROP") ||
    cfg.usedOps.has("SELF");

  // Optional standard functions — ONLY declared when actually used!
  const needsSelect =
    features.hasParams ||
    features.hasVarargOp ||
    features.hasMultiCall ||
    cfg.usedOps.has("TFORLOOP");
  const needsPack = features.hasMultiCall || cfg.usedOps.has("TFORLOOP");
  const needsTonum = cfg.usedOps.has("FORPREP");
  const needsTostr = cfg.usedOps.has("TOSTR") || Boolean(cleanExecKey);
  const needsTforPrep = cfg.usedOps.has("TFORPREP");
  const needsChar = cfg.antiHook || needsK;
  const needsType = needsK || needsTforPrep;
  const needsFrameObj =
    features.hasOpenTop || features.hasVarargOp || features.hasParams;

  const vChar = needsChar ? n() : "";
  const vType = needsType ? n() : "";
  const vSelect = needsSelect ? n() : "";
  const vPack = needsPack ? n() : "";
  const vTonum = needsTonum ? n() : "";
  const vTostr = needsTostr ? n() : "";
  const vNext = needsTforPrep ? n() : "";
  const vGetmt = needsTforPrep ? n() : "";

  const fnB85Dec = n();
  const fnPermute = n();
  const fnChachaBlk = n();
  const fnWordsToBytes = n();
  const fnDeriveKey = n();
  const fnMac128 = cfg.antiTamper ? n() : "";

  const vEnvBytes = n();
  const vEnvLen = n();
  const vNonce3 = n();
  const vKey8 = n();
  const vCipher = n();
  const vCipherLen = n();
  const vPlain = n();
  const vPos = n();

  const fnReadU8 = n();
  const fnReadVU = n();
  const fnReadVI = n();
  const fnReadF64 = features.hasFloatConst ? n() : "";
  const vRuleMap = n();
  const fnVerifyInstr = n();
  const fnLoadProto = n();
  const fnWrap = n();

  // Build Validation Rules Lua expression (ONLY emitting rules present in `usedRuleIds`!)
  // `_a=_in[2], _b=_in[3], _c=_in[4]`, `_bd={_mr,_nc,_ni,_nu,_ns}` -> ZERO unused parameters!
  const ruleBranches: string[] = [];
  const addRule = (id: number, cond: string) => {
    if (usedRuleIds.has(id)) {
      ruleBranches.push(`_rl==${id} then _ok=(${cond})`);
    }
  };
  addRule(1, "_in[2]>=1 and _in[2]<=_bd[1]");
  addRule(2, "_in[2]>=1 and _in[2]<=_bd[1] and(_in[3]==0 or _in[3]==1)");
  addRule(3, "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[1]");
  addRule(4, "_in[2]>=1 and _in[3]>=_in[2] and _in[3]<=_bd[1]");
  addRule(5, "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[2]");
  addRule(6, "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[4]");
  addRule(
    7,
    "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[1] and _in[4]>=1 and _in[4]<=_bd[1]"
  );
  addRule(
    8,
    "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[1] and _in[4]>=1 and _in[4]<=_bd[2]"
  );
  addRule(
    9,
    "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[2] and _in[4]>=1 and _in[4]<=_bd[1]"
  );
  addRule(
    10,
    "_in[2]>=1 and(_in[2]+1)<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[1] and _in[4]>=1 and _in[4]<=_bd[2]"
  );
  addRule(11, "_in[3]>=1 and _in[3]<=_bd[3]");
  addRule(12, "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[3]");
  addRule(13, "_in[2]>=1 and(_in[2]+3)<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[3]");
  addRule(
    14,
    "_in[2]>=1 and _in[4]>=0 and(_in[2]+2+_in[4])<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[3]"
  );
  addRule(15, "_in[2]>=1 and _in[2]<=_bd[1] and _in[3]>=1 and _in[3]<=_bd[5]");
  addRule(
    16,
    "_in[2]>=1 and _in[3]>=1 and((_in[4]>0 and(_in[2]+_in[4])<=_bd[1])or(_in[4]<0 and(_in[2]+1)<=_bd[1]))"
  );
  addRule(
    17,
    "_in[2]>=1 and _in[2]<=_bd[1] and(_in[3]<=0 or(_in[2]+_in[3])<=_bd[1])and(_in[4]<=1 or(_in[2]+_in[4]-1)<=_bd[1])"
  );
  addRule(
    18,
    "_in[2]>=1 and _in[2]<=_bd[1] and(_in[3]<=1 or(_in[2]+_in[3]-1)<=_bd[1])"
  );
  addRule(
    19,
    "_in[3]==0 or(_in[2]>=1 and _in[2]<=_bd[1] and(_in[3]<=1 or(_in[2]+_in[3]-1)<=_bd[1]))"
  );

  const ruleMapEntries: string[] = [];
  for (let code = 1; code <= realOps.length; code++) {
    const op = codeToOp.get(code)!;
    ruleMapEntries.push(`[${code}]=${getValidationRuleId(op)}`);
  }

  // Build O(1) Dispatch Handler Table inside `fnWrap`
  // Every handler ONLY declares the exact parameters it reads -> ZERO unused variables!
  const vK = needsK ? n() : "";
  const vU =
    cfg.usedOps.has("GETUPVAL") ||
    cfg.usedOps.has("SETUPVAL") ||
    cfg.usedOps.has("CLOSURE")
      ? n()
      : "";
  const vP = cfg.usedOps.has("CLOSURE") ? n() : "";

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
        if (features.hasOpenTop) {
          return `function(_r,_i,_f)local _a,_b,_c=_i[2],_i[3],_i[4];local _t=_r[_a];local _n=_c<0 and(_f.t-_a)or _c;for _k=1,_n do _t[_b+_k-1]=_r[_a+_k]end end`;
        }
        return `function(_r,_i)local _a,_b,_c=_i[2],_i[3],_i[4];local _t=_r[_a];for _k=1,_c do _t[_b+_k-1]=_r[_a+_k]end end`;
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
        return `function(_r,_i)local _a=_i[2];_r[_a]=${vTonum}(_r[_a]);_r[_a+1]=${vTonum}(_r[_a+1]);local _s=${vTonum}(_r[_a+2]);_r[_a+2]=_s;if(_s>0 and _r[_a]>_r[_a+1])or(_s<=0 and _r[_a]<_r[_a+1])then return _i[3]end end`;
      case "FORLOOP":
        return `function(_r,_i)local _a=_i[2];local _s=_r[_a+2];local _nx=_r[_a]+_s;if(_s>0 and _nx<=_r[_a+1])or(_s<=0 and _nx>=_r[_a+1])then _r[_a]=_nx;return _i[3]end end`;
      case "TFORPREP":
        return `function(_r,_i)local _a=_i[2];local _it=_r[_a];if ${vType}(_it)~="function" then local _mt=${vGetmt}(_it);if ${vType}(_mt)=="table" and _mt.__iter then _r[_a],_r[_a+1],_r[_a+2]=_mt.__iter(_it)elseif ${vType}(_it)=="table" then _r[_a],_r[_a+1],_r[_a+2]=${vNext},_it,nil end end;return _i[3]end`;
      case "TFORLOOP":
        return `function(_r,_i)local _a,_c=_i[2],_i[4];local _,_t=${vPack}(_r[_a](_r[_a+1],_r[_a+2]));for _k=1,_c do _r[_a+2+_k]=_t[_k]end;if _r[_a+3]~=nil then _r[_a+2]=_r[_a+3];return _i[3]end end`;
      case "CLOSURE":
        return `function(_r,_i)local _cp=${vP}[_i[3]];local _uv={};local _dl=_cp[5];for _k=1,#_dl do local _d=_dl[_k];_uv[_k]=_d[1]==1 and _r[_d[2]]or ${vU}[_d[2]]end;_r[_i[2]]=${fnWrap}(_cp,_uv)end`;
      case "CALL": {
        if (!features.hasMultiCall) {
          return `function(_r,_i)local _a,_b,_c=_i[2],_i[3],_i[4];local _fn=_r[_a];if _c==0 then if _b==1 then _fn(_r[_a+1])else _fn(${vUnpack}(_r,_a+1,_a+_b))end elseif _b==1 then _r[_a]=_fn(_r[_a+1])else _r[_a]=_fn(${vUnpack}(_r,_a+1,_a+_b))end end`;
        }
        return `function(_r,_i,_f)local _a,_b,_c=_i[2],_i[3],_i[4];local _fn=_r[_a];local _l=_b<0 and _f.t or(_a+_b);if _c==0 then _fn(${vUnpack}(_r,_a+1,_l))elseif _c==1 then _r[_a]=_fn(${vUnpack}(_r,_a+1,_l))else local _n,_t=${vPack}(_fn(${vUnpack}(_r,_a+1,_l)));if _c<0 then for _k=1,_n do _r[_a+_k-1]=_t[_k]end;_f.t=_a+_n-1 else for _k=1,_c do _r[_a+_k-1]=_t[_k]end end end end`;
      }
      case "VARARG":
        return `function(_r,_i,_f)local _a,_b=_i[2],_i[3];if _b<0 then for _k=1,_f.n do _r[_a+_k-1]=_f.v[_k]end;_f.t=_a+_f.n-1 else for _k=1,_b do _r[_a+_k-1]=_f.v[_k]end end end`;
      case "RETURN":
        return ""; // Handled inline in loop to return directly from Lua frame
    }
  };

  const dispatchEntries: string[] = [];
  for (let code = 1; code <= realOps.length; code++) {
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

  // Optional standard globals lines (emitting ONLY used ones!)
  const optStdLines: string[] = [];
  if (needsChar) optStdLines.push(`local ${vChar}=${pStr}.char;`);
  if (needsType) optStdLines.push(`local ${vType}=type;`);
  if (needsSelect) optStdLines.push(`local ${vSelect}=select;`);
  if (needsPack) {
    optStdLines.push(
      `local function ${vPack}(...)return ${vSelect}("#",...),{...}end;`
    );
  }
  if (needsTonum) optStdLines.push(`local ${vTonum}=tonumber;`);
  if (needsTostr) optStdLines.push(`local ${vTostr}=tostring;`);
  if (needsTforPrep) {
    optStdLines.push(`local ${vNext},${vGetmt}=next,getmetatable;`);
  }

  // Key material extraction (Passphrase PBKDF vs Split-Share ChaCha Sponge — NO literal 32-bit key numbers!)
  const keyMaterialInit = cleanExecKey
    ? `local _ps=${vTostr}((...)or(${vRawget} and ${vRawget}(${vEnv},"LUMYX_KEY"))or"");local _km={};for _i=1,#_ps do _km[_i]=${vByte}(_ps,_i)end;`
    : `local _s1,_s2=${fnB85Dec}(${pShareOrSalt}:sub(1,20)),${fnB85Dec}(${pShareOrSalt}:sub(21,40));local _km={};for _i=1,16 do _km[_i]=${vBxor}(_s1[_i],(_s2[_i]*29+(_i-1)*11)%256)end;`;

  // Integrity behavioral self-check (100% cross-Lua compatible — zero dependency on `debug`!)
  const integrityGuard = cfg.antiHook
    ? `if ${vByte}("L",1)~=76 or ${vChar}(88)~="X" then return end;`
    : "";

  const f64ReaderCode = features.hasFloatConst
    ? `local function ${fnReadF64}()local _1,_2,_3,_4,_5,_6,_7,_8=${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}();local _sg=_8>=128 and-1 or 1;local _ex=(_8%128)*16+${vFloor}(_7/16);local _mn=((((((_7%16)*256+_6)*256+_5)*256+_4)*256+_3)*256+_2)*256+_1;if _ex==0 and _mn==0 then return _sg*0 elseif _ex==2047 then return _mn==0 and _sg*(1/0)or(0/0)elseif _ex==0 then return _sg*_mn*(2^-1074)end;return _sg*(1+_mn/4503599627370496)*(2^(_ex-1023))end;`
    : "";

  const constReadBranch = features.hasFloatConst
    ? `if _tg==1 then _cs[_j]=${fnReadVI}()elseif _tg==2 then _cs[_j]=${fnReadF64}()elseif _tg==3 then `
    : `if _tg==1 then _cs[_j]=${fnReadVI}()elseif _tg==3 then `;

  // Build `fnWrap` signature & locals with ZERO unused variables!
  const wrapParams = vU ? `_pr,${vU}` : `_pr`;
  const protoLhs: string[] = ["_ia"];
  const protoRhs: string[] = ["_pr[4]"];
  if (features.hasParams || features.hasVarargOp) {
    protoLhs.push("_np", "_iv");
    protoRhs.push("_pr[2]", "_pr[3]");
  }
  if (vP) {
    protoLhs.push(vP);
    protoRhs.push("_pr[6]");
  }
  if (vK) {
    protoLhs.push(vK);
    protoRhs.push("_pr[7]");
  }
  const protoDestructureCode = `local ${protoLhs.join(",")}=${protoRhs.join(",")};`;

  const callFuncParams =
    features.hasParams || features.hasVarargOp ? "..." : "";

  let frameInitCode: string;
  if (features.hasParams || features.hasVarargOp) {
    frameInitCode =
      `local _an,_av=${vSelect}("#",...),{...};` +
      `local _r={};for _j=1,_np do _r[_j]=_av[_j]end;` +
      `local _vn,_va=0,{};` +
      `if _iv==1 and _an>_np then _vn=_an-_np;for _j=1,_vn do _va[_j]=_av[_np+_j]end end;` +
      `local _fr={t=0,v=_va,n=_vn};`;
  } else if (needsFrameObj) {
    frameInitCode = `local _r={};local _fr={t=0};`;
  } else {
    frameInitCode = `local _r={};`;
  }

  const returnHandlerInline = features.hasOpenTop
    ? `local _a,_b=_in[2],_in[3];if _b==0 then return elseif _b==1 then return _r[_a]elseif _b<0 then return ${vUnpack}(_r,_a,_fr.t)else return ${vUnpack}(_r,_a,_a+_b-1)end`
    : `local _a,_b=_in[2],_in[3];if _b==0 then return elseif _b==1 then return _r[_a]else return ${vUnpack}(_r,_a,_a+_b-1)end`;

  const handlerCallExpr =
    needsFrameObj ? `_h(_r,_in,_fr)` : `_h(_r,_in)`;

  const kResolverCode = vK
    ? `local _ch={};local function _kf(_ci)` +
      `local _cv=_cs[_ci];if ${vType}(_cv)~="table" then return _cv end;` +
      `local _ht=_ch[_ci];if _ht~=nil then return _ht end;` +
      `local _st,_ln,_eb=_cv[1],_cv[2],_cv[3];` +
      (cfg.encryptStrings
        ? `local _rl=(_st+_ps+_ci*${strPrime})%256;local _db={};for _k=1,_ln do local _e=_eb[_k];_db[_k]=${vBxor}(_e,_rl);_rl=(_rl*${strPrime}+_e+_k+6)%256 end;`
        : `local _db=_eb;`) +
      `local _o="";local _p=1;while _p<=_ln do local _q=_p+199;if _q>_ln then _q=_ln end;_o=_o..${vChar}(${vUnpack}(_db,_p,_q));_p=_q+1 end;` +
      `if _ln>${ephemeralMaxLen} then _ch[_ci]=_o end;` +
      `return _o end;`
    : "";

  const protoReturnTuple = vK
    ? `{_mr,_np,_iv,_ia,_uv,_sb,_kf}`
    : `{_mr,_np,_iv,_ia,_uv,_sb}`;

  const needsOuterVararg =
    Boolean(cleanExecKey) || features.hasParams || features.hasVarargOp;
  const outerFormalParams = cleanExecKey
    ? `${pPayload},${pAlpha},${pStr},${pTbl},${pMath},...`
    : `${pPayload},${pAlpha},${pShareOrSalt},${pStr},${pTbl},${pMath}${needsOuterVararg ? ",..." : ""}`;
  const outerCallArgs = cleanExecKey
    ? `"${envB85.encoded}","${sharesAlphabet}",string,table,math,...`
    : `"${envB85.encoded}","${sharesAlphabet}","${shareAB85}${shareBB85}",string,table,math${needsOuterVararg ? ",..." : ""}`;
  const rootInvokeArgs =
    features.hasParams || features.hasVarargOp ? "..." : "";

  const vmLine =
    `return(function(${outerFormalParams})` +
    `local ${vByte},${vFloor},${vError},${vRawget},_M=${pStr}.byte,${pMath}.floor,error,rawget,4294967296;` +
    `local ${vEnv}=_ENV or(${vRawget} and ${vRawget}(_G,"getfenv")and getfenv())or _G;` +
    `local ${vUnpack}=${pTbl}.unpack or(${vRawget} and ${vRawget}(${vEnv},"unpack"));` +
    optStdLines.join("") +
    integrityGuard +
    `local _b32=${vRawget} and ${vRawget}(${vEnv},"bit32");` +
    `local ${vBxor},${vRotl};` +
    `if _b32 and _b32.bxor and _b32.lrotate then ${vBxor},${vRotl}=_b32.bxor,_b32.lrotate else ` +
    `local _xt={};for _a=0,15 do _xt[_a]={};for _b=0,15 do local _r,_p,_x,_y=0,1,_a,_b;for _=1,4 do local _mx,_my=_x%2,_y%2;if _mx~=_my then _r=_r+_p end;_x,_y,_p=(_x-_mx)/2,(_y-_my)/2,_p*2 end;_xt[_a][_b]=_r end end;` +
    `${vBxor}=function(_x,_y)_x,_y=_x%_M,_y%_M;local _r,_p=0,1;while _x>0 or _y>0 do local _ax,_ay=_x%16,_y%16;_r=_r+_xt[_ax][_ay]*_p;_x,_y,_p=(_x-_ax)/16,(_y-_ay)/16,_p*16 end;return _r end;` +
    `${vRotl}=function(_x,_n)_x=_x%_M;local _s=2^_n;local _q=_M/_s;return ${vFloor}((_x%_q)*_s)+${vFloor}(_x/_q)end end;` +
    `local _lut={};for _i=1,85 do _lut[${vByte}(${pAlpha},_i)]=_i-1 end;` +
    `local function ${fnB85Dec}(_in)` +
    `local _out,_nl,_on,_idx={},#_in,0,1;` +
    `while _idx<=_nl do local _rm=_nl-_idx+1;local _cn=_rm>=5 and 5 or _rm;` +
    `local _v=0;for _j=0,4 do local _d=_j<_cn and _lut[${vByte}(_in,_idx+_j)]or 84;if not _d then ${vError}("LX:b85",0)end;_v=_v*85+_d end;` +
    `local _bs={${vFloor}(_v/16777216)%256,${vFloor}(_v/65536)%256,${vFloor}(_v/256)%256,_v%256};` +
    `local _nb=_cn==5 and 4 or(_cn-1);for _j=1,_nb do _on=_on+1;_out[_on]=_bs[_j]end;_idx=_idx+_cn end;` +
    `return _out,_on end;` +
    `local function _qr(_w,_a,_b,_c,_d)` +
    `_w[_a]=(_w[_a]+_w[_b])%_M;_w[_d]=${vRotl}(${vBxor}(_w[_d],_w[_a]),16);` +
    `_w[_c]=(_w[_c]+_w[_d])%_M;_w[_b]=${vRotl}(${vBxor}(_w[_b],_w[_c]),12);` +
    `_w[_a]=(_w[_a]+_w[_b])%_M;_w[_d]=${vRotl}(${vBxor}(_w[_d],_w[_a]),8);` +
    `_w[_c]=(_w[_c]+_w[_d])%_M;_w[_b]=${vRotl}(${vBxor}(_w[_b],_w[_c]),7)end;` +
    `local function ${fnPermute}(_w,_dr)` +
    `for _=1,_dr do ` +
    `_qr(_w,1,5,9,13);_qr(_w,2,6,10,14);_qr(_w,3,7,11,15);_qr(_w,4,8,12,16);` +
    `_qr(_w,1,6,11,16);_qr(_w,2,7,12,13);_qr(_w,3,8,9,14);_qr(_w,4,5,10,15)end end;` +
    `local _sg0={0x61707865,0x3320646e,0x79622d32,0x6b206574};` +
    `local function ${fnChachaBlk}(_k8,_ct,_n3)` +
    `local _in={_sg0[1],_sg0[2],_sg0[3],_sg0[4],_k8[1],_k8[2],_k8[3],_k8[4],_k8[5],_k8[6],_k8[7],_k8[8],_ct,_n3[1],_n3[2],_n3[3]};` +
    `local _wk={};for _i=1,16 do _wk[_i]=_in[_i]end;` +
    `${fnPermute}(_wk,10);for _i=1,16 do _wk[_i]=(_wk[_i]+_in[_i])%_M end;return _wk end;` +
    `local function ${fnWordsToBytes}(_w,_wc)` +
    `local _b={};for _i=1,_wc do local _v=_w[_i];local _o=(_i-1)*4;` +
    `_b[_o+1]=_v%256;_b[_o+2]=${vFloor}(_v/256)%256;_b[_o+3]=${vFloor}(_v/65536)%256;_b[_o+4]=${vFloor}(_v/16777216)%256 end;return _b end;` +
    `local function _leWord(_b,_o)return((_b[_o]or 0)+(_b[_o+1]or 0)*256+(_b[_o+2]or 0)*65536+(_b[_o+3]or 0)*16777216)%_M end;` +
    `local function ${fnDeriveKey}(_mb,_n3)` +
    `local _ml=#_mb;local _st={_sg0[1],_sg0[2],_sg0[3],_sg0[4],0,0,0,0,0,0,0,0,_ml,_n3[1],_n3[2],_n3[3]};` +
    `local _pl=${vFloor}((_ml+16)/16)*16;local _pd={};for _i=1,_ml do _pd[_i]=_mb[_i]end;_pd[_ml+1]=128;` +
    `for _off=0,_pl-16,16 do for _w=0,3 do _st[5+_w]=${vBxor}(_st[5+_w],_leWord(_pd,_off+_w*4+1))end;${fnPermute}(_st,4)end;` +
    `for _r=1,${sealed.kdfRounds} do _st[13]=(_st[13]+_r)%_M;${fnPermute}(_st,4)end;` +
    `return{_st[5],_st[6],_st[7],_st[8],_st[9],_st[10],_st[11],_st[12]}end;` +
    (cfg.antiTamper
      ? `local function ${fnMac128}(_k8,_n3,_ct,_cl)` +
        `local _ms=${fnChachaBlk}(_k8,0,_n3);_ms[13]=${vBxor}(_ms[13],_cl);_ms[14]=${vBxor}(_ms[14],${sealed.associatedByte});` +
        `local _pl=${vFloor}((_cl+16)/16)*16;local _pd={};for _i=1,_cl do _pd[_i]=_ct[_i]end;_pd[_cl+1]=128;` +
        `for _off=0,_pl-16,16 do for _w=0,3 do _ms[1+_w]=${vBxor}(_ms[1+_w],_leWord(_pd,_off+_w*4+1))end;${fnPermute}(_ms,4)end;` +
        `_ms[16]=${vBxor}(_ms[16],1);${fnPermute}(_ms,10);return ${fnWordsToBytes}(_ms,4)end;`
      : "") +
    `local ${vEnvBytes},${vEnvLen}=${fnB85Dec}(${pPayload});` +
    `if ${vEnvLen}<31 then ${vError}("LX:env",0)end;` +
    `local ${vNonce3}={_leWord(${vEnvBytes},1),_leWord(${vEnvBytes},5),_leWord(${vEnvBytes},9)};` +
    keyMaterialInit +
    `local ${vKey8}=${fnDeriveKey}(_km,${vNonce3});` +
    `local ${vCipherLen}=${vEnvLen}-28;local ${vCipher}={};` +
    `for _i=1,${vCipherLen} do ${vCipher}[_i]=${vEnvBytes}[12+_i]end;` +
    (cfg.antiTamper
      ? `local _tg=${fnMac128}(${vKey8},${vNonce3},${vCipher},${vCipherLen});local _df=0;` +
        `for _i=1,16 do _df=_df+${vBxor}(_tg[_i],${vEnvBytes}[12+${vCipherLen}+_i])end;` +
        `if _df~=0 then return end;`
      : "") +
    `local ${vPlain},_blk={},1;` +
    `for _off=0,${vCipherLen}-1,64 do ` +
    `local _ks=${fnWordsToBytes}(${fnChachaBlk}(${vKey8},_blk,${vNonce3}),16);_blk=_blk+1;` +
    `local _rem=${vCipherLen}-_off;local _ch=_rem<64 and _rem or 64;` +
    `for _j=1,_ch do ${vPlain}[_off+_j]=${vBxor}(${vCipher}[_off+_j],_ks[_j])end end;` +
    `local ${vPos}=1;` +
    `local function ${fnReadU8}()if ${vPos}>${vCipherLen} then ${vError}("LX:eof",0)end;local _x=${vPlain}[${vPos}];${vPos}=${vPos}+1;return _x end;` +
    `if ${fnReadU8}()~=76 or ${fnReadU8}()~=88 or ${fnReadU8}()~=51 then ${vError}("LX:mgc",0)end;` +
    `local function ${fnReadVU}()local _x,_s,_c=0,1,0;while true do _c=_c+1;if _c>5 then ${vError}("LX:var",0)end;local _b=${fnReadU8}();_x=_x+(_b%128)*_s;if _b<128 then return _x end;_s=_s*128 end end;` +
    `local function ${fnReadVI}()local _z=${fnReadVU}();return _z%2==0 and ${vFloor}(_z/2)or-${vFloor}((_z+1)/2)end;` +
    f64ReaderCode +
    `local ${vRuleMap}={${ruleMapEntries.join(",")}};` +
    `local function ${fnVerifyInstr}(_in,_bd)` +
    `local _rl=${vRuleMap}[_in[1]];if not _rl then return false end;` +
    `local _ok=false;if ${ruleBranches.join(" elseif ")} end;return _ok end;` +
    `local function ${fnLoadProto}(_pmr,_pnu)` +
    `local _ps,_mr,_np,_iv=${fnReadVU}(),${fnReadVU}(),${fnReadVU}(),${fnReadU8}();` +
    `if _mr<1 or _mr>4096 or _np>_mr or(_iv~=0 and _iv~=1)then ${vError}("LX:hdr",0)end;` +
    `local _nc,_cs=${fnReadVU}(),{};` +
    `for _j=1,_nc do local _tg=${fnReadU8}();` +
    constReadBranch +
    `local _st,_ln,_eb=${fnReadU8}(),${fnReadVU}(),{};for _k=1,_ln do _eb[_k]=${fnReadU8}()end;_cs[_j]={_st,_ln,_eb}` +
    `else ${vError}("LX:cst",0)end end;` +
    kResolverCode +
    `local _ni,_ia=${fnReadVU}(),{};if _ni<1 then ${vError}("LX:emp",0)end;` +
    `local _or=${vBxor}(_ps,${instrMask0})%128;` +
    `for _j=1,_ni do local _op,_a,_b,_c;${readFieldsCode};` +
    `local _ro=${vBxor}(_op,_or);_or=(_or+${instrStep}+_ro)%128;` +
    `_ia[_j]={_ro,_a,_b,_c}end;` +
    `local _nu,_uv=${fnReadVU}(),{};` +
    `for _j=1,_nu do local _ul,_ui=${fnReadU8}(),${fnReadVU}();` +
    `if(_ul==1 and(_ui<1 or _ui>_pmr))or(_ul==0 and(_ui<1 or _ui>_pnu))or(_ul~=0 and _ul~=1)then ${vError}("LX:upv",0)end;` +
    `_uv[_j]={_ul,_ui}end;` +
    `local _ns,_sb=${fnReadVU}(),{};` +
    `for _j=1,_ns do _sb[_j]=${fnLoadProto}(_mr,_nu)end;` +
    `local _bd={_mr,_nc,_ni,_nu,_ns};` +
    `for _j=1,_ni do if not ${fnVerifyInstr}(_ia[_j],_bd)then ${vError}("LumyxVM: bytecode verification failed",0)end end;` +
    `return ${protoReturnTuple}end;` +
    `local ${fnWrap};function ${fnWrap}(${wrapParams})` +
    protoDestructureCode +
    `local _ni=#_ia;` +
    `local _H={${dispatchEntries.join(",")}};` +
    `return function(${callFuncParams})` +
    frameInitCode +
    `local _pc=1;` +
    `while _pc<=_ni do ` +
    `local _in=_ia[_pc];local _op=_in[1];` +
    `if _op==${returnOpCode} then ${returnHandlerInline} end;` +
    `local _h=_H[_op];if not _h then ${vError}("LX:opc",0)end;` +
    `local _nx=${handlerCallExpr};_pc=_nx or(_pc+1)` +
    `end end end;` +
    `local _rt=${fnLoadProto}(0,0);` +
    `if ${vPos}~=${vCipherLen}+1 then ${vError}("LX:trl",0)end;` +
    `${vPlain}=nil;` +
    `return ${fnWrap}(_rt)(${rootInvokeArgs})` +
    `end)(${outerCallArgs})`;

  const cleanWatermark = cfg.watermark?.trim();
  const finalCode = cleanWatermark
    ? `-- ${cleanWatermark.replace(/[\r\n]+/g, " ")}\n${vmLine}`
    : vmLine;

  return {
    code: finalCode,
    bytecodeBytes: rawBytecode.length,
    opcodesCount: realOps.length,
  };
}
