import { waitForFirebaseAuthReady } from './firebase';
import { resolveCanonicalCoreProfile } from './cloudSync';
import { clearActiveCloudUserContext } from './firestoreAccess';
import { RoleName, UserProfile } from '../modules/types';

export const CORE_ADMIN_EMAIL = 'sarminakhatun482@gmail.com';
export const CORE_MANAGER_EMAIL = 'mamunreja482@gmail.com';

export const CLIENT_USER_DIRECTORY_KEY = 'mun_client_user_directory_v1';
export const CLIENT_STEP1_CHALLENGE_KEY = 'mun_step1_otp_challenge_v1';
export const CLIENT_STEP2_CHALLENGE_KEY = 'mun_step2_totp_challenge_v1';
export const CLIENT_VERIFIED_SESSION_KEY = 'mun_client_verified_session_v1';

const FAST2SMS_DEFAULT_SENDER_ID = 'MUNCMP';

export class ClientAuthError extends Error {
  public readonly code: string;
  public readonly status?: number;

  constructor(message: string, code = 'client_auth_error', status?: number) {
    super(message);
    this.name = 'ClientAuthError';
    this.code = code;
    this.status = status;
  }
}

export interface ClientDirectoryEntry {
  userId: string;
  uid: string;
  email: string;
  fullName: string;
  role: RoleName;
  maskedMobile?: string;
  updatedAt: string;
}

export interface ClientOtpChallengeState {
  challengeId: string;
  uid: string;
  userId: string;
  email: string;
  fullName: string;
  role: RoleName;
  branch: string;
  designation?: string;
  mobile: string;
  maskedMobile: string;
  rememberMe: boolean;
  mustChangePassword: boolean;
  isFirstLogin: boolean;
  passwordChanged: boolean;
  salt: string;
  otpHash: string;
  attempts: number;
  maxAttempts: number;
  verified: boolean;
  deliveryStatus: 'DELIVERED' | 'CORS_FALLBACK' | 'FALLBACK';
  deliveryDetail: string;
  createdAtMs: number;
  expiresAtMs: number;
  resendAvailableAtMs: number;
}

export interface ClientStep2ChallengeState {
  challengeId: string;
  uid: string;
  userId: string;
  email: string;
  fullName: string;
  role: RoleName;
  branch: string;
  designation?: string;
  mobile: string;
  maskedMobile: string;
  rememberMe: boolean;
  mustChangePassword: boolean;
  isFirstLogin: boolean;
  passwordChanged: boolean;
  requiresSetup: boolean;
  pendingSecret?: string;
  attempts: number;
  maxAttempts: number;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface ClientTotpStorageRecord {
  uid: string;
  totpEnabled: boolean;
  totpSecret: string;
  totpEnrolledAt?: string;
  lastTotpStepUsed?: number;
  recoveryCodeHashes: string[];
  updatedAt: string;
}

export interface ClientVerifiedSessionSnapshot {
  uid: string;
  user: UserProfile;
  permissions: Record<string, boolean>;
  expiresAt: string;
  rememberMe: boolean;
  verifiedAt: string;
}

export interface Fast2SmsClientDispatchResult {
  deliveredViaSms: boolean;
  deliveryStatus: 'DELIVERED' | 'CORS_FALLBACK' | 'FALLBACK';
  senderId: string;
  detail: string;
  fallbackNotice?: string;
  sandboxOtpPreview?: string;
}

export interface SendStep1ClientOtpResult {
  challengeId: string;
  userId: string;
  userEmail: string;
  maskedMobile: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  deliveredViaSms: boolean;
  deliveryStatus: 'DELIVERED' | 'CORS_FALLBACK' | 'FALLBACK';
  deliveryDetail: string;
  fallbackNotice?: string;
  sandboxOtpPreview?: string;
}

export interface VerifyStep1ClientOtpResult {
  challengeId: string;
  nextStep: 'TOTP';
  requiresSetup: boolean;
  totpEnabled: boolean;
  accountLabel: string;
  issuer?: string;
  otpauthUri?: string;
  qrCodeDataUrl?: string;
  manualSecret?: string;
}

export interface VerifyStep2ClientTotpResult {
  user: UserProfile;
  permissions: Record<string, boolean>;
  csrfToken?: string;
  accessToken?: string;
  recoveryCodes?: string[];
  session: {
    expiresAt: string;
    rememberMe: boolean;
  };
}

function getSafeStorage(kind: 'local' | 'session'): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

const memoryStorageFallback = new Map<string, string>();

function readStorageItem(kind: 'local' | 'session', key: string): string | null {
  const storage = getSafeStorage(kind);
  if (storage) {
    try {
      return storage.getItem(key);
    } catch {
      return memoryStorageFallback.get(`${kind}:${key}`) ?? null;
    }
  }
  return memoryStorageFallback.get(`${kind}:${key}`) ?? null;
}

function writeStorageItem(kind: 'local' | 'session', key: string, value: string): void {
  const storage = getSafeStorage(kind);
  if (storage) {
    try {
      storage.setItem(key, value);
      return;
    } catch {
      // Fall back to in-memory storage if browser restricts web storage
    }
  }
  memoryStorageFallback.set(`${kind}:${key}`, value);
}

function removeStorageItem(kind: 'local' | 'session', key: string): void {
  const storage = getSafeStorage(kind);
  if (storage) {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore removal error
    }
  }
  memoryStorageFallback.delete(`${kind}:${key}`);
}

