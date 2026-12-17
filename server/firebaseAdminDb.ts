import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { App, ServiceAccount } from 'firebase-admin/app';
import type { Firestore } from 'firebase-admin/firestore';
import type { Storage } from 'firebase-admin/storage';
import type {
  AppointmentRecord,
  AppointmentSettings,
  ErpCustomer,
  ErpNotificationDispatch,
} from './erpTypes.js';
import type { BranchItem } from './phase03Types.js';
import type {
  CampaignRateAuditRecord,
  ReferralEarningRecord,
  RewardCampaignSettings,
  RewardLedgerEntry,
  ScratchCardRecord,
} from '../shared/rewardsTypes.js';
import type { AnnapurnaCaseRecord } from '../shared/annapurnaTypes.js';
import {
  applyPermanentOtpConsentLockToCustomer,
  isCustomerOtpConsentLocked,
} from './erpStore.js';
import { AuthChallenge, OtpChallenge, SecurityLogRecord, ServerSession, ServerUser } from './types.js';
import { redactSensitiveErrorText } from './captchaCrypto.js';
import {
  isSeededDefaultPasswordHash,
  SINGLE_DESIGNATED_ADMIN_UID,
  SINGLE_DESIGNATED_MANAGER_UID,
} from './seededAuthConstants.js';
import {
  getRuntimeEnvironment,
  isEphemeralDevAuthAllowed,
  isLocalDevEnv,
  isPreviewEnv,
} from './runtimeEnv.js';
import {
  ALLOWED_STORAGE_ROOTS,
  buildPrivateStorageFileUrl,
  isSafeCustomerPhotoUrl,
  isSafeStorageRelativePath,
  TARGET_FIREBASE_STORAGE_BUCKET,
} from '../shared/photoPolicy.js';

export { TARGET_FIREBASE_STORAGE_BUCKET };
export const PRODUCTION_FIREBASE_PROJECT_ID = 'appmuncomputerorg';
export let ENABLE_FIREBASE_STORAGE = false;

type FirebaseAppModule = typeof import('firebase-admin/app');
type FirebaseFirestoreModule = typeof import('firebase-admin/firestore');
type FirebaseStorageModule = typeof import('firebase-admin/storage');
type GoogleAuthLibraryModule = typeof import('google-auth-library');

export const SINGLE_DESIGNATED_ADMIN_EMAIL = 'sarminakhatun482@gmail.com';
export const SINGLE_DESIGNATED_ADMIN_NAME = 'SARMINA KHATUN';
export const SINGLE_DESIGNATED_ADMIN_MOBILE = '+919735407045';
export const SINGLE_DESIGNATED_MANAGER_EMAIL = 'mamunreja482@gmail.com';
export const SINGLE_DESIGNATED_MANAGER_NAME = 'MAMUN REJA';
export const SINGLE_DESIGNATED_MANAGER_MOBILE = '+918101352105';
export const SINGLE_DESIGNATED_ADDRESS =
  'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406';

export class FirestorePersistenceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 503, code = 'FIRESTORE_PERSISTENCE_ERROR') {
    super(message);
    this.name = 'FirestorePersistenceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface FirebaseStorageFileLike {
  name: string;
  save(
    data: Buffer | Uint8Array | string,
    options?: {
      contentType?: string;
      resumable?: boolean;
      metadata?: Record<string, unknown>;
    }
  ): Promise<void>;
  download(): Promise<[Buffer]>;
  exists(): Promise<[boolean]>;
  getMetadata(): Promise<[Record<string, unknown>]>;
  delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>;
}

export interface FirebaseStorageBucketLike {
  name: string;
  exists(): Promise<[boolean]>;
  file(objectPath: string): FirebaseStorageFileLike;
  getFiles?(options?: {
    prefix?: string;
    autoPaginate?: boolean;
  }): Promise<[Array<{ name: string; metadata?: Record<string, unknown> }>]>;
}

export interface FirebaseStorageTestAdapter {
  bucket(name?: string): FirebaseStorageBucketLike;
}

const globalStoreRef = globalThis as typeof globalThis & {
  __munFirestoreTestAdapter?: Firestore | null;
  __munStorageTestAdapter?: FirebaseStorageTestAdapter | null;
};

let testStorageAdapter: FirebaseStorageTestAdapter | null =
  globalStoreRef.__munStorageTestAdapter ?? null;
let lastStorageVerifyCache: {
  bucketName: string;
  verified: boolean;
  error: string | null;
  checkedAt: number;
} | null = null;

export function setFirestoreTestAdapter(adapter: Firestore | null): void {
  globalStoreRef.__munFirestoreTestAdapter = adapter;
}

export function getFirestoreTestAdapter(): Firestore | null {
  return globalStoreRef.__munFirestoreTestAdapter ?? null;
}

export function setStorageTestAdapter(adapter: FirebaseStorageTestAdapter | null): void {
  testStorageAdapter = adapter;
  globalStoreRef.__munStorageTestAdapter = adapter;
  lastStorageVerifyCache = null;
  ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(adapter || storageInstance);
}

export function getStorageTestAdapter(): FirebaseStorageTestAdapter | null {
  return globalStoreRef.__munStorageTestAdapter ?? testStorageAdapter;
}

export function resetFirebaseStorageHealthCache(): void {
  lastStorageVerifyCache = null;
}

export function isBackendStoragePolicyEnabled(): boolean {
  const raw = (process.env.ENABLE_FIREBASE_STORAGE || '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off') {
    return false;
  }
  return true;
}

export function isTestRuntimeWithoutEmulator(): boolean {
  if (getFirestoreTestAdapter()) {
    return false;
  }
  return (
    getRuntimeEnvironment() === 'test' &&
    !process.env.FIRESTORE_EMULATOR_HOST
  );
}

export function isAuthoritativeFirestoreRequired(): boolean {
  if (getFirestoreTestAdapter() || process.env.FIRESTORE_EMULATOR_HOST) {
    return true;
  }
  return !isEphemeralDevAuthAllowed();
}

export function isAuthoritativeAuthPersistenceAvailable(): boolean {
  if (getFirestoreTestAdapter()) {
    return true;
  }
  const init = ensureFirebaseAdminInitialized();
  return Boolean(init.enabled && init.firestore);
}

export function buildAuthoritativeAuthPersistenceError(
  context = 'authentication'
): FirestorePersistenceError {
  const runtimeEnv = getRuntimeEnvironment();
  const safeReason = lastInitError ? ` (${redactSensitiveErrorText(lastInitError)})` : '';
  return new FirestorePersistenceError(
    `Authoritative Firestore persistence is unavailable for ${context} in "${runtimeEnv}" environment${safeReason}. Authentication fails closed without ephemeral starter accounts.`,
    503,
    'AUTH_PERSISTENCE_UNAVAILABLE'
  );
}

export function assertAuthoritativeAuthPersistence(context = 'authentication'): void {
  if (!isAuthoritativeFirestoreRequired()) {
    return;
  }
  if (!isAuthoritativeAuthPersistenceAvailable()) {
    throw buildAuthoritativeAuthPersistenceError(context);
  }
}

export async function assertAuthoritativeAuthPersistenceAsync(
  context = 'authentication'
): Promise<void> {
  if (!isAuthoritativeFirestoreRequired()) {
    return;
  }
  if (!getFirestoreTestAdapter()) {
    await preloadFirebaseAdminModules();
  }
  if (!isAuthoritativeAuthPersistenceAvailable()) {
    throw buildAuthoritativeAuthPersistenceError(context);
  }
}

export function resetFirebaseAdminInitStateForTests(): void {
  if (getRuntimeEnvironment() !== 'test' && !process.env.NODE_TEST_CONTEXT) {
    return;
  }
  initialized = false;
  initAttempted = false;
  adminAppInstance = null;
  firestoreInstance = null;
  storageInstance = null;
  resolvedAuthMode = 'unconfigured';
  resolvedProjectId = '';
  resolvedDbId = '(default)';
  resolvedStorageBucket = '';
  lastInitError = null;
  resolvedPreferRest = false;
  cachedServiceAccount = null;
  preloadPromise = null;
}

const preloadedRuntimeModules: {
  app?: FirebaseAppModule;
  firestore?: FirebaseFirestoreModule;
  storage?: FirebaseStorageModule;
  googleAuth?: GoogleAuthLibraryModule;
} = {};

let preloadPromise: Promise<void> | null = null;
let firebaseJwks: ReturnType<typeof import('jose').createRemoteJWKSet> | null = null;

export async function preloadFirebaseAdminModules(): Promise<void> {
  if (preloadPromise) return preloadPromise;
  preloadPromise = (async () => {
    const loaders: Array<Promise<void>> = [
      import('firebase-admin/app')
        .then((mod) => {
          preloadedRuntimeModules.app = mod;
        })
        .catch(() => {}),
      import('firebase-admin/firestore')
        .then((mod) => {
          preloadedRuntimeModules.firestore = mod;
        })
        .catch(() => {}),
      import('firebase-admin/storage')
        .then((mod) => {
          preloadedRuntimeModules.storage = mod;
        })
        .catch(() => {}),
      import('google-auth-library')
        .then((mod) => {
          preloadedRuntimeModules.googleAuth = mod;
        })
        .catch(() => {}),
    ];
    await Promise.allSettled(loaders);
    if (!initialized && preloadedRuntimeModules.app && preloadedRuntimeModules.firestore) {
      initAttempted = false;
    }
  })();
  return preloadPromise;
}

function getRuntimeRequire(): NodeRequire {
  if (typeof require === 'function') {
    return require;
  }
  return createRequire(path.resolve(process.cwd(), 'package.json'));
}

function loadRuntimeModule<T>(specifier: string): T {
  if (specifier === 'firebase-admin/app' && preloadedRuntimeModules.app) {
    return preloadedRuntimeModules.app as unknown as T;
  }
  if (specifier === 'firebase-admin/firestore' && preloadedRuntimeModules.firestore) {
    return preloadedRuntimeModules.firestore as unknown as T;
  }
  if (specifier === 'firebase-admin/storage' && preloadedRuntimeModules.storage) {
    return preloadedRuntimeModules.storage as unknown as T;
  }
  if (specifier === 'google-auth-library' && preloadedRuntimeModules.googleAuth) {
    return preloadedRuntimeModules.googleAuth as unknown as T;
  }
  return getRuntimeRequire()(specifier) as T;
}

export interface ResolvedFirebaseAdminConfig {
  projectId: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  authMode: 'service_account_json' | 'service_account_env' | 'application_default' | 'unconfigured';
  initialized: boolean;
  error: string | null;
}

interface AppletConfigShape {
  projectId?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

function readAppletConfigFile(): AppletConfigShape {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as AppletConfigShape;
    }
  } catch {
    // Ignore parse error; fallback to env vars
  }
  return {};
}

function readValidAppletConfig(): AppletConfigShape {
  const parsed = readAppletConfigFile();
  const pid = (parsed.projectId || '').trim();
  if (!pid || pid === 'remixed-project-id' || pid.includes('placeholder')) {
    return {};
  }
  const dbId = (parsed.firestoreDatabaseId || '').trim();
  return {
    projectId: pid,
    firestoreDatabaseId:
      dbId && dbId !== 'remixed-firestore-database-id' && dbId !== '(default)' ? dbId : undefined,
    storageBucket: (parsed.storageBucket || '').replace(/^gs:\/\//i, '').trim() || undefined,
  };
}

function resolveDefaultProjectId(): string {
  const appletCfg = readValidAppletConfig();
  return (
    (process.env.FIREBASE_PROJECT_ID || '').trim() ||
    (process.env.VITE_FIREBASE_PROJECT_ID || '').trim() ||
    appletCfg.projectId ||
    (process.env.GOOGLE_CLOUD_PROJECT || '').trim() ||
    (process.env.GCP_PROJECT || '').trim() ||
    'appmuncomputerorg'
  );
}

function resolveFirestoreDatabaseId(serviceProjectId?: string): string | undefined {
  const envDb = (process.env.FIREBASE_DATABASE_ID || process.env.VITE_FIREBASE_DATABASE_ID || '').trim();
  if (envDb) {
    return envDb === '(default)' ? undefined : envDb;
  }
  const parsed = readValidAppletConfig();
  const pid = (serviceProjectId || resolveDefaultProjectId()).trim();
  if (parsed.projectId && pid === parsed.projectId && parsed.firestoreDatabaseId) {
    return parsed.firestoreDatabaseId;
  }
  return undefined;
}

function resolveDefaultStorageBucket(serviceProjectId?: string): string {
  const envBucket = (
    process.env.FIREBASE_STORAGE_BUCKET ||
    process.env.VITE_FIREBASE_STORAGE_BUCKET ||
    ''
  )
    .replace(/^gs:\/\//i, '')
    .trim();
  if (envBucket) return envBucket;
  const parsed = readValidAppletConfig();
  const pid = (serviceProjectId || resolveDefaultProjectId()).trim();
  if (pid === 'appmuncomputerorg') {
    return TARGET_FIREBASE_STORAGE_BUCKET;
  }
  if (parsed.projectId && pid === parsed.projectId && parsed.storageBucket) {
    return parsed.storageBucket;
  }
  return pid ? `${pid}.firebasestorage.app` : TARGET_FIREBASE_STORAGE_BUCKET;
}

let initialized = false;
let initAttempted = false;
let adminAppInstance: App | null = null;
let firestoreInstance: Firestore | null = null;
let storageInstance: Storage | null = null;
let resolvedAuthMode: ResolvedFirebaseAdminConfig['authMode'] = 'unconfigured';
let resolvedProjectId = '';
let resolvedDbId = '(default)';
let resolvedStorageBucket = '';
let lastInitError: string | null = null;
let resolvedPreferRest = false;
let cachedServiceAccount: (ServiceAccount & {
  project_id?: string;
  client_email?: string;
  private_key?: string;
}) | null = null;

function isServerlessPreferRestEnv(): boolean {
  if (process.env.FIRESTORE_EMULATOR_HOST) return false;
  const override = (process.env.FIREBASE_FIRESTORE_PREFER_REST || '').trim().toLowerCase();
  if (override === 'false' || override === '0') return false;
  if (override === 'true' || override === '1') return true;
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.K_SERVICE
  );
}

function unwrapQuotedEnv(raw?: string): string {
  let val = (raw || '').trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function normalizePrivateKey(raw?: string): string {
  let val = unwrapQuotedEnv(raw).replace(/\\\\r\\\\n/g, '\n').replace(/\\\\n/g, '\n').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').trim();
  // Repair PEM if newlines were flattened into spaces by an environment UI
  if (val.includes('-----BEGIN') && !val.includes('\n')) {
    val = val
      .replace(/(-----BEGIN [A-Z0-9 ]+-----)\s+/g, '$1\n')
      .replace(/\s+(-----END [A-Z0-9 ]+-----)/g, '\n$1');
  }
  return val;
}

function escapeLiteralNewlinesInsideJsonStrings(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString && ch === '\r') {
      continue;
    }
    if (inString && ch === '\n') {
      out += '\\n';
      continue;
    }
    out += ch;
  }
  return out;
}

function tryParseServiceAccountJsonCandidate(
  candidate: string
): (ServiceAccount & {
  project_id?: string;
  client_email?: string;
  private_key?: string;
}) | null {
  const attempts = [candidate.trim(), escapeLiteralNewlinesInsideJsonStrings(candidate.trim())];
  for (const rawAttempt of attempts) {
    if (!rawAttempt) continue;
    try {
      let parsed: unknown = JSON.parse(rawAttempt);
      if (typeof parsed === 'string') {
        parsed = JSON.parse(parsed);
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as ServiceAccount & {
          project_id?: string;
          client_email?: string;
          private_key?: string;
        };
        if (obj.private_key && typeof obj.private_key === 'string') {
          obj.private_key = normalizePrivateKey(obj.private_key);
        }
        if (obj.privateKey && typeof obj.privateKey === 'string') {
          obj.privateKey = normalizePrivateKey(obj.privateKey);
        }
        return obj;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function parseServiceAccountConfigFromEnv(): {
  serviceAccount: (ServiceAccount & {
    project_id?: string;
    client_email?: string;
    private_key?: string;
  }) | null;
  authMode: ResolvedFirebaseAdminConfig['authMode'];
  error: string | null;
} {
  const rawEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const unwrappedEnv = unwrapQuotedEnv(rawEnv);
  if (rawEnv) {
    const candidates: string[] = [];
    if (rawEnv.startsWith('{') || rawEnv.startsWith('"')) {
      candidates.push(rawEnv);
    }
    if (unwrappedEnv && unwrappedEnv !== rawEnv) {
      candidates.push(unwrappedEnv);
    }
    if (!unwrappedEnv.startsWith('{')) {
      try {
        const decoded = Buffer.from(unwrappedEnv, 'base64').toString('utf8').trim();
        if (decoded.startsWith('{')) candidates.push(decoded);
      } catch {
        // Ignore base64 decode failure
      }
    }
    for (const candidate of candidates) {
      const parsed = tryParseServiceAccountJsonCandidate(candidate);
      if (parsed) {
        const hasPid = Boolean((parsed.project_id || parsed.projectId || '').trim());
        const hasEmail = Boolean((parsed.client_email || parsed.clientEmail || '').trim());
        const hasKey = Boolean((parsed.private_key || parsed.privateKey || '').trim());
        if (!hasPid || !hasEmail || !hasKey) {
          return {
            serviceAccount: null,
            authMode: 'unconfigured',
            error:
              'FIREBASE_SERVICE_ACCOUNT_JSON is missing required service account fields (project ID, client email, or private key).',
          };
        }
        return {
          serviceAccount: parsed,
          authMode: 'service_account_json',
          error: null,
        };
      }
    }
    return {
      serviceAccount: null,
      authMode: 'unconfigured',
      error:
        'FIREBASE_SERVICE_ACCOUNT_JSON is malformed JSON; verify quotes and \\n escapes in deployment environment variables.',
    };
  }

  const projectId = unwrapQuotedEnv(process.env.FIREBASE_PROJECT_ID) || resolveDefaultProjectId();
  const clientEmail = unwrapQuotedEnv(process.env.FIREBASE_CLIENT_EMAIL);
  const privateKey = normalizePrivateKey(process.env.FIREBASE_PRIVATE_KEY);
  if (projectId && clientEmail && privateKey) {
    return {
      serviceAccount: {
        projectId,
        clientEmail,
        privateKey,
      },
      authMode: 'service_account_env',
      error: null,
    };
  }
  if (clientEmail || privateKey) {
    return {
      serviceAccount: null,
      authMode: 'unconfigured',
      error:
        'Partial Firebase Admin env credentials configured: set both FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY (or set FIREBASE_SERVICE_ACCOUNT_JSON).',
    };
  }
  return {
    serviceAccount: null,
    authMode: 'unconfigured',
    error: null,
  };
}

function parseServiceAccount(): (ServiceAccount & {
  project_id?: string;
  client_email?: string;
  private_key?: string;
}) | null {
  const result = parseServiceAccountConfigFromEnv();
  if (result.error) {
    lastInitError = result.error;
    if (/malformed JSON/i.test(result.error)) {
      console.warn('Invalid FIREBASE_SERVICE_ACCOUNT_JSON format; skipping Firebase Admin SDK.');
    }
  }
  resolvedAuthMode = result.authMode;
  return result.serviceAccount;
}

export function validateAdminTargetProjectAlignment(
  serviceAccountProjectId?: string | null,
  expectedProjectId?: string | null
): { ok: boolean; error?: string } {
  const saPid = String(serviceAccountProjectId || '').trim();
  const expPid = String(expectedProjectId || '').trim();
  if (saPid && expPid && saPid !== expPid) {
    return {
      ok: false,
      error: `Firebase Admin service account project_id (${saPid}) does not match configured target project (${expPid}). Refusing fallback connection.`,
    };
  }
  return { ok: true };
}

function shouldUseApplicationDefaultCredentials(): boolean {
  if (getRuntimeEnvironment() === 'test' && !process.env.FIRESTORE_EMULATOR_HOST) {
    return (process.env.FIREBASE_USE_ADC || '').trim().toLowerCase() === 'true';
  }
  return Boolean(
    (process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim() ||
      (process.env.FIREBASE_USE_ADC || '').trim().toLowerCase() === 'true' ||
      process.env.FIRESTORE_EMULATOR_HOST
  );
}

export function ensureFirebaseAdminInitialized(): {
  enabled: boolean;
  app: App | null;
  firestore: Firestore | null;
  storage: Storage | null;
} {
  const activeTestAdapter = getFirestoreTestAdapter();
  const activeStorageAdapter = getStorageTestAdapter();
  if (activeTestAdapter) {
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(activeStorageAdapter || storageInstance);
    return {
      enabled: true,
      app: adminAppInstance,
      firestore: activeTestAdapter,
      storage: (activeStorageAdapter as unknown as Storage) ?? storageInstance,
    };
  }
  if (initAttempted) {
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(activeStorageAdapter || storageInstance);
    return {
      enabled: initialized,
      app: adminAppInstance,
      firestore: firestoreInstance,
      storage: storageInstance,
    };
  }
  initAttempted = true;

  const serviceAccount = parseServiceAccount();
  cachedServiceAccount = serviceAccount;
  const useAdc = !serviceAccount && shouldUseApplicationDefaultCredentials();

  const saProjectId =
    (serviceAccount as { project_id?: string } | null)?.project_id ||
    serviceAccount?.projectId ||
    '';
  const expectedConfiguredProjectId =
    (process.env.FIREBASE_PROJECT_ID || '').trim() ||
    (process.env.VITE_FIREBASE_PROJECT_ID || '').trim() ||
    saProjectId ||
    readValidAppletConfig().projectId ||
    '';

  const alignmentCheck = validateAdminTargetProjectAlignment(
    saProjectId,
    expectedConfiguredProjectId
  );
  if (!alignmentCheck.ok) {
    resolvedProjectId = expectedConfiguredProjectId || saProjectId;
    resolvedStorageBucket = resolveDefaultStorageBucket(resolvedProjectId);
    resolvedDbId = resolveFirestoreDatabaseId(resolvedProjectId) || '(default)';
    lastInitError = alignmentCheck.error || 'Mismatched Firebase Admin project configuration.';
    initialized = false;
    storageInstance = null;
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(activeStorageAdapter);
    return { enabled: false, app: null, firestore: null, storage: null };
  }

  const candidateProjectId = saProjectId || resolveDefaultProjectId();

  resolvedProjectId = candidateProjectId;
  resolvedStorageBucket = resolveDefaultStorageBucket(candidateProjectId);
  const firestoreDbId = resolveFirestoreDatabaseId(candidateProjectId);
  resolvedDbId = firestoreDbId || '(default)';

  const runtimeEnv = getRuntimeEnvironment();
  const hasEmulator = Boolean((process.env.FIRESTORE_EMULATOR_HOST || '').trim());
  if (
    (runtimeEnv === 'preview' || runtimeEnv === 'local_dev') &&
    !hasEmulator &&
    candidateProjectId === PRODUCTION_FIREBASE_PROJECT_ID
  ) {
    resolvedAuthMode = 'unconfigured';
    initialized = false;
    adminAppInstance = null;
    firestoreInstance = null;
    storageInstance = null;
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(activeStorageAdapter);
    lastInitError = `Blocked connection to Production Firebase project (${PRODUCTION_FIREBASE_PROJECT_ID}) from ${runtimeEnv} environment without FIRESTORE_EMULATOR_HOST. Use an isolated staging/dev Firebase project or Firestore Emulator.`;
    return { enabled: false, app: null, firestore: null, storage: null };
  }

  if (!serviceAccount && !useAdc) {
    resolvedAuthMode = 'unconfigured';
    storageInstance = null;
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(activeStorageAdapter);
    return { enabled: false, app: null, firestore: null, storage: null };
  }

  try {
    const fbApp = loadRuntimeModule<typeof import('firebase-admin/app')>('firebase-admin/app');
    const fbFirestore = loadRuntimeModule<typeof import('firebase-admin/firestore')>('firebase-admin/firestore');
    const fbStorage = loadRuntimeModule<typeof import('firebase-admin/storage')>('firebase-admin/storage');

    const existingApps = fbApp.getApps();
    const defaultApp = existingApps.find((a) => a.name === '[DEFAULT]');
    if (defaultApp) {
      adminAppInstance = defaultApp;
    } else if (serviceAccount) {
      adminAppInstance = fbApp.initializeApp({
        credential: fbApp.cert(serviceAccount),
        ...(candidateProjectId ? { projectId: candidateProjectId } : {}),
        ...(resolvedStorageBucket ? { storageBucket: resolvedStorageBucket } : {}),
      });
    } else {
      resolvedAuthMode = 'application_default';
      adminAppInstance = fbApp.initializeApp({
        credential: fbApp.applicationDefault(),
        ...(candidateProjectId ? { projectId: candidateProjectId } : {}),
        ...(resolvedStorageBucket ? { storageBucket: resolvedStorageBucket } : {}),
      });
    }

    firestoreInstance = firestoreDbId
      ? fbFirestore.getFirestore(adminAppInstance, firestoreDbId)
      : fbFirestore.getFirestore(adminAppInstance);
    if (isServerlessPreferRestEnv() && firestoreInstance && typeof firestoreInstance.settings === 'function') {
      try {
        firestoreInstance.settings({ preferRest: true });
        resolvedPreferRest = true;
      } catch {
        // Ignore if Firestore settings were already frozen on an existing default instance
      }
    }
    if (isBackendStoragePolicyEnabled() && resolvedStorageBucket) {
      storageInstance = fbStorage.getStorage(adminAppInstance);
    } else {
      storageInstance = null;
    }
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(testStorageAdapter || storageInstance);
    initialized = true;
    lastInitError = null;
  } catch (err) {
    lastInitError = redactSensitiveErrorText(err);
    console.warn('Firebase Admin initialization warning:', lastInitError);
    initialized = false;
    storageInstance = null;
    ENABLE_FIREBASE_STORAGE = isBackendStoragePolicyEnabled() && Boolean(testStorageAdapter);
  }

  return {
    enabled: initialized,
    app: adminAppInstance,
    firestore: firestoreInstance,
    storage: storageInstance,
  };
}

export function formatAdminFirestoreError(area: string, err: unknown): FirestorePersistenceError {
  if (err instanceof FirestorePersistenceError) {
    return err;
  }
  const msg = redactSensitiveErrorText(err);
  const numericCode =
    err && typeof err === 'object' && 'code' in err ? Number((err as { code?: unknown }).code) : NaN;
  const serviceDisabled = /SERVICE_DISABLED|has not been used in project|firestore\.googleapis\.com/i.test(msg);
  const permDenied =
    /PERMISSION_DENIED|Missing or insufficient permissions/i.test(msg) || numericCode === 7;
  const notFound =
    /5 NOT_FOUND|NOT_FOUND|database .* does not exist/i.test(msg) || numericCode === 5;
  const unauth =
    /UNAUTHENTICATED|invalid_grant|16 UNAUTHENTICATED/i.test(msg) || numericCode === 16;
  const revConflict = /REVISION_CONFLICT|409|Aborted|ALREADY_EXISTS/i.test(msg);

  const friendly = serviceDisabled
    ? `Cloud Firestore API (firestore.googleapis.com) is not enabled or database is not created in project ${resolvedProjectId || 'appmuncomputerorg'}.`
    : notFound
      ? `Cloud Firestore database "${resolvedDbId || '(default)'}" was not found in project ${resolvedProjectId || 'appmuncomputerorg'}. Verify FIREBASE_DATABASE_ID.`
      : permDenied
        ? `Firebase Admin SDK lacks Cloud Datastore User (roles/datastore.user) permission on Firestore (${area}).`
        : unauth
          ? `Firebase Admin credentials failed authentication (${area}): verify service account key validity.`
          : revConflict
            ? `Concurrency conflict on ${area}: ${msg}`
            : `Cloud Firestore ${area} failed: ${msg}`;

  lastInitError = friendly;
  return new FirestorePersistenceError(
    friendly,
    revConflict ? 409 : 503,
    serviceDisabled
      ? 'FIRESTORE_API_DISABLED'
      : notFound
        ? 'FIRESTORE_DB_NOT_FOUND'
        : permDenied
          ? 'FIRESTORE_PERMISSION_DENIED'
          : unauth
            ? 'FIREBASE_UNAUTHENTICATED'
            : revConflict
              ? 'REVISION_CONFLICT'
              : 'FIRESTORE_WRITE_FAILED'
  );
}

export function logSafeFirestoreSyncError(context: string, err: unknown): void {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  if (code === 'FIRESTORE_UNCONFIGURED' && !isFirebaseAdminActive()) {
    return;
  }
  const safeMsg = redactSensitiveErrorText(err);
  console.warn(`[Firestore Sync Error][${context}]`, safeMsg);
}

export function trackFirestoreSync(context: string, promise: Promise<unknown>): void {
  void promise.catch((err) => {
    logSafeFirestoreSyncError(context, err);
  });
}

const FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS = 45000;
const MAX_WRITE_RETRIES = 2;

export async function assertRequiredAdminFirestoreWrite(
  context: string,
  writeFn: () => Promise<unknown>,
  opts?: { timeoutMs?: number; maxRetries?: number }
): Promise<void> {
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError(context);
    }
    return;
  }
  const effectiveTimeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS;
  const effectiveMaxRetries =
    typeof opts?.maxRetries === 'number' && Number.isFinite(opts.maxRetries) && opts.maxRetries >= 0
      ? Math.floor(opts.maxRetries)
      : MAX_WRITE_RETRIES;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        writeFn(),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            reject(
              new FirestorePersistenceError(
                `Cloud Firestore ${context} timed out after ${effectiveTimeoutMs}ms.`,
                504,
                'FIRESTORE_TIMEOUT'
              )
            );
          }, effectiveTimeoutMs);
        }),
      ]);
      return;
    } catch (err) {
      lastErr = err;
      const isTimeout =
        (err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TIMEOUT') ||
        /\btimed out\b|\bDEADLINE_EXCEEDED\b/i.test(err instanceof Error ? err.message : String(err));
      if (isTimeout && attempt < effectiveMaxRetries) {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        console.warn(
          `[Firestore Write Timeout & Retry][${context}] Attempt ${attempt + 1} timed out. Retrying in ${(attempt + 1) * 1500}ms...`
        );
        await new Promise((res) => setTimeout(res, (attempt + 1) * 1500));
        continue;
      }
      if (
        err &&
        typeof err === 'object' &&
        !(err instanceof FirestorePersistenceError) &&
        typeof (err as { statusCode?: unknown }).statusCode === 'number' &&
        Number((err as { statusCode: number }).statusCode) >= 400 &&
        Number((err as { statusCode: number }).statusCode) < 500
      ) {
        throw err;
      }
      logSafeFirestoreSyncError(context, err);
      if (err instanceof FirestorePersistenceError) throw err;
      throw formatAdminFirestoreError(context, err);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }
  if (lastErr instanceof FirestorePersistenceError) throw lastErr;
  if (
    lastErr &&
    typeof lastErr === 'object' &&
    typeof (lastErr as { statusCode?: unknown }).statusCode === 'number' &&
    Number((lastErr as { statusCode: number }).statusCode) >= 400 &&
    Number((lastErr as { statusCode: number }).statusCode) < 500
  ) {
    throw lastErr;
  }
  throw formatAdminFirestoreError(context, lastErr);
}

