import { SeededRng } from "./prng";

const CHACHA_SIGMA = new Uint32Array([
  0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
]);

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function quarterRound(
  w: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number
): void {
  w[a] = (w[a] + w[b]) >>> 0;
  w[d] = rotl32(w[d] ^ w[a], 16);
  w[c] = (w[c] + w[d]) >>> 0;
  w[b] = rotl32(w[b] ^ w[c], 12);
  w[a] = (w[a] + w[b]) >>> 0;
  w[d] = rotl32(w[d] ^ w[a], 8);
  w[c] = (w[c] + w[d]) >>> 0;
  w[b] = rotl32(w[b] ^ w[c], 7);
}

export function chachaPermute(w: Uint32Array, doubleRounds = 10): void {
  for (let r = 0; r < doubleRounds; r++) {
    // Column rounds
    quarterRound(w, 0, 4, 8, 12);
    quarterRound(w, 1, 5, 9, 13);
    quarterRound(w, 2, 6, 10, 14);
    quarterRound(w, 3, 7, 11, 15);
    // Diagonal rounds
    quarterRound(w, 0, 5, 10, 15);
    quarterRound(w, 1, 6, 11, 12);
    quarterRound(w, 2, 7, 8, 13);
    quarterRound(w, 3, 4, 9, 14);
  }
}

export function chacha20BlockWords(
  key8: Uint32Array,
  counter: number,
  nonce3: Uint32Array
): Uint32Array {
  const init = new Uint32Array(16);
  init.set(CHACHA_SIGMA, 0);
  init.set(key8, 4);
  init[12] = counter >>> 0;
  init[13] = nonce3[0] >>> 0;
  init[14] = nonce3[1] >>> 0;
  init[15] = nonce3[2] >>> 0;

  const work = new Uint32Array(init);
  chachaPermute(work, 10); // Full 20-round ChaCha20
  for (let i = 0; i < 16; i++) {
    work[i] = (work[i] + init[i]) >>> 0;
  }
  return work;
}

export function wordsToLeBytes(words: Uint32Array, wordCount = words.length): Uint8Array {
  const out = new Uint8Array(wordCount * 4);
  for (let i = 0; i < wordCount; i++) {
    const v = words[i] >>> 0;
    const o = i * 4;
    out[o] = v & 0xff;
    out[o + 1] = (v >>> 8) & 0xff;
    out[o + 2] = (v >>> 16) & 0xff;
    out[o + 3] = (v >>> 24) & 0xff;
  }
  return out;
}

export function leBytesToWords(bytes: Uint8Array): Uint32Array {
  const count = Math.floor(bytes.length / 4);
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    out[i] =
      ((bytes[o] |
        (bytes[o + 1] << 8) |
        (bytes[o + 2] << 16) |
        (bytes[o + 3] * 16777216)) >>>
        0);
  }
  return out;
}

/**
 * Derives a 256-bit (8 x u32) ChaCha20 key via ChaCha-Sponge KDF:
 * - If `passphraseBytes` is provided (External Key Mode), derives key from `(nonce12 || passphrase)`
 *   over `kdfRounds` iterations — ZERO key bytes are stored in the script.
 * - If self-contained, derives key by combining two split 32-byte masked shares + `nonce12`
 *   through the ChaCha20 sponge — no plain 32-bit key constants appear in code.
 */
export function deriveChaChaKey256(
  materialBytes: Uint8Array,
  nonce3: Uint32Array,
  kdfRounds: number
): Uint32Array {
  const state = new Uint32Array(16);
  state.set(CHACHA_SIGMA, 0);
  state[12] = materialBytes.length >>> 0;
  state[13] = nonce3[0] >>> 0;
  state[14] = nonce3[1] >>> 0;
  state[15] = nonce3[2] >>> 0;

  // Absorb materialBytes in 16-byte chunks with 0x80 padding
  const paddedLen = Math.ceil((materialBytes.length + 1) / 16) * 16;
  const padded = new Uint8Array(paddedLen);
  padded.set(materialBytes, 0);
  padded[materialBytes.length] = 0x80;

  for (let off = 0; off < paddedLen; off += 16) {
    for (let w = 0; w < 4; w++) {
      const i = off + w * 4;
      const word =
        (padded[i] |
          (padded[i + 1] << 8) |
          (padded[i + 2] << 16) |
          (padded[i + 3] * 16777216)) >>>
        0;
      state[4 + w] = (state[4 + w] ^ word) >>> 0;
    }
    chachaPermute(state, 4);
  }

  for (let r = 0; r < kdfRounds; r++) {
    state[12] = (state[12] + r + 1) >>> 0;
    chachaPermute(state, 4);
  }

  return state.slice(4, 12);
}