export function normalizeUserIdKey(raw: string): string {
  const upper = raw.trim().toUpperCase();
  return upper === 'MC262711001' ? 'MC2627110001' : upper;
}

export function isEmailIdentifier(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim());
}

export function maskMobileNumber(mobile?: string | null): string {
  const clean = typeof mobile === 'string' ? mobile.trim() : '';
  if (!clean) return 'Registered Email Session';
  return clean.replace(/.(?=.{4})/g, '*');
}

export function extractIndianMobileDigits(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10) return null;
  const ten = digits.slice(-10);
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

export function readClientUserDirectory(): Record<string, ClientDirectoryEntry> {
  try {
    const raw = readStorageItem('local', CLIENT_USER_DIRECTORY_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, ClientDirectoryEntry>)
      : {};
  } catch {
    return {};
  }
}

export function cacheClientUserDirectoryEntry(entry: ClientDirectoryEntry): void {
  if (!entry.userId || !entry.email) return;
  const current = readClientUserDirectory();
  const key = normalizeUserIdKey(entry.userId);
  current[key] = {
    ...entry,
    userId: key,
    email: entry.email.trim().toLowerCase(),
    updatedAt: entry.updatedAt || new Date().toISOString(),
  };
  writeStorageItem('local', CLIENT_USER_DIRECTORY_KEY, JSON.stringify(current));
}

export function resolveIdentifierToEmail(identifier: string): {
  email: string;
  identifierType: 'email' | 'userId';
} {
  const clean = identifier.trim();
  if (!clean) {
    throw new ClientAuthError('Enter your assigned User ID or registered email.', 'missing_identifier', 422);
  }
  if (isEmailIdentifier(clean)) {
    return { email: clean.toLowerCase(), identifierType: 'email' };
  }
  const normalizedId = normalizeUserIdKey(clean);
  const directory = readClientUserDirectory();
  const matched = directory[normalizedId];
  if (matched?.email && isEmailIdentifier(matched.email)) {
    return { email: matched.email.toLowerCase(), identifierType: 'userId' };
  }
  const canonical = resolveCanonicalCoreProfile(null, null, normalizedId);
  if (canonical?.email && isEmailIdentifier(canonical.email)) {
    return { email: canonical.email.toLowerCase(), identifierType: 'userId' };
  }
  throw new ClientAuthError(
    `User ID "${clean}" is not cached on this browser yet. For first-time sign-in on this browser, enter your Registered Email Address directly (e.g. your Firebase account email); after signing in once, "${normalizedId}" will work automatically.`,
    'user_id_email_required',
    422
  );
}

export function getCryptoRandomBytes(byteLength: number): Uint8Array {
  const buf = new Uint8Array(byteLength);
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(buf);
    return buf;
  }
  throw new ClientAuthError(
    'Browser Web Crypto API is unavailable in this environment.',
    'crypto_unavailable',
    500
  );
}

