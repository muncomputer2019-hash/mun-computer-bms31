import type { AccountStatus, RoleName } from '../modules/types';

export interface ActiveCloudUserContext {
  role: RoleName | null;
  status: AccountStatus | null;
  uid: string | null;
  userId?: string | null;
}

export interface ListenerAccessOptions {
  role?: RoleName | null;
  status?: AccountStatus | null;
  uid?: string | null;
}

export type FirestoreListenerResource =
  | 'users'
  | 'user_self'
  | 'customers'
  | 'applications'
  | 'payments'
  | 'expenses'
  | 'refunds'
  | 'dailyCashClosings'
  | 'products'
  | 'employees'
  | 'payrollRuns'
  | 'feedbacks'
  | 'settings_master'
  | 'settings_integrations'
  | 'catalogSeed'
  | 'serviceCategories'
  | 'serviceSubcategories'
  | 'services'
  | 'invoices'
  | 'receipts'
  | 'deliveryRecords'
  | 'income'
  | 'attendance'
  | 'serviceRates'
  | 'branches'
  | 'counters'
  | 'settingsProposals'
  | 'uploadedDocuments'
  | 'reportTemplates'
  | 'reportArchives'
  | 'reportSchedules'
  | 'reportScheduleRuns'
  | 'reportAuditLogs'
  | 'appointments'
  | 'cscOrders'
  | 'pvcOrders'
  | 'pvcSlabs'
  | 'pvcRateHistory'
  | 'wholesaleShops'
  | 'cscGrievances'
  | 'cscCustomCategories'
  | 'cscServiceOverrides'
  | 'cscRateHistory'
  | 'cscDocuments'
  | 'annapurnaCases'
  | 'financeAccounts'
  | 'financeVouchers'
  | 'financePeriods'
  | 'pnbCspLedger'
  | 'financeSuppliers'
  | 'financeSupplierBills'
  | 'financeBankStatements'
  | 'financeAssetsLoans'
  | 'financeVaultDocs'
  | 'financeTasks'
  | 'financeFraudAlerts'
  | 'rewardSettings'
  | 'rewardScratchCards'
  | 'rewardReferralEarnings'
  | 'rewardLedger'
  | 'rewardAuditLogs'
  | 'securityLogs'
  | 'auditLogs'
  | 'systemBackups'
  | 'systemRestoreHistory'
  | 'notifications';

export interface ListenerScopeResult {
  allowed: boolean;
  scope: 'ALL' | 'CREATED_BY_UID' | 'CUSTOMER_UID' | 'RECIPIENT_UID' | 'REFERRER_UID' | 'SELF_UID' | 'NONE';
  filterField?: 'createdByUid' | 'customerUid' | 'recipientUid' | 'referrerUid';
  filterValue?: string;
  reason?: string;
}

export const ALLOWED_STORAGE_ROOT_FOLDERS = new Set([
  'customers',
  'employees',
  'companyAssets',
  'applications',
  'csc-documents',
  'cscDocuments',
  'documents',
  'financeAttachments',
]);

let activeCloudContext: ActiveCloudUserContext = {
  role: null,
  status: null,
  uid: null,
  userId: null,
};

export function setActiveCloudUserContext(
  ctx: Partial<ActiveCloudUserContext> | null | undefined
): void {
  if (!ctx) {
    activeCloudContext = { role: null, status: null, uid: null, userId: null };
    return;
  }
  activeCloudContext = {
    role: ctx.role ?? null,
    status: ctx.status ?? null,
    uid: ctx.uid ? String(ctx.uid).trim() : null,
    userId: ctx.userId ? String(ctx.userId).trim() : null,
  };
}

export function clearActiveCloudUserContext(): void {
  activeCloudContext = { role: null, status: null, uid: null, userId: null };
}

export function getActiveCloudUserContext(): ActiveCloudUserContext {
  return { ...activeCloudContext };
}

const MANAGEMENT_OR_AUDITOR_ONLY_RESOURCES = new Set<FirestoreListenerResource>([
  'users',
  'expenses',
  'employees',
  'payrollRuns',
  'settingsProposals',
  'securityLogs',
  'auditLogs',
  'reportTemplates',
  'reportArchives',
  'reportSchedules',
  'reportScheduleRuns',
  'reportAuditLogs',
  'rewardAuditLogs',
  'financeAccounts',
  'financeVouchers',
  'financePeriods',
  'pnbCspLedger',
  'financeSuppliers',
  'financeSupplierBills',
  'financeBankStatements',
  'financeAssetsLoans',
  'financeVaultDocs',
  'financeFraudAlerts',
]);

