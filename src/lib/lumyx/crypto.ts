import { SeededRng } from "./prng";

/**
 * Standardized Cryptographic Suite for Lumyx VM:
 *  - ChaCha20 Stream Cipher (IETF RFC 8439 §2.3 & §2.4)
 *  - Poly1305 One-Time Authenticator (IETF RFC 8439 §2.5 & §2.6)
 *  - AEAD_CHACHA20_POLY1305 Authenticated Encryption (IETF RFC 8439 §2.8)
 *  - SHA-256 / HMAC-SHA256 / PBKDF2-HMAC-SHA256 (FIPS 180-4 / RFC 2104 / RFC 8018)
 *
 * Zero custom/homegrown cryptographic primitives: every function is bit-for-bit
 * interoperable with OpenSSL / Node.js `node:crypto`.
 */

const CHACHA_SIGMA = new Uint32Array([
  0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
]);

export const LUMYX_AEAD_AAD = new Uint8Array([0x4c, 0x58, 0x33, 0x02]); // "LX3\x02"

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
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

export function chachaPermute20(w: Uint32Array): void {
  for (let r = 0; r < 10; r++) {
    quarterRound(w, 0, 4, 8, 12);
    quarterRound(w, 1, 5, 9, 13);
    quarterRound(w, 2, 6, 10, 14);
    quarterRound(w, 3, 7, 11, 15);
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
  chachaPermute20(work);
  for (let i = 0; i < 16; i++) {
    work[i] = (work[i] + init[i]) >>> 0;
  }
  return work;
}

export function wordsToLeBytes(
  words: Uint32Array,
  wordCount = words.length
): Uint8Array {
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
      (bytes[o] |
        (bytes[o + 1] << 8) |
        (bytes[o + 2] << 16) |
        (bytes[o + 3] * 16777216)) >>>
      0;
  }
  return out;
}

/**
 * RFC 8439 §2.4 ChaCha20 Stream Encryption / Decryption.
 */
export function chacha20Xor(
  key32: Uint8Array,
  counter: number,
  nonce12: Uint8Array,
  input: Uint8Array
): Uint8Array {
  const key8 = leBytesToWords(key32);
  const nonce3 = leBytesToWords(nonce12);
  const out = new Uint8Array(input.length);
  let blk = counter >>> 0;
  for (let off = 0; off < input.length; off += 64) {
    const ks = wordsToLeBytes(chacha20BlockWords(key8, blk, nonce3), 16);
    blk = (blk + 1) >>> 0;
    const chunk = Math.min(64, input.length - off);
    for (let j = 0; j < chunk; j++) {
      out[off + j] = (input[off + j] ^ ks[j]) & 0xff;
    }
  }
  return out;
}

/**
 * RFC 8439 §2.5 Poly1305 One-Time MAC using exact 10 x 13-bit limb arithmetic mod (2^130 - 5).
 */
