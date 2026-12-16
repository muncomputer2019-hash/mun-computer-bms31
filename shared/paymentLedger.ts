export type CanonicalPaymentStatus = 'Unpaid' | 'Partially Paid' | 'Fully Paid' | 'Refunded';
export type PaymentStatusDisplay = 'Due' | 'Partial Paid' | 'Fully Paid' | 'Refunded';

export const OFFICIAL_PAYMENT_STATUS_VALUES: readonly CanonicalPaymentStatus[] = [
  'Unpaid',
  'Partially Paid',
  'Fully Paid',
  'Refunded',
] as const;

export const OFFICIAL_PAYMENT_STATUS_FILTER_OPTIONS: readonly PaymentStatusDisplay[] = [
  'Due',
  'Partial Paid',
  'Fully Paid',
  'Refunded',
] as const;

export type PaymentCorrectionType = 'VOID' | 'REFUND' | 'ADJUSTMENT';
export type PaymentAdjustmentDirection = 'DECREASE' | 'INCREASE';
export type PaymentCorrectionStatus = 'Pending' | 'Approved' | 'Rejected';

export interface PaymentCorrectionRecord {
  id: number;
  correctionId: string; // MCPC-YYYY-YY-NNNNNN
  applicationNo: string;
  customerId: string;
  customerName: string;
  linkedTransactionId: string;
  linkedReceiptNo?: string;
  correctionType: PaymentCorrectionType;
  adjustmentDirection?: PaymentAdjustmentDirection;
  amount: number;
  refundMethod?: 'Cash' | 'UPI' | 'Bank Transfer' | 'Original Mode';
  reason: string;
  status: PaymentCorrectionStatus;
  requestedBy: string;
  requestedByRole: string;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectedBy?: string | null;
  rejectedAt?: string | null;
  rejectionReason?: string;
  glVoucherNo?: string;
  clientTxnRef?: string;
  idempotencyKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerApplicationLike {
  applicationNo: string;
  customerId?: string;
  status?: string;
  subtotalAmount?: number;
  govtFeeAmount?: number;
  otherChargesAmount?: number;
  grossBillAmount?: number;
  discountType?: 'FLAT' | 'PERCENT';
  discountValue?: number;
  discountAmount?: number;
  manualDiscountAmount?: number;
  scratchDiscountAmount?: number;
  referralDiscountAmount?: number;
  totalRewardDiscountAmount?: number;
  discountReason?: string;
  serviceSnapshot?: {
    customerChargeSnapshot?: number;
    serviceCostSnapshot?: number;
  };
}

export interface LedgerPaymentLike {
  transactionId: string;
  receiptNo?: string;
  applicationNo?: string;
  customerId?: string;
  amount: number;
  verificationStatus?: string;
  isVoided?: boolean;
  voidCorrectionId?: string | null;
}

export interface LedgerRefundLike {
  refundId?: string;
  applicationNo?: string;
  customerId?: string;
  originalTransactionId?: string;
  refundAmount: number;
  status?: string;
}

export interface ApplicationPaymentState {
  serviceCharge: number;
  govtFeeAmount: number;
  otherChargesAmount: number;
  grossBillAmount: number;
  subtotalAmount: number;
  manualDiscountAmount: number;
  scratchDiscountAmount: number;
  referralDiscountAmount: number;
  totalRewardDiscountAmount: number;
  discountType: 'FLAT' | 'PERCENT';
  discountValue: number;
  discountAmount: number;
  discountReason?: string;
  netPayable: number;
  serviceCost: number;
  profitAmount: number;
  confirmedGrossPaid: number;
  totalVoided: number;
  adjustmentNet: number;
  totalPaid: number;
  totalRefunded: number;
  netCollected: number;
  pendingVerificationAmount: number;
  balanceDue: number;
  isCancelledOrRejected: boolean;
  paymentStatus: CanonicalPaymentStatus;
  paymentStatusDisplay: PaymentStatusDisplay;
  voidedTransactionIds: string[];
}

export interface CustomerBalanceSummary {
  totalApplications: number;
  activeApplications: number;
  applicationsWithDue: number;
  totalBilled: number;
  totalPaid: number;
  totalVoided: number;
  totalRefunded: number;
  netCollected: number;
  balanceDue: number;
}

export function roundCurrency2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function formatPaymentStatusLabel(rawStatus?: string | null): PaymentStatusDisplay {
  const clean = String(rawStatus ?? '').trim().toLowerCase();
  if (clean === 'refunded') return 'Refunded';
  if (clean === 'fully paid' || clean === 'paid') return 'Fully Paid';
  if (clean === 'partially paid' || clean === 'partial' || clean === 'partial paid') {
    return 'Partial Paid';
  }
  return 'Due';
}

export function isPaymentVoided(
  payment: LedgerPaymentLike,
  approvedCorrections: PaymentCorrectionRecord[] = []
): boolean {
  if (payment.isVoided) return true;
  if (!payment.transactionId) return false;
  return approvedCorrections.some(
    (c) =>
      c.status === 'Approved' &&
      c.correctionType === 'VOID' &&
      c.linkedTransactionId === payment.transactionId
  );
}

/**
 * Single source of truth for per-application payment calculation, due balance, and derived status.
 */
export function computeApplicationPaymentState(params: {
  application: LedgerApplicationLike;
  payments?: LedgerPaymentLike[];
  refunds?: LedgerRefundLike[];
  corrections?: PaymentCorrectionRecord[];
}): ApplicationPaymentState {
  const {
    application,
    payments = [],
    refunds = [],
    corrections = [],
  } = params;

  const appNo = application.applicationNo;
  const appPayments = payments.filter((p) => !p.applicationNo || p.applicationNo === appNo);
  const appRefunds = refunds.filter((r) => !r.applicationNo || r.applicationNo === appNo);
  const approvedCorrections = corrections.filter(
    (c) => (!c.applicationNo || c.applicationNo === appNo) && c.status === 'Approved'
  );

  const subtotalAmount = roundCurrency2(
    application.subtotalAmount ?? application.serviceSnapshot?.customerChargeSnapshot ?? 0
  );
  const serviceCharge = roundCurrency2(
    application.serviceSnapshot?.customerChargeSnapshot ?? subtotalAmount
  );
  const govtFeeAmount = roundCurrency2(Math.max(0, Number(application.govtFeeAmount ?? 0) || 0));
  const otherChargesAmount = roundCurrency2(
    Math.max(0, Number(application.otherChargesAmount ?? 0) || 0)
  );
  const grossBillAmount = roundCurrency2(
    application.grossBillAmount ?? Math.max(subtotalAmount, serviceCharge + govtFeeAmount + otherChargesAmount)
  );
  const discountAmount = roundCurrency2(
    Math.min(grossBillAmount, Math.max(0, Number(application.discountAmount ?? 0) || 0))
  );
  const scratchDiscountAmount = roundCurrency2(
    Math.max(0, Number(application.scratchDiscountAmount ?? 0) || 0)
  );
  const referralDiscountAmount = roundCurrency2(
    Math.max(0, Number(application.referralDiscountAmount ?? 0) || 0)
  );
  const totalRewardDiscountAmount = roundCurrency2(
    application.totalRewardDiscountAmount ?? scratchDiscountAmount + referralDiscountAmount
  );
  const manualDiscountAmount = roundCurrency2(
    application.manualDiscountAmount ?? Math.max(0, discountAmount - totalRewardDiscountAmount)
  );
  const netPayable = roundCurrency2(Math.max(0, grossBillAmount - discountAmount));
  const serviceCost = roundCurrency2(Math.max(0, Number(application.serviceSnapshot?.serviceCostSnapshot ?? 0)));
  const isCancelledOrRejected =
    application.status === 'Cancelled' || application.status === 'Rejected';

  const voidedSet = new Set<string>();
  for (const c of approvedCorrections) {
    if (c.correctionType === 'VOID' && c.linkedTransactionId) {
      voidedSet.add(c.linkedTransactionId);
    }
  }
  for (const p of appPayments) {
    if (p.isVoided && p.transactionId) {
      voidedSet.add(p.transactionId);
    }
  }

  let confirmedGrossPaid = 0;
  let confirmedActivePaid = 0;
  let totalVoided = 0;
  let pendingVerificationAmount = 0;

  for (const p of appPayments) {
    const amt = Math.max(0, Number(p.amount || 0));
    const voided = p.transactionId ? voidedSet.has(p.transactionId) : Boolean(p.isVoided);
    if (p.verificationStatus === 'Confirmed') {
      confirmedGrossPaid += amt;
      if (voided) {
        totalVoided += amt;
      } else {
        confirmedActivePaid += amt;
      }
    } else if (p.verificationStatus === 'Pending Verification' && !voided) {
      pendingVerificationAmount += amt;
    }
  }

  let adjustmentNet = 0;
  let correctionRefundSum = 0;
  for (const c of approvedCorrections) {
    const amt = Math.max(0, Number(c.amount || 0));
    if (c.correctionType === 'ADJUSTMENT') {
      if (c.adjustmentDirection === 'INCREASE') {
        adjustmentNet += amt;
      } else {
        adjustmentNet -= amt;
      }
    } else if (c.correctionType === 'REFUND') {
      correctionRefundSum += amt;
    }
  }

  let legacyRefundSum = 0;
  for (const r of appRefunds) {
    if (r.status === 'Processed') {
      legacyRefundSum += Math.max(0, Number(r.refundAmount || 0));
    }
  }

  const totalPaid = roundCurrency2(Math.max(0, confirmedActivePaid + adjustmentNet));
  const totalRefunded = roundCurrency2(legacyRefundSum + correctionRefundSum);
  const netCollected = roundCurrency2(Math.max(0, totalPaid - totalRefunded));
  const balanceDue = isCancelledOrRejected
    ? 0
    : roundCurrency2(Math.max(0, netPayable - netCollected));

  let paymentStatus: CanonicalPaymentStatus;
  if (netPayable === 0 && totalRewardDiscountAmount > 0 && totalRefunded === 0) {
    paymentStatus = 'Fully Paid';
  } else if (isCancelledOrRejected) {
    if (totalRefunded > 0) {
      paymentStatus = 'Refunded';
    } else if (netPayable > 0 && netCollected >= netPayable) {
      paymentStatus = 'Fully Paid';
    } else if (netCollected > 0) {
      paymentStatus = 'Partially Paid';
    } else {
      paymentStatus = 'Unpaid';
    }
  } else if (totalRefunded > 0 && netCollected <= 0) {
    paymentStatus = 'Refunded';
  } else if (netPayable === 0) {
    paymentStatus = totalRefunded > 0 && netCollected <= 0 ? 'Refunded' : 'Fully Paid';
  } else if (balanceDue <= 0) {
    paymentStatus = 'Fully Paid';
  } else if (netCollected > 0) {
    paymentStatus = 'Partially Paid';
  } else {
    paymentStatus = 'Unpaid';
  }

  return {
    serviceCharge,
    govtFeeAmount,
    otherChargesAmount,
    grossBillAmount,
    subtotalAmount: grossBillAmount,
    manualDiscountAmount,
    scratchDiscountAmount,
    referralDiscountAmount,
    totalRewardDiscountAmount,
    discountType: application.discountType ?? 'FLAT',
    discountValue: application.discountValue ?? discountAmount,
    discountAmount,
    discountReason: application.discountReason ?? undefined,
    netPayable,
    serviceCost,
    profitAmount: roundCurrency2(netPayable - serviceCost),
    confirmedGrossPaid: roundCurrency2(confirmedGrossPaid),
    totalVoided: roundCurrency2(totalVoided),
    adjustmentNet: roundCurrency2(adjustmentNet),
    totalPaid,
    totalRefunded,
    netCollected,
    pendingVerificationAmount: roundCurrency2(pendingVerificationAmount),
    balanceDue,
    isCancelledOrRejected,
    paymentStatus,
    paymentStatusDisplay: formatPaymentStatusLabel(paymentStatus),
    voidedTransactionIds: Array.from(voidedSet),
  };
}

/**
 * Computes remaining reversible/refundable balance on a single payment transaction,
 * subtracting any already-approved/pending refunds and VOID/REFUND/DECREASE corrections.
 */
export function computeTransactionRemainingReversible(params: {
  payment: LedgerPaymentLike;
  refunds?: LedgerRefundLike[];
  corrections?: PaymentCorrectionRecord[];
}): number {
  const { payment, refunds = [], corrections = [] } = params;
  if (payment.verificationStatus !== 'Confirmed' || payment.isVoided) {
    return 0;
  }
  const hasVoid = corrections.some(
    (c) =>
      c.linkedTransactionId === payment.transactionId &&
      c.correctionType === 'VOID' &&
      (c.status === 'Approved' || c.status === 'Pending')
  );
  if (hasVoid) return 0;

  let reduced = 0;
  for (const r of refunds) {
    if (
      r.originalTransactionId === payment.transactionId &&
      (r.status === 'Approved' || r.status === 'Processed' || r.status === 'Pending')
    ) {
      reduced += Math.max(0, Number(r.refundAmount || 0));
    }
  }
  for (const c of corrections) {
    if (
      c.linkedTransactionId !== payment.transactionId ||
      (c.status !== 'Approved' && c.status !== 'Pending')
    ) {
      continue;
    }
    if (c.correctionType === 'REFUND') {
      reduced += Math.max(0, Number(c.amount || 0));
    } else if (c.correctionType === 'ADJUSTMENT') {
      if (c.adjustmentDirection === 'INCREASE') {
        reduced -= Math.max(0, Number(c.amount || 0));
      } else {
        reduced += Math.max(0, Number(c.amount || 0));
      }
    }
  }
  return roundCurrency2(Math.max(0, Number(payment.amount || 0) - reduced));
}

/**
 * Per-application customer balance summary: never lets excess payment on one application
 * mask an unpaid balance on another application.
 */
export function computeCustomerBalanceSummary(params: {
  applications: LedgerApplicationLike[];
  payments?: LedgerPaymentLike[];
  refunds?: LedgerRefundLike[];
  corrections?: PaymentCorrectionRecord[];
}): CustomerBalanceSummary {
  const { applications, payments = [], refunds = [], corrections = [] } = params;
  const paymentsByApp = new Map<string, LedgerPaymentLike[]>();
  const refundsByApp = new Map<string, LedgerRefundLike[]>();
  const correctionsByApp = new Map<string, PaymentCorrectionRecord[]>();

  for (const p of payments) {
    if (!p.applicationNo) continue;
    const list = paymentsByApp.get(p.applicationNo);
    if (list) list.push(p);
    else paymentsByApp.set(p.applicationNo, [p]);
  }
  for (const r of refunds) {
    if (!r.applicationNo) continue;
    const list = refundsByApp.get(r.applicationNo);
    if (list) list.push(r);
    else refundsByApp.set(r.applicationNo, [r]);
  }
  for (const c of corrections) {
    if (!c.applicationNo) continue;
    const list = correctionsByApp.get(c.applicationNo);
    if (list) list.push(c);
    else correctionsByApp.set(c.applicationNo, [c]);
  }

  let activeApplications = 0;
  let applicationsWithDue = 0;
  let totalBilled = 0;
  let totalPaid = 0;
  let totalVoided = 0;
  let totalRefunded = 0;
  let netCollected = 0;
  let balanceDue = 0;

  for (const app of applications) {
    const st = computeApplicationPaymentState({
      application: app,
      payments: paymentsByApp.get(app.applicationNo) ?? [],
      refunds: refundsByApp.get(app.applicationNo) ?? [],
      corrections: correctionsByApp.get(app.applicationNo) ?? [],
    });
    if (!st.isCancelledOrRejected) {
      activeApplications += 1;
      totalBilled += st.netPayable;
    }
    if (st.balanceDue > 0) {
      applicationsWithDue += 1;
    }
    totalPaid += st.totalPaid;
    totalVoided += st.totalVoided;
    totalRefunded += st.totalRefunded;
    netCollected += st.netCollected;
    balanceDue += st.balanceDue;
  }

  return {
    totalApplications: applications.length,
    activeApplications,
    applicationsWithDue,
    totalBilled: roundCurrency2(totalBilled),
    totalPaid: roundCurrency2(totalPaid),
    totalVoided: roundCurrency2(totalVoided),
    totalRefunded: roundCurrency2(totalRefunded),
    netCollected: roundCurrency2(netCollected),
    balanceDue: roundCurrency2(balanceDue),
  };
}

export interface LegacyLedgerDiffItem {
  scope: 'APPLICATION' | 'CUSTOMER';
  id: string;
  legacyDue: number;
  newDue: number;
  legacyPaid: number;
  newPaid: number;
  reason: string;
}

/**
 * Read-only dry-run comparison between legacy ad-hoc calculations and the unified D1 formula.
 */
export function auditLegacyPaymentLedgers(params: {
  applications: Array<LedgerApplicationLike & { archivedAt?: string | null; customerId: string }>;
  customers: Array<{ customerId: string; deletedAt?: string | null }>;
  payments: LedgerPaymentLike[];
  refunds: LedgerRefundLike[];
  corrections?: PaymentCorrectionRecord[];
}): {
  scannedApplications: number;
  scannedCustomers: number;
  scannedPayments: number;
  scannedRefunds: number;
  diffs: LegacyLedgerDiffItem[];
} {
  const { applications, customers, payments, refunds, corrections = [] } = params;
  const activeApps = applications.filter((a) => !a.archivedAt);
  const diffs: LegacyLedgerDiffItem[] = [];

  for (const app of activeApps) {
    const appPays = payments.filter((p) => p.applicationNo === app.applicationNo);
    const appRefs = refunds.filter((r) => r.applicationNo === app.applicationNo);
    const st = computeApplicationPaymentState({
      application: app,
      payments: appPays,
      refunds: appRefs,
      corrections,
    });
    const legacyPaid = roundCurrency2(
      appPays
        .filter((p) => p.verificationStatus === 'Confirmed')
        .reduce((s, p) => s + Number(p.amount || 0), 0)
    );
    const legacyDue = roundCurrency2(Math.max(0, st.netPayable - legacyPaid));
    if (legacyDue !== st.balanceDue || legacyPaid !== st.netCollected) {
      diffs.push({
        scope: 'APPLICATION',
        id: app.applicationNo,
        legacyDue,
        newDue: st.balanceDue,
        legacyPaid,
        newPaid: st.netCollected,
        reason: st.isCancelledOrRejected
          ? 'Cancelled/Rejected application excluded from outstanding due'
          : st.totalRefunded > 0 || st.totalVoided > 0 || st.adjustmentNet !== 0
            ? 'Refund/Void/Adjustment reflected in netCollected and balanceDue'
            : 'Normalized netPayable/rounding reconciliation',
      });
    }
  }

  for (const cust of customers.filter((c) => !c.deletedAt)) {
    const custApps = activeApps.filter((a) => a.customerId === cust.customerId);
    const custPays = payments.filter((p) => p.customerId === cust.customerId);
    const custRefs = refunds.filter((r) => r.customerId === cust.customerId);
    const custCorr = corrections.filter((c) => c.customerId === cust.customerId);
    const summary = computeCustomerBalanceSummary({
      applications: custApps,
      payments: custPays,
      refunds: custRefs,
      corrections: custCorr,
    });
    const legacyTotalBilled = roundCurrency2(
      custApps.reduce((s, a) => {
        const sub = roundCurrency2(a.subtotalAmount ?? a.serviceSnapshot?.customerChargeSnapshot ?? 0);
        const disc = roundCurrency2(Math.min(sub, Math.max(0, Number(a.discountAmount ?? 0))));
        return s + Math.max(0, sub - disc);
      }, 0)
    );
    const legacyTotalPaid = roundCurrency2(
      custPays
        .filter((p) => p.verificationStatus === 'Confirmed')
        .reduce((s, p) => s + Number(p.amount || 0), 0)
    );
    const legacyDue = roundCurrency2(Math.max(0, legacyTotalBilled - legacyTotalPaid));
    if (legacyDue !== summary.balanceDue || legacyTotalPaid !== summary.netCollected) {
      diffs.push({
        scope: 'CUSTOMER',
        id: cust.customerId,
        legacyDue,
        newDue: summary.balanceDue,
        legacyPaid: legacyTotalPaid,
        newPaid: summary.netCollected,
        reason: 'Per-application balance aggregation without cross-application overpayment masking',
      });
    }
  }

  return {
    scannedApplications: activeApps.length,
    scannedCustomers: customers.filter((c) => !c.deletedAt).length,
    scannedPayments: payments.length,
    scannedRefunds: refunds.length,
    diffs,
  };
}
