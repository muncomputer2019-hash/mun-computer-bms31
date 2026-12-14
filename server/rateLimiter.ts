import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Firestore } from 'firebase-admin/firestore';
import { extractClientIp, type ClientIpInfo } from './clientIp.js';
import { redactSensitiveErrorText } from './captchaCrypto.js';
import {
  formatAdminFirestoreError,
  getFirebaseAdminFailureSummary,
  getFirebaseAdminFirestore,
  isFirebaseAdminActive,
  isTestRuntimeWithoutEmulator,
  logSafeFirestoreSyncError,
  preloadFirebaseAdminModules,
} from './firebaseAdminDb.js';
import { isExplicitProductionEnv, isStagingEnv } from './runtimeEnv.js';

export type RateLimitPolicyScope =
  | 'captcha_fetch'
  | 'auth_login'
  | 'auth_refresh'
  | 'auth_login_credentials'
  | 'auth_captcha_verify'
  | 'auth_otp_send'
  | 'auth_otp_verify'
  | 'auth_totp_verify'
  | 'auth_password_reset'
  | 'auth_change_password'
  | 'auth_firebase_session'
  | 'auth_registration'
  | 'auth_sensitive'
  | 'auth_admin_mutation'
  | 'auth_session_revoke'
  | 'phase08_sensitive_otp_send'
  | 'public_appointment_otp'
  | 'public_appointment_otp_verify';

export interface RateLimitPolicyConfig {
  scope: RateLimitPolicyScope;
  maxRequests: number;
  windowMs: number;
  unverifiedFallbackMax?: number;
  message: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  unavailable?: boolean;
  unavailableCode?: string;
  unavailableReason?: string;
  limit: number;
  count: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
  scope: RateLimitPolicyScope;
  ipInfo: ClientIpInfo;
}

export interface RateLimitConsumeParams {
  scope: RateLimitPolicyScope;
  identity: string;
  limit: number;
  windowMs: number;
  nowMs?: number;
}

export interface RateLimitBackendDecision {
  allowed: boolean;
  count: number;
  resetAtMs: number;
}

export interface RateLimitBackend {
  readonly name: string;
  consume(params: RateLimitConsumeParams): Promise<RateLimitBackendDecision>;
}

const RATE_LIMIT_COLLECTION = 'auth_rate_limits';
const FIRESTORE_OP_TIMEOUT_MS = 10000;
const RETENTION_GRACE_MS = 10 * 60_000;
const CLEANUP_INTERVAL_MS = 5 * 60_000;
const CLEANUP_BATCH_LIMIT = 25;
const MAX_IN_MEMORY_BUCKETS = 5000;

export const RATE_LIMIT_UNAVAILABLE_BASE_MESSAGE =
  'Security rate limiting service is temporarily unavailable. Please retry shortly.';

function sanitizeUnavailableDiagnostic(raw?: string): string {
  if (!raw) return '';
  return redactSensitiveErrorText(raw)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\/[^\s]+/g, '[path]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .trim()
    .slice(0, 160);
}

export function formatRateLimitUnavailableMessage(
  decision?: Pick<RateLimitDecision, 'unavailableCode' | 'unavailableReason'> | null
): string {
  const safeReason = sanitizeUnavailableDiagnostic(decision?.unavailableReason);
  if (!safeReason) {
    return RATE_LIMIT_UNAVAILABLE_BASE_MESSAGE;
  }
  const codePrefix =
    decision?.unavailableCode && !safeReason.startsWith(decision.unavailableCode)
      ? `${decision.unavailableCode}: `
      : '';
  return `${RATE_LIMIT_UNAVAILABLE_BASE_MESSAGE} (${codePrefix}${safeReason})`;
}

export function buildRateLimitBucketKey(scope: RateLimitPolicyScope, identity: string): string {
  const digest = crypto.createHash('sha256').update(`${scope}:${identity}`, 'utf8').digest('hex');
  return `rl_${digest.slice(0, 40)}`;
}

