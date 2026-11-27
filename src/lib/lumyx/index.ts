import { bpeCompress } from "./compression";
import { encryptAndWeave } from "./cipher";
import { HomoglyphGenerator, SeededRng } from "./identifiers";
import { transformLuauAst } from "./lexer";
import {
  LumyxIdentifierStyle,
  LumyxOptions,
  LumyxPatternStyle,
  LumyxPreset,
  LumyxResult,
} from "./types";
import { buildLumyxVm } from "./vm-builder";

export * from "./types";
export { bpeCompress, bpeDecompress } from "./compression";
export { tokenizeLuau } from "./lexer";

const utf8Encoder = new TextEncoder();

export function obfuscateLuau(source: string, options: LumyxOptions = {}): LumyxResult {
  const startTime = performance.now();

  const preset: LumyxPreset = options.preset ?? "lumyx-quantum";
  const patternStyle: LumyxPatternStyle = options.patternStyle ?? "slash-wave";
  const identifierStyle: LumyxIdentifierStyle = options.identifierStyle ?? "zigzag";
  const sculptColumns = options.sculptColumns ?? 84;

  // Apply preset defaults while allowing explicit overrides
  const isSwift = preset === "lumyx-swift";
  const isPhantom = preset === "lumyx-phantom";

  const encryptStrings = options.encryptStrings ?? true;
  const hideGlobals = options.hideGlobals ?? !isSwift;
  const renameVariables = options.renameVariables ?? true;
  const compressPayload = options.compressPayload ?? true;
  const antiTamper = options.antiTamper ?? true;
  const antiHook = options.antiHook ?? !isSwift;
  const opaquePredicates = options.opaquePredicates ?? !isSwift;

  const watermark =
    options.watermark?.trim() ||
    "LUMYX OBFUSCATOR v2.0 | /\\/\\/\\ QUANTUM WEAVE VM";

  const rng = new SeededRng(options.seed);
  const namer = new HomoglyphGenerator(rng, identifierStyle);

  const originalBytes = utf8Encoder.encode(source).length;

  // Layer 1 + 2 + 3: Lexical AST sanitization, homoglyph renaming, Constant Vault, Global Proxy
  const astStage = transformLuauAst(source, {
    encryptStrings,
    hideGlobals,
    renameVariables,
    opaquePredicates,
    sculptColumns,
    namer,
    rng,
  });

  let innerStageCode = astStage.code;
  const sanitizedBytes = utf8Encoder.encode(innerStageCode).length;

  // Optional Phantom Dual-VM inner layer (compact 4-glyph inner VM inside outer /\/\/\ VM)
  let totalVmStates = 0;
  if (isPhantom) {
    const innerRaw = utf8Encoder.encode(innerStageCode);
    const innerBpe = bpeCompress(innerRaw, compressPayload);
    const innerSig = `LMX::PH1::${rng.nextU32().toString(16)}`;
    const innerStream = encryptAndWeave(innerBpe.packed, {
      patternStyle: "slash-pulse",
      sculptColumns,
      sigTag: innerSig,
      antiTamper,
      antiHook,
      rng,
    });
    const innerNamer = new HomoglyphGenerator(rng, identifierStyle);
    const innerVm = buildLumyxVm({
      stream: innerStream,
      patternStyle: "slash-pulse",
      sigTag: innerSig,
      watermark: "LUMYX INNER CHAMBER",
      antiTamper,
      antiHook,
      opaquePredicates: true,
      includeDecoyChamber: false,
      namer: innerNamer,
      rng,
    });
    // Strip header comment on inner VM to keep outer stream ultra-compact
    innerStageCode = innerVm.code.replace(/^--[^\n]*\n/, "");
    totalVmStates += innerVm.vmStatesCount;
  }

  // Layer 4: Iterative Byte-Pair Compression
  const stageBytes = utf8Encoder.encode(innerStageCode);
  const bpe = bpeCompress(stageBytes, compressPayload);

  // Layer 5 + 6: Xorshift32-Weyl-CBC Stream Cipher + Key-Bound Integrity + /\/\/\ RLL Weave
  const outerSig = `LUMYX::V2::${rng.nextU32().toString(16).toUpperCase()}`;
  const outerStream = encryptAndWeave(bpe.packed, {
    patternStyle,
    sculptColumns,
    sigTag: outerSig,
    antiTamper,
    antiHook,
    rng,
  });

  // Layer 7: Polymorphic Micro-VM Dispatcher
  const outerNamer = new HomoglyphGenerator(rng, identifierStyle);
  const outerVm = buildLumyxVm({
    stream: outerStream,
    patternStyle,
    sigTag: outerSig,
    watermark,
    antiTamper,
    antiHook,
    opaquePredicates,
    includeDecoyChamber: !isSwift,
    namer: outerNamer,
    rng,
  });
  totalVmStates += outerVm.vmStatesCount;

  const obfuscatedBytes = utf8Encoder.encode(outerVm.code).length;
  const savedPct =
    stageBytes.length > 0
      ? Math.max(
          0,
          Math.round(((stageBytes.length - bpe.packed.length) / stageBytes.length) * 100)
        )
      : 0;

  const elapsedMs = Math.round((performance.now() - startTime) * 100) / 100;

  return {
    code: outerVm.code,
    preset,
    patternStyle,
    identifierStyle,
    metrics: {
      originalBytes,
      sanitizedBytes,
      compressedBytes: bpe.packed.length,
      obfuscatedBytes,
      compressionSavedPct: savedPct,
      encryptedStringsCount: astStage.encryptedStringsCount,
      renamedLocalsCount: astStage.renamedLocalsCount,
      hiddenGlobalsCount: astStage.hiddenGlobalsCount,
      bpeRulesCount: bpe.rulesCount,
      vmStatesCount: totalVmStates,
      elapsedMs,
    },
  };
}