/**
 * Computes a 128-bit (16-byte) Encrypt-then-MAC tag over `(nonce12 || associatedByte || ciphertext)`
 * using the one-time ChaCha20 block-0 subkey state.
 */
export function computeChaChaMac128(
  key8: Uint32Array,
  nonce3: Uint32Array,
  associatedTagByte: number,
  ciphertext: Uint8Array
): Uint8Array {
  // Block 0 generates dedicated one-time MAC state (RFC 8439 subkey separation)
  const macState = chacha20BlockWords(key8, 0, nonce3);
  macState[12] = (macState[12] ^ (ciphertext.length >>> 0)) >>> 0;
  macState[13] = (macState[13] ^ (associatedTagByte & 0xff)) >>> 0;

  // Absorb ciphertext in 16-byte blocks with 0x80 padding
  const paddedLen = Math.ceil((ciphertext.length + 1) / 16) * 16;
  const padded = new Uint8Array(paddedLen);
  padded.set(ciphertext, 0);
  padded[ciphertext.length] = 0x80;

  for (let off = 0; off < paddedLen; off += 16) {
    for (let w = 0; w < 4; w++) {
      const i = off + w * 4;
      const word =
        (padded[i] |
          (padded[i + 1] << 8) |
          (padded[i + 2] << 16) |
          (padded[i + 3] * 16777216)) >>>
        0;
      macState[w] = (macState[w] ^ word) >>> 0;
    }
    chachaPermute(macState, 4);
  }

  macState[15] = (macState[15] ^ 0x01) >>> 0;
  chachaPermute(macState, 10);
  return wordsToLeBytes(macState, 4); // 16 bytes = 128 bits
}

export interface AeadEnvelope {
  /** `[nonce12 (12B) || ciphertext (N B) || tag16 (16B)]` */
  envelopeBytes: Uint8Array;
  /** Present only in self-contained mode (two 16-byte split key shares) */
  shareA?: Uint8Array;
  shareB?: Uint8Array;
  kdfRounds: number;
  associatedByte: number;
  stringSubkey: Uint8Array;
}

const utf8Encoder = new TextEncoder();

export function sealBytecodeChaCha20(
  plaintext: Uint8Array,
  rng: SeededRng,
  executionKey?: string
): AeadEnvelope {
  const nonce3 = new Uint32Array([
    rng.nextU32(),
    rng.nextU32(),
    rng.nextU32(),
  ]);
  const nonceBytes = wordsToLeBytes(nonce3, 3); // 12 bytes
  const associatedByte = rng.int(1, 254);

  let keyMaterial: Uint8Array;
  let shareA: Uint8Array | undefined;
  let shareB: Uint8Array | undefined;
  let kdfRounds: number;

  if (executionKey && executionKey.length > 0) {
    keyMaterial = utf8Encoder.encode(executionKey);
    kdfRounds = 64; // 64 ChaCha sponge rounds key stretching
  } else {
    shareA = new Uint8Array(16);
    shareB = new Uint8Array(16);
    keyMaterial = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      const a = rng.int(0, 255);
      const b = rng.int(0, 255);
      shareA[i] = a;
      shareB[i] = b;
      keyMaterial[i] = (a ^ ((b * 29 + i * 11) & 0xff)) & 0xff;
    }
    kdfRounds = 8;
  }

  const key8 = deriveChaChaKey256(keyMaterial, nonce3, kdfRounds);

  // Derive a dedicated 32-byte subkey from Block 0 words 8..15 for per-constant string encryption!
  const block0 = chacha20BlockWords(key8, 0, nonce3);
  const stringSubkey = wordsToLeBytes(block0.slice(8, 16), 8);

  // Encrypt plaintext using ChaCha20 blocks counter = 1, 2, ...
  const ciphertext = new Uint8Array(plaintext.length);
  let counter = 1;
  for (let off = 0; off < plaintext.length; off += 64) {
    const ksWords = chacha20BlockWords(key8, counter++, nonce3);
    const ksBytes = wordsToLeBytes(ksWords, 16);
    const chunk = Math.min(64, plaintext.length - off);
    for (let j = 0; j < chunk; j++) {
      ciphertext[off + j] = (plaintext[off + j] ^ ksBytes[j]) & 0xff;
    }
  }

  // Compute 128-bit Encrypt-then-MAC tag over ciphertext
  const tag16 = computeChaChaMac128(key8, nonce3, associatedByte, ciphertext);

  const envelopeBytes = new Uint8Array(12 + ciphertext.length + 16);
  envelopeBytes.set(nonceBytes, 0);
  envelopeBytes.set(ciphertext, 12);
  envelopeBytes.set(tag16, 12 + ciphertext.length);

  return {
    envelopeBytes,
    shareA,
    shareB,
    kdfRounds,
    associatedByte,
    stringSubkey,
  };
}
