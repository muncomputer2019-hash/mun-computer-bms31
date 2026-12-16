import {
  DailyCashClosingRecord,
  ErpApplicationItem,
  ErpCustomerItem,
  ErpExpenseItem,
  ErpNotificationDispatchItem,
  ErpPaymentItem,
  ErpRefundItem,
  ErpServiceItem,
  LanguageCode,
  MasterSettingsOverview,
  ThemeMode,
} from '../modules/types';
import { erpApi } from './erpApi';
import { financeApi } from './financeApi';
import { timestampToIso } from './firebase';
import {
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import {
  ListenerAccessOptions,
  resolveFirestoreListenerScope,
} from './firestoreAccess';
import {
  API_SYNC_TOPICS,
  assertAuthenticatedApiSession,
  emitApiSyncTopic,
  hasActiveApiSession,
  subscribeApiResource,
} from './realtimeApiSync';
import { securityRequest } from './securityApi';

export interface FeedbackRecord {
  id: string;
  feedbackNo: string;
  customerId?: string;
  customerName: string;
  mobile: string;
  whatsapp: string;
  serviceId?: string;
  serviceName: string;
  invoiceNo?: string;
  applicationNo?: string;
  cscOrderId?: string;
  serviceCompletionDate?: string;
  rating: number;
  comments: string;
  testimonialConsent: boolean;
  reviewed: boolean;
  status?: 'Submitted' | 'Reviewed' | 'Hidden';
  isPrivate?: boolean;
  allowAdminEdit?: boolean;
  internalRemarks?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ProductInventoryDoc {
  sku: string;
  productCode?: string;
  name: string;
  category: string;
  hsnSac: string;
  gstRatePct: number;
  valuationMethod: string;
  sellingPrice: number;
  qtyOnHand: number;
  avgUnitCost: number;
  stockValue: number;
  stockStatus: string;
  status?: string;
  movements?: any[];
  createdAt?: string;
  updatedAt?: string;
}

export interface EmployeePayrollDoc {
  id?: number;
  empId: string;
  userId?: string;
  fullName: string;
  designation: string;
  department: string;
  mobile: string;
  basicSalary: number;
  hra: number;
  allowances: number;
  pfDeduction: number;
  tdsDeduction: number;
  netSalary?: number;
  joiningDate?: string;
  photoStoragePath?: string;
  photoUrl?: string;
  status: 'Active' | 'Inactive' | 'Terminated';
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface PayrollRunDoc {
  id?: number;
  runId: string;
  monthCode: string;
  voucherNo: string;
  paymentMode?: 'Cash' | 'Bank';
  expenseVoucherNo?: string;
  runDate?: string;
  employeeCount: number;
  grossTotal: number;
  totalDeductions: number;
  netPayableTotal: number;
  totalGross?: number;
  totalPf?: number;
  totalTds?: number;
  totalNet?: number;
  slips: any[];
  status: 'POSTED' | 'DRAFT' | 'REVERSED' | 'Paid' | 'Posted';
  postedBy?: string;
  createdAt?: string;
}

function boundStr(val: unknown, maxLen: number): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function hashId(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.max(1, Math.abs(hash));
}

// ============================================================================
// 1. Applications
// ============================================================================
export function mapFirestoreApplicationDoc(
  docId: string,
  data: Record<string, unknown>
): ErpApplicationItem {
  const applicationNo = String(data.applicationNo || docId);
  return {
    id: typeof data.id === 'number' ? data.id : hashId(applicationNo),
    applicationNo,
    financialYear: String(data.financialYear || '2026-27'),
    customerId: String(data.customerId || ''),
    customerSnapshot: (data.customerSnapshot as ErpApplicationItem['customerSnapshot']) || {
      customerId: String(data.customerId || ''),
      fullName: 'Customer',
      fatherOrHusbandName: '',
      dob: '',
      gender: 'Male',
      mobile: '',
      whatsapp: '',
      village: '',
      presentAddress: '',
    },
    serviceId: String(data.serviceId || ''),
    serviceSnapshot: (data.serviceSnapshot as ErpApplicationItem['serviceSnapshot']) || {
      serviceId: String(data.serviceId || ''),
      serviceCode: String(data.serviceId || ''),
      name: 'Service',
      categoryName: 'General',
      appliedFormVersion: 1,
      formFieldsSnapshot: [],
      requiredDocsSnapshot: [],
      customerChargeSnapshot: 0,
      serviceCostSnapshot: 0,
      profitSnapshot: 0,
      termsSnapshot: '',
    },
    subtotalAmount:
      typeof data.subtotalAmount === 'number'
        ? data.subtotalAmount
        : Number((data.serviceSnapshot as { customerChargeSnapshot?: number } | undefined)?.customerChargeSnapshot ?? 0),
    discountType: data.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
    discountValue:
      typeof data.discountValue === 'number'
        ? data.discountValue
        : typeof data.discountAmount === 'number'
        ? data.discountAmount
        : 0,
    discountAmount: typeof data.discountAmount === 'number' ? data.discountAmount : 0,
    discountReason:
      typeof data.discountReason === 'string' && data.discountReason.trim()
        ? data.discountReason.trim()
        : undefined,
    formData: (data.formData as Record<string, unknown>) || {},
    status: (data.status as ErpApplicationItem['status']) || 'Submitted',
    assignedStaffId: typeof data.assignedStaffId === 'string' ? data.assignedStaffId : null,
    assignedCounterCode:
      typeof data.assignedCounterCode === 'string' ? data.assignedCounterCode : null,
    submissionDate: typeof data.submissionDate === 'string' ? data.submissionDate : null,
    expectedCompletionDate: String(data.expectedCompletionDate || ''),
    actualCompletionDate:
      typeof data.actualCompletionDate === 'string' ? data.actualCompletionDate : null,
    mandatoryDocExceptionReason:
      typeof data.mandatoryDocExceptionReason === 'string'
        ? data.mandatoryDocExceptionReason
        : null,
    duplicateOverrideReason:
      typeof data.duplicateOverrideReason === 'string' ? data.duplicateOverrideReason : null,
    references: Array.isArray(data.references) ? (data.references as ErpApplicationItem['references']) : [],
    statusHistory: Array.isArray(data.statusHistory)
      ? (data.statusHistory as ErpApplicationItem['statusHistory'])
      : [],
    assignmentHistory: Array.isArray(data.assignmentHistory)
      ? (data.assignmentHistory as ErpApplicationItem['assignmentHistory'])
      : [],
    checklistSummary:
      (data.checklistSummary as ErpApplicationItem['checklistSummary']) ||
      (() => {
        const snap = (data.serviceSnapshot as ErpApplicationItem['serviceSnapshot'] | undefined)
          ?.requiredDocsSnapshot;
        const enabledDefs = Array.isArray(snap) ? snap.filter((d) => d.enabled !== false) : [];
        const mandatoryDefs = enabledDefs.filter((d) => d.required !== false);
        const optionalDefs = enabledDefs.filter((d) => d.required === false);
        const appDocs = Array.isArray(data.documents)
          ? (data.documents as ErpApplicationItem['documents']).filter(
              (d) => !(d as { deletedAt?: unknown }).deletedAt
            )
          : [];
        const verifiedDocuments = appDocs.filter((d) => d.verificationStatus === 'Verified').length;
        const pendingVerification = appDocs.filter((d) => d.verificationStatus === 'Pending').length;
        const rejectedDocuments = appDocs.filter((d) => d.verificationStatus === 'Rejected').length;
        const activeDocs = appDocs.filter((d) => d.verificationStatus !== 'Rejected');
        const missingDefs = mandatoryDefs.filter((def) => {
          const defKey = String(def.docKey || '').trim().toLowerCase();
          const defCat = String(def.category || '').trim().toLowerCase();
          return !activeDocs.some((doc) => {
            const docKey = String(doc.docKey || '').trim().toLowerCase();
            const docCat = String(doc.category || '').trim().toLowerCase();
            if (defKey && docKey === defKey) return true;
            if (
              defKey === 'applicant_id_proof' &&
              (docKey === 'aadhaar_copy' || docCat.includes('aadhaar') || docCat.includes('identity'))
            ) {
              return true;
            }
            return Boolean(defCat && docCat === defCat);
          });
        });
        const exceptionReason =
          typeof data.mandatoryDocExceptionReason === 'string'
            ? data.mandatoryDocExceptionReason.trim()
            : '';
        return {
          requiredDocuments: mandatoryDefs.length,
          optionalDocuments: optionalDefs.length,
          uploadedDocuments: appDocs.length,
          uploadedMandatoryCount: mandatoryDefs.length - missingDefs.length,
          verifiedDocuments,
          pendingVerification,
          rejectedDocuments,
          missingCount: missingDefs.length,
          missingRequiredLabels: missingDefs.map((d) => d.label),
          isSubmissionReady: missingDefs.length === 0 || Boolean(exceptionReason),
        };
      })(),
    slaStatus: (data.slaStatus as ErpApplicationItem['slaStatus']) || {
      label: 'On Track',
      badge: 'success',
    },
    documents: Array.isArray(data.documents)
      ? (data.documents as ErpApplicationItem['documents'])
      : [],
    financialSummary: (data.financialSummary as ErpApplicationItem['financialSummary']) || {
      serviceCharge: 0,
      serviceCost: 0,
      profitAmount: 0,
      totalPaid: 0,
      totalRefunded: 0,
      netCollected: 0,
      balanceDue: 0,
      paymentStatus: 'Unpaid',
    },
    payments: Array.isArray(data.payments) ? (data.payments as ErpPaymentItem[]) : [],
    refunds: Array.isArray(data.refunds) ? (data.refunds as ErpRefundItem[]) : [],
    paymentCorrections: Array.isArray(data.paymentCorrections)
      ? (data.paymentCorrections as ErpApplicationItem['paymentCorrections'])
      : [],
    followUps: Array.isArray(data.followUps)
      ? (data.followUps as ErpApplicationItem['followUps'])
      : [],
    notes: Array.isArray(data.notes) ? (data.notes as ErpApplicationItem['notes']) : [],
    delivery: (data.delivery as ErpApplicationItem['delivery']) || null,
    cancellations: Array.isArray(data.cancellations)
      ? (data.cancellations as ErpApplicationItem['cancellations'])
      : [],
    reassignments: Array.isArray(data.reassignments)
      ? (data.reassignments as ErpApplicationItem['reassignments'])
      : [],
    notifications: Array.isArray(data.notifications)
      ? (data.notifications as ErpApplicationItem['notifications'])
      : [],
    activities: Array.isArray(data.activities)
      ? (data.activities as ErpApplicationItem['activities'])
      : [],
    archivedAt: typeof data.archivedAt === 'string' && data.archivedAt ? data.archivedAt : null,
    createdBy: String(data.createdBy || ''),
    createdAt: timestampToIso(data.createdAt),
    updatedAt: timestampToIso(data.updatedAt),
  };
}

export async function saveApplicationToFirestore(
  app: ErpApplicationItem,
  _opts?: {
    customerFallback?: ErpCustomerItem;
    serviceFallback?: ErpServiceItem;
    isExplicitCreate?: boolean;
  }
): Promise<ErpApplicationItem> {
  assertAuthenticatedApiSession('save application');
  recordCloudSyncSuccess();
  emitApiSyncTopic([
    API_SYNC_TOPICS.applications,
    API_SYNC_TOPICS.customers,
  ], { applicationNo: app.applicationNo });
  return app;
}

export async function deleteApplicationFromFirestore(applicationNo: string): Promise<void> {
  assertAuthenticatedApiSession('delete application');
  recordCloudSyncSuccess();
  emitApiSyncTopic(
    [
      API_SYNC_TOPICS.applications,
      API_SYNC_TOPICS.payments,
      API_SYNC_TOPICS.receipts,
      API_SYNC_TOPICS.invoices,
      API_SYNC_TOPICS.customers,
      API_SYNC_TOPICS.refunds,
      API_SYNC_TOPICS.finance,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.rewards,
    ],
    { applicationNo, deleted: true }
  );
}

export async function getApplicationFromFirestore(
  applicationNo: string
): Promise<ErpApplicationItem | null> {
  if (!hasActiveApiSession() || !applicationNo) return null;
  try {
    const res = await erpApi.getApplicationDetail(applicationNo);
    recordCloudSyncSuccess();
    return res.data?.application ?? null;
  } catch (err) {
    recordCloudSyncError(err instanceof Error ? err.message : 'Failed to fetch application.');
    return null;
  }
}

export function subscribeApplicationsFromFirestore(
  onData: (apps: ErpApplicationItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('applications', options);
  if (!scope.allowed) {
    reportModuleSyncState('applications', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('applications', { phase: 'loading' });
  return subscribeApiResource<ErpApplicationItem[]>(
    API_SYNC_TOPICS.applications,
    async () => {
      const res = await erpApi.listApplications({ includeArchived: true });
      return [...(res.data || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('applications', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync applications.');
      reportModuleSyncError('applications', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:applications:all' }
  );
}

// ============================================================================
// 2. Payments, Expenses, Refunds & Daily Cash Closings
// ============================================================================
export function mapFirestorePaymentDoc(
  docId: string,
  data: Record<string, unknown>
): ErpPaymentItem {
  const transactionId = String(data.transactionId || docId);
  return {
    id: typeof data.id === 'number' ? data.id : hashId(transactionId),
    transactionId,
    receiptNo: String(data.receiptNo || transactionId),
    invoiceNo: typeof data.invoiceNo === 'string' && data.invoiceNo ? data.invoiceNo : undefined,
    applicationNo: String(data.applicationNo || ''),
    customerId: String(data.customerId || ''),
    customerName: String(data.customerName || ''),
    serviceId: String(data.serviceId || ''),
    serviceName: String(data.serviceName || ''),
    counterCode: String(data.counterCode || 'COUNTER-2'),
    collectedBy: String(data.collectedBy || ''),
    paymentType: (data.paymentType as ErpPaymentItem['paymentType']) || 'Full',
    paymentMethod: (data.paymentMethod as ErpPaymentItem['paymentMethod']) || 'Cash',
    upiReference: typeof data.upiReference === 'string' ? data.upiReference : undefined,
    amount: Number(data.amount ?? 0),
    verificationStatus:
      (data.verificationStatus as ErpPaymentItem['verificationStatus']) || 'Confirmed',
    verifiedBy: typeof data.verifiedBy === 'string' ? data.verifiedBy : null,
    recordedAt: String(data.recordedAt || timestampToIso(data.createdAt)),
    notes: boundStr(data.notes, 400),
    isVoided: Boolean(data.isVoided),
    voidedAt: typeof data.voidedAt === 'string' && data.voidedAt ? data.voidedAt : null,
    voidedBy: typeof data.voidedBy === 'string' && data.voidedBy ? data.voidedBy : null,
    voidCorrectionId:
      typeof data.voidCorrectionId === 'string' && data.voidCorrectionId ? data.voidCorrectionId : null,
    voidReason: typeof data.voidReason === 'string' && data.voidReason ? data.voidReason : undefined,
    ledgerStatus:
      typeof data.ledgerStatus === 'string'
        ? (data.ledgerStatus as ErpPaymentItem['ledgerStatus'])
        : undefined,
    editedAt: typeof data.editedAt === 'string' && data.editedAt ? data.editedAt : undefined,
    editedBy: typeof data.editedBy === 'string' && data.editedBy ? data.editedBy : undefined,
    editHistory: Array.isArray(data.editHistory)
      ? (data.editHistory as ErpPaymentItem['editHistory'])
      : undefined,
  };
}

export async function savePaymentToFirestore(
  payment: ErpPaymentItem,
  _appFallback?: ErpApplicationItem
): Promise<ErpPaymentItem> {
  assertAuthenticatedApiSession('save payment');
  recordCloudSyncSuccess();
  emitApiSyncTopic([
    API_SYNC_TOPICS.payments,
    API_SYNC_TOPICS.receipts,
    API_SYNC_TOPICS.invoices,
    API_SYNC_TOPICS.applications,
  ], { transactionId: payment.transactionId });
  return payment;
}

export function subscribePaymentsFromFirestore(
  onData: (payments: ErpPaymentItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('payments', options);
  if (!scope.allowed) {
    reportModuleSyncState('payments', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('payments', { phase: 'loading' });
  return subscribeApiResource<ErpPaymentItem[]>(
    API_SYNC_TOPICS.payments,
    async () => {
      const res = await erpApi.getFinanceLedger();
      return [...(res.data?.payments || [])].sort((a, b) =>
        String(b.recordedAt || '').localeCompare(String(a.recordedAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('payments', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync payments.');
      reportModuleSyncError('payments', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:payments:all' }
  );
}

export function mapFirestoreExpenseDoc(
  docId: string,
  data: Record<string, unknown>
): ErpExpenseItem {
  const voucherNo = String(data.voucherNo || docId);
  const rawStatus = String(data.status || '');
  const status: ErpExpenseItem['status'] =
    rawStatus === 'Pending' || rawStatus === 'Rejected' || rawStatus === 'Reversed'
      ? rawStatus
      : 'Approved';
  return {
    id: typeof data.id === 'number' ? data.id : hashId(voucherNo),
    voucherNo,
    category: String(data.category || 'General'),
    description: String(data.description || ''),
    counterCode: String(data.counterCode || 'COUNTER-2'),
    amount: Number(data.amount ?? 0),
    expenseDate: String(data.expenseDate || timestampToIso(data.createdAt).slice(0, 10)),
    ...(data.paymentMode === 'Cash' || data.paymentMode === 'Bank'
      ? { paymentMode: data.paymentMode }
      : {}),
    ...(typeof data.payrollRunId === 'string' ? { payrollRunId: data.payrollRunId } : {}),
    ...(typeof data.glVoucherNo === 'string' ? { glVoucherNo: data.glVoucherNo } : {}),
    recordedBy: String(data.recordedBy || ''),
    status,
    approvedBy: typeof data.approvedBy === 'string' ? data.approvedBy : null,
    approvedAt: data.approvedAt ? timestampToIso(data.approvedAt) : null,
    rejectedBy: typeof data.rejectedBy === 'string' ? data.rejectedBy : null,
    rejectedAt: data.rejectedAt ? timestampToIso(data.rejectedAt) : null,
    rejectionReason: typeof data.rejectionReason === 'string' ? data.rejectionReason : undefined,
    reversedBy: typeof data.reversedBy === 'string' ? data.reversedBy : null,
    reversedAt: data.reversedAt ? timestampToIso(data.reversedAt) : null,
    reversalReason: typeof data.reversalReason === 'string' ? data.reversalReason : undefined,
    reversalVoucherNo: typeof data.reversalVoucherNo === 'string' ? data.reversalVoucherNo : undefined,
    editedBy: typeof data.editedBy === 'string' ? data.editedBy : null,
    editedAt: data.editedAt ? timestampToIso(data.editedAt) : null,
    createdAt: timestampToIso(data.createdAt),
    updatedAt: data.updatedAt ? timestampToIso(data.updatedAt) : undefined,
  };
}

export async function saveExpenseToFirestore(expense: ErpExpenseItem): Promise<ErpExpenseItem> {
  assertAuthenticatedApiSession('save expense');
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.expenses, API_SYNC_TOPICS.payments], {
    voucherNo: expense.voucherNo,
  });
  return expense;
}

export function subscribeExpensesFromFirestore(
  onData: (expenses: ErpExpenseItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('expenses', options);
  if (!scope.allowed) {
    reportModuleSyncState('expenses', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('expenses', { phase: 'loading' });
  return subscribeApiResource<ErpExpenseItem[]>(
    [API_SYNC_TOPICS.expenses, API_SYNC_TOPICS.payments],
    async () => {
      const res = await erpApi.getFinanceLedger();
      return [...(res.data?.expenses || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('expenses', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync expenses.');
      reportModuleSyncError('expenses', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:expenses:all' }
  );
}

export function mapFirestoreRefundDoc(
  docId: string,
  data: Record<string, unknown>
): ErpRefundItem {
  const refundId = String(data.refundId || docId);
  return {
    id: typeof data.id === 'number' ? data.id : hashId(refundId),
    refundId,
    applicationNo: String(data.applicationNo || ''),
    customerId: String(data.customerId || ''),
    originalTransactionId: String(data.originalTransactionId || ''),
    refundType: (data.refundType as ErpRefundItem['refundType']) || 'Full',
    refundAmount: Number(data.refundAmount ?? 0),
    refundMethod: (data.refundMethod as ErpRefundItem['refundMethod']) || 'Cash',
    refundReason: boundStr(data.refundReason, 300),
    status: (data.status as ErpRefundItem['status']) || 'Pending',
    requestedBy: String(data.requestedBy || ''),
    approvedBy: typeof data.approvedBy === 'string' ? data.approvedBy : null,
    processedBy: typeof data.processedBy === 'string' ? data.processedBy : null,
    createdAt: timestampToIso(data.createdAt),
    processedAt: typeof data.processedAt === 'string' ? data.processedAt : null,
  };
}

export async function saveRefundToFirestore(
  refund: ErpRefundItem,
  _appFallback?: ErpApplicationItem
): Promise<ErpRefundItem> {
  assertAuthenticatedApiSession('save refund');
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.refunds, API_SYNC_TOPICS.payments], {
    refundId: refund.refundId,
  });
  return refund;
}

export function subscribeRefundsFromFirestore(
  onData: (refunds: ErpRefundItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('refunds', options);
  if (!scope.allowed) {
    reportModuleSyncState('refunds', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('refunds', { phase: 'loading' });
  return subscribeApiResource<ErpRefundItem[]>(
    [API_SYNC_TOPICS.refunds, API_SYNC_TOPICS.payments],
    async () => {
      const res = await erpApi.getFinanceLedger();
      return [...(res.data?.refunds || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('refunds', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync refunds.');
      reportModuleSyncError('refunds', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:refunds:all' }
  );
}

export function mapFirestoreDailyCashDoc(
  docId: string,
  data: Record<string, unknown>
): DailyCashClosingRecord {
  const closingCode = String(data.closingCode || docId);
  return {
    id: typeof data.id === 'number' ? data.id : hashId(closingCode),
    closingCode,
    branchId: Number(data.branchId ?? 1),
    counterCode: String(data.counterCode || 'COUNTER-2'),
    closingDate: String(data.closingDate || ''),
    ...(data.entryType === 'OPENING' || data.entryType === 'CLOSING'
      ? { entryType: data.entryType }
      : {}),
    ...(typeof data.accountBalance === 'number' ? { accountBalance: data.accountBalance } : {}),
    ...(typeof data.cashInHand === 'number' ? { cashInHand: data.cashInHand } : {}),
    ...(data.denominationBreakdown && typeof data.denominationBreakdown === 'object'
      ? {
          denominationBreakdown:
            data.denominationBreakdown as DailyCashClosingRecord['denominationBreakdown'],
        }
      : {}),
    openingCash: Number(data.openingCash ?? 0),
    cashReceived: Number(data.cashReceived ?? 0),
    cashExpenses: Number(data.cashExpenses ?? 0),
    expectedCash: Number(data.expectedCash ?? 0),
    actualCashCount: Number(data.actualCashCount ?? 0),
    cashDifference: Number(data.cashDifference ?? 0),
    differenceReason: String(data.differenceReason || ''),
    submittedBy: String(data.submittedBy || ''),
    approvedBy: typeof data.approvedBy === 'string' ? data.approvedBy : null,
    approvalStatus:
      (data.approvalStatus as DailyCashClosingRecord['approvalStatus']) || 'Pending Admin Approval',
    ...(typeof data.isLocked === 'boolean' ? { isLocked: data.isLocked } : {}),
    ...(typeof data.editedBy === 'string' || data.editedBy === null ? { editedBy: data.editedBy } : {}),
    ...(typeof data.editedAt === 'string' || data.editedAt === null ? { editedAt: data.editedAt } : {}),
    ...(typeof data.editReason === 'string' ? { editReason: data.editReason } : {}),
    createdAt: timestampToIso(data.createdAt),
    correctionAudit: Array.isArray(data.correctionAudit)
      ? (data.correctionAudit as DailyCashClosingRecord['correctionAudit'])
      : [],
  };
}

export async function saveDailyCashToFirestore(
  closing: DailyCashClosingRecord
): Promise<DailyCashClosingRecord> {
  assertAuthenticatedApiSession('save daily cash closing');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.dailyCash, { closingCode: closing.closingCode });
  return closing;
}

export function subscribeDailyCashFromFirestore(
  onData: (closings: DailyCashClosingRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('dailyCashClosings', options);
  if (!scope.allowed) {
    reportModuleSyncState('dailyCash', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('dailyCash', { phase: 'loading' });
  return subscribeApiResource<DailyCashClosingRecord[]>(
    API_SYNC_TOPICS.dailyCash,
    async () => {
      const res = await securityRequest<DailyCashClosingRecord[]>('/api/daily-cash');
      return [...(res.data || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('dailyCash', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync daily cash.');
      reportModuleSyncError('dailyCash', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:daily-cash:all' }
  );
}

// ============================================================================
// 3. Products & Inventory
// ============================================================================
export function mapFirestoreProductDoc(
  docId: string,
  data: Record<string, unknown>
): ProductInventoryDoc {
  const sku = String(data.sku || data.productCode || docId);
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    sku,
    productCode: String(data.productCode || sku),
    name: String(data.name || ''),
    category: String(data.category || 'Hardware'),
    hsnSac: String(data.hsnSac || ''),
    gstRatePct: Number(data.gstRatePct ?? 18),
    valuationMethod: String(data.valuationMethod || 'FIFO'),
    sellingPrice: Number(data.sellingPrice ?? 0),
    qtyOnHand: Number(data.qtyOnHand ?? 0),
    avgUnitCost: Number(data.avgUnitCost ?? 0),
    stockValue: Number(data.stockValue ?? 0),
    stockStatus: String(data.stockStatus || data.status || 'in_stock'),
    status: String(data.status || data.stockStatus || 'in_stock'),
    movements: Array.isArray(data.movements) ? data.movements : [],
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export async function saveProductToFirestore(
  product: ProductInventoryDoc
): Promise<ProductInventoryDoc> {
  assertAuthenticatedApiSession('save product');
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.products, API_SYNC_TOPICS.finance], {
    sku: product.sku,
  });
  return product;
}

export function subscribeProductsFromFirestore(
  onData: (products: ProductInventoryDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('products', options);
  if (!scope.allowed) {
    reportModuleSyncState('products', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('products', { phase: 'loading' });
  return subscribeApiResource<ProductInventoryDoc[]>(
    [API_SYNC_TOPICS.products, API_SYNC_TOPICS.finance],
    async () => {
      const res = await financeApi.getProducts();
      return [...((res.data?.products || []) as ProductInventoryDoc[])].sort((a, b) =>
        String(a.sku || '').localeCompare(String(b.sku || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('products', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync products.');
      reportModuleSyncError('products', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:products:all' }
  );
}

// ============================================================================
// 4. Employees & Payroll Runs
// ============================================================================
export function mapFirestoreEmployeeDoc(
  docId: string,
  data: Record<string, unknown>
): EmployeePayrollDoc {
  const empId = String(data.empId || docId);
  const rawPhotoUrl = typeof data.photoUrl === 'string' ? data.photoUrl.trim() : '';
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    id: typeof data.id === 'number' ? data.id : hashId(empId),
    empId,
    fullName: String(data.fullName || ''),
    designation: String(data.designation || 'Operator'),
    department: String(data.department || 'Operations'),
    mobile: String(data.mobile || ''),
    basicSalary: Number(data.basicSalary ?? 0),
    hra: Number(data.hra ?? 0),
    allowances: Number(data.allowances ?? 0),
    pfDeduction: Number(data.pfDeduction ?? 0),
    tdsDeduction: Number(data.tdsDeduction ?? 0),
    netSalary: Number(data.netSalary ?? 0),
    joiningDate: typeof data.joiningDate === 'string' ? data.joiningDate : '',
    photoStoragePath:
      typeof data.photoStoragePath === 'string' && data.photoStoragePath.trim()
        ? data.photoStoragePath.trim()
        : undefined,
    photoUrl: /^(https:\/\/|\/api\/erp\/storage\/files\/)/i.test(rawPhotoUrl)
      ? rawPhotoUrl
      : undefined,
    status: (data.status as EmployeePayrollDoc['status']) || 'Active',
    createdBy: String(data.createdBy || ''),
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export async function saveEmployeeToFirestore(
  emp: EmployeePayrollDoc
): Promise<EmployeePayrollDoc> {
  assertAuthenticatedApiSession('save employee');
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.employees, API_SYNC_TOPICS.finance], {
    empId: emp.empId,
  });
  return emp;
}

export function subscribeEmployeesFromFirestore(
  onData: (employees: EmployeePayrollDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('employees', options);
  if (!scope.allowed) {
    reportModuleSyncState('employees', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('employees', { phase: 'loading' });
  return subscribeApiResource<EmployeePayrollDoc[]>(
    [API_SYNC_TOPICS.employees, API_SYNC_TOPICS.finance],
    async () => {
      const res = await financeApi.getEmployees();
      return [...((res.data?.employees || []) as EmployeePayrollDoc[])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('employees', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync employees.');
      reportModuleSyncError('employees', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:employees:all' }
  );
}

export function mapFirestorePayrollRunDoc(
  docId: string,
  data: Record<string, unknown>
): PayrollRunDoc {
  const runId = String(data.runId || docId);
  const totalGross = Number(data.totalGross ?? data.grossTotal ?? 0);
  const totalPf = Number(data.totalPf ?? 0);
  const totalTds = Number(data.totalTds ?? 0);
  const totalNet = Number(data.totalNet ?? data.netPayableTotal ?? 0);
  const totalDeductions =
    data.totalDeductions !== undefined
      ? Number(data.totalDeductions)
      : totalPf + totalTds || Math.max(0, totalGross - totalNet);
  return {
    id: typeof data.id === 'number' ? data.id : hashId(runId),
    runId,
    monthCode: String(data.monthCode || ''),
    voucherNo: String(data.voucherNo || ''),
    ...(data.paymentMode === 'Cash' || data.paymentMode === 'Bank'
      ? { paymentMode: data.paymentMode }
      : {}),
    ...(typeof data.expenseVoucherNo === 'string' ? { expenseVoucherNo: data.expenseVoucherNo } : {}),
    ...(typeof data.runDate === 'string' ? { runDate: data.runDate } : {}),
    employeeCount: Number(data.employeeCount ?? 0),
    grossTotal: totalGross,
    totalDeductions,
    netPayableTotal: totalNet,
    totalGross,
    totalPf,
    totalTds,
    totalNet,
    slips: Array.isArray(data.slips) ? data.slips : [],
    status: (data.status as PayrollRunDoc['status']) || 'POSTED',
    postedBy: String(data.postedBy || data.processedBy || ''),
    createdAt: timestampToIso(data.createdAt),
  };
}

export async function savePayrollRunToFirestore(run: PayrollRunDoc): Promise<PayrollRunDoc> {
  assertAuthenticatedApiSession('save payroll run');
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.payroll, API_SYNC_TOPICS.finance], {
    runId: run.runId,
  });
  return run;
}

export function subscribePayrollRunsFromFirestore(
  onData: (runs: PayrollRunDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('payrollRuns', options);
  if (!scope.allowed) {
    reportModuleSyncState('payrollRuns', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('payrollRuns', { phase: 'loading' });
  return subscribeApiResource<PayrollRunDoc[]>(
    [API_SYNC_TOPICS.payroll, API_SYNC_TOPICS.finance],
    async () => {
      const res = await financeApi.getEmployees();
      return [...((res.data?.payrollRuns || []) as PayrollRunDoc[])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('payrollRuns', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync payroll runs.');
      reportModuleSyncError('payrollRuns', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:payroll-runs:all' }
  );
}

// ============================================================================
// 5. Customer Feedback & Testimonials
// ============================================================================
export function mapFirestoreFeedbackDoc(
  docId: string,
  data: Record<string, unknown>
): FeedbackRecord {
  const feedbackNo = String(data.feedbackNo || docId);
  const reviewed = Boolean(data.reviewed);
  const rawStatus = String(data.status || (reviewed ? 'Reviewed' : 'Submitted'));
  return {
    id: String(data.id || feedbackNo),
    feedbackNo,
    customerId: typeof data.customerId === 'string' && data.customerId ? data.customerId : undefined,
    customerName: String(data.customerName || ''),
    mobile: String(data.mobile || ''),
    whatsapp: String(data.whatsapp || data.mobile || ''),
    serviceId: typeof data.serviceId === 'string' && data.serviceId ? data.serviceId : undefined,
    serviceName: String(data.serviceName || 'General Service'),
    invoiceNo: typeof data.invoiceNo === 'string' && data.invoiceNo ? data.invoiceNo : undefined,
    applicationNo: typeof data.applicationNo === 'string' && data.applicationNo ? data.applicationNo : undefined,
    cscOrderId: typeof data.cscOrderId === 'string' && data.cscOrderId ? data.cscOrderId : undefined,
    serviceCompletionDate:
      typeof data.serviceCompletionDate === 'string' && data.serviceCompletionDate
        ? data.serviceCompletionDate
        : undefined,
    rating: Number(data.rating ?? 10),
    comments: String(data.comments || ''),
    testimonialConsent: Boolean(data.testimonialConsent),
    reviewed,
    status: rawStatus === 'Hidden' ? 'Hidden' : rawStatus === 'Reviewed' ? 'Reviewed' : 'Submitted',
    isPrivate: data.isPrivate !== false,
    allowAdminEdit: Boolean(data.allowAdminEdit),
    internalRemarks:
      typeof data.internalRemarks === 'string' ? data.internalRemarks : undefined,
    createdAt: timestampToIso(data.createdAt),
    updatedAt: data.updatedAt ? timestampToIso(data.updatedAt) : undefined,
  };
}

export async function saveFeedbackToFirestore(feedback: FeedbackRecord): Promise<FeedbackRecord> {
  assertAuthenticatedApiSession('save feedback');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.feedbacks, { feedbackNo: feedback.feedbackNo });
  return feedback;
}

export function subscribeFeedbacksFromFirestore(
  onData: (feedbacks: FeedbackRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('feedbacks', options);
  if (!scope.allowed) {
    reportModuleSyncState('feedbacks', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('feedbacks', { phase: 'loading' });
  return subscribeApiResource<FeedbackRecord[]>(
    API_SYNC_TOPICS.feedbacks,
    async () => {
      const res = await erpApi.listFeedback();
      return [...(res.data || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('feedbacks', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync feedbacks.');
      reportModuleSyncError('feedbacks', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:feedbacks:all' }
  );
}

// ============================================================================
// 6. Master Settings & User UI Preferences
// ============================================================================
export async function saveMasterSettingsToFirestore(
  _overview: Partial<MasterSettingsOverview>
): Promise<void> {
  assertAuthenticatedApiSession('save master settings');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.masterSettings);
}

export async function saveUserUiPrefsToFirestore(prefs: {
  userLanguage?: LanguageCode;
  appearanceTheme?: ThemeMode;
}): Promise<void> {
  if (!hasActiveApiSession()) return;
  try {
    await securityRequest('/api/master-settings/ui-prefs', {
      method: 'PUT',
      body: JSON.stringify({
        ...(prefs.userLanguage ? { lang: prefs.userLanguage } : {}),
        ...(prefs.appearanceTheme ? { theme: prefs.appearanceTheme } : {}),
      }),
    });
    recordCloudSyncSuccess();
    emitApiSyncTopic(API_SYNC_TOPICS.masterSettings);
  } catch {
    // Keep UI prefs responsive without throwing on non-critical preference sync
  }
}

export function subscribeMasterSettingsFromFirestore(
  onData: (overview: Partial<MasterSettingsOverview> | null) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('settings_master', options);
  if (!scope.allowed || scope.scope === 'SELF_UID') {
    reportModuleSyncState('settings', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('settings', { phase: 'loading' });
  return subscribeApiResource<Partial<MasterSettingsOverview> | null>(
    API_SYNC_TOPICS.masterSettings,
    async () => {
      const res = await securityRequest<Partial<MasterSettingsOverview>>('/api/master-settings/overview');
      return res.data ?? null;
    },
    (overview) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('settings', {
        phase: overview ? 'ready' : 'empty',
        count: overview ? 1 : 0,
      });
      onData(overview);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync master settings.');
      reportModuleSyncError('settings', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:master-settings:overview' }
  );
}

// ============================================================================
// 7. Consent-Gated Notifications
// ============================================================================
export interface NotificationCloudRecord extends ErpNotificationDispatchItem {
  notificationId: string;
  recipientUid?: string;
  recipientUserId?: string;
  isRead: boolean;
  readAt?: string | null;
  createdByUid?: string;
}

function mapApiNotificationRecord(
  n: ErpNotificationDispatchItem & {
    notificationId?: string;
    recipientUid?: string;
    recipientUserId?: string;
    isRead?: boolean;
    readAt?: string | null;
    createdByUid?: string;
  }
): NotificationCloudRecord {
  const numericId = Number(n.id);
  const readAt = typeof n.readAt === 'string' && n.readAt ? n.readAt : null;
  return {
    ...n,
    id: Number.isFinite(numericId) ? numericId : Date.now(),
    notificationId: String(n.notificationId || `NOTIF-${n.id}`),
    isRead: Boolean(n.isRead || readAt),
    readAt,
  };
}

export async function saveNotificationToFirestore(
  item: ErpNotificationDispatchItem & {
    notificationId?: string;
    recipientUid?: string;
    recipientUserId?: string;
  }
): Promise<NotificationCloudRecord> {
  assertAuthenticatedApiSession('save notification');
  const mapped = mapApiNotificationRecord(item);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.notifications, { notificationId: mapped.notificationId });
  return mapped;
}

export async function markNotificationReadInFirestore(
  notificationId: string,
  _readAtIso = new Date().toISOString()
): Promise<void> {
  assertAuthenticatedApiSession('mark notification as read');
  const safeId = String(notificationId || '').trim();
  if (!safeId) return;
  await erpApi.markNotificationRead(safeId);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.notifications, { notificationId: safeId });
}

export async function markAllNotificationsReadInFirestore(
  notificationIds: string[],
  _readAtIso = new Date().toISOString()
): Promise<void> {
  assertAuthenticatedApiSession('mark notifications as read');
  if (!notificationIds.length) return;
  await erpApi.markAllNotificationsRead();
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.notifications, { markedAll: true });
}

export function subscribeNotificationsFromFirestore(
  onData: (items: NotificationCloudRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('notifications', options);
  if (!scope.allowed) {
    reportModuleSyncState('notifications', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('notifications', { phase: 'loading' });
  return subscribeApiResource<NotificationCloudRecord[]>(
    API_SYNC_TOPICS.notifications,
    async () => {
      const res = await erpApi.listNotifications();
      return (res.data || [])
        .map((n) => mapApiNotificationRecord(n as NotificationCloudRecord))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('notifications', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync notifications.');
      reportModuleSyncError('notifications', error);
      if (onError) onError(error);
    },
    { resourceKey: 'erp:notifications:all' }
  );
}

export * from './erpLedgerFirestore';
