export interface BpeCompressResult {
  packed: Uint8Array;
  rulesCount: number;
  originalLength: number;
}

/**
 * Lossless Iterative Byte-Pair Encoder (BPE) tailored for fast O(M) single-pass
 * expansion inside the Luau VM.
 *
 * Frame layout:
 *   [0]            = K (number of rules, 0..128)
 *   [1 .. 3*K]     = K triplets of (tokenByte, leftByte, rightByte)
 *   [1 + 3*K .. ]  = compressed stream bytes
 */
export function bpeCompress(inputBytes: Uint8Array, enabled = true): BpeCompressResult {
  const originalLength = inputBytes.length;
  if (!enabled || originalLength < 32) {
    const passthrough = new Uint8Array(originalLength + 1);
    passthrough[0] = 0;
    passthrough.set(inputBytes, 1);
    return { packed: passthrough, rulesCount: 0, originalLength };
  }

  const used = new Uint8Array(256);
  for (let i = 0; i < inputBytes.length; i++) {
    used[inputBytes[i]] = 1;
  }

  const freeTokens: number[] = [];
  // Prefer high bytes 128..255 first, then any unused low control bytes
  for (let b = 255; b >= 0; b--) {
    if (used[b] === 0) {
      freeTokens.push(b);
    }
  }

  let current = new Uint8Array(inputBytes);
  const rules: Array<[number, number, number]> = [];
  const counts = new Int32Array(65536);
  const touched: number[] = [];

  const maxRules = Math.min(128, freeTokens.length);

  for (let step = 0; step < maxRules; step++) {
    if (current.length < 8) break;

    touched.length = 0;
    let bestPair = -1;
    let bestCount = 3; // Require >= 4 occurrences so every 3-byte rule saves bytes

    let i = 0;
    const limit = current.length - 1;
    while (i < limit) {
      const a = current[i];
      const b = current[i + 1];
      const key = (a << 8) | b;
      const prev = counts[key];
      if (prev === 0) touched.push(key);
      const next = prev + 1;
      counts[key] = next;
      if (next > bestCount) {
        bestCount = next;
        bestPair = key;
      }
      // If a === b and current[i+2] === a, skip one to count non-overlapping pairs accurately
      if (a === b && i + 2 <= limit && current[i + 2] === a) {
        i += 2;
      } else {
        i += 1;
      }
    }

    for (let t = 0; t < touched.length; t++) {
      counts[touched[t]] = 0;
    }

    if (bestPair < 0 || bestCount < 4) {
      break;
    }

    const token = freeTokens.pop()!;
    const left = (bestPair >> 8) & 0xff;
    const right = bestPair & 0xff;
    rules.push([token, left, right]);

    const nextBuf = new Uint8Array(current.length);
    let writePos = 0;
    let readPos = 0;
    while (readPos < current.length) {
      if (
        readPos + 1 < current.length &&
        current[readPos] === left &&
        current[readPos + 1] === right
      ) {
        nextBuf[writePos++] = token;
        readPos += 2;
      } else {
        nextBuf[writePos++] = current[readPos++];
      }
    }
    current = nextBuf.subarray(0, writePos);
  }

  const headerSize = 1 + rules.length * 3;
  const packed = new Uint8Array(headerSize + current.length);
  packed[0] = rules.length;
  let offset = 1;
  for (let r = 0; r < rules.length; r++) {
    packed[offset++] = rules[r][0];
    packed[offset++] = rules[r][1];
    packed[offset++] = rules[r][2];
  }
  packed.set(current, offset);

  return {
    packed,
    rulesCount: rules.length,
    originalLength,
  };
}

/**
 * Reference TypeScript BPE unpacker (used in self-tests to verify 100% lossless roundtrip).
 */
export function bpeDecompress(packed: Uint8Array): Uint8Array {
  const dict: Uint8Array[] = new Array(256);
  for (let b = 0; b < 256; b++) {
    dict[b] = Uint8Array.of(b);
  }
  const rulesCount = packed[0];
  let pos = 1;
  for (let r = 0; r < rulesCount; r++) {
    const token = packed[pos];
    const left = dict[packed[pos + 1]];
    const right = dict[packed[pos + 2]];
    const merged = new Uint8Array(left.length + right.length);
    merged.set(left, 0);
    merged.set(right, left.length);
    dict[token] = merged;
    pos += 3;
  }

  let totalLen = 0;
  for (let i = pos; i < packed.length; i++) {
    totalLen += dict[packed[i]].length;
  }
  const out = new Uint8Array(totalLen);
  let write = 0;
  for (let i = pos; i < packed.length; i++) {
    const chunk = dict[packed[i]];
    out.set(chunk, write);
    write += chunk.length;
  }
  return out;
}