export function generateRandomHex(byteLength: number): string {
  const bytes = getCryptoRandomBytes(byteLength);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateCryptoNumericOtp(digits = 6): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (!cryptoObj?.getRandomValues) {
    throw new ClientAuthError(
      'Secure random generator unavailable for OTP creation.',
      'crypto_unavailable',
      500
    );
  }
  const range = 10 ** digits;
  const maxValid = Math.floor(0x1_0000_0000 / range) * range;
  const word = new Uint32Array(1);
  while (true) {
    cryptoObj.getRandomValues(word);
    const sample = word[0]!;
    if (sample < maxValid) {
      return String(sample % range).padStart(digits, '0');
    }
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
  if (!subtle) {
    throw new ClientAuthError(
      'Web Crypto SHA-256 is required (HTTPS or localhost context).',
      'crypto_subtle_unavailable',
      500
    );
  }
  const encoded = new TextEncoder().encode(value);
  const digest = await subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isBootstrappedAdminIdentity(_uid: string, email?: string | null): boolean {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail || cleanEmail === CORE_MANAGER_EMAIL) {
    return false;
  }
  return cleanEmail === CORE_ADMIN_EMAIL;
}

export async function dispatchFast2SmsClientOtp(params: {
  mobile?: string | null;
  otp: string;
  senderId?: string;
  firebaseIdToken?: string | null;
  purpose?: 'LOGIN_OTP' | 'PORTAL_LOGIN_OTP';
  fetchImpl?: typeof fetch;
}): Promise<Fast2SmsClientDispatchResult> {
  const senderId =
    (params.senderId || FAST2SMS_DEFAULT_SENDER_ID).trim().toUpperCase() || FAST2SMS_DEFAULT_SENDER_ID;
  return {
    deliveredViaSms: false,
    deliveryStatus: 'FALLBACK',
    senderId,
    detail:
      'Client-side Fast2SMS dispatch is permanently disabled. Login OTPs are issued exclusively by the server after Password + CAPTCHA verification.',
  };
}



export async function sendStep1ClientOtp(_params: {
  identifier: string;
  password: string;
  rememberMe: boolean;
  captchaVerified: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SendStep1ClientOtpResult> {
  throw new ClientAuthError(
    'Client-side Step 1 OTP login is permanently disabled. Use server-enforced 4-layer login.',
    'legacy_client_auth_disabled',
    410
  );
}

export async function resendStep1ClientOtp(_params: {
  challengeId: string;
  fetchImpl?: typeof fetch;
}): Promise<SendStep1ClientOtpResult> {
  throw new ClientAuthError(
    'Client-side OTP resend is permanently disabled. Use /api/auth/resend-otp.',
    'legacy_client_auth_disabled',
    410
  );
}

export async function verifyStep1ClientOtp(_params: {
  challengeId: string;
  otp: string;
}): Promise<VerifyStep1ClientOtpResult> {
  throw new ClientAuthError(
    'Client-side OTP verification is permanently disabled. Use /api/auth/verify-sms-otp.',
    'legacy_client_auth_disabled',
    410
  );
}

export async function verifyStep2ClientTotp(_params: {
  challengeId: string;
  code?: string;
  recoveryCode?: string;
  syncBackendSession?: unknown;
}): Promise<VerifyStep2ClientTotpResult> {
  throw new ClientAuthError(
    'Client-side TOTP verification is permanently disabled. Use /api/auth/verify-totp.',
    'legacy_client_auth_disabled',
    410
  );
}

export async function loadVerifiedClientFirebaseSession(): Promise<ClientVerifiedSessionSnapshot | null> {
  const raw = readStorageItem('session', CLIENT_VERIFIED_SESSION_KEY);
  if (!raw) return null;
  let parsed: ClientVerifiedSessionSnapshot | null = null;
  try {
    parsed = JSON.parse(raw) as ClientVerifiedSessionSnapshot;
  } catch {
    return null;
  }
  if (!parsed?.uid || !parsed?.user || !parsed?.expiresAt) return null;
  const expiryMs = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(expiryMs) || Date.now() >= expiryMs) {
    removeStorageItem('session', CLIENT_VERIFIED_SESSION_KEY);
    return null;
  }

  try {
    const readyUser = await waitForFirebaseAuthReady();
    if (!readyUser || readyUser.isAnonymous || readyUser.uid !== parsed.uid) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearClientAuthSessionStorage(): void {
  removeStorageItem('session', CLIENT_STEP1_CHALLENGE_KEY);
  removeStorageItem('session', CLIENT_STEP2_CHALLENGE_KEY);
  removeStorageItem('session', CLIENT_VERIFIED_SESSION_KEY);
  clearActiveCloudUserContext();
}
