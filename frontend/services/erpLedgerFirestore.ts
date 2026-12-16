import {
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import { erpApi } from './erpApi';
import { financeApi } from './financeApi';
import {
  timestampToIso,
} from './firebase';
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

export interface InvoiceDoc {
  invoiceNo: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  serviceId: string;
  serviceName: string;
  subtotal: number;
  discountType?: 'FLAT' | 'PERCENT';
  discountValue?: number;
  discountAmount?: number;
  discountReason?: string;
  taxAmount: number;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  issuedDate: string;
  dueDate?: string;
  status: 'Paid' | 'Partial' | 'Unpaid' | 'Cancelled';
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ReceiptDoc {
  receiptNo: string;
  transactionId: string;
  invoiceNo?: string;
  applicationNo: string;
  customerId: string;
  customerName: string;
  serviceName: string;
  paymentMethod: string;
  amount: number;
  collectedBy: string;
  issuedAt: string;
  status: 'Issued' | 'Voided';
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DeliveryRecordDoc {
  deliveryId: string;
  applicationNo: string;
  customerId: string;
  customerName?: string;
  recipientName: string;
  recipientRelation: string;
  deliveryMode: 'In-Person Counter' | 'WhatsApp Digital' | 'Email Digital' | 'Courier';
  deliveredBy: string;
  deliveredAt: string;
  remarks?: string;
  status: 'Delivered' | 'Re-issued' | 'Returned';
  createdAt?: string;
  updatedAt?: string;
}

export interface IncomeVoucherDoc {
  incomeNo: string;
  category: string;
  description: string;
  customerId?: string;
  applicationNo?: string;
  counterCode: string;
  paymentMethod: string;
  amount: number;
  serviceCost?: number;
  profitAmount?: number;
  glVoucherNo?: string;
  incomeDate: string;
  recordedBy: string;
  status: 'Approved' | 'Pending';
  createdAt?: string;
  updatedAt?: string;
}

export interface AttendanceDoc {
  attendanceId: string;
  date: string;
  empId: string;
  employeeName: string;
  department: string;
  checkInTime: string;
  checkOutTime?: string;
  status: 'Present' | 'Absent' | 'Half-Day' | 'Leave' | 'Holiday';
  remarks?: string;
  markedBy: string;
  createdAt?: string;
  updatedAt?: string;
}

function boundStr(val: unknown, maxLen: number): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function sanitizeId(val: unknown, prefix: string): string {
  const cleaned = String(val ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  return cleaned.length >= 2 ? cleaned : `${prefix}_${Date.now()}`;
}

export function mapFirestoreInvoiceDoc(docId: string, data: Record<string, unknown>): InvoiceDoc {
  const invoiceNo = String(data.invoiceNo || docId);
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    invoiceNo,
    applicationNo: String(data.applicationNo || ''),
    customerId: String(data.customerId || ''),
    customerName: String(data.customerName || ''),
    serviceId: String(data.serviceId || ''),
    serviceName: String(data.serviceName || ''),
    subtotal: Number(data.subtotal ?? 0),
    discountType: data.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
    discountValue:
      typeof data.discountValue === 'number'
        ? data.discountValue
        : typeof data.discountAmount === 'number'
        ? data.discountAmount
        : 0,
    discountAmount: Math.max(0, Number(data.discountAmount ?? 0)),
    discountReason:
      typeof data.discountReason === 'string' && data.discountReason.trim()
        ? data.discountReason.trim()
        : undefined,
    taxAmount: Number(data.taxAmount ?? 0),
    totalAmount: Number(data.totalAmount ?? 0),
    paidAmount: Number(data.paidAmount ?? 0),
    balanceDue: Number(data.balanceDue ?? 0),
    issuedDate: String(data.issuedDate || timestampToIso(data.createdAt).slice(0, 10)),
    dueDate: typeof data.dueDate === 'string' ? data.dueDate : undefined,
    status: (data.status as InvoiceDoc['status']) || 'Unpaid',
    notes: typeof data.notes === 'string' ? data.notes : undefined,
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export function buildInvoiceFirestorePayload(
  invoice: InvoiceDoc,
  authUserUid: string,
  _existingData?: Record<string, unknown>
): Record<string, unknown> {
  const invoiceNo = sanitizeId(invoice.invoiceNo, 'INV');
  const validStatus: InvoiceDoc['status'] = ['Paid', 'Partial', 'Unpaid', 'Cancelled'].includes(
    invoice.status
  )
    ? invoice.status
    : 'Unpaid';
  return {
    invoiceNo,
    applicationNo: sanitizeId(invoice.applicationNo, 'MCA'),
    customerId: sanitizeId(invoice.customerId, 'MCC'),
    customerName: boundStr(invoice.customerName || 'Customer', 120),
    serviceId: sanitizeId(invoice.serviceId || 'SRV', 'SRV'),
    serviceName: boundStr(invoice.serviceName || 'CSC Service', 160),
    subtotal: Math.max(0, Number(invoice.subtotal ?? 0)),
    discountType: invoice.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
    discountValue: Math.max(0, Number(invoice.discountValue ?? invoice.discountAmount ?? 0)),
    discountAmount: Math.max(0, Number(invoice.discountAmount ?? 0)),
    discountReason: boundStr(invoice.discountReason, 200),
    taxAmount: Math.max(0, Number(invoice.taxAmount ?? 0)),
    totalAmount: Math.max(0, Number(invoice.totalAmount ?? 0)),
    paidAmount: Math.max(0, Number(invoice.paidAmount ?? 0)),
    balanceDue: Math.max(0, Number(invoice.balanceDue ?? 0)),
    issuedDate: boundStr(invoice.issuedDate || new Date().toISOString().slice(0, 10), 32),
    dueDate: boundStr(invoice.dueDate, 32),
    status: validStatus,
    notes: boundStr(invoice.notes, 400),
    createdByUid: authUserUid,
  };
}

export async function saveInvoiceToFirestore(invoice: InvoiceDoc): Promise<InvoiceDoc> {
  assertAuthenticatedApiSession('save invoice');
  const invoiceNo = sanitizeId(invoice.invoiceNo, 'INV');
  const nowIso = new Date().toISOString();
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.invoices, API_SYNC_TOPICS.payments], { invoiceNo });
  return {
    ...invoice,
    invoiceNo,
    createdAt: invoice.createdAt || nowIso,
    updatedAt: invoice.updatedAt || nowIso,
  };
}

export function subscribeInvoicesFromFirestore(
  onData: (invoices: InvoiceDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('invoices', options);
  if (!scope.allowed) {
    reportModuleSyncState('invoices', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('invoices', { phase: 'loading' });
  return subscribeApiResource<InvoiceDoc[]>(
    [API_SYNC_TOPICS.invoices, API_SYNC_TOPICS.payments, API_SYNC_TOPICS.applications],
    async () => {
      const res = await securityRequest<InvoiceDoc[]>('/api/erp/invoices');
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('invoices', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync invoices';
      recordCloudSyncError(msg);
      reportModuleSyncError('invoices', error);
      if (onError) onError(error);
    }
  );
}

export function mapFirestoreReceiptDoc(docId: string, data: Record<string, unknown>): ReceiptDoc {
  const receiptNo = String(data.receiptNo || docId);
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    receiptNo,
    transactionId: String(data.transactionId || receiptNo),
    invoiceNo: typeof data.invoiceNo === 'string' && data.invoiceNo ? data.invoiceNo : undefined,
    applicationNo: String(data.applicationNo || ''),
    customerId: String(data.customerId || ''),
    customerName: String(data.customerName || ''),
    serviceName: String(data.serviceName || ''),
    paymentMethod: String(data.paymentMethod || 'Cash'),
    amount: Number(data.amount ?? 0),
    collectedBy: String(data.collectedBy || ''),
    issuedAt: String(data.issuedAt || timestampToIso(data.createdAt)),
    status: data.status === 'Voided' ? 'Voided' : 'Issued',
    notes: typeof data.notes === 'string' ? data.notes : undefined,
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export function buildReceiptFirestorePayload(
  receipt: ReceiptDoc,
  authUser: { uid: string; email?: string | null },
  _existingData?: Record<string, unknown>
): Record<string, unknown> {
  const receiptNo = sanitizeId(receipt.receiptNo, 'RCPT');
  const validStatus: ReceiptDoc['status'] = receipt.status === 'Voided' ? 'Voided' : 'Issued';
  return {
    receiptNo,
    transactionId: sanitizeId(receipt.transactionId || receiptNo, 'TXN'),
    invoiceNo: boundStr(receipt.invoiceNo, 64),
    applicationNo: sanitizeId(receipt.applicationNo, 'MCA'),
    customerId: sanitizeId(receipt.customerId, 'MCC'),
    customerName: boundStr(receipt.customerName || 'Customer', 120),
    serviceName: boundStr(receipt.serviceName || 'CSC Service', 160),
    paymentMethod: boundStr(receipt.paymentMethod || 'Cash', 40),
    amount: Math.max(0.01, Number(receipt.amount ?? 0.01)),
    collectedBy: boundStr(receipt.collectedBy || authUser.email || authUser.uid, 64),
    issuedAt: boundStr(receipt.issuedAt || new Date().toISOString(), 64),
    status: validStatus,
    notes: boundStr(receipt.notes, 400),
    createdByUid: authUser.uid,
  };
}

export async function saveReceiptToFirestore(receipt: ReceiptDoc): Promise<ReceiptDoc> {
  assertAuthenticatedApiSession('save receipt');
  const receiptNo = sanitizeId(receipt.receiptNo, 'RCPT');
  const nowIso = new Date().toISOString();
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.receipts, API_SYNC_TOPICS.payments], { receiptNo });
  return {
    ...receipt,
    receiptNo,
    createdAt: receipt.createdAt || nowIso,
    updatedAt: receipt.updatedAt || nowIso,
  };
}

export function subscribeReceiptsFromFirestore(
  onData: (receipts: ReceiptDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('receipts', options);
  if (!scope.allowed) {
    reportModuleSyncState('receipts', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('receipts', { phase: 'loading' });
  return subscribeApiResource<ReceiptDoc[]>(
    [API_SYNC_TOPICS.receipts, API_SYNC_TOPICS.payments],
    async () => {
      const res = await securityRequest<ReceiptDoc[]>('/api/erp/receipts');
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.issuedAt || '').localeCompare(String(a.issuedAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('receipts', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync receipts';
      recordCloudSyncError(msg);
      reportModuleSyncError('receipts', error);
      if (onError) onError(error);
    }
  );
}

export function mapFirestoreDeliveryDoc(
  docId: string,
  data: Record<string, unknown>
): DeliveryRecordDoc {
  const deliveryId = String(data.deliveryId || docId);
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    deliveryId,
    applicationNo: String(data.applicationNo || ''),
    customerId: String(data.customerId || ''),
    customerName: typeof data.customerName === 'string' ? data.customerName : undefined,
    recipientName: String(data.recipientName || ''),
    recipientRelation: String(data.recipientRelation || 'Self'),
    deliveryMode: (data.deliveryMode as DeliveryRecordDoc['deliveryMode']) || 'In-Person Counter',
    deliveredBy: String(data.deliveredBy || ''),
    deliveredAt: String(data.deliveredAt || timestampToIso(data.createdAt)),
    remarks: typeof data.remarks === 'string' ? data.remarks : undefined,
    status: (data.status as DeliveryRecordDoc['status']) || 'Delivered',
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export async function saveDeliveryRecordToFirestore(
  record: DeliveryRecordDoc
): Promise<DeliveryRecordDoc> {
  assertAuthenticatedApiSession('save delivery record');
  const deliveryId = sanitizeId(record.deliveryId || `DEL_${record.applicationNo}`, 'DEL');
  const nowIso = new Date().toISOString();
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.deliveries, API_SYNC_TOPICS.applications], { deliveryId });
  return {
    ...record,
    deliveryId,
    createdAt: record.createdAt || nowIso,
    updatedAt: record.updatedAt || nowIso,
  };
}

export function subscribeDeliveryRecordsFromFirestore(
  onData: (records: DeliveryRecordDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('deliveryRecords', options);
  if (!scope.allowed) {
    reportModuleSyncState('deliveryRecords', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('deliveryRecords', { phase: 'loading' });
  return subscribeApiResource<DeliveryRecordDoc[]>(
    [API_SYNC_TOPICS.deliveries, API_SYNC_TOPICS.applications],
    async () => {
      const res = await securityRequest<DeliveryRecordDoc[]>('/api/erp/deliveries');
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.deliveredAt || '').localeCompare(String(a.deliveredAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('deliveryRecords', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync delivery records';
      recordCloudSyncError(msg);
      reportModuleSyncError('deliveryRecords', error);
      if (onError) onError(error);
    }
  );
}

export function mapFirestoreIncomeDoc(
  docId: string,
  data: Record<string, unknown>
): IncomeVoucherDoc {
  const incomeNo = String(data.incomeNo || docId);
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    incomeNo,
    category: String(data.category || 'Service Income'),
    description: String(data.description || ''),
    customerId: typeof data.customerId === 'string' && data.customerId ? data.customerId : undefined,
    applicationNo:
      typeof data.applicationNo === 'string' && data.applicationNo ? data.applicationNo : undefined,
    counterCode: String(data.counterCode || 'COUNTER-2'),
    paymentMethod: String(data.paymentMethod || 'Cash'),
    amount: Number(data.amount ?? 0),
    ...(typeof data.serviceCost === 'number' ? { serviceCost: Number(data.serviceCost) } : {}),
    ...(typeof data.profitAmount === 'number' ? { profitAmount: Number(data.profitAmount) } : {}),
    ...(typeof data.glVoucherNo === 'string' && data.glVoucherNo ? { glVoucherNo: data.glVoucherNo } : {}),
    incomeDate: String(data.incomeDate || timestampToIso(data.createdAt).slice(0, 10)),
    recordedBy: String(data.recordedBy || ''),
    status: data.status === 'Pending' ? 'Pending' : 'Approved',
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export async function saveIncomeToFirestore(income: IncomeVoucherDoc): Promise<IncomeVoucherDoc> {
  assertAuthenticatedApiSession('save income voucher');
  const incomeNo = sanitizeId(income.incomeNo, 'INC');
  const nowIso = new Date().toISOString();
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.income, { incomeNo });
  return {
    ...income,
    incomeNo,
    createdAt: income.createdAt || nowIso,
    updatedAt: income.updatedAt || nowIso,
  };
}

export function subscribeIncomeFromFirestore(
  onData: (items: IncomeVoucherDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('income', options);
  if (!scope.allowed) {
    reportModuleSyncState('income', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('income', { phase: 'loading' });
  return subscribeApiResource<IncomeVoucherDoc[]>(
    API_SYNC_TOPICS.income,
    async () => {
      const res = await erpApi.listIncome();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('income', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync income records';
      recordCloudSyncError(msg);
      reportModuleSyncError('income', error);
      if (onError) onError(error);
    }
  );
}

export function mapFirestoreAttendanceDoc(
  docId: string,
  data: Record<string, unknown>
): AttendanceDoc {
  const attendanceId = String(data.attendanceId || docId);
  const updatedAtIso = timestampToIso(data.updatedAt);
  return {
    attendanceId,
    date: String(data.date || ''),
    empId: String(data.empId || ''),
    employeeName: String(data.employeeName || ''),
    department: String(data.department || 'Operations'),
    checkInTime: String(data.checkInTime || ''),
    checkOutTime: typeof data.checkOutTime === 'string' ? data.checkOutTime : undefined,
    status: (data.status as AttendanceDoc['status']) || 'Present',
    remarks: typeof data.remarks === 'string' ? data.remarks : undefined,
    markedBy: String(data.markedBy || ''),
    createdAt: timestampToIso(data.createdAt),
    updatedAt: updatedAtIso,
  };
}

export async function saveAttendanceToFirestore(record: AttendanceDoc): Promise<AttendanceDoc> {
  assertAuthenticatedApiSession('save attendance');
  const datePart = boundStr(record.date || new Date().toISOString().slice(0, 10), 16);
  const empId = sanitizeId(record.empId, 'EMP');
  const attendanceId = sanitizeId(record.attendanceId || `${datePart}_${empId}`, 'ATT');
  const nowIso = new Date().toISOString();
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.attendance, { attendanceId });
  return {
    ...record,
    attendanceId,
    date: datePart,
    empId,
    createdAt: record.createdAt || nowIso,
    updatedAt: record.updatedAt || nowIso,
  };
}

export function subscribeAttendanceFromFirestore(
  onData: (records: AttendanceDoc[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('attendance', options);
  if (!scope.allowed) {
    reportModuleSyncState('attendance', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('attendance', { phase: 'loading' });
  return subscribeApiResource<AttendanceDoc[]>(
    API_SYNC_TOPICS.attendance,
    async () => {
      const res = await financeApi.getAttendance();
      const rows = Array.isArray(res.data) ? (res.data as AttendanceDoc[]) : [];
      return [...rows].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('attendance', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync attendance records';
      recordCloudSyncError(msg);
      reportModuleSyncError('attendance', error);
      if (onError) onError(error);
    }
  );
}