export function resolveRateLimitPolicies(
  baseAuthMaxPerMin = 40,
  captchaMaxPerMin?: number
): Record<RateLimitPolicyScope, RateLimitPolicyConfig> {
  const safeBase = Math.max(1, Math.floor(Number(baseAuthMaxPerMin) || 40));
  const scaled = (defaultCap: number) => Math.max(1, Math.min(defaultCap, safeBase));
  const resolvedCaptchaMax =
    typeof captchaMaxPerMin === 'number' && Number.isFinite(captchaMaxPerMin) && captchaMaxPerMin > 0
      ? Math.max(1, Math.floor(captchaMaxPerMin))
      : safeBase !== 40
        ? Math.max(1, safeBase * 2)
        : 60;
  return {
    captcha_fetch: {
      scope: 'captcha_fetch',
      maxRequests: resolvedCaptchaMax,
      unverifiedFallbackMax:
        typeof captchaMaxPerMin === 'number' && Number.isFinite(captchaMaxPerMin) && captchaMaxPerMin > 0
          ? Math.max(1, Math.floor(captchaMaxPerMin))
          : safeBase !== 40
            ? Math.max(1, safeBase)
            : 20,
      windowMs: 60_000,
      message: 'Too many CAPTCHA requests. Please wait a minute and retry.',
    },
    auth_login: {
      scope: 'auth_login',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many authentication requests. Please wait a minute and retry.',
    },
    auth_refresh: {
      scope: 'auth_refresh',
      maxRequests: Math.max(30, safeBase),
      unverifiedFallbackMax: Math.max(15, scaled(20)),
      windowMs: 60_000,
      message: 'Too many session refresh requests. Please wait a minute and retry.',
    },
    auth_login_credentials: {
      scope: 'auth_login_credentials',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many login attempts. Please wait a minute and retry.',
    },
    auth_captcha_verify: {
      scope: 'auth_captcha_verify',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many CAPTCHA verification attempts. Please wait a minute and retry.',
    },
    auth_otp_send: {
      scope: 'auth_otp_send',
      maxRequests: scaled(10),
      unverifiedFallbackMax: scaled(5),
      windowMs: 60_000,
      message: 'Too many OTP dispatch requests. Please wait a minute and retry.',
    },
    auth_otp_verify: {
      scope: 'auth_otp_verify',
      maxRequests: scaled(15),
      unverifiedFallbackMax: scaled(8),
      windowMs: 60_000,
      message: 'Too many OTP verification attempts. Please wait a minute and retry.',
    },
    auth_totp_verify: {
      scope: 'auth_totp_verify',
      maxRequests: scaled(15),
      unverifiedFallbackMax: scaled(8),
      windowMs: 60_000,
      message: 'Too many authenticator verification attempts. Please wait a minute and retry.',
    },
    auth_password_reset: {
      scope: 'auth_password_reset',
      maxRequests: scaled(10),
      unverifiedFallbackMax: scaled(5),
      windowMs: 60_000,
      message: 'Too many password reset requests. Please wait a minute and retry.',
    },
    auth_change_password: {
      scope: 'auth_change_password',
      maxRequests: scaled(10),
      unverifiedFallbackMax: scaled(5),
      windowMs: 60_000,
      message: 'Too many password change attempts. Please wait a minute and retry.',
    },
    auth_firebase_session: {
      scope: 'auth_firebase_session',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many authentication session requests. Please wait a minute and retry.',
    },
    auth_registration: {
      scope: 'auth_registration',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many registration requests. Please wait a minute and retry.',
    },
    auth_sensitive: {
      scope: 'auth_sensitive',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many security verification requests. Please wait a minute and retry.',
    },
    auth_admin_mutation: {
      scope: 'auth_admin_mutation',
      maxRequests: scaled(15),
      unverifiedFallbackMax: scaled(8),
      windowMs: 60_000,
      message: 'Too many administrative security mutation requests. Please wait a minute and retry.',
    },
    auth_session_revoke: {
      scope: 'auth_session_revoke',
      maxRequests: scaled(20),
      unverifiedFallbackMax: scaled(10),
      windowMs: 60_000,
      message: 'Too many session revocation requests. Please wait a minute and retry.',
    },
    phase08_sensitive_otp_send: {
      scope: 'phase08_sensitive_otp_send',
      maxRequests: scaled(10),
      unverifiedFallbackMax: scaled(5),
      windowMs: 60_000,
      message: 'Too many step-up OTP requests. Please wait a minute and retry.',
    },
    public_appointment_otp: {
      scope: 'public_appointment_otp',
      maxRequests: 15,
      unverifiedFallbackMax: 8,
      windowMs: 10 * 60_000,
      message: 'Too many OTP requests from this network. Please wait a few minutes.',
    },
    public_appointment_otp_verify: {
      scope: 'public_appointment_otp_verify',
      maxRequests: 20,
      unverifiedFallbackMax: 8,
      windowMs: 10 * 60_000,
      message: 'Too many OTP verification attempts from this network. Please wait a few minutes.',
    },
  };
}

