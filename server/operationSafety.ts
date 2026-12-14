import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request } from 'express';
import type { RepoDomain } from './firestoreRepo.js';

export type OperationCommitState =
  | 'CREATED'
  | 'IN_PROGRESS'
  | 'DOMAIN_COMMITTED'
  | 'FULL_SUCCESS'
  | 'FAILED_BEFORE_COMMIT'
  | 'PARTIAL_COMMIT'
  | 'COMMIT_STATUS_UNCERTAIN'
  | 'NEEDS_RECONCILIATION'
  | 'RECOVERY_IN_PROGRESS'
  | 'RECOVERED';

export interface OperationDirectWriteRef {
  collection: string;
  docId: string;
  revision?: number;
  uncertain?: boolean;
  compensated?: boolean;
}

export interface OperationCommitResult {
  operationId: string;
  state: OperationCommitState;
  plannedDomains: RepoDomain[];
  committedDomains: RepoDomain[];
  durablyWrittenDomains: RepoDomain[];
  failedDomain: RepoDomain | null;
  uncertainDomain: RepoDomain | null;
  journalIds: string[];
  directWrites: OperationDirectWriteRef[];
  durableCommit: boolean;
  rolledBack: boolean;
  rollbackComplete: boolean;
  requiresReconciliation: boolean;
  dirtyDomains: RepoDomain[];
  cacheSyncFailed?: boolean;
  notificationFailed?: boolean;
  postCommitFinalizationFailed?: boolean;
  compensatedRollback?: boolean;
  skippedConflictDocs?: string[];
  idempotentReplay?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface OperationExecutionContext {
  operationId: string;
  actorUserId: string;
  method: string;
  normalizedPath: string;
  requestHash: string;
  intentHash?: string;
  scope?: string;
  idempotencyKey?: string;
  idempotencyDocId?: string;
  leaseOwner: string;
  leaseExpiresAt: string;
  fenceToken: number;
  coordinatorPersisted?: boolean;
  coordinatorStatus?: OperationCommitState;
  lastFenceVerifiedAtMs?: number;
  fenceGuard?: {
    operationId: string;
    fenceToken: number;
    leaseOwner: string;
  } | null;
  state: OperationCommitState;
  plannedDomains: RepoDomain[];
  committedDomains: RepoDomain[];
  durablyWrittenDomains: RepoDomain[];
  failedDomain: RepoDomain | null;
  uncertainDomain: RepoDomain | null;
  journalIds: string[];
  directWrites: OperationDirectWriteRef[];
  uncertainDirectWrite: boolean;
  durableCommit: boolean;
  rolledBack: boolean;
  rollbackComplete: boolean;
  requiresReconciliation: boolean;
  dirtyDomains: RepoDomain[];
  cacheSyncFailed: boolean;
  notificationFailed: boolean;
  postCommitFinalizationFailed: boolean;
  compensatedRollback: boolean;
  skippedConflictDocs: string[];
  idempotentReplay: boolean;
  responseCachedStatus?: number;
  responseCachedBody?: unknown;
  errorCode?: string;
  errorMessage?: string;
}

export const operationContextStorage = new AsyncLocalStorage<OperationExecutionContext>();

export const CROSS_DOMAIN_OPS_COLLECTION = 'crossDomainOperations';
export const CROSS_DOMAIN_INTENTS_COLLECTION = 'crossDomainOperationIntents';
export const FINANCIAL_UNIQUE_REFS_COLLECTION = 'financialUniqueRefs';
export const OPERATION_LEASE_TTL_MS = 120_000;
export const COMPLETED_IDEMPOTENCY_TTL_MS = 7 * 86_400_000;
export const FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS = 24 * 3_600_000;

export function generateOperationId(): string {
  return `OP-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

export function normalizeApiRequestPath(reqPath: string, originalUrl?: string): string {
  const raw = String(originalUrl || reqPath || '').trim();
  const [pathnameRaw, queryRaw] = raw.split('?');
  const cleanedPath = pathnameRaw.replace(/\/+$/, '') || '/';
  if (!queryRaw) return cleanedPath;
  const params = new URLSearchParams(queryRaw);
  const sortedEntries = Array.from(params.entries())
    .filter(([k]) => !['_t', 'ts', 'timestamp', 'cacheBust'].includes(k))
    .sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)
    );
  if (sortedEntries.length === 0) return cleanedPath;
  const normalizedQuery = sortedEntries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${cleanedPath}?${normalizedQuery}`;
}

export function canonicalizeJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeJsonValue(item, seen));
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v !== undefined) {
        out[key] = canonicalizeJsonValue(v, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function computeCanonicalRequestHash(params: {
  method: string;
  path: string;
  originalUrl?: string;
  body: unknown;
  actorScope: string;
}): string {
  const method = String(params.method || 'POST').trim().toUpperCase();
  const normalizedPath = normalizeApiRequestPath(params.path, params.originalUrl);
  const actorScope = String(params.actorScope || 'ANONYMOUS').trim() || 'ANONYMOUS';
  const canonicalBody = canonicalizeJsonValue(
    params.body === undefined ? null : params.body
  );
  const canonicalEnvelope = JSON.stringify({
    v: 1,
    method,
    path: normalizedPath,
    actorScope,
    body: canonicalBody,
  });
  return crypto.createHash('sha256').update(canonicalEnvelope, 'utf8').digest('hex');
}

export function computeRequestHashFromExpressReq(req: Request, actorScope: string): string {
  return computeCanonicalRequestHash({
    method: req.method || 'POST',
    path: req.path || '/',
    originalUrl: req.originalUrl,
    body: req.body ?? null,
    actorScope,
  });
}

const SENSITIVE_INTENT_KEY_PATTERN =
  /^(password|passwordHash|newPassword|currentPassword|confirmPassword|passwordConfirm|totpSecret|totp|totpCode|otp|otpCode|recoveryCodes|recoveryCode|aadhaar|aadhar|aadhaarNumber|aadhaarNo|pan|panNumber|panNo|mobile|phone|whatsapp|secret|apiKey|token|authCode|refreshToken|idToken|sessionToken|csrf|cookie|authorization|rawBody|pin|mpin|cvv|cardNumber|bankAccountNumber)$/i;

function redactInlineSensitiveString(text: string): string {
  return text
    .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, '[REDACTED_PAN]')
    .replace(/(?<![A-Za-z0-9-])\d{4}[\s-]?\d{4}[\s-]?\d{4}(?![A-Za-z0-9-])/g, '[REDACTED_AADHAAR]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\beyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\b/g, '[REDACTED_JWT]');
}

export function redactPiiAndSecretsDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') {
    return redactInlineSensitiveString(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactPiiAndSecretsDeep(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_INTENT_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactPiiAndSecretsDeep(v, depth + 1);
    }
  }
  return out;
}

export function createOperationExecutionContext(params: {
  operationId?: string;
  actorUserId?: string;
  method: string;
  path: string;
  originalUrl?: string;
  plannedDomains: RepoDomain[];
  leaseOwner: string;
  requestHash?: string;
}): OperationExecutionContext {
  const operationId = params.operationId || generateOperationId();
  const actorUserId = params.actorUserId || 'SYSTEM';
  const normalizedPath = normalizeApiRequestPath(params.path, params.originalUrl);
  return {
    operationId,
    actorUserId,
    method: String(params.method || 'POST').toUpperCase(),
    normalizedPath,
    requestHash: params.requestHash || '',
    leaseOwner: params.leaseOwner,
    leaseExpiresAt: new Date(Date.now() + OPERATION_LEASE_TTL_MS).toISOString(),
    fenceToken: 1,
    state: 'CREATED',
    plannedDomains: [...params.plannedDomains],
    committedDomains: [],
    durablyWrittenDomains: [],
    failedDomain: null,
    uncertainDomain: null,
    journalIds: [],
    directWrites: [],
    uncertainDirectWrite: false,
    durableCommit: false,
    rolledBack: false,
    rollbackComplete: false,
    requiresReconciliation: false,
    dirtyDomains: [],
    cacheSyncFailed: false,
    notificationFailed: false,
    postCommitFinalizationFailed: false,
    compensatedRollback: false,
    skippedConflictDocs: [],
    idempotentReplay: false,
  };
}

export function hasContextDurableOrUncertainWrites(
  ctx: OperationExecutionContext | null | undefined
): boolean {
  if (!ctx) return false;
  if (ctx.durableCommit) return true;
  if (ctx.durablyWrittenDomains.length > 0) return true;
  if (ctx.uncertainDomain !== null) return true;
  if (ctx.uncertainDirectWrite) return true;
  if (ctx.skippedConflictDocs.length > 0) return true;
  if (ctx.compensatedRollback && !ctx.rollbackComplete) return true;
  if (ctx.directWrites.some((w) => w.uncertain || !w.compensated)) return true;
  return false;
}

export function markContextDirtyDomains(
  ctx: OperationExecutionContext | null | undefined,
  domains: readonly RepoDomain[]
): void {
  if (!ctx) return;
  const set = new Set<RepoDomain>(ctx.dirtyDomains);
  for (const d of domains) {
    if (d) set.add(d);
  }
  ctx.dirtyDomains = Array.from(set);
}

export function classifyOperationFailureState(
  ctx: OperationExecutionContext,
  opts?: {
    isTimeout?: boolean;
    failedDomain?: RepoDomain | null;
    errorCode?: string;
    errorMessage?: string;
  }
): OperationCommitState {
  if (opts?.errorCode) ctx.errorCode = opts.errorCode;
  if (opts?.errorMessage) ctx.errorMessage = opts.errorMessage;
  if (opts?.failedDomain !== undefined) {
    ctx.failedDomain = opts.failedDomain;
  }

  const uncompensatedDirectWrites = ctx.directWrites.filter((w) => !w.compensated);
  const hasUncertainDirect = ctx.uncertainDirectWrite || ctx.directWrites.some((w) => Boolean(w.uncertain));
  const hasUncertain = Boolean(opts?.isTimeout) || ctx.uncertainDomain !== null || hasUncertainDirect;

  if (hasUncertain) {
    if (opts?.isTimeout && ctx.uncertainDomain === null && opts?.failedDomain) {
      ctx.uncertainDomain = opts.failedDomain;
    }
    ctx.state = 'COMMIT_STATUS_UNCERTAIN';
    ctx.durableCommit = true;
    ctx.rolledBack = false;
    ctx.rollbackComplete = false;
    ctx.requiresReconciliation = true;
    markContextDirtyDomains(ctx, ctx.plannedDomains);
    return ctx.state;
  }

  const hasPreviousDurableDomains = ctx.durablyWrittenDomains.length > 0;
  const currentDomainPartiallyCommittedAndCompensated =
    ctx.compensatedRollback && ctx.skippedConflictDocs.length === 0;
  const hadAnyMultiBatchOrPartialTrace =
    ctx.compensatedRollback || ctx.skippedConflictDocs.length > 0 || ctx.durableCommit;

  if (
    !hasPreviousDurableDomains &&
    uncompensatedDirectWrites.length === 0 &&
    !hadAnyMultiBatchOrPartialTrace
  ) {
    ctx.state = 'FAILED_BEFORE_COMMIT';
    ctx.durableCommit = false;
    ctx.rolledBack = true;
    ctx.rollbackComplete = true;
    ctx.requiresReconciliation = false;
    return ctx.state;
  }

  if (
    !hasPreviousDurableDomains &&
    uncompensatedDirectWrites.length === 0 &&
    currentDomainPartiallyCommittedAndCompensated
  ) {
    // Partial multi-batch write occurred on the single failing domain, and every durable op was verified reversed.
    ctx.state = 'PARTIAL_COMMIT';
    ctx.durableCommit = false;
    ctx.rolledBack = true;
    ctx.rollbackComplete = true;
    ctx.requiresReconciliation = false;
    return ctx.state;
  }

  // At least one durable domain or direct write remains committed (or compensation skipped conflicts).
  ctx.state = 'PARTIAL_COMMIT';
  ctx.durableCommit = true;
  ctx.rolledBack = false;
  ctx.rollbackComplete = false;
  ctx.requiresReconciliation = true;
  markContextDirtyDomains(ctx, ctx.plannedDomains);
  return ctx.state;
}

export function buildOperationCommitResult(
  ctx: OperationExecutionContext
): OperationCommitResult {
  return {
    operationId: ctx.operationId,
    state: ctx.state,
    plannedDomains: [...ctx.plannedDomains],
    committedDomains: [...ctx.committedDomains],
    durablyWrittenDomains: [...ctx.durablyWrittenDomains],
    failedDomain: ctx.failedDomain,
    uncertainDomain: ctx.uncertainDomain,
    journalIds: [...ctx.journalIds],
    directWrites: ctx.directWrites.map((d) => ({ ...d })),
    durableCommit: ctx.durableCommit,
    rolledBack: ctx.rolledBack,
    rollbackComplete: ctx.rollbackComplete,
    requiresReconciliation: ctx.requiresReconciliation,
    dirtyDomains: [...ctx.dirtyDomains],
    ...(ctx.cacheSyncFailed ? { cacheSyncFailed: true } : {}),
    ...(ctx.notificationFailed ? { notificationFailed: true } : {}),
    ...(ctx.postCommitFinalizationFailed ? { postCommitFinalizationFailed: true } : {}),
    ...(ctx.compensatedRollback ? { compensatedRollback: true } : {}),
    ...(ctx.skippedConflictDocs.length > 0
      ? { skippedConflictDocs: [...ctx.skippedConflictDocs] }
      : {}),
    ...(ctx.idempotentReplay ? { idempotentReplay: true } : {}),
    ...(ctx.errorCode ? { errorCode: ctx.errorCode } : {}),
    ...(ctx.errorMessage ? { errorMessage: ctx.errorMessage } : {}),
  };
}
