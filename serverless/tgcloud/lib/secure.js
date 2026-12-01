// ─── ابزارهای امنیتی رمز/توکن ───────────────────────────────────────────────
// همه‌ی رازها (نمک، توکن نشست، کد بازیابی، رمز موقت) از CSPRNG می‌آیند.
// اگر محیط اجرا CSPRNG نداشته باشد، این ماژول خطا می‌دهد و هیچ‌وقت به Math.random
// برنمی‌گردد: توکن قابل‌حدس یعنی تصاحب نشست یا رمز.
//
// هش رمز: PBKDF2-HMAC-SHA256 با Web Crypto. اگر crypto.subtle نبود، همان الگوریتم
// با پیاده‌سازی خالص JS اجرا می‌شود (نه هش ضعیف‌تر). قالب ذخیره‌سازی:
//   pbkdf2-sha256$<iterations>$<saltHex>$<hashHex>
// هش قدیمی (sha256(password + ':' + salt)) فقط برای مهاجرت خوانده می‌شود.

const SALT_LEN = 16;
const KEY_LEN = 32;
export const PWD_ITER = 120000;
export const PWD_MIN = 8;
export const PWD_MAX = 128;

class NoCryptoError extends Error {
  constructor() {
    super('CSPRNG در محیط اجرا موجود نیست؛ عملیات امنیتی متوقف شد.');
    this.code = 'NO_CSPRNG';
  }
}

function webCrypto() {
  const c = globalThis.crypto;
  return c && c.getRandomValues ? c : null;
}

export function hasCrypto() {
  return !!webCrypto();
}

// ─── بایت/هگز ───────────────────────────────────────────────────────────────

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  const s = String(hex || '');
  const out = new Uint8Array(Math.floor(s.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16) || 0;
  return out;
}

function utf8(s) {
  return new TextEncoder().encode(String(s));
}

// ─── تصادفی امن ─────────────────────────────────────────────────────────────

export function secureBytes(n) {
  const c = webCrypto();
  if (!c) throw new NoCryptoError();
  const arr = new Uint8Array(n);
  c.getRandomValues(arr);
  return arr;
}

export function randomToken(bytes = 32) {
  return bytesToHex(secureBytes(bytes));
}

// عدد صحیح یکنواخت در [0, max) با رد نمونه‌های بیرون از بازه (بدون سوگیری modulo).
export function randomInt(max) {
  const m = Math.floor(max);
  if (m <= 0) throw new Error('بازه‌ی تصادفی نامعتبر است.');
  const limit = Math.floor(0x100000000 / m) * m;
  const buf = new Uint32Array(1);
  const c = webCrypto();
  if (!c) throw new NoCryptoError();
  for (;;) {
    c.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % m;
  }
}

export function randomDigits(n) {
  let out = '';
  for (let i = 0; i < n; i++) out += String(randomInt(10));
  return out;
}

const SAFE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export function randomPassword(len = 16) {
  // تضمین می‌کند حداقل یک حرف و یک رقم داشته باشد تا از قوانین رمز رد شود.
  let out = '';
  do {
    out = '';
    for (let i = 0; i < len; i++) out += SAFE_ALPHABET[randomInt(SAFE_ALPHABET.length)];
  } while (!/[A-Za-z]/.test(out) || !/[0-9]/.test(out));
  return out;
}

// ─── SHA-256 خالص (فقط برای وقتی crypto.subtle نیست) ───────────────────────

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export function sha256Bytes(input) {
  const msg = input instanceof Uint8Array ? input : utf8(input);
  const len = msg.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[len] = 0x80;
  const bitLen = len * 8;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(paddedLen - 4, bitLen >>> 0);

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]);
  return out;
}

function hmacSha256(key, msg) {
  let k = key instanceof Uint8Array ? key : utf8(key);
  if (k.length > 64) k = sha256Bytes(k);
  const pad = new Uint8Array(64);
  pad.set(k);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = pad[i] ^ 0x36;
    opad[i] = pad[i] ^ 0x5c;
  }
  const inner = new Uint8Array(64 + msg.length);
  inner.set(ipad); inner.set(msg, 64);
  const ih = sha256Bytes(inner);
  const outer = new Uint8Array(64 + 32);
  outer.set(opad); outer.set(ih, 64);
  return sha256Bytes(outer);
}