export async function requireAdminFirestore(area = 'operation'): Promise<Firestore> {
  const activeTestAdapter = getFirestoreTestAdapter();
  if (activeTestAdapter) {
    return activeTestAdapter;
  }
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError(area);
    }
    throw new FirestorePersistenceError(
      lastInitError ||
        `Cloud Firestore Admin SDK is not initialized (${area}). Configure Firebase Admin credentials/ADC.`,
      503,
      'FIRESTORE_UNCONFIGURED'
    );
  }
  return firestore;
}

export function isFirebaseAdminActive(): boolean {
  if (getFirestoreTestAdapter()) return true;
  return ensureFirebaseAdminInitialized().enabled;
}

export function getFirebaseAdminApp(): App | null {
  return ensureFirebaseAdminInitialized().app;
}

export function getFirebaseAdminFirestore(): Firestore | null {
  return ensureFirebaseAdminInitialized().firestore;
}

export function getFirebaseAdminStorage(): Storage | null {
  if (!isBackendStoragePolicyEnabled()) return null;
  const activeStorageAdapter = getStorageTestAdapter();
  if (activeStorageAdapter) return activeStorageAdapter as unknown as Storage;
  return ensureFirebaseAdminInitialized().storage;
}

export function isFirebaseStorageInitialized(): boolean {
  if (!isBackendStoragePolicyEnabled()) return false;
  if (getStorageTestAdapter()) return true;
  return Boolean(ensureFirebaseAdminInitialized().storage);
}

const TOKEN_VERIFIER_APP_NAME = 'mun-firebase-idtoken-verifier';

