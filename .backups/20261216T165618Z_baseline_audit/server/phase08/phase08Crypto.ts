import crypto from 'node:crypto';
import { EncryptionKeyRingEntry } from './phase08Types.js';

import { getPreviousServerSecrets, getServerSecret, verifyTimingSafeHex } from '../captchaCrypto.js';
import { getRuntimeEnvironment } from '../runtimeEnv.js';

export const DEVICE_BINDING_COOKIE = 'mun_device_id';

function parseBackupVersionedKeyMap(): Record<string, string> {
  const raw = (process.env.BACKUP_MASTER_KEYS_JSON || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function getBackupMasterMaterial(keyVersion?: string): string {
  if (keyVersion) {
    const versionMap = parseBackupVersionedKeyMap();
    if (versionMap[keyVersion]) return versionMap[keyVersion];
  }
  const configured = (
    process.env.BACKUP_MASTER_KEY ||
    process.env.JWT_SECRET ||
    process.env.SESSION_SECRET ||
    ''
  ).trim();
  if (configured) return configured;

  const runtimeEnv = getRuntimeEnvironment();
  if (
    runtimeEnv === 'production' ||
    runtimeEnv === 'staging' ||
    runtimeEnv === 'preview'
  ) {
    throw new Error(
      `${runtimeEnv} backup encryption secret is missing: configure BACKUP_MASTER_KEY (or SESSION_SECRET).`
    );
  }
  return crypto
    .createHash('sha256')
    .update('mun-computer-phase08-backup-master-key-seed')
    .digest('hex');
}

function getCandidateBackupMasterMaterials(keyVersion: string): string[] {
  const candidates: string[] = [];
  const versionMap = parseBackupVersionedKeyMap();
  if (versionMap[keyVersion]) {
    candidates.push(versionMap[keyVersion]);
  }
  candidates.push(getBackupMasterMaterial());
  const prevRaw = (process.env.BACKUP_MASTER_KEY_PREVIOUS || '').trim();
  if (prevRaw) {
    for (const part of prevRaw.split(',')) {
      const cleaned = part.trim();
      if (cleaned) candidates.push(cleaned);
    }
  }
  for (const prevSess of getPreviousServerSecrets()) {
    candidates.push(prevSess);
  }
  return Array.from(new Set(candidates.filter(Boolean)));
}

/**
 * Derives a deterministic 32-byte AES-256 encryption key and a separate 32-byte HMAC-SHA256
 * signing key for a given keyVersion + master material pair.
 */
function deriveKeyMaterial(
  keyVersion: string,
  masterMaterial: string
): { encKey: Buffer; hmacKey: Buffer } {
  const encKey = crypto.scryptSync(
    `${masterMaterial}:${keyVersion}`,
    `mun-aes-salt-${keyVersion}`,
    32,
    { N: 16384, r: 8, p: 1 }
  );
  const hmacKey = crypto
    .createHmac('sha256', masterMaterial)
    .update(`mun-sig-${keyVersion}`)
    .digest();
  return { encKey, hmacKey };
}

const derivedKeyCache = new Map<string, { encKey: Buffer; hmacKey: Buffer }>();

function getKeysForVersionAndMaterial(
  keyVersion: string,
  masterMaterial: string
): { encKey: Buffer; hmacKey: Buffer } {
  const matTag = crypto.createHash('sha256').update(masterMaterial).digest('hex').slice(0, 16);
  const cacheKey = `${keyVersion}:${matTag}`;
  let cached = derivedKeyCache.get(cacheKey);
  if (!cached) {
    cached = deriveKeyMaterial(keyVersion, masterMaterial);
    if (derivedKeyCache.size > 64) {
      derivedKeyCache.clear();
    }
    derivedKeyCache.set(cacheKey, cached);
  }
  return cached;
}

export function getKeysForVersion(keyVersion: string): { encKey: Buffer; hmacKey: Buffer } {
  return getKeysForVersionAndMaterial(keyVersion, getBackupMasterMaterial(keyVersion));
}

export interface EncryptedBackupEnvelope {
  version: 1;
  keyVersion: string;
  encryptionAlgo: 'AES-256-GCM';
  signatureAlgo: 'HMAC-SHA256';
  ivHex: string;
  authTagHex: string;
  ciphertextBase64: string;
  checksumSha256: string;
  signatureHmac: string;
}

export function encryptBackupSnapshot(
  snapshotJson: string,
  keyVersion: string
): {
  serializedBundle: string;
  envelope: EncryptedBackupEnvelope;
  fileSizeBytes: number;
} {
  const { encKey, hmacKey } = getKeysForVersion(keyVersion);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const encrypted = Buffer.concat([cipher.update(snapshotJson, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const ciphertextBase64 = encrypted.toString('base64');

  const checksumSha256 = crypto.createHash('sha256').update(ciphertextBase64, 'utf8').digest('hex');
  const signatureHmac = crypto
    .createHmac('sha256', hmacKey)
    .update(`${keyVersion}:${iv.toString('hex')}:${authTag.toString('hex')}:${checksumSha256}`)
    .digest('hex');

  const envelope: EncryptedBackupEnvelope = {
    version: 1,
    keyVersion,
    encryptionAlgo: 'AES-256-GCM',
    signatureAlgo: 'HMAC-SHA256',
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    ciphertextBase64,
    checksumSha256,
    signatureHmac,
  };

  const serializedBundle = JSON.stringify(envelope);
  return {
    serializedBundle,
    envelope,
    fileSizeBytes: Buffer.byteLength(serializedBundle, 'utf8'),
  };
}

export function verifyAndDecryptBackupBundle(
  serializedBundle: string,
  knownKeys: EncryptionKeyRingEntry[],
  expectedChecksumSha256?: string
): {
  checksumMatch: boolean;
  signatureMatch: boolean;
  decryptionOk: boolean;
  envelope: EncryptedBackupEnvelope;
  plaintextJson: string;
} {
  let envelope: EncryptedBackupEnvelope;
  try {
    envelope = JSON.parse(serializedBundle) as EncryptedBackupEnvelope;
  } catch {
    throw new Error('Backup integrity verification failed: corrupted backup envelope JSON.');
  }
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    typeof envelope.ciphertextBase64 !== 'string' ||
    typeof envelope.keyVersion !== 'string' ||
    typeof envelope.ivHex !== 'string' ||
    typeof envelope.authTagHex !== 'string' ||
    typeof envelope.checksumSha256 !== 'string'
  ) {
    throw new Error('Backup integrity verification failed: incomplete backup envelope metadata.');
  }

  const computedSha = crypto
    .createHash('sha256')
    .update(String(envelope.ciphertextBase64 || ''), 'utf8')
    .digest('hex');
  const checksumMatch =
    computedSha === envelope.checksumSha256 &&
    (!expectedChecksumSha256 || expectedChecksumSha256 === computedSha);

  const keyRegistered = knownKeys.some((k) => k.keyVersion === envelope.keyVersion);
  if (!keyRegistered) {
    throw new Error(`Encryption key version ${envelope.keyVersion} is not in active/retired key ring.`);
  }

  if (!checksumMatch) {
    throw new Error('Backup integrity verification failed: SHA-256 checksum mismatch.');
  }

  const providedSigStr = typeof envelope.signatureHmac === 'string' ? envelope.signatureHmac.trim() : '';
  const providedSigBuf = /^[a-f0-9]+$/i.test(providedSigStr)
    ? Buffer.from(providedSigStr, 'hex')
    : Buffer.alloc(0);

  const candidateMaterials = getCandidateBackupMasterMaterials(envelope.keyVersion);
  let matchedKeys: { encKey: Buffer; hmacKey: Buffer } | null = null;
  for (const material of candidateMaterials) {
    const keys = getKeysForVersionAndMaterial(envelope.keyVersion, material);
    const expectedSig = crypto
      .createHmac('sha256', keys.hmacKey)
      .update(
        `${envelope.keyVersion}:${envelope.ivHex}:${envelope.authTagHex}:${envelope.checksumSha256}`
      )
      .digest('hex');
    const expectedSigBuf = Buffer.from(expectedSig, 'hex');
    if (
      providedSigBuf.length === expectedSigBuf.length &&
      crypto.timingSafeEqual(expectedSigBuf, providedSigBuf)
    ) {
      matchedKeys = keys;
      break;
    }
  }

  const signatureMatch = Boolean(matchedKeys);
  if (!matchedKeys) {
    throw new Error('Backup signature verification failed: HMAC-SHA256 mismatch.');
  }

  const ivBuf = Buffer.from(envelope.ivHex, 'hex');
  const authTagBuf = Buffer.from(envelope.authTagHex, 'hex');
  if (ivBuf.length !== 12 || authTagBuf.length !== 16) {
    throw new Error('Backup decryption failed: invalid AES-GCM IV or authentication tag length.');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', matchedKeys.encKey, ivBuf);
  decipher.setAuthTag(authTagBuf);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextBase64, 'base64')),
    decipher.final(),
  ]);

  return {
    checksumMatch,
    signatureMatch,
    decryptionOk: true,
    envelope,
    plaintextJson: decrypted.toString('utf8'),
  };
}

/**
 * Privacy-conscious device parser (uses User-Agent & client device label without invasive canvas/audio fingerprinting).
 */
export function parsePrivacyDeviceMetadata(
  userAgent?: string,
  clientDeviceLabel?: string
): {
  deviceId: string;
  deviceName: string;
  browserInfo: string;
  osInfo: string;
} {
  const ua = String(userAgent || 'Unknown Client').slice(0, 220);

  let browserInfo = 'Generic Client';
  if (/Edg\//i.test(ua)) browserInfo = 'Microsoft Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browserInfo = 'Google Chrome';
  else if (/Firefox\//i.test(ua)) browserInfo = 'Mozilla Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browserInfo = 'Apple Safari';
  else if (/node|undici|curl|axios|tsx/i.test(ua)) browserInfo = 'API Client';

  let osInfo = 'Unknown OS';
  if (/Windows NT/i.test(ua)) osInfo = 'Windows';
  else if (/Android/i.test(ua)) osInfo = 'Android';
  else if (/iPhone|iPad|iOS/i.test(ua)) osInfo = 'iOS';
  else if (/Mac OS X/i.test(ua)) osInfo = 'macOS';
  else if (/Linux/i.test(ua)) osInfo = 'Linux';

  const cleanLabel = String(clientDeviceLabel || '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, 64);
  const deviceName = cleanLabel || `${browserInfo} on ${osInfo}`;
  const deviceId = `DEV-${crypto
    .createHash('sha256')
    .update(`${osInfo}|${browserInfo}|${cleanLabel || ua.slice(0, 80)}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase()}`;

  return { deviceId, deviceName, browserInfo, osInfo };
}

/**
 * Generates a unique, non-colliding server-issued device identifier (`DEV-XXXXXXXXXXXX`).
 */
export function generateRandomDeviceId(): string {
  return `DEV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

/**
 * Signs a device identifier with HMAC-SHA256 for storage inside an HttpOnly cookie
 * (`dev1.<deviceId>.<32-hex-sig>`), preventing caller-header spoofing and UA collisions.
 */
export function signDeviceBindingToken(deviceId: string): string {
  const cleanId = deviceId.trim().toUpperCase();
  const sig = crypto
    .createHmac('sha256', getServerSecret())
    .update(`device-bind:v1:${cleanId}`)
    .digest('hex')
    .slice(0, 32);
  return `dev1.${cleanId}.${sig}`;
}

/**
 * Verifies a signed `mun_device_id` cookie token across active and retiring secrets.
 * Returns null for missing, malformed, or tampered values.
 */
export function verifyDeviceBindingToken(rawToken?: string): string | null {
  const trimmed = String(rawToken || '').trim();
  const match = /^dev1\.(DEV-[0-9A-F]{12})\.([0-9a-f]{32})$/.exec(trimmed);
  if (!match) return null;
  const [, deviceId, providedSig] = match;
  const secrets = [getServerSecret(), ...getPreviousServerSecrets()];
  for (const secret of secrets) {
    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(`device-bind:v1:${deviceId}`)
      .digest('hex')
      .slice(0, 32);
    if (verifyTimingSafeHex(expectedSig, providedSig)) {
      return deviceId;
    }
  }
  return null;
}

/**
 * Resolves device metadata, preferring a cryptographically verified server-issued
 * `mun_device_id` cookie over caller-supplied headers so identical OS/browser machines
 * never collide and routine browser version updates do not break approved devices.
 */
export function resolveBoundDeviceMetadata(
  userAgent?: string,
  clientDeviceLabel?: string,
  signedCookieToken?: string
): {
  deviceId: string;
  deviceName: string;
  browserInfo: string;
  osInfo: string;
  fromSignedCookie: boolean;
} {
  const parsed = parsePrivacyDeviceMetadata(userAgent, clientDeviceLabel);
  const verifiedId = verifyDeviceBindingToken(signedCookieToken);
  if (verifiedId) {
    return {
      ...parsed,
      deviceId: verifiedId,
      fromSignedCookie: true,
    };
  }
  return {
    ...parsed,
    fromSignedCookie: false,
  };
}
