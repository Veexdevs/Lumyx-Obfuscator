import { LumyxIdentifierStyle } from "./types";

export class SeededRng {
  private state: number;

  constructor(seed?: number) {
    const initial =
      seed !== undefined
        ? seed >>> 0
        : ((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0) || 0x6d2b79f5;
    this.state = initial === 0 ? 0x6d2b79f5 : initial;
  }

  nextU32(): number {
    let x = this.state >>> 0;
    x = (x ^ ((x << 13) >>> 0)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ ((x << 5) >>> 0)) >>> 0;
    this.state = x === 0 ? 0x9e3779b9 : x;
    return this.state;
  }

  int(min: number, max: number): number {
    if (max <= min) return min;
    const span = max - min + 1;
    return min + (this.nextU32() % span);
  }

  shuffle<T>(items: readonly T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
}

const LUAU_RESERVED = new Set([
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "false",
  "for",
  "function",
  "if",
  "in",
  "local",
  "nil",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "true",
  "until",
  "while",
  "continue",
  "type",
  "export",
  "typeof",
  "self",
  "_ENV",
]);

export class HomoglyphGenerator {
  private used = new Set<string>(LUAU_RESERVED);
  private rng: SeededRng;
  private style: LumyxIdentifierStyle;

  constructor(rng: SeededRng, style: LumyxIdentifierStyle = "zigzag") {
    this.rng = rng;
    this.style = style;
  }

  next(length = 8): string {
    for (let attempt = 0; attempt < 500; attempt++) {
      const len = attempt > 120 ? length + 2 : length;
      const candidate = this.buildCandidate(len);
      if (!this.used.has(candidate)) {
        this.used.add(candidate);
        return candidate;
      }
    }
    // Fallback guaranteed unique
    const fallback = `vVv_${this.used.size.toString(36)}`;
    this.used.add(fallback);
    return fallback;
  }

  private buildCandidate(length: number): string {
    if (this.style === "zigzag") {
      // Rhythmic diagonal slash look: vVvVvVvV with subtle w/W variations
      const startUpper = this.rng.int(0, 1) === 1;
      let out = "";
      for (let i = 0; i < length; i++) {
        const isUpper = (i % 2 === 0) === startUpper;
        const useWide = this.rng.int(0, 4) === 0; // ~20% w/W creates near-identical visual waves
        if (isUpper) {
          out += useWide ? "W" : "V";
        } else {
          out += useWide ? "w" : "v";
        }
      }
      return out;
    }

    if (this.style === "barcode") {
      const firstChars = ["l", "I", "_"];
      const restChars = ["l", "I", "1", "_"];
      let out = firstChars[this.rng.int(0, firstChars.length - 1)];
      for (let i = 1; i < length; i++) {
        out += restChars[this.rng.int(0, restChars.length - 1)];
      }
      return out;
    }

    // "binary": O0O0Q0 optical illusion
    const firstChars = ["O", "Q", "_"];
    const restChars = ["O", "0", "Q"];
    let out = firstChars[this.rng.int(0, firstChars.length - 1)];
    for (let i = 1; i < length; i++) {
      out += restChars[this.rng.int(0, restChars.length - 1)];
    }
    return out;
  }
}

/**
 * Generates an obfuscated Luau integer expression that evaluates to `target` at runtime
 * without exposing raw numeric constants.
 */
export function obfuscateIntExpr(target: number, rng: SeededRng): string {
  const n = Math.trunc(target);
  if (n < 0) {
    return `(-${obfuscateIntExpr(-n, rng)})`;
  }
  const mode = rng.int(0, 2);
  if (mode === 0) {
    const k = rng.int(29, 4093);
    const sum = n + k;
    return `(0x${sum.toString(16)}-0x${k.toString(16)})`;
  }
  if (mode === 1) {
    const mul = rng.int(3, 19);
    const q = Math.floor(n / mul);
    const r = n - q * mul;
    return r === 0
      ? `(0x${mul.toString(16)}*0x${q.toString(16)})`
      : `(0x${mul.toString(16)}*0x${q.toString(16)}+0x${r.toString(16)})`;
  }
  const offset = rng.int(17, 2047);
  if (n >= offset) {
    return `(0x${(n - offset).toString(16)}+0x${offset.toString(16)})`;
  }
  return `(0x${(n + offset).toString(16)}-0x${offset.toString(16)})`;
}