export function poly1305Mac(otk32: Uint8Array, msg: Uint8Array): Uint8Array {
  const rb = new Uint8Array(17);
  rb.set(otk32.subarray(0, 16), 0);
  rb[3] &= 15;
  rb[7] &= 15;
  rb[11] &= 15;
  rb[15] &= 15;
  rb[4] &= 252;
  rb[8] &= 252;
  rb[12] &= 252;

  const r = new Float64Array(10);
  for (let k = 0; k < 10; k++) {
    const bit = k * 13;
    const bi = bit >> 3;
    const bo = bit & 7;
    const v24 =
      rb[bi] + (rb[bi + 1] || 0) * 256 + (rb[bi + 2] || 0) * 65536;
    r[k] = Math.floor(v24 / (1 << bo)) % 8192;
  }

  let h = new Float64Array(10);
  const d = new Float64Array(10);
  const mb = new Uint8Array(17);

  for (let off = 0; off < msg.length; off += 16) {
    const rem = Math.min(16, msg.length - off);
    mb.fill(0);
    for (let j = 0; j < rem; j++) mb[j] = msg[off + j];
    mb[rem] = 1;

    for (let k = 0; k < 10; k++) {
      const bit = k * 13;
      const bi = bit >> 3;
      const bo = bit & 7;
      const v24 =
        mb[bi] + (mb[bi + 1] || 0) * 256 + (mb[bi + 2] || 0) * 65536;
      h[k] += Math.floor(v24 / (1 << bo)) % 8192;
    }

    for (let i = 0; i < 10; i++) {
      let s = 0;
      for (let j = 0; j < 10; j++) {
        if (j <= i) {
          s += h[j] * r[i - j];
        } else {
          s += h[j] * (5 * r[10 + i - j]);
        }
      }
      d[i] = s;
    }

    let c = 0;
    for (let i = 0; i < 10; i++) {
      const v = d[i] + c;
      h[i] = v % 8192;
      c = Math.floor(v / 8192);
    }
    const v0 = h[0] + c * 5;
    h[0] = v0 % 8192;
    h[1] += Math.floor(v0 / 8192);
  }

  // Full modular reduction mod (2^130 - 5)
  let c = 0;
  for (let i = 0; i < 10; i++) {
    const v = h[i] + c;
    h[i] = v % 8192;
    c = Math.floor(v / 8192);
  }
  const v0 = h[0] + c * 5;
  h[0] = v0 % 8192;
  c = Math.floor(v0 / 8192);
  for (let i = 1; i < 10; i++) {
    const v = h[i] + c;
    h[i] = v % 8192;
    c = Math.floor(v / 8192);
  }

  const g = new Float64Array(10);
  c = 5;
  for (let i = 0; i < 10; i++) {
    const v = h[i] + c;
    g[i] = v % 8192;
    c = Math.floor(v / 8192);
  }
  if (c > 0) {
    h = g;
  }

  const tag = new Uint8Array(16);
  let carry = 0;
  for (let bi = 0; bi < 16; bi++) {
    const bit = bi * 8;
    const li = Math.floor(bit / 13);
    const lo = bit % 13;
    const v26 = h[li] + (li + 1 < 10 ? h[li + 1] : 0) * 8192;
    const hb = Math.floor(v26 / (1 << lo)) % 256;
    const sum = hb + otk32[16 + bi] + carry;
    tag[bi] = sum & 0xff;
    carry = sum >>> 8;
  }
  return tag;
}

function writeU64Le(buf: Uint8Array, offset: number, len: number): void {
  let v = len;
  for (let i = 0; i < 8; i++) {
    buf[offset + i] = v % 256;
    v = Math.floor(v / 256);
  }
}

export function buildPoly1305AeadData(
  aad: Uint8Array,
  ciphertext: Uint8Array
): Uint8Array {
  const aadPad = (16 - (aad.length % 16)) % 16;
  const ctPad = (16 - (ciphertext.length % 16)) % 16;
  const total = aad.length + aadPad + ciphertext.length + ctPad + 16;
  const macData = new Uint8Array(total);
  macData.set(aad, 0);
  const ctOff = aad.length + aadPad;
  macData.set(ciphertext, ctOff);
  const lenOff = ctOff + ciphertext.length + ctPad;
  writeU64Le(macData, lenOff, aad.length);
  writeU64Le(macData, lenOff + 8, ciphertext.length);
  return macData;
}

/**
 * RFC 8439 §2.8 AEAD_CHACHA20_POLY1305 Authenticated Encryption.
 */
export function chacha20Poly1305Seal(
  key32: Uint8Array,
  nonce12: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = LUMYX_AEAD_AAD
): { ciphertext: Uint8Array; tag16: Uint8Array } {
  const key8 = leBytesToWords(key32);
  const nonce3 = leBytesToWords(nonce12);
  const block0 = wordsToLeBytes(chacha20BlockWords(key8, 0, nonce3), 16);
  const otk32 = block0.subarray(0, 32);

  const ciphertext = chacha20Xor(key32, 1, nonce12, plaintext);
  const macData = buildPoly1305AeadData(aad, ciphertext);
  const tag16 = poly1305Mac(otk32, macData);
  return { ciphertext, tag16 };
}

/**
 * FIPS 180-4 / RFC 6234 SHA-256.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(msg: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLen = msg.length * 8;
  const padLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(padLen);
  buf.set(msg, 0);
  buf[msg.length] = 0x80;
  const hiBits = Math.floor(bitLen / 4294967296) >>> 0;
  const loBits = bitLen >>> 0;
  buf[padLen - 8] = (hiBits >>> 24) & 0xff;
  buf[padLen - 7] = (hiBits >>> 16) & 0xff;
  buf[padLen - 6] = (hiBits >>> 8) & 0xff;
  buf[padLen - 5] = hiBits & 0xff;
  buf[padLen - 4] = (loBits >>> 24) & 0xff;
  buf[padLen - 3] = (loBits >>> 16) & 0xff;
  buf[padLen - 2] = (loBits >>> 8) & 0xff;
  buf[padLen - 1] = loBits & 0xff;

  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      const p = off + i * 4;
      w[i] =
        ((buf[p] << 24) |
          (buf[p + 1] << 16) |
          (buf[p + 2] << 8) |
          buf[p + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>>
        0;
      const s1 =
        (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) {
    const v = hs[i];
    out[i * 4] = (v >>> 24) & 0xff;
    out[i * 4 + 1] = (v >>> 16) & 0xff;
    out[i * 4 + 2] = (v >>> 8) & 0xff;
    out[i * 4 + 3] = v & 0xff;
  }
  return out;
}

/**
 * RFC 2104 HMAC-SHA256.
 */
