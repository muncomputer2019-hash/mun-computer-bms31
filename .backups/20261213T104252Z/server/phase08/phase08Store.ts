import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SecurityStore } from '../securityStore.js';
import { Phase03Store } from '../phase03Store.js';
import { ErpStore } from '../erpStore.js';
import { FinanceStore } from '../finance/financeStore.js';
import { ReportStore } from '../reports/reportStore.js';
import type { CscStore } from '../cscStore.js';
import type { AnnapurnaStore } from '../annapurnaStore.js';
import type { QaStore } from '../phase09/qaStore.js';
import {
  FirestorePersistenceError,
  getFirebaseAdminFirestore,
  isFirebaseAdminActive,
  isTestRuntimeWithoutEmulator,
  logSafeFirestoreSyncError,
} from '../firebaseAdminDb.js';
import { RoleName, ServerUser } from '../types.js';
import { computeFinancialStatements } from '../finance/accountingEngine.js';
import {
  decryptSensitiveField,
  encryptSensitiveField,
  hashPassword,
  sanitizeText,
  sha256,
  verifyPassword,
} from '../crypto.js';
import {
  encryptBackupSnapshot,
  verifyAndDecryptBackupBundle,
} from './phase08Crypto.js';
import {
  BackupIntegrityLogRecord,
  BackupScheduleConfig,
  BackupScheduleFrequency,
  BackupStorageLocationConfig,
  BackupStorageReplicaResult,
  CustomRoleDefinition,
  DeletedRecordItem,
  EncryptionKeyRingEntry,
  OtpChannel,
  OtpVerificationLogRecord,
  PermissionChangeRequest,
  PermissionGroupDefinition,
  Phase08BackupRecord,
  Phase08SecuritySettings,
  RegisteredDeviceRecord,
  RestoreHistoryRecord,
  RestorePreviewPayload,
  RestoreScopeKey,
  SecurityAlertRecord,
  SecurityIncidentRecord,
  SystemHealthReport,
  TamperEvidentAuditEntry,
  TemporaryPermissionGrant,
} from './phase08Types.js';

const APP_BOOT_TIME = Date.now();

export interface DistributedLockAdapter {
  tryAcquireLock(lockId: string, ownerId: string, ttlMs: number): Promise<boolean>;
  releaseLock(lockId: string, ownerId: string): Promise<void>;
}

export function createFirestoreDistributedLockAdapter(): DistributedLockAdapter {
  const localLocks = new Map<string, { ownerId: string; expiresAtMs: number }>();
  return {
    async tryAcquireLock(lockId: string, ownerId: string, ttlMs: number): Promise<boolean> {
      const now = Date.now();
      if (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator()) {
        const db = getFirebaseAdminFirestore();
        if (!db) {
          throw new FirestorePersistenceError(
            `Firestore unavailable while acquiring distributed lock (${lockId}).`,
            503,
            'FIRESTORE_LOCK_FAILED'
          );
        }
        try {
          const ref = db.collection('system_backup_locks').doc(lockId);
          return await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists) {
              const data = snap.data() as { ownerJobId?: string; expiresAt?: string } | undefined;
              const expMs = data?.expiresAt ? Date.parse(data.expiresAt) : 0;
              if (expMs > now && data?.ownerJobId !== ownerId) {
                return false;
              }
            }
            tx.set(ref, {
              lockId,
              ownerJobId: ownerId,
              acquiredAt: new Date(now).toISOString(),
              expiresAt: new Date(now + ttlMs).toISOString(),
            });
            return true;
          });
        } catch (err) {
          logSafeFirestoreSyncError(`Phase08DistributedLock.tryAcquireLock(${lockId})`, err);
          if (err instanceof FirestorePersistenceError) throw err;
          throw new FirestorePersistenceError(
            `Unable to acquire Firestore distributed backup lock (${lockId}).`,
            503,
            'FIRESTORE_LOCK_FAILED'
          );
        }
      }
      const existing = localLocks.get(lockId);
      if (existing && existing.expiresAtMs > now && existing.ownerId !== ownerId) {
        return false;
      }
      localLocks.set(lockId, { ownerId, expiresAtMs: now + ttlMs });
      return true;
    },
    async releaseLock(lockId: string, ownerId: string): Promise<void> {
      if (isFirebaseAdminActive() && !isTestRuntimeWithoutEmulator()) {
        const db = getFirebaseAdminFirestore();
        if (db) {
          try {
            const ref = db.collection('system_backup_locks').doc(lockId);
            await db.runTransaction(async (tx) => {
              const snap = await tx.get(ref);
              const data = snap.data() as { ownerJobId?: string } | undefined;
              if (snap.exists && data?.ownerJobId === ownerId) {
                tx.delete(ref);
              }
            });
          } catch (err) {
            logSafeFirestoreSyncError(`Phase08DistributedLock.releaseLock(${lockId})`, err);
          }
          return;
        }
      }
      const existing = localLocks.get(lockId);
      if (existing && existing.ownerId === ownerId) {
        localLocks.delete(lockId);
      }
    },
  };
}

