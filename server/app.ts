import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { NextFunction, Request, Response } from 'express';
import {
  decryptSensitiveField,
  encryptSensitiveField,
  generateToken,
  hashPassword,
  maskAadhaar,
  parseCookies,
  redactSensitiveErrorText,
  sanitizeText,
  sha256,
  TOTP_CIPHER_VERSION,
  TOTP_KEY_PRECEDENCE_POLICY,
  validateEncryptionConfiguration,
  verifyPassword,
} from './crypto.js';
import { getClientIp } from './clientIp.js';
import {
  applyRateLimitHeaders,
  evaluateRequestRateLimit,
  formatRateLimitUnavailableMessage,
  resolveRateLimitPolicies,
  type RateLimitBackend,
  type RateLimitPolicyScope,
} from './rateLimiter.js';
import {
  getServerSecret,
  hasConfiguredServerSecret,
  isUsingDevServerSecretFallback,
} from './captchaCrypto.js';
import {
  getRuntimeEnvironment,
  isEphemeralDevAuthAllowed,
} from './runtimeEnv.js';
import {
  ALL_MODULES,
  ALL_PERMISSION_TYPES,
  CSC_OPERATOR_PERMISSION_KEYS,
  MAX_REMEMBER_ME_MS,
  REPORT_PERMISSION_KEYS,
  ROLE_PERMISSION_MATRIX,
  SecurityStore,
} from './securityStore.js';
import {
  buildStandardDefaultPassword,
  isPredictableDefaultPasswordFormat,
  validateStrongPassword,
} from '../shared/passwordPolicy.js';
import { registerAuthRoutes } from './authRoutes.js';
import {
  isFast2SmsConfigured,
  sendFast2SmsTemplateMessage,
} from './fast2smsService.js';
import {
  assertAuthoritativeAuthPersistenceAsync,
  assertRequiredAdminFirestoreWrite,
  checkFirebaseConnectionHealth,
  consumeOtpChallengeInFirebase,
  fetchFirestoreUserDocWithIdToken,
  FirestorePersistenceError,
  getFirebaseAdminFailureSummary,
  getFirebaseAdminFirestore,
  getResolvedFirebaseAdminConfig,
  hydrateAuthStateFromFirebase,
  hydratePhase03IntegrationsFromFirebase,
  inspectOtpChallengeInFirebase,
  isAuthoritativeAuthPersistenceAvailable,
  isAuthoritativeFirestoreRequired,
  isFirebaseAdminActive,
  isTestRuntimeWithoutEmulator,
  logSafeFirestoreSyncError,
  markNotificationReadInFirebase,
  preloadFirebaseAdminModules,
  purgeDemoDataFromFirebaseAdmin,
  refreshUserRecordFromFirebase,
  syncSessionRecordToFirebase,
  syncUserRecordToFirebase,
  type VerifiedFirestoreUserProfile,
  verifyActiveSessionInFirebase,
  verifyFirebaseIdToken,
} from './firebaseAdminDb.js';
import {
  buildOperationCommitResult,
  captureDomainSnapshots,
  classifyOperationFailureState,
  clearLastMultiBatchFailure,
  commitDomainsSequentially,
  commitDomainToFirestore,
  computeRequestHashFromExpressReq,
  createOperationExecutionContext,
  extractIdempotencyKey,
  finalizeCoordinatorWithFenceCheck,
  getCacheConsistencyState,
  getLastMultiBatchFailure,
  hasContextDurableOrUncertainWrites,
  hydrateAllStoresFromFirestore,
  hydrateLazyGroupFromFirestore,
  markContextDirtyDomains,
  markDomainsDirty,
  operationContextStorage,
  persistOperationCoordinatorStart,
  recordDirectWriteInActiveContext,
  rehydrateDirtyDomainsFromFirestore,
  resolveDomainsForApiPath,
  resolveSseTopicsForDomains,
  restoreDomainSnapshots,
  type LazyHydrationGroup,
  type OperationExecutionContext,
  type StoreBundle,
} from './firestoreRepo.js';
import {
  AccountStatus,
  ModuleKey,
  PermissionType,
  ReportPermissionKey,
  RoleName,
  ServerSession,
  ServerUser,
} from './types.js';

import { Phase03Store } from './phase03Store.js';
import { registerPhase03Routes } from './phase03Routes.js';
import { ErpStore } from './erpStore.js';
import { registerErpRoutes } from './erpRoutes.js';
import { registerRewardsRoutes } from './rewardsRoutes.js';
import { registerAppointmentRoutes } from './appointmentRoutes.js';
import { FinanceStore } from './finance/financeStore.js';
import { registerFinanceRoutes } from './finance/financeRoutes.js';
import { ReportStore } from './reports/reportStore.js';
import { ReportDataEngine } from './reports/reportDataEngine.js';
import { ReportSchedulerService } from './reports/reportScheduler.js';
import { registerReportRoutes } from './reports/reportRoutes.js';
import { Phase08Store } from './phase08/phase08Store.js';
import { BackupSchedulerService } from './phase08/backupScheduler.js';
import { registerPhase08Routes } from './phase08/phase08Routes.js';
import { BackupOrchestrator } from './backup/backupOrchestrator.js';
import { registerFirebaseBackupRoutes } from './backup/backupRoutes.js';
import { parsePrivacyDeviceMetadata } from './phase08/phase08Crypto.js';
import { OtpChannel } from './phase08/phase08Types.js';
import { QaStore } from './phase09/qaStore.js';
import { registerQaRoutes } from './phase09/qaRoutes.js';
import { CscStore } from './cscStore.js';
import { registerCscRoutes } from './cscRoutes.js';
import { AnnapurnaStore } from './annapurnaStore.js';
import { registerAnnapurnaRoutes } from './annapurnaRoutes.js';
import {
  getUnifiedCatalogSnapshot,
  getUnifiedCatalogStats,
  getUnifiedDashboardOrderStats,
  reconcileUnifiedCatalog,
} from './unifiedCatalogSync.js';
import {
  applyRuntimeSnapshotToStores,
  exportRuntimeStoresSnapshot,
  hydratePasswordHistoryIntoPhase08Store,
  hydratePhase03IntegrationsFromDisk,
  hydrateSecurityStoreFromDisk,
  isDiskPersistenceEnabled,
  type PersistedRuntimeState,
  readRuntimeSnapshotFromDisk,
  sanitizeRuntimeStateForBrowser,
  saveRuntimeStoresToDisk,
  saveSecurityStoreToDisk,
} from './persistence.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
  authSession?: ServerSession;
}

export interface CreateAppOptions {
  enableRateLimit?: boolean;
  maxAuthRequestsPerMinute?: number;
  maxCaptchaRequestsPerMinute?: number;
  rateLimitBackend?: RateLimitBackend;
  phase03Store?: Phase03Store;
  erpStore?: ErpStore;
  financeStore?: FinanceStore;
  reportStore?: ReportStore;
  phase08Store?: Phase08Store;
  firebaseBackupOrchestrator?: BackupOrchestrator;
  qaStore?: QaStore;
  cscStore?: CscStore;
  annapurnaStore?: AnnapurnaStore;
  enableReportScheduler?: boolean;
  enableBackupScheduler?: boolean;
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
}

const SESSION_COOKIE = 'mun_session';
const CSRF_COOKIE = 'mun_csrf';

function getDeviceInfo(req: Request): string {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' && ua.length > 0 ? ua.slice(0, 140) : 'Unknown Client';
}

function isSmsOrEmailConfigured(): boolean {
  return Boolean(
    process.env.SMTP_HOST ||
      process.env.FAST2SMS_API_KEY ||
      process.env.SMS_API_KEY
  );
}

function apiSuccess(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: {
      timestamp: new Date().toISOString(),
    },
  });
}

function apiError(
  res: Response,
  message: string,
  status = 400,
  errors?: Record<string, string[]>
) {
  const explicitCode =
    Array.isArray(errors?.code) && typeof errors.code[0] === 'string' && errors.code[0].trim()
      ? errors.code[0].trim()
      : undefined;
  return res.status(status).json({
    success: false,
    ...(explicitCode ? { code: explicitCode, error: { code: explicitCode, message } } : {}),
    message,
    data: null,
    meta: {
      timestamp: new Date().toISOString(),
    },
    ...(errors ? { errors } : {}),
  });
}

