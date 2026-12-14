import fs from 'node:fs';
import path from 'node:path';
import {
  AuditLogRecord,
  AuthChallenge,
  CaptchaChallenge,
  DepartmentRecord,
  ManagerServiceAssignment,
  ModuleKey,
  OtpChallenge,
  PermissionHistoryRecord,
  PermissionType,
  Phase02NotificationRecord,
  RegistrationRequest,
  RoleName,
  SecurityLogRecord,
  ServerSession,
  ServerUser,
  ServiceApprovalLog,
  StaffServicePermission,
  StaffServiceRequest,
} from './types.js';
import { encryptSensitiveField } from './crypto.js';
import { UserIdSequenceService } from './sequenceService.js';
import {
  logSafeFirestoreSyncError,
  syncNotificationToFirebase,
  syncSecurityLogToFirebase,
} from './firebaseAdminDb.js';

import {
  isSeededDefaultPasswordHash,
  SEEDED_HASHES,
  SINGLE_DESIGNATED_ADMIN_UID,
  SINGLE_DESIGNATED_MANAGER_UID,
} from './seededAuthConstants.js';

export { isSeededDefaultPasswordHash, SEEDED_HASHES };

export const MAX_REMEMBER_ME_MS = 4 * 60 * 60 * 1000; // Exactly 240 minutes (4 hours)
export const FAILED_ATTEMPT_DECAY_WINDOW_MS = 15 * 60 * 1000; // 15 minutes inactivity resets partial failed attempts

