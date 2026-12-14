import { LanguageCode, RoleName, ThemeMode } from '../modules/types';

import { FirebaseApp, getApps, initializeApp } from 'firebase/app';
import {
  AppCheck,
  initializeAppCheck,
  ReCaptchaV3Provider,
} from 'firebase/app-check';
import {
  Analytics,
  getAnalytics,
  isSupported as isAnalyticsSupported,
} from 'firebase/analytics';
import {
  Auth,
  EmailAuthProvider,
  User,
  browserLocalPersistence,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile,
  verifyPasswordResetCode,
} from 'firebase/auth';
import {
  DocumentReference,
  Firestore,
  Transaction,
  doc,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';

import firebaseAppletConfig from '../../firebase-applet-config.json';
import {
  buildStandardDefaultPassword,
  mapUserIdToInternalAuthEmail,
  resolveUserAuthEmail,
  validateStrongPassword,
} from '../../shared/passwordPolicy';

export {
  buildStandardDefaultPassword,
  mapUserIdToInternalAuthEmail,
  resolveUserAuthEmail,
  validateStrongPassword,
};

function nonEmptyEnv(val: string | undefined, fallback?: string): string {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : (fallback || '').trim();
}

const rawAppletProjectId = nonEmptyEnv((firebaseAppletConfig as { projectId?: string }).projectId);
const rawAppletApiKey = nonEmptyEnv((firebaseAppletConfig as { apiKey?: string }).apiKey);
const rawAppletDbId = nonEmptyEnv((firebaseAppletConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId);
const hasValidAppletConfig = Boolean(
  rawAppletProjectId &&
    rawAppletApiKey &&
    rawAppletProjectId !== 'remixed-project-id' &&
    !rawAppletProjectId.includes('placeholder')
);

export const TARGET_FIREBASE_PROJECT_ID = 'appmuncomputerorg';
export const TARGET_FIRESTORE_DATABASE_ID = '(default)';
export const TARGET_FIRESTORE_LOCATION = 'asia-south1';
export const ENABLE_FIREBASE_STORAGE = false;

const DEFAULT_FIREBASE_WEB_CONFIG = hasValidAppletConfig
  ? {
      apiKey: rawAppletApiKey,
      authDomain: nonEmptyEnv(
        (firebaseAppletConfig as { authDomain?: string }).authDomain,
        `${rawAppletProjectId}.firebaseapp.com`
      ),
      projectId: rawAppletProjectId,
      storageBucket: nonEmptyEnv(
        (firebaseAppletConfig as { storageBucket?: string }).storageBucket,
        `${rawAppletProjectId}.firebasestorage.app`
      ),
      messagingSenderId: nonEmptyEnv((firebaseAppletConfig as { messagingSenderId?: string }).messagingSenderId),
      appId: nonEmptyEnv((firebaseAppletConfig as { appId?: string }).appId),
      measurementId: nonEmptyEnv((firebaseAppletConfig as { measurementId?: string }).measurementId),
      firestoreDatabaseId:
        rawAppletDbId && rawAppletDbId !== 'remixed-firestore-database-id' && rawAppletDbId !== '(default)'
          ? rawAppletDbId
          : '(default)',
    }
  : {
      apiKey: '',
      authDomain: '',
      projectId: '',
      storageBucket: '',
      messagingSenderId: '',
      appId: '',
      measurementId: '',
      firestoreDatabaseId: '(default)',
    };

const envProjectId = nonEmptyEnv(import.meta.env?.VITE_FIREBASE_PROJECT_ID);
const resolvedProjectId = envProjectId || DEFAULT_FIREBASE_WEB_CONFIG.projectId;
const projectOverridden = Boolean(envProjectId && envProjectId !== DEFAULT_FIREBASE_WEB_CONFIG.projectId);

export const resolvedFirebaseConfig = {
  apiKey: nonEmptyEnv(
    import.meta.env?.VITE_FIREBASE_API_KEY,
    projectOverridden ? '' : DEFAULT_FIREBASE_WEB_CONFIG.apiKey
  ),
  authDomain: nonEmptyEnv(
    import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN,
    projectOverridden ? `${resolvedProjectId}.firebaseapp.com` : DEFAULT_FIREBASE_WEB_CONFIG.authDomain
  ),
  projectId: resolvedProjectId,
  storageBucket: nonEmptyEnv(
    import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET,
    projectOverridden
      ? `${resolvedProjectId}.firebasestorage.app`
      : DEFAULT_FIREBASE_WEB_CONFIG.storageBucket
  ),
  messagingSenderId: nonEmptyEnv(
    import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID,
    projectOverridden ? '' : DEFAULT_FIREBASE_WEB_CONFIG.messagingSenderId
  ),
  appId: nonEmptyEnv(
    import.meta.env?.VITE_FIREBASE_APP_ID,
    projectOverridden ? '' : DEFAULT_FIREBASE_WEB_CONFIG.appId
  ),
  measurementId: nonEmptyEnv(
    import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID,
    projectOverridden ? '' : DEFAULT_FIREBASE_WEB_CONFIG.measurementId
  ),
  firestoreDatabaseId: (() => {
    const envDb = nonEmptyEnv(import.meta.env?.VITE_FIREBASE_DATABASE_ID);
    if (envDb) return envDb;
    return projectOverridden ? '(default)' : DEFAULT_FIREBASE_WEB_CONFIG.firestoreDatabaseId;
  })(),
};

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

let app: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Firestore | null = null;
let analyticsInstance: Analytics | null = null;
let appCheckInstance: AppCheck | null = null;
let initErrorMsg: string | null = null;

function isBrowserPreviewOrLocalDev(): boolean {
  if (typeof window === 'undefined') return false;
  const host = String(window.location?.hostname || '').trim().toLowerCase();
  const viteAppEnv = nonEmptyEnv(import.meta.env?.VITE_APP_ENV).toLowerCase();
  if (viteAppEnv === 'preview' || viteAppEnv === 'local_dev' || viteAppEnv === 'development') {
    return true;
  }
  if (viteAppEnv === 'production' || viteAppEnv === 'staging') {
    return false;
  }
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    /^ais-(dev|pre)-/i.test(host) ||
    host.endsWith('.aistudio.google.com')
  ) {
    return true;
  }
  return Boolean(import.meta.env?.DEV);
}

const hasClientEmulatorHost = Boolean(nonEmptyEnv(import.meta.env?.VITE_FIREBASE_EMULATOR_HOST));
const blockedProductionTarget =
  isBrowserPreviewOrLocalDev() &&
  !hasClientEmulatorHost &&
  resolvedFirebaseConfig.projectId === TARGET_FIREBASE_PROJECT_ID;

try {
  if (blockedProductionTarget) {
    initErrorMsg =
      `Blocked Production Firebase project "${TARGET_FIREBASE_PROJECT_ID}" in Preview/Local Development runtime without VITE_FIREBASE_EMULATOR_HOST.`;
  } else if (resolvedFirebaseConfig.apiKey && resolvedFirebaseConfig.projectId) {
    const existingDefaultApp = getApps().find((a) => a.name === '[DEFAULT]');
    app =
      existingDefaultApp ??
      initializeApp({
        apiKey: resolvedFirebaseConfig.apiKey,
        authDomain: resolvedFirebaseConfig.authDomain,
        projectId: resolvedFirebaseConfig.projectId,
        storageBucket: resolvedFirebaseConfig.storageBucket || undefined,
        messagingSenderId: resolvedFirebaseConfig.messagingSenderId || undefined,
        appId: resolvedFirebaseConfig.appId || undefined,
        measurementId: resolvedFirebaseConfig.measurementId || undefined,
      });
    authInstance = getAuth(app);
    if (typeof window !== 'undefined') {
      void setPersistence(authInstance, browserLocalPersistence).catch((persistErr) => {
        console.warn('Firebase Auth persistence setup fallback:', persistErr);
      });
      const appCheckSiteKey = nonEmptyEnv(import.meta.env?.VITE_FIREBASE_APPCHECK_SITE_KEY);
      if (appCheckSiteKey) {
        try {
          appCheckInstance = initializeAppCheck(app, {
            provider: new ReCaptchaV3Provider(appCheckSiteKey),
            isTokenAutoRefreshEnabled: true,
          });
        } catch (appCheckErr) {
          console.warn('Firebase App Check initialization warning:', appCheckErr);
          appCheckInstance = null;
        }
      }
      if (resolvedFirebaseConfig.measurementId) {
        const initializedApp = app;
        void isAnalyticsSupported()
          .then((supported) => {
            if (supported) {
              analyticsInstance = getAnalytics(initializedApp);
            }
          })
          .catch(() => {
            analyticsInstance = null;
          });
      }
    }
    const normalizedDbId = resolvedFirebaseConfig.firestoreDatabaseId.trim();
    dbInstance =
      normalizedDbId && normalizedDbId !== '(default)'
        ? getFirestore(app, normalizedDbId)
        : getFirestore(app);
  }
} catch (err) {
  initErrorMsg = err instanceof Error ? err.message : 'Firebase SDK initialization failed.';
}

export const firebaseApp = app;
export const auth = authInstance;
export const db = dbInstance;
// Direct browser Firebase Storage Client SDK is intentionally disabled; all storage operations run through authenticated backend APIs.
export const storage: null = null;
export const firebaseInitError: string | null = initErrorMsg;

export function getFirebaseAnalytics(): Analytics | null {
  return analyticsInstance;
}

export function getFirebaseAppCheck(): AppCheck | null {
  return appCheckInstance;
}

export function isFirebaseConfigured(): boolean {
  return Boolean(dbInstance && authInstance && !initErrorMsg);
}

export function isFirebaseStorageConfigured(): boolean {
  return false;
}

export function hasActiveCloudAuth(user?: User | null): user is User {
  const target = user !== undefined ? user : authInstance?.currentUser ?? null;
  return Boolean(target && !target.isAnonymous);
}

export function hasSignedInFirebaseAccount(user?: User | null): user is User {
  return hasActiveCloudAuth(user);
}

export function isFirebaseEmailVerified(user?: User | null): boolean {
  const target = user !== undefined ? user : authInstance?.currentUser ?? null;
  return Boolean(target && !target.isAnonymous && target.emailVerified);
}

export function hasVerifiedFirebaseUser(user?: User | null): user is User {
  return hasActiveCloudAuth(user);
}

export async function ensureBrowserLocalPersistence(): Promise<void> {
  if (!authInstance || typeof window === 'undefined') return;
  try {
    await setPersistence(authInstance, browserLocalPersistence);
  } catch (err) {
    console.warn('Firebase Auth browserLocalPersistence fallback:', err);
  }
}

export function getFirebaseRuntimeDiagnostics(): {
  projectId: string;
  authDomain: string;
  storageBucket: string;
  firestoreDatabaseId: string;
  appId: string;
  configured: boolean;
  storageConfigured: boolean;
  appCheckConfigured: boolean;
  authSignedIn: boolean;
  authAnonymous: boolean;
  authUid: string | null;
  authEmail: string | null;
  emailVerified: boolean | null;
  blockedProductionTarget: boolean;
  initError: string | null;
} {
  const user = authInstance?.currentUser ?? null;
  const nonAnonUser = user && !user.isAnonymous ? user : null;
  return {
    projectId: resolvedFirebaseConfig.projectId,
    authDomain: resolvedFirebaseConfig.authDomain,
    storageBucket: resolvedFirebaseConfig.storageBucket,
    firestoreDatabaseId: resolvedFirebaseConfig.firestoreDatabaseId || '(default)',
    appId: resolvedFirebaseConfig.appId,
    configured: isFirebaseConfigured(),
    storageConfigured: isFirebaseStorageConfigured(),
    appCheckConfigured: Boolean(appCheckInstance),
    authSignedIn: Boolean(nonAnonUser),
    authAnonymous: false,
    authUid: nonAnonUser?.uid ?? null,
    authEmail: nonAnonUser?.email ?? null,
    emailVerified: nonAnonUser ? Boolean(nonAnonUser.emailVerified) : null,
    blockedProductionTarget,
    initError: initErrorMsg,
  };
}

export class FirebaseAuthServiceError extends Error {
  public readonly code: string;

  constructor(message: string, code = '') {
    super(message);
    this.name = 'FirebaseAuthServiceError';
    this.code = code;
  }
}

export function extractFirebaseAuthErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code || '').trim();
    if (code) return code;
  }
  const msg =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message || '')
        : String(err || '');
  const match = /(auth\/[a-z0-9-]+)/i.exec(msg);
  return match?.[1] ? match[1].toLowerCase() : '';
}

