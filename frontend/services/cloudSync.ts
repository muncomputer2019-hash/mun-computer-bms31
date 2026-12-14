import { useSyncExternalStore } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { UserProfile } from '../modules/types';
import {
  auth,
  db,
  ensureBrowserLocalPersistence,
  extractFirebaseErrorCode,
  extractFriendlyErrorMessage,
  firebaseInitError,
  hasVerifiedFirebaseUser,
  isFirebaseConfigured,
  isRetryableFirestoreError,
  reloadCurrentFirebaseUser,
  sendCurrentUserEmailVerification,
  signOutFirebase,
  testConnection,
  waitForFirebaseAuthReady,
} from './firebase';
import {
  clearActiveCloudUserContext,
  setActiveCloudUserContext,
} from './firestoreAccess';
import {
  API_SYNC_TOPICS,
  emitApiSyncTopic,
  setActiveServerApiSession,
} from './realtimeApiSync';

export type CloudSyncStatus =
  | 'disabled'
  | 'connecting'
  | 'syncing'
  | 'connected'
  | 'offline'
  | 'error';

export type CloudAuthMode = 'verified' | 'unverified' | 'unauthenticated' | 'offline' | 'error' | 'disabled';

export type CloudWriteSkipReason = 'not-signed-in' | 'email-unverified' | 'firebase-unconfigured';

export type ModuleSyncPhase = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

export interface ModuleSyncState {
  moduleKey: string;
  phase: ModuleSyncPhase;
  count: number;
  errorCode: string | null;
  errorMessage: string | null;
  lastSyncedAt: string | null;
}

export interface CloudSyncSnapshot {
  configured: boolean;
  appAuthenticated: boolean;
  isAnonymous: boolean;
  emailVerified: boolean;
  authMode: CloudAuthMode;
  status: CloudSyncStatus;
  user: User | null;
  userUid: string | null;
  sessionUserId: string | null;
  userEmail: string | null;
  lastSyncedAt: string | null;
  lastCloudSkipReason: CloudWriteSkipReason | null;
  lastCloudWriteSynced: boolean | null;
  errorMessage: string | null;
  online: boolean;
  activeWrites: number;
}

const CORE_MANAGER_EMAIL = 'mamunreja482@gmail.com';
const CORE_ADMIN_EMAIL = 'sarminakhatun482@gmail.com';

export const CORE_USER_PROFILES = {
  ADMIN: {
    userId: 'MC2627110001',
    fullName: 'SARMINA KHATUN',
    role: 'ADMIN' as const,
    isMasterAdmin: true,
    mobile: '+919735407045',
    email: CORE_ADMIN_EMAIL,
    address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406',
    designation: 'Managing Director & System Owner',
    departmentCode: 'DEPT-ADMIN',
    joiningDate: '2026-01-01',
    branch: 'Main Service Center',
  },
  MANAGER: {
    userId: 'MC2627110002',
    fullName: 'MAMUN REJA',
    role: 'MANAGER' as const,
    isMasterAdmin: false,
    mobile: '+918101352105',
    email: CORE_MANAGER_EMAIL,
    address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406',
    designation: 'Center Operations Manager',
    departmentCode: 'DEPT-CSC',
    joiningDate: '2026-02-10',
    branch: 'Main Service Center',
  },
} as const;

function isVerifiedCoreAccount(user: User | null | undefined): boolean {
  if (!user || user.isAnonymous) return false;
  return Boolean(user.emailVerified);
}

export function resolveCanonicalCoreProfile(
  _uid?: string | null,
  email?: string | null,
  userId?: string | null
) {
  const cleanEmail = (email || '').trim().toLowerCase();
  const upperId = (userId || '').trim().toUpperCase();
  if (cleanEmail === CORE_MANAGER_EMAIL || upperId === 'MC2627110002') {
    return CORE_USER_PROFILES.MANAGER;
  }
  if (
    cleanEmail === CORE_ADMIN_EMAIL ||
    upperId === 'MC2627110001' ||
    upperId === 'MC262711001'
  ) {
    return CORE_USER_PROFILES.ADMIN;
  }
  return null;
}

const rawInitialFbUser = auth?.currentUser ?? null;
const initialFbUser = rawInitialFbUser && !rawInitialFbUser.isAnonymous ? rawInitialFbUser : null;
const initialOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
const initialConfigured = isFirebaseConfigured();

