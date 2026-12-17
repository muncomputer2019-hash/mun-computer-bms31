import { formatPaymentStatusLabel } from './paymentLedger';

export type BillFilterKind = 'all' | 'bills' | 'receipts' | 'due';

export interface BillApplicationLike {
  applicationNo: string;
  customerId: string;
  customerSnapshot?: {
    fullName?: string;
    mobile?: string;
  };
  serviceSnapshot?: {
    name?: string;
    customerChargeSnapshot?: number;
  };
  subtotalAmount?: number;
  discountType?: 'FLAT' | 'PERCENT';
  discountValue?: number;
  discountAmount?: number;
  discountReason?: string;
  submissionDate?: string | null;
  createdAt?: string;
  status: string;
  payments?: Array<{
    transactionId?: string;
    receiptNo?: string;
    paymentMethod?: string;
    isVoided?: boolean;
  }>;
  financialSummary?: {
    subtotalAmount?: number;
    discountType?: 'FLAT' | 'PERCENT';
    discountValue?: number;
    discountAmount?: number;
    discountReason?: string;
    netPayable?: number;
    serviceCharge?: number;
    netCollected?: number;
    balanceDue?: number;
    paymentStatus?: string;
    paymentStatusDisplay?: string;
  };
}

export interface BillPaymentLike {
  transactionId: string;
  receiptNo: string;
  invoiceNo?: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  serviceName: string;
  paymentMethod?: string;
  amount: number;
  verificationStatus?: string;
  isVoided?: boolean;
  recordedAt: string;
}

export interface BillOrReceiptRow {
  rowKey: string;
  kind: 'BILL' | 'RECEIPT';
  primaryNo: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  mobile: string;
  serviceName: string;
  dateIso: string;
  subtotalAmount: number;
  discountType?: 'FLAT' | 'PERCENT';
  discountValue?: number;
  discountAmount: number;
  discountReason?: string;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  statusLabel: string;
  paymentMethod?: string;
  linkedReceiptNos: string[];
}

