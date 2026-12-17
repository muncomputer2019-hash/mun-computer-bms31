/**
 * Shared Payment Recovery, Due Management, Promise Date & Reconciliation Engine.
 * Pure TypeScript module with zero runtime dependencies — safe on both Node server & browser.
 */

export type RecoveryPaymentStatus = 'Due' | 'Partial Paid' | 'Fully Paid';

export type PaymentEntryKind =
  | 'PAYMENT'
  | 'REVERSAL'
  | 'ADJUSTMENT'
  | 'REFUND_ADJUSTMENT';

export type RecoveryVerificationStatus =
  | 'Confirmed'
  | 'Pending Verification'
  | 'Rejected'
  | 'Reversed'
  | 'Voided'
  | 'Adjustment';

export type FollowUpStatus =
  | 'Upcoming'
  | 'Due Today'
  | 'Overdue'
  | 'Contacted'
  | 'Customer Promised Payment'
  | 'Payment Received'
  | 'Follow-up Rescheduled'
  | 'No Response'
  | 'Disputed'
  | 'Closed';

export const ALL_FOLLOW_UP_STATUSES: readonly FollowUpStatus[] = [
  'Upcoming',
  'Due Today',
  'Overdue',
  'Contacted',
  'Customer Promised Payment',
  'Payment Received',
  'Follow-up Rescheduled',
  'No Response',
  'Disputed',
  'Closed',
] as const;

export const PROMISE_QUICK_DAYS = [1, 2, 3, 5, 7, 10, 15, 30] as const;

export type ContactMethod =
  | 'Phone Call'
  | 'WhatsApp'
  | 'SMS'
  | 'In-Person'
  | 'Email'
  | 'Other';

export type ReminderEventKind =
  | 'UPCOMING'
  | 'DUE_TODAY'
  | 'OVERDUE'
  | 'NEXT_FOLLOW_UP'
  | 'RESCHEDULED';

export type ReportFilterBucket =
  | 'all'
  | 'today'
  | 'tomorrow'
  | 'next_7_days'
  | 'next_15_days'
  | 'next_30_days'
  | 'overdue'
  | 'due'
  | 'partial_paid'
  | 'fully_paid'
  | 'due_customers'
  | 'promised_pending'
  | 'followups_today'
  | 'followups_completed'
  | 'no_response'
  | 'disputed';

export type ReportSortMode =
  | 'highest_due'
  | 'oldest_due'
  | 'nearest_promise'
  | 'most_overdue'
  | 'next_follow_up';

export interface MinimalPaymentTxn {
  transactionId?: string;
  receiptNo?: string;
  applicationNo?: string;
  customerId?: string;
  amount: number;
  signedAmount?: number;
  entryKind?: PaymentEntryKind;
  verificationStatus?: string;
  isReversed?: boolean;
  isVoided?: boolean;
  isDuplicate?: boolean;
  linkedTransactionId?: string;
  refundId?: string;
  paymentMethod?: string;
  recordedAt?: string;
}

export interface MinimalRefundTxn {
  refundId?: string;
  applicationNo?: string;
  refundAmount: number;
  status?: string;
}

export interface PaymentCorrectionRecord {
  correctionId: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  previousStatus: RecoveryPaymentStatus;
  newStatus: RecoveryPaymentStatus;
  previousPaidAmount: number;
  correctedPaidAmount: number;
  previousRemainingDue: number;
  newRemainingDue: number;
  netPayable: number;
  deltaAmount: number;
  correctionType:
    | 'FULL_REVERSAL'
    | 'PARTIAL_REVERSAL'
    | 'ADJUSTMENT_DOWN'
    | 'ADJUSTMENT_UP'
    | 'RECORDED_PAYMENT'
    | 'STATUS_RECONCILED';
  linkedTransactionIds: string[];
  reason: string;
  adminUserId: string;
  adminName: string;
  adminRole: string;
  idempotencyKey?: string;
  promiseDate?: string;
  nextFollowUpDate?: string;
  createdAt: string;
}

