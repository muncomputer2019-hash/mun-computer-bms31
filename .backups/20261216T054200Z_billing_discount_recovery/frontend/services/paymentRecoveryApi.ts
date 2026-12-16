import { getAuthToken, securityRequest } from './securityApi';
import type {
  ComputedPaymentState,
  ContactMethod,
  CustomerPromiseRecord,
  CustomerRecoverySummary,
  DueRecoveryRow,
  DueRecoverySummary,
  FollowUpStatus,
  PaymentAuditLogRecord,
  PaymentCorrectionRecord,
  PaymentFollowUpRecord,
  RecoveryPaymentStatus,
  ReminderEventRecord,
  ReportFilterBucket,
  ReportSortMode,
} from '../../shared/paymentRecovery';

export interface RecoverySummaryResponse extends DueRecoverySummary {
  activeReminders: number;
  totalApplications: number;
}

export interface RecoveryAssignableUser {
  userId: string;
  fullName: string;
  role: string;
}

export interface RecoveryReportResponse {
  todayKolkata: string;
  rows: DueRecoveryRow[];
  totals: {
    count: number;
    totalPayable: number;
    cumulativePaid: number;
    remainingDue: number;
  };
  summary: DueRecoverySummary;
  assignableUsers: RecoveryAssignableUser[];
  quickDayPresets: readonly number[];
  followUpStatuses: readonly FollowUpStatus[];
}

export interface RecoveryApplicationDossier {
  todayKolkata: string;
  row: DueRecoveryRow;
  financialState: ComputedPaymentState;
  payments: Array<Record<string, unknown>>;
  refunds: Array<Record<string, unknown>>;
  corrections: PaymentCorrectionRecord[];
  promises: CustomerPromiseRecord[];
  followUps: PaymentFollowUpRecord[];
  reminders: ReminderEventRecord[];
  auditLogs: PaymentAuditLogRecord[];
  quickDayPresets: readonly number[];
}

export interface RecoveryCustomerProfileResponse {
  todayKolkata: string;
  summary: CustomerRecoverySummary;
  paymentHistory: Array<Record<string, unknown>>;
  correctionHistory: PaymentCorrectionRecord[];
  promiseHistory: CustomerPromiseRecord[];
  followUpHistory: PaymentFollowUpRecord[];
}

export interface RecoveryReportQuery {
  bucket?: ReportFilterBucket;
  customerId?: string;
  applicationNo?: string;
  assignedUser?: string;
  followUpStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  sortBy?: ReportSortMode;
}

function buildQuery(params: RecoveryReportQuery): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      qs.set(k, String(v));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export const paymentRecoveryApi = {
  getSummary: () =>
    securityRequest<RecoverySummaryResponse>('/api/erp/recovery/summary'),

  getReport: (params: RecoveryReportQuery = {}) =>
    securityRequest<RecoveryReportResponse>(
      `/api/erp/recovery/report${buildQuery(params)}`
    ),

  getApplicationDossier: (applicationNo: string) =>
    securityRequest<RecoveryApplicationDossier>(
      `/api/erp/recovery/applications/${encodeURIComponent(applicationNo)}`
    ),

  getCustomerProfile: (customerId: string) =>
    securityRequest<RecoveryCustomerProfileResponse>(
      `/api/erp/recovery/customers/${encodeURIComponent(customerId)}`
    ),

  correctPayment: (
    applicationNo: string,
    payload: {
      newPaymentStatus: RecoveryPaymentStatus;
      correctedPaidAmount: number;
      expectedPaidAmount?: number;
      paymentMethod?: string;
      reason: string;
      confirmed: boolean;
      idempotencyKey: string;
      quickDays?: number;
      promisedPaymentDate?: string;
      nextFollowUpDate?: string;
      extensionReason?: string;
      followUpNotes?: string;
      assignedUserId?: string;
    }
  ) =>
    securityRequest<{
      correction: PaymentCorrectionRecord;
      financialState: ComputedPaymentState;
      row: DueRecoveryRow;
    }>(`/api/erp/recovery/applications/${encodeURIComponent(applicationNo)}/correct`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  recordPayment: (
    applicationNo: string,
    payload: {
      amount: number;
      paymentMethod: string;
      upiReference?: string;
      notes?: string;
      nextFollowUpDate?: string;
      idempotencyKey: string;
    }
  ) =>
    securityRequest<{
      payment: Record<string, unknown>;
      financialState: ComputedPaymentState;
      row: DueRecoveryRow;
    }>(`/api/erp/recovery/applications/${encodeURIComponent(applicationNo)}/payments`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  setPromiseDate: (
    applicationNo: string,
    payload: {
      quickDays?: number;
      promisedPaymentDate?: string;
      nextFollowUpDate?: string;
      extensionReason?: string;
      notes?: string;
      assignedUserId?: string;
      contactMethod?: ContactMethod;
    }
  ) =>
    securityRequest<{
      promise: CustomerPromiseRecord;
      followUp: PaymentFollowUpRecord;
      row: DueRecoveryRow;
    }>(`/api/erp/recovery/applications/${encodeURIComponent(applicationNo)}/promise`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createFollowUp: (payload: {
    applicationNo: string;
    status: FollowUpStatus;
    contactMethod: ContactMethod;
    nextFollowUpDate?: string;
    currentPromisedDate?: string;
    assignedUserId?: string;
    notes: string;
    customerResponse?: string;
  }) =>
    securityRequest<PaymentFollowUpRecord>('/api/erp/recovery/follow-ups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  addFollowUpEntry: (
    followUpId: string,
    payload: {
      status: FollowUpStatus;
      contactMethod: ContactMethod;
      notes: string;
      customerResponse?: string;
      newPromisedDate?: string;
      nextFollowUpDate?: string;
      extensionReason?: string;
      assignedUserId?: string;
    }
  ) =>
    securityRequest<PaymentFollowUpRecord>(
      `/api/erp/recovery/follow-ups/${encodeURIComponent(followUpId)}/entries`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  listReminders: () =>
    securityRequest<{
      todayKolkata: string;
      fast2smsConfigured: boolean;
      reminders: ReminderEventRecord[];
    }>('/api/erp/recovery/reminders'),

  runReminders: (sendExternalSms = false) =>
    securityRequest<{
      todayKolkata: string;
      createdCount: number;
      skippedDuplicates: number;
      reminders: ReminderEventRecord[];
    }>('/api/erp/recovery/reminders/run', {
      method: 'POST',
      body: JSON.stringify({ sendExternalSms }),
    }),

  downloadExport: async (
    format: 'excel' | 'pdf',
    query: RecoveryReportQuery = {}
  ): Promise<void> => {
    const token = getAuthToken();
    const res = await fetch('/api/erp/recovery/export', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ format, ...query }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => 'Export failed');
      throw new Error(errText || 'Failed to export report');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mun-due-recovery.${format === 'pdf' ? 'pdf' : 'xlsx'}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
