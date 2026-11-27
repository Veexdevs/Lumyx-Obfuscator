import { SeededRng } from "./identifiers";
import { LumyxPatternStyle } from "./types";

/**
 * 16 seven-character patterns made strictly of '/' (ASCII 47, odd) and '\' (ASCII 92, even)
 * that:
 *   1) Start with '/\' or '\/' (initial run length === 1)
 *   2) End with '/\' or '\/'   (final run length === 1)
 *   3) Contain ZERO '///' and ZERO '\\\' internally
 *
 * Theorem: Any concatenation of patterns from this set in ANY order has global
 * maximum run-length <= 2 across the ENTIRE file — ZERO '///' or '\\\' anywhere!
 * Every pattern has a unique 7-bit parity key in [37..90].
 */
export const SLASH_WAVE_BASE_PATTERNS: readonly string[] = [
  "/\\//\\/\\", // 1011010 = 90
  "/\\//\\\\/", // 1011001 = 89
  "/\\/\\//\\", // 1010110 = 86
  "/\\/\\/\\/", // 1010101 = 85
  "/\\/\\\\/\\", // 1010010 = 82
  "/\\\\//\\/", // 1001101 = 77
  "/\\\\/\\/\\", // 1001010 = 74
  "/\\\\/\\\\/", // 1001001 = 73
  "\\/\\\\/\\/", // 0100101 = 37
  "\\/\\\\//\\", // 0100110 = 38
  "\\/\\/\\\\/", // 0101001 = 41
  "\\/\\/\\/\\", // 0101010 = 42
  "\\/\\//\\/", // 0101101 = 45
  "\\//\\\\/\\", // 0110010 = 50
  "\\//\\/\\/", // 0110101 = 53
  "\\//\\//\\", // 0110110 = 54
];

export function computeTagSeed(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h = (h ^ str.charCodeAt(i)) >>> 0;
    h = ((h * 65599) % 4294967296) >>> 0;
  }
  return h >>> 0;
}

export function xorshift32(s: number): number {
  let x = s >>> 0;
  x = (x ^ ((x << 13) >>> 0)) >>> 0;
  x = (x ^ (x >>> 17)) >>> 0;
  x = (x ^ ((x << 5) >>> 0)) >>> 0;
  return x >>> 0;
}

export interface EncryptedStream {
  wovenText: string;
  initialKey: number;
  weylStep: number;
  hookMagic: number;
  /** Sparse pairs [parityKey7, nibbleValue] for the 16 permuted 7-char RLL-2 patterns */
  slashLutPairs?: Array<[number, number]>;
  /** For 4-glyph modes: 4 ASCII codes in permuted order */
  glyph4Bytes?: number[];
}

export function encryptAndWeave(
  payload: Uint8Array,
  options: {
    patternStyle: LumyxPatternStyle;
    sculptColumns: number;
    sigTag: string;
    antiTamper: boolean;
    antiHook: boolean;
    rng: SeededRng;
  }
): EncryptedStream {
  const { patternStyle, sculptColumns, sigTag, antiTamper, antiHook, rng } = options;

  // Compute 16-bit MAC over payload
  let macA = 0x5a;
  let macB = 0xa5;
  for (let i = 0; i < payload.length; i++) {
    const b = payload[i];
    macA = (macA + b + 17) & 0xff;
    macB = (macB ^ ((macA * 13) & 0xff)) & 0xff;
  }

  const fullFrame = new Uint8Array(payload.length + 2);
  fullFrame.set(payload, 0);
  fullFrame[payload.length] = macA;
  fullFrame[payload.length + 1] = macB;

  const initialKey = rng.int(0x100000, 0x7fffffff) >>> 0;
  const weylStep = (rng.int(0x800000, 0x1fffffff) * 2 + 1) >>> 0;
  const hookMagic = antiHook ? 0x1337 : 0;
  const tagSeed = antiTamper ? computeTagSeed(sigTag) : 0;

  let state = (((initialKey ^ tagSeed) >>> 0) + hookMagic) % 4294967296 >>> 0;
  let weyl = (weylStep * 7) % 4294967296 >>> 0;

  const cipherBytes = new Uint8Array(fullFrame.length);
  for (let i = 0; i < fullFrame.length; i++) {
    weyl = (weyl + weylStep) % 4294967296 >>> 0;
    state = xorshift32((state ^ weyl) >>> 0);
    const keystreamByte = (state ^ (state >>> 8) ^ (state >>> 16)) & 0xff;
    const c = (fullFrame[i] ^ keystreamByte) & 0xff;
    cipherBytes[i] = c;
    state = (state ^ ((c * 65793) >>> 0)) >>> 0;
  }

  if (patternStyle === "slash-wave") {
    const permutedPatterns = rng.shuffle(SLASH_WAVE_BASE_PATTERNS);
    const slashLutPairs: Array<[number, number]> = [];
    for (let nibble = 0; nibble < 16; nibble++) {
      const pat = permutedPatterns[nibble];
      let code7 = 0;
      for (let k = 0; k < 7; k++) {
        code7 = code7 * 2 + (pat.charCodeAt(k) % 2);
      }
      slashLutPairs.push([code7, nibble]);
    }

    const chunks: string[] = [];
    let line = "";
    const cols = Math.max(40, sculptColumns);
    for (let i = 0; i < cipherBytes.length; i++) {
      const b = cipherBytes[i];
      const seg = permutedPatterns[(b >> 4) & 0x0f] + permutedPatterns[b & 0x0f];
      for (let k = 0; k < 14; k++) {
        line += seg[k];
        if (line.length >= cols) {
          chunks.push(line);
          line = "";
        }
      }
    }
    if (line.length > 0) chunks.push(line);

    return {
      wovenText: chunks.join("\n"),
      initialKey,
      weylStep,
      hookMagic,
      slashLutPairs,
    };
  }

  // 4-Glyph high-density modes ("slash-pulse" or "chevron-prism"): 4 chars per byte
  const baseAlphabet =
    patternStyle === "slash-pulse"
      ? ["/", "\\", "|", "!"]
      : ["/", "\\", "<", ">"];
  const permutedGlyphs = rng.shuffle(baseAlphabet);
  const glyph4Bytes = permutedGlyphs.map((ch) => ch.charCodeAt(0));

  const chunks: string[] = [];
  let line = "";
  const cols = Math.max(40, sculptColumns);
  let posCounter = 0;

  for (let i = 0; i < cipherBytes.length; i++) {
    const b = cipherBytes[i];
    const c0 = (b >> 6) & 3;
    const c1 = (b >> 4) & 3;
    const c2 = (b >> 2) & 3;
    const c3 = b & 3;
    const g0 = permutedGlyphs[(c0 + posCounter) & 3];
    const g1 = permutedGlyphs[(c1 + posCounter + 1) & 3];
    const g2 = permutedGlyphs[(c2 + posCounter + 2) & 3];
    const g3 = permutedGlyphs[(c3 + posCounter + 3) & 3];
    posCounter = (posCounter + 1) & 3;

    const quad = g0 + g1 + g2 + g3;
    for (let k = 0; k < 4; k++) {
      line += quad[k];
      if (line.length >= cols) {
        chunks.push(line);
        line = "";
      }
    }
  }
  if (line.length > 0) chunks.push(line);

  return {
    wovenText: chunks.join("\n"),
    initialKey,
    weylStep,
    hookMagic,
    glyph4Bytes,
  };
}