export function createApp(
  store: SecurityStore = new SecurityStore(),
  options: CreateAppOptions = {}
) {
  const app = express();
  // Explicitly disable Express trust proxy so Express never implicitly trusts arbitrary X-Forwarded-For values;
  // trusted client IP extraction is centralized in server/clientIp.ts.
  app.set('trust proxy', false);
  if (!process.env.NODE_TEST_CONTEXT) {
    const bootEncStatus = validateEncryptionConfiguration();
    if (!bootEncStatus.valid) {
      console.error('[Security Config Error]', bootEncStatus.errors.join(' '));
    } else if (bootEncStatus.isProduction && bootEncStatus.warnings.length > 0) {
      console.warn('[Security Config Warning]', bootEncStatus.warnings.join(' '));
    }
  }
  const persistedSecurity = hydrateSecurityStoreFromDisk(store);
  const phase03Store = options.phase03Store ?? new Phase03Store();
  if (!options.phase03Store) {
    hydratePhase03IntegrationsFromDisk(phase03Store, persistedSecurity);
  }
  const erpStore = options.erpStore ?? new ErpStore(store, phase03Store);
  const financeStore = options.financeStore ?? new FinanceStore(store, phase03Store, erpStore);
  const reportStore = options.reportStore ?? new ReportStore();
  const cscStore = options.cscStore ?? new CscStore();
  const annapurnaStore = options.annapurnaStore ?? new AnnapurnaStore();
  const reportDataEngine = new ReportDataEngine(
    store,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore
  );
  let coldHydrationPromise: Promise<void> | null = null;
  let coldHydrationStatus: 'idle' | 'hydrating' | 'ready' | 'failed' = 'idle';
  let ensureColdHydratedFn: () => Promise<void> = async () => {};
  let persistAndCommitDomainFn: (domain: 'reports' | 'phase08') => Promise<void> = async () => {};
  const reportScheduler = new ReportSchedulerService(store, phase03Store, reportStore, reportDataEngine, {
    onBeforeTick: () => ensureColdHydratedFn(),
    onAfterCommit: () => persistAndCommitDomainFn('reports'),
  });
  const phase08Store =
    options.phase08Store ??
    new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
      cscStore,
      annapurnaStore,
    });

  const qaStore = options.qaStore ?? new QaStore();

  const runtimeBootId = generateToken(8);
  const diskSnapshot = isDiskPersistenceEnabled() ? readRuntimeSnapshotFromDisk() : null;
  const hydratedDiskOk = applyRuntimeSnapshotToStores(
    diskSnapshot,
    options.erpStore ? null : erpStore,
    phase03Store,
    {
      hydratePhase03: !options.phase03Store,
      cscStore: options.cscStore ? undefined : cscStore,
      annapurnaStore: options.annapurnaStore ? undefined : annapurnaStore,
      financeStore: options.financeStore ? undefined : financeStore,
      reportStore: options.reportStore ? undefined : reportStore,
      phase08Store: options.phase08Store ? undefined : phase08Store,
      qaStore: options.qaStore ? undefined : qaStore,
    }
  );
  reconcileUnifiedCatalog({ erpStore, cscStore, phase03Store });
  let wasHydratedOnBoot = Boolean(hydratedDiskOk);
  let runtimeWarm = Boolean(hydratedDiskOk);
  let runtimeRevision = hydratedDiskOk
    ? Math.max(1, Number(diskSnapshot?.revision || 1))
    : 0;
  let runtimePurgedAt: string | null = diskSnapshot?.purgedAt ?? null;
  let runtimeSavedAt: string | null = diskSnapshot?.savedAt ?? null;
  let firebaseRuntimeHydrationAttempted = false;

  const isServerCold = () => !runtimeWarm && !wasHydratedOnBoot && !runtimePurgedAt;
  const getRuntimeMeta = () => ({
    bootId: runtimeBootId,
    revision: runtimeRevision,
    cold: isServerCold(),
    purgedAt: runtimePurgedAt,
    savedAt: runtimeSavedAt,
  });

  if (!options.phase08Store) {
    hydratePasswordHistoryIntoPhase08Store(phase08Store, persistedSecurity);
  }
  const persistSecurityState = () => {
    saveSecurityStoreToDisk(store, phase08Store, phase03Store);
  };
  const storeBundle: StoreBundle = {
    securityStore: store,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  };
  app.locals.storeBundle = storeBundle;

  const persistRuntimeState = (minRevision?: number, markWarm = true) => {
    if (markWarm) {
      runtimeWarm = true;
      runtimeRevision = Math.max(runtimeRevision + 1, Number(minRevision || 1));
    }
    runtimeSavedAt = new Date().toISOString();
    const extraOpts = {
      cscStore,
      annapurnaStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
      revision: runtimeRevision,
      purgedAt: runtimePurgedAt,
    };
    saveRuntimeStoresToDisk(erpStore, phase03Store, extraOpts);
  };
  const syncUserPasswordHistoryWithPhase08 = (targetUser: ServerUser): void => {
    const existingList = phase08Store.passwordHistory.get(targetUser.userId) ?? [];
    const userList = Array.isArray(targetUser.passwordHistory) ? targetUser.passwordHistory : [];
    const merged: string[] = [];
    for (const h of [...userList, ...existingList]) {
      if (typeof h === 'string' && h.trim() && !merged.includes(h)) {
        merged.push(h);
      }
    }
    if (targetUser.passwordHash && !merged.includes(targetUser.passwordHash)) {
      merged.unshift(targetUser.passwordHash);
    }
    if (merged.length > 0) {
      const capped = merged.slice(0, phase08Store.settings.passwordHistoryCount);
      phase08Store.passwordHistory.set(targetUser.userId, capped);
      targetUser.passwordHistory = [...capped];
    }
  };
  const syncAllHydratedPasswordHistories = (): void => {
    for (const u of store.users) {
      syncUserPasswordHistoryWithPhase08(u);
    }
  };
  let ensureLazyGroupHydrated: (group: LazyHydrationGroup) => Promise<void> = async () => {};
  ensureColdHydratedFn = async () => {
    await preloadFirebaseAdminModules();
    if (!isFirebaseAdminActive() || isTestRuntimeWithoutEmulator()) return;
    if (coldHydrationStatus !== 'ready' || !firebaseRuntimeHydrationAttempted) {
      if (!coldHydrationPromise) {
        coldHydrationStatus = 'hydrating';
        coldHydrationPromise = (async () => {
          try {
            await Promise.all([
              hydrateAuthStateFromFirebase(store),
              hydratePhase03IntegrationsFromFirebase(phase03Store),
            ]);
            syncAllHydratedPasswordHistories();
            const hydrated = await hydrateAllStoresFromFirestore(storeBundle, {
              includeDeferredArchives: false,
            });
            reconcileUnifiedCatalog({ erpStore, cscStore, phase03Store });
            syncAllHydratedPasswordHistories();
            firebaseRuntimeHydrationAttempted = true;
            coldHydrationStatus = 'ready';
            if (hydrated) {
              wasHydratedOnBoot = true;
              runtimeWarm = true;
              runtimeRevision = Math.max(1, runtimeRevision);
              runtimeSavedAt = runtimeSavedAt || new Date().toISOString();
            }
          } catch (err) {
            coldHydrationStatus = 'failed';
            coldHydrationPromise = null;
            firebaseRuntimeHydrationAttempted = false;
            throw err;
          }
        })();
      }
      await coldHydrationPromise;
    } else {
      await Promise.all([
        hydrateAuthStateFromFirebase(store),
        hydratePhase03IntegrationsFromFirebase(phase03Store),
      ]);
      syncAllHydratedPasswordHistories();
    }
  };
  ensureLazyGroupHydrated = async (group: LazyHydrationGroup) => {
    await preloadFirebaseAdminModules();
    if (!isFirebaseAdminActive() || isTestRuntimeWithoutEmulator()) return;
    await ensureColdHydratedFn();
    await hydrateLazyGroupFromFirestore(storeBundle, group);
  };
  const createLazyHydrationMiddleware =
    (group: LazyHydrationGroup) => async (_req: Request, res: Response, next: NextFunction) => {
      try {
        await ensureLazyGroupHydrated(group);
        return next();
      } catch (err) {
        logSafeFirestoreSyncError(`Lazy Hydration (${group})`, err);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const code =
          err instanceof FirestorePersistenceError ? err.code : 'FIRESTORE_LAZY_HYDRATION_FAILED';
        const msg =
          err instanceof Error
            ? err.message
            : `On-demand ${group} hydration failed. Retry shortly.`;
        return apiError(res, msg, status, { code: [code] });
      }
    };
  persistAndCommitDomainFn = async (domain: 'reports' | 'phase08') => {
    persistRuntimeState();
    if (domain === 'phase08') {
      persistSecurityState();
    }
    if (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator() && coldHydrationStatus === 'ready') {
      await commitDomainToFirestore(domain, storeBundle);
    }
  };
  const backupScheduler = new BackupSchedulerService(phase08Store, {
    onBeforeTick: async () => {
      await ensureColdHydratedFn();
      await ensureLazyGroupHydrated('backup_bundles');
    },
    onAfterCommit: () => persistAndCommitDomainFn('phase08'),
  });
  app.locals.cscStore = cscStore;
  app.locals.annapurnaStore = annapurnaStore;

  // Merge Phase 08 Custom Role & Active Temporary Permissions into SecurityStore
  store.setExternalPermissionResolver((userId, customRoleCode) => {
    const merged: Record<string, boolean> = {};
    if (customRoleCode) {
      const cRole = phase08Store.customRoles.find(
        (r) => r.roleCode === customRoleCode && r.status === 'ACTIVE'
      );
      if (cRole) {
        Object.assign(merged, cRole.permissions);
      }
    }
    const temp = phase08Store.getEffectiveTemporaryPermissions(userId);
    Object.assign(merged, temp);
    return merged;
  });

  app.locals.phase08Store = phase08Store;
  app.locals.qaStore = qaStore;

  const enableRateLimit = options.enableRateLimit ?? true;
  const maxAuthReqs = options.maxAuthRequestsPerMinute ?? 40;

  // Preserve pre-parsed body (Buffer/string/object) and safely handle Vercel getter-only req.body before express.json()
  const jsonBodyParser = express.json({ limit: '16mb' });
  app.use((req, res, next) => {
    const reqAny = req as Request & { _body?: boolean; body?: unknown };
    const ownDesc = Object.getOwnPropertyDescriptor(req, 'body');
    const protoDesc = !ownDesc ? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(req) || {}, 'body') : undefined;
    const bodyDesc = ownDesc || protoDesc;

    let preParsedBody: unknown;
    try {
      preParsedBody = reqAny.body;
    } catch {
      preParsedBody = undefined;
    }

    const hasOwnNonConfigurableReadonlyBody = Boolean(
      ownDesc && ownDesc.get && !ownDesc.set && !ownDesc.configurable
    );
    const hasReadonlyGetter = Boolean(bodyDesc && bodyDesc.get && !bodyDesc.set);

    const assignWritableBody = (value: unknown) => {
      if (hasOwnNonConfigurableReadonlyBody) return;
      if (hasReadonlyGetter) {
        Object.defineProperty(req, 'body', {
          value,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } else {
        reqAny.body = value;
      }
    };

    if (preParsedBody !== undefined && (req.readableEnded || preParsedBody !== null)) {
      if (Buffer.isBuffer(preParsedBody)) {
        const text = preParsedBody.toString('utf8').trim();
        if (text.startsWith('{') || text.startsWith('[')) {
          try {
            assignWritableBody(JSON.parse(text));
            reqAny._body = true;
          } catch {
            return apiError(res, 'Invalid JSON request body.', 400);
          }
        }
      } else if (typeof preParsedBody === 'string') {
        const trimmed = preParsedBody.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            assignWritableBody(JSON.parse(trimmed));
            reqAny._body = true;
          } catch {
            return apiError(res, 'Invalid JSON request body.', 400);
          }
        } else {
          assignWritableBody(preParsedBody);
          reqAny._body = true;
        }
      } else if (typeof preParsedBody === 'object') {
        assignWritableBody(preParsedBody);
        reqAny._body = true;
      }
    } else if (hasReadonlyGetter && !hasOwnNonConfigurableReadonlyBody) {
      if (ownDesc?.configurable) {
        delete reqAny.body;
      } else {
        Object.defineProperty(req, 'body', {
          value: undefined,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      }
    }

    if (reqAny._body || hasOwnNonConfigurableReadonlyBody) {
      return next();
    }
    return jsonBodyParser(req, res, next);
  });

  // Baseline Security Headers against XSS, MIME sniffing, Clickjacking
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.path.startsWith('/api/')) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Cache-Control', 'no-store');
      const wasColdBeforeRequest = isServerCold();
      const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
      const isSystemRoute = req.path.startsWith('/api/system/');
      const isPurgeRoute = req.path === '/api/v1/security/purge-demo-data';
      const isAuthOrIdentityRoute =
        req.path.startsWith('/api/auth/') ||
        req.path.startsWith('/api/users') ||
        req.path.startsWith('/api/roles') ||
        req.path.startsWith('/api/permissions') ||
        req.path.startsWith('/api/registration-requests') ||
        req.path.startsWith('/api/sessions') ||
        req.path.startsWith('/api/departments') ||
        req.path.startsWith('/api/service-permissions/') ||
        req.path.startsWith('/api/notifications/security/');
      const domains = isPurgeRoute ? [] : resolveDomainsForApiPath(req.method, req.path);
      const isSecurityMutation = isWriteMethod && !isPurgeRoute && domains.includes('security');
      const isRuntimeMutation =
        isWriteMethod &&
        !isSystemRoute &&
        !isPurgeRoute &&
        !isAuthOrIdentityRoute &&
        domains.some((d) => d !== 'security');
      const shouldCommitFirestore =
        domains.length > 0 &&
        (isFirebaseAdminActive() || isAuthoritativeFirestoreRequired()) &&
        !isTestRuntimeWithoutEmulator();
      const preSnap = shouldCommitFirestore ? captureDomainSnapshots(domains, storeBundle) : null;
      const preRevision = runtimeRevision;
      const preWarm = runtimeWarm;
      const preSavedAt = runtimeSavedAt;
      const opCtx: OperationExecutionContext | null =
        isWriteMethod || domains.length > 0
          ? createOperationExecutionContext({
              actorUserId: (req as AuthedRequest).authUser?.userId || 'SYSTEM',
              method: req.method,
              path: req.path,
              originalUrl: req.originalUrl,
              plannedDomains: domains,
              leaseOwner: `req_${runtimeBootId}`,
            })
          : null;
      if (opCtx) {
        const extractedKey = extractIdempotencyKey(req);
        if (extractedKey) opCtx.idempotencyKey = extractedKey;
        (res.locals as { operationContext?: OperationExecutionContext }).operationContext = opCtx;
      }

      let flushed = false;
      const applySyncMetadata = () => {
        if (isSecurityMutation) persistSecurityState();
        if (isRuntimeMutation) persistRuntimeState();
      };
      const applyHeaders = () => {
        if (!res.headersSent) {
          res.setHeader('X-Runtime-Boot-Id', runtimeBootId);
          res.setHeader('X-Runtime-Revision', String(runtimeRevision));
          res.setHeader('X-Runtime-Cold', isServerCold() ? '1' : '0');
          res.setHeader('X-Runtime-Was-Cold', wasColdBeforeRequest ? '1' : '0');
          if (runtimePurgedAt) {
            res.setHeader('X-Runtime-Purged-At', runtimePurgedAt);
          }
          if (opCtx) {
            res.setHeader('X-Operation-Id', opCtx.operationId);
            res.setHeader('X-Operation-State', opCtx.state);
            if (opCtx.idempotentReplay) {
              res.setHeader('X-Idempotent-Replay', '1');
            }
          }
          const cacheMeta = getCacheConsistencyState(storeBundle);
          res.setHeader('X-Cache-Generation', String(cacheMeta.cacheGeneration));
          if (cacheMeta.dirtyDomains.length > 0) {
            res.setHeader('X-Cache-Dirty-Domains', cacheMeta.dirtyDomains.join(','));
          }
        }
      };

      const enrichJsonPayload = (body: unknown): unknown => {
        if (!opCtx || !body || typeof body !== 'object' || Array.isArray(body)) {
          return body;
        }
        const rec = body as Record<string, unknown>;
        const existingMeta =
          rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta)
            ? (rec.meta as Record<string, unknown>)
            : {};
        return {
          ...rec,
          ...(opCtx.idempotentReplay ? { idempotentReplay: true } : {}),
          meta: {
            timestamp:
              typeof existingMeta.timestamp === 'string'
                ? existingMeta.timestamp
                : new Date().toISOString(),
            ...existingMeta,
            operation: buildOperationCommitResult(opCtx),
          },
        };
      };

      const origJson = res.json.bind(res);
      const origSend = res.send.bind(res);

      const syncActorAndHash = () => {
        if (!opCtx) return;
        const authActor = (req as AuthedRequest).authUser?.userId;
        if (authActor && authActor !== 'SYSTEM') {
          opCtx.actorUserId = authActor;
        }
        if (!opCtx.requestHash) {
          opCtx.requestHash = computeRequestHashFromExpressReq(req, opCtx.actorUserId);
        }
      };

      const runWithOpCtx = <T>(fn: () => T): T =>
        opCtx && operationContextStorage.getStore() !== opCtx
          ? operationContextStorage.run(opCtx, fn)
          : fn();

      const flushAndRespond = (
        sendFn: (finalBody?: unknown) => Response,
        rawBody?: unknown,
        isJsonCall = false
      ) => {
        if (flushed) {
          applyHeaders();
          return sendFn(rawBody);
        }
        flushed = true;
        syncActorAndHash();

        const locals = res.locals as {
          onFirestoreCommit?: Array<() => Promise<void>>;
          onFirestoreRollback?: Array<() => Promise<void>>;
          onCoordinatorCommit?: Array<(ctx: OperationExecutionContext) => Promise<void>>;
          onIdempotencyCommit?: Array<() => Promise<void>>;
          onIdempotencyFail?: Array<(ctx?: OperationExecutionContext) => Promise<void>>;
          onCacheSync?: Array<() => Promise<void>>;
          onPostCommitNotify?: Array<() => Promise<void>>;
        };

        const finalizeErrorResponse = async (
          payloadBody: unknown
        ): Promise<void> => {
          const recBody =
            payloadBody && typeof payloadBody === 'object' && !Array.isArray(payloadBody)
              ? (payloadBody as Record<string, unknown>)
              : null;
          const errCodeFromBody =
            typeof recBody?.code === 'string'
              ? recBody.code
              : recBody?.data && typeof recBody.data === 'object'
                ? String((recBody.data as Record<string, unknown>).code || '')
                : '';
          const errMsgFromBody = typeof recBody?.message === 'string' ? recBody.message : undefined;

          if (opCtx) {
            classifyOperationFailureState(opCtx, {
              ...(errCodeFromBody ? { errorCode: errCodeFromBody } : {}),
              ...(errMsgFromBody ? { errorMessage: errMsgFromBody } : {}),
            });
          }

          const isUncertain = opCtx?.state === 'COMMIT_STATUS_UNCERTAIN';
          if (
            !isUncertain &&
            Array.isArray(locals.onFirestoreRollback) &&
            locals.onFirestoreRollback.length > 0
          ) {
            for (const hook of locals.onFirestoreRollback) {
              await hook().catch(() => {});
            }
            if (opCtx) {
              classifyOperationFailureState(opCtx);
            }
          }

          if (
            opCtx &&
            (opCtx.state === 'FAILED_BEFORE_COMMIT' || opCtx.rollbackComplete) &&
            !hasContextDurableOrUncertainWrites(opCtx)
          ) {
            if (preSnap) {
              restoreDomainSnapshots(storeBundle, preSnap);
            }
            runtimeRevision = preRevision;
            runtimeWarm = preWarm;
            runtimeSavedAt = preSavedAt;
          } else if (opCtx && hasContextDurableOrUncertainWrites(opCtx)) {
            markContextDirtyDomains(opCtx, domains);
            markDomainsDirty(storeBundle, domains);
          }

          if (opCtx?.coordinatorPersisted) {
            const fsDbErr = getFirebaseAdminFirestore();
            if (fsDbErr) {
              await finalizeCoordinatorWithFenceCheck(
                fsDbErr,
                opCtx.operationId,
                opCtx.leaseOwner,
                opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                {
                  state: opCtx.state,
                  committedDomains: [...opCtx.committedDomains],
                  durablyWrittenDomains: [...opCtx.durablyWrittenDomains],
                  failedDomain: opCtx.failedDomain ?? null,
                  uncertainDomain: opCtx.uncertainDomain ?? null,
                  journalIds: [...opCtx.journalIds],
                  directWrites: opCtx.directWrites.map((d) => ({ ...d })),
                  uncertainDirectWrite: Boolean(opCtx.uncertainDirectWrite),
                  durableCommit: Boolean(opCtx.durableCommit),
                  rolledBack: Boolean(opCtx.rolledBack),
                  rollbackComplete: Boolean(opCtx.rollbackComplete),
                  requiresReconciliation: Boolean(opCtx.requiresReconciliation),
                  dirtyDomains: [...opCtx.dirtyDomains],
                  skippedConflictDocs: [...opCtx.skippedConflictDocs],
                  errorCode: opCtx.errorCode ?? null,
                  errorMessage: opCtx.errorMessage ?? null,
                }
              ).catch(() => {});
            }
          }

          if (Array.isArray(locals.onIdempotencyFail) && locals.onIdempotencyFail.length > 0) {
            for (const hook of locals.onIdempotencyFail) {
              await hook(opCtx ?? undefined).catch(() => {});
            }
          }
        };

        const okResponse = res.statusCode < 400;
        if (!okResponse) {
          const hasAsyncHooks =
            Boolean(opCtx?.coordinatorPersisted) ||
            (Array.isArray(locals.onFirestoreRollback) && locals.onFirestoreRollback.length > 0) ||
            (Array.isArray(locals.onIdempotencyFail) && locals.onIdempotencyFail.length > 0);
          if (hasAsyncHooks) {
            void runWithOpCtx(async () => {
              await finalizeErrorResponse(rawBody);
              applyHeaders();
              sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
            });
            return res;
          }
          if (opCtx) {
            const recBody =
              rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
                ? (rawBody as Record<string, unknown>)
                : null;
            const errCodeFromBody =
              typeof recBody?.code === 'string'
                ? recBody.code
                : recBody?.data && typeof recBody.data === 'object' && typeof (recBody.data as Record<string, unknown>).code === 'string'
                  ? String((recBody.data as Record<string, unknown>).code)
                  : undefined;
            const errMsgFromBody =
              typeof recBody?.message === 'string' ? recBody.message : undefined;
            classifyOperationFailureState(opCtx, {
              errorCode: errCodeFromBody,
              errorMessage: errMsgFromBody,
            });
            if (hasContextDurableOrUncertainWrites(opCtx)) {
              markContextDirtyDomains(opCtx, domains);
            }
          }
          applyHeaders();
          return sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
        }

        if (!shouldCommitFirestore) {
          if (opCtx?.idempotentReplay) {
            opCtx.state = 'FULL_SUCCESS';
            opCtx.durableCommit = true;
            opCtx.rolledBack = false;
            opCtx.rollbackComplete = false;
            opCtx.requiresReconciliation = false;
            applyHeaders();
            return sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
          }
          if (isRuntimeMutation || isSecurityMutation) {
            try {
              applySyncMetadata();
            } catch (cacheErr) {
              markDomainsDirty(storeBundle, domains);
              if (opCtx) {
                opCtx.cacheSyncFailed = true;
                markContextDirtyDomains(opCtx, domains);
                opCtx.errorMessage = cacheErr instanceof Error ? cacheErr.message : String(cacheErr);
              }
            }
          }
          if (domains.length > 0) {
            try {
              for (const topic of resolveSseTopicsForDomains(domains)) {
                emitServerEvent(topic, { method: req.method, path: req.path });
              }
            } catch (notifyErr) {
              if (opCtx) {
                opCtx.notificationFailed = true;
                opCtx.errorMessage =
                  opCtx.errorMessage || (notifyErr instanceof Error ? notifyErr.message : String(notifyErr));
              }
            }
          }
          if (opCtx) {
            opCtx.state =
              opCtx.cacheSyncFailed || opCtx.notificationFailed ? 'DOMAIN_COMMITTED' : 'FULL_SUCCESS';
          }
          const fsDbNoCommit = getFirebaseAdminFirestore();
          if (fsDbNoCommit && opCtx?.coordinatorPersisted) {
            void runWithOpCtx(async () => {
              await finalizeCoordinatorWithFenceCheck(
                fsDbNoCommit,
                opCtx.operationId,
                opCtx.leaseOwner,
                opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                {
                  state: opCtx.state,
                  durableCommit: Boolean(opCtx.durableCommit),
                  rolledBack: Boolean(opCtx.rolledBack),
                  rollbackComplete: Boolean(opCtx.rollbackComplete),
                  requiresReconciliation: Boolean(opCtx.requiresReconciliation),
                  directWrites: opCtx.directWrites.map((d) => ({ ...d })),
                  journalIds: [...opCtx.journalIds],
                }
              ).catch(() => {});
              applyHeaders();
              sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
            });
            return res;
          }
          applyHeaders();
          return sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
        }

        if (opCtx?.idempotentReplay) {
          opCtx.state = 'FULL_SUCCESS';
          opCtx.durableCommit = true;
          opCtx.rolledBack = false;
          opCtx.rollbackComplete = false;
          opCtx.requiresReconciliation = false;
          applyHeaders();
          return sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
        }

        void runWithOpCtx(async () => {
          const fsDb = getFirebaseAdminFirestore();
          // STAGE 1 & STAGE 2: Coordinator start + Domain persistence + Multi-batch journal finalization
          try {
            const requiresFullColdHydration = domains.some(
              (dom) => dom !== 'security' && dom !== 'phase08'
            );
            if (requiresFullColdHydration && coldHydrationStatus !== 'ready') {
              await ensureColdHydratedFn();
            }
            if (
              fsDb &&
              opCtx &&
              !opCtx.idempotentReplay &&
              !opCtx.coordinatorPersisted &&
              (domains.length > 1 || Boolean(opCtx.idempotencyDocId))
            ) {
              await persistOperationCoordinatorStart(fsDb, opCtx, req.body);
            }
            await commitDomainsSequentially(domains, storeBundle);
          } catch (err) {
            const mbFailure = getLastMultiBatchFailure(storeBundle);
            if (mbFailure) {
              clearLastMultiBatchFailure(storeBundle);
            }
            if (opCtx) {
              classifyOperationFailureState(opCtx, {
                errorCode:
                  err instanceof FirestorePersistenceError ? err.code : opCtx.errorCode || 'FIRESTORE_WRITE_FAILED',
                errorMessage: err instanceof Error ? err.message : String(err),
              });
            }

            // Never run compensation hooks over UNCERTAIN commits; run genuine domain compensation only when safe.
            const canCompensate = opCtx?.state !== 'COMMIT_STATUS_UNCERTAIN';
            if (canCompensate && Array.isArray(locals.onFirestoreRollback)) {
              for (const hook of locals.onFirestoreRollback) {
                await hook().catch(() => {});
              }
              if (opCtx) {
                classifyOperationFailureState(opCtx);
              }
            }

            const fullyReversedOrNeverCommitted = opCtx
              ? opCtx.state === 'FAILED_BEFORE_COMMIT' || opCtx.rollbackComplete
              : true;

            if (fullyReversedOrNeverCommitted) {
              restoreDomainSnapshots(storeBundle, preSnap);
              runtimeRevision = preRevision;
              runtimeWarm = preWarm;
              runtimeSavedAt = preSavedAt;
            } else if (opCtx) {
              // Do NOT restore stale preSnap over already committed or uncertain Firestore docs!
              markContextDirtyDomains(opCtx, domains);
              markDomainsDirty(storeBundle, domains);
              phase08Store.raiseSecurityAlert({
                category: 'RESTORE_OPERATION',
                severity: 'CRITICAL',
                title: `Operation ${opCtx.operationId} ${opCtx.state}`,
                description: `Non-atomic cross-domain outcome (${opCtx.state}) on ${req.method} ${req.path}. Committed=[${opCtx.durablyWrittenDomains.join(',')}], Failed=${opCtx.failedDomain ?? 'none'}, Uncertain=${opCtx.uncertainDomain ?? 'none'}.`,
              });
            }

            if (fsDb && opCtx?.coordinatorPersisted) {
              await finalizeCoordinatorWithFenceCheck(
                fsDb,
                opCtx.operationId,
                opCtx.leaseOwner,
                opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                {
                  state: opCtx.state,
                  committedDomains: [...opCtx.committedDomains],
                  durablyWrittenDomains: [...opCtx.durablyWrittenDomains],
                  failedDomain: opCtx.failedDomain ?? null,
                  uncertainDomain: opCtx.uncertainDomain ?? null,
                  journalIds: [...opCtx.journalIds],
                  directWrites: opCtx.directWrites.map((d) => ({ ...d })),
                  uncertainDirectWrite: Boolean(opCtx.uncertainDirectWrite),
                  durableCommit: Boolean(opCtx.durableCommit),
                  rolledBack: Boolean(opCtx.rolledBack),
                  rollbackComplete: Boolean(opCtx.rollbackComplete),
                  requiresReconciliation: Boolean(opCtx.requiresReconciliation),
                  dirtyDomains: [...opCtx.dirtyDomains],
                  skippedConflictDocs: [...opCtx.skippedConflictDocs],
                  errorCode: opCtx.errorCode ?? null,
                  errorMessage: opCtx.errorMessage ?? null,
                }
              ).catch(() => {});
            }

            if (Array.isArray(locals.onIdempotencyFail)) {
              for (const hook of locals.onIdempotencyFail) {
                await hook(opCtx ?? undefined).catch(() => {});
              }
            }

            if (!res.headersSent) {
              res.removeHeader('Set-Cookie');
              const errStatus =
                err instanceof FirestorePersistenceError ? err.statusCode : 503;
              const errCode =
                opCtx?.errorCode ||
                (err instanceof FirestorePersistenceError ? err.code : 'FIRESTORE_WRITE_FAILED');
              const errMsg =
                err instanceof Error
                  ? err.message
                  : 'Required Firestore persistence failed.';
              const opResult = opCtx ? buildOperationCommitResult(opCtx) : null;
              res.status(errStatus);
              applyHeaders();
              origJson({
                success: false,
                message: errMsg,
                data: {
                  code: errCode,
                  rolledBack: opCtx ? opCtx.rolledBack : true,
                  ...(opResult ? opResult : {}),
                  ...(mbFailure
                    ? {
                        partialBatchJournalId: mbFailure.journalId,
                        firestoreRecoveryStatus: mbFailure.status,
                        compensatedRollback: mbFailure.compensatedRollback,
                      }
                    : {}),
                },
                meta: {
                  timestamp: new Date().toISOString(),
                  ...(opResult ? { operation: opResult } : {}),
                },
              });
            }
            return;
          }

          // At this point Stages 1 & 2 committed durably.
          if (opCtx) {
            opCtx.state = 'DOMAIN_COMMITTED';
            opCtx.durableCommit = true;
            opCtx.rolledBack = false;
            opCtx.rollbackComplete = false;
          }

          // STAGE 3: Coordinator finalization & domain post-commit hooks
          const allCommitHooks = (locals.onFirestoreCommit ?? []) as Array<
            (() => Promise<void>) & { __isIdempotencyCommit?: boolean }
          >;
          const domainCommitHooks = allCommitHooks.filter((h) => !h.__isIdempotencyCommit);
          const idempCommitHooks = [
            ...allCommitHooks.filter((h) => Boolean(h.__isIdempotencyCommit)),
            ...(locals.onIdempotencyCommit ?? []),
          ];

          try {
            for (const hook of domainCommitHooks) {
              await hook();
            }
            if (opCtx && Array.isArray(locals.onCoordinatorCommit)) {
              for (const hook of locals.onCoordinatorCommit) {
                await hook(opCtx);
              }
            }
            if (fsDb && opCtx?.coordinatorPersisted && !opCtx.idempotentReplay) {
              await finalizeCoordinatorWithFenceCheck(
                fsDb,
                opCtx.operationId,
                opCtx.leaseOwner,
                opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                {
                  state: 'DOMAIN_COMMITTED',
                  committedDomains: [...opCtx.committedDomains],
                  durablyWrittenDomains: [...opCtx.durablyWrittenDomains],
                  journalIds: [...opCtx.journalIds],
                  directWrites: opCtx.directWrites.map((d) => ({ ...d })),
                  durableCommit: true,
                  rolledBack: false,
                  rollbackComplete: false,
                  requiresReconciliation: false,
                  resultSnapshot:
                    opCtx.responseCachedBody !== undefined
                      ? opCtx.responseCachedBody
                      : rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && 'data' in rawBody
                        ? (rawBody as { data?: unknown }).data
                        : rawBody,
                  keepLease: true,
                }
              );
            }
          } catch (coordErr) {
            if (opCtx) {
              opCtx.state = 'NEEDS_RECONCILIATION';
              opCtx.postCommitFinalizationFailed = true;
              opCtx.requiresReconciliation = true;
              opCtx.durableCommit = true;
              opCtx.rolledBack = false;
              opCtx.rollbackComplete = false;
              opCtx.errorCode =
                coordErr instanceof FirestorePersistenceError
                  ? coordErr.code
                  : 'COORDINATOR_FINALIZATION_FAILED';
              opCtx.errorMessage =
                coordErr instanceof Error ? coordErr.message : String(coordErr);
              markContextDirtyDomains(opCtx, domains);
              markDomainsDirty(storeBundle, domains);
              if (fsDb && opCtx.coordinatorPersisted) {
                await finalizeCoordinatorWithFenceCheck(
                  fsDb,
                  opCtx.operationId,
                  opCtx.leaseOwner,
                  opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                  {
                    state: 'NEEDS_RECONCILIATION',
                    durableCommit: true,
                    rolledBack: false,
                    rollbackComplete: false,
                    requiresReconciliation: true,
                    dirtyDomains: [...opCtx.dirtyDomains],
                    errorCode: opCtx.errorCode ?? null,
                    errorMessage: opCtx.errorMessage ?? null,
                  }
                ).catch(() => {});
              }
            }
            if (Array.isArray(locals.onIdempotencyFail)) {
              for (const hook of locals.onIdempotencyFail) {
                await hook(opCtx ?? undefined).catch(() => {});
              }
            }
            if (!res.headersSent) {
              const opResult = opCtx ? buildOperationCommitResult(opCtx) : null;
              res.status(coordErr instanceof FirestorePersistenceError ? coordErr.statusCode : 503);
              applyHeaders();
              origJson({
                success: false,
                message:
                  opCtx?.errorMessage ||
                  'Business data was durably persisted, but post-commit coordinator finalization requires reconciliation.',
                data: {
                  code: opCtx?.errorCode || 'COORDINATOR_FINALIZATION_FAILED',
                  ...(opResult ? opResult : { durableCommit: true, rolledBack: false, requiresReconciliation: true }),
                },
                meta: {
                  timestamp: new Date().toISOString(),
                  ...(opResult ? { operation: opResult } : {}),
                },
              });
            }
            return;
          }

          // STAGE 4: Idempotency finalization (isolated from business rollback!)
          try {
            for (const hook of idempCommitHooks) {
              await hook();
            }
            if (fsDb && opCtx?.coordinatorPersisted && !opCtx.idempotentReplay) {
              await finalizeCoordinatorWithFenceCheck(
                fsDb,
                opCtx.operationId,
                opCtx.leaseOwner,
                opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                {
                  state: 'FULL_SUCCESS',
                  durableCommit: true,
                  rolledBack: false,
                  rollbackComplete: false,
                  requiresReconciliation: false,
                  dirtyDomains: [],
                }
              );
            }
          } catch (idemErr) {
            if (opCtx) {
              opCtx.state = 'NEEDS_RECONCILIATION';
              opCtx.postCommitFinalizationFailed = true;
              opCtx.requiresReconciliation = true;
              opCtx.durableCommit = true;
              opCtx.rolledBack = false;
              opCtx.rollbackComplete = false;
              opCtx.errorCode = 'IDEMPOTENCY_FINALIZATION_FAILED';
              opCtx.errorMessage =
                idemErr instanceof Error ? idemErr.message : String(idemErr);
              markContextDirtyDomains(opCtx, domains);
              markDomainsDirty(storeBundle, domains);
              if (fsDb && opCtx.coordinatorPersisted) {
                await finalizeCoordinatorWithFenceCheck(
                  fsDb,
                  opCtx.operationId,
                  opCtx.leaseOwner,
                  opCtx.fenceGuard?.fenceToken ?? opCtx.fenceToken,
                  {
                    state: 'NEEDS_RECONCILIATION',
                    durableCommit: true,
                    rolledBack: false,
                    rollbackComplete: false,
                    requiresReconciliation: true,
                    dirtyDomains: [...opCtx.dirtyDomains],
                    errorCode: 'IDEMPOTENCY_FINALIZATION_FAILED',
                    errorMessage: opCtx.errorMessage ?? null,
                  }
                ).catch(() => {});
              }
            }
            if (!res.headersSent) {
              const opResult = opCtx ? buildOperationCommitResult(opCtx) : null;
              res.status(idemErr instanceof FirestorePersistenceError ? idemErr.statusCode : 503);
              applyHeaders();
              origJson({
                success: false,
                message:
                  'Business data was durably persisted, but idempotency key finalization failed and requires reconciliation.',
                data: {
                  code: 'IDEMPOTENCY_FINALIZATION_FAILED',
                  ...(opResult ? opResult : { durableCommit: true, rolledBack: false, requiresReconciliation: true }),
                },
                meta: {
                  timestamp: new Date().toISOString(),
                  ...(opResult ? { operation: opResult } : {}),
                },
              });
            }
            return;
          }

          // STAGE 5: Cache synchronization (failure MUST NOT mark transaction rolled back)
          try {
            applySyncMetadata();
            if (Array.isArray(locals.onCacheSync)) {
              for (const hook of locals.onCacheSync) {
                await hook();
              }
            }
          } catch (cacheErr) {
            markDomainsDirty(storeBundle, domains);
            if (opCtx) {
              opCtx.cacheSyncFailed = true;
              opCtx.state = 'DOMAIN_COMMITTED';
              opCtx.durableCommit = true;
              opCtx.rolledBack = false;
              opCtx.rollbackComplete = false;
              markContextDirtyDomains(opCtx, domains);
              opCtx.errorMessage =
                cacheErr instanceof Error ? cacheErr.message : String(cacheErr);
            }
          }

          // STAGE 6: Notifications / SSE (failure MUST NOT mark transaction rolled back)
          try {
            for (const topic of resolveSseTopicsForDomains(domains)) {
              emitServerEvent(topic, { method: req.method, path: req.path });
            }
            if (Array.isArray(locals.onPostCommitNotify)) {
              for (const hook of locals.onPostCommitNotify) {
                await hook();
              }
            }
          } catch (notifyErr) {
            if (opCtx) {
              opCtx.notificationFailed = true;
              opCtx.state = 'DOMAIN_COMMITTED';
              opCtx.durableCommit = true;
              opCtx.rolledBack = false;
              opCtx.rollbackComplete = false;
              opCtx.errorMessage =
                opCtx.errorMessage ||
                (notifyErr instanceof Error ? notifyErr.message : String(notifyErr));
            }
          }

          // STAGE 7: HTTP Response
          if (opCtx && !opCtx.cacheSyncFailed && !opCtx.notificationFailed) {
            opCtx.state = 'FULL_SUCCESS';
            opCtx.durableCommit = true;
            opCtx.rolledBack = false;
            opCtx.rollbackComplete = false;
            opCtx.requiresReconciliation = false;
          }
          applyHeaders();
          sendFn(isJsonCall ? enrichJsonPayload(rawBody) : rawBody);
        });
        return res;
      };

      res.json = ((body?: unknown) =>
        flushAndRespond((finalBody) => origJson(finalBody), body, true)) as Response['json'];
      res.send = ((body?: unknown) =>
        flushAndRespond((finalBody) => origSend(finalBody), body, false)) as Response['send'];
      res.on('finish', () => {
        if (!flushed) {
          flushed = true;
          if ((isRuntimeMutation || isSecurityMutation) && res.statusCode < 400) {
            try {
              applySyncMetadata();
            } catch {
              // Best-effort outside JSON flush
            }
          }
        }
      });

      if (opCtx) {
        return operationContextStorage.run(opCtx, next);
      }
    }
    next();
  });

  // Hydrate persistent auth & dedicated Firestore ERP collections once on cold-start without silent bailout
  app.use('/api/', async (req, res, next) => {
    const cleanPath = (req.path || '').split('?')[0];
    if (
      cleanPath === '/auth/captcha' ||
      cleanPath === '/version' ||
      cleanPath === '/health' ||
      cleanPath === '/v1/health' ||
      cleanPath === '/system/health'
    ) {
      return next();
    }
    try {
      await preloadFirebaseAdminModules();
      if (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator()) {
        if (cleanPath === '/auth/config') {
          await hydratePhase03IntegrationsFromFirebase(phase03Store);
        } else if (cleanPath.startsWith('/auth/')) {
          await Promise.all([
            hydrateAuthStateFromFirebase(store),
            hydratePhase03IntegrationsFromFirebase(phase03Store),
          ]);
          syncAllHydratedPasswordHistories();
        } else {
          await ensureColdHydratedFn();
          const cacheState = getCacheConsistencyState(storeBundle);
          if (cacheState.dirtyDomains.length > 0 || cacheState.staleInstanceDetected) {
            await rehydrateDirtyDomainsFromFirestore(storeBundle);
          }
          syncAllHydratedPasswordHistories();
        }
      }
      return next();
    } catch (err) {
      logSafeFirestoreSyncError('API Firebase Hydration Middleware', err);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      const code = err instanceof FirestorePersistenceError ? err.code : 'FIRESTORE_HYDRATION_FAILED';
      const msg =
        err instanceof Error
          ? err.message
          : 'Cloud Firestore cold-start hydration failed. Retry shortly.';
      return apiError(res, msg, status, { code: [code] });
    }
  });

  // Distributed rate limiting middleware for /api/auth/* and sensitive endpoints
  const ratePolicies = resolveRateLimitPolicies(
    maxAuthReqs,
    options.maxCaptchaRequestsPerMinute
  );
  const inferRateLimitScope = (req: Request): RateLimitPolicyScope => {
    const method = req.method.toUpperCase();
    const p = req.path;
    if (method === 'GET' && p === '/api/auth/captcha') return 'captcha_fetch';
    if (p === '/api/auth/login-credentials') return 'auth_login_credentials';
    if (p === '/api/auth/verify-captcha') return 'auth_captcha_verify';
    if (
      p === '/api/auth/send-otp' ||
      p === '/api/auth/resend-otp' ||
      p === '/api/auth/mobile-otp/send' ||
      p === '/api/sms/send-login-otp'
    ) {
      return 'auth_otp_send';
    }
    if (p === '/api/auth/verify-sms-otp' || p === '/api/auth/verify-otp') return 'auth_otp_verify';
    if (
      p === '/api/auth/verify-totp' ||
      p === '/api/auth/totp/confirm-setup' ||
      p === '/api/auth/totp/enable' ||
      p === '/api/auth/totp/verify-code'
    ) {
      return 'auth_totp_verify';
    }
    if (
      p === '/api/auth/forgot-password' ||
      p === '/api/auth/reset-password' ||
      p === '/api/auth/sync-firebase-password-reset'
    ) {
      return 'auth_password_reset';
    }
    if (p === '/api/auth/firebase-session') return 'auth_firebase_session';
    if (p === '/api/registration-requests') return 'auth_registration';
    if (
      p === '/api/auth/totp/setup' ||
      p === '/api/auth/totp/disable' ||
      p === '/api/auth/recovery-codes/regenerate' ||
      p === '/api/auth/reauthenticate'
    ) {
      return 'auth_sensitive';
    }
    if (p.startsWith('/api/auth/admin/reset-authenticator/')) {
      return 'auth_admin_mutation';
    }
    if (/^\/api\/auth\/sessions\/[^/]+\/revoke$/.test(p)) {
      return 'auth_session_revoke';
    }
    if (/^\/api\/users\/[^/]+\/change-password$/.test(p)) {
      return 'auth_change_password';
    }
    if (
      p === '/api/v1/security/otp/sensitive-challenge' ||
      p === '/api/security/otp/sensitive-challenge'
    ) {
      return 'phase08_sensitive_otp_send';
    }
    if (p === '/api/public/appointments/otp/send') return 'public_appointment_otp';
    if (p === '/api/public/appointments/otp/verify') return 'public_appointment_otp_verify';
    return 'auth_login';
  };

  const createRateLimiter =
    (explicitScope?: RateLimitPolicyScope) =>
    async (req: Request, res: Response, next: NextFunction) => {
      if (!enableRateLimit) return next();
      const scope = explicitScope ?? inferRateLimitScope(req);
      const policy = ratePolicies[scope];
      try {
        const decision = await evaluateRequestRateLimit({
          req,
          policy,
          backend: options.rateLimitBackend,
          localBucketsMap: store.rateLimitBuckets,
          dedupeKey: scope,
        });
        applyRateLimitHeaders(res, decision);
        if (!decision.allowed) {
          if (decision.unavailable) {
            return apiError(
              res,
              formatRateLimitUnavailableMessage(decision),
              503
            );
          }
          return apiError(res, policy.message, 429);
        }
        return next();
      } catch {
        return apiError(
          res,
          formatRateLimitUnavailableMessage(),
          503
        );
      }
    };

  const authRateLimiter = createRateLimiter();
  const authRateLimitFor = (scope: RateLimitPolicyScope) => createRateLimiter(scope);

  const VALID_ROLES: RoleName[] = ['ADMIN', 'MANAGER', 'STAFF'];

  const evaluateSessionToken = (
    req: Request,
    rawToken: string
  ):
    | { ok: true; user: ServerUser; session: ServerSession }
    | { ok: false; status: number; message: string } => {
    const tokenHash = sha256(rawToken);
    if (store.revokedTokenHashes.has(tokenHash)) {
      return { ok: false, status: 401, message: 'Session has been invalidated.' };
    }
    let session = store.sessions.get(tokenHash);
    let sealedMcp: boolean | undefined;
    let sealedPca: string | undefined;
    if (rawToken.startsWith('sess1.')) {
      try {
        const enc = Buffer.from(rawToken.slice(6), 'base64url').toString('utf8');
        const parsed = JSON.parse(decryptSensitiveField(enc)) as {
          sid?: string;
          u?: string;
          role?: RoleName;
          r?: string;
          rm?: boolean;
          di?: string;
          ca?: string;
          ea?: number;
          mea?: number;
          ra?: number;
          mcp?: boolean;
          pca?: string;
        };
        sealedMcp = parsed.mcp;
        sealedPca = parsed.pca;
        if (!session) {
          const storeUser = parsed.u ? store.findUserByUserId(parsed.u) : undefined;
          const resolvedRole: RoleName | undefined = storeUser
            ? storeUser.role
            : parsed.role && VALID_ROLES.includes(parsed.role)
              ? parsed.role
              : parsed.r && VALID_ROLES.includes(parsed.r as RoleName)
                ? (parsed.r as RoleName)
                : undefined;
          const isAllowedColdStartRole =
            resolvedRole &&
            (resolvedRole !== 'ADMIN' || parsed.u === 'MC2627110001');
          if (
            parsed.sid &&
            parsed.u &&
            isAllowedColdStartRole &&
            parsed.ca &&
            typeof parsed.ea === 'number' &&
            typeof parsed.mea === 'number' &&
            parsed.ea > Date.now() &&
            parsed.mea > Date.now()
          ) {
            session = {
              id: parsed.sid,
              tokenHash,
              userId: parsed.u,
              role: resolvedRole,
              ipAddress: getClientIp(req),
              deviceInfo: getDeviceInfo(req),
              deviceId: parsed.di,
              lastActiveAt: new Date().toISOString(),
              rememberMe: Boolean(parsed.rm),
              status: 'ACTIVE',
              createdAt: parsed.ca,
              expiresAt: parsed.ea,
              maxAllowedExpiresAt: parsed.mea,
              reauthenticatedUntil: parsed.ra,
            };
            store.sessions.set(tokenHash, session);
          }
        }
      } catch {
        if (!session) session = undefined;
      }
    }
    if (!session) {
      return { ok: false, status: 401, message: 'Invalid session token.' };
    }

    if (session.status !== 'ACTIVE') {
      return { ok: false, status: 401, message: 'Session has been invalidated.' };
    }

    const now = Date.now();
    // Enforce server-side absolute cap (Remember Me max 240 minutes, never silently extended)
    if (session.expiresAt <= now || session.maxAllowedExpiresAt <= now) {
      session.status = 'EXPIRED';
      store.addSecurityLog({
        actorUserId: session.userId,
        eventType: 'SESSION_EXPIRED',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Session ${session.id} expired (${session.rememberMe ? '240-min Remember Me limit' : 'standard window'} reached).`,
      });
      return { ok: false, status: 401, message: 'Session expired. Please sign in again.' };
    }

    // Idle session protection for non-Remember-Me sessions (60 min idle cutoff)
    const lastActiveMs = Date.parse(session.lastActiveAt || session.createdAt);
    if (!session.rememberMe && Number.isFinite(lastActiveMs) && now - lastActiveMs > store.sessionTtlMs) {
      session.status = 'EXPIRED';
      store.addSecurityLog({
        actorUserId: session.userId,
        eventType: 'SESSION_EXPIRED',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Session ${session.id} expired due to inactivity.`,
      });
      return {
        ok: false,
        status: 401,
        message: 'Session expired due to inactivity. Please sign in again.',
      };
    }

    const user = store.findUserByUserId(session.userId);
    if (!user || user.status !== 'ACTIVE') {
      session.status = 'REVOKED';
      return { ok: false, status: 401, message: 'User account is not active.' };
    }
    if (user.role === 'ADMIN' && !store.isMasterAdminUser(user)) {
      return { ok: false, status: 403, message: 'Forbidden: Only the single designated Root ADMIN may hold ADMIN sessions.' };
    }

    // Propagate server-signed password-change clearance across cold starts / serverless instances
    if ((user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin) && sealedMcp === false && sealedPca) {
      const sealedPwdMs = Date.parse(sealedPca);
      const localPwdMs = Date.parse(user.passwordChangedAt || '1970-01-01T00:00:00.000Z');
      if (Number.isFinite(sealedPwdMs) && (!Number.isFinite(localPwdMs) || sealedPwdMs >= localPwdMs)) {
        user.mustChangePassword = false;
        user.passwordMigrationRequired = false;
        user.isFirstLogin = false;
        user.passwordChanged = true;
        user.passwordChangedAt = sealedPca;
      }
    }

    // Invalidate tokens issued prior to the user's latest password change/reset across all instances
    const userPwdChangedMs = Date.parse(user.passwordChangedAt || '');
    const sealedPwdChangedMs = sealedPca ? Date.parse(sealedPca) : NaN;
    const sessionCreatedMs = Date.parse(session.createdAt || '');
    const invalidatedBySealedPca =
      Boolean(sealedPca) &&
      Boolean(user.passwordChangedAt) &&
      sealedPca !== user.passwordChangedAt &&
      Number.isFinite(userPwdChangedMs) &&
      (!Number.isFinite(sealedPwdChangedMs) || userPwdChangedMs > sealedPwdChangedMs);
    const invalidatedByCreatedAt =
      !sealedPca &&
      Number.isFinite(userPwdChangedMs) &&
      Number.isFinite(sessionCreatedMs) &&
      userPwdChangedMs > sessionCreatedMs + 1000;
    if (invalidatedBySealedPca || invalidatedByCreatedAt) {
      session.status = 'REVOKED';
      store.revokedTokenHashes.add(tokenHash);
      store.revokedTokenHashes.add(session.tokenHash);
      return { ok: false, status: 401, message: 'Session invalidated after password change.' };
    }

    // Enforce registered device revocation status across active sessions (instant lock on revocation)
    if (session.deviceId) {
      const regDevice = phase08Store.registeredDevices.get(`${user.userId}:${session.deviceId}`);
      if (
        regDevice &&
        (regDevice.verificationStatus === 'REVOKED' ||
          regDevice.verificationStatus === 'SUSPICIOUS')
      ) {
        session.status = 'REVOKED';
        store.revokedTokenHashes.add(tokenHash);
        store.revokedTokenHashes.add(session.tokenHash);
        return {
          ok: false,
          status: 401,
          message: `Device ${regDevice.deviceId} is marked ${regDevice.verificationStatus}. Session terminated.`,
        };
      }
    }

    // Always bind session role to authoritative backend user role (never trust stale token role)
    session.role = user.role;

    return { ok: true, user, session };
  };

  const resolveSessionFromRequest = (
    req: Request
  ):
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
      } => {
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE]?.trim() || undefined;
    const authHeader = req.headers.authorization;
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim() || undefined
        : undefined;

    const candidates: Array<{ token: string; source: 'bearer' | 'cookie' }> = [];
    if (bearerToken) {
      candidates.push({ token: bearerToken, source: 'bearer' });
    }
    if (cookieToken && cookieToken !== bearerToken) {
      candidates.push({ token: cookieToken, source: 'cookie' });
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        status: 401,
        message: 'Authentication required.',
        hasCookieToken: false,
        hasBearerToken: false,
      };
    }

    let firstFailure: { status: number; message: string } | null = null;
    for (const candidate of candidates) {
      const result = evaluateSessionToken(req, candidate.token);
      if (result.ok) {
        return {
          ok: true,
          user: result.user,
          session: result.session,
          rawToken: candidate.token,
          source: candidate.source,
          cookies,
        };
      }
      if (!firstFailure) {
        firstFailure = { status: result.status, message: result.message };
      }
    }

    return {
      ok: false,
      status: firstFailure?.status ?? 401,
      message: firstFailure?.message ?? 'Authentication required.',
      hasCookieToken: Boolean(cookieToken),
      hasBearerToken: Boolean(bearerToken),
    };
  };

  // Shared Origin validation for cookie-authenticated state-changing requests
  const validateMutationOrigin = (req: Request): string | null => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (!originHeader) return null;
    const expectedHosts = new Set<string>();
    const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (reqHost) expectedHosts.add(reqHost);
    const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rawUrl of [
      process.env.FRONTEND_URL,
      process.env.STAGING_URL,
      process.env.VERCEL_URL,
      ...extraOrigins,
    ]) {
      if (!rawUrl) continue;
      try {
        const parsed = new URL(rawUrl.includes('://') ? rawUrl : `https://${rawUrl}`);
        expectedHosts.add(parsed.host.toLowerCase());
      } catch {
        // ignore invalid env URL
      }
    }
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (expectedHosts.size > 0 && !expectedHosts.has(originHost)) {
        return 'Cross-origin state mutation blocked by Origin policy.';
      }
    } catch {
      return 'Malformed Origin header.';
    }
    return null;
  };

  // Authentication & Session Expiration Middleware
  const remoteSessionCheckAt = new Map<string, number>();
  const requireAuth = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (isAuthoritativeFirestoreRequired() && !isTestRuntimeWithoutEmulator()) {
      try {
        await assertAuthoritativeAuthPersistenceAsync('protected route authentication');
      } catch (err) {
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const code = err instanceof FirestorePersistenceError ? err.code : 'AUTH_PERSISTENCE_UNAVAILABLE';
        return apiError(
          res,
          err instanceof Error ? err.message : 'Authoritative authentication persistence is unavailable.',
          status,
          { code: [code] }
        );
      }
    }

    const resolved = resolveSessionFromRequest(req);
    if (!resolved.ok) {
      return apiError(res, resolved.message, resolved.status);
    }

    const { user, session, rawToken, source, cookies } = resolved;

    if (options.verifyRemoteSession || (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator())) {
      const reqPath = (req.originalUrl || req.path || '').split('?')[0];
      const forceRemoteCheck =
        reqPath.startsWith('/api/auth/') ||
        reqPath.startsWith('/api/users') ||
        reqPath.startsWith('/api/v1/security') ||
        reqPath.startsWith('/api/security') ||
        reqPath.startsWith('/api/erp/storage/');
      const lastChecked = remoteSessionCheckAt.get(session.tokenHash) ?? 0;
      if (options.verifyRemoteSession || forceRemoteCheck || Date.now() - lastChecked > 3000) {
        try {
          const remote = options.verifyRemoteSession
            ? await options.verifyRemoteSession(session.tokenHash, user.userId)
            : await verifyActiveSessionInFirebase(session.tokenHash, user.userId, session.deviceId);
          remoteSessionCheckAt.set(session.tokenHash, Date.now());
          if (remote.checked) {
            if (!remote.valid) {
              session.status = 'REVOKED';
              store.revokedTokenHashes.add(session.tokenHash);
              store.revokedTokenHashes.add(sha256(rawToken));
              return apiError(res, remote.reason || 'Session has been invalidated.', 401);
            }
            if (remote.remoteRole && !store.isProtectedCoreUser(user)) {
              user.role = remote.remoteRole;
              session.role = remote.remoteRole;
            }
            if (Array.isArray(remote.remotePasswordHistory) && remote.remotePasswordHistory.length > 0) {
              const merged: string[] = [];
              for (const h of [
                ...remote.remotePasswordHistory,
                ...(Array.isArray(user.passwordHistory) ? user.passwordHistory : []),
              ]) {
                if (typeof h === 'string' && h.trim() && !merged.includes(h)) merged.push(h);
              }
              user.passwordHistory = merged.slice(0, phase08Store.settings.passwordHistoryCount);
              syncUserPasswordHistoryWithPhase08(user);
            }
            const rPwdMs = remote.remotePasswordChangedAt
              ? Date.parse(remote.remotePasswordChangedAt)
              : NaN;
            const lPwdMs = Date.parse(user.passwordChangedAt || '1970-01-01T00:00:00.000Z');
            const rUpdMs = remote.remoteUpdatedAt ? Date.parse(remote.remoteUpdatedAt) : NaN;
            const lUpdMs = Date.parse(user.updatedAt || '1970-01-01T00:00:00.000Z');
            const remotePwdAdvanced =
              (Number.isFinite(rPwdMs) && (!Number.isFinite(lPwdMs) || rPwdMs > lPwdMs)) ||
              (Number.isFinite(rPwdMs) &&
                rPwdMs === lPwdMs &&
                ((remote.remotePasswordHash && remote.remotePasswordHash !== user.passwordHash) ||
                  (remote.remotePasswordChanged === true && user.passwordChanged !== true) ||
                  (remote.remoteMustChangePassword === false &&
                    Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin)))) ||
              (!Number.isFinite(rPwdMs) &&
                Number.isFinite(rUpdMs) &&
                (!Number.isFinite(lUpdMs) || rUpdMs > lUpdMs) &&
                remote.remoteMustChangePassword === false);
            if (remotePwdAdvanced) {
              if (remote.remotePasswordHash) user.passwordHash = remote.remotePasswordHash;
              if (remote.remotePasswordAlgo) user.passwordAlgo = remote.remotePasswordAlgo;
              if (remote.remotePasswordChangedAt) {
                user.passwordChangedAt = remote.remotePasswordChangedAt;
              }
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
              const recheck = evaluateSessionToken(req, rawToken);
              if (!recheck.ok) {
                return apiError(res, recheck.message, recheck.status);
              }
            }
          }
        } catch (err) {
          logSafeFirestoreSyncError('Remote Session Verification', err);
          return apiError(res, 'Unable to verify active session state with Firestore.', 503);
        }
      }
    }

    // Enforce registered device revocation status across active sessions (instant lock on revocation)
    if (session.deviceId) {
      const regDevice = phase08Store.registeredDevices.get(`${user.userId}:${session.deviceId}`);
      if (
        regDevice &&
        (regDevice.verificationStatus === 'REVOKED' ||
          regDevice.verificationStatus === 'SUSPICIOUS')
      ) {
        session.status = 'REVOKED';
        store.revokedTokenHashes.add(session.tokenHash);
        store.revokedTokenHashes.add(sha256(rawToken));
        return apiError(
          res,
          `Device ${regDevice.deviceId} is marked ${regDevice.verificationStatus}. Session terminated.`,
          401
        );
      }
    }

    // CSRF & Origin Protection for state-changing requests authenticated via cookies
    if (
      source === 'cookie' &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())
    ) {
      const originErr = validateMutationOrigin(req);
      if (originErr) {
        return apiError(res, originErr, 403);
      }
      const csrfCookie = cookies[CSRF_COOKIE];
      const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
      const csrfBufA = Buffer.from(String(csrfCookie || ''), 'utf8');
      const csrfBufB = Buffer.from(csrfHeader, 'utf8');
      const csrfValid =
        csrfBufA.length > 0 &&
        csrfBufA.length === csrfBufB.length &&
        crypto.timingSafeEqual(csrfBufA, csrfBufB);
      if (!csrfValid) {
        return apiError(res, 'Invalid or missing CSRF token.', 403);
      }
    }

    session.lastActiveAt = new Date().toISOString();
    // Note: session.expiresAt is NEVER silently extended past session.maxAllowedExpiresAt
    req.authUser = user;
    req.authSession = session;

    if (user.mustChangePassword || user.passwordMigrationRequired) {
      const reqPath = (req.originalUrl || req.path || '').split('?')[0];
      let decodedPath = reqPath;
      try {
        decodedPath = decodeURIComponent(reqPath);
      } catch {
        decodedPath = reqPath;
      }
      const allowedWhileLocked =
        reqPath === '/api/auth/me' ||
        reqPath === '/api/auth/logout' ||
        reqPath === '/api/auth/reauthenticate' ||
        reqPath.startsWith('/api/auth/sessions') ||
        reqPath.startsWith('/api/auth/totp') ||
        decodedPath.toLowerCase() === `/api/users/${user.userId.toLowerCase()}/change-password`;
      if (!allowedWhileLocked) {
        return res.status(403).json({
          success: false,
          message: 'Password change required upon first login before accessing the portal.',
          data: { passwordChangeRequired: true, userId: user.userId },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    }

    return next();
  };

  const requirePermission =
    (mod: ModuleKey, perm: PermissionType) =>
    (req: AuthedRequest, res: Response, next: NextFunction) => {
      const user = req.authUser;
      if (!user) return apiError(res, 'Unauthorized.', 401);

      if (!store.hasPermission(user, mod, perm)) {
        store.addSecurityLog({
          actorUserId: user.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked ${user.role} access to ${mod}.${perm} (${req.method} ${req.path}).`,
        });
        phase08Store.raiseSecurityAlert({
          category: 'UNAUTHORIZED_ACCESS',
          severity: 'MEDIUM',
          title: `Unauthorized Access Blocked: ${user.userId}`,
          description: `Role ${user.role} blocked from ${mod}.${perm} at ${req.method} ${req.path}.`,
          relatedUserId: user.userId,
        });
        phase08Store.recordBeforeAfterAudit({
          userId: user.userId,
          userRole: user.role,
          actionType: 'UNAUTHORIZED_MODULE_ACCESS',
          module: mod,
          recordId: `${mod}.${perm}`,
          beforeValues: null,
          afterValues: { blocked: true, method: req.method, path: req.path },
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          actionResult: 'BLOCKED',
        });
        return apiError(
          res,
          `Forbidden: ${user.role} lacks ${mod}.${perm} permission.`,
          403
        );
      }
      return next();
    };

  const isHttpsResponse = (res: Response): boolean => {
    const req = res.req;
    const xfProto = req?.headers?.['x-forwarded-proto'];
    const forwardedHttps =
      typeof xfProto === 'string' && xfProto.split(',')[0].trim().toLowerCase() === 'https';
    return Boolean(req?.secure || forwardedHttps || process.env.NODE_ENV === 'production');
  };

  const setSessionCookies = (
    res: Response,
    rawToken: string,
    csrfToken: string,
    maxAgeMs: number
  ) => {
    const isHttps = isHttpsResponse(res);
    const sameSite = isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
    const maxAgeSec = Math.floor(maxAgeMs / 1000);
    res.setHeader('Set-Cookie', [
      `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}; HttpOnly; ${sameSite}; Path=/; Max-Age=${maxAgeSec}`,
      `${CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; ${sameSite}; Path=/; Max-Age=${maxAgeSec}`,
    ]);
  };

  const clearSessionCookies = (res: Response) => {
    const isHttps = isHttpsResponse(res);
    const sameSite = isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
    const existing = res.getHeader('Set-Cookie');
    const preserved = (Array.isArray(existing) ? existing : existing ? [String(existing)] : [])
      .map(String)
      .filter((c) => !c.startsWith(`${SESSION_COOKIE}=`) && !c.startsWith(`${CSRF_COOKIE}=`));
    res.setHeader('Set-Cookie', [
      ...preserved,
      `${SESSION_COOKIE}=; HttpOnly; ${sameSite}; Path=/; Max-Age=0`,
      `${CSRF_COOKIE}=; ${sameSite}; Path=/; Max-Age=0`,
    ]);
  };

  const readLiveBuildManifest = () => {
    const manifestPath = path.resolve(process.cwd(), 'dist', 'version.json');
    try {
      if (fs.existsSync(manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
          version?: string;
          baseVersion?: string;
          buildId?: string;
          builtAt?: string;
          commitSha?: string | null;
        };
        if (parsed.version && parsed.buildId) {
          return {
            version: parsed.version,
            baseVersion: parsed.baseVersion || parsed.version,
            buildId: parsed.buildId,
            builtAt: parsed.builtAt || new Date().toISOString(),
            commitSha: parsed.commitSha ?? null,
          };
        }
      }
    } catch {
      // Fallback to package.json
    }
    let baseVersion = '1.1.0';
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
      ) as { version?: string };
      if (pkg.version && pkg.version !== '0.0.0') {
        baseVersion = pkg.version;
      }
    } catch {
      // Keep default version
    }
    const sha =
      process.env.VERCEL_GIT_COMMIT_SHA?.trim().slice(0, 7) ||
      process.env.GITHUB_SHA?.trim().slice(0, 7) ||
      '';
    return {
      version: sha ? `${baseVersion}+${sha}` : baseVersion,
      baseVersion,
      buildId: sha || 'dev',
      builtAt: new Date().toISOString(),
      commitSha: sha || null,
    };
  };

  // ==========================================================================
  // HEALTH & ARCHITECTURE STATUS
  // ==========================================================================
  app.get('/api/version', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    apiSuccess(res, readLiveBuildManifest());
  });

  app.get(['/api/health', '/api/v1/health', '/api/system/health'], async (_req, res) => {
    await preloadFirebaseAdminModules();
    await hydratePhase03IntegrationsFromFirebase(phase03Store);
    const smsCfg = phase03Store.getSmsGatewayConfig();
    const buildInfo = readLiveBuildManifest();
    const fbHealth = await checkFirebaseConnectionHealth();
    const adminSummary = getFirebaseAdminFailureSummary();
    let appletProjectId = '';
    let appletDbId = '(default)';
    try {
      const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
          projectId?: string;
          firestoreDatabaseId?: string;
        };
        appletProjectId = String(parsed.projectId || '').trim();
        const rawDb = String(parsed.firestoreDatabaseId || '(default)').trim();
        appletDbId =
          rawDb && rawDb !== 'remixed-firestore-database-id' ? rawDb : '(default)';
      }
    } catch {
      // Ignore optional config file read errors
    }
    const effectiveFrontendProjectId =
      (process.env.VITE_FIREBASE_PROJECT_ID || '').trim() || appletProjectId;
    const effectiveFrontendDbId =
      (process.env.VITE_FIREBASE_DATABASE_ID || '').trim() || appletDbId;
    const firebaseFrontendBackendAligned = Boolean(
      effectiveFrontendProjectId
        ? fbHealth.projectId === effectiveFrontendProjectId &&
            fbHealth.firestoreDatabaseId === effectiveFrontendDbId
        : fbHealth.projectId === 'appmuncomputerorg' && fbHealth.firestoreDatabaseId === '(default)'
    );
    const encValidation = validateEncryptionConfiguration();
    const sessionSecretConfigured = hasConfiguredServerSecret();
    const sessionSecretUsingDevFallback = isUsingDevServerSecretFallback();
    const runtimeEnvironment = getRuntimeEnvironment();
    const ephemeralDevAuthAllowed = isEphemeralDevAuthAllowed();
    const authPersistenceRequired = isAuthoritativeFirestoreRequired();
    const authPersistenceAvailable = isAuthoritativeAuthPersistenceAvailable();
    const fast2smsConfigured = isFast2SmsConfigured(smsCfg);
    const fast2smsTemplateConfigured = Boolean(smsCfg.dltTemplateId);
    const configWarnings: string[] = [];
    if (!sessionSecretConfigured) {
      configWarnings.push('SESSION_SECRET (or JWT_SECRET) is missing in production environment variables.');
    }
    for (const encErr of encValidation.errors) {
      if (
        !configWarnings.includes(encErr) &&
        !(!sessionSecretConfigured && encErr.includes('SESSION_SECRET'))
      ) {
        configWarnings.push(encErr);
      }
    }
    if (!fbHealth.adminInitialized) {
      configWarnings.push(
        fbHealth.error || 'Firebase Admin SDK credentials not configured on server.'
      );
    } else if (!fbHealth.firestoreConnected) {
      configWarnings.push(fbHealth.error || 'Cloud Firestore health query failed.');
    }
    if (!firebaseFrontendBackendAligned) {
      configWarnings.push(
        `Firebase frontend target (${effectiveFrontendProjectId}/${effectiveFrontendDbId}) does not match backend (${fbHealth.projectId}/${fbHealth.firestoreDatabaseId}).`
      );
    }
    if (!fast2smsConfigured) {
      configWarnings.push('FAST2SMS_API_KEY is not configured for SMS OTP dispatch.');
    } else if ((smsCfg.route === 'dlt' || smsCfg.route === 'dlt_manual') && !fast2smsTemplateConfigured) {
      configWarnings.push(
        `Fast2SMS route "${smsCfg.route}" requires FAST2SMS_TEMPLATE_ID, or set FAST2SMS_ROUTE=q.`
      );
    }
    apiSuccess(res, {
      status: 'ok',
      ready: configWarnings.length === 0,
      phase: 'MUN COMPUTER ERP · 4-Layer Backend Authentication',
      appVersion: buildInfo.version,
      buildId: buildInfo.buildId,
      builtAt: buildInfo.builtAt,
      runtimeEnvironment,
      ephemeralDevAuthAllowed,
      authPersistenceRequired,
      authPersistenceAvailable,
      firebaseAuthRemoved: true,
      firebaseProjectId: fbHealth.projectId,
      firebaseDatabaseId: fbHealth.firestoreDatabaseId,
      firebaseStorageBucket: fbHealth.storageBucket,
      firebaseAdminAuthMode: fbHealth.authMode,
      firebaseAdminInitialized: fbHealth.adminInitialized,
      firebaseFirestoreConnected: fbHealth.firestoreConnected,
      firebaseStorageConnected: fbHealth.storageConnected,
      firebaseFrontendBackendAligned,
      firebaseAdminError: fbHealth.error,
      firebasePreferRestActive: adminSummary.preferRestActive,
      sessionSecretConfigured,
      sessionSecretUsingDevFallback,
      encryptionConfigValid: encValidation.valid,
      totpEncryptionKeyConfigured: encValidation.activeTotpKeySource === 'TOTP_ENCRYPTION_KEY',
      totpKeyPrecedenceSource: encValidation.activeTotpKeySource,
      totpPreviousKeyCount: encValidation.totpPreviousKeyCount,
      sessionPreviousKeyCount: encValidation.sessionPreviousKeyCount,
      dataPreviousKeyCount: encValidation.dataPreviousKeyCount,
      totpCipherVersion: TOTP_CIPHER_VERSION,
      totpKeyPrecedencePolicy: TOTP_KEY_PRECEDENCE_POLICY,
      fast2smsConfigured,
      fast2smsRoute: smsCfg.route,
      fast2smsTemplateConfigured,
      fast2smsTemplatePurposesConfigured: {
        LOGIN_OTP: Boolean(smsCfg.dltTemplates.LOGIN_OTP || smsCfg.dltTemplateId),
        PORTAL_LOGIN_OTP: Boolean(
          smsCfg.dltTemplates.PORTAL_LOGIN_OTP || smsCfg.dltTemplates.LOGIN_OTP || smsCfg.dltTemplateId
        ),
        SERVICE_REQUEST: Boolean(smsCfg.dltTemplates.SERVICE_REQUEST),
        TASK_COMPLETED: Boolean(smsCfg.dltTemplates.TASK_COMPLETED),
        PAYMENT_RECEIVED: Boolean(smsCfg.dltTemplates.PAYMENT_RECEIVED),
        ACCOUNT_REGISTRATION: Boolean(smsCfg.dltTemplates.ACCOUNT_REGISTRATION),
        PASSWORD_CHANGED: Boolean(smsCfg.dltTemplates.PASSWORD_CHANGED),
      },
      firebaseAdminDbActive: fbHealth.adminInitialized && fbHealth.firestoreConnected,
      mysqlConfigured: Boolean(process.env.DB_HOST && process.env.DB_DATABASE),
      smsEmailConfigured: isSmsOrEmailConfigured() || Boolean(smsCfg.apiKey),
      configWarnings,
      maintenanceMode: phase03Store.maintenanceSettings.maintenanceMode,
      lastHealthCheckAt: phase03Store.maintenanceSettings.lastHealthCheckAt,
      runtime: getRuntimeMeta(),
    });
  });

  // ==========================================================================
  // AUTHENTICATED SERVER-SENT EVENTS (SSE) REAL-TIME STREAM
  // ==========================================================================
  const sseClients = new Map<
    string,
    { res: Response; userId: string; role: RoleName }
  >();
  const publicCatalogSseClients = new Map<string, Response>();
  const CATALOG_PUBLIC_TOPICS = new Set([
    'erp',
    'csc',
    'appointments',
    'master-settings',
    'mun:services-changed',
    'mun:csc-changed',
    'mun:service-rates-changed',
    'mun:appointments-changed',
    'runtime_updated',
  ]);
  const emitServerEvent = (
    topic: string,
    payload: Record<string, unknown> = {},
    targetUserIds?: string[]
  ) => {
    const serialized = JSON.stringify({
      topic,
      payload,
      timestamp: new Date().toISOString(),
    });
    for (const [clientId, client] of sseClients.entries()) {
      if (targetUserIds && targetUserIds.length > 0 && !targetUserIds.includes(client.userId)) {
        continue;
      }
      try {
        client.res.write(`event: ${topic}\ndata: ${serialized}\n\n`);
      } catch {
        sseClients.delete(clientId);
      }
    }
    if ((!targetUserIds || targetUserIds.length === 0) && CATALOG_PUBLIC_TOPICS.has(topic)) {
      for (const [clientId, clientRes] of publicCatalogSseClients.entries()) {
        try {
          clientRes.write(`event: catalog_updated\ndata: ${serialized}\n\n`);
        } catch {
          publicCatalogSseClients.delete(clientId);
        }
      }
    }
  };
  app.locals.emitServerEvent = emitServerEvent;

  app.get('/api/public/catalog-stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    const clientId = crypto.randomUUID();
    publicCatalogSseClients.set(clientId, res);
    res.write(
      `event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`
    );
    const keepalive = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        clearInterval(keepalive);
        publicCatalogSseClients.delete(clientId);
      }
    }, 25_000);
    if (typeof keepalive.unref === 'function') {
      keepalive.unref();
    }
    req.on('close', () => {
      clearInterval(keepalive);
      publicCatalogSseClients.delete(clientId);
    });
  });

  // ==========================================================================
  // UNIFIED SINGLE-SOURCE-OF-TRUTH SERVICES & STATS API
  // ==========================================================================
  app.get('/api/services', (req, res) => {
    const snap = getUnifiedCatalogSnapshot({ erpStore, cscStore, phase03Store });
    const categoryIdParam = typeof req.query.categoryId === 'string' ? req.query.categoryId.trim() : '';
    const subcategoryIdParam = typeof req.query.subcategoryId === 'string' ? req.query.subcategoryId.trim() : '';
    const activeOnly = req.query.activeOnly === 'true';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    let services = snap.services;
    if (categoryIdParam && categoryIdParam !== 'ALL') {
      services = services.filter(
        (s) =>
          String(s.categoryId) === categoryIdParam ||
          s.categoryCode.toUpperCase() === categoryIdParam.toUpperCase()
      );
    }
    if (subcategoryIdParam && subcategoryIdParam !== 'ALL') {
      services = services.filter(
        (s) =>
          String(s.subcategoryId ?? '') === subcategoryIdParam ||
          (s.subcategoryCode || '').toUpperCase() === subcategoryIdParam.toUpperCase()
      );
    }
    if (activeOnly) {
      services = services.filter((s) => s.active && s.availability === 'Available');
    }
    if (q) {
      services = services.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.serviceCode.toLowerCase().includes(q) ||
          s.serviceId.toLowerCase().includes(q) ||
          s.categoryName.toLowerCase().includes(q) ||
          (s.subcategoryName || '').toLowerCase().includes(q)
      );
    }

    return apiSuccess(res, {
      categories: snap.categories,
      subcategories: snap.subcategories,
      services,
      stats: snap.stats,
    });
  });

  app.get('/api/services/:id', (req, res) => {
    const rawId = decodeURIComponent(String(req.params.id || '')).trim();
    if (!rawId) {
      return apiError(res, 'Service ID is required.', 400);
    }
    const snap = getUnifiedCatalogSnapshot({ erpStore, cscStore, phase03Store });
    const upper = rawId.toUpperCase();
    const matched = snap.services.find(
      (s) =>
        s.serviceId === rawId ||
        s.serviceCode.toUpperCase() === upper ||
        s.cscServiceId === rawId ||
        String(s.id) === rawId
    );
    if (!matched) {
      return apiError(res, 'Service not found.', 404);
    }
    return apiSuccess(res, matched);
  });

  app.get('/api/stats', (req, res) => {
    const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate : undefined;
    const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : undefined;
    const catalogStats = getUnifiedCatalogStats({ erpStore, cscStore, phase03Store });
    const orderStats = getUnifiedDashboardOrderStats({ erpStore, cscStore, phase03Store }, { fromDate, toDate });
    return apiSuccess(res, {
      ...catalogStats,
      ...orderStats,
      catalogStats,
      orderStats,
    });
  });

  app.get(
    '/api/events/stream',
    (req, res, next) => {
      if (req.query && req.query.token !== undefined) {
        return apiError(
          res,
          'Query-string session tokens are disabled for security. Send Authorization Bearer header or HTTP-only session cookie.',
          400
        );
      }
      return next();
    },
    requireAuth,
    (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    const clientId = crypto.randomUUID();
    sseClients.set(clientId, { res, userId: actor.userId, role: actor.role });
    res.write(
      `event: connected\ndata: ${JSON.stringify({ userId: actor.userId, role: actor.role, timestamp: new Date().toISOString() })}\n\n`
    );
    const keepalive = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        clearInterval(keepalive);
        sseClients.delete(clientId);
      }
    }, 25_000);
    if (typeof keepalive.unref === 'function') {
      keepalive.unref();
    }
    req.on('close', () => {
      clearInterval(keepalive);
      sseClients.delete(clientId);
    });
  });

  // ==========================================================================
  // FULL-APP RUNTIME DURABILITY: STATUS, SANITIZED SNAPSHOT & COLD-START RESTORE
  // ==========================================================================
  app.get('/api/system/runtime-status', requireAuth, (_req: AuthedRequest, res) => {
    return apiSuccess(res, getRuntimeMeta());
  });

  app.get('/api/system/runtime-snapshot', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      return apiError(res, 'Forbidden: Customer role cannot access workspace runtime snapshot.', 403);
    }
    const rawSnapshot = exportRuntimeStoresSnapshot(erpStore, phase03Store, {
      cscStore,
      annapurnaStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
      revision: runtimeRevision,
      purgedAt: runtimePurgedAt,
    });
    const sanitized = sanitizeRuntimeStateForBrowser(rawSnapshot);
    return apiSuccess(res, {
      ...getRuntimeMeta(),
      snapshot: sanitized,
    });
  });

  app.post('/api/system/runtime-snapshot/restore', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !store.isMasterAdminUser(actor) &&
      actor.role !== 'ADMIN' &&
      actor.role !== 'MANAGER' &&
      !store.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return apiError(
        res,
        'Forbidden: Master Admin, Admin, Manager, or settings.EDIT permission required to restore runtime snapshot.',
        403
      );
    }
    const body = (req.body ?? {}) as {
      snapshot?: PersistedRuntimeState;
      clientRevision?: number;
    };
    const snapshot = body.snapshot;
    if (!snapshot || typeof snapshot !== 'object' || (!snapshot.erp && !snapshot.phase03 && !snapshot.csc && !snapshot.finance)) {
      return apiError(res, 'Valid runtime snapshot object is required.', 422);
    }

    if (runtimePurgedAt) {
      const purgeMs = Date.parse(runtimePurgedAt);
      const snapMs = typeof snapshot.savedAt === 'string' ? Date.parse(snapshot.savedAt) : 0;
      if (Number.isFinite(purgeMs) && (!Number.isFinite(snapMs) || snapMs <= purgeMs)) {
        return apiSuccess(res, {
          restored: false,
          reason: 'server_recently_purged',
          ...getRuntimeMeta(),
        });
      }
    }

    if (!isServerCold()) {
      return apiSuccess(res, {
        restored: false,
        reason: 'server_already_warm',
        ...getRuntimeMeta(),
      });
    }

    const applied = applyRuntimeSnapshotToStores(
      snapshot,
      options.erpStore ? null : erpStore,
      phase03Store,
      {
        hydratePhase03: !options.phase03Store,
        cscStore: options.cscStore ? undefined : cscStore,
        annapurnaStore: options.annapurnaStore ? undefined : annapurnaStore,
        financeStore: options.financeStore ? undefined : financeStore,
        reportStore: options.reportStore ? undefined : reportStore,
        phase08Store: options.phase08Store ? undefined : phase08Store,
        qaStore: options.qaStore ? undefined : qaStore,
      }
    );
    if (!applied) {
      return apiError(res, 'Failed to apply runtime snapshot to server stores.', 400);
    }
    reconcileUnifiedCatalog({ erpStore, cscStore, phase03Store });

    wasHydratedOnBoot = true;
    const requestedRev = Math.max(
      1,
      Number(snapshot.revision || 0),
      Number(body.clientRevision || 0)
    );
    persistRuntimeState(requestedRev);

    store.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SYSTEM_RUNTIME_RESTORE',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Auto-restored cold server runtime snapshot (rev=${runtimeRevision}, customers=${erpStore.customers.length}, apps=${erpStore.applications.length}, cscOrders=${cscStore.orders.length}, vouchers=${financeStore.vouchers.length}).`,
    });

    return apiSuccess(
      res,
      {
        restored: true,
        ...getRuntimeMeta(),
        counts: {
          customers: erpStore.customers.length,
          services: erpStore.services.length,
          applications: erpStore.applications.length,
          payments: erpStore.payments.length,
          expenses: erpStore.expenses.length,
          cscOrders: cscStore.orders.length,
          pvcOrders: cscStore.pvcOrders.length,
          financeVouchers: financeStore.vouchers.length,
        },
      },
      'Cold runtime state restored cleanly.'
    );
  });

  app.post('/api/system/cron/run-schedulers', async (req, res) => {
    const expectedSecret = String(process.env.CRON_SECRET || '').trim();
    if (!expectedSecret) {
      return apiError(res, 'CRON_SECRET is not configured on the server.', 503);
    }
    const headerCronSecret =
      typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearerSecret = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const provided = headerCronSecret || bearerSecret;
    if (!provided) {
      return apiError(res, 'Missing CRON_SECRET credential.', 401);
    }
    const expectedHash = crypto.createHash('sha256').update(expectedSecret, 'utf8').digest();
    const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
    if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
      return apiError(res, 'Forbidden: Invalid CRON_SECRET.', 403);
    }

    try {
      await reportScheduler.tick();
      await backupScheduler.tick();
      return apiSuccess(
        res,
        {
          ok: true,
          executedAt: new Date().toISOString(),
        },
        'Scheduled report and backup tasks completed.'
      );
    } catch (err) {
      const safeMsg = err instanceof Error ? redactSensitiveErrorText(err.message) : 'Scheduler execution failed.';
      return apiError(res, safeMsg, 500);
    }
  });

  // ==========================================================================
  // 4-LAYER SEQUENTIAL AUTHENTICATION, CAPTCHA, FAST2SMS OTP, TOTP & SESSIONS
  // ==========================================================================
  registerAuthRoutes({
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
    persistRuntimeState: () => persistRuntimeState(undefined, false),
    getRuntimeMeta,
    verifyFirebaseToken: options.verifyFirebaseToken ?? verifyFirebaseIdToken,
    fetchFirestoreUserDoc: options.fetchFirestoreUserDoc ?? fetchFirestoreUserDocWithIdToken,
    verifyRemoteSession: options.verifyRemoteSession ?? verifyActiveSessionInFirebase,
    syncUserPasswordHistory: syncUserPasswordHistoryWithPhase08,
  });


  // ==========================================================================
  // USER MANAGEMENT ROUTES
  // ==========================================================================
  const canActorInspectPermissions = (actor: ServerUser, target: ServerUser): boolean =>
    actor.userId === target.userId ||
    store.isMasterAdminUser(actor) ||
    store.hasPermission(actor, 'permissions', 'VIEW');

  app.get(
    '/api/users',
    requireAuth,
    requirePermission('users', 'VIEW'),
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const canViewAdmins =
        store.isMasterAdminUser(actor) || store.hasPermission(actor, 'users', 'MANAGE');
      const visible = store.users.filter((u) =>
        u.role === 'ADMIN' ? canViewAdmins || actor.userId === u.userId : true
      );
      return apiSuccess(
        res,
        visible.map((u) => store.sanitizePublicUser(u, canActorInspectPermissions(actor, u)))
      );
    }
  );

  app.get('/api/users/id-prefix-preview', requireAuth, (req: AuthedRequest, res) => {
    const roleParam = String(req.query.role ?? 'STAFF').toUpperCase() as RoleName;
    if (!['ADMIN', 'MANAGER', 'STAFF'].includes(roleParam)) {
      return apiError(res, 'Invalid role parameter. Only ADMIN, MANAGER, and STAFF roles are supported.', 400);
    }
    const prefix = store.sequenceService.getPrefixPreview(roleParam);
    return apiSuccess(res, {
      role: roleParam,
      prefix,
      format: 'MCYYFFMMSSSS',
      example: `${prefix}XXXX`,
      nextExample: `${prefix}0001`,
    });
  });

  app.get('/api/users/id-generation-history', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.hasPermission(actor, 'users', 'VIEW')) {
      return apiError(res, 'Forbidden: cannot view User ID generation ledger.', 403);
    }
    return apiSuccess(res, store.sequenceService.getGenerationHistory());
  });

  app.post(
    '/api/users',
    requireAuth,
    requirePermission('users', 'ADD'),
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const {
        fullName,
        role,
        mobile,
        email,
        address,
        aadhaarNumber,
        aadhaarConsent,
        password,
        confirmPassword,
        branch,
        designation,
        departmentCode,
        joiningDate,
        emergencyContact,
        profilePhotoUrl,
      } = req.body ?? {};

      const targetRole = String(role ?? 'STAFF').toUpperCase() as RoleName | 'MASTER_ADMIN';
      if (targetRole === 'ADMIN' || targetRole === 'MASTER_ADMIN') {
        store.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked ${actor.role} ${actor.userId} from creating secondary ${targetRole} login account.`,
        });
        return apiError(
          res,
          'Creating secondary ADMIN or MASTER_ADMIN accounts is disabled. Only the single designated Root ADMIN exists.',
          403
        );
      }
      if (['AUDITOR', 'CUSTOMER', 'EMPLOYEE'].includes(targetRole)) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked ${actor.role} ${actor.userId} from provisioning disabled legacy login role ${targetRole}.`,
        });
        return apiError(
          res,
          `Legacy login role ${targetRole} is disabled. Only MANAGER and STAFF login accounts may be created; manage CRM customers and HR employees as business records.`,
          403
        );
      }
      if (!['MANAGER', 'STAFF'].includes(targetRole)) {
        return apiError(res, 'Invalid target role. Only MANAGER and STAFF login accounts are supported.', 422);
      }

      // Three-role creation matrix: Root ADMIN creates MANAGER/STAFF; MANAGER requests STAFF (approval required); STAFF cannot create login accounts
      if (store.isMasterAdminUser(actor)) {
        // Root ADMIN authorized to provision MANAGER or STAFF
      } else if (actor.role === 'MANAGER') {
        if (targetRole !== 'STAFF') {
          store.addSecurityLog({
            actorUserId: actor.userId,
            eventType: 'UNAUTHORIZED_ACCESS',
            result: 'BLOCKED',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Manager ${actor.userId} blocked from creating ${targetRole} account.`,
          });
          return apiError(res, 'Managers can only submit STAFF registration requests.', 403);
        }
      } else {
        store.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked ${actor.role} ${actor.userId} from creating ${targetRole} login account.`,
        });
        return apiError(res, 'Only Root ADMIN or authorized MANAGER can initiate user account creation.', 403);
      }

      const errors: Record<string, string[]> = {};
      if (!fullName || String(fullName).trim().length < 2) {
        errors.fullName = ['Full name must be at least 2 characters.'];
      }
      if (!mobile || String(mobile).trim().length < 8) {
        errors.mobile = ['Valid mobile number is required.'];
      }
      if (!address || String(address).trim().length < 4) {
        errors.address = ['Address is required.'];
      }
      const useStandardDefaultPassword = Boolean(req.body?.useStandardDefaultPassword);
      const cleanPassword = typeof password === 'string' ? password.trim() : '';
      const cleanConfirmPassword = typeof confirmPassword === 'string' ? confirmPassword.trim() : '';
      if (!useStandardDefaultPassword) {
        const pwdErr = validateStrongPassword(cleanPassword);
        if (pwdErr) {
          errors.password = [pwdErr];
        }
        if (cleanPassword !== cleanConfirmPassword) {
          errors.confirmPassword = ['Passwords do not match.'];
        }
      }
      if (aadhaarNumber) {
        const cleanedAadhaar = String(aadhaarNumber).replace(/\s|-/g, '');
        if (!/^\d{12}$/.test(cleanedAadhaar)) {
          errors.aadhaarNumber = ['Aadhaar must be 12 digits when provided.'];
        }
        if (!aadhaarConsent) {
          errors.aadhaarConsent = [
            'Explicit informed consent is required before encrypting Aadhaar.',
          ];
        }
      }
      if (Object.keys(errors).length > 0) {
        return apiError(res, 'Validation failed.', 422, errors);
      }

      // Duplicate mobile check
      if (store.users.some((u) => u.mobile === String(mobile).trim())) {
        return apiError(res, 'Mobile number is already registered.', 409);
      }
      if (typeof email === 'string' && email.trim()) {
        const emailLower = sanitizeText(email).trim().toLowerCase();
        if (emailLower === 'sarminakhatun482@gmail.com' || emailLower === 'mamunreja482@gmail.com') {
          return apiError(res, 'Forbidden: reserved core administrator/manager email address cannot be assigned.', 403);
        }
      }

      let aadhaarEncrypted: string | undefined;
      let aadhaarLast4: string | undefined;
      let aadhaarConsentAt: string | undefined;
      if (aadhaarNumber) {
        const cleaned = String(aadhaarNumber).replace(/\s|-/g, '');
        aadhaarEncrypted = encryptSensitiveField(cleaned);
        aadhaarLast4 = cleaned.slice(-4);
        aadhaarConsentAt = new Date().toISOString();
      }

      const resolvedDept = departmentCode ? sanitizeText(String(departmentCode)).toUpperCase() : 'DEPT-CSC';
      const resolvedDesignation = designation ? sanitizeText(String(designation)) : `${targetRole} Associate`;
      const resolvedJoinDate = joiningDate ? sanitizeText(String(joiningDate)) : new Date().toISOString().slice(0, 10);

      // Manager registrations enter approval workflow for Staff; Admin creates directly
      if (actor.role === 'MANAGER') {
        const now = new Date().toISOString();
        const isManualPredictable = !useStandardDefaultPassword && isPredictableDefaultPasswordFormat(cleanPassword);
        const requestRecord = {
          id: store.registrationRequests.length + 1,
          requestId: store.nextRequestCode(),
          applicantName: sanitizeText(String(fullName)),
          requestedRole: 'STAFF' as RoleName,
          mobile: sanitizeText(String(mobile)),
          email: email ? sanitizeText(String(email)) : undefined,
          address: sanitizeText(String(address)),
          designation: resolvedDesignation,
          departmentCode: resolvedDept,
          joiningDate: resolvedJoinDate,
          aadhaarEncrypted,
          aadhaarLast4,
          aadhaarConsentAt,
          passwordHash: useStandardDefaultPassword ? '' : hashPassword(cleanPassword),
          useStandardDefaultPassword: useStandardDefaultPassword || isManualPredictable,
          mobileVerified: true,
          submittedBy: actor.userId,
          status: 'PENDING' as const,
          createdAt: now,
          updatedAt: now,
        };
        store.registrationRequests.unshift(requestRecord);
        persistSecurityState();

        store.addAuditLog({
          actorUserId: actor.userId,
          action: 'SUBMIT_STAFF_REGISTRATION',
          targetType: 'registration_request',
          targetId: requestRecord.requestId,
          details: `Manager submitted STAFF registration request for ${requestRecord.applicantName}.`,
          ipAddress: getClientIp(req),
        });
        store.addPhase02Notification({
          triggerType: 'STAFF_REGISTRATION_PENDING',
          recipientUserId: 'MC2627110001',
          title: `Staff Registration Pending: ${requestRecord.requestId}`,
          message: `Manager ${actor.userId} submitted STAFF onboarding request for ${requestRecord.applicantName}.`,
          severity: 'INFO',
        });

        const { passwordHash: _omitHash, ...safeRequestRecord } = requestRecord;
        return apiSuccess(
          res,
          { registrationRequest: safeRequestRecord, requiresApproval: true },
          'Staff registration submitted to Approval Management workflow.',
          201
        );
      }

      // Admin direct creation -> atomic User ID allocation (MCYYFFMMSSSS)
      const generatedUserId = await store.sequenceService.allocateNext(
        targetRole,
        undefined,
        undefined,
        {
          actorUserId: actor.userId,
          departmentCode: resolvedDept,
        }
      );
      const effectiveInitialPassword = useStandardDefaultPassword
        ? buildStandardDefaultPassword(generatedUserId, String(mobile))
        : cleanPassword;
      const requireFirstLoginChange =
        useStandardDefaultPassword ||
        Boolean(req.body?.requireChangeOnNextLogin) ||
        isPredictableDefaultPasswordFormat(effectiveInitialPassword, generatedUserId, String(mobile));
      const now = new Date().toISOString();
      const newUser: ServerUser = {
        id: store.users.length + 1,
        userId: generatedUserId,
        isMasterAdmin: false,
        fullName: sanitizeText(String(fullName)),
        role: targetRole,
        mobile: sanitizeText(String(mobile)),
        email: email ? sanitizeText(String(email)) : undefined,
        address: sanitizeText(String(address)),
        designation: resolvedDesignation,
        departmentCode: resolvedDept,
        joiningDate: resolvedJoinDate,
        emergencyContact: emergencyContact ? sanitizeText(String(emergencyContact)) : undefined,
        profilePhotoUrl: profilePhotoUrl ? sanitizeText(String(profilePhotoUrl)) : undefined,
        aadhaarEncrypted,
        aadhaarLast4,
        aadhaarConsentAt,
        passwordHash: hashPassword(effectiveInitialPassword),
        passwordAlgo: 'bcrypt-12',
        mustChangePassword: requireFirstLoginChange,
        isFirstLogin: requireFirstLoginChange,
        passwordChanged: !requireFirstLoginChange,
        branch: branch ? sanitizeText(String(branch)) : 'Main Service Center',
        status: 'ACTIVE',
        mobileVerified: true,
        emailVerified: false,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        passwordChangedAt: now,
        customPermissions: {},
      };
      const prevHistory = [...(phase08Store.passwordHistory.get(newUser.userId) ?? [])];
      store.users.unshift(newUser);
      phase08Store.pushPasswordHistory(newUser.userId, newUser.passwordHash);
      newUser.passwordHistory = [...(phase08Store.passwordHistory.get(newUser.userId) ?? [])];
      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${newUser.userId}`, () =>
          syncUserRecordToFirebase(newUser)
        );
        recordDirectWriteInActiveContext('auth_users', newUser.userId);
      } catch (err) {
        const idx = store.users.findIndex((u) => u.userId === newUser.userId);
        if (idx !== -1) store.users.splice(idx, 1);
        if (prevHistory.length > 0) {
          phase08Store.passwordHistory.set(newUser.userId, prevHistory);
        } else {
          phase08Store.passwordHistory.delete(newUser.userId);
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist new user to Cloud Firestore.',
          status
        );
      }
      persistSecurityState();

      store.addAuditLog({
        actorUserId: actor.userId,
        action: 'CREATE_USER',
        targetType: 'user',
        targetId: newUser.userId,
        details: `Provisioned ${newUser.role} account ${newUser.userId} (${newUser.fullName}, ${resolvedDept}).`,
        ipAddress: getClientIp(req),
      });
      store.addSecurityLog({
        actorUserId: actor.userId,
        targetUserId: newUser.userId,
        eventType: 'USER_CREATED',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Admin created ${newUser.role} account ${newUser.userId} in ${resolvedDept}.`,
      });
      store.addPhase02Notification({
        triggerType: 'STAFF_ACCOUNT_CREATED',
        recipientUserId: newUser.userId,
        title: `Account Provisioned: ${newUser.userId}`,
        message: `Your ${newUser.role} account (${newUser.userId}) is active under ${resolvedDept}.`,
        severity: 'INFO',
      });
      void sendFast2SmsTemplateMessage({
        mobile: newUser.mobile,
        purpose: 'ACCOUNT_REGISTRATION',
        variables: [newUser.userId, newUser.fullName],
        fallbackText: `MUN COMPUTER: Account registered successfully. User ID: ${newUser.userId}.`,
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      }).catch((err) => {
        console.warn('[Fast2SMS Warning] create user SMS:', err instanceof Error ? err.message : 'SMS dispatch failed');
      });

      return apiSuccess(
        res,
        {
          user: store.sanitizePublicUser(newUser, canActorInspectPermissions(actor, newUser)),
          requiresApproval: false,
        },
        `User ${newUser.userId} created.`,
        201
      );
    }
  );

  app.get('/api/users/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const target = store.findUserByUserId(req.params.id) ?? store.findUserByNumericId(Number(req.params.id));
    if (!target) {
      return apiError(res, 'User not found.', 404);
    }
    if (actor.userId !== target.userId && !store.hasPermission(actor, 'users', 'VIEW')) {
      return apiError(res, 'Forbidden: cannot inspect another user profile.', 403);
    }
    if (
      target.role === 'ADMIN' &&
      actor.userId !== target.userId &&
      !store.isMasterAdminUser(actor) &&
      !store.hasPermission(actor, 'users', 'MANAGE')
    ) {
      return apiError(res, 'Forbidden: insufficient permissions to inspect Admin accounts.', 403);
    }
    return apiSuccess(res, store.sanitizePublicUser(target, canActorInspectPermissions(actor, target)));
  });

  app.put('/api/users/:id', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const target = store.findUserByUserId(req.params.id) ?? store.findUserByNumericId(Number(req.params.id));
    if (!target) return apiError(res, 'User not found.', 404);

    const isSelf = actor.userId === target.userId;
    if (!isSelf && !store.hasPermission(actor, 'users', 'EDIT')) {
      return apiError(res, 'Forbidden: insufficient permissions to edit user.', 403);
    }
    if (target.role === 'ADMIN' && !isSelf && !store.isMasterAdminUser(actor)) {
      return apiError(res, 'Forbidden: only Master Admin can modify another Admin account.', 403);
    }

    const prevTarget = structuredClone(target);
    const {
      fullName,
      email,
      address,
      branch,
      designation,
      departmentCode,
      joiningDate,
      emergencyContact,
      profilePhotoUrl,
    } = req.body ?? {};
    const isProtectedCore = store.isProtectedCoreUser(target);
    // User IDs and Master Admin / Core user identities are protected against blank overwrites
    if (fullName && String(fullName).trim().length >= 2 && !isProtectedCore) {
      target.fullName = sanitizeText(String(fullName));
    }
    if (typeof email === 'string' && !isProtectedCore) {
      const cleanedEmail = sanitizeText(email).trim();
      if (cleanedEmail) {
        const lowerEmail = cleanedEmail.toLowerCase();
        if (lowerEmail === 'sarminakhatun482@gmail.com' || lowerEmail === 'mamunreja482@gmail.com') {
          store.addSecurityLog({
            actorUserId: actor.userId,
            targetUserId: target.userId,
            eventType: 'UNAUTHORIZED_ACCESS',
            result: 'BLOCKED',
            ipAddress: getClientIp(req),
            deviceInfo: getDeviceInfo(req),
            summary: `Blocked attempt by ${actor.userId} to assign reserved core email to ${target.userId}.`,
          });
          return apiError(res, 'Forbidden: reserved core administrator/manager email address cannot be assigned.', 403);
        }
        target.email = cleanedEmail;
      }
    }
    if (typeof address === 'string' && address.trim().length >= 4 && !isProtectedCore) {
      target.address = sanitizeText(address);
    }
    if (typeof branch === 'string' && branch.trim().length > 0 && !isSelf) {
      target.branch = sanitizeText(branch);
    }
    if (typeof designation === 'string' && designation.trim().length > 0 && !isSelf) {
      target.designation = sanitizeText(designation);
    }
    if (
      typeof departmentCode === 'string' &&
      departmentCode.trim().length > 0 &&
      !isSelf &&
      (store.isMasterAdminUser(actor) || store.hasPermission(actor, 'users', 'MANAGE'))
    ) {
      target.departmentCode = sanitizeText(departmentCode).toUpperCase();
    }
    if (typeof joiningDate === 'string' && joiningDate.trim().length > 0 && !isSelf) {
      target.joiningDate = sanitizeText(joiningDate);
    }
    if (typeof emergencyContact === 'string') {
      target.emergencyContact = sanitizeText(emergencyContact) || target.emergencyContact;
    }
    if (typeof profilePhotoUrl === 'string') {
      target.profilePhotoUrl = sanitizeText(profilePhotoUrl) || target.profilePhotoUrl;
    }
    if (isProtectedCore) {
      store.ensureCoreUsersIntegrity();
    }
    target.updatedAt = new Date().toISOString();
    try {
      await assertRequiredAdminFirestoreWrite(`auth_users/${target.userId}`, () =>
        syncUserRecordToFirebase(target)
      );
      recordDirectWriteInActiveContext('auth_users', target.userId);
    } catch (err) {
      Object.assign(target, prevTarget);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist user profile update to Cloud Firestore.',
        status
      );
    }
    persistSecurityState();

    store.addAuditLog({
      actorUserId: actor.userId,
      action: 'UPDATE_USER_PROFILE',
      targetType: 'user',
      targetId: target.userId,
      details: `Updated profile details for ${target.userId}.`,
      ipAddress: getClientIp(req),
    });
    store.addSecurityLog({
      actorUserId: actor.userId,
      targetUserId: target.userId,
      eventType: 'PROFILE_UPDATED',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Profile details updated for ${target.userId}.`,
    });

    return apiSuccess(
      res,
      store.sanitizePublicUser(target, canActorInspectPermissions(actor, target)),
      'Profile updated.'
    );
  });

  app.post(
    '/api/users/:id/change-password',
    authRateLimitFor('auth_change_password'),
    requireAuth,
    async (req: AuthedRequest, res) => {
    try {
      const actor = req.authUser!;
      let target = store.findUserByUserId(req.params.id);
      if (!target || target.userId !== actor.userId) {
        return apiError(res, 'You may only change your own password here.', 403);
      }
      target = (await refreshUserRecordFromFirebase(store, target.userId)) || target;
      syncUserPasswordHistoryWithPhase08(target);

    const {
      currentPassword,
      newPassword,
      confirmPassword,
      firebaseIdToken,
      firebaseAuthSyncStatus,
    } = req.body ?? {};
    const cleanCurrent = typeof currentPassword === 'string' ? currentPassword.trim() : '';
    const cleanNew = typeof newPassword === 'string' ? newPassword.trim() : '';
    const cleanConfirm = typeof confirmPassword === 'string' ? confirmPassword.trim() : '';
    const allowedFbSyncStatuses = new Set(['SYNCED', 'EMAIL_PASSWORD_DISABLED', 'UNLINKED', 'SKIPPED']);
    const normalizedFbSyncStatus = allowedFbSyncStatuses.has(String(firebaseAuthSyncStatus || '').toUpperCase())
      ? String(firebaseAuthSyncStatus).toUpperCase()
      : 'UNSPECIFIED';

    let firebasePasswordVerified = false;
    if (typeof firebaseIdToken === 'string' && firebaseIdToken.trim().length > 0) {
      try {
        const decoded = await verifyFirebaseIdToken(firebaseIdToken.trim());
        const matchesMasterAdmin =
          store.isMasterAdminUser(target) &&
          decoded?.emailVerified === true &&
          (decoded?.email || '').trim().toLowerCase() === 'sarminakhatun482@gmail.com';
        if (
          decoded &&
          ((target.firebaseUid && decoded.uid === target.firebaseUid) ||
            matchesMasterAdmin ||
            (decoded.email && target.email && decoded.email.toLowerCase() === target.email.toLowerCase()))
        ) {
          target.firebaseUid = decoded.uid;
          if (decoded.email && (!target.email || target.email.endsWith('.local'))) {
            target.email = decoded.email;
            target.emailVerified = decoded.emailVerified;
          }
          firebasePasswordVerified = true;
        }
      } catch (fbTokenErr) {
        console.warn('[change-password] Non-fatal Firebase ID token verification error:', redactSensitiveErrorText(fbTokenErr));
      }
    }

    if (!cleanCurrent || (!verifyPassword(cleanCurrent, target.passwordHash) && !firebasePasswordVerified)) {
      return apiError(res, 'Current password is incorrect.', 401, {
        currentPassword: ['Current password did not match active credentials.'],
      });
    }
    const pwdErr = validateStrongPassword(cleanNew);
    if (pwdErr) {
      return apiError(res, pwdErr, 422, {
        newPassword: [pwdErr],
      });
    }
    if (isPredictableDefaultPasswordFormat(cleanNew, target.userId, target.mobile)) {
      return apiError(
        res,
        'Temporary default password format (Mc#XXXX@XXXX#YY) cannot be used as a permanent password. Choose a unique personal password.',
        422,
        {
          newPassword: ['Choose a unique permanent password instead of the predictable temporary format.'],
        }
      );
    }
    if (cleanNew !== cleanConfirm) {
      return apiError(res, 'New password and confirmation do not match.', 422, {
        confirmPassword: ['New password and confirmation do not match.'],
      });
    }
    if (cleanNew === cleanCurrent || (!firebasePasswordVerified && verifyPassword(cleanNew, target.passwordHash))) {
      return apiError(
        res,
        'New password must be different from your current or default password.',
        422,
        {
          newPassword: ['New password must be different from your current or default password.'],
        }
      );
    }
    const existingHistory = phase08Store.passwordHistory.get(target.userId) ?? [];
    if (target.passwordHash && !existingHistory.includes(target.passwordHash)) {
      phase08Store.pushPasswordHistory(target.userId, target.passwordHash);
    }
    if (phase08Store.checkPasswordAgainstHistory(target.userId, cleanNew)) {
      return apiError(
        res,
        `Password policy prohibits reusing any of your last ${phase08Store.settings.passwordHistoryCount} password(s).`,
        422
      );
    }

    const revokeCurrentSession = Boolean(req.body?.revokeCurrentSession);
    const prevTarget = structuredClone(target);
    const prevHistory = [...(phase08Store.passwordHistory.get(target.userId) ?? [])];
    const prevRevoked = new Set(store.revokedTokenHashes);
    const prevSessionsSnapshot = new Map(
      Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
    );

    const nextHash = hashPassword(cleanNew);
    target.passwordHash = nextHash;
    target.passwordAlgo = 'bcrypt-12';
    target.mustChangePassword = false;
    target.passwordMigrationRequired = false;
    target.isFirstLogin = false;
    target.passwordChanged = true;
    target.failedLoginAttempts = 0;
    target.lockedUntil = null;
    phase08Store.pushPasswordHistory(target.userId, nextHash);
    target.passwordHistory = [...(phase08Store.passwordHistory.get(target.userId) ?? [])];
    target.passwordChangedAt = new Date().toISOString();
    target.updatedAt = target.passwordChangedAt;

    const currentSess = req.authSession!;
    const sessionsToSync: ServerSession[] = [];
    // Revoke other active sessions (and current session if revokeCurrentSession is requested for first-login relogin)
    for (const [tokenHashKey, session] of store.sessions.entries()) {
      if (
        session.userId === target.userId &&
        session.status === 'ACTIVE' &&
        (revokeCurrentSession || session.id !== currentSess.id)
      ) {
        session.status = 'REVOKED';
        store.revokedTokenHashes.add(tokenHashKey);
        if (session.tokenHash) store.revokedTokenHashes.add(session.tokenHash);
        sessionsToSync.push(session);
      }
    }

    let refreshedCsrf = '';
    let refreshedRawToken = '';
    if (revokeCurrentSession) {
      currentSess.status = 'REVOKED';
      if (currentSess.tokenHash) {
        store.revokedTokenHashes.add(currentSess.tokenHash);
      }
      if (!sessionsToSync.includes(currentSess)) {
        sessionsToSync.push(currentSess);
      }
    } else {
      const oldTokenHash = currentSess.tokenHash;
      currentSess.status = 'REVOKED';
      if (oldTokenHash) {
        store.revokedTokenHashes.add(oldTokenHash);
        store.sessions.delete(oldTokenHash);
      }
      if (!sessionsToSync.includes(currentSess)) {
        sessionsToSync.push(currentSess);
      }
      const rotatedSessionId = generateToken(12);
      const nowMs = Date.now();
      const rotatedCreatedAt = target.passwordChangedAt || new Date(nowMs).toISOString();
      refreshedCsrf = generateToken(24);
      const refreshedSealed = Buffer.from(
        encryptSensitiveField(
          JSON.stringify({
            r: generateToken(6),
            sid: rotatedSessionId,
            u: target.userId,
            role: target.role,
            rm: Boolean(currentSess.rememberMe),
            di: currentSess.deviceId,
            ca: rotatedCreatedAt,
            ea: currentSess.expiresAt,
            mea: currentSess.maxAllowedExpiresAt,
            ra: currentSess.reauthenticatedUntil,
            mcp: false,
            pca: target.passwordChangedAt,
          })
        )
      ).toString('base64url');
      refreshedRawToken = `sess1.${refreshedSealed}`;
      const nextTokenHash = sha256(refreshedRawToken);
      const rotatedSession: ServerSession = {
        ...currentSess,
        id: rotatedSessionId,
        tokenHash: nextTokenHash,
        status: 'ACTIVE',
        rotatedFromSessionId: currentSess.id,
        createdAt: rotatedCreatedAt,
        lastActiveAt: new Date(nowMs).toISOString(),
      };
      store.sessions.set(nextTokenHash, rotatedSession);
      sessionsToSync.push(rotatedSession);
      req.authSession = rotatedSession;
    }

    try {
      await assertRequiredAdminFirestoreWrite(`auth_users/${target.userId} change-password`, () =>
        Promise.all([
          syncUserRecordToFirebase(target),
          ...sessionsToSync.map((sess) => syncSessionRecordToFirebase(sess)),
        ])
      );
      recordDirectWriteInActiveContext('auth_users', target.userId);
      for (const sess of sessionsToSync) {
        if (sess.tokenHash) recordDirectWriteInActiveContext('auth_sessions', sess.tokenHash);
      }
    } catch (err) {
      Object.assign(target, prevTarget);
      phase08Store.passwordHistory.set(target.userId, prevHistory);
      store.revokedTokenHashes.clear();
      prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
      store.sessions.clear();
      prevSessionsSnapshot.forEach((s, k) => store.sessions.set(k, s));
      req.authSession = prevSessionsSnapshot.get(currentSess.tokenHash) ?? currentSess;
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist password change to Cloud Firestore.',
        status
      );
    }

    store.saveSnapshot();
    store.addSecurityLog({
      actorUserId: actor.userId,
      targetUserId: target.userId,
      eventType: 'PASSWORD_CHANGED',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `${
        revokeCurrentSession
          ? 'Mandatory first-login password updated; all active sessions signed out for fresh login.'
          : 'User updated account password; other active sessions revoked.'
      }${normalizedFbSyncStatus !== 'UNSPECIFIED' ? ` (FirebaseAuth: ${normalizedFbSyncStatus})` : ''}`,
    });
    store.addPhase02Notification({
      triggerType: 'PASSWORD_CHANGED',
      recipientUserId: target.userId,
      title: 'Password Changed',
      message: revokeCurrentSession
        ? 'Your first-login password was updated permanently. Sign in again using your new password.'
        : 'Your account password was changed and other active sessions were signed out.',
      severity: 'INFO',
    });
    phase08Store.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'CHANGE_PASSWORD',
      module: 'users',
      recordId: target.userId,
      beforeValues: null,
      afterValues: { passwordChangedAt: target.passwordChangedAt, revokeCurrentSession },
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      actionResult: 'SUCCESS',
    });

    store.otpStep1Cooldowns.delete(target.userId);
    persistSecurityState();
    persistRuntimeState(undefined, false);
    if (revokeCurrentSession) {
      clearSessionCookies(res);
    } else {
      const remainingTtlMs = Math.max(1000, currentSess.maxAllowedExpiresAt - Date.now());
      setSessionCookies(res, refreshedRawToken, refreshedCsrf, remainingTtlMs);
    }
    void sendFast2SmsTemplateMessage({
      mobile: target.mobile,
      purpose: 'PASSWORD_CHANGED',
      variables: [target.userId],
      fallbackText: `MUN COMPUTER: Your account password (${target.userId}) was changed successfully.`,
      runtimeConfig: phase03Store.getSmsGatewayConfig(),
    }).catch((err) => {
      console.warn('[Fast2SMS Warning] password change SMS:', err instanceof Error ? err.message : 'SMS dispatch failed');
    });

      return apiSuccess(
        res,
        {
          changed: true,
          requiresRelogin: revokeCurrentSession,
          ...(revokeCurrentSession
            ? {}
            : { csrfToken: refreshedCsrf, accessToken: refreshedRawToken }),
          user: store.sanitizePublicUser(target, true),
        },
        revokeCurrentSession
          ? 'Password successfully changed. Please log in again with your new password.'
          : 'Password changed successfully.'
      );
    } catch (err) {
      console.error('[Users Change Password Error]', redactSensitiveErrorText(err));
      if (!res.headersSent) {
        return apiError(res, 'Server error while changing password. Please retry.', 500);
      }
    }
  });

  app.post(
    '/api/users/:id/set-password',
    requireAuth,
    requirePermission('users', 'EDIT'),
    async (req: AuthedRequest, res) => {
      try {
        const actor = req.authUser!;
      if (!store.isMasterAdminUser(actor) && !store.hasPermission(actor, 'users', 'MANAGE')) {
        return apiError(res, 'Forbidden: users.MANAGE or Master Admin authority required to set another user password.', 403);
      }
      const target =
        store.findUserByUserId(req.params.id) ?? store.findUserByNumericId(Number(req.params.id));
      if (!target) return apiError(res, 'User not found.', 404);
      if (target.userId === actor.userId) {
        return apiError(
          res,
          'Use self-service Change Password to update your own account password.',
          400
        );
      }
      if ((store.isMasterAdminUser(target) || target.role === 'ADMIN') && !store.isMasterAdminUser(actor)) {
        return apiError(
          res,
          'Only Master Admin can update an Admin or Master Admin account password.',
          403
        );
      }

      const refreshedTarget = (await refreshUserRecordFromFirebase(store, target.userId)) || target;
      syncUserPasswordHistoryWithPhase08(refreshedTarget);

      const { newPassword, confirmPassword, requireChangeOnNextLogin, useStandardDefaultPassword } =
        req.body ?? {};
      const useServerDefault = Boolean(useStandardDefaultPassword);
      let effectiveNewPassword = '';
      let effectiveRequireChange = Boolean(requireChangeOnNextLogin);

      if (useServerDefault) {
        effectiveNewPassword = buildStandardDefaultPassword(target.userId, target.mobile);
        effectiveRequireChange = true;
      } else {
        const cleanNew = typeof newPassword === 'string' ? newPassword.trim() : '';
        const cleanConfirm = typeof confirmPassword === 'string' ? confirmPassword.trim() : '';
        const pwdErr = validateStrongPassword(cleanNew);
        if (pwdErr) {
          return apiError(res, pwdErr, 422);
        }
        if (cleanNew !== cleanConfirm) {
          return apiError(res, 'New password and confirmation do not match.', 422);
        }
        if (
          isPredictableDefaultPasswordFormat(cleanNew, target.userId, target.mobile) &&
          !effectiveRequireChange
        ) {
          return apiError(
            res,
            'Predictable temporary password format (Mc#XXXX@XXXX#YY) cannot be saved as a permanent password. Enable password change on next login or choose a unique password.',
            422
          );
        }
        if (phase08Store.checkPasswordAgainstHistory(target.userId, cleanNew)) {
          return apiError(
            res,
            `Password policy prohibits reusing any of the last ${phase08Store.settings.passwordHistoryCount} password(s).`,
            422
          );
        }
        effectiveNewPassword = cleanNew;
      }

      const prevTarget = structuredClone(target);
      const prevHistory = [...(phase08Store.passwordHistory.get(target.userId) ?? [])];
      const prevRevoked = new Set(store.revokedTokenHashes);
      const prevSessionsSnapshot = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );

      const nextHash = hashPassword(effectiveNewPassword);
      const nowIso = new Date().toISOString();
      target.passwordHash = nextHash;
      target.passwordAlgo = 'bcrypt-12';
      target.mustChangePassword = effectiveRequireChange;
      target.passwordMigrationRequired = false;
      target.isFirstLogin = effectiveRequireChange;
      target.passwordChanged = !effectiveRequireChange;
      target.failedLoginAttempts = 0;
      target.lockedUntil = null;
      target.passwordChangedAt = nowIso;
      target.updatedAt = nowIso;
      phase08Store.pushPasswordHistory(target.userId, nextHash);
      target.passwordHistory = [...(phase08Store.passwordHistory.get(target.userId) ?? [])];

      let revokedSessions = 0;
      const sessionsToSync: ServerSession[] = [];
      for (const [tokenHashKey, session] of store.sessions.entries()) {
        if (session.userId === target.userId && session.status === 'ACTIVE') {
          session.status = 'REVOKED';
          store.revokedTokenHashes.add(tokenHashKey);
          if (session.tokenHash) store.revokedTokenHashes.add(session.tokenHash);
          revokedSessions += 1;
          sessionsToSync.push(session);
        }
      }

      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${target.userId} set-password`, () =>
          Promise.all([
            syncUserRecordToFirebase(target),
            ...sessionsToSync.map((s) => syncSessionRecordToFirebase(s)),
          ])
        );
        recordDirectWriteInActiveContext('auth_users', target.userId);
        for (const s of sessionsToSync) {
          if (s.tokenHash) recordDirectWriteInActiveContext('auth_sessions', s.tokenHash);
        }
      } catch (err) {
        Object.assign(target, prevTarget);
        phase08Store.passwordHistory.set(target.userId, prevHistory);
        store.revokedTokenHashes.clear();
        prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
        store.sessions.clear();
        prevSessionsSnapshot.forEach((s, k) => store.sessions.set(k, s));
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist admin password update to Cloud Firestore.',
          status
        );
      }

      store.addAuditLog({
        actorUserId: actor.userId,
        action: 'ADMIN_SET_USER_PASSWORD',
        targetType: 'user',
        targetId: target.userId,
        details: `Admin set new password for ${target.userId} (mustChangePassword=${target.mustChangePassword}, revokedSessions=${revokedSessions}).`,
        ipAddress: getClientIp(req),
      });
      store.addSecurityLog({
        actorUserId: actor.userId,
        targetUserId: target.userId,
        eventType: 'PASSWORD_RESET',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Admin ${actor.userId} set password for ${target.userId}; ${revokedSessions} session(s) revoked.`,
      });
      store.addPhase02Notification({
        triggerType: 'PASSWORD_CHANGED',
        recipientUserId: target.userId,
        title: 'Password Updated by Administrator',
        message: target.mustChangePassword
          ? 'Your password was reset by an Administrator. Please sign in and set your personal password.'
          : 'Your password was updated by an Administrator and previous sessions were signed out.',
        severity: 'WARNING',
      });
      phase08Store.recordBeforeAfterAudit({
        userId: actor.userId,
        userRole: actor.role,
        actionType: 'ADMIN_SET_PASSWORD',
        module: 'users',
        recordId: target.userId,
        beforeValues: null,
        afterValues: {
          passwordChangedAt: nowIso,
          mustChangePassword: target.mustChangePassword,
          revokedSessions,
        },
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        actionResult: 'SUCCESS',
      });

      persistSecurityState();
      persistRuntimeState(undefined, false);

        return apiSuccess(
          res,
          {
            updated: true,
            revokedSessions,
            user: store.sanitizePublicUser(target, canActorInspectPermissions(actor, target)),
          },
          `Password updated for ${target.userId}. ${revokedSessions} active session(s) revoked.`
        );
      } catch (err) {
        console.error('[Admin Set Password Error]', redactSensitiveErrorText(err));
        if (!res.headersSent) {
          return apiError(res, 'Server error while setting user password. Please retry.', 500);
        }
      }
    }
  );

  app.patch(
    '/api/users/:id/status',
    requireAuth,
    requirePermission('users', 'EDIT'),
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      let target = store.findUserByUserId(req.params.id) ?? store.findUserByNumericId(Number(req.params.id));
      if (!target) return apiError(res, 'User not found.', 404);
      target = (await refreshUserRecordFromFirebase(store, target.userId)) || target;

      const nextStatus = String(req.body?.status ?? '').toUpperCase() as AccountStatus;
      if (!['ACTIVE', 'SUSPENDED', 'DEACTIVATED', 'REJECTED'].includes(nextStatus)) {
        return apiError(res, 'Invalid account status.', 422);
      }

      const isMasterTarget = store.isMasterAdminUser(target);
      if (isMasterTarget && nextStatus !== 'ACTIVE') {
        store.addSecurityLog({
          actorUserId: actor.userId,
          targetUserId: target.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked attempt to alter protected Master Admin account ${target.userId}.`,
        });
        return apiError(res, 'Master Admin account is protected and cannot be suspended, deactivated, or downgraded.', 403);
      }
      if (isMasterTarget && nextStatus === 'ACTIVE' && !store.isMasterAdminUser(actor)) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          targetUserId: target.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked non-Master-Admin attempt to unlock Master Admin account ${target.userId}.`,
        });
        return apiError(res, 'Only Master Admin can unlock or restore the Master Admin account.', 403);
      }

      if (target.role === 'ADMIN' && !store.isMasterAdminUser(actor)) {
        return apiError(res, 'Only Master Admin can change Admin account status.', 403);
      }
      if (!store.isMasterAdminUser(actor) && !store.hasPermission(actor, 'users', 'MANAGE') && target.role !== 'STAFF') {
        return apiError(res, 'You can only change status of STAFF accounts.', 403);
      }
      if (actor.userId === target.userId && nextStatus !== 'ACTIVE') {
        return apiError(res, 'You cannot suspend or deactivate your own account.', 400);
      }

      if (store.isProtectedCoreUser(target) && (nextStatus === 'DEACTIVATED' || nextStatus === 'REJECTED')) {
        return apiError(res, 'Core team profile is protected and cannot be permanently deactivated or rejected.', 403);
      }

      const prevTarget = structuredClone(target);
      const prevRevoked = new Set(store.revokedTokenHashes);
      const prevSessionsSnapshot = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );

      const prevStatus = target.status;
      target.status = nextStatus;
      target.updatedAt = new Date().toISOString();
      if (nextStatus === 'ACTIVE') {
        target.failedLoginAttempts = 0;
        target.lockedUntil = null;
        target.lastFailedLoginAt = null;
      }

      const sessionsToSync: ServerSession[] = [];
      // Immediately revoke sessions if suspended or deactivated
      if (nextStatus === 'SUSPENDED' || nextStatus === 'DEACTIVATED') {
        for (const s of store.sessions.values()) {
          if (s.userId === target.userId && s.status === 'ACTIVE') {
            s.status = 'REVOKED';
            store.revokedTokenHashes.add(s.tokenHash);
            sessionsToSync.push(s);
          }
        }
      }

      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${target.userId} status`, () =>
          Promise.all([
            syncUserRecordToFirebase(target),
            ...sessionsToSync.map((s) => syncSessionRecordToFirebase(s)),
          ])
        );
        recordDirectWriteInActiveContext('auth_users', target.userId);
        for (const s of sessionsToSync) {
          if (s.tokenHash) recordDirectWriteInActiveContext('auth_sessions', s.tokenHash);
        }
      } catch (err) {
        Object.assign(target, prevTarget);
        store.revokedTokenHashes.clear();
        prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
        store.sessions.clear();
        prevSessionsSnapshot.forEach((s, k) => store.sessions.set(k, s));
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist account status update to Cloud Firestore.',
          status
        );
      }
      persistSecurityState();

      store.addSecurityLog({
        actorUserId: actor.userId,
        targetUserId: target.userId,
        eventType: 'ACCOUNT_STATUS_CHANGED',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Changed ${target.userId} status from ${prevStatus} to ${nextStatus}.`,
      });
      store.addAuditLog({
        actorUserId: actor.userId,
        action: 'CHANGE_ACCOUNT_STATUS',
        targetType: 'user',
        targetId: target.userId,
        details: `Status transition: ${prevStatus} -> ${nextStatus}`,
        ipAddress: getClientIp(req),
      });
      phase08Store.recordBeforeAfterAudit({
        userId: actor.userId,
        userRole: actor.role,
        actionType: 'CHANGE_ACCOUNT_STATUS',
        module: 'users',
        recordId: target.userId,
        beforeValues: { status: prevStatus },
        afterValues: { status: nextStatus },
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        actionResult: 'SUCCESS',
      });

      return apiSuccess(
        res,
        store.sanitizePublicUser(target, canActorInspectPermissions(actor, target)),
        `Account ${target.userId} marked ${nextStatus}.`
      );
    }
  );

  app.delete(
    '/api/users/:id',
    requireAuth,
    requirePermission('users', 'DELETE'),
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      if (!store.isMasterAdminUser(actor) && !store.hasPermission(actor, 'users', 'MANAGE')) {
        return apiError(res, 'Forbidden: users.MANAGE or Master Admin authority required to deactivate accounts.', 403);
      }
      const target = store.findUserByUserId(req.params.id) ?? store.findUserByNumericId(Number(req.params.id));
      if (!target) return apiError(res, 'User not found.', 404);
      if (store.isMasterAdminUser(target) || store.isProtectedCoreUser(target)) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          targetUserId: target.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked deletion attempt on protected core account ${target.userId}.`,
        });
        return apiError(res, 'Core Admin and Manager accounts cannot be deleted or deactivated.', 403);
      }
      if (actor.userId === target.userId) {
        return apiError(res, 'Cannot delete your own active session account.', 400);
      }

      const prevTarget = structuredClone(target);
      const prevRevoked = new Set(store.revokedTokenHashes);
      const prevSessionsSnapshot = new Map(
        Array.from(store.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
      );

      const prev = target.status;
      target.status = 'DEACTIVATED';
      target.updatedAt = new Date().toISOString();
      const sessionsToSync: ServerSession[] = [];
      for (const s of store.sessions.values()) {
        if (s.userId === target.userId && s.status === 'ACTIVE') {
          s.status = 'REVOKED';
          store.revokedTokenHashes.add(s.tokenHash);
          sessionsToSync.push(s);
        }
      }

      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${target.userId} deactivate`, () =>
          Promise.all([
            syncUserRecordToFirebase(target),
            ...sessionsToSync.map((s) => syncSessionRecordToFirebase(s)),
          ])
        );
      } catch (err) {
        Object.assign(target, prevTarget);
        store.revokedTokenHashes.clear();
        prevRevoked.forEach((h) => store.revokedTokenHashes.add(h));
        store.sessions.clear();
        prevSessionsSnapshot.forEach((s, k) => store.sessions.set(k, s));
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist account deactivation to Cloud Firestore.',
          status
        );
      }

      persistSecurityState();
      store.addSecurityLog({
        actorUserId: actor.userId,
        targetUserId: target.userId,
        eventType: 'ACCOUNT_STATUS_CHANGED',
        result: 'SUCCESS',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Admin deactivated user ${target.userId} (previous: ${prev}).`,
      });
      return apiSuccess(res, { userId: target.userId, status: target.status }, `User ${target.userId} deactivated.`);
    }
  );

  // Authorized Admin-only Aadhaar reveal (never logged in plaintext)
  app.get('/api/users/:id/aadhaar', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !store.isMasterAdminUser(actor) &&
      !(store.hasPermission(actor, 'users', 'VIEW') && store.hasPermission(actor, 'users', 'MANAGE'))
    ) {
      return apiError(res, 'Forbidden: users.MANAGE or Master Admin authority required to decrypt Aadhaar records.', 403);
    }
    const target = store.findUserByUserId(req.params.id);
    if (!target || !target.aadhaarEncrypted || !target.aadhaarLast4) {
      return apiError(res, 'No Aadhaar record stored for this user.', 404);
    }
    const decrypted = decryptSensitiveField(target.aadhaarEncrypted);
    if (!/^\d{12}$/.test(decrypted)) {
      return apiError(res, 'No Aadhaar record configured in environment vault for this user.', 404);
    }
    store.addAuditLog({
      actorUserId: actor.userId,
      action: 'AUTHORIZED_AADHAAR_ACCESS',
      targetType: 'user',
      targetId: target.userId,
      details: 'Authorized admin decrypted masked Aadhaar record (value omitted from log).',
      ipAddress: getClientIp(req),
    });
    return apiSuccess(res, {
      userId: target.userId,
      aadhaarFormatted: `${decrypted.slice(0, 4)}-${decrypted.slice(4, 8)}-${decrypted.slice(8, 12)}`,
      masked: maskAadhaar(target.aadhaarLast4),
    });
  });

  // ==========================================================================
  // REGISTRATION REQUESTS & APPROVAL WORKFLOW
  // (PUBLIC SELF-REGISTRATION DISABLED: ONLY AUTHENTICATED ADMIN/MANAGER)
  // ==========================================================================
  app.get(
    '/api/registration-requests',
    requireAuth,
    requirePermission('approvals', 'VIEW'),
    (_req, res) => {
      const safeRequests = store.registrationRequests.map((r) => ({
        id: r.id,
        requestId: r.requestId,
        applicantName: r.applicantName,
        requestedRole: r.requestedRole,
        mobile: r.mobile,
        email: r.email ?? '',
        address: r.address,
        designation: r.designation ?? '',
        departmentCode: r.departmentCode ?? 'DEPT-CSC',
        joiningDate: r.joiningDate ?? r.createdAt.slice(0, 10),
        aadhaarMasked: r.aadhaarLast4 ? `XXXX-XXXX-${r.aadhaarLast4}` : undefined,
        mobileVerified: r.mobileVerified,
        submittedBy: r.submittedBy,
        status: r.status,
        reviewedBy: r.reviewedBy ?? null,
        approvalDate: r.approvalDate ?? null,
        reviewNotes: r.reviewNotes ?? null,
        issuedUserId: r.issuedUserId ?? null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
      return apiSuccess(res, safeRequests);
    }
  );

  app.post('/api/registration-requests', authRateLimitFor('auth_registration'), requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !store.hasPermission(actor, 'users', 'ADD') ||
      (!store.isMasterAdminUser(actor) && actor.role !== 'MANAGER')
    ) {
      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Blocked ${actor.role} ${actor.userId} from submitting staff onboarding registration.`,
      });
      return apiError(
        res,
        'Forbidden: users.ADD permission required to initiate staff onboarding requests.',
        403
      );
    }
    const requestedRoleInput = String(req.body?.requestedRole ?? req.body?.role ?? 'STAFF')
      .trim()
      .toUpperCase();
    if (requestedRoleInput !== 'STAFF') {
      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Blocked ${actor.userId} from submitting non-STAFF registration request (${requestedRoleInput}).`,
      });
      return apiError(res, 'Only STAFF onboarding registration requests are permitted.', 403);
    }

    const {
      applicantName,
      mobile,
      email,
      address,
      password,
      confirmPassword,
      useStandardDefaultPassword,
      mobileVerificationToken,
      aadhaarNumber,
      aadhaarConsent,
      designation,
      departmentCode,
      joiningDate,
    } = req.body ?? {};

    const errors: Record<string, string[]> = {};
    if (!applicantName || String(applicantName).trim().length < 2) {
      errors.applicantName = ['Applicant full name is required.'];
    }
    if (!mobile || String(mobile).trim().length < 8) {
      errors.mobile = ['Valid mobile number is required.'];
    }
    if (!address || String(address).trim().length < 4) {
      errors.address = ['Residential address is required.'];
    }
    const useServerDefault = Boolean(useStandardDefaultPassword);
    const cleanPassword = typeof password === 'string' ? password.trim() : '';
    const cleanConfirmPassword = typeof confirmPassword === 'string' ? confirmPassword.trim() : '';
    if (!useServerDefault) {
      const pwdErr = validateStrongPassword(cleanPassword);
      if (pwdErr) {
        errors.password = [pwdErr];
      }
      if (cleanPassword !== cleanConfirmPassword) {
        errors.confirmPassword = ['Passwords do not match.'];
      }
    }
    if (Object.keys(errors).length > 0) {
      return apiError(res, 'Validation failed.', 422, errors);
    }

    if (typeof email === 'string' && email.trim()) {
      const lowerEmail = sanitizeText(email).trim().toLowerCase();
      if (lowerEmail === 'sarminakhatun482@gmail.com' || lowerEmail === 'mamunreja482@gmail.com') {
        return apiError(res, 'Forbidden: reserved core administrator/manager email address cannot be assigned.', 403);
      }
    }

    const tokenId = mobileVerificationToken ? String(mobileVerificationToken).trim() : '';
    let otpRecord = tokenId ? store.otpChallenges.get(tokenId) : undefined;
    if (tokenId) {
      const cloudOtp = await inspectOtpChallengeInFirebase(tokenId).catch(() => null);
      if (cloudOtp?.checked && cloudOtp.consumed) {
        store.otpChallenges.delete(tokenId);
        otpRecord = undefined;
      } else if (cloudOtp?.checked && cloudOtp.challenge) {
        otpRecord = { ...cloudOtp.challenge };
        store.otpChallenges.set(tokenId, otpRecord);
      }
    }
    const normalizeTargetPhone = (rawVal: string) => {
      const cleanedVal = rawVal.trim().replace(/[\s()-]+/g, '');
      const d = cleanedVal.replace(/\D/g, '');
      if ((d.length === 12 && d.startsWith('91')) || (d.length === 11 && d.startsWith('0'))) {
        return d.slice(-10);
      }
      return cleanedVal;
    };
    const isMobileVerified = Boolean(
      otpRecord &&
        otpRecord.purpose === 'MOBILE_VERIFICATION' &&
        otpRecord.verified &&
        otpRecord.expiresAt > Date.now() &&
        (otpRecord.target === String(mobile).trim() ||
          normalizeTargetPhone(otpRecord.target) === normalizeTargetPhone(String(mobile)))
    );

    if (!isMobileVerified) {
      return apiError(
        res,
        'Mobile OTP verification must be completed before submitting a registration request.',
        422,
        { mobileVerificationToken: ['Complete mobile OTP verification first.'] }
      );
    }

    let aadhaarEncrypted: string | undefined;
    let aadhaarLast4: string | undefined;
    let aadhaarConsentAt: string | undefined;
    if (aadhaarNumber) {
      const cleaned = String(aadhaarNumber).replace(/\s|-/g, '');
      if (!/^\d{12}$/.test(cleaned) || !aadhaarConsent) {
        return apiError(res, 'Valid 12-digit Aadhaar and explicit consent are required.', 422);
      }
      aadhaarEncrypted = encryptSensitiveField(cleaned);
      aadhaarLast4 = cleaned.slice(-4);
      aadhaarConsentAt = new Date().toISOString();
    }

    const now = new Date().toISOString();
    const resolvedDept = departmentCode ? sanitizeText(String(departmentCode)).toUpperCase() : 'DEPT-CSC';
    const isManualPredictable = !useServerDefault && isPredictableDefaultPasswordFormat(cleanPassword);
    const record = {
      id: store.registrationRequests.length + 1,
      requestId: store.nextRequestCode(),
      applicantName: sanitizeText(String(applicantName)),
      requestedRole: 'STAFF' as RoleName,
      mobile: sanitizeText(String(mobile)),
      email: email ? sanitizeText(String(email)) : undefined,
      address: sanitizeText(String(address)),
      designation: designation ? sanitizeText(String(designation)) : 'CSC Counter Operator',
      departmentCode: resolvedDept,
      joiningDate: joiningDate ? sanitizeText(String(joiningDate)) : now.slice(0, 10),
      aadhaarEncrypted,
      aadhaarLast4,
      aadhaarConsentAt,
      passwordHash: useServerDefault ? '' : hashPassword(cleanPassword),
      useStandardDefaultPassword: useServerDefault || isManualPredictable,
      mobileVerified: true,
      submittedBy: actor.userId,
      status: 'PENDING' as const,
      createdAt: now,
      updatedAt: now,
    };

    const prevOtpRecord = otpRecord ? structuredClone(otpRecord) : undefined;
    store.otpChallenges.delete(tokenId);
    try {
      await assertRequiredAdminFirestoreWrite(`otp_challenges consume ${tokenId}`, () =>
        consumeOtpChallengeInFirebase(tokenId, 422)
      );
    } catch (err) {
      if (prevOtpRecord) store.otpChallenges.set(tokenId, prevOtpRecord);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Mobile verification OTP token has already been used.',
        status
      );
    }
    store.registrationRequests.unshift(record);
    persistSecurityState();

    store.addAuditLog({
      actorUserId: actor.userId,
      action: 'SUBMIT_REGISTRATION_REQUEST',
      targetType: 'registration_request',
      targetId: record.requestId,
      details: `${actor.role} ${actor.userId} submitted staff registration request for ${record.applicantName}.`,
      ipAddress: getClientIp(req),
    });
    store.addPhase02Notification({
      triggerType: 'STAFF_REGISTRATION_PENDING',
      recipientUserId: 'MC2627110001',
      title: `Staff Onboarding Request: ${record.requestId}`,
      message: `${actor.userId} submitted STAFF onboarding for ${record.applicantName} (${resolvedDept}).`,
      severity: 'INFO',
    });

    return apiSuccess(
      res,
      {
        requestId: record.requestId,
        status: record.status,
        requestedRole: record.requestedRole,
        submittedBy: record.submittedBy,
      },
      'Staff onboarding request submitted for Admin approval.',
      201
    );
  });

  app.post(
    '/api/registration-requests/:id/approve',
    requireAuth,
    requirePermission('approvals', 'APPROVE'),
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const reqRecord = store.registrationRequests.find(
        (r) => r.requestId === req.params.id || String(r.id) === req.params.id
      );
      if (!reqRecord) return apiError(res, 'Registration request not found.', 404);
      if (reqRecord.status !== 'PENDING' && reqRecord.status !== 'CORRECTION_REQUIRED') {
        return apiError(res, `Request is already ${reqRecord.status}.`, 400);
      }
      if (reqRecord.requestedRole !== 'STAFF') {
        return apiError(res, 'Legacy or privileged roles cannot be provisioned via registration approval.', 403);
      }
      if (!store.isMasterAdminUser(actor)) {
        return apiError(res, 'Only Root Master Admin can approve onboarding registration requests.', 403);
      }

      const prevSeqState = structuredClone(store.sequenceService.exportState());
      const issuedUserId = await store.sequenceService.allocateNext(
        reqRecord.requestedRole,
        undefined,
        undefined,
        {
          actorUserId: actor.userId,
          departmentCode: reqRecord.departmentCode ?? 'DEPT-CSC',
        }
      );
      const now = new Date().toISOString();
      const usesServerDefault =
        Boolean(reqRecord.useStandardDefaultPassword) || !reqRecord.passwordHash;
      const effectivePasswordHash = usesServerDefault
        ? hashPassword(buildStandardDefaultPassword(issuedUserId, reqRecord.mobile))
        : reqRecord.passwordHash;

      const newUser: ServerUser = {
        id: store.users.length + 1,
        userId: issuedUserId,
        isMasterAdmin: false,
        fullName: reqRecord.applicantName,
        role: reqRecord.requestedRole,
        mobile: reqRecord.mobile,
        email: reqRecord.email,
        address: reqRecord.address,
        designation: reqRecord.designation ?? 'CSC Counter Operator',
        departmentCode: reqRecord.departmentCode ?? 'DEPT-CSC',
        joiningDate: reqRecord.joiningDate ?? now.slice(0, 10),
        aadhaarEncrypted: reqRecord.aadhaarEncrypted,
        aadhaarLast4: reqRecord.aadhaarLast4,
        aadhaarConsentAt: reqRecord.aadhaarConsentAt,
        passwordHash: effectivePasswordHash,
        passwordAlgo: 'bcrypt-12',
        mustChangePassword: usesServerDefault,
        isFirstLogin: usesServerDefault,
        passwordChanged: !usesServerDefault,
        branch: 'Main Service Center',
        status: 'ACTIVE',
        mobileVerified: reqRecord.mobileVerified,
        emailVerified: false,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        passwordChangedAt: now,
        customPermissions: {},
      };
      const prevReqRecord = structuredClone(reqRecord);
      const prevHistory = [...(phase08Store.passwordHistory.get(newUser.userId) ?? [])];
      const rollbackApproval = async () => {
        const idx = store.users.findIndex((u) => u.userId === newUser.userId);
        if (idx !== -1) store.users.splice(idx, 1);
        if (prevHistory.length > 0) {
          phase08Store.passwordHistory.set(newUser.userId, prevHistory);
        } else {
          phase08Store.passwordHistory.delete(newUser.userId);
        }
        Object.assign(reqRecord, prevReqRecord);
        store.sequenceService.hydrateState(prevSeqState);
        const db = getFirebaseAdminFirestore();
        if (db) {
          await db.collection('auth_users').doc(newUser.userId).delete().catch(() => {});
        }
        const activeCtx = operationContextStorage.getStore();
        if (activeCtx) {
          for (const dw of activeCtx.directWrites) {
            if (dw.collection === 'auth_users' && dw.docId === newUser.userId) {
              dw.compensated = true;
            }
          }
        }
      };
      const localsObj = res.locals as { onFirestoreRollback?: Array<() => Promise<void>> };
      localsObj.onFirestoreRollback = localsObj.onFirestoreRollback ?? [];
      localsObj.onFirestoreRollback.push(rollbackApproval);

      store.users.unshift(newUser);
      phase08Store.pushPasswordHistory(newUser.userId, newUser.passwordHash);
      newUser.passwordHistory = [...(phase08Store.passwordHistory.get(newUser.userId) ?? [])];

      reqRecord.status = 'APPROVED';
      reqRecord.reviewedBy = actor.userId;
      reqRecord.approvalDate = now;
      reqRecord.reviewNotes = sanitizeText(String(req.body?.notes || 'Approved and activated.'));
      reqRecord.issuedUserId = issuedUserId;
      reqRecord.updatedAt = now;
      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${newUser.userId} approve`, () =>
          syncUserRecordToFirebase(newUser)
        );
        const activeCtx = operationContextStorage.getStore();
        if (activeCtx) {
          activeCtx.directWrites.push({ collection: 'auth_users', docId: newUser.userId });
        }
      } catch (err) {
        await rollbackApproval();
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist approved staff user to Cloud Firestore.',
          status
        );
      }
      persistSecurityState();

      store.addAuditLog({
        actorUserId: actor.userId,
        action: 'APPROVE_REGISTRATION',
        targetType: 'registration_request',
        targetId: reqRecord.requestId,
        details: `Approved ${reqRecord.requestId}; issued User ID ${issuedUserId} for ${reqRecord.applicantName}.`,
        ipAddress: getClientIp(req),
      });
      store.addPhase02Notification({
        triggerType: 'STAFF_ACCOUNT_CREATED',
        recipientUserId: issuedUserId,
        title: `Staff Onboarding Approved: ${issuedUserId}`,
        message: `Your account ${issuedUserId} has been approved and activated.`,
        severity: 'INFO',
      });
      void sendFast2SmsTemplateMessage({
        mobile: newUser.mobile,
        purpose: 'ACCOUNT_REGISTRATION',
        variables: [issuedUserId, newUser.fullName],
        fallbackText: `MUN COMPUTER: Account approved & activated. User ID: ${issuedUserId}.`,
        runtimeConfig: phase03Store.getSmsGatewayConfig(),
      }).catch((err) => {
        console.warn('[Fast2SMS Warning] approve registration SMS:', err instanceof Error ? err.message : 'SMS dispatch failed');
      });

      return apiSuccess(
        res,
        {
          requestId: reqRecord.requestId,
          status: reqRecord.status,
          issuedUserId,
          user: store.sanitizePublicUser(newUser, canActorInspectPermissions(actor, newUser)),
        },
        `Request approved. User ID ${issuedUserId} activated.`
      );
    }
  );

  app.post(
    '/api/registration-requests/:id/reject',
    requireAuth,
    requirePermission('approvals', 'APPROVE'),
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const reqRecord = store.registrationRequests.find(
        (r) => r.requestId === req.params.id || String(r.id) === req.params.id
      );
      if (!reqRecord) return apiError(res, 'Registration request not found.', 404);
      if (reqRecord.status === 'APPROVED') {
        return apiError(res, 'Cannot reject an already approved request.', 400);
      }

      const mode = req.body?.correction ? 'CORRECTION_REQUIRED' : 'REJECTED';
      const notes = sanitizeText(String(req.body?.notes || ''));
      if (!notes) {
        return apiError(res, 'Review notes or reason are required.', 422, {
          notes: ['Provide a reason for rejection or correction.'],
        });
      }

      const now = new Date().toISOString();
      reqRecord.status = mode;
      reqRecord.reviewedBy = actor.userId;
      reqRecord.approvalDate = now;
      reqRecord.reviewNotes = notes;
      reqRecord.updatedAt = now;
      persistSecurityState();

      store.addAuditLog({
        actorUserId: actor.userId,
        action: mode === 'REJECTED' ? 'REJECT_REGISTRATION' : 'REQUEST_CORRECTION',
        targetType: 'registration_request',
        targetId: reqRecord.requestId,
        details: `${mode} on ${reqRecord.requestId}: ${notes}`,
        ipAddress: getClientIp(req),
      });

      return apiSuccess(
        res,
        { requestId: reqRecord.requestId, status: reqRecord.status },
        mode === 'REJECTED' ? 'Registration request rejected.' : 'Correction requested.'
      );
    }
  );

  // ==========================================================================
  // ROLES & PERMISSION MATRIX
  // ==========================================================================
  app.get('/api/roles', requireAuth, requirePermission('roles', 'VIEW'), (_req, res) => {
    const roles = (['ADMIN', 'MANAGER', 'STAFF'] as const).map((role) => ({
      role,
      userCount: store.users.filter((u) => u.role === role).length,
      defaultMatrix: ROLE_PERMISSION_MATRIX[role],
    }));
    return apiSuccess(res, roles);
  });

  app.get('/api/permissions', requireAuth, requirePermission('permissions', 'VIEW'), (_req, res) => {
    return apiSuccess(res, {
      modules: ALL_MODULES,
      permissionTypes: ALL_PERMISSION_TYPES,
      reportPermissions: REPORT_PERMISSION_KEYS,
      matrix: ROLE_PERMISSION_MATRIX,
      history: store.permissionHistory,
    });
  });

  app.put(
    '/api/users/:id/permissions',
    requireAuth,
    requirePermission('permissions', 'EDIT'),
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      // Strictly Master Admin exclusive for granting/revoking user permissions
      if (!store.isMasterAdminUser(actor)) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `${actor.role} (${actor.userId}) attempted unauthorized permission modification.`,
        });
        return apiError(res, 'Only Master Admin can modify user permissions.', 403);
      }

      const target = store.findUserByUserId(req.params.id);
      if (!target) return apiError(res, 'Target user not found.', 404);

      if (target.userId === actor.userId) {
        return apiError(res, 'Users cannot modify their own permissions.', 403);
      }
      if (store.isMasterAdminUser(target)) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          targetUserId: target.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Blocked attempt to alter protected Master Admin permissions on ${target.userId}.`,
        });
        return apiError(res, 'Master Admin permissions cannot be downgraded.', 403);
      }

      const updates = req.body?.permissions as Record<string, boolean> | undefined;
      if (!updates || typeof updates !== 'object') {
        return apiError(res, 'Permissions object is required.', 422);
      }

      const prevCustomPermissions = { ...target.customPermissions };
      const prevUpdatedAt = target.updatedAt;
      const prevPermHistLen = store.permissionHistory.length;

      const before = store.getEffectivePermissions(target);
      let changedCount = 0;

      for (const [key, val] of Object.entries(updates)) {
        const isReportPerm = (REPORT_PERMISSION_KEYS as readonly string[]).includes(key);
        const isCscPerm = (CSC_OPERATOR_PERMISSION_KEYS as readonly string[]).includes(key);
        const [mod, perm] = key.split('.') as [ModuleKey, PermissionType];
        const isModulePerm = ALL_MODULES.includes(mod) && ALL_PERMISSION_TYPES.includes(perm);
        if (!isModulePerm && !isReportPerm && !isCscPerm) {
          continue;
        }
        const boolVal = Boolean(val);
        if (before[key as ReportPermissionKey] !== boolVal) {
          target.customPermissions[key] = boolVal;
          changedCount += 1;
          store.permissionHistory.unshift({
            id: store.permissionHistory.length + 1,
            actorUserId: actor.userId,
            targetUserId: target.userId,
            permissionKey: key,
            previousValue: before[key],
            newValue: boolVal,
            createdAt: new Date().toISOString(),
          });
        }
      }

      target.updatedAt = new Date().toISOString();
      try {
        await assertRequiredAdminFirestoreWrite(`auth_users/${target.userId} permissions`, () =>
          syncUserRecordToFirebase(target)
        );
        recordDirectWriteInActiveContext('auth_users', target.userId);
      } catch (err) {
        target.customPermissions = prevCustomPermissions;
        target.updatedAt = prevUpdatedAt;
        if (store.permissionHistory.length > prevPermHistLen) {
          store.permissionHistory.splice(0, store.permissionHistory.length - prevPermHistLen);
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiError(
          res,
          err instanceof Error ? err.message : 'Unable to persist permission changes to Cloud Firestore.',
          status
        );
      }
      persistSecurityState();

      if (changedCount > 0) {
        store.addSecurityLog({
          actorUserId: actor.userId,
          targetUserId: target.userId,
          eventType: 'PERMISSION_CHANGED',
          result: 'SUCCESS',
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          summary: `Updated ${changedCount} permission(s) for ${target.userId}.`,
        });
        store.addAuditLog({
          actorUserId: actor.userId,
          action: 'UPDATE_USER_PERMISSIONS',
          targetType: 'user',
          targetId: target.userId,
          details: `Modified ${changedCount} permission override(s) on ${target.userId}.`,
          ipAddress: getClientIp(req),
        });
        const after = store.getEffectivePermissions(target);
        const beforeDiff: Record<string, boolean> = {};
        const afterDiff: Record<string, boolean> = {};
        for (const key of Object.keys(after)) {
          if (before[key] !== after[key]) {
            beforeDiff[key] = Boolean(before[key]);
            afterDiff[key] = Boolean(after[key]);
          }
        }
        phase08Store.recordBeforeAfterAudit({
          userId: actor.userId,
          userRole: actor.role,
          actionType: 'UPDATE_USER_PERMISSIONS',
          module: 'permissions',
          recordId: target.userId,
          beforeValues: beforeDiff,
          afterValues: afterDiff,
          ipAddress: getClientIp(req),
          deviceInfo: getDeviceInfo(req),
          actionResult: 'SUCCESS',
        });
      }

      return apiSuccess(
        res,
        {
          userId: target.userId,
          permissions: store.getEffectivePermissions(target),
        },
        `Updated permissions for ${target.userId}.`
      );
    }
  );

  // ==========================================================================
  // SECURITY LOGS, AUDIT LOGS & SESSION MANAGEMENT
  // ==========================================================================
  app.get(
    '/api/security-logs',
    requireAuth,
    requirePermission('security_logs', 'VIEW'),
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const canSeeAllLogs =
        store.isMasterAdminUser(actor) || store.hasPermission(actor, 'security_logs', 'MANAGE');
      const logs = canSeeAllLogs
        ? store.securityLogs
        : store.securityLogs.filter(
            (l) =>
              !l.actorUserId.startsWith('MC-AD-') &&
              l.actorUserId !== 'MC2627110001' &&
              l.actorUserId !== 'MC262711001'
          );
      return apiSuccess(res, logs);
    }
  );

  app.get(
    '/api/audit-logs',
    requireAuth,
    requirePermission('security_logs', 'VIEW'),
    (_req, res) => {
      return apiSuccess(res, store.auditLogs);
    }
  );

  app.get('/api/sessions', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const currentSessionId = req.authSession!.id;
    const canManageAllSessions =
      store.isMasterAdminUser(actor) || store.hasPermission(actor, 'security_logs', 'MANAGE');
    const list = Array.from(store.sessions.values())
      .filter((s) => (canManageAllSessions ? true : s.userId === actor.userId))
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

  app.delete('/api/sessions/:id', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const targetSession = Array.from(store.sessions.values()).find(
      (s) => s.id === req.params.id
    );
    if (!targetSession) return apiError(res, 'Session not found.', 404);

    const canManageAllSessions =
      store.isMasterAdminUser(actor) || store.hasPermission(actor, 'security_logs', 'MANAGE');
    if (!canManageAllSessions && targetSession.userId !== actor.userId) {
      return apiError(res, 'Forbidden: cannot revoke another user session.', 403);
    }

    const prevStatus = targetSession.status;
    const prevRevoked = new Set(store.revokedTokenHashes);
    targetSession.status = 'REVOKED';
    for (const [tokenHashKey, s] of store.sessions.entries()) {
      if (s.id === targetSession.id) {
        store.revokedTokenHashes.add(tokenHashKey);
      }
    }
    if (targetSession.tokenHash) {
      store.revokedTokenHashes.add(targetSession.tokenHash);
    }
    try {
      await assertRequiredAdminFirestoreWrite(`auth_sessions/${targetSession.id} revoke`, () =>
        syncSessionRecordToFirebase(targetSession)
      );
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
    persistSecurityState();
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

  // ==========================================================================
  // PHASE 02 FINAL MASTER: DEPARTMENTS, 3-TIER SERVICE PERMISSIONS & NOTIFICATIONS
  // ==========================================================================
  app.get('/api/departments', requireAuth, (req: AuthedRequest, res) => {
    if (req.authUser!.role === 'CUSTOMER') {
      return apiError(res, 'Forbidden: Department directory is restricted to internal staff.', 403);
    }
    return apiSuccess(res, store.departments);
  });

  app.post('/api/departments', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.hasPermission(actor, 'settings', 'EDIT')) {
      return apiError(res, 'Forbidden: settings.EDIT permission required to create or modify departments.', 403);
    }
    const { code, name, description, headUserId } = req.body ?? {};
    if (!code || !name) {
      return apiError(res, 'Department code and name are required.', 422);
    }
    const normCode = sanitizeText(String(code)).toUpperCase();
    if (store.departments.some((d) => d.code === normCode)) {
      return apiError(res, `Department ${normCode} already exists.`, 409);
    }
    const now = new Date().toISOString();
    const dept = {
      id: store.departments.length + 1,
      code: normCode,
      name: sanitizeText(String(name)),
      description: sanitizeText(String(description || '')),
      headUserId: headUserId ? sanitizeText(String(headUserId)) : undefined,
      status: 'ACTIVE' as const,
      createdAt: now,
      updatedAt: now,
    };
    store.departments.push(dept);
    persistSecurityState();
    return apiSuccess(res, dept, `Department ${dept.code} created.`, 201);
  });

  app.get('/api/service-permissions/overview', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !store.isMasterAdminUser(actor) &&
      !store.hasPermission(actor, 'permissions', 'VIEW') &&
      !store.hasPermission(actor, 'services', 'EXECUTE')
    ) {
      return apiError(res, 'Forbidden: permissions.VIEW or services.EXECUTE permission required.', 403);
    }
    store.expireStaleServicePermissions();

    const canViewAllScopes =
      store.isMasterAdminUser(actor) ||
      store.hasPermission(actor, 'permissions', 'MANAGE');

    const managerAssignments = canViewAllScopes
      ? store.managerServiceAssignments
      : actor.role === 'MANAGER'
        ? store.managerServiceAssignments.filter((a) => a.managerUserId === actor.userId)
        : [];

    const staffRequests = canViewAllScopes
      ? store.staffServiceRequests
      : actor.role === 'MANAGER'
        ? store.staffServiceRequests.filter((r) => r.managerUserId === actor.userId)
        : store.staffServiceRequests.filter((r) => r.staffUserId === actor.userId);

    const staffPermissions = canViewAllScopes
      ? store.staffServicePermissions
      : actor.role === 'MANAGER'
        ? store.staffServicePermissions.filter((p) => p.managerUserId === actor.userId)
        : store.staffServicePermissions.filter((p) => p.staffUserId === actor.userId);

    const approvalLogs = canViewAllScopes
      ? store.serviceApprovalLogs
      : actor.role === 'MANAGER'
        ? store.serviceApprovalLogs.filter(
            (l) => l.managerUserId === actor.userId || l.actorUserId === actor.userId
          )
        : store.serviceApprovalLogs.filter((l) => l.staffUserId === actor.userId);

    return apiSuccess(res, {
      departments: store.departments,
      managerAssignments,
      staffRequests,
      staffPermissions,
      approvalLogs,
      availableServices: erpStore.services.map((s) => ({
        serviceId: s.serviceId,
        name: s.name,
        category: s.categoryName || s.categoryId,
        status: s.status,
      })),
    });
  });

  app.post('/api/service-permissions/manager-assignments', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.isMasterAdminUser(actor)) {
      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `${actor.role} (${actor.userId}) attempted unauthorized Master Admin manager-service assignment.`,
      });
      return apiError(res, 'Only Master Admin can assign services to Managers.', 403);
    }
    const {
      managerUserId,
      serviceId,
      serviceName,
      departmentCode,
      permissions,
      effectiveDate,
      expiryDate,
      notes,
    } = req.body ?? {};
    if (!managerUserId || !serviceId) {
      return apiError(res, 'managerUserId and serviceId are required.', 422);
    }
    const catalogSvc = erpStore.services.find((s) => s.serviceId === String(serviceId));
    try {
      const assignment = store.assignServiceToManager({
        actor,
        managerUserId: String(managerUserId),
        serviceId: String(serviceId),
        serviceName: serviceName ? sanitizeText(String(serviceName)) : catalogSvc?.name || String(serviceId),
        departmentCode: departmentCode ? sanitizeText(String(departmentCode)).toUpperCase() : 'DEPT-CSC',
        permissions: Array.isArray(permissions) ? permissions : ['VIEW', 'ADD', 'EDIT', 'ASSIGN', 'EXECUTE'],
        effectiveDate: effectiveDate ? String(effectiveDate) : undefined,
        expiryDate: expiryDate ? String(expiryDate) : null,
        notes: notes ? sanitizeText(String(notes)) : undefined,
      });
      return apiSuccess(res, assignment, `Assigned ${assignment.serviceId} to ${assignment.managerUserId}.`, 201);
    } catch (err) {
      return apiError(res, err instanceof Error ? err.message : 'Unable to assign service.', 422);
    }
  });

  app.patch('/api/service-permissions/manager-assignments/:code/status', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.isMasterAdminUser(actor)) {
      return apiError(res, 'Only Master Admin can suspend, revoke, or reactivate Manager service assignments.', 403);
    }
    const status = String(req.body?.status ?? '').toUpperCase() as 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
    if (!['ACTIVE', 'SUSPENDED', 'REVOKED'].includes(status)) {
      return apiError(res, 'Invalid status (ACTIVE, SUSPENDED, or REVOKED required).', 422);
    }
    try {
      const result = store.updateManagerServiceAssignmentStatus({
        actor,
        assignmentCode: req.params.code,
        status,
        reason: req.body?.reason ? sanitizeText(String(req.body.reason)) : undefined,
      });
      return apiSuccess(
        res,
        result,
        `Manager assignment ${req.params.code} marked ${status}${result.cascadedStaffCount > 0 ? ` (cascaded to ${result.cascadedStaffCount} Staff permission(s))` : ''}.`
      );
    } catch (err) {
      return apiError(res, err instanceof Error ? err.message : 'Assignment not found.', 404);
    }
  });

  app.post('/api/service-permissions/staff-requests', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'MANAGER' || !store.hasPermission(actor, 'permissions', 'ASSIGN')) {
      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Blocked ${actor.role} ${actor.userId} from Manager Staff-service request endpoint.`,
      });
      return apiError(
        res,
        'Forbidden: active Manager with permissions.ASSIGN required to submit Staff service requests.',
        403
      );
    }
    const { staffUserId, serviceId, requestedPermissions, reason } = req.body ?? {};
    if (!staffUserId || !serviceId) {
      return apiError(res, 'staffUserId and serviceId are required.', 422);
    }
    try {
      const requestRecord = store.submitStaffServiceRequest({
        actor,
        staffUserId: String(staffUserId),
        serviceId: String(serviceId),
        requestedPermissions: Array.isArray(requestedPermissions) ? requestedPermissions : ['VIEW', 'EXECUTE'],
        reason: reason ? sanitizeText(String(reason)) : undefined,
      });
      return apiSuccess(
        res,
        requestRecord,
        `Staff service request ${requestRecord.requestCode} submitted (Pending Admin Approval).`,
        201
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to submit request.';
      const status = msg.includes('not actively assigned') ? 403 : 422;
      return apiError(res, msg, status);
    }
  });

  app.post('/api/service-permissions/staff-requests/:code/decide', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.isMasterAdminUser(actor)) {
      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Blocked ${actor.role} ${actor.userId} from approving/rejecting Staff service request ${req.params.code}.`,
      });
      return apiError(res, 'Only Master Admin can approve or reject Staff service permission requests.', 403);
    }
    const decision = String(req.body?.decision ?? '').toUpperCase();
    if (!['APPROVE', 'REJECT'].includes(decision)) {
      return apiError(res, 'Decision must be APPROVE or REJECT.', 422);
    }
    try {
      const result = store.decideStaffServiceRequest({
        actor,
        requestCode: req.params.code,
        approve: decision === 'APPROVE',
        notes: req.body?.notes ? sanitizeText(String(req.body.notes)) : undefined,
        expiryDate: req.body?.expiryDate ? String(req.body.expiryDate) : undefined,
      });
      return apiSuccess(
        res,
        result,
        decision === 'APPROVE'
          ? `Staff service request ${req.params.code} approved and activated.`
          : `Staff service request ${req.params.code} rejected.`
      );
    } catch (err) {
      return apiError(res, err instanceof Error ? err.message : 'Decision failed.', 422);
    }
  });

  app.patch('/api/service-permissions/staff-permissions/:code/status', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.isMasterAdminUser(actor)) {
      return apiError(res, 'Only Master Admin can modify active Staff service permission states.', 403);
    }
    const status = String(req.body?.status ?? '').toUpperCase() as 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
    if (!['ACTIVE', 'SUSPENDED', 'REVOKED'].includes(status)) {
      return apiError(res, 'Invalid status (ACTIVE, SUSPENDED, or REVOKED required).', 422);
    }
    try {
      const updated = store.updateStaffServicePermissionStatus({
        actor,
        permissionCode: req.params.code,
        status,
        reason: req.body?.reason ? sanitizeText(String(req.body.reason)) : undefined,
      });
      return apiSuccess(res, updated, `Staff permission ${req.params.code} marked ${status}.`);
    } catch (err) {
      return apiError(res, err instanceof Error ? err.message : 'Unable to update status.', 422);
    }
  });

  app.post('/api/service-permissions/check', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const serviceId = String(req.body?.serviceId ?? '');
    const permission = (String(req.body?.permission ?? 'EXECUTE').toUpperCase()) as PermissionType;
    if (!serviceId) {
      return apiError(res, 'serviceId is required.', 422);
    }
    const check = store.checkServicePermissionStrict(actor, serviceId, permission);
    return apiSuccess(res, { serviceId, permission, ...check });
  });

  app.post('/api/service-permissions/execute', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const serviceId = String(req.body?.serviceId ?? '');
    const permission = (String(req.body?.permission ?? 'EXECUTE').toUpperCase()) as PermissionType;
    if (!serviceId) {
      return apiError(res, 'serviceId is required.', 422);
    }
    const check = store.checkServicePermissionStrict(actor, serviceId, permission);
    if (!check.allowed) {
      store.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: getDeviceInfo(req),
        summary: `Blocked ${actor.role} ${actor.userId} executing ${serviceId}.${permission}: ${check.reason}`,
      });
      return apiError(res, `Forbidden (Default Deny): ${check.reason}`, 403);
    }
    return apiSuccess(res, { executed: true, serviceId, permission, reason: check.reason }, 'Service operation authorized.');
  });

  app.get('/api/notifications/security', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canManageNotifications =
      store.isMasterAdminUser(actor) || store.hasPermission(actor, 'notifications', 'MANAGE');
    const list = canManageNotifications
      ? store.phase02Notifications
      : store.phase02Notifications.filter((n) => n.recipientUserId === actor.userId);
    return apiSuccess(res, list);
  });

  app.patch('/api/notifications/security/:code/read', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const notif = store.phase02Notifications.find((n) => n.notificationCode === req.params.code);
    if (!notif) return apiError(res, 'Notification not found.', 404);
    if (notif.recipientUserId !== actor.userId) {
      return apiError(res, 'Forbidden: only the recipient user may update notification read state.', 403);
    }
    const prevRead = notif.isRead;
    const prevReadAt = notif.readAt ?? null;
    const readAt = new Date().toISOString();
    notif.isRead = true;
    notif.readAt = readAt;
    try {
      await assertRequiredAdminFirestoreWrite(`notifications/${notif.notificationCode}`, () =>
        markNotificationReadInFirebase(notif.notificationCode, readAt)
      );
    } catch (err) {
      notif.isRead = prevRead;
      notif.readAt = prevReadAt;
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiError(
        res,
        err instanceof Error ? err.message : 'Unable to persist notification read state.',
        status
      );
    }
    persistSecurityState();
    return apiSuccess(res, notif, 'Notification marked read.');
  });

  // ==========================================================================
  // PHASE 03: MASTER SETTINGS, SERVICE RATES, BACKUPS, DAILY CASH, INTEGRATIONS
  // ==========================================================================
  registerPhase03Routes(app, store, phase03Store, requireAuth, persistSecurityState, erpStore);

  // ==========================================================================
  // ENTERPRISE ERP Q1-51: CUSTOMERS CRM, SERVICES/FORMS, WORKFLOWS & FINANCE
  // ==========================================================================
  registerErpRoutes(app, store, phase03Store, erpStore, requireAuth, financeStore, cscStore);
  registerRewardsRoutes(
    app,
    store,
    phase03Store,
    erpStore,
    requireAuth,
    () => persistRuntimeState(),
    cscStore
  );
  registerAppointmentRoutes(
    app,
    store,
    phase03Store,
    erpStore,
    requireAuth,
    () => persistRuntimeState(),
    {
      enableRateLimit,
      rateLimitBackend: options.rateLimitBackend,
    }
  );

  // ==========================================================================
  // PHASE 05: CENTRAL FINANCIAL ENGINE (MODULES 01-94)
  // ==========================================================================
  registerFinanceRoutes(app, store, financeStore, requireAuth);

  // ==========================================================================
  // PHASE 07: ADVANCED REPORTS, PDF, EXCEL, ANALYTICS & PRINTING
  // ==========================================================================
  app.use(
    [
      '/api/reports/archives/:archiveCode/download',
      '/api/reports/archives/:archiveCode/reprint',
      '/api/reports/generate',
      '/api/reports/export/pdf',
      '/api/reports/export/excel',
      '/api/reports/schedules/:code/run',
      '/api/reports/schedule-runs/:runCode/retry',
      '/api/v1/reports/archives/:archiveCode/download',
      '/api/v1/reports/archives/:archiveCode/reprint',
      '/api/v1/reports/generate',
      '/api/v1/reports/export/pdf',
      '/api/v1/reports/export/excel',
      '/api/v1/reports/schedules/:code/run',
      '/api/v1/reports/schedule-runs/:runCode/retry',
    ],
    createLazyHydrationMiddleware('report_blobs')
  );
  registerReportRoutes(
    app,
    store,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    reportScheduler,
    requireAuth,
    cscStore
  );

  // ==========================================================================
  // DIGITAL SERVICE CENTER / CSC ENTERPRISE MODULE (PARTS 1-18)
  // ==========================================================================
  registerCscRoutes(
    app,
    store,
    cscStore,
    requireAuth,
    persistSecurityState,
    phase03Store,
    erpStore,
    () => persistRuntimeState()
  );

  // ==========================================================================
  // ANNAPURNA YOJANA CASE MANAGEMENT MODULE
  // ==========================================================================
  registerAnnapurnaRoutes(app, store, annapurnaStore, requireAuth, {
    erpStore,
    cscStore,
    phase08Store,
    onPersistRuntime: () => persistRuntimeState(),
  });

  // ==========================================================================
  // PHASE 08: ENTERPRISE SECURITY, BACKUP, DISASTER RECOVERY & DATA PROTECTION
  // ==========================================================================
  app.use(
    [
      '/api/security/backups/create',
      '/api/security/backups/compare',
      '/api/security/backups/schedules/:scheduleCode/run',
      '/api/security/backups/:backupCode/download',
      '/api/security/backups/:backupCode/verify',
      '/api/security/restore/preview',
      '/api/security/restore/execute',
      '/api/v1/security/backups/create',
      '/api/v1/security/backups/compare',
      '/api/v1/security/backups/schedules/:scheduleCode/run',
      '/api/v1/security/backups/:backupCode/download',
      '/api/v1/security/backups/:backupCode/verify',
      '/api/v1/security/restore/preview',
      '/api/v1/security/restore/execute',
      '/api/phase08/restore/preview',
      '/api/phase08/restore/execute',
    ],
    createLazyHydrationMiddleware('backup_bundles')
  );
  app.use(
    [
      '/api/security/backups/create',
      '/api/security/backups/schedules/:scheduleCode/run',
      '/api/security/restore/preview',
      '/api/security/restore/execute',
      '/api/v1/security/backups/create',
      '/api/v1/security/backups/schedules/:scheduleCode/run',
      '/api/v1/security/restore/preview',
      '/api/v1/security/restore/execute',
      '/api/phase08/restore/preview',
      '/api/phase08/restore/execute',
    ],
    createLazyHydrationMiddleware('report_blobs'),
    createLazyHydrationMiddleware('qa_registry')
  );
  registerPhase08Routes(
    app,
    store,
    phase08Store,
    backupScheduler,
    requireAuth,
    persistSecurityState,
    authRateLimitFor('phase08_sensitive_otp_send')
  );

  const firebaseBackupOrchestrator =
    options.firebaseBackupOrchestrator ?? new BackupOrchestrator();
  if (process.env.NODE_ENV !== 'test' && options.enableBackupScheduler !== false) {
    void (async () => {
      await preloadFirebaseAdminModules().catch(() => {});
      if (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator()) {
        await firebaseBackupOrchestrator.store.ensureHydrated();
      }
    })().catch((err) => {
      logSafeFirestoreSyncError('firebaseBackupOrchestrator ensureHydrated', err);
    });
  }
  registerFirebaseBackupRoutes(app, requireAuth, firebaseBackupOrchestrator, store);

  // ==========================================================================
  // PHASE 09: ENTERPRISE TESTING, QA, SECURITY AUDIT, BUGS & RELEASE GATE
  // ==========================================================================
  app.use(['/api/qa', '/api/v1/qa'], createLazyHydrationMiddleware('qa_registry'));
  registerQaRoutes(
    app,
    store,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
    requireAuth
  );

  if (options.enableReportScheduler !== false && process.env.NODE_ENV !== 'test') {
    reportScheduler.start(60_000);
  }
  if (options.enableBackupScheduler !== false && process.env.NODE_ENV !== 'test') {
    backupScheduler.start(120_000);
  }

  app.post('/api/v1/security/purge-demo-data', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!store.isMasterAdminUser(actor)) {
      return apiError(res, 'Only Master Admin can trigger environment data purge.', 403);
    }
    const mode = typeof req.body?.mode === 'string' ? req.body.mode.trim() : '';
    const confirmationText =
      typeof req.body?.confirmationText === 'string' ? req.body.confirmationText.trim() : '';
    if (mode !== 'demo_only' || confirmationText !== 'CLEAR DEMO DATA') {
      return apiError(
        res,
        'Purge blocked: mode must be "demo_only" and confirmationText must equal "CLEAR DEMO DATA".',
        422
      );
    }
    const sess = req.authSession;
    if (!sess || !sess.reauthenticatedUntil || sess.reauthenticatedUntil <= Date.now()) {
      return apiError(
        res,
        'Recent password/MFA re-authentication is required before purging demo data.',
        403,
        { code: ['STEP_UP_REAUTH_REQUIRED'] }
      );
    }
    const demoOnly = true;
    erpStore.purgeDemoRecords(demoOnly);
    cscStore.purgeDemoRecords();
    financeStore.purgeDemoData(demoOnly);
    runtimePurgedAt = new Date().toISOString();
    persistRuntimeState();
    persistSecurityState();

    const fbResult = await purgeDemoDataFromFirebaseAdmin({ demoOnly });
    store.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SENSITIVE_ACTION',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: getDeviceInfo(req),
      summary: `Executed ${demoOnly ? 'selective demo-only' : 'full'} data purge (Firebase Admin executed=${fbResult.executed}, deletedDocs=${fbResult.deletedDocs}).`,
    });
    return apiSuccess(res, {
      purged: true,
      purgedAt: runtimePurgedAt,
      revision: runtimeRevision,
      firebaseAdmin: fbResult,
    }, 'Environment cleanup completed.');
  });

  // Ensure unmatched /api/* paths always return structured JSON (never HTML SPA fallback)
  app.use('/api', (req, res) => {
    return apiError(res, `API endpoint not found: ${req.method} ${req.originalUrl}`, 404);
  });

  app.use('/api', (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const rawStatus =
      err && typeof err === 'object'
        ? Number((err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode)
        : NaN;
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const safeMsg =
      err instanceof Error && err.message
        ? redactSensitiveErrorText(err.message).replace(/[\r\n]+/g, ' ').replace(/\/[^\s]+/g, '[path]').slice(0, 180)
        : 'Internal API server error.';
    console.error(`[API Error] ${req.method} ${req.originalUrl} (${status}): ${safeMsg}`);
    if (res.headersSent) return;
    const errCode =
      err instanceof FirestorePersistenceError ? err.code : undefined;
    return apiError(
      res,
      status === 400 ? 'Invalid request payload.' : safeMsg,
      status,
      errCode ? { code: [errCode] } : undefined
    );
  });

  return app;
}