export interface CustomerPromiseRecord {
  promiseId: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  remainingDueAtPromise: number;
  previousPromisedDate: string | null;
  promisedPaymentDate: string;
  nextFollowUpDate: string | null;
  quickDaysSelected?: number | null;
  extensionReason?: string;
  notes: string;
  assignedUserId: string;
  assignedUserName: string;
  status: 'Active' | 'Rescheduled' | 'Fulfilled' | 'Cancelled' | 'Overdue';
  source?: 'manual' | 'correction' | 'followup';
  syncNextFollowUp?: boolean;
  setBy?: string;
  setAt?: string;
  createdBy: string;
  createdAt: string;
}

export interface FollowUpHistoryEntry {
  entryId: string;
  timestamp: string;
  actorUserId: string;
  actorName: string;
  actorRole: string;
  contactMethod: ContactMethod;
  previousStatus: FollowUpStatus | null;
  newStatus: FollowUpStatus;
  previousPromisedDate?: string | null;
  newPromisedDate?: string | null;
  previousNextFollowUpDate?: string | null;
  newNextFollowUpDate?: string | null;
  notes: string;
  customerResponse?: string;
  extensionReason?: string;
  verifiedPaymentTxnId?: string;
}

export interface PaymentFollowUpRecord {
  followUpId: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  customerMobile: string;
  totalPayable: number;
  cumulativePaid: number;
  remainingDue: number;
  previousPromisedDate: string | null;
  currentPromisedDate: string | null;
  lastContactDate: string | null;
  nextFollowUpDate: string | null;
  contactMethod: ContactMethod;
  notes: string;
  assignedUserId: string;
  assignedUserName: string;
  status: FollowUpStatus;
  closedAt?: string | null;
  closedReason?: string | null;
  reopenedAt?: string | null;
  history: FollowUpHistoryEntry[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReminderEventRecord {
  reminderId: string;
  eventKey: string;
  kind: ReminderEventKind;
  applicationNo: string;
  customerId: string;
  customerName: string;
  customerMobile: string;
  remainingDue: number;
  targetDate: string; // YYYY-MM-DD (Asia/Kolkata)
  assignedUserId: string;
  channel: 'IN_APP' | 'SMS' | 'WHATSAPP';
  deliveryStatus: 'Delivered' | 'Pending Provider' | 'Skipped (No Consent)' | 'Not Configured' | 'Cancelled' | 'Failed';
  message: string;
  cancelledReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAuditLogRecord {
  auditId: string;
  applicationNo: string;
  customerId: string;
  action:
    | 'PAYMENT_RECORDED'
    | 'PAYMENT_CORRECTED'
    | 'PAYMENT_REVERSED'
    | 'PROMISE_SET'
    | 'PROMISE_RESCHEDULED'
    | 'FOLLOW_UP_CREATED'
    | 'FOLLOW_UP_ENTRY_ADDED'
    | 'FOLLOW_UP_CLOSED'
    | 'FOLLOW_UP_REOPENED'
    | 'REMINDER_TRIGGERED'
    | 'REMINDER_CANCELLED'
    | 'RECONCILIATION_COMPLETED'
    | 'REPORT_EXPORTED'
    | 'DISCOUNT_APPROVED'
    | 'DISCOUNT_ADJUSTED'
    | 'ZERO_PAYABLE_SETTLED';
  actorUserId: string;
  actorName: string;
  actorRole: string;
  summary: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface ComputedPaymentState {
  netPayable: number;
  grossPaid: number;
  reversedAmount: number;
  refundedAmount: number;
  cumulativePaid: number;
  remainingDue: number;
  paymentStatus: RecoveryPaymentStatus;
  hasValidPayment: boolean;
  validPaymentCount: number;
  excludedTransactionCount: number;
}

export interface DueRecoveryRow {
  applicationNo: string;
  customerId: string;
  customerName: string;
  mobileNumber: string;
  serviceName: string;
  createdAt: string;
  totalPayable: number;
  cumulativePaid: number;
  remainingDue: number;
  paymentStatus: RecoveryPaymentStatus;
  paymentStatusDisplay?: string;
  isZeroPayableSettled?: boolean;
  promisedPaymentDate: string | null;
  previousPromisedDate: string | null;
  daysRemaining: number | null;
  daysOverdue: number;
  lastFollowUpDate: string | null;
  nextFollowUpDate: string | null;
  followUpStatus: FollowUpStatus | 'None';
  followUpId: string | null;
  assignedUserId: string | null;
  assignedUserName: string | null;
  isDisputed: boolean;
  isNoResponse: boolean;
  paymentMethodsUsed: string[];
}

export interface DueRecoverySummary {
  totalOutstandingAmount: number;
  totalDueCustomers: number;
  dueToday: number;
  dueThisWeek: number;
  upcomingPayments: number;
  overduePayments: number;
  promisedPaymentsPending: number;
  followUpsScheduledToday: number;
  followUpsCompleted: number;
  noResponseCustomers: number;
  disputedPayments: number;
  asOfDateKolkata: string;
}

export interface CustomerRecoverySummary {
  customerId: string;
  customerName: string;
  mobileNumber: string;
  totalApplications: number;
  totalBilling: number;
  cumulativePaid: number;
  totalBalanceDue: number;
  dueApplications: number;
  partialPaidApplications: number;
  fullyPaidApplications: number;
  nextPromisedPaymentDate: string | null;
  upcomingFollowUps: number;
  overdueFollowUps: number;
  applications: DueRecoveryRow[];
}

function toPaise(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100);
}

function fromPaise(paise: number): number {
  if (!Number.isFinite(paise)) return 0;
  return Math.round(paise) / 100;
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return fromPaise(toPaise(value));
}

/**
 * Normalizes any legacy payment status label to canonical recovery statuses.
 */
export function normalizePaymentStatus(raw?: string | null): RecoveryPaymentStatus {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'fully paid' || s === 'paid' || s === 'settled') return 'Fully Paid';
  if (s === 'partial paid' || s === 'partially paid' || s === 'partial') return 'Partial Paid';
  return 'Due';
}

/**
 * Returns YYYY-MM-DD in Asia/Kolkata calendar time.
 */
export function getKolkataDateStr(input?: Date | string | number | null): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const d =
    input instanceof Date
      ? input
      : input !== undefined && input !== null && input !== ''
        ? new Date(input)
        : new Date();
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(safe);
  const y = parts.find((p) => p.type === 'year')?.value || '1970';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${day}`;
}

export function isValidIsoDateStr(value?: string | null): value is string {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Pure calendar day addition in Asia/Kolkata (e.g., 2026-12-15 + 7 => 2026-12-22).
 */
export function addKolkataDays(startDateStr: string, days: number): string {
  const base = isValidIsoDateStr(startDateStr)
    ? startDateStr.trim()
    : getKolkataDateStr(startDateStr);
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.trunc(days)));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Returns (toDateStr - fromDateStr) in whole calendar days.
 * Positive if toDateStr is in the future relative to fromDateStr.
 */
export function diffKolkataDays(fromDateStr: string, toDateStr: string): number {
  const from = isValidIsoDateStr(fromDateStr)
    ? fromDateStr.trim()
    : getKolkataDateStr(fromDateStr);
  const to = isValidIsoDateStr(toDateStr)
    ? toDateStr.trim()
    : getKolkataDateStr(toDateStr);
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  const toUtc = Date.UTC(ty, tm - 1, td);
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

/**
 * Returns the signed monetary effect of a single payment transaction on cumulative paid.
 * Excludes reversed, voided, duplicate, rejected, or pending transactions.
 */
export function getEffectivePaymentDelta(txn: MinimalPaymentTxn): number {
  if (!txn) return 0;
  if (txn.isVoided || txn.isDuplicate) return 0;

  const kind: PaymentEntryKind = txn.entryKind || 'PAYMENT';
  const status = String(txn.verificationStatus || 'Confirmed').trim();
  const magnitude = Math.abs(Number(txn.amount) || 0);
  if (magnitude <= 0 && !Number.isFinite(Number(txn.signedAmount))) return 0;

  if (kind === 'PAYMENT') {
    if (txn.isReversed) return 0;
    if (status !== 'Confirmed') return 0;
    return roundMoney(magnitude);
  }

  // Reversal / adjustment / refund adjustment entries must only count if not voided/rejected/duplicate.
  if (status === 'Rejected' || status === 'Voided' || status === 'Pending Verification') {
    return 0;
  }
  if (typeof txn.signedAmount === 'number' && Number.isFinite(txn.signedAmount)) {
    return roundMoney(txn.signedAmount);
  }
  // Default REVERSAL / REFUND_ADJUSTMENT reduce cumulative paid.
  return roundMoney(-magnitude);
}

/**
 * Canonical financial balance calculation for one application.
 * Never counts reversed, voided, duplicate, rejected, or pending transactions.
 */
export function computeApplicationPaymentState(
  netPayableRaw: number,
  payments: readonly MinimalPaymentTxn[],
  refunds: readonly MinimalRefundTxn[] = []
): ComputedPaymentState {
  const netPayablePaise = Math.max(0, toPaise(Number(netPayableRaw) || 0));
  const netPayable = fromPaise(netPayablePaise);
  let grossPaidPaise = 0;
  let adjustmentSignedPaise = 0;
  let validPaymentCount = 0;
  let excludedTransactionCount = 0;
  const accountedRefundIds = new Set<string>();
  const seenTxnIds = new Set<string>();

  for (const p of payments || []) {
    if (!p) continue;
    const tid = p.transactionId ? String(p.transactionId) : '';
    if (tid && seenTxnIds.has(tid)) {
      excludedTransactionCount += 1;
      continue;
    }
    if (tid) seenTxnIds.add(tid);

    const kind: PaymentEntryKind = p.entryKind || 'PAYMENT';
    const deltaPaise = toPaise(getEffectivePaymentDelta(p));

    if (kind === 'PAYMENT') {
      if (deltaPaise > 0) {
        grossPaidPaise += deltaPaise;
        validPaymentCount += 1;
      } else {
        excludedTransactionCount += 1;
      }
      continue;
    }

    if (p.refundId) accountedRefundIds.add(String(p.refundId));
    if (deltaPaise !== 0) {
      adjustmentSignedPaise += deltaPaise;
    } else {
      excludedTransactionCount += 1;
    }
  }

  let unlinkedRefundPaise = 0;
  for (const r of refunds || []) {
    if (!r) continue;
    if (String(r.status || '') !== 'Processed') continue;
    if (r.refundId && accountedRefundIds.has(String(r.refundId))) continue;
    unlinkedRefundPaise += Math.max(0, toPaise(Number(r.refundAmount) || 0));
  }

  const netBeforeClampPaise = grossPaidPaise + adjustmentSignedPaise - unlinkedRefundPaise;
  const cumulativePaidPaise = Math.max(0, netBeforeClampPaise);
  const cumulativePaid = fromPaise(cumulativePaidPaise);
  const reversedAmount = fromPaise(Math.max(0, -adjustmentSignedPaise));
  const refundAdjPaise = (payments || [])
    .filter((p) => p && p.entryKind === 'REFUND_ADJUSTMENT' && !p.isVoided && !p.isDuplicate)
    .reduce((sum, p) => sum + Math.abs(toPaise(Number(p.signedAmount ?? p.amount) || 0)), 0);
  const refundedAmount = fromPaise(unlinkedRefundPaise + refundAdjPaise);
  const remainingDuePaise = Math.max(0, netPayablePaise - cumulativePaidPaise);
  const remainingDue = fromPaise(remainingDuePaise);

  let paymentStatus: RecoveryPaymentStatus;
  if (netPayablePaise === 0 || remainingDuePaise === 0) {
    paymentStatus = 'Fully Paid';
  } else if (cumulativePaidPaise === 0) {
    paymentStatus = 'Due';
  } else {
    paymentStatus = 'Partial Paid';
  }

  return {
    netPayable,
    grossPaid: fromPaise(grossPaidPaise),
    reversedAmount,
    refundedAmount,
    cumulativePaid,
    remainingDue,
    paymentStatus,
    hasValidPayment: cumulativePaidPaise > 0,
    validPaymentCount,
    excludedTransactionCount,
  };
}

/**
 * Computes effective follow-up status on a given Asia/Kolkata date without mutating history.
 */
export function resolveEffectiveFollowUpStatus(
  followUp: Pick<PaymentFollowUpRecord, 'status' | 'currentPromisedDate' | 'nextFollowUpDate'> | null | undefined,
  remainingDue: number,
  todayKolkata: string
): FollowUpStatus | 'None' {
  if (remainingDue <= 0.009) {
    if (!followUp) return 'None';
    return followUp.status === 'Payment Received' ? 'Payment Received' : 'Closed';
  }
  if (!followUp) return 'None';
  if (
    followUp.status === 'Closed' ||
    followUp.status === 'Disputed' ||
    followUp.status === 'No Response' ||
    followUp.status === 'Contacted'
  ) {
    return followUp.status;
  }
  const target = followUp.currentPromisedDate || followUp.nextFollowUpDate;
  if (target && isValidIsoDateStr(target)) {
    const diff = diffKolkataDays(todayKolkata, target);
    if (diff < 0) return 'Overdue';
    if (diff === 0) return 'Due Today';
  }
  return followUp.status;
}

export function buildDueRecoverySummary(
  rows: readonly DueRecoveryRow[],
  todayKolkata: string = getKolkataDateStr()
): DueRecoverySummary {
  const dueCustomerIds = new Set<string>();
  const noResponseIds = new Set<string>();
  let totalOutstandingPaise = 0;
  let dueToday = 0;
  let dueThisWeek = 0;
  let upcomingPayments = 0;
  let overduePayments = 0;
  let promisedPaymentsPending = 0;
  let followUpsScheduledToday = 0;
  let followUpsCompleted = 0;
  let disputedPayments = 0;

  for (const row of rows) {
    const remainingPaise = toPaise(row.remainingDue);
    if (remainingPaise > 0) {
      totalOutstandingPaise += remainingPaise;
      dueCustomerIds.add(row.customerId);
    }

    if (row.isDisputed) disputedPayments += 1;
    if (row.isNoResponse && remainingPaise > 0) noResponseIds.add(row.customerId);

    if (row.followUpStatus === 'Closed' || row.followUpStatus === 'Payment Received') {
      followUpsCompleted += 1;
    }

    if (row.nextFollowUpDate === todayKolkata && remainingPaise > 0 && row.followUpStatus !== 'Closed') {
      followUpsScheduledToday += 1;
    }

    if (remainingPaise > 0) {
      const targetDueDate = row.promisedPaymentDate || row.nextFollowUpDate;
      if (targetDueDate && isValidIsoDateStr(targetDueDate)) {
        const weekDiff = diffKolkataDays(todayKolkata, targetDueDate);
        if (weekDiff >= 0 && weekDiff <= 7) {
          dueThisWeek += 1;
        }
      }
      if (row.promisedPaymentDate && isValidIsoDateStr(row.promisedPaymentDate)) {
        const diff = diffKolkataDays(todayKolkata, row.promisedPaymentDate);
        if (diff < 0) {
          overduePayments += 1;
        } else if (diff === 0) {
          dueToday += 1;
          promisedPaymentsPending += 1;
        } else {
          upcomingPayments += 1;
          promisedPaymentsPending += 1;
        }
      } else if (row.followUpStatus === 'Overdue') {
        overduePayments += 1;
      } else if (row.followUpStatus === 'Due Today') {
        dueToday += 1;
      }
    }
  }

  return {
    totalOutstandingAmount: fromPaise(totalOutstandingPaise),
    totalDueCustomers: dueCustomerIds.size,
    dueToday,
    dueThisWeek,
    upcomingPayments,
    overduePayments,
    promisedPaymentsPending,
    followUpsScheduledToday,
    followUpsCompleted,
    noResponseCustomers: noResponseIds.size,
    disputedPayments,
    asOfDateKolkata: todayKolkata,
  };
}

export function filterDueRecoveryRows(
  rows: readonly DueRecoveryRow[],
  options: {
    bucket?: ReportFilterBucket;
    customerId?: string;
    applicationNo?: string;
    assignedUser?: string;
    followUpStatus?: string;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
    todayKolkata?: string;
  }
): DueRecoveryRow[] {
  const today = options.todayKolkata || getKolkataDateStr();
  const bucket = options.bucket || 'all';
  const search = (options.search || '').trim().toLowerCase();
  const custFilter = (options.customerId || '').trim().toLowerCase();
  const appFilter = (options.applicationNo || '').trim().toLowerCase();
  const assignedFilter = (options.assignedUser || '').trim().toLowerCase();
  const statusFilter = (options.followUpStatus || '').trim().toLowerCase();
  const from = isValidIsoDateStr(options.dateFrom) ? options.dateFrom.trim() : null;
  const to = isValidIsoDateStr(options.dateTo) ? options.dateTo.trim() : null;

  return rows.filter((r) => {
    if (custFilter && r.customerId.toLowerCase() !== custFilter) return false;
    if (appFilter && r.applicationNo.toLowerCase() !== appFilter) return false;
    if (assignedFilter) {
      const uid = String(r.assignedUserId || '').toLowerCase();
      const uname = String(r.assignedUserName || '').toLowerCase();
      if (uid !== assignedFilter && !uname.includes(assignedFilter)) return false;
    }
    if (statusFilter && statusFilter !== 'all' && r.followUpStatus.toLowerCase() !== statusFilter) {
      return false;
    }
    if (from || to) {
      const refDate = r.promisedPaymentDate || r.nextFollowUpDate || getKolkataDateStr(r.createdAt);
      if (from && refDate < from) return false;
      if (to && refDate > to) return false;
    }
    if (search) {
      const hay = `${r.customerName} ${r.customerId} ${r.mobileNumber} ${r.applicationNo} ${r.serviceName}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }

    switch (bucket) {
      case 'all':
        return true;
      case 'due_customers':
        return r.remainingDue > 0.009;
      case 'due':
        return r.paymentStatus === 'Due' && r.remainingDue > 0.009;
      case 'partial_paid':
        return r.paymentStatus === 'Partial Paid' && r.remainingDue > 0.009;
      case 'fully_paid':
        return r.paymentStatus === 'Fully Paid';
      case 'overdue':
        return (
          r.remainingDue > 0.009 &&
          ((r.promisedPaymentDate && diffKolkataDays(today, r.promisedPaymentDate) < 0) ||
            r.followUpStatus === 'Overdue')
        );
      case 'today':
        return (
          r.remainingDue > 0.009 &&
          (r.promisedPaymentDate === today || r.nextFollowUpDate === today)
        );
      case 'tomorrow': {
        const tom = addKolkataDays(today, 1);
        return (
          r.remainingDue > 0.009 &&
          (r.promisedPaymentDate === tom || r.nextFollowUpDate === tom)
        );
      }
      case 'next_7_days': {
        if (r.remainingDue <= 0.009) return false;
        const d = r.promisedPaymentDate || r.nextFollowUpDate;
        if (!d || !isValidIsoDateStr(d)) return false;
        const diff = diffKolkataDays(today, d);
        return diff >= 0 && diff <= 7;
      }
      case 'next_15_days': {
        if (r.remainingDue <= 0.009) return false;
        const d = r.promisedPaymentDate || r.nextFollowUpDate;
        if (!d || !isValidIsoDateStr(d)) return false;
        const diff = diffKolkataDays(today, d);
        return diff >= 0 && diff <= 15;
      }
      case 'next_30_days': {
        if (r.remainingDue <= 0.009) return false;
        const d = r.promisedPaymentDate || r.nextFollowUpDate;
        if (!d || !isValidIsoDateStr(d)) return false;
        const diff = diffKolkataDays(today, d);
        return diff >= 0 && diff <= 30;
      }
      case 'promised_pending':
        return (
          r.remainingDue > 0.009 &&
          Boolean(r.promisedPaymentDate && diffKolkataDays(today, r.promisedPaymentDate) >= 0)
        );
      case 'followups_today':
        return (
          r.remainingDue > 0.009 &&
          r.nextFollowUpDate === today &&
          r.followUpStatus !== 'Closed'
        );
      case 'followups_completed':
        return r.followUpStatus === 'Closed' || r.followUpStatus === 'Payment Received';
      case 'no_response':
        return r.isNoResponse && r.remainingDue > 0.009;
      case 'disputed':
        return r.isDisputed;
      default:
        return true;
    }
  });
}

