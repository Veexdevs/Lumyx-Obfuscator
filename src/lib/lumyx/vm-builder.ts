import { EncryptedStream, SLASH_WAVE_BASE_PATTERNS } from "./cipher";
import { HomoglyphGenerator, obfuscateIntExpr, SeededRng } from "./identifiers";
import { LumyxPatternStyle } from "./types";

export interface BuildVmOptions {
  stream: EncryptedStream;
  patternStyle: LumyxPatternStyle;
  sigTag: string;
  watermark: string;
  antiTamper: boolean;
  antiHook: boolean;
  opaquePredicates: boolean;
  includeDecoyChamber: boolean;
  namer: HomoglyphGenerator;
  rng: SeededRng;
}

export interface BuiltVmOutput {
  code: string;
  vmStatesCount: number;
}

function buildDecoySlashRibbon(rng: SeededRng, cols = 84): string {
  let out = "";
  while (out.length < cols) {
    out += SLASH_WAVE_BASE_PATTERNS[rng.int(0, SLASH_WAVE_BASE_PATTERNS.length - 1)];
  }
  return out.slice(0, cols);
}

export function buildLumyxVm(opts: BuildVmOptions): BuiltVmOutput {
  const {
    stream,
    patternStyle,
    sigTag,
    watermark,
    antiTamper,
    antiHook,
    opaquePredicates,
    includeDecoyChamber,
    namer,
    rng,
  } = opts;

  const id = () => namer.next(7);

  // VM Parameters & Core Registers (100% homoglyph sequences)
  const pStream = id();
  const pSig = id();
  const pStr = id();
  const pTbl = id();
  const pMth = id();
  const pBit = id();
  const pDecoy = includeDecoyChamber ? `,${id()}` : "";

  const vByte = id();
  const vChar = id();
  const vConcat = id();
  const vFloor = id();
  const vBx = id();
  const vLs = id();
  const vRs = id();
  const vLoader = id();

  const vSt = id();
  const vCipherStr = id();
  const vKeyState = id();
  const vWeyl = id();
  const vWeylStep = id();
  const vRaw = id();
  const vPlain = id();
  const vLut = id();

  const usedStateIds = new Set<number>([0]);
  const allocState = (): number => {
    let s = rng.int(0x11, 0x7ef);
    while (usedStateIds.has(s)) s = rng.int(0x11, 0x7ef);
    usedStateIds.add(s);
    return s;
  };

  const ST_INIT = allocState();
  const ST_UNWEAVE = allocState();
  const ST_INFLATE = allocState();
  const ST_EXEC = allocState();
  const ST_DECOY_1 = allocState();
  const ST_DECOY_2 = allocState();

  // State 1: Key Schedule + Anti-Tamper + Anti-Hook
  const vIdx = id();
  const vTagHash = id();
  const vHookDelta = id();
  const vDbgSrc = id();
  const vDbgTbl = id();

  const initLines: string[] = [
    `${vCipherStr}=${pStream}:gsub("%s+","")`,
    `${vLoader}=loadstring or load`,
    `if debug and debug.sethook then pcall(debug.sethook)end`,
  ];

  if (antiTamper) {
    const hInitA = 0x408e4ee2; // * 2 + 1 === 0x811c9dc5
    initLines.push(
      `local ${vTagHash}=${obfuscateIntExpr(hInitA, rng)}*2+1`,
      `for ${vIdx}=1,#${pSig} do ${vTagHash}=(${vBx}(${vTagHash},${vByte}(${pSig},${vIdx}))*65599)%4294967296 end`
    );
  } else {
    initLines.push(`local ${vTagHash}=0`);
  }

  if (antiHook) {
    initLines.push(
      `local ${vHookDelta}=${obfuscateIntExpr(0x1337, rng)}`,
      `if debug and ${vLoader} then`,
      `if debug.info then local ${vDbgSrc}=debug.info(${vLoader},"s")if ${vDbgSrc} and(${vByte}(${vDbgSrc},1)~=${obfuscateIntExpr(91, rng)} or ${vByte}(${vDbgSrc},2)~=${obfuscateIntExpr(67, rng)})then ${vHookDelta}=${obfuscateIntExpr(0xdead, rng)} end`,
      `elseif debug.getinfo then local ${vDbgTbl}=debug.getinfo(${vLoader},"S")if ${vDbgTbl} and ${vDbgTbl}.what and ${vByte}(${vDbgTbl}.what,1)~=${obfuscateIntExpr(67, rng)} then ${vHookDelta}=${obfuscateIntExpr(0xdead, rng)} end end`,
      `end`
    );
  } else {
    initLines.push(`local ${vHookDelta}=0`);
  }

  initLines.push(
    `${vWeylStep}=${obfuscateIntExpr(stream.weylStep, rng)}`,
    `${vKeyState}=(${vBx}(${obfuscateIntExpr(stream.initialKey, rng)},${vTagHash})+${vHookDelta})%4294967296`,
    `${vWeyl}=(${vWeylStep}*7)%4294967296`,
    `${vSt}=${obfuscateIntExpr(ST_UNWEAVE, rng)}`
  );

  // State 2: Unweave RLL-2 /\/\/\ (14 chars/byte) or 4-glyph (4 chars/byte) + Stream Decrypt
  const unweaveLines: string[] = [];
  const uLen = id();
  const uLoop = id();
  const uOff = id();
  const uCv = id();
  const uKs = id();

  if (patternStyle === "slash-wave" && stream.slashLutPairs) {
    const bVars = Array.from({ length: 14 }, () => id());
    const lutEntries = stream.slashLutPairs
      .map(([k7, nib]) => `[${k7}]=${nib}`)
      .join(",");

    const hiKey = `(${bVars[0]}%2)*64+(${bVars[1]}%2)*32+(${bVars[2]}%2)*16+(${bVars[3]}%2)*8+(${bVars[4]}%2)*4+(${bVars[5]}%2)*2+${bVars[6]}%2`;
    const loKey = `(${bVars[7]}%2)*64+(${bVars[8]}%2)*32+(${bVars[9]}%2)*16+(${bVars[10]}%2)*8+(${bVars[11]}%2)*4+(${bVars[12]}%2)*2+${bVars[13]}%2`;

    unweaveLines.push(
      `${vLut}={${lutEntries}}`,
      `${vRaw}={}`,
      `local ${uLen}=${vFloor}(#${vCipherStr}/14)`,
      `for ${uLoop}=1,${uLen} do`,
      `local ${uOff}=(${uLoop}-1)*14+1`,
      `local ${bVars.join(",")}=${vByte}(${vCipherStr},${uOff},${uOff}+13)`,
      `local ${uCv}=${vLut}[${hiKey}]*16+${vLut}[${loKey}]`,
      `${vWeyl}=(${vWeyl}+${vWeylStep})%4294967296`,
      `${vKeyState}=${vBx}(${vKeyState},${vWeyl})`,
      `${vKeyState}=${vBx}(${vKeyState},${vLs}(${vKeyState},13))`,
      `${vKeyState}=${vBx}(${vKeyState},${vRs}(${vKeyState},17))`,
      `${vKeyState}=${vBx}(${vKeyState},${vLs}(${vKeyState},5))`,
      `local ${uKs}=${vBx}(${vBx}(${vKeyState},${vRs}(${vKeyState},8)),${vRs}(${vKeyState},16))%256`,
      `${vRaw}[${uLoop}]=${vBx}(${uCv},${uKs})`,
      `${vKeyState}=${vBx}(${vKeyState},(${uCv}*65793)%4294967296)`,
      `end`,
      `${vCipherStr}=nil`,
      `${vSt}=${obfuscateIntExpr(ST_INFLATE, rng)}`
    );
  } else if (stream.glyph4Bytes) {
    const [g0, g1, g2, g3] = stream.glyph4Bytes;
    const uJ = id();
    const gA = id();
    const gB = id();
    const gC = id();
    const gD = id();
    unweaveLines.push(
      `${vLut}={[${obfuscateIntExpr(g0, rng)}]=0,[${obfuscateIntExpr(g1, rng)}]=1,[${obfuscateIntExpr(g2, rng)}]=2,[${obfuscateIntExpr(g3, rng)}]=3}`,
      `${vRaw}={}`,
      `local ${uLen}=${vFloor}(#${vCipherStr}/4)`,
      `for ${uLoop}=1,${uLen} do`,
      `local ${uJ}=${uLoop}-1 local ${uOff}=${uJ}*4+1`,
      `local ${gA},${gB},${gC},${gD}=${vByte}(${vCipherStr},${uOff},${uOff}+3)`,
      `local ${uCv}=((${vLut}[${gA}]-${uJ})%4)*64+((${vLut}[${gB}]-${uJ}-1)%4)*16+((${vLut}[${gC}]-${uJ}-2)%4)*4+((${vLut}[${gD}]-${uJ}-3)%4)`,
      `${vWeyl}=(${vWeyl}+${vWeylStep})%4294967296`,
      `${vKeyState}=${vBx}(${vKeyState},${vWeyl})`,
      `${vKeyState}=${vBx}(${vKeyState},${vLs}(${vKeyState},13))`,
      `${vKeyState}=${vBx}(${vKeyState},${vRs}(${vKeyState},17))`,
      `${vKeyState}=${vBx}(${vKeyState},${vLs}(${vKeyState},5))`,
      `local ${uKs}=${vBx}(${vBx}(${vKeyState},${vRs}(${vKeyState},8)),${vRs}(${vKeyState},16))%256`,
      `${vRaw}[${uLoop}]=${vBx}(${uCv},${uKs})`,
      `${vKeyState}=${vBx}(${vKeyState},(${uCv}*65793)%4294967296)`,
      `end`,
      `${vCipherStr}=nil`,
      `${vSt}=${obfuscateIntExpr(ST_INFLATE, rng)}`
    );
  }

  // State 3: Cryptographic MAC + Single-Pass BPE Expand
  const iFl = id();
  const iM1 = id();
  const iM2 = id();
  const iB = id();
  const iDc = id();
  const iRc = id();
  const iPos = id();
  const iOut = id();
  const iCnt = id();
  const iK = id();

  const inflateLines: string[] = [
    `local ${iFl}=#${vRaw}`,
    `if ${iFl}<3 then ${vSt}=0 else`,
    `local ${iM1},${iM2}=${obfuscateIntExpr(0x5a, rng)},${obfuscateIntExpr(0xa5, rng)}`,
    `for ${iK}=1,${iFl}-2 do local ${iB}=${vRaw}[${iK}] ${iM1}=(${iM1}+${iB}+17)%256 ${iM2}=${vBx}(${iM2},(${iM1}*13)%256) end`,
    `if ${iM1}~=${vRaw}[${iFl}-1] or ${iM2}~=${vRaw}[${iFl}] then ${vRaw}=nil ${vSt}=0 else`,
    `local ${iDc}={} for ${iK}=0,255 do ${iDc}[${iK}]=${vChar}(${iK}) end`,
    `local ${iRc}=${vRaw}[1] local ${iPos}=2`,
    `for _=1,${iRc} do ${iDc}[${vRaw}[${iPos}]]=${iDc}[${vRaw}[${iPos}+1]]..${iDc}[${vRaw}[${iPos}+2]] ${iPos}=${iPos}+3 end`,
    `local ${iOut},${iCnt}={},0`,
    `for ${iK}=${iPos},${iFl}-2 do ${iCnt}=${iCnt}+1 ${iOut}[${iCnt}]=${iDc}[${vRaw}[${iK}]] end`,
    `${vPlain}=${vConcat}(${iOut})`,
    `${vRaw}=nil`,
    `${vSt}=${obfuscateIntExpr(ST_EXEC, rng)}`,
    `end end`,
  ];

  // State 4: Tail-Call Execution
  const eFn = id();
  const execLines: string[] = [
    `local ${eFn}=${vLoader} and ${vLoader}(${vPlain})`,
    `${vPlain}=nil`,
    `${vSt}=0`,
    `if ${eFn} then return ${eFn}(...) end`,
  ];

  // Decoy States
  const dAcc = id();
  const dIt = id();
  const decoy1Lines: string[] = [
    `local ${dAcc}=0 for ${dIt}=1,8 do ${dAcc}=${vBx}(${dAcc},${dIt}*17) end`,
    `${vSt}=${dAcc}<0 and ${obfuscateIntExpr(ST_INIT, rng)} or 0`,
  ];
  const decoy2Lines: string[] = [
    `${vKeyState}=${vBx}(${vKeyState},0x55aa)`,
    `${vSt}=0`,
  ];

  const blocks: Array<{ id: number; body: string }> = [
    { id: ST_INIT, body: initLines.join(" ") },
    { id: ST_UNWEAVE, body: unweaveLines.join(" ") },
    { id: ST_INFLATE, body: inflateLines.join(" ") },
    { id: ST_EXEC, body: execLines.join(" ") },
  ];

  if (opaquePredicates) {
    blocks.push(
      { id: ST_DECOY_1, body: decoy1Lines.join(" ") },
      { id: ST_DECOY_2, body: decoy2Lines.join(" ") }
    );
  }

  const shuffledBlocks = rng.shuffle(blocks);
  const branches = shuffledBlocks
    .map((blk, idx) => {
      const kw = idx === 0 ? "if" : "elseif";
      return `${kw} ${vSt}==${obfuscateIntExpr(blk.id, rng)} then ${blk.body}`;
    })
    .join(" ");

  const decoyArg = includeDecoyChamber
    ? `,[=[\n${buildDecoySlashRibbon(rng)}\n${buildDecoySlashRibbon(rng)}\n]=]`
    : "";

  // Homoglyph params for fallback bit ops
  const fA = id();
  const fB = id();
  const fR = id();
  const fP = id();
  const fX = id();
  const fY = id();

  const cleanWatermark = watermark.replace(/[\r\n]/g, " ").trim();
  const safeSigLiteral = JSON.stringify(sigTag);
  const vmHeader = `--// ${cleanWatermark} //--`;

  const vmCore = [
    `return(function(${pStream},${pSig},${pStr},${pTbl},${pMth},${pBit}${pDecoy},...)`,
    `local ${vByte},${vChar},${vConcat},${vFloor}=${pStr}.byte,${pStr}.char,${pTbl}.concat,${pMth}.floor`,
    `local ${vBx}=${pBit} and ${pBit}.bxor or function(${fA},${fB})${fA},${fB}=${fA}%4294967296,${fB}%4294967296 local ${fR},${fP}=0,1 while ${fA}>0 or ${fB}>0 do local ${fX},${fY}=${fA}%2,${fB}%2 if ${fX}~=${fY} then ${fR}=${fR}+${fP} end ${fA},${fB},${fP}=(${fA}-${fX})/2,(${fB}-${fY})/2,${fP}*2 end return ${fR} end`,
    `local ${vLs}=${pBit} and ${pBit}.lshift or function(${fA},${fB})return(${fA}*(2^${fB}))%4294967296 end`,
    `local ${vRs}=${pBit} and ${pBit}.rshift or function(${fA},${fB})return ${vFloor}((${fA}%4294967296)/(2^${fB}))end`,
    `local ${vSt},${vCipherStr},${vKeyState},${vWeyl},${vWeylStep},${vRaw},${vPlain},${vLut},${vLoader}=${obfuscateIntExpr(ST_INIT, rng)}`,
    `while ${vSt}~=0 do ${branches} else ${vSt}=0 end end`,
    `end)([=[\n${stream.wovenText}\n]=],${safeSigLiteral},string,table,math,bit32${decoyArg},...)`,
  ].join("\n");

  return {
    code: `${vmHeader}\n${vmCore}`,
    vmStatesCount: shuffledBlocks.length,
  };
}
