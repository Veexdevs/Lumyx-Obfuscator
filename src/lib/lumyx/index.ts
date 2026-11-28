import { compileLuauToBytecode } from "./compiler";
import { SeededRng } from "./prng";
import { LumyxOptions, LumyxProfile, LumyxResult } from "./types";
import { emitPolymorphicVm } from "./vm-emitter";

export * from "./types";
export { tokenizeLuau } from "./lexer";
export { parseLuau } from "./parser";
export { compileLuauToBytecode } from "./compiler";
export {
  LUMYX_AEAD_AAD,
  buildPoly1305AeadData,
  chacha20BlockWords,
  chacha20Poly1305Seal,
  chacha20Xor,
  chachaPermute20,
  hmacSha256,
  pbkdf2HmacSha256,
  poly1305Mac,
  sealBytecodeChaCha20Poly1305,
  sha256,
} from "./crypto";

const utf8Encoder = new TextEncoder();

function normalizeMode(preset?: LumyxProfile): "light" | "balanced" | "max" {
  switch (preset) {
    case "light":
    case "lumyx-swift":
      return "light";
    case "max":
    case "lumyx-phantom":
      return "max";
    case "balanced":
    case "lumyx-quantum":
    default:
      return "balanced";
  }
}

export function obfuscateLuau(
  source: string,
  options: LumyxOptions = {}
): LumyxResult {
  const startTime = performance.now();

  const mode = normalizeMode(options.preset);
  const encryptStrings = options.encryptStrings ?? true;
  const antiTamper = options.antiTamper ?? true;
  const antiHook = options.antiHook ?? (mode !== "light");
  const polymorphicDecoys = options.polymorphicDecoys ?? (mode !== "light");
  const executionKey = options.executionKey?.trim() || undefined;

  const rng = new SeededRng(options.seed);
  const originalBytes = utf8Encoder.encode(source).length;

  // 1. Parse Luau AST + Escape Analysis + Compile to Validated Register Bytecode (Zero loadstring!)
  const compiled = compileLuauToBytecode(source);

  // 2. Seal Bytecode with IETF RFC 8439 ChaCha20-Poly1305 AEAD & Emit Complete 45-Opcode Verified VM
  const emitted = emitPolymorphicVm({
    rootProto: compiled.rootProto,
    usedOps: compiled.usedOps,
    mode,
    watermark: options.watermark,
    encryptStrings,
    antiHook,
    antiTamper,
    polymorphicDecoys,
    executionKey,
    rng,
  });

  const obfuscatedBytes = utf8Encoder.encode(emitted.code).length;
  const elapsedMs = Math.round((performance.now() - startTime) * 100) / 100;

  return {
    code: emitted.code,
    preset: mode,
    hasExecutionKey: Boolean(executionKey),
    metrics: {
      originalBytes,
      bytecodeBytes: emitted.bytecodeBytes,
      obfuscatedBytes,
      instructionsCount: compiled.totalInstructions,
      constantsCount: compiled.totalConstants,
      prototypesCount: compiled.totalProtos,
      opcodesCount: emitted.opcodesCount,
      elapsedMs,
    },
  };
}