export function sortDueRecoveryRows(
  rows: readonly DueRecoveryRow[],
  sortBy: ReportSortMode = 'highest_due'
): DueRecoveryRow[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    switch (sortBy) {
      case 'highest_due':
        return b.remainingDue - a.remainingDue || b.daysOverdue - a.daysOverdue;
      case 'oldest_due':
        return (
          (a.remainingDue > 0 ? 0 : 1) - (b.remainingDue > 0 ? 0 : 1) ||
          a.createdAt.localeCompare(b.createdAt)
        );
      case 'nearest_promise': {
        const pa = a.promisedPaymentDate || '9999-12-31';
        const pb = b.promisedPaymentDate || '9999-12-31';
        return pa.localeCompare(pb) || b.remainingDue - a.remainingDue;
      }
      case 'most_overdue':
        return b.daysOverdue - a.daysOverdue || b.remainingDue - a.remainingDue;
      case 'next_follow_up': {
        const fa = a.nextFollowUpDate || '9999-12-31';
        const fb = b.nextFollowUpDate || '9999-12-31';
        return fa.localeCompare(fb) || b.remainingDue - a.remainingDue;
      }
      default:
        return b.remainingDue - a.remainingDue;
    }
  });
  return copy;
}

/**
 * Aggregates a single customer strictly by customerId without double counting.
 */