export function parseFlexibleEpochMs(value: unknown): number | null {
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

export const ALL_MODULES: ModuleKey[] = [
  'dashboard',
  'customers',
  'services',
  'applications',
  'appointments',
  'transactions',
  'receipts',
  'invoices',
  'expenses',
  'daily_cash',
  'finance_engine',
  'employees',
  'products',
  'inventory',
  'documents',
  'notifications',
  'reports',
  'users',
  'roles',
  'permissions',
  'approvals',
  'approval_history',
  'security_logs',
  'settings',
  'settings_proposal',
  'service_rate_proposals',
  'csc_portal',
];

export const ALL_PERMISSION_TYPES: PermissionType[] = [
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
];

/**
 * Core ERP Three-Role Matrix (ADMIN, MANAGER, STAFF) + Legacy Read-Only/Isolated Fallback Guards.
 * Non-core roles never inherit STAFF write permissions.
 */
export const ROLE_PERMISSION_MATRIX: Record<RoleName, Record<ModuleKey, PermissionType[]>> = {
  ADMIN: {
    dashboard: ['VIEW', 'EXPORT', 'PRINT'],
    customers: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    services: ['VIEW', 'ADD', 'EDIT', 'ASSIGN', 'EXECUTE'],
    applications: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE'],
    appointments: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE'],
    transactions: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    receipts: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    invoices: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    expenses: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT'],
    daily_cash: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT'],
    finance_engine: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    employees: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    products: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    inventory: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    documents: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT'],
    notifications: ['VIEW', 'ADD', 'EDIT'],
    reports: ['VIEW', 'PRINT', 'EXPORT'],
    users: ['VIEW', 'ADD', 'EDIT'],
    roles: ['VIEW'],
    permissions: ['VIEW'],
    approvals: ['VIEW', 'APPROVE', 'REJECT'],
    approval_history: ['VIEW', 'EXPORT'],
    security_logs: ['VIEW', 'EXPORT'],
    settings: ['VIEW', 'EDIT'],
    settings_proposal: ['VIEW', 'ADD', 'APPROVE', 'REJECT'],
    service_rate_proposals: ['VIEW', 'ADD', 'APPROVE', 'REJECT'],
    csc_portal: ['VIEW'],
  },
  MANAGER: {
    dashboard: ['VIEW', 'PRINT'],
    customers: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT'],
    services: ['VIEW', 'ASSIGN', 'EXECUTE'],
    applications: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE'],
    appointments: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXPORT', 'APPROVE', 'REJECT', 'ASSIGN', 'EXECUTE'],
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
    notifications: ['VIEW', 'ADD'],
    reports: ['VIEW', 'PRINT', 'EXPORT'],
    users: ['VIEW', 'ADD', 'EDIT'], // Staff-only in assigned department (enforced in controller)
    roles: ['VIEW'],
    permissions: ['VIEW', 'ASSIGN'], // Can submit Staff service requests, never self-approve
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
    appointments: ['VIEW', 'ADD', 'EDIT', 'PRINT', 'EXECUTE'],
    transactions: [],
    receipts: ['VIEW', 'ADD', 'PRINT'],
    invoices: ['VIEW', 'PRINT'],
    expenses: [],
    daily_cash: ['VIEW', 'ADD'],
    finance_engine: [],
    employees: [],
    products: ['VIEW'],
    inventory: ['VIEW'],
    documents: ['VIEW', 'ADD'],
    notifications: ['VIEW', 'ADD'],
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
  // Legacy compatibility matrices: strictly isolated / read-only, never mapped to STAFF writes
  EMPLOYEE: {
    dashboard: ['VIEW'],
    customers: ['VIEW'],
    services: ['VIEW'],
    applications: ['VIEW', 'EXECUTE'],
    appointments: ['VIEW'],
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
    appointments: ['VIEW'],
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
    appointments: [],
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

export const REPORT_PERMISSION_KEYS = [
  'report.view',
  'report.create',
  'report.update',
  'report.delete',
  'report.export.pdf',
  'report.export.excel',
  'report.print',
  'report.schedule',
  'report.archive.view',
  'report.audit.view',
] as const;

export type ReportGranularPermissionKey = (typeof REPORT_PERMISSION_KEYS)[number];

export const CSC_OPERATOR_PERMISSION_KEYS = [
  'csc.customerReg',
  'csc.orderCreate',
  'csc.appEntry',
  'csc.docUpload',
  'csc.paymentEntry',
  'csc.receiptPrint',
  'csc.statusUpdate',
  'csc.pvcOrderEntry',
  'csc.customerSearch',
  'csc.reportView',
  'csc.rateEdit',
] as const;

export type CscOperatorPermissionKey = (typeof CSC_OPERATOR_PERMISSION_KEYS)[number];

export const DEFAULT_CSC_PERMISSION_MATRIX: Record<
  RoleName,
  Record<CscOperatorPermissionKey, boolean>
> = {
  ADMIN: {
    'csc.customerReg': true,
    'csc.orderCreate': true,
    'csc.appEntry': true,
    'csc.docUpload': true,
    'csc.paymentEntry': true,
    'csc.receiptPrint': true,
    'csc.statusUpdate': true,
    'csc.pvcOrderEntry': true,
    'csc.customerSearch': true,
    'csc.reportView': true,
    'csc.rateEdit': false,
  },
  MANAGER: {
    'csc.customerReg': true,
    'csc.orderCreate': true,
    'csc.appEntry': true,
    'csc.docUpload': true,
    'csc.paymentEntry': true,
    'csc.receiptPrint': true,
    'csc.statusUpdate': true,
    'csc.pvcOrderEntry': true,
    'csc.customerSearch': true,
    'csc.reportView': false,
    'csc.rateEdit': false,
  },
  STAFF: {
    'csc.customerReg': true,
    'csc.orderCreate': true,
    'csc.appEntry': true,
    'csc.docUpload': true,
    'csc.paymentEntry': true,
    'csc.receiptPrint': true,
    'csc.statusUpdate': true,
    'csc.pvcOrderEntry': true,
    'csc.customerSearch': true,
    'csc.reportView': false,
    'csc.rateEdit': false,
  },
  EMPLOYEE: {
    'csc.customerReg': false,
    'csc.orderCreate': false,
    'csc.appEntry': false,
    'csc.docUpload': false,
    'csc.paymentEntry': false,
    'csc.receiptPrint': false,
    'csc.statusUpdate': false,
    'csc.pvcOrderEntry': false,
    'csc.customerSearch': false,
    'csc.reportView': false,
    'csc.rateEdit': false,
  },
  AUDITOR: {
    'csc.customerReg': false,
    'csc.orderCreate': false,
    'csc.appEntry': false,
    'csc.docUpload': false,
    'csc.paymentEntry': false,
    'csc.receiptPrint': false,
    'csc.statusUpdate': false,
    'csc.pvcOrderEntry': false,
    'csc.customerSearch': false,
    'csc.reportView': true,
    'csc.rateEdit': false,
  },
  CUSTOMER: {
    'csc.customerReg': false,
    'csc.orderCreate': false,
    'csc.appEntry': false,
    'csc.docUpload': false,
    'csc.paymentEntry': false,
    'csc.receiptPrint': false,
    'csc.statusUpdate': false,
    'csc.pvcOrderEntry': false,
    'csc.customerSearch': false,
    'csc.reportView': false,
    'csc.rateEdit': false,
  },
};

export const DEFAULT_REPORT_PERMISSION_MATRIX: Record<
  RoleName,
  Record<ReportGranularPermissionKey, boolean>
> = {
  ADMIN: {
    'report.view': true,
    'report.create': true,
    'report.update': true,
    'report.delete': false,
    'report.export.pdf': true,
    'report.export.excel': true,
    'report.print': true,
    'report.schedule': false,
    'report.archive.view': true,
    'report.audit.view': false,
  },
  MANAGER: {
    'report.view': true,
    'report.create': true,
    'report.update': true,
    'report.delete': false,
    'report.export.pdf': true,
    'report.export.excel': true,
    'report.print': true,
    'report.schedule': false,
    'report.archive.view': true,
    'report.audit.view': false,
  },
  STAFF: {
    'report.view': false,
    'report.create': false,
    'report.update': false,
    'report.delete': false,
    'report.export.pdf': false,
    'report.export.excel': false,
    'report.print': false,
    'report.schedule': false,
    'report.archive.view': false,
    'report.audit.view': false,
  },
  EMPLOYEE: {
    'report.view': false,
    'report.create': false,
    'report.update': false,
    'report.delete': false,
    'report.export.pdf': false,
    'report.export.excel': false,
    'report.print': false,
    'report.schedule': false,
    'report.archive.view': false,
    'report.audit.view': false,
  },
  AUDITOR: {
    'report.view': true,
    'report.create': false,
    'report.update': false,
    'report.delete': false,
    'report.export.pdf': true,
    'report.export.excel': true,
    'report.print': true,
    'report.schedule': false,
    'report.archive.view': true,
    'report.audit.view': true,
  },
  CUSTOMER: {
    'report.view': false,
    'report.create': false,
    'report.update': false,
    'report.delete': false,
    'report.export.pdf': false,
    'report.export.excel': false,
    'report.print': false,
    'report.schedule': false,
    'report.archive.view': false,
    'report.audit.view': false,
  },
};

export interface SecurityStoreOptions {
  sessionTtlMs?: number;
  rememberMeTtlMs?: number;
  otpTtlMs?: number;
  otpResendCooldownMs?: number;
  maxFailedAttempts?: number;
  lockDurationMs?: number;
  persistencePath?: string;
}

export class SecurityStore {
  public readonly sequenceService = new UserIdSequenceService({
    companyPrefix: 'MC',
    serialPadding: 4,
  });

  public readonly users: ServerUser[] = [];
  public readonly sessions = new Map<string, ServerSession>(); // keyed by tokenHash
  public readonly revokedTokenHashes = new Set<string>();
  public readonly otpChallenges = new Map<string, OtpChallenge>();
  public readonly captchaChallenges = new Map<string, CaptchaChallenge>();
  public readonly usedCaptchaNonces = new Set<string>();
  public readonly authChallenges = new Map<string, AuthChallenge>();
  public readonly otpStep1Cooldowns = new Map<string, number>();
  public readonly registrationRequests: RegistrationRequest[] = [];
  public readonly securityLogs: SecurityLogRecord[] = [];
  public readonly auditLogs: AuditLogRecord[] = [];
  public readonly permissionHistory: PermissionHistoryRecord[] = [];
  public readonly rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

  // Phase 02 Final Master: Departments & 3-Tier Service RBAC
  public readonly departments: DepartmentRecord[] = [];
  public readonly managerServiceAssignments: ManagerServiceAssignment[] = [];
  public readonly staffServiceRequests: StaffServiceRequest[] = [];
  public readonly staffServicePermissions: StaffServicePermission[] = [];
  public readonly serviceApprovalLogs: ServiceApprovalLog[] = [];
  public readonly phase02Notifications: Phase02NotificationRecord[] = [];

  public readonly sessionTtlMs: number;
  public readonly rememberMeTtlMs: number;
  public readonly otpTtlMs: number;
  public readonly otpResendCooldownMs: number;
  public readonly maxFailedAttempts: number;
  public readonly lockDurationMs: number;
  private persistencePath?: string;

  private nextUserNumericId = 1;
  private nextRequestNumericId = 1;
  private nextLogId = 1;
  private nextSvcSeq = 1;

  constructor(options: SecurityStoreOptions = {}) {
    this.sessionTtlMs = options.sessionTtlMs ?? 60 * 60 * 1000; // 60 minutes standard/idle window
    // Remember Me is strictly capped at 240 minutes (4 hours) max server-side
    this.rememberMeTtlMs = Math.min(
      options.rememberMeTtlMs ?? MAX_REMEMBER_ME_MS,
      MAX_REMEMBER_ME_MS
    );
    this.otpTtlMs = options.otpTtlMs ?? 5 * 60 * 1000; // 5 minutes
    this.otpResendCooldownMs = options.otpResendCooldownMs ?? 30 * 1000; // 30s
    this.maxFailedAttempts = options.maxFailedAttempts ?? 5;
    this.lockDurationMs = options.lockDurationMs ?? 3 * 60 * 1000; // 3 minutes lockout
    this.persistencePath = options.persistencePath ?? process.env.MUN_SECURITY_PERSISTENCE_PATH;

    if (this.persistencePath && fs.existsSync(this.persistencePath)) {
      try {
        const raw = fs.readFileSync(this.persistencePath, 'utf8');
        const parsed = JSON.parse(raw);
        this.hydrateAuthSnapshot(parsed);
      } catch {
        // ignore load error
      }
    } else {
      this.seedInitialData();
      this.ensureCoreUsersIntegrity();
    }
  }

  public saveSnapshot(): void {
    const p = this.persistencePath || process.env.MUN_SECURITY_PERSISTENCE_PATH;
    if (!p) return;
    try {
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(p, JSON.stringify(this.exportAuthSnapshot(), null, 2), 'utf8');
    } catch {
      // ignore write error
    }
  }

  private resolveSeedAadhaar(envVarName: string, unsetSentinel: string): {
    aadhaarEncrypted: string;
    aadhaarLast4?: string;
    aadhaarConsentAt?: string;
  } {
    const raw = typeof process !== 'undefined' ? String(process.env?.[envVarName] || '') : '';
    const digits = raw.replace(/\D/g, '');
    if (/^\d{12}$/.test(digits)) {
      return {
        aadhaarEncrypted: encryptSensitiveField(digits),
        aadhaarLast4: digits.slice(-4),
        aadhaarConsentAt: '2026-01-01T09:00:00.000Z',
      };
    }
    return {
      aadhaarEncrypted: encryptSensitiveField(unsetSentinel),
    };
  }

  public isProtectedCoreUser(user: Pick<ServerUser, 'userId' | 'isMasterAdmin'>): boolean {
    const upper = String(user.userId || '').trim().toUpperCase();
    return Boolean(
      user.isMasterAdmin ||
        upper === 'MC2627110001' ||
        upper === 'MC262711001' ||
        upper === 'MC2627110002' ||
        upper === 'MC-AD-202613-0001'
    );
  }

  public ensureCoreUsersIntegrity(): void {
    const now = new Date().toISOString();
    const adminAadhaar = this.resolveSeedAadhaar('SEED_ADMIN_AADHAAR', 'VAULT_UNSET_ADMIN');
    const managerAadhaar = this.resolveSeedAadhaar('SEED_MANAGER_AADHAAR', 'VAULT_UNSET_MANAGER');

    const adminUser = this.findUserByUserId('MC2627110001');
    if (adminUser) {
      adminUser.userId = 'MC2627110001';
      adminUser.firebaseUid = SINGLE_DESIGNATED_ADMIN_UID;
      adminUser.isMasterAdmin = true;
      adminUser.fullName = 'SARMINA KHATUN';
      adminUser.role = 'ADMIN';
      adminUser.mobile = '+919735407045';
      adminUser.email = 'SARMINAKHATUN482@GMAIL.COM';
      adminUser.address = 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406';
      adminUser.status = 'ACTIVE';
      if (!adminUser.aadhaarEncrypted || adminUser.aadhaarEncrypted.split(':').length !== 3) {
        adminUser.aadhaarEncrypted = adminAadhaar.aadhaarEncrypted;
      }
      if (adminAadhaar.aadhaarLast4) {
        adminUser.aadhaarEncrypted = adminAadhaar.aadhaarEncrypted;
        adminUser.aadhaarLast4 = adminAadhaar.aadhaarLast4;
        adminUser.aadhaarConsentAt = adminAadhaar.aadhaarConsentAt;
      }
    } else {
      this.users.unshift({
        id: this.nextUserNumericId++,
        userId: 'MC2627110001',
        firebaseUid: SINGLE_DESIGNATED_ADMIN_UID,
        isMasterAdmin: true,
        fullName: 'SARMINA KHATUN',
        role: 'ADMIN',
        mobile: '+919735407045',
        email: 'SARMINAKHATUN482@GMAIL.COM',
        address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406',
        designation: 'Managing Director & System Owner',
        departmentCode: 'DEPT-ADMIN',
        joiningDate: '2026-01-01',
        emergencyContact: '+919830000099',
        ...adminAadhaar,
        passwordHash: SEEDED_HASHES.admin,
        passwordAlgo: 'bcrypt-12',
        mustChangePassword: true,
        passwordMigrationRequired: true,
        branch: 'Main Service Center',
        status: 'ACTIVE',
        mobileVerified: true,
        emailVerified: true,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdBy: null,
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: now,
        passwordChangedAt: '2026-01-01T09:00:00.000Z',
        customPermissions: {},
      });
    }

    const managerUser = this.findUserByUserId('MC2627110002');
    if (managerUser) {
      managerUser.userId = 'MC2627110002';
      managerUser.firebaseUid = SINGLE_DESIGNATED_MANAGER_UID;
      managerUser.isMasterAdmin = false;
      managerUser.fullName = 'MAMUN REJA';
      managerUser.role = 'MANAGER';
      managerUser.mobile = '+918101352105';
      managerUser.email = 'mamunreja482@GMAIL.COM';
      managerUser.address = 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406';
      if (managerUser.status === 'DEACTIVATED' || managerUser.status === 'REJECTED') {
        managerUser.status = 'ACTIVE';
      }
      if (managerAadhaar.aadhaarLast4) {
        managerUser.aadhaarEncrypted = managerAadhaar.aadhaarEncrypted;
        managerUser.aadhaarLast4 = managerAadhaar.aadhaarLast4;
        managerUser.aadhaarConsentAt = managerAadhaar.aadhaarConsentAt;
      } else if (!managerUser.aadhaarEncrypted) {
        managerUser.aadhaarEncrypted = managerAadhaar.aadhaarEncrypted;
      }
    } else {
      this.users.push({
        id: this.nextUserNumericId++,
        userId: 'MC2627110002',
        firebaseUid: SINGLE_DESIGNATED_MANAGER_UID,
        isMasterAdmin: false,
        fullName: 'MAMUN REJA',
        role: 'MANAGER',
        mobile: '+918101352105',
        email: 'mamunreja482@GMAIL.COM',
        address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406',
        designation: 'Center Operations Manager',
        departmentCode: 'DEPT-CSC',
        joiningDate: '2026-02-10',
        emergencyContact: '+919830000092',
        ...managerAadhaar,
        passwordHash: SEEDED_HASHES.manager,
        passwordAlgo: 'bcrypt-12',
        branch: 'Main Service Center',
        status: 'ACTIVE',
        mobileVerified: true,
        emailVerified: true,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdBy: 'MC2627110001',
        createdAt: '2026-02-10T10:30:00.000Z',
        updatedAt: now,
        passwordChangedAt: '2026-02-10T10:30:00.000Z',
        customPermissions: {},
      });
    }

    this.sequenceService.seedExisting('MC2627110001', 'ADMIN', 2026, 1, 11);
    this.sequenceService.seedExisting('MC2627110002', 'MANAGER', 2026, 2, 11);
  }

  private seedInitialData(): void {
    const now = new Date().toISOString();

    this.departments.push(
      {
        id: 1,
        code: 'DEPT-ADMIN',
        name: 'Executive Administration',
        description: 'Master Admin, Security Governance & System Configuration',
        headUserId: 'MC2627110001',
        status: 'ACTIVE',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: now,
      },
      {
        id: 2,
        code: 'DEPT-CSC',
        name: 'CSC & Citizen Services',
        description: 'Digital Service Center services, e-KYC, Certificates & PVC Printing',
        headUserId: 'MC2627110002',
        status: 'ACTIVE',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: now,
      },
      {
        id: 3,
        code: 'DEPT-FIN',
        name: 'Finance & CSP Banking',
        description: 'GL Accounting, GST Compliance, Daily Cash & PNB CSP Operations',
        headUserId: 'MC2627110001',
        status: 'ACTIVE',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: now,
      },
      {
        id: 4,
        code: 'DEPT-LEGAL',
        name: 'Grievance, RTI & Legal',
        description: 'CPGRAMS, RTI Appeals, Tax Filings & Regulatory Notices',
        headUserId: 'MC2627110002',
        status: 'ACTIVE',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: now,
      },
      {
        id: 5,
        code: 'DEPT-OPS',
        name: 'Front-Desk Operations',
        description: 'Intake Counter, Document Verification & Customer Delivery',
        headUserId: 'MC2627110002',
        status: 'ACTIVE',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: now,
      }
    );

    const adminAadhaar = this.resolveSeedAadhaar('SEED_ADMIN_AADHAAR', 'VAULT_UNSET_ADMIN');
    const managerAadhaar = this.resolveSeedAadhaar('SEED_MANAGER_AADHAAR', 'VAULT_UNSET_MANAGER');

    const adminUser: ServerUser = {
      id: this.nextUserNumericId++,
      userId: 'MC2627110001',
      firebaseUid: SINGLE_DESIGNATED_ADMIN_UID,
      isMasterAdmin: true,
      fullName: 'SARMINA KHATUN',
      role: 'ADMIN',
      mobile: '+919735407045',
      email: 'SARMINAKHATUN482@GMAIL.COM',
      address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406',
      designation: 'Managing Director & System Owner',
      departmentCode: 'DEPT-ADMIN',
      joiningDate: '2026-01-01',
      emergencyContact: '+919830000099',
      ...adminAadhaar,
      passwordHash: SEEDED_HASHES.admin,
      passwordAlgo: 'bcrypt-12',
      mustChangePassword: true,
      passwordMigrationRequired: true,
      branch: 'Main Service Center',
      status: 'ACTIVE',
      mobileVerified: true,
      emailVerified: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      createdBy: null,
      createdAt: '2026-01-01T09:00:00.000Z',
      updatedAt: now,
      passwordChangedAt: '2026-01-01T09:00:00.000Z',
      customPermissions: {},
    };

    const managerUser: ServerUser = {
      id: this.nextUserNumericId++,
      userId: 'MC2627110002',
      firebaseUid: SINGLE_DESIGNATED_MANAGER_UID,
      isMasterAdmin: false,
      fullName: 'MAMUN REJA',
      role: 'MANAGER',
      mobile: '+918101352105',
      email: 'mamunreja482@GMAIL.COM',
      address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, State West Bengal, Pin Code 742406',
      designation: 'Center Operations Manager',
      departmentCode: 'DEPT-CSC',
      joiningDate: '2026-02-10',
      emergencyContact: '+919830000092',
      ...managerAadhaar,
      passwordHash: SEEDED_HASHES.manager,
      passwordAlgo: 'bcrypt-12',
      branch: 'Main Service Center',
      status: 'ACTIVE',
      mobileVerified: true,
      emailVerified: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      createdBy: 'MC2627110001',
      createdAt: '2026-02-10T10:30:00.000Z',
      updatedAt: now,
      passwordChangedAt: '2026-02-10T10:30:00.000Z',
      customPermissions: {},
    };

    this.users.push(adminUser, managerUser);

    this.sequenceService.seedExisting('MC2627110001', 'ADMIN', 2026, 1, 11);
    this.sequenceService.seedExisting('MC2627110002', 'MANAGER', 2026, 2, 11);

    this.addSecurityLog(
      {
        actorUserId: 'MC2627110001',
        eventType: 'LOGIN_SUCCESS',
        result: 'SUCCESS',
        ipAddress: '127.0.0.1',
        deviceInfo: 'System Initialization',
        summary: 'Initial Master Admin identity MC2627110001 provisioned.',
      },
      { skipFirebaseSync: true }
    );
  }

  private externalPermissionResolver?: (userId: string, customRoleCode?: string) => Record<string, boolean>;

  public setExternalPermissionResolver(
    resolver: (userId: string, customRoleCode?: string) => Record<string, boolean>
  ): void {
    this.externalPermissionResolver = resolver;
  }

  public findUserByUserId(userId: string): ServerUser | undefined {
    const raw = userId.trim().toUpperCase();
    const normalized = raw === 'MC262711001' ? 'MC2627110001' : raw;
    return this.users.find((u) => u.userId.toUpperCase() === normalized);
  }

  public findUserByIdentifier(identifier: string): ServerUser | undefined {
    const clean = identifier.trim();
    if (!clean) return undefined;
    const cleanDigits = clean.replace(/\D/g, '');
    return (
      this.findUserByUserId(clean) ||
      this.users.find((u) => u.email && u.email.toLowerCase() === clean.toLowerCase()) ||
      this.users.find((u) => {
        if (!u.mobile || cleanDigits.length < 10) return false;
        const uDigits = u.mobile.replace(/\D/g, '');
        if (uDigits.length < 10) return false;
        return uDigits.slice(-10) === cleanDigits.slice(-10);
      })
    );
  }

  public findUserByNumericId(id: number): ServerUser | undefined {
    return this.users.find((u) => u.id === id);
  }

  public isMasterAdminUser(user: ServerUser): boolean {
    if (!user || user.role !== 'ADMIN') return false;
    if (
      user.userId === 'MC2627110002' ||
      user.firebaseUid === 'fVhllWK74PaSS8Hr6ZzSltsx0Az2'
    ) {
      return false;
    }
    return Boolean(
      user.isMasterAdmin === true ||
        user.userId === 'MC2627110001' ||
        user.userId === 'MC262711001' ||
        user.userId === 'MC-AD-202613-0001' ||
        user.firebaseUid === 'Tdzhlv7hycUNYItrcI9G0nAWf112'
    );
  }

  public getEffectivePermissions(user: ServerUser): Record<string, boolean> {
    const isMaster = this.isMasterAdminUser(user);
    const hasKnownRole = Object.prototype.hasOwnProperty.call(ROLE_PERMISSION_MATRIX, user.role);
    const roleMatrix = hasKnownRole ? ROLE_PERMISSION_MATRIX[user.role] : undefined;
    const effective: Record<string, boolean> = {};

    for (const mod of ALL_MODULES) {
      const allowed = roleMatrix?.[mod] ?? [];
      for (const perm of ALL_PERMISSION_TYPES) {
        const key = `${mod}.${perm}`;
        if (isMaster) {
          effective[key] = true;
        } else if (hasKnownRole && Object.prototype.hasOwnProperty.call(user.customPermissions, key)) {
          effective[key] = Boolean(user.customPermissions[key]);
        } else {
          effective[key] = allowed.includes(perm);
        }
      }
    }

    const reportDefaults = hasKnownRole ? DEFAULT_REPORT_PERMISSION_MATRIX[user.role] : undefined;
    for (const rKey of REPORT_PERMISSION_KEYS) {
      if (isMaster) {
        effective[rKey] = true;
      } else if (hasKnownRole && Object.prototype.hasOwnProperty.call(user.customPermissions, rKey)) {
        effective[rKey] = Boolean(user.customPermissions[rKey]);
      } else {
        effective[rKey] = Boolean(reportDefaults?.[rKey]);
      }
    }

    const cscDefaults = hasKnownRole ? DEFAULT_CSC_PERMISSION_MATRIX[user.role] : undefined;
    for (const cKey of CSC_OPERATOR_PERMISSION_KEYS) {
      if (isMaster) {
        effective[cKey] = true;
      } else if (hasKnownRole && Object.prototype.hasOwnProperty.call(user.customPermissions, cKey)) {
        effective[cKey] = Boolean(user.customPermissions[cKey]);
      } else {
        effective[cKey] = Boolean(cscDefaults?.[cKey]);
      }
    }

    // Merge Phase 08 Custom Role & Active Temporary Permissions
    if (!isMaster && this.externalPermissionResolver) {
      const extra = this.externalPermissionResolver(user.userId, user.customRoleCode);
      for (const [k, v] of Object.entries(extra)) {
        if (v) effective[k] = true;
      }
    }

    return effective;
  }

  public hasPermission(
    user: ServerUser,
    moduleKey: ModuleKey,
    permission: PermissionType
  ): boolean {
    if (user.status !== 'ACTIVE') return false;
    if (this.isMasterAdminUser(user)) {
      return true;
    }
    const effective = this.getEffectivePermissions(user);
    return Boolean(effective[`${moduleKey}.${permission}`]);
  }

  public hasReportPermission(
    user: ServerUser,
    permissionKey: ReportGranularPermissionKey
  ): boolean {
    if (user.status !== 'ACTIVE') return false;
    if (this.isMasterAdminUser(user)) {
      return true;
    }
    const effective = this.getEffectivePermissions(user);
    return Boolean(effective[permissionKey]);
  }

  // ============================================================================
  // PHASE 02 FINAL MASTER: ADMIN -> MANAGER -> STAFF SERVICE WORKFLOW
  // ============================================================================
  public expireStaleServicePermissions(nowDate = new Date()): void {
    const today = nowDate.toISOString().slice(0, 10);
    for (const msa of this.managerServiceAssignments) {
      if (msa.status === 'ACTIVE' && msa.expiryDate && msa.expiryDate < today) {
        const prev = msa.status;
        msa.status = 'EXPIRED';
        msa.updatedAt = nowDate.toISOString();
        this.recordServiceApprovalLog({
          actorUserId: 'SYSTEM',
          actorRole: 'SYSTEM',
          action: 'MANAGER_ASSIGNMENT_EXPIRED',
          targetType: 'MANAGER_ASSIGNMENT',
          targetCode: msa.assignmentCode,
          managerUserId: msa.managerUserId,
          serviceId: msa.serviceId,
          previousStatus: prev,
          newStatus: 'EXPIRED',
          details: `Manager service assignment ${msa.assignmentCode} expired on ${msa.expiryDate}.`,
        });
        this.cascadeManagerAssignmentChange(msa, 'EXPIRED', 'SYSTEM');
      }
    }

    for (const ssp of this.staffServicePermissions) {
      if ((ssp.status === 'ACTIVE' || ssp.status === 'APPROVED') && ssp.expiryDate && ssp.expiryDate < today) {
        const prev = ssp.status;
        ssp.status = 'EXPIRED';
        ssp.updatedAt = nowDate.toISOString();
        this.recordServiceApprovalLog({
          actorUserId: 'SYSTEM',
          actorRole: 'SYSTEM',
          action: 'STAFF_PERMISSION_EXPIRED',
          targetType: 'STAFF_PERMISSION',
          targetCode: ssp.permissionCode,
          staffUserId: ssp.staffUserId,
          managerUserId: ssp.managerUserId,
          serviceId: ssp.serviceId,
          previousStatus: prev,
          newStatus: 'EXPIRED',
          details: `Staff service permission ${ssp.permissionCode} expired on ${ssp.expiryDate}.`,
        });
      }
    }
  }

  private cascadeManagerAssignmentChange(
    msa: ManagerServiceAssignment,
    targetStatus: 'SUSPENDED' | 'REVOKED' | 'EXPIRED',
    actorUserId: string
  ): number {
    let cascadedCount = 0;
    const nowIso = new Date().toISOString();
    for (const ssp of this.staffServicePermissions) {
      if (
        ssp.managerAssignmentCode === msa.assignmentCode &&
        (ssp.status === 'ACTIVE' || ssp.status === 'APPROVED')
      ) {
        const prev = ssp.status;
        ssp.status = targetStatus;
        ssp.updatedAt = nowIso;
        cascadedCount += 1;
        this.recordServiceApprovalLog({
          actorUserId,
          actorRole: actorUserId === 'SYSTEM' ? 'SYSTEM' : 'ADMIN',
          action: `CASCADE_STAFF_PERMISSION_${targetStatus}`,
          targetType: 'STAFF_PERMISSION',
          targetCode: ssp.permissionCode,
          staffUserId: ssp.staffUserId,
          managerUserId: ssp.managerUserId,
          serviceId: ssp.serviceId,
          previousStatus: prev,
          newStatus: targetStatus,
          details: `Cascaded ${targetStatus} to ${ssp.staffUserId} because Manager assignment ${msa.assignmentCode} changed to ${targetStatus}.`,
        });
        this.addPhase02Notification({
          triggerType: 'SERVICE_PERMISSION_REVOKED',
          recipientUserId: ssp.staffUserId,
          title: `Service Access ${targetStatus}: ${ssp.serviceName}`,
          message: `Access to ${ssp.serviceId} was automatically ${targetStatus.toLowerCase()} following Manager assignment update.`,
          severity: 'WARNING',
        });
      }
    }
    return cascadedCount;
  }

  public assignServiceToManager(params: {
    actor: ServerUser;
    managerUserId: string;
    serviceId: string;
    serviceName: string;
    departmentCode: string;
    permissions: PermissionType[];
    effectiveDate?: string;
    expiryDate?: string | null;
    notes?: string;
  }): ManagerServiceAssignment {
    if (!this.isMasterAdminUser(params.actor)) {
      throw new Error('Only Master Admin can assign services to Managers.');
    }
    const mgr = this.findUserByUserId(params.managerUserId);
    if (!mgr || mgr.role !== 'MANAGER') {
      throw new Error('Target user must be a valid MANAGER.');
    }

    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const validPerms = params.permissions.filter((p) => ALL_PERMISSION_TYPES.includes(p));
    const perms: PermissionType[] = validPerms.length > 0 ? validPerms : ['VIEW', 'ASSIGN', 'EXECUTE'];

    const existing = this.managerServiceAssignments.find(
      (a) => a.managerUserId === mgr.userId && a.serviceId === params.serviceId
    );
    if (existing) {
      const prevStatus = existing.status;
      existing.serviceName = params.serviceName;
      existing.departmentCode = params.departmentCode;
      existing.permissions = perms;
      existing.effectiveDate = params.effectiveDate || today;
      existing.expiryDate = params.expiryDate ?? null;
      existing.notes = params.notes;
      existing.status = 'ACTIVE';
      existing.assignedByAdmin = params.actor.userId;
      existing.updatedAt = now;

      this.recordServiceApprovalLog({
        actorUserId: params.actor.userId,
        actorRole: 'ADMIN',
        action: 'UPDATE_MANAGER_SERVICE_ASSIGNMENT',
        targetType: 'MANAGER_ASSIGNMENT',
        targetCode: existing.assignmentCode,
        managerUserId: mgr.userId,
        serviceId: params.serviceId,
        previousStatus: prevStatus,
        newStatus: 'ACTIVE',
        details: `Admin re-assigned ${params.serviceId} (${perms.join(', ')}) to Manager ${mgr.userId}.`,
      });
      return existing;
    }

    const assignment: ManagerServiceAssignment = {
      id: this.nextSvcSeq,
      assignmentCode: `MSA-2026-${String(this.nextSvcSeq++).padStart(4, '0')}`,
      managerUserId: mgr.userId,
      serviceId: params.serviceId,
      serviceName: params.serviceName,
      departmentCode: params.departmentCode,
      permissions: perms,
      assignedByAdmin: params.actor.userId,
      assignedAt: now,
      effectiveDate: params.effectiveDate || today,
      expiryDate: params.expiryDate ?? null,
      notes: params.notes,
      status: 'ACTIVE',
      updatedAt: now,
    };

    this.managerServiceAssignments.unshift(assignment);
    this.recordServiceApprovalLog({
      actorUserId: params.actor.userId,
      actorRole: 'ADMIN',
      action: 'ASSIGN_SERVICE_TO_MANAGER',
      targetType: 'MANAGER_ASSIGNMENT',
      targetCode: assignment.assignmentCode,
      managerUserId: mgr.userId,
      serviceId: params.serviceId,
      previousStatus: null,
      newStatus: 'ACTIVE',
      details: `Assigned service ${params.serviceId} (${params.serviceName}) to Manager ${mgr.userId}.`,
    });
    this.addPhase02Notification({
      triggerType: 'SERVICE_ASSIGNED_TO_MANAGER',
      recipientUserId: mgr.userId,
      title: `Service Assigned: ${params.serviceName}`,
      message: `Admin assigned ${params.serviceId} (${params.departmentCode}) to your operational scope.`,
      severity: 'INFO',
    });
    return assignment;
  }

  public updateManagerServiceAssignmentStatus(params: {
    actor: ServerUser;
    assignmentCode: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
    reason?: string;
  }): { assignment: ManagerServiceAssignment; cascadedStaffCount: number } {
    if (!this.isMasterAdminUser(params.actor)) {
      throw new Error('Only Master Admin can modify Manager service assignments.');
    }
    const msa = this.managerServiceAssignments.find(
      (a) => a.assignmentCode === params.assignmentCode
    );
    if (!msa) {
      throw new Error('Manager service assignment not found.');
    }
    const prev = msa.status;
    msa.status = params.status;
    msa.updatedAt = new Date().toISOString();

    this.recordServiceApprovalLog({
      actorUserId: params.actor.userId,
      actorRole: 'ADMIN',
      action: `MANAGER_ASSIGNMENT_${params.status}`,
      targetType: 'MANAGER_ASSIGNMENT',
      targetCode: msa.assignmentCode,
      managerUserId: msa.managerUserId,
      serviceId: msa.serviceId,
      previousStatus: prev,
      newStatus: params.status,
      details: params.reason || `Manager assignment ${msa.assignmentCode} updated to ${params.status}.`,
    });

    let cascadedStaffCount = 0;
    if (params.status === 'SUSPENDED' || params.status === 'REVOKED') {
      cascadedStaffCount = this.cascadeManagerAssignmentChange(
        msa,
        params.status,
        params.actor.userId
      );
    }

    return { assignment: msa, cascadedStaffCount };
  }

  public submitStaffServiceRequest(params: {
    actor: ServerUser;
    staffUserId: string;
    serviceId: string;
    requestedPermissions: PermissionType[];
    reason?: string;
  }): StaffServiceRequest {
    if (params.actor.role !== 'MANAGER' || !this.hasPermission(params.actor, 'permissions', 'ASSIGN')) {
      throw new Error('Only an authorized Manager can submit Staff service permission requests.');
    }
    this.expireStaleServicePermissions();

    const staff = this.findUserByUserId(params.staffUserId);
    if (!staff || staff.role !== 'STAFF') {
      throw new Error('Target user must be an active STAFF account.');
    }

    const today = new Date().toISOString().slice(0, 10);
    const managerAssignment = this.managerServiceAssignments.find(
      (a) =>
        a.managerUserId === params.actor.userId &&
        a.serviceId === params.serviceId &&
        a.status === 'ACTIVE' &&
        a.effectiveDate <= today &&
        (!a.expiryDate || a.expiryDate >= today)
    );

    if (!managerAssignment) {
      throw new Error(
        `Manager ${params.actor.userId} is not actively assigned to service ${params.serviceId}. Managers can only request Staff permissions for services assigned to them by Admin.`
      );
    }

    const allowedSubset = params.requestedPermissions.filter(
      (p) => ALL_PERMISSION_TYPES.includes(p) && managerAssignment.permissions.includes(p)
    );
    const reqPerms: PermissionType[] =
      allowedSubset.length > 0 ? allowedSubset : ['VIEW', 'EXECUTE'];

    const now = new Date().toISOString();
    const request: StaffServiceRequest = {
      id: this.nextSvcSeq,
      requestCode: `SSR-2026-${String(this.nextSvcSeq++).padStart(4, '0')}`,
      managerUserId: params.actor.userId,
      staffUserId: staff.userId,
      managerAssignmentCode: managerAssignment.assignmentCode,
      serviceId: managerAssignment.serviceId,
      serviceName: managerAssignment.serviceName,
      departmentCode: managerAssignment.departmentCode,
      requestedPermissions: reqPerms,
      reason: params.reason || 'Operational counter staffing request',
      status: 'PENDING_ADMIN_APPROVAL',
      createdAt: now,
      updatedAt: now,
    };

    this.staffServiceRequests.unshift(request);
    this.recordServiceApprovalLog({
      actorUserId: params.actor.userId,
      actorRole: 'MANAGER',
      action: 'SUBMIT_STAFF_SERVICE_REQUEST',
      targetType: 'STAFF_REQUEST',
      targetCode: request.requestCode,
      staffUserId: staff.userId,
      managerUserId: params.actor.userId,
      serviceId: request.serviceId,
      previousStatus: null,
      newStatus: 'PENDING_ADMIN_APPROVAL',
      details: `Manager ${params.actor.userId} requested ${request.serviceId} (${reqPerms.join(', ')}) for Staff ${staff.userId}. Pending Admin Approval.`,
    });
    this.addPhase02Notification({
      triggerType: 'STAFF_SERVICE_REQUESTED',
      recipientUserId: 'MC2627110001',
      title: `Service Approval Required: ${request.requestCode}`,
      message: `Manager ${params.actor.userId} requested ${request.serviceName} access for ${staff.userId}.`,
      severity: 'INFO',
    });

    return request;
  }

  public decideStaffServiceRequest(params: {
    actor: ServerUser;
    requestCode: string;
    approve: boolean;
    notes?: string;
    expiryDate?: string | null;
  }): { request: StaffServiceRequest; permission?: StaffServicePermission } {
    if (!this.isMasterAdminUser(params.actor)) {
      throw new Error('Only Master Admin can approve or reject Staff service permission requests.');
    }
    const reqRecord = this.staffServiceRequests.find(
      (r) => r.requestCode === params.requestCode
    );
    if (!reqRecord) {
      throw new Error('Staff service request not found.');
    }
    if (reqRecord.status !== 'PENDING_ADMIN_APPROVAL') {
      throw new Error(`Request ${reqRecord.requestCode} is already ${reqRecord.status}.`);
    }
    if (reqRecord.managerUserId === params.actor.userId) {
      throw new Error('Self-approval is strictly prohibited.');
    }

    const now = new Date().toISOString();
    reqRecord.reviewedBy = params.actor.userId;
    reqRecord.reviewedAt = now;
    reqRecord.reviewNotes = params.notes || (params.approve ? 'Approved by Admin.' : 'Rejected by Admin.');
    reqRecord.updatedAt = now;

    if (!params.approve) {
      reqRecord.status = 'REJECTED';
      this.recordServiceApprovalLog({
        actorUserId: params.actor.userId,
        actorRole: 'ADMIN',
        action: 'REJECT_STAFF_SERVICE_REQUEST',
        targetType: 'STAFF_REQUEST',
        targetCode: reqRecord.requestCode,
        staffUserId: reqRecord.staffUserId,
        managerUserId: reqRecord.managerUserId,
        serviceId: reqRecord.serviceId,
        previousStatus: 'PENDING_ADMIN_APPROVAL',
        newStatus: 'REJECTED',
        details: reqRecord.reviewNotes,
      });
      this.addPhase02Notification({
        triggerType: 'STAFF_SERVICE_REJECTED',
        recipientUserId: reqRecord.managerUserId,
        title: `Service Request Rejected: ${reqRecord.requestCode}`,
        message: `Admin rejected ${reqRecord.serviceName} request for ${reqRecord.staffUserId}: ${reqRecord.reviewNotes}`,
        severity: 'WARNING',
      });
      return { request: reqRecord };
    }

    // Verify parent manager assignment is still active before granting
    const parentMsa = this.managerServiceAssignments.find(
      (a) => a.assignmentCode === reqRecord.managerAssignmentCode
    );
    if (!parentMsa || parentMsa.status !== 'ACTIVE') {
      throw new Error('Cannot approve: Parent Manager service assignment is no longer ACTIVE.');
    }

    reqRecord.status = 'APPROVED';

    const existingPerm = this.staffServicePermissions.find(
      (p) => p.staffUserId === reqRecord.staffUserId && p.serviceId === reqRecord.serviceId
    );
    let permRecord: StaffServicePermission;
    if (existingPerm) {
      existingPerm.managerUserId = reqRecord.managerUserId;
      existingPerm.managerAssignmentCode = reqRecord.managerAssignmentCode;
      existingPerm.requestCode = reqRecord.requestCode;
      existingPerm.permissions = [...reqRecord.requestedPermissions];
      existingPerm.approvedByAdmin = params.actor.userId;
      existingPerm.effectiveDate = now.slice(0, 10);
      existingPerm.expiryDate = params.expiryDate ?? parentMsa.expiryDate;
      existingPerm.status = 'ACTIVE';
      existingPerm.updatedAt = now;
      permRecord = existingPerm;
    } else {
      permRecord = {
        id: this.nextSvcSeq,
        permissionCode: `SSP-2026-${String(this.nextSvcSeq++).padStart(4, '0')}`,
        staffUserId: reqRecord.staffUserId,
        managerUserId: reqRecord.managerUserId,
        managerAssignmentCode: reqRecord.managerAssignmentCode,
        requestCode: reqRecord.requestCode,
        serviceId: reqRecord.serviceId,
        serviceName: reqRecord.serviceName,
        departmentCode: reqRecord.departmentCode,
        permissions: [...reqRecord.requestedPermissions],
        approvedByAdmin: params.actor.userId,
        effectiveDate: now.slice(0, 10),
        expiryDate: params.expiryDate ?? parentMsa.expiryDate,
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };
      this.staffServicePermissions.unshift(permRecord);
    }

    this.recordServiceApprovalLog({
      actorUserId: params.actor.userId,
      actorRole: 'ADMIN',
      action: 'APPROVE_STAFF_SERVICE_REQUEST',
      targetType: 'STAFF_PERMISSION',
      targetCode: permRecord.permissionCode,
      staffUserId: permRecord.staffUserId,
      managerUserId: permRecord.managerUserId,
      serviceId: permRecord.serviceId,
      previousStatus: 'PENDING_ADMIN_APPROVAL',
      newStatus: 'ACTIVE',
      details: `Admin approved ${reqRecord.requestCode} -> Activated ${permRecord.permissionCode} for Staff ${permRecord.staffUserId}.`,
    });

    this.addPhase02Notification({
      triggerType: 'STAFF_SERVICE_APPROVED',
      recipientUserId: permRecord.staffUserId,
      title: `Service Permission Approved: ${permRecord.serviceName}`,
      message: `Admin approved your access to ${permRecord.serviceId} (${permRecord.permissions.join(', ')}).`,
      severity: 'INFO',
    });

    return { request: reqRecord, permission: permRecord };
  }

  public updateStaffServicePermissionStatus(params: {
    actor: ServerUser;
    permissionCode: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
    reason?: string;
  }): StaffServicePermission {
    if (!this.isMasterAdminUser(params.actor)) {
      throw new Error('Only Master Admin can suspend, revoke, or reactivate Staff service permissions.');
    }
    const perm = this.staffServicePermissions.find(
      (p) => p.permissionCode === params.permissionCode
    );
    if (!perm) {
      throw new Error('Staff service permission record not found.');
    }
    if (params.status === 'ACTIVE') {
      const parent = this.managerServiceAssignments.find(
        (m) => m.assignmentCode === perm.managerAssignmentCode
      );
      if (!parent || parent.status !== 'ACTIVE') {
        throw new Error(
          'Cannot activate Staff permission while parent Manager service assignment is suspended/revoked/expired.'
        );
      }
    }

    const prev = perm.status;
    perm.status = params.status;
    perm.updatedAt = new Date().toISOString();

    this.recordServiceApprovalLog({
      actorUserId: params.actor.userId,
      actorRole: 'ADMIN',
      action: `STAFF_PERMISSION_${params.status}`,
      targetType: 'STAFF_PERMISSION',
      targetCode: perm.permissionCode,
      staffUserId: perm.staffUserId,
      managerUserId: perm.managerUserId,
      serviceId: perm.serviceId,
      previousStatus: prev,
      newStatus: params.status,
      details: params.reason || `Admin set ${perm.permissionCode} status to ${params.status}.`,
    });

    if (params.status === 'SUSPENDED' || params.status === 'REVOKED') {
      this.addPhase02Notification({
        triggerType: 'SERVICE_PERMISSION_REVOKED',
        recipientUserId: perm.staffUserId,
        title: `Service Permission ${params.status}: ${perm.serviceName}`,
        message: `Admin marked ${perm.serviceId} access as ${params.status}.`,
        severity: 'WARNING',
      });
    }

    return perm;
  }

  public checkServicePermissionStrict(
    user: ServerUser,
    serviceId: string,
    requiredPerm: PermissionType = 'EXECUTE'
  ): { allowed: boolean; reason: string } {
    this.expireStaleServicePermissions();

    if (user.status !== 'ACTIVE') {
      return {
        allowed: false,
        reason: `Account status is ${user.status}.`,
      };
    }

    if (this.isMasterAdminUser(user)) {
      return {
        allowed: true,
        reason: 'Master Admin unrestricted service permission.',
      };
    }

    if (user.role === 'ADMIN') {
      if (!this.hasPermission(user, 'services', requiredPerm)) {
        return {
          allowed: false,
          reason: `Default-Deny: Secondary Admin ${user.userId} lacks dynamic permission services.${requiredPerm}.`,
        };
      }
      return {
        allowed: true,
        reason: `Authorized via dynamic Secondary Admin services.${requiredPerm} permission.`,
      };
    }

    const today = new Date().toISOString().slice(0, 10);

    if (user.role === 'MANAGER') {
      const msa = this.managerServiceAssignments.find(
        (a) =>
          a.managerUserId === user.userId &&
          a.serviceId === serviceId &&
          a.status === 'ACTIVE' &&
          a.effectiveDate <= today &&
          (!a.expiryDate || a.expiryDate >= today)
      );
      if (!msa) {
        return {
          allowed: false,
          reason: `Default-Deny: Manager ${user.userId} has no active Admin-assigned scope for ${serviceId}.`,
        };
      }
      if (!msa.permissions.includes(requiredPerm)) {
        return {
          allowed: false,
          reason: `Manager assignment ${msa.assignmentCode} does not include ${requiredPerm}.`,
        };
      }
      return {
        allowed: true,
        reason: `Authorized via Manager assignment ${msa.assignmentCode}.`,
      };
    }

    if (user.role === 'STAFF') {
      const ssp = this.staffServicePermissions.find(
        (p) =>
          p.staffUserId === user.userId &&
          p.serviceId === serviceId &&
          (p.status === 'ACTIVE' || p.status === 'APPROVED') &&
          p.effectiveDate <= today &&
          (!p.expiryDate || p.expiryDate >= today)
      );
      if (!ssp) {
        return {
          allowed: false,
          reason: `Default-Deny: Staff ${user.userId} has no Admin-approved permission for ${serviceId}.`,
        };
      }
      if (!ssp.permissions.includes(requiredPerm)) {
        return {
          allowed: false,
          reason: `Staff permission ${ssp.permissionCode} does not include ${requiredPerm}.`,
        };
      }
      const parentMsa = this.managerServiceAssignments.find(
        (m) => m.assignmentCode === ssp.managerAssignmentCode
      );
      if (
        !parentMsa ||
        parentMsa.status !== 'ACTIVE' ||
        parentMsa.effectiveDate > today ||
        (parentMsa.expiryDate && parentMsa.expiryDate < today)
      ) {
        return {
          allowed: false,
          reason: `Parent Manager assignment ${ssp.managerAssignmentCode} is not active.`,
        };
      }
      return {
        allowed: true,
        reason: `Authorized via Admin-approved Staff permission ${ssp.permissionCode}.`,
      };
    }

    return {
      allowed: false,
      reason: `Role ${user.role} is not permitted to execute services.`,
    };
  }

  /**
   * Runtime enforcement for ERP/CSC service order execution:
   * Always applies strict Default-Deny service permission evaluation.
   */
  public canExecuteServiceOrder(
    user: ServerUser,
    serviceId: string,
    requiredPerm: PermissionType = 'EXECUTE'
  ): { allowed: boolean; reason: string } {
    return this.checkServicePermissionStrict(user, serviceId, requiredPerm);
  }

  public recordServiceApprovalLog(
    entry: Omit<ServiceApprovalLog, 'id' | 'logCode' | 'createdAt'>
  ): ServiceApprovalLog {
    const id = this.nextSvcSeq++;
    const log: ServiceApprovalLog = {
      id,
      logCode: `SAL-2026-${String(id).padStart(5, '0')}`,
      ...entry,
      createdAt: new Date().toISOString(),
    };
    this.serviceApprovalLogs.unshift(log);
    return log;
  }

  public addPhase02Notification(
    entry: Omit<Phase02NotificationRecord, 'id' | 'notificationCode' | 'isRead' | 'createdAt'>
  ): Phase02NotificationRecord {
    const id = this.nextLogId++;
    const notif: Phase02NotificationRecord = {
      id,
      notificationCode: `NTF-P2-${String(id).padStart(5, '0')}`,
      ...entry,
      isRead: false,
      readAt: null,
      createdAt: new Date().toISOString(),
    };
    this.phase02Notifications.unshift(notif);
    const recipientUser = this.findUserByUserId(notif.recipientUserId);
    void syncNotificationToFirebase({
      id: notif.id,
      notificationId: notif.notificationCode,
      customerId: notif.recipientUserId || 'SYSTEM',
      channel: 'DASHBOARD',
      eventKey: notif.triggerType,
      recipient: notif.recipientUserId,
      recipientUserId: notif.recipientUserId,
      recipientUid: recipientUser?.firebaseUid || '',
      messagePreview: `${notif.title}: ${notif.message}`,
      consentChecked: true,
      consentGranted: true,
      status: 'Delivered (Internal)',
      statusReason: notif.severity,
      isRead: false,
      readAt: null,
      createdBy: 'SYSTEM',
      createdAt: notif.createdAt,
    }).catch((err) => {
      logSafeFirestoreSyncError(`notifications/${notif.notificationCode}`, err);
    });
    return notif;
  }

  public addSecurityLog(
    entry: Omit<SecurityLogRecord, 'id' | 'createdAt'>,
    opts?: { skipFirebaseSync?: boolean }
  ): SecurityLogRecord {
    const record: SecurityLogRecord = {
      id: this.nextLogId++,
      ...entry,
      createdAt: new Date().toISOString(),
    };
    this.securityLogs.unshift(record);
    if (!opts?.skipFirebaseSync) {
      void syncSecurityLogToFirebase(record).catch((err) => {
        console.error(
          '[Firestore Sync Warning] securityLogs write:',
          err instanceof Error ? err.message : String(err)
        );
      });
    }
    return record;
  }

  public addAuditLog(
    entry: Omit<AuditLogRecord, 'id' | 'createdAt'>
  ): AuditLogRecord {
    const record: AuditLogRecord = {
      id: this.nextLogId++,
      ...entry,
      createdAt: new Date().toISOString(),
    };
    this.auditLogs.unshift(record);
    return record;
  }

  public nextRequestCode(): string {
    const year = new Date().getFullYear();
    const num = this.nextRequestNumericId++;
    return `REQ-${year}-${String(num).padStart(4, '0')}`;
  }

  public clearExpiredLock(user: ServerUser, now = Date.now()): boolean {
    if (!user) return false;
    let changed = false;
    const normalizedLock = parseFlexibleEpochMs(user.lockedUntil);
    if (user.lockedUntil !== normalizedLock) {
      user.lockedUntil = normalizedLock;
      changed = true;
    }
    if (user.lockedUntil !== null && user.lockedUntil <= now) {
      user.lockedUntil = null;
      user.failedLoginAttempts = 0;
      user.lastFailedLoginAt = null;
      changed = true;
    }
    if (!Number.isFinite(user.failedLoginAttempts) || user.failedLoginAttempts < 0) {
      user.failedLoginAttempts = 0;
      changed = true;
    }
    if (user.lockedUntil === null && user.failedLoginAttempts > 0) {
      const lastFailMs = parseFlexibleEpochMs(user.lastFailedLoginAt);
      if (
        (lastFailMs !== null && now - lastFailMs >= FAILED_ATTEMPT_DECAY_WINDOW_MS) ||
        (user.failedLoginAttempts >= this.maxFailedAttempts &&
          (lastFailMs === null || now - lastFailMs >= this.lockDurationMs))
      ) {
        user.failedLoginAttempts = 0;
        user.lastFailedLoginAt = null;
        changed = true;
      }
    }
    return changed;
  }

  public pruneExpiredSecurityState(now = Date.now()): number {
    let pruned = 0;
    for (const [id, ch] of this.otpChallenges.entries()) {
      if (!ch || ch.expiresAt <= now) {
        this.otpChallenges.delete(id);
        pruned += 1;
      }
    }
    for (const [id, ch] of this.authChallenges.entries()) {
      if (!ch || ch.expiresAt <= now) {
        this.authChallenges.delete(id);
        pruned += 1;
      }
    }
    for (const [id, ch] of this.captchaChallenges.entries()) {
      if (!ch || ch.expiresAt <= now) {
        this.captchaChallenges.delete(id);
        pruned += 1;
      }
    }
    for (const [key, until] of this.otpStep1Cooldowns.entries()) {
      if (!Number.isFinite(until) || until <= now) {
        this.otpStep1Cooldowns.delete(key);
        pruned += 1;
      }
    }
    for (const [key, bucket] of this.rateLimitBuckets.entries()) {
      if (!bucket || bucket.resetAt <= now) {
        this.rateLimitBuckets.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  public sanitizePublicUser(user: ServerUser, viewer?: RoleName | boolean) {
    const now = Date.now();
    const normalizedLockUntil = parseFlexibleEpochMs(user.lockedUntil);
    const hasActiveLock = Boolean(normalizedLockUntil && normalizedLockUntil > now);
    const hasExpiredLock = Boolean(normalizedLockUntil && normalizedLockUntil <= now);
    const lastFailMs = parseFlexibleEpochMs(user.lastFailedLoginAt);
    const hasDecayedFailures =
      !hasActiveLock &&
      user.failedLoginAttempts > 0 &&
      lastFailMs !== null &&
      now - lastFailMs >= FAILED_ATTEMPT_DECAY_WINDOW_MS;
    const includePermissions = viewer === true;
    return {
      id: user.id,
      userId: user.userId,
      firebaseUid: user.firebaseUid ?? null,
      isMasterAdmin: this.isMasterAdminUser(user),
      fullName: user.fullName,
      role: user.role,
      mobile: user.mobile,
      email: user.email ?? '',
      address: user.address,
      designation: user.designation ?? '',
      departmentCode: user.departmentCode ?? 'DEPT-CSC',
      joiningDate: user.joiningDate ?? user.createdAt.slice(0, 10),
      emergencyContact: user.emergencyContact ?? '',
      profilePhotoUrl: user.profilePhotoUrl ?? '',
      aadhaarMasked: user.aadhaarLast4
        ? `XXXX-XXXX-${user.aadhaarLast4}`
        : undefined,
      hasAadhaar: Boolean(user.aadhaarLast4),
      branch: user.branch,
      status: user.status,
      mobileVerified: user.mobileVerified,
      emailVerified: user.emailVerified,
      totpEnabled: Boolean(user.totpEnabled),
      totpEnrolledAt: user.totpEnrolledAt ?? null,
      recoveryCodesRemaining: user.recoveryCodeHashes?.length ?? 0,
      mustChangePassword: Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin),
      passwordMigrationRequired: Boolean(user.passwordMigrationRequired),
      isFirstLogin: Boolean(
        user.isFirstLogin ?? (user.mustChangePassword || user.passwordMigrationRequired)
      ),
      passwordChanged:
        typeof user.passwordChanged === 'boolean'
          ? user.passwordChanged
          : !(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin),
      failedLoginAttempts: hasExpiredLock || hasDecayedFailures ? 0 : user.failedLoginAttempts,
      isLocked: hasActiveLock,
      lockedUntil: hasActiveLock && normalizedLockUntil ? new Date(normalizedLockUntil).toISOString() : null,
      createdBy: user.createdBy,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      passwordChangedAt: user.passwordChangedAt,
      permissions: includePermissions ? this.getEffectivePermissions(user) : undefined,
    };
  }

  public exportAuthSnapshot(): {
    users: ServerUser[];
    sessions: ServerSession[];
    revokedTokenHashes: string[];
    registrationRequests: RegistrationRequest[];
    securityLogs: SecurityLogRecord[];
    auditLogs: AuditLogRecord[];
    permissionHistory: PermissionHistoryRecord[];
    departments: DepartmentRecord[];
    managerServiceAssignments: ManagerServiceAssignment[];
    staffServiceRequests: StaffServiceRequest[];
    staffServicePermissions: StaffServicePermission[];
    serviceApprovalLogs: ServiceApprovalLog[];
    phase02Notifications: Phase02NotificationRecord[];
    userSequence: ReturnType<UserIdSequenceService['exportState']>;
    counters: {
      nextUserNumericId: number;
      nextRequestNumericId: number;
      nextLogId: number;
      nextSvcSeq: number;
    };
  } {
    return {
      users: this.users.map((u) => ({
        ...u,
        customPermissions: { ...(u.customPermissions ?? {}) },
        recoveryCodeHashes: Array.isArray(u.recoveryCodeHashes)
          ? [...u.recoveryCodeHashes]
          : undefined,
        passwordHistory: Array.isArray(u.passwordHistory)
          ? [...u.passwordHistory]
          : undefined,
      })),
      sessions: Array.from(this.sessions.values()).map((s) => ({ ...s })),
      revokedTokenHashes: Array.from(this.revokedTokenHashes.values()),
      registrationRequests: this.registrationRequests.map((r) => ({ ...r })),
      securityLogs: this.securityLogs.slice(0, 1000).map((l) => ({ ...l })),
      auditLogs: this.auditLogs.slice(0, 1000).map((l) => ({ ...l })),
      permissionHistory: this.permissionHistory.slice(0, 1000).map((h) => ({ ...h })),
      departments: this.departments.map((d) => ({ ...d })),
      managerServiceAssignments: this.managerServiceAssignments.map((a) => ({
        ...a,
        permissions: [...a.permissions],
      })),
      staffServiceRequests: this.staffServiceRequests.map((r) => ({
        ...r,
        requestedPermissions: [...r.requestedPermissions],
      })),
      staffServicePermissions: this.staffServicePermissions.map((p) => ({
        ...p,
        permissions: [...p.permissions],
      })),
      serviceApprovalLogs: this.serviceApprovalLogs.slice(0, 1000).map((l) => ({ ...l })),
      phase02Notifications: this.phase02Notifications.slice(0, 500).map((n) => ({ ...n })),
      userSequence: this.sequenceService.exportState(),
      counters: {
        nextUserNumericId: this.nextUserNumericId,
        nextRequestNumericId: this.nextRequestNumericId,
        nextLogId: this.nextLogId,
        nextSvcSeq: this.nextSvcSeq,
      },
    };
  }

  public hydrateAuthSnapshot(snapshot: {
    users?: ServerUser[];
    sessions?: ServerSession[];
    revokedTokenHashes?: string[];
    registrationRequests?: RegistrationRequest[];
    securityLogs?: SecurityLogRecord[];
    auditLogs?: AuditLogRecord[];
    permissionHistory?: PermissionHistoryRecord[];
    departments?: DepartmentRecord[];
    managerServiceAssignments?: ManagerServiceAssignment[];
    staffServiceRequests?: StaffServiceRequest[];
    staffServicePermissions?: StaffServicePermission[];
    serviceApprovalLogs?: ServiceApprovalLog[];
    phase02Notifications?: Phase02NotificationRecord[];
    userSequence?: ReturnType<UserIdSequenceService['exportState']>;
    counters?: {
      nextUserNumericId?: number;
      nextRequestNumericId?: number;
      nextLogId?: number;
      nextSvcSeq?: number;
    };
  }): void {
    if (!snapshot || typeof snapshot !== 'object') return;

    const hydrateNow = Date.now();
    if (Array.isArray(snapshot.users) && snapshot.users.length > 0) {
      const hydratedUsers: ServerUser[] = snapshot.users
        .filter((u) => u && typeof u.userId === 'string' && typeof u.passwordHash === 'string')
        .map((u) => {
          const normalizedId = u.userId.trim();
          const existing = this.users.find(
            (cur) => cur.userId.toUpperCase() === normalizedId.toUpperCase()
          );
          const rawChanged =
            typeof u.passwordChanged === 'boolean'
              ? u.passwordChanged
              : !(u.mustChangePassword || u.passwordMigrationRequired || u.isFirstLogin);
          const explicitCleared =
            u.mustChangePassword === false &&
            u.passwordMigrationRequired !== true &&
            (u.passwordChanged === true || u.isFirstLogin !== true);
          const normalizedMigrationRequired =
            typeof u.passwordMigrationRequired === 'boolean'
              ? u.passwordMigrationRequired
              : explicitCleared
                ? false
                : Boolean(u.passwordMigrationRequired);
          const normalizedMustChange =
            rawChanged && !u.mustChangePassword && !normalizedMigrationRequired
              ? false
              : Boolean(u.mustChangePassword);
          const candidate: ServerUser = {
            ...u,
            userId: normalizedId,
            email: typeof u.email === 'string' ? u.email.trim() || undefined : undefined,
            customPermissions: u.customPermissions ? { ...u.customPermissions } : {},
            mustChangePassword: normalizedMustChange,
            passwordMigrationRequired: normalizedMigrationRequired,
            isFirstLogin:
              rawChanged && !normalizedMustChange && !normalizedMigrationRequired
                ? false
                : typeof u.isFirstLogin === 'boolean'
                  ? u.isFirstLogin
                  : Boolean(u.mustChangePassword || normalizedMigrationRequired),
            passwordChanged: rawChanged,
            failedLoginAttempts: Math.max(0, Number(u.failedLoginAttempts || 0) || 0),
            lockedUntil: parseFlexibleEpochMs(u.lockedUntil),
            lastFailedLoginAt: typeof u.lastFailedLoginAt === 'string' ? u.lastFailedLoginAt : null,
            recoveryCodeHashes: Array.isArray(u.recoveryCodeHashes)
              ? [...u.recoveryCodeHashes]
              : undefined,
            passwordHistory: Array.isArray(u.passwordHistory)
              ? u.passwordHistory.filter((h): h is string => typeof h === 'string' && h.length > 0)
              : undefined,
          };
          this.clearExpiredLock(candidate, hydrateNow);

          if (existing) {
            const curPwdTime = Date.parse(String(existing.passwordChangedAt || ''));
            const candPwdTime = Date.parse(String(candidate.passwordChangedAt || ''));
            const candIsStrictlyNewer =
              Number.isFinite(candPwdTime) &&
              (!Number.isFinite(curPwdTime) || candPwdTime > curPwdTime);
            const existingIsSeed = isSeededDefaultPasswordHash(existing.passwordHash);
            const existingChanged =
              !existingIsSeed &&
              (existing.passwordChanged === true ||
                (!existing.mustChangePassword &&
                  !existing.passwordMigrationRequired &&
                  !existing.isFirstLogin));
            const candHashIsSeed =
              !candidate.passwordHash || isSeededDefaultPasswordHash(candidate.passwordHash);
            const sameMsChangedHash =
              !candHashIsSeed &&
              candidate.passwordHash !== existing.passwordHash &&
              Number.isFinite(candPwdTime) &&
              Number.isFinite(curPwdTime) &&
              candPwdTime === curPwdTime;
            const candIsStaleSeed =
              candHashIsSeed ||
              (((candidate.mustChangePassword ||
                candidate.passwordMigrationRequired ||
                candidate.isFirstLogin) &&
                candidate.passwordChanged !== true) &&
                !(existingChanged && (candIsStrictlyNewer || sameMsChangedHash)));
            const candHasRealChange = !candHashIsSeed || candidate.passwordChanged === true;

            const keepExistingPassword = existingChanged
              ? candIsStaleSeed ||
                (Number.isFinite(curPwdTime) &&
                  (!Number.isFinite(candPwdTime) || curPwdTime > candPwdTime))
              : (!existingIsSeed && candHashIsSeed) ||
                (!candHasRealChange &&
                  Number.isFinite(curPwdTime) &&
                  (!Number.isFinite(candPwdTime) || curPwdTime > candPwdTime));

            if (keepExistingPassword) {
              candidate.passwordHash = existing.passwordHash;
              candidate.passwordAlgo = existing.passwordAlgo;
              candidate.passwordChangedAt = existing.passwordChangedAt;
              candidate.mustChangePassword = existing.mustChangePassword;
              candidate.passwordMigrationRequired = existing.passwordMigrationRequired;
              candidate.isFirstLogin = existing.isFirstLogin;
              candidate.passwordChanged = existing.passwordChanged;
              if (Array.isArray(existing.passwordHistory) && existing.passwordHistory.length > 0) {
                candidate.passwordHistory = [...existing.passwordHistory];
              }
            }
          }
          return candidate;
        });

      if (hydratedUsers.length > 0) {
        this.users.splice(0, this.users.length, ...hydratedUsers);
      }
    }

    if (Array.isArray(snapshot.sessions)) {
      this.sessions.clear();
      const now = Date.now();
      for (const s of snapshot.sessions) {
        if (s && s.tokenHash && s.status === 'ACTIVE' && s.expiresAt > now) {
          this.sessions.set(s.tokenHash, { ...s });
        }
      }
    }

    if (Array.isArray(snapshot.revokedTokenHashes)) {
      this.revokedTokenHashes.clear();
      for (const h of snapshot.revokedTokenHashes) {
        if (typeof h === 'string' && h) {
          this.revokedTokenHashes.add(h);
        }
      }
    }

    if (Array.isArray(snapshot.registrationRequests)) {
      this.registrationRequests.splice(
        0,
        this.registrationRequests.length,
        ...snapshot.registrationRequests.map((r) => ({ ...r }))
      );
    }

    if (Array.isArray(snapshot.securityLogs)) {
      this.securityLogs.splice(
        0,
        this.securityLogs.length,
        ...snapshot.securityLogs.map((l) => ({ ...l }))
      );
    }

    if (Array.isArray(snapshot.auditLogs)) {
      this.auditLogs.splice(
        0,
        this.auditLogs.length,
        ...snapshot.auditLogs.map((l) => ({ ...l }))
      );
    }

    if (Array.isArray(snapshot.permissionHistory)) {
      this.permissionHistory.splice(
        0,
        this.permissionHistory.length,
        ...snapshot.permissionHistory.map((h) => ({ ...h }))
      );
    }

    if (Array.isArray(snapshot.departments) && snapshot.departments.length > 0) {
      this.departments.splice(
        0,
        this.departments.length,
        ...snapshot.departments.map((d) => ({ ...d }))
      );
    }

    if (Array.isArray(snapshot.managerServiceAssignments)) {
      this.managerServiceAssignments.splice(
        0,
        this.managerServiceAssignments.length,
        ...snapshot.managerServiceAssignments.map((a) => ({
          ...a,
          permissions: Array.isArray(a.permissions) ? [...a.permissions] : [],
        }))
      );
    }

    if (Array.isArray(snapshot.staffServiceRequests)) {
      this.staffServiceRequests.splice(
        0,
        this.staffServiceRequests.length,
        ...snapshot.staffServiceRequests.map((r) => ({
          ...r,
          requestedPermissions: Array.isArray(r.requestedPermissions)
            ? [...r.requestedPermissions]
            : [],
        }))
      );
    }

    if (Array.isArray(snapshot.staffServicePermissions)) {
      this.staffServicePermissions.splice(
        0,
        this.staffServicePermissions.length,
        ...snapshot.staffServicePermissions.map((p) => ({
          ...p,
          permissions: Array.isArray(p.permissions) ? [...p.permissions] : [],
        }))
      );
    }

    if (Array.isArray(snapshot.serviceApprovalLogs)) {
      this.serviceApprovalLogs.splice(
        0,
        this.serviceApprovalLogs.length,
        ...snapshot.serviceApprovalLogs.map((l) => ({ ...l }))
      );
    }

    if (Array.isArray(snapshot.phase02Notifications)) {
      this.phase02Notifications.splice(
        0,
        this.phase02Notifications.length,
        ...snapshot.phase02Notifications.map((n) => ({ ...n }))
      );
    }

    if (snapshot.userSequence) {
      this.sequenceService.hydrateState(snapshot.userSequence);
    }
    for (const u of this.users) {
      this.sequenceService.seedExisting(u.userId, u.role, 2026, u.id, 11);
    }

    if (snapshot.counters && typeof snapshot.counters === 'object') {
      const c = snapshot.counters;
      if (typeof c.nextUserNumericId === 'number' && Number.isFinite(c.nextUserNumericId)) {
        this.nextUserNumericId = Math.max(this.nextUserNumericId, c.nextUserNumericId);
      }
      if (typeof c.nextRequestNumericId === 'number' && Number.isFinite(c.nextRequestNumericId)) {
        this.nextRequestNumericId = Math.max(this.nextRequestNumericId, c.nextRequestNumericId);
      }
      if (typeof c.nextLogId === 'number' && Number.isFinite(c.nextLogId)) {
        this.nextLogId = Math.max(this.nextLogId, c.nextLogId);
      }
      if (typeof c.nextSvcSeq === 'number' && Number.isFinite(c.nextSvcSeq)) {
        this.nextSvcSeq = Math.max(this.nextSvcSeq, c.nextSvcSeq);
      }
    }

    this.pruneExpiredSecurityState(hydrateNow);
    this.ensureCoreUsersIntegrity();
  }

  public restoreExactAuthSnapshot(snapshot: ReturnType<SecurityStore['exportAuthSnapshot']>): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    this.users.splice(
      0,
      this.users.length,
      ...snapshot.users.map((u) => ({
        ...u,
        customPermissions: { ...(u.customPermissions ?? {}) },
        recoveryCodeHashes: Array.isArray(u.recoveryCodeHashes) ? [...u.recoveryCodeHashes] : undefined,
        passwordHistory: Array.isArray(u.passwordHistory) ? [...u.passwordHistory] : undefined,
      }))
    );
    this.sessions.clear();
    for (const s of snapshot.sessions) {
      this.sessions.set(s.tokenHash, { ...s });
    }
    this.revokedTokenHashes.clear();
    for (const h of snapshot.revokedTokenHashes) {
      this.revokedTokenHashes.add(h);
    }
    this.registrationRequests.splice(
      0,
      this.registrationRequests.length,
      ...snapshot.registrationRequests.map((r) => ({ ...r }))
    );
    this.securityLogs.splice(0, this.securityLogs.length, ...snapshot.securityLogs.map((l) => ({ ...l })));
    this.auditLogs.splice(0, this.auditLogs.length, ...snapshot.auditLogs.map((l) => ({ ...l })));
    this.permissionHistory.splice(
      0,
      this.permissionHistory.length,
      ...snapshot.permissionHistory.map((h) => ({ ...h }))
    );
    this.departments.splice(0, this.departments.length, ...snapshot.departments.map((d) => ({ ...d })));
    this.managerServiceAssignments.splice(
      0,
      this.managerServiceAssignments.length,
      ...snapshot.managerServiceAssignments.map((a) => ({ ...a, permissions: [...a.permissions] }))
    );
    this.staffServiceRequests.splice(
      0,
      this.staffServiceRequests.length,
      ...snapshot.staffServiceRequests.map((r) => ({
        ...r,
        requestedPermissions: [...r.requestedPermissions],
      }))
    );
    this.staffServicePermissions.splice(
      0,
      this.staffServicePermissions.length,
      ...snapshot.staffServicePermissions.map((p) => ({ ...p, permissions: [...p.permissions] }))
    );
    this.serviceApprovalLogs.splice(
      0,
      this.serviceApprovalLogs.length,
      ...snapshot.serviceApprovalLogs.map((l) => ({ ...l }))
    );
    this.phase02Notifications.splice(
      0,
      this.phase02Notifications.length,
      ...snapshot.phase02Notifications.map((n) => ({ ...n }))
    );
    if (snapshot.userSequence) {
      this.sequenceService.hydrateState(snapshot.userSequence);
    }
    if (snapshot.counters) {
      this.nextUserNumericId = snapshot.counters.nextUserNumericId;
      this.nextRequestNumericId = snapshot.counters.nextRequestNumericId;
      this.nextLogId = snapshot.counters.nextLogId;
      this.nextSvcSeq = snapshot.counters.nextSvcSeq;
    }
  }
}