export async function verifyFirebaseIdToken(
  idToken: string
): Promise<{ uid: string; email?: string; emailVerified: boolean; authTime?: number } | null> {
  const cleanToken = typeof idToken === 'string' ? idToken.trim() : '';
  if (!cleanToken || cleanToken.split('.').length !== 3) {
    return null;
  }
  try {
    await preloadFirebaseAdminModules();
    const cfg = getResolvedFirebaseAdminConfig();
    if (
      (isPreviewEnv() || isLocalDevEnv()) &&
      !process.env.FIRESTORE_EMULATOR_HOST &&
      cfg.projectId === PRODUCTION_FIREBASE_PROJECT_ID
    ) {
      return null;
    }
    const { app } = ensureFirebaseAdminInitialized();
    if (!app && !cfg.projectId) {
      return null;
    }
    try {
      const fbApp = preloadedRuntimeModules.app ?? (await import('firebase-admin/app'));
      const fbAuth = await import('firebase-admin/auth');
      const verifierApp =
        app ??
        fbApp.getApps().find((a) => a.name === TOKEN_VERIFIER_APP_NAME) ??
        fbApp.initializeApp({ projectId: cfg.projectId }, TOKEN_VERIFIER_APP_NAME);
      const decoded = await Promise.race([
        fbAuth.getAuth(verifierApp).verifyIdToken(cleanToken),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
      if (!decoded) return null;
      return {
        uid: decoded.uid,
        email: typeof decoded.email === 'string' ? decoded.email : undefined,
        emailVerified: Boolean(decoded.email_verified),
        authTime: typeof decoded.auth_time === 'number' ? decoded.auth_time : undefined,
      };
    } catch {
      if (!cfg.projectId) return null;
      const { createRemoteJWKSet, jwtVerify } = await import('jose');
      if (!firebaseJwks) {
        firebaseJwks = createRemoteJWKSet(
          new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
        );
      }
      const { payload } = await Promise.race([
        jwtVerify(cleanToken, firebaseJwks, {
          audience: cfg.projectId,
          issuer: `https://securetoken.google.com/${cfg.projectId}`,
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Token verification timeout')), 2500)),
      ]);
      const uid = typeof payload.sub === 'string' ? payload.sub.trim() : '';
      if (!uid) return null;
      return {
        uid,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        emailVerified: Boolean(payload.email_verified),
        authTime: typeof payload.auth_time === 'number' ? payload.auth_time : undefined,
      };
    }
  } catch {
    return null;
  }
}

export interface VerifiedFirestoreUserProfile {
  uid: string;
  userId?: string;
  fullName?: string;
  role?: string;
  status?: string;
  branch?: string;
  designation?: string;
  isFirstLogin?: boolean;
  passwordChanged?: boolean;
  mustChangePassword?: boolean;
  passwordChangedAt?: string;
}

function readFirestoreRestScalar(
  field: Record<string, unknown> | undefined
): string | boolean | number | undefined {
  if (!field || typeof field !== 'object') return undefined;
  if (typeof field.stringValue === 'string') return field.stringValue;
  if (typeof field.booleanValue === 'boolean') return field.booleanValue;
  if (typeof field.integerValue === 'string' || typeof field.integerValue === 'number') {
    const n = Number(field.integerValue);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof field.timestampValue === 'string') return field.timestampValue;
  return undefined;
}

export async function fetchFirestoreUserDocWithIdToken(
  uid: string,
  idToken: string
): Promise<VerifiedFirestoreUserProfile | null> {
  if (isTestRuntimeWithoutEmulator()) {
    return null;
  }
  const cleanUid = uid.trim();
  const cleanToken = idToken.trim();
  if (!cleanUid || !cleanToken) return null;

  const cfg = getResolvedFirebaseAdminConfig();
  if (!cfg.projectId) return null;
  if (
    (isPreviewEnv() || isLocalDevEnv()) &&
    !process.env.FIRESTORE_EMULATOR_HOST &&
    cfg.projectId === PRODUCTION_FIREBASE_PROJECT_ID
  ) {
    return null;
  }

  try {
    const dbId = cfg.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      cfg.projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/users/${encodeURIComponent(cleanUid)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cleanToken}`,
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { fields?: Record<string, Record<string, unknown>> };
    const fields = json?.fields;
    if (!fields || typeof fields !== 'object') return null;

    const str = (key: string): string | undefined => {
      const v = readFirestoreRestScalar(fields[key]);
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    };
    const bool = (key: string): boolean | undefined => {
      const v = readFirestoreRestScalar(fields[key]);
      return typeof v === 'boolean' ? v : undefined;
    };

    return {
      uid: cleanUid,
      userId: str('userId'),
      fullName: str('fullName'),
      role: str('role'),
      status: str('status'),
      branch: str('branch'),
      designation: str('designation'),
      isFirstLogin: bool('isFirstLogin'),
      passwordChanged: bool('passwordChanged'),
      mustChangePassword: bool('mustChangePassword'),
      passwordChangedAt: str('passwordChangedAt'),
    };
  } catch {
    return null;
  }
}

export function getFirebaseAdminBucket(bucketName?: string): FirebaseStorageBucketLike | null {
  if (!isBackendStoragePolicyEnabled()) return null;
  if (testStorageAdapter) {
    const cleanTarget = (bucketName || TARGET_FIREBASE_STORAGE_BUCKET).replace(/^gs:\/\//i, '').trim();
    return testStorageAdapter.bucket(cleanTarget);
  }
  const init = ensureFirebaseAdminInitialized();
  if (!init.enabled || !init.storage) return null;
  const target = (bucketName || resolvedStorageBucket || TARGET_FIREBASE_STORAGE_BUCKET)
    .replace(/^gs:\/\//i, '')
    .trim();
  if (!target) return null;
  return init.storage.bucket(target) as unknown as FirebaseStorageBucketLike;
}

const STORAGE_VERIFY_CACHE_TTL_MS = 30_000;

export async function verifyFirebaseStorageBucket(
  forceRefresh = false
): Promise<{ verified: boolean; bucketName: string; error: string | null }> {
  const configuredBucket = resolvedStorageBucket || resolveDefaultStorageBucket();
  const targetBucket = configuredBucket || TARGET_FIREBASE_STORAGE_BUCKET;

  if (!isBackendStoragePolicyEnabled()) {
    return {
      verified: false,
      bucketName: targetBucket,
      error: 'Firebase Storage is disabled by server configuration (ENABLE_FIREBASE_STORAGE=false).',
    };
  }

  if (testStorageAdapter) {
    try {
      const b = testStorageAdapter.bucket(targetBucket);
      const [exists] = await b.exists();
      if (!exists) {
        return {
          verified: false,
          bucketName: b.name || targetBucket,
          error: `Firebase Storage bucket "${b.name || targetBucket}" does not exist or is unavailable.`,
        };
      }
      return {
        verified: true,
        bucketName: b.name || targetBucket,
        error: null,
      };
    } catch (err) {
      return {
        verified: false,
        bucketName: targetBucket,
        error: redactSensitiveErrorText(err) || 'Firebase Storage bucket check failed.',
      };
    }
  }

  await preloadFirebaseAdminModules();
  const init = ensureFirebaseAdminInitialized();
  if (!init.enabled || !init.storage) {
    return {
      verified: false,
      bucketName: targetBucket,
      error:
        lastInitError ||
        'Firebase Admin Storage SDK is not initialized on this runtime (missing credentials/ADC).',
    };
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    lastStorageVerifyCache &&
    lastStorageVerifyCache.bucketName === targetBucket &&
    now - lastStorageVerifyCache.checkedAt < STORAGE_VERIFY_CACHE_TTL_MS
  ) {
    return {
      verified: lastStorageVerifyCache.verified,
      bucketName: targetBucket,
      error: lastStorageVerifyCache.error,
    };
  }

  try {
    const bucket = init.storage.bucket(targetBucket);
    const [exists] = await Promise.race([
      bucket.exists(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Firebase Storage bucket probe timed out after 5000ms.')), 5000)
      ),
    ]);
    const result = {
      verified: Boolean(exists),
      bucketName: targetBucket,
      error: exists ? null : `Firebase Storage bucket "${targetBucket}" was not found.`,
      checkedAt: Date.now(),
    };
    lastStorageVerifyCache = result;
    return { verified: result.verified, bucketName: result.bucketName, error: result.error };
  } catch (err) {
    const safeErr = redactSensitiveErrorText(err) || 'Firebase Storage bucket check failed.';
    lastStorageVerifyCache = {
      bucketName: targetBucket,
      verified: false,
      error: safeErr,
      checkedAt: Date.now(),
    };
    return { verified: false, bucketName: targetBucket, error: safeErr };
  }
}

export async function requireAdminStorageBucket(
  area = 'storage operation'
): Promise<FirebaseStorageBucketLike> {
  if (!isBackendStoragePolicyEnabled()) {
    throw new FirestorePersistenceError(
      `Firebase Storage is disabled by server configuration (${area}).`,
      503,
      'STORAGE_NOT_ENABLED'
    );
  }
  if (testStorageAdapter) {
    const verification = await verifyFirebaseStorageBucket(true);
    if (!verification.verified) {
      throw new FirestorePersistenceError(
        verification.error || `Firebase Storage bucket unavailable (${area}).`,
        503,
        'STORAGE_UNAVAILABLE'
      );
    }
    return testStorageAdapter.bucket(verification.bucketName);
  }

  await preloadFirebaseAdminModules();
  const init = ensureFirebaseAdminInitialized();
  if (!init.enabled || !init.storage) {
    throw new FirestorePersistenceError(
      lastInitError ||
        `Firebase Storage is not initialized (${area}). Configure Firebase Admin credentials and bucket ${TARGET_FIREBASE_STORAGE_BUCKET}.`,
      503,
      'STORAGE_NOT_ENABLED'
    );
  }

  const verification = await verifyFirebaseStorageBucket(false);
  if (!verification.verified) {
    throw new FirestorePersistenceError(
      verification.error || `Firebase Storage bucket ${verification.bucketName} is unreachable (${area}).`,
      503,
      'STORAGE_UNAVAILABLE'
    );
  }

  return init.storage.bucket(verification.bucketName) as unknown as FirebaseStorageBucketLike;
}

export async function uploadBufferToFirebaseStorage(params: {
  storagePath: string;
  buffer: Buffer;
  contentType: string;
  originalName: string;
  uploadedByUserId: string;
  customMetadata?: Record<string, string>;
}): Promise<{
  storagePath: string;
  bucketName: string;
  contentType: string;
  fileSizeBytes: number;
  privateFileUrl: string;
}> {
  const cleanPath = String(params.storagePath || '').trim();
  if (!isSafeStorageRelativePath(cleanPath, ALLOWED_STORAGE_ROOTS)) {
    throw new FirestorePersistenceError(
      'Invalid storagePath: path traversal or disallowed storage folder detected.',
      422,
      'INVALID_STORAGE_PATH'
    );
  }
  if (!params.buffer || params.buffer.length <= 0) {
    throw new FirestorePersistenceError('Cannot upload empty file buffer.', 422, 'EMPTY_FILE_BUFFER');
  }

  const bucket = await requireAdminStorageBucket('upload');
  const file = bucket.file(cleanPath);
  const nowIso = new Date().toISOString();
  const metaMap: Record<string, string> = {
    originalName: String(params.originalName || 'file').slice(0, 140),
    uploadedBy: String(params.uploadedByUserId || 'SYSTEM').slice(0, 64),
    uploadedAt: nowIso,
    visibility: 'private',
    ...(params.customMetadata || {}),
  };

  try {
    await file.save(params.buffer, {
      contentType: params.contentType,
      resumable: false,
      metadata: {
        contentType: params.contentType,
        cacheControl: 'private, no-store',
        metadata: metaMap,
      },
    });
    const [exists] = await file.exists();
    if (!exists) {
      throw new FirestorePersistenceError(
        'Uploaded object could not be verified in Firebase Storage.',
        503,
        'STORAGE_UNAVAILABLE'
      );
    }
    return {
      storagePath: cleanPath,
      bucketName: bucket.name || TARGET_FIREBASE_STORAGE_BUCKET,
      contentType: params.contentType,
      fileSizeBytes: params.buffer.length,
      privateFileUrl: buildPrivateStorageFileUrl(cleanPath),
    };
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw new FirestorePersistenceError(
      redactSensitiveErrorText(err) || 'Firebase Storage upload failed.',
      503,
      'STORAGE_UNAVAILABLE'
    );
  }
}

export async function downloadFileFromFirebaseStorage(storagePath: string): Promise<{
  buffer: Buffer;
  contentType: string;
  sizeBytes: number;
  metadata: Record<string, unknown>;
} | null> {
  const cleanPath = String(storagePath || '').trim();
  if (!isSafeStorageRelativePath(cleanPath, ALLOWED_STORAGE_ROOTS)) {
    throw new FirestorePersistenceError(
      'Invalid storagePath: path traversal or disallowed folder detected.',
      422,
      'INVALID_STORAGE_PATH'
    );
  }
  const bucket = await requireAdminStorageBucket('download');
  const file = bucket.file(cleanPath);
  try {
    const [exists] = await file.exists();
    if (!exists) return null;
    const [[meta], [buf]] = await Promise.all([file.getMetadata(), file.download()]);
    const contentType =
      typeof meta?.contentType === 'string' && meta.contentType.trim()
        ? meta.contentType.trim()
        : 'application/octet-stream';
    const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    return {
      buffer: rawBuf,
      contentType,
      sizeBytes: rawBuf.length,
      metadata: meta || {},
    };
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw new FirestorePersistenceError(
      redactSensitiveErrorText(err) || 'Firebase Storage download failed.',
      503,
      'STORAGE_UNAVAILABLE'
    );
  }
}

export async function getFirebaseStorageFileMetadata(
  storagePath: string
): Promise<Record<string, unknown> | null> {
  const cleanPath = String(storagePath || '').trim();
  if (!isSafeStorageRelativePath(cleanPath, ALLOWED_STORAGE_ROOTS)) {
    throw new FirestorePersistenceError(
      'Invalid storagePath: path traversal or disallowed folder detected.',
      422,
      'INVALID_STORAGE_PATH'
    );
  }
  const bucket = await requireAdminStorageBucket('metadata');
  const file = bucket.file(cleanPath);
  try {
    const [exists] = await file.exists();
    if (!exists) return null;
    const [meta] = await file.getMetadata();
    return meta || {};
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw new FirestorePersistenceError(
      redactSensitiveErrorText(err) || 'Firebase Storage metadata lookup failed.',
      503,
      'STORAGE_UNAVAILABLE'
    );
  }
}

export async function deleteFileFromFirebaseStorage(storagePath: string): Promise<boolean> {
  const cleanPath = String(storagePath || '').trim();
  if (!isSafeStorageRelativePath(cleanPath, ALLOWED_STORAGE_ROOTS)) {
    throw new FirestorePersistenceError(
      'Invalid storagePath: path traversal or disallowed folder detected.',
      422,
      'INVALID_STORAGE_PATH'
    );
  }
  const bucket = await requireAdminStorageBucket('delete');
  const file = bucket.file(cleanPath);
  try {
    const [exists] = await file.exists();
    if (!exists) return false;
    await file.delete({ ignoreNotFound: true });
    return true;
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw new FirestorePersistenceError(
      redactSensitiveErrorText(err) || 'Firebase Storage delete failed.',
      503,
      'STORAGE_UNAVAILABLE'
    );
  }
}

export function getResolvedFirebaseAdminConfig(): ResolvedFirebaseAdminConfig {
  ensureFirebaseAdminInitialized();
  const fallbackPid = resolvedProjectId || resolveDefaultProjectId();
  return {
    projectId: fallbackPid,
    firestoreDatabaseId: resolvedDbId || '(default)',
    storageBucket: resolvedStorageBucket || (fallbackPid ? `${fallbackPid}.firebasestorage.app` : ''),
    authMode: resolvedAuthMode,
    initialized,
    error: lastInitError,
  };
}

export function getFirebaseAdminFailureSummary(): {
  code: string;
  hint: string;
  projectId: string;
  firestoreDatabaseId: string;
  preferRestActive: boolean;
} {
  const cfg = getResolvedFirebaseAdminConfig();
  const rawErr = (cfg.error || '').trim();
  let code = 'FIREBASE_ADMIN_READY';
  let hint = rawErr || 'Firebase Admin SDK initialized.';
  if (!cfg.initialized) {
    if (/does not match/i.test(rawErr)) {
      code = 'FIREBASE_PROJECT_MISMATCH';
    } else if (/malformed|missing required service account|Partial Firebase Admin/i.test(rawErr)) {
      code = 'FIREBASE_INVALID_CREDENTIALS';
    } else if (rawErr) {
      code = 'FIREBASE_INIT_ERROR';
    } else {
      code = 'FIREBASE_ADMIN_UNCONFIGURED';
      hint =
        'Firebase Admin credentials missing on server (set FIREBASE_SERVICE_ACCOUNT_JSON and matching FIREBASE_PROJECT_ID).';
    }
  }
  const safeHint = redactSensitiveErrorText(hint)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\/[^\s]+/g, '[path]')
    .slice(0, 160);
  return {
    code,
    hint: safeHint,
    projectId: cfg.projectId,
    firestoreDatabaseId: cfg.firestoreDatabaseId,
    preferRestActive: resolvedPreferRest,
  };
}

export async function getGoogleCloudAccessToken(
  scopes: string[] = ['https://www.googleapis.com/auth/cloud-platform']
): Promise<string> {
  await preloadFirebaseAdminModules();
  ensureFirebaseAdminInitialized();
  const { GoogleAuth } = preloadedRuntimeModules.googleAuth ?? (await import('google-auth-library'));
  const sa = cachedServiceAccount;
  const auth = sa
    ? new GoogleAuth({
        credentials: {
          client_email: (sa as { client_email?: string }).client_email || sa.clientEmail,
          private_key: (sa as { private_key?: string }).private_key || sa.privateKey,
        },
        projectId: resolvedProjectId || (sa as { project_id?: string }).project_id || sa.projectId,
        scopes,
      })
    : new GoogleAuth({
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        scopes,
      });

  const client = await auth.getClient();
  const tokenRes = await client.getAccessToken();
  const token = typeof tokenRes === 'string' ? tokenRes : tokenRes?.token;
  if (!token) {
    throw new Error('Failed to acquire Google Cloud OAuth2 access token.');
  }
  return token;
}

export async function checkFirebaseConnectionHealth(): Promise<{
  adminInitialized: boolean;
  firestoreConnected: boolean;
  storageConnected: boolean;
  projectId: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  authMode: ResolvedFirebaseAdminConfig['authMode'];
  error: string | null;
}> {
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  const cfg = getResolvedFirebaseAdminConfig();
  if (!enabled) {
    let storageConnected = false;
    if (testStorageAdapter && isBackendStoragePolicyEnabled()) {
      const v = await verifyFirebaseStorageBucket(true);
      storageConnected = v.verified;
    }
    return {
      adminInitialized: false,
      firestoreConnected: false,
      storageConnected,
      projectId: cfg.projectId,
      firestoreDatabaseId: cfg.firestoreDatabaseId,
      storageBucket: cfg.storageBucket,
      authMode: cfg.authMode,
      error:
        cfg.error ||
        'Firebase Admin SDK credentials not configured on this runtime (set FIREBASE_SERVICE_ACCOUNT_JSON or run with ADC).',
    };
  }

  let firestoreConnected = false;
  let storageConnected = false;
  let errMsg: string | null = null;

  try {
    if (firestore) {
      await Promise.race([
        firestore.collection('system_backup_config').limit(1).get(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Firestore Admin health probe timed out after 6000ms.')), 6000)
        ),
      ]);
      firestoreConnected = true;
      lastInitError = null;
    }
  } catch (err) {
    const formatted = formatAdminFirestoreError('health check', err);
    errMsg = formatted.message;
  }

  if (isBackendStoragePolicyEnabled() && (testStorageAdapter || storageInstance)) {
    const storageCheck = await verifyFirebaseStorageBucket(true);
    storageConnected = storageCheck.verified;
    if (!storageConnected && storageCheck.error && !errMsg) {
      errMsg = storageCheck.error;
    }
  }

  return {
    adminInitialized: true,
    firestoreConnected,
    storageConnected,
    projectId: cfg.projectId,
    firestoreDatabaseId: cfg.firestoreDatabaseId,
    storageBucket: cfg.storageBucket,
    authMode: cfg.authMode,
    error: errMsg,
  };
}

export function sanitizeKey(raw: string): string {
  return raw.replace(/[.#$/[\]]/g, '_');
}

export function normalizeAuthUserId(rawUserId: string): string {
  const upper = String(rawUserId || '').trim().toUpperCase();
  return upper === 'MC262711001' ? 'MC2627110001' : upper;
}

export function toFirestoreChallengeDocId(prefix: 'ac' | 'oc', rawId: string): string {
  const digest = crypto.createHash('sha256').update(String(rawId || ''), 'utf8').digest('hex').slice(0, 48);
  return `${prefix}_${digest}`;
}

export async function syncUserRecordToFirebase(
  user: ServerUser,
  opts?: { allowTotpReset?: boolean }
): Promise<void> {
  if (!isFirebaseAdminActive() && !isAuthoritativeFirestoreRequired()) return;
  const firestore = await requireAdminFirestore('auth user write');

  const normalizedUserId = normalizeAuthUserId(user.userId) || String(user.userId || '').trim();
  const safeId = sanitizeKey(normalizedUserId);
  const allowTotpReset = Boolean(opts?.allowTotpReset);
  const rawSecret = typeof user.totpSecretEncrypted === 'string' ? user.totpSecretEncrypted.trim() : '';
  const hasNonEmptySecret = rawSecret.length > 0;

  const sanitizedUserHistory = Array.isArray(user.passwordHistory)
    ? Array.from(
        new Set(user.passwordHistory.filter((h): h is string => typeof h === 'string' && h.trim().length > 0))
      ).slice(0, 10)
    : [];

  const record: Record<string, unknown> = {
    id: user.id,
    userId: normalizedUserId,
    isMasterAdmin: Boolean(user.isMasterAdmin),
    fullName: user.fullName,
    role: user.role,
    mobile: user.mobile,
    email: user.email || '',
    emailLower: (user.email || '').trim().toLowerCase(),
    address: user.address,
    designation: user.designation || '',
    departmentCode: user.departmentCode || 'DEPT-CSC',
    joiningDate: user.joiningDate || '',
    branch: user.branch,
    status: user.status,
    mobileVerified: Boolean(user.mobileVerified),
    emailVerified: Boolean(user.emailVerified),
    passwordHash: user.passwordHash,
    passwordAlgo: user.passwordAlgo || 'bcrypt-12',
    mustChangePassword: Boolean(user.mustChangePassword),
    passwordMigrationRequired: Boolean(user.passwordMigrationRequired),
    isFirstLogin:
      typeof user.isFirstLogin === 'boolean'
        ? user.isFirstLogin
        : Boolean(user.mustChangePassword || user.passwordMigrationRequired),
    passwordChanged:
      typeof user.passwordChanged === 'boolean'
        ? user.passwordChanged
        : !(user.mustChangePassword || user.passwordMigrationRequired),
    ...(sanitizedUserHistory.length > 0 ? { passwordHistory: sanitizedUserHistory } : {}),
    totpEnabled: Boolean(user.totpEnabled),
    totpSecretEncrypted: rawSecret,
    pendingTotpSecretEncrypted:
      typeof user.pendingTotpSecretEncrypted === 'string'
        ? user.pendingTotpSecretEncrypted.trim()
        : '',
    totpEnrolledAt: user.totpEnrolledAt || '',
    lastTotpStepUsed: user.lastTotpStepUsed ?? null,
    recoveryCodeHashes: user.recoveryCodeHashes ?? [],
    failedLoginAttempts: user.failedLoginAttempts,
    lockedUntil: user.lockedUntil ?? null,
    lastFailedLoginAt: user.lastFailedLoginAt ?? null,
    createdBy: user.createdBy ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    passwordChangedAt: user.passwordChangedAt,
    customPermissions: user.customPermissions || {},
    customRoleCode: user.customRoleCode || '',
    firebaseUid: user.firebaseUid || '',
  };

  const authUsersCol = firestore.collection('auth_users');
  const docRef = authUsersCol.doc(safeId);
  const existingAliasRefs: Array<{ id: string; ref: ReturnType<typeof authUsersCol.doc>; data: Partial<ServerUser> }> = [];
  const candidateAliasIds = new Set<string>();
  const upperNorm = normalizedUserId.toUpperCase();
  if (upperNorm === 'MC2627110001') {
    candidateAliasIds.add('MC262711001');
    candidateAliasIds.add(SINGLE_DESIGNATED_ADMIN_UID);
  } else if (upperNorm === 'MC2627110002') {
    candidateAliasIds.add(SINGLE_DESIGNATED_MANAGER_UID);
  }
  if (typeof user.firebaseUid === 'string' && user.firebaseUid.trim()) {
    candidateAliasIds.add(sanitizeKey(user.firebaseUid.trim()));
  }
  candidateAliasIds.delete(safeId);

  for (const aliasId of candidateAliasIds) {
    if (!aliasId) continue;
    try {
      const aliasRef = authUsersCol.doc(aliasId);
      const aliasSnap = await aliasRef.get();
      if (aliasSnap.exists) {
        existingAliasRefs.push({
          id: aliasId,
          ref: aliasRef,
          data: (aliasSnap.data() as Partial<ServerUser> | undefined) ?? {},
        });
      }
    } catch {
      // Best-effort alias probe; canonical write remains authoritative
    }
  }

  let canonicalExistingData: Partial<ServerUser> | undefined;
  const needsCanonicalRead =
    (!allowTotpReset && (!user.totpEnabled || !hasNonEmptySecret)) ||
    sanitizedUserHistory.length === 0;
  if (needsCanonicalRead) {
    let existingSnap: { exists: boolean; data: () => unknown } | null = null;
    try {
      existingSnap = await docRef.get();
    } catch (readErr) {
      throw formatAdminFirestoreError(`auth_users/${safeId}`, readErr);
    }
    canonicalExistingData = existingSnap?.exists
      ? (existingSnap.data() as Partial<ServerUser> | undefined)
      : undefined;
  }

  // Merge any persisted passwordHistory hashes so non-history callers never drop historical hashes
  const mergedHistory: string[] = [...sanitizedUserHistory];
  const collectHistory = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const h of arr) {
      if (typeof h === 'string' && h.trim() && !mergedHistory.includes(h)) {
        mergedHistory.push(h);
      }
    }
  };
  collectHistory(canonicalExistingData?.passwordHistory);
  for (const alias of existingAliasRefs) {
    collectHistory(alias.data.passwordHistory);
  }
  if (mergedHistory.length > 0) {
    const capped = mergedHistory.slice(0, 10);
    record.passwordHistory = capped;
    user.passwordHistory = capped;
  }

  if (!allowTotpReset && (!user.totpEnabled || !hasNonEmptySecret)) {
    const existingData =
      canonicalExistingData && typeof canonicalExistingData.totpSecretEncrypted === 'string' && canonicalExistingData.totpSecretEncrypted.trim()
        ? canonicalExistingData
        : existingAliasRefs.find(
            (a) => typeof a.data.totpSecretEncrypted === 'string' && a.data.totpSecretEncrypted.trim().length > 0
          )?.data;
    const existingSecret =
      typeof existingData?.totpSecretEncrypted === 'string'
        ? existingData.totpSecretEncrypted.trim()
        : '';
    if (existingData && existingSecret.length > 0 && (existingData.totpEnabled === true || !hasNonEmptySecret)) {
      record.totpEnabled = Boolean(existingData.totpEnabled);
      record.totpSecretEncrypted = existingSecret;
      record.totpEnrolledAt = existingData.totpEnrolledAt || '';
      record.lastTotpStepUsed = existingData.lastTotpStepUsed ?? null;
      record.recoveryCodeHashes = Array.isArray(existingData.recoveryCodeHashes)
        ? [...existingData.recoveryCodeHashes]
        : [];
      user.totpEnabled = Boolean(existingData.totpEnabled);
      user.totpSecretEncrypted = existingSecret;
      user.totpEnrolledAt =
        typeof existingData.totpEnrolledAt === 'string' && existingData.totpEnrolledAt
          ? existingData.totpEnrolledAt
          : undefined;
      user.lastTotpStepUsed =
        typeof existingData.lastTotpStepUsed === 'number'
          ? existingData.lastTotpStepUsed
          : undefined;
      if (Array.isArray(existingData.recoveryCodeHashes)) {
        user.recoveryCodeHashes = [...existingData.recoveryCodeHashes];
      }
    } else if (user.totpEnabled && !hasNonEmptySecret) {
      record.totpEnabled = false;
      record.totpSecretEncrypted = '';
    }
  }

  try {
    await docRef.set(record, { merge: true });
    for (const alias of existingAliasRefs) {
      await alias.ref.set(record, { merge: true });
    }
  } catch (err) {
    throw formatAdminFirestoreError(`auth_users/${safeId}`, err);
  }
}

export async function syncSessionRecordToFirebase(session: ServerSession): Promise<void> {
  if (!isFirebaseAdminActive() && !isAuthoritativeFirestoreRequired()) return;
  const firestore = await requireAdminFirestore('auth session write');

  const safeKey = sanitizeKey(session.tokenHash);
  const payload = {
    id: session.id,
    tokenHash: session.tokenHash,
    userId: session.userId,
    role: session.role,
    ipAddress: session.ipAddress,
    deviceInfo: session.deviceInfo,
    deviceId: session.deviceId || '',
    lastActiveAt: session.lastActiveAt || session.createdAt,
    rotatedFromSessionId: session.rotatedFromSessionId || '',
    rememberMe: session.rememberMe,
    status: session.status,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    maxAllowedExpiresAt: session.maxAllowedExpiresAt,
    reauthenticatedUntil: session.reauthenticatedUntil ?? null,
  };

  try {
    await firestore.collection('auth_sessions').doc(safeKey).set(payload, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`auth_sessions/${safeKey}`, err);
  }
}

async function getActiveSecurityChallengeFirestore(): Promise<Firestore | null> {
  if (!getFirestoreTestAdapter()) {
    await preloadFirebaseAdminModules();
  }
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('auth challenge');
    }
    return null;
  }
  const activeTestAdapter = getFirestoreTestAdapter();
  if (activeTestAdapter) return activeTestAdapter;
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  return enabled && firestore ? firestore : null;
}

export async function consumeCaptchaNonceInFirebase(
  nonce: string,
  expiresAt: number
): Promise<boolean> {
  const firestore = await getActiveSecurityChallengeFirestore();
  if (!firestore) return true;
  const cleanNonce = String(nonce || '').trim();
  if (!cleanNonce) return false;
  const docId = sanitizeKey(
    crypto.createHash('sha256').update(cleanNonce, 'utf8').digest('hex').slice(0, 48)
  );
  const ref = firestore.collection('auth_captcha_nonces').doc(docId);
  const nowMs = Date.now();
  const payload = {
    nonceHash: docId,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : nowMs + 10 * 60_000,
    consumedAt: new Date(nowMs).toISOString(),
  };

  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction === 'function') {
    let claimed = false;
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        claimed = false;
        return;
      }
      tx.set(ref, payload);
      claimed = true;
    });
    return claimed;
  }

  const snap = await ref.get();
  if (snap.exists) return false;
  await ref.set(payload);
  return true;
}

export async function syncAuthChallengeToFirebase(challenge: AuthChallenge): Promise<void> {
  if (!isFirebaseAdminActive() && !isAuthoritativeFirestoreRequired()) return;
  const firestore = await requireAdminFirestore('auth challenge write');

  const safeId = toFirestoreChallengeDocId('ac', challenge.id);
  const payload = Object.fromEntries(
    Object.entries({ consumed: false, status: 'ACTIVE', ...challenge }).filter(
      ([, value]) => value !== undefined
    )
  );
  try {
    await firestore.collection('auth_challenges').doc(safeId).set(payload, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`auth_challenges/${safeId}`, err);
  }
}

export async function inspectAuthChallengeInFirebase(challengeId: string): Promise<{
  checked: boolean;
  exists: boolean;
  consumed: boolean;
  challenge?: AuthChallenge;
}> {
  const firestore = await getActiveSecurityChallengeFirestore();
  if (!firestore) {
    return { checked: false, exists: false, consumed: false };
  }
  const safeId = toFirestoreChallengeDocId('ac', challengeId);
  const snap = await firestore.collection('auth_challenges').doc(safeId).get();
  if (!snap.exists) {
    return { checked: true, exists: false, consumed: false };
  }
  const data = (snap.data() || {}) as AuthChallenge & { consumed?: boolean; status?: string };
  const consumed = data.consumed === true || data.status === 'CONSUMED';
  return {
    checked: true,
    exists: true,
    consumed,
    ...(consumed ? {} : { challenge: data as AuthChallenge }),
  };
}

export async function consumeAuthChallengeInFirebase(challengeId: string): Promise<void> {
  const firestore = await getActiveSecurityChallengeFirestore();
  if (!firestore) return;
  const safeId = toFirestoreChallengeDocId('ac', challengeId);
  const ref = firestore.collection('auth_challenges').doc(safeId);
  const nowIso = new Date().toISOString();
  const tombstone = {
    id: challengeId,
    status: 'CONSUMED',
    consumed: true,
    consumedAt: nowIso,
    otpHash: null,
  };

  let alreadyConsumed = false;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction === 'function') {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists
        ? (snap.data() as { consumed?: boolean; status?: string } | undefined)
        : undefined;
      if (existing && (existing.consumed === true || existing.status === 'CONSUMED')) {
        alreadyConsumed = true;
        return;
      }
      tx.set(ref, tombstone, { merge: true });
    });
  } else {
    const snap = await ref.get();
    const existing = snap.exists
      ? (snap.data() as { consumed?: boolean; status?: string } | undefined)
      : undefined;
    if (existing && (existing.consumed === true || existing.status === 'CONSUMED')) {
      alreadyConsumed = true;
    } else {
      await ref.set(tombstone, { merge: true });
    }
  }

  if (alreadyConsumed) {
    throw new FirestorePersistenceError(
      'Authentication challenge has already been verified or superseded. Restart login from Step 1.',
      403,
      'CHALLENGE_ALREADY_CONSUMED'
    );
  }
}

export async function removeAuthChallengeFromFirebase(challengeId: string): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('auth challenge delete');
  const safeId = toFirestoreChallengeDocId('ac', challengeId);
  try {
    await firestore.collection('auth_challenges').doc(safeId).delete();
  } catch (err) {
    throw formatAdminFirestoreError(`auth_challenges delete ${safeId}`, err);
  }
}

export async function syncOtpChallengeToFirebase(challenge: OtpChallenge): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('otp challenge write');
  const safeId = toFirestoreChallengeDocId('oc', challenge.id);
  const payload = Object.fromEntries(
    Object.entries({ consumed: false, status: 'ACTIVE', ...challenge }).filter(
      ([, value]) => value !== undefined
    )
  );
  try {
    await firestore.collection('otp_challenges').doc(safeId).set(payload, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`otp_challenges/${safeId}`, err);
  }
}

export async function inspectOtpChallengeInFirebase(challengeId: string): Promise<{
  checked: boolean;
  exists: boolean;
  consumed: boolean;
  challenge?: OtpChallenge;
}> {
  const firestore = await getActiveSecurityChallengeFirestore();
  if (!firestore) {
    return { checked: false, exists: false, consumed: false };
  }
  const safeId = toFirestoreChallengeDocId('oc', challengeId);
  const snap = await firestore.collection('otp_challenges').doc(safeId).get();
  if (!snap.exists) {
    return { checked: true, exists: false, consumed: false };
  }
  const data = (snap.data() || {}) as OtpChallenge & { consumed?: boolean; status?: string };
  const consumed = data.consumed === true || data.status === 'CONSUMED';
  return {
    checked: true,
    exists: true,
    consumed,
    ...(consumed ? {} : { challenge: data as OtpChallenge }),
  };
}

export async function consumeOtpChallengeInFirebase(
  challengeId: string,
  errorStatusCode = 400
): Promise<void> {
  const firestore = await getActiveSecurityChallengeFirestore();
  if (!firestore) return;
  const safeId = toFirestoreChallengeDocId('oc', challengeId);
  const ref = firestore.collection('otp_challenges').doc(safeId);
  const nowIso = new Date().toISOString();
  const tombstone = {
    id: challengeId,
    status: 'CONSUMED',
    consumed: true,
    consumedAt: nowIso,
    otpHash: null,
  };

  let alreadyConsumed = false;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction === 'function') {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists
        ? (snap.data() as { consumed?: boolean; status?: string } | undefined)
        : undefined;
      if (existing && (existing.consumed === true || existing.status === 'CONSUMED')) {
        alreadyConsumed = true;
        return;
      }
      tx.set(ref, tombstone, { merge: true });
    });
  } else {
    const snap = await ref.get();
    const existing = snap.exists
      ? (snap.data() as { consumed?: boolean; status?: string } | undefined)
      : undefined;
    if (existing && (existing.consumed === true || existing.status === 'CONSUMED')) {
      alreadyConsumed = true;
    } else {
      await ref.set(tombstone, { merge: true });
    }
  }

  if (alreadyConsumed) {
    throw new FirestorePersistenceError(
      'Password reset OTP has already been used. Request a new OTP.',
      errorStatusCode,
      'OTP_CHALLENGE_CONSUMED'
    );
  }
}

export async function removeOtpChallengeFromFirebase(challengeId: string): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('otp challenge delete');
  const safeId = toFirestoreChallengeDocId('oc', challengeId);
  try {
    await firestore.collection('otp_challenges').doc(safeId).delete();
  } catch (err) {
    throw formatAdminFirestoreError(`otp_challenges delete ${safeId}`, err);
  }
}

export async function syncSecurityLogToFirebase(log: SecurityLogRecord): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore || typeof firestore.collection !== 'function') return;
  const key = `log_${String(log.id).padStart(8, '0')}_${Date.now().toString(36)}`;
  try {
    const colRef = firestore.collection('auth_audit_logs');
    const docRef = colRef && typeof colRef.doc === 'function' ? colRef.doc(key) : null;
    if (!docRef || typeof docRef.set !== 'function') return;
    await docRef.set(log);
  } catch (err) {
    logSafeFirestoreSyncError('security log sync', err);
  }
}

export interface GlobalDeviceQuotaRecordLike {
  deviceId: string;
  userId: string;
  verificationStatus: string;
  [key: string]: unknown;
}

// In-process chain guard used alongside Firestore optimistic transaction sentinel lock
let quotaTxChain: Promise<void> = Promise.resolve();

/**
 * Persistent, cross-instance atomic global 3-device quota transaction (SL-22..SL-25).
 *
 * When Firebase Admin Firestore (or a shared test Firestore adapter) is active:
 *   1. Locks `systemSecurity/global_device_quota` via `firestore.runTransaction`.
 *   2. Hydrates persisted `registeredDevices` into `registeredDevicesMap` BEFORE
 *      evaluating quota decisions (preventing stale/empty cold-start bypasses).
 *   3. Executes `mutate()` inside the transaction callback.
 *   4. Atomically writes mutated `registeredDevices/{userId}_{deviceId}` docs,
 *      updates the `systemSecurity/global_device_quota` version sentinel, and
 *      persists any device `auditRecords` inside the SAME transaction.
 *   5. Rolls back in-memory maps automatically on error/abort before throwing.
 */
export async function runGlobalDeviceQuotaTransaction<T>(params: {
  label: string;
  registeredDevicesMap: Map<string, GlobalDeviceQuotaRecordLike>;
  mutate: () => {
    result: T;
    shouldPersist: boolean;
    auditRecords?: Array<{ auditUuid?: string; id?: string | number; [key: string]: unknown }>;
    securityLogs?: SecurityLogRecord[];
    revokedSessions?: ServerSession[];
  };
}): Promise<{ usedFirestoreTx: boolean; result: T }> {
  const firestore = await getActiveSecurityChallengeFirestore();
  if (!firestore) {
    const outcome = params.mutate();
    return { usedFirestoreTx: false, result: outcome.result };
  }

  const prevChain = quotaTxChain;
  let releaseChain!: () => void;
  quotaTxChain = new Promise<void>((resolve) => {
    releaseChain = resolve;
  });
  await prevChain.catch(() => {});

  const sentinelRef = firestore.collection('systemSecurity').doc('global_device_quota');
  const devicesCol = firestore.collection('registeredDevices');
  const auditCol = firestore.collection('auditLogs');
  const secLogCol = firestore.collection('auth_audit_logs');
  const sessionsCol = firestore.collection('auth_sessions');

  const initialDevicesBackup = Array.from(params.registeredDevicesMap.entries()).map(
    ([k, v]) => [k, structuredClone(v)] as const
  );

  const hydrateFromTx = async (
    txGet: (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot>
  ): Promise<{ version: number }> => {
    const sentinelSnap = await txGet(sentinelRef);
    const sentinelData = sentinelSnap.exists
      ? ((sentinelSnap.data() || {}) as {
          version?: number;
          devices?: Record<string, GlobalDeviceQuotaRecordLike>;
        })
      : {};

    // Read full registeredDevices collection for cold-start backward compatibility
    const colSnap = await devicesCol.get();
    const ingestDeviceSnap = (docSnap: { data: () => unknown }) => {
      const d = docSnap.data() as GlobalDeviceQuotaRecordLike | undefined;
      if (d && typeof d.userId === 'string' && typeof d.deviceId === 'string') {
        params.registeredDevicesMap.set(`${d.userId}:${d.deviceId}`, structuredClone(d));
      }
    };
    if (colSnap && !colSnap.empty) {
      if (Array.isArray(colSnap.docs)) {
        for (const docSnap of colSnap.docs) ingestDeviceSnap(docSnap);
      } else if (typeof colSnap.forEach === 'function') {
        colSnap.forEach((docSnap) => ingestDeviceSnap(docSnap));
      }
    }
    if (sentinelData.devices && typeof sentinelData.devices === 'object') {
      for (const [mapKey, d] of Object.entries(sentinelData.devices)) {
        if (d && typeof d.userId === 'string' && typeof d.deviceId === 'string') {
          params.registeredDevicesMap.set(mapKey, structuredClone(d));
        }
      }
    }
    return { version: Number(sentinelData.version || 0) };
  };

  try {
    let finalResult!: T;
    const executeBody = async (
      txGet: (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot>,
      txSet: (ref: FirebaseFirestore.DocumentReference, data: Record<string, unknown>, opts?: { merge?: boolean }) => void
    ) => {
      // Restore attempt baseline on transaction retry
      params.registeredDevicesMap.clear();
      for (const [k, v] of initialDevicesBackup) {
        params.registeredDevicesMap.set(k, structuredClone(v));
      }
      const { version } = await hydrateFromTx(txGet);
      const beforeKeys = new Map<string, string>();
      for (const [k, v] of params.registeredDevicesMap.entries()) {
        beforeKeys.set(k, JSON.stringify(v));
      }

      const outcome = params.mutate();
      finalResult = outcome.result;
      if (!outcome.shouldPersist) {
        return;
      }

      const nextDevicesIndex: Record<string, GlobalDeviceQuotaRecordLike> = {};
      const approvedIds = new Set<string>();
      for (const [k, v] of params.registeredDevicesMap.entries()) {
        const cleanDev = stripUndefinedDeep(structuredClone(v));
        nextDevicesIndex[k] = cleanDev;
        if (cleanDev.verificationStatus === 'TRUSTED') {
          approvedIds.add(String(cleanDev.deviceId));
        }
        if (beforeKeys.get(k) !== JSON.stringify(v)) {
          const docId = sanitizeKey(`${String(cleanDev.userId)}_${String(cleanDev.deviceId)}`);
          txSet(devicesCol.doc(docId), cleanDev);
        }
      }

      txSet(sentinelRef, {
        version: version + 1,
        updatedAt: new Date().toISOString(),
        approvedDeviceIds: Array.from(approvedIds),
        approvedDeviceCount: approvedIds.size,
        devices: nextDevicesIndex,
      });

      if (Array.isArray(outcome.auditRecords)) {
        for (const audit of outcome.auditRecords) {
          const aId = sanitizeKey(String(audit.auditUuid || audit.id || `dev_${Date.now()}`));
          txSet(auditCol.doc(aId), stripUndefinedDeep(structuredClone(audit)));
        }
      }
      if (Array.isArray(outcome.securityLogs)) {
        for (const log of outcome.securityLogs) {
          const lId = sanitizeKey(`log_${String(log.id).padStart(8, '0')}_${Date.now().toString(36)}`);
          txSet(secLogCol.doc(lId), stripUndefinedDeep(structuredClone(log as unknown as Record<string, unknown>)));
        }
      }
      if (Array.isArray(outcome.revokedSessions)) {
        for (const sess of outcome.revokedSessions) {
          const sId = sanitizeKey(String(sess.tokenHash || sess.id));
          txSet(
            sessionsCol.doc(sId),
            stripUndefinedDeep({
              id: sess.id,
              userId: sess.userId,
              role: sess.role,
              tokenHash: sess.tokenHash,
              status: sess.status,
              deviceId: sess.deviceId ?? null,
              expiresAt: sess.expiresAt,
              maxAllowedExpiresAt: sess.maxAllowedExpiresAt,
              lastActiveAt: sess.lastActiveAt,
              createdAt: sess.createdAt,
            }),
            { merge: true }
          );
        }
      }
    };

    if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction === 'function') {
      await firestore.runTransaction(async (tx) => {
        await executeBody(
          (ref) => tx.get(ref),
          (ref, data, opts) => {
            if (opts?.merge) tx.set(ref, data, { merge: true });
            else tx.set(ref, data);
          }
        );
      });
    } else {
      const pendingWrites: Array<() => Promise<unknown>> = [];
      await executeBody(
        (ref) => ref.get(),
        (ref, data, opts) => {
          pendingWrites.push(() => (opts?.merge ? ref.set(data, { merge: true }) : ref.set(data)));
        }
      );
      await Promise.all(pendingWrites.map((fn) => fn()));
    }

    return { usedFirestoreTx: true, result: finalResult };
  } catch (err) {
    params.registeredDevicesMap.clear();
    for (const [k, v] of initialDevicesBackup) {
      params.registeredDevicesMap.set(k, v);
    }
    if (err instanceof FirestorePersistenceError) throw err;
    throw formatAdminFirestoreError(params.label, err);
  } finally {
    releaseChain();
  }
}

function parseFirestoreEpochMs(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  if (value && typeof value === 'object') {
    const rec = value as {
      toMillis?: () => number;
      seconds?: number;
      _seconds?: number;
      nanoseconds?: number;
      _nanoseconds?: number;
    };
    if (typeof rec.toMillis === 'function') {
      const ms = rec.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    }
    const secs =
      typeof rec.seconds === 'number'
        ? rec.seconds
        : typeof rec._seconds === 'number'
          ? rec._seconds
          : undefined;
    if (typeof secs === 'number' && Number.isFinite(secs)) {
      const nanos =
        typeof rec.nanoseconds === 'number'
          ? rec.nanoseconds
          : typeof rec._nanoseconds === 'number'
            ? rec._nanoseconds
            : 0;
      return secs * 1000 + Math.floor(nanos / 1_000_000);
    }
  }
  return null;
}

function parseFirestoreIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  const ms = parseFirestoreEpochMs(value);
  return ms !== null ? new Date(ms).toISOString() : undefined;
}

function applyFirestoreUserRecord(
  target: { users: ServerUser[] },
  rec: Partial<ServerUser>
): ServerUser | undefined {
  if (!rec || typeof rec.userId !== 'string' || !rec.userId.trim()) return undefined;
  const upperId = normalizeAuthUserId(rec.userId);
  if (
    (upperId === 'MC2627110003' ||
      upperId === 'MC2627110004' ||
      upperId === 'MC2627110005') &&
    (rec.createdBy === 'SYSTEM' || !rec.createdBy)
  ) {
    return undefined;
  }
  const existing = target.users.find((u) => normalizeAuthUserId(u.userId) === upperId);
  if (existing) {
    const existingIsSeed = isSeededDefaultPasswordHash(existing.passwordHash);
    const existingChanged =
      !existingIsSeed &&
      (existing.passwordChanged === true ||
        (!existing.mustChangePassword &&
          !existing.passwordMigrationRequired &&
          !existing.isFirstLogin));
    const recHashPresent =
      typeof rec.passwordHash === 'string' && rec.passwordHash.trim().length > 0;
    const recHashIsSeed = !recHashPresent || isSeededDefaultPasswordHash(rec.passwordHash);

    const recPwdIso = parseFirestoreIsoTimestamp(rec.passwordChangedAt);
    const recUpdatedIso = parseFirestoreIsoTimestamp(rec.updatedAt);
    const recCreatedIso = parseFirestoreIsoTimestamp(rec.createdAt);
    const recPwdTime = parseFirestoreEpochMs(rec.passwordChangedAt) ?? NaN;
    const curPwdTime = parseFirestoreEpochMs(existing.passwordChangedAt) ?? NaN;
    const recUpdatedTime = parseFirestoreEpochMs(rec.updatedAt) ?? NaN;
    const curUpdatedTime = parseFirestoreEpochMs(existing.updatedAt) ?? NaN;
    const recUpdatedNewer =
      Number.isFinite(recUpdatedTime) &&
      (!Number.isFinite(curUpdatedTime) || recUpdatedTime > curUpdatedTime);
    const recUpdatedMatchesOrNewer =
      !Number.isFinite(curUpdatedTime) ||
      (Number.isFinite(recUpdatedTime) && recUpdatedTime >= curUpdatedTime);
    const recDifferentNonSeedHash =
      recHashPresent && !recHashIsSeed && rec.passwordHash !== existing.passwordHash;
    const sameMsChangedHash =
      recDifferentNonSeedHash &&
      ((Number.isFinite(recPwdTime) && Number.isFinite(curPwdTime) && recPwdTime === curPwdTime) ||
        (!Number.isFinite(recPwdTime) && recUpdatedNewer));
    const recIsStrictlyNewer =
      (Number.isFinite(recPwdTime) && (!Number.isFinite(curPwdTime) || recPwdTime > curPwdTime)) ||
      (!Number.isFinite(recPwdTime) && recDifferentNonSeedHash && recUpdatedNewer);
    const pwdTimestampMatchesOrNewer =
      !Number.isFinite(curPwdTime) ||
      (Number.isFinite(recPwdTime) && recPwdTime > curPwdTime) ||
      sameMsChangedHash ||
      (!Number.isFinite(recPwdTime) && recDifferentNonSeedHash && recUpdatedMatchesOrNewer);

    // Preserve intentional Admin password resets (non-seed hash + >= passwordChangedAt
    // even when mustChangePassword=true / passwordChanged=false) while blocking stale seed hashes.
    const recIsSeed =
      recHashIsSeed ||
      (((Boolean(rec.mustChangePassword) ||
        Boolean(rec.passwordMigrationRequired) ||
        Boolean(rec.isFirstLogin)) &&
        rec.passwordChanged !== true) &&
        !recIsStrictlyNewer &&
        !sameMsChangedHash);
    const recHasChangedPwd =
      !recHashIsSeed ||
      rec.passwordChanged === true ||
      (rec.mustChangePassword === false && rec.isFirstLogin === false);

    const canOverwritePassword = existingChanged
      ? !recIsSeed && pwdTimestampMatchesOrNewer
      : (!recHashIsSeed || existingIsSeed) && (recHasChangedPwd || pwdTimestampMatchesOrNewer);

    if (canOverwritePassword) {
      if (typeof rec.passwordHash === 'string' && rec.passwordHash) {
        existing.passwordHash = rec.passwordHash;
      }
      if (rec.passwordAlgo) existing.passwordAlgo = rec.passwordAlgo;
      if (recPwdIso) {
        existing.passwordChangedAt = recPwdIso;
      }
      const explicitCleared =
        rec.mustChangePassword === false &&
        rec.passwordMigrationRequired !== true &&
        (rec.passwordChanged === true || rec.isFirstLogin !== true || !recHashIsSeed);
      const nextMigrationRequired =
        typeof rec.passwordMigrationRequired === 'boolean'
          ? rec.passwordMigrationRequired
          : explicitCleared
            ? false
            : typeof rec.mustChangePassword === 'boolean'
              ? false
              : Boolean(existing.passwordMigrationRequired);
      const nextMustChange =
        typeof rec.mustChangePassword === 'boolean'
          ? rec.mustChangePassword
          : typeof rec.passwordMigrationRequired === 'boolean'
            ? rec.passwordMigrationRequired
            : Boolean(existing.mustChangePassword);
      const nextIsFirstLogin =
        typeof rec.isFirstLogin === 'boolean'
          ? explicitCleared && rec.passwordChanged === true
            ? false
            : rec.isFirstLogin
          : explicitCleared || nextMustChange === false
            ? false
            : Boolean(nextMustChange || nextMigrationRequired);
      const nextPasswordChanged =
        typeof rec.passwordChanged === 'boolean'
          ? rec.passwordChanged
          : !(nextMustChange || nextMigrationRequired || nextIsFirstLogin);
      existing.mustChangePassword = Boolean(nextMustChange);
      existing.passwordMigrationRequired = Boolean(nextMigrationRequired);
      existing.isFirstLogin = Boolean(nextIsFirstLogin);
      existing.passwordChanged = Boolean(nextPasswordChanged);
    }
    {
      const mergedHist: string[] = [];
      const pushUniqueHist = (list: unknown) => {
        if (!Array.isArray(list)) return;
        for (const h of list) {
          if (typeof h === 'string' && h.trim() && !mergedHist.includes(h)) {
            mergedHist.push(h);
          }
        }
      };
      if (canOverwritePassword) {
        pushUniqueHist(rec.passwordHistory);
        pushUniqueHist(existing.passwordHistory);
      } else {
        pushUniqueHist(existing.passwordHistory);
        pushUniqueHist(rec.passwordHistory);
      }
      if (existing.passwordHash && !mergedHist.includes(existing.passwordHash)) {
        mergedHist.unshift(existing.passwordHash);
      }
      if (mergedHist.length > 0) {
        existing.passwordHistory = mergedHist.slice(0, 10);
      }
    }
    if (typeof rec.totpEnabled === 'boolean') existing.totpEnabled = rec.totpEnabled;
    if (typeof rec.totpSecretEncrypted === 'string') {
      existing.totpSecretEncrypted = rec.totpSecretEncrypted || undefined;
    }
    if (typeof (rec as Partial<ServerUser>).pendingTotpSecretEncrypted === 'string') {
      existing.pendingTotpSecretEncrypted =
        (rec as Partial<ServerUser>).pendingTotpSecretEncrypted || undefined;
    }
    if (typeof rec.totpEnrolledAt === 'string') {
      existing.totpEnrolledAt = rec.totpEnrolledAt || undefined;
    }
    if (rec.lastTotpStepUsed !== undefined) {
      existing.lastTotpStepUsed =
        typeof rec.lastTotpStepUsed === 'number' ? rec.lastTotpStepUsed : undefined;
    }
    if (Array.isArray(rec.recoveryCodeHashes)) {
      existing.recoveryCodeHashes = rec.recoveryCodeHashes;
    }
    if (rec.status) existing.status = rec.status;
    const isProtectedDesignatedAccount =
      upperId === 'MC2627110001' || upperId === 'MC2627110002';
    const normalizedExistingMobile =
      typeof rec.mobile === 'string'
        ? rec.mobile.trim()
        : typeof rec.mobile === 'number'
          ? String(rec.mobile).trim()
          : '';
    if (!isProtectedDesignatedAccount) {
      if (typeof rec.fullName === 'string' && rec.fullName.trim()) {
        existing.fullName = rec.fullName.trim();
      }
      if (typeof rec.email === 'string' && rec.email.trim()) {
        const cleanEmail = rec.email.trim();
        if (cleanEmail.toLowerCase() !== SINGLE_DESIGNATED_ADMIN_EMAIL) {
          existing.email = cleanEmail;
        }
      }
      if (normalizedExistingMobile) {
        existing.mobile = normalizedExistingMobile;
      }
      if (typeof rec.role === 'string' && rec.role.trim()) {
        existing.role = (rec.role === 'ADMIN' ? 'STAFF' : rec.role) as ServerUser['role'];
      }
    } else if (normalizedExistingMobile && !existing.mobile) {
      existing.mobile = normalizedExistingMobile;
    }
    if (typeof rec.firebaseUid === 'string' && rec.firebaseUid && !existing.firebaseUid) {
      existing.firebaseUid = rec.firebaseUid;
    }
    if (typeof rec.mobileVerified === 'boolean') existing.mobileVerified = rec.mobileVerified;
    if (typeof rec.emailVerified === 'boolean') existing.emailVerified = rec.emailVerified;
    if (typeof rec.failedLoginAttempts === 'number' && Number.isFinite(rec.failedLoginAttempts)) {
      existing.failedLoginAttempts = Math.max(0, rec.failedLoginAttempts);
    }
    if (rec.lastFailedLoginAt !== undefined) {
      existing.lastFailedLoginAt = parseFirestoreIsoTimestamp(rec.lastFailedLoginAt) ?? null;
    }
    if (rec.lockedUntil !== undefined) {
      existing.lockedUntil = parseFirestoreEpochMs(rec.lockedUntil);
    } else if (rec.failedLoginAttempts === 0) {
      existing.lockedUntil = null;
    }
    existing.lockedUntil = parseFirestoreEpochMs(existing.lockedUntil);
    const nowMs = Date.now();
    if (existing.lockedUntil !== null && existing.lockedUntil <= nowMs) {
      existing.lockedUntil = null;
      existing.failedLoginAttempts = 0;
      existing.lastFailedLoginAt = null;
    }
    if (!Number.isFinite(existing.failedLoginAttempts) || existing.failedLoginAttempts < 0) {
      existing.failedLoginAttempts = 0;
    }
    const existingLastFailMs = parseFirestoreEpochMs(existing.lastFailedLoginAt);
    if (
      existing.lockedUntil === null &&
      existing.failedLoginAttempts > 0 &&
      existingLastFailMs !== null &&
      nowMs - existingLastFailMs >= 15 * 60 * 1000
    ) {
      existing.failedLoginAttempts = 0;
      existing.lastFailedLoginAt = null;
    }
    if (rec.customPermissions && typeof rec.customPermissions === 'object') {
      existing.customPermissions = rec.customPermissions;
    }
    if (typeof rec.customRoleCode === 'string') {
      existing.customRoleCode = rec.customRoleCode || undefined;
    }
    if (typeof rec.designation === 'string' && rec.designation) {
      existing.designation = rec.designation;
    }
    if (typeof rec.departmentCode === 'string' && rec.departmentCode) {
      existing.departmentCode = rec.departmentCode;
    }
    if (typeof rec.joiningDate === 'string' && rec.joiningDate) {
      existing.joiningDate = rec.joiningDate;
    }
    if (typeof rec.branch === 'string' && rec.branch) {
      existing.branch = rec.branch;
    }
    if (typeof rec.emergencyContact === 'string' && rec.emergencyContact) {
      existing.emergencyContact = rec.emergencyContact;
    }
    if (typeof rec.aadhaarEncrypted === 'string' && rec.aadhaarEncrypted) {
      existing.aadhaarEncrypted = rec.aadhaarEncrypted;
    }
    if (typeof rec.aadhaarLast4 === 'string' && rec.aadhaarLast4) {
      existing.aadhaarLast4 = rec.aadhaarLast4;
    }
    if (recCreatedIso) {
      existing.createdAt = recCreatedIso;
    }
    if (recUpdatedIso) {
      existing.updatedAt = recUpdatedIso;
    }
    if (
      !canOverwritePassword &&
      existingIsSeed &&
      recIsSeed &&
      recPwdIso
    ) {
      existing.passwordChangedAt = recPwdIso;
    }
    // Enforce single designated Admin (MC2627110001: SARMINA KHATUN) and Manager (MC2627110002: MAMUN REJA)
    if (upperId === 'MC2627110001') {
      existing.fullName = SINGLE_DESIGNATED_ADMIN_NAME;
      existing.role = 'ADMIN';
      existing.isMasterAdmin = true;
      existing.mobile = SINGLE_DESIGNATED_ADMIN_MOBILE;
      if (
        typeof rec.email === 'string' &&
        rec.email.trim().toLowerCase() === SINGLE_DESIGNATED_ADMIN_EMAIL
      ) {
        existing.email = rec.email.trim();
      } else if (
        !existing.email ||
        existing.email.trim().toLowerCase() !== SINGLE_DESIGNATED_ADMIN_EMAIL
      ) {
        existing.email = SINGLE_DESIGNATED_ADMIN_EMAIL;
      }
      existing.address = SINGLE_DESIGNATED_ADDRESS;
      existing.status = 'ACTIVE';
    } else if (upperId === 'MC2627110002') {
      existing.fullName = SINGLE_DESIGNATED_MANAGER_NAME;
      existing.role = 'MANAGER';
      existing.isMasterAdmin = false;
      existing.mobile = SINGLE_DESIGNATED_MANAGER_MOBILE;
      if (
        typeof rec.email === 'string' &&
        rec.email.trim().toLowerCase() === SINGLE_DESIGNATED_MANAGER_EMAIL
      ) {
        existing.email = rec.email.trim();
      } else if (
        !existing.email ||
        existing.email.trim().toLowerCase() !== SINGLE_DESIGNATED_MANAGER_EMAIL
      ) {
        existing.email = SINGLE_DESIGNATED_MANAGER_EMAIL;
      }
      existing.address = SINGLE_DESIGNATED_ADDRESS;
      existing.status = 'ACTIVE';
    }
    return existing;
  }

  if (
    typeof rec.passwordHash === 'string' &&
    rec.passwordHash &&
    typeof rec.role === 'string' &&
    typeof rec.fullName === 'string'
  ) {
    const normalizedMobile =
      typeof rec.mobile === 'string'
        ? rec.mobile.trim()
        : typeof rec.mobile === 'number'
          ? String(rec.mobile).trim()
          : '';
    const isCoreAdmin = upperId === 'MC2627110001';
    const isCoreManager = upperId === 'MC2627110002';
    const rawEmail = typeof rec.email === 'string' ? rec.email.trim() : '';
    const pushed: ServerUser = {
      id: Number(rec.id || target.users.length + 1),
      userId: isCoreAdmin ? 'MC2627110001' : isCoreManager ? 'MC2627110002' : rec.userId,
      isMasterAdmin: isCoreAdmin ? true : false,
      fullName: isCoreAdmin
        ? SINGLE_DESIGNATED_ADMIN_NAME
        : isCoreManager
          ? SINGLE_DESIGNATED_MANAGER_NAME
          : rec.fullName,
      role: isCoreAdmin ? 'ADMIN' : isCoreManager ? 'MANAGER' : rec.role === 'ADMIN' ? 'STAFF' : rec.role,
      mobile: isCoreAdmin
        ? SINGLE_DESIGNATED_ADMIN_MOBILE
        : isCoreManager
          ? SINGLE_DESIGNATED_MANAGER_MOBILE
          : normalizedMobile,
      email: isCoreAdmin
        ? rawEmail.toLowerCase() === SINGLE_DESIGNATED_ADMIN_EMAIL
          ? rawEmail
          : SINGLE_DESIGNATED_ADMIN_EMAIL
        : isCoreManager
          ? rawEmail.toLowerCase() === SINGLE_DESIGNATED_MANAGER_EMAIL
            ? rawEmail
            : SINGLE_DESIGNATED_MANAGER_EMAIL
          : rawEmail.toLowerCase() === SINGLE_DESIGNATED_ADMIN_EMAIL
            ? 'staff@muncomputer.local'
            : rawEmail,
      address:
        isCoreAdmin || isCoreManager
          ? SINGLE_DESIGNATED_ADDRESS
          : typeof rec.address === 'string'
            ? rec.address
            : '',
      designation: typeof rec.designation === 'string' ? rec.designation : '',
      departmentCode:
        typeof rec.departmentCode === 'string' && rec.departmentCode
          ? rec.departmentCode
          : 'DEPT-CSC',
      joiningDate: typeof rec.joiningDate === 'string' ? rec.joiningDate : '',
      ...(typeof rec.emergencyContact === 'string' && rec.emergencyContact
        ? { emergencyContact: rec.emergencyContact }
        : {}),
      ...(typeof rec.aadhaarEncrypted === 'string' && rec.aadhaarEncrypted
        ? { aadhaarEncrypted: rec.aadhaarEncrypted }
        : {}),
      ...(typeof rec.aadhaarLast4 === 'string' && rec.aadhaarLast4
        ? { aadhaarLast4: rec.aadhaarLast4 }
        : {}),
      branch: typeof rec.branch === 'string' && rec.branch ? rec.branch : 'Main Service Center',
      status: rec.status || 'ACTIVE',
      mobileVerified: Boolean(rec.mobileVerified),
      emailVerified: Boolean(rec.emailVerified),
      passwordHash: rec.passwordHash,
      passwordAlgo: rec.passwordAlgo || 'bcrypt-12',
      mustChangePassword: Boolean(rec.mustChangePassword),
      passwordMigrationRequired:
        typeof rec.passwordMigrationRequired === 'boolean'
          ? rec.passwordMigrationRequired
          : false,
      isFirstLogin:
        rec.mustChangePassword === false &&
        rec.passwordMigrationRequired !== true &&
        (rec.passwordChanged === true || rec.isFirstLogin !== true)
          ? false
          : typeof rec.isFirstLogin === 'boolean'
            ? rec.isFirstLogin
            : Boolean(rec.mustChangePassword || rec.passwordMigrationRequired),
      passwordChanged:
        typeof rec.passwordChanged === 'boolean'
          ? rec.passwordChanged
          : !(rec.mustChangePassword || rec.passwordMigrationRequired),
      ...(Array.isArray(rec.passwordHistory)
        ? {
            passwordHistory: Array.from(
              new Set(
                rec.passwordHistory.filter(
                  (h): h is string => typeof h === 'string' && h.trim().length > 0
                )
              )
            ).slice(0, 10),
          }
        : {}),
      ...(() => {
        const nowMs = Date.now();
        const normalizedLockUntil = parseFirestoreEpochMs(rec.lockedUntil);
        const isExpiredLock = normalizedLockUntil !== null && normalizedLockUntil <= nowMs;
        const lastFailIso = parseFirestoreIsoTimestamp(rec.lastFailedLoginAt) ?? null;
        const lastFailMs = parseFirestoreEpochMs(lastFailIso);
        const isDecayedFailures =
          normalizedLockUntil === null &&
          lastFailMs !== null &&
          nowMs - lastFailMs >= 15 * 60 * 1000;
        const activeLock =
          normalizedLockUntil !== null && normalizedLockUntil > nowMs ? normalizedLockUntil : null;
        return {
          failedLoginAttempts:
            isExpiredLock || isDecayedFailures
              ? 0
              : Math.max(0, Number(rec.failedLoginAttempts || 0) || 0),
          lockedUntil: activeLock,
          lastFailedLoginAt: isExpiredLock || isDecayedFailures ? null : lastFailIso,
        };
      })(),
      createdBy: rec.createdBy ?? null,
      createdAt: parseFirestoreIsoTimestamp(rec.createdAt) ?? new Date().toISOString(),
      updatedAt: parseFirestoreIsoTimestamp(rec.updatedAt) ?? new Date().toISOString(),
      passwordChangedAt:
        parseFirestoreIsoTimestamp(rec.passwordChangedAt) ?? new Date().toISOString(),
      customPermissions:
        rec.customPermissions && typeof rec.customPermissions === 'object'
          ? rec.customPermissions
          : {},
      customRoleCode:
        typeof rec.customRoleCode === 'string' ? rec.customRoleCode || undefined : undefined,
      firebaseUid: typeof rec.firebaseUid === 'string' ? rec.firebaseUid || undefined : undefined,
      totpEnabled: Boolean(rec.totpEnabled),
      totpSecretEncrypted:
        typeof rec.totpSecretEncrypted === 'string' ? rec.totpSecretEncrypted || undefined : undefined,
      pendingTotpSecretEncrypted:
        typeof (rec as Partial<ServerUser>).pendingTotpSecretEncrypted === 'string'
          ? (rec as Partial<ServerUser>).pendingTotpSecretEncrypted || undefined
          : undefined,
      totpEnrolledAt:
        typeof rec.totpEnrolledAt === 'string' ? rec.totpEnrolledAt || undefined : undefined,
      lastTotpStepUsed: rec.lastTotpStepUsed ?? undefined,
      recoveryCodeHashes: Array.isArray(rec.recoveryCodeHashes)
        ? rec.recoveryCodeHashes
        : undefined,
    };
    target.users.push(pushed);
    return pushed;
  }

  return undefined;
}

function doesUserMatchIdentifier(user: ServerUser, cleanIdentifier: string): boolean {
  const clean = cleanIdentifier.trim();
  if (!clean) return false;
  const upperNormalized = normalizeAuthUserId(clean);
  if (normalizeAuthUserId(user.userId) === upperNormalized) {
    return true;
  }
  if (user.email && user.email.trim().toLowerCase() === clean.toLowerCase()) {
    return true;
  }
  const cleanDigits = clean.replace(/\D/g, '');
  if (cleanDigits.length >= 10 && user.mobile) {
    const userDigits = String(user.mobile).replace(/\D/g, '');
    if (userDigits.length >= 10 && userDigits.slice(-10) === cleanDigits.slice(-10)) {
      return true;
    }
  }
  return false;
}

function findLocalUserByIdentifier(users: ServerUser[], cleanIdentifier: string): ServerUser | undefined {
  return users.find((u) => doesUserMatchIdentifier(u, cleanIdentifier));
}

function sortFirestoreUserEntries(
  entries: Array<{ id: string; data: Partial<ServerUser> }>
): Array<{ id: string; data: Partial<ServerUser> }> {
  return [...entries].sort((a, b) => {
    const aPwd = parseFirestoreEpochMs(a.data?.passwordChangedAt) ?? 0;
    const bPwd = parseFirestoreEpochMs(b.data?.passwordChangedAt) ?? 0;
    const aUpd = parseFirestoreEpochMs(a.data?.updatedAt) ?? 0;
    const bUpd = parseFirestoreEpochMs(b.data?.updatedAt) ?? 0;
    const aLatest = Math.max(aPwd, aUpd);
    const bLatest = Math.max(bPwd, bUpd);
    if (aLatest !== bLatest) return aLatest - bLatest;
    if (aPwd !== bPwd) return aPwd - bPwd;
    if (aUpd !== bUpd) return aUpd - bUpd;
    const aNorm = a.data?.userId ? normalizeAuthUserId(a.data.userId) : '';
    const bNorm = b.data?.userId ? normalizeAuthUserId(b.data.userId) : '';
    const aCanon = Boolean(aNorm && a.id === aNorm) ? 1 : 0;
    const bCanon = Boolean(bNorm && b.id === bNorm) ? 1 : 0;
    if (aCanon !== bCanon) return aCanon - bCanon;
    return a.id.localeCompare(b.id);
  });
}

type AuthUsersCollectionLike = {
  doc: (id: string) => {
    get: () => Promise<{ exists: boolean; id?: string; data: () => unknown }>;
  };
  get: () => Promise<{ forEach: (cb: (doc: { id?: string; data: () => unknown }) => void) => void }>;
  where?: (
    field: string,
    op: string,
    val: unknown
  ) => {
    limit?: (n: number) => {
      get: () => Promise<{ forEach: (cb: (doc: { id?: string; data: () => unknown }) => void) => void }>;
    };
    get: () => Promise<{ forEach: (cb: (doc: { id?: string; data: () => unknown }) => void) => void }>;
  };
};

async function refreshUserRecordFromFirebaseDetailed(
  target: { users: ServerUser[] },
  userId: string
): Promise<{ user: ServerUser | undefined; foundInFirestore: boolean }> {
  const cleanId = String(userId || '').trim();
  if (!cleanId) return { user: undefined, foundInFirestore: false };
  const upperId = normalizeAuthUserId(cleanId);
  const localMatch = target.users.find((u) => normalizeAuthUserId(u.userId) === upperId);
  if (!getFirestoreTestAdapter()) {
    await preloadFirebaseAdminModules();
  }
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('auth user lookup');
    }
    return { user: localMatch, foundInFirestore: false };
  }
  const activeTestAdapter = getFirestoreTestAdapter();
  const firestore = activeTestAdapter ?? ensureFirebaseAdminInitialized().firestore;
  if (!firestore) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('auth user lookup');
    }
    return { user: localMatch, foundInFirestore: false };
  }

  try {
    const colRef = firestore.collection('auth_users') as unknown as AuthUsersCollectionLike;
    const candidateDocIds = new Set<string>([sanitizeKey(upperId)]);
    if (cleanId !== upperId) {
      candidateDocIds.add(sanitizeKey(cleanId));
    }
    if (upperId === 'MC2627110001') {
      candidateDocIds.add('MC262711001');
      candidateDocIds.add(SINGLE_DESIGNATED_ADMIN_UID);
    } else if (upperId === 'MC2627110002') {
      candidateDocIds.add(SINGLE_DESIGNATED_MANAGER_UID);
    }
    if (localMatch?.firebaseUid) {
      candidateDocIds.add(sanitizeKey(localMatch.firebaseUid));
    }

    const foundDocs: Array<{ id: string; data: Partial<ServerUser> }> = [];
    const seenDocIds = new Set<string>();
    const docIdList = Array.from(candidateDocIds).filter(Boolean);
    // Probe all O(1) direct candidate doc IDs (canonical + UID/legacy aliases) so a stale
    // canonical doc cannot shadow a newer UID-keyed document.
    for (const candidateDocId of docIdList) {
      const snap = await colRef.doc(candidateDocId).get();
      if (snap.exists) {
        const actualId = snap.id || candidateDocId;
        if (!seenDocIds.has(actualId)) {
          seenDocIds.add(actualId);
          foundDocs.push({ id: actualId, data: snap.data() as Partial<ServerUser> });
        }
      }
    }
    if (foundDocs.length === 0 && typeof colRef.where === 'function') {
      const userIdQueries = upperId === 'MC2627110001' ? [upperId, 'MC262711001'] : [upperId];
      for (const qId of userIdQueries) {
        const q = colRef.where('userId', '==', qId);
        const qSnap = await (typeof q.limit === 'function' ? q.limit(5).get() : q.get());
        qSnap.forEach((docSnap) => {
          const docId = docSnap.id || '';
          if (!docId || !seenDocIds.has(docId)) {
            if (docId) seenDocIds.add(docId);
            foundDocs.push({ id: docId, data: docSnap.data() as Partial<ServerUser> });
          }
        });
        if (foundDocs.length > 0) break;
      }
    }

    if (foundDocs.length === 0) {
      return { user: localMatch, foundInFirestore: false };
    }
    let appliedUser: ServerUser | undefined;
    for (const entry of sortFirestoreUserEntries(foundDocs)) {
      const applied = applyFirestoreUserRecord(target, entry.data);
      if (applied) {
        appliedUser = applied;
      }
    }
    return {
      user: appliedUser ?? localMatch,
      foundInFirestore: true,
    };
  } catch (err) {
    logSafeFirestoreSyncError(`auth_users refresh ${upperId}`, err);
    throw formatAdminFirestoreError(`auth_users/${sanitizeKey(upperId)}`, err);
  }
}

export async function refreshUserRecordFromFirebase(
  target: { users: ServerUser[] },
  userId: string
): Promise<ServerUser | undefined> {
  const res = await refreshUserRecordFromFirebaseDetailed(target, userId);
  return res.user;
}

export async function findAndRefreshUserByIdentifierFromFirebase(
  target: { users: ServerUser[] },
  rawIdentifier: string
): Promise<ServerUser | undefined> {
  const clean = String(rawIdentifier || '').trim();
  if (!clean) return undefined;
  const localMatch = findLocalUserByIdentifier(target.users, clean);
  if (!getFirestoreTestAdapter()) {
    await preloadFirebaseAdminModules();
  }
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('auth identifier lookup');
    }
    return localMatch;
  }

  if (localMatch) {
    // Non-blocking background refresh for 100x login speed and zero latency
    void refreshUserRecordFromFirebaseDetailed(target, localMatch.userId).catch(() => {});
    return localMatch;
  }

  const activeTestAdapter = getFirestoreTestAdapter();
  const firestore = activeTestAdapter ?? ensureFirebaseAdminInitialized().firestore;
  if (!firestore) {
    throw buildAuthoritativeAuthPersistenceError('auth identifier lookup');
  }

  try {
    const cleanDigits = clean.replace(/\D/g, '');
    const isLikelyUserId = !clean.includes('@') && cleanDigits.length < 10;
    const applyCandidateDocsChronologically = (
      docIds: string[]
    ): Promise<ServerUser | undefined> =>
      (async () => {
        const entries: Array<{ id: string; data: Partial<ServerUser> }> = [];
        for (const candidateDocId of docIds) {
          const snap = await firestore.collection('auth_users').doc(candidateDocId).get();
          if (snap.exists) {
            entries.push({
              id: snap.id || candidateDocId,
              data: snap.data() as Partial<ServerUser>,
            });
          }
        }
        let matchedUser: ServerUser | undefined;
        for (const entry of sortFirestoreUserEntries(entries)) {
          const applied = applyFirestoreUserRecord(target, entry.data);
          if (applied && doesUserMatchIdentifier(applied, clean)) {
            matchedUser = applied;
          }
        }
        return matchedUser;
      })();

    if (isLikelyUserId || /^mc/i.test(clean)) {
      const upperId = normalizeAuthUserId(clean);
      const idCandidates = [sanitizeKey(upperId)];
      if (clean !== upperId) idCandidates.push(sanitizeKey(clean));
      if (upperId === 'MC2627110001') {
        idCandidates.push('MC262711001', SINGLE_DESIGNATED_ADMIN_UID);
      } else if (upperId === 'MC2627110002') {
        idCandidates.push(SINGLE_DESIGNATED_MANAGER_UID);
      }
      const matched = await applyCandidateDocsChronologically(
        Array.from(new Set(idCandidates)).filter(Boolean)
      );
      if (matched) return matched;
    }

    const colRef = firestore.collection('auth_users') as unknown as AuthUsersCollectionLike;

    if (typeof colRef.where === 'function') {
      const queryField = async (field: string, value: string): Promise<ServerUser | undefined> => {
        const q = colRef.where!(field, '==', value);
        const snap = await (typeof q.limit === 'function' ? q.limit(5).get() : q.get());
        const matchedEntries: Array<{ id: string; data: Partial<ServerUser> }> = [];
        snap.forEach((docSnap) => {
          matchedEntries.push({
            id: docSnap.id || '',
            data: docSnap.data() as Partial<ServerUser>,
          });
        });
        let found: ServerUser | undefined;
        for (const entry of sortFirestoreUserEntries(matchedEntries)) {
          const applied = applyFirestoreUserRecord(target, entry.data);
          if (applied && doesUserMatchIdentifier(applied, clean)) {
            found = applied;
          }
        }
        return found;
      };

      if (clean.includes('@')) {
        const lowerEmail = clean.toLowerCase();
        if (lowerEmail === SINGLE_DESIGNATED_ADMIN_EMAIL) {
          const matchedAdmin = await applyCandidateDocsChronologically([
            'MC2627110001',
            'MC262711001',
            SINGLE_DESIGNATED_ADMIN_UID,
          ]);
          if (matchedAdmin) return matchedAdmin;
        }
        if (lowerEmail === SINGLE_DESIGNATED_MANAGER_EMAIL) {
          const matchedMgr = await applyCandidateDocsChronologically([
            'MC2627110002',
            SINGLE_DESIGNATED_MANAGER_UID,
          ]);
          if (matchedMgr) return matchedMgr;
        }
        const byEmailLower = await queryField('emailLower', lowerEmail);
        if (byEmailLower) return byEmailLower;
        const byLower = await queryField('email', lowerEmail);
        if (byLower) return byLower;
        if (clean !== lowerEmail) {
          const byExact = await queryField('email', clean);
          if (byExact) return byExact;
        }
        const upperEmail = clean.toUpperCase();
        if (upperEmail !== clean && upperEmail !== lowerEmail) {
          const byUpper = await queryField('email', upperEmail);
          if (byUpper) return byUpper;
        }
        return findLocalUserByIdentifier(target.users, clean);
      }

      if (cleanDigits.length >= 10) {
        const last10 = cleanDigits.slice(-10);
        const byMobile = await queryField('mobile', last10);
        if (byMobile) return byMobile;
        if (clean !== last10) {
          const byRawMobile = await queryField('mobile', clean);
          if (byRawMobile) return byRawMobile;
        }
        const byPrefixed = await queryField('mobile', `+91${last10}`);
        if (byPrefixed) return byPrefixed;
        return findLocalUserByIdentifier(target.users, clean);
      }

      const upperId = normalizeAuthUserId(clean);
      const byUserId = await queryField('userId', upperId);
      if (byUserId) return byUserId;
      return findLocalUserByIdentifier(target.users, clean);
    }

    const colSnap = await colRef.get();
    const matchedEntries: Array<{ id: string; data: Partial<ServerUser> }> = [];
    colSnap.forEach((docSnap) => {
      matchedEntries.push({
        id: docSnap.id || '',
        data: docSnap.data() as Partial<ServerUser>,
      });
    });
    const matchedUsers: ServerUser[] = [];
    for (const entry of sortFirestoreUserEntries(matchedEntries)) {
      const applied = applyFirestoreUserRecord(target, entry.data);
      if (applied && doesUserMatchIdentifier(applied, clean)) {
        matchedUsers.push(applied);
      }
    }
    if (matchedUsers.length > 0) {
      return matchedUsers[matchedUsers.length - 1];
    }

    // Re-check local target in case a refreshed designated account matched
    return findLocalUserByIdentifier(target.users, clean);
  } catch (err) {
    logSafeFirestoreSyncError('auth_users identifier lookup', err);
    if (err instanceof FirestorePersistenceError) {
      throw err;
    }
    throw formatAdminFirestoreError('auth_users/lookup', err);
  }
}

const AUTH_HYDRATION_TTL_MS = 30_000;
const authHydrationPromises = new WeakMap<object, Promise<void>>();
const hydratedAuthTargets = new WeakSet<object>();
const hydratedAuthTimestamps = new WeakMap<object, number>();

export function invalidateAuthHydrationCache(target?: { users: ServerUser[] }): void {
  if (!target?.users) return;
  hydratedAuthTargets.delete(target.users);
  hydratedAuthTimestamps.delete(target.users);
  authHydrationPromises.delete(target.users);
}

export function isAuthStateHydrated(target: { users: ServerUser[] }): boolean {
  if (!hydratedAuthTargets.has(target.users)) return false;
  const ts = hydratedAuthTimestamps.get(target.users) ?? 0;
  return Date.now() - ts < AUTH_HYDRATION_TTL_MS;
}

export async function hydrateAuthStateFromFirebase(
  target: {
    users: ServerUser[];
    sessions: Map<string, ServerSession>;
    revokedTokenHashes?: Set<string>;
    authChallenges: Map<string, AuthChallenge>;
    otpChallenges?: Map<string, OtpChallenge>;
  },
  opts?: { timeoutMs?: number; force?: boolean }
): Promise<void> {
  if (!isFirebaseAdminActive() && !isAuthoritativeFirestoreRequired()) return;
  if (!getFirestoreTestAdapter()) {
    await preloadFirebaseAdminModules();
  }
  const activeTestAdapter = getFirestoreTestAdapter();
  const initRes = activeTestAdapter
    ? { enabled: true, firestore: activeTestAdapter }
    : ensureFirebaseAdminInitialized();
  if (!initRes.enabled || !initRes.firestore) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('auth hydration');
    }
    return;
  }
  const firestore = initRes.firestore;

  if (!opts?.force && isAuthStateHydrated(target)) {
    return;
  }
  const existingPromise = authHydrationPromises.get(target.users);
  if (existingPromise) return existingPromise;

  const timeoutMs = Math.max(4500, Number(opts?.timeoutMs ?? 15000));
  const promise = (async () => {
    try {
      const readAll = Promise.all([
        firestore.collection('auth_users').get(),
        firestore.collection('auth_sessions').get(),
        firestore.collection('auth_challenges').get(),
        target.otpChallenges ? firestore.collection('otp_challenges').get() : Promise.resolve(null),
      ]);

      const [uSnap, sSnap, cSnap, oSnap] = await Promise.race([
        readAll,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new FirestorePersistenceError(
                  `Firestore auth hydration timed out after ${timeoutMs}ms.`,
                  503,
                  'FIRESTORE_HYDRATION_TIMEOUT'
                )
              ),
            timeoutMs
          )
        ),
      ]);

      const rawUsers: Record<string, Partial<ServerUser>> = {};
      uSnap.forEach((d) => {
        rawUsers[d.id] = d.data() as Partial<ServerUser>;
      });

      const rawSessions: Record<string, ServerSession> = {};
      sSnap.forEach((d) => {
        rawSessions[d.id] = d.data() as ServerSession;
      });

      const rawChallenges: Record<string, AuthChallenge> = {};
      cSnap.forEach((d) => {
        rawChallenges[d.id] = d.data() as AuthChallenge;
      });

      const sortedUsers = sortFirestoreUserEntries(
        Object.entries(rawUsers).map(([id, data]) => ({ id, data }))
      );
      for (const entry of sortedUsers) {
        applyFirestoreUserRecord(target, entry.data);
      }

      const now = Date.now();
      for (const sess of Object.values(rawSessions)) {
        if (!sess?.tokenHash) continue;
        if (sess.status === 'ACTIVE' && Number(sess.expiresAt) > now && !target.revokedTokenHashes?.has(sess.tokenHash)) {
          target.sessions.set(sess.tokenHash, sess);
        } else {
          target.sessions.delete(sess.tokenHash);
          target.revokedTokenHashes?.add(sess.tokenHash);
        }
      }

      for (const ch of Object.values(rawChallenges)) {
        const meta = ch as AuthChallenge & { consumed?: boolean; status?: string };
        if (!meta?.id) continue;
        if (meta.consumed === true || meta.status === 'CONSUMED') {
          target.authChallenges.delete(meta.id);
          continue;
        }
        if (Number(meta.expiresAt) > now) {
          target.authChallenges.set(meta.id, meta);
        }
      }

      if (oSnap && target.otpChallenges) {
        oSnap.forEach((d) => {
          const ch = d.data() as OtpChallenge & { consumed?: boolean; status?: string };
          if (!ch?.id) return;
          if (ch.consumed === true || ch.status === 'CONSUMED') {
            target.otpChallenges!.delete(ch.id);
            return;
          }
          if (Number(ch.expiresAt) > now) {
            target.otpChallenges!.set(ch.id, ch);
          }
        });
      }

      hydratedAuthTargets.add(target.users);
      hydratedAuthTimestamps.set(target.users, Date.now());
    } catch (err) {
      hydratedAuthTargets.delete(target.users);
      hydratedAuthTimestamps.delete(target.users);
      if (err instanceof FirestorePersistenceError) {
        throw err;
      }
      const formatted = formatAdminFirestoreError('auth hydration', err);
      console.error('[Firestore Auth Hydration Error]', formatted.message);
      throw new FirestorePersistenceError(formatted.message, 503, 'FIRESTORE_HYDRATION_FAILED');
    } finally {
      authHydrationPromises.delete(target.users);
    }
  })();

  authHydrationPromises.set(target.users, promise);
  return promise;
}

export async function verifyActiveSessionInFirebase(
  tokenHash: string,
  userId: string,
  deviceId?: string
): Promise<{
  checked: boolean;
  valid: boolean;
  reason?: string;
  remoteRole?: ServerUser['role'];
  remoteStatus?: ServerUser['status'];
  remotePasswordChangedAt?: string;
  remoteUpdatedAt?: string;
  remoteMustChangePassword?: boolean;
  remotePasswordMigrationRequired?: boolean;
  remoteIsFirstLogin?: boolean;
  remotePasswordChanged?: boolean;
  remotePasswordHash?: string;
  remotePasswordAlgo?: string;
  remotePasswordHistory?: string[];
}> {
  if (!getFirestoreTestAdapter()) {
    await preloadFirebaseAdminModules();
  }
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('session verification');
    }
    return { checked: false, valid: true };
  }
  const activeTestAdapter = getFirestoreTestAdapter();
  const firestore = activeTestAdapter ?? ensureFirebaseAdminInitialized().firestore;
  if (!firestore) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('session verification');
    }
    return { checked: false, valid: true };
  }
  const safeTokenKey = sanitizeKey(tokenHash);
  const upperUserId = normalizeAuthUserId(userId);
  const safeUserKey = sanitizeKey(upperUserId);
  const cleanDeviceId = (deviceId || '').trim();
  const [sessSnap, primaryUserSnap, deviceSnap] = await Promise.all([
    firestore.collection('auth_sessions').doc(safeTokenKey).get(),
    firestore.collection('auth_users').doc(safeUserKey).get(),
    cleanDeviceId
      ? firestore
          .collection('registeredDevices')
          .doc(sanitizeKey(`${userId}_${cleanDeviceId}`))
          .get()
      : Promise.resolve(null),
  ]);
  if (deviceSnap && deviceSnap.exists) {
    const dev = deviceSnap.data() as { verificationStatus?: string; deviceId?: string };
    if (dev.verificationStatus && dev.verificationStatus !== 'TRUSTED') {
      return {
        checked: true,
        valid: false,
        reason: `Device ${dev.deviceId || cleanDeviceId} is marked ${dev.verificationStatus}. Session terminated.`,
      };
    }
  }
  if (!sessSnap.exists) {
    return { checked: true, valid: false, reason: 'Session has been invalidated.' };
  }
  const sess = sessSnap.data() as Partial<ServerSession>;
  if (sess.userId && sess.userId.toUpperCase() !== userId.toUpperCase()) {
    return { checked: true, valid: false, reason: 'Session user binding mismatch.' };
  }
  if (sess.deviceId && (!cleanDeviceId || sess.deviceId !== cleanDeviceId)) {
    return { checked: true, valid: false, reason: 'Session device binding mismatch.' };
  }
  if (sess.status !== 'ACTIVE' || (typeof sess.expiresAt === 'number' && sess.expiresAt <= Date.now())) {
    return { checked: true, valid: false, reason: 'Session has been invalidated.' };
  }

  let resolvedUserData: Partial<ServerUser> | undefined = primaryUserSnap.exists
    ? (primaryUserSnap.data() as Partial<ServerUser>)
    : undefined;
  if (!resolvedUserData) {
    const fallbackIds: string[] = [];
    if (upperUserId === 'MC2627110001') {
      fallbackIds.push('MC262711001', SINGLE_DESIGNATED_ADMIN_UID);
    } else if (upperUserId === 'MC2627110002') {
      fallbackIds.push(SINGLE_DESIGNATED_MANAGER_UID);
    }
    const candidates: Array<{ id: string; data: Partial<ServerUser> }> = [];
    for (const fid of fallbackIds) {
      const snap = await firestore.collection('auth_users').doc(fid).get();
      if (snap.exists) {
        candidates.push({ id: snap.id || fid, data: snap.data() as Partial<ServerUser> });
      }
    }
    if (candidates.length > 0) {
      const sorted = sortFirestoreUserEntries(candidates);
      resolvedUserData = sorted[sorted.length - 1]?.data;
    }
  }

  if (resolvedUserData) {
    const u = resolvedUserData;
    if (u.status && u.status !== 'ACTIVE') {
      return {
        checked: true,
        valid: false,
        reason: 'User account is not active.',
        remoteRole: u.role,
        remoteStatus: u.status,
      };
    }
    const normalizedMustChange =
      typeof u.mustChangePassword === 'boolean' ? u.mustChangePassword : undefined;
    const explicitClear =
      normalizedMustChange === false &&
      u.passwordMigrationRequired !== true &&
      (u.passwordChanged === true || u.isFirstLogin !== true);
    return {
      checked: true,
      valid: true,
      remoteRole: u.role,
      remoteStatus: u.status,
      remotePasswordChangedAt: parseFirestoreIsoTimestamp(u.passwordChangedAt),
      remoteUpdatedAt: parseFirestoreIsoTimestamp(u.updatedAt),
      remoteMustChangePassword: normalizedMustChange,
      remotePasswordMigrationRequired:
        typeof u.passwordMigrationRequired === 'boolean'
          ? u.passwordMigrationRequired
          : explicitClear
            ? false
            : undefined,
      remoteIsFirstLogin:
        explicitClear && u.passwordChanged === true
          ? false
          : typeof u.isFirstLogin === 'boolean'
            ? u.isFirstLogin
            : explicitClear
              ? false
              : undefined,
      remotePasswordChanged:
        typeof u.passwordChanged === 'boolean'
          ? u.passwordChanged
          : explicitClear
            ? true
            : undefined,
      remotePasswordHash:
        typeof u.passwordHash === 'string' && u.passwordHash ? u.passwordHash : undefined,
      remotePasswordAlgo:
        typeof u.passwordAlgo === 'string' && u.passwordAlgo ? u.passwordAlgo : undefined,
      remotePasswordHistory: Array.isArray(u.passwordHistory)
        ? u.passwordHistory.filter((h): h is string => typeof h === 'string' && h.trim().length > 0).slice(0, 10)
        : undefined,
    };
  }
  return { checked: true, valid: true };
}

function isAdminDemoDoc(docId: string, data: Record<string, unknown>): boolean {
  const verStatus = String(data.verificationStatus ?? '').trim();
  const hasOtp =
    typeof data.mobileOtpVerifiedAt === 'string' && data.mobileOtpVerifiedAt.trim().length > 0;
  const hasLockedConsent =
    Array.isArray(data.consents) &&
    data.consents.some((c: unknown) => Boolean((c as { locked?: boolean })?.locked));
  const hasPhoto = Boolean(data.photoNicVerified === true || data.photoDownloadURL || data.photoUrl);
  if (
    hasOtp ||
    hasLockedConsent ||
    hasPhoto ||
    verStatus === 'Fully Verified' ||
    verStatus === 'OTP Verified'
  ) {
    return false;
  }

  const joined = [
    docId,
    data.customerId,
    data.fullName,
    data.name,
    data.customerName,
    data.mobile,
    data.phone,
    data.village,
    data.district,
    data.country,
    data.address,
    data.presentAddress,
    data.notes,
    data.summary,
  ]
    .map((v) => String(v ?? '').trim())
    .join(' ')
    .toLowerCase();

  if (joined.includes('+880') || joined.includes('dhaka') || joined.includes('bangladesh')) return true;
  if (
    joined.includes('rabiul sk') ||
    joined.includes('sultana khatun') ||
    joined.includes('9830100991') ||
    joined.includes('9830100992')
  ) {
    return true;
  }
  return /\b(demo|sample|dummy|fixture|test_seed|qa sandbox)\b/i.test(joined);
}

export async function purgeDemoDataFromFirebaseAdmin(options?: {
  demoOnly?: boolean;
}): Promise<{
  executed: boolean;
  deletedDocs: number;
  reason?: string;
}> {
  if (!options || options.demoOnly !== true) {
    throw new Error('DESTRUCTIVE_PURGE_BLOCKED: Prohibited non-demo purge from Firebase Admin.');
  }
  if (isTestRuntimeWithoutEmulator()) {
    return { executed: true, deletedDocs: 0 };
  }
  const demoOnly = true;
  const firestore = await requireAdminFirestore('purge demo data');
  let deletedDocs = 0;

  const collectionsToClear = [
    'customers',
    'erp_customers',
    'applications',
    'payments',
    'expenses',
    'refunds',
    'dailyCashClosings',
    'cscOrders',
    'pvcOrders',
    'cscGrievances',
    'cscDocuments',
    'annapurnaCases',
    'wholesaleShops',
    'managerServiceAssignments',
    'staffServiceRequests',
    'staffServicePermissions',
    'serviceApprovalLogs',
    'securityLogs',
    'auditLogs',
    'notifications',
    'appointments',
    'auth_challenges',
    'auth_audit_logs',
  ];
  for (const colName of collectionsToClear) {
    const snap = await firestore.collection(colName).get();
    if (!snap.empty) {
      for (const d of snap.docs) {
        if (demoOnly && !isAdminDemoDoc(d.id, d.data() as Record<string, unknown>)) {
          continue;
        }
        await d.ref.delete();
        deletedDocs += 1;
      }
    }
  }
  if (!demoOnly) {
    const authUsersSnap = await firestore.collection('auth_users').get();
    for (const d of authUsersSnap.docs) {
      if (d.id !== 'MC2627110001' && d.id !== 'MC2627110002') {
        await d.ref.delete();
        deletedDocs += 1;
      }
    }
  }

  return { executed: true, deletedDocs };
}

export function buildAdminCustomerRecord(c: ErpCustomer): Record<string, unknown> {
  const rawPhotoCandidate = String(c.photoDownloadURL || c.photoUrl || '').trim();
  const cleanUrl = isSafeCustomerPhotoUrl(rawPhotoCandidate, {
    allowLegacyBase64: true,
    allowLocalAssets: true,
  })
    ? rawPhotoCandidate
    : '';
  return {
    id: c.id,
    customerId: c.customerId,
    referenceNo: c.referenceNo || `MCR-${c.customerId.replace(/^MCC-/, '')}`,
    fullName: c.fullName,
    name: c.fullName,
    fatherOrHusbandName: c.fatherOrHusbandName || '',
    dob: c.dob || '',
    gender: c.gender || 'Male',
    mobile: c.mobile,
    whatsapp: c.whatsapp || c.mobile,
    email: c.email || '',
    aadhaarLast4: c.aadhaarLast4 || '',
    aadhaarMasked: c.aadhaarLast4 ? `XXXX-XXXX-${c.aadhaarLast4}` : '',
    panNumber: c.panNumber || '',
    pan: c.panNumber || '',
    voterId: c.voterId || '',
    village: c.village || '',
    postOffice: c.postOffice || '',
    policeStation: c.policeStation || '',
    ...(c.areaType ? { areaType: c.areaType } : {}),
    ...(c.blockMunicipalityId ? { blockMunicipalityId: c.blockMunicipalityId } : {}),
    ...(c.blockMunicipality ? { blockMunicipality: c.blockMunicipality } : {}),
    ...(c.wardId ? { wardId: c.wardId } : {}),
    ...(c.wardNo ? { wardNo: c.wardNo } : {}),
    ...(c.wardId ? { wardId: c.wardId } : {}),
    ...(c.wardNo ? { wardNo: c.wardNo } : {}),
    district: c.district || 'Murshidabad',
    country: c.country || 'India',
    pinCode: c.pinCode || '',
    presentAddress: c.presentAddress || '',
    permanentAddress: c.permanentAddress || '',
    sameAsPresent: c.sameAsPresent !== false,
    photoStoragePath: c.photoStoragePath || '',
    photoDownloadURL: cleanUrl,
    photoUrl: cleanUrl,
    photoNicVerified:
      typeof c.photoNicVerified === 'boolean' ? c.photoNicVerified : Boolean(cleanUrl),
    photoNicVerifiedAt: c.photoNicVerifiedAt ?? null,
    photoNicVerifiedBy: c.photoNicVerifiedBy ?? null,
    segment: c.segment || 'Regular',
    crmTag: c.crmTag || 'New',
    status: c.status || 'Active',
    verificationStatus: c.verificationStatus || 'Unverified',
    mobileOtpVerifiedAt: c.mobileOtpVerifiedAt ?? null,
    consents: Array.isArray(c.consents) ? c.consents : [],
    consentHistory: Array.isArray(c.consentHistory) ? c.consentHistory : [],
    contactHistory: Array.isArray(c.contactHistory) ? c.contactHistory : [],
    notesAndFollowUps: Array.isArray(c.notesAndFollowUps) ? c.notesAndFollowUps : [],
    statusHistory: Array.isArray(c.statusHistory) ? c.statusHistory : [],
    mergedFromCustomerIds: Array.isArray(c.mergedFromCustomerIds) ? c.mergedFromCustomerIds : [],
    mergedIntoCustomerId: c.mergedIntoCustomerId || null,
    mergedAt: c.mergedAt || null,
    isArchived: Boolean(c.isArchived || c.deletedAt),
    deletedAt: c.deletedAt ?? null,
    deletedBy: c.deletedBy ?? null,
    createdBy: c.createdBy || 'SYSTEM',
    createdAt: c.createdAt || new Date().toISOString(),
    updatedAt: c.updatedAt || new Date().toISOString(),
  };
}

let erpCustHydrationPromise: Promise<void> | null = null;

export async function syncErpCustomerToFirebase(customer: ErpCustomer): Promise<void> {
  if (!customer?.customerId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('erp customer write');
  const safeId = sanitizeKey(customer.customerId);
  const payload = stripUndefinedDeep({ ...customer }) as Record<string, unknown>;
  try {
    await firestore.collection('erp_customers').doc(safeId).set(payload, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`erp_customers/${safeId}`, err);
  }
}

export async function deleteErpCustomerFromFirebaseAdmin(customerId: string): Promise<void> {
  if (!customerId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('erp customer delete');
  const safeId = sanitizeKey(customerId);
  try {
    await Promise.all([
      firestore.collection('erp_customers').doc(safeId).delete(),
      firestore.collection('customers').doc(safeId).delete(),
      firestore.collection('erp_customer_tombstones').doc(safeId).set({
        customerId,
        deletedAt: new Date().toISOString(),
      }),
    ]);
  } catch (err) {
    throw formatAdminFirestoreError(`delete customer ${safeId}`, err);
  }
}

export async function deleteErpApplicationCascadeFromFirebaseAdmin(params: {
  applicationNo: string;
  transactionIds?: string[];
  receiptNos?: string[];
  invoiceNos?: string[];
  upiRefs?: string[];
  extRefs?: string[];
  documentIds?: string[];
  deliveryDocIds?: string[];
  refundIds?: string[];
  correctionIds?: string[];
  promiseIds?: string[];
  recoveryFollowUpIds?: string[];
  reminderIds?: string[];
  paymentAuditIds?: string[];
  incomeNos?: string[];
  feedbackDocIds?: string[];
  notificationDocIds?: string[];
  pvcOrderIds?: string[];
  scratchCardIds?: string[];
  referralEarningIds?: string[];
  rewardLedgerIds?: string[];
  voucherNos?: string[];
}): Promise<void> {
  const appNo = String(params.applicationNo || '').trim();
  if (!appNo || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('erp application permanent delete');
  const safeAppNo = sanitizeKey(appNo);
  const FINANCIAL_UNIQUE_REFS_COLLECTION = 'financialUniqueRefs';

  try {
    const deleteRefs = new Map<string, ReturnType<ReturnType<Firestore['collection']>['doc']>>();
    const queueDocDelete = (col: string, rawId: string) => {
      const cleanId = sanitizeKey(String(rawId || '').trim());
      if (!cleanId) return;
      deleteRefs.set(`${col}/${cleanId}`, firestore.collection(col).doc(cleanId));
    };
    const queueUniqueRefDelete = (namespace: string, rawKey?: string) => {
      const key = String(rawKey || '').trim().toLowerCase();
      if (!key) return;
      const cleanKey = sanitizeKey(`${namespace}__${key}`);
      if (!cleanKey) return;
      deleteRefs.set(
        `${FINANCIAL_UNIQUE_REFS_COLLECTION}/${cleanKey}`,
        firestore.collection(FINANCIAL_UNIQUE_REFS_COLLECTION).doc(cleanKey)
      );
    };

    queueDocDelete('applications', safeAppNo);

    const txnIdSet = new Set((params.transactionIds ?? []).map((v) => sanitizeKey(v)).filter(Boolean));
    const receiptIdSet = new Set((params.receiptNos ?? []).map((v) => sanitizeKey(v)).filter(Boolean));
    const invoiceIdSet = new Set(
      [...(params.invoiceNos ?? []), `INV-${appNo}`].map((v) => sanitizeKey(v)).filter(Boolean)
    );
    const pvcOrderIdSet = new Set((params.pvcOrderIds ?? []).map((v) => sanitizeKey(v)).filter(Boolean));

    for (const id of params.transactionIds ?? []) queueDocDelete('payments', id);
    for (const id of params.receiptNos ?? []) {
      queueDocDelete('receipts', id);
      queueUniqueRefDelete('receipt_no', id);
    }
    for (const id of [...(params.invoiceNos ?? []), `INV-${appNo}`]) {
      queueDocDelete('invoices', id);
      queueUniqueRefDelete('invoice_no', id);
    }
    for (const ref of params.upiRefs ?? []) queueUniqueRefDelete('upi_ref', ref);
    for (const ref of params.extRefs ?? []) queueUniqueRefDelete('payment_ext_ref', ref);
    for (const id of params.refundIds ?? []) {
      queueDocDelete('refunds', id);
      queueUniqueRefDelete('refund_id', id);
    }
    for (const id of params.documentIds ?? []) queueDocDelete('uploadedDocuments', id);
    for (const id of params.deliveryDocIds ?? []) queueDocDelete('deliveryRecords', id);
    for (const id of params.correctionIds ?? []) queueDocDelete('masterSettings', `paymentCorrection:${id}`);
    for (const id of params.promiseIds ?? []) queueDocDelete('masterSettings', `customerPromise:${id}`);
    for (const id of params.recoveryFollowUpIds ?? []) queueDocDelete('masterSettings', `recoveryFollowUp:${id}`);
    for (const id of params.reminderIds ?? []) queueDocDelete('masterSettings', `reminderEvent:${id}`);
    for (const id of params.paymentAuditIds ?? []) queueDocDelete('masterSettings', `paymentAuditLog:${id}`);
    for (const id of params.incomeNos ?? []) queueDocDelete('income', id);
    for (const id of params.feedbackDocIds ?? []) queueDocDelete('feedbacks', id);
    for (const id of params.notificationDocIds ?? []) queueDocDelete('notifications', id);
    for (const id of params.pvcOrderIds ?? []) queueDocDelete('pvcOrders', id);
    for (const id of params.scratchCardIds ?? []) queueDocDelete('rewardScratchCards', id);
    for (const id of params.referralEarningIds ?? []) queueDocDelete('rewardReferralEarnings', id);
    for (const id of params.rewardLedgerIds ?? []) queueDocDelete('rewardLedger', id);
    for (const id of params.voucherNos ?? []) queueDocDelete('financeVouchers', id);

    // Query Firestore directly by applicationNo so orphan/legacy MCI/MCR or doc records
    // not present in in-memory arrays are also permanently removed.
    const isSafeOrphanFinancialDoc = (docId: string, data: Record<string, unknown>, idSet: Set<string>) => {
      if (idSet.has(sanitizeKey(docId))) return true;
      const amt = Number(data.amount ?? data.totalAmount ?? data.paidAmount ?? 0);
      const status = String(data.status ?? data.verificationStatus ?? '').trim();
      const isVoided = Boolean(data.isVoided);
      return (
        !Number.isFinite(amt) ||
        amt <= 0 ||
        isVoided ||
        ['Pending Verification', 'Pending', 'Rejected', 'Voided', 'Unpaid', 'Cancelled'].includes(status)
      );
    };

    const queryCols = [
      'payments',
      'receipts',
      'invoices',
      'uploadedDocuments',
      'deliveryRecords',
      'refunds',
      'feedbacks',
      'notifications',
      'income',
      'rewardScratchCards',
      'rewardReferralEarnings',
      'rewardLedger',
    ] as const;

    const [colSnaps, pvcSnap] = await Promise.all([
      Promise.all(queryCols.map((col) => firestore.collection(col).where('applicationNo', '==', appNo).get())),
      firestore.collection('pvcOrders').where('parentApplicationNo', '==', appNo).get(),
    ]);

    colSnaps.forEach((snap, idx) => {
      const col = queryCols[idx];
      snap.forEach((d) => {
        const data = (d.data() || {}) as Record<string, unknown>;
        if (col === 'payments' && !isSafeOrphanFinancialDoc(d.id, data, txnIdSet)) return;
        if (col === 'receipts' && !isSafeOrphanFinancialDoc(d.id, data, receiptIdSet)) return;
        if (col === 'invoices' && !isSafeOrphanFinancialDoc(d.id, data, invoiceIdSet)) return;
        if (col === 'refunds') {
          const rAmt = Number(data.refundAmount ?? 0);
          if (String(data.status ?? '') === 'Processed' && rAmt > 0) return;
        }
        if (col === 'income') {
          const iAmt = Number(data.amount ?? 0);
          if (String(data.status ?? '') === 'Approved' && iAmt > 0) return;
        }
        deleteRefs.set(`${col}/${d.id}`, d.ref);
        if (typeof data.receiptNo === 'string' && data.receiptNo.trim()) {
          queueUniqueRefDelete('receipt_no', data.receiptNo);
        }
        if (typeof data.invoiceNo === 'string' && data.invoiceNo.trim()) {
          queueUniqueRefDelete('invoice_no', data.invoiceNo);
        }
        if (typeof data.upiReference === 'string' && data.upiReference.trim()) {
          queueUniqueRefDelete('upi_ref', data.upiReference);
        }
      });
    });

    pvcSnap.forEach((d) => {
      if (pvcOrderIdSet.has(sanitizeKey(d.id))) {
        deleteRefs.set(`pvcOrders/${d.id}`, d.ref);
      }
    });

    const refsToDelete = Array.from(deleteRefs.values());
    const BATCH_LIMIT = 400;
    for (let i = 0; i < refsToDelete.length; i += BATCH_LIMIT) {
      const batch = firestore.batch();
      const chunk = refsToDelete.slice(i, i + BATCH_LIMIT);
      for (const ref of chunk) {
        batch.delete(ref);
      }
      await batch.commit();
    }
  } catch (err) {
    throw formatAdminFirestoreError(`delete application cascade ${safeAppNo}`, err);
  }
}

export async function hydrateErpCustomersFromFirebase(target: {
  customers: ErpCustomer[];
  deletedCustomerIds: Set<string>;
  seedSequence?: (customerId: string) => void;
}): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  if (erpCustHydrationPromise) return erpCustHydrationPromise;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;

  erpCustHydrationPromise = (async () => {
    try {
      const tombIds = new Set<string>();
      const rawCustomers: Array<Record<string, unknown>> = [];

      const [cSnap, pubSnap, tSnap] = await Promise.all([
        firestore.collection('erp_customers').get(),
        firestore.collection('customers').get(),
        firestore.collection('erp_customer_tombstones').get(),
      ]);
      tSnap.forEach((d) => {
        const data = d.data() as { customerId?: string };
        tombIds.add(data?.customerId || d.id);
      });
      cSnap.forEach((d) => rawCustomers.push(d.data() as Record<string, unknown>));
      pubSnap.forEach((d) => rawCustomers.push({ customerId: d.id, ...(d.data() as Record<string, unknown>) }));

      for (const tid of tombIds) {
        target.deletedCustomerIds.add(tid);
      }

      for (const rec of rawCustomers) {
        const cid = String(rec.customerId || '').trim();
        if (!cid || target.deletedCustomerIds.has(cid)) continue;
        target.seedSequence?.(cid);
        const existing = target.customers.find((c) => c.customerId === cid);
        if (!existing) {
          const fullName = String(rec.fullName || rec.name || '').trim();
          const mobile = String(rec.mobile || '').trim();
          if (!fullName || !mobile) continue;
          const deletedAt = typeof rec.deletedAt === 'string' && rec.deletedAt ? rec.deletedAt : null;
          const rawHydratedVerification =
            String(rec.verificationStatus) === 'OTP Verified'
              ? 'Fully Verified'
              : String(rec.verificationStatus || '');
          const baseHydratedCustomer: ErpCustomer = {
            id: Number(rec.id || target.customers.length + 1),
            customerId: cid,
            referenceNo: String(rec.referenceNo || `MCR-${cid.replace(/^MCC-/, '')}`),
            fullName,
            fatherOrHusbandName: String(rec.fatherOrHusbandName || ''),
            dob: String(rec.dob || ''),
            gender: (['Male', 'Female', 'Other'].includes(String(rec.gender)) ? rec.gender : 'Male') as ErpCustomer['gender'],
            mobile,
            whatsapp: String(rec.whatsapp || mobile),
            email: String(rec.email || ''),
            aadhaarLast4: typeof rec.aadhaarLast4 === 'string' && rec.aadhaarLast4 ? rec.aadhaarLast4 : undefined,
            panNumber: typeof rec.panNumber === 'string' && rec.panNumber ? rec.panNumber : undefined,
            voterId: typeof rec.voterId === 'string' && rec.voterId ? rec.voterId : undefined,
            village: String(rec.village || 'Local Area'),
            postOffice: String(rec.postOffice || ''),
            policeStation: String(rec.policeStation || ''),
            district: String(rec.district || 'Murshidabad'),
            pinCode: String(rec.pinCode || ''),
            presentAddress: String(rec.presentAddress || ''),
            permanentAddress: String(rec.permanentAddress || ''),
            sameAsPresent: rec.sameAsPresent !== false,
            photoStoragePath: typeof rec.photoStoragePath === 'string' && rec.photoStoragePath ? rec.photoStoragePath : undefined,
            photoDownloadURL: typeof rec.photoDownloadURL === 'string' && rec.photoDownloadURL ? rec.photoDownloadURL : undefined,
            photoUrl: typeof rec.photoUrl === 'string' && rec.photoUrl ? rec.photoUrl : undefined,
            segment: (['Regular', 'General', 'VIP', 'Individual', 'Corporate', 'Government'].includes(String(rec.segment))
              ? rec.segment
              : 'Regular') as ErpCustomer['segment'],
            crmTag: ([
              'New',
              'Regular',
              'VIP',
              'Active',
              'Inactive',
              'Follow-up Required',
              'Pending Payment',
              'Service Completed',
            ].includes(String(rec.crmTag))
              ? rec.crmTag
              : 'New') as ErpCustomer['crmTag'],
            status: (['Active', 'Inactive', 'Blocked'].includes(String(rec.status)) ? rec.status : 'Active') as ErpCustomer['status'],
            verificationStatus: ([
              'Unverified',
              'Mobile Verified',
              'Consent Verified',
              'Fully Verified',
              'Verification Expired',
              'Re-verification Required',
            ].includes(rawHydratedVerification)
              ? rawHydratedVerification
              : 'Unverified') as ErpCustomer['verificationStatus'],
            mobileOtpVerifiedAt:
              typeof rec.mobileOtpVerifiedAt === 'string' && rec.mobileOtpVerifiedAt.trim().length > 0
                ? rec.mobileOtpVerifiedAt
                : null,
            consents: Array.isArray(rec.consents) ? (rec.consents as ErpCustomer['consents']) : [],
            consentHistory: Array.isArray(rec.consentHistory) ? (rec.consentHistory as ErpCustomer['consentHistory']) : [],
            contactHistory: Array.isArray(rec.contactHistory) ? (rec.contactHistory as ErpCustomer['contactHistory']) : [],
            notesAndFollowUps: Array.isArray(rec.notesAndFollowUps) ? (rec.notesAndFollowUps as ErpCustomer['notesAndFollowUps']) : [],
            statusHistory: Array.isArray(rec.statusHistory) ? (rec.statusHistory as ErpCustomer['statusHistory']) : [],
            isArchived: Boolean(rec.isArchived || deletedAt),
            deletedAt,
            deletedBy: typeof rec.deletedBy === 'string' ? rec.deletedBy : null,
            createdBy: String(rec.createdBy || 'SYSTEM'),
            createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
            updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
          };
          target.customers.push(
            isCustomerOtpConsentLocked(baseHydratedCustomer)
              ? applyPermanentOtpConsentLockToCustomer(baseHydratedCustomer)
              : baseHydratedCustomer
          );
        }
      }
    } catch (err) {
      erpCustHydrationPromise = null;
      console.error('[Firestore Customer Hydration Error]', formatAdminFirestoreError('customers hydrate', err).message);
    }
  })();

  return erpCustHydrationPromise;
}

// Legacy 900KB monolithic runtime snapshot retired in Phase 12.
// Operational state is persisted exclusively into dedicated per-entity Firestore collections via firestoreRepo.ts.
export async function syncFullRuntimeSnapshotToFirebase(_state: unknown): Promise<boolean> {
  return false;
}

export async function hydrateFullRuntimeSnapshotFromFirebase<T = Record<string, unknown>>(): Promise<T | null> {
  return null;
}

let appointmentHydrationPromise: Promise<void> | null = null;

export async function syncAppointmentToFirebase(appointment: AppointmentRecord): Promise<void> {
  if (!appointment?.appointmentId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('appointment write');
  const safeId = sanitizeKey(appointment.appointmentId);
  try {
    const { trackingTokenHash: _omitHash, ...safePayload } = appointment;
    await firestore.collection('appointments').doc(safeId).set(safePayload, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`appointments/${safeId}`, err);
  }
}

export async function deleteAppointmentFromFirebaseAdmin(appointmentId: string): Promise<void> {
  if (!appointmentId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('appointment delete');
  const safeId = sanitizeKey(appointmentId);
  try {
    await firestore.collection('appointments').doc(safeId).delete();
  } catch (err) {
    throw formatAdminFirestoreError(`appointments delete ${safeId}`, err);
  }
}

export async function hydrateAppointmentsFromFirebase(target: {
  appointments: AppointmentRecord[];
  seedTokenSequence?: (appointmentDate: string, seq: number) => void;
}): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  if (appointmentHydrationPromise) return appointmentHydrationPromise;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;

  appointmentHydrationPromise = (async () => {
    try {
      const snap = await firestore.collection('appointments').get();
      if (snap.empty) return;
      const byId = new Map<string, AppointmentRecord>();
      for (const existing of target.appointments) {
        if (existing?.appointmentId) {
          byId.set(existing.appointmentId, existing);
        }
      }
      let mergedCount = 0;
      snap.forEach((d) => {
        const raw = d.data() as Partial<AppointmentRecord> | undefined;
        const appointmentId = String(raw?.appointmentId || d.id || '').trim();
        if (!appointmentId || !raw?.appointmentDate || !raw?.slotStartTime || !raw?.mobile) {
          return;
        }
        const record: AppointmentRecord = {
          ...(raw as AppointmentRecord),
          appointmentId,
          createdAt:
            typeof raw.createdAt === 'string' && raw.createdAt
              ? raw.createdAt
              : new Date().toISOString(),
          updatedAt:
            typeof raw.updatedAt === 'string' && raw.updatedAt
              ? raw.updatedAt
              : typeof raw.createdAt === 'string' && raw.createdAt
                ? raw.createdAt
                : new Date().toISOString(),
        };
        const current = byId.get(appointmentId);
        if (!current || String(record.updatedAt).localeCompare(String(current.updatedAt || '')) > 0) {
          byId.set(appointmentId, record);
          mergedCount += 1;
        }
        if (record.appointmentDate && Number(record.tokenSequence) > 0) {
          target.seedTokenSequence?.(record.appointmentDate, Number(record.tokenSequence));
        }
      });
      if (mergedCount > 0) {
        const merged = Array.from(byId.values()).sort((a, b) =>
          String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
        );
        target.appointments.splice(0, target.appointments.length, ...merged);
      }
    } catch (err) {
      appointmentHydrationPromise = null;
      console.error('[Firestore Appointments Hydration Error]', formatAdminFirestoreError('appointments hydrate', err).message);
    }
  })();

  return appointmentHydrationPromise;
}

export async function syncAppointmentSettingsToFirebase(settings: AppointmentSettings): Promise<void> {
  if (!settings || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('appointment settings write');
  const now = settings.updatedAt || new Date().toISOString();
  try {
    await firestore
      .collection('settings')
      .doc('appointmentSettings')
      .set(
        stripUndefinedDeep({
          ...settings,
          settingKey: 'appointmentSettings',
          updatedByUid: 'SYSTEM',
          createdAt: now,
          updatedAt: now,
        }),
        { merge: true }
      );
  } catch (err) {
    throw formatAdminFirestoreError('settings/appointmentSettings', err);
  }
}

export async function hydrateAppointmentSettingsFromFirebase(target: {
  appointmentSettings: AppointmentSettings;
}): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;
  try {
    let snap = await firestore.collection('settings').doc('appointmentSettings').get();
    if (!snap.exists) {
      // Non-destructive read-only fallback for pre-Phase-12 production settings docs
      snap = await firestore.collection('system_runtime_state').doc('appointment_settings_v1').get();
    }
    if (!snap.exists) return;
    const raw = snap.data() as Partial<AppointmentSettings> | undefined;
    if (!raw || typeof raw !== 'object') return;
    target.appointmentSettings = {
      ...target.appointmentSettings,
      ...raw,
      workingDays:
        Array.isArray(raw.workingDays) && raw.workingDays.length > 0
          ? raw.workingDays
          : target.appointmentSettings.workingDays,
      holidays: Array.isArray(raw.holidays) ? raw.holidays : target.appointmentSettings.holidays,
      perServiceSettings:
        raw.perServiceSettings && typeof raw.perServiceSettings === 'object'
          ? raw.perServiceSettings
          : target.appointmentSettings.perServiceSettings,
    };
  } catch (err) {
    console.error('[Firestore Appointment Settings Hydration Error]', formatAdminFirestoreError('appointment settings hydrate', err).message);
  }
}

const phase03IntegrationsInFlight = new WeakMap<object, Promise<boolean>>();
const phase03IntegrationsLastHydratedAt = new WeakMap<object, number>();
const PHASE03_INTEGRATIONS_HYDRATE_TTL_MS = 15_000;

export function markPhase03IntegrationsFresh(target: object): void {
  phase03IntegrationsLastHydratedAt.set(target, Date.now());
}

export async function hydratePhase03IntegrationsFromFirebase(
  target: {
    hydrateIntegrationsSnapshot: (snapshot?: any) => void;
    maintenanceSettings: Record<string, unknown> | any;
  },
  opts?: { force?: boolean; ttlMs?: number }
): Promise<boolean> {
  if (isTestRuntimeWithoutEmulator()) {
    return false;
  }
  await preloadFirebaseAdminModules();
  if (!isFirebaseAdminActive()) {
    return false;
  }
  const ttlMs = Math.max(0, Number(opts?.ttlMs ?? PHASE03_INTEGRATIONS_HYDRATE_TTL_MS));
  const lastAt = phase03IntegrationsLastHydratedAt.get(target) ?? 0;
  if (!opts?.force && lastAt > 0 && Date.now() - lastAt < ttlMs) {
    return true;
  }
  const existing = phase03IntegrationsInFlight.get(target);
  if (existing) {
    return existing;
  }
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) {
    return false;
  }
  const promise = (async () => {
    try {
      const [intSnap, maintSnap] = await Promise.all([
        firestore.collection('masterSettings').doc('integrationsConfig').get(),
        firestore.collection('masterSettings').doc('maintenanceSettings').get(),
      ]);
      let hydrated = false;
      if (intSnap.exists) {
        const intData = intSnap.data();
        if (intData && typeof intData === 'object') {
          target.hydrateIntegrationsSnapshot(intData as Record<string, unknown>);
          hydrated = true;
        }
      }
      if (maintSnap.exists) {
        const maintData = maintSnap.data();
        if (maintData && typeof maintData === 'object') {
          target.maintenanceSettings = {
            ...(target.maintenanceSettings || {}),
            ...maintData,
          };
          hydrated = true;
        }
      }
      phase03IntegrationsLastHydratedAt.set(target, Date.now());
      return hydrated;
    } catch (err) {
      logSafeFirestoreSyncError('phase03 integrations hydrate', err);
      return false;
    } finally {
      phase03IntegrationsInFlight.delete(target);
    }
  })();
  phase03IntegrationsInFlight.set(target, promise);
  return promise;
}

export async function syncDeletedServiceToFirebase(
  serviceId: string,
  serviceCode: string,
  serviceName?: string
): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('deleted_services write');
  const safeId = sanitizeKey(serviceId || serviceCode);
  const cleanName = typeof serviceName === 'string' ? serviceName.trim() : '';
  try {
    await firestore.collection('deleted_services').doc(safeId).set({
      serviceId,
      serviceCode,
      ...(cleanName ? { serviceName: cleanName } : {}),
      deletedAt: new Date().toISOString(),
    });
  } catch (err) {
    throw formatAdminFirestoreError(`deleted_services/${safeId}`, err);
  }
}

export async function deleteDeletedServiceFromFirebase(serviceId: string, serviceCode: string): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('deleted_services delete');
  const safeId = sanitizeKey(serviceId || serviceCode);
  try {
    await firestore.collection('deleted_services').doc(safeId).delete();
  } catch (err) {
    throw formatAdminFirestoreError(`deleted_services delete ${safeId}`, err);
  }
}

export async function hydrateDeletedServicesFromFirebase(target: {
  deletedServiceIds: Set<string>;
  deletedServiceCodes: Set<string>;
  deletedServiceNames?: Set<string>;
}): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;
  try {
    const snap = await firestore.collection('deleted_services').get();
    snap.forEach((d) => {
      const data = d.data() as { serviceId?: string; serviceCode?: string; serviceName?: string };
      if (data?.serviceId) target.deletedServiceIds.add(data.serviceId);
      if (data?.serviceCode) target.deletedServiceCodes.add(data.serviceCode);
      if (data?.serviceName && target.deletedServiceNames) {
        const norm = data.serviceName.trim().replace(/\s+/g, ' ').toLowerCase();
        if (norm) target.deletedServiceNames.add(norm);
      }
      if (d.id) target.deletedServiceIds.add(d.id);
    });
  } catch (err) {
    console.error('[Firestore Deleted Services Hydration Error]', formatAdminFirestoreError('deleted_services hydrate', err).message);
  }
}

const BLOB_CHUNK_CHAR_LIMIT = 400_000;
const MAX_CHUNKED_BLOB_BYTES = 4_500_000;

function splitUtf8Chunks(serialized: string, maxBytesPerChunk = BLOB_CHUNK_CHAR_LIMIT): string[] {
  if (!serialized) return [];
  const effectiveMax = Math.max(16, Math.floor(maxBytesPerChunk));
  if (Buffer.byteLength(serialized, 'utf8') <= effectiveMax) {
    return [serialized];
  }
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < serialized.length) {
    let end = Math.min(serialized.length, cursor + effectiveMax);
    while (
      end > cursor + 1 &&
      Buffer.byteLength(serialized.slice(cursor, end), 'utf8') > effectiveMax
    ) {
      end -= Math.max(1, Math.floor((end - cursor) / 8));
    }
    if (end <= cursor) end = cursor + 1;
    chunks.push(serialized.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}

export async function syncReportArchiveBlobToFirebase(
  storageFileName: string,
  encryptedBlob: string,
  meta: Record<string, unknown>
): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('report archive write');
  const safeId = sanitizeKey(storageFileName);
  const now = new Date().toISOString();
  const totalBytes = Buffer.byteLength(encryptedBlob, 'utf8');
  if (totalBytes <= 0 || totalBytes > MAX_CHUNKED_BLOB_BYTES) {
    throw new FirestorePersistenceError(
      `Report archive ${storageFileName} (${totalBytes} bytes) exceeds ${MAX_CHUNKED_BLOB_BYTES} byte Firestore limit (STORAGE_NOT_ENABLED).`,
      503,
      'STORAGE_NOT_ENABLED'
    );
  }
  const bundleSha256 = crypto.createHash('sha256').update(encryptedBlob, 'utf8').digest('hex');
  try {
    if (totalBytes <= BLOB_CHUNK_CHAR_LIMIT) {
      await firestore.collection('reportArchiveBlobs').doc(safeId).set({
        ...meta,
        storageFileName,
        encryptedBlob,
        sharded: false,
        chunkCount: 0,
        chunkIds: [],
        totalBytes,
        bundleSha256,
        updatedAt: now,
      });
      return;
    }

    const chunks = splitUtf8Chunks(encryptedBlob, BLOB_CHUNK_CHAR_LIMIT);
    const chunkIds = chunks.map((_, idx) => `${safeId}__chunk_${String(idx).padStart(4, '0')}`);
    for (let i = 0; i < chunks.length; i += 200) {
      const batch = firestore.batch();
      const slice = chunks.slice(i, i + 200);
      slice.forEach((chunkData, offset) => {
        const chunkIndex = i + offset;
        const chunkId = chunkIds[chunkIndex];
        batch.set(firestore.collection('reportArchiveBlobChunks').doc(chunkId), {
          parentId: safeId,
          storageFileName,
          chunkIndex,
          chunkCount: chunks.length,
          bundleSha256,
          chunkData,
          updatedAt: now,
        });
      });
      await batch.commit();
    }

    const cleanMeta = { ...meta };
    delete (cleanMeta as Record<string, unknown>).encryptedBlob;
    await firestore.collection('reportArchiveBlobs').doc(safeId).set({
      ...cleanMeta,
      storageFileName,
      encryptedBlob: null,
      sharded: true,
      chunkCollection: 'reportArchiveBlobChunks',
      chunkCount: chunks.length,
      chunkIds,
      totalBytes,
      bundleSha256,
      updatedAt: now,
    });
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw formatAdminFirestoreError(`reportArchiveBlobs/${safeId}`, err);
  }
}

export async function readReportArchiveBlobFromFirebase(storageFileName: string): Promise<string | null> {
  if (isTestRuntimeWithoutEmulator()) return null;
  const firestore = await requireAdminFirestore('report archive read');
  const safeId = sanitizeKey(storageFileName);
  try {
    const snap = await firestore.collection('reportArchiveBlobs').doc(safeId).get();
    if (!snap.exists) return null;
    const data = snap.data() as
      | {
          encryptedBlob?: string | null;
          storageObjectPath?: string;
          sharded?: boolean;
          chunkIds?: string[];
          chunkCount?: number;
          totalBytes?: number;
          bundleSha256?: string;
        }
      | undefined;
    if (typeof data?.encryptedBlob === 'string' && data.encryptedBlob && data.sharded !== true) {
      if (
        typeof data.totalBytes === 'number' &&
        Buffer.byteLength(data.encryptedBlob, 'utf8') !== data.totalBytes
      ) {
        throw new FirestorePersistenceError(
          `Archive byte length mismatch for ${storageFileName}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      if (typeof data.bundleSha256 === 'string' && data.bundleSha256) {
        const actual = crypto.createHash('sha256').update(data.encryptedBlob, 'utf8').digest('hex');
        if (actual !== data.bundleSha256) {
          throw new FirestorePersistenceError(
            `Archive SHA-256 verification failed for ${storageFileName}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
      }
      return data.encryptedBlob;
    }
    if (data?.sharded === true && Array.isArray(data.chunkIds) && data.chunkIds.length > 0) {
      if (typeof data.chunkCount === 'number' && data.chunkCount !== data.chunkIds.length) {
        throw new FirestorePersistenceError(
          `Archive chunkCount mismatch for ${storageFileName}.`,
          503,
          'FIRESTORE_CHUNK_ORDER_INVALID'
        );
      }
      const chunkSnaps = await Promise.all(
        data.chunkIds.map((cid) => firestore.collection('reportArchiveBlobChunks').doc(sanitizeKey(cid)).get())
      );
      const parts: string[] = [];
      const seenIdx = new Set<number>();
      for (let i = 0; i < chunkSnaps.length; i++) {
        const cSnap = chunkSnaps[i];
        if (!cSnap.exists) {
          throw new FirestorePersistenceError(
            `Missing archive chunk ${data.chunkIds[i]} for ${storageFileName}.`,
            503,
            'FIRESTORE_CHUNK_MISSING'
          );
        }
        const cData = cSnap.data() as { chunkData?: string; chunkIndex?: number; chunkCount?: number } | undefined;
        if (!cData || typeof cData.chunkData !== 'string') {
          throw new FirestorePersistenceError(
            `Corrupt archive chunk ${data.chunkIds[i]} for ${storageFileName}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
        if (typeof cData.chunkIndex === 'number') {
          if (seenIdx.has(cData.chunkIndex) || cData.chunkIndex !== i) {
            throw new FirestorePersistenceError(
              `Invalid archive chunk order (${cData.chunkIndex} != ${i}) for ${storageFileName}.`,
              503,
              'FIRESTORE_CHUNK_ORDER_INVALID'
            );
          }
          seenIdx.add(cData.chunkIndex);
        }
        if (typeof cData.chunkCount === 'number' && cData.chunkCount !== data.chunkIds.length) {
          throw new FirestorePersistenceError(
            `Archive chunk count metadata mismatch for ${storageFileName}.`,
            503,
            'FIRESTORE_CHUNK_ORDER_INVALID'
          );
        }
        parts.push(cData.chunkData);
      }
      const joined = parts.join('');
      if (
        typeof data.totalBytes === 'number' &&
        Buffer.byteLength(joined, 'utf8') !== data.totalBytes
      ) {
        throw new FirestorePersistenceError(
          `Reconstructed archive byte length mismatch for ${storageFileName}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      if (typeof data.bundleSha256 === 'string' && data.bundleSha256) {
        const actual = crypto.createHash('sha256').update(joined, 'utf8').digest('hex');
        if (actual !== data.bundleSha256) {
          throw new FirestorePersistenceError(
            `Reconstructed archive SHA-256 verification failed for ${storageFileName}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
      }
      return joined;
    }
    if (typeof data?.storageObjectPath === 'string' && data.storageObjectPath) {
      throw new FirestorePersistenceError(
        'Report archive resides in Firebase Storage which is currently disabled (STORAGE_NOT_ENABLED).',
        503,
        'STORAGE_NOT_ENABLED'
      );
    }
    return null;
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw formatAdminFirestoreError(`reportArchiveBlobs read ${safeId}`, err);
  }
}

export async function syncPhase08BackupBundleToFirebase(
  backupCode: string,
  serializedBundle: string,
  record: Record<string, unknown>
): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('phase08 backup write');
  const safeId = sanitizeKey(backupCode);
  const now = new Date().toISOString();
  const totalBytes = Buffer.byteLength(serializedBundle, 'utf8');
  if (totalBytes <= 0 || totalBytes > MAX_CHUNKED_BLOB_BYTES) {
    throw new FirestorePersistenceError(
      `Backup bundle ${backupCode} (${totalBytes} bytes) exceeds ${MAX_CHUNKED_BLOB_BYTES} byte Firestore limit (STORAGE_NOT_ENABLED).`,
      503,
      'STORAGE_NOT_ENABLED'
    );
  }
  const bundleSha256 = crypto.createHash('sha256').update(serializedBundle, 'utf8').digest('hex');
  try {
    if (totalBytes <= BLOB_CHUNK_CHAR_LIMIT) {
      await firestore.collection('phase08_backup_bundles').doc(safeId).set({
        backupCode,
        serializedBundle,
        sharded: false,
        chunkCount: 0,
        chunkIds: [],
        totalBytes,
        bundleSha256,
        record,
        updatedAt: now,
      });
      return;
    }

    const chunks = splitUtf8Chunks(serializedBundle, BLOB_CHUNK_CHAR_LIMIT);
    const chunkIds = chunks.map((_, idx) => `${safeId}__chunk_${String(idx).padStart(4, '0')}`);
    for (let i = 0; i < chunks.length; i += 200) {
      const batch = firestore.batch();
      const slice = chunks.slice(i, i + 200);
      slice.forEach((chunkData, offset) => {
        const chunkIndex = i + offset;
        const chunkId = chunkIds[chunkIndex];
        batch.set(firestore.collection('phase08_backup_bundle_chunks').doc(chunkId), {
          parentId: safeId,
          backupCode,
          chunkIndex,
          chunkCount: chunks.length,
          bundleSha256,
          chunkData,
          updatedAt: now,
        });
      });
      await batch.commit();
    }

    await firestore.collection('phase08_backup_bundles').doc(safeId).set({
      backupCode,
      serializedBundle: null,
      sharded: true,
      chunkCollection: 'phase08_backup_bundle_chunks',
      chunkCount: chunks.length,
      chunkIds,
      totalBytes,
      bundleSha256,
      record,
      updatedAt: now,
    });
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw formatAdminFirestoreError(`phase08_backup_bundles/${safeId}`, err);
  }
}

export async function readPhase08BackupBundleFromFirebase(backupCode: string): Promise<string | null> {
  if (isTestRuntimeWithoutEmulator()) return null;
  const firestore = await requireAdminFirestore('phase08 backup read');
  const safeId = sanitizeKey(backupCode);
  try {
    const snap = await firestore.collection('phase08_backup_bundles').doc(safeId).get();
    if (!snap.exists) return null;
    const data = snap.data() as
      | {
          serializedBundle?: string | null;
          storageObjectPath?: string;
          sharded?: boolean;
          chunkIds?: string[];
          chunkCount?: number;
          totalBytes?: number;
          bundleSha256?: string;
        }
      | undefined;
    if (typeof data?.serializedBundle === 'string' && data.serializedBundle && data.sharded !== true) {
      if (
        typeof data.totalBytes === 'number' &&
        Buffer.byteLength(data.serializedBundle, 'utf8') !== data.totalBytes
      ) {
        throw new FirestorePersistenceError(
          `Backup byte length mismatch for ${backupCode}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      if (typeof data.bundleSha256 === 'string' && data.bundleSha256) {
        const actual = crypto.createHash('sha256').update(data.serializedBundle, 'utf8').digest('hex');
        if (actual !== data.bundleSha256) {
          throw new FirestorePersistenceError(
            `Backup SHA-256 verification failed for ${backupCode}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
      }
      return data.serializedBundle;
    }
    if (data?.sharded === true && Array.isArray(data.chunkIds) && data.chunkIds.length > 0) {
      if (typeof data.chunkCount === 'number' && data.chunkCount !== data.chunkIds.length) {
        throw new FirestorePersistenceError(
          `Backup chunkCount mismatch for ${backupCode}.`,
          503,
          'FIRESTORE_CHUNK_ORDER_INVALID'
        );
      }
      const chunkSnaps = await Promise.all(
        data.chunkIds.map((cid) =>
          firestore.collection('phase08_backup_bundle_chunks').doc(sanitizeKey(cid)).get()
        )
      );
      const parts: string[] = [];
      const seenIdx = new Set<number>();
      for (let i = 0; i < chunkSnaps.length; i++) {
        const cSnap = chunkSnaps[i];
        if (!cSnap.exists) {
          throw new FirestorePersistenceError(
            `Missing encrypted backup chunk ${data.chunkIds[i]} for ${backupCode}.`,
            503,
            'FIRESTORE_CHUNK_MISSING'
          );
        }
        const cData = cSnap.data() as { chunkData?: string; chunkIndex?: number; chunkCount?: number } | undefined;
        if (!cData || typeof cData.chunkData !== 'string') {
          throw new FirestorePersistenceError(
            `Corrupt encrypted backup chunk ${data.chunkIds[i]} for ${backupCode}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
        if (typeof cData.chunkIndex === 'number') {
          if (seenIdx.has(cData.chunkIndex) || cData.chunkIndex !== i) {
            throw new FirestorePersistenceError(
              `Invalid backup chunk order (${cData.chunkIndex} != ${i}) for ${backupCode}.`,
              503,
              'FIRESTORE_CHUNK_ORDER_INVALID'
            );
          }
          seenIdx.add(cData.chunkIndex);
        }
        if (typeof cData.chunkCount === 'number' && cData.chunkCount !== data.chunkIds.length) {
          throw new FirestorePersistenceError(
            `Backup chunk count metadata mismatch for ${backupCode}.`,
            503,
            'FIRESTORE_CHUNK_ORDER_INVALID'
          );
        }
        parts.push(cData.chunkData);
      }
      const joined = parts.join('');
      if (
        typeof data.totalBytes === 'number' &&
        Buffer.byteLength(joined, 'utf8') !== data.totalBytes
      ) {
        throw new FirestorePersistenceError(
          `Reconstructed backup byte length mismatch for ${backupCode}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      if (typeof data.bundleSha256 === 'string' && data.bundleSha256) {
        const actual = crypto.createHash('sha256').update(joined, 'utf8').digest('hex');
        if (actual !== data.bundleSha256) {
          throw new FirestorePersistenceError(
            `Reconstructed backup SHA-256 verification failed for ${backupCode}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
      }
      return joined;
    }
    if (typeof data?.storageObjectPath === 'string' && data.storageObjectPath) {
      throw new FirestorePersistenceError(
        'Backup bundle resides in Firebase Storage which is currently disabled (STORAGE_NOT_ENABLED).',
        503,
        'STORAGE_NOT_ENABLED'
      );
    }
    return null;
  } catch (err) {
    if (err instanceof FirestorePersistenceError) throw err;
    throw formatAdminFirestoreError(`phase08_backup_bundles read ${safeId}`, err);
  }
}

export async function saveStoredMediaFileToFirebase(params: {
  storagePath: string;
  base64: string;
  contentType: string;
  originalName: string;
  fileSizeBytes: number;
  uploadedByUserId: string;
  customMetadata: Record<string, string>;
}): Promise<void> {
  const cleanB64 = String(params.base64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  const buffer = Buffer.from(cleanB64, 'base64');
  await uploadBufferToFirebaseStorage({
    storagePath: params.storagePath,
    buffer,
    contentType: params.contentType,
    originalName: params.originalName,
    uploadedByUserId: params.uploadedByUserId,
    customMetadata: params.customMetadata,
  });
}

export async function readStoredMediaFileFromFirebase(storagePath: string): Promise<{
  base64: string;
  contentType: string;
} | null> {
  const found = await downloadFileFromFirebaseStorage(storagePath);
  if (!found) return null;
  return {
    base64: found.buffer.toString('base64'),
    contentType: found.contentType,
  };
}

export async function syncNotificationToFirebase(
  notification: ErpNotificationDispatch & {
    notificationId?: string;
    recipientUid?: string;
    recipientUserId?: string;
    isRead?: boolean;
    readAt?: string | null;
    createdByUid?: string;
    updatedAt?: string;
  }
): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('notification write');
  const notificationId = String(
    notification.notificationId || `NOTIF-${notification.id}`
  ).trim();
  const safeId = sanitizeKey(notificationId);
  const now = notification.updatedAt || notification.createdAt || new Date().toISOString();
  try {
    await firestore
      .collection('notifications')
      .doc(safeId)
      .set(
        {
          notificationId,
          id: notification.id,
          applicationNo: notification.applicationNo || '',
          customerId: notification.customerId || notification.recipient || 'SYSTEM',
          channel: notification.channel || 'DASHBOARD',
          eventKey: notification.eventKey || 'SYSTEM_ALERT',
          recipient: notification.recipient || notification.customerId || 'SYSTEM',
          messagePreview: notification.messagePreview || '',
          consentChecked: Boolean(notification.consentChecked),
          consentGranted: Boolean(notification.consentGranted),
          status: notification.status || 'Delivered (Internal)',
          statusReason: notification.statusReason || '',
          recipientUid: notification.recipientUid || '',
          recipientUserId: notification.recipientUserId || '',
          isRead: Boolean(notification.isRead),
          readAt: notification.readAt ?? null,
          createdBy: notification.createdBy || 'SYSTEM',
          createdByUid: notification.createdByUid || notification.createdBy || 'SYSTEM',
          createdAt: notification.createdAt || now,
          updatedAt: now,
        },
        { merge: true }
      );
  } catch (err) {
    throw formatAdminFirestoreError(`notifications/${safeId}`, err);
  }
}

export async function markNotificationReadInFirebase(
  notificationId: string,
  readAt = new Date().toISOString()
): Promise<void> {
  if (!notificationId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('notification read update');
  const safeId = sanitizeKey(notificationId);
  try {
    await firestore.collection('notifications').doc(safeId).set(
      {
        notificationId,
        isRead: true,
        readAt,
        updatedAt: readAt,
      },
      { merge: true }
    );
  } catch (err) {
    throw formatAdminFirestoreError(`notifications read ${safeId}`, err);
  }
}

export async function markAllNotificationsReadInFirebase(
  notificationIds: string[],
  readAt = new Date().toISOString()
): Promise<void> {
  if (!notificationIds.length || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('notifications mark-all-read');
  try {
    const batch = firestore.batch();
    for (const notificationId of notificationIds.slice(0, 400)) {
      const safeId = sanitizeKey(notificationId);
      const ref = firestore.collection('notifications').doc(safeId);
      batch.set(
        ref,
        {
          notificationId,
          isRead: true,
          readAt,
          updatedAt: readAt,
        },
        { merge: true }
      );
    }
    await batch.commit();
  } catch (err) {
    throw formatAdminFirestoreError('notifications/mark-all-read', err);
  }
}

export async function syncRewardSettingsToFirebase(
  settings: RewardCampaignSettings
): Promise<void> {
  if (!settings || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('rewardSettings write');
  const safeId = sanitizeKey(settings.settingId || 'default');
  try {
    await firestore
      .collection('rewardSettings')
      .doc(safeId)
      .set(stripUndefinedDeep({ ...settings }) as Record<string, unknown>, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`rewardSettings/${safeId}`, err);
  }
}

export async function syncScratchCardToFirebase(card: ScratchCardRecord): Promise<void> {
  if (!card?.cardId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('rewardScratchCards write');
  const safeId = sanitizeKey(card.cardId);
  try {
    await firestore
      .collection('rewardScratchCards')
      .doc(safeId)
      .set(stripUndefinedDeep({ ...card }) as Record<string, unknown>, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`rewardScratchCards/${safeId}`, err);
  }
}

export async function syncReferralEarningToFirebase(
  earning: ReferralEarningRecord
): Promise<void> {
  if (!earning?.earningId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('rewardReferralEarnings write');
  const safeId = sanitizeKey(earning.earningId);
  try {
    await firestore
      .collection('rewardReferralEarnings')
      .doc(safeId)
      .set(stripUndefinedDeep({ ...earning }) as Record<string, unknown>, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`rewardReferralEarnings/${safeId}`, err);
  }
}

export async function syncRewardLedgerEntryToFirebase(
  entry: RewardLedgerEntry
): Promise<void> {
  if (!entry?.ledgerId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('rewardLedger write');
  const safeId = sanitizeKey(entry.ledgerId);
  try {
    await firestore
      .collection('rewardLedger')
      .doc(safeId)
      .set(stripUndefinedDeep({ ...entry }) as Record<string, unknown>, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`rewardLedger/${safeId}`, err);
  }
}

export async function syncRewardAuditLogToFirebase(
  audit: CampaignRateAuditRecord
): Promise<void> {
  if (!audit?.auditId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('rewardAuditLogs write');
  const safeId = sanitizeKey(audit.auditId);
  try {
    await firestore
      .collection('rewardAuditLogs')
      .doc(safeId)
      .set(stripUndefinedDeep({ ...audit }) as Record<string, unknown>, { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`rewardAuditLogs/${safeId}`, err);
  }
}

export async function syncBranchToFirebase(
  branch: BranchItem,
  actorUid = 'SYSTEM'
): Promise<void> {
  if (!branch?.branchCode || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('branches write');
  const safeId = sanitizeKey(branch.branchCode);
  const now = new Date().toISOString();
  try {
    await firestore
      .collection('branches')
      .doc(safeId)
      .set(
        {
          ...branch,
          recordId: branch.branchCode,
          businessId: branch.branchCode,
          createdByUid: actorUid,
          createdAt: now,
          updatedAt: now,
        },
        { merge: true }
      );
  } catch (err) {
    throw formatAdminFirestoreError(`branches/${safeId}`, err);
  }
}

export async function hydrateBranchesFromFirebase(target: { branches: BranchItem[] }): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;
  try {
    const snap = await firestore.collection('branches').get();
    const map = new Map<string, BranchItem>();
    target.branches.forEach((b) => map.set(b.branchCode, b));
    snap.forEach((d) => {
      const data = d.data() as Partial<BranchItem>;
      const code = String(data.branchCode || d.id || '').trim();
      if (!code) return;
      const item: BranchItem = {
        id: Number(data.id || map.size + 1),
        branchCode: code,
        name: String(data.name || code),
        address: String(data.address || ''),
        pinCode: String(data.pinCode || ''),
        isDefault: Boolean(data.isDefault),
        status: data.status === 'inactive' ? 'inactive' : 'active',
      };
      map.set(code, item);
    });
    target.branches.splice(0, target.branches.length, ...Array.from(map.values()));
  } catch (err) {
    console.error('[Firestore Branches Hydration Error]', formatAdminFirestoreError('branches hydrate', err).message);
  }
}

export async function hydrateNotificationsFromFirebase(target: { notifications: ErpNotificationDispatch[] }): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;
  try {
    const snap = await firestore.collection('notifications').get();
    const map = new Map<number, ErpNotificationDispatch>();
    target.notifications.forEach((n) => map.set(n.id, n));
    snap.forEach((d) => {
      const data = d.data() as Partial<ErpNotificationDispatch>;
      const id = Number(data.id || map.size + 1);
      map.set(id, { ...(data as ErpNotificationDispatch), id });
    });
    target.notifications.splice(0, target.notifications.length, ...Array.from(map.values()));
  } catch (err) {
    console.error('[Firestore Notifications Hydration Error]', formatAdminFirestoreError('notifications hydrate', err).message);
  }
}

export async function hydrateRewardsFromFirebase(target: {
  scratchCards?: ScratchCardRecord[];
  referralEarnings?: ReferralEarningRecord[];
  rewardSettings?: RewardCampaignSettings;
}): Promise<void> {
  if (isTestRuntimeWithoutEmulator()) return;
  await preloadFirebaseAdminModules();
  const { enabled, firestore } = ensureFirebaseAdminInitialized();
  if (!enabled || !firestore) return;
  try {
    if (target.scratchCards) {
      const snap = await firestore.collection('rewardScratchCards').get();
      const map = new Map<string, ScratchCardRecord>();
      target.scratchCards.forEach((c) => map.set(c.cardId, c));
      snap.forEach((d) => {
        const data = d.data() as Partial<ScratchCardRecord>;
        const id = String(data.cardId || d.id || '').trim();
        if (!id) return;
        map.set(id, { ...(data as ScratchCardRecord), cardId: id });
      });
      target.scratchCards.splice(0, target.scratchCards.length, ...Array.from(map.values()));
    }
    if (target.referralEarnings) {
      const snap = await firestore.collection('rewardReferralEarnings').get();
      const map = new Map<string, ReferralEarningRecord>();
      target.referralEarnings.forEach((e) => map.set(e.earningId, e));
      snap.forEach((d) => {
        const data = d.data() as Partial<ReferralEarningRecord>;
        const id = String(data.earningId || d.id || '').trim();
        if (!id) return;
        map.set(id, { ...(data as ReferralEarningRecord), earningId: id });
      });
      target.referralEarnings.splice(0, target.referralEarnings.length, ...Array.from(map.values()));
    }
  } catch (err) {
    console.error('[Firestore Rewards Hydration Error]', formatAdminFirestoreError('rewards hydrate', err).message);
  }
}

export function stripUndefinedDeep<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const obj = value as unknown as object;
  if (seen.has(obj)) {
    return seen.get(obj) as T;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(obj, out);
    for (let i = 0; i < value.length; i++) {
      out[i] = stripUndefinedDeep(value[i], seen);
    }
    return out as unknown as T;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Buffer !== 'undefined' && Buffer.isBuffer(value))
  ) {
    return value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Preserve Firestore special types (Timestamp, GeoPoint, DocumentReference, Bytes, FieldValue, VectorValue, FieldPath)
    return value;
  }
  const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
  seen.set(obj, out);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = stripUndefinedDeep(v, seen);
  }
  return out as T;
}

export async function syncAnnapurnaCaseToFirebase(record: AnnapurnaCaseRecord): Promise<void> {
  if (!record?.caseId || isTestRuntimeWithoutEmulator()) return;
  const firestore = await requireAdminFirestore('Annapurna case write');
  const safeId = sanitizeKey(record.caseId);
  try {
    await firestore
      .collection('annapurnaCases')
      .doc(safeId)
      .set(stripUndefinedDeep({ ...record }), { merge: true });
  } catch (err) {
    throw formatAdminFirestoreError(`annapurnaCases/${safeId}`, err);
  }
}

export async function hydrateAnnapurnaCasesFromFirebase(target: {
  cases: AnnapurnaCaseRecord[];
  seedFyCounter?: (fy: string, seq: number) => void;
  hydrateSnapshot: (snap: { cases: AnnapurnaCaseRecord[]; caseCounter: number; fyCounters?: Record<string, number> }) => void;
}): Promise<void> {
  try {
    const firestore = await getFirebaseAdminFirestore();
    if (!firestore) return;
    const snap = await firestore.collection('annapurnaCases').get();
    if (snap.empty) return;
    const map = new Map<string, AnnapurnaCaseRecord>();
    let maxCounter = 0;
    const fyCounters: Record<string, number> = {};
    for (const c of target.cases) {
      map.set(c.caseId, c);
    }
    for (const d of snap.docs) {
      const data = d.data() as AnnapurnaCaseRecord;
      if (!data?.caseId) continue;
      map.set(data.caseId, data);
      const fyMatch = /^ANN-(\d{4}-\d{2})-(\d+)$/.exec(data.caseId);
      if (fyMatch) {
        const fy = fyMatch[1];
        const seq = Number(fyMatch[2]) || 0;
        fyCounters[fy] = Math.max(fyCounters[fy] || 0, seq);
        maxCounter = Math.max(maxCounter, seq);
        target.seedFyCounter?.(fy, seq);
      } else {
        const match = /-(\d+)$/.exec(data.caseId);
        if (match) {
          maxCounter = Math.max(maxCounter, Number(match[1]) || 0);
        }
      }
    }
    target.hydrateSnapshot({
      cases: Array.from(map.values()).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      ),
      caseCounter: maxCounter,
      fyCounters,
    });
  } catch (err) {
    console.error(
      '[Firestore Annapurna Hydration Error]',
      formatAdminFirestoreError('annapurnaCases hydrate', err).message
    );
  }
}



