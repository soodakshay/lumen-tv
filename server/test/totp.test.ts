import { describe, expect, test } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateSecret,
  groupSecret,
  hotp,
  otpauthUrl,
  timeStep,
  totp,
  verifyTotp,
} from '../src/totp.ts';

// RFC 6238 appendix B: the seeds are the ASCII strings below, codes are 8 digits.
const SEEDS = {
  sha1: Buffer.from('12345678901234567890'),
  sha256: Buffer.from('12345678901234567890123456789012'),
  sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
};
const VECTORS: [number, string, string, string][] = [
  // time (s), SHA1, SHA256, SHA512
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

describe('RFC 6238 test vectors', () => {
  test.each(VECTORS)('T = %i s', (t, sha1, sha256, sha512) => {
    expect(totp(SEEDS.sha1, t * 1000, 8)).toBe(sha1);
    expect(totp(SEEDS.sha256, t * 1000, 8, 'sha256')).toBe(sha256);
    expect(totp(SEEDS.sha512, t * 1000, 8, 'sha512')).toBe(sha512);
  });

  test('6-digit default is the last 6 digits (SHA1)', () => {
    expect(totp(SEEDS.sha1, 59_000)).toBe('287082');
    expect(timeStep(59_000)).toBe(1);
  });
});

test('RFC 4226 HOTP vectors', () => {
  const codes = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  codes.forEach((c, i) => expect(hotp(SEEDS.sha1, i)).toBe(c));
});

describe('base32', () => {
  test('RFC 4648 vectors', () => {
    const vectors: [string, string][] = [
      ['', ''],
      ['f', 'MY'],
      ['fo', 'MZXQ'],
      ['foo', 'MZXW6'],
      ['foob', 'MZXW6YQ'],
      ['fooba', 'MZXW6YTB'],
      ['foobar', 'MZXW6YTBOI'],
    ];
    for (const [plain, enc] of vectors) {
      expect(base32Encode(Buffer.from(plain))).toBe(enc);
      expect(base32Decode(enc).toString()).toBe(plain);
    }
  });

  test('decoding ignores case, spaces, dashes and padding; rejects other characters', () => {
    expect(base32Decode('mzxw 6ytb-oi======').toString()).toBe('foobar');
    expect(() => base32Decode('MZ1W')).toThrow('Invalid base32');
  });

  test('the seed round-trips', () => {
    expect(base32Encode(SEEDS.sha1)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toEqual(SEEDS.sha1);
  });
});

test('generated secrets are 160 random bits in base32', () => {
  const a = generateSecret();
  expect(a).toMatch(/^[A-Z2-7]{32}$/);
  expect(base32Decode(a)).toHaveLength(20);
  expect(generateSecret()).not.toBe(a);
});

test('secrets are grouped in fours', () => {
  expect(groupSecret('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toBe('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
  expect(groupSecret('ABCDEF')).toBe('ABCD EF');
  expect(groupSecret('ABCD')).toBe('ABCD');
});

describe('verifyTotp', () => {
  const secret = base32Encode(SEEDS.sha1);
  const now = 1_111_111_111_000; // step 37037037
  const at = (stepOffset: number) => totp(SEEDS.sha1, now + stepOffset * 30_000);

  test('accepts the current step and one either side, returning the step', () => {
    expect(verifyTotp(secret, at(0), now)).toBe(37037037);
    expect(verifyTotp(secret, at(-1), now)).toBe(37037036);
    expect(verifyTotp(secret, at(1), now)).toBe(37037038);
  });

  test('rejects codes further away, wrong codes and malformed input', () => {
    expect(verifyTotp(secret, at(-2), now)).toBeNull();
    expect(verifyTotp(secret, at(2), now)).toBeNull();
    const wrong = String((Number(at(0)) + 1) % 1_000_000).padStart(6, '0');
    expect(verifyTotp(secret, wrong, now)).toBeNull();
    for (const bad of ['', '12345', '1234567', 'abcdef', ' 12345', '12345\n']) expect(verifyTotp(secret, bad, now)).toBeNull();
  });
});

test('otpauth URI for authenticator apps', () => {
  expect(otpauthUrl('ABCD', 'tv.example.com')).toBe(
    'otpauth://totp/Lumen%20TV:tv.example.com?secret=ABCD&issuer=Lumen%20TV&algorithm=SHA1&digits=6&period=30',
  );
  expect(otpauthUrl('ABCD', 'a b:c')).toContain('/Lumen%20TV:a%20b%3Ac?');
});
