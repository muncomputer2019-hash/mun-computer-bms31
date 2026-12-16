import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import {
  addKolkataDays,
  ALL_FOLLOW_UP_STATUSES,
  buildCustomerRecoverySummary,
  buildDueRecoverySummary,
  computeApplicationPaymentState,
  diffKolkataDays,
  filterDueRecoveryRows,
  getEffectivePaymentDelta,
  getKolkataDateStr,
  isValidIsoDateStr,
  normalizePaymentStatus,
  PROMISE_QUICK_DAYS,
  resolveEffectiveFollowUpStatus,
  roundMoney,
  sortDueRecoveryRows,
  type ContactMethod,
  type CustomerPromiseRecord,
  type DueRecoveryRow,
  type FollowUpStatus,
  type PaymentAuditLogRecord,
  type PaymentCorrectionRecord,
  type PaymentFollowUpRecord,
  type RecoveryPaymentStatus,
  type ReminderEventKind,
  type ReminderEventRecord,
  type ReportFilterBucket,
  type ReportSortMode,
} from '../shared/paymentRecovery.js';
import { fromPaise, toPaise } from '../shared/billingDiscount.js';
import { sanitizeText } from './crypto.js';
import type { ErpStore } from './erpStore.js';
import type { ErpApplication, ErpPaymentRecord } from './erpTypes.js';
import { isFast2SmsConfigured, sendFast2SmsTemplateMessage } from './fast2smsService.js';
import { commitRecordRevisionsAtomic } from './firestoreRepo.js';
import type { SecurityStore } from './securityStore.js';
import type { ServerUser } from './types.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
}

const VALID_PAYMENT_METHODS = ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'] as const;
const VALID_CONTACT_METHODS: readonly ContactMethod[] = [
  'Phone Call',
  'WhatsApp',
  'SMS',
  'In-Person',
  'Email',
  'Other',
];

const appLocks = new Map<string, Promise<void>>();

async function withAppLock<T>(applicationNo: string, fn: () => Promise<T>): Promise<T> {
  const key = applicationNo.trim().toUpperCase();
  const prev = appLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  appLocks.set(key, prev.then(() => current));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (appLocks.get(key) === current) {
      appLocks.delete(key);
    }
  }
}