export class BoundedMemoryRateLimitBackend implements RateLimitBackend {
  public readonly name = 'bounded-memory';
  private readonly buckets: Map<string, { count: number; resetAt: number }>;

  constructor(backingMap?: Map<string, { count: number; resetAt: number }>) {
    this.buckets = backingMap ?? new Map<string, { count: number; resetAt: number }>();
  }

  public pruneExpired(nowMs = Date.now()): void {
    for (const [k, v] of this.buckets.entries()) {
      if (!v || v.resetAt <= nowMs) {
        this.buckets.delete(k);
      }
    }
    while (this.buckets.size >= MAX_IN_MEMORY_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) break;
      this.buckets.delete(oldestKey);
    }
  }

  public async consume(params: RateLimitConsumeParams): Promise<RateLimitBackendDecision> {
    const nowMs = params.nowMs ?? Date.now();
    const bucketKey = buildRateLimitBucketKey(params.scope, params.identity);
    const existing = this.buckets.get(bucketKey);

    if (!existing || existing.resetAt <= nowMs) {
      if (this.buckets.size >= MAX_IN_MEMORY_BUCKETS) {
        this.pruneExpired(nowMs);
      }
      const resetAtMs = nowMs + params.windowMs;
      this.buckets.set(bucketKey, { count: 1, resetAt: resetAtMs });
      return {
        allowed: 1 <= params.limit,
        count: 1,
        resetAtMs,
      };
    }

    existing.count += 1;
    // Refresh insertion order for FIFO/LRU-style eviction of stale hot keys
    this.buckets.delete(bucketKey);
    this.buckets.set(bucketKey, existing);

    return {
      allowed: existing.count <= params.limit,
      count: existing.count,
      resetAtMs: existing.resetAt,
    };
  }
}

interface FirestoreCleanupState {
  lastCleanupAtMs: number | null;
  cleanupInFlight: boolean;
}

export class FirestoreCleanupCoordinator {
  // Keyed by Firestore instance via WeakMap so a runtime's Firestore client shares
  // one interval/concurrency throttle without retaining stale test instances in memory.
  private readonly stateByDb = new WeakMap<object, FirestoreCleanupState>();

  constructor(
    private readonly cleanupIntervalMs: number = CLEANUP_INTERVAL_MS,
    private readonly batchLimit: number = CLEANUP_BATCH_LIMIT
  ) {}