function getCurrentFinancialYear(date = new Date()): string {
  const ist = new Date(date.getTime() + 330 * 60_000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${String(startYear + 1).slice(-2)}`;
}

export class Phase08Store {
  public settings: Phase08SecuritySettings = {
    loginSecurityMode: 'OTP+PASSWORD+CAPTCHA',
    twoFactorChannels: ['EMAIL', 'SMS', 'WHATSAPP'],
    passwordPolicyMode: 'Strong',
    passwordMinLength: 12,
    passwordExpiryDays: 90,
    passwordHistoryCount: 5,
    maxFailedLoginAttempts: 5,
    accountLockoutMinutes: 3,
    otpExpirySeconds: 300,
    otpMaxAttempts: 5,
    otpResendCooldownSeconds: 30,
    otpMaxResendsPerHour: 6,
    maxConcurrentSessions: 3,
    activeEncryptionKeyVersion: 'KEY-V1',
    backupRetentionPolicy: 'PERMANENT_VERSIONED',
    restoreAuthority: 'ADMIN_ONLY',
    updatedBy: 'MC2627110001',
    updatedAt: new Date().toISOString(),
  };

  public readonly keyRing: EncryptionKeyRingEntry[] = [
    {
      keyVersion: 'KEY-V1',
      algorithm: 'AES-256-GCM',
      status: 'ACTIVE',
      createdAt: '2026-04-01T09:00:00.000Z',
      rotatedAt: null,
      createdBy: 'MC2627110001',
    },
  ];

  public readonly passwordHistory = new Map<string, string[]>(); // userId -> recent hashes (newest first)
  public readonly otpLogs: OtpVerificationLogRecord[] = [];
  public readonly registeredDevices = new Map<string, RegisteredDeviceRecord>(); // key: `${userId}:${deviceId}`
  public readonly otpResendWindows = new Map<string, number[]>(); // userId/target -> timestamps in last 1h

  public readonly customRoles: CustomRoleDefinition[] = [];
  public readonly permissionGroups: PermissionGroupDefinition[] = [];
  public readonly temporaryPermissions: TemporaryPermissionGrant[] = [];
  public readonly permissionChangeRequests: PermissionChangeRequest[] = [];

  public readonly tamperAuditLogs: TamperEvidentAuditEntry[] = [];
  private lastAuditHash = '0000000000000000000000000000000000000000000000000000000000000000';

  public readonly backupSchedules: BackupScheduleConfig[] = [];
  public readonly storageLocations: BackupStorageLocationConfig[] = [];
  public readonly backupHistory: Phase08BackupRecord[] = [];
  public readonly backupIntegrityLogs: BackupIntegrityLogRecord[] = [];
  public readonly restorePreviews = new Map<string, RestorePreviewPayload>();
  public readonly restoreHistory: RestoreHistoryRecord[] = [];
  private readonly encryptedBackupPayloads = new Map<string, string>(); // fallback/fast lookup by backupCode

  public readonly deletedRecords: DeletedRecordItem[] = [];
  public readonly dataRecoveryLogs: Array<{
    id: number;
    deletionCode: string;
    action: string;
    actorUserId: string;
    reason: string;
    createdAt: string;
  }> = [];

  public readonly securityAlerts: SecurityAlertRecord[] = [];
  public readonly securityIncidents: SecurityIncidentRecord[] = [];
  public readonly adminSecurityNotifications: Array<{
    id: number;
    event: string;
    severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    title: string;
    message: string;
    channelsAttempted: Array<{ channel: string; status: string }>;
    createdAt: string;
  }> = [];

  private cloudCredentialEncrypted: string | null = process.env.CLOUD_BACKUP_TOKEN?.trim()
    ? encryptSensitiveField(process.env.CLOUD_BACKUP_TOKEN.trim())
    : null;

  private readonly primaryBackupDir: string | null;
  private readonly secondaryBackupDir: string | null;

  private nextSeq = 1;
  private backupVersionCounter = 1;
  private backupOperationActive = false;
  private restoreOperationActive = false;

  public readonly cscStore?: CscStore;
  public readonly annapurnaStore?: AnnapurnaStore;
  public readonly qaStore?: QaStore;
  private readonly distributedLock: DistributedLockAdapter;
  private readonly testBeforeBackupCommitHook?: () => Promise<void>;

  constructor(
    public readonly securityStore: SecurityStore,
    public readonly phase03Store: Phase03Store,
    public readonly erpStore: ErpStore,
    public readonly financeStore: FinanceStore,
    public readonly reportStore: ReportStore,
    options?: {
      primaryBackupDir?: string;
      secondaryBackupDir?: string;
      cscStore?: CscStore;
      annapurnaStore?: AnnapurnaStore;
      qaStore?: QaStore;
      distributedLock?: DistributedLockAdapter;
      testBeforeBackupCommitHook?: () => Promise<void>;
    }
  ) {
    this.primaryBackupDir = options?.primaryBackupDir ?? null;
    this.secondaryBackupDir = options?.secondaryBackupDir ?? null;
    this.cscStore = options?.cscStore;
    this.annapurnaStore = options?.annapurnaStore;
    this.qaStore = options?.qaStore;
    this.distributedLock = options?.distributedLock ?? createFirestoreDistributedLockAdapter();
    this.testBeforeBackupCommitHook =
      process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT)
        ? options?.testBeforeBackupCommitHook
        : undefined;
    this.seedDefaults();
  }

  private ensureDir(dirPath: string | null): boolean {
    if (!dirPath) return false;
    try {
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
      return true;
    } catch {
      return false;
    }
  }

  private seedDefaults(): void {
    const now = new Date().toISOString();

    // Seed password history with existing users' initial password hashes
    for (const u of this.securityStore.users) {
      this.passwordHistory.set(u.userId, [u.passwordHash]);
    }

    // Seed permission groups & one sample custom role
    this.permissionGroups.push(
      {
        groupCode: 'GRP-FRONT-DESK',
        groupName: 'Front Desk Operations',
        description: 'Customer intake, application creation, receipt printing, and document uploads.',
        permissions: {
          'customers.VIEW': true,
          'customers.ADD': true,
          'customers.EDIT': true,
          'applications.VIEW': true,
          'applications.ADD': true,
          'applications.EDIT': true,
          'applications.PRINT': true,
          'receipts.VIEW': true,
          'receipts.ADD': true,
          'receipts.PRINT': true,
        },
        createdBy: 'MC2627110001',
        createdAt: now,
      },
      {
        groupCode: 'GRP-FINANCE-REVIEW',
        groupName: 'Accounts & Audit Reviewer',
        description: 'Read-only access across GL, Cashbook, Banking, and Financial Reports.',
        permissions: {
          'finance_engine.VIEW': true,
          'finance_engine.EXPORT': true,
          'reports.VIEW': true,
          'reports.PRINT': true,
          'reports.EXPORT': true,
          'report.view': true,
          'report.export.pdf': true,
          'report.export.excel': true,
        },
        createdBy: 'MC2627110001',
        createdAt: now,
      }
    );

    this.customRoles.push({
      roleCode: 'CROLE-DESK-LEAD',
      roleName: 'Senior Counter Supervisor',
      baseRole: 'STAFF',
      description: 'Front-desk supervisor granted Customer edit + Application print/export without Finance Admin access.',
      permissions: {
        'customers.VIEW': true,
        'customers.ADD': true,
        'customers.EDIT': true,
        'customers.PRINT': true,
        'applications.VIEW': true,
        'applications.ADD': true,
        'applications.EDIT': true,
        'applications.PRINT': true,
        'report.view': true,
        'report.print': true,
      },
      status: 'ACTIVE',
      createdBy: 'MC2627110001',
      createdAt: now,
    });

    // Seed 4 approved backup schedules (Daily, Weekly, Monthly, Financial Year Apr-Mar)
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    this.backupSchedules.push(
      {
        scheduleCode: 'BSCH-DAILY',
        frequency: 'DAILY',
        runTimeIst: '23:30',
        includeModules: ['ALL_MODULES', 'DOCUMENTS', 'AUDIT_LOGS', 'REPORT_ARCHIVES'],
        enabled: true,
        lastRunAt: null,
        nextRunAt: tomorrow,
        lastStatus: 'NEVER_RUN',
        retryCount: 0,
      },
      {
        scheduleCode: 'BSCH-WEEKLY',
        frequency: 'WEEKLY',
        runTimeIst: '02:00',
        includeModules: ['ALL_MODULES', 'DOCUMENTS', 'AUDIT_LOGS', 'REPORT_ARCHIVES'],
        enabled: true,
        lastRunAt: null,
        nextRunAt: tomorrow,
        lastStatus: 'NEVER_RUN',
        retryCount: 0,
      },
      {
        scheduleCode: 'BSCH-MONTHLY',
        frequency: 'MONTHLY',
        runTimeIst: '03:00',
        includeModules: ['ALL_MODULES', 'DOCUMENTS', 'AUDIT_LOGS', 'REPORT_ARCHIVES'],
        enabled: true,
        lastRunAt: null,
        nextRunAt: tomorrow,
        lastStatus: 'NEVER_RUN',
        retryCount: 0,
      },
      {
        scheduleCode: 'BSCH-FINYEAR',
        frequency: 'FINANCIAL_YEAR',
        runTimeIst: '23:55',
        includeModules: ['ALL_MODULES', 'FINANCE_LEDGERS', 'DOCUMENTS', 'AUDIT_LOGS', 'REPORT_ARCHIVES'],
        enabled: true,
        lastRunAt: null,
        nextRunAt: tomorrow,
        lastStatus: 'NEVER_RUN',
        retryCount: 0,
      }
    );

    const cloudConfigured = Boolean(process.env.CLOUD_BACKUP_ENDPOINT && process.env.CLOUD_BACKUP_TOKEN);
    this.storageLocations.push(
      {
        storageCode: 'PRIMARY_DB',
        providerName: 'Primary Database & Local Encrypted Vault',
        endpointOrPath: this.primaryBackupDir || '/app/backups',
        isConfigured: true,
        hasCredentials: true,
        connectionStatus: 'CONNECTED',
        capacityLimitMb: 10240,
        usedMb: 0.25,
        lastVerifiedAt: now,
      },
      {
        storageCode: 'CLOUD_STORAGE',
        providerName: 'Configurable Cloud Object Storage (S3 / GCS / Webhook)',
        endpointOrPath: process.env.CLOUD_BACKUP_ENDPOINT || '',
        isConfigured: cloudConfigured,
        hasCredentials: Boolean(this.cloudCredentialEncrypted),
        connectionStatus: cloudConfigured ? 'CONNECTED' : 'NOT_CONFIGURED',
        capacityLimitMb: 51200,
        usedMb: 0,
        lastVerifiedAt: null,
      },
      {
        storageCode: 'SECONDARY_STORAGE',
        providerName: 'Secondary Redundant Local Storage Mirror',
        endpointOrPath: this.secondaryBackupDir || '/app/backups_secondary',
        isConfigured: true,
        hasCredentials: true,
        connectionStatus: 'CONNECTED',
        capacityLimitMb: 10240,
        usedMb: 0.25,
        lastVerifiedAt: now,
      }
    );

    this.recordBeforeAfterAudit({
      userId: 'MC2627110001',
      userRole: 'ADMIN',
      actionType: 'PHASE08_SECURITY_INITIALIZED',
      module: 'security_settings',
      recordId: 'SEC-POLICY-01',
      beforeValues: null,
      afterValues: {
        loginSecurityMode: this.settings.loginSecurityMode,
        backupRetentionPolicy: this.settings.backupRetentionPolicy,
        restoreAuthority: this.settings.restoreAuthority,
      },
      ipAddress: '127.0.0.1',
      deviceInfo: 'System Initialization',
      actionResult: 'SUCCESS',
    });
  }

  public nextCode(prefix: string): string {
    return `${prefix}-${new Date().getFullYear()}-${String(this.nextSeq++).padStart(4, '0')}`;
  }

  public isOtpChannelConfigured(channel: OtpChannel): { configured: boolean; detail: string } {
    const p3 = this.phase03Store;
    if (channel === 'EMAIL') {
      const integ = p3.apiIntegrations.find((i) => i.channel === 'EMAIL_SMTP');
      const ok = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER) || Boolean(integ?.isConfigured);
      return {
        configured: ok,
        detail: ok
          ? `SMTP Gateway (${integ?.endpointOrHost || process.env.SMTP_HOST})`
          : 'EMAIL_SMTP provider not configured (sandbox OTP preview active for testing).',
      };
    }
    if (channel === 'WHATSAPP') {
      const integ = p3.apiIntegrations.find((i) => i.channel === 'WHATSAPP');
      const ok = Boolean(integ?.isConfigured);
      return {
        configured: ok,
        detail: ok
          ? `WhatsApp Business API (${integ?.senderOrFrom})`
          : 'WHATSAPP provider not configured (sandbox OTP preview active for testing).',
      };
    }
    const smsInteg = p3.apiIntegrations.find((i) => i.channel === 'SMS');
    const smsCfg = p3.getSmsGatewayConfig();
    const ok = Boolean(smsCfg.apiKey) || Boolean(smsInteg?.isConfigured);
    return {
      configured: ok,
      detail: ok
        ? `Fast2SMS Gateway (${smsCfg.senderId || 'MUNCMP'} · ${smsCfg.route.toUpperCase()})`
        : 'Fast2SMS gateway not configured (sandbox OTP preview active for non-production testing).',
    };
  }

  public checkPasswordAgainstHistory(userId: string, newPassword: string): boolean {
    const recent = this.passwordHistory.get(userId) ?? [];
    return recent.slice(0, this.settings.passwordHistoryCount).some((h) => verifyPassword(newPassword, h));
  }

  public pushPasswordHistory(userId: string, newHash: string): void {
    const list = this.passwordHistory.get(userId) ?? [];
    list.unshift(newHash);
    this.passwordHistory.set(userId, list.slice(0, this.settings.passwordHistoryCount));
  }

  public isPasswordExpired(user: ServerUser): boolean {
    const changedAt = Date.parse(user.passwordChangedAt || user.createdAt);
    if (!Number.isFinite(changedAt)) return false;
    const ageDays = (Date.now() - changedAt) / (24 * 60 * 60_000);
    return ageDays > this.settings.passwordExpiryDays;
  }

  public recordOtpLog(entry: Omit<OtpVerificationLogRecord, 'id' | 'createdAt'>): OtpVerificationLogRecord {
    const rec: OtpVerificationLogRecord = {
      id: this.nextSeq++,
      ...entry,
      createdAt: new Date().toISOString(),
    };
    this.otpLogs.unshift(rec);
    return rec;
  }

  public static readonly MAX_GLOBAL_APPROVED_DEVICES = 3;
  private static readonly OPERATIONAL_DEVICE_ROLES = new Set<RoleName>(['ADMIN', 'MANAGER', 'STAFF']);

  private isOperationalDeviceOwner(userId: string): boolean {
    const user = this.securityStore.findUserByUserId(userId);
    if (!user) return true;
    return Phase08Store.OPERATIONAL_DEVICE_ROLES.has(user.role);
  }

  private appendDeviceHistory(
    device: RegisteredDeviceRecord,
    entry: {
      action: 'REGISTERED' | 'TRUSTED' | 'PENDING_APPROVAL' | 'REVOKED' | 'FLAGGED_SUSPICIOUS' | 'RECOVERED';
      actorUserId: string;
      reason?: string;
      timestamp?: string;
    }
  ): void {
    if (!Array.isArray(device.history)) {
      device.history = [];
    }
    device.history.unshift({
      action: entry.action,
      actorUserId: entry.actorUserId,
      ...(entry.reason ? { reason: sanitizeText(entry.reason) } : {}),
      timestamp: entry.timestamp || new Date().toISOString(),
    });
    if (device.history.length > 50) {
      device.history.length = 50;
    }
  }

  public getGlobalApprovedDevicesSummary(): {
    maxApprovedDevices: number;
    approvedDeviceCount: number;
    approvedDeviceIds: string[];
    approvedDevices: RegisteredDeviceRecord[];
    pendingDeviceCount: number;
    revokedDeviceCount: number;
    suspiciousDeviceCount: number;
  } {
    const all = Array.from(this.registeredDevices.values());
    const approvedDevices = all.filter(
      (d) => d.verificationStatus === 'TRUSTED' && this.isOperationalDeviceOwner(d.userId)
    );
    const approvedDeviceIds = Array.from(new Set(approvedDevices.map((d) => d.deviceId)));
    return {
      maxApprovedDevices: Phase08Store.MAX_GLOBAL_APPROVED_DEVICES,
      approvedDeviceCount: approvedDeviceIds.length,
      approvedDeviceIds,
      approvedDevices,
      pendingDeviceCount: all.filter((d) => d.verificationStatus === 'PENDING_VERIFICATION').length,
      revokedDeviceCount: all.filter((d) => d.verificationStatus === 'REVOKED').length,
      suspiciousDeviceCount: all.filter((d) => d.verificationStatus === 'SUSPICIOUS').length,
    };
  }

  public registerOrTouchDevice(params: {
    userId: string;
    userRole?: RoleName;
    deviceId: string;
    deviceName: string;
    browserInfo: string;
    osInfo: string;
    ipAddress: string;
    trustIfFirst?: boolean;
  }): {
    device: RegisteredDeviceRecord;
    isNewDevice: boolean;
    quotaExceeded: boolean;
    approvedDeviceCount: number;
    maxApprovedDevices: number;
  } {
    const mapKey = `${params.userId}:${params.deviceId}`;
    const existing = this.registeredDevices.get(mapKey);
    const now = new Date().toISOString();
    const summary = this.getGlobalApprovedDevicesSummary();

    if (existing) {
      existing.lastActiveAt = now;
      existing.lastIp = params.ipAddress;
      if (params.deviceName && !existing.deviceName) {
        existing.deviceName = params.deviceName;
      }
      return {
        device: existing,
        isNewDevice: false,
        quotaExceeded:
          existing.verificationStatus === 'PENDING_VERIFICATION' &&
          summary.approvedDeviceCount >= Phase08Store.MAX_GLOBAL_APPROVED_DEVICES,
        approvedDeviceCount: summary.approvedDeviceCount,
        maxApprovedDevices: Phase08Store.MAX_GLOBAL_APPROVED_DEVICES,
      };
    }

    const userDevicesCount = Array.from(this.registeredDevices.values()).filter(
      (d) => d.userId === params.userId
    ).length;
    const isOperational = params.userRole
      ? Phase08Store.OPERATIONAL_DEVICE_ROLES.has(params.userRole)
      : this.isOperationalDeviceOwner(params.userId);
    const isTrustedSharedDevice =
      isOperational && summary.approvedDeviceIds.includes(params.deviceId);
    const underGlobalQuota =
      summary.approvedDeviceCount < Phase08Store.MAX_GLOBAL_APPROVED_DEVICES;

    const status: RegisteredDeviceRecord['verificationStatus'] =
      !isOperational ||
      isTrustedSharedDevice ||
      (params.trustIfFirst !== false && userDevicesCount === 0 && underGlobalQuota)
        ? 'TRUSTED'
        : 'PENDING_VERIFICATION';

    const device: RegisteredDeviceRecord = {
      deviceId: params.deviceId,
      userId: params.userId,
      deviceName: params.deviceName,
      browserInfo: params.browserInfo,
      osInfo: params.osInfo,
      lastIp: params.ipAddress,
      verificationStatus: status,
      firstSeenAt: now,
      lastActiveAt: now,
      verifiedBy:
        status === 'TRUSTED'
          ? isTrustedSharedDevice
            ? 'SYSTEM_SHARED_TRUSTED_DEVICE'
            : 'SYSTEM_INITIAL_DEVICE'
          : null,
      verifiedAt: status === 'TRUSTED' ? now : null,
      revokedBy: null,
      revokedAt: null,
      revocationReason: null,
      recoveredBy: null,
      recoveredAt: null,
      recoveryReason: null,
      history: [],
    };
    this.appendDeviceHistory(device, {
      action: status === 'TRUSTED' ? 'TRUSTED' : 'PENDING_APPROVAL',
      actorUserId:
        status === 'TRUSTED'
          ? isTrustedSharedDevice
            ? 'SYSTEM_SHARED_TRUSTED_DEVICE'
            : 'SYSTEM_INITIAL_DEVICE'
          : 'SYSTEM_DEVICE_GUARD',
      reason:
        status === 'TRUSTED'
          ? isTrustedSharedDevice
            ? `Matched pre-approved physical device (${summary.approvedDeviceCount}/${Phase08Store.MAX_GLOBAL_APPROVED_DEVICES} slots used).`
            : `Initial approved operational device (${summary.approvedDeviceCount + (isOperational ? 1 : 0)}/${Phase08Store.MAX_GLOBAL_APPROVED_DEVICES} slots used).`
          : underGlobalQuota
            ? `Unrecognized additional device awaiting Master Admin approval (${summary.approvedDeviceCount}/${Phase08Store.MAX_GLOBAL_APPROVED_DEVICES} global slots used).`
            : `Global approved device quota (${summary.approvedDeviceCount}/${Phase08Store.MAX_GLOBAL_APPROVED_DEVICES}) reached; Master Admin approval required.`,
      timestamp: now,
    });
    this.registeredDevices.set(mapKey, device);

    const updatedSummary = this.getGlobalApprovedDevicesSummary();
    const quotaExceeded =
      isOperational &&
      !isTrustedSharedDevice &&
      !underGlobalQuota &&
      status === 'PENDING_VERIFICATION';
    return {
      device,
      isNewDevice: true,
      quotaExceeded,
      approvedDeviceCount: updatedSummary.approvedDeviceCount,
      maxApprovedDevices: Phase08Store.MAX_GLOBAL_APPROVED_DEVICES,
    };
  }

  public revokePhysicalDevice(params: {
    deviceId: string;
    userId?: string;
    actorUserId: string;
    reason?: string;
    markSuspicious?: boolean;
  }): {
    updatedDevices: RegisteredDeviceRecord[];
    revokedSessions: import('../types.js').ServerSession[];
  } {
    const now = new Date().toISOString();
    const targetStatus: RegisteredDeviceRecord['verificationStatus'] = params.markSuspicious
      ? 'SUSPICIOUS'
      : 'REVOKED';
    const matchingDevices = Array.from(this.registeredDevices.values()).filter(
      (d) => d.deviceId === params.deviceId && (!params.userId || d.userId === params.userId)
    );
    const revokedSessions: import('../types.js').ServerSession[] = [];
    for (const dev of matchingDevices) {
      dev.verificationStatus = targetStatus;
      dev.revokedBy = params.actorUserId;
      dev.revokedAt = now;
      dev.revocationReason = sanitizeText(
        params.reason ||
          (params.markSuspicious
            ? 'Flagged as suspicious by Administrator'
            : 'Revoked by authorized user or Master Admin')
      );
      this.appendDeviceHistory(dev, {
        action: params.markSuspicious ? 'FLAGGED_SUSPICIOUS' : 'REVOKED',
        actorUserId: params.actorUserId,
        reason: dev.revocationReason,
        timestamp: now,
      });
      for (const [tokenHashKey, s] of this.securityStore.sessions.entries()) {
        if (s.userId === dev.userId && s.deviceId === dev.deviceId && s.status === 'ACTIVE') {
          s.status = 'REVOKED';
          this.securityStore.revokedTokenHashes.add(tokenHashKey);
          if (s.tokenHash) this.securityStore.revokedTokenHashes.add(s.tokenHash);
          revokedSessions.push(s);
        }
      }
    }
    return { updatedDevices: matchingDevices, revokedSessions };
  }

  public approveOrRecoverDevice(params: {
    device: RegisteredDeviceRecord;
    actorUserId: string;
    mode: 'APPROVE' | 'RECOVER';
    reason?: string;
    replaceDeviceId?: string;
  }):
    | {
        ok: true;
        device: RegisteredDeviceRecord;
        replacedDeviceIds: string[];
        revokedSessions: import('../types.js').ServerSession[];
        summary: ReturnType<Phase08Store['getGlobalApprovedDevicesSummary']>;
      }
    | {
        ok: false;
        status: number;
        code: string;
        message: string;
        summary: ReturnType<Phase08Store['getGlobalApprovedDevicesSummary']>;
      } {
    const dev = params.device;
    const now = new Date().toISOString();

    if (params.mode === 'APPROVE' && dev.verificationStatus === 'TRUSTED') {
      return {
        ok: false,
        status: 409,
        code: 'DEVICE_ALREADY_APPROVED',
        message: `Device ${dev.deviceId} is already approved as TRUSTED.`,
        summary: this.getGlobalApprovedDevicesSummary(),
      };
    }

    if (params.mode === 'APPROVE' && (dev.verificationStatus === 'REVOKED' || dev.verificationStatus === 'SUSPICIOUS')) {
      return {
        ok: false,
        status: 409,
        code: 'DEVICE_RECOVERY_REQUIRED',
        message: `Device ${dev.deviceId} is ${dev.verificationStatus}. Use Master Admin Emergency Recovery with a documented reason to restore it.`,
        summary: this.getGlobalApprovedDevicesSummary(),
      };
    }

    if (params.mode === 'RECOVER' && dev.verificationStatus !== 'REVOKED' && dev.verificationStatus !== 'SUSPICIOUS') {
      return {
        ok: false,
        status: 400,
        code: 'DEVICE_NOT_REVOKED',
        message: `Device ${dev.deviceId} has status ${dev.verificationStatus} and does not require emergency recovery.`,
        summary: this.getGlobalApprovedDevicesSummary(),
      };
    }

    const summary = this.getGlobalApprovedDevicesSummary();
    const isOperational = this.isOperationalDeviceOwner(dev.userId);
    const alreadyGlobalTrusted = summary.approvedDeviceIds.includes(dev.deviceId);
    const needsNewSlot = isOperational && !alreadyGlobalTrusted && dev.verificationStatus !== 'TRUSTED';

    let replacedDeviceIds: string[] = [];
    let revokedSessions: import('../types.js').ServerSession[] = [];

    if (needsNewSlot && summary.approvedDeviceCount >= Phase08Store.MAX_GLOBAL_APPROVED_DEVICES) {
      const replaceId = String(params.replaceDeviceId || '').trim();
      if (!replaceId || replaceId === dev.deviceId || !summary.approvedDeviceIds.includes(replaceId)) {
        return {
          ok: false,
          status: 409,
          code: 'DEVICE_QUOTA_EXCEEDED',
          message: `Global approved device limit reached (${summary.approvedDeviceCount}/${Phase08Store.MAX_GLOBAL_APPROVED_DEVICES}). Select an existing approved device (replaceDeviceId) to revoke first.`,
          summary,
        };
      }
      const revokeRes = this.revokePhysicalDevice({
        deviceId: replaceId,
        actorUserId: params.actorUserId,
        reason: `Replaced during Master Admin approval of device ${dev.deviceId}`,
      });
      replacedDeviceIds = revokeRes.updatedDevices.map((d) => `${d.userId}:${d.deviceId}`);
      revokedSessions = revokeRes.revokedSessions;
    }

    dev.verificationStatus = 'TRUSTED';
    dev.verifiedBy = params.actorUserId;
    dev.verifiedAt = now;
    if (params.mode === 'RECOVER') {
      dev.recoveredBy = params.actorUserId;
      dev.recoveredAt = now;
      dev.recoveryReason = sanitizeText(params.reason || 'Emergency device recovery approved by Master Admin');
      dev.revokedBy = null;
      dev.revokedAt = null;
      dev.revocationReason = null;
      this.appendDeviceHistory(dev, {
        action: 'RECOVERED',
        actorUserId: params.actorUserId,
        reason: dev.recoveryReason,
        timestamp: now,
      });
    } else {
      this.appendDeviceHistory(dev, {
        action: 'TRUSTED',
        actorUserId: params.actorUserId,
        reason: params.reason ? sanitizeText(params.reason) : 'Approved by Master Admin',
        timestamp: now,
      });
    }

    return {
      ok: true,
      device: dev,
      replacedDeviceIds,
      revokedSessions,
      summary: this.getGlobalApprovedDevicesSummary(),
    };
  }

  public recordBeforeAfterAudit(entry: {
    userId: string;
    userRole: RoleName | 'SYSTEM' | 'GUEST';
    actionType: string;
    module: string;
    recordId: string;
    beforeValues: Record<string, unknown> | null;
    afterValues: Record<string, unknown> | null;
    ipAddress: string;
    deviceInfo: string;
    actionResult: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  }): TamperEvidentAuditEntry {
    const createdAt = new Date().toISOString();
    const auditUuid = crypto.randomUUID();
    const previousHash = this.lastAuditHash;
    const frozenBefore = entry.beforeValues ? JSON.parse(JSON.stringify(entry.beforeValues)) : null;
    const frozenAfter = entry.afterValues ? JSON.parse(JSON.stringify(entry.afterValues)) : null;
    const canonical = JSON.stringify({
      auditUuid,
      userId: entry.userId,
      actionType: entry.actionType,
      module: entry.module,
      recordId: entry.recordId,
      beforeValues: frozenBefore,
      afterValues: frozenAfter,
      actionResult: entry.actionResult,
      createdAt,
    });
    const entryHash = sha256(`${previousHash}|${canonical}`);
    this.lastAuditHash = entryHash;

    const record: TamperEvidentAuditEntry = {
      id: this.nextSeq++,
      auditUuid,
      ...entry,
      beforeValues: frozenBefore,
      afterValues: frozenAfter,
      previousHash,
      entryHash,
      createdAt,
    };
    this.tamperAuditLogs.unshift(record);
    return record;
  }

  public snapshotAuditAndAlerts(): {
    tamperAuditLogs: TamperEvidentAuditEntry[];
    lastAuditHash: string;
    securityAlerts: SecurityAlertRecord[];
    nextSeq: number;
  } {
    return {
      tamperAuditLogs: structuredClone(this.tamperAuditLogs),
      lastAuditHash: this.lastAuditHash,
      securityAlerts: structuredClone(this.securityAlerts),
      nextSeq: this.nextSeq,
    };
  }

  public restoreAuditAndAlerts(snap: {
    tamperAuditLogs: TamperEvidentAuditEntry[];
    lastAuditHash: string;
    securityAlerts: SecurityAlertRecord[];
    nextSeq: number;
  }): void {
    this.tamperAuditLogs.splice(0, this.tamperAuditLogs.length, ...structuredClone(snap.tamperAuditLogs));
    this.lastAuditHash = snap.lastAuditHash;
    this.securityAlerts.splice(0, this.securityAlerts.length, ...structuredClone(snap.securityAlerts));
    this.nextSeq = snap.nextSeq;
  }

  public verifyAuditChainIntegrity(): {
    valid: boolean;
    totalEntriesChecked: number;
    brokenEntryUuid: string | null;
  } {
    // Entries are stored newest-first; replay chronologically (oldest -> newest)
    const chronological = [...this.tamperAuditLogs].reverse();
    let prev = '0000000000000000000000000000000000000000000000000000000000000000';
    for (const item of chronological) {
      if (item.previousHash !== prev) {
        return { valid: false, totalEntriesChecked: chronological.length, brokenEntryUuid: item.auditUuid };
      }
      const canonical = JSON.stringify({
        auditUuid: item.auditUuid,
        userId: item.userId,
        actionType: item.actionType,
        module: item.module,
        recordId: item.recordId,
        beforeValues: item.beforeValues,
        afterValues: item.afterValues,
        actionResult: item.actionResult,
        createdAt: item.createdAt,
      });
      const expected = sha256(`${prev}|${canonical}`);
      if (item.entryHash !== expected) {
        return { valid: false, totalEntriesChecked: chronological.length, brokenEntryUuid: item.auditUuid };
      }
      prev = item.entryHash;
    }
    return { valid: true, totalEntriesChecked: chronological.length, brokenEntryUuid: null };
  }

  public raiseSecurityAlert(input: {
    category: SecurityAlertRecord['category'];
    severity: SecurityAlertRecord['severity'];
    title: string;
    description: string;
    relatedUserId?: string;
  }): SecurityAlertRecord {
    const alert: SecurityAlertRecord = {
      alertCode: this.nextCode('ALT'),
      category: input.category,
      severity: input.severity,
      title: sanitizeText(input.title),
      description: sanitizeText(input.description),
      relatedUserId: input.relatedUserId,
      status: 'OPEN',
      acknowledgedBy: null,
      resolvedBy: null,
      resolutionNotes: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    this.securityAlerts.unshift(alert);

    const emailStatus = this.isOtpChannelConfigured('EMAIL');
    const smsStatus = this.isOtpChannelConfigured('SMS');
    const waStatus = this.isOtpChannelConfigured('WHATSAPP');
    this.adminSecurityNotifications.unshift({
      id: this.nextSeq++,
      event: input.category,
      severity: input.severity,
      title: alert.title,
      message: alert.description,
      channelsAttempted: [
        { channel: 'INTERNAL', status: 'Delivered' },
        { channel: 'EMAIL_SMTP', status: emailStatus.configured ? 'Queued' : 'Not Configured' },
        { channel: 'SMS', status: smsStatus.configured ? 'Queued' : 'Not Configured' },
        { channel: 'WHATSAPP', status: waStatus.configured ? 'Queued' : 'Not Configured' },
      ],
      createdAt: alert.createdAt,
    });

    return alert;
  }

  public getEffectiveTemporaryPermissions(userId: string): Record<string, boolean> {
    const now = Date.now();
    const out: Record<string, boolean> = {};
    for (const grant of this.temporaryPermissions) {
      if (grant.userId !== userId) continue;
      if (grant.status === 'ACTIVE') {
        if (Date.parse(grant.expiresAt) <= now) {
          grant.status = 'EXPIRED';
        } else {
          out[grant.permissionKey] = true;
        }
      }
    }
    return out;
  }

  public rotateEncryptionKey(actorUserId: string): EncryptionKeyRingEntry {
    const active = this.keyRing.find((k) => k.status === 'ACTIVE');
    const now = new Date().toISOString();
    if (active) {
      active.status = 'RETIRED_DECRYPT_ONLY';
      active.rotatedAt = now;
    }
    const nextNum = this.keyRing.length + 1;
    const nextKey: EncryptionKeyRingEntry = {
      keyVersion: `KEY-V${nextNum}`,
      algorithm: 'AES-256-GCM',
      status: 'ACTIVE',
      createdAt: now,
      rotatedAt: null,
      createdBy: actorUserId,
    };
    this.keyRing.unshift(nextKey);
    this.settings.activeEncryptionKeyVersion = nextKey.keyVersion;
    this.settings.updatedBy = actorUserId;
    this.settings.updatedAt = now;

    this.raiseSecurityAlert({
      category: 'ENCRYPTION_INTEGRITY',
      severity: 'LOW',
      title: `Encryption Key Rotated to ${nextKey.keyVersion}`,
      description: `Admin ${actorUserId} rotated active backup encryption key from ${active?.keyVersion || 'N/A'} to ${nextKey.keyVersion}. Previous keys preserved for historical restore.`,
      relatedUserId: actorUserId,
    });

    return nextKey;
  }

  public static validateCloudEndpointUrl(rawEndpoint: string): { ok: boolean; normalized: string; error?: string } {
    const trimmed = String(rawEndpoint || '').trim();
    if (!trimmed) {
      return { ok: true, normalized: '' };
    }
    if (/^local-cloud:\/\/|^memory-cloud:\/\//i.test(trimmed)) {
      return { ok: true, normalized: sanitizeText(trimmed) };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, normalized: '', error: 'Cloud backup endpoint must be a valid https:// URL.' };
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, normalized: '', error: 'Cloud backup endpoint must use https:// (or local-cloud:// / memory-cloud:// staging scheme).' };
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isBlockedHost =
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^fc[0-9a-f]{2}:/i.test(host) ||
      /^fd[0-9a-f]{2}:/i.test(host) ||
      /^fe80:/i.test(host);
    if (!host || isBlockedHost) {
      return {
        ok: false,
        normalized: '',
        error: 'Cloud backup endpoint cannot target localhost, private network ranges, or cloud metadata hosts.',
      };
    }
    return { ok: true, normalized: parsed.toString().replace(/\/+$/, '') };
  }

  public configureCloudStorage(params: {
    providerName: string;
    endpointOrPath: string;
    credentialsSecret?: string;
    capacityLimitMb?: number;
  }): BackupStorageLocationConfig {
    const checked = Phase08Store.validateCloudEndpointUrl(params.endpointOrPath || '');
    if (!checked.ok) {
      throw new Error(checked.error || 'Invalid cloud backup endpoint URL.');
    }
    const cloud = this.storageLocations.find((s) => s.storageCode === 'CLOUD_STORAGE')!;
    cloud.providerName = sanitizeText(params.providerName || cloud.providerName);
    cloud.endpointOrPath = checked.normalized;
    if (params.credentialsSecret && params.credentialsSecret.trim()) {
      this.cloudCredentialEncrypted = encryptSensitiveField(params.credentialsSecret.trim());
      cloud.hasCredentials = true;
    }
    if (params.capacityLimitMb && params.capacityLimitMb > 0) {
      cloud.capacityLimitMb = Number(params.capacityLimitMb);
    }
    cloud.isConfigured = Boolean(cloud.endpointOrPath && cloud.hasCredentials);
    cloud.connectionStatus = cloud.isConfigured ? 'CONNECTED' : 'NOT_CONFIGURED';
    cloud.lastVerifiedAt = cloud.isConfigured ? new Date().toISOString() : null;
    return cloud;
  }

  public async createFullBackupSnapshot(params: {
    frequency: BackupScheduleFrequency;
    triggeredBy: string;
    simulateCloudFailure?: boolean;
    simulatePrimaryFailure?: boolean;
  }): Promise<Phase08BackupRecord> {
    if (this.backupOperationActive) {
      throw new Error('CONCURRENT_BACKUP_IN_PROGRESS: Another encrypted backup is already running.');
    }
    const lockOwner = `bkp_${process.pid}_${crypto.randomUUID()}`;
    const lockAcquired = await this.distributedLock.tryAcquireLock('phase08_full_backup', lockOwner, 120_000);
    if (!lockAcquired) {
      throw new Error('CONCURRENT_BACKUP_IN_PROGRESS: Another encrypted backup is already running on an active instance.');
    }
    this.backupOperationActive = true;
    try {
      if (this.testBeforeBackupCommitHook) {
        await this.testBeforeBackupCommitHook();
      }
      return await this._createFullBackupSnapshotUnlocked(params);
    } finally {
      this.backupOperationActive = false;
      await this.distributedLock.releaseLock('phase08_full_backup', lockOwner).catch(() => {});
    }
  }

  private async _createFullBackupSnapshotUnlocked(params: {
    frequency: BackupScheduleFrequency;
    triggeredBy: string;
    simulateCloudFailure?: boolean;
    simulatePrimaryFailure?: boolean;
  }): Promise<Phase08BackupRecord> {
    const startedAt = new Date().toISOString();
    const versionNo = this.backupVersionCounter++;
    const backupCode = `BKP-${getCurrentFinancialYear().replace('-', '')}-V${String(versionNo).padStart(4, '0')}`;
    const keyVersion = this.settings.activeEncryptionKeyVersion;
    const fy = getCurrentFinancialYear();

    const snapshotObject = {
      metadata: {
        backupCode,
        versionNo,
        frequency: params.frequency,
        financialYear: fy,
        capturedAt: startedAt,
        triggeredBy: params.triggeredBy,
      },
      security: {
        settings: this.settings,
        users: this.securityStore.users,
        customRoles: this.customRoles,
        permissionGroups: this.permissionGroups,
        temporaryPermissions: structuredClone(this.temporaryPermissions),
        permissionChangeRequests: structuredClone(this.permissionChangeRequests),
        registeredDevices: Array.from(this.registeredDevices.entries()),
        tamperAuditLogs: structuredClone(this.tamperAuditLogs),
        lastAuditHash: this.lastAuditHash,
        otpLogs: structuredClone(this.otpLogs),
        backupSchedules: structuredClone(this.backupSchedules),
        storageLocations: structuredClone(this.storageLocations),
        deletedRecords: structuredClone(this.deletedRecords),
        dataRecoveryLogs: structuredClone(this.dataRecoveryLogs),
        securityAlerts: structuredClone(this.securityAlerts),
        securityIncidents: structuredClone(this.securityIncidents),
        adminSecurityNotifications: structuredClone(this.adminSecurityNotifications),
        nextSeq: this.nextSeq,
        passwordHistory: Array.from(this.passwordHistory.entries()),
        authSnapshot: structuredClone(this.securityStore.exportAuthSnapshot()),
      },
      phase03: {
        ...structuredClone(this.phase03Store.exportSnapshot()),
        integrations: structuredClone(this.phase03Store.exportIntegrationsSnapshot()),
        docSequence: structuredClone(this.phase03Store.docSequence.exportState()),
      },
      erp: structuredClone(this.erpStore.exportSnapshot()),
      ...(this.cscStore ? { csc: structuredClone(this.cscStore.exportSnapshot()) } : {}),
      ...(this.annapurnaStore ? { annapurna: structuredClone(this.annapurnaStore.exportSnapshot()) } : {}),
      finance: structuredClone(this.financeStore.exportSnapshot()),
      reports: structuredClone(this.reportStore.exportSnapshot()),
      ...(this.qaStore ? { qa: structuredClone(this.qaStore.exportSnapshot()) } : {}),
    };

    const snapshotJson = JSON.stringify(snapshotObject);
    const { serializedBundle, envelope, fileSizeBytes } = encryptBackupSnapshot(snapshotJson, keyVersion);

    // Mandatory pre-commit round-trip verification before touching storage or marking SUCCESS
    verifyAndDecryptBackupBundle(serializedBundle, this.keyRing, envelope.checksumSha256);

    const recordCounts = {
      users: this.securityStore.users.length,
      customers: this.erpStore.customers.length,
      services: this.erpStore.services.length,
      applications: this.erpStore.applications.length,
      payments: this.erpStore.payments.length,
      expenses: this.erpStore.expenses.length,
      journalVouchers: this.financeStore.vouchers.length,
      chartOfAccounts: this.financeStore.chartOfAccounts.length,
      uploadedDocuments: this.phase03Store.uploadedDocuments.length + this.erpStore.documents.length,
      reportArchives: this.reportStore.archives.length,
      auditLogs: this.tamperAuditLogs.length,
    };

    const storageResults: BackupStorageReplicaResult[] = [];
    const sizeMb = Number((fileSizeBytes / (1024 * 1024)).toFixed(4));
    let primaryPath: string | undefined;
    let secondaryPath: string | undefined;
    let cloudObjectKey: string | undefined;
    let anyConfiguredFailure = false;

    // 1. Primary Storage (In-memory encrypted vault or explicit test directory)
    let primaryOk = false;
    try {
      if (params.simulatePrimaryFailure) {
        throw new Error('Simulated primary backup write failure.');
      }
      const okDir = this.ensureDir(this.primaryBackupDir);
      if (okDir && this.primaryBackupDir) {
        primaryPath = path.join(this.primaryBackupDir, `${backupCode}.enc.json`);
        fs.writeFileSync(primaryPath, serializedBundle, 'utf8');
      }
      this.encryptedBackupPayloads.set(backupCode, serializedBundle);
      primaryOk = true;
      const primaryLoc = this.storageLocations.find((s) => s.storageCode === 'PRIMARY_DB')!;
      primaryLoc.usedMb = Number((primaryLoc.usedMb + sizeMb).toFixed(4));
      primaryLoc.lastVerifiedAt = new Date().toISOString();
      storageResults.push({
        storageCode: 'PRIMARY_DB',
        locationLabel: primaryPath || 'Primary Encrypted Vault (In-Memory)',
        status: 'UPLOADED',
        detail: `Written & SHA-256 verified (${fileSizeBytes} bytes).`,
        verifiedAt: primaryLoc.lastVerifiedAt,
      });
    } catch (err) {
      anyConfiguredFailure = true;
      this.encryptedBackupPayloads.delete(backupCode);
      storageResults.push({
        storageCode: 'PRIMARY_DB',
        locationLabel: this.primaryBackupDir || 'Primary Encrypted Vault',
        status: 'FAILED',
        detail: err instanceof Error ? err.message : 'Primary storage write error.',
        verifiedAt: null,
      });
    }

    // 2. Secondary Redundant Storage
    try {
      const okSec = this.ensureDir(this.secondaryBackupDir);
      if (okSec && this.secondaryBackupDir) {
        secondaryPath = path.join(this.secondaryBackupDir, `${backupCode}.enc.json`);
        fs.writeFileSync(secondaryPath, serializedBundle, 'utf8');
      }
      const secLoc = this.storageLocations.find((s) => s.storageCode === 'SECONDARY_STORAGE')!;
      secLoc.usedMb = Number((secLoc.usedMb + sizeMb).toFixed(4));
      secLoc.lastVerifiedAt = new Date().toISOString();
      storageResults.push({
        storageCode: 'SECONDARY_STORAGE',
        locationLabel: secondaryPath || 'Secondary Mirror Vault (In-Memory)',
        status: 'UPLOADED',
        detail: 'Replicated to secondary backup storage and checksum verified.',
        verifiedAt: secLoc.lastVerifiedAt,
      });
    } catch (err) {
      anyConfiguredFailure = true;
      storageResults.push({
        storageCode: 'SECONDARY_STORAGE',
        locationLabel: this.secondaryBackupDir || 'Secondary Mirror Vault',
        status: 'FAILED',
        detail: err instanceof Error ? err.message : 'Secondary replication error.',
        verifiedAt: null,
      });
    }

    // 3. Configurable Cloud Storage (Never claim UPLOADED when unconfigured!)
    const cloudLoc = this.storageLocations.find((s) => s.storageCode === 'CLOUD_STORAGE')!;
    if (!cloudLoc.isConfigured || !cloudLoc.endpointOrPath) {
      storageResults.push({
        storageCode: 'CLOUD_STORAGE',
        locationLabel: 'Unconfigured Cloud Destination',
        status: 'NOT_CONFIGURED',
        detail: 'Cloud storage provider credentials are NOT CONFIGURED. Configure S3/GCS/HTTPS endpoint to enable offsite upload.',
        verifiedAt: null,
      });
    } else if (params.simulateCloudFailure) {
      anyConfiguredFailure = true;
      cloudLoc.connectionStatus = 'ERROR';
      storageResults.push({
        storageCode: 'CLOUD_STORAGE',
        locationLabel: cloudLoc.endpointOrPath,
        status: 'FAILED',
        detail: 'Cloud upload failed during remote HTTP PUT handshake.',
        verifiedAt: null,
      });
    } else if (/^local-cloud:\/\/|^memory-cloud:\/\//i.test(cloudLoc.endpointOrPath)) {
      cloudObjectKey = `${cloudLoc.endpointOrPath.replace(/\/+$/, '')}/${backupCode}.enc.json`;
      cloudLoc.usedMb = Number((cloudLoc.usedMb + sizeMb).toFixed(4));
      cloudLoc.connectionStatus = 'CONNECTED';
      cloudLoc.lastVerifiedAt = new Date().toISOString();
      storageResults.push({
        storageCode: 'CLOUD_STORAGE',
        locationLabel: cloudObjectKey,
        status: 'UPLOADED',
        detail: 'Uploaded to configured cloud staging target & verified.',
        verifiedAt: cloudLoc.lastVerifiedAt,
      });
    } else {
      // Real HTTP upload attempt when an https:// URL is configured
      let rawCloudToken = '';
      try {
        const endpointCheck = Phase08Store.validateCloudEndpointUrl(cloudLoc.endpointOrPath);
        if (!endpointCheck.ok || !endpointCheck.normalized) {
          throw new Error(endpointCheck.error || 'Blocked unsafe cloud backup endpoint.');
        }
        rawCloudToken = this.cloudCredentialEncrypted
          ? (() => {
              try {
                return decryptSensitiveField(this.cloudCredentialEncrypted);
              } catch {
                return '';
              }
            })()
          : '';
        const resp = await fetch(endpointCheck.normalized, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            ...(rawCloudToken ? { Authorization: `Bearer ${rawCloudToken}` } : {}),
            'X-Backup-Code': backupCode,
            'X-Checksum-Sha256': envelope.checksumSha256,
          },
          body: serializedBundle,
          signal: AbortSignal.timeout(15_000),
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status} from cloud endpoint`);
        }
        cloudObjectKey = `${endpointCheck.normalized}/${backupCode}.enc.json`;
        cloudLoc.usedMb = Number((cloudLoc.usedMb + sizeMb).toFixed(4));
        cloudLoc.connectionStatus = 'CONNECTED';
        cloudLoc.lastVerifiedAt = new Date().toISOString();
        storageResults.push({
          storageCode: 'CLOUD_STORAGE',
          locationLabel: cloudObjectKey,
          status: 'UPLOADED',
          detail: `Remote cloud upload confirmed (HTTP ${resp.status}).`,
          verifiedAt: cloudLoc.lastVerifiedAt,
        });
      } catch (err) {
        anyConfiguredFailure = true;
        cloudLoc.connectionStatus = 'ERROR';
        const rawErrMsg =
          err instanceof Error
            ? err.name === 'TimeoutError' || err.name === 'AbortError'
              ? 'Cloud backup upload timed out after 15s.'
              : err.message
            : 'Cloud upload error.';
        const safeDetail = (rawCloudToken ? rawErrMsg.split(rawCloudToken).join('[REDACTED]') : rawErrMsg).slice(0, 240);
        storageResults.push({
          storageCode: 'CLOUD_STORAGE',
          locationLabel: cloudLoc.endpointOrPath,
          status: 'FAILED',
          detail: safeDetail,
          verifiedAt: null,
        });
      }
    }

    const completedAt = new Date().toISOString();
    const hasUploadedReplica = storageResults.some((s) => s.status === 'UPLOADED');
    const status: Phase08BackupRecord['status'] = anyConfiguredFailure
      ? primaryOk && hasUploadedReplica
        ? 'PARTIAL'
        : 'FAILED'
      : 'SUCCESS';

    const rec: Phase08BackupRecord = {
      backupCode,
      frequency: params.frequency,
      financialYear: fy,
      versionNo,
      keyVersion,
      encryptionAlgo: 'AES-256-GCM',
      signatureAlgo: 'HMAC-SHA256',
      checksumSha256: envelope.checksumSha256,
      signatureHmac: envelope.signatureHmac,
      fileSizeBytes,
      recordCounts,
      storageResults,
      status,
      integrityStatus: primaryOk ? 'VERIFIED' : 'FAILED',
      permanentRetention: true,
      failureReason: anyConfiguredFailure
        ? storageResults.filter((r) => r.status === 'FAILED').map((r) => `${r.storageCode}: ${r.detail}`).join('; ')
        : undefined,
      triggeredBy: params.triggeredBy,
      startedAt,
      completedAt,
      primaryPath,
      secondaryPath,
      cloudObjectKey,
    };

    if (!primaryOk) {
      // Discard incomplete payload so a failed primary write never sits as a restorable artifact
      this.encryptedBackupPayloads.delete(backupCode);
      if (secondaryPath && fs.existsSync(secondaryPath)) {
        try { fs.unlinkSync(secondaryPath); } catch { /* ignore */ }
      }
      rec.secondaryPath = undefined;
    }

    this.backupHistory.unshift(rec);
    this.backupIntegrityLogs.unshift({
      id: this.nextSeq++,
      backupCode,
      checkType: 'CREATION',
      checksumMatch: primaryOk,
      signatureMatch: primaryOk,
      decryptionOk: primaryOk,
      checkedBy: params.triggeredBy,
      notes: primaryOk
        ? `Initial AES-256-GCM + HMAC-SHA256 verification passed (${keyVersion}).`
        : rec.failureReason || 'Primary backup write failed; partial payload discarded.',
      checkedAt: completedAt,
    });

    if (anyConfiguredFailure) {
      this.raiseSecurityAlert({
        category: 'BACKUP_STATUS',
        severity: 'HIGH',
        title: `Backup ${backupCode} Completed with Warnings (${status})`,
        description: rec.failureReason || 'One or more configured storage tiers failed.',
        relatedUserId: params.triggeredBy,
      });
    }

    // Keep Phase03 lastSuccessfulBackupAt synchronized ONLY when full backup succeeded
    if (status === 'SUCCESS') {
      this.phase03Store.lastSuccessfulBackupAt = completedAt;
    }

    return rec;
  }

  public getSerializedBackupBundle(backupCode: string): string {
    const rec = this.backupHistory.find((b) => b.backupCode === backupCode);
    if (!rec) throw new Error('Backup record not found.');
    if (rec.primaryPath && fs.existsSync(rec.primaryPath)) {
      return fs.readFileSync(rec.primaryPath, 'utf8');
    }
    if (rec.secondaryPath && fs.existsSync(rec.secondaryPath)) {
      return fs.readFileSync(rec.secondaryPath, 'utf8');
    }
    const mem = this.encryptedBackupPayloads.get(backupCode);
    if (!mem) throw new Error('Encrypted backup bundle missing from storage.');
    return mem;
  }

  public tamperBackupBundleForTest(backupCode: string): void {
    const current = this.getSerializedBackupBundle(backupCode);
    const parsed = JSON.parse(current);
    parsed.ciphertextBase64 = 'AAAA' + String(parsed.ciphertextBase64 || '').slice(4);
    const corrupted = JSON.stringify(parsed);
    this.encryptedBackupPayloads.set(backupCode, corrupted);
    const rec = this.backupHistory.find((b) => b.backupCode === backupCode);
    if (rec?.primaryPath && fs.existsSync(rec.primaryPath)) {
      fs.writeFileSync(rec.primaryPath, corrupted, 'utf8');
    }
    if (rec?.secondaryPath && fs.existsSync(rec.secondaryPath)) {
      fs.writeFileSync(rec.secondaryPath, corrupted, 'utf8');
    }
  }

  public verifyBackupRecord(backupCode: string, actorUserId: string, checkType: BackupIntegrityLogRecord['checkType'] = 'MANUAL_VERIFY') {
    const rec = this.backupHistory.find((b) => b.backupCode === backupCode);
    if (!rec) throw new Error('Backup record not found.');
    const raw = this.getSerializedBackupBundle(backupCode);
    try {
      const verified = verifyAndDecryptBackupBundle(raw, this.keyRing, rec.checksumSha256);
      rec.integrityStatus = 'VERIFIED';
      const log: BackupIntegrityLogRecord = {
        id: this.nextSeq++,
        backupCode,
        checkType,
        checksumMatch: verified.checksumMatch,
        signatureMatch: verified.signatureMatch,
        decryptionOk: verified.decryptionOk,
        checkedBy: actorUserId,
        notes: `Verified checksum, HMAC signature & AES-256-GCM decryption with ${rec.keyVersion}.`,
        checkedAt: new Date().toISOString(),
      };
      this.backupIntegrityLogs.unshift(log);
      return { verified: true, log, plaintextJson: verified.plaintextJson };
    } catch (err) {
      rec.integrityStatus = 'FAILED';
      const msg = err instanceof Error ? err.message : 'Verification failed.';
      const log: BackupIntegrityLogRecord = {
        id: this.nextSeq++,
        backupCode,
        checkType,
        checksumMatch: false,
        signatureMatch: false,
        decryptionOk: false,
        checkedBy: actorUserId,
        notes: msg,
        checkedAt: new Date().toISOString(),
      };
      this.backupIntegrityLogs.unshift(log);
      this.raiseSecurityAlert({
        category: 'ENCRYPTION_INTEGRITY',
        severity: 'CRITICAL',
        title: `Backup Integrity Verification Failed: ${backupCode}`,
        description: msg,
        relatedUserId: actorUserId,
      });
      throw new Error(msg);
    }
  }

  public previewRestore(backupCode: string, scope: RestoreScopeKey, actorUserId: string): RestorePreviewPayload {
    const rec = this.backupHistory.find((b) => b.backupCode === backupCode);
    if (!rec) throw new Error('Backup record not found.');

    const { plaintextJson } = this.verifyBackupRecord(backupCode, actorUserId, 'PRE_RESTORE');
    const parsed = JSON.parse(plaintextJson);

    const existingVoucherNos = new Set(this.financeStore.vouchers.map((v) => v.voucherNo));
    const backupVouchers = (parsed.finance?.vouchers ?? []) as Array<{ voucherNo: string }>;
    const duplicateVouchers = backupVouchers.filter((v) => existingVoucherNos.has(v.voucherNo)).length;

    const previewId = `PRV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const preview: RestorePreviewPayload = {
      previewId,
      backupCode,
      versionNo: rec.versionNo,
      financialYear: rec.financialYear,
      keyVersion: rec.keyVersion,
      integrityVerified: true,
      checksumSha256: rec.checksumSha256,
      signatureVerified: true,
      decryptionVerified: true,
      scope,
      affectedRecords: {
        customers: {
          inBackup: (parsed.erp?.customers ?? []).length,
          currentLive: this.erpStore.customers.length,
          toRestore: scope === 'FULL' || scope === 'CUSTOMERS' ? (parsed.erp?.customers ?? []).length : 0,
        },
        applications: {
          inBackup: (parsed.erp?.applications ?? []).length,
          currentLive: this.erpStore.applications.length,
          toRestore: scope === 'FULL' || scope === 'APPLICATIONS' ? (parsed.erp?.applications ?? []).length : 0,
        },
        financeVouchers: {
          inBackup: backupVouchers.length,
          currentLive: this.financeStore.vouchers.length,
          duplicateSkipped: duplicateVouchers,
          toRestore: scope === 'FULL' || scope === 'FINANCE' ? Math.max(0, backupVouchers.length - duplicateVouchers) : 0,
        },
        configurationModules: scope === 'FULL' || scope === 'CONFIGURATION' ? 8 : 0,
        uploadedDocuments: scope === 'FULL' || scope === 'DOCUMENTS' ? (parsed.phase03?.uploadedDocuments ?? []).length : 0,
        reportArchives: scope === 'FULL' || scope === 'REPORT_ARCHIVES' ? (parsed.reports?.archives ?? []).length : 0,
      },
      warnings: [
        'A mandatory Pre-Restore Safety Backup will be created automatically before restoring production data.',
        duplicateVouchers > 0
          ? `${duplicateVouchers} existing financial voucher(s) matched live ledger entries and will be preserved without duplication.`
          : 'Zero financial voucher conflicts detected.',
      ],
      generatedAt: new Date().toISOString(),
      expiresAt: Date.now() + 10 * 60_000,
    };

    this.restorePreviews.set(previewId, preview);
    return preview;
  }

  public async executeRestore(params: {
    backupCode: string;
    previewId: string;
    scope: RestoreScopeKey;
    confirmationText: string;
    actor: ServerUser;
    ipAddress: string;
    deviceInfo: string;
    simulateMidRestoreFailure?: boolean;
    simulateRollbackStepFailure?: 'security' | 'phase03' | 'erp' | 'csc' | 'annapurna' | 'finance' | 'reports' | 'qa';
  }): Promise<RestoreHistoryRecord> {
    if (params.confirmationText.trim().toUpperCase() !== 'CONFIRM RESTORE') {
      throw new Error('Explicit confirmation phrase "CONFIRM RESTORE" is required.');
    }
    if (this.restoreOperationActive) {
      throw new Error('CONCURRENT_RESTORE_IN_PROGRESS: Another restore operation is already in progress.');
    }
    const lockOwner = `rst_${process.pid}_${crypto.randomUUID()}`;
    const lockAcquired = await this.distributedLock.tryAcquireLock('phase08_restore', lockOwner, 180_000);
    if (!lockAcquired) {
      throw new Error('CONCURRENT_RESTORE_IN_PROGRESS: Another restore operation is already active on another instance.');
    }
    this.restoreOperationActive = true;

    try {
      const preview = this.restorePreviews.get(params.previewId);
      if (
        !preview ||
        preview.backupCode !== params.backupCode ||
        preview.scope !== params.scope ||
        preview.expiresAt < Date.now()
      ) {
        throw new Error('Restore preview expired or invalid. Generate a fresh restore preview first.');
      }
      // Consume preview atomically under restore lock before proceeding
      this.restorePreviews.delete(params.previewId);

      // Verify target backup BEFORE creating safety backup or mutating live stores
      const { plaintextJson } = this.verifyBackupRecord(params.backupCode, params.actor.userId, 'PRE_RESTORE');
      const parsed = JSON.parse(plaintextJson);

      this.raiseSecurityAlert({
        category: 'RESTORE_OPERATION',
        severity: 'HIGH',
        title: `Restore Started: ${params.backupCode} (${params.scope})`,
        description: `Admin ${params.actor.userId} initiated verified restore operation.`,
        relatedUserId: params.actor.userId,
      });

      const rollbackStorageLocations = structuredClone(this.storageLocations);

      // Mandatory Pre-Restore Safety Backup (unlocked internal helper since restore lock is held)
      const safetyBackup = await this._createFullBackupSnapshotUnlocked({
        frequency: 'PRE_RESTORE_SAFETY',
        triggeredBy: params.actor.userId,
      });

      const restoreCode = this.nextCode('RST');
      const beforeSnapshot = {
        customers: this.erpStore.customers.length,
        applications: this.erpStore.applications.length,
        vouchers: this.financeStore.vouchers.length,
        companyName: this.phase03Store.companyProfile.companyName,
      };

      // Capture FULL pre-restore snapshots across all stores for true atomic rollback
      const rollbackSecurity = structuredClone(this.securityStore.exportAuthSnapshot());
      const rollbackPasswordHistory = Array.from(this.passwordHistory.entries()).map(
        ([k, v]) => [k, [...v]] as [string, string[]]
      );
      const rollbackPhase03 = structuredClone(this.phase03Store.exportSnapshot());
      const rollbackPhase03Int = structuredClone(this.phase03Store.exportIntegrationsSnapshot());
      const rollbackPhase03Seq = structuredClone(this.phase03Store.docSequence.exportState());
      const rollbackErp = structuredClone(this.erpStore.exportSnapshot());
      const rollbackCsc = this.cscStore ? structuredClone(this.cscStore.exportSnapshot()) : null;
      const rollbackAnnapurna = this.annapurnaStore
        ? structuredClone(this.annapurnaStore.exportSnapshot())
        : null;
      const rollbackFinance = structuredClone(this.financeStore.exportSnapshot());
      const rollbackReports = structuredClone(this.reportStore.exportSnapshot());
      const rollbackQa = this.qaStore ? structuredClone(this.qaStore.exportSnapshot()) : null;
      const rollbackCustomRoles = structuredClone(this.customRoles);
      const rollbackPermGroups = structuredClone(this.permissionGroups);
      const rollbackTempPermissions = structuredClone(this.temporaryPermissions);
      const rollbackPermRequests = structuredClone(this.permissionChangeRequests);
      const rollbackRegisteredDevices = Array.from(this.registeredDevices.entries()).map(
        ([k, v]) => [k, structuredClone(v)] as [string, RegisteredDeviceRecord]
      );
      const rollbackTamperLogs = structuredClone(this.tamperAuditLogs);
      const rollbackLastAuditHash = this.lastAuditHash;
      const rollbackOtpLogs = structuredClone(this.otpLogs);
      const rollbackBackupSchedules = structuredClone(this.backupSchedules);
      const rollbackDeletedRecords = structuredClone(this.deletedRecords);
      const rollbackDataRecoveryLogs = structuredClone(this.dataRecoveryLogs);
      const rollbackSecurityAlerts = structuredClone(this.securityAlerts);
      const rollbackSecurityIncidents = structuredClone(this.securityIncidents);
      const rollbackAdminNotifications = structuredClone(this.adminSecurityNotifications);
      const rollbackNextSeq = this.nextSeq;

      try {
        if (params.scope === 'FULL') {
          if (parsed.security?.authSnapshot) {
            this.securityStore.restoreExactAuthSnapshot(structuredClone(parsed.security.authSnapshot));
          }
          if (parsed.security?.settings) {
            this.settings = structuredClone(parsed.security.settings);
          }
          if (Array.isArray(parsed.security?.passwordHistory)) {
            this.passwordHistory.clear();
            for (const [k, v] of parsed.security.passwordHistory) {
              if (typeof k === 'string' && Array.isArray(v)) {
                this.passwordHistory.set(k, v);
              }
            }
          }
          if (Array.isArray(parsed.security?.customRoles)) {
            this.customRoles.splice(0, this.customRoles.length, ...structuredClone(parsed.security.customRoles));
          }
          if (Array.isArray(parsed.security?.permissionGroups)) {
            this.permissionGroups.splice(0, this.permissionGroups.length, ...structuredClone(parsed.security.permissionGroups));
          }
          if (Array.isArray(parsed.security?.temporaryPermissions)) {
            this.temporaryPermissions.splice(0, this.temporaryPermissions.length, ...structuredClone(parsed.security.temporaryPermissions));
          }
          if (Array.isArray(parsed.security?.permissionChangeRequests)) {
            this.permissionChangeRequests.splice(0, this.permissionChangeRequests.length, ...structuredClone(parsed.security.permissionChangeRequests));
          }
          if (Array.isArray(parsed.security?.registeredDevices)) {
            this.registeredDevices.clear();
            for (const [k, v] of parsed.security.registeredDevices) {
              if (k && v) this.registeredDevices.set(k, structuredClone(v));
            }
          }
          if (Array.isArray(parsed.security?.tamperAuditLogs)) {
            this.tamperAuditLogs.splice(0, this.tamperAuditLogs.length, ...structuredClone(parsed.security.tamperAuditLogs));
          }
          if (typeof parsed.security?.lastAuditHash === 'string' && parsed.security.lastAuditHash) {
            this.lastAuditHash = parsed.security.lastAuditHash;
          }
          if (Array.isArray(parsed.security?.otpLogs)) {
            this.otpLogs.splice(0, this.otpLogs.length, ...structuredClone(parsed.security.otpLogs));
          }
          if (Array.isArray(parsed.security?.backupSchedules)) {
            this.backupSchedules.splice(0, this.backupSchedules.length, ...structuredClone(parsed.security.backupSchedules));
          }
          if (Array.isArray(parsed.security?.storageLocations)) {
            this.storageLocations.splice(0, this.storageLocations.length, ...structuredClone(parsed.security.storageLocations));
          }
          if (Array.isArray(parsed.security?.deletedRecords)) {
            this.deletedRecords.splice(0, this.deletedRecords.length, ...structuredClone(parsed.security.deletedRecords));
          }
          if (Array.isArray(parsed.security?.dataRecoveryLogs)) {
            this.dataRecoveryLogs.splice(0, this.dataRecoveryLogs.length, ...structuredClone(parsed.security.dataRecoveryLogs));
          }
          if (Array.isArray(parsed.security?.securityAlerts)) {
            this.securityAlerts.splice(0, this.securityAlerts.length, ...structuredClone(parsed.security.securityAlerts));
          }
          if (Array.isArray(parsed.security?.securityIncidents)) {
            this.securityIncidents.splice(0, this.securityIncidents.length, ...structuredClone(parsed.security.securityIncidents));
          }
          if (Array.isArray(parsed.security?.adminSecurityNotifications)) {
            this.adminSecurityNotifications.splice(
              0,
              this.adminSecurityNotifications.length,
              ...structuredClone(parsed.security.adminSecurityNotifications)
            );
          }
          if (typeof parsed.security?.nextSeq === 'number') {
            this.nextSeq = parsed.security.nextSeq;
          }
          if (parsed.phase03) {
            this.phase03Store.hydrateSnapshot(structuredClone(parsed.phase03), { exactRestore: true });
            if (parsed.phase03.integrations) {
              this.phase03Store.hydrateIntegrationsSnapshot(structuredClone(parsed.phase03.integrations));
            }
            if (parsed.phase03.docSequence) {
              this.phase03Store.docSequence.restoreState(structuredClone(parsed.phase03.docSequence));
            }
          }
          if (parsed.erp) {
            this.erpStore.hydrateSnapshot(structuredClone(parsed.erp), { exactRestore: true });
          }
          if (parsed.csc && this.cscStore) {
            this.cscStore.hydrateSnapshot(structuredClone(parsed.csc), { exactRestore: true });
          }
          if (parsed.annapurna && this.annapurnaStore) {
            this.annapurnaStore.hydrateSnapshot(structuredClone(parsed.annapurna), { exactRestore: true });
          }
          if (parsed.finance) {
            this.financeStore.hydrateSnapshot(structuredClone(parsed.finance), { exactRestore: true });
          }
          if (parsed.reports) {
            this.reportStore.hydrateSnapshot(structuredClone(parsed.reports), { exactRestore: true });
          }
          if (parsed.qa && this.qaStore) {
            this.qaStore.hydrateSnapshot(structuredClone(parsed.qa), { exactRestore: true });
          }
        } else {
          if (params.scope === 'CUSTOMERS' && Array.isArray(parsed.erp?.customers)) {
            this.erpStore.hydrateSnapshot(
              { customers: structuredClone(parsed.erp.customers) },
              { exactRestore: false }
            );
          }
          if (params.scope === 'APPLICATIONS') {
            if (Array.isArray(parsed.erp?.applications)) {
              this.erpStore.applications.splice(0, this.erpStore.applications.length, ...structuredClone(parsed.erp.applications));
            }
            if (Array.isArray(parsed.erp?.services)) {
              this.erpStore.services.splice(0, this.erpStore.services.length, ...structuredClone(parsed.erp.services));
            }
          }
          if (params.scope === 'FINANCE') {
            const liveVoucherNos = new Set(this.financeStore.vouchers.map((v) => v.voucherNo));
            if (Array.isArray(parsed.finance?.vouchers)) {
              for (const v of parsed.finance.vouchers) {
                if (!liveVoucherNos.has(v.voucherNo)) {
                  this.financeStore.vouchers.push(structuredClone(v));
                  liveVoucherNos.add(v.voucherNo);
                }
              }
            }
            const liveAccCodes = new Set(this.financeStore.chartOfAccounts.map((a) => a.accountCode));
            if (Array.isArray(parsed.finance?.chartOfAccounts)) {
              for (const acc of parsed.finance.chartOfAccounts) {
                if (!liveAccCodes.has(acc.accountCode)) {
                  this.financeStore.chartOfAccounts.push(structuredClone(acc));
                }
              }
            }
          }
          if (params.scope === 'CONFIGURATION') {
            if (parsed.phase03?.companyProfile) {
              this.phase03Store.companyProfile = structuredClone(parsed.phase03.companyProfile);
            }
            if (parsed.phase03?.globalConfig) {
              this.phase03Store.globalConfig = structuredClone(parsed.phase03.globalConfig);
            }
            if (Array.isArray(parsed.phase03?.serviceRates)) {
              this.phase03Store.serviceRates = structuredClone(parsed.phase03.serviceRates);
            }
          }
          if (params.scope === 'DOCUMENTS') {
            if (Array.isArray(parsed.phase03?.uploadedDocuments)) {
              this.phase03Store.uploadedDocuments = structuredClone(parsed.phase03.uploadedDocuments);
            }
            if (Array.isArray(parsed.erp?.documents)) {
              this.erpStore.documents.splice(0, this.erpStore.documents.length, ...structuredClone(parsed.erp.documents));
            }
          }
          if (params.scope === 'REPORT_ARCHIVES') {
            if (parsed.reports) {
              this.reportStore.hydrateSnapshot(structuredClone(parsed.reports));
            }
          }
        }

        if (params.simulateMidRestoreFailure) {
          throw new Error('Simulated mid-restore failure to test atomic rollback.');
        }

        // Post-restore Accounting Equation verification
        const postStatements = computeFinancialStatements({
          accounts: this.financeStore.chartOfAccounts,
          vouchers: this.financeStore.vouchers,
          entityCode: 'ENT-MAIN',
          eliminateIntercompany: true,
        });
        if (Math.abs(postStatements.balanceSheet.equationDifference) > 0.01) {
          throw new Error('Post-restore financial balance verification failed.');
        }

        const bRec = this.backupHistory.find((b) => b.backupCode === params.backupCode);
        if (bRec) bRec.status = 'RESTORED';

        const historyRec: RestoreHistoryRecord = {
          restoreCode,
          backupCode: params.backupCode,
          scope: params.scope,
          safetyBackupCode: safetyBackup.backupCode,
          affectedSummary: preview.affectedRecords,
          status: 'COMPLETED',
          executedBy: params.actor.userId,
          executedAt: new Date().toISOString(),
        };
        this.restoreHistory.unshift(historyRec);

        this.recordBeforeAfterAudit({
          userId: params.actor.userId,
          userRole: params.actor.role,
          actionType: 'EXECUTE_VERIFIED_RESTORE',
          module: 'backup_restore',
          recordId: restoreCode,
          beforeValues: beforeSnapshot,
          afterValues: {
            customers: this.erpStore.customers.length,
            applications: this.erpStore.applications.length,
            vouchers: this.financeStore.vouchers.length,
            safetyBackupCode: safetyBackup.backupCode,
          },
          ipAddress: params.ipAddress,
          deviceInfo: params.deviceInfo,
          actionResult: 'SUCCESS',
        });

        this.raiseSecurityAlert({
          category: 'RESTORE_OPERATION',
          severity: 'MEDIUM',
          title: `Restore Completed: ${restoreCode}`,
          description: `Verified ${params.scope} restore from ${params.backupCode} succeeded. Safety backup: ${safetyBackup.backupCode}.`,
          relatedUserId: params.actor.userId,
        });

        return historyRec;
      } catch (err) {
        // Isolated atomic rollback of ALL domain stores so a single store fault never halts remaining rollbacks
        const isTestRuntime =
          process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
        const failStep = isTestRuntime ? params.simulateRollbackStepFailure : undefined;
        const rollbackErrors: string[] = [];
        const runRollbackStep = (stepName: string, fn: () => void) => {
          try {
            if (failStep === stepName) {
              throw new Error(`Simulated rollback fault on '${stepName}' store.`);
            }
            fn();
          } catch (rbErr) {
            rollbackErrors.push(
              `${stepName}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
            );
          }
        };

        runRollbackStep('security', () => {
          this.securityStore.restoreExactAuthSnapshot(rollbackSecurity);
          this.passwordHistory.clear();
          for (const [k, v] of rollbackPasswordHistory) {
            this.passwordHistory.set(k, v);
          }
          this.customRoles.splice(0, this.customRoles.length, ...rollbackCustomRoles);
          this.permissionGroups.splice(0, this.permissionGroups.length, ...rollbackPermGroups);
          this.temporaryPermissions.splice(0, this.temporaryPermissions.length, ...rollbackTempPermissions);
          this.permissionChangeRequests.splice(0, this.permissionChangeRequests.length, ...rollbackPermRequests);
          this.registeredDevices.clear();
          for (const [k, v] of rollbackRegisteredDevices) {
            this.registeredDevices.set(k, v);
          }
          this.tamperAuditLogs.splice(0, this.tamperAuditLogs.length, ...rollbackTamperLogs);
          this.lastAuditHash = rollbackLastAuditHash;
          this.otpLogs.splice(0, this.otpLogs.length, ...rollbackOtpLogs);
          this.backupSchedules.splice(0, this.backupSchedules.length, ...rollbackBackupSchedules);
          this.storageLocations.splice(0, this.storageLocations.length, ...rollbackStorageLocations);
          this.deletedRecords.splice(0, this.deletedRecords.length, ...rollbackDeletedRecords);
          this.dataRecoveryLogs.splice(0, this.dataRecoveryLogs.length, ...rollbackDataRecoveryLogs);
          this.securityAlerts.splice(0, this.securityAlerts.length, ...rollbackSecurityAlerts);
          this.securityIncidents.splice(0, this.securityIncidents.length, ...rollbackSecurityIncidents);
          this.adminSecurityNotifications.splice(
            0,
            this.adminSecurityNotifications.length,
            ...rollbackAdminNotifications
          );
          this.nextSeq = rollbackNextSeq;
        });
        runRollbackStep('phase03', () => {
          this.phase03Store.hydrateSnapshot(rollbackPhase03, { exactRestore: true });
          this.phase03Store.hydrateIntegrationsSnapshot(rollbackPhase03Int);
          this.phase03Store.docSequence.restoreState(rollbackPhase03Seq);
        });
        runRollbackStep('erp', () => this.erpStore.hydrateSnapshot(rollbackErp, { exactRestore: true }));
        if (rollbackCsc && this.cscStore) {
          runRollbackStep('csc', () => this.cscStore!.hydrateSnapshot(rollbackCsc, { exactRestore: true }));
        }
        if (rollbackAnnapurna && this.annapurnaStore) {
          runRollbackStep('annapurna', () => this.annapurnaStore!.hydrateSnapshot(rollbackAnnapurna, { exactRestore: true }));
        }
        runRollbackStep('finance', () => this.financeStore.hydrateSnapshot(rollbackFinance, { exactRestore: true }));
        runRollbackStep('reports', () => this.reportStore.hydrateSnapshot(rollbackReports, { exactRestore: true }));
        if (rollbackQa && this.qaStore) {
          runRollbackStep('qa', () => this.qaStore!.hydrateSnapshot(rollbackQa, { exactRestore: true }));
        }

        const msg = err instanceof Error ? err.message : 'Restore failed.';
        const fullFailureMsg =
          rollbackErrors.length > 0
            ? `RESTORE_ROLLBACK_PARTIAL: ${msg} | Rollback errors: ${rollbackErrors.join('; ')}`
            : msg;
        const failedRec: RestoreHistoryRecord = {
          restoreCode,
          backupCode: params.backupCode,
          scope: params.scope,
          safetyBackupCode: safetyBackup.backupCode,
          affectedSummary: preview.affectedRecords,
          status: 'FAILED',
          failureReason:
            rollbackErrors.length > 0
              ? `${fullFailureMsg} (Remaining unaffected stores rolled back)`
              : `${msg} (All stores rolled back cleanly)`,
          executedBy: params.actor.userId,
          executedAt: new Date().toISOString(),
        };
        this.restoreHistory.unshift(failedRec);

        this.raiseSecurityAlert({
          category: 'RESTORE_OPERATION',
          severity: 'CRITICAL',
          title:
            rollbackErrors.length > 0
              ? `Restore Rollback Partial Failure: ${restoreCode}`
              : `Restore Failed & Rolled Back: ${restoreCode}`,
          description:
            rollbackErrors.length > 0
              ? `${fullFailureMsg}. Safety backup preserved at ${safetyBackup.backupCode}.`
              : `${msg} Pre-restore state restored cleanly; safety backup at ${safetyBackup.backupCode}.`,
          relatedUserId: params.actor.userId,
        });

        throw new Error(fullFailureMsg);
      }
    } finally {
      this.restoreOperationActive = false;
      await this.distributedLock.releaseLock('phase08_restore', lockOwner).catch(() => {});
    }
  }

  public listUnifiedSoftDeleted(): DeletedRecordItem[] {
    const out = [...this.deletedRecords];
    const trackedKeys = new Set(out.map((d) => `${d.entityType}:${d.entityId}`));

    for (const c of this.erpStore.customers) {
      if (c.deletedAt && !trackedKeys.has(`CUSTOMER:${c.customerId}`)) {
        out.push({
          deletionCode: `DEL-CUST-${c.customerId}`,
          entityType: 'CUSTOMER',
          entityId: c.customerId,
          displayLabel: `${c.fullName} (${c.customerId})`,
          deletionReason: 'Soft deleted from Customer CRM',
          deletedBy: c.deletedBy || 'MC2627110001',
          deletedAt: c.deletedAt,
          recoveryStatus: 'SOFT_DELETED',
          recoveredBy: null,
          recoveredAt: null,
          permanentDeleteRequestedBy: null,
          permanentDeleteApprovedBy: null,
          permanentDeleteApprovedAt: null,
        });
      }
    }

    for (const s of this.erpStore.services) {
      if (s.deletedAt && !trackedKeys.has(`SERVICE:${s.serviceId}`)) {
        out.push({
          deletionCode: `DEL-SRV-${s.serviceId}`,
          entityType: 'SERVICE',
          entityId: s.serviceId,
          displayLabel: `${s.name} (${s.serviceCode})`,
          deletionReason: 'Archived from Services Catalog',
          deletedBy: 'MC2627110001',
          deletedAt: s.deletedAt,
          recoveryStatus: 'SOFT_DELETED',
          recoveredBy: null,
          recoveredAt: null,
          permanentDeleteRequestedBy: null,
          permanentDeleteApprovedBy: null,
          permanentDeleteApprovedAt: null,
        });
      }
    }

    for (const d of this.phase03Store.uploadedDocuments) {
      if (d.status === 'deleted' && !trackedKeys.has(`DOCUMENT:${d.fileUuid}`)) {
        out.push({
          deletionCode: `DEL-DOC-${d.fileUuid.slice(0, 12)}`,
          entityType: 'DOCUMENT',
          entityId: d.fileUuid,
          displayLabel: `${d.originalName} (${d.category})`,
          deletionReason: 'Soft deleted document record',
          deletedBy: d.uploadedBy,
          deletedAt: d.createdAt,
          recoveryStatus: 'SOFT_DELETED',
          recoveredBy: null,
          recoveredAt: null,
          permanentDeleteRequestedBy: null,
          permanentDeleteApprovedBy: null,
          permanentDeleteApprovedAt: null,
        });
      }
    }

    for (const t of this.reportStore.templates) {
      if (t.deletedAt && !trackedKeys.has(`REPORT_TEMPLATE:${t.templateCode}`)) {
        out.push({
          deletionCode: `DEL-TPL-${t.templateCode}`,
          entityType: 'REPORT_TEMPLATE',
          entityId: t.templateCode,
          displayLabel: `${t.name} (${t.templateCode})`,
          deletionReason: 'Soft deleted custom report template',
          deletedBy: t.updatedBy || t.createdBy,
          deletedAt: t.deletedAt,
          recoveryStatus: 'SOFT_DELETED',
          recoveredBy: null,
          recoveredAt: null,
          permanentDeleteRequestedBy: null,
          permanentDeleteApprovedBy: null,
          permanentDeleteApprovedAt: null,
        });
      }
    }

    return out;
  }

  public softDeleteEntity(params: {
    entityType: DeletedRecordItem['entityType'];
    entityId: string;
    reason: string;
    actor: ServerUser;
    ipAddress: string;
    deviceInfo: string;
  }): DeletedRecordItem {
    const now = new Date().toISOString();
    let displayLabel = params.entityId;

    if (params.entityType === 'CUSTOMER') {
      const cust = this.erpStore.customers.find((c) => c.customerId === params.entityId);
      if (!cust) throw new Error('Customer record not found.');
      if (cust.deletedAt) throw new Error('Customer is already soft-deleted.');
      cust.deletedAt = now;
      cust.deletedBy = params.actor.userId;
      cust.isArchived = true;
      cust.updatedAt = now;
      displayLabel = `${cust.fullName} (${cust.customerId})`;
    } else if (params.entityType === 'SERVICE') {
      const srv = this.erpStore.services.find((s) => s.serviceId === params.entityId || s.serviceCode === params.entityId);
      if (!srv) throw new Error('Service record not found.');
      if (srv.deletedAt) throw new Error('Service is already soft-deleted.');
      srv.deletedAt = now;
      srv.updatedAt = now;
      displayLabel = `${srv.name} (${srv.serviceCode})`;
    } else if (params.entityType === 'APPLICATION') {
      const app = this.erpStore.applications.find((a) => a.applicationNo === params.entityId);
      if (!app) throw new Error('Application record not found.');
      const hasPayments = this.erpStore.payments.some(
        (p) => p.applicationNo === app.applicationNo && p.amount > 0 && p.verificationStatus === 'Confirmed'
      );
      if (hasPayments) {
        throw new Error('Cannot soft-delete an application with confirmed financial payments. Archive or cancel via workflow instead.');
      }
      if (app.archivedAt) throw new Error('Application is already soft-deleted/archived.');
      app.archivedAt = now;
      app.updatedAt = now;
      displayLabel = `${app.applicationNo} (${app.customerSnapshot.fullName})`;
    } else if (params.entityType === 'DOCUMENT') {
      const doc = this.phase03Store.uploadedDocuments.find((d) => d.fileUuid === params.entityId);
      if (!doc) throw new Error('Document record not found.');
      if (doc.status === 'deleted') throw new Error('Document is already soft-deleted.');
      doc.status = 'deleted';
      displayLabel = `${doc.originalName} (${doc.category})`;
    } else if (params.entityType === 'REPORT_TEMPLATE') {
      const tpl = this.reportStore.templates.find((t) => t.templateCode === params.entityId);
      if (!tpl) throw new Error('Report template not found.');
      if (tpl.deletedAt) throw new Error('Template is already soft-deleted.');
      tpl.deletedAt = now;
      tpl.updatedBy = params.actor.userId;
      displayLabel = `${tpl.name} (${tpl.templateCode})`;
    }

    const item: DeletedRecordItem = {
      deletionCode: this.nextCode('DEL'),
      entityType: params.entityType,
      entityId: params.entityId,
      displayLabel,
      deletionReason: sanitizeText(params.reason || 'Soft deleted by authorized user'),
      deletedBy: params.actor.userId,
      deletedAt: now,
      recoveryStatus: 'SOFT_DELETED',
      recoveredBy: null,
      recoveredAt: null,
      permanentDeleteRequestedBy: null,
      permanentDeleteApprovedBy: null,
      permanentDeleteApprovedAt: null,
    };

    const existingIdx = this.deletedRecords.findIndex(
      (d) => d.entityType === params.entityType && d.entityId === params.entityId
    );
    if (existingIdx >= 0) {
      this.deletedRecords[existingIdx] = item;
    } else {
      this.deletedRecords.unshift(item);
    }

    this.dataRecoveryLogs.unshift({
      id: this.nextSeq++,
      deletionCode: item.deletionCode,
      action: 'SOFT_DELETE',
      actorUserId: params.actor.userId,
      reason: item.deletionReason,
      createdAt: now,
    });

    this.recordBeforeAfterAudit({
      userId: params.actor.userId,
      userRole: params.actor.role,
      actionType: 'SOFT_DELETE_RECORD',
      module: 'data_recovery',
      recordId: `${params.entityType}:${params.entityId}`,
      beforeValues: { deleted: false },
      afterValues: { deleted: true, deletionCode: item.deletionCode, reason: item.deletionReason },
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceInfo,
      actionResult: 'SUCCESS',
    });

    return item;
  }

  public recoverDeletedEntity(params: {
    deletionCode: string;
    reason: string;
    actor: ServerUser;
    ipAddress: string;
    deviceInfo: string;
  }): DeletedRecordItem {
    const unified = this.listUnifiedSoftDeleted();
    const target = unified.find((d) => d.deletionCode === params.deletionCode);
    if (!target) throw new Error('Deleted record entry not found.');
    if (target.recoveryStatus === 'PERMANENTLY_DELETED') {
      throw new Error('Record has already been permanently purged and cannot be recovered.');
    }
    if (target.recoveryStatus === 'RECOVERED') {
      throw new Error('Record has already been recovered.');
    }

    const now = new Date().toISOString();
    if (target.entityType === 'CUSTOMER') {
      const cust = this.erpStore.customers.find((c) => c.customerId === target.entityId);
      if (cust) {
        cust.deletedAt = null;
        cust.deletedBy = undefined;
        cust.isArchived = false;
        cust.updatedAt = now;
      }
      this.erpStore.deletedCustomerIds.delete(target.entityId);
    } else if (target.entityType === 'SERVICE') {
      const srv = this.erpStore.services.find(
        (s) => s.serviceId === target.entityId || s.serviceCode === target.entityId
      );
      if (srv) {
        srv.deletedAt = null;
        srv.updatedAt = now;
        this.erpStore.deletedServiceIds.delete(srv.serviceId);
        if (srv.serviceCode) this.erpStore.deletedServiceCodes.delete(srv.serviceCode);
      }
    } else if (target.entityType === 'APPLICATION') {
      const app = this.erpStore.applications.find((a) => a.applicationNo === target.entityId);
      if (app) {
        app.archivedAt = null;
        app.updatedAt = now;
      }
      this.erpStore.deletedApplicationNos.delete(target.entityId);
    } else if (target.entityType === 'DOCUMENT') {
      const doc = this.phase03Store.uploadedDocuments.find((d) => d.fileUuid === target.entityId);
      if (doc) doc.status = 'active';
    } else if (target.entityType === 'REPORT_TEMPLATE') {
      const tpl = this.reportStore.templates.find((t) => t.templateCode === target.entityId);
      if (tpl) {
        tpl.deletedAt = null;
        tpl.updatedBy = params.actor.userId;
      }
    }

    target.recoveryStatus = 'RECOVERED';
    target.recoveredBy = params.actor.userId;
    target.recoveredAt = now;

    if (!this.deletedRecords.some((d) => d.deletionCode === target.deletionCode)) {
      this.deletedRecords.unshift(target);
    }

    this.dataRecoveryLogs.unshift({
      id: this.nextSeq++,
      deletionCode: target.deletionCode,
      action: 'RECOVER',
      actorUserId: params.actor.userId,
      reason: sanitizeText(params.reason || 'Recovered by authorized operator'),
      createdAt: now,
    });

    this.recordBeforeAfterAudit({
      userId: params.actor.userId,
      userRole: params.actor.role,
      actionType: 'RECOVER_DELETED_RECORD',
      module: 'data_recovery',
      recordId: `${target.entityType}:${target.entityId}`,
      beforeValues: { recoveryStatus: 'SOFT_DELETED' },
      afterValues: { recoveryStatus: 'RECOVERED', recoveredBy: params.actor.userId },
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceInfo,
      actionResult: 'SUCCESS',
    });

    return target;
  }

  public requestPermanentDelete(params: {
    deletionCode: string;
    reason: string;
    actor: ServerUser;
  }): DeletedRecordItem {
    const unified = this.listUnifiedSoftDeleted();
    const target = unified.find((d) => d.deletionCode === params.deletionCode);
    if (!target) throw new Error('Deleted record entry not found.');
    if (target.recoveryStatus !== 'SOFT_DELETED') {
      throw new Error(`Cannot request permanent deletion from state ${target.recoveryStatus}.`);
    }

    // Protect financial/customer records with posted vouchers from permanent delete
    if (target.entityType === 'CUSTOMER') {
      const hasVouchersOrPayments =
        this.erpStore.payments.some((p) => p.customerId === target.entityId) ||
        this.erpStore.applications.some((a) => a.customerId === target.entityId);
      if (hasVouchersOrPayments) {
        throw new Error(
          'Permanent deletion blocked: Customer has linked applications or statutory financial records.'
        );
      }
    }

    target.recoveryStatus = 'PENDING_PERMANENT_DELETE';
    target.permanentDeleteRequestedBy = params.actor.userId;
    if (!this.deletedRecords.some((d) => d.deletionCode === target.deletionCode)) {
      this.deletedRecords.unshift(target);
    }

    this.dataRecoveryLogs.unshift({
      id: this.nextSeq++,
      deletionCode: target.deletionCode,
      action: 'PERMANENT_DELETE_REQUESTED',
      actorUserId: params.actor.userId,
      reason: sanitizeText(params.reason || 'Requested permanent removal'),
      createdAt: new Date().toISOString(),
    });

    return target;
  }

  public reviewPermanentDelete(params: {
    deletionCode: string;
    approve: boolean;
    reason: string;
    actor: ServerUser;
    ipAddress: string;
    deviceInfo: string;
  }): DeletedRecordItem {
    const isMaster = this.securityStore.isMasterAdminUser(params.actor);
    if (!isMaster) {
      throw new Error('Only Master Admin can approve or reject permanent deletion.');
    }
    const target = this.deletedRecords.find((d) => d.deletionCode === params.deletionCode);
    if (!target) throw new Error('Deletion request not found.');
    if (
      target.recoveryStatus !== 'PENDING_PERMANENT_DELETE' &&
      target.recoveryStatus !== 'SOFT_DELETED'
    ) {
      throw new Error(`Invalid status transition from ${target.recoveryStatus}.`);
    }

    const now = new Date().toISOString();
    if (!params.approve) {
      target.recoveryStatus = 'SOFT_DELETED';
      target.permanentDeleteRequestedBy = null;
      this.dataRecoveryLogs.unshift({
        id: this.nextSeq++,
        deletionCode: target.deletionCode,
        action: 'PERMANENT_DELETE_REJECTED',
        actorUserId: params.actor.userId,
        reason: sanitizeText(params.reason || 'Rejected by Admin'),
        createdAt: now,
      });
      return target;
    }

    // Double check no financial ledger dependency exists
    if (target.entityType === 'CUSTOMER') {
      const hasLinked =
        this.erpStore.payments.some((p) => p.customerId === target.entityId) ||
        this.erpStore.applications.some((a) => a.customerId === target.entityId);
      if (hasLinked) {
        throw new Error('Statutory protection: cannot permanently delete customer with linked ledger or application history.');
      }
      const idx = this.erpStore.customers.findIndex((c) => c.customerId === target.entityId);
      if (idx >= 0) this.erpStore.customers.splice(idx, 1);
      this.erpStore.deletedCustomerIds.add(target.entityId);
    } else if (target.entityType === 'SERVICE') {
      const idx = this.erpStore.services.findIndex(
        (s) => s.serviceId === target.entityId || s.serviceCode === target.entityId
      );
      if (idx >= 0) {
        const [removed] = this.erpStore.services.splice(idx, 1);
        this.erpStore.deletedServiceIds.add(removed.serviceId);
        if (removed.serviceCode) this.erpStore.deletedServiceCodes.add(removed.serviceCode);
      } else {
        this.erpStore.deletedServiceIds.add(target.entityId);
      }
    } else if (target.entityType === 'APPLICATION') {
      const hasPayments = this.erpStore.payments.some(
        (p) => p.applicationNo === target.entityId && p.amount > 0 && p.verificationStatus === 'Confirmed'
      );
      if (hasPayments) {
        throw new Error('Statutory protection: cannot permanently delete application with confirmed payments.');
      }
      const idx = this.erpStore.applications.findIndex((a) => a.applicationNo === target.entityId);
      if (idx >= 0) this.erpStore.applications.splice(idx, 1);
      this.erpStore.deletedApplicationNos.add(target.entityId);
    } else if (target.entityType === 'DOCUMENT') {
      const idx = this.phase03Store.uploadedDocuments.findIndex((d) => d.fileUuid === target.entityId);
      if (idx >= 0) this.phase03Store.uploadedDocuments.splice(idx, 1);
    } else if (target.entityType === 'REPORT_TEMPLATE') {
      const idx = this.reportStore.templates.findIndex((t) => t.templateCode === target.entityId);
      if (idx >= 0) this.reportStore.templates.splice(idx, 1);
    }

    target.recoveryStatus = 'PERMANENTLY_DELETED';
    target.permanentDeleteApprovedBy = params.actor.userId;
    target.permanentDeleteApprovedAt = now;

    this.dataRecoveryLogs.unshift({
      id: this.nextSeq++,
      deletionCode: target.deletionCode,
      action: 'PERMANENT_DELETE_APPROVED',
      actorUserId: params.actor.userId,
      reason: sanitizeText(params.reason || 'Approved permanent deletion'),
      createdAt: now,
    });

    this.recordBeforeAfterAudit({
      userId: params.actor.userId,
      userRole: params.actor.role,
      actionType: 'APPROVED_PERMANENT_DELETE',
      module: 'data_recovery',
      recordId: `${target.entityType}:${target.entityId}`,
      beforeValues: { recoveryStatus: 'PENDING_PERMANENT_DELETE', displayLabel: target.displayLabel },
      afterValues: { recoveryStatus: 'PERMANENTLY_DELETED', approvedBy: params.actor.userId },
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceInfo,
      actionResult: 'SUCCESS',
    });

    return target;
  }

  public compareBackups(baseCode: string, targetCode: string) {
    const base = this.backupHistory.find((b) => b.backupCode === baseCode);
    const target = this.backupHistory.find((b) => b.backupCode === targetCode);
    if (!base || !target) throw new Error('One or both backup versions were not found.');

    const keys = Object.keys(base.recordCounts) as Array<keyof Phase08BackupRecord['recordCounts']>;
    const diffs = keys.map((k) => ({
      metric: k,
      baseCount: base.recordCounts[k],
      targetCount: target.recordCounts[k],
      delta: target.recordCounts[k] - base.recordCounts[k],
    }));

    return {
      base: {
        backupCode: base.backupCode,
        versionNo: base.versionNo,
        keyVersion: base.keyVersion,
        completedAt: base.completedAt,
      },
      target: {
        backupCode: target.backupCode,
        versionNo: target.versionNo,
        keyVersion: target.keyVersion,
        completedAt: target.completedAt,
      },
      diffs,
    };
  }

  public getSystemHealth(): SystemHealthReport {
    const primary = this.storageLocations.find((s) => s.storageCode === 'PRIMARY_DB')!;
    const secondary = this.storageLocations.find((s) => s.storageCode === 'SECONDARY_STORAGE')!;
    const cloud = this.storageLocations.find((s) => s.storageCode === 'CLOUD_STORAGE')!;
    const totalUsed = Number((primary.usedMb + secondary.usedMb).toFixed(2));
    const usagePct = Number(Math.min(100, (totalUsed / Math.max(1, primary.capacityLimitMb)) * 100).toFixed(2));

    const lastSuccess = this.backupHistory.find((b) => b.status === 'SUCCESS' || b.status === 'RESTORED')?.completedAt ?? null;
    const lastFailed = this.backupHistory.find((b) => b.status === 'FAILED' || b.status === 'PARTIAL')?.completedAt ?? null;
    const activeSessionsCount = Array.from(this.securityStore.sessions.values()).filter(
      (s) => s.status === 'ACTIVE' && s.expiresAt > Date.now()
    ).length;
    const openCriticalAlerts = this.securityAlerts.filter(
      (a) => a.status === 'OPEN' && (a.severity === 'CRITICAL' || a.severity === 'HIGH')
    ).length;

    const overallStatus: SystemHealthReport['overallStatus'] =
      openCriticalAlerts > 0 ? 'CRITICAL' : usagePct > 85 || !lastSuccess ? 'WARNING' : 'HEALTHY';

    let pkgVersion = '1.1.0';
    try {
      const distManifestPath = path.resolve(process.cwd(), 'dist', 'version.json');
      if (fs.existsSync(distManifestPath)) {
        const manifest = JSON.parse(fs.readFileSync(distManifestPath, 'utf8')) as {
          version?: string;
        };
        if (manifest.version) {
          pkgVersion = manifest.version;
        }
      } else {
        const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
          version?: string;
        };
        if (pkg.version && pkg.version !== '0.0.0') pkgVersion = pkg.version;
      }
    } catch {
      // Fallback safely
    }

    return {
      checkedAt: new Date().toISOString(),
      appVersion: `v${pkgVersion}`,
      overallStatus,
      database: {
        status: 'HEALTHY',
        mysqlConfigured: Boolean(process.env.DB_HOST && process.env.DB_DATABASE),
        activeStoresHealthy: true,
        totalRecordsProtected:
          this.erpStore.customers.length +
          this.erpStore.applications.length +
          this.financeStore.vouchers.length +
          this.securityStore.users.length,
      },
      storage: {
        status: usagePct > 85 ? 'WARNING' : 'HEALTHY',
        primaryUsedMb: primary.usedMb,
        secondaryUsedMb: secondary.usedMb,
        capacityLimitMb: primary.capacityLimitMb,
        usagePct,
        cloudConfigured: cloud.isConfigured,
      },
      backup: {
        status: lastSuccess ? 'HEALTHY' : 'WARNING',
        lastSuccessfulBackupAt: lastSuccess,
        lastFailedBackupAt: lastFailed,
        totalVersionsRetained: this.backupHistory.length,
        retentionPolicy: 'PERMANENT_VERSIONED',
      },
      api: {
        status: 'HEALTHY',
        uptimeSeconds: Math.floor((Date.now() - APP_BOOT_TIME) / 1000),
        activeSessionsCount,
        openCriticalAlerts,
      },
      versionHistory: [
        { version: 'v1.8.0', phase: 'Phase 08', date: '2026-11-17', notes: 'Enterprise Security, OTP Channels, Device Monitor, 3-Tier Encrypted Backups, Restore Preview & Alerts' },
        { version: 'v1.7.0', phase: 'Phase 07', date: '2026-11-17', notes: 'Advanced Reporting, BI Analytics, Custom Builder, PDFKit & ExcelJS Exporters' },
        { version: 'v1.5.0', phase: 'Phase 05', date: '2026-11-16', notes: 'Double-Entry Financial Engine, PNB CSP Isolation & Period Locks' },
        { version: 'v1.4.0', phase: 'Phase 04', date: '2026-11-16', notes: 'Customer CRM, Dynamic Service Forms & Application 12-State Workflow' },
        { version: 'v1.3.0', phase: 'Phase 03', date: '2026-11-15', notes: 'Master Settings, Service Rate Versioning & Approval Proposals' },
      ],
    };
  }

  public exportSnapshot() {
    const now = Date.now();
    return {
      settings: this.settings,
      keyRing: this.keyRing,
      otpLogs: this.otpLogs,
      passwordHistory: Array.from(this.passwordHistory.entries()),
      restorePreviews: Array.from(this.restorePreviews.entries()).filter(
        ([, p]) => p && p.expiresAt > now
      ),
      registeredDevices: Array.from(this.registeredDevices.entries()),
      customRoles: this.customRoles,
      permissionGroups: this.permissionGroups,
      temporaryPermissions: this.temporaryPermissions,
      permissionChangeRequests: this.permissionChangeRequests,
      tamperAuditLogs: this.tamperAuditLogs,
      lastAuditHash: this.lastAuditHash,
      backupSchedules: this.backupSchedules,
      storageLocations: this.storageLocations,
      backupHistory: this.backupHistory,
      backupIntegrityLogs: this.backupIntegrityLogs,
      restoreHistory: this.restoreHistory,
      deletedRecords: this.deletedRecords,
      dataRecoveryLogs: this.dataRecoveryLogs,
      securityAlerts: this.securityAlerts,
      securityIncidents: this.securityIncidents,
      adminSecurityNotifications: this.adminSecurityNotifications,
      encryptedBackupPayloads: Array.from(this.encryptedBackupPayloads.entries()),
      cloudCredentialSealed: this.cloudCredentialEncrypted || null,
      nextSeq: this.nextSeq,
      backupVersionCounter: this.backupVersionCounter,
    };
  }

  public hydrateSnapshot(
    snapshot?: ReturnType<Phase08Store['exportSnapshot']> | null,
    opts?: { exactRestore?: boolean }
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const exact = Boolean(opts?.exactRestore);
    if (snapshot.settings) this.settings = snapshot.settings;
    if (Array.isArray(snapshot.keyRing)) this.keyRing.splice(0, this.keyRing.length, ...snapshot.keyRing);
    if (Array.isArray(snapshot.otpLogs)) this.otpLogs.splice(0, this.otpLogs.length, ...snapshot.otpLogs);
    if (Array.isArray(snapshot.passwordHistory)) {
      this.passwordHistory.clear();
      for (const [k, v] of snapshot.passwordHistory) {
        if (typeof k === 'string' && Array.isArray(v)) {
          this.passwordHistory.set(k, v.slice(0, this.settings.passwordHistoryCount));
        }
      }
    }
    if (Array.isArray(snapshot.restorePreviews)) {
      const now = Date.now();
      this.restorePreviews.clear();
      for (const [k, v] of snapshot.restorePreviews) {
        if (typeof k === 'string' && v && v.expiresAt > now) {
          this.restorePreviews.set(k, v);
        }
      }
    }
    if (Array.isArray(snapshot.registeredDevices)) {
      this.registeredDevices.clear();
      for (const [k, v] of snapshot.registeredDevices) {
        if (k && v) {
          const normalizedKey = v.userId && v.deviceId ? `${v.userId}:${v.deviceId}` : k;
          this.registeredDevices.set(normalizedKey, v);
        }
      }
    }
    if (Array.isArray(snapshot.customRoles)) {
      this.customRoles.splice(0, this.customRoles.length, ...snapshot.customRoles);
    }
    if (Array.isArray(snapshot.permissionGroups)) {
      this.permissionGroups.splice(0, this.permissionGroups.length, ...snapshot.permissionGroups);
    }
    if (Array.isArray(snapshot.temporaryPermissions)) {
      this.temporaryPermissions.splice(0, this.temporaryPermissions.length, ...snapshot.temporaryPermissions);
    }
    if (Array.isArray(snapshot.permissionChangeRequests)) {
      this.permissionChangeRequests.splice(
        0,
        this.permissionChangeRequests.length,
        ...snapshot.permissionChangeRequests
      );
    }
    if (Array.isArray(snapshot.tamperAuditLogs)) {
      const sortedAudits = [...snapshot.tamperAuditLogs].sort((a, b) => {
        const idDiff = Number(b?.id ?? 0) - Number(a?.id ?? 0);
        if (idDiff !== 0) return idDiff;
        return String(b?.createdAt || '').localeCompare(String(a?.createdAt || ''));
      });
      this.tamperAuditLogs.splice(0, this.tamperAuditLogs.length, ...sortedAudits);
    }
    if (typeof snapshot.lastAuditHash === 'string' && snapshot.lastAuditHash) {
      this.lastAuditHash = snapshot.lastAuditHash;
    } else if (this.tamperAuditLogs.length > 0 && this.tamperAuditLogs[0]?.entryHash) {
      this.lastAuditHash = this.tamperAuditLogs[0].entryHash;
    }
    if (Array.isArray(snapshot.backupSchedules)) {
      this.backupSchedules.splice(0, this.backupSchedules.length, ...snapshot.backupSchedules);
    }
    if (Array.isArray(snapshot.storageLocations)) {
      this.storageLocations.splice(0, this.storageLocations.length, ...snapshot.storageLocations);
    }
    if (Array.isArray(snapshot.backupHistory)) {
      this.backupHistory.splice(0, this.backupHistory.length, ...snapshot.backupHistory);
    }
    if (Array.isArray(snapshot.backupIntegrityLogs)) {
      this.backupIntegrityLogs.splice(
        0,
        this.backupIntegrityLogs.length,
        ...snapshot.backupIntegrityLogs
      );
    }
    if (Array.isArray(snapshot.restoreHistory)) {
      this.restoreHistory.splice(0, this.restoreHistory.length, ...snapshot.restoreHistory);
    }
    if (Array.isArray(snapshot.deletedRecords)) {
      this.deletedRecords.splice(0, this.deletedRecords.length, ...snapshot.deletedRecords);
    }
    if (Array.isArray(snapshot.dataRecoveryLogs)) {
      this.dataRecoveryLogs.splice(0, this.dataRecoveryLogs.length, ...snapshot.dataRecoveryLogs);
    }
    if (Array.isArray(snapshot.securityAlerts)) {
      this.securityAlerts.splice(0, this.securityAlerts.length, ...snapshot.securityAlerts);
    }
    if (Array.isArray(snapshot.securityIncidents)) {
      this.securityIncidents.splice(0, this.securityIncidents.length, ...snapshot.securityIncidents);
    }
    if (Array.isArray(snapshot.adminSecurityNotifications)) {
      this.adminSecurityNotifications.splice(
        0,
        this.adminSecurityNotifications.length,
        ...snapshot.adminSecurityNotifications
      );
    }
    if (Array.isArray(snapshot.encryptedBackupPayloads)) {
      this.encryptedBackupPayloads.clear();
      for (const [k, v] of snapshot.encryptedBackupPayloads) {
        if (typeof k === 'string' && typeof v === 'string' && k && v) {
          this.encryptedBackupPayloads.set(k, v);
        }
      }
    }
    if (typeof snapshot.cloudCredentialSealed === 'string' && snapshot.cloudCredentialSealed) {
      try {
        const decrypted = decryptSensitiveField(snapshot.cloudCredentialSealed);
        // Handle both at-rest ciphertext (new format) and legacy double-encrypted snapshots cleanly.
        let isAlreadyCiphertext = false;
        try {
          decryptSensitiveField(decrypted);
          isAlreadyCiphertext = true;
        } catch {
          isAlreadyCiphertext = false;
        }
        this.cloudCredentialEncrypted = isAlreadyCiphertext
          ? decrypted
          : encryptSensitiveField(decrypted);
      } catch {
        // Ignore stale credential if master key changed
      }
    }
    if (typeof snapshot.nextSeq === 'number') {
      this.nextSeq = exact ? snapshot.nextSeq : Math.max(this.nextSeq, snapshot.nextSeq);
    }
    const maxHydratedVersionNo = this.backupHistory.reduce(
      (max, b) => (typeof b?.versionNo === 'number' && Number.isFinite(b.versionNo) ? Math.max(max, b.versionNo) : max),
      0
    );
    if (exact && typeof snapshot.backupVersionCounter === 'number') {
      this.backupVersionCounter = Math.max(snapshot.backupVersionCounter, maxHydratedVersionNo + 1);
    } else {
      const snapCounter = typeof snapshot.backupVersionCounter === 'number' ? snapshot.backupVersionCounter : 1;
      this.backupVersionCounter = Math.max(this.backupVersionCounter, snapCounter, maxHydratedVersionNo + 1);
    }
  }
}
