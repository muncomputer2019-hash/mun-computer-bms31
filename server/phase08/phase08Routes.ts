import { Express, NextFunction, Request, Response, Router } from 'express';
import {
  ALL_MODULES,
  ALL_PERMISSION_TYPES,
  CSC_OPERATOR_PERMISSION_KEYS,
  REPORT_PERMISSION_KEYS,
  SecurityStore,
} from '../securityStore.js';
import { ModuleKey, PermissionType, ServerSession, ServerUser } from '../types.js';
import { generateNumericOtp, generateToken, hmacOtp, sanitizeText } from '../crypto.js';
import { isSandboxOtpAllowed, sendFast2SmsOtp } from '../fast2smsService.js';
import { Phase08Store } from './phase08Store.js';
import { BackupSchedulerService } from './backupScheduler.js';
import {
  DeletedRecordItem,
  OtpChannel,
  RestoreScopeKey,
  SecurityIncidentRecord,
} from './phase08Types.js';
import { parsePrivacyDeviceMetadata } from './phase08Crypto.js';
import {
  assertRequiredAdminFirestoreWrite,
  FirestorePersistenceError,
  type GlobalDeviceQuotaRecordLike,
  isFirebaseAdminActive,
  runGlobalDeviceQuotaTransaction,
  syncSessionRecordToFirebase,
  syncUserRecordToFirebase,
} from '../firebaseAdminDb.js';
import {
  commitDomainToFirestore,
  executeIdempotentMutation,
  type StoreBundle,
  withOperationLock,
} from '../firestoreRepo.js';
import { getClientIp } from '../clientIp.js';
import {
  applyRateLimitHeaders,
  evaluateRequestRateLimit,
  formatRateLimitUnavailableMessage,
  resolveRateLimitPolicies,
} from '../rateLimiter.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
  authSession?: ServerSession;
}

function isValidPermissionKey(key: string): boolean {
  if ((REPORT_PERMISSION_KEYS as readonly string[]).includes(key)) return true;
  if ((CSC_OPERATOR_PERMISSION_KEYS as readonly string[]).includes(key)) return true;
  const parts = key.split('.');
  if (parts.length !== 2) return false;
  const [mod, perm] = parts as [ModuleKey, PermissionType];
  return ALL_MODULES.includes(mod) && ALL_PERMISSION_TYPES.includes(perm);
}

