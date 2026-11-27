const LUA_RESERVED = new Set([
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
]);

export class SeededRng {
  private state: number;

  constructor(seed?: number) {
    let s =
      seed !== undefined
        ? seed >>> 0
        : ((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0);
    if (s === 0) s = 0x9e3779b9;
    this.state = s;
    for (let i = 0; i < 8; i++) this.nextU32();
  }

  nextU32(): number {
    let x = this.state >>> 0;
    x ^= (x << 13) >>> 0;
    x ^= x >>> 17;
    x ^= (x << 5) >>> 0;
    this.state = x >>> 0;
    return this.state;
  }

  int(min: number, max: number): number {
    if (max <= min) return min;
    const span = max - min + 1;
    return min + (this.nextU32() % span);
  }

  bool(prob = 0.5): boolean {
    return this.nextU32() / 0x100000000 < prob;
  }

  shuffle<T>(arr: T[]): T[] {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }
}

export function xorshift32(state: number): number {
  let x = state >>> 0;
  if (x === 0) x = 0x6d2b79f5;
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  return x >>> 0;
}

export function fnvHash65599(str: string, seedU32: number): number {
  let h = seedU32 >>> 0;
  for (let i = 0; i < str.length; i++) {
    const b = str.charCodeAt(i) & 0xff;
    h = Math.imul((h ^ b) >>> 0, 65599) >>> 0;
  }
  return h >>> 0;
}

/**
 * Generates ultra-compact shuffled 1-to-2 character identifiers so VM size stays minimal
 * while every build uses a distinct randomized variable map.
 */
export class CompactNamer {
  private pool: string[];
  private cursor = 0;

  constructor(rng: SeededRng) {
    // Disjoint from `_*` scratch locals so inner loop variables can never shadow VM symbols!
    const firstChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const nextChars =
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");

    const singles = rng.shuffle(firstChars);
    const doubles: string[] = [];
    for (const a of firstChars) {
      for (const b of nextChars) {
        const id = a + b;
        if (!LUA_RESERVED.has(id)) {
          doubles.push(id);
        }
      }
    }
    this.pool = [...singles, ...rng.shuffle(doubles)];
  }

  next(): string {
    if (this.cursor < this.pool.length) {
      return this.pool[this.cursor++];
    }
    const idx = this.cursor++;
    return `z${idx.toString(36)}`;
  }
}

// 87 printable ASCII chars safe inside double-quoted Lua strings without escaping:
// Excludes: space(32), "(34), '(39), [(91), \(92), ](93), `(96)
const SAFE_ASCII_87: string[] = (() => {
  const forbidden = new Set([34, 39, 91, 92, 93, 96]);
  const out: string[] = [];
  for (let c = 33; c <= 126; c++) {
    if (!forbidden.has(c)) out.push(String.fromCharCode(c));
  }
  return out;
})();

export interface ShuffledBase85Output {
  alphabet: string;
  encoded: string;
}

export function encodeShuffledBase85(
  bytes: Uint8Array,
  rng: SeededRng
): ShuffledBase85Output {
  const alphabetArr = rng.shuffle(SAFE_ASCII_87).slice(0, 85);
  const alphabet = alphabetArr.join("");

  const out: string[] = [];
  const n = bytes.length;
  let i = 0;

  while (i + 4 <= n) {
    const v =
      ((bytes[i] * 16777216) +
        (bytes[i + 1] << 16) +
        (bytes[i + 2] << 8) +
        bytes[i + 3]) >>>
      0;
    const d4 = v % 85;
    const v1 = Math.floor(v / 85);
    const d3 = v1 % 85;
    const v2 = Math.floor(v1 / 85);
    const d2 = v2 % 85;
    const v3 = Math.floor(v2 / 85);
    const d1 = v3 % 85;
    const d0 = Math.floor(v3 / 85);
    out.push(
      alphabetArr[d0],
      alphabetArr[d1],
      alphabetArr[d2],
      alphabetArr[d3],
      alphabetArr[d4]
    );
    i += 4;
  }

  const rem = n - i;
  if (rem > 0) {
    const b0 = bytes[i];
    const b1 = rem > 1 ? bytes[i + 1] : 0;
    const b2 = rem > 2 ? bytes[i + 2] : 0;
    const v = ((b0 * 16777216) + (b1 << 16) + (b2 << 8)) >>> 0;
    const d4 = v % 85;
    const v1 = Math.floor(v / 85);
    const d3 = v1 % 85;
    const v2 = Math.floor(v1 / 85);
    const d2 = v2 % 85;
    const v3 = Math.floor(v2 / 85);
    const d1 = v3 % 85;
    const d0 = Math.floor(v3 / 85);
    const digits = [d0, d1, d2, d3, d4];
    for (let k = 0; k < rem + 1; k++) {
      out.push(alphabetArr[digits[k]]);
    }
  }

  return {
    alphabet,
    encoded: out.join(""),
  };
}
