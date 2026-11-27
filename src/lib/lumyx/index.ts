import { compileLuauToBytecode } from "./compiler";
import { SeededRng } from "./prng";
import { LumyxOptions, LumyxProfile, LumyxResult } from "./types";
import { emitPolymorphicVm } from "./vm-emitter";

export * from "./types";
export { tokenizeLuau } from "./lexer";
export { parseLuau } from "./parser";
export { compileLuauToBytecode } from "./compiler";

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

  const rng = new SeededRng(options.seed);
  const originalBytes = utf8Encoder.encode(source).length;

  // 1. Parse Luau AST + Escape Analysis + Compile to Custom Register Bytecode (Zero loadstring!)
  const compiled = compileLuauToBytecode(source);

  // 2. Serialize Encrypted Bytecode + Emit Dead-Opcode-Stripped Polymorphic VM
  const emitted = emitPolymorphicVm({
    rootProto: compiled.rootProto,
    usedOps: compiled.usedOps,
    mode,
    watermark: options.watermark,
    encryptStrings,
    antiHook,
    antiTamper,
    polymorphicDecoys,
    rng,
  });

  const obfuscatedBytes = utf8Encoder.encode(emitted.code).length;
  const elapsedMs = Math.round((performance.now() - startTime) * 100) / 100;

  return {
    code: emitted.code,
    preset: mode,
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