export function buildCustomerRecoverySummary(
  customerId: string,
  customerName: string,
  mobileNumber: string,
  allRows: readonly DueRecoveryRow[]
): CustomerRecoverySummary {
  const matching = allRows.filter((r) => r.customerId === customerId);
  let totalBilling = 0;
  let cumulativePaid = 0;
  let totalBalanceDue = 0;
  let dueApplications = 0;
  let partialPaidApplications = 0;
  let fullyPaidApplications = 0;
  let nextPromisedPaymentDate: string | null = null;
  let upcomingFollowUps = 0;
  let overdueFollowUps = 0;

  for (const r of matching) {
    totalBilling += r.totalPayable;
    cumulativePaid += r.cumulativePaid;
    totalBalanceDue += r.remainingDue;
    if (r.paymentStatus === 'Due') dueApplications += 1;
    else if (r.paymentStatus === 'Partial Paid') partialPaidApplications += 1;
    else fullyPaidApplications += 1;

    if (r.remainingDue > 0.009) {
      if (
        r.promisedPaymentDate &&
        (!nextPromisedPaymentDate || r.promisedPaymentDate < nextPromisedPaymentDate)
      ) {
        nextPromisedPaymentDate = r.promisedPaymentDate;
      }
      if (r.followUpStatus === 'Overdue') overdueFollowUps += 1;
      else if (
        r.followUpStatus === 'Upcoming' ||
        r.followUpStatus === 'Due Today' ||
        r.followUpStatus === 'Customer Promised Payment' ||
        r.followUpStatus === 'Follow-up Rescheduled'
      ) {
        upcomingFollowUps += 1;
      }
    }
  }

  return {
    customerId,
    customerName,
    mobileNumber,
    totalApplications: matching.length,
    totalBilling: roundMoney(totalBilling),
    cumulativePaid: roundMoney(cumulativePaid),
    totalBalanceDue: roundMoney(totalBalanceDue),
    dueApplications,
    partialPaidApplications,
    fullyPaidApplications,
    nextPromisedPaymentDate,
    upcomingFollowUps,
    overdueFollowUps,
    applications: matching,
  };
}
