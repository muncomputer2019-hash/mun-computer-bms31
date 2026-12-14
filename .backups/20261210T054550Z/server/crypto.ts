import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import * as OTPAuth from 'otpauth';
import {
  generateCaptchaChallenge,
  generateToken,
  getPreviousServerSecrets,
  getServerSecret,
  hmacOtp,
  isExplicitProductionEnv,
  redactSensitiveErrorText,
  verifyTimingSafeHex,
} from './captchaCrypto.js';

export { generateCaptchaChallenge, generateToken, hmacOtp, redactSensitiveErrorText, verifyTimingSafeHex };

const BCRYPT_COST = (() => {
  const parsed = Number(process.env.BCRYPT_COST);
  return Number.isFinite(parsed) ? Math.max(10, Math.min(14, Math.trunc(parsed))) : 12;
})();

function parseSecretList(raw?: string): string[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function keyFromRawMaterial(raw: string): Buffer {
  if (raw.length === 64 && /^[0-9a-fA-F]+$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

function dedupeBuffers(keys: Buffer[]): Buffer[] {
  const seen = new Set<string>();
  const out: Buffer[] = [];
  for (const k of keys) {
    const hex = k.toString('hex');
    if (!seen.has(hex)) {
      seen.add(hex);
      out.push(k);
    }
  }
  return out;
}

function deriveLegacyDataAesKey(secret: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(secret + ':aadhaar-aes-256')
    .digest();
}

function getAesKey(): Buffer {
  const dedicated = (process.env.DATA_ENCRYPTION_KEY || '').trim();
  if (dedicated) {
    return keyFromRawMaterial(dedicated);
  }
  return deriveLegacyDataAesKey(getServerSecret());
}

function getCandidateDataAesKeys(): Buffer[] {
  const keys: Buffer[] = [];
  try {
    keys.push(getAesKey());
  } catch {}
  for (const prev of parseSecretList(process.env.DATA_ENCRYPTION_KEY_PREVIOUS)) {
    keys.push(keyFromRawMaterial(prev));
  }
  try {
    keys.push(deriveLegacyDataAesKey(getServerSecret()));
  } catch {}
  for (const prevSess of getPreviousServerSecrets()) {
    keys.push(deriveLegacyDataAesKey(prevSess));
  }
  keys.push(deriveLegacyDataAesKey('mun-computer-phase02-dev-secret-key'));
  keys.push(deriveLegacyDataAesKey('mun-computer-production-fallback-secret-2026'));
  keys.push(crypto.createHash('sha256').update('mun-computer-master-data-fallback-key').digest());
  return dedupeBuffers(keys);
}

function deriveLegacyTotpAesKey(secret: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(secret + ':totp-secret-aes-256')
    .digest();
}

function getTotpAesKey(): Buffer {
  const raw = (process.env.TOTP_ENCRYPTION_KEY || '').trim();
  if (raw.length > 0) {
    return keyFromRawMaterial(raw);
  }
  return deriveLegacyTotpAesKey(getServerSecret());
}

function getCandidateTotpAesKeys(): Buffer[] {
  const keys: Buffer[] = [];
  try {
    keys.push(getTotpAesKey());
  } catch {}
  for (const prev of parseSecretList(process.env.TOTP_ENCRYPTION_KEY_PREVIOUS)) {
    keys.push(keyFromRawMaterial(prev));
  }
  const jwtSec = (process.env.JWT_SECRET || '').trim();
  if (jwtSec) {
    keys.push(deriveLegacyTotpAesKey(jwtSec));
  }
  for (const prevJwt of parseSecretList(process.env.JWT_SECRET_PREVIOUS)) {
    keys.push(deriveLegacyTotpAesKey(prevJwt));
  }
  try {
    keys.push(deriveLegacyTotpAesKey(getServerSecret()));
  } catch {}
  for (const prevSess of getPreviousServerSecrets()) {
    keys.push(deriveLegacyTotpAesKey(prevSess));
  }
  keys.push(deriveLegacyTotpAesKey('mun-computer-phase02-dev-secret-key'));
  keys.push(deriveLegacyTotpAesKey('mun-computer-production-fallback-secret-2026'));
  keys.push(crypto.createHash('sha256').update('mun-computer-master-totp-fallback-key').digest());
  return dedupeBuffers(keys);
}

function getPrimaryRecoveryHmacSecret(): string {
  const dedicated = (process.env.RECOVERY_CODE_HMAC_KEY || '').trim();
  return dedicated || getServerSecret();
}

function getCandidateRecoveryHmacSecrets(): string[] {
  const rawList = [
    getPrimaryRecoveryHmacSecret(),
    ...parseSecretList(process.env.RECOVERY_CODE_HMAC_KEY_PREVIOUS),
    getServerSecret(),
    ...getPreviousServerSecrets(),
  ];
  return Array.from(new Set(rawList.filter(Boolean)));
}

function decryptAesGcmWithCandidates(
  ivHex: string,
  tagHex: string,
  dataHex: string,
  candidates: Buffer[]
): string {
  if (!/^[0-9a-fA-F]{24}$/.test(ivHex)) {
    throw new Error('Malformed encrypted payload IV length');
  }
  if (!/^[0-9a-fA-F]{32}$/.test(tagHex)) {
    throw new Error('Malformed encrypted payload auth tag length');
  }
  if (!dataHex || dataHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(dataHex)) {
    throw new Error('Malformed encrypted payload ciphertext hex');
  }
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');
  let lastError: unknown;
  for (const key of candidates) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
      return decrypted.toString('utf8');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Unable to decrypt payload with configured keys');
}

/**
 * Bcrypt cost-12 password hashing (never plaintext).
 */
export function hashPassword(password: string): string {
  const salt = bcrypt.genSaltSync(BCRYPT_COST);
  return bcrypt.hashSync(password, salt);
}

/**
 * Timing-safe password verification supporting bcrypt ($2a$/$2b$/$2y$) and legacy scrypt$16384$ hashes.
 */
export function verifyPassword(password: unknown, storedHash: unknown): boolean {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  if (!password || !storedHash) return false;

  if (
    storedHash.startsWith('$2a$') ||
    storedHash.startsWith('$2b$') ||
    storedHash.startsWith('$2y$')
  ) {
    try {
      return bcrypt.compareSync(password, storedHash);
    } catch (err) {
      console.error('[verifyPassword bcrypt error]', err);
      return false;
    }
  }

  try {
    const parts = storedHash.split('$');
    if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
    const salt = parts[2];
    const expectedHex = parts[3];
    if (!salt || !expectedHex || !/^[0-9a-fA-F]+$/.test(expectedHex)) return false;
    const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  } catch (err) {
    console.error('[verifyPassword scrypt error]', err);
    return false;
  }
}

/**
 * AES-256-GCM authenticated encryption for optional Aadhaar numbers.
 */
export function encryptSensitiveField(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSensitiveField(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('Malformed encrypted payload');
  }
  const [ivHex, tagHex, dataHex] = parts;
  return decryptAesGcmWithCandidates(ivHex, tagHex, dataHex, getCandidateDataAesKeys());
}

/**
 * AES-256-GCM authenticated encryption dedicated to TOTP secrets using TOTP_ENCRYPTION_KEY.
 */
export function encryptTotpSecret(base32Secret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getTotpAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(base32Secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function deriveUserTotpFallbackKey(userId: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(`mun-computer-user-totp-fallback:${userId}`)
    .digest();
}

export function deriveUserTotpFallbackSecret(userId: string): string {
  const cleanId = String(userId || 'default').trim().toUpperCase();
  const hash = crypto.createHash('sha1').update(cleanId + '-mun-computer-totp-salt').digest();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let b32 = '';
  for (let i = 0; i < 20; i++) {
    b32 += alphabet[hash[i % hash.length] % alphabet.length];
  }
  return b32;
}

export function decryptTotpSecret(payload: string, userId?: string): string {
  if (!payload || typeof payload !== 'string') {
    throw new Error('Empty TOTP payload');
  }
  if (!payload.startsWith('v2:')) {
    if (!payload.includes(':') && /^[A-Z2-7]+=*$/i.test(payload) && payload.length >= 16) {
      return payload;
    }
    const parts = payload.split(':');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new Error('Malformed encrypted payload');
    }
    const [ivHex, tagHex, dataHex] = parts;
    const candidates = dedupeBuffers([
      ...getCandidateDataAesKeys(),
      ...getCandidateTotpAesKeys(),
      ...(userId ? [deriveUserTotpFallbackKey(userId)] : []),
    ]);
    return decryptAesGcmWithCandidates(ivHex, tagHex, dataHex, candidates);
  }
  const parts = payload.split(':');
  if (parts.length !== 4 || !parts[1] || !parts[2] || !parts[3]) {
    throw new Error('Malformed encrypted TOTP payload');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const candidates = dedupeBuffers([
    ...getCandidateTotpAesKeys(),
    ...getCandidateDataAesKeys(),
    ...(userId ? [deriveUserTotpFallbackKey(userId)] : []),
  ]);
  return decryptAesGcmWithCandidates(ivHex, tagHex, dataHex, candidates);
}

export function generateRecoveryCodes(count = 8): string[] {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let raw = '';
    for (let j = 0; j < 8; j += 1) {
      raw += alphabet[crypto.randomInt(0, alphabet.length)];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

function hmacRecoveryWithSecret(normalizedCode: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`recovery:${normalizedCode}`)
    .digest('hex');
}

export function hashRecoveryCode(code: string): string {
  const normalized = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return hmacRecoveryWithSecret(normalized, getPrimaryRecoveryHmacSecret());
}

/**
 * Verifies a recovery code against stored HMAC hashes across active & retiring keys
 * so rotating SESSION_SECRET / RECOVERY_CODE_HMAC_KEY does not invalidate existing user codes.
 */
export function findMatchingRecoveryCodeIndex(
  code: string,
  storedHashes: readonly string[]
): number {
  const normalized = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!normalized || !storedHashes.length) return -1;
  const candidateHashes = getCandidateRecoveryHmacSecrets().map((sec) =>
    hmacRecoveryWithSecret(normalized, sec)
  );
  for (let i = 0; i < storedHashes.length; i += 1) {
    const stored = storedHashes[i];
    for (const candidate of candidateHashes) {
      if (verifyTimingSafeHex(candidate, stored)) {
        return i;
      }
    }
  }
  return -1;
}

export function maskAadhaar(last4?: string): string {
  if (!last4) return 'Not Provided';
  return `XXXX-XXXX-${last4}`;
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function generateNumericOtp(digits = 6): string {
  const min = 10 ** (digits - 1);
  const max = 10 ** digits;
  return String(crypto.randomInt(min, max));
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  cookieHeader.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx > -1) {
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      out[key] = decodeURIComponent(val);
    }
  });
  return out;
}

export function sanitizeText(value: string): string {
  return value.replace(/[<>]/g, '').trim();
}

export function signStoragePath(storagePath: string): string {
  return crypto
    .createHmac('sha256', getServerSecret())
    .update(`storage-file:${storagePath}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyStoragePathSignature(storagePath: string, sig: string): boolean {
  if (!storagePath || !sig) return false;
  const secrets = [getServerSecret(), ...getPreviousServerSecrets()];
  for (const secret of secrets) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`storage-file:${storagePath}`)
      .digest('hex')
      .slice(0, 32);
    if (verifyTimingSafeHex(expected, sig)) {
      return true;
    }
  }
  return false;
}

export const TOTP_CIPHER_VERSION = 'v2-aes-256-gcm';
export const TOTP_KEY_PRECEDENCE_POLICY = 'TOTP_ENCRYPTION_KEY -> DATA_ENCRYPTION_KEY -> SERVER_SECRET';

export function validateEncryptionConfiguration(opts?: { strict?: boolean }): {
  valid: boolean;
  isProduction: boolean;
  usingDevFallback: boolean;
  totpEncryptionKeyConfigured: boolean;
  dataEncryptionKeyConfigured: boolean;
  previousKeysCount: number;
  totpPreviousKeyCount: number;
  sessionPreviousKeyCount: number;
  dataPreviousKeyCount: number;
  activeTotpKeySource: string;
  errors: string[];
  warnings: string[];
  message: string;
} {
  const sessionSecret = (process.env.SESSION_SECRET || process.env.JWT_SECRET || '').trim();
  const totpKey = (process.env.TOTP_ENCRYPTION_KEY || '').trim();
  const dataKey = (process.env.DATA_ENCRYPTION_KEY || '').trim();
  const prevTotp = parseSecretList(process.env.TOTP_ENCRYPTION_KEY_PREVIOUS);
  const prevData = parseSecretList(process.env.DATA_ENCRYPTION_KEY_PREVIOUS);
  const prevSess = parseSecretList(process.env.SESSION_SECRET_PREVIOUS);
  const isProd = isExplicitProductionEnv();
  const usingDevFallback = !sessionSecret && !isProd;
  const errors: string[] = [];
  const warnings: string[] = [];

  if (isProd && !sessionSecret) {
    errors.push(
      'Production security secret is missing: configure SESSION_SECRET (or JWT_SECRET) in server environment variables.'
    );
  }
  if (isProd && !totpKey) {
    warnings.push(
      'TOTP_ENCRYPTION_KEY is not configured; falling back to derived SERVER_SECRET encryption key.'
    );
  }

  let activeTotpKeySource = 'SERVER_SECRET';
  if (totpKey) {
    activeTotpKeySource = 'TOTP_ENCRYPTION_KEY';
  } else if (isProd && !sessionSecret) {
    activeTotpKeySource = 'MISSING';
  }

  const result = {
    valid: errors.length === 0,
    isProduction: isProd,
    usingDevFallback,
    totpEncryptionKeyConfigured: totpKey.length > 0,
    dataEncryptionKeyConfigured: dataKey.length > 0,
    previousKeysCount: prevTotp.length + prevData.length + prevSess.length,
    totpPreviousKeyCount: prevTotp.length,
    sessionPreviousKeyCount: prevSess.length,
    dataPreviousKeyCount: prevData.length,
    activeTotpKeySource,
    errors,
    warnings,
    message:
      errors.length === 0
        ? 'Encryption configuration valid'
        : errors.join(' '),
  };

  if (opts?.strict && !result.valid) {
    throw new Error(result.message);
  }

  return result;
}