export function formatFirebaseAuthError(err: unknown): string {
  const code = extractFirebaseAuthErrorCode(err);
  const msg =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message || '')
        : String(err || '');
  switch (code) {
    case 'auth/weak-password':
      return 'New password is too weak (auth/weak-password). Use at least 12 characters with uppercase, lowercase, number, and symbol.';
    case 'auth/requires-recent-login':
      return 'Re-authentication is required before updating your password (auth/requires-recent-login). Enter your current password or sign in again.';
    case 'auth/wrong-password':
      return 'Incorrect current password (auth/wrong-password). Please verify your current password and try again.';
    case 'auth/invalid-credential':
      return 'Invalid login or current password credentials (auth/invalid-credential). Please check your password and try again.';
    case 'auth/expired-action-code':
      return 'This password reset link has expired (auth/expired-action-code). Please request a new password reset link.';
    case 'auth/invalid-action-code':
      return 'This password reset link is invalid or has already been used (auth/invalid-action-code). Please request a new password reset link.';
    case 'auth/user-not-found':
      return 'No Firebase Auth account exists for this email address (auth/user-not-found).';
    case 'auth/invalid-email':
      return 'Enter a valid email address (auth/invalid-email).';
    case 'auth/user-mismatch':
      return 'The provided credentials do not match the currently signed-in account (auth/user-mismatch).';
    case 'auth/user-disabled':
      return 'This Firebase Auth account has been disabled (auth/user-disabled).';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is disabled in Firebase Console (auth/operation-not-allowed). Enable Authentication -> Sign-in method -> Email/Password to sync Firebase credentials.';
    case 'auth/admin-restricted-operation':
      return 'This Firebase Auth operation is restricted by project policy (auth/admin-restricted-operation).';
    case 'auth/network-request-failed':
      return 'Network error while updating cloud credentials (auth/network-request-failed). Check your internet connection and retry.';
    case 'auth/too-many-requests':
      return 'Too many password attempts (auth/too-many-requests). Wait a moment before retrying.';
    default:
      return msg || 'Unable to update cloud authentication credentials.';
  }
}