function apiOk(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function apiFail(
  res: Response,
  message: string,
  status = 400,
  errors?: Record<string, string[]>
) {
  return res.status(status).json({
    success: false,
    message,
    data: null,
    meta: { timestamp: new Date().toISOString() },
    ...(errors ? { errors } : {}),
  });
}

export function registerPhase08Routes(
  app: Express,
  securityStore: SecurityStore,
  p8: Phase08Store,
  backupScheduler: BackupSchedulerService,
  requireAuth: (req: AuthedRequest, res: Response, next: NextFunction) => void,
  persistSecurityState?: () => void,
  rateLimitSensitiveOtp?: (req: Request, res: Response, next: NextFunction) => void
) {
  const router = Router();
  const enforceSensitiveOtpRateLimit: (req: Request, res: Response, next: NextFunction) => void =
    rateLimitSensitiveOtp ??
    (async (req, res, next) => {
      const policy = resolveRateLimitPolicies().phase08_sensitive_otp_send;
      try {
        const decision = await evaluateRequestRateLimit({
          req,
          policy,
          localBucketsMap: securityStore.rateLimitBuckets,
          dedupeKey: 'phase08_sensitive_otp_send',
        });
        applyRateLimitHeaders(res, decision);
        if (!decision.allowed) {
          return apiFail(
            res,
            decision.unavailable
              ? formatRateLimitUnavailableMessage(decision)
              : policy.message,
            decision.unavailable ? 503 : 429
          );
        }
        return next();
      } catch {
        return apiFail(
          res,
          'Security rate limiting service is temporarily unavailable. Please retry shortly.',
          503
        );
      }
    });
  const markSessionRevokedLocal = (tokenHashKey: string, session: ServerSession) => {
    session.status = 'REVOKED';
    if (tokenHashKey) securityStore.revokedTokenHashes.add(tokenHashKey);
    if (session.tokenHash) securityStore.revokedTokenHashes.add(session.tokenHash);
  };

  const requireMasterAdmin = (req: AuthedRequest, res: Response, next: NextFunction) => {
    const actor = req.authUser;
    if (!actor) return apiFail(res, 'Authentication required.', 401);
    if (!securityStore.isMasterAdminUser(actor)) {
      p8.raiseSecurityAlert({
        category: 'UNAUTHORIZED_ACCESS',
        severity: 'HIGH',
        title: `Unauthorized Master Admin Security Action by ${actor.userId}`,
        description: `User ${actor.userId} (${actor.role}) attempted ${req.method} ${req.originalUrl}.`,
        relatedUserId: actor.userId,
      });
      p8.recordBeforeAfterAudit({
        userId: actor.userId,
        userRole: actor.role,
        actionType: 'UNAUTHORIZED_SECURITY_ATTEMPT',
        module: 'phase08_security',
        recordId: req.path,
        beforeValues: null,
        afterValues: { blocked: true, method: req.method, path: req.originalUrl },
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        actionResult: 'BLOCKED',
      });
      return apiFail(
        res,
        `Forbidden: Only Master Admin is authorized for ${req.path}.`,
        403
      );
    }
    return next();
  };

  const requireSecurityAdmin = (req: AuthedRequest, res: Response, next: NextFunction) => {
    const actor = req.authUser;
    if (!actor) return apiFail(res, 'Authentication required.', 401);
    if (!securityStore.hasPermission(actor, 'security_logs', 'MANAGE')) {
      p8.raiseSecurityAlert({
        category: 'UNAUTHORIZED_ACCESS',
        severity: 'HIGH',
        title: `Unauthorized Security Admin Action by ${actor.userId}`,
        description: `User ${actor.userId} (${actor.role}) attempted ${req.method} ${req.originalUrl} without security_logs.MANAGE.`,
        relatedUserId: actor.userId,
      });
      p8.recordBeforeAfterAudit({
        userId: actor.userId,
        userRole: actor.role,
        actionType: 'UNAUTHORIZED_SECURITY_ATTEMPT',
        module: 'phase08_security',
        recordId: req.path,
        beforeValues: null,
        afterValues: { blocked: true, method: req.method, path: req.originalUrl },
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        actionResult: 'BLOCKED',
      });
      return apiFail(
        res,
        `Forbidden: Missing security_logs.MANAGE permission for ${req.path}.`,
        403
      );
    }
    return next();
  };

  const requireSecurityViewer = (req: AuthedRequest, res: Response, next: NextFunction) => {
    const actor = req.authUser;
    if (!actor) return apiFail(res, 'Authentication required.', 401);
    if (!securityStore.hasPermission(actor, 'security_logs', 'VIEW')) {
      p8.raiseSecurityAlert({
        category: 'UNAUTHORIZED_ACCESS',
        severity: 'MEDIUM',
        title: `Blocked Security Log/Monitor Access (${actor.userId})`,
        description: `${actor.userId} (${actor.role}) lacks security_logs.VIEW permission.`,
        relatedUserId: actor.userId,
      });
      return apiFail(res, 'Forbidden: insufficient permissions to inspect security telemetry.', 403);
    }
    return next();
  };

  // ============================================================================
  // 1. SECURITY DASHBOARD & POLICY SETTINGS
  // ============================================================================
  router.get('/dashboard', requireAuth, requireSecurityViewer, (_req: AuthedRequest, res) => {
    const activeSessions = Array.from(securityStore.sessions.values()).filter(
      (s) => s.status === 'ACTIVE' && s.expiresAt > Date.now()
    );
    const devices = Array.from(p8.registeredDevices.values());
    const openAlerts = p8.securityAlerts.filter((a) => a.status !== 'RESOLVED');
    const chainStatus = p8.verifyAuditChainIntegrity();
    const health = p8.getSystemHealth();

    return apiOk(res, {
      settings: p8.settings,
      kpis: {
        activeUsersCount: securityStore.users.filter((u) => u.status === 'ACTIVE').length,
        lockedUsersCount: securityStore.users.filter((u) => u.lockedUntil && u.lockedUntil > Date.now()).length,
        activeSessionsCount: activeSessions.length,
        registeredDevicesCount: devices.length,
        pendingDevicesCount: devices.filter((d) => d.verificationStatus === 'PENDING_VERIFICATION').length,
        suspiciousDevicesCount: devices.filter((d) => d.verificationStatus === 'SUSPICIOUS').length,
        openAlertsCount: openAlerts.length,
        criticalAlertsCount: openAlerts.filter((a) => a.severity === 'CRITICAL' || a.severity === 'HIGH').length,
        openIncidentsCount: p8.securityIncidents.filter((i) => i.investigationStatus !== 'CLOSED').length,
        totalBackupsCount: p8.backupHistory.length,
        auditEntriesCount: p8.tamperAuditLogs.length,
        auditChainValid: chainStatus.valid,
        softDeletedPendingCount: p8.listUnifiedSoftDeleted().filter((d) => d.recoveryStatus !== 'RECOVERED' && d.recoveryStatus !== 'PERMANENTLY_DELETED').length,
      },
      otpChannels: {
        EMAIL: p8.isOtpChannelConfigured('EMAIL'),
        SMS: p8.isOtpChannelConfigured('SMS'),
        WHATSAPP: p8.isOtpChannelConfigured('WHATSAPP'),
      },
      recentAlerts: p8.securityAlerts.slice(0, 8),
      recentIncidents: p8.securityIncidents.slice(0, 5),
      recentBackups: p8.backupHistory.slice(0, 5),
      health,
      adminNotifications: p8.adminSecurityNotifications.slice(0, 8),
    });
  });

  router.get('/settings', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, {
      settings: p8.settings,
      otpChannels: {
        EMAIL: p8.isOtpChannelConfigured('EMAIL'),
        SMS: p8.isOtpChannelConfigured('SMS'),
        WHATSAPP: p8.isOtpChannelConfigured('WHATSAPP'),
      },
    });
  });

  router.put('/settings', requireAuth, requireSecurityAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const before = { ...p8.settings };
    const body = req.body ?? {};

    // Enforce the 12 approved baseline guarantees — prevent downgrades
    if (typeof body.passwordExpiryDays === 'number' && body.passwordExpiryDays >= 30 && body.passwordExpiryDays <= 365) {
      p8.settings.passwordExpiryDays = Math.floor(body.passwordExpiryDays);
    }
    if (typeof body.maxConcurrentSessions === 'number' && body.maxConcurrentSessions >= 1 && body.maxConcurrentSessions <= 10) {
      p8.settings.maxConcurrentSessions = Math.floor(body.maxConcurrentSessions);
    }
    if (typeof body.passwordHistoryCount === 'number' && body.passwordHistoryCount >= 3 && body.passwordHistoryCount <= 12) {
      p8.settings.passwordHistoryCount = Math.floor(body.passwordHistoryCount);
    }
    p8.settings.updatedBy = actor.userId;
    p8.settings.updatedAt = new Date().toISOString();

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'UPDATE_PHASE08_SECURITY_SETTINGS',
      module: 'security_settings',
      recordId: 'SEC-POLICY-01',
      beforeValues: before,
      afterValues: { ...p8.settings },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    return apiOk(res, p8.settings, 'Security settings updated (approved baselines enforced).');
  });

  // ============================================================================
  // 2. SENSITIVE ACTION STEP-UP OTP & MULTI-CHANNEL OTP LOGS
  // ============================================================================
  router.post(
    '/otp/sensitive-challenge',
    enforceSensitiveOtpRateLimit,
    requireAuth,
    async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const channel = (String(req.body?.channel || 'SMS').toUpperCase() as OtpChannel);
    if (!['EMAIL', 'SMS', 'WHATSAPP'].includes(channel)) {
      return apiFail(res, 'Invalid OTP channel. Choose EMAIL, SMS, or WHATSAPP.', 422);
    }
    const chStatus = p8.isOtpChannelConfigured(channel);
    const challengeId = generateToken(16);
    const otp = generateNumericOtp(6);
    const now = Date.now();
    const targetRaw = channel === 'EMAIL' ? actor.email || actor.mobile : actor.mobile;

    const devMeta = parsePrivacyDeviceMetadata(
      req.headers['user-agent'],
      req.headers['x-device-name'] as string | undefined
    );

    const sandboxAllowed = isSandboxOtpAllowed();
    let providerConfigured = chStatus.configured;
    let deliveryStatus: 'DELIVERED' | 'NOT_CONFIGURED' | 'FAILED' = chStatus.configured
      ? 'DELIVERED'
      : 'NOT_CONFIGURED';
    let deliveryDetail = chStatus.detail;
    let sandboxOtpPreview: string | undefined =
      !chStatus.configured && sandboxAllowed ? otp : undefined;

    if (channel !== 'SMS' && !chStatus.configured && !sandboxAllowed) {
      p8.recordOtpLog({
        challengeId,
        userId: actor.userId,
        purpose: 'SENSITIVE_ACTION',
        channel,
        maskedTarget: targetRaw.replace(/.(?=.{4})/g, '*'),
        providerConfigured: false,
        deliveryStatus: 'NOT_CONFIGURED',
        deliveryDetail: chStatus.detail,
        attemptsUsed: 0,
        outcome: 'PENDING',
        ipAddress: getClientIp(req),
        deviceId: devMeta.deviceId,
        verifiedAt: null,
      });
      return apiFail(
        res,
        chStatus.detail || `${channel} OTP provider is not configured in production.`,
        503
      );
    }

    if (channel === 'SMS') {
      const smsRes = await sendFast2SmsOtp({
        mobile: actor.mobile,
        otp,
        userId: actor.userId,
        purpose: actor.role === 'CUSTOMER' ? 'PORTAL_LOGIN_OTP' : 'LOGIN_OTP',
        runtimeConfig: p8.phase03Store.getSmsGatewayConfig(),
      });
      providerConfigured = smsRes.providerConfigured;
      deliveryDetail = smsRes.detail;
      if (!smsRes.sent) {
        p8.recordOtpLog({
          challengeId,
          userId: actor.userId,
          purpose: 'SENSITIVE_ACTION',
          channel,
          maskedTarget: targetRaw.replace(/.(?=.{4})/g, '*'),
          providerConfigured: smsRes.providerConfigured,
          deliveryStatus: 'FAILED',
          deliveryDetail: smsRes.detail,
          attemptsUsed: 0,
          outcome: 'PENDING',
          ipAddress: getClientIp(req),
          deviceId: devMeta.deviceId,
          verifiedAt: null,
        });
        return apiFail(res, smsRes.detail || 'Failed to dispatch Fast2SMS OTP.', 502);
      }
      deliveryStatus =
        !smsRes.sandboxMode && smsRes.providerConfigured ? 'DELIVERED' : 'NOT_CONFIGURED';
      sandboxOtpPreview = smsRes.sandboxMode && sandboxAllowed ? smsRes.sandboxOtpPreview : undefined;
    }

    securityStore.otpChallenges.set(challengeId, {
      id: challengeId,
      target: targetRaw,
      purpose: 'SENSITIVE_ACTION',
      channel,
      otpHash: hmacOtp(otp, challengeId),
      attempts: 0,
      maxAttempts: 5,
      resendAvailableAt: now + securityStore.otpResendCooldownMs,
      expiresAt: now + securityStore.otpTtlMs,
      verified: false,
      userId: actor.userId,
    });

    p8.recordOtpLog({
      challengeId,
      userId: actor.userId,
      purpose: 'SENSITIVE_ACTION',
      channel,
      maskedTarget: targetRaw.replace(/.(?=.{4})/g, '*'),
      providerConfigured,
      deliveryStatus,
      deliveryDetail,
      attemptsUsed: 0,
      outcome: 'PENDING',
      ipAddress: getClientIp(req),
      deviceId: devMeta.deviceId,
      verifiedAt: null,
    });

    return apiOk(res, {
      challengeId,
      channel,
      providerConfigured,
      deliveryDetail,
      expiresInSeconds: Math.floor(securityStore.otpTtlMs / 1000),
      ...(sandboxOtpPreview && sandboxAllowed ? { sandboxOtpPreview } : {}),
    });
  });

  router.get('/otp-logs', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.otpLogs);
  });

  // ============================================================================
  // 3. DEVICE MONITORING, GLOBAL 3-DEVICE QUOTA & EMERGENCY RECOVERY
  // ============================================================================
  router.get('/devices', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const all = Array.from(p8.registeredDevices.values());
    const canViewAll = securityStore.hasPermission(actor, 'security_logs', 'VIEW');
    const visible = canViewAll ? all : all.filter((d) => d.userId === actor.userId);
    return apiOk(
      res,
      visible.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
    );
  });

  router.get('/devices/quota', requireAuth, requireSecurityViewer, (_req: AuthedRequest, res) => {
    const summary = p8.getGlobalApprovedDevicesSummary();
    return apiOk(res, summary);
  });

  const deviceQuotaMap = p8.registeredDevices as unknown as Map<string, GlobalDeviceQuotaRecordLike>;

  const snapshotDeviceMutationState = () => ({
    prevDevicesSnap: Array.from(p8.registeredDevices.entries()).map(
      ([k, d]) => [k, structuredClone(d)] as const
    ),
    prevRevoked: new Set(securityStore.revokedTokenHashes),
    prevSessions: new Map(
      Array.from(securityStore.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
    ),
    prevAuditAlerts: p8.snapshotAuditAndAlerts(),
    prevSecurityLogs: structuredClone(securityStore.securityLogs),
  });

  const restoreDeviceMutationState = (
    snap: ReturnType<typeof snapshotDeviceMutationState>,
    includeDevices = true
  ) => {
    if (includeDevices) {
      p8.registeredDevices.clear();
      snap.prevDevicesSnap.forEach(([k, d]) => p8.registeredDevices.set(k, structuredClone(d)));
    }
    securityStore.revokedTokenHashes.clear();
    snap.prevRevoked.forEach((h) => securityStore.revokedTokenHashes.add(h));
    securityStore.sessions.clear();
    snap.prevSessions.forEach((s, k) => securityStore.sessions.set(k, structuredClone(s)));
    p8.restoreAuditAndAlerts(snap.prevAuditAlerts);
    securityStore.securityLogs.splice(
      0,
      securityStore.securityLogs.length,
      ...structuredClone(snap.prevSecurityLogs)
    );
  };

  const commitFallbackDeviceStateIfNeeded = async (
    usedFirestoreTx: boolean,
    label: string,
    revokedSessions: ServerSession[]
  ) => {
    if (usedFirestoreTx) return;
    const bundle = app.locals.storeBundle as StoreBundle | undefined;
    const needsPhase08Commit = Boolean(bundle && isFirebaseAdminActive());
    if (revokedSessions.length === 0 && !needsPhase08Commit) return;
    await assertRequiredAdminFirestoreWrite(label, async () => {
      if (revokedSessions.length > 0) {
        await Promise.all(revokedSessions.map((s) => syncSessionRecordToFirebase(s)));
      }
      if (needsPhase08Commit && bundle) {
        await commitDomainToFirestore('phase08', bundle);
      }
    });
  };

  const handleApproveDevice = async (req: AuthedRequest, res: Response) => {
    return withOperationLock('phase08_global_device_quota', async () => {
      const actor = req.authUser!;
      const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      const replaceDeviceId = typeof req.body?.replaceDeviceId === 'string' ? req.body.replaceDeviceId.trim() : '';
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || 'Client').slice(0, 120);
      const snap = snapshotDeviceMutationState();

      type ApproveTxRes =
        | { kind: 'NOT_FOUND' }
        | {
            kind: 'REJECTED';
            status: number;
            message: string;
            code: string;
            summary: ReturnType<Phase08Store['getGlobalApprovedDevicesSummary']>;
          }
        | {
            kind: 'APPROVED';
            device: ReturnType<typeof structuredClone<any>>;
            outcome: Extract<ReturnType<Phase08Store['approveOrRecoverDevice']>, { ok: true }>;
          };

      let txOutcome: { usedFirestoreTx: boolean; result: ApproveTxRes };
      try {
        txOutcome = await runGlobalDeviceQuotaTransaction<ApproveTxRes>({
          label: `phase08 device approve/replace (${req.params.deviceId})`,
          registeredDevicesMap: deviceQuotaMap,
          mutate: () => {
            restoreDeviceMutationState(snap, false);
            const device = Array.from(p8.registeredDevices.values()).find(
              (d) => d.deviceId === req.params.deviceId && (!targetUserId || d.userId === targetUserId)
            );
            if (!device) {
              return { result: { kind: 'NOT_FOUND' }, shouldPersist: false };
            }
            const beforeStatus = device.verificationStatus;
            const outcome = p8.approveOrRecoverDevice({
              device,
              actorUserId: actor.userId,
              mode: 'APPROVE',
              reason: reason || undefined,
              replaceDeviceId: replaceDeviceId || undefined,
            });
            if (!outcome.ok) {
              return {
                result: {
                  kind: 'REJECTED',
                  status: outcome.status,
                  message: outcome.message,
                  code: outcome.code,
                  summary: outcome.summary,
                },
                shouldPersist: false,
              };
            }
            // Record audit & security logs BEFORE atomic Firestore commit (SL-25)
            const auditRec = p8.recordBeforeAfterAudit({
              userId: actor.userId,
              userRole: actor.role,
              actionType: 'TRUST_DEVICE',
              module: 'device_monitoring',
              recordId: `${device.userId}:${device.deviceId}`,
              beforeValues: { verificationStatus: beforeStatus },
              afterValues: {
                verificationStatus: 'TRUSTED',
                verifiedBy: actor.userId,
                replacedDeviceIds: outcome.replacedDeviceIds,
                revokedSessions: outcome.revokedSessions.length,
                approvedDeviceCount: outcome.summary.approvedDeviceCount,
                maxApprovedDevices: outcome.summary.maxApprovedDevices,
              },
              ipAddress: clientIp,
              deviceInfo: userAgent,
              actionResult: 'SUCCESS',
            });
            const secLog = securityStore.addSecurityLog(
              {
                actorUserId: actor.userId,
                targetUserId: device.userId,
                eventType: 'DEVICE_APPROVED',
                result: 'SUCCESS',
                ipAddress: clientIp,
                deviceInfo: userAgent,
                summary: `Master Admin ${actor.userId} approved device ${device.deviceId} for ${device.userId}${outcome.replacedDeviceIds.length > 0 ? ` (replaced ${outcome.replacedDeviceIds.join(', ')})` : ''}.`,
              },
              { skipFirebaseSync: true }
            );
            return {
              result: { kind: 'APPROVED', device: structuredClone(device), outcome },
              shouldPersist: true,
              auditRecords: [auditRec as unknown as Record<string, unknown>],
              securityLogs: [secLog],
              revokedSessions: outcome.revokedSessions,
            };
          },
        });
        if (txOutcome.result.kind === 'APPROVED') {
          await commitFallbackDeviceStateIfNeeded(
            txOutcome.usedFirestoreTx,
            `phase08 device approve/replace (${txOutcome.result.device.deviceId})`,
            txOutcome.result.outcome.revokedSessions
          );
        }
      } catch (err) {
        restoreDeviceMutationState(snap, true);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiFail(
          res,
          err instanceof Error ? err.message : 'Unable to persist device state change to Cloud Firestore.',
          status
        );
      }

      if (txOutcome.result.kind === 'NOT_FOUND') {
        return apiFail(res, 'Registered device not found.', 404);
      }
      if (txOutcome.result.kind === 'REJECTED') {
        return res.status(txOutcome.result.status).json({
          success: false,
          message: txOutcome.result.message,
          data: { code: txOutcome.result.code, quota: txOutcome.result.summary },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      persistSecurityState?.();
      const { device, outcome } = txOutcome.result;
      return apiOk(
        res,
        {
          ...device,
          quota: outcome.summary,
          replacedDeviceIds: outcome.replacedDeviceIds,
        },
        `Device ${device.deviceId} approved as TRUSTED (${outcome.summary.approvedDeviceCount}/${outcome.summary.maxApprovedDevices} slots used).`
      );
    });
  };

  router.post('/devices/:deviceId/verify', requireAuth, requireMasterAdmin, handleApproveDevice);
  router.post('/devices/:deviceId/approve', requireAuth, requireMasterAdmin, handleApproveDevice);

  // Explicit Master Admin rejection workflow for pending/unapproved devices (SL-24 & SL-25)
  router.post('/devices/:deviceId/reject', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    return withOperationLock('phase08_global_device_quota', async () => {
      const actor = req.authUser!;
      const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      const reason = sanitizeText(String(req.body?.reason || 'Device access request rejected by Master Admin')).trim();
      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || 'Client').slice(0, 120);
      const snap = snapshotDeviceMutationState();

      type RejectTxRes =
        | { kind: 'NOT_FOUND' }
        | { kind: 'CONFLICT'; message: string; code: string }
        | {
            kind: 'REJECTED_OK';
            device: ReturnType<typeof structuredClone<any>>;
            revokedSessions: ServerSession[];
            quota: ReturnType<Phase08Store['getGlobalApprovedDevicesSummary']>;
          };

      let txOutcome: { usedFirestoreTx: boolean; result: RejectTxRes };
      try {
        txOutcome = await runGlobalDeviceQuotaTransaction<RejectTxRes>({
          label: `phase08 device reject (${req.params.deviceId})`,
          registeredDevicesMap: deviceQuotaMap,
          mutate: () => {
            restoreDeviceMutationState(snap, false);
            const device = Array.from(p8.registeredDevices.values()).find(
              (d) => d.deviceId === req.params.deviceId && (!targetUserId || d.userId === targetUserId)
            );
            if (!device) {
              return { result: { kind: 'NOT_FOUND' }, shouldPersist: false };
            }
            const beforeStatus = device.verificationStatus;
            if (beforeStatus === 'REVOKED' || beforeStatus === 'SUSPICIOUS') {
              return {
                result: {
                  kind: 'CONFLICT',
                  code: 'DEVICE_ALREADY_REJECTED',
                  message: `Device ${device.deviceId} is already ${beforeStatus}.`,
                },
                shouldPersist: false,
              };
            }
            const { revokedSessions } = p8.revokePhysicalDevice({
              deviceId: device.deviceId,
              userId: targetUserId || undefined,
              actorUserId: actor.userId,
              reason: reason || 'Rejected by Master Admin',
              markSuspicious: false,
            });
            const quota = p8.getGlobalApprovedDevicesSummary();
            const auditRec = p8.recordBeforeAfterAudit({
              userId: actor.userId,
              userRole: actor.role,
              actionType: 'REJECT_DEVICE',
              module: 'device_monitoring',
              recordId: `${device.userId}:${device.deviceId}`,
              beforeValues: { verificationStatus: beforeStatus },
              afterValues: {
                verificationStatus: 'REVOKED',
                rejectedBy: actor.userId,
                reason,
                revokedSessions: revokedSessions.length,
                approvedDeviceCount: quota.approvedDeviceCount,
                maxApprovedDevices: quota.maxApprovedDevices,
              },
              ipAddress: clientIp,
              deviceInfo: userAgent,
              actionResult: 'SUCCESS',
            });
            const secLog = securityStore.addSecurityLog(
              {
                actorUserId: actor.userId,
                targetUserId: device.userId,
                eventType: 'SESSION_REVOKED',
                result: 'BLOCKED',
                ipAddress: clientIp,
                deviceInfo: userAgent,
                summary: `Master Admin ${actor.userId} rejected device ${device.deviceId} for ${device.userId} (${beforeStatus} -> REVOKED): ${reason}`,
              },
              { skipFirebaseSync: true }
            );
            return {
              result: {
                kind: 'REJECTED_OK',
                device: structuredClone(device),
                revokedSessions,
                quota,
              },
              shouldPersist: true,
              auditRecords: [auditRec as unknown as Record<string, unknown>],
              securityLogs: [secLog],
              revokedSessions,
            };
          },
        });
        if (txOutcome.result.kind === 'REJECTED_OK') {
          await commitFallbackDeviceStateIfNeeded(
            txOutcome.usedFirestoreTx,
            `phase08 device reject (${txOutcome.result.device.deviceId})`,
            txOutcome.result.revokedSessions
          );
        }
      } catch (err) {
        restoreDeviceMutationState(snap, true);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiFail(
          res,
          err instanceof Error ? err.message : 'Unable to persist device rejection to Cloud Firestore.',
          status
        );
      }

      if (txOutcome.result.kind === 'NOT_FOUND') {
        return apiFail(res, 'Registered device not found.', 404);
      }
      if (txOutcome.result.kind === 'CONFLICT') {
        return res.status(409).json({
          success: false,
          message: txOutcome.result.message,
          data: { code: txOutcome.result.code },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      persistSecurityState?.();
      return apiOk(
        res,
        {
          device: txOutcome.result.device,
          revokedSessions: txOutcome.result.revokedSessions.length,
          quota: txOutcome.result.quota,
        },
        `Device ${txOutcome.result.device.deviceId} rejected and marked REVOKED.`
      );
    });
  });

  router.post('/devices/:deviceId/recover', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    return withOperationLock('phase08_global_device_quota', async () => {
      const actor = req.authUser!;
      const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      const replaceDeviceId = typeof req.body?.replaceDeviceId === 'string' ? req.body.replaceDeviceId.trim() : '';
      const reason = sanitizeText(String(req.body?.reason || '')).trim();
      if (reason.length < 5) {
        return apiFail(res, 'A documented recovery reason (minimum 5 characters) is required.', 422);
      }
      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || 'Client').slice(0, 120);
      const snap = snapshotDeviceMutationState();

      type RecoverTxRes =
        | { kind: 'NOT_FOUND' }
        | {
            kind: 'REJECTED';
            status: number;
            message: string;
            code: string;
            summary: ReturnType<Phase08Store['getGlobalApprovedDevicesSummary']>;
          }
        | {
            kind: 'RECOVERED';
            device: ReturnType<typeof structuredClone<any>>;
            outcome: Extract<ReturnType<Phase08Store['approveOrRecoverDevice']>, { ok: true }>;
          };

      let txOutcome: { usedFirestoreTx: boolean; result: RecoverTxRes };
      try {
        txOutcome = await runGlobalDeviceQuotaTransaction<RecoverTxRes>({
          label: `phase08 device recover (${req.params.deviceId})`,
          registeredDevicesMap: deviceQuotaMap,
          mutate: () => {
            restoreDeviceMutationState(snap, false);
            const device = Array.from(p8.registeredDevices.values()).find(
              (d) => d.deviceId === req.params.deviceId && (!targetUserId || d.userId === targetUserId)
            );
            if (!device) {
              return { result: { kind: 'NOT_FOUND' }, shouldPersist: false };
            }
            const beforeStatus = device.verificationStatus;
            const outcome = p8.approveOrRecoverDevice({
              device,
              actorUserId: actor.userId,
              mode: 'RECOVER',
              reason,
              replaceDeviceId: replaceDeviceId || undefined,
            });
            if (!outcome.ok) {
              return {
                result: {
                  kind: 'REJECTED',
                  status: outcome.status,
                  message: outcome.message,
                  code: outcome.code,
                  summary: outcome.summary,
                },
                shouldPersist: false,
              };
            }
            p8.raiseSecurityAlert({
              category: 'SECURITY_INCIDENT',
              severity: 'MEDIUM',
              title: `Emergency Device Recovery: ${device.deviceId}`,
              description: `Master Admin ${actor.userId} recovered ${beforeStatus} device ${device.deviceId} for ${device.userId}: ${reason}`,
              relatedUserId: device.userId,
            });
            const auditRec = p8.recordBeforeAfterAudit({
              userId: actor.userId,
              userRole: actor.role,
              actionType: 'RECOVER_DEVICE',
              module: 'device_monitoring',
              recordId: `${device.userId}:${device.deviceId}`,
              beforeValues: { verificationStatus: beforeStatus },
              afterValues: {
                verificationStatus: 'TRUSTED',
                recoveredBy: actor.userId,
                recoveryReason: reason,
                replacedDeviceIds: outcome.replacedDeviceIds,
              },
              ipAddress: clientIp,
              deviceInfo: userAgent,
              actionResult: 'SUCCESS',
            });
            const secLog = securityStore.addSecurityLog(
              {
                actorUserId: actor.userId,
                targetUserId: device.userId,
                eventType: 'DEVICE_APPROVED',
                result: 'SUCCESS',
                ipAddress: clientIp,
                deviceInfo: userAgent,
                summary: `Master Admin ${actor.userId} recovered device ${device.deviceId} for ${device.userId} (${beforeStatus} -> TRUSTED): ${reason}`,
              },
              { skipFirebaseSync: true }
            );
            return {
              result: { kind: 'RECOVERED', device: structuredClone(device), outcome },
              shouldPersist: true,
              auditRecords: [auditRec as unknown as Record<string, unknown>],
              securityLogs: [secLog],
              revokedSessions: outcome.revokedSessions,
            };
          },
        });
        if (txOutcome.result.kind === 'RECOVERED') {
          await commitFallbackDeviceStateIfNeeded(
            txOutcome.usedFirestoreTx,
            `phase08 device recover (${txOutcome.result.device.deviceId})`,
            txOutcome.result.outcome.revokedSessions
          );
        }
      } catch (err) {
        restoreDeviceMutationState(snap, true);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiFail(
          res,
          err instanceof Error ? err.message : 'Unable to persist device state change to Cloud Firestore.',
          status
        );
      }

      if (txOutcome.result.kind === 'NOT_FOUND') {
        return apiFail(res, 'Registered device not found.', 404);
      }
      if (txOutcome.result.kind === 'REJECTED') {
        return res.status(txOutcome.result.status).json({
          success: false,
          message: txOutcome.result.message,
          data: { code: txOutcome.result.code, quota: txOutcome.result.summary },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      persistSecurityState?.();
      const { device, outcome } = txOutcome.result;
      return apiOk(
        res,
        {
          device,
          quota: outcome.summary,
          replacedDeviceIds: outcome.replacedDeviceIds,
        },
        `Device ${device.deviceId} recovered to TRUSTED.`
      );
    });
  });

  // Policy: Only authorized Master Admin can approve, reject, flag suspicious, or revoke devices
  router.post('/devices/:deviceId/suspicious', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    return withOperationLock('phase08_global_device_quota', async () => {
      const actor = req.authUser!;
      const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      const reason = sanitizeText(String(req.body?.reason || 'Flagged suspicious by Master Admin'));
      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || 'Client').slice(0, 120);
      const snap = snapshotDeviceMutationState();

      type SuspTxRes =
        | { kind: 'NOT_FOUND' }
        | { kind: 'FLAGGED'; device: ReturnType<typeof structuredClone<any>>; revokedSessions: ServerSession[] };

      let txOutcome: { usedFirestoreTx: boolean; result: SuspTxRes };
      try {
        txOutcome = await runGlobalDeviceQuotaTransaction<SuspTxRes>({
          label: `phase08 suspicious device (${req.params.deviceId})`,
          registeredDevicesMap: deviceQuotaMap,
          mutate: () => {
            restoreDeviceMutationState(snap, false);
            const device = Array.from(p8.registeredDevices.values()).find(
              (d) => d.deviceId === req.params.deviceId && (!targetUserId || d.userId === targetUserId)
            );
            if (!device) {
              return { result: { kind: 'NOT_FOUND' }, shouldPersist: false };
            }
            const beforeStatus = device.verificationStatus;
            const { revokedSessions } = p8.revokePhysicalDevice({
              deviceId: device.deviceId,
              userId: targetUserId || undefined,
              actorUserId: actor.userId,
              reason,
              markSuspicious: true,
            });
            p8.raiseSecurityAlert({
              category: 'NEW_DEVICE_LOGIN',
              severity: 'HIGH',
              title: `Suspicious Device Flagged: ${device.deviceId}`,
              description: `Master Admin ${actor.userId} flagged ${device.deviceName} for ${device.userId} as SUSPICIOUS (${revokedSessions.length} session(s) revoked).`,
              relatedUserId: device.userId,
            });
            const auditRec = p8.recordBeforeAfterAudit({
              userId: actor.userId,
              userRole: actor.role,
              actionType: 'FLAG_SUSPICIOUS_DEVICE',
              module: 'device_monitoring',
              recordId: `${device.userId}:${device.deviceId}`,
              beforeValues: { verificationStatus: beforeStatus },
              afterValues: { verificationStatus: 'SUSPICIOUS', revokedSessions: revokedSessions.length },
              ipAddress: clientIp,
              deviceInfo: userAgent,
              actionResult: 'SUCCESS',
            });
            const secLog = securityStore.addSecurityLog(
              {
                actorUserId: actor.userId,
                targetUserId: device.userId,
                eventType: 'SESSION_REVOKED',
                result: 'BLOCKED',
                ipAddress: clientIp,
                deviceInfo: userAgent,
                summary: `Master Admin ${actor.userId} flagged device ${device.deviceId} as SUSPICIOUS (${revokedSessions.length} active session(s) terminated).`,
              },
              { skipFirebaseSync: true }
            );
            return {
              result: { kind: 'FLAGGED', device: structuredClone(device), revokedSessions },
              shouldPersist: true,
              auditRecords: [auditRec as unknown as Record<string, unknown>],
              securityLogs: [secLog],
              revokedSessions,
            };
          },
        });
        if (txOutcome.result.kind === 'FLAGGED') {
          await commitFallbackDeviceStateIfNeeded(
            txOutcome.usedFirestoreTx,
            `phase08 suspicious device (${txOutcome.result.device.deviceId})`,
            txOutcome.result.revokedSessions
          );
        }
      } catch (err) {
        restoreDeviceMutationState(snap, true);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiFail(
          res,
          err instanceof Error ? err.message : 'Unable to persist device state change to Cloud Firestore.',
          status
        );
      }

      if (txOutcome.result.kind === 'NOT_FOUND') {
        return apiFail(res, 'Device not found.', 404);
      }

      persistSecurityState?.();
      return apiOk(
        res,
        { device: txOutcome.result.device, revokedSessions: txOutcome.result.revokedSessions.length },
        'Device flagged suspicious and sessions revoked.'
      );
    });
  });

  // Policy: Only authorized Master Admin can revoke registered devices
  router.post('/devices/:deviceId/revoke', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    return withOperationLock('phase08_global_device_quota', async () => {
      const actor = req.authUser!;
      const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      const reason = sanitizeText(String(req.body?.reason || 'Revoked by Master Admin'));
      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || 'Client').slice(0, 120);
      const snap = snapshotDeviceMutationState();

      type RevokeTxRes =
        | { kind: 'NOT_FOUND' }
        | { kind: 'REVOKED_OK'; device: ReturnType<typeof structuredClone<any>>; revokedSessions: ServerSession[] };

      let txOutcome: { usedFirestoreTx: boolean; result: RevokeTxRes };
      try {
        txOutcome = await runGlobalDeviceQuotaTransaction<RevokeTxRes>({
          label: `phase08 revoke device (${req.params.deviceId})`,
          registeredDevicesMap: deviceQuotaMap,
          mutate: () => {
            restoreDeviceMutationState(snap, false);
            const device = Array.from(p8.registeredDevices.values()).find(
              (d) => d.deviceId === req.params.deviceId && (!targetUserId || d.userId === targetUserId)
            );
            if (!device) {
              return { result: { kind: 'NOT_FOUND' }, shouldPersist: false };
            }
            const beforeStatus = device.verificationStatus;
            const { revokedSessions } = p8.revokePhysicalDevice({
              deviceId: device.deviceId,
              userId: targetUserId || undefined,
              actorUserId: actor.userId,
              reason,
              markSuspicious: false,
            });
            const auditRec = p8.recordBeforeAfterAudit({
              userId: actor.userId,
              userRole: actor.role,
              actionType: 'REVOKE_DEVICE',
              module: 'device_monitoring',
              recordId: `${device.userId}:${device.deviceId}`,
              beforeValues: { verificationStatus: beforeStatus },
              afterValues: { verificationStatus: 'REVOKED', revokedSessions: revokedSessions.length, reason },
              ipAddress: clientIp,
              deviceInfo: userAgent,
              actionResult: 'SUCCESS',
            });
            const secLog = securityStore.addSecurityLog(
              {
                actorUserId: actor.userId,
                targetUserId: device.userId,
                eventType: 'SESSION_REVOKED',
                result: 'SUCCESS',
                ipAddress: clientIp,
                deviceInfo: userAgent,
                summary: `Master Admin ${actor.userId} revoked device ${device.deviceId} for ${device.userId} (${revokedSessions.length} active session(s) terminated).`,
              },
              { skipFirebaseSync: true }
            );
            return {
              result: { kind: 'REVOKED_OK', device: structuredClone(device), revokedSessions },
              shouldPersist: true,
              auditRecords: [auditRec as unknown as Record<string, unknown>],
              securityLogs: [secLog],
              revokedSessions,
            };
          },
        });
        if (txOutcome.result.kind === 'REVOKED_OK') {
          await commitFallbackDeviceStateIfNeeded(
            txOutcome.usedFirestoreTx,
            `phase08 revoke device (${txOutcome.result.device.deviceId})`,
            txOutcome.result.revokedSessions
          );
        }
      } catch (err) {
        restoreDeviceMutationState(snap, true);
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiFail(
          res,
          err instanceof Error ? err.message : 'Unable to persist device state change to Cloud Firestore.',
          status
        );
      }

      if (txOutcome.result.kind === 'NOT_FOUND') {
        return apiFail(res, 'Device not found.', 404);
      }

      persistSecurityState?.();
      return apiOk(
        res,
        { device: txOutcome.result.device, revokedSessions: txOutcome.result.revokedSessions.length },
        'Device revoked.'
      );
    });
  });

  router.post('/emergency/lock-user/:userId', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const target = securityStore.findUserByUserId(req.params.userId);
    if (!target) return apiFail(res, 'Target user not found.', 404);
    if (target.userId === actor.userId) {
      return apiFail(res, 'Cannot emergency-lock your own active Admin account.', 400);
    }
    const reason = sanitizeText(String(req.body?.reason || 'Emergency security lock triggered by Admin'));
    const before = { status: target.status, lockedUntil: target.lockedUntil };
    const prevTarget = structuredClone(target);
    const prevRevoked = new Set(securityStore.revokedTokenHashes);
    const prevSessions = new Map(
      Array.from(securityStore.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
    );

    target.status = 'SUSPENDED';
    target.lockedUntil = Date.now() + 24 * 60 * 60_000;
    target.updatedAt = new Date().toISOString();
    let revokedSessions = 0;
    const sessionsToSync: ServerSession[] = [];
    for (const [tokenHashKey, s] of securityStore.sessions.entries()) {
      if (s.userId === target.userId && s.status === 'ACTIVE') {
        markSessionRevokedLocal(tokenHashKey, s);
        sessionsToSync.push(s);
        revokedSessions += 1;
      }
    }

    try {
      await assertRequiredAdminFirestoreWrite(`phase08 emergency lock (${target.userId})`, () =>
        Promise.all([
          syncUserRecordToFirebase(target),
          ...sessionsToSync.map((s) => syncSessionRecordToFirebase(s)),
        ])
      );
    } catch (err) {
      Object.assign(target, prevTarget);
      securityStore.revokedTokenHashes.clear();
      prevRevoked.forEach((h) => securityStore.revokedTokenHashes.add(h));
      securityStore.sessions.clear();
      prevSessions.forEach((s, k) => securityStore.sessions.set(k, s));
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiFail(
        res,
        err instanceof Error ? err.message : 'Unable to persist emergency lock to Cloud Firestore.',
        status
      );
    }

    p8.raiseSecurityAlert({
      category: 'ACCOUNT_LOCKOUT',
      severity: 'CRITICAL',
      title: `Emergency Account Lock: ${target.userId}`,
      description: `${actor.userId} executed emergency lock on ${target.userId}: ${reason} (${revokedSessions} session(s) terminated).`,
      relatedUserId: target.userId,
    });

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'EMERGENCY_LOCK_USER',
      module: 'users',
      recordId: target.userId,
      beforeValues: before,
      afterValues: { status: target.status, lockedUntil: target.lockedUntil, revokedSessions, reason },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    persistSecurityState?.();

    return apiOk(res, { userId: target.userId, status: target.status, revokedSessions }, 'Emergency lock executed.');
  });

  router.post('/emergency/revoke-all-sessions/:userId', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const target = securityStore.findUserByUserId(req.params.userId);
    if (!target) return apiFail(res, 'Target user not found.', 404);

    const prevRevoked = new Set(securityStore.revokedTokenHashes);
    const prevSessions = new Map(
      Array.from(securityStore.sessions.entries()).map(([k, s]) => [k, structuredClone(s)])
    );

    let revokedSessions = 0;
    const sessionsToSync: ServerSession[] = [];
    for (const [tokenHashKey, s] of securityStore.sessions.entries()) {
      if (s.userId === target.userId && s.status === 'ACTIVE') {
        markSessionRevokedLocal(tokenHashKey, s);
        sessionsToSync.push(s);
        revokedSessions += 1;
      }
    }

    try {
      await assertRequiredAdminFirestoreWrite(`phase08 revoke-all-sessions (${target.userId})`, () =>
        Promise.all(sessionsToSync.map((s) => syncSessionRecordToFirebase(s)))
      );
    } catch (err) {
      securityStore.revokedTokenHashes.clear();
      prevRevoked.forEach((h) => securityStore.revokedTokenHashes.add(h));
      securityStore.sessions.clear();
      prevSessions.forEach((s, k) => securityStore.sessions.set(k, s));
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiFail(
        res,
        err instanceof Error ? err.message : 'Unable to persist session revocation to Cloud Firestore.',
        status
      );
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'FORCE_LOGOUT_ALL_SESSIONS',
      module: 'sessions',
      recordId: target.userId,
      beforeValues: { activeSessionsBefore: revokedSessions },
      afterValues: { revokedSessions },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    persistSecurityState?.();

    return apiOk(res, { userId: target.userId, revokedSessions }, `Revoked ${revokedSessions} active session(s).`);
  });

  // ============================================================================
  // 4. TAMPER-EVIDENT BEFORE/AFTER AUDIT CHAIN
  // ============================================================================
  router.get('/audit-chain', requireAuth, requireSecurityViewer, (req: AuthedRequest, res) => {
    const { userId, module, actionType, actionResult, q, fromDate, toDate } = req.query;
    let list = [...p8.tamperAuditLogs];

    if (typeof userId === 'string' && userId.trim()) {
      const uid = userId.trim().toLowerCase();
      list = list.filter((e) => e.userId.toLowerCase().includes(uid));
    }
    if (typeof module === 'string' && module.trim()) {
      const m = module.trim().toLowerCase();
      list = list.filter((e) => e.module.toLowerCase() === m);
    }
    if (typeof actionType === 'string' && actionType.trim()) {
      const a = actionType.trim().toLowerCase();
      list = list.filter((e) => e.actionType.toLowerCase().includes(a));
    }
    if (typeof actionResult === 'string' && actionResult.trim()) {
      list = list.filter((e) => e.actionResult === actionResult.trim().toUpperCase());
    }
    if (typeof fromDate === 'string' && fromDate.trim()) {
      list = list.filter((e) => e.createdAt >= fromDate.trim());
    }
    if (typeof toDate === 'string' && toDate.trim()) {
      list = list.filter((e) => e.createdAt <= `${toDate.trim()}T23:59:59.999Z`);
    }
    if (typeof q === 'string' && q.trim()) {
      const term = q.trim().toLowerCase();
      list = list.filter(
        (e) =>
          e.userId.toLowerCase().includes(term) ||
          e.actionType.toLowerCase().includes(term) ||
          e.module.toLowerCase().includes(term) ||
          e.recordId.toLowerCase().includes(term) ||
          e.auditUuid.toLowerCase().includes(term)
      );
    }

    const integrity = p8.verifyAuditChainIntegrity();
    return apiOk(res, {
      entries: list,
      total: list.length,
      integrity,
    });
  });

  router.post('/audit-chain/verify', requireAuth, requireSecurityViewer, (req: AuthedRequest, res) => {
    const result = p8.verifyAuditChainIntegrity();
    if (!result.valid) {
      p8.raiseSecurityAlert({
        category: 'ENCRYPTION_INTEGRITY',
        severity: 'CRITICAL',
        title: 'Audit Trail Hash Chain Tampering Detected',
        description: `Verification detected hash mismatch at audit entry ${result.brokenEntryUuid}.`,
        relatedUserId: req.authUser?.userId,
      });
    }
    return apiOk(res, result, result.valid ? 'Audit hash chain verified intact.' : 'Audit hash chain broken!');
  });

  router.get('/audit-chain/export', requireAuth, requireSecurityViewer, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const format = String(req.query.format || 'csv').toLowerCase();

    if (
      !securityStore.hasPermission(actor, 'security_logs', 'VIEW') &&
      !securityStore.hasReportPermission(actor, 'report.export.excel')
    ) {
      return apiFail(res, 'Forbidden: missing permission to export audit trail packages.', 403);
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'EXPORT_AUDIT_LOGS',
      module: 'audit_logs',
      recordId: `EXPORT-${format.toUpperCase()}`,
      beforeValues: null,
      afterValues: { entriesExported: p8.tamperAuditLogs.length, format },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="mun-audit-chain.json"');
      return res.send(JSON.stringify({ exportedAt: new Date().toISOString(), entries: p8.tamperAuditLogs }, null, 2));
    }

    const header = 'AuditUUID,Timestamp,UserID,Role,ActionType,Module,RecordID,Result,EntryHash';
    const rows = p8.tamperAuditLogs.map((e) =>
      [
        e.auditUuid,
        e.createdAt,
        e.userId,
        e.userRole,
        `"${e.actionType.replace(/"/g, '""')}"`,
        e.module,
        `"${e.recordId.replace(/"/g, '""')}"`,
        e.actionResult,
        e.entryHash,
      ].join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mun-audit-chain.csv"');
    return res.send([header, ...rows].join('\n'));
  });

  // ============================================================================
  // 5. CUSTOM ROLES, PERMISSION GROUPS, TEMP PERMISSIONS & APPROVAL REQUESTS
  // ============================================================================
  router.get('/custom-roles', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'roles', 'VIEW') &&
      !securityStore.hasPermission(actor, 'security_logs', 'VIEW')
    ) {
      return apiFail(res, 'Forbidden: missing roles.VIEW permission.', 403);
    }
    return apiOk(res, p8.customRoles);
  });

  router.post('/custom-roles', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const { roleName, baseRole, description, permissions } = req.body ?? {};
    if (!roleName || String(roleName).trim().length < 2) {
      return apiFail(res, 'Role name is required.', 422);
    }
    const base = String(baseRole || 'STAFF').toUpperCase() as 'MANAGER' | 'STAFF';
    if (!['MANAGER', 'STAFF'].includes(base)) {
      return apiFail(res, 'Custom roles must inherit from MANAGER or STAFF.', 422);
    }
    const cleanPerms: Record<string, boolean> = {};
    if (permissions && typeof permissions === 'object') {
      for (const [k, v] of Object.entries(permissions)) {
        if (isValidPermissionKey(k)) {
          cleanPerms[k] = Boolean(v);
        }
      }
    }
    const created = {
      roleCode: p8.nextCode('CROLE'),
      roleName: sanitizeText(String(roleName)),
      baseRole: base,
      description: sanitizeText(String(description || '')),
      permissions: cleanPerms,
      status: 'ACTIVE' as const,
      createdBy: actor.userId,
      createdAt: new Date().toISOString(),
    };
    p8.customRoles.unshift(created);
    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'CREATE_CUSTOM_ROLE',
      module: 'roles',
      recordId: created.roleCode,
      beforeValues: null,
      afterValues: created,
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    return apiOk(res, created, 'Custom role created.', 201);
  });

  router.post('/custom-roles/:roleCode/assign', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const roleDef = p8.customRoles.find((r) => r.roleCode === req.params.roleCode);
    if (!roleDef) return apiFail(res, 'Custom role not found.', 404);
    const target = securityStore.findUserByUserId(String(req.body?.userId || ''));
    if (!target) return apiFail(res, 'Target user not found.', 404);
    if (target.userId === actor.userId) {
      return apiFail(res, 'Users cannot assign a custom sub-role to themselves.', 403);
    }
    if (securityStore.isMasterAdminUser(target)) {
      return apiFail(res, 'Cannot reassign Master Admin account to a custom sub-role.', 403);
    }

    const prevCode = target.customRoleCode;
    const prevUpdatedAt = target.updatedAt;
    target.customRoleCode = roleDef.roleCode;
    target.updatedAt = new Date().toISOString();
    try {
      await assertRequiredAdminFirestoreWrite(`phase08 custom role (${target.userId})`, () =>
        syncUserRecordToFirebase(target)
      );
    } catch (err) {
      target.customRoleCode = prevCode;
      target.updatedAt = prevUpdatedAt;
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiFail(
        res,
        err instanceof Error ? err.message : 'Unable to persist custom role assignment to Cloud Firestore.',
        status
      );
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'ASSIGN_CUSTOM_ROLE',
      module: 'roles',
      recordId: target.userId,
      beforeValues: { customRoleCode: prevCode || null },
      afterValues: { customRoleCode: roleDef.roleCode },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    persistSecurityState?.();

    return apiOk(
      res,
      { userId: target.userId, customRoleCode: target.customRoleCode, effectivePermissions: securityStore.getEffectivePermissions(target) },
      `Assigned custom role ${roleDef.roleName} to ${target.userId}.`
    );
  });

  router.get('/permission-groups', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'permissions', 'VIEW') &&
      !securityStore.hasPermission(actor, 'security_logs', 'VIEW')
    ) {
      return apiFail(res, 'Forbidden: missing permissions.VIEW permission.', 403);
    }
    return apiOk(res, p8.permissionGroups);
  });

  router.post('/permission-groups/:groupCode/apply', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const group = p8.permissionGroups.find((g) => g.groupCode === req.params.groupCode);
    if (!group) return apiFail(res, 'Permission group not found.', 404);
    const target = securityStore.findUserByUserId(String(req.body?.userId || ''));
    if (!target) return apiFail(res, 'Target user not found.', 404);
    if (target.userId === actor.userId) {
      return apiFail(res, 'Users cannot apply permission groups to their own account.', 403);
    }
    if (securityStore.isMasterAdminUser(target)) {
      return apiFail(res, 'Cannot overwrite Master Admin permissions.', 403);
    }

    const before = { ...target.customPermissions };
    const prevUpdatedAt = target.updatedAt;
    for (const [k, v] of Object.entries(group.permissions)) {
      if (v && isValidPermissionKey(k)) {
        target.customPermissions[k] = true;
      }
    }
    target.updatedAt = new Date().toISOString();
    try {
      await assertRequiredAdminFirestoreWrite(`phase08 apply permission group (${target.userId})`, () =>
        syncUserRecordToFirebase(target)
      );
    } catch (err) {
      target.customPermissions = before;
      target.updatedAt = prevUpdatedAt;
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return apiFail(
        res,
        err instanceof Error ? err.message : 'Unable to persist permission group changes to Cloud Firestore.',
        status
      );
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'APPLY_PERMISSION_GROUP',
      module: 'permissions',
      recordId: target.userId,
      beforeValues: before,
      afterValues: { groupCode: group.groupCode, customPermissions: { ...target.customPermissions } },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    persistSecurityState?.();

    return apiOk(res, { userId: target.userId, permissions: securityStore.getEffectivePermissions(target) }, `Applied ${group.groupName} to ${target.userId}.`);
  });

  router.get('/temporary-permissions', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'permissions', 'VIEW') &&
      !securityStore.hasPermission(actor, 'security_logs', 'VIEW')
    ) {
      return apiFail(res, 'Forbidden: missing permissions.VIEW permission.', 403);
    }
    // Refresh expiration statuses dynamically
    const now = Date.now();
    for (const g of p8.temporaryPermissions) {
      if (g.status === 'ACTIVE' && Date.parse(g.expiresAt) <= now) {
        g.status = 'EXPIRED';
      }
    }
    return apiOk(res, p8.temporaryPermissions);
  });

  router.post('/temporary-permissions', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const { userId, permissionKey, reason, durationHours, expiresAt } = req.body ?? {};
    const target = securityStore.findUserByUserId(String(userId || ''));
    if (!target) return apiFail(res, 'Target user not found.', 404);
    if (target.userId === actor.userId) {
      return apiFail(res, 'Users cannot grant temporary permissions to themselves.', 403);
    }
    if (securityStore.isMasterAdminUser(target)) {
      return apiFail(res, 'Cannot grant temporary permissions to the Master Admin account.', 403);
    }
    const cleanPermKey = typeof permissionKey === 'string' ? sanitizeText(permissionKey).trim() : '';
    if (!cleanPermKey || !isValidPermissionKey(cleanPermKey)) {
      return apiFail(res, 'A valid canonical permissionKey is required.', 422);
    }

    const expiryIso =
      typeof expiresAt === 'string' && Number.isFinite(Date.parse(expiresAt))
        ? new Date(expiresAt).toISOString()
        : new Date(Date.now() + Math.max(1, Number(durationHours || 24)) * 3600_000).toISOString();

    const grant = {
      grantCode: p8.nextCode('TPRM'),
      userId: target.userId,
      permissionKey: cleanPermKey,
      reason: sanitizeText(String(reason || 'Time-bound operational delegation')),
      grantedBy: actor.userId,
      expiresAt: expiryIso,
      status: 'ACTIVE' as const,
      createdAt: new Date().toISOString(),
    };
    p8.temporaryPermissions.unshift(grant);

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'GRANT_TEMPORARY_PERMISSION',
      module: 'permissions',
      recordId: target.userId,
      beforeValues: null,
      afterValues: grant,
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    return apiOk(res, grant, `Granted temporary ${grant.permissionKey} until ${grant.expiresAt}.`, 201);
  });

  router.post('/temporary-permissions/:grantCode/revoke', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const grant = p8.temporaryPermissions.find((g) => g.grantCode === req.params.grantCode);
    if (!grant) return apiFail(res, 'Temporary grant not found.', 404);
    grant.status = 'REVOKED';

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'REVOKE_TEMPORARY_PERMISSION',
      module: 'permissions',
      recordId: grant.userId,
      beforeValues: { status: 'ACTIVE', permissionKey: grant.permissionKey },
      afterValues: { status: 'REVOKED' },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    return apiOk(res, grant, 'Temporary permission revoked.');
  });

  router.get('/permission-requests', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'permissions', 'VIEW')) {
      return apiFail(res, 'Forbidden: missing permissions.VIEW permission.', 403);
    }
    return apiOk(res, p8.permissionChangeRequests);
  });

  router.post('/permission-requests', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'permissions', 'ASSIGN')) {
      return apiFail(res, 'Forbidden: permissions.ASSIGN permission required to propose permission changes.', 403);
    }
    const { targetUserId, proposedPermissions, reason } = req.body ?? {};
    const target = securityStore.findUserByUserId(String(targetUserId || ''));
    if (!target) return apiFail(res, 'Target user not found.', 404);
    if (target.userId === actor.userId) {
      return apiFail(res, 'Users cannot propose permission changes for themselves.', 403);
    }
    if (securityStore.isMasterAdminUser(target)) {
      return apiFail(res, 'Cannot propose permission changes for Master Admin.', 403);
    }
    if (!proposedPermissions || typeof proposedPermissions !== 'object' || Array.isArray(proposedPermissions)) {
      return apiFail(res, 'proposedPermissions map is required.', 422);
    }

    const sanitizedProposed: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(proposedPermissions as Record<string, unknown>)) {
      if (!isValidPermissionKey(k)) {
        return apiFail(res, `Invalid permission key in request: ${sanitizeText(k)}`, 422);
      }
      sanitizedProposed[k] = Boolean(v);
    }
    if (Object.keys(sanitizedProposed).length === 0) {
      return apiFail(res, 'At least one valid permission key is required.', 422);
    }

    const request = {
      requestCode: p8.nextCode('PREQ'),
      targetUserId: target.userId,
      proposedPermissions: sanitizedProposed,
      reason: sanitizeText(String(reason || 'Operational permission adjustment request')),
      proposedBy: actor.userId,
      status: 'PENDING' as const,
      reviewedBy: null,
      reviewNotes: null,
      createdAt: new Date().toISOString(),
      reviewedAt: null,
    };
    p8.permissionChangeRequests.unshift(request);
    return apiOk(res, request, 'Permission change request queued for Admin approval.', 201);
  });

  router.post('/permission-requests/:requestCode/review', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const reqItem = p8.permissionChangeRequests.find((r) => r.requestCode === req.params.requestCode);
    if (!reqItem) return apiFail(res, 'Permission request not found.', 404);
    if (reqItem.status !== 'PENDING') {
      return apiFail(res, `Request is already ${reqItem.status}.`, 400);
    }

    const approve = Boolean(req.body?.approve);
    const notes = sanitizeText(String(req.body?.notes || (approve ? 'Approved' : 'Rejected')));
    const target = securityStore.findUserByUserId(reqItem.targetUserId);
    if (!target) return apiFail(res, 'Target user missing.', 404);
    if (approve) {
      if (target.userId === actor.userId) {
        return apiFail(res, 'Admins cannot approve permission changes targeting themselves.', 403);
      }
      if (securityStore.isMasterAdminUser(target)) {
        return apiFail(res, 'Cannot alter Master Admin permissions.', 403);
      }
    }

    const beforePerms = { ...target.customPermissions };
    const prevTargetUpdatedAt = target.updatedAt;
    const prevReq = structuredClone(reqItem);
    reqItem.status = approve ? 'APPROVED' : 'REJECTED';
    reqItem.reviewedBy = actor.userId;
    reqItem.reviewNotes = notes;
    reqItem.reviewedAt = new Date().toISOString();

    if (approve) {
      for (const [k, v] of Object.entries(reqItem.proposedPermissions)) {
        if (isValidPermissionKey(k)) {
          target.customPermissions[k] = Boolean(v);
        }
      }
      target.updatedAt = reqItem.reviewedAt;
      try {
        await assertRequiredAdminFirestoreWrite(`phase08 approve permission change (${target.userId})`, () =>
          syncUserRecordToFirebase(target)
        );
      } catch (err) {
        Object.assign(reqItem, prevReq);
        target.customPermissions = beforePerms;
        target.updatedAt = prevTargetUpdatedAt;
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return apiFail(
          res,
          err instanceof Error ? err.message : 'Unable to persist approved permission change to Cloud Firestore.',
          status
        );
      }
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: approve ? 'APPROVE_PERMISSION_CHANGE' : 'REJECT_PERMISSION_CHANGE',
      module: 'permissions',
      recordId: reqItem.requestCode,
      beforeValues: beforePerms,
      afterValues: approve ? { ...target.customPermissions } : { status: 'REJECTED', notes },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    persistSecurityState?.();

    return apiOk(res, reqItem, `Permission request ${reqItem.status}.`);
  });

  // ============================================================================
  // 6. BACKUP SCHEDULES, 3-TIER STORAGE, ENCRYPTION KEY ROTATION & SNAPSHOTS
  // ============================================================================
  router.get('/backups/schedules', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.backupSchedules);
  });

  router.put('/backups/schedules/:scheduleCode', requireAuth, requireSecurityAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const sched = p8.backupSchedules.find((s) => s.scheduleCode === req.params.scheduleCode);
    if (!sched) return apiFail(res, 'Schedule not found.', 404);

    const before = { ...sched };
    if (typeof req.body?.enabled === 'boolean') sched.enabled = req.body.enabled;
    if (typeof req.body?.runTimeIst === 'string' && /^\d{2}:\d{2}$/.test(req.body.runTimeIst)) {
      sched.runTimeIst = req.body.runTimeIst;
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'UPDATE_BACKUP_SCHEDULE',
      module: 'backup_schedules',
      recordId: sched.scheduleCode,
      beforeValues: before,
      afterValues: { ...sched },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    return apiOk(res, sched, 'Backup schedule updated.');
  });

  router.post('/backups/schedules/:scheduleCode/run', requireAuth, requireSecurityAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    try {
      const backup = await backupScheduler.executeSchedule(req.params.scheduleCode, actor.userId, {
        simulateCloudFailure: Boolean(req.body?.simulateCloudFailure),
      });
      return apiOk(res, backup, `Executed scheduled backup ${backup.backupCode}.`, 201);
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Scheduled backup failed.', 400);
    }
  });

  router.get('/backups/storage', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.storageLocations);
  });

  router.put('/backups/storage/cloud', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const { providerName, endpointOrPath, credentialsSecret, capacityLimitMb } = req.body ?? {};
    let updated;
    try {
      updated = p8.configureCloudStorage({
        providerName: String(providerName || 'Cloud Object Storage'),
        endpointOrPath: String(endpointOrPath || ''),
        credentialsSecret: typeof credentialsSecret === 'string' ? credentialsSecret : undefined,
        capacityLimitMb: typeof capacityLimitMb === 'number' ? capacityLimitMb : undefined,
      });
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Invalid cloud backup storage endpoint.', 422);
    }

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'CONFIGURE_CLOUD_BACKUP_STORAGE',
      module: 'backup_storage',
      recordId: 'CLOUD_STORAGE',
      beforeValues: null,
      afterValues: {
        providerName: updated.providerName,
        endpointOrPath: updated.endpointOrPath,
        isConfigured: updated.isConfigured,
        connectionStatus: updated.connectionStatus,
      },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    return apiOk(res, updated, updated.isConfigured ? 'Cloud backup storage configured.' : 'Cloud storage saved (missing credentials or endpoint).');
  });

  router.post('/backups/create', requireAuth, requireSecurityAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const freq = (String(req.body?.frequency || 'MANUAL').toUpperCase()) as
      | 'MANUAL'
      | 'DAILY'
      | 'WEEKLY'
      | 'MONTHLY'
      | 'FINANCIAL_YEAR';
    const rawIdemKey =
      (typeof req.headers['x-idempotency-key'] === 'string' && req.headers['x-idempotency-key'].trim()) ||
      (typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()) ||
      '';
    try {
      const produceBackup = () =>
        p8.createFullBackupSnapshot({
          frequency: freq,
          triggeredBy: actor.userId,
          simulateCloudFailure: Boolean(req.body?.simulateCloudFailure),
          simulatePrimaryFailure: Boolean(req.body?.simulatePrimaryFailure),
        });

      let duplicateReplay = false;
      let rec: Awaited<ReturnType<typeof produceBackup>>;
      if (rawIdemKey) {
        const out = await executeIdempotentMutation({
          req,
          res,
          scope: 'phase08_backup_create',
          actorUserId: actor.userId,
          fallbackIdempotencyKey: rawIdemKey,
          run: produceBackup,
        });
        duplicateReplay = out.duplicate;
        rec = out.result;
      } else {
        rec = await produceBackup();
      }

      if (!duplicateReplay) {
        p8.recordBeforeAfterAudit({
          userId: actor.userId,
          userRole: actor.role,
          actionType: 'CREATE_ENCRYPTED_BACKUP',
          module: 'backups',
          recordId: rec.backupCode,
          beforeValues: null,
          afterValues: {
            backupCode: rec.backupCode,
            versionNo: rec.versionNo,
            keyVersion: rec.keyVersion,
            checksumSha256: rec.checksumSha256,
            status: rec.status,
          },
          ipAddress: getClientIp(req),
          deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
          actionResult: rec.status === 'FAILED' ? 'FAILURE' : 'SUCCESS',
        });
      }

      return apiOk(
        res,
        rec,
        duplicateReplay
          ? `Idempotent replay: encrypted backup ${rec.backupCode} already created (${rec.status}).`
          : `Encrypted backup ${rec.backupCode} created (${rec.status}).`,
        rec.status === 'FAILED' ? 500 : duplicateReplay ? 200 : 201
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Backup creation failed.';
      const status =
        err instanceof FirestorePersistenceError
          ? err.statusCode
          : msg.includes('CONCURRENT_BACKUP_IN_PROGRESS')
            ? 409
            : 500;
      return apiFail(res, msg, status);
    }
  });

  router.get('/backups/history', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, {
      backups: p8.backupHistory,
      integrityLogs: p8.backupIntegrityLogs,
      retentionPolicy: p8.settings.backupRetentionPolicy,
    });
  });

  router.get('/backups/compare', requireAuth, requireSecurityViewer, (req, res) => {
    const baseCode = String(req.query.base || '');
    const targetCode = String(req.query.target || '');
    if (!baseCode || !targetCode) {
      return apiFail(res, 'Query params base and target backup codes are required.', 422);
    }
    try {
      return apiOk(res, p8.compareBackups(baseCode, targetCode));
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Comparison failed.', 404);
    }
  });

  router.get('/backups/:backupCode/download', requireAuth, requireSecurityAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    try {
      const bundle = p8.getSerializedBackupBundle(req.params.backupCode);
      p8.recordBeforeAfterAudit({
        userId: actor.userId,
        userRole: actor.role,
        actionType: 'DOWNLOAD_ENCRYPTED_BACKUP',
        module: 'backups',
        recordId: req.params.backupCode,
        beforeValues: null,
        afterValues: { downloadedBytes: bundle.length },
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        actionResult: 'SUCCESS',
      });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${req.params.backupCode}.enc.json"`);
      return res.send(bundle);
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Backup not found.', 404);
    }
  });

  router.post('/backups/:backupCode/verify', requireAuth, requireSecurityViewer, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    try {
      const result = p8.verifyBackupRecord(req.params.backupCode, actor.userId, 'MANUAL_VERIFY');
      return apiOk(
        res,
        {
          verified: result.verified,
          log: result.log,
        },
        `Backup ${req.params.backupCode} integrity verified.`
      );
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Integrity verification failed.', 422);
    }
  });

  router.get('/encryption/keys', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.keyRing);
  });

  router.post('/encryption/rotate', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const beforeVersion = p8.settings.activeEncryptionKeyVersion;
    const rotated = p8.rotateEncryptionKey(actor.userId);
    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'ROTATE_BACKUP_ENCRYPTION_KEY',
      module: 'encryption_keys',
      recordId: rotated.keyVersion,
      beforeValues: { activeKeyVersion: beforeVersion },
      afterValues: { activeKeyVersion: rotated.keyVersion },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });
    return apiOk(res, { activeKey: rotated, keyRing: p8.keyRing }, `Encryption key rotated to ${rotated.keyVersion}.`, 201);
  });

  // ============================================================================
  // 7. RESTORE PREVIEW & EXECUTION (ADMIN ONLY)
  // ============================================================================
  router.get('/restore/history', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.restoreHistory);
  });

  router.post('/restore/preview', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const backupCode = String(req.body?.backupCode || '');
    const scope = (String(req.body?.scope || 'FULL').toUpperCase()) as RestoreScopeKey;
    if (!backupCode) return apiFail(res, 'backupCode is required.', 422);
    try {
      const preview = p8.previewRestore(backupCode, scope, actor.userId);
      return apiOk(res, preview, 'Restore preview generated and backup integrity verified.');
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Restore preview failed.', 422);
    }
  });

  router.post('/restore/execute', requireAuth, requireMasterAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const sess = req.authSession;
    if (!sess || !sess.reauthenticatedUntil || sess.reauthenticatedUntil <= Date.now()) {
      return apiFail(
        res,
        'Recent password/MFA re-authentication is required before executing a restore.',
        403,
        { code: ['STEP_UP_REAUTH_REQUIRED'] }
      );
    }
    const { backupCode, previewId, scope, confirmationText } = req.body ?? {};
    if (!backupCode || !previewId) {
      return apiFail(res, 'backupCode and previewId are required.', 422);
    }
    try {
      const isTestRuntime =
        process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
      const historyRec = await p8.executeRestore({
        backupCode: String(backupCode),
        previewId: String(previewId),
        scope: (String(scope || 'FULL').toUpperCase()) as RestoreScopeKey,
        confirmationText: String(confirmationText || ''),
        actor,
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        simulateMidRestoreFailure: Boolean(req.body?.simulateMidRestoreFailure),
        simulateRollbackStepFailure: isTestRuntime
          ? req.body?.simulateRollbackStepFailure
          : undefined,
      });
      return apiOk(res, historyRec, `Restore ${historyRec.restoreCode} completed.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Restore execution failed.';
      const status =
        err instanceof FirestorePersistenceError
          ? err.statusCode
          : msg.includes('CONCURRENT_RESTORE_IN_PROGRESS')
            ? 409
            : 422;
      return apiFail(res, msg, status);
    }
  });

  // ============================================================================
  // 8. DATA RECOVERY: SOFT DELETE ARCHIVE, RESTORE & PERMANENT DELETE APPROVAL
  // ============================================================================
  router.get('/recovery/deleted', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, {
      deletedRecords: p8.listUnifiedSoftDeleted(),
      recoveryLogs: p8.dataRecoveryLogs,
    });
  });

  router.post('/recovery/soft-delete', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'customers', 'EDIT') &&
      !securityStore.hasPermission(actor, 'approvals', 'MANAGE')
    ) {
      return apiFail(res, 'Forbidden: Missing permission to soft-delete protected records.', 403);
    }
    const { entityType, entityId, reason } = req.body ?? {};
    if (!entityType || !entityId) {
      return apiFail(res, 'entityType and entityId are required.', 422);
    }
    try {
      const item = p8.softDeleteEntity({
        entityType: String(entityType).toUpperCase() as DeletedRecordItem['entityType'],
        entityId: String(entityId),
        reason: String(reason || 'Archived by operator'),
        actor,
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      });
      return apiOk(res, item, `Record ${item.entityId} moved to Soft Delete Archive.`, 201);
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Soft delete failed.', 422);
    }
  });

  router.post('/recovery/:deletionCode/restore', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'customers', 'EDIT') &&
      !securityStore.hasPermission(actor, 'approvals', 'MANAGE')
    ) {
      return apiFail(res, 'Forbidden: Missing permission to recover soft-deleted records.', 403);
    }
    try {
      const recovered = p8.recoverDeletedEntity({
        deletionCode: req.params.deletionCode,
        reason: String(req.body?.reason || 'Restored from Data Recovery Center'),
        actor,
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      });
      return apiOk(res, recovered, `Record ${recovered.entityId} recovered.`);
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Recovery failed.', 422);
    }
  });

  router.post('/recovery/:deletionCode/permanent-request', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'customers', 'EDIT') &&
      !securityStore.hasPermission(actor, 'approvals', 'MANAGE')
    ) {
      return apiFail(res, 'Forbidden.', 403);
    }
    try {
      const updated = p8.requestPermanentDelete({
        deletionCode: req.params.deletionCode,
        reason: String(req.body?.reason || 'Requested permanent cleanup'),
        actor,
      });
      return apiOk(res, updated, 'Permanent deletion request queued for Admin approval.');
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Permanent delete request blocked.', 422);
    }
  });

  router.post('/recovery/:deletionCode/permanent-review', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    try {
      const reviewed = p8.reviewPermanentDelete({
        deletionCode: req.params.deletionCode,
        approve: Boolean(req.body?.approve),
        reason: String(req.body?.reason || ''),
        actor,
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      });
      return apiOk(res, reviewed, `Permanent deletion ${reviewed.recoveryStatus}.`);
    } catch (err) {
      return apiFail(res, err instanceof Error ? err.message : 'Permanent delete review blocked.', 422);
    }
  });

  // ============================================================================
  // 9. SECURITY ALERTS, INCIDENTS & SYSTEM HEALTH
  // ============================================================================
  router.get('/alerts', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.securityAlerts);
  });

  router.post('/alerts/:alertCode/acknowledge', requireAuth, requireSecurityViewer, (req: AuthedRequest, res) => {
    const alert = p8.securityAlerts.find((a) => a.alertCode === req.params.alertCode);
    if (!alert) return apiFail(res, 'Security alert not found.', 404);
    alert.status = 'ACKNOWLEDGED';
    alert.acknowledgedBy = req.authUser!.userId;
    return apiOk(res, alert, 'Alert acknowledged.');
  });

  router.post('/alerts/:alertCode/resolve', requireAuth, requireSecurityAdmin, (req: AuthedRequest, res) => {
    const alert = p8.securityAlerts.find((a) => a.alertCode === req.params.alertCode);
    if (!alert) return apiFail(res, 'Security alert not found.', 404);
    alert.status = 'RESOLVED';
    alert.resolvedBy = req.authUser!.userId;
    alert.resolutionNotes = sanitizeText(String(req.body?.notes || 'Investigated and resolved by Admin'));
    alert.resolvedAt = new Date().toISOString();
    return apiOk(res, alert, 'Alert resolved.');
  });

  router.get('/incidents', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.securityIncidents);
  });

  router.post('/incidents', requireAuth, requireSecurityViewer, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const { category, severity, title, description, assignedTo } = req.body ?? {};
    if (!title || String(title).trim().length < 3) {
      return apiFail(res, 'Incident title is required.', 422);
    }
    const now = new Date().toISOString();
    const incident: SecurityIncidentRecord = {
      incidentCode: p8.nextCode('INC'),
      category: sanitizeText(String(category || 'SECURITY_EVENT')),
      severity: (String(severity || 'HIGH').toUpperCase()) as SecurityIncidentRecord['severity'],
      title: sanitizeText(String(title)),
      description: sanitizeText(String(description || '')),
      reportedBy: actor.userId,
      assignedTo: assignedTo ? sanitizeText(String(assignedTo)) : 'MC2627110001',
      investigationStatus: 'OPEN',
      resolutionNotes: '',
      createdAt: now,
      updatedAt: now,
    };
    p8.securityIncidents.unshift(incident);
    p8.raiseSecurityAlert({
      category: 'SECURITY_INCIDENT',
      severity: incident.severity,
      title: `Security Incident Logged: ${incident.incidentCode}`,
      description: incident.title,
      relatedUserId: actor.userId,
    });
    return apiOk(res, incident, `Incident ${incident.incidentCode} registered.`, 201);
  });

  router.patch('/incidents/:incidentCode', requireAuth, requireSecurityAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const inc = p8.securityIncidents.find((i) => i.incidentCode === req.params.incidentCode);
    if (!inc) return apiFail(res, 'Security incident not found.', 404);
    const beforeStatus = inc.investigationStatus;
    if (req.body?.investigationStatus) {
      inc.investigationStatus = String(req.body.investigationStatus).toUpperCase() as SecurityIncidentRecord['investigationStatus'];
    }
    if (typeof req.body?.resolutionNotes === 'string') {
      inc.resolutionNotes = sanitizeText(req.body.resolutionNotes);
    }
    if (typeof req.body?.assignedTo === 'string') {
      inc.assignedTo = sanitizeText(req.body.assignedTo);
    }
    inc.updatedAt = new Date().toISOString();

    p8.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'UPDATE_SECURITY_INCIDENT',
      module: 'security_incidents',
      recordId: inc.incidentCode,
      beforeValues: { investigationStatus: beforeStatus },
      afterValues: { investigationStatus: inc.investigationStatus, resolutionNotes: inc.resolutionNotes },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      actionResult: 'SUCCESS',
    });

    return apiOk(res, inc, `Incident ${inc.incidentCode} updated.`);
  });

  router.get('/health', requireAuth, requireSecurityViewer, (_req, res) => {
    return apiOk(res, p8.getSystemHealth());
  });

  app.use('/api/v1/security', router);
  app.use('/api/security', router);
}