export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockKey = new Uint8Array(64);
  if (key.length > 64) {
    blockKey.set(sha256(key), 0);
  } else {
    blockKey.set(key, 0);
  }

  const ipad = new Uint8Array(64 + data.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    ipad[i] = blockKey[i] ^ 0x36;
    opad[i] = blockKey[i] ^ 0x5c;
  }
  ipad.set(data, 64);
  const inner = sha256(ipad);
  opad.set(inner, 64);
  return sha256(opad);
}

/**
 * RFC 8018 PBKDF2-HMAC-SHA256 (32-byte key output).
 */
export function pbkdf2HmacSha256(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number
): Uint8Array {
  const saltBlock = new Uint8Array(salt.length + 4);
  saltBlock.set(salt, 0);
  saltBlock[salt.length + 3] = 1; // block index 1 (big-endian u32)

  let u = hmacSha256(password, saltBlock);
  const t = new Uint8Array(u);
  for (let c = 2; c <= iterations; c++) {
    u = hmacSha256(password, u);
    for (let i = 0; i < 32; i++) {
      t[i] ^= u[i];
    }
  }
  return t;
}

export interface AeadEnvelope {
  /**
   * Self-contained mode: `[nonce12 (12B) || ciphertext (N B) || tag16 (16B)]`
   * External-key mode:   `[salt16 (16B) || nonce12 (12B) || ciphertext (N B) || tag16 (16B)]`
   */
  envelopeBytes: Uint8Array;
  /** Present only in self-contained mode (2-of-2 256-bit XOR secret shares: `K = shareA ^ shareB`) */
  shareA?: Uint8Array;
  shareB?: Uint8Array;
  pbkdf2Iterations: number;
}

const utf8Encoder = new TextEncoder();

export function sealBytecodeChaCha20Poly1305(
  plaintext: Uint8Array,
  rng: SeededRng,
  executionKey?: string,
  pbkdf2Iterations = 128
): AeadEnvelope {
  const nonce12 = wordsToLeBytes(
    new Uint32Array([rng.nextU32(), rng.nextU32(), rng.nextU32()]),
    3
  );

  let key32: Uint8Array;
  let salt16: Uint8Array | undefined;
  let shareA: Uint8Array | undefined;
  let shareB: Uint8Array | undefined;

  if (executionKey && executionKey.length > 0) {
    salt16 = new Uint8Array(16);
    for (let i = 0; i < 16; i++) salt16[i] = rng.int(0, 255);
    key32 = pbkdf2HmacSha256(
      utf8Encoder.encode(executionKey),
      salt16,
      pbkdf2Iterations
    );
  } else {
    key32 = new Uint8Array(32);
    shareA = new Uint8Array(32);
    shareB = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      const k = rng.int(0, 255);
      const a = rng.int(0, 255);
      key32[i] = k;
      shareA[i] = a;
      shareB[i] = (k ^ a) & 0xff;
    }
  }

  const { ciphertext, tag16 } = chacha20Poly1305Seal(
    key32,
    nonce12,
    plaintext,
    LUMYX_AEAD_AAD
  );

  if (salt16) {
    const envelopeBytes = new Uint8Array(16 + 12 + ciphertext.length + 16);
    envelopeBytes.set(salt16, 0);
    envelopeBytes.set(nonce12, 16);
    envelopeBytes.set(ciphertext, 28);
    envelopeBytes.set(tag16, 28 + ciphertext.length);
    return { envelopeBytes, pbkdf2Iterations };
  }

  const envelopeBytes = new Uint8Array(12 + ciphertext.length + 16);
  envelopeBytes.set(nonce12, 0);
  envelopeBytes.set(ciphertext, 12);
  envelopeBytes.set(tag16, 12 + ciphertext.length);
  return { envelopeBytes, shareA, shareB, pbkdf2Iterations };
}