export function isFirebaseOperationNotAllowedError(err: unknown): boolean {
  const code = extractFirebaseAuthErrorCode(err).toLowerCase();
  return code === 'auth/operation-not-allowed' || code === 'auth/admin-restricted-operation';
}

export function toFirebaseAuthError(err: unknown): FirebaseAuthServiceError {
  if (err instanceof FirebaseAuthServiceError) {
    return err;
  }
  const code = extractFirebaseAuthErrorCode(err);
  return new FirebaseAuthServiceError(formatFirebaseAuthError(err), code);
}

export interface FirebasePasswordUpdateDeps {
  reauthenticate: typeof reauthenticateWithCredential;
  updatePwd: typeof updatePassword;
  updateProf: typeof updateProfile;
  emailCredential: typeof EmailAuthProvider.credential;
}

const DEFAULT_PASSWORD_UPDATE_DEPS: FirebasePasswordUpdateDeps = {
  reauthenticate: reauthenticateWithCredential,
  updatePwd: updatePassword,
  updateProf: updateProfile,
  emailCredential: EmailAuthProvider.credential,
};

export async function updateFirebaseUserPasswordAndProfile(
  params: {
    userId?: string;
    currentPassword: string;
    newPassword: string;
    displayName?: string;
    email?: string;
    user?: User | null;
  },
  deps: FirebasePasswordUpdateDeps = DEFAULT_PASSWORD_UPDATE_DEPS
): Promise<{ updatedAuthPassword: boolean; updatedProfile: boolean; reauthenticated: boolean }> {
  const fbUser = params.user !== undefined ? params.user : authInstance?.currentUser ?? null;
  if (!fbUser) {
    return { updatedAuthPassword: false, updatedProfile: false, reauthenticated: false };
  }

  const providerList = Array.isArray(fbUser.providerData) ? fbUser.providerData : [];
  const usesPasswordProvider =
    providerList.length === 0 || providerList.some((p) => p.providerId === 'password');
  let updatedProfile = false;

  if (!usesPasswordProvider) {
    if (params.displayName && params.displayName.trim() && fbUser.displayName !== params.displayName.trim()) {
      try {
        await deps.updateProf(fbUser, { displayName: params.displayName.trim() });
        updatedProfile = true;
      } catch (err) {
        console.warn('Firebase displayName update skipped:', err);
      }
    }
    return { updatedAuthPassword: false, updatedProfile, reauthenticated: false };
  }

  const cleanCurrent = params.currentPassword.trim();
  const cleanNew = params.newPassword.trim();
  const resolvedEmail =
    (fbUser.email && !fbUser.email.toLowerCase().endsWith('.local') ? fbUser.email.trim() : '') ||
    (params.email && !params.email.toLowerCase().endsWith('.local') ? params.email.trim() : '') ||
    (params.userId ? mapUserIdToInternalAuthEmail(params.userId) : '');

  if (!cleanCurrent) {
    throw new FirebaseAuthServiceError(
      formatFirebaseAuthError({ code: 'auth/requires-recent-login' }),
      'auth/requires-recent-login'
    );
  }
  if (!resolvedEmail) {
    throw new FirebaseAuthServiceError(
      'Current account email is required to re-authenticate before updating password.',
      'auth/invalid-email'
    );
  }

  try {
    // Always reauthenticate with current password BEFORE calling updatePassword
    const cred = deps.emailCredential(resolvedEmail, cleanCurrent);
    await deps.reauthenticate(fbUser, cred);
    await deps.updatePwd(fbUser, cleanNew);
  } catch (err) {
    throw toFirebaseAuthError(err);
  }

  if (params.displayName && params.displayName.trim() && fbUser.displayName !== params.displayName.trim()) {
    try {
      await deps.updateProf(fbUser, { displayName: params.displayName.trim() });
      updatedProfile = true;
    } catch (err) {
      console.warn('Firebase displayName update skipped:', err);
    }
  }

  try {
    if (typeof fbUser.reload === 'function') {
      await fbUser.reload();
    }
    if (typeof fbUser.getIdToken === 'function') {
      await fbUser.getIdToken(true);
    }
  } catch {
    // Non-fatal session refresh after password update succeeded
  }

  return { updatedAuthPassword: true, updatedProfile, reauthenticated: true };
}