  public maybeCleanupExpired(db: Firestore, nowMs: number): void {
    const dbKey = db as unknown as object;
    let state = this.stateByDb.get(dbKey);
    if (!state) {
      state = { lastCleanupAtMs: null, cleanupInFlight: false };
      this.stateByDb.set(dbKey, state);
    }
    if (
      state.cleanupInFlight ||
      (state.lastCleanupAtMs !== null && nowMs - state.lastCleanupAtMs < this.cleanupIntervalMs)
    ) {
      return;
    }

    state.lastCleanupAtMs = nowMs;
    state.cleanupInFlight = true;
    const activeState = state;
    const safeLimit = Math.max(1, Math.min(CLEANUP_BATCH_LIMIT, Math.floor(this.batchLimit)));

    const cleanupPromise = (async () => {
      try {
        const colRef = db.collection(RATE_LIMIT_COLLECTION) as unknown as {
          where?: (field: string, op: string, val: unknown) => {
            limit?: (n: number) => {
              get?: () => Promise<{ docs?: Array<{ ref: { delete?: () => Promise<unknown> } }> }>;
            };
          };
        };
        if (typeof colRef.where !== 'function') return;
        const query = colRef.where('expiresAtMs', '<=', nowMs);
        if (!query || typeof query.limit !== 'function') return;
        const limited = query.limit(safeLimit);
        if (!limited || typeof limited.get !== 'function') return;
        const snap = await limited.get();
        if (!snap?.docs?.length) return;
        await Promise.allSettled(
          snap.docs
            .slice(0, safeLimit)
            .map((d) => (d.ref && typeof d.ref.delete === 'function' ? d.ref.delete() : Promise.resolve()))
        );
      } catch {
        // Opportunistic cleanup errors never fail or disable the rate limiter
      } finally {
        activeState.cleanupInFlight = false;
      }
    })();
    cleanupPromise.catch(() => {});
  }
}

export interface FirestoreRateLimitBackendOptions {
  opTimeoutMs?: number;
  cleanupCoordinator?: FirestoreCleanupCoordinator;
}

export class FirestoreRateLimitBackend implements RateLimitBackend {
  public readonly name = 'firestore-transactional';
  private readonly opTimeoutMs: number;
  private readonly cleanupCoordinator: FirestoreCleanupCoordinator;

  constructor(
    private readonly getFirestoreFn: () => Promise<Firestore | null>,
    options: FirestoreRateLimitBackendOptions = {}
  ) {
    this.opTimeoutMs =
      typeof options.opTimeoutMs === 'number' && Number.isFinite(options.opTimeoutMs) && options.opTimeoutMs > 0
        ? Math.floor(options.opTimeoutMs)
        : FIRESTORE_OP_TIMEOUT_MS;
    this.cleanupCoordinator = options.cleanupCoordinator ?? getSharedFirestoreCleanupCoordinator();
  }

