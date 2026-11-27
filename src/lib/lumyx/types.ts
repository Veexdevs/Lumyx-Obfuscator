export type LumyxPreset = "lumyx-quantum" | "lumyx-swift" | "lumyx-phantom";

export type LumyxPatternStyle = "slash-wave" | "slash-pulse" | "chevron-prism";

export type LumyxIdentifierStyle = "zigzag" | "barcode" | "binary";

export interface LumyxOptions {
  preset?: LumyxPreset;
  patternStyle?: LumyxPatternStyle;
  identifierStyle?: LumyxIdentifierStyle;
  fileName?: string;
  watermark?: string;
  encryptStrings?: boolean;
  hideGlobals?: boolean;
  renameVariables?: boolean;
  compressPayload?: boolean;
  antiTamper?: boolean;
  antiHook?: boolean;
  opaquePredicates?: boolean;
  sculptColumns?: number;
  seed?: number;
}

export interface LumyxMetrics {
  originalBytes: number;
  sanitizedBytes: number;
  compressedBytes: number;
  obfuscatedBytes: number;
  compressionSavedPct: number;
  encryptedStringsCount: number;
  renamedLocalsCount: number;
  hiddenGlobalsCount: number;
  bpeRulesCount: number;
  vmStatesCount: number;
  elapsedMs: number;
}

export interface LumyxResult {
  code: string;
  preset: LumyxPreset;
  patternStyle: LumyxPatternStyle;
  identifierStyle: LumyxIdentifierStyle;
  metrics: LumyxMetrics;
}