export async function signInFirebaseWithEmailPassword(
  email: string,
  password: string
): Promise<{ user: User; idToken: string }> {
  if (!authInstance) {
    throw new FirebaseAuthServiceError('Firebase Auth client is not initialized.', 'auth/app-not-authorized');
  }
  try {
    await ensureBrowserLocalPersistence();
    const cred = await signInWithEmailAndPassword(authInstance, email.trim(), password);
    if (cred.user.isAnonymous) {
      await signOut(authInstance).catch(() => {});
      throw new FirebaseAuthServiceError(
        'Anonymous Firebase authentication is strictly disabled.',
        'auth/operation-not-allowed'
      );
    }
    const idToken = await cred.user.getIdToken();
    return { user: cred.user, idToken };
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

/**
 * Provisions a new Email/Password user via a secondary FirebaseApp instance so
 * the currently signed-in Master Admin session is never displaced.
 */
export async function provisionFirebaseEmailUserWithoutSwitchingSession(
  email: string,
  password: string,
  displayName?: string
): Promise<{ uid: string; email: string; verificationEmailSent: boolean }> {
  if (!resolvedFirebaseConfig.apiKey || !resolvedFirebaseConfig.projectId) {
    throw new FirebaseAuthServiceError('Firebase client SDK is not initialized.', 'auth/app-not-authorized');
  }
  const secondaryAppName = 'mun-user-provisioner';
  const secondaryApp =
    getApps().find((a) => a.name === secondaryAppName) ||
    initializeApp(
      {
        apiKey: resolvedFirebaseConfig.apiKey,
        authDomain: resolvedFirebaseConfig.authDomain,
        projectId: resolvedFirebaseConfig.projectId,
        storageBucket: resolvedFirebaseConfig.storageBucket || undefined,
        messagingSenderId: resolvedFirebaseConfig.messagingSenderId || undefined,
        appId: resolvedFirebaseConfig.appId || undefined,
      },
      secondaryAppName
    );
  const secondaryAuth = getAuth(secondaryApp);
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email.trim(), password);
    if (displayName && displayName.trim()) {
      await updateProfile(cred.user, { displayName: displayName.trim() }).catch(() => {});
    }
    let verificationEmailSent = false;
    if (!cred.user.emailVerified) {
      try {
        await sendEmailVerification(cred.user);
        verificationEmailSent = true;
      } catch {
        // Optional email verification send failure should not block account creation
      }
    }
    return {
      uid: cred.user.uid,
      email: cred.user.email || email.trim().toLowerCase(),
      verificationEmailSent,
    };
  } catch (err) {
    throw toFirebaseAuthError(err);
  } finally {
    await signOut(secondaryAuth).catch(() => {});
  }
}

