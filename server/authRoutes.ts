import crypto from 'node:crypto';
import { Express, NextFunction, Request, Response } from 'express';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import {
  decryptSensitiveField,
  decryptTotpSecret,
  encryptSensitiveField,
  encryptTotpSecret,
  findMatchingRecoveryCodeIndex,
  generateNumericOtp,
  generateRecoveryCodes,
  generateToken,
  hashPassword,
  hashRecoveryCode,
  hmacOtp,
  parseCookies,
  redactSensitiveErrorText,
  sanitizeText,
  sha256,
  validateEncryptionConfiguration,
  verifyPassword,
  verifyTimingSafeHex,
} from './crypto.js';
import { getCaptchaConfig, issueSvgCaptcha, verifyServerCaptcha } from './captchaService.js';
import {
  isFast2SmsConfigured,
  isSandboxOtpAllowed,
  sendFast2SmsOtp,
  sendFast2SmsTemplateMessage,
} from './fast2smsService.js';
import {
  assertAuthoritativeAuthPersistenceAsync,
  assertRequiredAdminFirestoreWrite,
  consumeAuthChallengeInFirebase,
  consumeOtpChallengeInFirebase,
  findAndRefreshUserByIdentifierFromFirebase,
  FirestorePersistenceError,
  type GlobalDeviceQuotaRecordLike,
  hydratePhase03IntegrationsFromFirebase,
  inspectAuthChallengeInFirebase,
  inspectOtpChallengeInFirebase,
  isAuthoritativeAuthPersistenceAvailable,
  isAuthoritativeFirestoreRequired,
  isFirebaseAdminActive,
  logSafeFirestoreSyncError,
  refreshUserRecordFromFirebase,
  removeAuthChallengeFromFirebase,
  runGlobalDeviceQuotaTransaction,
  syncAuthChallengeToFirebase,
  syncOtpChallengeToFirebase,
  syncSessionRecordToFirebase,
  syncUserRecordToFirebase,
  type VerifiedFirestoreUserProfile,
  verifyActiveSessionInFirebase,
} from './firebaseAdminDb.js';
import {
  getRuntimeEnvironment,
  isEphemeralDevAuthAllowed,
} from './runtimeEnv.js';
import {
  commitDomainToFirestore,
  recordDirectWriteInActiveContext,
  type StoreBundle,
  withOperationLock,
} from './firestoreRepo.js';
import { MAX_REMEMBER_ME_MS, SecurityStore } from './securityStore.js';
import { Phase03Store } from './phase03Store.js';
import { Phase08Store } from './phase08/phase08Store.js';
import {
  DEVICE_BINDING_COOKIE,
  generateRandomDeviceId,
  parsePrivacyDeviceMetadata,
  resolveBoundDeviceMetadata,
  signDeviceBindingToken,
  verifyDeviceBindingToken,
} from './phase08/phase08Crypto.js';
import {
  AuthChallenge,
  AuthChallengeStage,
  ModuleKey,
  OtpChallenge,
  PermissionType,
  ServerSession,
  ServerUser,
} from './types.js';
import {
  isPredictableDefaultPasswordFormat,
  validateStrongPassword,
} from '../shared/passwordPolicy.js';
import type { RateLimitPolicyScope } from './rateLimiter.js';

export interface AuthedRequest extends Request {
  authUser?: ServerUser;
  authSession?: ServerSession;
}

export type ResolvedSessionResult =
  | {
      ok: true;
      user: ServerUser;
      session: ServerSession;
      rawToken: string;
      source: 'bearer' | 'cookie';
      cookies: Record<string, string>;
    }
  | {
      ok: false;
      status: number;
      message: string;
      hasCookieToken: boolean;
      hasBearerToken: boolean;
    };

export interface AuthRoutesDeps {
  app: Express;
  store: SecurityStore;
  phase03Store: Phase03Store;
  phase08Store: Phase08Store;
  authRateLimiter: (req: Request, res: Response, next: NextFunction) => void;
  authRateLimitFor?: (
    scope: RateLimitPolicyScope
  ) => (req: Request, res: Response, next: NextFunction) => void;
  requireAuth: (req: AuthedRequest, res: Response, next: NextFunction) => void;
  resolveSessionFromRequest: (req: Request) => ResolvedSessionResult;
  requirePermission: (
    mod: ModuleKey,
    perm: PermissionType
  ) => (req: AuthedRequest, res: Response, next: NextFunction) => void;
  validateMutationOrigin?: (req: Request) => string | null;
  setSessionCookies: (res: Response, rawToken: string, csrfToken: string, maxAgeMs: number) => void;
  clearSessionCookies: (res: Response) => void;
  getClientIp: (req: Request) => string;
  getDeviceInfo: (req: Request) => string;
  apiSuccess: (res: Response, data: unknown, message?: string, status?: number) => Response;
  apiError: (
    res: Response,
    message: string,
    status?: number,
    errors?: Record<string, string[]>
  ) => Response;
  validateStrongPassword: (password: unknown) => string | null;
  persistSecurityState?: () => void;
  persistRuntimeState?: () => void;
  getRuntimeMeta?: () => {
    bootId: string;
    revision: number;
    cold: boolean;
    purgedAt: string | null;
    savedAt: string | null;
  };
  verifyFirebaseToken?: (
    idToken: string
  ) => Promise<{ uid: string; email?: string; emailVerified: boolean; authTime?: number } | null>;
  fetchFirestoreUserDoc?: (
    uid: string,
    idToken: string
  ) => Promise<VerifiedFirestoreUserProfile | null>;
  verifyRemoteSession?: (
    tokenHash: string,
    userId: string
  ) => Promise<{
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
  }>;
  syncUserPasswordHistory?: (user: ServerUser) => void;
}

const CHALLENGE_TTL_MS = 15 * 60_000;
const DUMMY_BCRYPT_HASH = hashPassword('MunDummyTimingGuard#2026!');

function createTotpInstance(user: ServerUser, base32Secret: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: 'MUN COMPUTER',
    label: user.email || user.userId,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(base32Secret),
  });
}

function maskMobileNumber(mobile?: string | null): string {
  const clean = typeof mobile === 'string' ? mobile.trim() : '';
  if (!clean) return 'Not configured';
  return clean.replace(/.(?=.{4})/g, '*');
}

function formatSafeAuthErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return 'Unexpected runtime error';
  const msg = redactSensitiveErrorText(err).replace(/[\r\n]+/g, ' ').trim();
  const code =
    'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const raw = code ? `${code}: ${msg}` : msg || err.name;
  // Never expose filesystem paths, env secrets, or long stack fragments to clients
  return raw.replace(/\/[^\s]+/g, '[path]').slice(0, 140) || 'Unexpected runtime error';
}