function ok(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function fail(res: Response, message: string, status = 400, code?: string) {
  return res.status(status).json({
    success: false,
    message,
    ...(code ? { code } : {}),
    meta: { timestamp: new Date().toISOString() },
  });
}

function getNetPayableForApp(application: ErpApplication): number {
  const subtotalPaise = Math.max(
    0,
    toPaise(Number(application.subtotalAmount ?? application.serviceSnapshot.customerChargeSnapshot ?? 0) || 0)
  );
  const serviceChargePaise = Math.max(
    0,
    toPaise(Number(application.serviceSnapshot.customerChargeSnapshot ?? 0) || 0)
  );
  const govtFeePaise = Math.max(0, toPaise(Number(application.govtFeeAmount ?? 0) || 0));
  const otherChargesPaise = Math.max(0, toPaise(Number(application.otherChargesAmount ?? 0) || 0));
  const grossPaise =
    application.grossBillAmount !== undefined && application.grossBillAmount !== null
      ? Math.max(0, toPaise(Number(application.grossBillAmount) || 0))
      : Math.max(subtotalPaise, serviceChargePaise + govtFeePaise + otherChargesPaise);
  const discountPaise = Math.min(
    grossPaise,
    Math.max(0, toPaise(Number(application.discountAmount ?? 0) || 0))
  );
  return fromPaise(Math.max(0, grossPaise - discountPaise));
}

function timingSafeSecretEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function makeShortId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

export function registerPaymentRecoveryRoutes(
  app: Express,
  securityStore: SecurityStore,
  erp: ErpStore,
  requireAuth: (req: AuthedRequest, res: Response, next: () => void) => void
) {
  const resolveUserName = (userId?: string | null): string => {
    if (!userId) return '';
    const u = securityStore.findUserByUserId(userId);
    return u?.fullName || u?.userId || userId;
  };

  const appendAudit = (entry: Omit<PaymentAuditLogRecord, 'auditId' | 'createdAt'>) => {
    const rec: PaymentAuditLogRecord = {
      ...entry,
      auditId: makeShortId('PAUD'),
      createdAt: new Date().toISOString(),
    };
    erp.paymentAuditLogs.unshift(rec);
    return rec;
  };

  const getAppLatestPromise = (applicationNo: string): CustomerPromiseRecord | null => {
    const list = erp.customerPromises
      .filter((p) => p.applicationNo === applicationNo && p.status !== 'Cancelled')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return list[0] || null;
  };

  const getAppLatestFollowUp = (applicationNo: string): PaymentFollowUpRecord | null => {
    const list = erp.recoveryFollowUps
      .filter((f) => f.applicationNo === applicationNo)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return list[0] || null;
  };

  const getComputedForApp = (application: ErpApplication) => {
    const appPayments = erp.payments.filter((p) => p.applicationNo === application.applicationNo);
    const appRefunds = erp.refunds.filter((r) => r.applicationNo === application.applicationNo);
    const netPayable = getNetPayableForApp(application);
    return {
      appPayments,
      appRefunds,
      state: computeApplicationPaymentState(netPayable, appPayments, appRefunds),
    };
  };

  const buildRowForApp = (
    application: ErpApplication,
    todayKolkata: string
  ): DueRecoveryRow => {
    const { appPayments, state } = getComputedForApp(application);
    const customer = erp.customers.find((c) => c.customerId === application.customerId);
    const promise = getAppLatestPromise(application.applicationNo);
    const followUp = getAppLatestFollowUp(application.applicationNo);

    const promisedPaymentDate =
      followUp?.currentPromisedDate ||
      promise?.promisedPaymentDate ||
      application.promisedPaymentDate ||
      null;
    const previousPromisedDate =
      followUp?.previousPromisedDate || promise?.previousPromisedDate || null;
    const nextFollowUpDate =
      followUp?.nextFollowUpDate ||
      promise?.nextFollowUpDate ||
      application.nextFollowUpDate ||
      null;

    let daysRemaining: number | null = null;
    let daysOverdue = 0;
    if (state.remainingDue > 0.009) {
      const refDate = promisedPaymentDate || nextFollowUpDate;
      if (refDate && isValidIsoDateStr(refDate)) {
        const diff = diffKolkataDays(todayKolkata, refDate);
        if (diff >= 0) {
          daysRemaining = diff;
          daysOverdue = 0;
        } else {
          daysRemaining = 0;
          daysOverdue = Math.abs(diff);
        }
      }
    }

    const effectiveFollowUpStatus = resolveEffectiveFollowUpStatus(
      followUp,
      state.remainingDue,
      todayKolkata
    );

    const methodsUsed = Array.from(
      new Set(
        appPayments
          .filter((p) => (p.entryKind || 'PAYMENT') === 'PAYMENT' && getEffectivePaymentDelta(p) > 0)
          .map((p) => p.paymentMethod)
          .filter(Boolean)
      )
    );

    const isZeroPayableSettled = Boolean(
      state.netPayable === 0 &&
        !['Cancelled', 'Rejected'].includes(String(application.status || '')) &&
        state.refundedAmount === 0
    );

    return {
      applicationNo: application.applicationNo,
      customerId: application.customerId,
      customerName: customer?.fullName || application.customerSnapshot?.fullName || '',
      mobileNumber: customer?.mobile || application.customerSnapshot?.mobile || '',
      serviceName: application.serviceSnapshot.name,
      createdAt: application.createdAt,
      totalPayable: state.netPayable,
      cumulativePaid: state.cumulativePaid,
      remainingDue: state.remainingDue,
      paymentStatus: state.paymentStatus,
      paymentStatusDisplay: isZeroPayableSettled ? 'Fully Paid - Zero Payable' : state.paymentStatus,
      isZeroPayableSettled,
      promisedPaymentDate,
      previousPromisedDate,
      daysRemaining,
      daysOverdue,
      lastFollowUpDate: followUp?.lastContactDate || null,
      nextFollowUpDate,
      followUpStatus: effectiveFollowUpStatus,
      followUpId: followUp?.followUpId || null,
      assignedUserId:
        followUp?.assignedUserId || promise?.assignedUserId || application.assignedStaffId || null,
      assignedUserName:
        followUp?.assignedUserName ||
        promise?.assignedUserName ||
        resolveUserName(application.assignedStaffId),
      isDisputed: effectiveFollowUpStatus === 'Disputed' || followUp?.status === 'Disputed',
      isNoResponse:
        effectiveFollowUpStatus === 'No Response' || followUp?.status === 'No Response',
      paymentMethodsUsed: methodsUsed,
    };
  };

  const getScopedRows = (actor: ServerUser, todayKolkata: string): DueRecoveryRow[] => {
    const activeApps = erp.applications.filter(
      (a) => !a.archivedAt && !erp.deletedApplicationNos.has(a.applicationNo)
    );
    const rows = activeApps.map((a) => buildRowForApp(a, todayKolkata));
    if (actor.role === 'ADMIN' || actor.role === 'MANAGER') {
      return rows;
    }
    // STAFF can view only assigned or permitted follow-up records
    return rows.filter(
      (r) =>
        r.assignedUserId === actor.userId ||
        r.assignedUserId === actor.firebaseUid
    );
  };

  const reconcileApplicationState = (
    application: ErpApplication,
    actor: ServerUser,
    options?: {
      sourcePaymentTxnId?: string;
      preservePromiseHistory?: boolean;
    }
  ) => {
    const now = new Date().toISOString();
    const todayKolkata = getKolkataDateStr(now);
    const { state } = getComputedForApp(application);

    // Sync active follow-up balances
    const appFollowUps = erp.recoveryFollowUps.filter(
      (f) => f.applicationNo === application.applicationNo
    );
    for (const fu of appFollowUps) {
      fu.totalPayable = state.netPayable;
      fu.cumulativePaid = state.cumulativePaid;
      fu.remainingDue = state.remainingDue;
      fu.updatedAt = now;

      if (state.remainingDue <= 0.009) {
        if (fu.status !== 'Closed' && fu.status !== 'Payment Received') {
          const prevStatus = fu.status;
          fu.status = 'Payment Received';
          fu.closedAt = now;
          fu.closedReason = 'Balance fully settled via verified payment reconciliation';
          fu.history.unshift({
            entryId: makeShortId('FHE'),
            timestamp: now,
            actorUserId: actor.userId,
            actorName: actor.fullName,
            actorRole: actor.role,
            contactMethod: 'Other',
            previousStatus: prevStatus,
            newStatus: 'Payment Received',
            notes: 'Application balance reached ₹0. Active follow-up automatically closed.',
            verifiedPaymentTxnId: options?.sourcePaymentTxnId,
          });
        }
      } else if (fu.status === 'Closed' || fu.status === 'Payment Received') {
        const prevStatus = fu.status;
        fu.status = fu.currentPromisedDate
          ? diffKolkataDays(todayKolkata, fu.currentPromisedDate) < 0
            ? 'Overdue'
            : diffKolkataDays(todayKolkata, fu.currentPromisedDate) === 0
              ? 'Due Today'
              : 'Customer Promised Payment'
          : 'Upcoming';
        fu.closedAt = null;
        fu.closedReason = null;
        fu.reopenedAt = now;
        fu.history.unshift({
          entryId: makeShortId('FHE'),
          timestamp: now,
          actorUserId: actor.userId,
          actorName: actor.fullName,
          actorRole: actor.role,
          contactMethod: 'Other',
          previousStatus: prevStatus,
          newStatus: fu.status,
          notes: `Balance reopened to ₹${state.remainingDue.toFixed(2)} following payment correction/adjustment.`,
        });
      }
    }

    // Cancel future reminders when settled
    if (state.remainingDue <= 0.009) {
      for (const rem of erp.reminderEvents) {
        if (
          rem.applicationNo === application.applicationNo &&
          rem.deliveryStatus !== 'Cancelled' &&
          rem.targetDate >= todayKolkata
        ) {
          rem.deliveryStatus = 'Cancelled';
          rem.cancelledReason = 'Application fully paid';
          rem.updatedAt = now;
        }
      }
      for (const pr of erp.customerPromises) {
        if (
          pr.applicationNo === application.applicationNo &&
          (pr.status === 'Active' || pr.status === 'Overdue')
        ) {
          pr.status = 'Fulfilled';
        }
      }
    } else if (!options?.preservePromiseHistory) {
      // Keep previous promises intact — only update Active/Fulfilled state when balance reopens
      const latestPromise = getAppLatestPromise(application.applicationNo);
      if (latestPromise && latestPromise.status === 'Fulfilled') {
        latestPromise.status =
          diffKolkataDays(todayKolkata, latestPromise.promisedPaymentDate) < 0
            ? 'Overdue'
            : 'Active';
      }
    }

    return state;
  };

  const runReminderSweep = async (options: {
    actorUserId?: string;
    actorName?: string;
    actorRole?: string;
    sendExternalSms?: boolean;
    todayOverride?: string;
  }) => {
    const now = new Date().toISOString();
    const todayKolkata = isValidIsoDateStr(options.todayOverride)
      ? options.todayOverride
      : getKolkataDateStr(now);
    const activeApps = erp.applications.filter(
      (a) => !a.archivedAt && !erp.deletedApplicationNos.has(a.applicationNo)
    );
    const createdReminders: ReminderEventRecord[] = [];
    let skippedDuplicates = 0;

    const emitReminder = async (params: {
      row: DueRecoveryRow;
      kind: ReminderEventKind;
      targetDate: string;
      message: string;
    }) => {
      const eventKey = `${params.row.applicationNo}:${params.kind}:${params.targetDate}`;
      if (erp.reminderEvents.some((r) => r.eventKey === eventKey && r.deliveryStatus !== 'Cancelled')) {
        skippedDuplicates += 1;
        return;
      }

      let deliveryStatus: ReminderEventRecord['deliveryStatus'] = 'Delivered';
      let channel: ReminderEventRecord['channel'] = 'IN_APP';

      // Create persistent in-app dashboard notification
      const notifId = erp.nextNumericId('notif');
      erp.notifications.unshift({
        id: notifId,
        notificationId: `NTF-REC-${notifId}`,
        applicationNo: params.row.applicationNo,
        customerId: params.row.customerId,
        channel: 'DASHBOARD',
        eventKey,
        recipient: params.row.assignedUserId || 'ADMIN',
        recipientUserId: params.row.assignedUserId || undefined,
        messagePreview: params.message,
        consentChecked: true,
        consentGranted: true,
        status: 'Delivered (Internal)',
        statusReason: 'In-app payment recovery reminder generated',
        createdBy: options.actorUserId || 'SYSTEM_SCHEDULER',
        createdAt: now,
      });

      // Optional SMS only when explicitly configured AND customer granted consent
      if (options.sendExternalSms && params.row.mobileNumber) {
        const customer = erp.customers.find((c) => c.customerId === params.row.customerId);
        const hasConsent = Boolean(
          customer?.consents?.some(
            (c) =>
              (c.category === 'PAYMENT_REMINDER_CONSENT' || c.category === 'SMS_CONSENT') &&
              c.granted
          )
        );
        if (!hasConsent) {
          deliveryStatus = 'Skipped (No Consent)';
        } else if (!isFast2SmsConfigured()) {
          deliveryStatus = 'Not Configured';
        } else {
          const smsRes = await sendFast2SmsTemplateMessage({
            mobile: params.row.mobileNumber,
            purpose: 'PAYMENT_RECEIVED',
            variables: [params.row.customerName, params.row.applicationNo, params.row.remainingDue],
            fallbackText: params.message,
          }).catch(() => ({ sent: false }));
          if (smsRes && smsRes.sent) {
            channel = 'SMS';
            deliveryStatus = 'Delivered';
          } else {
            deliveryStatus = 'Failed';
          }
        }
      }

      const rec: ReminderEventRecord = {
        reminderId: makeShortId('REM'),
        eventKey,
        kind: params.kind,
        applicationNo: params.row.applicationNo,
        customerId: params.row.customerId,
        customerName: params.row.customerName,
        customerMobile: params.row.mobileNumber,
        remainingDue: params.row.remainingDue,
        targetDate: params.targetDate,
        assignedUserId: params.row.assignedUserId || 'ADMIN',
        channel,
        deliveryStatus,
        message: params.message,
        createdAt: now,
        updatedAt: now,
      };
      erp.reminderEvents.unshift(rec);
      createdReminders.push(rec);

      appendAudit({
        applicationNo: params.row.applicationNo,
        customerId: params.row.customerId,
        action: 'REMINDER_TRIGGERED',
        actorUserId: options.actorUserId || 'SYSTEM_SCHEDULER',
        actorName: options.actorName || 'Reminder Engine',
        actorRole: options.actorRole || 'SYSTEM',
        summary: `${params.kind} reminder created for ${params.row.applicationNo} (₹${params.row.remainingDue.toFixed(2)})`,
        metadata: { eventKey, targetDate: params.targetDate, deliveryStatus },
      });
    };

    for (const appRec of activeApps) {
      const row = buildRowForApp(appRec, todayKolkata);
      if (row.remainingDue <= 0.009) continue;

      if (row.promisedPaymentDate && isValidIsoDateStr(row.promisedPaymentDate)) {
        const diff = diffKolkataDays(todayKolkata, row.promisedPaymentDate);
        if (diff < 0) {
          await emitReminder({
            row,
            kind: 'OVERDUE',
            targetDate: row.promisedPaymentDate,
            message: `OVERDUE: ${row.customerName} (${row.customerId}) · ${row.applicationNo} has ₹${row.remainingDue.toFixed(2)} overdue by ${Math.abs(diff)} day(s) (promised ${row.promisedPaymentDate}).`,
          });
        } else if (diff === 0) {
          await emitReminder({
            row,
            kind: 'DUE_TODAY',
            targetDate: row.promisedPaymentDate,
            message: `DUE TODAY: ${row.customerName} (${row.customerId}) promised ₹${row.remainingDue.toFixed(2)} today for ${row.applicationNo}.`,
          });
        } else if (diff <= 3) {
          await emitReminder({
            row,
            kind: 'UPCOMING',
            targetDate: row.promisedPaymentDate,
            message: `UPCOMING: ${row.customerName} (${row.customerId}) payment of ₹${row.remainingDue.toFixed(2)} is due in ${diff} day(s) (${row.promisedPaymentDate}) for ${row.applicationNo}.`,
          });
        }
      }

      if (
        row.nextFollowUpDate &&
        isValidIsoDateStr(row.nextFollowUpDate) &&
        row.nextFollowUpDate === todayKolkata &&
        row.followUpStatus !== 'Closed'
      ) {
        await emitReminder({
          row,
          kind: 'NEXT_FOLLOW_UP',
          targetDate: row.nextFollowUpDate,
          message: `FOLLOW-UP TODAY: Contact ${row.customerName} (${row.mobileNumber || 'no mobile'}) regarding ₹${row.remainingDue.toFixed(2)} due on ${row.applicationNo}.`,
        });
      }
    }

    return {
      todayKolkata,
      createdCount: createdReminders.length,
      skippedDuplicates,
      reminders: createdReminders,
    };
  };

  // =========================================================================
  // 1. Dashboard Summary (10 Real Clickable Summary Cards)
  // =========================================================================
  app.get('/api/erp/recovery/summary', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const todayKolkata = isValidIsoDateStr(String(req.query.asOfDate || ''))
      ? String(req.query.asOfDate)
      : getKolkataDateStr();
    const rows = getScopedRows(actor, todayKolkata);
    const summary = buildDueRecoverySummary(rows, todayKolkata);
    const activeReminders = erp.reminderEvents.filter(
      (r) =>
        r.deliveryStatus !== 'Cancelled' &&
        (actor.role === 'ADMIN' ||
          actor.role === 'MANAGER' ||
          r.assignedUserId === actor.userId)
    ).length;

    return ok(res, {
      ...summary,
      activeReminders,
      totalApplications: rows.length,
    });
  });

  // =========================================================================
  // 2. Customer Due & Payment Follow-up Report
  // =========================================================================
  app.get('/api/erp/recovery/report', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const todayKolkata = isValidIsoDateStr(String(req.query.asOfDate || ''))
      ? String(req.query.asOfDate)
      : getKolkataDateStr();
    const baseRows = getScopedRows(actor, todayKolkata);
    const filtered = filterDueRecoveryRows(baseRows, {
      bucket: String(req.query.bucket || 'all') as ReportFilterBucket,
      customerId: req.query.customerId ? String(req.query.customerId) : undefined,
      applicationNo: req.query.applicationNo ? String(req.query.applicationNo) : undefined,
      assignedUser: req.query.assignedUser ? String(req.query.assignedUser) : undefined,
      followUpStatus: req.query.followUpStatus ? String(req.query.followUpStatus) : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom) : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      todayKolkata,
    });
    const sorted = sortDueRecoveryRows(
      filtered,
      String(req.query.sortBy || 'highest_due') as ReportSortMode
    );

    const totals = sorted.reduce(
      (acc, r) => {
        acc.totalPayable += r.totalPayable;
        acc.cumulativePaid += r.cumulativePaid;
        acc.remainingDue += r.remainingDue;
        return acc;
      },
      { totalPayable: 0, cumulativePaid: 0, remainingDue: 0 }
    );

    const assignableUsers = securityStore.users
      .filter((u) => u.status === 'ACTIVE')
      .map((u) => ({ userId: u.userId, fullName: u.fullName, role: u.role }));

    return ok(res, {
      todayKolkata,
      rows: sorted,
      totals: {
        count: sorted.length,
        totalPayable: roundMoney(totals.totalPayable),
        cumulativePaid: roundMoney(totals.cumulativePaid),
        remainingDue: roundMoney(totals.remainingDue),
      },
      summary: buildDueRecoverySummary(baseRows, todayKolkata),
      assignableUsers,
      quickDayPresets: PROMISE_QUICK_DAYS,
      followUpStatuses: ALL_FOLLOW_UP_STATUSES,
    });
  });

  // =========================================================================
  // 3. Application Recovery Dossier
  // =========================================================================
  app.get('/api/erp/recovery/applications/:appNo', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appNo = decodeURIComponent(req.params.appNo);
    const application = erp.applications.find((a) => a.applicationNo === appNo);
    if (!application) return fail(res, 'Application not found.', 404);

    if (
      actor.role === 'STAFF' &&
      application.assignedStaffId !== actor.userId &&
      !erp.recoveryFollowUps.some(
        (f) => f.applicationNo === appNo && f.assignedUserId === actor.userId
      )
    ) {
      return fail(res, 'Forbidden: you do not have access to this application.', 403);
    }

    const todayKolkata = getKolkataDateStr();
    const { appPayments, appRefunds, state } = getComputedForApp(application);
    const row = buildRowForApp(application, todayKolkata);
    const corrections = erp.paymentCorrections.filter((c) => c.applicationNo === appNo);
    const promises = erp.customerPromises.filter((p) => p.applicationNo === appNo);
    const followUps = erp.recoveryFollowUps.filter((f) => f.applicationNo === appNo);
    const reminders = erp.reminderEvents.filter((r) => r.applicationNo === appNo);
    const auditLogs = erp.paymentAuditLogs.filter((l) => l.applicationNo === appNo);

    return ok(res, {
      todayKolkata,
      row,
      financialState: state,
      payments: appPayments,
      refunds: appRefunds,
      corrections,
      promises,
      followUps,
      reminders,
      auditLogs,
      quickDayPresets: PROMISE_QUICK_DAYS,
    });
  });

  // =========================================================================
  // 4. Customer Profile Recovery Summary (Multi-app without double counting)
  // =========================================================================
  app.get('/api/erp/recovery/customers/:customerId', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const customerId = decodeURIComponent(req.params.customerId).trim();
    const customer = erp.customers.find((c) => c.customerId === customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    const todayKolkata = getKolkataDateStr();
    const scopedRows = getScopedRows(actor, todayKolkata).filter(
      (r) => r.customerId === customerId
    );
    const summary = buildCustomerRecoverySummary(
      customer.customerId,
      customer.fullName,
      customer.mobile || '',
      scopedRows
    );

    const appNoSet = new Set(scopedRows.map((r) => r.applicationNo));
    const paymentHistory = erp.payments
      .filter((p) => p.customerId === customerId && appNoSet.has(p.applicationNo))
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
    const correctionHistory = erp.paymentCorrections
      .filter((c) => c.customerId === customerId && appNoSet.has(c.applicationNo))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const promiseHistory = erp.customerPromises
      .filter((p) => p.customerId === customerId && appNoSet.has(p.applicationNo))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const followUpHistory = erp.recoveryFollowUps
      .filter((f) => f.customerId === customerId && appNoSet.has(f.applicationNo))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return ok(res, {
      todayKolkata,
      summary,
      paymentHistory,
      correctionHistory,
      promiseHistory,
      followUpHistory,
    });
  });

  // =========================================================================
  // 5. ADMIN-ONLY Payment Status Correction (with immutable reversal/adjustment)
  // =========================================================================
  app.post('/api/erp/recovery/applications/:appNo/correct', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'ADMIN') {
      return fail(
        res,
        'Forbidden: payment status corrections and reversals require ADMIN authorization.',
        403,
        'ADMIN_ONLY'
      );
    }

    const appNo = decodeURIComponent(req.params.appNo).trim();
    const b = req.body ?? {};
    const idempotencyKey = sanitizeText(
      String(b.idempotencyKey || req.headers['idempotency-key'] || '')
    ).trim();
    if (idempotencyKey) {
      const existing = erp.paymentCorrections.find((c) => c.idempotencyKey === idempotencyKey);
      if (existing) {
        return fail(
          res,
          'Duplicate correction request rejected (idempotency key already processed).',
          409,
          'DUPLICATE_CORRECTION'
        );
      }
    }

    if (b.confirmed !== true) {
      return fail(res, 'Admin confirmation checkbox is required before saving a payment correction.', 422);
    }
    const reason = sanitizeText(String(b.reason || '')).trim();
    if (reason.length < 5) {
      return fail(res, 'Correction reason (at least 5 characters) is required.', 422);
    }

    try {
      const result = await withAppLock(appNo, async () => {
        const application = erp.applications.find((a) => a.applicationNo === appNo);
        if (!application) {
          throw Object.assign(new Error('Application not found.'), { status: 404 });
        }

        // Optimistic concurrency guard when caller supplies expectedPaidAmount
        const { appPayments, state: prevState } = getComputedForApp(application);
        if (
          b.expectedPaidAmount !== undefined &&
          Math.abs(roundMoney(Number(b.expectedPaidAmount)) - prevState.cumulativePaid) > 0.01
        ) {
          throw Object.assign(
            new Error(
              `Concurrent update conflict: expected paid ₹${Number(b.expectedPaidAmount).toFixed(2)}, but current paid is ₹${prevState.cumulativePaid.toFixed(2)}. Please reload and retry.`
            ),
            { status: 409, code: 'CONCURRENT_UPDATE' }
          );
        }

        const correctedPaid = roundMoney(Number(b.correctedPaidAmount));
        if (!Number.isFinite(correctedPaid) || correctedPaid < 0) {
          throw Object.assign(
            new Error('Corrected paid amount must be zero or a positive number.'),
            { status: 422 }
          );
        }
        if (correctedPaid > prevState.netPayable + 0.009) {
          throw Object.assign(
            new Error(
              `Overpayment rejected: corrected paid amount (₹${correctedPaid.toFixed(2)}) cannot exceed net payable (₹${prevState.netPayable.toFixed(2)}).`
            ),
            { status: 422, code: 'OVERPAYMENT_NOT_ALLOWED' }
          );
        }

        const requestedStatus = normalizePaymentStatus(b.newPaymentStatus);
        const derivedStatus: RecoveryPaymentStatus =
          prevState.netPayable <= 0.009 || correctedPaid >= prevState.netPayable - 0.009
            ? 'Fully Paid'
            : correctedPaid <= 0.009
              ? 'Due'
              : 'Partial Paid';

        if (b.newPaymentStatus && requestedStatus !== derivedStatus) {
          throw Object.assign(
            new Error(
              `Payment status mismatch: paid amount ₹${correctedPaid.toFixed(2)} of ₹${prevState.netPayable.toFixed(2)} corresponds to "${derivedStatus}", not "${requestedStatus}".`
            ),
            { status: 422, code: 'STATUS_AMOUNT_MISMATCH' }
          );
        }

        const delta = roundMoney(correctedPaid - prevState.cumulativePaid);
        const now = new Date().toISOString();
        const todayKolkata = getKolkataDateStr(now);
        const correctionId = makeShortId('PCOR');
        const linkedTransactionIds: string[] = [];
        let correctionType: PaymentCorrectionRecord['correctionType'] = 'STATUS_RECONCILED';

        const paymentMethod = (
          VALID_PAYMENT_METHODS.includes(String(b.paymentMethod) as (typeof VALID_PAYMENT_METHODS)[number])
            ? String(b.paymentMethod)
            : 'Cash'
        ) as ErpPaymentRecord['paymentMethod'];

        const customer = erp.customers.find((c) => c.customerId === application.customerId);
        const customerName = customer?.fullName || application.customerSnapshot?.fullName || '';

        const masterEntries: Parameters<typeof commitRecordRevisionsAtomic>[0]['entries'] = [];
        const touchedPayments: ErpPaymentRecord[] = [];
        const activeFollowUpsBefore = erp.recoveryFollowUps.filter((f) => f.applicationNo === appNo);
        const activePromisesBefore = erp.customerPromises.filter((p) => p.applicationNo === appNo);

        if (delta < -0.009) {
          const reversalAmount = roundMoney(Math.abs(delta));
          const activePayments = appPayments.filter(
            (p) => (p.entryKind || 'PAYMENT') === 'PAYMENT' && getEffectivePaymentDelta(p) > 0
          );

          if (correctedPaid <= 0.009) {
            correctionType = 'FULL_REVERSAL';
            // Mark original valid payments as reversed (preserving full history!)
            for (const orig of activePayments) {
              const revId = `REV-${Date.now()}-${erp.nextNumericId('payment')}`;
              orig.isReversed = true;
              orig.reversedAt = now;
              orig.reversedBy = actor.userId;
              orig.reversalReason = reason;
              orig.verificationStatus = 'Reversed';
              orig.linkedTransactionId = revId;
              orig.editedAt = now;
              orig.editedBy = actor.userId;
              orig.editHistory = [
                ...(orig.editHistory || []),
                {
                  editedAt: now,
                  editedBy: actor.userId,
                  editedByRole: actor.role,
                  reason: `Payment correction ${correctionId}: ${reason}`,
                  changes: [
                    { field: 'verificationStatus', oldValue: 'Confirmed', newValue: 'Reversed' },
                  ],
                },
              ];
              linkedTransactionIds.push(orig.transactionId, revId);
              touchedPayments.push(orig);

              const revPay: ErpPaymentRecord = {
                id: erp.nextNumericId('payment'),
                transactionId: revId,
                receiptNo: `MCR-REV-${correctionId.slice(-6)}`,
                applicationNo: appNo,
                customerId: application.customerId,
                customerName,
                serviceId: application.serviceSnapshot.serviceId,
                serviceName: application.serviceSnapshot.name,
                counterCode: orig.counterCode || application.assignedCounterCode || 'C1',
                collectedBy: actor.userId,
                paymentType: 'Full',
                paymentMethod: orig.paymentMethod || paymentMethod,
                amount: orig.amount,
                signedAmount: 0, // original already flipped to Reversed so net stays 0
                entryKind: 'REVERSAL',
                linkedTransactionId: orig.transactionId,
                correctionId,
                verificationStatus: 'Adjustment',
                verifiedBy: actor.userId,
                verifiedAt: now,
                recordedAt: now,
                notes: `[REVERSAL of ${orig.transactionId}] ${reason}`,
                idempotencyKey: idempotencyKey ? `${idempotencyKey}:${revId}` : undefined,
              };
              erp.payments.unshift(revPay);
              touchedPayments.push(revPay);
            }
          } else {
            correctionType = 'PARTIAL_REVERSAL';
            const revId = `ADJ-${Date.now()}-${erp.nextNumericId('payment')}`;
            linkedTransactionIds.push(revId);
            if (activePayments[0]) {
              linkedTransactionIds.push(activePayments[0].transactionId);
            }
            const adjPay: ErpPaymentRecord = {
              id: erp.nextNumericId('payment'),
              transactionId: revId,
              receiptNo: `MCR-ADJ-${correctionId.slice(-6)}`,
              applicationNo: appNo,
              customerId: application.customerId,
              customerName,
              serviceId: application.serviceSnapshot.serviceId,
              serviceName: application.serviceSnapshot.name,
              counterCode: application.assignedCounterCode || 'C1',
              collectedBy: actor.userId,
              paymentType: 'Partial',
              paymentMethod,
              amount: reversalAmount,
              signedAmount: -reversalAmount,
              entryKind: 'REVERSAL',
              linkedTransactionId: activePayments[0]?.transactionId,
              correctionId,
              verificationStatus: 'Adjustment',
              verifiedBy: actor.userId,
              verifiedAt: now,
              recordedAt: now,
              notes: `[PARTIAL REVERSAL / ADJUSTMENT] ${reason}`,
              idempotencyKey: idempotencyKey ? `${idempotencyKey}:rev` : undefined,
            };
            erp.payments.unshift(adjPay);
            touchedPayments.push(adjPay);
          }
        } else if (delta > 0.009) {
          correctionType = 'ADJUSTMENT_UP';
          const payId = `TXN-COR-${Date.now()}-${erp.nextNumericId('payment')}`;
          linkedTransactionIds.push(payId);
          const corPay: ErpPaymentRecord = {
            id: erp.nextNumericId('payment'),
            transactionId: payId,
            receiptNo: `MCR-COR-${correctionId.slice(-6)}`,
            applicationNo: appNo,
            customerId: application.customerId,
            customerName,
            serviceId: application.serviceSnapshot.serviceId,
            serviceName: application.serviceSnapshot.name,
            counterCode: application.assignedCounterCode || 'C1',
            collectedBy: actor.userId,
            paymentType: derivedStatus === 'Fully Paid' ? 'Full' : 'Partial',
            paymentMethod,
            amount: delta,
            signedAmount: delta,
            entryKind: 'PAYMENT',
            correctionId,
            verificationStatus: 'Confirmed',
            verifiedBy: actor.userId,
            verifiedAt: now,
            recordedAt: now,
            notes: `[ADMIN CORRECTION PAYMENT] ${reason}`,
            idempotencyKey: idempotencyKey ? `${idempotencyKey}:pay` : undefined,
          };
          erp.payments.unshift(corPay);
          touchedPayments.push(corPay);
        }

        // Optional Promise Date / Follow-up when new status is Due or Partial Paid
        let promisedDate: string | undefined;
        let nextFollowUpDate: string | undefined;
        let createdPromise: CustomerPromiseRecord | null = null;
        if (derivedStatus !== 'Fully Paid') {
          if (b.quickDays !== undefined && Number.isFinite(Number(b.quickDays)) && Number(b.quickDays) >= 0) {
            promisedDate = addKolkataDays(
              isValidIsoDateStr(b.startDate) ? b.startDate : todayKolkata,
              Number(b.quickDays)
            );
          } else if (isValidIsoDateStr(b.promisedPaymentDate)) {
            promisedDate = String(b.promisedPaymentDate).trim();
          }
          if (promisedDate && (promisedDate < todayKolkata || promisedDate > addKolkataDays(todayKolkata, 365))) {
            throw Object.assign(
              new Error(`Promised payment date (${promisedDate}) must be between ${todayKolkata} and ${addKolkataDays(todayKolkata, 365)}.`),
              { status: 422, code: 'INVALID_PROMISE_DATE' }
            );
          }
          if (isValidIsoDateStr(b.nextFollowUpDate)) {
            nextFollowUpDate = String(b.nextFollowUpDate).trim();
          } else if (promisedDate) {
            nextFollowUpDate = promisedDate;
          }

          if (promisedDate) {
            const prevPromise = getAppLatestPromise(appNo);
            if (prevPromise) prevPromise.status = 'Rescheduled';
            const assignedUserId = sanitizeText(
              String(b.assignedUserId || application.assignedStaffId || actor.userId)
            );
            const assignedUserName = resolveUserName(assignedUserId);

            createdPromise = {
              promiseId: makeShortId('PRM'),
              applicationNo: appNo,
              customerId: application.customerId,
              customerName,
              remainingDueAtPromise: roundMoney(prevState.netPayable - correctedPaid),
              previousPromisedDate: prevPromise?.promisedPaymentDate || null,
              promisedPaymentDate: promisedDate,
              nextFollowUpDate: nextFollowUpDate || null,
              quickDaysSelected:
                b.quickDays !== undefined ? Number(b.quickDays) : null,
              extensionReason: sanitizeText(String(b.extensionReason || reason)),
              notes: sanitizeText(String(b.followUpNotes || reason)),
              assignedUserId,
              assignedUserName,
              status: 'Active',
              source: 'correction',
              syncNextFollowUp: !b.nextFollowUpDate || nextFollowUpDate === promisedDate,
              setBy: actor.userId,
              setAt: now,
              createdBy: actor.userId,
              createdAt: now,
            };
            erp.customerPromises.unshift(createdPromise);
            application.promisedPaymentDate = promisedDate;
            application.nextFollowUpDate = nextFollowUpDate || promisedDate;

            let fu = getAppLatestFollowUp(appNo);
            if (!fu) {
              fu = {
                followUpId: makeShortId('PFU'),
                applicationNo: appNo,
                customerId: application.customerId,
                customerName,
                customerMobile: customer?.mobile || application.customerSnapshot?.mobile || '',
                totalPayable: prevState.netPayable,
                cumulativePaid: correctedPaid,
                remainingDue: roundMoney(prevState.netPayable - correctedPaid),
                previousPromisedDate: prevPromise?.promisedPaymentDate || null,
                currentPromisedDate: promisedDate,
                lastContactDate: todayKolkata,
                nextFollowUpDate: nextFollowUpDate || promisedDate,
                contactMethod: 'In-Person',
                notes: sanitizeText(String(b.followUpNotes || reason)),
                assignedUserId,
                assignedUserName,
                status: 'Customer Promised Payment',
                history: [],
                createdBy: actor.userId,
                createdAt: now,
                updatedAt: now,
              };
              erp.recoveryFollowUps.unshift(fu);
            } else {
              fu.previousPromisedDate = fu.currentPromisedDate;
              fu.currentPromisedDate = promisedDate;
              fu.nextFollowUpDate = nextFollowUpDate || promisedDate;
              fu.assignedUserId = assignedUserId;
              fu.assignedUserName = assignedUserName;
              fu.status = 'Customer Promised Payment';
              fu.updatedAt = now;
            }
            fu.history.unshift({
              entryId: makeShortId('FHE'),
              timestamp: now,
              actorUserId: actor.userId,
              actorName: actor.fullName,
              actorRole: actor.role,
              contactMethod: 'In-Person',
              previousStatus: null,
              newStatus: 'Customer Promised Payment',
              previousPromisedDate: fu.previousPromisedDate,
              newPromisedDate: promisedDate,
              newNextFollowUpDate: nextFollowUpDate || promisedDate,
              notes: sanitizeText(String(b.followUpNotes || reason)),
              extensionReason: sanitizeText(String(b.extensionReason || reason)),
            });
          }
        }

        const newState = reconcileApplicationState(application, actor);

        const correctionRecord: PaymentCorrectionRecord = {
          correctionId,
          applicationNo: appNo,
          customerId: application.customerId,
          customerName,
          previousStatus: prevState.paymentStatus,
          newStatus: newState.paymentStatus,
          previousPaidAmount: prevState.cumulativePaid,
          correctedPaidAmount: newState.cumulativePaid,
          previousRemainingDue: prevState.remainingDue,
          newRemainingDue: newState.remainingDue,
          netPayable: newState.netPayable,
          deltaAmount: delta,
          correctionType,
          linkedTransactionIds,
          reason,
          adminUserId: actor.userId,
          adminName: actor.fullName,
          adminRole: actor.role,
          idempotencyKey: idempotencyKey || undefined,
          promiseDate: promisedDate,
          nextFollowUpDate,
          createdAt: now,
        };
        erp.paymentCorrections.unshift(
          correctionRecord as unknown as (typeof erp.paymentCorrections)[number]
        );

        const auditRec = appendAudit({
          applicationNo: appNo,
          customerId: application.customerId,
          action: delta < 0 ? 'PAYMENT_REVERSED' : 'PAYMENT_CORRECTED',
          actorUserId: actor.userId,
          actorName: actor.fullName,
          actorRole: actor.role,
          summary: `${prevState.paymentStatus} (₹${prevState.cumulativePaid.toFixed(2)}) → ${newState.paymentStatus} (₹${newState.cumulativePaid.toFixed(2)}). Reason: ${reason}`,
          metadata: { correctionId, delta, linkedTransactionIds, idempotencyKey },
        });

        application.updatedAt = now;

        masterEntries.push({
          collection: 'applications',
          docId: application.applicationNo,
          record: application as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
        for (const p of touchedPayments) {
          masterEntries.push({
            collection: 'payments',
            docId: p.transactionId,
            record: p as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          });
        }
        masterEntries.push({
          collection: 'masterSettings',
          docId: `paymentCorrection:${correctionRecord.correctionId}`,
          record: correctionRecord as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
        masterEntries.push({
          collection: 'masterSettings',
          docId: `paymentAuditLog:${auditRec.auditId}`,
          record: auditRec as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
        for (const pr of erp.customerPromises.filter((p) => p.applicationNo === appNo)) {
          if (pr === createdPromise || activePromisesBefore.includes(pr)) {
            masterEntries.push({
              collection: 'masterSettings',
              docId: `customerPromise:${pr.promiseId}`,
              record: pr as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }
        }
        for (const fuRec of erp.recoveryFollowUps.filter((f) => f.applicationNo === appNo)) {
          masterEntries.push({
            collection: 'masterSettings',
            docId: `recoveryFollowUp:${fuRec.followUpId}`,
            record: fuRec as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          });
        }
        for (const rem of erp.reminderEvents.filter((r) => r.applicationNo === appNo)) {
          masterEntries.push({
            collection: 'masterSettings',
            docId: `reminderEvent:${rem.reminderId}`,
            record: rem as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          });
        }
        await commitRecordRevisionsAtomic({
          req,
          actorUserId: actor.userId,
          entries: masterEntries,
        });

        return {
          correction: correctionRecord,
          financialState: newState,
          row: buildRowForApp(application, todayKolkata),
        };
      });

      return ok(res, result, 'Payment correction saved with full audit trail.');
    } catch (err) {
      const e = err as Error & { status?: number; code?: string };
      return fail(res, e.message || 'Payment correction failed.', e.status || 400, e.code);
    }
  });

  // =========================================================================
  // 6. Record Verified Payment with Automatic Reconciliation
  // =========================================================================
  app.post('/api/erp/recovery/applications/:appNo/payments', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'ADMIN' && !securityStore.hasPermission(actor, 'transactions', 'FINANCIAL')) {
      return fail(res, 'Forbidden: recording payments requires ADMIN or transactions.FINANCIAL permission.', 403);
    }

    const appNo = decodeURIComponent(req.params.appNo).trim();
    const b = req.body ?? {};
    const idempotencyKey = sanitizeText(
      String(b.idempotencyKey || req.headers['idempotency-key'] || '')
    ).trim();
    if (idempotencyKey) {
      const dup = erp.payments.find((p) => p.idempotencyKey === idempotencyKey);
      if (dup) {
        return fail(
          res,
          'Duplicate payment submission rejected (idempotency key already recorded).',
          409,
          'DUPLICATE_PAYMENT'
        );
      }
    }

    const rawAmount = Number(b.amount);
    const amountPaise = toPaise(rawAmount);
    const amount = fromPaise(amountPaise);
    if (!Number.isFinite(rawAmount) || amountPaise <= 0 || amountPaise > 1_000_000_000) {
      return fail(res, 'Payment amount must be strictly greater than zero.', 422);
    }

    try {
      const result = await withAppLock(appNo, async () => {
        const application = erp.applications.find((a) => a.applicationNo === appNo);
        if (!application) {
          throw Object.assign(new Error('Application not found.'), { status: 404 });
        }

        const { state: prevState } = getComputedForApp(application);
        const remainingDuePaise = toPaise(prevState.remainingDue);
        if (amountPaise > remainingDuePaise) {
          throw Object.assign(
            new Error(
              `Overpayment rejected: payment (₹${amount.toFixed(2)}) exceeds remaining due (₹${prevState.remainingDue.toFixed(2)}).`
            ),
            { status: 422, code: 'OVERPAYMENT_NOT_ALLOWED' }
          );
        }

        const paymentMethod = (
          VALID_PAYMENT_METHODS.includes(String(b.paymentMethod) as (typeof VALID_PAYMENT_METHODS)[number])
            ? String(b.paymentMethod)
            : 'Cash'
        ) as ErpPaymentRecord['paymentMethod'];

        const cleanUpiRef =
          paymentMethod === 'UPI' ? sanitizeText(String(b.upiReference || '')).trim() : '';
        if (
          paymentMethod === 'UPI' &&
          cleanUpiRef &&
          erp.payments.some(
            (p) =>
              !p.isVoided &&
              p.verificationStatus !== 'Rejected' &&
              p.upiReference?.toLowerCase() === cleanUpiRef.toLowerCase()
          )
        ) {
          throw Object.assign(
            new Error(`Duplicate UPI Reference (${cleanUpiRef}) already recorded.`),
            { status: 409, code: 'DUPLICATE_UPI_REFERENCE' }
          );
        }

        const now = new Date().toISOString();
        const todayKolkata = getKolkataDateStr(now);
        const txnId = `TXN-REC-${Date.now()}-${erp.nextNumericId('payment')}`;
        const customer = erp.customers.find((c) => c.customerId === application.customerId);
        const paySeq = erp.nextNumericId('payment');
        const receiptNo = await erp.phase03Store.docSequence.allocateNext(
          'RECEIPT',
          erp.phase03Store.globalConfig.prefixes.RECEIPT || 'MCR'
        );
        const payment: ErpPaymentRecord = {
          id: paySeq,
          transactionId: txnId,
          receiptNo,
          applicationNo: appNo,
          customerId: application.customerId,
          customerName: customer?.fullName || application.customerSnapshot?.fullName || '',
          serviceId: application.serviceSnapshot.serviceId,
          serviceName: application.serviceSnapshot.name,
          counterCode: sanitizeText(String(b.counterCode || application.assignedCounterCode || 'C1')),
          collectedBy: actor.userId,
          paymentType: amountPaise >= remainingDuePaise ? 'Full' : 'Partial',
          paymentMethod,
          upiReference: paymentMethod === 'UPI' ? cleanUpiRef : undefined,
          amount,
          signedAmount: amount,
          entryKind: 'PAYMENT',
          verificationStatus: 'Confirmed',
          verifiedBy: actor.userId,
          verifiedAt: now,
          recordedAt: now,
          notes: sanitizeText(String(b.notes || 'Payment collected via Recovery module')),
          idempotencyKey: idempotencyKey || undefined,
        };
        erp.payments.unshift(payment);

        const newState = reconcileApplicationState(application, actor, {
          sourcePaymentTxnId: txnId,
          preservePromiseHistory: true,
        });

        // If partial payment & nextFollowUpDate provided, update follow-up schedule without losing history
        if (newState.remainingDue > 0.009 && isValidIsoDateStr(b.nextFollowUpDate)) {
          if (actor.role !== 'ADMIN' && actor.role !== 'MANAGER') {
            erp.payments = erp.payments.filter((p) => p.transactionId !== txnId);
            throw Object.assign(
              new Error('Forbidden: only ADMIN or MANAGER can set follow-up dates.'),
              { status: 403 }
            );
          }
          const fu = getAppLatestFollowUp(appNo);
          if (fu) {
            const prevNext = fu.nextFollowUpDate;
            fu.nextFollowUpDate = String(b.nextFollowUpDate);
            fu.lastContactDate = todayKolkata;
            fu.updatedAt = now;
            fu.history.unshift({
              entryId: makeShortId('FHE'),
              timestamp: now,
              actorUserId: actor.userId,
              actorName: actor.fullName,
              actorRole: actor.role,
              contactMethod: 'In-Person',
              previousStatus: fu.status,
              newStatus: fu.status,
              previousNextFollowUpDate: prevNext,
              newNextFollowUpDate: fu.nextFollowUpDate,
              notes: `Partial payment ₹${amount.toFixed(2)} received. Remaining due ₹${newState.remainingDue.toFixed(2)}.`,
              verifiedPaymentTxnId: txnId,
            });
          }
        }

        const payAudit = appendAudit({
          applicationNo: appNo,
          customerId: application.customerId,
          action: 'PAYMENT_RECORDED',
          actorUserId: actor.userId,
          actorName: actor.fullName,
          actorRole: actor.role,
          summary: `Recorded ${paymentMethod} payment ₹${amount.toFixed(2)}. Status: ${prevState.paymentStatus} → ${newState.paymentStatus}. Due: ₹${newState.remainingDue.toFixed(2)}.`,
          metadata: { transactionId: txnId, receiptNo, idempotencyKey },
        });

        application.updatedAt = now;
        const persistEntries: Parameters<typeof commitRecordRevisionsAtomic>[0]['entries'] = [
          {
            collection: 'applications',
            docId: application.applicationNo,
            record: application as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          },
          {
            collection: 'payments',
            docId: payment.transactionId,
            record: payment as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
            uniqueRefs: [
              {
                namespace: 'receipt_no',
                key: payment.receiptNo,
                message: `Duplicate receipt number (${payment.receiptNo}) detected.`,
              },
              ...(payment.upiReference
                ? [
                    {
                      namespace: 'upi_ref',
                      key: payment.upiReference,
                      message: `Duplicate UPI Reference (${payment.upiReference}) detected.`,
                    },
                  ]
                : []),
            ],
          },
          {
            collection: 'masterSettings',
            docId: `paymentAuditLog:${payAudit.auditId}`,
            record: payAudit as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          },
        ];
        for (const fuRec of erp.recoveryFollowUps.filter((f) => f.applicationNo === appNo)) {
          persistEntries.push({
            collection: 'masterSettings',
            docId: `recoveryFollowUp:${fuRec.followUpId}`,
            record: fuRec as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          });
        }
        for (const prRec of erp.customerPromises.filter((p) => p.applicationNo === appNo)) {
          persistEntries.push({
            collection: 'masterSettings',
            docId: `customerPromise:${prRec.promiseId}`,
            record: prRec as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          });
        }
        for (const remRec of erp.reminderEvents.filter((r) => r.applicationNo === appNo)) {
          persistEntries.push({
            collection: 'masterSettings',
            docId: `reminderEvent:${remRec.reminderId}`,
            record: remRec as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          });
        }
        await commitRecordRevisionsAtomic({
          req,
          actorUserId: actor.userId,
          entries: persistEntries,
        });

        return {
          payment,
          financialState: newState,
          row: buildRowForApp(application, todayKolkata),
        };
      });

      return ok(res, result, 'Payment recorded and reconciled.', 201);
    } catch (err) {
      const e = err as Error & { status?: number; code?: string };
      return fail(res, e.message || 'Failed to record payment.', e.status || 400, e.code);
    }
  });

  // =========================================================================
  // 7. Customer Promised Payment Date (preserves all previous promises)
  // =========================================================================
  app.post('/api/erp/recovery/applications/:appNo/promise', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'ADMIN' && actor.role !== 'MANAGER') {
      return fail(res, 'Forbidden: setting promise dates requires ADMIN or MANAGER role.', 403);
    }

    const appNo = decodeURIComponent(req.params.appNo).trim();
    const b = req.body ?? {};
    const application = erp.applications.find((a) => a.applicationNo === appNo);
    if (!application) return fail(res, 'Application not found.', 404);

    const { state } = getComputedForApp(application);
    if (state.remainingDue <= 0.009) {
      return fail(res, 'Cannot set a payment promise on a Fully Paid application.', 422);
    }

    const now = new Date().toISOString();
    const todayKolkata = getKolkataDateStr(now);
    const maxPromiseDate = addKolkataDays(todayKolkata, 365);
    const startDate = isValidIsoDateStr(b.startDate) ? String(b.startDate) : todayKolkata;

    let promisedPaymentDate = '';
    let quickDaysSelected: number | null = null;
    if (b.quickDays !== undefined && b.quickDays !== null && String(b.quickDays).trim() !== '') {
      const days = Number(b.quickDays);
      if (!Number.isFinite(days) || days < 0 || days > 365) {
        return fail(res, 'quickDays must be between 0 and 365.', 422);
      }
      quickDaysSelected = Math.trunc(days);
      promisedPaymentDate = addKolkataDays(startDate, quickDaysSelected);
    } else if (isValidIsoDateStr(b.promisedPaymentDate)) {
      promisedPaymentDate = String(b.promisedPaymentDate).trim();
    } else {
      return fail(res, 'Valid promisedPaymentDate (YYYY-MM-DD) or quickDays is required.', 422);
    }

    if (promisedPaymentDate < todayKolkata) {
      return fail(
        res,
        `Promised payment date (${promisedPaymentDate}) cannot be in the past (today IST: ${todayKolkata}).`,
        422,
        'PAST_PROMISE_DATE'
      );
    }
    if (promisedPaymentDate > maxPromiseDate) {
      return fail(
        res,
        `Promised payment date (${promisedPaymentDate}) cannot be more than 365 days in the future.`,
        422,
        'PROMISE_DATE_TOO_FAR'
      );
    }

    const syncNextFollowUp =
      b.syncNextFollowUp !== undefined
        ? Boolean(b.syncNextFollowUp)
        : !b.nextFollowUpDate || String(b.nextFollowUpDate).trim() === promisedPaymentDate;
    const nextFollowUpDate = isValidIsoDateStr(b.nextFollowUpDate)
      ? String(b.nextFollowUpDate).trim()
      : promisedPaymentDate;
    if (nextFollowUpDate < todayKolkata || nextFollowUpDate > maxPromiseDate) {
      return fail(
        res,
        `Next follow-up date (${nextFollowUpDate}) must be between ${todayKolkata} and ${maxPromiseDate}.`,
        422,
        'INVALID_FOLLOWUP_DATE'
      );
    }

    const assignedUserId = sanitizeText(
      String(b.assignedUserId || application.assignedStaffId || actor.userId)
    );
    const assignedUserName = resolveUserName(assignedUserId);
    const customer = erp.customers.find((c) => c.customerId === application.customerId);
    const customerName = customer?.fullName || application.customerSnapshot?.fullName || '';
    const prevPromise = getAppLatestPromise(appNo);
    const isReschedule = Boolean(prevPromise);
    if (prevPromise) {
      prevPromise.status = 'Rescheduled';
    }

    const source =
      b.source === 'correction' || b.source === 'followup' ? b.source : 'manual';
    const promiseRec: CustomerPromiseRecord = {
      promiseId: makeShortId('PRM'),
      applicationNo: appNo,
      customerId: application.customerId,
      customerName,
      remainingDueAtPromise: state.remainingDue,
      previousPromisedDate: prevPromise?.promisedPaymentDate || null,
      promisedPaymentDate,
      nextFollowUpDate,
      quickDaysSelected,
      extensionReason: sanitizeText(String(b.extensionReason || '')),
      notes: sanitizeText(String(b.notes || '')),
      assignedUserId,
      assignedUserName,
      status: 'Active',
      source,
      syncNextFollowUp,
      setBy: actor.userId,
      setAt: now,
      createdBy: actor.userId,
      createdAt: now,
    };
    erp.customerPromises.unshift(promiseRec);

    application.promisedPaymentDate = promisedPaymentDate;
    application.nextFollowUpDate = nextFollowUpDate;
    application.updatedAt = now;

    let fu = getAppLatestFollowUp(appNo);
    if (!fu) {
      fu = {
        followUpId: makeShortId('PFU'),
        applicationNo: appNo,
        customerId: application.customerId,
        customerName,
        customerMobile: customer?.mobile || application.customerSnapshot?.mobile || '',
        totalPayable: state.netPayable,
        cumulativePaid: state.cumulativePaid,
        remainingDue: state.remainingDue,
        previousPromisedDate: promiseRec.previousPromisedDate,
        currentPromisedDate: promisedPaymentDate,
        lastContactDate: todayKolkata,
        nextFollowUpDate,
        contactMethod: VALID_CONTACT_METHODS.includes(b.contactMethod)
          ? b.contactMethod
          : 'Phone Call',
        notes: promiseRec.notes,
        assignedUserId,
        assignedUserName,
        status: promisedPaymentDate === todayKolkata ? 'Due Today' : 'Customer Promised Payment',
        history: [],
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      };
      erp.recoveryFollowUps.unshift(fu);
    } else {
      fu.previousPromisedDate = fu.currentPromisedDate;
      fu.currentPromisedDate = promisedPaymentDate;
      fu.nextFollowUpDate = nextFollowUpDate;
      fu.lastContactDate = todayKolkata;
      fu.totalPayable = state.netPayable;
      fu.cumulativePaid = state.cumulativePaid;
      fu.remainingDue = state.remainingDue;
      fu.assignedUserId = assignedUserId;
      fu.assignedUserName = assignedUserName;
      fu.status = isReschedule
        ? 'Follow-up Rescheduled'
        : promisedPaymentDate === todayKolkata
          ? 'Due Today'
          : 'Customer Promised Payment';
      fu.updatedAt = now;
    }

    fu.history.unshift({
      entryId: makeShortId('FHE'),
      timestamp: now,
      actorUserId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.role,
      contactMethod: VALID_CONTACT_METHODS.includes(b.contactMethod)
        ? b.contactMethod
        : 'Phone Call',
      previousStatus: isReschedule ? 'Customer Promised Payment' : null,
      newStatus: fu.status,
      previousPromisedDate: promiseRec.previousPromisedDate,
      newPromisedDate: promisedPaymentDate,
      newNextFollowUpDate: nextFollowUpDate,
      notes: promiseRec.notes || `Promised payment set to ${promisedPaymentDate}.`,
      extensionReason: promiseRec.extensionReason,
    });

    const touchedReminders: ReminderEventRecord[] = [];
    // If rescheduled to a different date, cancel old pending reminders for the previous promise date
    if (prevPromise && prevPromise.promisedPaymentDate !== promisedPaymentDate) {
      for (const rem of erp.reminderEvents) {
        if (
          rem.applicationNo === appNo &&
          rem.targetDate === prevPromise.promisedPaymentDate &&
          rem.deliveryStatus !== 'Cancelled'
        ) {
          rem.deliveryStatus = 'Cancelled';
          rem.cancelledReason = `Rescheduled to ${promisedPaymentDate}`;
          rem.updatedAt = now;
          touchedReminders.push(rem);
        }
      }
    }

    // Auto-create upcoming / due-today reminder if promise is within 3 days
    const diffDays = diffKolkataDays(todayKolkata, promisedPaymentDate);
    if (diffDays >= 0 && diffDays <= 3) {
      const kind: ReminderEventKind = diffDays === 0 ? 'DUE_TODAY' : 'UPCOMING';
      const eventKey = `${appNo}:${kind}:${promisedPaymentDate}`;
      if (!erp.reminderEvents.some((r) => r.eventKey === eventKey && r.deliveryStatus !== 'Cancelled')) {
        const remRec: ReminderEventRecord = {
          reminderId: makeShortId('REM'),
          eventKey,
          kind,
          applicationNo: appNo,
          customerId: application.customerId,
          customerName,
          customerMobile: customer?.mobile || application.customerSnapshot?.mobile || '',
          remainingDue: state.remainingDue,
          targetDate: promisedPaymentDate,
          assignedUserId,
          channel: 'IN_APP',
          deliveryStatus: 'Delivered',
          message:
            diffDays === 0
              ? `DUE TODAY: ${customerName} promised ₹${state.remainingDue.toFixed(2)} today for ${appNo}.`
              : `UPCOMING: ${customerName} payment of ₹${state.remainingDue.toFixed(2)} is due on ${promisedPaymentDate} for ${appNo}.`,
          createdAt: now,
          updatedAt: now,
        };
        erp.reminderEvents.unshift(remRec);
        touchedReminders.push(remRec);
      }
    }

    const promiseAudit = appendAudit({
      applicationNo: appNo,
      customerId: application.customerId,
      action: isReschedule ? 'PROMISE_RESCHEDULED' : 'PROMISE_SET',
      actorUserId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.role,
      summary: `${isReschedule ? 'Rescheduled' : 'Set'} promised payment date to ${promisedPaymentDate} (Next follow-up: ${nextFollowUpDate}).`,
      metadata: {
        promiseId: promiseRec.promiseId,
        previousPromisedDate: promiseRec.previousPromisedDate,
        promisedPaymentDate,
        nextFollowUpDate,
        quickDaysSelected,
        source,
      },
    });

    await commitRecordRevisionsAtomic({
      req,
      actorUserId: actor.userId,
      entries: [
        {
          collection: 'applications',
          docId: application.applicationNo,
          record: application as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
        ...(prevPromise
          ? [
              {
                collection: 'masterSettings' as const,
                docId: `customerPromise:${prevPromise.promiseId}`,
                record: prevPromise as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
            ]
          : []),
        {
          collection: 'masterSettings',
          docId: `customerPromise:${promiseRec.promiseId}`,
          record: promiseRec as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
        {
          collection: 'masterSettings',
          docId: `recoveryFollowUp:${fu.followUpId}`,
          record: fu as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
        ...touchedReminders.map((rem) => ({
          collection: 'masterSettings' as const,
          docId: `reminderEvent:${rem.reminderId}`,
          record: rem as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        })),
        {
          collection: 'masterSettings',
          docId: `paymentAuditLog:${promiseAudit.auditId}`,
          record: promiseAudit as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
      ],
    });

    return ok(res, {
      promise: promiseRec,
      followUp: fu,
      row: buildRowForApp(application, todayKolkata),
    }, isReschedule ? 'Promise date rescheduled; previous date preserved.' : 'Promise date saved.');
  });

  // =========================================================================
  // 8. Follow-up Management (10 statuses + separate immutable history entries)
  // =========================================================================
  app.post('/api/erp/recovery/follow-ups', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const b = req.body ?? {};
    const appNo = sanitizeText(String(b.applicationNo || '')).trim();
    const application = erp.applications.find((a) => a.applicationNo === appNo);
    if (!application) return fail(res, 'Application not found.', 404);

    if (actor.role === 'STAFF' && application.assignedStaffId !== actor.userId) {
      return fail(res, 'Forbidden: STAFF can only manage assigned applications.', 403);
    }
    if (
      actor.role === 'STAFF' &&
      (isValidIsoDateStr(b.currentPromisedDate) || isValidIsoDateStr(b.nextFollowUpDate))
    ) {
      return fail(res, 'Forbidden: STAFF cannot set promised payment dates or next follow-up dates.', 403);
    }

    const { state } = getComputedForApp(application);
    const requestedStatus = (
      ALL_FOLLOW_UP_STATUSES.includes(b.status) ? b.status : 'Upcoming'
    ) as FollowUpStatus;

    if (requestedStatus === 'Payment Received' && !state.hasValidPayment) {
      return fail(
        res,
        'Cannot mark follow-up as "Payment Received" because no valid payment transaction exists.',
        422,
        'NO_VALID_PAYMENT'
      );
    }

    const now = new Date().toISOString();
    const todayKolkata = getKolkataDateStr(now);
    const maxDate = addKolkataDays(todayKolkata, 365);
    if (isValidIsoDateStr(b.currentPromisedDate) && (b.currentPromisedDate < todayKolkata || b.currentPromisedDate > maxDate)) {
      return fail(res, `Promised payment date must be between ${todayKolkata} and ${maxDate}.`, 422);
    }
    if (isValidIsoDateStr(b.nextFollowUpDate) && (b.nextFollowUpDate < todayKolkata || b.nextFollowUpDate > maxDate)) {
      return fail(res, `Next follow-up date must be between ${todayKolkata} and ${maxDate}.`, 422);
    }

    const customer = erp.customers.find((c) => c.customerId === application.customerId);
    const assignedUserId = sanitizeText(
      String(b.assignedUserId || application.assignedStaffId || actor.userId)
    );
    const assignedUserName = resolveUserName(assignedUserId);
    const contactMethod = VALID_CONTACT_METHODS.includes(b.contactMethod)
      ? (b.contactMethod as ContactMethod)
      : 'Phone Call';
    const notes = sanitizeText(String(b.notes || ''));
    const nextFollowUpDate = isValidIsoDateStr(b.nextFollowUpDate)
      ? String(b.nextFollowUpDate)
      : null;
    const currentPromisedDate = isValidIsoDateStr(b.currentPromisedDate)
      ? String(b.currentPromisedDate)
      : getAppLatestPromise(appNo)?.promisedPaymentDate || null;

    if (isValidIsoDateStr(b.currentPromisedDate)) {
      application.promisedPaymentDate = currentPromisedDate;
      if (nextFollowUpDate) application.nextFollowUpDate = nextFollowUpDate;
      application.updatedAt = now;
    }

    const fu: PaymentFollowUpRecord = {
      followUpId: makeShortId('PFU'),
      applicationNo: appNo,
      customerId: application.customerId,
      customerName: customer?.fullName || application.customerSnapshot?.fullName || '',
      customerMobile: customer?.mobile || application.customerSnapshot?.mobile || '',
      totalPayable: state.netPayable,
      cumulativePaid: state.cumulativePaid,
      remainingDue: state.remainingDue,
      previousPromisedDate: null,
      currentPromisedDate,
      lastContactDate: todayKolkata,
      nextFollowUpDate,
      contactMethod,
      notes,
      assignedUserId,
      assignedUserName,
      status: requestedStatus,
      history: [
        {
          entryId: makeShortId('FHE'),
          timestamp: now,
          actorUserId: actor.userId,
          actorName: actor.fullName,
          actorRole: actor.role,
          contactMethod,
          previousStatus: null,
          newStatus: requestedStatus,
          newPromisedDate: currentPromisedDate,
          newNextFollowUpDate: nextFollowUpDate,
          notes: notes || `Follow-up created (${requestedStatus}).`,
          customerResponse: sanitizeText(String(b.customerResponse || '')),
        },
      ],
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    erp.recoveryFollowUps.unshift(fu);

    const fuAudit = appendAudit({
      applicationNo: appNo,
      customerId: application.customerId,
      action: 'FOLLOW_UP_CREATED',
      actorUserId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.role,
      summary: `Follow-up ${fu.followUpId} created (${requestedStatus}).`,
    });

    await commitRecordRevisionsAtomic({
      req,
      actorUserId: actor.userId,
      entries: [
        ...(isValidIsoDateStr(b.currentPromisedDate)
          ? [
              {
                collection: 'applications' as const,
                docId: application.applicationNo,
                record: application as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
            ]
          : []),
        {
          collection: 'masterSettings',
          docId: `recoveryFollowUp:${fu.followUpId}`,
          record: fu as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
        {
          collection: 'masterSettings',
          docId: `paymentAuditLog:${fuAudit.auditId}`,
          record: fuAudit as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
      ],
    });

    return ok(res, fu, 'Follow-up created.', 201);
  });

  app.post('/api/erp/recovery/follow-ups/:followUpId/entries', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const followUpId = decodeURIComponent(req.params.followUpId).trim();
    const fu = erp.recoveryFollowUps.find((f) => f.followUpId === followUpId);
    if (!fu) return fail(res, 'Follow-up not found.', 404);

    if (actor.role === 'STAFF' && fu.assignedUserId !== actor.userId) {
      return fail(res, 'Forbidden: STAFF can only update assigned follow-ups.', 403);
    }

    const application = erp.applications.find((a) => a.applicationNo === fu.applicationNo);
    if (!application) return fail(res, 'Linked application not found.', 404);

    const { state } = getComputedForApp(application);
    const b = req.body ?? {};
    const newStatus = (
      ALL_FOLLOW_UP_STATUSES.includes(b.status) ? b.status : fu.status
    ) as FollowUpStatus;

    if (
      actor.role === 'STAFF' &&
      ((isValidIsoDateStr(b.newPromisedDate) && b.newPromisedDate !== fu.currentPromisedDate) ||
        (isValidIsoDateStr(b.nextFollowUpDate) && b.nextFollowUpDate !== fu.nextFollowUpDate))
    ) {
      return fail(res, 'Forbidden: STAFF cannot set or modify promised payment dates or follow-up dates.', 403);
    }

    if (newStatus === 'Payment Received' && !state.hasValidPayment) {
      return fail(
        res,
        'Cannot mark follow-up as "Payment Received" unless an actual valid payment transaction exists.',
        422,
        'NO_VALID_PAYMENT'
      );
    }

    const now = new Date().toISOString();
    const todayKolkata = getKolkataDateStr(now);
    const maxDate = addKolkataDays(todayKolkata, 365);
    const prevStatus = fu.status;
    const prevPromised = fu.currentPromisedDate;
    const prevNext = fu.nextFollowUpDate;
    const contactMethod = VALID_CONTACT_METHODS.includes(b.contactMethod)
      ? (b.contactMethod as ContactMethod)
      : fu.contactMethod;
    const notes = sanitizeText(String(b.notes || '')).trim();
    if (!notes) {
      return fail(res, 'Follow-up notes are required for every contact entry.', 422);
    }

    if (
      isValidIsoDateStr(b.newPromisedDate) &&
      b.newPromisedDate !== prevPromised &&
      (b.newPromisedDate < todayKolkata || b.newPromisedDate > maxDate)
    ) {
      return fail(res, `Promised payment date must be between ${todayKolkata} and ${maxDate}.`, 422);
    }
    if (
      isValidIsoDateStr(b.nextFollowUpDate) &&
      b.nextFollowUpDate !== prevNext &&
      (b.nextFollowUpDate < todayKolkata || b.nextFollowUpDate > maxDate)
    ) {
      return fail(res, `Next follow-up date must be between ${todayKolkata} and ${maxDate}.`, 422);
    }

    fu.totalPayable = state.netPayable;
    fu.cumulativePaid = state.cumulativePaid;
    fu.remainingDue = state.remainingDue;
    fu.lastContactDate = todayKolkata;
    fu.contactMethod = contactMethod;
    fu.status = newStatus;
    fu.notes = notes;
    fu.updatedAt = now;

    let newPromiseRec: CustomerPromiseRecord | null = null;
    let prevPromiseRec: CustomerPromiseRecord | null = null;
    if (isValidIsoDateStr(b.newPromisedDate) && b.newPromisedDate !== prevPromised) {
      fu.previousPromisedDate = prevPromised;
      fu.currentPromisedDate = String(b.newPromisedDate);
      prevPromiseRec = getAppLatestPromise(fu.applicationNo);
      if (prevPromiseRec) prevPromiseRec.status = 'Rescheduled';
      newPromiseRec = {
        promiseId: makeShortId('PRM'),
        applicationNo: fu.applicationNo,
        customerId: fu.customerId,
        customerName: fu.customerName,
        remainingDueAtPromise: state.remainingDue,
        previousPromisedDate: prevPromised,
        promisedPaymentDate: fu.currentPromisedDate,
        nextFollowUpDate: isValidIsoDateStr(b.nextFollowUpDate)
          ? String(b.nextFollowUpDate)
          : fu.nextFollowUpDate,
        extensionReason: sanitizeText(String(b.extensionReason || notes)),
        notes,
        assignedUserId: fu.assignedUserId,
        assignedUserName: fu.assignedUserName,
        status: 'Active',
        source: 'followup',
        syncNextFollowUp: !b.nextFollowUpDate || b.nextFollowUpDate === fu.currentPromisedDate,
        setBy: actor.userId,
        setAt: now,
        createdBy: actor.userId,
        createdAt: now,
      };
      erp.customerPromises.unshift(newPromiseRec);
      application.promisedPaymentDate = fu.currentPromisedDate;
      application.updatedAt = now;
    }

    if (isValidIsoDateStr(b.nextFollowUpDate)) {
      fu.nextFollowUpDate = String(b.nextFollowUpDate);
      application.nextFollowUpDate = fu.nextFollowUpDate;
      application.updatedAt = now;
    }

    if (b.assignedUserId && (actor.role === 'ADMIN' || actor.role === 'MANAGER')) {
      fu.assignedUserId = sanitizeText(String(b.assignedUserId));
      fu.assignedUserName = resolveUserName(fu.assignedUserId);
    }

    if (newStatus === 'Closed') {
      fu.closedAt = now;
      fu.closedReason = notes;
    } else if (prevStatus === 'Closed') {
      fu.closedAt = null;
      fu.closedReason = null;
      fu.reopenedAt = now;
    }

    // Append immutable entry (never overwrite old notes or previous contact attempts!)
    fu.history.unshift({
      entryId: makeShortId('FHE'),
      timestamp: now,
      actorUserId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.role,
      contactMethod,
      previousStatus: prevStatus,
      newStatus,
      previousPromisedDate: prevPromised,
      newPromisedDate: fu.currentPromisedDate,
      previousNextFollowUpDate: prevNext,
      newNextFollowUpDate: fu.nextFollowUpDate,
      notes,
      customerResponse: sanitizeText(String(b.customerResponse || '')),
      extensionReason: sanitizeText(String(b.extensionReason || '')),
    });

    const entryAudit = appendAudit({
      applicationNo: fu.applicationNo,
      customerId: fu.customerId,
      action:
        newStatus === 'Closed'
          ? 'FOLLOW_UP_CLOSED'
          : prevStatus === 'Closed'
            ? 'FOLLOW_UP_REOPENED'
            : 'FOLLOW_UP_ENTRY_ADDED',
      actorUserId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.role,
      summary: `Follow-up ${fu.followUpId}: ${prevStatus} → ${newStatus} (${contactMethod}).`,
    });

    await commitRecordRevisionsAtomic({
      req,
      actorUserId: actor.userId,
      entries: [
        ...(newPromiseRec || isValidIsoDateStr(b.nextFollowUpDate)
          ? [
              {
                collection: 'applications' as const,
                docId: application.applicationNo,
                record: application as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
            ]
          : []),
        ...(prevPromiseRec
          ? [
              {
                collection: 'masterSettings' as const,
                docId: `customerPromise:${prevPromiseRec.promiseId}`,
                record: prevPromiseRec as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
            ]
          : []),
        ...(newPromiseRec
          ? [
              {
                collection: 'masterSettings' as const,
                docId: `customerPromise:${newPromiseRec.promiseId}`,
                record: newPromiseRec as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
            ]
          : []),
        {
          collection: 'masterSettings',
          docId: `recoveryFollowUp:${fu.followUpId}`,
          record: fu as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
        {
          collection: 'masterSettings',
          docId: `paymentAuditLog:${entryAudit.auditId}`,
          record: entryAudit as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
      ],
    });

    return ok(res, fu, 'Follow-up history entry saved.');
  });

  // =========================================================================
  // 9. Persistent Reminder Engine & Scheduled Cron Endpoint
  // =========================================================================
  app.get('/api/erp/recovery/reminders', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const reminders = erp.reminderEvents.filter(
      (r) =>
        actor.role === 'ADMIN' ||
        actor.role === 'MANAGER' ||
        r.assignedUserId === actor.userId
    );
    return ok(res, {
      todayKolkata: getKolkataDateStr(),
      fast2smsConfigured: isFast2SmsConfigured(),
      reminders,
    });
  });

  app.post('/api/erp/recovery/reminders/run', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'ADMIN' && actor.role !== 'MANAGER') {
      return fail(res, 'Forbidden: running reminder sweeps requires ADMIN or MANAGER role.', 403);
    }
    const prevAuditLen = erp.paymentAuditLogs.length;
    const result = await runReminderSweep({
      actorUserId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.role,
      sendExternalSms: Boolean(req.body?.sendExternalSms),
    });
    if (result.reminders.length > 0) {
      const addedAudits = erp.paymentAuditLogs.slice(0, erp.paymentAuditLogs.length - prevAuditLen);
      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: [
          ...result.reminders.map((rem) => ({
            collection: 'masterSettings' as const,
            docId: `reminderEvent:${rem.reminderId}`,
            record: rem as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          })),
          ...addedAudits.map((aud) => ({
            collection: 'masterSettings' as const,
            docId: `paymentAuditLog:${aud.auditId}`,
            record: aud as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          })),
        ],
      });
    }
    return ok(res, result, `Reminder sweep completed (${result.createdCount} new, ${result.skippedDuplicates} duplicates prevented).`);
  });

  app.get('/api/cron/payment-reminders', async (req: Request, res: Response) => {
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    if (!cronSecret) {
      return fail(res, 'CRON_SECRET is not configured on this server.', 503);
    }
    const authHeader = String(req.headers.authorization || '').trim();
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!timingSafeSecretEqual(token, cronSecret)) {
      return fail(res, 'Unauthorized cron invocation.', 401);
    }
    const prevAuditLen = erp.paymentAuditLogs.length;
    const result = await runReminderSweep({
      actorUserId: 'CRON_SCHEDULER',
      actorName: 'Scheduled Reminder Cron',
      actorRole: 'SYSTEM',
      sendExternalSms: true,
    });
    if (result.reminders.length > 0) {
      const addedAudits = erp.paymentAuditLogs.slice(0, erp.paymentAuditLogs.length - prevAuditLen);
      await commitRecordRevisionsAtomic({
        req,
        actorUserId: 'CRON_SCHEDULER',
        entries: [
          ...result.reminders.map((rem) => ({
            collection: 'masterSettings' as const,
            docId: `reminderEvent:${rem.reminderId}`,
            record: rem as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          })),
          ...addedAudits.map((aud) => ({
            collection: 'masterSettings' as const,
            docId: `paymentAuditLog:${aud.auditId}`,
            record: aud as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          })),
        ],
      });
    }
    return ok(res, result, 'Scheduled payment reminder cron completed.');
  });

  // =========================================================================
  // 10. PDF & Excel Export (matching displayed records & totals)
  // =========================================================================
  app.post('/api/erp/recovery/export', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const format = String(req.body?.format || 'excel').toLowerCase();
    const todayKolkata = getKolkataDateStr();
    const baseRows = getScopedRows(actor, todayKolkata);
    const filtered = sortDueRecoveryRows(
      filterDueRecoveryRows(baseRows, {
        bucket: String(req.body?.bucket || 'all') as ReportFilterBucket,
        customerId: req.body?.customerId ? String(req.body.customerId) : undefined,
        applicationNo: req.body?.applicationNo ? String(req.body.applicationNo) : undefined,
        assignedUser: req.body?.assignedUser ? String(req.body.assignedUser) : undefined,
        followUpStatus: req.body?.followUpStatus ? String(req.body.followUpStatus) : undefined,
        dateFrom: req.body?.dateFrom ? String(req.body.dateFrom) : undefined,
        dateTo: req.body?.dateTo ? String(req.body.dateTo) : undefined,
        search: req.body?.search ? String(req.body.search) : undefined,
        todayKolkata,
      }),
      String(req.body?.sortBy || 'highest_due') as ReportSortMode
    );

    const totalPayable = roundMoney(filtered.reduce((s, r) => s + r.totalPayable, 0));
    const totalPaid = roundMoney(filtered.reduce((s, r) => s + r.cumulativePaid, 0));
    const totalDue = roundMoney(filtered.reduce((s, r) => s + r.remainingDue, 0));

    erp.exportLogs.unshift({
      id: erp.nextNumericId('exportLog'),
      reportName: 'CUSTOMER DUE & PAYMENT FOLLOW-UP REPORT',
      format: format === 'pdf' ? 'PDF' : 'Excel',
      rowCount: filtered.length,
      exportedBy: actor.userId,
      exportedRole: actor.role,
      exportedAt: new Date().toISOString(),
    });

    if (format === 'pdf') {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      await new Promise<void>((resolve, reject) => {
        doc.on('end', resolve);
        doc.on('error', reject);
        doc.fontSize(14).text('MUN COMPUTER — CUSTOMER DUE & PAYMENT FOLLOW-UP REPORT');
        doc.fontSize(9).text(`As of (Asia/Kolkata): ${todayKolkata}   |   Records: ${filtered.length}   |   Total Payable: INR ${totalPayable.toFixed(2)}   |   Paid: INR ${totalPaid.toFixed(2)}   |   Remaining Due: INR ${totalDue.toFixed(2)}`);
        doc.moveDown(0.8);
        doc.fontSize(7.5);
        for (const r of filtered.slice(0, 200)) {
          doc.text(
            `${r.customerName} (${r.customerId}) | ${r.mobileNumber || '-'} | ${r.applicationNo} | Payable: ${r.totalPayable.toFixed(2)} | Paid: ${r.cumulativePaid.toFixed(2)} | Due: ${r.remainingDue.toFixed(2)} | ${r.paymentStatus} | Promise: ${r.promisedPaymentDate || '-'} | Overdue: ${r.daysOverdue}d | Next FU: ${r.nextFollowUpDate || '-'} | ${r.followUpStatus}`
          );
        }
        doc.end();
      });
      const buf = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="mun-due-recovery-${todayKolkata}.pdf"`);
      return res.send(buf);
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Due & Recovery Report');
    ws.columns = [
      { header: 'Customer Name', key: 'customerName', width: 24 },
      { header: 'Customer ID', key: 'customerId', width: 20 },
      { header: 'Mobile', key: 'mobileNumber', width: 15 },
      { header: 'Application ID', key: 'applicationNo', width: 20 },
      { header: 'Total Payable (INR)', key: 'totalPayable', width: 16 },
      { header: 'Cumulative Paid (INR)', key: 'cumulativePaid', width: 18 },
      { header: 'Remaining Due (INR)', key: 'remainingDue', width: 16 },
      { header: 'Payment Status', key: 'paymentStatus', width: 14 },
      { header: 'Promised Date', key: 'promisedPaymentDate', width: 14 },
      { header: 'Days Remaining', key: 'daysRemaining', width: 14 },
      { header: 'Days Overdue', key: 'daysOverdue', width: 12 },
      { header: 'Last Follow-up', key: 'lastFollowUpDate', width: 14 },
      { header: 'Next Follow-up', key: 'nextFollowUpDate', width: 14 },
      { header: 'Follow-up Status', key: 'followUpStatus', width: 22 },
      { header: 'Assigned User', key: 'assignedUserName', width: 18 },
    ];
    for (const r of filtered) {
      ws.addRow(r);
    }
    ws.addRow({
      customerName: 'TOTAL',
      totalPayable,
      cumulativePaid: totalPaid,
      remainingDue: totalDue,
    });
    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="mun-due-recovery-${todayKolkata}.xlsx"`
    );
    return res.send(Buffer.from(buffer));
  });
}