export async function provisionAndSendVerificationFirebaseUser(
  email: string,
  password: string,
  displayName?: string
): Promise<{ user: User; idToken: string; verificationEmailSent: boolean }> {
  if (!authInstance) {
    throw new FirebaseAuthServiceError('Firebase Auth client is not initialized.', 'auth/app-not-authorized');
  }
  try {
    const cred = await createUserWithEmailAndPassword(authInstance, email.trim(), password);
    if (displayName && displayName.trim()) {
      await updateProfile(cred.user, { displayName: displayName.trim() }).catch(() => {});
    }
    let verificationEmailSent = false;
    if (!cred.user.emailVerified) {
      try {
        await sendEmailVerification(cred.user);
        verificationEmailSent = true;
      } catch (verifyErr) {
        console.warn('Email verification dispatch skipped:', extractFriendlyErrorMessage(verifyErr));
      }
    }
    const idToken = await cred.user.getIdToken();
    return { user: cred.user, idToken, verificationEmailSent };
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

export async function sendCurrentUserEmailVerification(): Promise<void> {
  if (!authInstance?.currentUser || authInstance.currentUser.isAnonymous) {
    throw new FirebaseAuthServiceError('No signed-in Firebase account to verify.', 'auth/user-not-found');
  }
  try {
    await sendEmailVerification(authInstance.currentUser);
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

export async function reloadCurrentFirebaseUser(): Promise<User | null> {
  const user = authInstance?.currentUser ?? null;
  if (!user) return null;
  try {
    await user.reload();
    await user.getIdToken(true);
    return authInstance?.currentUser ?? user;
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

export type FirebasePasswordSyncStatus =
  | 'SYNCED'
  | 'EMAIL_PASSWORD_DISABLED'
  | 'UNLINKED'
  | 'SKIPPED';

export interface SyncPasswordFlowDeps {
  getCurrentUser: () => User | null;
  waitReady: () => Promise<User | null>;
  signOutFn: () => Promise<void>;
  signInFn: (email: string, password: string) => Promise<{ user: User; idToken: string }>;
  updatePwdFn: typeof updateFirebaseUserPasswordAndProfile;
}

export async function syncFirstLoginOrProfileFirebasePassword(
  params: {
    userId: string;
    currentPassword: string;
    newPassword: string;
    displayName?: string;
    profileEmail?: string | null;
    directoryEmail?: string | null;
    hasLinkedFirebaseAccount?: boolean;
  },
  deps?: Partial<SyncPasswordFlowDeps>
): Promise<{
  status: FirebasePasswordSyncStatus;
  firebaseIdToken?: string;
  resolvedEmail: string;
  errorCode?: string;
}> {
  const getCurrentUser = deps?.getCurrentUser ?? (() => authInstance?.currentUser ?? null);
  const waitReady = deps?.waitReady ?? waitForFirebaseAuthReady;
  const signOutFn = deps?.signOutFn ?? signOutFirebase;
  const signInFn = deps?.signInFn ?? signInFirebaseWithEmailPassword;
  const updatePwdFn = deps?.updatePwdFn ?? updateFirebaseUserPasswordAndProfile;

  if (!deps && !isFirebaseConfigured()) {
    return {
      status: 'SKIPPED',
      resolvedEmail: resolveUserAuthEmail({
        userId: params.userId,
        profileEmail: params.profileEmail,
        directoryEmail: params.directoryEmail,
      }),
    };
  }

  let fbUser = getCurrentUser() ?? (await waitReady());
  const resolvedEmail = resolveUserAuthEmail({
    userId: params.userId,
    fbEmail: fbUser?.email,
    profileEmail: params.profileEmail,
    directoryEmail: params.directoryEmail,
  });

  if (
    fbUser &&
    resolvedEmail &&
    fbUser.email &&
    fbUser.email.toLowerCase() !== resolvedEmail.toLowerCase()
  ) {
    await signOutFn().catch(() => {});
    fbUser = null;
  }

  if (!fbUser && resolvedEmail) {
    try {
      const signed = await signInFn(resolvedEmail, params.currentPassword.trim());
      fbUser = signed.user;
    } catch (fbSignInErr) {
      const code = extractFirebaseAuthErrorCode(fbSignInErr).toLowerCase();
      if (isFirebaseOperationNotAllowedError(fbSignInErr)) {
        return {
          status: 'EMAIL_PASSWORD_DISABLED',
          resolvedEmail,
          errorCode: code || 'auth/operation-not-allowed',
        };
      }
      if (
        code === 'auth/user-not-found' ||
        (code === 'auth/invalid-credential' && !params.hasLinkedFirebaseAccount)
      ) {
        return {
          status: 'UNLINKED',
          resolvedEmail,
          errorCode: code,
        };
      }
      throw toFirebaseAuthError(fbSignInErr);
    }
  }

  if (!fbUser) {
    return { status: 'UNLINKED', resolvedEmail };
  }

  try {
    const updateRes = await updatePwdFn({
      userId: params.userId,
      currentPassword: params.currentPassword,
      newPassword: params.newPassword,
      displayName: params.displayName,
      email: resolvedEmail,
      user: fbUser,
    });
    if (!updateRes.updatedAuthPassword) {
      return { status: 'UNLINKED', resolvedEmail };
    }
    const firebaseIdToken =
      typeof fbUser.getIdToken === 'function'
        ? await fbUser.getIdToken(true).catch(() => undefined)
        : undefined;
    return {
      status: 'SYNCED',
      firebaseIdToken,
      resolvedEmail: fbUser.email || resolvedEmail,
    };
  } catch (updateErr) {
    if (isFirebaseOperationNotAllowedError(updateErr)) {
      return {
        status: 'EMAIL_PASSWORD_DISABLED',
        resolvedEmail,
        errorCode: extractFirebaseAuthErrorCode(updateErr) || 'auth/operation-not-allowed',
      };
    }
    throw toFirebaseAuthError(updateErr);
  }
}

export async function sendFirebasePasswordResetLink(email: string): Promise<void> {
  if (!authInstance) {
    throw new FirebaseAuthServiceError('Firebase Auth client is not initialized.', 'auth/app-not-authorized');
  }
  try {
    await sendPasswordResetEmail(authInstance, email.trim());
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

export async function verifyFirebasePasswordResetOobCode(oobCode: string): Promise<string> {
  if (!authInstance) {
    throw new FirebaseAuthServiceError('Firebase Auth client is not initialized.', 'auth/app-not-authorized');
  }
  try {
    return await verifyPasswordResetCode(authInstance, oobCode.trim());
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

export async function confirmFirebasePasswordReset(
  oobCode: string,
  newPassword: string
): Promise<void> {
  if (!authInstance) {
    throw new FirebaseAuthServiceError('Firebase Auth client is not initialized.', 'auth/app-not-authorized');
  }
  try {
    await confirmPasswordReset(authInstance, oobCode.trim(), newPassword);
  } catch (err) {
    throw toFirebaseAuthError(err);
  }
}

export function isRetryableFirestoreError(error: unknown): boolean {
  const code = extractFirebaseErrorCode(error).toLowerCase();
  if (
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    code === 'invalid-argument' ||
    code === 'failed-precondition' ||
    code === 'already-exists' ||
    code === 'not-found' ||
    code === 'storage/unauthorized' ||
    code === 'storage/object-not-found' ||
    code === 'storage/unauthenticated'
  ) {
    return false;
  }
  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    code === 'resource-exhausted' ||
    code === 'internal' ||
    code === 'unknown' ||
    code === 'storage/retry-limit-exceeded'
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error || '').toLowerCase();
  return (
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('client is offline') ||
    msg.includes('failed to fetch')
  );
}

export const DEFAULT_BUSINESS_ID = 'MUN_COMPUTER_MAIN';

export function resolveBusinessId(candidate?: unknown): string {
  const cleaned = String(candidate ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return cleaned.length >= 2 ? cleaned : DEFAULT_BUSINESS_ID;
}

export function withStandardCloudFields<T extends Record<string, unknown>>(
  data: T,
  opts: {
    recordId: string;
    authUserUid: string;
    businessId?: unknown;
    status?: string;
    existingData?: Record<string, unknown>;
  }
): T & {
  recordId: string;
  businessId: string;
  createdByUid: string;
} {
  const existingUid =
    typeof opts.existingData?.createdByUid === 'string' && opts.existingData.createdByUid
      ? opts.existingData.createdByUid
      : opts.authUserUid;
  const resolvedBiz = resolveBusinessId(opts.existingData?.businessId ?? opts.businessId);
  return {
    ...data,
    recordId: String(opts.existingData?.recordId || opts.recordId).slice(0, 128),
    businessId: resolvedBiz,
    createdByUid: existingUid,
    ...(opts.status ? { status: opts.status } : {}),
  };
}

export function extractFirebaseErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code || '').trim();
    if (code) return code;
  }
  const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const bracketMatch = /^\[([a-z0-9/_-]+)\]/i.exec(msg.trim());
  if (bracketMatch?.[1]) return bracketMatch[1];
  const lower = msg.toLowerCase();
  if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
    return 'permission-denied';
  }
  if (lower.includes('unauthenticated')) return 'unauthenticated';
  if (lower.includes('failed-precondition')) return 'failed-precondition';
  if (lower.includes('invalid-argument')) return 'invalid-argument';
  if (lower.includes('deadline-exceeded')) return 'deadline-exceeded';
  if (lower.includes('aborted')) return 'aborted';
  if (lower.includes('unavailable') || lower.includes('client is offline')) return 'unavailable';
  if (lower.includes('storage/unauthorized')) return 'storage/unauthorized';
  if (lower.includes('storage/object-not-found')) return 'storage/object-not-found';
  if (lower.includes('storage/retry-limit-exceeded')) return 'storage/retry-limit-exceeded';
  return '';
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = authInstance?.currentUser;
  const code = extractFirebaseErrorCode(error);
  const rawMessage = error instanceof Error ? error.message : String(error);
  const errorText =
    code && !rawMessage.includes(`[${code}]`) ? `[${code}] ${rawMessage}` : rawMessage;
  const errInfo: FirestoreErrorInfo = {
    error: errorText,
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<{ ok: boolean; error?: string }> {
  if (!dbInstance || typeof window === 'undefined') {
    return { ok: false, error: 'Firestore not initialized.' };
  }
  try {
    const activeUser = await waitForFirebaseAuthReady();
    if (!activeUser || activeUser.isAnonymous) {
      return {
        ok: false,
        error: 'Sign in with Email and Password to connect Cloud Firestore.',
      };
    }
    await getDocFromServer(doc(dbInstance, 'test', 'connection'));
    return { ok: true };
  } catch (error) {
    const code = extractFirebaseErrorCode(error);
    const msg = error instanceof Error ? error.message : String(error);
    const lower = msg.toLowerCase();
    if (lower.includes('the client is offline') || code === 'unavailable') {
      console.error('Please check your Firebase configuration.');
      return { ok: false, error: 'Cloud database client is offline.' };
    }
    if (code === 'permission-denied' || lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      return {
        ok: false,
        error: authInstance?.currentUser && !authInstance.currentUser.isAnonymous
          ? 'Cloud database access denied by security rules.'
          : 'Sign in with Email and Password to connect Cloud Firestore.',
      };
    }
    return { ok: false, error: msg };
  }
}

export async function waitForFirebaseAuthReady(): Promise<User | null> {
  if (!authInstance) return null;
  if (typeof window !== 'undefined') {
    await ensureBrowserLocalPersistence();
  }
  if (authInstance.currentUser) {
    if (authInstance.currentUser.isAnonymous) {
      await signOut(authInstance).catch(() => {});
      return null;
    }
    return authInstance.currentUser;
  }
  return new Promise<User | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        unsub();
        const cur = authInstance?.currentUser ?? null;
        if (cur?.isAnonymous) {
          void signOut(authInstance!).catch(() => {});
          resolve(null);
          return;
        }
        resolve(cur);
      }
    }, 2200);
    const unsub = onAuthStateChanged(authInstance!, (user) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        unsub();
        if (user?.isAnonymous) {
          void signOut(authInstance!).catch(() => {});
          resolve(null);
          return;
        }
        resolve(user);
      }
    });
  });
}

export async function signOutFirebase(): Promise<void> {
  if (!authInstance) return;
  await signOut(authInstance);
}

/**
 * Demo/test cleanup now runs exclusively on the authenticated backend endpoint
 * (`POST /api/v1/security/purge-demo-data` via Firebase Admin SDK) so direct
 * client Firestore collection scans/deletions are never executed under strict rules.
 */
export async function purgeDemoDataFromClientFirestore(_options?: {
  demoOnly?: boolean;
}): Promise<{
  connected: boolean;
  deletedDocs: number;
  skippedCollections: string[];
}> {
  return {
    connected: Boolean(dbInstance && authInstance?.currentUser && !authInstance.currentUser.isAnonymous),
    deletedDocs: 0,
    skippedCollections: [],
  };
}

export function resolveFinancialYearCodeIST(date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: 'numeric',
    }).formatToParts(date);
    const year = Number(parts.find((p) => p.type === 'year')?.value || date.getFullYear());
    const month = Number(parts.find((p) => p.type === 'month')?.value || date.getMonth() + 1);
    const startYear = month >= 4 ? year : year - 1;
    const endYear = startYear + 1;
    return `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
  } catch {
    const y = date.getFullYear();
    const m = date.getMonth() + 1;
    const startYear = m >= 4 ? y : y - 1;
    return `${String(startYear).slice(-2)}${String(startYear + 1).slice(-2)}`;
  }
}

export function getIstMonthCode(date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      month: '2-digit',
    }).formatToParts(date);
    return (
      parts.find((p) => p.type === 'month')?.value ||
      String(date.getMonth() + 1).padStart(2, '0')
    );
  } catch {
    return String(date.getMonth() + 1).padStart(2, '0');
  }
}

export function getCurrentUserIdPrefix(date = new Date()): string {
  return `MC${resolveFinancialYearCodeIST(date)}${getIstMonthCode(date)}`;
}

export function extractFriendlyErrorMessage(
  err: unknown,
  fallback = 'An unexpected error occurred. Please check your input and try again.'
): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const directCode = extractFirebaseErrorCode(err);
  const fieldErrors =
    err && typeof err === 'object' && 'errors' in err
      ? (err as { errors?: Record<string, string[] | string> }).errors
      : undefined;
  const fieldDetails = fieldErrors
    ? Object.values(fieldErrors)
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean)
    : [];

  if (!raw && fieldDetails.length === 0) return fallback;
  let msg = raw || fallback;
  let pathSuffix = '';
  try {
    const parsed = JSON.parse(raw) as {
      error?: string;
      message?: string;
      path?: string | null;
    };
    if (parsed && (parsed.error || parsed.message)) {
      msg = parsed.error || parsed.message || msg;
      if (parsed.path) pathSuffix = ` (${parsed.path})`;
    }
  } catch {
    // Plain string error message
  }

  const code = directCode || extractFirebaseErrorCode(msg);
  const lower = msg.toLowerCase();
  if (code === 'permission-denied' || lower.includes('missing or insufficient permissions')) {
    return `[permission-denied] Firestore security rules rejected this client operation${pathSuffix}.`;
  }
  if (code === 'unauthenticated') {
    return `[unauthenticated] Firebase client session is inactive${pathSuffix}. ERP operations continue via authenticated backend services.`;
  }
  if (code === 'unavailable') {
    return `[unavailable] Cloud Firestore service is unreachable or offline${pathSuffix}. Check internet connection and retry.`;
  }
  if (code === 'invalid-argument') {
    return `[invalid-argument] Firestore rejected an invalid field or payload${pathSuffix}: ${msg}`;
  }
  if (code === 'failed-precondition') {
    return `[failed-precondition] Firestore precondition or index check failed${pathSuffix}: ${msg}`;
  }
  if (code === 'storage/unauthorized') {
    return `[storage/unauthorized] Firebase Storage security rules denied access${pathSuffix}. Ensure Cloud Auth & Storage rules permit customer photo uploads.`;
  }
  if (code === 'storage/object-not-found') {
    return `[storage/object-not-found] Uploaded customer photograph could not be verified in Firebase Storage${pathSuffix}.`;
  }
  if (pathSuffix && !msg.includes(pathSuffix)) {
    msg = `${msg}${pathSuffix}`;
  }
  if (fieldDetails.length > 0) {
    const joined = fieldDetails.join(' ');
    if (!msg.includes(joined)) {
      return `${msg.replace(/\.$/, '')}: ${joined}`;
    }
  }
  return msg;
}

export function timestampToIso(value: unknown, fallback = new Date().toISOString()): string {
  if (
    value &&
    typeof value === 'object' &&
    'toDate' in value &&
    typeof (value as { toDate: () => Date }).toDate === 'function'
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return fallback;
}

export function optionalTimestampToIso(value: unknown): string | null {
  if (
    value &&
    typeof value === 'object' &&
    'toDate' in value &&
    typeof (value as { toDate: () => Date }).toDate === 'function'
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  return null;
}

const observedCloudDocUpdatedAtMs = new Map<string, number>();

export function toCloudTimestampMillis(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'object') {
    const obj = value as {
      toMillis?: () => number;
      toDate?: () => Date;
      seconds?: number;
      nanoseconds?: number;
    };
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof obj.toDate === 'function') {
      const ms = obj.toDate().getTime();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof obj.seconds === 'number') {
      return obj.seconds * 1000 + Math.floor(Number(obj.nanoseconds || 0) / 1_000_000);
    }
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function recordCloudDocTimestamp(path: string, updatedAt: unknown): void {
  const ms = toCloudTimestampMillis(updatedAt);
  if (ms !== null && path) {
    observedCloudDocUpdatedAtMs.set(path, ms);
  }
}

export async function assertTransactionDocNotStale(
  tx: Transaction,
  ref: DocumentReference,
  path: string,
  expectedUpdatedAt?: unknown
): Promise<{ exists: boolean; data?: Record<string, unknown> }> {
  const snap = await tx.get(ref);
  if (!snap.exists()) {
    return { exists: false };
  }
  const data = (snap.data() || {}) as Record<string, unknown>;
  const serverMs = toCloudTimestampMillis(data.updatedAt);
  const callerMs = toCloudTimestampMillis(expectedUpdatedAt);
  const observedMs = observedCloudDocUpdatedAtMs.get(path) ?? null;
  const baselineMs = callerMs ?? observedMs;
  if (serverMs !== null && baselineMs !== null && serverMs - baselineMs > 1000) {
    throw new Error(
      `[failed-precondition] Concurrency conflict on ${path}: record was modified by another session. Refresh and retry.`
    );
  }
  if (serverMs !== null) {
    observedCloudDocUpdatedAtMs.set(path, serverMs);
  }
  return { exists: true, data };
}

const UI_PREFS_CACHE_KEY = 'mun_ui_prefs_v1';

export function getCachedUiPrefs(): { theme?: ThemeMode; language?: LanguageCode } {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(UI_PREFS_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { theme?: string; language?: string };
    return {
      theme: parsed.theme === 'dark' ? 'dark' : parsed.theme === 'light' ? 'light' : undefined,
      language:
        parsed.language === 'bn' || parsed.language === 'hi' || parsed.language === 'en'
          ? parsed.language
          : undefined,
    };
  } catch {
    return {};
  }
}

export function cacheUiPrefs(prefs: { theme?: ThemeMode; language?: LanguageCode }): void {
  if (typeof window === 'undefined') return;
  try {
    const current = getCachedUiPrefs();
    window.localStorage.setItem(UI_PREFS_CACHE_KEY, JSON.stringify({ ...current, ...prefs }));
  } catch {
    // Ignore storage failure
  }
}

const ROLE_PERMISSIONS: Record<RoleName, Record<string, string[]>> = {
  ADMIN: {
    dashboard: ['VIEW', 'EXPORT', 'PRINT', 'MANAGE'],
    customers: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'MANAGE'],
    services: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE', 'FINANCIAL', 'MANAGE'],
    applications: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE', 'MANAGE'],
    transactions: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'FINANCIAL', 'MANAGE'],
    receipts: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'FINANCIAL'],
    invoices: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'FINANCIAL'],
    expenses: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'FINANCIAL'],
    daily_cash: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'FINANCIAL'],
    finance_engine: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'FINANCIAL', 'MANAGE'],
    employees: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'FINANCIAL', 'MANAGE'],
    products: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'FINANCIAL'],
    inventory: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'FINANCIAL'],
    documents: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT'],
    notifications: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'MANAGE'],
    reports: ['VIEW', 'PRINT', 'EXPORT', 'FINANCIAL', 'MANAGE'],
    users: ['VIEW', 'ADD', 'EDIT', 'DELETE', 'APPROVE', 'REJECT', 'MANAGE'],
    roles: ['VIEW', 'EDIT', 'ASSIGN', 'MANAGE'],
    permissions: ['VIEW', 'EDIT', 'APPROVE', 'REJECT', 'ASSIGN', 'MANAGE'],
    approvals: ['VIEW', 'APPROVE', 'REJECT', 'MANAGE'],
    approval_history: ['VIEW', 'EXPORT'],
    security_logs: ['VIEW', 'EXPORT', 'MANAGE'],
    settings: ['VIEW', 'EDIT', 'MANAGE'],
    settings_proposal: ['VIEW', 'ADD', 'APPROVE', 'REJECT'],
    service_rate_proposals: ['VIEW', 'ADD', 'APPROVE', 'REJECT'],
    csc_portal: ['VIEW', 'MANAGE'],
  },
  MANAGER: {
    dashboard: ['VIEW', 'PRINT'],
    customers: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    services: ['VIEW', 'ASSIGN', 'EXECUTE'],
    applications: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE'],
    transactions: ['VIEW', 'PRINT'],
    receipts: ['VIEW', 'ADD', 'PRINT'],
    invoices: ['VIEW', 'ADD', 'PRINT'],
    expenses: ['VIEW', 'ADD', 'PRINT'],
    daily_cash: ['VIEW', 'ADD', 'PRINT'],
    finance_engine: ['VIEW', 'ADD', 'PRINT', 'EXPORT'],
    employees: ['VIEW', 'PRINT'],
    products: ['VIEW', 'ADD', 'EDIT'],
    inventory: ['VIEW', 'ADD', 'EDIT'],
    documents: ['VIEW', 'ADD', 'PRINT', 'APPROVE', 'REJECT'],
    notifications: ['VIEW'],
    reports: ['VIEW', 'PRINT', 'EXPORT'],
    users: ['VIEW', 'ADD', 'EDIT'],
    roles: ['VIEW'],
    permissions: ['VIEW', 'ASSIGN'],
    approvals: ['VIEW', 'APPROVE'],
    approval_history: ['VIEW'],
    security_logs: ['VIEW'],
    settings: [],
    settings_proposal: ['VIEW', 'ADD'],
    service_rate_proposals: ['VIEW', 'ADD'],
    csc_portal: [],
  },
  STAFF: {
    dashboard: ['VIEW'],
    customers: ['VIEW', 'ADD'],
    services: ['VIEW', 'EXECUTE'],
    applications: ['VIEW', 'ADD', 'EDIT', 'EXECUTE'],
    transactions: [],
    receipts: ['VIEW', 'ADD', 'PRINT'],
    invoices: ['VIEW', 'PRINT'],
    expenses: [],
    daily_cash: ['VIEW', 'ADD'],
    finance_engine: ['VIEW'],
    employees: [],
    products: ['VIEW'],
    inventory: ['VIEW'],
    documents: ['VIEW', 'ADD'],
    notifications: ['VIEW'],
    reports: [],
    users: [],
    roles: [],
    permissions: [],
    approvals: [],
    approval_history: [],
    security_logs: [],
    settings: [],
    settings_proposal: [],
    service_rate_proposals: [],
    csc_portal: [],
  },
  EMPLOYEE: {
    dashboard: ['VIEW'],
    customers: ['VIEW'],
    services: ['VIEW'],
    applications: ['VIEW', 'EXECUTE'],
    transactions: [],
    receipts: ['VIEW'],
    invoices: ['VIEW'],
    expenses: [],
    daily_cash: [],
    finance_engine: [],
    employees: [],
    products: ['VIEW'],
    inventory: ['VIEW'],
    documents: ['VIEW'],
    notifications: ['VIEW'],
    reports: [],
    users: [],
    roles: [],
    permissions: [],
    approvals: [],
    approval_history: [],
    security_logs: [],
    settings: [],
    settings_proposal: [],
    service_rate_proposals: [],
    csc_portal: [],
  },
  AUDITOR: {
    dashboard: ['VIEW', 'PRINT'],
    customers: ['VIEW'],
    services: ['VIEW'],
    applications: ['VIEW'],
    transactions: ['VIEW', 'PRINT', 'EXPORT'],
    receipts: ['VIEW', 'PRINT'],
    invoices: ['VIEW', 'PRINT'],
    expenses: ['VIEW', 'PRINT'],
    daily_cash: ['VIEW', 'PRINT'],
    finance_engine: ['VIEW', 'PRINT', 'EXPORT'],
    employees: ['VIEW'],
    products: ['VIEW'],
    inventory: ['VIEW'],
    documents: ['VIEW'],
    notifications: ['VIEW'],
    reports: ['VIEW', 'PRINT', 'EXPORT'],
    users: ['VIEW'],
    roles: ['VIEW'],
    permissions: ['VIEW'],
    approvals: ['VIEW'],
    approval_history: ['VIEW', 'EXPORT'],
    security_logs: ['VIEW', 'EXPORT'],
    settings: ['VIEW'],
    settings_proposal: ['VIEW'],
    service_rate_proposals: ['VIEW'],
    csc_portal: [],
  },
  CUSTOMER: {
    dashboard: ['VIEW'],
    customers: [],
    services: ['VIEW'],
    applications: [],
    transactions: [],
    receipts: [],
    invoices: [],
    expenses: [],
    daily_cash: [],
    finance_engine: [],
    employees: [],
    products: [],
    inventory: [],
    documents: [],
    notifications: ['VIEW'],
    reports: [],
    users: [],
    roles: [],
    permissions: [],
    approvals: [],
    approval_history: [],
    security_logs: [],
    settings: [],
    settings_proposal: [],
    service_rate_proposals: [],
    csc_portal: ['VIEW'],
  },
};

export function buildPermissionsForRole(role: RoleName): Record<string, boolean> {
  const effective: Record<string, boolean> = {};
  const matrix = ROLE_PERMISSIONS[role];
  for (const [mod, perms] of Object.entries(matrix)) {
    for (const perm of [
      'VIEW',
      'ADD',
      'EDIT',
      'DELETE',
      'PRINT',
      'EXPORT',
      'APPROVE',
      'REJECT',
      'ASSIGN',
      'EXECUTE',
      'FINANCIAL',
      'MANAGE',
    ]) {
      effective[`${mod}.${perm}`] = perms.includes(perm);
    }
  }
  const canReport = role !== 'STAFF' && role !== 'CUSTOMER';
  const isAdmin = role === 'ADMIN';
  effective['report.view'] = canReport;
  effective['report.create'] = role === 'ADMIN' || role === 'MANAGER';
  effective['report.update'] = role === 'ADMIN' || role === 'MANAGER';
  effective['report.delete'] = isAdmin;
  effective['report.export.pdf'] = canReport;
  effective['report.export.excel'] = canReport;
  effective['report.print'] = canReport;
  effective['report.schedule'] = isAdmin;
  effective['report.archive.view'] = canReport;
  effective['report.audit.view'] = role === 'ADMIN' || role === 'AUDITOR';

  const isOperator = role === 'ADMIN' || role === 'MANAGER' || role === 'STAFF';
  effective['csc.customerReg'] = isOperator;
  effective['csc.orderCreate'] = isOperator;
  effective['csc.appEntry'] = isOperator;
  effective['csc.docUpload'] = isOperator;
  effective['csc.paymentEntry'] = isOperator;
  effective['csc.receiptPrint'] = isOperator;
  effective['csc.statusUpdate'] = isOperator;
  effective['csc.pvcOrderEntry'] = isOperator;
  effective['csc.customerSearch'] = isOperator;
  effective['csc.reportView'] = isAdmin || role === 'MANAGER';
  effective['csc.rateEdit'] = isAdmin;
  return effective;
}
