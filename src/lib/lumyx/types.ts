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
  /**
   * Optional cryptographic passphrase required at runtime: `chunk("minha-chave")`.
   * When set, the decryption key is derived via PBKDF-ChaCha20 at runtime and is
   * NEVER stored anywhere in the generated script.
   */
  executionKey?: string;
  /** Encrypt all string constants with per-constant ChaCha-derived stream keys (default: true) */
  encryptStrings?: boolean;
  /** Guard runtime environment & standard library integrity safely via pcall (default: true) */
  antiHook?: boolean;
  /** Authenticate ciphertext + header with 128-bit Encrypt-then-MAC before decryption (default: true) */
  antiTamper?: boolean;
  /** Randomize opcode table & operand order per build (default: true) */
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
  hasExecutionKey: boolean;
  metrics: LumyxMetrics;
}