export function registerAuthRoutes(deps: AuthRoutesDeps): void {
  const {
    app,
    store,
    phase03Store,
    phase08Store,
    authRateLimiter,
    authRateLimitFor,
    requireAuth,
    resolveSessionFromRequest,
    requirePermission,
    validateMutationOrigin,
    setSessionCookies,
    clearSessionCookies,
    getClientIp,
    getDeviceInfo,
    apiSuccess,
    apiError,
    validateStrongPassword,
    persistSecurityState,
    persistRuntimeState,
    getRuntimeMeta,
    verifyRemoteSession: customVerifyRemoteSession,
    syncUserPasswordHistory,
  } = deps;
  const verifyRemoteSess = customVerifyRemoteSession ?? verifyActiveSessionInFirebase;
  const mergeUserHistoryLocal = (u: ServerUser, remoteHist?: string[]) => {
    const existingList = phase08Store.passwordHistory.get(u.userId) ?? [];
    const userHist = Array.isArray(u.passwordHistory) ? u.passwordHistory : [];
    const merged: string[] = [];
    for (const h of [...(Array.isArray(remoteHist) ? remoteHist : []), ...userHist, ...existingList]) {
      if (typeof h === 'string' && h.trim() && !merged.includes(h)) {
        merged.push(h);
      }
    }
    if (u.passwordHash && !merged.includes(u.passwordHash)) {
      merged.unshift(u.passwordHash);
    }
    if (merged.length > 0) {
      const capped = merged.slice(0, phase08Store.settings.passwordHistoryCount);
      phase08Store.passwordHistory.set(u.userId, capped);
      u.passwordHistory = [...capped];
    }
    syncUserPasswordHistory?.(u);
  };
  const rateLimit = (scope: RateLimitPolicyScope) =>
    authRateLimitFor ? authRateLimitFor(scope) : authRateLimiter;

  const respondWithAuthServerError = (
    req: Request,
    res: Response,
    context: string,
    fallbackMessage: string,
    err: unknown
  ) => {
    const errorName = err instanceof Error ? err.name : 'UnknownError';
    const errorCode =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    const errorMessage = redactSensitiveErrorText(err);
    const safeStack = err instanceof Error && err.stack ? redactSensitiveErrorText(err.stack) : undefined;
    console.error(`[${context}] ${req.method} ${req.originalUrl}`, {
      errorName,
      errorCode: errorCode || undefined,
      errorMessage,
      stack: safeStack,
    });
    if (!res.headersSent) {
      const safeDetail = formatSafeAuthErrorDetail(err);
      if (err instanceof FirestorePersistenceError) {
        return apiError(res, `${fallbackMessage} (${safeDetail})`, err.statusCode, {
          code: [err.code],
        });
      }
      return apiError(res, `${fallbackMessage} (${safeDetail})`, 500);
    }
    return undefined;
  };

  const sealChallengeToken = (prefix: 'ch1' | 'ch2' | 'ch3', payload: Record<string, unknown>): string => {
    const sealed = Buffer.from(encryptSensitiveField(JSON.stringify(payload))).toString('base64url');
    return `${prefix}.${sealed}`;
  };

  const appendDeviceBindingCookie = (req: Request, res: Response, deviceId: string): void => {
    const xfProto = req.headers['x-forwarded-proto'];
    const forwardedHttps =
      typeof xfProto === 'string' && xfProto.split(',')[0].trim().toLowerCase() === 'https';
    const isHttps = Boolean(req.secure || forwardedHttps || process.env.NODE_ENV === 'production');
    const sameSite = isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
    const signed = signDeviceBindingToken(deviceId);
    const cookieStr = `${DEVICE_BINDING_COOKIE}=${encodeURIComponent(signed)}; HttpOnly; ${sameSite}; Path=/; Max-Age=31536000`;
    res.append('Set-Cookie', cookieStr);
  };

  const loadValidChallenge = async (
    challengeId: unknown,
    expectedStage: AuthChallengeStage,
    req: Request,
    res: Response
  ): Promise<AuthChallenge | null> => {
    const id = String(challengeId || '').trim();
    if (!id) {
      apiError(res, 'Authentication challenge ID is required.', 422);
      return null;
    }
    if (
      store.revokedTokenHashes.has(sha256(`ch1-used:${id}`)) ||
      store.revokedTokenHashes.has(sha256(`ch2-used:${id}`)) ||
      store.revokedTokenHashes.has(sha256(`ch3-used:${id}`))
    ) {
      apiError(res, 'Authentication challenge has already been verified or superseded. Restart login from Step 1.', 403);
      return null;
    }
    const cloudChallenge = await inspectAuthChallengeInFirebase(id);
    if (cloudChallenge.checked && cloudChallenge.consumed) {
      store.revokedTokenHashes.add(sha256(`ch1-used:${id}`));
      store.revokedTokenHashes.add(sha256(`ch2-used:${id}`));
      store.revokedTokenHashes.add(sha256(`ch3-used:${id}`));
      store.authChallenges.delete(id);
      apiError(
        res,
        'Authentication challenge has already been verified or superseded. Restart login from Step 1.',
        403
      );
      return null;
    }

    let challenge = store.authChallenges.get(id);
    if (cloudChallenge.checked && cloudChallenge.challenge) {
      if (!challenge) {
        challenge = { ...cloudChallenge.challenge };
        store.authChallenges.set(id, challenge);
      } else {
        challenge.otpAttempts = Math.max(
          challenge.otpAttempts,
          Number(cloudChallenge.challenge.otpAttempts || 0)
        );
        challenge.totpAttempts = Math.max(
          challenge.totpAttempts,
          Number(cloudChallenge.challenge.totpAttempts || 0)
        );
      }
    }
    if (!challenge && (id.startsWith('ch1.') || id.startsWith('ch2.') || id.startsWith('ch3.'))) {
      try {
        const rawEnc = Buffer.from(id.slice(4), 'base64url').toString('utf8');
        const parsed = JSON.parse(decryptSensitiveField(rawEnc)) as {
          u?: string;
          rm?: boolean;
          ua?: string;
          c?: number;
          e?: number;
          s?: AuthChallengeStage;
          cv?: number;
          ov?: number;
          oid?: string;
          oh?: string;
          oe?: number;
          or?: number;
          ds?: 'DELIVERED' | 'SANDBOX' | 'FAILED';
          ts?: string;
        };
        const derivedStage: AuthChallengeStage = id.startsWith('ch1.')
          ? 'CAPTCHA'
          : id.startsWith('ch2.')
            ? 'SMS_OTP'
            : 'TOTP';
        const stage = parsed.s || derivedStage;
        if (parsed.u && parsed.ua && parsed.c && parsed.e && parsed.e > Date.now()) {
          challenge = {
            id,
            userId: parsed.u,
            stage,
            rememberMe: Boolean(parsed.rm),
            ipAddress: getClientIp(req),
            userAgentHash: parsed.ua,
            captchaVerifiedAt: parsed.cv,
            otpSaltId: parsed.oid,
            otpHash: parsed.oh,
            otpExpiresAt: parsed.oe,
            otpResendAvailableAt: parsed.or,
            otpDeliveryStatus: parsed.ds,
            otpVerifiedAt: parsed.ov,
            otpAttempts: 0,
            otpMaxAttempts: 5,
            totpAttempts: 0,
            totpMaxAttempts: 5,
            createdAt: parsed.c,
            expiresAt: parsed.e,
          };
          // Restore pending first-time TOTP setup secret across serverless cold starts if not yet enrolled
          if (parsed.ts) {
            const targetUser = store.findUserByUserId(parsed.u);
            if (targetUser && !targetUser.totpEnabled && !targetUser.totpSecretEncrypted) {
              targetUser.totpSecretEncrypted = parsed.ts;
            }
          }
          store.authChallenges.set(id, challenge);
        }
      } catch {
        challenge = undefined;
      }
    }
    if (!challenge) {
      apiError(res, 'Authentication session expired or invalid. Restart login from Step 1.', 401);
      return null;
    }
    if (challenge.expiresAt <= Date.now()) {
      store.authChallenges.delete(id);
      await removeAuthChallengeFromFirebase(id).catch((err) => {
        logSafeFirestoreSyncError(`auth_challenges delete ${id}`, err);
      });
      apiError(res, 'Authentication challenge timed out. Restart login from Step 1.', 401);
      return null;
    }
    if (challenge.stage !== expectedStage) {
      store.addSecurityLog({
        actorUserId: challenge.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Blocked out-of-order auth step attempt: expected ${challenge.stage}, tried ${expectedStage}.`,
      });
      apiError(
        res,
        `Sequential security violation: current required step is ${challenge.stage}.`,
        403
      );
      return null;
    }
    const uaHash = sha256(getDeviceInfo(req));
    if (challenge.userAgentHash !== uaHash) {
      store.addSecurityLog({
        actorUserId: challenge.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: 'Blocked auth challenge reuse from mismatched browser/client User-Agent.',
      });
      apiError(res, 'Client device signature mismatch. Restart sign-in.', 403);
      return null;
    }
    return challenge;
  };

  // Auth Capabilities Config
  app.get('/api/auth/config', async (_req, res) => {
    await hydratePhase03IntegrationsFromFirebase(phase03Store);
    const captcha = getCaptchaConfig();
    const smsCfg = phase03Store.getSmsGatewayConfig();
    return apiSuccess(res, {
      authMode: '4-layer-sequential',
      runtimeEnvironment: getRuntimeEnvironment(),
      ephemeralDevAuthAllowed: isEphemeralDevAuthAllowed(),
      authPersistenceRequired: isAuthoritativeFirestoreRequired(),
      authPersistenceAvailable: isAuthoritativeAuthPersistenceAvailable(),
      firebaseAuthRemoved: true,
      step1RouteRemoved: true,
      captchaProvider: captcha.provider,
      captchaSiteKey: captcha.siteKey,
      fast2smsConfigured: isFast2SmsConfigured(smsCfg),
      fast2smsRoute: smsCfg.route,
      fast2smsTemplateConfigured: Boolean(smsCfg.dltTemplateId),
      sandboxOtpAllowed: isSandboxOtpAllowed(),
      firebasePersistenceActive: isFirebaseAdminActive(),
    });
  });

  // CAPTCHA Challenge Generator
  app.get('/api/auth/captcha', rateLimit('captcha_fetch'), (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      const captchaConfig = getCaptchaConfig();
      const svgChallenge = issueSvgCaptcha(store);
      return apiSuccess(res, {
        provider: captchaConfig.provider,
        siteKey: captchaConfig.siteKey,
        challengeId: svgChallenge.captchaId,
        svg: svgChallenge.svg,
        questionHint: svgChallenge.questionHint,
      });
    } catch (err) {
      return respondWithAuthServerError(_req, res, 'captcha', 'Failed to generate CAPTCHA challenge', err);
    }
  });

  // Disable legacy shortcut login endpoint cleanly
  app.post('/api/auth/login', rateLimit('auth_login'), (_req, res) => {
    return apiError(
      res,
      'Legacy single-step login endpoint is disabled. Use sequential 4-layer authentication.',
      410
    );
  });

  // =========================================================================
  // LAYER 1: USER ID + PASSWORD VERIFICATION
  // =========================================================================
  app.post('/api/auth/login-credentials', rateLimit('auth_login_credentials'), async (req, res) => {
    try {
      await assertAuthoritativeAuthPersistenceAsync('login credentials');
      const { userId, password, rememberMe } = req.body ?? {};
      const rawIdentifier = typeof userId === 'string' ? sanitizeText(userId) : '';
      const cleanPassword = typeof password === 'string' ? password.trim() : '';

      if (!rawIdentifier || !cleanPassword) {
        return apiError(res, 'User ID and Password are required.', 422, {
          ...(!rawIdentifier ? { userId: ['User ID is required.'] } : {}),
          ...(!cleanPassword ? { password: ['Password is required.'] } : {}),
        });
      }

      const user = await findAndRefreshUserByIdentifierFromFirebase(store, rawIdentifier);

      store.pruneExpiredSecurityState();

      // Prevent User ID enumeration while still applying constant-time bcrypt work
      if (!user) {
        verifyPassword(cleanPassword, DUMMY_BCRYPT_HASH);
        store.addSecurityLog({
          actorUserId: rawIdentifier,
          eventType: 'LOGIN_FAILED',
          result: 'FAILURE',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: 'Step 1 credentials failed for unknown User ID.',
        });
        return apiError(res, 'Invalid User ID or password.', 401);
      }

      if (store.clearExpiredLock(user)) {
        persistSecurityState?.();
      }

      if (user.lockedUntil && user.lockedUntil > Date.now()) {
        // Perform constant-time bcrypt work to prevent lock timing oracle (SL-30)
        verifyPassword(cleanPassword, user.passwordHash || DUMMY_BCRYPT_HASH);
        const remainingMin = Math.ceil((user.lockedUntil - Date.now()) / 60_000);
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'LOGIN_FAILED',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked Step 1 attempt while account locked (${remainingMin}m remaining).`,
        });
        return apiError(
          res,
          'Account is temporarily locked due to failed login attempts. Try again later or use password reset.',
          423
        );
      }

      if (
        phase03Store.maintenanceSettings.maintenanceMode &&
        !store.isMasterAdminUser(user) &&
        !store.hasPermission(user, 'settings', 'EDIT')
      ) {
        return apiError(
          res,
          phase03Store.maintenanceSettings.maintenanceMessage ||
            'System is in Maintenance Mode. Only Admin sign-in is permitted.',
          503
        );
      }

      if (user.status !== 'ACTIVE') {
        // Always run constant-time password verification BEFORE revealing account status (SL-30)
        const nonActivePwdMatches =
          typeof user.passwordHash === 'string' && user.passwordHash.trim().length > 0
            ? verifyPassword(cleanPassword, user.passwordHash)
            : (verifyPassword(cleanPassword, DUMMY_BCRYPT_HASH), false);
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'LOGIN_FAILED',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked Step 1 login attempt for account status: ${user.status}.`,
        });
        if (!nonActivePwdMatches) {
          return apiError(res, 'Invalid User ID or password.', 401);
        }
        return apiError(
          res,
          'Unable to sign in to this account. Contact an Administrator if assistance is needed.',
          403
        );
      }

      if (typeof user.passwordHash !== 'string' || user.passwordHash.trim().length === 0) {
        verifyPassword(cleanPassword, DUMMY_BCRYPT_HASH);
        console.error('[Auth Step 1 Error] Missing or invalid passwordHash on user record:', user.userId);
        return apiError(
          res,
          'Account credential configuration is incomplete. Reset your password or contact Administrator.',
          500
        );
      }

      const localPasswordMatches = verifyPassword(cleanPassword, user.passwordHash);
      const prevUserBeforeStep1 = structuredClone(user);

      if (!localPasswordMatches) {
        const currentFailed =
          typeof user.failedLoginAttempts === 'number' && Number.isFinite(user.failedLoginAttempts)
            ? user.failedLoginAttempts
            : 0;
        user.failedLoginAttempts = currentFailed + 1;
        user.lastFailedLoginAt = new Date().toISOString();
        const shouldLock = user.failedLoginAttempts >= store.maxFailedAttempts;
        if (shouldLock) {
          user.lockedUntil = Date.now() + store.lockDurationMs;
          store.addSecurityLog({
            actorUserId: user.userId,
            eventType: 'ACCOUNT_LOCKED',
            result: 'BLOCKED',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Account automatically locked after ${user.failedLoginAttempts} consecutive failed attempts.`,
          });
          phase08Store.raiseSecurityAlert({
            category: 'ACCOUNT_LOCKOUT',
            severity: 'HIGH',
            title: `Account Locked: ${user.userId}`,
            description: `Account ${user.userId} locked automatically after ${user.failedLoginAttempts} failed logins from ${getClientIp(req)}.`,
            relatedUserId: user.userId,
          });
        } else {
          store.addSecurityLog({
            actorUserId: user.userId,
            eventType: 'LOGIN_FAILED',
            result: 'FAILURE',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Step 1 invalid password (${user.failedLoginAttempts}/${store.maxFailedAttempts}).`,
          });
          if (user.failedLoginAttempts >= 3) {
            phase08Store.raiseSecurityAlert({
              category: 'MULTIPLE_FAILED_LOGINS',
              severity: 'MEDIUM',
              title: `Multiple Failed Logins (${user.failedLoginAttempts}): ${user.userId}`,
              description: `${user.failedLoginAttempts} failed password attempts detected for ${user.userId} (${getClientIp(req)}).`,
              relatedUserId: user.userId,
            });
          }
        }
        try {
          await assertRequiredAdminFirestoreWrite(`auth_users/${user.userId} failed-attempt`, () =>
            syncUserRecordToFirebase(user)
          );
        } catch (err) {
          Object.assign(user, prevUserBeforeStep1);
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error ? err.message : 'Unable to persist login security state to Cloud Firestore.',
            status
          );
        }
        persistSecurityState?.();
        return apiError(
          res,
          shouldLock
            ? 'Account temporarily locked after repeated failed attempts.'
            : 'Invalid User ID or password.',
          shouldLock ? 423 : 401
        );
      }

      // Valid Step 1 credentials -> reset failed counters & upgrade legacy scrypt hashes cleanly
      const prevPwdHistory = [...(phase08Store.passwordHistory.get(user.userId) ?? [])];
      user.failedLoginAttempts = 0;
      user.lockedUntil = null;
      user.lastFailedLoginAt = null;
      if (user.passwordHash.startsWith('scrypt$')) {
        try {
          user.passwordHash = hashPassword(cleanPassword);
          user.passwordAlgo = 'bcrypt-12';
          user.updatedAt = new Date().toISOString();
        } catch (rehashErr) {
          console.error('[Auth Step 1 Rehash Warning]', redactSensitiveErrorText(rehashErr));
        }
      }

      const now = Date.now();
      const userAgentHash = sha256(getDeviceInfo(req));
      const sealedStep1 = Buffer.from(
        encryptSensitiveField(
          JSON.stringify({
            r: generateToken(8),
            u: user.userId,
            rm: Boolean(rememberMe),
            ua: userAgentHash,
            c: now,
            e: now + CHALLENGE_TTL_MS,
          })
        )
      ).toString('base64url');
      const challengeId = `ch1.${sealedStep1}`;
      const challenge: AuthChallenge = {
        id: challengeId,
        userId: user.userId,
        stage: 'CAPTCHA',
        rememberMe: Boolean(rememberMe),
        ipAddress: getClientIp(req),
        userAgentHash,
        otpAttempts: 0,
        otpMaxAttempts: 5,
        totpAttempts: 0,
        totpMaxAttempts: 5,
        createdAt: now,
        expiresAt: now + CHALLENGE_TTL_MS,
      };
      store.authChallenges.set(challengeId, challenge);
      try {
        await assertRequiredAdminFirestoreWrite(`login-credentials ${user.userId}`, () =>
          Promise.all([syncUserRecordToFirebase(user), syncAuthChallengeToFirebase(challenge)])
        );
        recordDirectWriteInActiveContext('auth_users', user.userId);
      } catch (err) {
        Object.assign(user, prevUserBeforeStep1);
        if (prevPwdHistory.length > 0) {
          phase08Store.passwordHistory.set(user.userId, prevPwdHistory);
        } else {
          phase08Store.passwordHistory.delete(user.userId);
        }
        store.authChallenges.delete(challengeId);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authentication challenge to Cloud Firestore.',
          status
        );
      }
      persistSecurityState?.();

      const captchaCfg = getCaptchaConfig();
      const svgChallenge = issueSvgCaptcha(store);

      return apiSuccess(
        res,
        {
          challengeId,
          nextStep: 'CAPTCHA',
          userId: user.userId,
          captcha: {
            provider: captchaCfg.provider,
            siteKey: captchaCfg.siteKey,
            challengeId: svgChallenge.captchaId,
            svg: svgChallenge.svg,
            questionHint: svgChallenge.questionHint,
          },
        },
        'Step 1 verified. Complete Step 2 CAPTCHA verification.'
      );
    } catch (err) {
      console.error('[Auth Step 1 Error]', redactSensitiveErrorText(err));
      if (!res.headersSent) {
        if (err instanceof FirestorePersistenceError) {
          return apiError(
            res,
            formatSafeAuthErrorDetail(err),
            err.statusCode,
            { code: [err.code] }
          );
        }
        return apiError(
          res,
          'Internal server error while verifying account credentials. Please retry.',
          500
        );
      }
    }
  });

  // =========================================================================
  // LAYER 2: CAPTCHA VERIFICATION -> TRIGGERS STEP 3 FAST2SMS OTP
  // =========================================================================
  app.post('/api/auth/verify-captcha', rateLimit('auth_captcha_verify'), async (req, res) => {
    try {
      const { challengeId, captchaId, captchaAnswer, captchaToken } = req.body ?? {};
      const challenge = await loadValidChallenge(challengeId, 'CAPTCHA', req, res);
      if (!challenge) return;

      const user =
        (await refreshUserRecordFromFirebase(store, challenge.userId)) ||
        store.findUserByUserId(challenge.userId);
      if (!user || user.status !== 'ACTIVE') {
        return apiError(res, 'User account is unavailable.', 403);
      }

      const captchaCheck = await verifyServerCaptcha({
        store,
        captchaId,
        captchaAnswer,
        captchaToken,
        remoteIp: getClientIp(req),
      });

      if (!captchaCheck.valid) {
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'CAPTCHA_FAILED',
          result: 'FAILURE',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Step 2 CAPTCHA failed: ${captchaCheck.reason}`,
        });
        const freshCaptcha = issueSvgCaptcha(store);
        return res.status(422).json({
          success: false,
          message: captchaCheck.reason || 'Invalid or expired CAPTCHA.',
          data: {
            captcha: {
              provider: getCaptchaConfig().provider,
              siteKey: getCaptchaConfig().siteKey,
              challengeId: freshCaptcha.captchaId,
              svg: freshCaptcha.svg,
              questionHint: freshCaptcha.questionHint,
            },
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      // Hourly OTP send rate enforcement
      const oneHourAgo = Date.now() - 3600_000;
      const recentSends = (phase08Store.otpResendWindows.get(user.userId) ?? []).filter(
        (ts) => ts > oneHourAgo
      );
      if (recentSends.length >= phase08Store.settings.otpMaxResendsPerHour) {
        const freshCaptcha = issueSvgCaptcha(store);
        return res.status(429).json({
          success: false,
          message: 'Hourly OTP dispatch limit reached. Try again later.',
          data: {
            captcha: {
              provider: getCaptchaConfig().provider,
              siteKey: getCaptchaConfig().siteKey,
              challengeId: freshCaptcha.captchaId,
              svg: freshCaptcha.svg,
              questionHint: freshCaptcha.questionHint,
            },
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      const cleanMobile = String(user.mobile || '').trim();
      if (!cleanMobile) {
        return apiError(
          res,
          'No registered mobile number is configured on this account. Contact an Administrator.',
          422
        );
      }

      const otp = generateNumericOtp(6);
      const smsResult = await sendFast2SmsOtp({
        mobile: cleanMobile,
        otp,
        userId: user.userId,
        purpose: user.role === 'CUSTOMER' ? 'PORTAL_LOGIN_OTP' : 'LOGIN_OTP',
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      });

      const devMeta = parsePrivacyDeviceMetadata(
        req.headers['user-agent'],
        req.headers['x-device-name'] as string | undefined
      );

      if (!smsResult.sent) {
        phase08Store.recordOtpLog({
          challengeId: challenge.id,
          userId: user.userId,
          purpose: 'LOGIN_OTP',
          channel: 'SMS',
          maskedTarget: maskMobileNumber(cleanMobile),
          providerConfigured: smsResult.providerConfigured,
          deliveryStatus: 'FAILED',
          deliveryDetail: smsResult.detail,
          attemptsUsed: 0,
          outcome: 'PENDING',
          ipAddress: getClientIp(req),
          deviceId: devMeta.deviceId,
          verifiedAt: null,
        });
        const freshCaptcha = issueSvgCaptcha(store);
        return res.status(502).json({
          success: false,
          message: smsResult.detail || 'Failed to send Fast2SMS OTP.',
          data: {
            captcha: {
              provider: getCaptchaConfig().provider,
              siteKey: getCaptchaConfig().siteKey,
              challengeId: freshCaptcha.captchaId,
              svg: freshCaptcha.svg,
              questionHint: freshCaptcha.questionHint,
            },
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      recentSends.push(Date.now());
      phase08Store.otpResendWindows.set(user.userId, recentSends);

      const now = Date.now();
      const otpSaltId = challenge.otpSaltId || challenge.id;
      challenge.captchaVerifiedAt = now;
      challenge.stage = 'SMS_OTP';
      challenge.otpSaltId = otpSaltId;
      challenge.otpHash = hmacOtp(otp, otpSaltId);
      challenge.otpAttempts = 0;
      challenge.otpExpiresAt = now + store.otpTtlMs;
      challenge.otpResendAvailableAt = now + store.otpResendCooldownMs;
      challenge.otpDeliveryStatus = smsResult.sandboxMode ? 'SANDBOX' : 'DELIVERED';

      const ch2Id = sealChallengeToken('ch2', {
        r: generateToken(6),
        u: challenge.userId,
        rm: challenge.rememberMe,
        ua: challenge.userAgentHash,
        c: challenge.createdAt,
        e: challenge.expiresAt,
        s: 'SMS_OTP',
        cv: now,
        oid: otpSaltId,
        oh: challenge.otpHash,
        oe: challenge.otpExpiresAt,
        or: challenge.otpResendAvailableAt,
        ds: challenge.otpDeliveryStatus,
      });
      const prevChallengeSnap = structuredClone(challenge);
      const ch1UsedHash = sha256(`ch1-used:${prevChallengeSnap.id}`);
      const prevHadCh1Used = store.revokedTokenHashes.has(ch1UsedHash);
      const nextChallenge: AuthChallenge = { ...challenge, id: ch2Id };

      store.revokedTokenHashes.add(ch1UsedHash);
      store.authChallenges.delete(prevChallengeSnap.id);
      store.authChallenges.set(ch2Id, nextChallenge);
      try {
        await assertRequiredAdminFirestoreWrite(`auth_challenges/${ch2Id}`, async () => {
          await consumeAuthChallengeInFirebase(prevChallengeSnap.id);
          await syncAuthChallengeToFirebase(nextChallenge);
        });
      } catch (err) {
        store.authChallenges.delete(ch2Id);
        store.authChallenges.set(prevChallengeSnap.id, prevChallengeSnap);
        if (!prevHadCh1Used) store.revokedTokenHashes.delete(ch1UsedHash);
        Object.assign(challenge, prevChallengeSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist OTP challenge to Cloud Firestore.',
          status
        );
      }

      phase08Store.recordOtpLog({
        challengeId: ch2Id,
        userId: user.userId,
        purpose: 'LOGIN_OTP',
        channel: 'SMS',
        maskedTarget: maskMobileNumber(user.mobile),
        providerConfigured: smsResult.providerConfigured,
        deliveryStatus:
          !smsResult.sandboxMode && smsResult.providerConfigured ? 'DELIVERED' : 'NOT_CONFIGURED',
        deliveryDetail: smsResult.detail,
        attemptsUsed: 0,
        outcome: 'PENDING',
        ipAddress: getClientIp(req),
        deviceId: devMeta.deviceId,
        verifiedAt: null,
      });

      // Never log OTP plaintext
      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'OTP_SENT',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Step 2 CAPTCHA passed; Step 3 Fast2SMS OTP dispatched to ${maskMobileNumber(user.mobile)}.`,
      });

      return apiSuccess(
        res,
        {
          challengeId: ch2Id,
          nextStep: 'SMS_OTP',
          maskedMobile: maskMobileNumber(user.mobile),
          expiresInSeconds: Math.floor(store.otpTtlMs / 1000),
          resendCooldownSeconds: Math.floor(store.otpResendCooldownMs / 1000),
          providerConfigured: smsResult.providerConfigured,
          deliveryStatus: nextChallenge.otpDeliveryStatus,
          deliveryDetail: smsResult.detail,
          ...(smsResult.sandboxMode && isSandboxOtpAllowed()
            ? { sandboxOtpPreview: smsResult.sandboxOtpPreview }
            : {}),
        },
        'OTP sent to your registered mobile number'
      );
    } catch (err) {
      respondWithAuthServerError(
        req,
        res,
        'Auth Step 2 Error',
        'Server error during CAPTCHA & OTP dispatch. Please retry',
        err
      );
    }
  });

  // =========================================================================
  // LAYER 3: RESEND & VERIFY FAST2SMS OTP -> ADVANCES TO STEP 4 TOTP
  // =========================================================================
  const handleResendChallengeOtp = async (req: Request, res: Response) => {
    try {
      const { challengeId, channel } = req.body ?? {};
      const rawId = String(challengeId ?? '');
      const isLoginChallenge =
        store.authChallenges.has(rawId) || rawId.startsWith('ch2.');

      if (isLoginChallenge) {
        const authChallenge = await loadValidChallenge(rawId, 'SMS_OTP', req, res);
        if (!authChallenge) return;
        if (authChallenge.otpResendAvailableAt && authChallenge.otpResendAvailableAt > Date.now()) {
          const waitSec = Math.ceil((authChallenge.otpResendAvailableAt - Date.now()) / 1000);
          return apiError(res, `Please wait ${waitSec}s before requesting another OTP.`, 429);
        }
        const user =
          (await refreshUserRecordFromFirebase(store, authChallenge.userId)) ||
          store.findUserByUserId(authChallenge.userId);
        if (!user) return apiError(res, 'User account not found.', 404);
        const cleanMobile = String(user.mobile || '').trim();
        if (!cleanMobile) {
          return apiError(
            res,
            'No registered mobile number is configured on this account. Contact an Administrator.',
            422
          );
        }

        const oneHourAgo = Date.now() - 3600_000;
        const recentSends = (phase08Store.otpResendWindows.get(user.userId) ?? []).filter(
          (ts) => ts > oneHourAgo
        );
        if (recentSends.length >= phase08Store.settings.otpMaxResendsPerHour) {
          return apiError(res, 'Hourly OTP resend limit reached. Try again later.', 429);
        }

        const newOtp = generateNumericOtp(6);
        const smsResult = await sendFast2SmsOtp({
          mobile: cleanMobile,
          otp: newOtp,
          userId: user.userId,
          purpose: user.role === 'CUSTOMER' ? 'PORTAL_LOGIN_OTP' : 'LOGIN_OTP',
          runtimeConfig: phase03Store.getSmsGatewayConfig(),
        });
        if (!smsResult.sent) {
          return apiError(res, smsResult.detail || 'Fast2SMS failed to resend OTP.', 502);
        }

        const prevChallengeSnap = structuredClone(authChallenge);
        const prevRevokedHash = sha256(`ch2-used:${authChallenge.id}`);
        const prevHadRevoked = store.revokedTokenHashes.has(prevRevokedHash);
        const prevCooldown = store.otpStep1Cooldowns.get(user.userId);

        const otpSentAt = Date.now();
        recentSends.push(otpSentAt);
        phase08Store.otpResendWindows.set(user.userId, recentSends);
        if (store.otpResendCooldownMs > 0) {
          store.otpStep1Cooldowns.set(user.userId, otpSentAt + store.otpResendCooldownMs);
        }

        // Burn superseded challenge token to prevent old OTP replay across workers
        store.revokedTokenHashes.add(prevRevokedHash);
        store.authChallenges.delete(authChallenge.id);

        const now = otpSentAt;
        const otpSaltId = authChallenge.otpSaltId || authChallenge.id;
        authChallenge.otpSaltId = otpSaltId;
        authChallenge.otpHash = hmacOtp(newOtp, otpSaltId);
        authChallenge.otpAttempts = 0;
        authChallenge.otpExpiresAt = now + store.otpTtlMs;
        authChallenge.otpResendAvailableAt = now + store.otpResendCooldownMs;
        authChallenge.otpDeliveryStatus = smsResult.sandboxMode ? 'SANDBOX' : 'DELIVERED';

        const updatedCh2Id = sealChallengeToken('ch2', {
          r: generateToken(6),
          u: authChallenge.userId,
          rm: authChallenge.rememberMe,
          ua: authChallenge.userAgentHash,
          c: authChallenge.createdAt,
          e: authChallenge.expiresAt,
          s: 'SMS_OTP',
          cv: authChallenge.captchaVerifiedAt || now,
          oid: otpSaltId,
          oh: authChallenge.otpHash,
          oe: authChallenge.otpExpiresAt,
          or: authChallenge.otpResendAvailableAt,
          ds: authChallenge.otpDeliveryStatus,
        });
        const updatedChallenge: AuthChallenge = { ...authChallenge, id: updatedCh2Id };
        store.authChallenges.set(updatedCh2Id, updatedChallenge);
        try {
          await assertRequiredAdminFirestoreWrite(`auth_challenges resend ${updatedCh2Id}`, async () => {
            await consumeAuthChallengeInFirebase(prevChallengeSnap.id);
            await syncAuthChallengeToFirebase(updatedChallenge);
          });
        } catch (err) {
          store.authChallenges.delete(updatedCh2Id);
          store.authChallenges.set(prevChallengeSnap.id, prevChallengeSnap);
          if (!prevHadRevoked) store.revokedTokenHashes.delete(prevRevokedHash);
          if (prevCooldown !== undefined) {
            store.otpStep1Cooldowns.set(user.userId, prevCooldown);
          } else {
            store.otpStep1Cooldowns.delete(user.userId);
          }
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error ? err.message : 'Unable to persist resent OTP challenge to Cloud Firestore.',
            status
          );
        }

        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'OTP_SENT',
          result: 'SUCCESS',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: 'Step 3 Fast2SMS OTP resent cleanly.',
        });

        return apiSuccess(
          res,
          {
            challengeId: updatedCh2Id,
            maskedMobile: maskMobileNumber(cleanMobile),
            expiresInSeconds: Math.floor(store.otpTtlMs / 1000),
            resendCooldownSeconds: Math.floor(store.otpResendCooldownMs / 1000),
            providerConfigured: smsResult.providerConfigured,
            deliveryStatus: updatedChallenge.otpDeliveryStatus,
            deliveryDetail: smsResult.detail,
            ...(smsResult.sandboxMode && isSandboxOtpAllowed()
              ? { sandboxOtpPreview: smsResult.sandboxOtpPreview }
              : {}),
          },
          'New SMS OTP dispatched.'
        );
      }

      // Support non-login OTP challenges (MOBILE_VERIFICATION / PASSWORD_RESET)
      const rawNonLoginId = String(challengeId ?? '').trim();
      const cloudNonLoginOtp = await inspectOtpChallengeInFirebase(rawNonLoginId);
      if (cloudNonLoginOtp.checked && cloudNonLoginOtp.consumed) {
        store.revokedTokenHashes.add(sha256(`fp-used:${rawNonLoginId}`));
        store.otpChallenges.delete(rawNonLoginId);
        return apiError(res, 'Password reset challenge has already been used. Request a new OTP.', 400);
      }
      let existing = store.otpChallenges.get(rawNonLoginId);
      if (!existing && cloudNonLoginOtp.checked && cloudNonLoginOtp.challenge) {
        existing = { ...cloudNonLoginOtp.challenge };
        store.otpChallenges.set(rawNonLoginId, existing);
      }
      if (!existing && rawNonLoginId.startsWith('fp1.')) {
        if (store.revokedTokenHashes.has(sha256(`fp-used:${rawNonLoginId}`))) {
          return apiError(res, 'Password reset challenge has already been used. Request a new OTP.', 400);
        }
        try {
          const rawEnc = Buffer.from(rawNonLoginId.slice(4), 'base64url').toString('utf8');
          const parsed = JSON.parse(decryptSensitiveField(rawEnc)) as {
            d?: number;
            k?: string;
            u?: string;
            t?: string;
            oh?: string;
            r?: number;
            e?: number;
          };
          if (parsed.d === 1) {
            return apiError(res, 'OTP challenge expired or invalid.', 400);
          }
          if (parsed.k && parsed.u && parsed.t && parsed.oh && parsed.e && parsed.e > Date.now()) {
            existing = {
              id: rawNonLoginId,
              target: parsed.t,
              purpose: 'PASSWORD_RESET',
              otpHash: parsed.oh,
              attempts: 0,
              maxAttempts: 5,
              resendAvailableAt: parsed.r ?? 0,
              expiresAt: parsed.e,
              verified: false,
              userId: parsed.u,
            };
            store.otpChallenges.set(rawNonLoginId, existing);
          }
        } catch {
          existing = undefined;
        }
      }
      if (!existing) {
        return apiError(res, 'OTP challenge expired or invalid.', 400);
      }
      if (existing.expiresAt <= Date.now()) {
        store.otpChallenges.delete(existing.id);
        return apiError(res, 'OTP challenge expired. Request a fresh OTP.', 400);
      }
      if (existing.resendAvailableAt > Date.now()) {
        const waitSec = Math.ceil((existing.resendAvailableAt - Date.now()) / 1000);
        return apiError(res, `Please wait ${waitSec}s before requesting another OTP.`, 429);
      }

      const windowKey = existing.userId || existing.target;
      const oneHourAgo = Date.now() - 3600_000;
      const recentSends = (phase08Store.otpResendWindows.get(windowKey) ?? []).filter(
        (ts) => ts > oneHourAgo
      );
      if (recentSends.length >= phase08Store.settings.otpMaxResendsPerHour) {
        return apiError(res, 'Hourly OTP resend limit reached. Try again later.', 429);
      }

      const newOtp = generateNumericOtp(6);
      const smsResult = await sendFast2SmsOtp({
        mobile: existing.target,
        otp: newOtp,
        userId: existing.userId,
        purpose: 'LOGIN_OTP',
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      });
      if (!smsResult.sent) {
        return apiError(res, smsResult.detail || 'Fast2SMS failed to resend OTP.', 502);
      }

      recentSends.push(Date.now());
      phase08Store.otpResendWindows.set(windowKey, recentSends);

      const now = Date.now();
      let nextChallengeId = existing.id;
      const prevExistingSnap = structuredClone(existing);
      const fpUsedHash = sha256(`fp-used:${existing.id}`);
      const prevHadFpUsed = store.revokedTokenHashes.has(fpUsedHash);

      if (existing.purpose === 'PASSWORD_RESET' && existing.id.startsWith('fp1.')) {
        const otpSaltKey = generateToken(16);
        const expiresAt = now + store.otpTtlMs;
        const resendAvailableAt = now + store.otpResendCooldownMs;
        const nextHash = hmacOtp(newOtp, otpSaltKey);
        const sealedReset = Buffer.from(
          encryptSensitiveField(
            JSON.stringify({
              k: otpSaltKey,
              u: existing.userId,
              t: existing.target,
              oh: nextHash,
              r: resendAvailableAt,
              e: expiresAt,
            })
          )
        ).toString('base64url');
        nextChallengeId = `fp1.${sealedReset}`;
        const rotatedRecord: OtpChallenge = {
          ...existing,
          id: nextChallengeId,
          otpHash: nextHash,
          attempts: 0,
          expiresAt,
          resendAvailableAt,
          channel: (channel ? String(channel).toUpperCase() : existing.channel || 'SMS') as 'SMS',
        };
        store.revokedTokenHashes.add(fpUsedHash);
        store.otpChallenges.delete(existing.id);
        store.otpChallenges.set(nextChallengeId, rotatedRecord);
        try {
          await assertRequiredAdminFirestoreWrite(`otp_challenges resend ${nextChallengeId}`, async () => {
            await consumeOtpChallengeInFirebase(prevExistingSnap.id, 400);
            await syncOtpChallengeToFirebase(rotatedRecord);
          });
        } catch (err) {
          store.otpChallenges.delete(nextChallengeId);
          store.otpChallenges.set(prevExistingSnap.id, prevExistingSnap);
          if (!prevHadFpUsed) store.revokedTokenHashes.delete(fpUsedHash);
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error ? err.message : 'Unable to persist resent OTP challenge to Cloud Firestore.',
            status
          );
        }
        persistSecurityState?.();
      } else {
        existing.otpHash = hmacOtp(newOtp, existing.id);
        existing.attempts = 0;
        existing.expiresAt = now + store.otpTtlMs;
        existing.resendAvailableAt = now + store.otpResendCooldownMs;
        existing.channel = (channel ? String(channel).toUpperCase() : existing.channel || 'SMS') as 'SMS';
        try {
          await assertRequiredAdminFirestoreWrite(`otp_challenges/${existing.id}`, () =>
            syncOtpChallengeToFirebase(existing)
          );
        } catch (err) {
          Object.assign(existing, prevExistingSnap);
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error ? err.message : 'Unable to persist resent OTP challenge to Cloud Firestore.',
            status
          );
        }
      }

      store.addSecurityLog({
        actorUserId: existing.userId ?? existing.target,
        eventType: 'OTP_SENT',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Resent ${existing.purpose} OTP challenge via Fast2SMS.`,
      });

      return apiSuccess(
        res,
        {
          challengeId: nextChallengeId,
          maskedMobile: maskMobileNumber(existing.target),
          channel: existing.channel || 'SMS',
          deliveryStatus: smsResult.sandboxMode ? 'SANDBOX' : 'DELIVERED',
          deliveryDetail: smsResult.detail,
          resendCooldownSeconds: Math.floor(store.otpResendCooldownMs / 1000),
          providerConfigured: smsResult.providerConfigured,
          ...(smsResult.sandboxMode && isSandboxOtpAllowed()
            ? { sandboxOtpPreview: smsResult.sandboxOtpPreview }
            : {}),
        },
        'New OTP dispatched.'
      );
    } catch (err) {
      respondWithAuthServerError(
        req,
        res,
        'Auth Resend OTP Error',
        'Server error while resending OTP. Please retry',
        err
      );
    }
  };

  app.post('/api/auth/send-otp', rateLimit('auth_otp_send'), handleResendChallengeOtp);
  app.post('/api/auth/resend-otp', rateLimit('auth_otp_send'), handleResendChallengeOtp);

  app.post('/api/auth/verify-sms-otp', rateLimit('auth_otp_verify'), async (req, res) => {
    try {
      const { challengeId, otp } = req.body ?? {};
      const challenge = await loadValidChallenge(challengeId, 'SMS_OTP', req, res);
      if (!challenge) return;

      const cleanOtp = String(otp || '').replace(/\s+/g, '');
      if (!/^\d{6}$/.test(cleanOtp)) {
        return apiError(res, 'Enter the valid 6-digit SMS OTP.', 422);
      }

      const otpLog = phase08Store.otpLogs.find((l) => l.challengeId === challenge.id);
      if (challenge.otpVerifiedAt) {
        return apiError(res, 'SMS OTP has already been verified.', 400);
      }
      if (!challenge.otpExpiresAt || challenge.otpExpiresAt <= Date.now()) {
        if (otpLog) otpLog.outcome = 'EXPIRED';
        return apiError(res, 'SMS OTP has expired. Request a new code.', 400);
      }
      if (challenge.otpAttempts >= challenge.otpMaxAttempts) {
        if (otpLog) otpLog.outcome = 'LOCKED';
        return apiError(res, 'Maximum OTP verification attempts exceeded.', 429);
      }

      const prevChallengeSnap = structuredClone(challenge);
      challenge.otpAttempts += 1;
      if (otpLog) otpLog.attemptsUsed = challenge.otpAttempts;

      const expectedHash = challenge.otpHash || '';
      const candidateHash = hmacOtp(cleanOtp, challenge.otpSaltId || challenge.id);
      if (!verifyTimingSafeHex(candidateHash, expectedHash)) {
        if (otpLog) {
          otpLog.outcome =
            challenge.otpAttempts >= challenge.otpMaxAttempts ? 'LOCKED' : 'FAILED';
        }
        try {
          await assertRequiredAdminFirestoreWrite(`auth_challenges/${challenge.id}`, () =>
            syncAuthChallengeToFirebase(challenge)
          );
        } catch (err) {
          Object.assign(challenge, prevChallengeSnap);
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error ? err.message : 'Unable to persist OTP attempt state to Cloud Firestore.',
            status
          );
        }
        store.addSecurityLog({
          actorUserId: challenge.userId,
          eventType: 'OTP_FAILED',
          result: 'FAILURE',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Step 3 SMS OTP failed (${challenge.otpAttempts}/${challenge.otpMaxAttempts}).`,
        });
        return apiError(
          res,
          `Invalid SMS OTP. ${Math.max(0, challenge.otpMaxAttempts - challenge.otpAttempts)} attempt(s) remaining.`,
          401
        );
      }

      const user =
        (await refreshUserRecordFromFirebase(store, challenge.userId)) ||
        store.findUserByUserId(challenge.userId);
      if (!user || user.status !== 'ACTIVE') {
        return apiError(res, 'User account is unavailable.', 403);
      }

      const prevUserSnap = structuredClone(user);
      const ch2UsedHash = sha256(`ch2-used:${challenge.id}`);
      const prevHadCh2Used = store.revokedTokenHashes.has(ch2UsedHash);

      const requiresMandatoryTotp =
        user.role === 'ADMIN' || user.role === 'MANAGER' || store.isMasterAdminUser(user);

      if (requiresMandatoryTotp) {
        challenge.otpVerifiedAt = Date.now();
        challenge.otpHash = undefined; // Replay protection: burn OTP hash immediately
        challenge.stage = 'TOTP';
        store.revokedTokenHashes.add(ch2UsedHash);
        store.authChallenges.delete(challenge.id);
        if (otpLog) {
          otpLog.outcome = 'VERIFIED';
          otpLog.verifiedAt = new Date().toISOString();
        }

        const requiresSetup = !user.totpEnabled;
        let otpauthUri: string | undefined;
        let qrCodeDataUrl: string | undefined;
        let manualSecret: string | undefined;
        let userSecretProvisioned = false;

        if (requiresSetup) {
          // Reuse un-enrolled pending secret if valid, else provision fresh 160-bit Base32 secret
          let base32Secret = '';
          if (user.totpSecretEncrypted && !user.totpEnabled) {
            try {
              base32Secret = decryptTotpSecret(user.totpSecretEncrypted, user.userId);
            } catch (decErr) {
              console.warn(
                `[Auth Step 3 TOTP Decrypt Warning] user=${user.userId}:`,
                redactSensitiveErrorText(decErr)
              );
              base32Secret = '';
            }
          }
          if (!base32Secret) {
            base32Secret = new OTPAuth.Secret({ size: 20 }).base32;
            user.totpSecretEncrypted = encryptTotpSecret(base32Secret);
            user.totpEnabled = false;
            userSecretProvisioned = true;
          }

          const totp = createTotpInstance(user, base32Secret);
          otpauthUri = totp.toString();
          try {
            qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, { width: 200, margin: 1 });
          } catch (qrErr) {
            console.warn('[Auth Step 3 QR Generation Warning]', qrErr);
            qrCodeDataUrl = undefined;
          }
          manualSecret = base32Secret;
        }

        const ch3Id = sealChallengeToken('ch3', {
          r: generateToken(6),
          u: challenge.userId,
          rm: challenge.rememberMe,
          ua: challenge.userAgentHash,
          c: challenge.createdAt,
          e: challenge.expiresAt,
          s: 'TOTP',
          cv: challenge.captchaVerifiedAt || challenge.otpVerifiedAt,
          ov: challenge.otpVerifiedAt,
          ...(requiresSetup && user.totpSecretEncrypted ? { ts: user.totpSecretEncrypted } : {}),
        });
        const totpChallenge: AuthChallenge = { ...challenge, id: ch3Id };
        store.authChallenges.set(ch3Id, totpChallenge);

        try {
          await assertRequiredAdminFirestoreWrite(`verify-sms-otp ${ch3Id}`, async () => {
            await consumeAuthChallengeInFirebase(prevChallengeSnap.id);
            await Promise.all([
              syncAuthChallengeToFirebase(totpChallenge),
              userSecretProvisioned ? syncUserRecordToFirebase(user) : Promise.resolve(),
            ]);
          });
        } catch (err) {
          store.authChallenges.delete(ch3Id);
          store.authChallenges.set(prevChallengeSnap.id, prevChallengeSnap);
          if (!prevHadCh2Used) store.revokedTokenHashes.delete(ch2UsedHash);
          Object.assign(user, prevUserSnap);
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error
              ? err.message
              : 'Unable to persist OTP verification state to Cloud Firestore.',
            status
          );
        }

        if (userSecretProvisioned) {
          persistSecurityState?.();
        }
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'OTP_VERIFIED',
          result: 'SUCCESS',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: 'Step 3 Fast2SMS OTP verified; advancing to Step 4 Google Authenticator.',
        });

        return apiSuccess(
          res,
          {
            challengeId: ch3Id,
            nextStep: 'TOTP',
            requiresSetup,
            totpEnabled: Boolean(user.totpEnabled),
            totpVerified: Boolean(user.totpEnabled),
            accountLabel: user.email || user.userId,
            issuer: 'MUN COMPUTER',
            ...(requiresSetup ? { otpauthUri, qrCodeDataUrl, manualSecret } : {}),
          },
          requiresSetup
            ? 'Step 3 verified. Enroll Google Authenticator and enter the 6-digit code to finish sign-in.'
            : 'Step 3 verified. Enter your 6-digit Google Authenticator code (or recovery code) to sign in.'
        );
      }

      challenge.otpVerifiedAt = Date.now();
      challenge.otpHash = undefined; // Replay protection: burn OTP hash immediately
      challenge.stage = 'SMS_OTP';
      store.revokedTokenHashes.add(ch2UsedHash);
      store.authChallenges.delete(challenge.id);
      if (otpLog) {
        otpLog.outcome = 'VERIFIED';
        otpLog.verifiedAt = new Date().toISOString();
      }

      // Atomic device tracking, global 3-device quota & Master Admin approval policy
      const reqCookies = parseCookies(req.headers.cookie);
      const rawDeviceCookie = reqCookies[DEVICE_BINDING_COOKIE];
      const devMeta = resolveBoundDeviceMetadata(
        req.headers['user-agent'],
        req.headers['x-device-name'] as string | undefined,
        rawDeviceCookie
      );
      const prevDevicesSnap = Array.from(phase08Store.registeredDevices.entries()).map(
        ([k, d]) => [k, structuredClone(d)] as const
      );
      const prevAuditAlertsSnap = phase08Store.snapshotAuditAndAlerts();
      const prevSecurityLogsSnap = structuredClone(store.securityLogs);
      const clientIpForDevice = getClientIp(req);
      const deviceInfoForLog = getDeviceInfo(req);

      const regOutcome = await withOperationLock('phase08_global_device_quota', async () => {
        const txOutcome = await runGlobalDeviceQuotaTransaction({
          label: `verify-sms-otp device quota (${devMeta.deviceId})`,
          registeredDevicesMap: phase08Store.registeredDevices as unknown as Map<
            string,
            GlobalDeviceQuotaRecordLike
          >,
          mutate: () => {
            phase08Store.restoreAuditAndAlerts(prevAuditAlertsSnap);
            store.securityLogs.splice(
              0,
              store.securityLogs.length,
              ...structuredClone(prevSecurityLogsSnap)
            );
            const result = phase08Store.registerOrTouchDevice({
              userId: user.userId,
              userRole: user.role,
              deviceId: devMeta.deviceId,
              deviceName: devMeta.deviceName,
              browserInfo: devMeta.browserInfo,
              osInfo: devMeta.osInfo,
              ipAddress: clientIpForDevice,
              trustIfFirst: true,
            });
            const blockedRevoked =
              result.device.verificationStatus === 'REVOKED' ||
              result.device.verificationStatus === 'SUSPICIOUS';
            if (blockedRevoked) {
              return { result, shouldPersist: false };
            }
            return {
              result,
              shouldPersist: true,
              securityLogs: [],
            };
          },
        });
        const bundle = app.locals.storeBundle as StoreBundle | undefined;
        if (
          !txOutcome.usedFirestoreTx &&
          bundle &&
          isFirebaseAdminActive() &&
          txOutcome.result.device.verificationStatus !== 'REVOKED' &&
          txOutcome.result.device.verificationStatus !== 'SUSPICIOUS'
        ) {
          await assertRequiredAdminFirestoreWrite(
            `verify-sms-otp device quota (${txOutcome.result.device.deviceId})`,
            () => commitDomainToFirestore('phase08', bundle)
          );
        }
        return txOutcome.result;
      }).catch((err: unknown) => {
        phase08Store.registeredDevices.clear();
        prevDevicesSnap.forEach(([k, d]) => phase08Store.registeredDevices.set(k, structuredClone(d)));
        phase08Store.restoreAuditAndAlerts(prevAuditAlertsSnap);
        store.securityLogs.splice(
          0,
          store.securityLogs.length,
          ...structuredClone(prevSecurityLogsSnap)
        );
        Object.assign(user, prevUserSnap);
        Object.assign(challenge, prevChallengeSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        apiError(
          res,
          err instanceof Error
            ? err.message
            : 'Unable to persist device registration state to Cloud Firestore.',
          status
        );
        return null;
      });
      if (!regOutcome) return;
      const { device } = regOutcome;

      if (device.verificationStatus === 'REVOKED' || device.verificationStatus === 'SUSPICIOUS') {
        phase08Store.registeredDevices.clear();
        prevDevicesSnap.forEach(([k, d]) => phase08Store.registeredDevices.set(k, structuredClone(d)));
        phase08Store.restoreAuditAndAlerts(prevAuditAlertsSnap);
        store.securityLogs.splice(
          0,
          store.securityLogs.length,
          ...structuredClone(prevSecurityLogsSnap)
        );
        Object.assign(user, prevUserSnap);
        Object.assign(challenge, prevChallengeSnap);
        return apiError(
          res,
          `Device ${device.deviceId} is marked ${device.verificationStatus}. Contact Master Admin to restore device access.`,
          403
        );
      }

      const prevSessionsSnap = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );
      const prevCooldown = store.otpStep1Cooldowns.get(user.userId);

      // Enforce concurrent session limit cleanly (evict oldest session beyond limit)
      const evictedSessions: ServerSession[] = [];
      const activeUserSessions = Array.from(store.sessions.values())
        .filter((s) => s.userId === user.userId && s.status === 'ACTIVE' && s.expiresAt > Date.now())
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      while (activeUserSessions.length >= phase08Store.settings.maxConcurrentSessions) {
        const oldest = activeUserSessions.shift();
        if (oldest) {
          oldest.status = 'REVOKED';
          evictedSessions.push(oldest);
        }
      }

      // Issue brand-new cryptographically secure Session ID + self-hydrating sealed token
      const sessionId = generateToken(12);
      const csrfToken = generateToken(24);
      const ttl = challenge.rememberMe
        ? Math.min(store.rememberMeTtlMs, MAX_REMEMBER_ME_MS)
        : store.sessionTtlMs;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = nowMs + ttl;
      const reauthenticatedUntil = nowMs + 10 * 60_000;
      const rawToken = sealChallengeToken('sess1' as never, {
        r: generateToken(6),
        sid: sessionId,
        u: user.userId,
        role: user.role,
        rm: Boolean(challenge.rememberMe),
        di: device.deviceId,
        ca: nowIso,
        ea: expiresAt,
        mea: expiresAt,
        ra: reauthenticatedUntil,
        mcp: Boolean(user.mustChangePassword || user.passwordMigrationRequired),
        pca: user.passwordChangedAt,
      }).replace(/^ch3\.|^ch2\.|^ch1\./, 'sess1.');

      const session: ServerSession = {
        id: sessionId,
        tokenHash: sha256(rawToken),
        userId: user.userId,
        role: user.role,
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        deviceId: device.deviceId,
        lastActiveAt: nowIso,
        rememberMe: Boolean(challenge.rememberMe),
        maxAllowedExpiresAt: expiresAt,
        reauthenticatedUntil,
        status: 'ACTIVE',
        createdAt: nowIso,
        expiresAt,
      };

      store.sessions.set(session.tokenHash, session);
      store.otpStep1Cooldowns.delete(user.userId);

      try {
        await assertRequiredAdminFirestoreWrite(`verify-sms-otp session ${session.id}`, async () => {
          await consumeAuthChallengeInFirebase(prevChallengeSnap.id);
          await Promise.all([
            syncUserRecordToFirebase(user),
            syncSessionRecordToFirebase(session),
            ...evictedSessions.map((s) => syncSessionRecordToFirebase(s)),
          ]);
        });
      } catch (err) {
        Object.assign(user, prevUserSnap);
        store.sessions.clear();
        prevSessionsSnap.forEach((s, k) => store.sessions.set(k, s));
        if (prevCooldown !== undefined) store.otpStep1Cooldowns.set(user.userId, prevCooldown);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authenticated session to Cloud Firestore.',
          status
        );
      }

      persistSecurityState?.();
      setSessionCookies(res, rawToken, csrfToken, ttl);
      appendDeviceBindingCookie(req, res, device.deviceId);

      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'LOGIN_SUCCESS',
        result: 'SUCCESS',
        ipAddress: session.ipAddress,
        deviceInfo: session.deviceInfo,
        summary: `3-Layer authenticated ${user.role} session started (${session.id}, SMS OTP) on ${device.deviceId}.`,
      });
      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'SESSION_CREATED',
        result: 'SUCCESS',
        ipAddress: session.ipAddress,
        deviceInfo: session.deviceInfo,
        summary: `HTTP-only session ${session.id} created (Remember Me: ${session.rememberMe ? 'Yes' : 'No'}).`,
      });
      phase08Store.recordBeforeAfterAudit({
        userId: user.userId,
        userRole: user.role,
        actionType: 'LOGIN_3LAYER_SESSION_STARTED',
        module: 'authentication',
        recordId: session.id,
        beforeValues: null,
        afterValues: {
          sessionId: session.id,
          deviceId: device.deviceId,
          deviceStatus: device.verificationStatus,
          authLayers: ['CREDENTIALS', 'CAPTCHA', 'FAST2SMS_SMS_OTP'],
          rememberMe: session.rememberMe,
        },
        ipAddress: session.ipAddress,
        deviceInfo: session.deviceInfo,
        actionResult: 'SUCCESS',
      });

      return apiSuccess(
        res,
        {
          user: store.sanitizePublicUser(user, true),
          permissions: store.getEffectivePermissions(user),
          csrfToken,
          accessToken: rawToken,
          passwordExpired: phase08Store.isPasswordExpired(user),
          device: {
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            browserInfo: device.browserInfo,
            osInfo: device.osInfo,
            verificationStatus: device.verificationStatus,
          },
          session: {
            id: session.id,
            createdAt: session.createdAt,
            expiresAt: new Date(expiresAt).toISOString(),
            maxAllowedExpiresAt: new Date(session.maxAllowedExpiresAt).toISOString(),
            rememberMe: Boolean(challenge.rememberMe),
            rememberMeMaxMinutes: 240,
            reauthenticated: Boolean(
              session.reauthenticatedUntil && session.reauthenticatedUntil > Date.now()
            ),
          },
        },
        'Sign-in successful'
      );
    } catch (err) {
      respondWithAuthServerError(
        req,
        res,
        'Auth Step 3 Error',
        'Server error during SMS OTP verification. Please retry',
        err
      );
    }
  });

  // =========================================================================
  // LAYER 4: GOOGLE AUTHENTICATOR (TOTP) / RECOVERY -> ISSUES SESSION COOKIES
  // =========================================================================
  app.post('/api/auth/verify-totp', rateLimit('auth_totp_verify'), async (req, res) => {
    try {
      const { challengeId, code, recoveryCode } = req.body ?? {};
      const challenge = await loadValidChallenge(challengeId, 'TOTP', req, res);
      if (!challenge) return;

      if (!challenge.captchaVerifiedAt || !challenge.otpVerifiedAt) {
        return apiError(res, 'Mandatory Step 2/Step 3 verification missing.', 403);
      }

      const user =
        (await refreshUserRecordFromFirebase(store, challenge.userId)) ||
        store.findUserByUserId(challenge.userId);
      if (!user || user.status !== 'ACTIVE') {
        return apiError(res, 'User account is unavailable.', 403);
      }

      if (challenge.totpAttempts >= challenge.totpMaxAttempts) {
        return apiError(
          res,
          'Maximum authenticator verification attempts exceeded. Restart sign-in.',
          429
        );
      }

      const cleanCode = String(code || '').trim();
      const cleanRecovery = String(recoveryCode || '').trim();

      if (!cleanCode && !cleanRecovery) {
        return apiError(res, 'Enter a 6-digit Google Authenticator code or recovery code.', 422);
      }

      const prevChallengeSnap = structuredClone(challenge);
      const prevUserSnap = structuredClone(user);
      challenge.totpAttempts += 1;

      let verifiedByRecovery = false;
      let newlyGeneratedRecoveryCodes: string[] | undefined;

      if (cleanRecovery) {
        if (!user.totpEnabled || !user.recoveryCodeHashes?.length) {
          challenge.totpAttempts = prevChallengeSnap.totpAttempts;
          return apiError(res, 'Recovery codes are not available for this account.', 400);
        }
        const matchIdx = findMatchingRecoveryCodeIndex(cleanRecovery, user.recoveryCodeHashes);
        if (matchIdx === -1) {
          try {
            await assertRequiredAdminFirestoreWrite(`auth_challenges/${challenge.id}`, () =>
              syncAuthChallengeToFirebase(challenge)
            );
          } catch (err) {
            Object.assign(challenge, prevChallengeSnap);
            const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
            return apiError(
              res,
              err instanceof Error ? err.message : 'Unable to persist TOTP attempt state to Cloud Firestore.',
              status
            );
          }
          store.addSecurityLog({
            actorUserId: user.userId,
            eventType: 'TOTP_FAILED',
            result: 'FAILURE',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Invalid TOTP recovery code (${challenge.totpAttempts}/${challenge.totpMaxAttempts}).`,
          });
          return apiError(
            res,
            `Invalid recovery code. ${Math.max(0, challenge.totpMaxAttempts - challenge.totpAttempts)} attempt(s) remaining.`,
            401
          );
        }
        // Consume single-use recovery code permanently
        user.recoveryCodeHashes.splice(matchIdx, 1);
        verifiedByRecovery = true;
      } else {
        if (!/^\d{6}$/.test(cleanCode)) {
          challenge.totpAttempts = prevChallengeSnap.totpAttempts;
          return apiError(res, 'Enter a valid 6-digit Google Authenticator code.', 422);
        }
        if (
          !user.totpSecretEncrypted &&
          !user.totpEnabled &&
          typeof challengeId === 'string' &&
          challengeId.startsWith('ch3.')
        ) {
          try {
            const rawEnc = Buffer.from(challengeId.slice(4), 'base64url').toString('utf8');
            const parsedCh3 = JSON.parse(decryptSensitiveField(rawEnc)) as { ts?: string };
            if (parsedCh3.ts) {
              user.totpSecretEncrypted = parsedCh3.ts;
            }
          } catch {
            // Fall through to standard missing-secret error below
          }
        }
        if (!user.totpSecretEncrypted) {
          challenge.totpAttempts = prevChallengeSnap.totpAttempts;
          return apiError(res, 'Authenticator secret not provisioned for this challenge.', 400);
        }
        let base32Secret = '';
        try {
          base32Secret = decryptTotpSecret(user.totpSecretEncrypted, user.userId);
        } catch (decErr) {
          const encCfg = validateEncryptionConfiguration();
          console.error(
            `[Auth Step 4 TOTP Decrypt Error Self-Heal] user=${user.userId} keySource=${encCfg.activeTotpKeySource}:`,
            redactSensitiveErrorText(decErr)
          );
          // Self-healing: generate fresh secret and prompt QR setup
          const newSecret = new OTPAuth.Secret({ size: 20 });
          base32Secret = newSecret.base32;
          user.totpSecretEncrypted = encryptTotpSecret(base32Secret);
          user.totpEnabled = false;
          user.recoveryCodeHashes = [];
          try {
            await assertRequiredAdminFirestoreWrite(`auth_users/${user.userId} totp-heal`, () =>
              syncUserRecordToFirebase(user)
            );
          } catch {}
          persistSecurityState?.();

          const totp = createTotpInstance(user, base32Secret);
          const otpauthUri = totp.toString();
          const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, { width: 220, margin: 1 });

          return apiSuccess(res, {
            requiresSetup: true,
            otpauthUri,
            qrCodeDataUrl,
            manualSecret: base32Secret,
            issuer: 'MUN COMPUTER',
            accountLabel: user.email || user.userId,
            message: 'Authenticator secret was re-initialized due to key rotation. Please scan the new QR code.',
          });
        }

        const totp = createTotpInstance(user, base32Secret);
        const delta = totp.validate({ token: cleanCode, window: 1 });
        if (delta === null) {
          try {
            await assertRequiredAdminFirestoreWrite(`auth_challenges/${challenge.id}`, () =>
              syncAuthChallengeToFirebase(challenge)
            );
          } catch (err) {
            Object.assign(challenge, prevChallengeSnap);
            const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
            return apiError(
              res,
              err instanceof Error ? err.message : 'Unable to persist TOTP attempt state to Cloud Firestore.',
              status
            );
          }
          store.addSecurityLog({
            actorUserId: user.userId,
            eventType: 'TOTP_FAILED',
            result: 'FAILURE',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Step 4 Google Authenticator code failed (${challenge.totpAttempts}/${challenge.totpMaxAttempts}).`,
          });
          return apiError(
            res,
            `Invalid 6-digit Google Authenticator code. ${Math.max(0, challenge.totpMaxAttempts - challenge.totpAttempts)} attempt(s) remaining.`,
            401
          );
        }

        const currentStep = Math.floor(Date.now() / 30_000) + delta;
        if (
          user.totpEnabled &&
          typeof user.lastTotpStepUsed === 'number' &&
          currentStep <= user.lastTotpStepUsed
        ) {
          challenge.totpAttempts = prevChallengeSnap.totpAttempts;
          return apiError(
            res,
            'This Google Authenticator code has already been used. Wait for the next 30-second code.',
            401
          );
        }
        user.lastTotpStepUsed = currentStep;

        if (!user.totpEnabled) {
          // Complete first-time Step 4 enrollment and mint 8 single-use hashed recovery codes
          user.totpEnabled = true;
          user.totpEnrolledAt = new Date().toISOString();
          const plainRecoveryCodes = generateRecoveryCodes(8);
          user.recoveryCodeHashes = plainRecoveryCodes.map((rc) => hashRecoveryCode(rc));
          newlyGeneratedRecoveryCodes = plainRecoveryCodes;
        }
      }

      // Atomic device tracking, global 3-device quota & Master Admin approval policy
      const reqCookies = parseCookies(req.headers.cookie);
      const rawDeviceCookie = reqCookies[DEVICE_BINDING_COOKIE];
      const devMeta = resolveBoundDeviceMetadata(
        req.headers['user-agent'],
        req.headers['x-device-name'] as string | undefined,
        rawDeviceCookie
      );
      const prevDevicesSnap = Array.from(phase08Store.registeredDevices.entries()).map(
        ([k, d]) => [k, structuredClone(d)] as const
      );
      const prevAuditAlertsSnap = phase08Store.snapshotAuditAndAlerts();
      const prevSecurityLogsSnap = structuredClone(store.securityLogs);
      const clientIpForDevice = getClientIp(req);
      const deviceInfoForLog = getDeviceInfo(req);

      const regOutcome = await withOperationLock('phase08_global_device_quota', async () => {
        const txOutcome = await runGlobalDeviceQuotaTransaction({
          label: `verify-totp device quota (${devMeta.deviceId})`,
          registeredDevicesMap: phase08Store.registeredDevices as unknown as Map<
            string,
            GlobalDeviceQuotaRecordLike
          >,
          mutate: () => {
            phase08Store.restoreAuditAndAlerts(prevAuditAlertsSnap);
            store.securityLogs.splice(
              0,
              store.securityLogs.length,
              ...structuredClone(prevSecurityLogsSnap)
            );
            const result = phase08Store.registerOrTouchDevice({
              userId: user.userId,
              userRole: user.role,
              deviceId: devMeta.deviceId,
              deviceName: devMeta.deviceName,
              browserInfo: devMeta.browserInfo,
              osInfo: devMeta.osInfo,
              ipAddress: clientIpForDevice,
              trustIfFirst: true,
            });
            const blockedRevoked =
              result.device.verificationStatus === 'REVOKED' ||
              result.device.verificationStatus === 'SUSPICIOUS';
            if (blockedRevoked) {
              return { result, shouldPersist: false };
            }
            return {
              result,
              shouldPersist: true,
              securityLogs: [],
            };
          },
        });
        const bundle = app.locals.storeBundle as StoreBundle | undefined;
        if (
          !txOutcome.usedFirestoreTx &&
          bundle &&
          isFirebaseAdminActive() &&
          txOutcome.result.device.verificationStatus !== 'REVOKED' &&
          txOutcome.result.device.verificationStatus !== 'SUSPICIOUS'
        ) {
          await assertRequiredAdminFirestoreWrite(
            `verify-totp device quota (${txOutcome.result.device.deviceId})`,
            () => commitDomainToFirestore('phase08', bundle)
          );
        }
        return txOutcome.result;
      }).catch((err: unknown) => {
        phase08Store.registeredDevices.clear();
        prevDevicesSnap.forEach(([k, d]) => phase08Store.registeredDevices.set(k, structuredClone(d)));
        phase08Store.restoreAuditAndAlerts(prevAuditAlertsSnap);
        store.securityLogs.splice(
          0,
          store.securityLogs.length,
          ...structuredClone(prevSecurityLogsSnap)
        );
        Object.assign(user, prevUserSnap);
        Object.assign(challenge, prevChallengeSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        apiError(
          res,
          err instanceof Error
            ? err.message
            : 'Unable to persist device registration state to Cloud Firestore.',
          status
        );
        return null;
      });
      if (!regOutcome) return;
      const { device, isNewDevice } = regOutcome;

      if (device.verificationStatus === 'REVOKED' || device.verificationStatus === 'SUSPICIOUS') {
        phase08Store.registeredDevices.clear();
        prevDevicesSnap.forEach(([k, d]) => phase08Store.registeredDevices.set(k, structuredClone(d)));
        phase08Store.restoreAuditAndAlerts(prevAuditAlertsSnap);
        store.securityLogs.splice(
          0,
          store.securityLogs.length,
          ...structuredClone(prevSecurityLogsSnap)
        );
        Object.assign(user, prevUserSnap);
        Object.assign(challenge, prevChallengeSnap);
        return apiError(
          res,
          `Device ${device.deviceId} is marked ${device.verificationStatus}. Contact Master Admin to restore device access.`,
          403
        );
      }

      const prevSessionsSnap = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );
      const ch3UsedHash = sha256(`ch3-used:${challenge.id}`);
      const prevHadCh3Used = store.revokedTokenHashes.has(ch3UsedHash);
      const prevCooldown = store.otpStep1Cooldowns.get(user.userId);

      // Enforce concurrent session limit cleanly (evict oldest session beyond limit)
      const evictedSessions: ServerSession[] = [];
      const activeUserSessions = Array.from(store.sessions.values())
        .filter((s) => s.userId === user.userId && s.status === 'ACTIVE' && s.expiresAt > Date.now())
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      while (activeUserSessions.length >= phase08Store.settings.maxConcurrentSessions) {
        const oldest = activeUserSessions.shift();
        if (oldest) {
          oldest.status = 'REVOKED';
          evictedSessions.push(oldest);
        }
      }

      // Issue brand-new cryptographically secure Session ID + self-hydrating sealed token
      const sessionId = generateToken(12);
      const csrfToken = generateToken(24);
      const ttl = challenge.rememberMe
        ? Math.min(store.rememberMeTtlMs, MAX_REMEMBER_ME_MS)
        : store.sessionTtlMs;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = nowMs + ttl;
      const reauthenticatedUntil = nowMs + 10 * 60_000;
      const rawToken = sealChallengeToken('sess1' as never, {
        r: generateToken(6),
        sid: sessionId,
        u: user.userId,
        role: user.role,
        rm: Boolean(challenge.rememberMe),
        di: device.deviceId,
        ca: nowIso,
        ea: expiresAt,
        mea: expiresAt,
        ra: reauthenticatedUntil,
        mcp: Boolean(user.mustChangePassword || user.passwordMigrationRequired),
        pca: user.passwordChangedAt,
      }).replace(/^ch3\.|^ch2\.|^ch1\./, 'sess1.');

      const session: ServerSession = {
        id: sessionId,
        tokenHash: sha256(rawToken),
        userId: user.userId,
        role: user.role,
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        deviceId: device.deviceId,
        lastActiveAt: nowIso,
        rememberMe: Boolean(challenge.rememberMe),
        maxAllowedExpiresAt: expiresAt,
        reauthenticatedUntil,
        status: 'ACTIVE',
        createdAt: nowIso,
        expiresAt,
      };

      store.sessions.set(session.tokenHash, session);
      store.revokedTokenHashes.add(ch3UsedHash);
      store.otpStep1Cooldowns.delete(user.userId);
      store.authChallenges.delete(challenge.id);

      try {
        await assertRequiredAdminFirestoreWrite(`verify-totp session ${session.id}`, async () => {
          await consumeAuthChallengeInFirebase(prevChallengeSnap.id);
          await Promise.all([
            syncUserRecordToFirebase(user),
            syncSessionRecordToFirebase(session),
            ...evictedSessions.map((s) => syncSessionRecordToFirebase(s)),
          ]);
        });
        recordDirectWriteInActiveContext('auth_users', user.userId);
        recordDirectWriteInActiveContext('auth_sessions', session.tokenHash);
        for (const s of evictedSessions) {
          if (s.tokenHash) recordDirectWriteInActiveContext('auth_sessions', s.tokenHash);
        }
      } catch (err) {
        Object.assign(user, prevUserSnap);
        store.sessions.clear();
        prevSessionsSnap.forEach((s, k) => store.sessions.set(k, s));
        if (!prevHadCh3Used) store.revokedTokenHashes.delete(ch3UsedHash);
        if (prevCooldown !== undefined) store.otpStep1Cooldowns.set(user.userId, prevCooldown);
        store.authChallenges.set(prevChallengeSnap.id, prevChallengeSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authenticated session to Cloud Firestore.',
          status
        );
      }

      if (verifiedByRecovery) {
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'RECOVERY_USED',
          result: 'SUCCESS',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Single-use recovery code verified during login (${user.recoveryCodeHashes?.length ?? 0} remaining).`,
        });
      } else {
        if (newlyGeneratedRecoveryCodes) {
          store.addSecurityLog({
            actorUserId: user.userId,
            eventType: 'TOTP_ENROLLED',
            result: 'SUCCESS',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Google Authenticator enrolled and 8 hashed recovery codes issued for ${user.userId}.`,
          });
        }
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'TOTP_VERIFIED',
          result: 'SUCCESS',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Step 4 Google Authenticator verified for ${user.userId}.`,
        });
      }

      persistSecurityState?.();
      setSessionCookies(res, rawToken, csrfToken, ttl);
      appendDeviceBindingCookie(req, res, device.deviceId);

      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'LOGIN_SUCCESS',
        result: 'SUCCESS',
        ipAddress: session.ipAddress,
        deviceInfo: session.deviceInfo,
        summary: `4-Layer authenticated ${user.role} session started (${session.id}, ${verifiedByRecovery ? 'Recovery Code' : 'TOTP'}) on ${device.deviceId}.`,
      });
      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'SESSION_CREATED',
        result: 'SUCCESS',
        ipAddress: session.ipAddress,
        deviceInfo: session.deviceInfo,
        summary: `HTTP-only session ${session.id} created (Remember Me: ${session.rememberMe ? 'Yes' : 'No'}).`,
      });
      phase08Store.recordBeforeAfterAudit({
        userId: user.userId,
        userRole: user.role,
        actionType: 'LOGIN_4LAYER_SESSION_STARTED',
        module: 'authentication',
        recordId: session.id,
        beforeValues: null,
        afterValues: {
          sessionId: session.id,
          deviceId: device.deviceId,
          deviceStatus: device.verificationStatus,
          authLayers: ['CREDENTIALS', 'CAPTCHA', 'FAST2SMS_OTP', verifiedByRecovery ? 'RECOVERY_CODE' : 'GOOGLE_TOTP'],
          rememberMe: session.rememberMe,
        },
        ipAddress: session.ipAddress,
        deviceInfo: session.deviceInfo,
        actionResult: 'SUCCESS',
      });

      return apiSuccess(
        res,
        {
          user: store.sanitizePublicUser(user, true),
          permissions: store.getEffectivePermissions(user),
          csrfToken,
          accessToken: rawToken,
          passwordExpired: phase08Store.isPasswordExpired(user),
          ...(newlyGeneratedRecoveryCodes ? { recoveryCodes: newlyGeneratedRecoveryCodes } : {}),
          device: {
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            browserInfo: device.browserInfo,
            osInfo: device.osInfo,
            verificationStatus: device.verificationStatus,
            isNewDevice,
          },
          session: {
            id: session.id,
            createdAt: session.createdAt,
            expiresAt: new Date(session.expiresAt).toISOString(),
            maxAllowedExpiresAt: new Date(session.maxAllowedExpiresAt).toISOString(),
            rememberMe: session.rememberMe,
            rememberMeMaxMinutes: 240,
            reauthenticated: true,
          },
        },
        'All 4 security layers verified. Session active.'
      );
    } catch (err) {
      respondWithAuthServerError(
        req,
        res,
        'Auth Step 4 Error',
        'Server error during authenticator verification. Please retry',
        err
      );
    }
  });

  // =========================================================================
  // NON-LOGIN OTP VERIFICATION (MOBILE_VERIFICATION / SENSITIVE_ACTION ONLY)
  // =========================================================================
  app.post('/api/auth/verify-otp', rateLimit('auth_otp_verify'), async (req, res) => {
    const { challengeId, otp } = req.body ?? {};
    if (!challengeId || !otp) {
      return apiError(res, 'Challenge ID and verification code are required.', 422);
    }

    const rawChallengeId = String(challengeId).trim();
    const cloudOtp = await inspectOtpChallengeInFirebase(rawChallengeId).catch(() => null);
    if (cloudOtp?.checked && cloudOtp.consumed) {
      store.otpChallenges.delete(rawChallengeId);
      return apiError(res, 'OTP challenge already used.', 400);
    }

    let challenge = store.otpChallenges.get(rawChallengeId);
    if (cloudOtp?.checked && cloudOtp.challenge) {
      if (!challenge) {
        challenge = { ...cloudOtp.challenge };
        store.otpChallenges.set(rawChallengeId, challenge);
      } else {
        challenge.attempts = Math.max(
          challenge.attempts,
          Number(cloudOtp.challenge.attempts || 0)
        );
        if (cloudOtp.challenge.verified) {
          challenge.verified = true;
        }
      }
    }
    if (!challenge) {
      return apiError(res, 'OTP challenge not found or expired.', 400);
    }

    if (challenge.purpose === 'LOGIN_OTP') {
      return apiError(
        res,
        'SMS OTP alone cannot start a login session. Use sequential 4-layer routes.',
        403
      );
    }

    if (challenge.verified) {
      return apiError(res, 'OTP challenge already used.', 400);
    }
    if (challenge.expiresAt <= Date.now()) {
      return apiError(res, 'Verification challenge has expired. Request a new code.', 400);
    }
    if (challenge.attempts >= challenge.maxAttempts) {
      return apiError(res, 'Maximum verification attempts exceeded.', 429);
    }

    const prevChallengeSnap = structuredClone(challenge);
    challenge.attempts += 1;
    const expected = hmacOtp(String(otp).trim(), challenge.id);
    if (!verifyTimingSafeHex(expected, challenge.otpHash)) {
      try {
        await assertRequiredAdminFirestoreWrite(`otp_challenges/${challenge.id}`, () =>
          syncOtpChallengeToFirebase(challenge)
        );
      } catch (err) {
        Object.assign(challenge, prevChallengeSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist OTP attempt state to Cloud Firestore.',
          status
        );
      }
      return apiError(
        res,
        `Invalid OTP. ${challenge.maxAttempts - challenge.attempts} attempt(s) remaining.`,
        401
      );
    }

    challenge.verified = true;
    if (challenge.purpose === 'SENSITIVE_ACTION') {
      store.otpChallenges.delete(challenge.id);
      try {
        await assertRequiredAdminFirestoreWrite(`otp_challenges consume ${challenge.id}`, () =>
          consumeOtpChallengeInFirebase(challenge.id, 400)
        );
      } catch (err) {
        store.otpChallenges.set(prevChallengeSnap.id, prevChallengeSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist OTP verification to Cloud Firestore.',
          status
        );
      }
      return apiSuccess(
        res,
        { verified: true, purpose: 'SENSITIVE_ACTION' },
        'Sensitive action step-up OTP verified.'
      );
    }

    try {
      await assertRequiredAdminFirestoreWrite(`otp_challenges/${challenge.id}`, () =>
        syncOtpChallengeToFirebase(challenge)
      );
    } catch (err) {
      Object.assign(challenge, prevChallengeSnap);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist OTP verification to Cloud Firestore.',
        status
      );
    }

    if (challenge.purpose === 'MOBILE_VERIFICATION') {
      return apiSuccess(
        res,
        {
          mobileVerified: true,
          verificationToken: challenge.id,
        },
        'Mobile number verified via OTP.'
      );
    }

    return apiSuccess(res, { verified: true }, 'OTP verified.');
  });

  const mobileOtpCooldowns = new Map<string, number>();

  app.post('/api/auth/mobile-otp/send', rateLimit('auth_otp_send'), requireAuth, async (req: AuthedRequest, res) => {
    try {
      const actor = req.authUser!;
      if (actor.role === 'CUSTOMER') {
        return apiError(
          res,
          'Forbidden: Customer portal accounts cannot trigger internal mobile OTP verification.',
          403
        );
      }

      const { mobile } = req.body ?? {};
      const rawMobile = typeof mobile === 'string' ? mobile.trim() : '';
      const compactMobile = rawMobile.replace(/[\s()-]+/g, '');
      const mobileDigits = compactMobile.replace(/\D/g, '');
      if (!/^\+?\d{10,15}$/.test(compactMobile) || mobileDigits.length < 10) {
        return apiError(res, 'Valid mobile number is required.', 422, {
          mobile: ['Enter a valid 10-15 digit mobile number.'],
        });
      }
      const normalizedMobile =
        (mobileDigits.length === 12 && mobileDigits.startsWith('91')) ||
        (mobileDigits.length === 11 && mobileDigits.startsWith('0'))
          ? mobileDigits.slice(-10)
          : compactMobile.startsWith('+')
            ? `+${mobileDigits}`
            : mobileDigits;

      const now = Date.now();
      const cooldownUntil = mobileOtpCooldowns.get(normalizedMobile) ?? 0;
      const activeTargetChallenge = Array.from(store.otpChallenges.values()).find(
        (c) =>
          c.purpose === 'MOBILE_VERIFICATION' &&
          c.target === normalizedMobile &&
          c.resendAvailableAt > now &&
          c.expiresAt > now
      );
      const effectiveCooldownUntil = Math.max(
        cooldownUntil,
        activeTargetChallenge?.resendAvailableAt ?? 0
      );
      if (effectiveCooldownUntil > now) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((effectiveCooldownUntil - now) / 1000)
        );
        return apiError(
          res,
          `Please wait ${retryAfterSeconds}s before requesting another OTP for this mobile number.`,
          429
        );
      }

      const challengeId = generateToken(16);
      const otp = generateNumericOtp(6);
      const smsRes = await sendFast2SmsOtp({
        mobile: normalizedMobile,
        otp,
        purpose: req.body?.portal === true ? 'PORTAL_LOGIN_OTP' : 'LOGIN_OTP',
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      });
      if (!smsRes.sent) {
        return apiError(
          res,
          smsRes.detail || 'Unable to dispatch verification OTP at this time. Please retry shortly.',
          smsRes.providerConfigured ? 502 : 503
        );
      }

      const otpRecord: OtpChallenge = {
        id: challengeId,
        target: normalizedMobile,
        purpose: 'MOBILE_VERIFICATION',
        otpHash: hmacOtp(otp, challengeId),
        attempts: 0,
        maxAttempts: 5,
        resendAvailableAt: now + store.otpResendCooldownMs,
        expiresAt: now + store.otpTtlMs,
        verified: false,
      };
      store.otpChallenges.set(challengeId, otpRecord);
      mobileOtpCooldowns.set(normalizedMobile, now + store.otpResendCooldownMs);
      try {
        await assertRequiredAdminFirestoreWrite(`otp_challenges/${challengeId}`, () =>
          syncOtpChallengeToFirebase(otpRecord)
        );
      } catch (err) {
        store.otpChallenges.delete(challengeId);
        mobileOtpCooldowns.delete(normalizedMobile);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist mobile OTP challenge to Cloud Firestore.',
          status
        );
      }

      return apiSuccess(
        res,
        {
          challengeId,
          expiresInSeconds: Math.floor(store.otpTtlMs / 1000),
          resendCooldownSeconds: Math.floor(store.otpResendCooldownMs / 1000),
          providerConfigured: smsRes.providerConfigured,
          ...(smsRes.sandboxMode && isSandboxOtpAllowed()
            ? { sandboxOtpPreview: smsRes.sandboxOtpPreview }
            : {}),
        },
        'Mobile verification OTP dispatched.'
      );
    } catch (err) {
      console.error('[Auth Mobile OTP Send Error]', redactSensitiveErrorText(err));
      if (!res.headersSent) {
        return apiError(res, 'Internal server error while sending mobile OTP.', 500);
      }
    }
  });

  // =========================================================================
  // PASSWORD RESET & MIGRATION FLOW (FAST2SMS OTP + TOTP CHECK)
  // =========================================================================
  app.post('/api/auth/forgot-password', rateLimit('auth_password_reset'), async (req, res) => {
    try {
      await assertAuthoritativeAuthPersistenceAsync('password reset');
      const { userId } = req.body ?? {};
      const cleanIdentifier = typeof userId === 'string' ? sanitizeText(userId) : '';
      if (!cleanIdentifier) {
        return apiError(res, 'User ID is required.', 422, {
          userId: ['Enter your assigned MUN COMPUTER User ID.'],
        });
      }

      const genericResetMessage =
        'If an eligible account matches the provided identifier, a password reset OTP has been dispatched.';
      const user = await findAndRefreshUserByIdentifierFromFirebase(store, cleanIdentifier);
      const cleanMobile = user ? String(user.mobile || '').trim() : '';

      // Prevent account/mobile/status enumeration via uniform 200 + decoy sealed challenge (SL-30)
      if (!user || !cleanMobile || user.status !== 'ACTIVE') {
        verifyPassword(cleanIdentifier, DUMMY_BCRYPT_HASH);
        const now = Date.now();
        const decoySealed = Buffer.from(
          encryptSensitiveField(
            JSON.stringify({
              d: 1,
              n: generateToken(16),
              e: now + store.otpTtlMs,
            })
          )
        ).toString('base64url');
        store.addSecurityLog({
          actorUserId: user ? user.userId : cleanIdentifier,
          eventType: 'OTP_SENT',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: !user
            ? 'Password reset requested for unknown identifier (decoy response issued).'
            : !cleanMobile
              ? 'Password reset requested for account without mobile number (decoy response issued).'
              : `Password reset requested for non-ACTIVE account status '${user.status}' (decoy response issued).`,
        });
        return apiSuccess(
          res,
          {
            challengeId: `fp1.${decoySealed}`,
            maskedMobile: '******0000',
            totpRequired: false,
            expiresInSeconds: Math.floor(store.otpTtlMs / 1000),
            providerConfigured: isFast2SmsConfigured(phase03Store.getSmsGatewayConfig()),
          },
          genericResetMessage
        );
      }

      const otp = generateNumericOtp(6);
      const smsRes = await sendFast2SmsOtp({
        mobile: cleanMobile,
        otp,
        userId: user.userId,
        purpose: user.role === 'CUSTOMER' ? 'PORTAL_LOGIN_OTP' : 'LOGIN_OTP',
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      });
      if (!smsRes.sent) {
        const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL_ENV);
        return apiError(
          res,
          isProd ? 'Unable to dispatch verification OTP at this time. Please retry shortly.' : smsRes.detail || 'Fast2SMS failed to send reset OTP.',
          502
        );
      }

      const now = Date.now();
      const otpSaltKey = generateToken(16);
      const expiresAt = now + store.otpTtlMs;
      const resendAvailableAt = now + store.otpResendCooldownMs;
      const otpHash = hmacOtp(otp, otpSaltKey);
      const sealedReset = Buffer.from(
        encryptSensitiveField(
          JSON.stringify({
            k: otpSaltKey,
            u: user.userId,
            t: cleanMobile,
            oh: otpHash,
            r: resendAvailableAt,
            e: expiresAt,
          })
        )
      ).toString('base64url');
      const challengeId = `fp1.${sealedReset}`;

      const resetOtpRecord: OtpChallenge = {
        id: challengeId,
        target: cleanMobile,
        purpose: 'PASSWORD_RESET',
        otpHash,
        attempts: 0,
        maxAttempts: 5,
        resendAvailableAt,
        expiresAt,
        verified: false,
        userId: user.userId,
      };
      store.otpChallenges.set(challengeId, resetOtpRecord);
      try {
        await assertRequiredAdminFirestoreWrite(`otp_challenges/${challengeId}`, () =>
          syncOtpChallengeToFirebase(resetOtpRecord)
        );
      } catch (err) {
        store.otpChallenges.delete(challengeId);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist password reset OTP challenge to Cloud Firestore.',
          status
        );
      }

      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'OTP_SENT',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: 'Password reset Fast2SMS OTP challenge issued.',
      });
      persistSecurityState?.();

      return apiSuccess(
        res,
        {
          challengeId,
          userId: user.userId,
          maskedMobile: maskMobileNumber(cleanMobile),
          totpRequired: Boolean(user.totpEnabled && user.totpSecretEncrypted),
          expiresInSeconds: Math.floor(store.otpTtlMs / 1000),
          providerConfigured: smsRes.providerConfigured,
          ...(smsRes.sandboxMode && isSandboxOtpAllowed()
            ? { sandboxOtpPreview: smsRes.sandboxOtpPreview }
            : {}),
        },
        genericResetMessage
      );
    } catch (err) {
      return respondWithAuthServerError(
        req,
        res,
        'Auth Forgot Password Error',
        'Failed to process password reset request',
        err
      );
    }
  });

  app.post('/api/auth/reset-password', rateLimit('auth_password_reset'), async (req, res) => {
    try {
      store.pruneExpiredSecurityState();
      const { challengeId, otp, totpCode, newPassword, confirmPassword } = req.body ?? {};
      const cleanOtp = typeof otp === 'string' ? otp.trim() : '';
      const cleanNewPassword = typeof newPassword === 'string' ? newPassword.trim() : '';
      const cleanConfirmPassword = typeof confirmPassword === 'string' ? confirmPassword.trim() : '';
      const errors: Record<string, string[]> = {};
      if (!challengeId) errors.challengeId = ['Reset challenge is missing.'];
      if (!cleanOtp) errors.otp = ['OTP is required.'];
      const pwdErr = validateStrongPassword(cleanNewPassword);
      if (pwdErr) errors.newPassword = [pwdErr];
      if (cleanNewPassword !== cleanConfirmPassword) {
        errors.confirmPassword = ['Passwords do not match.'];
      }
      if (Object.keys(errors).length > 0) {
        return apiError(res, 'Validation failed.', 422, errors);
      }

      const rawChallengeId = String(challengeId).trim();
      if (store.revokedTokenHashes.has(sha256(`fp-used:${rawChallengeId}`))) {
        return apiError(res, 'Password reset OTP has already been used. Request a new OTP.', 400);
      }

      const cloudResetOtp = await inspectOtpChallengeInFirebase(rawChallengeId);
      if (cloudResetOtp.checked && cloudResetOtp.consumed) {
        store.revokedTokenHashes.add(sha256(`fp-used:${rawChallengeId}`));
        store.otpChallenges.delete(rawChallengeId);
        return apiError(res, 'Password reset OTP has already been used. Request a new OTP.', 400);
      }

      let challenge = store.otpChallenges.get(rawChallengeId);
      if (cloudResetOtp.checked && cloudResetOtp.challenge) {
        if (!challenge) {
          challenge = { ...cloudResetOtp.challenge };
          store.otpChallenges.set(rawChallengeId, challenge);
        } else {
          challenge.attempts = Math.max(
            challenge.attempts,
            Number(cloudResetOtp.challenge.attempts || 0)
          );
        }
      }
      let otpVerifySalt = rawChallengeId;
      if (!challenge && rawChallengeId.startsWith('fp1.')) {
        try {
          const rawEnc = Buffer.from(rawChallengeId.slice(4), 'base64url').toString('utf8');
          const parsed = JSON.parse(decryptSensitiveField(rawEnc)) as {
            d?: number;
            k?: string;
            u?: string;
            t?: string;
            oh?: string;
            r?: number;
            e?: number;
          };
          if (parsed.d === 1) {
            return apiError(res, 'Password reset OTP expired or invalid.', 400);
          }
          if (parsed.k && parsed.u && parsed.t && parsed.oh && parsed.e && parsed.e > Date.now()) {
            otpVerifySalt = parsed.k;
            challenge = {
              id: rawChallengeId,
              target: parsed.t,
              purpose: 'PASSWORD_RESET',
              otpHash: parsed.oh,
              attempts: cloudResetOtp.challenge ? Number(cloudResetOtp.challenge.attempts || 0) : 0,
              maxAttempts: 5,
              resendAvailableAt: parsed.r ?? Date.now(),
              expiresAt: parsed.e,
              verified: false,
              userId: parsed.u,
            };
            store.otpChallenges.set(rawChallengeId, challenge);
          }
        } catch {
          challenge = undefined;
        }
      } else if (challenge && rawChallengeId.startsWith('fp1.')) {
        try {
          const rawEnc = Buffer.from(rawChallengeId.slice(4), 'base64url').toString('utf8');
          const parsed = JSON.parse(decryptSensitiveField(rawEnc)) as { k?: string };
          if (parsed.k) otpVerifySalt = parsed.k;
        } catch {
          // Fallback to rawChallengeId
        }
      }

      if (
        !challenge ||
        challenge.purpose !== 'PASSWORD_RESET' ||
        challenge.expiresAt <= Date.now()
      ) {
        return apiError(res, 'Password reset OTP expired or invalid.', 400);
      }

      if (challenge.attempts >= challenge.maxAttempts) {
        return apiError(res, 'Maximum OTP attempts exceeded.', 429);
      }
      const prevChallengeForAttempt = structuredClone(challenge);
      challenge.attempts += 1;

      if (!verifyTimingSafeHex(hmacOtp(cleanOtp, otpVerifySalt), challenge.otpHash)) {
        try {
          await assertRequiredAdminFirestoreWrite(`otp_challenges/${challenge.id}`, () =>
            syncOtpChallengeToFirebase(challenge)
          );
        } catch (err) {
          Object.assign(challenge, prevChallengeForAttempt);
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return apiError(
            res,
            err instanceof Error ? err.message : 'Unable to persist OTP attempt state to Cloud Firestore.',
            status
          );
        }
        return apiError(res, 'Invalid password reset OTP.', 401);
      }

      const user = challenge.userId
        ? (await refreshUserRecordFromFirebase(store, challenge.userId)) ||
          store.findUserByUserId(challenge.userId)
        : undefined;
      if (!user) {
        return apiError(res, 'User account not found.', 404);
      }
      mergeUserHistoryLocal(user);
      if (user.status !== 'ACTIVE') {
        return apiError(
          res,
          `Account status is '${user.status}'. Contact Master Administrator before resetting password.`,
          403
        );
      }

      // Require Google Authenticator TOTP or single-use recovery code whenever TOTP is enrolled.
      // Validate credentials BEFORE mutating single-use recoveryCodeHashes or lastTotpStepUsed.
      let pendingRecoveryMatchIdx = -1;
      let pendingTotpStep: number | undefined;
      const cleanTotpOrRecovery = typeof totpCode === 'string' ? totpCode.trim() : '';
      if (user.totpEnabled && user.totpSecretEncrypted) {
        if (!cleanTotpOrRecovery) {
          return apiError(
            res,
            'Enter your 6-digit Google Authenticator code or unused recovery code.',
            422,
            { totpCode: ['Google Authenticator code or recovery code is required.'] }
          );
        }
        let secret = '';
        try {
          secret = decryptTotpSecret(user.totpSecretEncrypted, user.userId);
        } catch {
          secret = '';
        }
        const totp = secret ? createTotpInstance(user, secret) : null;
        const totpDelta =
          totp && /^\d{6}$/.test(cleanTotpOrRecovery)
            ? totp.validate({ token: cleanTotpOrRecovery, window: 1 })
            : null;
        const totpValid = totpDelta !== null;
        let recoveryValid = false;
        if (!totpValid && Array.isArray(user.recoveryCodeHashes) && user.recoveryCodeHashes.length > 0) {
          const matchIdx = findMatchingRecoveryCodeIndex(
            cleanTotpOrRecovery,
            user.recoveryCodeHashes
          );
          if (matchIdx >= 0) {
            recoveryValid = true;
            pendingRecoveryMatchIdx = matchIdx;
          }
        }
        if (!totpValid && !recoveryValid) {
          try {
            await assertRequiredAdminFirestoreWrite(`otp_challenges/${challenge.id}`, () =>
              syncOtpChallengeToFirebase(challenge)
            );
          } catch (err) {
            Object.assign(challenge, prevChallengeForAttempt);
            const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
            return apiError(
              res,
              err instanceof Error ? err.message : 'Unable to persist OTP attempt state to Cloud Firestore.',
              status
            );
          }
          return apiError(res, 'Invalid 6-digit Google Authenticator or recovery code.', 401);
        }
        if (totpValid && totpDelta !== null) {
          const currentStep = Math.floor(Date.now() / 30_000) + totpDelta;
          if (typeof user.lastTotpStepUsed === 'number' && currentStep <= user.lastTotpStepUsed) {
            return apiError(
              res,
              'This Google Authenticator code has already been used. Wait for the next 30-second code.',
              401
            );
          }
          pendingTotpStep = currentStep;
        }
      }

      if (isPredictableDefaultPasswordFormat(cleanNewPassword, user.userId, user.mobile)) {
        return apiError(
          res,
          'Temporary default password format (Mc#XXXX@XXXX#YY) cannot be used as a permanent password. Choose a unique personal password.',
          422,
          { newPassword: ['Choose a unique permanent password instead of the predictable temporary format.'] }
        );
      }
      if (verifyPassword(cleanNewPassword, user.passwordHash)) {
        return apiError(
          res,
          'New password must be different from your current password.',
          422,
          { newPassword: ['New password cannot match your current password.'] }
        );
      }
      const prevHistory = [...(phase08Store.passwordHistory.get(user.userId) ?? [])];
      if (user.passwordHash && !prevHistory.includes(user.passwordHash)) {
        phase08Store.pushPasswordHistory(user.userId, user.passwordHash);
      }
      if (phase08Store.checkPasswordAgainstHistory(user.userId, cleanNewPassword)) {
        phase08Store.passwordHistory.set(user.userId, prevHistory);
        return apiError(
          res,
          `Password policy prohibits reusing any of your last ${phase08Store.settings.passwordHistoryCount} password(s).`,
          422,
          { newPassword: ['Choose a password not previously used.'] }
        );
      }

      const prevUserSnap = structuredClone(user);
      const prevChallengeSnap = structuredClone(challenge);
      if (pendingRecoveryMatchIdx >= 0 && Array.isArray(user.recoveryCodeHashes)) {
        user.recoveryCodeHashes.splice(pendingRecoveryMatchIdx, 1);
      }
      if (pendingTotpStep !== undefined) {
        user.lastTotpStepUsed = pendingTotpStep;
      }
      const prevRevoked = new Set(store.revokedTokenHashes);
      const prevSessionsSnap = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );
      const prevCooldown = store.otpStep1Cooldowns.get(user.userId);

      const nextHash = hashPassword(cleanNewPassword);
      user.passwordHash = nextHash;
      user.passwordAlgo = 'bcrypt-12';
      user.mustChangePassword = false;
      user.passwordMigrationRequired = false;
      user.isFirstLogin = false;
      user.passwordChanged = true;
      phase08Store.pushPasswordHistory(user.userId, nextHash);
      user.passwordHistory = [...(phase08Store.passwordHistory.get(user.userId) ?? [])];
      user.passwordChangedAt = new Date().toISOString();
      user.updatedAt = user.passwordChangedAt;
      user.failedLoginAttempts = 0;
      user.lockedUntil = null;
      store.otpChallenges.delete(challenge.id);
      store.revokedTokenHashes.add(sha256(`fp-used:${challenge.id}`));
      store.otpStep1Cooldowns.delete(user.userId);

      const revokedSessionsToSync: ServerSession[] = [];
      for (const [tokenHashKey, session] of store.sessions.entries()) {
        if (session.userId === user.userId && session.status === 'ACTIVE') {
          session.status = 'REVOKED';
          store.revokedTokenHashes.add(tokenHashKey);
          if (session.tokenHash) store.revokedTokenHashes.add(session.tokenHash);
          revokedSessionsToSync.push(session);
        }
      }

      try {
        await assertRequiredAdminFirestoreWrite(`reset-password ${user.userId}`, async () => {
          await consumeOtpChallengeInFirebase(prevChallengeSnap.id, 400);
          await Promise.all([
            syncUserRecordToFirebase(user),
            ...revokedSessionsToSync.map((s) => syncSessionRecordToFirebase(s)),
          ]);
        });
        recordDirectWriteInActiveContext('auth_users', user.userId);
        for (const s of revokedSessionsToSync) {
          if (s.tokenHash) recordDirectWriteInActiveContext('auth_sessions', s.tokenHash);
        }
      } catch (err) {
        Object.assign(user, prevUserSnap);
        store.otpChallenges.set(prevChallengeSnap.id, prevChallengeSnap);
        phase08Store.passwordHistory.set(user.userId, prevHistory);
        store.revokedTokenHashes.clear();
        prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
        store.sessions.clear();
        prevSessionsSnap.forEach((s, k) => store.sessions.set(k, s));
        if (prevCooldown !== undefined) store.otpStep1Cooldowns.set(user.userId, prevCooldown);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist password reset to Cloud Firestore.',
          status
        );
      }

      store.saveSnapshot();
      store.addSecurityLog({
        actorUserId: user.userId,
        eventType: 'PASSWORD_RESET',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: 'Password reset completed via Fast2SMS OTP; prior sessions invalidated.',
      });
      store.addPhase02Notification({
        triggerType: 'PASSWORD_CHANGED',
        recipientUserId: user.userId,
        title: 'Password Reset Completed',
        message: 'Your MUN COMPUTER password was reset with bcrypt-12 hashing and previous sessions were revoked.',
        severity: 'INFO',
      });
      phase08Store.recordBeforeAfterAudit({
        userId: user.userId,
        userRole: user.role,
        actionType: 'RESET_PASSWORD',
        module: 'users',
        recordId: user.userId,
        beforeValues: null,
        afterValues: { passwordChangedAt: user.passwordChangedAt },
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        actionResult: 'SUCCESS',
      });
      persistSecurityState?.();
      persistRuntimeState?.();
      void sendFast2SmsTemplateMessage({
        mobile: user.mobile,
        purpose: 'PASSWORD_CHANGED',
        variables: [user.userId],
        fallbackText: `MUN COMPUTER: Password changed for User ID ${user.userId}. If this was not you, contact Admin immediately.`,
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      }).catch((err) => {
        console.warn(
          '[Auth Password Change SMS Warning]',
          err instanceof Error ? err.message : String(err)
        );
      });

      return apiSuccess(res, { reset: true }, 'Password has been reset. Please sign in.');
    } catch (err) {
      return respondWithAuthServerError(
        req,
        res,
        'Auth Reset Password Error',
        'Server error during password reset. Please retry',
        err
      );
    }
  });

  app.post('/api/auth/sync-firebase-password-reset', rateLimit('auth_password_reset'), (_req, res) => {
    return apiError(
      res,
      'Firebase email password reset sync is disabled. Use OTP + Authenticator password reset (/api/auth/forgot-password & /api/auth/reset-password).',
      410
    );
  });

  // =========================================================================
  // GOOGLE AUTHENTICATOR (TOTP), RECOVERY CODES & ADMIN RESET ROUTES
  // =========================================================================
  app.get('/api/auth/totp/status', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    return apiSuccess(res, {
      totpEnabled: Boolean(actor.totpEnabled),
      totpEnrolledAt: actor.totpEnrolledAt ?? null,
      recoveryCodesRemaining: actor.recoveryCodeHashes?.length ?? 0,
      userId: actor.userId,
    });
  });

  const verifyTotpManagementStepUp = async (
    req: AuthedRequest,
    res: Response,
    actorInput: ServerUser
  ): Promise<ServerUser | null> => {
    const actor = (await refreshUserRecordFromFirebase(store, actorInput.userId)) || actorInput;
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword.trim() : '';
    const totpCode =
      typeof req.body?.totpCode === 'string' ? req.body.totpCode.trim() : '';
    const sess = req.authSession;
    const recentReauth = Boolean(sess?.reauthenticatedUntil && sess.reauthenticatedUntil > Date.now());

    if (currentPassword) {
      if (!verifyPassword(currentPassword, actor.passwordHash)) {
        apiError(res, 'Current password is incorrect.', 401);
        return null;
      }
      return actor;
    }

    if (totpCode && actor.totpEnabled && actor.totpSecretEncrypted) {
      try {
        const existingSecret = decryptTotpSecret(actor.totpSecretEncrypted, actor.userId);
        const delta = createTotpInstance(actor, existingSecret).validate({
          token: totpCode,
          window: 1,
        });
        if (delta === null) {
          apiError(res, 'Invalid 6-digit Google Authenticator code.', 401);
          return null;
        }
        return actor;
      } catch {
        apiError(res, 'Unable to verify Google Authenticator code.', 401);
        return null;
      }
    }

    if (recentReauth) {
      return actor;
    }

    apiError(
      res,
      'Recent password or authenticator re-authentication is required before modifying Google Authenticator.',
      403
    );
    return null;
  };

  app.post('/api/auth/totp/setup', rateLimit('auth_sensitive'), requireAuth, async (req: AuthedRequest, res) => {
    try {
      const actor = await verifyTotpManagementStepUp(req, res, req.authUser!);
      if (!actor) return;

      const newSecret = new OTPAuth.Secret({ size: 20 });
      const base32Secret = newSecret.base32;
      const prevActorSnap = structuredClone(actor);
      // Stage in pendingTotpSecretEncrypted ONLY; never disable or overwrite active TOTP until confirmed
      actor.pendingTotpSecretEncrypted = encryptTotpSecret(base32Secret);
      actor.updatedAt = new Date().toISOString();
      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${actor.userId} totp-setup`, () =>
          syncUserRecordToFirebase(actor)
        );
      } catch (err) {
        Object.assign(actor, prevActorSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authenticator setup to Cloud Firestore.',
          status
        );
      }
      persistSecurityState?.();

      const totp = createTotpInstance(actor, base32Secret);
      const otpauthUri = totp.toString();
      const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, { width: 220, margin: 1 });

      return apiSuccess(res, {
        otpauthUri,
        qrCodeDataUrl,
        manualSecret: base32Secret,
        issuer: 'MUN COMPUTER',
        accountLabel: actor.email || actor.userId,
      });
    } catch (err) {
      console.error('[Auth TOTP Setup Error]', redactSensitiveErrorText(err));
      if (!res.headersSent) {
        return apiError(res, 'Internal server error while generating authenticator setup.', 500);
      }
    }
  });

  const handleConfirmTotpSetup = async (req: AuthedRequest, res: Response) => {
    const actor =
      (await refreshUserRecordFromFirebase(store, req.authUser!.userId)) || req.authUser!;
    const { secret, code } = req.body ?? {};
    const cleanCode = String(code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return apiError(res, 'Valid 6-digit Google Authenticator code is required.', 422);
    }

    const pendingEnc =
      actor.pendingTotpSecretEncrypted ||
      (!actor.totpEnabled ? actor.totpSecretEncrypted : '');
    if (!pendingEnc) {
      return apiError(res, 'No pending TOTP setup key found. Request /api/auth/totp/setup first.', 400);
    }

    let authoritativeSecret = '';
    try {
      authoritativeSecret = decryptTotpSecret(pendingEnc, actor.userId);
    } catch {
      authoritativeSecret = '';
    }
    if (!authoritativeSecret) {
      return apiError(res, 'No pending TOTP setup key found. Request /api/auth/totp/setup first.', 400);
    }

    const suppliedSecret =
      typeof secret === 'string' ? secret.trim().toUpperCase().replace(/\s+/g, '') : '';
    if (suppliedSecret && suppliedSecret !== authoritativeSecret) {
      return apiError(
        res,
        'Forbidden: TOTP secret mismatch. Use the server-issued setup key.',
        403
      );
    }

    const prevActorSnap = structuredClone(actor);
    try {
      const totp = createTotpInstance(actor, authoritativeSecret);
      const delta = totp.validate({ token: cleanCode, window: 1 });
      if (delta === null) {
        return apiError(res, 'Invalid 6-digit Google Authenticator verification code.', 422);
      }

      const recoveryCodes = generateRecoveryCodes(8);
      actor.totpSecretEncrypted = encryptTotpSecret(authoritativeSecret);
      actor.pendingTotpSecretEncrypted = undefined;
      actor.totpEnabled = true;
      actor.totpEnrolledAt = new Date().toISOString();
      actor.lastTotpStepUsed = Math.floor(Date.now() / 30_000) + delta;
      actor.recoveryCodeHashes = recoveryCodes.map((rc) => hashRecoveryCode(rc));
      actor.updatedAt = actor.totpEnrolledAt;
      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${actor.userId} totp-confirm`, () =>
          syncUserRecordToFirebase(actor, { allowTotpReset: true })
        );
      } catch (err) {
        Object.assign(actor, prevActorSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authenticator confirmation to Cloud Firestore.',
          status
        );
      }
      persistSecurityState?.();

      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'TOTP_ENROLLED',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Google Authenticator enrolled and recovery codes generated for ${actor.userId}.`,
      });

      return apiSuccess(
        res,
        {
          totpEnabled: true,
          recoveryCodes,
          recoveryCodesRemaining: recoveryCodes.length,
        },
        'Google Authenticator enabled. Save your 8 single-use recovery codes securely.'
      );
    } catch {
      return apiError(res, 'Invalid Base32 TOTP secret.', 422);
    }
  };

  app.post('/api/auth/totp/confirm-setup', rateLimit('auth_totp_verify'), requireAuth, handleConfirmTotpSetup);
  app.post('/api/auth/totp/enable', rateLimit('auth_totp_verify'), requireAuth, handleConfirmTotpSetup);

  app.post('/api/auth/totp/verify-code', rateLimit('auth_totp_verify'), requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const { code } = req.body ?? {};
    const cleanCode = String(code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return apiError(res, 'Enter a valid 6-digit Google Authenticator code.', 422);
    }
    if (!actor.totpEnabled || !actor.totpSecretEncrypted) {
      return apiError(res, 'Google Authenticator is not yet linked to this account.', 400);
    }

    const prevActorSnap = structuredClone(actor);
    try {
      const base32Secret = decryptTotpSecret(actor.totpSecretEncrypted, actor.userId);
      const totp = createTotpInstance(actor, base32Secret);
      const delta = totp.validate({ token: cleanCode, window: 1 });
      if (delta === null) {
        return apiError(res, 'Invalid 6-digit Google Authenticator code.', 401);
      }
      const currentStep = Math.floor(Date.now() / 30_000) + delta;
      if (typeof actor.lastTotpStepUsed === 'number' && currentStep <= actor.lastTotpStepUsed) {
        return apiError(
          res,
          'This Google Authenticator code has already been used. Wait for the next 30-second code.',
          401
        );
      }
      actor.lastTotpStepUsed = currentStep;
      actor.updatedAt = new Date().toISOString();
      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${actor.userId} totp-verify`, () =>
          syncUserRecordToFirebase(actor)
        );
      } catch (err) {
        Object.assign(actor, prevActorSnap);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authenticator step to Cloud Firestore.',
          status
        );
      }
      persistSecurityState?.();
      return apiSuccess(res, { verified: true }, 'Google Authenticator code verified.');
    } catch {
      return apiError(res, 'Unable to verify Google Authenticator code.', 500);
    }
  });

  app.post('/api/auth/totp/disable', rateLimit('auth_sensitive'), requireAuth, async (req: AuthedRequest, res) => {
    const actorInput = req.authUser!;
    if (!store.isMasterAdminUser(actorInput)) {
      return apiError(
        res,
        'Google Authenticator is mandatory for operational accounts. Contact Master Admin for emergency authenticator reset.',
        403
      );
    }
    const actor = await verifyTotpManagementStepUp(req, res, actorInput);
    if (!actor) return;

    const prevActorSnap = structuredClone(actor);
    actor.totpSecretEncrypted = undefined;
    actor.pendingTotpSecretEncrypted = undefined;
    actor.totpEnabled = false;
    actor.totpEnrolledAt = undefined;
    actor.lastTotpStepUsed = undefined;
    actor.recoveryCodeHashes = undefined;
    actor.updatedAt = new Date().toISOString();
    try {
      await assertRequiredAdminFirestoreWrite(`auth_users/${actor.userId} totp-disable`, () =>
        syncUserRecordToFirebase(actor, { allowTotpReset: true })
      );
    } catch (err) {
      Object.assign(actor, prevActorSnap);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist authenticator reset to Cloud Firestore.',
        status
      );
    }
    persistSecurityState?.();

    store.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'AUTHENTICATOR_RESET',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Google Authenticator reset/disabled by Admin ${actor.userId}.`,
    });
    return apiSuccess(res, { totpEnabled: false }, 'Google Authenticator reset.');
  });

  app.post('/api/auth/recovery-codes/regenerate', rateLimit('auth_sensitive'), requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!actor.totpEnabled || !actor.totpSecretEncrypted) {
      return apiError(res, 'Enroll Google Authenticator before generating recovery codes.', 400);
    }
    const cleanTotp = typeof req.body?.totpCode === 'string' ? req.body.totpCode.trim() : '';
    if (!cleanTotp) {
      return apiError(
        res,
        'Enter your current 6-digit Google Authenticator code to regenerate recovery codes.',
        422,
        { totpCode: ['Current 6-digit Google Authenticator code is required.'] }
      );
    }
    const secret = decryptTotpSecret(actor.totpSecretEncrypted, actor.userId);
    const totp = createTotpInstance(actor, secret);
    const totpDelta = /^\d{6}$/.test(cleanTotp)
      ? totp.validate({ token: cleanTotp, window: 1 })
      : null;
    if (totpDelta === null) {
      return apiError(res, 'Invalid 6-digit Google Authenticator code.', 401);
    }
    const currentStep = Math.floor(Date.now() / 30_000) + totpDelta;
    if (typeof actor.lastTotpStepUsed === 'number' && currentStep <= actor.lastTotpStepUsed) {
      return apiError(
        res,
        'This Google Authenticator code has already been used. Wait for the next 30-second code.',
        401
      );
    }

    const prevActorSnap = structuredClone(actor);
    const recoveryCodes = generateRecoveryCodes(8);
    actor.lastTotpStepUsed = currentStep;
    actor.recoveryCodeHashes = recoveryCodes.map((rc) => hashRecoveryCode(rc));
    actor.updatedAt = new Date().toISOString();
    try {
      await assertRequiredAdminFirestoreWrite(`auth_users/${actor.userId} recovery-regenerate`, () =>
        syncUserRecordToFirebase(actor)
      );
    } catch (err) {
      Object.assign(actor, prevActorSnap);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist recovery codes to Cloud Firestore.',
        status
      );
    }
    persistSecurityState?.();

    store.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'TOTP_ENROLLED',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Regenerated 8 single-use TOTP recovery codes for ${actor.userId}.`,
    });

    return apiSuccess(
      res,
      {
        recoveryCodes,
        recoveryCodesRemaining: recoveryCodes.length,
      },
      'New recovery codes generated. Prior codes have been invalidated.'
    );
  });

  app.post(
    '/api/auth/admin/reset-authenticator/:userId',
    rateLimit('auth_admin_mutation'),
    requireAuth,
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      if (!store.isMasterAdminUser(actor) && !store.hasPermission(actor, 'users', 'MANAGE')) {
        return apiError(res, 'Forbidden: Missing users.MANAGE permission to reset another user authenticator.', 403);
      }
      let target: ServerUser | undefined;
      try {
        target =
          (await refreshUserRecordFromFirebase(store, req.params.userId)) ||
          store.findUserByUserId(req.params.userId);
      } catch (err) {
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error
            ? err.message
            : 'Unable to load latest user record from Cloud Firestore.',
          status
        );
      }
      if (!target) {
        return apiError(res, 'Target user not found.', 404);
      }
      if ((target.role === 'ADMIN' || store.isMasterAdminUser(target)) && !store.isMasterAdminUser(actor)) {
        return apiError(res, 'Only Master Admin can reset an Admin authenticator.', 403);
      }

      const prevTargetSnap = structuredClone(target);
      const prevRevoked = new Set(store.revokedTokenHashes);
      const prevSessionsSnap = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );

      target.totpSecretEncrypted = undefined;
      target.totpEnabled = false;
      target.totpEnrolledAt = undefined;
      target.lastTotpStepUsed = undefined;
      target.recoveryCodeHashes = undefined;
      target.updatedAt = new Date().toISOString();

      // Revoke all active sessions of the target user immediately on emergency TOTP reset
      let revokedCount = 0;
      const sessionsToSync: ServerSession[] = [];
      for (const [tokenHashKey, s] of store.sessions.entries()) {
        if (s.userId === target.userId && s.status === 'ACTIVE') {
          s.status = 'REVOKED';
          store.revokedTokenHashes.add(tokenHashKey);
          if (s.tokenHash) store.revokedTokenHashes.add(s.tokenHash);
          revokedCount += 1;
          sessionsToSync.push(s);
        }
      }
      try {
        await assertRequiredAdminFirestoreWrite(`admin/reset-authenticator ${target.userId}`, () =>
          Promise.all([
            syncUserRecordToFirebase(target, { allowTotpReset: true }),
            ...sessionsToSync.map((s) => syncSessionRecordToFirebase(s)),
          ])
        );
      } catch (err) {
        Object.assign(target, prevTargetSnap);
        store.revokedTokenHashes.clear();
        prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
        store.sessions.clear();
        prevSessionsSnap.forEach((s, k) => store.sessions.set(k, s));
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist authenticator reset to Cloud Firestore.',
          status
        );
      }
      persistSecurityState?.();

      store.addSecurityLog({
        actorUserId: actor.userId,
        targetUserId: target.userId,
        eventType: 'AUTHENTICATOR_RESET',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Admin ${actor.userId} emergency-reset Google Authenticator for ${target.userId} (revoked ${revokedCount} active session(s)). User will re-enroll at next Step 4 login.`,
      });

      return apiSuccess(
        res,
        { reset: true, userId: target.userId, sessionsRevoked: revokedCount },
        `Authenticator reset for ${target.userId}. They will be prompted to scan a new QR code on next sign-in.`
      );
    }
  );

  // =========================================================================
  // SESSION LIFECYCLE, RE-AUTHENTICATION & AUTH AUDIT LOGS
  // =========================================================================
  app.post('/api/auth/reauthenticate', rateLimit('auth_sensitive'), requireAuth, async (req: AuthedRequest, res) => {
    try {
      const actor =
        (await refreshUserRecordFromFirebase(store, req.authUser!.userId)) || req.authUser!;
      const currentSession = req.authSession!;
      const { password } = req.body ?? {};
      const cleanPassword = typeof password === 'string' ? password.trim() : '';

      if (!cleanPassword || !verifyPassword(cleanPassword, actor.passwordHash)) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'REAUTH_FAILED',
          result: 'FAILURE',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Sensitive-operation re-authentication failed for ${actor.userId}.`,
        });
        return apiError(res, 'Re-authentication failed: invalid password.', 401);
      }

    const prevRevoked = new Set(store.revokedTokenHashes);
    const prevSessionsSnap = new Map(
      Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
    );

    const nowMs = Date.now();
    const remainingTtlMs = Math.max(1000, currentSession.maxAllowedExpiresAt - nowMs);
    const rotatedSessionId = generateToken(12);
    const reauthenticatedUntil = nowMs + 10 * 60_000;
    const rotatedRawToken = sealChallengeToken('sess1' as never, {
      r: generateToken(6),
      sid: rotatedSessionId,
      u: actor.userId,
      role: actor.role,
      rm: Boolean(currentSession.rememberMe),
      di: currentSession.deviceId,
      ca: currentSession.createdAt,
      ea: currentSession.expiresAt,
      mea: currentSession.maxAllowedExpiresAt,
      ra: reauthenticatedUntil,
      mcp: Boolean(actor.mustChangePassword || actor.passwordMigrationRequired),
      pca: actor.passwordChangedAt,
    }).replace(/^ch3\.|^ch2\.|^ch1\./, 'sess1.');
    const rotatedCsrf = generateToken(24);

    currentSession.status = 'REVOKED';
    store.revokedTokenHashes.add(currentSession.tokenHash);
    store.sessions.delete(currentSession.tokenHash);

    const rotatedSession: ServerSession = {
      ...currentSession,
      status: 'ACTIVE',
      id: rotatedSessionId,
      tokenHash: sha256(rotatedRawToken),
      rotatedFromSessionId: currentSession.id,
      lastActiveAt: new Date(nowMs).toISOString(),
      reauthenticatedUntil,
    };
    store.sessions.set(rotatedSession.tokenHash, rotatedSession);

    try {
      await assertRequiredAdminFirestoreWrite(`reauthenticate ${rotatedSession.id}`, () =>
        Promise.all([
          syncSessionRecordToFirebase(currentSession),
          syncSessionRecordToFirebase(rotatedSession),
        ])
      );
      recordDirectWriteInActiveContext('auth_sessions', currentSession.tokenHash);
      recordDirectWriteInActiveContext('auth_sessions', rotatedSession.tokenHash);
    } catch (err) {
      store.revokedTokenHashes.clear();
      prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
      store.sessions.clear();
      prevSessionsSnap.forEach((s, k) => store.sessions.set(k, s));
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist rotated session to Cloud Firestore.',
        status
      );
    }

    persistSecurityState?.();
    setSessionCookies(res, rotatedRawToken, rotatedCsrf, remainingTtlMs);

    store.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'REAUTH_SUCCESS',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Re-authenticated ${actor.userId} and rotated session token (${currentSession.id} -> ${rotatedSession.id}).`,
    });

    return apiSuccess(
      res,
      {
        reauthenticated: true,
        reauthenticatedUntil: new Date(rotatedSession.reauthenticatedUntil!).toISOString(),
        csrfToken: rotatedCsrf,
        accessToken: rotatedRawToken,
        session: {
          id: rotatedSession.id,
          createdAt: rotatedSession.createdAt,
          expiresAt: new Date(rotatedSession.expiresAt).toISOString(),
          maxAllowedExpiresAt: new Date(rotatedSession.maxAllowedExpiresAt).toISOString(),
          rememberMe: rotatedSession.rememberMe,
        },
      },
      'Re-authentication confirmed and session token rotated.'
    );
    } catch (err) {
      return respondWithAuthServerError(req, res, 'auth-reauthenticate', 'Failed to re-authenticate session', err);
    }
  });

  app.post('/api/auth/logout', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.authSession!;
    const user = req.authUser!;
    const prevStatus = session.status;
    const prevRevoked = new Set(store.revokedTokenHashes);
    const prevCooldown = store.otpStep1Cooldowns.get(user.userId);

    session.status = 'REVOKED';
    for (const [tokenHashKey, s] of store.sessions.entries()) {
      if (s.id === session.id) {
        store.revokedTokenHashes.add(tokenHashKey);
      }
    }
    if (session.tokenHash) {
      store.revokedTokenHashes.add(session.tokenHash);
    }
    try {
      await assertRequiredAdminFirestoreWrite(`auth_sessions/${session.id} logout`, () =>
        syncSessionRecordToFirebase(session)
      );
      recordDirectWriteInActiveContext('auth_sessions', session.tokenHash);
    } catch (err) {
      session.status = prevStatus;
      store.revokedTokenHashes.clear();
      prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
      if (prevCooldown !== undefined) store.otpStep1Cooldowns.set(user.userId, prevCooldown);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist session logout to Cloud Firestore.',
        status
      );
    }
    clearSessionCookies(res);

    store.otpStep1Cooldowns.delete(user.userId);
    store.addSecurityLog({
      actorUserId: user.userId,
      eventType: 'LOGOUT',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `User ${user.userId} logged out and invalidated session ${session.id}.`,
    });
    persistSecurityState?.();

    return apiSuccess(res, { loggedOut: true }, 'Session invalidated.');
  });

  // Non-failing bootstrap probe for initial SPA hydration (never emits 401 on unauthenticated boot)
  app.get('/api/auth/session-status', async (req, res) => {
    try {
      const probeCookies = parseCookies(req.headers.cookie);
      const hasBearerHeader =
        typeof req.headers.authorization === 'string' &&
        req.headers.authorization.startsWith('Bearer ') &&
        req.headers.authorization.slice(7).trim().length > 0;
      const hasSessionCookieToken = Boolean(probeCookies['mun_session']?.trim());
      if (hasBearerHeader || hasSessionCookieToken) {
        await assertAuthoritativeAuthPersistenceAsync('session-status probe');
      }

      const runtimeMeta = getRuntimeMeta?.();
      const unauthenticatedPayload = (
        reason: 'UNAUTHENTICATED' | 'EXPIRED' | 'REVOKED_SESSION' | 'REVOKED_DEVICE' | 'PASSWORD_CHANGED' = 'UNAUTHENTICATED'
      ) => ({
        authenticated: false,
        reason,
        user: null,
        permissions: {},
        csrfToken: null,
        accessToken: null,
        device: null,
        session: null,
        ...(runtimeMeta
          ? {
              runtimeBootId: runtimeMeta.bootId,
              runtimeRevision: runtimeMeta.revision,
              runtimeCold: runtimeMeta.cold,
              runtimePurgedAt: runtimeMeta.purgedAt,
            }
          : {}),
      });

      const resolved = resolveSessionFromRequest(req);
      if (!verifyDeviceBindingToken(probeCookies[DEVICE_BINDING_COOKIE])) {
        const boundId =
          resolved.ok && resolved.session.deviceId
            ? resolved.session.deviceId
            : generateRandomDeviceId();
        appendDeviceBindingCookie(req, res, boundId);
      }
      if (!resolved.ok) {
        if (resolved.hasCookieToken) {
          clearSessionCookies(res);
        }
        const msgLower = (resolved.message || '').toLowerCase();
        const reason = msgLower.includes('device')
          ? 'REVOKED_DEVICE'
          : msgLower.includes('expired')
            ? 'EXPIRED'
            : msgLower.includes('revoked')
              ? 'REVOKED_SESSION'
              : 'UNAUTHENTICATED';
        return apiSuccess(res, unauthenticatedPayload(reason), 'No active session.');
      }

      const { user, session, rawToken, cookies } = resolved;

      // Local device revocation enforcement even when remote Firestore check is unavailable (SL-21)
      const localDeviceRec = session.deviceId
        ? phase08Store.registeredDevices.get(`${user.userId}:${session.deviceId}`)
        : undefined;
      if (
        localDeviceRec &&
        (localDeviceRec.verificationStatus === 'REVOKED' ||
          localDeviceRec.verificationStatus === 'SUSPICIOUS')
      ) {
        session.status = 'REVOKED';
        store.revokedTokenHashes.add(session.tokenHash);
        store.revokedTokenHashes.add(sha256(rawToken));
        if (resolved.source === 'cookie' || cookies['mun_session']) {
          clearSessionCookies(res);
        }
        return apiSuccess(
          res,
          unauthenticatedPayload('REVOKED_DEVICE'),
          `Device ${localDeviceRec.deviceId} is ${localDeviceRec.verificationStatus}. Sign in again after Master Admin restores device access.`
        );
      }

      try {
        const remote =
          verifyRemoteSess === verifyActiveSessionInFirebase
            ? await verifyActiveSessionInFirebase(session.tokenHash, user.userId, session.deviceId)
            : await verifyRemoteSess(session.tokenHash, user.userId);
        if (remote.checked) {
          let invalidated = !remote.valid;
          let invalidReason = remote.reason || 'Session has been invalidated.';
          let reasonCode: 'REVOKED_SESSION' | 'REVOKED_DEVICE' | 'PASSWORD_CHANGED' | 'EXPIRED' =
            invalidReason.toLowerCase().includes('device')
              ? 'REVOKED_DEVICE'
              : invalidReason.toLowerCase().includes('expired')
                ? 'EXPIRED'
                : 'REVOKED_SESSION';
          if (!invalidated && remote.remotePasswordChangedAt) {
            const remotePwdMs = Date.parse(remote.remotePasswordChangedAt);
            const sessCreatedMs = Date.parse(session.createdAt || '');
            if (Number.isFinite(remotePwdMs) && Number.isFinite(sessCreatedMs) && remotePwdMs > sessCreatedMs + 1000) {
              invalidated = true;
              invalidReason = 'Session invalidated after password change.';
              reasonCode = 'PASSWORD_CHANGED';
            }
          }
          if (invalidated) {
            session.status = 'REVOKED';
            store.revokedTokenHashes.add(session.tokenHash);
            store.revokedTokenHashes.add(sha256(rawToken));
            if (resolved.source === 'cookie' || cookies['mun_session']) {
              clearSessionCookies(res);
            }
            return apiSuccess(res, unauthenticatedPayload(reasonCode), invalidReason);
          }
          if (remote.remoteRole && !store.isProtectedCoreUser(user)) {
            user.role = remote.remoteRole;
            session.role = remote.remoteRole;
          }
          if (Array.isArray(remote.remotePasswordHistory) && remote.remotePasswordHistory.length > 0) {
            mergeUserHistoryLocal(user, remote.remotePasswordHistory);
          }
          const remotePwdMs = remote.remotePasswordChangedAt
            ? Date.parse(remote.remotePasswordChangedAt)
            : NaN;
          const localPwdMs = Date.parse(user.passwordChangedAt || '1970-01-01T00:00:00.000Z');
          const remoteUpdMs = remote.remoteUpdatedAt ? Date.parse(remote.remoteUpdatedAt) : NaN;
          const localUpdMs = Date.parse(user.updatedAt || '1970-01-01T00:00:00.000Z');
          const shouldSyncRemoteFlags =
            (Number.isFinite(remotePwdMs) && (!Number.isFinite(localPwdMs) || remotePwdMs > localPwdMs)) ||
            (Number.isFinite(remotePwdMs) &&
              remotePwdMs === localPwdMs &&
              ((remote.remotePasswordHash && remote.remotePasswordHash !== user.passwordHash) ||
                (remote.remotePasswordChanged === true && user.passwordChanged !== true) ||
                (remote.remoteMustChangePassword === false &&
                  Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin)))) ||
            (!Number.isFinite(remotePwdMs) &&
              Number.isFinite(remoteUpdMs) &&
              (!Number.isFinite(localUpdMs) || remoteUpdMs > localUpdMs) &&
              remote.remoteMustChangePassword === false);
          if (shouldSyncRemoteFlags) {
            if (remote.remotePasswordHash) user.passwordHash = remote.remotePasswordHash;
            if (remote.remotePasswordAlgo) user.passwordAlgo = remote.remotePasswordAlgo;
            if (remote.remotePasswordChangedAt) user.passwordChangedAt = remote.remotePasswordChangedAt;
            if (remote.remoteUpdatedAt) user.updatedAt = remote.remoteUpdatedAt;
            const explicitClear =
              remote.remoteMustChangePassword === false &&
              remote.remotePasswordMigrationRequired !== true &&
              (remote.remotePasswordChanged === true || remote.remoteIsFirstLogin !== true);
            if (explicitClear) {
              user.mustChangePassword = false;
              user.passwordMigrationRequired = false;
              user.isFirstLogin = false;
              user.passwordChanged = true;
            } else {
              if (typeof remote.remoteMustChangePassword === 'boolean') {
                user.mustChangePassword = remote.remoteMustChangePassword;
              }
              if (typeof remote.remotePasswordMigrationRequired === 'boolean') {
                user.passwordMigrationRequired = remote.remotePasswordMigrationRequired;
              }
              if (typeof remote.remoteIsFirstLogin === 'boolean') {
                user.isFirstLogin = remote.remoteIsFirstLogin;
              }
              if (typeof remote.remotePasswordChanged === 'boolean') {
                user.passwordChanged = remote.remotePasswordChanged;
              }
            }
          }
        }
      } catch (remoteErr) {
        logSafeFirestoreSyncError('session-status remote verification', remoteErr);
        return apiError(res, 'Unable to verify active session state with Firestore.', 503);
      }

      session.lastActiveAt = new Date().toISOString();
      let csrfToken = cookies['mun_csrf'] ? decodeURIComponent(cookies['mun_csrf']) : null;
      if (resolved.source === 'cookie' && !csrfToken) {
        csrfToken = generateToken(24);
        const remainingMs = Math.max(60_000, session.expiresAt - Date.now());
        setSessionCookies(res, rawToken, csrfToken, remainingMs);
      }

      return apiSuccess(res, {
        authenticated: true,
        user: store?.sanitizePublicUser ? store.sanitizePublicUser(user, true) : user,
        permissions: store?.getEffectivePermissions ? store.getEffectivePermissions(user) : {},
        passwordExpired: phase08Store?.isPasswordExpired ? phase08Store.isPasswordExpired(user) : false,
        csrfToken,
        // Never leak HttpOnly session token into JSON body on session-status probes (SL-27)
        accessToken: null,
        device: session.deviceId
          ? {
              deviceId: session.deviceId,
              verificationStatus: localDeviceRec ? localDeviceRec.verificationStatus : 'TRUSTED',
            }
          : null,
        ...(runtimeMeta
          ? {
              runtimeBootId: runtimeMeta.bootId,
              runtimeRevision: runtimeMeta.revision,
              runtimeCold: runtimeMeta.cold,
              runtimePurgedAt: runtimeMeta.purgedAt,
            }
          : {}),
        session: {
          id: session.id,
          expiresAt: new Date(session.expiresAt).toISOString(),
          maxAllowedExpiresAt: new Date(session.maxAllowedExpiresAt).toISOString(),
          rememberMe: session.rememberMe,
          rememberMeMaxMinutes: 240,
          reauthenticated: Boolean(
            session.reauthenticatedUntil && session.reauthenticatedUntil > Date.now()
          ),
        },
      });
    } catch (err) {
      return respondWithAuthServerError(req, res, 'session-status', 'Failed to retrieve session status', err);
    }
  });

  // Silent session refresh endpoint bounded strictly by session.maxAllowedExpiresAt
  app.post('/api/auth/refresh', rateLimit('auth_refresh'), async (req, res) => {
    try {
      await assertAuthoritativeAuthPersistenceAsync('session refresh');
      const resolved = resolveSessionFromRequest(req);
      if (!resolved.ok) {
        if (resolved.hasCookieToken) {
          clearSessionCookies(res);
        }
        return apiError(res, resolved.message, resolved.status);
      }

      const { user, session, rawToken, source, cookies } = resolved;
      if (source === 'cookie') {
        const originErr = validateMutationOrigin?.(req);
        if (originErr) {
          return apiError(res, originErr, 403);
        }
        const csrfCookie = cookies['mun_csrf'];
        const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
        const csrfCookieBuf = Buffer.from(csrfCookie || '', 'utf8');
        const csrfHeaderBuf = Buffer.from(csrfHeader, 'utf8');
        const csrfValid =
          csrfCookieBuf.length > 0 &&
          csrfCookieBuf.length === csrfHeaderBuf.length &&
          crypto.timingSafeEqual(csrfCookieBuf, csrfHeaderBuf);
        if (!csrfValid) {
          return apiError(res, 'Invalid or missing CSRF token for session refresh.', 403);
        }
      }

      try {
        const remote =
          verifyRemoteSess === verifyActiveSessionInFirebase
            ? await verifyActiveSessionInFirebase(session.tokenHash, user.userId, session.deviceId)
            : await verifyRemoteSess(session.tokenHash, user.userId);
        if (remote.checked) {
          let invalidated = !remote.valid;
          let invalidReason = remote.reason || 'Session has been invalidated.';
          if (!invalidated && remote.remotePasswordChangedAt) {
            const remotePwdMs = Date.parse(remote.remotePasswordChangedAt);
            const sessCreatedMs = Date.parse(session.createdAt || '');
            if (Number.isFinite(remotePwdMs) && Number.isFinite(sessCreatedMs) && remotePwdMs > sessCreatedMs + 1000) {
              invalidated = true;
              invalidReason = 'Session invalidated after password change.';
            }
          }
          if (invalidated) {
            session.status = 'REVOKED';
            store.revokedTokenHashes.add(session.tokenHash);
            store.revokedTokenHashes.add(sha256(rawToken));
            clearSessionCookies(res);
            return apiError(res, invalidReason, 401);
          }
          if (remote.remoteRole && !store.isProtectedCoreUser(user)) {
            user.role = remote.remoteRole;
            session.role = remote.remoteRole;
          }
          if (Array.isArray(remote.remotePasswordHistory) && remote.remotePasswordHistory.length > 0) {
            mergeUserHistoryLocal(user, remote.remotePasswordHistory);
          }
          const remotePwdMs = remote.remotePasswordChangedAt
            ? Date.parse(remote.remotePasswordChangedAt)
            : NaN;
          const localPwdMs = Date.parse(user.passwordChangedAt || '1970-01-01T00:00:00.000Z');
          const remoteUpdMs = remote.remoteUpdatedAt ? Date.parse(remote.remoteUpdatedAt) : NaN;
          const localUpdMs = Date.parse(user.updatedAt || '1970-01-01T00:00:00.000Z');
          const shouldSyncRemoteFlags =
            (Number.isFinite(remotePwdMs) && (!Number.isFinite(localPwdMs) || remotePwdMs > localPwdMs)) ||
            (Number.isFinite(remotePwdMs) &&
              remotePwdMs === localPwdMs &&
              ((remote.remotePasswordHash && remote.remotePasswordHash !== user.passwordHash) ||
                (remote.remotePasswordChanged === true && user.passwordChanged !== true) ||
                (remote.remoteMustChangePassword === false &&
                  Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin)))) ||
            (!Number.isFinite(remotePwdMs) &&
              Number.isFinite(remoteUpdMs) &&
              (!Number.isFinite(localUpdMs) || remoteUpdMs > localUpdMs) &&
              remote.remoteMustChangePassword === false);
          if (shouldSyncRemoteFlags) {
            if (remote.remotePasswordHash) user.passwordHash = remote.remotePasswordHash;
            if (remote.remotePasswordAlgo) user.passwordAlgo = remote.remotePasswordAlgo;
            if (remote.remotePasswordChangedAt) user.passwordChangedAt = remote.remotePasswordChangedAt;
            if (remote.remoteUpdatedAt) user.updatedAt = remote.remoteUpdatedAt;
            const explicitClear =
              remote.remoteMustChangePassword === false &&
              remote.remotePasswordMigrationRequired !== true &&
              (remote.remotePasswordChanged === true || remote.remoteIsFirstLogin !== true);
            if (explicitClear) {
              user.mustChangePassword = false;
              user.passwordMigrationRequired = false;
              user.isFirstLogin = false;
              user.passwordChanged = true;
            } else {
              if (typeof remote.remoteMustChangePassword === 'boolean') {
                user.mustChangePassword = remote.remoteMustChangePassword;
              }
              if (typeof remote.remotePasswordMigrationRequired === 'boolean') {
                user.passwordMigrationRequired = remote.remotePasswordMigrationRequired;
              }
              if (typeof remote.remoteIsFirstLogin === 'boolean') {
                user.isFirstLogin = remote.remoteIsFirstLogin;
              }
              if (typeof remote.remotePasswordChanged === 'boolean') {
                user.passwordChanged = remote.remotePasswordChanged;
              }
            }
          }
        }
      } catch (err) {
        logSafeFirestoreSyncError('auth refresh remote check', err);
        return apiError(res, 'Unable to verify active session state with Firestore.', 503);
      }

      if (session.deviceId) {
        const devRec = phase08Store.registeredDevices.get(`${user.userId}:${session.deviceId}`);
        if (
          devRec &&
          (devRec.verificationStatus === 'REVOKED' ||
            devRec.verificationStatus === 'SUSPICIOUS')
        ) {
          session.status = 'REVOKED';
          store.revokedTokenHashes.add(session.tokenHash);
          store.revokedTokenHashes.add(sha256(rawToken));
          clearSessionCookies(res);
          return apiError(
            res,
            `Device ${devRec.deviceId} is ${devRec.verificationStatus}; session terminated.`,
            401
          );
        }
      }

      const nowMs = Date.now();
      const ttl = session.rememberMe
        ? Math.min(store.rememberMeTtlMs, MAX_REMEMBER_ME_MS)
        : store.sessionTtlMs;
      const nextExpiresAt = Math.min(nowMs + ttl, session.maxAllowedExpiresAt);
      if (nextExpiresAt <= nowMs) {
        session.status = 'EXPIRED';
        clearSessionCookies(res);
        return apiError(res, 'Maximum session lifetime reached. Please sign in again.', 401);
      }

      const prevLastActiveAt = session.lastActiveAt;
      const prevExpiresAt = session.expiresAt;
      session.lastActiveAt = new Date(nowMs).toISOString();
      session.expiresAt = nextExpiresAt;
      try {
        await assertRequiredAdminFirestoreWrite(`auth_sessions/${session.id} refresh`, () =>
          syncSessionRecordToFirebase(session)
        );
        recordDirectWriteInActiveContext('auth_sessions', session.tokenHash);
      } catch (err) {
        session.lastActiveAt = prevLastActiveAt;
        session.expiresAt = prevExpiresAt;
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error
            ? err.message
            : 'Unable to persist refreshed session expiry to Cloud Firestore.',
          status
        );
      }
      const remainingMs = Math.max(1000, nextExpiresAt - nowMs);
      const nextCsrf =
        (cookies['mun_csrf'] ? decodeURIComponent(cookies['mun_csrf']) : '') || generateToken(24);
      setSessionCookies(res, rawToken, nextCsrf, remainingMs);
      if (session.deviceId) {
        appendDeviceBindingCookie(req, res, session.deviceId);
      }
      persistSecurityState?.();

      return apiSuccess(
        res,
        {
          refreshed: true,
          user: store.sanitizePublicUser(user, true),
          permissions: store.getEffectivePermissions(user),
          csrfToken: nextCsrf,
          session: {
            id: session.id,
            expiresAt: new Date(session.expiresAt).toISOString(),
            maxAllowedExpiresAt: new Date(session.maxAllowedExpiresAt).toISOString(),
            rememberMe: session.rememberMe,
            rememberMeMaxMinutes: 240,
            reauthenticated: Boolean(
              session.reauthenticatedUntil && session.reauthenticatedUntil > nowMs
            ),
          },
        },
        'Session refreshed.'
      );
    } catch (err) {
      return respondWithAuthServerError(req, res, 'auth-refresh', 'Failed to refresh session', err);
    }
  });

  // Legacy Firebase Email/Password session bridge disabled (410 Gone)
  app.post('/api/auth/firebase-session', rateLimit('auth_firebase_session'), (_req, res) => {
    return apiError(
      res,
      'Firebase email/password session bridge is disabled. Use sequential 4-layer authentication (/api/auth/login-credentials -> /verify-captcha -> /verify-sms-otp -> /verify-totp).',
      410
    );
  });

  // Legacy client-relayed SMS OTP endpoint disabled (410 Gone)
  app.post('/api/sms/send-login-otp', rateLimit('auth_otp_send'), (_req, res) => {
    return apiError(
      res,
      'Client-relayed SMS OTP is disabled; OTP is generated and dispatched server-side after CAPTCHA verification (/api/auth/verify-captcha).',
      410
    );
  });

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const session = req.authSession!;
    const cookieHeader = req.headers.cookie || '';
    const csrfMatch = cookieHeader.match(/(?:^|;\s*)mun_csrf=([^;]+)/);
    const csrfToken = csrfMatch ? decodeURIComponent(csrfMatch[1]) : null;
    return apiSuccess(res, {
      user: store.sanitizePublicUser(user, true),
      permissions: store.getEffectivePermissions(user),
      passwordExpired: phase08Store.isPasswordExpired(user),
      csrfToken,
      session: {
        id: session.id,
        expiresAt: new Date(session.expiresAt).toISOString(),
        maxAllowedExpiresAt: new Date(session.maxAllowedExpiresAt).toISOString(),
        rememberMe: session.rememberMe,
        rememberMeMaxMinutes: 240,
        reauthenticated: Boolean(
          session.reauthenticatedUntil && session.reauthenticatedUntil > Date.now()
        ),
      },
    });
  });

  app.get('/api/auth/sessions', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const currentSessionId = req.authSession!.id;
    const canViewAllSessions =
      store.isMasterAdminUser(actor) || store.hasPermission(actor, 'security_logs', 'MANAGE');
    const list = Array.from(store.sessions.values())
      .filter((s) => (canViewAllSessions ? true : s.userId === actor.userId))
      .map((s) => ({
        id: s.id,
        userId: s.userId,
        role: s.role,
        ipAddress: s.ipAddress,
        deviceInfo: s.deviceInfo,
        rememberMe: s.rememberMe,
        status: s.expiresAt <= Date.now() && s.status === 'ACTIVE' ? 'EXPIRED' : s.status,
        createdAt: s.createdAt,
        expiresAt: new Date(s.expiresAt).toISOString(),
        isCurrent: s.id === currentSessionId,
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return apiSuccess(res, list);
  });

  app.post(
    '/api/auth/sessions/:id/revoke',
    rateLimit('auth_session_revoke'),
    requireAuth,
    async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const targetSession = Array.from(store.sessions.values()).find(
      (s) => s.id === req.params.id
    );
    if (!targetSession) return apiError(res, 'Session not found.', 404);
    const canRevokeAnySession =
      store.isMasterAdminUser(actor) || store.hasPermission(actor, 'security_logs', 'MANAGE');
    if (!canRevokeAnySession && targetSession.userId !== actor.userId) {
      return apiError(res, 'Forbidden: cannot revoke another user session.', 403);
    }

    const prevStatus = targetSession.status;
    const prevRevoked = new Set(store.revokedTokenHashes);
    targetSession.status = 'REVOKED';
    store.revokedTokenHashes.add(targetSession.tokenHash);
    try {
      await assertRequiredAdminFirestoreWrite(`auth_sessions/${targetSession.id} revoke`, () =>
        syncSessionRecordToFirebase(targetSession)
      );
      recordDirectWriteInActiveContext('auth_sessions', targetSession.tokenHash);
    } catch (err) {
      targetSession.status = prevStatus;
      store.revokedTokenHashes.clear();
      prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist session revocation to Cloud Firestore.',
        status
      );
    }
    persistSecurityState?.();
    if (targetSession.id === req.authSession!.id) {
      clearSessionCookies(res);
    }

    store.addSecurityLog({
      actorUserId: actor.userId,
      targetUserId: targetSession.userId,
      eventType: 'SESSION_REVOKED',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Revoked session ${targetSession.id} for ${targetSession.userId}.`,
    });

    return apiSuccess(res, { revoked: true, id: targetSession.id }, 'Session revoked.');
  });

  app.get(
    '/api/auth/audit-logs',
    requireAuth,
    requirePermission('security_logs', 'VIEW'),
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const canViewAllLogs =
        store.isMasterAdminUser(actor) ||
        store.hasPermission(actor, 'security_logs', 'MANAGE') ||
        store.hasPermission(actor, 'security_logs', 'EXPORT');
      const logs = canViewAllLogs
        ? store.securityLogs
        : store.securityLogs.filter(
            (l) => l.actorUserId === actor.userId || l.targetUserId === actor.userId
          );
      return apiSuccess(res, logs);
    }
  );
}
