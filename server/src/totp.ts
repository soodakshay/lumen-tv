// Time-based one-time passwords (RFC 6238 on top of RFC 4226 HOTP) with node:crypto only.
// Authenticator apps use: SHA1, 6 digits, 30 s steps, base32 secrets (RFC 4648, no padding).
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps accepted either side of the current one (clock drift, slow typing). */
export const TOTP_WINDOW = 1;
export const ISSUER = 'Lumen TV';

export function base32Encode(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32, ignoring case, spaces, dashes and `=` padding. Throws on other characters. */
export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Invalid base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random secret: 160 bits (the HMAC-SHA1 block recommendation of RFC 4226), base32. */
export const generateSecret = (): string => base32Encode(crypto.randomBytes(20));

/** Groups a base32 secret in fours for reading and typing: `ABCD EFGH …`. */
export const groupSecret = (secret: string): string => secret.replace(/(.{4})(?=.)/g, '$1 ');

/** RFC 4226 HOTP value for a counter. */
export function hotp(key: Uint8Array, counter: number, digits = TOTP_DIGITS, algorithm = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** The time step a moment (ms since the epoch) falls in. */
export const timeStep = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

/** RFC 6238 TOTP value at a moment (ms since the epoch). */
export const totp = (key: Uint8Array, nowMs: number, digits = TOTP_DIGITS, algorithm = 'sha1'): string =>
  hotp(key, timeStep(nowMs), digits, algorithm);

/**
 * Checks a 6-digit code against the steps around `nowMs`. Returns the matching step, or null.
 * Every candidate is computed and compared in constant time; the caller rejects steps it has already used.
 */
export function verifyTotp(secret: string, code: string, nowMs: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const key = base32Decode(secret);
  const given = Buffer.from(code);
  const now = timeStep(nowMs);
  let found: number | null = null;
  // Newest first, so the oldest match wins (two steps sharing a code is a one-in-a-million chance).
  for (let d = TOTP_WINDOW; d >= -TOTP_WINDOW; d--) {
    const step = now + d;
    if (crypto.timingSafeEqual(Buffer.from(hotp(key, step)), given)) found = step;
  }
  return found;
}

/** The otpauth:// URI authenticator apps read from the QR code. */
export function otpauthUrl(secret: string, label: string): string {
  const issuer = encodeURIComponent(ISSUER);
  return `otpauth://totp/${issuer}:${encodeURIComponent(label)}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}
