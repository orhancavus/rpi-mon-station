import crypto from "crypto";

export const SCRYPT_PREFIX = "scrypt";
export const DEFAULT_SCRYPT_N = 16384;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;
export const DEFAULT_SALT_BYTES = 16;
export const DEFAULT_KEY_LENGTH = 64;
export const SCRYPT_MAX_MEM = 64 * 1024 * 1024; // 64 MiB

const MIN_SCRYPT_N = 16384;
const MAX_SCRYPT_N = 1048576;
const MIN_SALT_HEX_LENGTH = 32; // 16 bytes
const MAX_SALT_HEX_LENGTH = 128; // 64 bytes
const MIN_HASH_HEX_LENGTH = 64; // 32 bytes
const MAX_HASH_HEX_LENGTH = 256; // 128 bytes

const HEX_REGEX = /^[0-9a-f]+$/i;

// Random per-process HMAC key used so safeCompare always compares fixed-length
// 32-byte digests with crypto.timingSafeEqual without early length-mismatch exits.
const SAFE_COMPARE_KEY = crypto.randomBytes(32);

export type ParsedPasswordHash = {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
};

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

/**
 * Constant-time string comparison that does not leak input length.
 * Both inputs are hashed with a per-process HMAC-SHA256 key to fixed 32-byte
 * digests before comparing with crypto.timingSafeEqual.
 */
export function safeCompare(candidate: string, expected: string): boolean {
  const digestA = crypto
    .createHmac("sha256", SAFE_COMPARE_KEY)
    .update(candidate ?? "", "utf8")
    .digest();
  const digestB = crypto
    .createHmac("sha256", SAFE_COMPARE_KEY)
    .update(expected, "utf8")
    .digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Parses a salted scrypt hash in the format:
 *   scrypt:<N>:<r>:<p>:<saltHex>:<hashHex>
 */
export function parsePasswordHash(
  value: string | undefined | null
): ParsedPasswordHash | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  const parts = trimmed.split(":");
  if (parts.length !== 6) return null;

  const [prefix, nStr, rStr, pStr, saltHex, hashHex] = parts;
  if (prefix !== SCRYPT_PREFIX) return null;

  if (!/^\d+$/.test(nStr) || !/^\d+$/.test(rStr) || !/^\d+$/.test(pStr)) {
    return null;
  }

  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);

  if (!isPowerOfTwo(N) || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N) return null;
  if (!Number.isInteger(r) || r < 1 || r > 32) return null;
  if (!Number.isInteger(p) || p < 1 || p > 16) return null;
  if (128 * N * r > SCRYPT_MAX_MEM) return null;

  if (
    saltHex.length < MIN_SALT_HEX_LENGTH ||
    saltHex.length > MAX_SALT_HEX_LENGTH ||
    saltHex.length % 2 !== 0 ||
    !HEX_REGEX.test(saltHex)
  ) {
    return null;
  }

  if (
    hashHex.length < MIN_HASH_HEX_LENGTH ||
    hashHex.length > MAX_HASH_HEX_LENGTH ||
    hashHex.length % 2 !== 0 ||
    !HEX_REGEX.test(hashHex)
  ) {
    return null;
  }

  return {
    N,
    r,
    p,
    salt: Buffer.from(saltHex, "hex"),
    hash: Buffer.from(hashHex, "hex"),
  };
}

export function isValidPasswordHash(
  value: string | undefined | null
): value is string {
  return parsePasswordHash(value) !== null;
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/**
 * Generates a salted scrypt password hash string:
 *   scrypt:16384:8:1:<saltHex>:<hashHex>
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(DEFAULT_SALT_BYTES);
  const derived = await scryptAsync(password, salt, DEFAULT_KEY_LENGTH, {
    N: DEFAULT_SCRYPT_N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
    maxmem: SCRYPT_MAX_MEM,
  });
  return `${SCRYPT_PREFIX}:${DEFAULT_SCRYPT_N}:${DEFAULT_SCRYPT_R}:${DEFAULT_SCRYPT_P}:${salt.toString("hex")}:${derived.toString("hex")}`;
}

/**
 * Verifies a plaintext candidate against a stored scrypt password hash in constant time.
 */
export async function verifyPasswordHash(
  candidate: string,
  storedHash: string
): Promise<boolean> {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return false;

  try {
    const derived = await scryptAsync(
      candidate ?? "",
      parsed.salt,
      parsed.hash.length,
      {
        N: parsed.N,
        r: parsed.r,
        p: parsed.p,
        maxmem: SCRYPT_MAX_MEM,
      }
    );
    if (derived.length !== parsed.hash.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}