const STAFF_OWNER_SCOPED_RESOURCES = new Set<FirestoreListenerResource>([
  'payments',
  'refunds',
  'dailyCashClosings',
  'income',
  'attendance',
  'financeTasks',
]);

const CUSTOMER_UID_SCOPED_RESOURCES = new Set<FirestoreListenerResource>([
  'cscOrders',
  'pvcOrders',
  'cscGrievances',
  'cscDocuments',
  'annapurnaCases',
  'rewardScratchCards',
  'rewardLedger',
]);

const CUSTOMER_CREATED_BY_UID_RESOURCES = new Set<FirestoreListenerResource>([
  'appointments',
  'feedbacks',
]);

const PUBLIC_ACTIVE_ACCOUNT_CATALOG_RESOURCES = new Set<FirestoreListenerResource>([
  'serviceCategories',
  'serviceSubcategories',
  'services',
  'cscCustomCategories',
  'cscServiceOverrides',
  'pvcSlabs',
  'rewardSettings',
]);

const ACTIVE_TEAM_OPERATIONAL_RESOURCES = new Set<FirestoreListenerResource>([
  'customers',
  'applications',
  'products',
  'invoices',
  'receipts',
  'deliveryRecords',
  'serviceRates',
  'branches',
  'counters',
  'uploadedDocuments',
  'cscRateHistory',
  'pvcRateHistory',
  'wholesaleShops',
  'settings_master',
  'catalogSeed',
]);

