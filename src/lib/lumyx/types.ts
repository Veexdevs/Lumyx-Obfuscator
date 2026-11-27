export type LumyxProfile =
  | "balanced"
  | "max"
  | "light"
  | "lumyx-quantum"
  | "lumyx-swift"
  | "lumyx-phantom";

export interface LumyxOptions {
  preset?: LumyxProfile;
  fileName?: string;
  watermark?: string;
  /** Encrypt all string & number constants with ephemeral rolling keys (default: true) */
  encryptStrings?: boolean;
  /** Verify C-closure integrity on core runtime functions & poison key if hooked (default: true) */
  antiHook?: boolean;
  /** Bind decryption keys to header tag, bytecode MAC, and single-line anti-beautifier check (default: true) */
  antiTamper?: boolean;
  /** Inject polymorphic decoy VM opcodes & mutated operand permutations (default: true in max/balanced) */
  polymorphicDecoys?: boolean;
  /** Deterministic PRNG seed for reproducible builds/testing */
  seed?: number;
}

export interface LumyxMetrics {
  originalBytes: number;
  bytecodeBytes: number;
  obfuscatedBytes: number;
  instructionsCount: number;
  constantsCount: number;
  prototypesCount: number;
  opcodesCount: number;
  elapsedMs: number;
}

export interface LumyxResult {
  code: string;
  preset: "light" | "balanced" | "max";
  metrics: LumyxMetrics;
}