let snapshot: CloudSyncSnapshot = {
  configured: initialConfigured,
  appAuthenticated: false,
  isAnonymous: false,
  emailVerified: Boolean(initialFbUser?.emailVerified),
  authMode: !initialConfigured
    ? 'disabled'
    : !initialOnline
      ? 'offline'
      : initialFbUser
        ? isVerifiedCoreAccount(initialFbUser)
          ? 'verified'
          : 'unverified'
        : 'unauthenticated',
  status: !initialOnline ? 'offline' : initialFbUser ? 'connected' : 'connecting',
  user: initialFbUser,
  userUid: initialFbUser ? initialFbUser.uid : null,
  sessionUserId: null,
  userEmail: initialFbUser ? initialFbUser.email ?? null : null,
  lastSyncedAt: null,
  lastCloudSkipReason: null,
  lastCloudWriteSynced: null,
  errorMessage: firebaseInitError,
  online: initialOnline,
  activeWrites: 0,
};

const listeners = new Set<() => void>();
const moduleStates = new Map<string, ModuleSyncState>();
const moduleListeners = new Set<() => void>();
let monitorStarted = false;
let authResolved = false;
let currentAppUser: UserProfile | null = null;
let authUnSub: (() => void) | null = null;
let profileEnsuredForUid: string | null = null;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function notifyModules(): void {
  for (const listener of moduleListeners) {
    listener();
  }
}

export function reportModuleSyncState(
  moduleKey: string,
  state: Partial<ModuleSyncState> & { phase: ModuleSyncPhase }
): void {
  const prev = moduleStates.get(moduleKey);
  const next: ModuleSyncState = {
    moduleKey,
    phase: state.phase,
    count: state.count ?? prev?.count ?? 0,
    errorCode: state.errorCode !== undefined ? state.errorCode : state.phase === 'error' ? prev?.errorCode ?? null : null,
    errorMessage:
      state.errorMessage !== undefined
        ? state.errorMessage
        : state.phase === 'error'
          ? prev?.errorMessage ?? null
          : null,
    lastSyncedAt:
      state.phase === 'ready' || state.phase === 'empty'
        ? state.lastSyncedAt || new Date().toISOString()
        : prev?.lastSyncedAt ?? null,
  };
  moduleStates.set(moduleKey, next);
  notifyModules();
}

export function reportModuleSyncError(moduleKey: string, error: unknown): ModuleSyncState {
  const code = extractFirebaseErrorCode(error) || (snapshot.online ? 'unavailable' : 'offline');
  const message = extractFriendlyErrorMessage(error);
  reportModuleSyncState(moduleKey, {
    phase: 'error',
    errorCode: code,
    errorMessage: message,
  });
  return moduleStates.get(moduleKey)!;
}

export function getModuleSyncState(moduleKey: string): ModuleSyncState {
  return (
    moduleStates.get(moduleKey) || {
      moduleKey,
      phase: 'idle',
      count: 0,
      errorCode: null,
      errorMessage: null,
      lastSyncedAt: null,
    }
  );
}

export function subscribeModuleSyncStates(listener: () => void): () => void {
  moduleListeners.add(listener);
  return () => {
    moduleListeners.delete(listener);
  };
}

export function useModuleSyncState(moduleKey: string): ModuleSyncState {
  return useSyncExternalStore(
    subscribeModuleSyncStates,
    () => getModuleSyncState(moduleKey),
    () => getModuleSyncState(moduleKey)
  );
}

function resolveAutoStatus(
  online: boolean,
  activeWrites: number,
  appAuth: boolean,
  firebaseUser: User | null
): CloudSyncStatus {
  if (!online) return 'offline';
  if (activeWrites > 0) return 'syncing';
  if (firebaseUser) return 'connected';
  if (!snapshot.configured) return 'disabled';
  if (appAuth) return 'connected';
  return 'connecting';
}

function resolveAuthMode(
  configured: boolean,
  online: boolean,
  firebaseUser: User | null,
  hasError?: boolean,
  appAuth?: boolean
): CloudAuthMode {
  if (!online) return 'offline';
  if (hasError) return 'error';
  if (firebaseUser && !firebaseUser.isAnonymous) {
    if (isVerifiedCoreAccount(firebaseUser)) {
      return 'verified';
    }
    return 'unverified';
  }
  if (appAuth) {
    return 'verified';
  }
  if (!configured) return 'disabled';
  return 'unauthenticated';
}

