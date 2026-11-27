import { CompiledProto, LogicalOp } from "./compiler";
import {
  CompactNamer,
  encodeShuffledBase85,
  fnvHash65599,
  SeededRng,
  xorshift32,
} from "./prng";

export interface EmitVmConfig {
  rootProto: CompiledProto;
  usedOps: Set<LogicalOp>;
  mode: "light" | "balanced" | "max";
  watermark?: string;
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

interface ProtoFeatures {
  hasFloatConst: boolean;
  hasSubProtos: boolean;
  hasMultiCall: boolean;
}

function inspectProtoFeatures(p: CompiledProto, out: ProtoFeatures): void {
  if (p.protos.length > 0) out.hasSubProtos = true;
  for (const c of p.constants) {
    if (c.kind === "number" && !isCompactInt(c.value)) {
      out.hasFloatConst = true;
    }
  }
  for (const ins of p.instructions) {
    if (ins.op === "CALL" && (ins.b < 0 || ins.c < 0 || ins.c > 1)) {
      out.hasMultiCall = true;
    }
  }
  for (const child of p.protos) {
    inspectProtoFeatures(child, out);
  }
}

export function emitPolymorphicVm(cfg: EmitVmConfig): EmitVmConfig extends never ? never : EmitVmOutput {
  const { rng } = cfg;
  const namer = new CompactNamer(rng);

  const features: ProtoFeatures = {
    hasFloatConst: false,
    hasSubProtos: false,
    hasMultiCall: false,
  };
  inspectProtoFeatures(cfg.rootProto, features);
  const needsPack = features.hasMultiCall || cfg.usedOps.has("TFORLOOP");

  // 1. Build per-compilation Polymorphic Opcode Table (Dead-Opcode Stripped + Decoys)
  const realOps = Array.from(cfg.usedOps);
  if (!cfg.usedOps.has("RETURN")) realOps.push("RETURN");

  type DispatchEntry =
    | { kind: "real"; op: LogicalOp; code: number }
    | { kind: "decoy"; decoyVariant: number; code: number };

  const decoyCount = !cfg.polymorphicDecoys
    ? 0
    : cfg.mode === "max"
      ? 4
      : cfg.mode === "balanced"
        ? 2
        : 0;

  const totalOps = realOps.length + decoyCount;
  const shuffledCodes = rng.shuffle(
    Array.from({ length: totalOps }, (_, idx) => idx)
  );

  const opCodeMap = new Map<LogicalOp, number>();
  const entries: DispatchEntry[] = [];

  for (let i = 0; i < realOps.length; i++) {
    const code = shuffledCodes[i];
    opCodeMap.set(realOps[i], code);
    entries.push({ kind: "real", op: realOps[i], code });
  }
  for (let d = 0; d < decoyCount; d++) {
    entries.push({
      kind: "decoy",
      decoyVariant: d % 3,
      code: shuffledCodes[realOps.length + d],
    });
  }
  entries.sort((a, b) => a.code - b.code);

  // 2. Per-build operand permutation `[op, a, b, c]` -> shuffled order in binary stream
  const fieldPerm = rng.shuffle([0, 1, 2, 3]);
  const instrMask0 = rng.int(17, 121);
  const instrStep = rng.int(3, 29) | 1;

  const strPrime = (rng.int(31, 251) | 1) >>> 0;
  const strGlobalSalt = rng.int(1, 0xfffffff);

  // 3. Serialize Proto hierarchy into binary buffer
  const writer = new ByteWriter();

  const writeProto = (p: CompiledProto) => {
    const protoSalt = rng.int(1, 0x7fff);
    writer.varUint(protoSalt);
    if (features.hasSubProtos) {
      writer.varUint(p.numParams);
      writer.u8(p.isVararg ? 1 : 0);
    }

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
          let rolling =
            (cSalt + protoSalt + (ci + 1) * strPrime + (strGlobalSalt & 0xff)) &
            0xff;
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
      const ins = p.instructions[pc];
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

    if (features.hasSubProtos) {
      writer.varUint(p.upvals.length);
      for (const u of p.upvals) {
        writer.u8(u.isLocal);
        writer.varUint(u.idx);
      }

      writer.varUint(p.protos.length);
      for (const child of p.protos) {
        writeProto(child);
      }
    }
  };

  writeProto(cfg.rootProto);
  const rawBytecode = writer.toUint8Array();

  // 4. Append 16-bit MAC + Encrypt entire bytecode with Xorshift32-Weyl-CBC
  const macInitA = rng.int(19, 239);
  const macInitB = rng.int(23, 241);
  let macA = macInitA;
  let macB = macInitB;
  for (let i = 0; i < rawBytecode.length; i++) {
    macA = (macA + rawBytecode[i] + 17) & 0xff;
    macB = (macB ^ ((macA * 13) & 0xff)) & 0xff;
  }

  const plainWithMac = new Uint8Array(rawBytecode.length + 2);
  plainWithMac.set(rawBytecode, 0);
  plainWithMac[rawBytecode.length] = macA;
  plainWithMac[rawBytecode.length + 1] = macB;

  const sigTag = `LMX3::${rng.nextU32().toString(16).toUpperCase().padStart(8, "0")}`;
  const hashInit = (rng.nextU32() | 1) >>> 0;
  const sigHash = cfg.antiTamper ? fnvHash65599(sigTag, hashInit) : 0;
  const hookCanary = cfg.antiHook ? rng.int(0x1001, 0x7fff) : 0;
  const hookPoison = cfg.antiHook ? rng.int(0x9001, 0xffff) : 0;

  const masterSeed = (rng.nextU32() | 1) >>> 0;
  const weylStep = (rng.nextU32() | 1) >>> 0;
  const seedMask = (((masterSeed - hookCanary) >>> 0) ^ sigHash) >>> 0;

  const cipherBytes = new Uint8Array(plainWithMac.length);
  let kState = masterSeed >>> 0;
  let wState = Math.imul(weylStep, 7) >>> 0;

  for (let i = 0; i < plainWithMac.length; i++) {
    wState = (wState + weylStep) >>> 0;
    kState = (kState ^ wState) >>> 0;
    kState = xorshift32(kState);
    const ks = (kState ^ (kState >>> 8) ^ (kState >>> 16)) & 0xff;
    const cByte = (plainWithMac[i] ^ ks) & 0xff;
    cipherBytes[i] = cByte;
    kState = (kState ^ Math.imul(cByte, 65793)) >>> 0;
  }

  // 5. Encode encrypted bytecode in per-build Shuffled Base85
  const b85 = encodeShuffledBase85(cipherBytes, rng);

  // 6. Emit Compact Single-Line Polymorphic Luau VM
  // All `n()` symbols start with [a-zA-Z], strictly disjoint from `_*` scratch locals!
  const n = () => namer.next();

  const pPayload = n();
  const pAlpha = n();
  const pSig = n();
  const pStr = n();
  const pTbl = n();
  const pMath = n();
  const pBit = n();
  const pDbg = n();

  const vByte = n();
  const vChar = n();
  const vFloor = n();
  const vUnpack = n();
  const vSelect = n();
  const vTonum = n();
  const vTostr = n();
  const vType = n();
  const vNext = n();
  const vGetmt = n();
  const vPcall = n();
  const vEnv = n();
  const vBxor = n();
  const vPack = n();

  const vLineA = n();
  const vLineB = n();
  const vKey = n();
  const vWeyl = n();
  const vLut = n();
  const vStream = n();
  const vPos = n();

  const fnReadU8 = n();
  const fnReadVU = n();
  const fnReadVI = n();
  const fnReadF64 = n();
  const fnReadProto = n();
  const fnWrap = n();

  const vR = n();
  const vU = n();
  const vK = n();
  const vP = n();
  const vI = n();
  const vPc = n();
  const vTop = n();
  const vVa = n();
  const vVn = n();
  const vIns = n();
  const vOp = n();
  const vA = n();
  const vB = n();
  const vC = n();

  const emitOpHandler = (entry: DispatchEntry): string => {
    if (entry.kind === "decoy") {
      if (entry.decoyVariant === 0) return `${vR}[${vA}]=${vBxor}(${vB},${vC})`;
      if (entry.decoyVariant === 1) return `${vTop}=${vA}+${vB}`;
      return `${vPc}=${vPc}+${vC}`;
    }

    switch (entry.op) {
      case "MOVE":
        return `${vR}[${vA}]=${vR}[${vB}]`;
      case "LOADNIL":
        return `for _i=${vA},${vB} do ${vR}[_i]=nil end`;
      case "LOADBOOL":
        return `${vR}[${vA}]=(${vB}~=0)`;
      case "LOADK":
        return `${vR}[${vA}]=${vK}(${vB})`;
      case "GETENV":
        return `${vR}[${vA}]=${vEnv}[${vK}(${vB})]`;
      case "SETENV":
        return `${vEnv}[${vK}(${vB})]=${vR}[${vA}]`;
      case "NEWCELL":
        return `${vR}[${vA}]={${vR}[${vB}]}`;
      case "GETCELL":
        return `${vR}[${vA}]=${vR}[${vB}][1]`;
      case "SETCELL":
        return `${vR}[${vA}][1]=${vR}[${vB}]`;
      case "GETUPVAL":
        return `${vR}[${vA}]=${vU}[${vB}][1]`;
      case "SETUPVAL":
        return `${vU}[${vB}][1]=${vR}[${vA}]`;
      case "NEWTABLE":
        return `${vR}[${vA}]={}`;
      case "GETTAB":
        return `${vR}[${vA}]=${vR}[${vB}][${vR}[${vC}]]`;
      case "SETTAB":
        return `${vR}[${vA}][${vR}[${vB}]]=${vR}[${vC}]`;
      case "GETPROP":
        return `${vR}[${vA}]=${vR}[${vB}][${vK}(${vC})]`;
      case "SETPROP":
        return `${vR}[${vA}][${vK}(${vB})]=${vR}[${vC}]`;
      case "SELF":
        return `local _s=${vR}[${vB}];${vR}[${vA}+1]=_s;${vR}[${vA}]=_s[${vK}(${vC})]`;
      case "SETLIST":
        return `local _t=${vR}[${vA}];local _n=${vC}<0 and(${vTop}-${vA})or ${vC};for _i=1,_n do _t[${vB}+_i-1]=${vR}[${vA}+_i]end`;
      case "UNM":
        return `${vR}[${vA}]=-${vR}[${vB}]`;
      case "NOT":
        return `${vR}[${vA}]=not ${vR}[${vB}]`;
      case "LEN":
        return `${vR}[${vA}]=#${vR}[${vB}]`;
      case "TOSTR":
        return `${vR}[${vA}]=${vTostr}(${vR}[${vB}])`;
      case "ADD":
        return `${vR}[${vA}]=${vR}[${vB}]+${vR}[${vC}]`;
      case "SUB":
        return `${vR}[${vA}]=${vR}[${vB}]-${vR}[${vC}]`;
      case "MUL":
        return `${vR}[${vA}]=${vR}[${vB}]*${vR}[${vC}]`;
      case "DIV":
        return `${vR}[${vA}]=${vR}[${vB}]/${vR}[${vC}]`;
      case "IDIV":
        return `${vR}[${vA}]=${vFloor}(${vR}[${vB}]/${vR}[${vC}])`;
      case "MOD":
        return `${vR}[${vA}]=${vR}[${vB}]%${vR}[${vC}]`;
      case "POW":
        return `${vR}[${vA}]=${vR}[${vB}]^${vR}[${vC}]`;
      case "CONCAT":
        return `${vR}[${vA}]=${vR}[${vB}]..${vR}[${vC}]`;
      case "EQ":
        return `${vR}[${vA}]=(${vR}[${vB}]==${vR}[${vC}])`;
      case "NE":
        return `${vR}[${vA}]=(${vR}[${vB}]~=${vR}[${vC}])`;
      case "LT":
        return `${vR}[${vA}]=(${vR}[${vB}]<${vR}[${vC}])`;
      case "LE":
        return `${vR}[${vA}]=(${vR}[${vB}]<=${vR}[${vC}])`;
      case "JMP":
        return `${vPc}=${vB}`;
      case "JMPF":
        return `if not ${vR}[${vA}] then ${vPc}=${vB} end`;
      case "JMPT":
        return `if ${vR}[${vA}] then ${vPc}=${vB} end`;
      case "FORPREP":
        return `${vR}[${vA}]=${vTonum}(${vR}[${vA}]);${vR}[${vA}+1]=${vTonum}(${vR}[${vA}+1]);local _s=${vTonum}(${vR}[${vA}+2]);${vR}[${vA}+2]=_s;if(_s>0 and ${vR}[${vA}]>${vR}[${vA}+1])or(_s<=0 and ${vR}[${vA}]<${vR}[${vA}+1])then ${vPc}=${vB} end`;
      case "FORLOOP":
        return `local _s=${vR}[${vA}+2];local _n=${vR}[${vA}]+_s;if(_s>0 and _n<=${vR}[${vA}+1])or(_s<=0 and _n>=${vR}[${vA}+1])then ${vR}[${vA}]=_n;${vPc}=${vB} end`;
      case "TFORPREP":
        return `local _it=${vR}[${vA}];if ${vType}(_it)~="function" then local _mt=${vGetmt} and ${vGetmt}(_it);if ${vType}(_mt)=="table" and _mt.__iter then ${vR}[${vA}],${vR}[${vA}+1],${vR}[${vA}+2]=_mt.__iter(_it)elseif ${vType}(_it)=="table" then ${vR}[${vA}],${vR}[${vA}+1],${vR}[${vA}+2]=${vNext},_it,nil end end;${vPc}=${vB}`;
      case "TFORLOOP":
        return `local _n,_t=${vPack}(${vR}[${vA}](${vR}[${vA}+1],${vR}[${vA}+2]));for _i=1,${vC} do ${vR}[${vA}+2+_i]=_t[_i]end;if ${vR}[${vA}+3]~=nil then ${vR}[${vA}+2]=${vR}[${vA}+3];${vPc}=${vB} end`;
      case "CLOSURE":
        return `local _cp=${vP}[${vB}];local _uv={};local _nu=#_cp[4];for _i=1,_nu do local _d=_cp[4][_i];_uv[_i]=_d[1]==1 and ${vR}[_d[2]]or ${vU}[_d[2]]end;${vR}[${vA}]=${fnWrap}(_cp,_uv)`;
      case "CALL": {
        if (!features.hasMultiCall) {
          return (
            `local _f=${vR}[${vA}];` +
            `if ${vC}==0 then ` +
            `if ${vB}==1 then _f(${vR}[${vA}+1])else _f(${vUnpack}(${vR},${vA}+1,${vA}+${vB}))end ` +
            `elseif ${vB}==1 then ${vR}[${vA}]=_f(${vR}[${vA}+1])` +
            `else ${vR}[${vA}]=_f(${vUnpack}(${vR},${vA}+1,${vA}+${vB}))end`
          );
        }
        return (
          `local _f=${vR}[${vA}];local _l=${vB}<0 and ${vTop} or(${vA}+${vB});` +
          `if ${vC}==0 then _f(${vUnpack}(${vR},${vA}+1,_l))` +
          `elseif ${vC}==1 then ${vR}[${vA}]=_f(${vUnpack}(${vR},${vA}+1,_l))` +
          `else local _n,_t=${vPack}(_f(${vUnpack}(${vR},${vA}+1,_l)));` +
          `if ${vC}<0 then for _i=1,_n do ${vR}[${vA}+_i-1]=_t[_i]end;${vTop}=${vA}+_n-1 ` +
          `else for _i=1,${vC} do ${vR}[${vA}+_i-1]=_t[_i]end end end`
        );
      }
      case "VARARG":
        return `if ${vB}<0 then for _i=1,${vVn} do ${vR}[${vA}+_i-1]=${vVa}[_i]end;${vTop}=${vA}+${vVn}-1 else for _i=1,${vB} do ${vR}[${vA}+_i-1]=${vVa}[_i]end end`;
      case "RETURN":
        return `if ${vB}==0 then return elseif ${vB}==1 then return ${vR}[${vA}]elseif ${vB}<0 then return ${vUnpack}(${vR},${vA},${vTop})else return ${vUnpack}(${vR},${vA},${vA}+${vB}-1)end`;
    }
  };

  const buildDispatchTree = (lo: number, hi: number): string => {
    if (lo === hi) return emitOpHandler(entries[lo]);
    if (hi - lo === 1) {
      return `if ${vOp}==${entries[lo].code} then ${emitOpHandler(entries[lo])} else ${emitOpHandler(entries[hi])} end`;
    }
    const mid = (lo + hi) >> 1;
    const pivotCode = entries[mid + 1].code;
    return `if ${vOp}<${pivotCode} then ${buildDispatchTree(lo, mid)} else ${buildDispatchTree(mid + 1, hi)} end`;
  };

  const dispatchTreeCode = buildDispatchTree(0, entries.length - 1);

  const vSigAcc = n();
  const vHookVal = n();
  const vChkFn = n();

  const antiTamperPart = cfg.antiTamper
    ? `local ${vSigAcc}=${hashInit};for _i=1,#${pSig} do ${vSigAcc}=(${vBxor}(${vSigAcc},${vByte}(${pSig},_i))*65599)%4294967296 end;`
    : `local ${vSigAcc}=0;`;

  const antiHookPart = cfg.antiHook
    ? `local ${vHookVal}=${hookCanary};if ${pDbg} then local function ${vChkFn}(_f)if ${pDbg}.info then local _s=${pDbg}.info(_f,"s");return not _s or(${vByte}(_s,1)==91 and ${vByte}(_s,2)==67)elseif ${pDbg}.getinfo then local _g=${pDbg}.getinfo(_f,"S");return not _g or not _g.what or ${vByte}(_g.what,1)==67 end;return true end;if not(${vChkFn}(${vByte})and ${vChkFn}(${vChar})and ${vChkFn}(${vPcall}))then ${vHookVal}=${hookPoison} end end;`
    : `local ${vHookVal}=0;`;

  const lineCheckStart = cfg.antiTamper
    ? `local ${vLineA}=${pDbg} and ${pDbg}.info and ${pDbg}.info(1,"l")or 0;`
    : `local ${vLineA}=0;`;
  const lineCheckEnd = cfg.antiTamper
    ? `local ${vLineB}=${pDbg} and ${pDbg}.info and ${pDbg}.info(1,"l")or 0;`
    : `local ${vLineB}=0;`;

  const slotVars = ["_op", "_a", "_b", "_c"];
  const readFieldsCode = fieldPerm
    .map((which) =>
      which === 0 ? `_op=${fnReadVU}()` : `${slotVars[which]}=${fnReadVI}()`
    )
    .join(";");

  const ephemeralMaxLen = cfg.mode === "max" ? 256 : 0;

  const f64ReaderCode = features.hasFloatConst
    ? `local function ${fnReadF64}()local _1,_2,_3,_4,_5,_6,_7,_8=${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}(),${fnReadU8}();local _sg=_8>=128 and-1 or 1;local _ex=(_8%128)*16+${vFloor}(_7/16);local _mn=((((((_7%16)*256+_6)*256+_5)*256+_4)*256+_3)*256+_2)*256+_1;if _ex==0 and _mn==0 then return _sg*0 elseif _ex==2047 then return _mn==0 and _sg*(1/0)or(0/0)elseif _ex==0 then return _sg*_mn*(2^-1074)end;return _sg*(1+_mn/4503599627370496)*(2^(_ex-1023))end;`
    : "";

  const packHelperCode = needsPack
    ? `local function ${vPack}(...)return ${vSelect}("#",...),{...}end;`
    : "";

  const protoHeaderRead = features.hasSubProtos
    ? `local _ps,_np,_iv=${fnReadVU}(),${fnReadVU}(),${fnReadU8}();`
    : `local _ps,_np,_iv=${fnReadVU}(),0,1;`;

  const constReadBranch = features.hasFloatConst
    ? `if _tg==1 then _cs[_j]=${fnReadVI}()elseif _tg==2 then _cs[_j]=${fnReadF64}()else `
    : `if _tg==1 then _cs[_j]=${fnReadVI}()else `;

  const subProtoTailRead = features.hasSubProtos
    ? `local _nu,_uv=${fnReadVU}(),{};for _j=1,_nu do _uv[_j]={${fnReadU8}(),${fnReadVU}()}end;local _ns,_sb=${fnReadVU}(),{};for _j=1,_ns do _sb[_j]=${fnReadProto}()end;return{_np,_iv,_ia,_uv,_sb,_kf}end;`
    : `return{_np,_iv,_ia,nil,nil,_kf}end;`;

  const vmLine =
    `return(function(${pPayload},${pAlpha},${pSig},${pStr},${pTbl},${pMath},${pBit},${pDbg},...)` +
    `${lineCheckStart}` +
    `local ${vByte},${vChar},${vFloor}=${pStr}.byte,${pStr}.char,${pMath}.floor;` +
    `local ${vUnpack},${vSelect},${vTonum},${vTostr},${vType},${vNext},${vGetmt},${vPcall}=unpack or ${pTbl}.unpack,select,tonumber,tostring,type,next,getmetatable,pcall;` +
    `local ${vEnv}=(getfenv and getfenv())or _ENV or _G;` +
    `local ${vBxor}=${pBit} and ${pBit}.bxor or function(_x,_y)_x,_y=_x%4294967296,_y%4294967296;local _r,_p=0,1;while _x>0 or _y>0 do local _m,_n=_x%2,_y%2;if _m~=_n then _r=_r+_p end;_x,_y,_p=(_x-_m)/2,(_y-_n)/2,_p*2 end;return _r end;` +
    `${packHelperCode}` +
    `${antiTamperPart}` +
    `${antiHookPart}` +
    `${lineCheckEnd}` +
    `local ${vKey}=(${vBxor}(${seedMask},${vSigAcc})+${vHookVal}+(${vLineB}-${vLineA})*2654435761)%4294967296;` +
    `local ${vWeyl}=(${weylStep}*7)%4294967296;` +
    `local ${vLut}={};for _i=1,85 do ${vLut}[${vByte}(${pAlpha},_i)]=_i-1 end;` +
    `local ${vStream},_nl,_on={},#${pPayload},0;local _idx=1;` +
    `while _idx<=_nl do ` +
    `local _rm=_nl-_idx+1;local _cn=_rm>=5 and 5 or _rm;` +
    `local _v=0;for _j=0,4 do _v=_v*85+(_j<_cn and ${vLut}[${vByte}(${pPayload},_idx+_j)]or 84)end;` +
    `local _bs={${vFloor}(_v/16777216)%256,${vFloor}(_v/65536)%256,${vFloor}(_v/256)%256,_v%256};` +
    `local _nb=_cn==5 and 4 or(_cn-1);` +
    `for _j=1,_nb do local _cb=_bs[_j];` +
    `${vWeyl}=(${vWeyl}+${weylStep})%4294967296;` +
    `${vKey}=${vBxor}(${vKey},${vWeyl});` +
    `${vKey}=${vBxor}(${vKey},(${vKey}*8192)%4294967296);` +
    `${vKey}=${vBxor}(${vKey},${vFloor}(${vKey}/131072));` +
    `${vKey}=${vBxor}(${vKey},(${vKey}*32)%4294967296);` +
    `local _ks=${vBxor}(${vBxor}(${vKey},${vFloor}(${vKey}/256)),${vFloor}(${vKey}/65536))%256;` +
    `_on=_on+1;${vStream}[_on]=${vBxor}(_cb,_ks);` +
    `${vKey}=${vBxor}(${vKey},(_cb*65793)%4294967296) ` +
    `end;_idx=_idx+_cn end;` +
    `if _on<3 then return end;` +
    `local _ma,_mb=${macInitA},${macInitB};` +
    `for _j=1,_on-2 do _ma=(_ma+${vStream}[_j]+17)%256;_mb=${vBxor}(_mb,(_ma*13)%256)end;` +
    `if _ma~=${vStream}[_on-1]or _mb~=${vStream}[_on]then return end;` +
    `local ${vPos}=1;` +
    `local function ${fnReadU8}()local _x=${vStream}[${vPos}];${vPos}=${vPos}+1;return _x end;` +
    `local function ${fnReadVU}()local _x,_s=0,1;while true do local _b=${fnReadU8}();_x=_x+(_b%128)*_s;if _b<128 then return _x end;_s=_s*128 end end;` +
    `local function ${fnReadVI}()local _z=${fnReadVU}();return _z%2==0 and ${vFloor}(_z/2)or-${vFloor}((_z+1)/2)end;` +
    `${f64ReaderCode}` +
    `local function ${fnReadProto}()` +
    `${protoHeaderRead}` +
    `local _nc,_cs,_ch=${fnReadVU}(),{},{};` +
    `for _j=1,_nc do local _tg=${fnReadU8}();` +
    `${constReadBranch}` +
    `local _st,_ln,_eb=${fnReadU8}(),${fnReadVU}(),{};for _k=1,_ln do _eb[_k]=${fnReadU8}()end;_cs[_j]={_st,_ln,_eb}end end;` +
    `local function _kf(_ci)` +
    `local _cv=_cs[_ci];if ${vType}(_cv)~="table" then return _cv end;` +
    `local _ht=_ch[_ci];if _ht~=nil then return _ht end;` +
    `local _st,_ln,_eb=_cv[1],_cv[2],_cv[3];` +
    (cfg.encryptStrings
      ? `local _rl=(_st+_ps+_ci*${strPrime}+(${vLineB}-${vLineA})+${strGlobalSalt & 0xff})%256;` +
        `local _db={};for _k=1,_ln do local _e=_eb[_k];_db[_k]=${vBxor}(_e,_rl);_rl=(_rl*${strPrime}+_e+_k+6)%256 end;`
      : `local _db=_eb;`) +
    `local _o="";local _p=1;while _p<=_ln do local _q=_p+199;if _q>_ln then _q=_ln end;_o=_o..${vChar}(${vUnpack}(_db,_p,_q));_p=_q+1 end;` +
    `if _ln>${ephemeralMaxLen} then _ch[_ci]=_o end;` +
    `return _o end;` +
    `local _ni,_ia=${fnReadVU}(),{};` +
    `local _or=${vBxor}(_ps,${instrMask0})%128;` +
    `for _j=1,_ni do local _op,_a,_b,_c;${readFieldsCode};` +
    `local _ro=${vBxor}(_op,_or);_or=(_or+${instrStep}+_ro)%128;` +
    `_ia[_j]={_ro,_a,_b,_c}end;` +
    `${subProtoTailRead}` +
    `local ${fnWrap};function ${fnWrap}(_pr,${vU})` +
    `local _np,_iv,${vI},${vP},${vK}=_pr[1],_pr[2],_pr[3],_pr[5],_pr[6];` +
    `return function(...)` +
    `local _an,${vVa}=${vSelect}("#",...),{...};` +
    `local ${vR},${vVn},${vTop}={},0,0;` +
    `for _j=1,_np do ${vR}[_j]=${vVa}[_j]end;` +
    `if _iv==1 and _an>_np then ${vVn}=_an-_np;local _v2={};for _j=1,${vVn} do _v2[_j]=${vVa}[_np+_j]end;${vVa}=_v2 else ${vVa}={}end;` +
    `local ${vPc}=1;` +
    `while ${vPc}>0 do ` +
    `local ${vIns}=${vI}[${vPc}];${vPc}=${vPc}+1;` +
    `local ${vOp},${vA},${vB},${vC}=${vIns}[1],${vIns}[2],${vIns}[3],${vIns}[4];` +
    `${dispatchTreeCode}` +
    ` end end end;` +
    `local _rt=${fnReadProto}();${vStream}=nil;` +
    `return ${fnWrap}(_rt,{})(...)` +
    `end)("${b85.encoded}","${b85.alphabet}","${sigTag}",string,table,math,bit32,debug,...)`;

  const cleanWatermark = cfg.watermark?.trim();
  const finalCode = cleanWatermark
    ? `-- ${cleanWatermark.replace(/[\r\n]+/g, " ")}\n${vmLine}`
    : vmLine;

  return {
    code: finalCode,
    bytecodeBytes: rawBytecode.length,
    opcodesCount: entries.length,
  };
}