  public async consume(params: RateLimitConsumeParams): Promise<RateLimitBackendDecision> {
    const nowMs = params.nowMs ?? Date.now();
    const docId = buildRateLimitBucketKey(params.scope, params.identity);
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    // Bound both Firestore client initialization/lookup and transaction execution under one deadline.
    // Note: firebase-admin does not expose an AbortSignal for in-flight RPCs; if the deadline fires
    // first, the late promise is suppressed from causing an unhandledRejection while we fail closed (503).
    const opPromise = (async () => {
      const db = await this.getFirestoreFn();
      if (!db) {
        throw new Error('Shared Firestore rate-limit database is unavailable.');
      }
      if (timedOut) {
        throw new Error(`Firestore rate-limit operation timed out after ${this.opTimeoutMs}ms.`);
      }

      const docRef = db.collection(RATE_LIMIT_COLLECTION).doc(docId);
      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const data = snap.exists
          ? (snap.data() as { count?: unknown; resetAtMs?: unknown } | undefined)
          : undefined;
        const existingResetAt =
          typeof data?.resetAtMs === 'number' && Number.isFinite(data.resetAtMs)
            ? data.resetAtMs
            : 0;
        const isExpired = !snap.exists || existingResetAt <= nowMs;
        const existingCount =
          typeof data?.count === 'number' && Number.isFinite(data.count) && data.count >= 0
            ? data.count
            : 0;

        const nextCount = isExpired ? 1 : existingCount + 1;
        const nextResetAtMs = isExpired ? nowMs + params.windowMs : existingResetAt;
        const nextExpiresAtMs = nextResetAtMs + RETENTION_GRACE_MS;

        tx.set(docRef, {
          scope: params.scope,
          keyHash: docId,
          count: nextCount,
          limit: params.limit,
          windowMs: params.windowMs,
          resetAtMs: nextResetAtMs,
          expiresAtMs: nextExpiresAtMs,
          expiresAt: new Date(nextExpiresAtMs),
          updatedAt: new Date(nowMs).toISOString(),
        });

        return {
          allowed: nextCount <= params.limit,
          count: nextCount,
          resetAtMs: nextResetAtMs,
        };
      });

      return { db, txResult };
    })();

    // Prevent Node UnhandledPromiseRejection if opPromise rejects after timeout wins Promise.race
    opPromise.catch(() => {});

    try {
      const { db, txResult } = await Promise.race([
        opPromise,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Firestore rate-limit operation timed out after ${this.opTimeoutMs}ms.`));
          }, this.opTimeoutMs);
        }),
      ]);

      this.cleanupCoordinator.maybeCleanupExpired(db, nowMs);
      return txResult;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }
}

declare global {
  var __munGlobalMemoryRateLimitBackend: BoundedMemoryRateLimitBackend | undefined;
  var __munRateLimitBackendOverride: RateLimitBackend | undefined;
  var __munFirestoreCleanupCoordinator: FirestoreCleanupCoordinator | undefined;
  var __munSharedFirestoreRateLimitBackend: FirestoreRateLimitBackend | undefined;
}

function getSharedFirestoreCleanupCoordinator(): FirestoreCleanupCoordinator {
  if (!globalThis.__munFirestoreCleanupCoordinator) {
    globalThis.__munFirestoreCleanupCoordinator = new FirestoreCleanupCoordinator();
  }
  return globalThis.__munFirestoreCleanupCoordinator;
}

function getSharedFirestoreRateLimitBackend(): FirestoreRateLimitBackend {
  if (!globalThis.__munSharedFirestoreRateLimitBackend) {
    globalThis.__munSharedFirestoreRateLimitBackend = new FirestoreRateLimitBackend(
      async () => {
        await preloadFirebaseAdminModules();
        return getFirebaseAdminFirestore();
      },
      { cleanupCoordinator: getSharedFirestoreCleanupCoordinator() }
    );
  }
  return globalThis.__munSharedFirestoreRateLimitBackend;
}

function getGlobalFallbackMemoryBackend(): BoundedMemoryRateLimitBackend {
  if (!globalThis.__munGlobalMemoryRateLimitBackend) {
    globalThis.__munGlobalMemoryRateLimitBackend = new BoundedMemoryRateLimitBackend();
  }
  return globalThis.__munGlobalMemoryRateLimitBackend;
}

export function setGlobalRateLimitBackendForTests(backend: RateLimitBackend | undefined): void {
  globalThis.__munRateLimitBackendOverride = backend;
}

export function resetGlobalMemoryRateLimiterForTests(): void {
  globalThis.__munGlobalMemoryRateLimitBackend = new BoundedMemoryRateLimitBackend();
  globalThis.__munFirestoreCleanupCoordinator = undefined;
  globalThis.__munSharedFirestoreRateLimitBackend = undefined;
}

export function resolveActiveRateLimitBackend(
  explicitBackend?: RateLimitBackend,
  localBucketsMap?: Map<string, { count: number; resetAt: number }>
): RateLimitBackend | null {
  if (explicitBackend) return explicitBackend;
  if (globalThis.__munRateLimitBackendOverride) return globalThis.__munRateLimitBackendOverride;

  if (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator()) {
    return getSharedFirestoreRateLimitBackend();
  }

  // In non-test production/staging without Firestore Admin SDK, fail closed (return null -> 503)
  // rather than silently dropping cross-instance rate limiting.
  if ((isExplicitProductionEnv() || isStagingEnv()) && !isTestRuntimeWithoutEmulator()) {
    return null;
  }

  if (localBucketsMap) {
    return new BoundedMemoryRateLimitBackend(localBucketsMap);
  }
  return getGlobalFallbackMemoryBackend();
}

const requestAppliedScopes = new WeakMap<IncomingMessage, Map<string, RateLimitDecision>>();

export async function evaluateRequestRateLimit(params: {
  req: IncomingMessage;
  policy: RateLimitPolicyConfig;
  backend?: RateLimitBackend;
  localBucketsMap?: Map<string, { count: number; resetAt: number }>;
  identitySuffix?: string;
  nowMs?: number;
  dedupeKey?: string;
}): Promise<RateLimitDecision> {
  const { req, policy, backend, localBucketsMap, identitySuffix, nowMs, dedupeKey } = params;
  const scopeKey = dedupeKey || policy.scope;
  const existingForReq = requestAppliedScopes.get(req)?.get(scopeKey);
  if (existingForReq) {
    return existingForReq;
  }

  const ipInfo = extractClientIp(req);
  const limit =
    !ipInfo.verified && typeof policy.unverifiedFallbackMax === 'number'
      ? Math.max(1, Math.min(policy.maxRequests, policy.unverifiedFallbackMax))
      : policy.maxRequests;
  const identity = identitySuffix
    ? `${ipInfo.rateLimitIdentity}:${identitySuffix}`
    : ipInfo.rateLimitIdentity;

  if (!backend && !globalThis.__munRateLimitBackendOverride && !isTestRuntimeWithoutEmulator()) {
    await preloadFirebaseAdminModules();
  }

  const activeBackend = resolveActiveRateLimitBackend(backend, localBucketsMap);
  if (!activeBackend) {
    const adminSummary = getFirebaseAdminFailureSummary();
    const decision: RateLimitDecision = {
      allowed: false,
      unavailable: true,
      unavailableCode: adminSummary.code,
      unavailableReason: adminSummary.hint,
      limit,
      count: limit + 1,
      remaining: 0,
      resetAtMs: (nowMs ?? Date.now()) + 30_000,
      retryAfterSeconds: 30,
      scope: policy.scope,
      ipInfo,
    };
    return decision;
  }

  try {
    const res = await activeBackend.consume({
      scope: policy.scope,
      identity,
      limit,
      windowMs: policy.windowMs,
      nowMs,
    });
    const currentMs = nowMs ?? Date.now();
    const retryAfterSeconds = Math.max(1, Math.ceil((res.resetAtMs - currentMs) / 1000));
    const decision: RateLimitDecision = {
      allowed: res.allowed,
      limit,
      count: res.count,
      remaining: Math.max(0, limit - res.count),
      resetAtMs: res.resetAtMs,
      retryAfterSeconds,
      scope: policy.scope,
      ipInfo,
    };
    let map = requestAppliedScopes.get(req);
    if (!map) {
      map = new Map<string, RateLimitDecision>();
      requestAppliedScopes.set(req, map);
    }
    map.set(scopeKey, decision);
    return decision;
  } catch (err) {
    logSafeFirestoreSyncError(`RateLimiter[${policy.scope}]`, err);
    const formatted = formatAdminFirestoreError(`rate_limit/${policy.scope}`, err);
    const rawMsg = redactSensitiveErrorText(err);
    const isTimeout = /timed out|DEADLINE_EXCEEDED/i.test(rawMsg);
    return {
      allowed: false,
      unavailable: true,
      unavailableCode: isTimeout ? 'FIRESTORE_TIMEOUT' : formatted.code,
      unavailableReason: isTimeout
        ? `Firestore rate-limit transaction timed out (${sanitizeUnavailableDiagnostic(rawMsg)})`
        : sanitizeUnavailableDiagnostic(formatted.message),
      limit,
      count: limit + 1,
      remaining: 0,
      resetAtMs: (nowMs ?? Date.now()) + 30_000,
      retryAfterSeconds: 30,
      scope: policy.scope,
      ipInfo,
    };
  }
}

export function applyRateLimitHeaders(res: ServerResponse, decision: RateLimitDecision): void {
  if (res.headersSent) return;
  res.setHeader('X-RateLimit-Limit', String(decision.limit));
  res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(decision.resetAtMs / 1000)));
  if (!decision.allowed) {
    res.setHeader('Retry-After', String(decision.retryAfterSeconds));
  }
}