function resolveDisconnectedMessage(appAuth: boolean, firebaseUser: User | null): string | null {
  if (firebaseUser) return null;
  if (!snapshot.configured) {
    return firebaseInitError || 'Firebase configuration is missing or invalid.';
  }
  if (appAuth && authResolved) {
    return null;
  }
  return null;
}

function updateSnapshot(patch: Partial<CloudSyncSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  notify();
}

export function getCloudSyncSnapshot(): CloudSyncSnapshot {
  return snapshot;
}

export function subscribeCloudSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCloudSync(): CloudSyncSnapshot {
  return useSyncExternalStore(subscribeCloudSync, getCloudSyncSnapshot, getCloudSyncSnapshot);
}

export function resolveCloudSessionUid(
  cloudSyncSnapshot: Pick<CloudSyncSnapshot, 'sessionUserId' | 'userUid'>,
  currentUser?: Pick<UserProfile, 'userId' | 'firebaseUid'> | null
): string | null {
  return (
    cloudSyncSnapshot.sessionUserId ||
    cloudSyncSnapshot.userUid ||
    currentUser?.firebaseUid ||
    currentUser?.userId ||
    null
  );
}

export function markCloudSyncActivity(active: boolean): void {
  const nextCount = Math.max(0, snapshot.activeWrites + (active ? 1 : -1));
  const nextStatus = resolveAutoStatus(
    snapshot.online,
    nextCount,
    Boolean(currentAppUser),
    snapshot.user
  );
  updateSnapshot({ activeWrites: nextCount, status: nextStatus });
}

export function recordCloudSyncSuccess(): void {
  updateSnapshot({
    status: resolveAutoStatus(
      snapshot.online,
      snapshot.activeWrites,
      Boolean(currentAppUser),
      auth?.currentUser ?? snapshot.user
    ),
    lastSyncedAt: new Date().toISOString(),
    errorMessage: null,
  });
}

export function recordCloudSyncError(message: string): void {
  const clean = message.trim() || 'Cloud database synchronization error.';
  updateSnapshot({
    status: snapshot.online ? 'error' : 'offline',
    errorMessage: clean,
  });
}

const DISALLOWED_CREDENTIAL_FIELDS = new Set([
  'password',
  'currentPassword',
  'newPassword',
  'confirmPassword',
  'passwordHash',
  'cachedPassword',
  'plaintextPassword',
]);

export function sanitizeFirestoreUserMetadata<T extends Record<string, unknown>>(payload: T): T {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (DISALLOWED_CREDENTIAL_FIELDS.has(key)) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned as T;
}