function pbkdf2Js(password, salt, iterations, keyLen) {
  const p = utf8(password);
  const blocks = Math.ceil(keyLen / 32);
  const out = new Uint8Array(blocks * 32);
  for (let b = 1; b <= blocks; b++) {
    const first = new Uint8Array(salt.length + 4);
    first.set(salt);
    first[salt.length] = (b >>> 24) & 255;
    first[salt.length + 1] = (b >>> 16) & 255;
    first[salt.length + 2] = (b >>> 8) & 255;
    first[salt.length + 3] = b & 255;
    let u = hmacSha256(p, first);
    const t = new Uint8Array(u);
    for (let i = 1; i < iterations; i++) {
      u = hmacSha256(p, u);
      for (let j = 0; j < 32; j++) t[j] ^= u[j];
    }
    out.set(t, (b - 1) * 32);
  }
  return out.slice(0, keyLen);
}

async function pbkdf2(password, saltBytes, iterations, keyLen) {
  const c = globalThis.crypto;
  if (c && c.subtle && c.subtle.importKey) {
    try {
      const key = await c.subtle.importKey('raw', utf8(password), { name: 'PBKDF2' }, false, ['deriveBits']);
      const bits = await c.subtle.deriveBits(
        { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
        key,
        keyLen * 8,
      );
      return new Uint8Array(bits);
    } catch (e) {
      // فقط اگر Web Crypto از کار افتاد، پیاده‌سازی خالص JS اجرا می‌شود.
    }
  }
  return pbkdf2Js(password, saltBytes, iterations, keyLen);
}

export async function sha256Hex(text) {
  const c = globalThis.crypto;
  if (c && c.subtle && c.subtle.digest) {
    try {
      const buf = await c.subtle.digest('SHA-256', utf8(text));
      return bytesToHex(new Uint8Array(buf));
    } catch (e) { /* fall through */ }
  }
  return bytesToHex(sha256Bytes(String(text)));
}

// ─── هش رمز ─────────────────────────────────────────────────────────────────

export async function hashPassword(password, saltHex, iterations = PWD_ITER) {
  const salt = hexToBytes(saltHex);
  const key = await pbkdf2(String(password), salt, iterations, KEY_LEN);
  return `pbkdf2-sha256$${iterations}$${saltHex}$${bytesToHex(key)}`;
}

export function newSalt() {
  return bytesToHex(secureBytes(SALT_LEN));
}

// مقایسه‌ی ثابت-زمان (طول هم ثابت‌زمان بررسی می‌شود).
export function safeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

// بررسی رمز؛ نتیجه: { ok, needsUpgrade }
export async function verifyPassword(password, storedHash, legacySalt) {
  const stored = String(storedHash || '');
  const m = /^pbkdf2-sha256\$(\d+)\$([0-9a-f]+)\$([0-9a-f]+)$/.exec(stored);
  if (m) {
    const iter = Number(m[1]);
    if (!iter || iter < 1000 || iter > 2000000) return { ok: false, needsUpgrade: false };
    const hash = await hashPassword(password, m[2], iter);
    return { ok: safeEqual(hash, stored), needsUpgrade: false };
  }
  // هش قدیمی: یک دور SHA-256 با نمک. بعد از ورود موفق خودکار به PBKDF2 ارتقا می‌یابد.
  const legacy = await sha256Hex(String(password) + ':' + String(legacySalt || ''));
  const ok = stored.length > 0 && safeEqual(legacy, stored);
  return { ok, needsUpgrade: ok };
}

// قوانین رمز: حداقل ۸ کاراکتر، حداقل یک حرف و یک رقم، بدون یوزرنیم.
// (رمز موقت تولیدشده هم از همین قوانین رد می‌شود.)
export function passwordProblem(password, username) {
  const pw = typeof password === 'string' ? password : '';
  if (pw.length < PWD_MIN) return `رمز عبور باید حداقل ${PWD_MIN} کاراکتر باشد.`;
  if (pw.length > PWD_MAX) return `رمز عبور حداکثر ${PWD_MAX} کاراکتر است.`;
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'رمز عبور باید حداقل یک حرف و یک رقم داشته باشد.';
  const u = String(username || '').toLowerCase();
  if (u && u.length >= 4 && pw.toLowerCase().includes(u)) return 'رمز عبور نباید یوزرنیم را در خود داشته باشد.';
  return '';
}
