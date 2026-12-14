import {
  AccountStatus,
  RoleName,
  UserProfile,
} from '../modules/types';
import {
  buildStandardDefaultPassword,
  validateStrongPassword,
} from '../../shared/passwordPolicy';
import {
  auth,
  buildPermissionsForRole,
  extractFriendlyErrorMessage,
  isFirebaseConfigured,
  signOutFirebase,
} from './firebase';
import {
  cacheClientUserDirectoryEntry,
  isEmailIdentifier,
} from './clientAuth';
import { setAuthToken, setCsrfToken } from './authTokenStorage';
import {
  ensureFirestoreUserProfile,
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import {
  clearActiveCloudUserContext,
  ListenerAccessOptions,
  resolveFirestoreListenerScope,
} from './firestoreAccess';
import { securityRequest } from './securityApi';
import {
  API_SYNC_TOPICS,
  assertAuthenticatedApiSession,
  emitApiSyncTopic,
  subscribeApiResource,
} from './realtimeApiSync';

export const USERS_COLLECTION = 'users';
export const SESSIONS_COLLECTION = 'sessions';

export class FirestoreAuthError extends Error {
  public readonly code: string;

  constructor(message: string, code = 'auth_error') {
    super(message);
    this.name = 'FirestoreAuthError';
    this.code = code;
  }
}

export function normalizeUserId(raw: string): string {
  const clean = String(raw || '').trim().toUpperCase();
  if (clean === 'MC262711001') return 'MC2627110001';
  return clean;
}

export function normalizeIndianMobile(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (digits.length > 10) return `+91${digits.slice(-10)}`;
  return digits ? `+91${digits}` : '';
}

function buildAvatarInitials(fullName: string): string {
  const initials = String(fullName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return initials || 'MC';
}

function normalizeServerUserProfile(raw: Partial<UserProfile>): UserProfile {
  const userId = normalizeUserId(String(raw.userId || ''));
  const fullName = String(raw.fullName || 'MUN User').trim();
  const role = (raw.role || 'STAFF') as RoleName;
  const isMasterAdmin = userId === 'MC2627110002' ? false : Boolean(raw.isMasterAdmin || userId === 'MC2627110001');
  return {
    id: typeof raw.id === 'number' ? raw.id : Number(userId.replace(/\D/g, '').slice(-4)) || 1,
    userId,
    firebaseUid: raw.firebaseUid,
    isMasterAdmin,
    fullName,
    role,
    mobile: String(raw.mobile || ''),
    email: String(raw.email || ''),
    address: String(raw.address || ''),
    designation: raw.designation,
    departmentCode: raw.departmentCode,
    joiningDate: raw.joiningDate,
    emergencyContact: raw.emergencyContact,
    profilePhotoUrl: raw.profilePhotoUrl,
    aadhaarMasked: raw.aadhaarMasked,
    hasAadhaar: Boolean(raw.hasAadhaar || raw.aadhaarMasked),
    branch: String(raw.branch || 'Main Service Center'),
    status: (raw.status || 'ACTIVE') as AccountStatus,
    mobileVerified: Boolean(raw.mobileVerified ?? true),
    emailVerified: Boolean(raw.emailVerified ?? false),
    isLocked: Boolean(raw.isLocked ?? false),
    mustChangePassword: Boolean(raw.mustChangePassword ?? false),
    passwordMigrationRequired: Boolean(raw.passwordMigrationRequired ?? false),
    isFirstLogin: Boolean(raw.isFirstLogin ?? false),
    passwordChanged: raw.passwordChanged !== false,
    passwordChangedAt: raw.passwordChangedAt,
    createdAt: raw.createdAt || new Date().toISOString(),
    avatarInitials: raw.avatarInitials || buildAvatarInitials(fullName),
    permissions: raw.permissions ?? buildPermissionsForRole(role),
  };
}

/**
 * Retained for compatibility: profile bootstrapping now runs automatically after
 * authenticated Email/Password login via backend API + self UID profile sync.
 */
export async function ensureCoreUsersSeededInFirestore(): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const activeUser = auth?.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : null;
  if (!activeUser) return;
  await ensureFirestoreUserProfile(activeUser);
}

/**
 * Real-time authenticated subscription for the user directory (`GET /api/users` + SSE).
 * Restricted strictly to ACTIVE ADMIN, MANAGER, or AUDITOR roles.
 */
export function subscribeUsersFromFirestore(
  onData: (users: UserProfile[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  const scope = resolveFirestoreListenerScope('users', options);
  if (!scope.allowed) {
    reportModuleSyncState('users', { phase: 'empty', count: 0 });
    return () => {};
  }

  reportModuleSyncState('users', { phase: 'loading' });

  return subscribeApiResource<UserProfile[]>(
    API_SYNC_TOPICS.users,
    async () => {
      const res = await securityRequest<UserProfile[]>('/api/users');
      const list = (Array.isArray(res.data) ? res.data : []).map((u) => normalizeServerUserProfile(u));
      for (const profile of list) {
        if (profile.email) {
          cacheClientUserDirectoryEntry({
            userId: profile.userId,
            uid: profile.firebaseUid || profile.userId,
            email: profile.email,
            fullName: profile.fullName,
            role: profile.role,
            maskedMobile: profile.mobile,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      return list.sort((a, b) => {
        if (Boolean(a.isMasterAdmin) !== Boolean(b.isMasterAdmin)) return a.isMasterAdmin ? -1 : 1;
        const aTime = Date.parse(a.createdAt || '') || 0;
        const bTime = Date.parse(b.createdAt || '') || 0;
        if (bTime !== aTime) return bTime - aTime;
        return a.userId.localeCompare(b.userId);
      });
    },
    (sorted) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('users', {
        phase: sorted.length > 0 ? 'ready' : 'empty',
        count: sorted.length,
      });
      onData(sorted);
    },
    (err) => {
      const msg = extractFriendlyErrorMessage(err, 'Failed to sync users from backend API.');
      recordCloudSyncError(msg);
      reportModuleSyncError('users', err);
      if (onError) onError(err);
    }
  );
}

/**
 * Real-time authenticated subscription for the signed-in user's authoritative backend profile (`/api/auth/me`).
 */
export function subscribeCurrentUserFromFirestore(
  userId: string,
  onData: (user: UserProfile | null) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  const cleanId = normalizeUserId(userId);
  if (!cleanId) {
    return () => {};
  }
  const scope = resolveFirestoreListenerScope('user_self', {
    ...options,
    uid: options?.uid || cleanId,
  });
  if (!scope.allowed) {
    return () => {};
  }

  return subscribeApiResource<UserProfile | null>(
    API_SYNC_TOPICS.users,
    async () => {
      const res = await securityRequest<{
        user?: UserProfile;
        permissions?: Record<string, boolean>;
      }>('/api/auth/me');
      if (!res.data?.user) return null;
      return normalizeServerUserProfile({
        ...res.data.user,
        permissions: res.data.permissions ?? res.data.user.permissions,
      });
    },
    (profile) => {
      recordCloudSyncSuccess();
      onData(profile);
    },
    (err) => {
      if (onError) onError(err);
    },
    { pollIntervalMs: 30_000, immediate: false }
  );
}

export interface CreateUserFirestoreInput {
  fullName: string;
  role: 'MANAGER' | 'STAFF';
  mobile: string;
  email?: string;
  address: string;
  branch?: string;
  designation?: string;
  departmentCode?: string;
  joiningDate?: string;
  emergencyContact?: string;
  useStandardDefaultPassword: boolean;
  password?: string;
  confirmPassword?: string;
  aadhaarNumber?: string;
  aadhaarConsent?: boolean;
  actorUserId: string;
}

/**
 * Provisions a new user account via authenticated backend API (`POST /api/users`)
 * and mirrors the Email/Password credential to Firebase Auth when configured.
 */
export async function createUserInFirestore(
  input: CreateUserFirestoreInput
): Promise<UserProfile> {
  assertAuthenticatedApiSession('create user account');
  const fullName = String(input.fullName || '').trim();
  if (fullName.length < 2) {
    throw new Error('Full legal name must be at least 2 characters.');
  }
  const normalizedMobile = normalizeIndianMobile(input.mobile);
  const mobileDigits = normalizedMobile.replace(/\D/g, '').slice(-10);
  if (mobileDigits.length !== 10) {
    throw new Error('Enter a valid 10-digit Indian mobile number.');
  }
  const address = String(input.address || '').trim();
  if (address.length < 3) {
    throw new Error('Address is required.');
  }

  const cleanEmailInput = String(input.email || '').trim().toLowerCase();
  if (!isEmailIdentifier(cleanEmailInput)) {
    throw new Error('Enter a valid email address for Firebase Email/Password sign-in.');
  }

  const cleanAadhaar = String(input.aadhaarNumber || '').replace(/\D/g, '');
  if (cleanAadhaar.length > 0) {
    if (cleanAadhaar.length !== 12) {
      throw new Error('Aadhaar number must be exactly 12 digits if provided.');
    }
    if (!input.aadhaarConsent) {
      throw new Error('Confirm informed user consent before storing masked Aadhaar.');
    }
  }

  if (!input.useStandardDefaultPassword) {
    const cleanPwd = String(input.password || '').trim();
    const cleanConfirm = String(input.confirmPassword || '').trim();
    const policyError = validateStrongPassword(cleanPwd);
    if (policyError) {
      throw new Error(policyError);
    }
    if (cleanPwd !== cleanConfirm) {
      throw new Error('Password and confirmation password do not match.');
    }
  }

  const res = await securityRequest<{
    user?: UserProfile;
    registrationRequest?: {
      requestId: string;
      applicantName: string;
      requestedRole: RoleName;
      mobile: string;
      email?: string;
      address: string;
      designation?: string;
      departmentCode?: string;
      joiningDate?: string;
      createdAt?: string;
    };
    requiresApproval?: boolean;
  }>('/api/users', {
    method: 'POST',
    body: JSON.stringify({
      fullName,
      role: input.role,
      mobile: normalizedMobile,
      email: cleanEmailInput,
      address,
      branch: (input.branch || 'Main Service Center').trim(),
      designation: (input.designation || 'CSC Counter Executive').trim(),
      departmentCode: (input.departmentCode || 'DEPT-CSC').trim(),
      joiningDate: (input.joiningDate || new Date().toISOString().slice(0, 10)).trim(),
      emergencyContact: input.emergencyContact?.trim()
        ? normalizeIndianMobile(input.emergencyContact)
        : undefined,
      useStandardDefaultPassword: input.useStandardDefaultPassword,
      ...(input.useStandardDefaultPassword
        ? {}
        : {
            password: String(input.password || '').trim(),
            confirmPassword: String(input.confirmPassword || '').trim(),
          }),
      ...(cleanAadhaar
        ? {
            aadhaarNumber: cleanAadhaar,
            aadhaarConsent: Boolean(input.aadhaarConsent),
          }
        : {}),
    }),
  });

  emitApiSyncTopic(API_SYNC_TOPICS.users);

  if (res.data?.requiresApproval && res.data.registrationRequest) {
    const reqRec = res.data.registrationRequest;
    return normalizeServerUserProfile({
      userId: reqRec.requestId,
      fullName: reqRec.applicantName,
      role: reqRec.requestedRole || 'STAFF',
      mobile: reqRec.mobile,
      email: reqRec.email || cleanEmailInput,
      address: reqRec.address,
      designation: reqRec.designation,
      departmentCode: reqRec.departmentCode,
      joiningDate: reqRec.joiningDate,
      status: 'PENDING',
      createdAt: reqRec.createdAt || new Date().toISOString(),
    });
  }

  if (!res.data?.user) {
    throw new Error('Backend did not return the created user profile.');
  }

  const createdUser = normalizeServerUserProfile(res.data.user);

  cacheClientUserDirectoryEntry({
    userId: createdUser.userId,
    uid: createdUser.firebaseUid || createdUser.userId,
    email: createdUser.email || cleanEmailInput,
    fullName: createdUser.fullName,
    role: createdUser.role,
    maskedMobile: createdUser.mobile || normalizedMobile,
    updatedAt: new Date().toISOString(),
  });

  return createdUser;
}

export async function updateUserStatusInFirestore(
  userId: string,
  nextStatus: AccountStatus
): Promise<UserProfile> {
  assertAuthenticatedApiSession('update user status');
  const cleanId = normalizeUserId(userId);
  if (cleanId === 'MC2627110001' && nextStatus !== 'ACTIVE') {
    throw new Error('Master Admin account MC2627110001 cannot be suspended or deactivated.');
  }
  const res = await securityRequest<UserProfile>(
    `/api/users/${encodeURIComponent(cleanId)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus }),
    }
  );
  emitApiSyncTopic(API_SYNC_TOPICS.users);
  return normalizeServerUserProfile(res.data);
}

export async function updateUserProfileInFirestore(
  userId: string,
  updates: {
    fullName?: string;
    email?: string;
    address?: string;
    designation?: string;
    emergencyContact?: string;
  }
): Promise<UserProfile> {
  assertAuthenticatedApiSession('update user profile');
  const cleanId = normalizeUserId(userId);
  const payload: Record<string, unknown> = {};
  if (updates.fullName !== undefined && updates.fullName.trim()) {
    payload.fullName = updates.fullName.trim().slice(0, 120);
  }
  if (updates.email !== undefined) {
    payload.email = updates.email.trim().slice(0, 160);
  }
  if (updates.address !== undefined) {
    payload.address = updates.address.trim().slice(0, 300);
  }
  if (updates.designation !== undefined) {
    payload.designation = updates.designation.trim().slice(0, 120);
  }
  if (updates.emergencyContact !== undefined) {
    payload.emergencyContact = updates.emergencyContact.trim()
      ? normalizeIndianMobile(updates.emergencyContact).slice(0, 32)
      : '';
  }

  const res = await securityRequest<UserProfile>(
    `/api/users/${encodeURIComponent(cleanId)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    }
  );
  emitApiSyncTopic(API_SYNC_TOPICS.users);
  return normalizeServerUserProfile(res.data);
}

/**
 * Updates the currently signed-in user's password via `/api/users/:id/change-password`.
 */
export async function changeUserPasswordInFirestore(
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<UserProfile> {
  assertAuthenticatedApiSession('change account password');
  const cleanId = normalizeUserId(userId);
  const policyErr = validateStrongPassword(newPassword);
  if (policyErr) throw new Error(policyErr);
  if (newPassword === currentPassword) {
    throw new Error('New password must be different from your current password.');
  }

  const res = await securityRequest<{
    user: UserProfile;
    accessToken?: string;
    csrfToken?: string;
  }>(`/api/users/${encodeURIComponent(cleanId)}/change-password`, {
    method: 'POST',
    body: JSON.stringify({
      currentPassword,
      newPassword,
      confirmPassword: newPassword,
      firebaseAuthSyncStatus: 'EMAIL_PASSWORD_DISABLED',
    }),
  });

  if (res.data?.accessToken) {
    setAuthToken(res.data.accessToken);
  }
  if (res.data?.csrfToken) {
    setCsrfToken(res.data.csrfToken);
  }

  emitApiSyncTopic(API_SYNC_TOPICS.users);
  return normalizeServerUserProfile(res.data.user);
}

/**
 * Backend-authorized Admin password update (`POST /api/users/:id/set-password`).
 */
export async function adminSetUserPasswordInFirestore(
  userId: string,
  opts: {
    useStandardDefaultPassword?: boolean;
    newPassword?: string;
    requireChangeOnNextLogin?: boolean;
  }
): Promise<UserProfile> {
  assertAuthenticatedApiSession('set user password');
  const cleanId = normalizeUserId(userId);
  if (!opts.useStandardDefaultPassword && opts.newPassword) {
    const policyErr = validateStrongPassword(opts.newPassword.trim());
    if (policyErr) throw new Error(policyErr);
  }

  const res = await securityRequest<{ user: UserProfile }>(
    `/api/users/${encodeURIComponent(cleanId)}/set-password`,
    {
      method: 'POST',
      body: JSON.stringify({
        useStandardDefaultPassword: Boolean(opts.useStandardDefaultPassword),
        newPassword: opts.newPassword?.trim(),
        confirmPassword: opts.newPassword?.trim(),
        requireChangeOnNextLogin: Boolean(opts.requireChangeOnNextLogin),
      }),
    }
  );

  const updated = normalizeServerUserProfile(res.data.user);
  emitApiSyncTopic(API_SYNC_TOPICS.users);
  return updated;
}

export interface VerifiedFirestoreLoginResult {
  user: UserProfile;
  permissions: Record<string, boolean>;
  accessToken?: string;
  csrfToken?: string;
  session: {
    id: string;
    rememberMe: boolean;
    expiresAt: string;
  };
}

/**
 * Disabled: Direct Firebase Email/Password authentication has been removed in favor of
 * the backend 4-layer login flow (User ID+Password -> CAPTCHA -> SMS OTP -> TOTP).
 */
export async function verifyUserCredentialsInFirestore(
  _identifierInput: string,
  _passwordInput: string,
  _rememberMe = true
): Promise<VerifiedFirestoreLoginResult> {
  throw new FirestoreAuthError(
    'Direct Firebase Email/Password login has been removed. Sign in using the 4-layer security verification flow.',
    'auth/disabled'
  );
}

/**
 * Session restoration uses HTTP-only server cookies via `GET /api/auth/session-status`.
 */
export async function restoreActiveFirestoreSession(): Promise<VerifiedFirestoreLoginResult | null> {
  return null;
}

export async function revokeActiveFirestoreSession(): Promise<void> {
  await securityRequest('/api/auth/logout', {
    method: 'POST',
    body: '{}',
    timeoutMs: 2500,
    suppressNetworkErrorLog: true,
  }).catch(() => {});
  setAuthToken(null);
  setCsrfToken(null);
  clearActiveCloudUserContext();
  await signOutFirebase().catch(() => {});
}