export function resolveFirestoreListenerScope(
  resource: FirestoreListenerResource,
  options?: ListenerAccessOptions
): ListenerScopeResult {
  const ctx = getActiveCloudUserContext();
  const role = options?.role !== undefined ? options.role : ctx.role;
  const status = options?.status !== undefined ? options.status : ctx.status;
  const rawUid = options?.uid !== undefined ? options.uid : ctx.uid;
  const uid = rawUid ? String(rawUid).trim() : '';

  if (!role || status !== 'ACTIVE') {
    return {
      allowed: false,
      scope: 'NONE',
      reason: 'Active authenticated account role and ACTIVE status required for Firestore listener.',
    };
  }

  if (resource === 'user_self') {
    if (!uid) {
      return {
        allowed: false,
        scope: 'NONE',
        reason: 'Firebase UID is required for self user profile listener.',
      };
    }
    return { allowed: true, scope: 'SELF_UID', filterValue: uid };
  }

  if (resource === 'settings_integrations') {
    if (role === 'ADMIN') {
      return { allowed: true, scope: 'ALL' };
    }
    return {
      allowed: false,
      scope: 'NONE',
      reason: 'Integrations configuration listener is restricted to ADMIN.',
    };
  }

  if (resource === 'systemBackups' || resource === 'systemRestoreHistory') {
    if (role === 'ADMIN' || role === 'AUDITOR') {
      return { allowed: true, scope: 'ALL' };
    }
    return {
      allowed: false,
      scope: 'NONE',
      reason: `${resource} listener is restricted to ADMIN or AUDITOR.`,
    };
  }

  const isManagementOrAuditor = role === 'ADMIN' || role === 'MANAGER' || role === 'AUDITOR';
  const isStaff = role === 'STAFF' || role === 'EMPLOYEE';

  if (resource === 'notifications') {
    if (isManagementOrAuditor) {
      return { allowed: true, scope: 'ALL' };
    }
    if (!uid) {
      return {
        allowed: false,
        scope: 'NONE',
        reason: 'Recipient UID is required to subscribe to notifications.',
      };
    }
    return {
      allowed: true,
      scope: 'RECIPIENT_UID',
      filterField: 'recipientUid',
      filterValue: uid,
    };
  }

  if (resource === 'rewardReferralEarnings') {
    if (isManagementOrAuditor || isStaff) {
      return { allowed: true, scope: 'ALL' };
    }
    if (role === 'CUSTOMER') {
      if (!uid) {
        return {
          allowed: false,
          scope: 'NONE',
          reason: 'Customer UID is required to scope rewardReferralEarnings.',
        };
      }
      return {
        allowed: true,
        scope: 'REFERRER_UID',
        filterField: 'referrerUid',
        filterValue: uid,
      };
    }
  }

  if (role === 'CUSTOMER') {
    if (PUBLIC_ACTIVE_ACCOUNT_CATALOG_RESOURCES.has(resource)) {
      return { allowed: true, scope: 'ALL' };
    }
    if (CUSTOMER_UID_SCOPED_RESOURCES.has(resource)) {
      if (!uid) {
        return {
          allowed: false,
          scope: 'NONE',
          reason: `Customer UID is required to scope ${resource}.`,
        };
      }
      return {
        allowed: true,
        scope: 'CUSTOMER_UID',
        filterField: 'customerUid',
        filterValue: uid,
      };
    }
    if (CUSTOMER_CREATED_BY_UID_RESOURCES.has(resource)) {
      if (!uid) {
        return {
          allowed: false,
          scope: 'NONE',
          reason: `Owner UID is required to scope ${resource}.`,
        };
      }
      return {
        allowed: true,
        scope: 'CREATED_BY_UID',
        filterField: 'createdByUid',
        filterValue: uid,
      };
    }
    return {
      allowed: false,
      scope: 'NONE',
      reason: `CUSTOMER role cannot subscribe to ${resource}.`,
    };
  }

  if (MANAGEMENT_OR_AUDITOR_ONLY_RESOURCES.has(resource)) {
    if (isManagementOrAuditor) {
      return { allowed: true, scope: 'ALL' };
    }
    return {
      allowed: false,
      scope: 'NONE',
      reason: `${resource} listener is restricted to ADMIN, MANAGER, or AUDITOR.`,
    };
  }

  if (STAFF_OWNER_SCOPED_RESOURCES.has(resource)) {
    if (isManagementOrAuditor) {
      return { allowed: true, scope: 'ALL' };
    }
    if (isStaff) {
      if (!uid) {
        return {
          allowed: false,
          scope: 'NONE',
          reason: `STAFF UID is required to apply owner scope on ${resource}.`,
        };
      }
      return {
        allowed: true,
        scope: 'CREATED_BY_UID',
        filterField: 'createdByUid',
        filterValue: uid,
      };
    }
    return { allowed: false, scope: 'NONE', reason: `Role ${role} cannot listen to ${resource}.` };
  }

  if (
    PUBLIC_ACTIVE_ACCOUNT_CATALOG_RESOURCES.has(resource) ||
    ACTIVE_TEAM_OPERATIONAL_RESOURCES.has(resource) ||
    CUSTOMER_UID_SCOPED_RESOURCES.has(resource) ||
    CUSTOMER_CREATED_BY_UID_RESOURCES.has(resource)
  ) {
    if (isManagementOrAuditor || isStaff) {
      return { allowed: true, scope: 'ALL' };
    }
  }

  return {
    allowed: false,
    scope: 'NONE',
    reason: `Role ${role} is not authorized to subscribe to ${resource}.`,
  };
}

export function buildScopedCollectionQuery<T>(
  colRef: T,
  _scope: ListenerScopeResult
): T {
  return colRef;
}

export function assertAllowedStorageFolder(folder: string): string {
  const raw = String(folder || '').trim();
  if (
    !raw ||
    raw.includes('\0') ||
    raw.includes('\\') ||
    /%2e|%2f|%5c/i.test(raw)
  ) {
    throw new Error('[invalid-argument] Storage folder contains unsafe or disallowed characters.');
  }
  const rawSegments = raw.split('/').map((s) => s.trim());
  if (rawSegments.some((s) => s === '.' || s === '..' || s.includes('..'))) {
    throw new Error('[invalid-argument] Path traversal segments are strictly prohibited in storage folder.');
  }
  const cleanSegments = rawSegments.filter(Boolean);
  const root = cleanSegments[0] || '';
  if (!root || !ALLOWED_STORAGE_ROOT_FOLDERS.has(root)) {
    throw new Error(
      `[invalid-argument] Storage folder root "${root || '(empty)'}" is not permitted by security policy.`
    );
  }
  if (cleanSegments.some((s) => s.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) {
    throw new Error('[invalid-argument] Storage folder segment format is invalid.');
  }
  return cleanSegments.join('/');
}