export function buildUnifiedBillAndReceiptRows(params: {
  applications: BillApplicationLike[];
  payments: BillPaymentLike[];
  filterKind: BillFilterKind;
  query?: string;
}): BillOrReceiptRow[] {
  const { applications, payments, filterKind, query = '' } = params;
  const rows: BillOrReceiptRow[] = [];
  const appByNo = new Map<string, BillApplicationLike>();
  const paymentsByAppNo = new Map<string, BillPaymentLike[]>();

  for (const app of applications) {
    appByNo.set(app.applicationNo, app);
  }
  for (const pay of payments) {
    if (!pay.applicationNo) continue;
    const list = paymentsByAppNo.get(pay.applicationNo) ?? [];
    list.push(pay);
    paymentsByAppNo.set(pay.applicationNo, list);
  }

  // 1. Primary Application Bill rows (one clean row per application, merging linked MCR receipt numbers)
  if (filterKind !== 'receipts') {
    for (const app of applications) {
      const appLinkedPayments = paymentsByAppNo.get(app.applicationNo) ?? [];
      const receiptSet = new Set<string>();
      for (const p of app.payments || []) {
        if (p.receiptNo) receiptSet.add(p.isVoided ? `${p.receiptNo} [VOID]` : p.receiptNo);
      }
      for (const p of appLinkedPayments) {
        if (p.receiptNo) receiptSet.add(p.isVoided ? `${p.receiptNo} [VOID]` : p.receiptNo);
      }
      const linkedReceiptNos = Array.from(receiptSet);
      const receiptSuffix = linkedReceiptNos.length > 0 ? ` (${linkedReceiptNos.join(', ')})` : '';
      const latestActivePayment =
        appLinkedPayments.find((p) => !p.isVoided) ||
        appLinkedPayments[0] ||
        app.payments?.find((p) => !p.isVoided) ||
        app.payments?.[0];
      const latestPaymentMethod = latestActivePayment?.paymentMethod;

      const discountAmount = Math.max(
        0,
        Number(app.discountAmount ?? app.financialSummary?.discountAmount ?? 0)
      );
      const subtotalAmount = Math.max(
        0,
        Number(
          app.subtotalAmount ??
            app.financialSummary?.subtotalAmount ??
            app.serviceSnapshot?.customerChargeSnapshot ??
            app.financialSummary?.serviceCharge ??
            0
        )
      );
      const netPayable = Math.max(
        0,
        Number(
          app.financialSummary?.netPayable ??
            (discountAmount > 0
              ? Math.max(0, subtotalAmount - discountAmount)
              : app.financialSummary?.serviceCharge ?? subtotalAmount)
        )
      );
      const paidAmount = Number(app.financialSummary?.netCollected ?? 0);
      const balanceDue = Math.max(
        0,
        Number(app.financialSummary?.balanceDue ?? Math.max(0, netPayable - paidAmount))
      );
      const paymentStatusText =
        app.financialSummary?.paymentStatusDisplay ||
        formatPaymentStatusLabel(app.financialSummary?.paymentStatus);

      rows.push({
        rowKey: `BILL:${app.applicationNo}`,
        kind: 'BILL',
        primaryNo: `${app.applicationNo}${receiptSuffix}`,
        applicationNo: app.applicationNo,
        customerId: app.customerId,
        customerName: app.customerSnapshot?.fullName || app.customerId,
        mobile: app.customerSnapshot?.mobile || '',
        serviceName: app.serviceSnapshot?.name || 'Service Application',
        dateIso: app.submissionDate || app.createdAt || '',
        subtotalAmount,
        discountType: app.discountType ?? app.financialSummary?.discountType,
        discountValue: app.discountValue ?? app.financialSummary?.discountValue,
        discountAmount,
        discountReason: app.discountReason ?? app.financialSummary?.discountReason,
        totalAmount: netPayable,
        paidAmount,
        balanceDue,
        statusLabel: `${paymentStatusText} · ${app.status}`,
        paymentMethod: latestPaymentMethod,
        linkedReceiptNos,
      });
    }
  }

  // 2. Payment Receipt rows:
  //    - In 'receipts' view, show every payment receipt explicitly.
  //    - In 'all' view, ONLY include standalone orphan payments that don't have a matching application bill
  //      already in the list, preventing duplicate rows for the same billing/payment event!
  if (filterKind === 'receipts' || filterKind === 'all') {
    for (const pay of payments) {
      if (!pay.applicationNo && filterKind === 'receipts') {
        // still allow displaying standalone receipts if any exist
      }
      const linkedApp = pay.applicationNo ? appByNo.get(pay.applicationNo) : undefined;
      if (filterKind === 'all' && linkedApp) {
        // Already merged cleanly into the primary BILL row above — skip duplicate row!
        continue;
      }
      if (filterKind === 'receipts' && !pay.applicationNo) {
        continue;
      }
      const discountAmount = Math.max(
        0,
        Number(linkedApp?.discountAmount ?? linkedApp?.financialSummary?.discountAmount ?? 0)
      );
      const subtotalAmount = Math.max(
        0,
        Number(
          linkedApp?.subtotalAmount ??
            linkedApp?.financialSummary?.subtotalAmount ??
            linkedApp?.financialSummary?.serviceCharge ??
            pay.amount ??
            0
        )
      );
      const netPayable = Math.max(
        0,
        Number(linkedApp?.financialSummary?.netPayable ?? linkedApp?.financialSummary?.serviceCharge ?? pay.amount ?? 0)
      );
      rows.push({
        rowKey: `RCPT:${pay.transactionId || pay.receiptNo}`,
        kind: 'RECEIPT',
        primaryNo: pay.receiptNo || pay.transactionId,
        applicationNo: pay.applicationNo,
        customerId: pay.customerId || linkedApp?.customerId || '',
        customerName:
          pay.customerName || linkedApp?.customerSnapshot?.fullName || pay.customerId || 'Customer',
        mobile: linkedApp?.customerSnapshot?.mobile || '',
        serviceName: pay.serviceName || linkedApp?.serviceSnapshot?.name || 'Service Payment',
        dateIso: pay.recordedAt || '',
        subtotalAmount,
        discountType: linkedApp?.discountType ?? linkedApp?.financialSummary?.discountType,
        discountValue: linkedApp?.discountValue ?? linkedApp?.financialSummary?.discountValue,
        discountAmount,
        discountReason: linkedApp?.discountReason ?? linkedApp?.financialSummary?.discountReason,
        totalAmount: netPayable,
        paidAmount: pay.isVoided ? 0 : Number(pay.amount ?? 0),
        balanceDue: Number(linkedApp?.financialSummary?.balanceDue ?? 0),
        statusLabel: pay.isVoided
          ? `${pay.paymentMethod || 'Cash'} · VOID`
          : `${pay.paymentMethod || 'Cash'} · ${pay.verificationStatus || 'Confirmed'}`,
        paymentMethod: pay.paymentMethod,
        linkedReceiptNos: pay.receiptNo ? [pay.receiptNo] : [],
      });
    }
  }

  const q = query.trim().toLowerCase();
  return rows
    .filter((row) => {
      if (filterKind === 'bills' && row.kind !== 'BILL') return false;
      if (filterKind === 'receipts' && row.kind !== 'RECEIPT') return false;
      if (filterKind === 'due' && row.balanceDue <= 0) return false;
      if (q) {
        const hay = [
          row.primaryNo,
          row.applicationNo,
          row.customerId,
          row.customerName,
          row.mobile,
          row.serviceName,
          row.linkedReceiptNos.join(' '),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => (b.dateIso || '').localeCompare(a.dateIso || ''));
}