export async function encryptSensitiveFieldClient(
  plaintext: string,
  passphraseMaterial: string
): Promise<string> {
  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
  if (!subtle) return '';
  const enc = new TextEncoder();
  const keyHash = await subtle.digest('SHA-256', enc.encode(passphraseMaterial));
  const key = await subtle.importKey('raw', keyHash, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  const combined = new Uint8Array(cipherBuf);
  const tag = combined.slice(combined.length - 16);
  const ciphertext = combined.slice(0, combined.length - 16);
  const toHex = (buf: Uint8Array) =>
    Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${toHex(iv)}:${toHex(tag)}:${toHex(ciphertext)}`;
}

export async function seedCoreUserProfilesToFirestore(
  firebaseUser: User,
  appUser?: UserProfile | null
): Promise<void> {
  if (!db || firebaseUser.isAnonymous) return;
  const canonical = resolveCanonicalCoreProfile(
    firebaseUser.uid,
    firebaseUser.email || appUser?.email,
    appUser?.userId
  );
  if (!canonical) return;

  const userRef = doc(db, 'users', firebaseUser.uid);
  const existing = await getDoc(userRef).catch(() => null);

  if (!existing || !existing.exists()) {
    if (!firebaseUser.emailVerified) {
      // DRAFT_firestore.rules requires verified email on canonical core account creation.
      return;
    }
    const publicPayload = sanitizeFirestoreUserMetadata({
      uid: firebaseUser.uid,
      userId: canonical.userId,
      fullName: canonical.fullName,
      role: canonical.role,
      status: 'ACTIVE',
      branch: canonical.branch,
      designation: canonical.designation,
      departmentCode: canonical.departmentCode,
      joiningDate: canonical.joiningDate,
      isMasterAdmin: canonical.isMasterAdmin,
      mobileVerified: true,
      emailVerified: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(userRef, publicPayload, { merge: true });
  } else if (canonical.role === 'ADMIN' && firebaseUser.emailVerified) {
    const publicPayload = sanitizeFirestoreUserMetadata({
      uid: firebaseUser.uid,
      userId: canonical.userId,
      fullName: canonical.fullName,
      role: canonical.role,
      status: 'ACTIVE',
      branch: canonical.branch,
      designation: canonical.designation,
      departmentCode: canonical.departmentCode,
      joiningDate: canonical.joiningDate,
      isMasterAdmin: canonical.isMasterAdmin,
      mobileVerified: true,
      emailVerified: true,
      updatedAt: serverTimestamp(),
    });
    await setDoc(userRef, publicPayload, { merge: true });
  } else {
    const existingData = existing.data() as Record<string, unknown> | undefined;
    if (existingData && existingData.fullName !== canonical.fullName) {
      await updateDoc(
        userRef,
        sanitizeFirestoreUserMetadata({
          fullName: canonical.fullName,
          updatedAt: serverTimestamp(),
        })
      ).catch(() => {});
    }
  }
}

export async function ensureFirestoreUserProfile(
  firebaseUser: User,
  appUser?: UserProfile | null
): Promise<void> {
  if (!db || firebaseUser.isAnonymous) return;
  if (profileEnsuredForUid === firebaseUser.uid) return;
  const userRef = doc(db, 'users', firebaseUser.uid);
  try {
    const email = (firebaseUser.email || appUser?.email || '').trim().toLowerCase();
    const canonical = resolveCanonicalCoreProfile(firebaseUser.uid, email, appUser?.userId);
    if (canonical) {
      await seedCoreUserProfilesToFirestore(firebaseUser, appUser);
      profileEnsuredForUid = firebaseUser.uid;
      return;
    }

    // Never auto-create STAFF/ACTIVE documents client-side; only update allowed owner fields if provisioned.
    const existing = await getDoc(userRef);
    if (existing.exists()) {
      const existingData = existing.data() as Record<string, unknown> | undefined;
      const nextName = appUser?.fullName?.trim();
      if (nextName && existingData && existingData.fullName !== nextName) {
        await updateDoc(
          userRef,
          sanitizeFirestoreUserMetadata({
            fullName: nextName.slice(0, 120),
            updatedAt: serverTimestamp(),
          })
        );
      }
      profileEnsuredForUid = firebaseUser.uid;
      return;
    }

    // Unprovisioned non-canonical users must be provisioned by an Administrator.
    return;
  } catch (err) {
    console.warn('User profile sync skipped:', extractFriendlyErrorMessage(err));
  }
}

export async function markPasswordChangedInFirestore(
  firebaseUser: User | null | undefined,
  _appUser?: UserProfile | null
): Promise<void> {
  if (!firebaseUser || firebaseUser.isAnonymous) return;
  // Password change / first-login flags are strictly managed server-side via /api/users/me/change-password
  // and /api/auth/sync-firebase-password-reset (Admin SDK). Emit user sync event without writing
  // protected security metadata fields directly from the browser.
  profileEnsuredForUid = firebaseUser.uid;
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.users, { uid: firebaseUser.uid });
}

export function initCloudSyncMonitor(appUser?: UserProfile | null): () => void {
  if (appUser !== undefined) {
    currentAppUser = appUser;
    const activeFbUser = auth?.currentUser ?? snapshot.user;
    if (appUser) {
      const effectiveUid = activeFbUser?.uid || appUser.firebaseUid || appUser.userId;
      setActiveServerApiSession({
        authenticated: true,
        userId: appUser.userId,
        role: appUser.role,
      });
      setActiveCloudUserContext({
        role: appUser.role,
        status: appUser.status,
        uid: effectiveUid,
        userId: appUser.userId,
      });
      updateSnapshot({
        appAuthenticated: true,
        isAnonymous: Boolean(activeFbUser?.isAnonymous),
        emailVerified: Boolean(activeFbUser ? activeFbUser.emailVerified : true),
        userUid: effectiveUid,
        sessionUserId: appUser.userId,
        userEmail: activeFbUser?.email ?? appUser.email ?? null,
        authMode: resolveAuthMode(snapshot.configured, snapshot.online, activeFbUser, false, true),
        status: resolveAutoStatus(snapshot.online, snapshot.activeWrites, true, activeFbUser),
        lastSyncedAt: snapshot.lastSyncedAt || new Date().toISOString(),
        errorMessage: resolveDisconnectedMessage(true, activeFbUser),
      });
      if (hasVerifiedFirebaseUser(activeFbUser) && !activeFbUser.isAnonymous) {
        void ensureFirestoreUserProfile(activeFbUser, appUser);
      }
    } else {
      setActiveServerApiSession({ authenticated: false });
      clearActiveCloudUserContext();
      updateSnapshot({
        appAuthenticated: false,
        emailVerified: Boolean(activeFbUser?.emailVerified),
        userUid: activeFbUser ? activeFbUser.uid : null,
        sessionUserId: null,
        userEmail: activeFbUser ? activeFbUser.email ?? null : null,
        authMode: resolveAuthMode(snapshot.configured, snapshot.online, activeFbUser, false, false),
        status: resolveAutoStatus(snapshot.online, snapshot.activeWrites, false, activeFbUser),
        errorMessage: null,
      });
    }
  }

  if (monitorStarted) {
    return () => {};
  }
  monitorStarted = true;

  if (!isFirebaseConfigured() || !auth) {
    authResolved = true;
    const hasSession = Boolean(currentAppUser);
    updateSnapshot({
      configured: false,
      authMode: resolveAuthMode(false, snapshot.online, null, false, hasSession),
      status: hasSession
        ? resolveAutoStatus(snapshot.online, snapshot.activeWrites, true, null)
        : 'disabled',
      errorMessage: hasSession
        ? null
        : firebaseInitError || 'Firebase client SDK is not configured.',
    });
    return () => {};
  }

  void ensureBrowserLocalPersistence();

  const handleOnline = () => {
    const activeFbUser = auth?.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : snapshot.user;
    const hasSession = Boolean(currentAppUser);
    updateSnapshot({
      online: true,
      authMode: resolveAuthMode(snapshot.configured, true, activeFbUser, false, hasSession),
      status: resolveAutoStatus(true, snapshot.activeWrites, hasSession, activeFbUser),
      errorMessage: resolveDisconnectedMessage(hasSession, activeFbUser),
    });
    if (!activeFbUser) {
      if (hasSession && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mun:cloud-reconnected'));
      }
      return;
    }
    void testConnection().then((res) => {
      if (!res.ok) {
        updateSnapshot({
          authMode: 'error',
          status: 'error',
          errorMessage: res.error || 'Unable to reach cloud database.',
        });
      } else {
        updateSnapshot({
          authMode: resolveAuthMode(snapshot.configured, true, auth?.currentUser ?? activeFbUser),
          status: 'connected',
          lastSyncedAt: snapshot.lastSyncedAt || new Date().toISOString(),
          errorMessage: null,
        });
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mun:cloud-reconnected'));
        }
      }
    });
  };

  const handleOffline = () => {
    updateSnapshot({
      online: false,
      authMode: 'offline',
      status: 'offline',
      errorMessage: 'Internet connection offline. Reconnect to sync changes.',
    });
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
  }

  authUnSub = onAuthStateChanged(auth, async (rawUser) => {
    authResolved = true;
    const hadUser = Boolean(snapshot.user);

    if (rawUser?.isAnonymous) {
      await signOutFirebase().catch(() => {});
    }
    const user = rawUser && !rawUser.isAnonymous ? rawUser : null;

    if (!user) {
      profileEnsuredForUid = null;
      const appSessUser = currentAppUser;
      if (!appSessUser) {
        clearActiveCloudUserContext();
        moduleStates.clear();
        notifyModules();
        if (hadUser && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mun:auth-lost'));
        }
      }
      const fallbackUid = appSessUser ? (appSessUser.firebaseUid || appSessUser.userId) : null;
      if (appSessUser) {
        setActiveCloudUserContext({
          role: appSessUser.role,
          status: appSessUser.status,
          uid: fallbackUid,
          userId: appSessUser.userId,
        });
      }
      updateSnapshot({
        user: null,
        isAnonymous: false,
        emailVerified: Boolean(appSessUser),
        userUid: fallbackUid,
        sessionUserId: appSessUser ? appSessUser.userId : null,
        userEmail: appSessUser?.email ?? null,
        authMode: resolveAuthMode(snapshot.configured, snapshot.online, null, false, Boolean(appSessUser)),
        status: appSessUser
          ? resolveAutoStatus(snapshot.online, snapshot.activeWrites, true, null)
          : snapshot.online
            ? 'connecting'
            : 'offline',
        errorMessage: appSessUser ? null : resolveDisconnectedMessage(false, null),
      });
      return;
    }

    updateSnapshot({
      user,
      isAnonymous: false,
      emailVerified: Boolean(user.emailVerified),
      userUid: user.uid,
      sessionUserId: currentAppUser?.userId ?? snapshot.sessionUserId,
      userEmail: user.email ?? null,
      authMode: resolveAuthMode(snapshot.configured, snapshot.online, user, false, Boolean(currentAppUser)),
      status: snapshot.online ? 'connecting' : 'offline',
      lastCloudSkipReason: null,
      errorMessage: null,
    });

    await ensureFirestoreUserProfile(user, currentAppUser);

    const conn = await testConnection();
    if (!conn.ok) {
      updateSnapshot({
        authMode: snapshot.online ? 'error' : 'offline',
        status: snapshot.online ? 'error' : 'offline',
        errorMessage: conn.error || 'Failed to connect to cloud database.',
      });
      return;
    }

    updateSnapshot({
      authMode: resolveAuthMode(snapshot.configured, snapshot.online, user),
      status: snapshot.online ? 'connected' : 'offline',
      lastSyncedAt: new Date().toISOString(),
      lastCloudSkipReason: null,
      errorMessage: null,
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mun:cloud-reconnected'));
    }
  });

  return () => {
    if (authUnSub) {
      authUnSub();
      authUnSub = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    }
    monitorStarted = false;
  };
}

/**
 * Verifies the active Firebase Email/Password session for Cloud Firestore operations.
 * Never falls back to Anonymous Authentication.
 */
export async function connectCloudDatabaseInteractive(
  appUser?: UserProfile | null,
  _options?: { interactive?: boolean }
): Promise<User | null> {
  if (appUser !== undefined) currentAppUser = appUser;
  if (!isFirebaseConfigured()) {
    throw new Error(
      `[failed-precondition] Firebase client SDK is not configured: ${firebaseInitError || 'Missing project config.'}`
    );
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateSnapshot({ online: false, authMode: 'offline', status: 'offline' });
    throw new Error('[unavailable] Internet connection is offline. Reconnect and try again.');
  }

  await ensureBrowserLocalPersistence();
  const readyUser = auth?.currentUser && !auth.currentUser.isAnonymous
    ? auth.currentUser
    : await waitForFirebaseAuthReady();

  authResolved = true;
  if (readyUser && !readyUser.isAnonymous) {
    await ensureFirestoreUserProfile(readyUser, currentAppUser);
    const conn = await testConnection();
    const isVerifiedOrBootstrapped = isVerifiedCoreAccount(readyUser);

    updateSnapshot({
      user: readyUser,
      isAnonymous: false,
      emailVerified: isVerifiedOrBootstrapped,
      userUid: readyUser.uid,
      userEmail: readyUser.email ?? null,
      authMode: conn.ok ? resolveAuthMode(snapshot.configured, true, readyUser) : 'error',
      status: conn.ok ? 'connected' : 'error',
      lastSyncedAt: conn.ok ? new Date().toISOString() : snapshot.lastSyncedAt,
      lastCloudSkipReason: null,
      errorMessage: conn.ok ? null : conn.error || 'Failed to connect to cloud database.',
    });
    return readyUser;
  }

  const appSessUser = currentAppUser;
  const fallbackUid = appSessUser ? (appSessUser.firebaseUid || appSessUser.userId) : null;
  updateSnapshot({
    user: null,
    isAnonymous: false,
    emailVerified: Boolean(appSessUser),
    userUid: fallbackUid,
    sessionUserId: appSessUser ? appSessUser.userId : null,
    userEmail: appSessUser?.email ?? null,
    authMode: appSessUser ? (snapshot.online ? 'verified' : 'offline') : 'unauthenticated',
    status: appSessUser
      ? resolveAutoStatus(snapshot.online, snapshot.activeWrites, true, null)
      : snapshot.online
        ? 'connecting'
        : 'offline',
    lastCloudSkipReason: appSessUser ? null : 'not-signed-in',
    errorMessage: null,
  });
  return null;
}

export async function refreshCloudAuthVerificationState(): Promise<boolean> {
  const user = await connectCloudDatabaseInteractive(currentAppUser);
  return Boolean(user && !user.isAnonymous);
}

export async function sendCloudVerificationEmail(): Promise<void> {
  await sendCurrentUserEmailVerification();
}

export async function ensureCloudAuthForSave(
  appUser?: UserProfile | null,
  options?: { interactive?: boolean }
): Promise<User | null> {
  return connectCloudDatabaseInteractive(appUser, options);
}

/**
 * Background-only mirror helper for non-critical UI preferences.
 */
export async function runCloudWrite<T>(
  operation: (user: User) => Promise<T>,
  fallback?: T
): Promise<T> {
  const user =
    (auth?.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : null) ??
    (await waitForFirebaseAuthReady());
  if (!hasVerifiedFirebaseUser(user) || !db) {
    return fallback as T;
  }

  markCloudSyncActivity(true);
  try {
    const result = await operation(user);
    recordCloudSyncSuccess();
    return result;
  } catch (err) {
    const msg = extractFriendlyErrorMessage(err, 'Client Firestore mirror skipped.');
    if (fallback !== undefined) {
      console.warn('[Background Firestore mirror warning]:', msg);
      return fallback;
    }
    recordCloudSyncError(msg);
    throw err;
  } finally {
    markCloudSyncActivity(false);
  }
}

/**
 * Client Firestore write helper:
 * Requires an authenticated Email/Password Firebase Auth user (never anonymous).
 */
export async function runStrictCloudWrite<T>(
  operation: (user: User) => Promise<T>
): Promise<T> {
  if (!db || !isFirebaseConfigured()) {
    updateSnapshot({
      lastCloudSkipReason: 'firebase-unconfigured',
      lastCloudWriteSynced: false,
    });
    const msg = `[failed-precondition] Cloud database (Firestore) is not initialized: ${
      firebaseInitError || 'Verify Firebase configuration.'
    }`;
    recordCloudSyncError(msg);
    throw new Error(msg);
  }

  const user =
    (auth?.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : null) ??
    (await waitForFirebaseAuthReady());

  if (!hasVerifiedFirebaseUser(user)) {
    updateSnapshot({
      lastCloudSkipReason: 'not-signed-in',
      lastCloudWriteSynced: false,
    });
    const msg = '[unauthenticated] Sign in with Email and Password to write to Cloud Firestore.';
    recordCloudSyncError(msg);
    throw new Error(msg);
  }

  markCloudSyncActivity(true);
  try {
    const result = await operation(user);
    updateSnapshot({ lastCloudSkipReason: null, lastCloudWriteSynced: true });
    recordCloudSyncSuccess();
    return result;
  } catch (err) {
    updateSnapshot({ lastCloudWriteSynced: false });
    const msg = extractFriendlyErrorMessage(err, 'Cloud Firestore write failed.');
    recordCloudSyncError(msg);
    throw err;
  } finally {
    markCloudSyncActivity(false);
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Firestore write with bounded exponential backoff on transient failures.
 * Never falls back silently when authentication or Firestore connectivity is missing.
 */
export async function runStrictCloudWriteWithRetry<T>(
  operation: (user: User) => Promise<T>,
  opts?: {
    maxRetries?: number;
    baseDelayMs?: number;
  }
): Promise<T> {
  const maxRetries = Math.max(0, opts?.maxRetries ?? 2);
  const baseDelayMs = Math.max(50, opts?.baseDelayMs ?? 250);
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await runStrictCloudWrite(operation);
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !isRetryableFirestoreError(err)) {
        throw err;
      }
      await waitMs(baseDelayMs * Math.pow(2, attempt));
    }
  }
  throw lastError;
}

if (typeof window !== 'undefined') {
  initCloudSyncMonitor();
}
