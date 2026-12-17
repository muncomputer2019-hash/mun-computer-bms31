import { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import { SecurityStore } from './securityStore.js';
import { Phase03Store } from './phase03Store.js';
import {
  addDaysIso,
  ALLOWED_STATUS_TRANSITIONS,
  applyPermanentOtpConsentLockToCustomer,
  DEFAULT_CONSENT_DEFINITIONS,
  ErpStore,
  isCustomerOtpConsentLocked,
  REASONS_REQUIRED_STATUSES,
} from './erpStore.js';
import { normalizeServiceName } from '../shared/serviceDedupe.js';
import { normalizeTimeTo24h } from '../shared/appointmentHelpers.js';
import {
  formatWardLabel,
  normalizeBlockAreaType,
  resolveBlockMunicipalityRecord,
  sanitizeBlockMunicipalityName,
} from '../shared/blockMunicipalityMaster.js';
import {
  computeApplicationPaymentState,
  computeCustomerBalanceSummary,
  computeTransactionRemainingReversible,
  isPaymentVoided,
  PaymentAdjustmentDirection,
  PaymentCorrectionRecord,
  PaymentCorrectionType,
} from '../shared/paymentLedger.js';
import {
  ApplicationDeliveryRecord,
  ApplicationDocumentRecord,
  ConsentCategoryKey,
  DynamicFormFieldDef,
  ErpApplication,
  ErpApplicationStatus,
  ErpCustomer,
  ErpPaymentRecord,
  ErpService,
  ServiceRequiredDocumentDef,
  ServiceSubcategory,
} from './erpTypes.js';
import {
  decryptSensitiveField,
  encryptSensitiveField,
  hmacOtp,
  sanitizeText,
} from './crypto.js';
import { ModuleKey, PermissionType, SecurityLogRecord, ServerUser } from './types.js';
import type { FinanceStore } from './finance/financeStore.js';
import type { CscStore } from './cscStore.js';
import type { Phase08Store } from './phase08/phase08Store.js';
import {
  calculateDiscountedBilling,
  calculateLineTotalPaise,
  DiscountType,
  fromPaise,
  toPaise,
  validateAndCalculateBillingPaise,
} from '../shared/billingDiscount.js';
import {
  addKolkataDays,
  diffKolkataDays,
  getKolkataDateStr,
  isValidIsoDateStr,
  type CustomerPromiseRecord,
  type PaymentAuditLogRecord,
  type PaymentFollowUpRecord,
  type ReminderEventRecord,
} from '../shared/paymentRecovery.js';
import { sendFast2SmsTemplateMessage } from './fast2smsService.js';
import {
  assertRequiredAdminFirestoreWrite,
  consumeOtpChallengeInFirebase,
  deleteErpApplicationCascadeFromFirebaseAdmin,
  deleteErpCustomerFromFirebaseAdmin,
  deleteFileFromFirebaseStorage,
  downloadFileFromFirebaseStorage,
  FirestorePersistenceError,
  getFirebaseAdminFirestore,
  getFirebaseStorageFileMetadata,
  inspectOtpChallengeInFirebase,
  isAuthoritativeFirestoreRequired,
  isFirebaseAdminActive,
  isFirebaseStorageInitialized,
  isTestRuntimeWithoutEmulator,
  logSafeFirestoreSyncError,
  markAllNotificationsReadInFirebase,
  markNotificationReadInFirebase,
  requireAdminFirestore,
  syncDeletedServiceToFirebase,
  syncNotificationToFirebase,
  uploadBufferToFirebaseStorage,
} from './firebaseAdminDb.js';
import {
  ALLOWED_CUSTOMER_PHOTO_EXTS,
  ALLOWED_CUSTOMER_PHOTO_MIMES,
  ALLOWED_STORAGE_ROOTS,
  buildPrivateStorageFileUrl,
  detectDocumentOrImageMimeFromBytes,
  detectImageMimeFromBytes,
  extractCustomerIdFromPhotoEndpointUrl,
  extractStoragePathFromPrivateUrl,
  isInlineBase64DataUrl,
  isPrivateBackendStorageUrl,
  isPrivateCustomerPhotoEndpointUrl,
  isSafeCustomerPhotoUrl,
  isSafeExistingHttpsUrl,
  isSafeStorageRelativePath,
  isValidLegacyBase64ImageDataUrl,
  MAX_CUSTOMER_PHOTO_BYTES,
  TARGET_FIREBASE_STORAGE_BUCKET,
} from '../shared/photoPolicy.js';
import {
  commitRecordRevision,
  commitRecordRevisionsAtomic,
  executeIdempotentMutation,
  fastCloneSnapshotValue,
  hasContextDurableOrUncertainWrites,
  operationContextStorage,
  runCoordinatorProtectedDirectWrite,
  withOperationLock,
} from './firestoreRepo.js';
import {
  filterFeedbacksForActor,
  generateCustomerReferralCode,
  previewInvoiceRewards,
  resolveApplicationPaymentAndRewardsHooks,
  resolveLinkedErpCustomerForActor,
  reverseRewardsForInvoice,
  validateAndBindReferralForNewCustomer,
} from './rewardsService.js';
import { getClientIp as getIp } from './clientIp.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
}

const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXT_MAP: Record<string, string[]> = {
  'application/pdf': ['pdf'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/jpg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
};
const BLOCKED_EXECUTABLE_EXTS = new Set([
  'exe', 'bat', 'cmd', 'sh', 'msi', 'js', 'vbs', 'ps1', 'com', 'scr', 'dll', 'php', 'py', 'html', 'htm', 'svg',
]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB strictly enforced

function ok(
  res: Response,
  data: unknown,
  message = 'OK',
  status = 200,
  extraMeta?: Record<string, unknown>
) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString(), ...(extraMeta ?? {}) },
  });
}

function fail(
  res: Response,
  message: string,
  status = 400,
  errors?: Record<string, string[]>,
  code?: string
) {
  return res.status(status).json({
    success: false,
    message,
    data: code ? { code } : null,
    ...(code ? { error: { code, message } } : {}),
    meta: { timestamp: new Date().toISOString() },
    ...(errors ? { errors } : {}),
  });
}

function normalizePhone(val: string): string {
  return String(val || '').replace(/[^\d]/g, '').slice(-10);
}

function validateCustomerMobileValue(raw: unknown): { valid: boolean; normalized: string; message?: string } {
  const s = String(raw ?? '').trim();
  if (!s) {
    return { valid: false, normalized: '', message: 'Valid 10-digit mobile number is required.' };
  }
  const plus91Match = /^\+91[\s-]*(.*)$/.exec(s);
  if (plus91Match) {
    const body = plus91Match[1].replace(/[\s-]/g, '');
    if (!/^[0-9]{10}$/.test(body)) {
      return { valid: false, normalized: body.slice(0, 10), message: 'Mobile number must be exactly 10 digits.' };
    }
    return { valid: true, normalized: body };
  }
  if (/^\+[1-9][0-9]{9,13}$/.test(s)) {
    return { valid: true, normalized: s };
  }
  const compact = s.replace(/[\s-]/g, '');
  if (!/^[0-9]{10}$/.test(compact)) {
    return {
      valid: false,
      normalized: compact.replace(/\D/g, '').slice(0, 10),
      message: 'Valid 10-digit mobile number is required (0-9 only).',
    };
  }
  return { valid: true, normalized: compact };
}

function isSafeRemoteHttpsUrl(val: unknown): boolean {
  return isSafeExistingHttpsUrl(val) || isPrivateBackendStorageUrl(val);
}

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

class HttpValidationError extends Error {
  public readonly statusCode: number;
  public readonly code?: string;
  constructor(message: string, statusCode = 422, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function safeAsyncHandler<Req extends Request = AuthedRequest>(
  handler: (req: Req, res: Response) => Promise<unknown>
): (req: Req, res: Response) => void {
  return (req: Req, res: Response) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      console.error(`[ERP Async Route Error] ${req.method} ${req.originalUrl}`, err);
      if (!res.headersSent) {
        if (err instanceof FirestorePersistenceError) {
          return res.status(err.statusCode).json({
            success: false,
            message: err.message,
            data: { code: err.code },
            error: { code: err.code, message: err.message },
            meta: { timestamp: new Date().toISOString() },
          });
        }
        if (err instanceof HttpValidationError) {
          return fail(res, err.message, err.statusCode, undefined, err.code);
        }
        const msg =
          err instanceof Error && err.message
            ? err.message
            : 'Internal server error while processing ERP request.';
        fail(res, msg, 500);
      }
    });
  };
}

function resolveErpMutationTopics(method: string, path: string): string[] {
  const m = method.toUpperCase();
  if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH' && m !== 'DELETE') {
    return [];
  }
  const cleanPath = path.split('?')[0];
  if (
    cleanPath === '/customers/reserve-id' ||
    cleanPath === '/customers/verify-reservation' ||
    cleanPath === '/applications/check-duplicate' ||
    cleanPath.startsWith('/storage/')
  ) {
    return [];
  }
  if (cleanPath.startsWith('/customers')) return ['mun:customers-changed'];
  if (cleanPath.startsWith('/service') || cleanPath.startsWith('/reference-fields')) {
    return ['mun:services-changed'];
  }
  if (m === 'DELETE' && cleanPath.startsWith('/applications/')) {
    return [
      'mun:applications-changed',
      'mun:payments-changed',
      'mun:receipts-changed',
      'mun:invoices-changed',
      'mun:customers-changed',
      'mun:finance-changed',
      'mun:csc-changed',
      'mun:rewards-changed',
      'mun:refunds-changed',
    ];
  }
  if (
    cleanPath.startsWith('/applications') ||
    cleanPath.startsWith('/cancellation-requests') ||
    cleanPath.startsWith('/reassignment-requests') ||
    cleanPath.startsWith('/follow-ups') ||
    cleanPath.startsWith('/documents')
  ) {
    return ['mun:applications-changed'];
  }
  if (cleanPath.startsWith('/payments')) {
    return ['mun:payments-changed', 'mun:receipts-changed', 'mun:applications-changed'];
  }
  if (cleanPath.startsWith('/refunds')) {
    return ['mun:refunds-changed', 'mun:payments-changed', 'mun:applications-changed'];
  }
  if (cleanPath.startsWith('/expenses')) return ['mun:expenses-changed'];
  if (cleanPath.startsWith('/income')) return ['mun:income-changed'];
  if (cleanPath.startsWith('/feedback')) return ['mun:feedbacks-changed'];
  if (cleanPath.startsWith('/notifications')) return ['mun:notifications-changed'];
  return [];
}

export function registerErpRoutes(
  app: Express,
  securityStore: SecurityStore,
  p3: Phase03Store,
  erp: ErpStore,
  requireAuth: (req: AuthedRequest, res: Response, next: () => void) => void,
  financeStore?: FinanceStore,
  cscStore?: CscStore
) {
  const CUSTOMER_RESERVATIONS_COLLECTION = 'customerReservations';
  const CUSTOMER_RESERVATION_IDEMP_COLLECTION = 'customerReservationIdempotency';

  const reservedCustomerIds = new Set<string>();
  const customerReservationIdempotencyMap = new Map<
    string,
    {
      customerId: string;
      referenceNo: string;
      payloadHash: string;
      actorUserId: string;
      status: 'RESERVED' | 'COMMITTED';
      committedCustomerId: string | null;
      correlationId: string;
      createdAt: number;
    }
  >();

  const buildReservationIdempDocId = (idemKey: string): string =>
    `resv_${crypto.createHash('sha256').update(idemKey, 'utf8').digest('hex').slice(0, 40)}`;

  const extractReservationIdempotencyKey = (req: Request): string => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const bodyIdem = typeof b.idempotencyKey === 'string' ? b.idempotencyKey.trim() : '';
    if (bodyIdem) return bodyIdem;
    const hIdem =
      (typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()) ||
      (typeof req.headers['x-idempotency-key'] === 'string' && req.headers['x-idempotency-key'].trim()) ||
      '';
    return hIdem;
  };

  const extractReservationCorrelationId = (req: Request): string => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawHeader = typeof req.headers['x-correlation-id'] === 'string' ? req.headers['x-correlation-id'].trim() : '';
    const rawBody = typeof b.correlationId === 'string' ? b.correlationId.trim() : '';
    const candidate = (rawHeader || rawBody).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    return candidate || `res_${crypto.randomUUID().slice(0, 12)}`;
  };

  const computeReservationPayloadHash = (params: {
    fullName: string;
    mobileNormalized: string;
    village: string;
    aadhaarRaw: string;
    pinCode: string;
    panRaw: string;
    minSequence: number | null;
  }): string => {
    const canonical = JSON.stringify({
      v: 1,
      fullName: params.fullName.replace(/\s+/g, ' ').trim().toLowerCase(),
      mobile: params.mobileNormalized ? normalizePhone(params.mobileNormalized) : '',
      village: params.village.replace(/\s+/g, ' ').trim().toLowerCase(),
      aadhaarHash: params.aadhaarRaw
        ? crypto.createHash('sha256').update(params.aadhaarRaw, 'utf8').digest('hex')
        : '',
      pinCode: params.pinCode.trim(),
      panHash: params.panRaw
        ? crypto.createHash('sha256').update(params.panRaw.trim().toUpperCase(), 'utf8').digest('hex')
        : '',
      minSequence: params.minSequence,
    });
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  };

  const logReservationEvent = (
    event: string,
    fields: {
      correlationId: string;
      actorUserId?: string;
      idempotencyKey?: string;
      customerId?: string;
      status?: string;
      outcome: string;
      errorCode?: string;
      replayed?: boolean;
      durationMs?: number;
    }
  ) => {
    const keyTag = fields.idempotencyKey
      ? `k_${crypto.createHash('sha256').update(fields.idempotencyKey, 'utf8').digest('hex').slice(0, 10)}`
      : 'none';
    console.info(
      JSON.stringify({
        scope: 'CustomerReservation',
        event,
        correlationId: fields.correlationId,
        actorUserId: fields.actorUserId || 'SYSTEM',
        keyTag,
        ...(fields.customerId ? { customerId: fields.customerId } : {}),
        ...(fields.status ? { status: fields.status } : {}),
        outcome: fields.outcome,
        ...(fields.replayed !== undefined ? { replayed: fields.replayed } : {}),
        ...(fields.errorCode ? { errorCode: fields.errorCode } : {}),
        ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
      })
    );
  };

  const isFirestoreReservationActive = (): boolean =>
    (isFirebaseAdminActive() || isAuthoritativeFirestoreRequired()) && !isTestRuntimeWithoutEmulator();

  app.use('/api/erp', (req: Request, res: Response, next: () => void) => {
    const topics = resolveErpMutationTopics(req.method, req.path || '');
    if (topics.length > 0) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const emit = req.app?.locals?.emitServerEvent as
            | ((topic: string, payload?: Record<string, unknown>) => void)
            | undefined;
          if (typeof emit === 'function') {
            for (const topic of topics) {
              try {
                emit(topic, { method: req.method, path: req.path });
              } catch {
                // Non-blocking SSE broadcast
              }
            }
          }
        }
      });
    }
    next();
  });
  const dispatchPaymentReceivedNotifications = async (params: {
    customer: ErpStore['customers'][number] | undefined;
    applicationNo: string;
    receiptNo: string;
    amount: number;
    paymentMethod: string;
    verificationStatus: ErpPaymentRecord['verificationStatus'];
    actorUserId: string;
    includeDashboard?: boolean;
  }) => {
    const {
      customer,
      applicationNo,
      receiptNo,
      amount,
      paymentMethod,
      verificationStatus,
      actorUserId,
      includeDashboard = true,
    } = params;
    if (!customer) return;
    if (includeDashboard) {
      const dispatch = erp.dispatchNotification({
        customer,
        applicationNo,
        channel: 'DASHBOARD',
        eventKey: 'PAYMENT_RECEIVED',
        consentCategory: 'PAYMENT_REMINDER_CONSENT',
        messagePreview: `Receipt ${receiptNo} issued for ₹${amount} (${paymentMethod}) against ${applicationNo}.`,
        actorUserId,
      });
      await runCoordinatorProtectedDirectWrite({
        collection: 'notifications',
        docId: `NOTIF-${dispatch.id}`,
        label: 'notifications/payment',
        writeFn: () => syncNotificationToFirebase(dispatch),
      });
    }
    if (
      verificationStatus === 'Confirmed' &&
      (customer.consents.find((c) => c.category === 'SMS_CONSENT')?.granted ||
        customer.consents.find((c) => c.category === 'PAYMENT_REMINDER_CONSENT')?.granted) &&
      customer.mobile
    ) {
      void sendFast2SmsTemplateMessage({
        mobile: customer.mobile,
        purpose: 'PAYMENT_RECEIVED',
        variables: [String(amount), receiptNo, applicationNo],
        fallbackText: `MUN COMPUTER: Payment of Rs.${amount} received (${receiptNo}) for ${applicationNo}.`,
        runtimeConfig: erp.phase03Store.getSmsGatewayConfig(),
      }).catch((err) => {
        console.warn('[Fast2SMS Payment Notice Warning]', err instanceof Error ? err.message : String(err));
      });
    }
  };
  const checkPerm = (
    req: AuthedRequest,
    res: Response,
    mod: ModuleKey,
    perm: PermissionType
  ): ServerUser | null => {
    const actor = req.authUser;
    if (!actor) {
      fail(res, 'Authentication required.', 401);
      return null;
    }
    if (!securityStore.hasPermission(actor, mod, perm)) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Blocked ${actor.role} access to ERP ${mod}.${perm} (${req.method} ${req.path}).`,
      });
      fail(res, `Forbidden: ${actor.role} lacks ${mod}.${perm} permission.`, 403);
      return null;
    }
    return actor;
  };

  const getStaffAssignedCounterCodes = (userId: string): Set<string> => {
    const set = new Set<string>();
    for (const ctr of p3.counters) {
      if (ctr.assignedUserId === userId) set.add(ctr.counterCode);
    }
    return set;
  };

  const resolveCustomerRecordForActor = (actor: ServerUser) => {
    const actorMob10 = String(actor.mobile || '').replace(/\D/g, '').slice(-10);
    return erp.customers.find(
      (c) =>
        !c.deletedAt &&
        (c.portalUid === actor.userId ||
          (actorMob10.length >= 10 &&
            String(c.mobile || '').replace(/\D/g, '').slice(-10) === actorMob10))
    );
  };

  const isSafeRelativeStoragePath = (raw: string, allowedRoots?: Set<string>): boolean => {
    return isSafeStorageRelativePath(raw, allowedRoots);
  };

  const canAccessApplication = (actor: ServerUser, application: ErpApplication): boolean => {
    if (actor.role === 'CUSTOMER') {
      const ownCust = resolveCustomerRecordForActor(actor);
      return Boolean(ownCust && application.customerId === ownCust.customerId);
    }
    if (
      securityStore.isMasterAdminUser(actor) ||
      securityStore.hasPermission(actor, 'applications', 'APPROVE') ||
      securityStore.hasPermission(actor, 'applications', 'ASSIGN')
    ) {
      return true;
    }
    const myCounters = getStaffAssignedCounterCodes(actor.userId);
    if (application.assignedStaffId === actor.userId) return true;
    if (application.createdBy === actor.userId) return true;
    if (!application.assignedStaffId) return true; // Unassigned intake queue (internal team only)
    if (application.assignedCounterCode && myCounters.has(application.assignedCounterCode)) {
      return true;
    }
    return false;
  };

  type AppEnrichmentLookups = {
    docsByApp: Map<string, ApplicationDocumentRecord[]>;
    paymentsByApp: Map<string, typeof erp.payments>;
    refundsByApp: Map<string, typeof erp.refunds>;
    correctionsByApp: Map<string, PaymentCorrectionRecord[]>;
    followUpsByApp: Map<string, typeof erp.followUps>;
    notesByApp: Map<string, typeof erp.notes>;
    deliveryByApp: Map<string, ApplicationDeliveryRecord>;
    cancellationsByApp: Map<string, typeof erp.cancellationRequests>;
    reassignmentsByApp: Map<string, typeof erp.reassignmentRequests>;
    notificationsByApp: Map<string, typeof erp.notifications>;
    activitiesByApp: Map<string, typeof erp.activities>;
  };

  const groupArrayByAppNo = <T extends { applicationNo?: string | null }>(
    items: T[],
    predicate?: (item: T) => boolean
  ): Map<string, T[]> => {
    const map = new Map<string, T[]>();
    for (const item of items) {
      if (predicate && !predicate(item)) continue;
      const appNo = item.applicationNo;
      if (!appNo) continue;
      const list = map.get(appNo);
      if (list) list.push(item);
      else map.set(appNo, [item]);
    }
    return map;
  };

  const buildAppEnrichmentLookups = (includeInternalNotes: boolean): AppEnrichmentLookups => {
    const deliveryByApp = new Map<string, ApplicationDeliveryRecord>();
    for (const d of erp.deliveries) {
      if (d.applicationNo && !deliveryByApp.has(d.applicationNo)) {
        deliveryByApp.set(d.applicationNo, d);
      }
    }
    return {
      docsByApp: groupArrayByAppNo(erp.documents, (d) => !d.deletedAt),
      paymentsByApp: groupArrayByAppNo(erp.payments),
      refundsByApp: groupArrayByAppNo(erp.refunds),
      correctionsByApp: groupArrayByAppNo(erp.paymentCorrections),
      followUpsByApp: groupArrayByAppNo(erp.followUps),
      notesByApp: groupArrayByAppNo(
        erp.notes,
        (n) => includeInternalNotes || n.noteType === 'CUSTOMER_REMARK'
      ),
      deliveryByApp,
      cancellationsByApp: groupArrayByAppNo(erp.cancellationRequests),
      reassignmentsByApp: groupArrayByAppNo(erp.reassignmentRequests),
      notificationsByApp: groupArrayByAppNo(erp.notifications),
      activitiesByApp: groupArrayByAppNo(erp.activities),
    };
  };

  const enrichApplicationWithLookups = (
    application: ErpApplication,
    includeInternalNotes: boolean,
    lookups?: AppEnrichmentLookups
  ) => {
    const rawDocs = lookups
      ? lookups.docsByApp.get(application.applicationNo) ?? []
      : erp.documents.filter((d) => d.applicationNo === application.applicationNo && !d.deletedAt);
    const checklist = erp.computeDocumentChecklist(application, rawDocs);
    const sla = erp.computeSlaStatus(application);
    const docs = rawDocs.map((d) => erp.sanitizePublicDocument(d));
    const appPayments = lookups
      ? lookups.paymentsByApp.get(application.applicationNo) ?? []
      : erp.payments.filter((p) => p.applicationNo === application.applicationNo);
    const appRefunds = lookups
      ? lookups.refundsByApp.get(application.applicationNo) ?? []
      : erp.refunds.filter((r) => r.applicationNo === application.applicationNo);
    const appCorrections = lookups
      ? lookups.correctionsByApp.get(application.applicationNo) ?? []
      : erp.paymentCorrections.filter((c) => c.applicationNo === application.applicationNo);
    const payState = computeApplicationPaymentState({
      application,
      payments: appPayments,
      refunds: appRefunds,
      corrections: appCorrections,
    });
    const appFollowUps = lookups
      ? lookups.followUpsByApp.get(application.applicationNo) ?? []
      : erp.followUps.filter((f) => f.applicationNo === application.applicationNo);
    const appNotes = lookups
      ? lookups.notesByApp.get(application.applicationNo) ?? []
      : erp.notes.filter(
          (n) =>
            n.applicationNo === application.applicationNo &&
            (includeInternalNotes ? true : n.noteType === 'CUSTOMER_REMARK')
        );
    const delivery = lookups
      ? lookups.deliveryByApp.get(application.applicationNo) ?? null
      : erp.deliveries.find((d) => d.applicationNo === application.applicationNo) || null;
    const cancellations = lookups
      ? lookups.cancellationsByApp.get(application.applicationNo) ?? []
      : erp.cancellationRequests.filter((c) => c.applicationNo === application.applicationNo);
    const reassignments = lookups
      ? lookups.reassignmentsByApp.get(application.applicationNo) ?? []
      : erp.reassignmentRequests.filter((r) => r.applicationNo === application.applicationNo);
    const appNotifications = lookups
      ? lookups.notificationsByApp.get(application.applicationNo) ?? []
      : erp.notifications.filter((n) => n.applicationNo === application.applicationNo);
    const appActivities = lookups
      ? lookups.activitiesByApp.get(application.applicationNo) ?? []
      : erp.activities.filter((a) => a.applicationNo === application.applicationNo);

    return {
      ...application,
      subtotalAmount: payState.grossBillAmount,
      govtFeeAmount: payState.govtFeeAmount,
      otherChargesAmount: payState.otherChargesAmount,
      grossBillAmount: payState.grossBillAmount,
      manualDiscountAmount: payState.manualDiscountAmount,
      scratchDiscountAmount: payState.scratchDiscountAmount,
      referralDiscountAmount: payState.referralDiscountAmount,
      totalRewardDiscountAmount: payState.totalRewardDiscountAmount,
      discountType: payState.discountType,
      discountMode: payState.discountType,
      discountValue: payState.discountValue,
      discountAmount: payState.discountAmount,
      discountReason: payState.discountReason,
      discountApprovedBy: application.discountApprovedBy ?? null,
      discountApprovedAt: application.discountApprovedAt ?? null,
      discountUpdatedBy: application.discountUpdatedBy ?? null,
      discountUpdatedAt: application.discountUpdatedAt ?? null,
      discountAdjustments: application.discountAdjustments ?? [],
      zeroPayableSettlement: application.zeroPayableSettlement ?? null,
      promisedPaymentDate: application.promisedPaymentDate ?? null,
      nextFollowUpDate: application.nextFollowUpDate ?? null,
      isZeroPayableSettled: payState.isZeroPayableSettled,
      checklistSummary: checklist,
      slaStatus: sla,
      documents: docs,
      financialSummary: {
        serviceCharge: payState.serviceCharge,
        govtFeeAmount: payState.govtFeeAmount,
        otherChargesAmount: payState.otherChargesAmount,
        grossBillAmount: payState.grossBillAmount,
        subtotalAmount: payState.grossBillAmount,
        manualDiscountAmount: payState.manualDiscountAmount,
        scratchDiscountAmount: payState.scratchDiscountAmount,
        referralDiscountAmount: payState.referralDiscountAmount,
        totalRewardDiscountAmount: payState.totalRewardDiscountAmount,
        discountType: payState.discountType,
        discountMode: payState.discountType,
        discountValue: payState.discountValue,
        discountAmount: payState.discountAmount,
        discountReason: payState.discountReason,
        discountApprovedBy: application.discountApprovedBy ?? null,
        discountApprovedAt: application.discountApprovedAt ?? null,
        netPayable: payState.netPayable,
        serviceCost: payState.serviceCost,
        profitAmount: payState.profitAmount,
        totalPaid: payState.totalPaid,
        totalVoided: payState.totalVoided,
        totalRefunded: payState.totalRefunded,
        netCollected: payState.netCollected,
        balanceDue: payState.balanceDue,
        isZeroPayableSettled: payState.isZeroPayableSettled,
        paymentStatus: payState.paymentStatus,
        paymentStatusDisplay: payState.paymentStatusDisplay,
      },
      payments: appPayments,
      refunds: appRefunds,
      paymentCorrections: appCorrections,
      followUps: appFollowUps,
      notes: appNotes,
      delivery,
      cancellations,
      reassignments,
      notifications: appNotifications,
      activities: appActivities,
    };
  };

  const enrichApplication = (application: ErpApplication, includeInternalNotes = true) =>
    enrichApplicationWithLookups(application, includeInternalNotes);

  const enrichApplicationsBatch = (apps: ErpApplication[], includeInternalNotes = true) => {
    if (apps.length === 0) return [];
    const lookups = buildAppEnrichmentLookups(includeInternalNotes);
    return apps.map((a) => enrichApplicationWithLookups(a, includeInternalNotes, lookups));
  };

  // ==========================================================================
  // 1. CUSTOMER MANAGEMENT & CRM ROUTES
  // ==========================================================================
  const resolvePublicVerificationBadge = (
    verificationStatus?: unknown,
    mobileOtpVerifiedAt?: unknown
  ): 'Verified' | 'Pending Verification' | 'Unverified' => {
    const normalized = String(verificationStatus ?? '')
      .trim()
      .toLowerCase();
    if (
      normalized === 'pending' ||
      normalized === 'pending verification' ||
      normalized === 'verification pending' ||
      normalized.includes('pending')
    ) {
      return 'Pending Verification';
    }
    if (
      normalized === 'unverified' ||
      normalized === 'rejected' ||
      normalized === 'consent verified' ||
      normalized === 'verification expired' ||
      normalized === 're-verification required' ||
      normalized.includes('unverified') ||
      normalized.includes('reject') ||
      normalized.includes('expired') ||
      normalized.includes('re-verification') ||
      normalized === 'unknown'
    ) {
      return 'Unverified';
    }
    if (
      normalized === 'verified' ||
      normalized === 'fully verified' ||
      normalized === 'otp verified' ||
      normalized === 'mobile verified'
    ) {
      return 'Verified';
    }
    if (typeof mobileOtpVerifiedAt === 'string' && mobileOtpVerifiedAt.trim().length > 0 && !normalized) {
      return 'Verified';
    }
    return 'Unverified';
  };

  const maskPublicMobile = (rawMobile: unknown): string => {
    const digits = String(rawMobile ?? '').replace(/[^\d]/g, '').slice(-10);
    if (digits.length < 4) return '—';
    return `+91 ••••••${digits.slice(-4)}`;
  };

  const buildPublicAddressDisplay = (rec: Record<string, unknown>): string => {
    const village = String(rec.village ?? '').trim();
    const presentAddress = String(rec.presentAddress ?? '').trim();
    const postOffice = String(rec.postOffice ?? '').trim();
    const policeStation = String(rec.policeStation ?? '').trim();
    const blockMunicipality = String(rec.blockMunicipality ?? '').trim();
    const district = String(rec.district ?? '').trim();
    const state = String(rec.state ?? rec.stateName ?? '').trim();
    const pinCode = String(rec.pinCode ?? '').trim();
    const country = String(rec.country ?? 'India').trim() || 'India';
    const parts: string[] = [];

    if (presentAddress && village) {
      if (presentAddress.toLowerCase().includes(village.toLowerCase())) {
        parts.push(presentAddress);
      } else if (village.toLowerCase().includes(presentAddress.toLowerCase())) {
        parts.push(village);
      } else {
        parts.push(village, presentAddress);
      }
    } else if (village) {
      parts.push(village);
    } else if (presentAddress) {
      parts.push(presentAddress);
    }

    const hasToken = (token: string) =>
      parts.some((p) => p.toLowerCase().includes(token.toLowerCase()));
    if (postOffice && !hasToken(postOffice)) parts.push(`PO: ${postOffice}`);
    if (policeStation && !hasToken(policeStation)) parts.push(`PS: ${policeStation}`);
    if (blockMunicipality && !hasToken(blockMunicipality)) parts.push(blockMunicipality);
    if (district && !hasToken(district)) parts.push(district);
    if (state && !hasToken(state)) parts.push(state);

    const base = parts.filter(Boolean).join(', ');
    if (!base) return pinCode ? `${country} - ${pinCode}` : country;
    return pinCode && !base.includes(pinCode) ? `${base} - ${pinCode}` : base;
  };

  app.get('/api/public/customers/verify/:customerId', safeAsyncHandler<Request>(async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    let rawId = '';
    try {
      rawId = decodeURIComponent(String(req.params.customerId ?? '')).trim();
    } catch {
      return fail(res, 'Invalid customer ID format.', 400);
    }
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(rawId)) {
      return fail(res, 'Invalid customer ID format.', 400);
    }

    const lowerId = rawId.toLowerCase();
    const ramMatched: Record<string, unknown> | null =
      (erp.customers.find((c) => c.customerId.toLowerCase() === lowerId) as unknown as Record<string, unknown>) ?? null;
    let fsMatched: Record<string, unknown> | null = null;
    let isTombstonedInFs = erp.deletedCustomerIds.has(rawId);

    try {
      const fsDb = getFirebaseAdminFirestore();
      if (fsDb) {
        const safeKey = rawId.replace(/[.#$/[\]]/g, '_');
        const [pubDoc, erpDoc, tombDoc] = await Promise.all([
          fsDb.collection('customers').doc(safeKey).get(),
          fsDb.collection('erp_customers').doc(safeKey).get(),
          fsDb.collection('erp_customer_tombstones').doc(safeKey).get(),
        ]);
        if (tombDoc.exists) {
          isTombstonedInFs = true;
        }
        const candidates: Array<Record<string, unknown>> = [];
        if (pubDoc.exists) {
          candidates.push({ customerId: pubDoc.id, ...(pubDoc.data() as Record<string, unknown>) });
        }
        if (erpDoc.exists) {
          candidates.push({ customerId: erpDoc.id, ...(erpDoc.data() as Record<string, unknown>) });
        }
        if (candidates.length === 0) {
          const qSnap = await fsDb
            .collection('customers')
            .where('customerId', '==', rawId)
            .limit(1)
            .get();
          if (!qSnap.empty) {
            candidates.push({ customerId: qSnap.docs[0].id, ...(qSnap.docs[0].data() as Record<string, unknown>) });
          }
        }
        if (candidates.length > 0) {
          candidates.sort((a, b) => {
            const ta = Date.parse(String(a.updatedAt ?? a.createdAt ?? '')) || 0;
            const tb = Date.parse(String(b.updatedAt ?? b.createdAt ?? '')) || 0;
            if (tb !== ta) return tb - ta;
            const aPhoto = isSafeRemoteHttpsUrl(String(a.photoDownloadURL ?? a.photoUrl ?? '').trim()) ? 1 : 0;
            const bPhoto = isSafeRemoteHttpsUrl(String(b.photoDownloadURL ?? b.photoUrl ?? '').trim()) ? 1 : 0;
            return bPhoto - aPhoto;
          });
          fsMatched = candidates[0];
        }
      }
    } catch {
      // Non-blocking fallback if Firestore Admin is inactive
    }

    let matched: Record<string, unknown> | null = ramMatched;
    if (fsMatched && ramMatched) {
      const fsTs = Date.parse(String(fsMatched.updatedAt ?? fsMatched.createdAt ?? '')) || 0;
      const ramTs = Date.parse(String(ramMatched.updatedAt ?? ramMatched.createdAt ?? '')) || 0;
      const newer = fsTs >= ramTs ? fsMatched : ramMatched;
      const older = fsTs >= ramTs ? ramMatched : fsMatched;
      const newerPhoto = String(newer.photoDownloadURL ?? newer.photoUrl ?? '').trim();
      const olderPhoto = String(older.photoDownloadURL ?? older.photoUrl ?? '').trim();
      matched = {
        ...older,
        ...newer,
        photoDownloadURL: isSafeRemoteHttpsUrl(newerPhoto)
          ? newerPhoto
          : isSafeRemoteHttpsUrl(olderPhoto)
          ? olderPhoto
          : undefined,
        photoUrl: isSafeRemoteHttpsUrl(newerPhoto)
          ? newerPhoto
          : isSafeRemoteHttpsUrl(olderPhoto)
          ? olderPhoto
          : undefined,
        photoStoragePath: newer.photoStoragePath || older.photoStoragePath,
      };
    } else if (fsMatched) {
      matched = fsMatched;
    }

    if (isTombstonedInFs || !matched || matched.deletedAt || matched.isArchived) {
      return fail(res, 'Customer ID record not found or archived.', 404);
    }

    const customerId = String(matched.customerId || rawId).trim();
    const rawPhoto = String(matched.photoDownloadURL ?? matched.photoUrl ?? '').trim();
    const safePhotoUrl = isSafeRemoteHttpsUrl(rawPhoto)
      ? rawPhoto
      : typeof matched.photoStoragePath === 'string' &&
        isSafeRelativeStoragePath(matched.photoStoragePath, new Set(['customers']))
      ? buildPrivateStorageFileUrl(matched.photoStoragePath)
      : null;
    const verificationStatus = String(matched.verificationStatus || 'Unverified').trim();
    const mobileOtpVerifiedAt =
      typeof matched.mobileOtpVerifiedAt === 'string' && matched.mobileOtpVerifiedAt.trim()
        ? matched.mobileOtpVerifiedAt.trim()
        : null;
    const verificationBadge = resolvePublicVerificationBadge(
      verificationStatus,
      mobileOtpVerifiedAt
    );

    const photoNicVerified = Boolean(
      (matched as { photoNicVerified?: boolean }).photoNicVerified ?? safePhotoUrl
    );
    const photoNicVerifiedAt =
      typeof (matched as { photoNicVerifiedAt?: unknown }).photoNicVerifiedAt === 'string' &&
      String((matched as { photoNicVerifiedAt?: string }).photoNicVerifiedAt).trim()
        ? String((matched as { photoNicVerifiedAt?: string }).photoNicVerifiedAt).trim()
        : photoNicVerified
        ? String(matched.updatedAt || matched.createdAt || '').trim() || null
        : null;

    const resolvedBlock = p3.resolveBlockMunicipality({
      blockMunicipalityId: matched.blockMunicipalityId,
      blockMunicipality: matched.blockMunicipality,
      areaType: matched.areaType,
    });
    const matchedWithLiveBlock: Record<string, unknown> = {
      ...matched,
      ...(resolvedBlock.areaType ? { areaType: resolvedBlock.areaType } : {}),
      ...(resolvedBlock.blockMunicipalityId ? { blockMunicipalityId: resolvedBlock.blockMunicipalityId } : {}),
      ...(resolvedBlock.blockMunicipality ? { blockMunicipality: resolvedBlock.blockMunicipality } : {}),
    };

    return ok(
      res,
      {
        customerId,
        referenceNo: String(
          matched.referenceNo || `MCR-${customerId.replace(/^MCC-/, '')}`
        ).trim(),
        fullName: String(matched.fullName || matched.name || 'Customer').trim(),
        fatherOrHusbandName: String(matched.fatherOrHusbandName || '').trim(),
        maskedMobile: maskPublicMobile(matched.mobile ?? matched.phone),
        village: String(matched.village || '').trim(),
        ...(resolvedBlock.areaType ? { areaType: resolvedBlock.areaType } : {}),
        ...(resolvedBlock.blockMunicipalityId
          ? { blockMunicipalityId: resolvedBlock.blockMunicipalityId }
          : {}),
        ...(resolvedBlock.blockMunicipality
          ? { blockMunicipality: resolvedBlock.blockMunicipality }
          : {}),
        district: String(matched.district || '').trim(),
        pinCode: String(matched.pinCode || '').trim(),
        addressDisplay: buildPublicAddressDisplay(matchedWithLiveBlock),
        issuedDate: String(matched.createdAt || '').trim(),
        accountStatus: String(matched.status || 'Active').trim(),
        verificationStatus,
        verificationBadge,
        mobileOtpVerifiedAt,
        photoUrl: safePhotoUrl,
        photoNicVerified,
        photoNicVerifiedAt,
      },
      'Customer verification record fetched.'
    );
  }));

  app.get('/api/erp/customers', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'VIEW');
    if (!actor) return;

    const search = String(req.query.q ?? '').trim().toLowerCase();
    const status = String(req.query.status ?? '').trim();
    const segment = String(req.query.segment ?? '').trim();
    const includeDeleted = String(req.query.includeDeleted ?? '') === 'true';
    const compactMode =
      String(req.query.compact ?? '') === 'true' ||
      String(req.query.includePhotos ?? '') === 'false';
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Math.min(500, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50));
    const rawPage = Number(req.query.page ?? 1);
    const page = Math.max(1, Number.isFinite(rawPage) ? Math.trunc(rawPage) : 1);

    const filtered = erp.customers.filter((c) => {
      const archived = Boolean(c.deletedAt || c.isArchived);
      if (!includeDeleted && archived) return false;
      if (status && c.status !== status) return false;
      if (segment && c.segment !== segment) return false;
      if (search) {
        const resolvedBlock = p3.resolveBlockMunicipality({
          blockMunicipalityId: c.blockMunicipalityId,
          blockMunicipality: c.blockMunicipality,
          areaType: c.areaType,
        });
        const hay = [
          c.customerId,
          c.fullName,
          c.fatherOrHusbandName,
          c.mobile,
          c.whatsapp,
          c.village,
          resolvedBlock.blockMunicipality,
          resolvedBlock.areaType,
          c.email,
          c.panNumber ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const totalFiltered = filtered.length;
    const targetSlice = hasPagination
      ? filtered.slice((page - 1) * limit, page * limit)
      : filtered;

    // Pre-index non-archived applications and confirmed payments once in O(A + P) instead of O(C * (A + P))
    const targetIds = new Set(targetSlice.map((c) => c.customerId));
    const appStatsByCustomer = new Map<
      string,
      { applicationCount: number; activeApplications: number; totalBilled: number }
    >();
    for (const a of erp.applications) {
      if (
        a.archivedAt ||
        (a as { deletedAt?: string | null }).deletedAt ||
        erp.deletedApplicationNos.has(a.applicationNo) ||
        !targetIds.has(a.customerId)
      ) {
        continue;
      }
      const entry = appStatsByCustomer.get(a.customerId) ?? {
        applicationCount: 0,
        activeApplications: 0,
        totalBilled: 0,
      };
      entry.applicationCount += 1;
      if (!['Completed', 'Cancelled', 'Rejected'].includes(a.status)) {
        entry.activeApplications += 1;
      }
      if (a.status !== 'Cancelled') {
        const sub = a.subtotalAmount ?? a.serviceSnapshot?.customerChargeSnapshot ?? 0;
        const disc = Math.min(sub, Math.max(0, Number(a.discountAmount ?? 0) || 0));
        entry.totalBilled += Math.max(0, sub - disc);
      }
      appStatsByCustomer.set(a.customerId, entry);
    }

    const paidByCustomer = new Map<string, number>();
    for (const p of erp.payments) {
      if (
        p.verificationStatus !== 'Confirmed' ||
        p.isVoided ||
        (p.applicationNo && erp.deletedApplicationNos.has(p.applicationNo)) ||
        !targetIds.has(p.customerId)
      ) {
        continue;
      }
      paidByCustomer.set(p.customerId, (paidByCustomer.get(p.customerId) ?? 0) + p.amount);
    }

    const data = targetSlice.map((c) => {
      const sanitized = erp.sanitizePublicCustomer(c);
      const appStat = appStatsByCustomer.get(c.customerId);
      const totalBilled = round2(appStat?.totalBilled ?? 0);
      const totalPaid = round2(paidByCustomer.get(c.customerId) ?? 0);
      const rawPhoto = sanitized.photoDownloadURL || sanitized.photoUrl;
      const offloadInlineBase64 =
        compactMode && isInlineBase64DataUrl(rawPhoto) && String(rawPhoto).length > 512;
      const compactPhotoUrl = offloadInlineBase64
        ? `/api/erp/customers/${encodeURIComponent(c.customerId)}/photo`
        : rawPhoto;

      return {
        ...sanitized,
        ...(compactMode
          ? {
              photoDownloadURL: compactPhotoUrl,
              photoUrl: compactPhotoUrl,
              hasPhoto: Boolean(rawPhoto || sanitized.photoStoragePath),
              photoInlineStripped: offloadInlineBase64,
              consentHistory: [],
              contactHistory: [],
              notesAndFollowUps: [],
            }
          : {}),
        name: sanitized.fullName,
        pan: sanitized.panNumber ?? '',
        aadhaar: sanitized.aadhaarMasked ?? '',
        totalBusiness: totalPaid,
        isArchived: Boolean(c.deletedAt || c.isArchived),
        stats: {
          applicationCount: appStat?.applicationCount ?? 0,
          activeApplications: appStat?.activeApplications ?? 0,
          totalPaid,
          pendingBalance: round2(Math.max(0, totalBilled - totalPaid)),
        },
      };
    });

    return ok(
      res,
      data,
      'OK',
      200,
      hasPagination
        ? {
            pagination: {
              total: totalFiltered,
              page,
              limit,
              totalPages: Math.max(1, Math.ceil(totalFiltered / limit)),
            },
          }
        : undefined
    );
  });

  app.post('/api/erp/customers/photos-batch', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'VIEW');
    if (!actor) return;
    const rawIds: unknown[] = Array.isArray(req.body?.customerIds)
      ? req.body.customerIds.slice(0, 50)
      : [];
    const requestedIds = new Set(
      rawIds.map((id) => sanitizeText(String(id ?? '')).trim()).filter(Boolean)
    );
    if (actor.role === 'CUSTOMER') {
      const ownCust = resolveCustomerRecordForActor(actor);
      if (!ownCust || Array.from(requestedIds).some((id) => id !== ownCust.customerId)) {
        return fail(res, 'Forbidden: cross-customer photo access denied.', 403);
      }
    }
    const photos: Record<string, string | null> = {};
    if (requestedIds.size > 0) {
      for (const c of erp.customers) {
        if (!requestedIds.has(c.customerId)) continue;
        const pub = erp.sanitizePublicCustomer(c);
        photos[c.customerId] = pub.photoDownloadURL || pub.photoUrl || null;
      }
    }
    return ok(res, { photos });
  });

  app.get('/api/erp/customers/:customerId/photo', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'VIEW');
    if (!actor) return;
    const reqId = String(req.params.customerId || '').trim();
    if (actor.role === 'CUSTOMER') {
      const ownCust = resolveCustomerRecordForActor(actor);
      if (!ownCust || ownCust.customerId !== reqId) {
        return fail(res, 'Forbidden: cross-customer photograph access denied.', 403);
      }
    }
    const customer = erp.customers.find((c) => c.customerId === reqId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    const pub = erp.sanitizePublicCustomer(customer);
    const rawPhoto = String(pub.photoDownloadURL || pub.photoUrl || '').trim();
    const b64Match = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(rawPhoto);
    if (b64Match) {
      const mime = b64Match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : b64Match[1].toLowerCase();
      const buf = Buffer.from(b64Match[2], 'base64');
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).send(buf);
    }

    const storagePath = extractStoragePathFromPrivateUrl(rawPhoto) || customer.photoStoragePath;
    if (storagePath && isSafeStorageRelativePath(storagePath, new Set(['customers']))) {
      if (!isFirebaseStorageInitialized()) {
        return fail(res, 'Firebase Storage is not enabled.', 503);
      }
      const found = await downloadFileFromFirebaseStorage(storagePath);
      if (!found) return fail(res, 'Customer photograph file not found.', 404);
      res.setHeader('Content-Type', found.contentType || 'image/jpeg');
      res.setHeader('Content-Length', String(found.sizeBytes));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).send(found.buffer);
    }

    if (isSafeExistingHttpsUrl(rawPhoto)) {
      return res.redirect(302, rawPhoto);
    }
    return fail(res, 'No stored photograph found for this customer.', 404);
  }));

  app.get('/api/erp/customers/:customerId', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'VIEW');
    if (!actor) return;

    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    const matchedApps = erp.applications.filter(
      (a) =>
        a.customerId === customer.customerId &&
        !(a as { deletedAt?: string | null }).deletedAt &&
        !erp.deletedApplicationNos.has(a.applicationNo) &&
        canAccessApplication(actor, a)
    );
    const custApps = enrichApplicationsBatch(matchedApps, true);
    const custAppNos = new Set(custApps.map((a) => a.applicationNo));
    const custDocs = erp.documents
      .filter(
        (d) =>
          d.customerId === customer.customerId &&
          !d.deletedAt &&
          (!d.applicationNo || !erp.deletedApplicationNos.has(d.applicationNo))
      )
      .map((d) => erp.sanitizePublicDocument(d));
    const custPayments = erp.payments.filter(
      (p) =>
        p.customerId === customer.customerId &&
        (!p.applicationNo || !erp.deletedApplicationNos.has(p.applicationNo))
    );
    const custRefunds = erp.refunds.filter(
      (r) =>
        r.customerId === customer.customerId &&
        (!r.applicationNo || !erp.deletedApplicationNos.has(r.applicationNo))
    );
    const custCorrections = erp.paymentCorrections.filter(
      (c) =>
        (c.customerId === customer.customerId || custAppNos.has(c.applicationNo)) &&
        (!c.applicationNo || !erp.deletedApplicationNos.has(c.applicationNo))
    );
    const custDeliveries = erp.deliveries.filter(
      (d) =>
        d.customerId === customer.customerId &&
        (!d.applicationNo || !erp.deletedApplicationNos.has(d.applicationNo))
    );
    const custFollowUps = erp.followUps.filter((f) => custAppNos.has(f.applicationNo));
    const custNotifs = erp.notifications.filter(
      (n) =>
        n.customerId === customer.customerId &&
        (!n.applicationNo || !erp.deletedApplicationNos.has(n.applicationNo))
    );
    const custBalance = computeCustomerBalanceSummary({
      applications: matchedApps.filter((a) => !a.archivedAt),
      payments: custPayments,
      refunds: custRefunds,
      corrections: custCorrections,
    });
    const uniqueVisitDates = new Set(
      custApps.map((a) => String(a.submissionDate || a.createdAt || '').slice(0, 10)).filter(Boolean)
    );

    return ok(res, {
      customer: erp.sanitizePublicCustomer(customer),
      applications: custApps,
      documents: custDocs,
      payments: custPayments,
      refunds: custRefunds,
      paymentCorrections: custCorrections,
      deliveries: custDeliveries,
      followUps: custFollowUps,
      notifications: custNotifs,
      summary: {
        totalVisits: uniqueVisitDates.size,
        totalApplications: custApps.length,
        activeApplications: custBalance.activeApplications,
        applicationsWithDue: custBalance.applicationsWithDue,
        totalBilled: custBalance.totalBilled,
        totalPaid: custBalance.totalPaid,
        totalVoided: custBalance.totalVoided,
        totalRefunded: custBalance.totalRefunded,
        netCollected: custBalance.netCollected,
        balanceDue: custBalance.balanceDue,
      },
    });
  });

  app.post('/api/erp/customers/reserve-id', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const startedAt = Date.now();
    const correlationId = extractReservationCorrelationId(req);
    const actor = checkPerm(req, res, 'customers', 'ADD');
    if (!actor) return;

    const b = req.body ?? {};
    const idemKey = extractReservationIdempotencyKey(req);
    const errors: Record<string, string[]> = {};
    const fullName = sanitizeText(String(b.fullName ?? ''));
    const rawMobile = String(b.mobile ?? '').trim();
    const village = sanitizeText(String(b.village ?? ''));
    const mobileCheck = validateCustomerMobileValue(rawMobile);
    if (fullName && fullName.length < 2) errors.fullName = ['Customer full name must be at least 2 characters.'];
    if (rawMobile && !mobileCheck.valid) errors.mobile = [mobileCheck.message || 'Valid 10-digit mobile number is required.'];
    if (village && village.length < 2) errors.village = ['Village / Locality is required.'];

    const rawAadhaar = b.aadhaarNumber ? String(b.aadhaarNumber).replace(/[\s-]/g, '') : '';
    if (rawAadhaar && !/^\d{12}$/.test(rawAadhaar)) {
      errors.aadhaarNumber = ['Aadhaar must be exactly 12 digits.'];
    }
    const rawPin = b.pinCode !== undefined && b.pinCode !== null ? String(b.pinCode).trim() : '';
    if (rawPin && !/^\d{6}$/.test(rawPin)) {
      errors.pinCode = ['PIN Code must be exactly 6 digits.'];
    }
    const rawPan = (b.panNumber ?? b.pan) ? String(b.panNumber ?? b.pan).trim().toUpperCase() : '';
    if (rawPan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(rawPan)) {
      errors.panNumber = ['PAN must follow standard format AAAAA9999A.'];
    }
    if (Object.keys(errors).length > 0) {
      logReservationEvent('RESERVE_VALIDATION_FAILED', {
        correlationId,
        actorUserId: actor.userId,
        idempotencyKey: idemKey,
        outcome: 'REJECTED_422',
        errorCode: 'VALIDATION_FAILED',
        durationMs: Date.now() - startedAt,
      });
      return fail(res, 'Customer validation failed.', 422, errors, 'VALIDATION_FAILED');
    }

    let minSeqNormalized: number | null = null;
    if (b.minSequence !== undefined && b.minSequence !== null && b.minSequence !== '') {
      const rawMinSeq = Number(b.minSequence);
      if (!Number.isFinite(rawMinSeq) || !Number.isInteger(rawMinSeq) || rawMinSeq < 0 || rawMinSeq > 999999) {
        return fail(res, 'Invalid minSequence: must be an integer between 0 and 999999.', 422, undefined, 'INVALID_MIN_SEQUENCE');
      }
      minSeqNormalized = rawMinSeq;
    }

    if (rawMobile) {
      const normMob = normalizePhone(mobileCheck.normalized);
      const dupMob = erp.customers.find(
        (c) => !c.deletedAt && normalizePhone(c.mobile) === normMob
      );
      const dupAadhaar = rawAadhaar
        ? erp.customers.find((c) => {
            if (c.deletedAt || !c.aadhaarEncrypted) return false;
            try {
              return decryptSensitiveField(c.aadhaarEncrypted) === rawAadhaar;
            } catch {
              return false;
            }
          })
        : undefined;

      if ((dupMob || dupAadhaar) && !b.overrideDuplicateReason) {
        logReservationEvent('RESERVE_DUPLICATE_CONFLICT', {
          correlationId,
          actorUserId: actor.userId,
          idempotencyKey: idemKey,
          outcome: 'DUPLICATE_409',
          errorCode: 'DUPLICATE_CUSTOMER_CONFLICT',
          durationMs: Date.now() - startedAt,
        });
        return fail(
          res,
          `Potential duplicate customer detected (${dupMob ? dupMob.customerId + ' matches mobile' : dupAadhaar!.customerId + ' matches Aadhaar'}). Provide authorized override reason to create anyway.`,
          409,
          undefined,
          'DUPLICATE_CUSTOMER_CONFLICT'
        );
      }
      if (
        (dupMob || dupAadhaar) &&
        b.overrideDuplicateReason &&
        !securityStore.hasPermission(actor, 'customers', 'EDIT') &&
        !securityStore.isMasterAdminUser(actor)
      ) {
        logReservationEvent('RESERVE_OVERRIDE_FORBIDDEN', {
          correlationId,
          actorUserId: actor.userId,
          idempotencyKey: idemKey,
          outcome: 'FORBIDDEN_403',
          errorCode: 'FORBIDDEN_DUPLICATE_OVERRIDE',
          durationMs: Date.now() - startedAt,
        });
        return fail(
          res,
          'Forbidden: Missing customers.EDIT permission to authorize duplicate Customer override.',
          403,
          undefined,
          'FORBIDDEN_DUPLICATE_OVERRIDE'
        );
      }
    }

    const payloadHash = computeReservationPayloadHash({
      fullName,
      mobileNormalized: rawMobile ? mobileCheck.normalized : '',
      village,
      aadhaarRaw: rawAadhaar,
      pinCode: rawPin,
      panRaw: rawPan,
      minSequence: minSeqNormalized,
    });

    const currentFy = p3.docSequence.getCurrentFinancialYear();
    const prefixRe = new RegExp(`^MCC-${currentFy}-(\\d+)$`);
    const calcServerCustomerFloor = () => {
      let maxSeq = 0;
      for (const c of erp.customers) {
        const m = prefixRe.exec(c.customerId || '');
        if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
      }
      for (const rid of reservedCustomerIds) {
        const m = prefixRe.exec(rid);
        if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
      }
      const docSeqCounter = Number(p3.docSequence.exportState().counters?.[`CUSTOMER:${currentFy}`] || 0);
      if (Number.isFinite(docSeqCounter) && docSeqCounter > maxSeq) {
        maxSeq = docSeqCounter;
      }
      return maxSeq;
    };

    const serverFloor = calcServerCustomerFloor();
    if (serverFloor > 0) {
      p3.docSequence.seed('CUSTOMER', 'MCC', currentFy, serverFloor);
    }

    if (minSeqNormalized !== null && minSeqNormalized > serverFloor) {
      if (actor.role !== 'ADMIN' && !securityStore.isMasterAdminUser(actor)) {
        return fail(res, 'Forbidden: only Admin can override customer sequence floor.', 403, undefined, 'FORBIDDEN_MIN_SEQUENCE');
      }
    }

    const useFirestore = isFirestoreReservationActive();
    if (useFirestore) {
      const firestore = await requireAdminFirestore('customers/reserve-id');
      const idempDocId = idemKey ? buildReservationIdempDocId(idemKey) : '';
      const idempRef = idempDocId
        ? firestore.collection(CUSTOMER_RESERVATION_IDEMP_COLLECTION).doc(idempDocId)
        : null;
      const seqRef = firestore.collection('sequences').doc('docSequence');

      // Seed historical Firestore customer max if local floor and docSequence lack FY counter
      let historicalFsFloor = 0;
      if (serverFloor === 0) {
        try {
          const seqSnapPre = await seqRef.get();
          const seqDataPre = seqSnapPre.exists ? (seqSnapPre.data() as { counters?: Record<string, number> } | undefined) : undefined;
          const existingFyCounter = Number(seqDataPre?.counters?.[`CUSTOMER:${currentFy}`] || 0);
          if (existingFyCounter > 0) {
            historicalFsFloor = existingFyCounter;
          } else {
            const custCols = await firestore.collection('erp_customers').get();
            custCols.forEach((docSnap) => {
              const cid = String(docSnap.data()?.customerId || docSnap.id || '');
              const m = prefixRe.exec(cid);
              if (m) historicalFsFloor = Math.max(historicalFsFloor, Number(m[1]));
            });
          }
        } catch {
          // Best-effort floor check; tx.get probe below still protects against collisions
        }
      }

      let txOutcome: {
        customerId: string;
        referenceNo: string;
        seqNum: number;
        status: 'RESERVED' | 'COMMITTED';
        replayed: boolean;
      } | null = null;

      await assertRequiredAdminFirestoreWrite(
        'customers/reserve-id',
        async () => {
          txOutcome = await firestore.runTransaction(async (tx) => {
            const [idempSnap, seqSnap] = await Promise.all([
              idempRef ? tx.get(idempRef) : Promise.resolve(null),
              tx.get(seqRef),
            ]);

            if (idempSnap?.exists) {
              const existing = idempSnap.data() as {
                customerId?: string;
                referenceNo?: string;
                payloadHash?: string;
                actorUserId?: string;
                status?: 'RESERVED' | 'COMMITTED';
                committedCustomerId?: string | null;
              };
              if (existing.actorUserId && existing.actorUserId !== actor.userId) {
                throw new HttpValidationError(
                  'Idempotency key cannot be reused by a different operator.',
                  409,
                  'IDEMPOTENCY_KEY_ACTOR_MISMATCH'
                );
              }
              if (existing.payloadHash && existing.payloadHash !== payloadHash) {
                throw new HttpValidationError(
                  'Idempotency key was already used with different customer registration details.',
                  409,
                  'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'
                );
              }
              const existingCid = String(existing.customerId || '');
              const existingRefNo =
                String(existing.referenceNo || '') || `MCR-${existingCid.replace(/^MCC-/, '')}`;
              const [custCheckSnap, resCheckSnap] = await Promise.all([
                tx.get(firestore.collection('erp_customers').doc(existingCid)),
                tx.get(firestore.collection(CUSTOMER_RESERVATIONS_COLLECTION).doc(existingCid)),
              ]);
              const resData = resCheckSnap.exists
                ? (resCheckSnap.data() as { status?: string } | undefined)
                : undefined;
              const isCommitted =
                custCheckSnap.exists ||
                existing.status === 'COMMITTED' ||
                resData?.status === 'COMMITTED' ||
                Boolean(existing.committedCustomerId);
              const seqMatch = prefixRe.exec(existingCid);
              return {
                customerId: existingCid,
                referenceNo: existingRefNo,
                seqNum: seqMatch ? Number(seqMatch[1]) : 0,
                status: (isCommitted ? 'COMMITTED' : 'RESERVED') as 'RESERVED' | 'COMMITTED',
                replayed: true,
              };
            }

            const seqData = seqSnap.exists
              ? (seqSnap.data() as { counters?: Record<string, number>; issued?: string[] } | undefined)
              : undefined;
            const prevCounters = { ...(seqData?.counters ?? {}) };
            const fsCounter = Number(prevCounters[`CUSTOMER:${currentFy}`] || 0);
            const existingIssued = Array.isArray(seqData?.issued)
              ? seqData!.issued.filter((x): x is string => typeof x === 'string' && x.length > 0)
              : [];
            let issuedMax = 0;
            for (const code of existingIssued) {
              const m = prefixRe.exec(code);
              if (m) issuedMax = Math.max(issuedMax, Number(m[1]));
            }

            const effectiveFloor = Math.max(
              serverFloor,
              historicalFsFloor,
              fsCounter,
              issuedMax,
              minSeqNormalized !== null && minSeqNormalized > Math.max(serverFloor, fsCounter, historicalFsFloor)
                ? minSeqNormalized
                : 0
            );

            // Note: Non-admin raising above authoritative Firestore floor must also be blocked
            const authoritativeFloor = Math.max(serverFloor, historicalFsFloor, fsCounter, issuedMax);
            if (
              minSeqNormalized !== null &&
              minSeqNormalized > authoritativeFloor &&
              actor.role !== 'ADMIN' &&
              !securityStore.isMasterAdminUser(actor)
            ) {
              throw new HttpValidationError(
                'Forbidden: only Admin can override customer sequence floor.',
                403,
                'FORBIDDEN_MIN_SEQUENCE'
              );
            }

            let candidateSeq = effectiveFloor + 1;
            let candidateId = '';
            const issuedSet = new Set(existingIssued);
            for (let probe = 0; probe < 500; probe += 1) {
              const tryId = `MCC-${currentFy}-${String(candidateSeq).padStart(6, '0')}`;
              if (issuedSet.has(tryId)) {
                candidateSeq += 1;
                continue;
              }
              const [existingCustSnap, existingResSnap] = await Promise.all([
                tx.get(firestore.collection('erp_customers').doc(tryId)),
                tx.get(firestore.collection(CUSTOMER_RESERVATIONS_COLLECTION).doc(tryId)),
              ]);
              if (existingCustSnap.exists || existingResSnap.exists) {
                candidateSeq += 1;
                continue;
              }
              candidateId = tryId;
              break;
            }
            if (!candidateId) {
              throw new HttpValidationError(
                'Unable to allocate sequential Customer ID after probe window.',
                503,
                'RESERVATION_ALLOCATION_EXHAUSTED'
              );
            }

            const referenceNo = `MCR-${candidateId.replace(/^MCC-/, '')}`;
            const nowIso = new Date().toISOString();
            const nextCounters = {
              ...prevCounters,
              [`CUSTOMER:${currentFy}`]: candidateSeq,
            };
            const mergedIssued = [...existingIssued.filter((x) => x !== candidateId), candidateId].slice(-1000);

            tx.set(
              seqRef,
              {
                counters: nextCounters,
                issued: mergedIssued,
                kind: 'docSequence',
                updatedAt: nowIso,
              },
              { merge: true }
            );
            tx.set(firestore.collection(CUSTOMER_RESERVATIONS_COLLECTION).doc(candidateId), {
              customerId: candidateId,
              referenceNo,
              idempotencyDocId: idempDocId || null,
              payloadHash,
              actorUserId: actor.userId,
              status: 'RESERVED',
              committedCustomerId: null,
              correlationId,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            if (idempRef) {
              tx.set(idempRef, {
                idempotencyDocId: idempDocId,
                customerId: candidateId,
                referenceNo,
                payloadHash,
                actorUserId: actor.userId,
                status: 'RESERVED',
                committedCustomerId: null,
                correlationId,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }

            return {
              customerId: candidateId,
              referenceNo,
              seqNum: candidateSeq,
              status: 'RESERVED' as const,
              replayed: false,
            };
          });
        },
        { timeoutMs: 25000, maxRetries: 1 }
      );

      if (!txOutcome) {
        throw new HttpValidationError('Customer ID reservation transaction produced no outcome.', 503, 'RESERVATION_FAILED');
      }
      const resolved = txOutcome as {
        customerId: string;
        referenceNo: string;
        seqNum: number;
        status: 'RESERVED' | 'COMMITTED';
        replayed: boolean;
      };
      if (resolved.seqNum > 0) {
        p3.docSequence.seed('CUSTOMER', 'MCC', currentFy, resolved.seqNum);
      }
      if (resolved.status === 'RESERVED') {
        reservedCustomerIds.add(resolved.customerId);
      } else {
        reservedCustomerIds.delete(resolved.customerId);
      }
      if (idemKey) {
        customerReservationIdempotencyMap.set(idemKey, {
          customerId: resolved.customerId,
          referenceNo: resolved.referenceNo,
          payloadHash,
          actorUserId: actor.userId,
          status: resolved.status,
          committedCustomerId: resolved.status === 'COMMITTED' ? resolved.customerId : null,
          correlationId,
          createdAt: Date.now(),
        });
      }
      logReservationEvent(resolved.replayed ? 'RESERVE_IDEMPOTENT_REPLAY' : 'RESERVE_ALLOCATED', {
        correlationId,
        actorUserId: actor.userId,
        idempotencyKey: idemKey,
        customerId: resolved.customerId,
        status: resolved.status,
        outcome: 'OK_200',
        replayed: resolved.replayed,
        durationMs: Date.now() - startedAt,
      });
      return ok(
        res,
        {
          customerId: resolved.customerId,
          referenceNo: resolved.referenceNo,
          status: resolved.status,
          correlationId,
          ...(resolved.replayed ? { replayed: true } : {}),
        },
        resolved.replayed
          ? `Replayed reserved Customer ID ${resolved.customerId}.`
          : `Reserved Customer ID ${resolved.customerId}.`
      );
    }

    // In-memory / emulator-less fallback (e.g. unit tests without Firestore adapter)
    if (idemKey) {
      const existing = customerReservationIdempotencyMap.get(idemKey);
      if (existing) {
        if (existing.actorUserId && existing.actorUserId !== actor.userId) {
          return fail(
            res,
            'Idempotency key cannot be reused by a different operator.',
            409,
            undefined,
            'IDEMPOTENCY_KEY_ACTOR_MISMATCH'
          );
        }
        if (existing.payloadHash && existing.payloadHash !== payloadHash) {
          return fail(
            res,
            'Idempotency key was already used with different customer registration details.',
            409,
            undefined,
            'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'
          );
        }
        const alreadyCommitted =
          existing.status === 'COMMITTED' || erp.customers.some((c) => c.customerId === existing.customerId);
        return ok(
          res,
          {
            customerId: existing.customerId,
            referenceNo: existing.referenceNo,
            status: alreadyCommitted ? 'COMMITTED' : 'RESERVED',
            correlationId,
            replayed: true,
          },
          `Replayed reserved Customer ID ${existing.customerId}.`
        );
      }
    }

    if (minSeqNormalized !== null && minSeqNormalized > serverFloor) {
      p3.docSequence.seed('CUSTOMER', 'MCC', currentFy, minSeqNormalized);
    }

    const customerId = await p3.docSequence.allocateNext('CUSTOMER', 'MCC');
    reservedCustomerIds.add(customerId);
    const referenceNo = `MCR-${customerId.replace(/^MCC-/, '')}`;
    if (idemKey) {
      customerReservationIdempotencyMap.set(idemKey, {
        customerId,
        referenceNo,
        payloadHash,
        actorUserId: actor.userId,
        status: 'RESERVED',
        committedCustomerId: null,
        correlationId,
        createdAt: Date.now(),
      });
    }
    logReservationEvent('RESERVE_ALLOCATED_MEM', {
      correlationId,
      actorUserId: actor.userId,
      idempotencyKey: idemKey,
      customerId,
      status: 'RESERVED',
      outcome: 'OK_200',
      replayed: false,
      durationMs: Date.now() - startedAt,
    });
    return ok(res, { customerId, referenceNo, status: 'RESERVED', correlationId }, `Reserved Customer ID ${customerId}.`);
  }));

  app.post('/api/erp/customers/verify-reservation', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const startedAt = Date.now();
    const correlationId = extractReservationCorrelationId(req);
    const actor = checkPerm(req, res, 'customers', 'ADD');
    if (!actor) return;

    const idemKey = extractReservationIdempotencyKey(req);
    if (!idemKey) {
      return fail(res, 'idempotencyKey is required for verification.', 422, undefined, 'MISSING_IDEMPOTENCY_KEY');
    }

    const useFirestore = isFirestoreReservationActive();
    if (useFirestore) {
      const firestore = await requireAdminFirestore('customers/verify-reservation');
      const idempDocId = buildReservationIdempDocId(idemKey);
      const idempSnap = await firestore
        .collection(CUSTOMER_RESERVATION_IDEMP_COLLECTION)
        .doc(idempDocId)
        .get();

      if (idempSnap.exists) {
        const doc = idempSnap.data() as {
          customerId?: string;
          referenceNo?: string;
          actorUserId?: string;
          status?: 'RESERVED' | 'COMMITTED';
          committedCustomerId?: string | null;
        };
        if (
          doc.actorUserId &&
          doc.actorUserId !== actor.userId &&
          actor.role !== 'ADMIN' &&
          actor.role !== 'MANAGER' &&
          !securityStore.isMasterAdminUser(actor)
        ) {
          logReservationEvent('VERIFY_FORBIDDEN_ACTOR', {
            correlationId,
            actorUserId: actor.userId,
            idempotencyKey: idemKey,
            outcome: 'FORBIDDEN_403',
            errorCode: 'RESERVATION_ACTOR_MISMATCH',
            durationMs: Date.now() - startedAt,
          });
          return fail(
            res,
            'Forbidden: Reservation belongs to another operator.',
            403,
            undefined,
            'RESERVATION_ACTOR_MISMATCH'
          );
        }

        const customerId = String(doc.customerId || '').trim();
        const referenceNo =
          String(doc.referenceNo || '').trim() || `MCR-${customerId.replace(/^MCC-/, '')}`;
        const [custSnap, resSnap] = await Promise.all([
          firestore.collection('erp_customers').doc(customerId).get(),
          firestore.collection(CUSTOMER_RESERVATIONS_COLLECTION).doc(customerId).get(),
        ]);
        const resData = resSnap.exists ? (resSnap.data() as { status?: string } | undefined) : undefined;
        const ramCustomer = erp.customers.find((c) => c.customerId === customerId);
        const committedRaw = custSnap.exists ? (custSnap.data() as Record<string, unknown>) : undefined;
        const isCommitted =
          Boolean(ramCustomer) ||
          custSnap.exists ||
          doc.status === 'COMMITTED' ||
          resData?.status === 'COMMITTED' ||
          Boolean(doc.committedCustomerId);

        let sanitizedCustomer: Record<string, unknown> | null = null;
        if (ramCustomer) {
          const s = erp.sanitizePublicCustomer(ramCustomer);
          sanitizedCustomer = {
            ...s,
            name: s.fullName,
            pan: s.panNumber ?? '',
            aadhaar: s.aadhaarMasked ?? '',
          };
        } else if (committedRaw) {
          const { aadhaarEncrypted: _omitEnc, ...safeFields } = committedRaw;
          sanitizedCustomer = {
            ...safeFields,
            customerId,
            referenceNo: String(committedRaw.referenceNo || referenceNo),
            fullName: String(committedRaw.fullName || committedRaw.name || ''),
            name: String(committedRaw.fullName || committedRaw.name || ''),
            aadhaarMasked:
              committedRaw.aadhaarMasked ||
              (committedRaw.aadhaarLast4 ? `XXXX-XXXX-${String(committedRaw.aadhaarLast4)}` : undefined),
          };
        }

        const finalStatus: 'RESERVED' | 'COMMITTED' = isCommitted ? 'COMMITTED' : 'RESERVED';
        if (finalStatus === 'RESERVED') {
          reservedCustomerIds.add(customerId);
        } else {
          reservedCustomerIds.delete(customerId);
        }

        logReservationEvent('VERIFY_RECOVERED', {
          correlationId,
          actorUserId: actor.userId,
          idempotencyKey: idemKey,
          customerId,
          status: finalStatus,
          outcome: 'RECOVERED_200',
          durationMs: Date.now() - startedAt,
        });
        return ok(
          res,
          {
            found: true,
            recovered: true,
            status: finalStatus,
            customerId,
            referenceNo,
            ...(sanitizedCustomer ? { committedCustomer: sanitizedCustomer } : {}),
            correlationId,
          },
          `Recovered existing reservation ${customerId} (${finalStatus}).`
        );
      }

      logReservationEvent('VERIFY_NOT_FOUND', {
        correlationId,
        actorUserId: actor.userId,
        idempotencyKey: idemKey,
        outcome: 'NOT_FOUND_404',
        errorCode: 'RESERVATION_NOT_FOUND',
        durationMs: Date.now() - startedAt,
      });
      return fail(res, 'No active reservation found for given idempotencyKey.', 404, undefined, 'RESERVATION_NOT_FOUND');
    }

    const existing = customerReservationIdempotencyMap.get(idemKey);
    if (existing) {
      if (
        existing.actorUserId &&
        existing.actorUserId !== actor.userId &&
        actor.role !== 'ADMIN' &&
        actor.role !== 'MANAGER' &&
        !securityStore.isMasterAdminUser(actor)
      ) {
        return fail(
          res,
          'Forbidden: Reservation belongs to another operator.',
          403,
          undefined,
          'RESERVATION_ACTOR_MISMATCH'
        );
      }
      const ramCustomer = erp.customers.find((c) => c.customerId === existing.customerId);
      const finalStatus: 'RESERVED' | 'COMMITTED' =
        existing.status === 'COMMITTED' || Boolean(ramCustomer) ? 'COMMITTED' : 'RESERVED';
      const sanitizedCustomer = ramCustomer
        ? (() => {
            const s = erp.sanitizePublicCustomer(ramCustomer);
            return { ...s, name: s.fullName, pan: s.panNumber ?? '', aadhaar: s.aadhaarMasked ?? '' };
          })()
        : undefined;
      return ok(
        res,
        {
          found: true,
          recovered: true,
          status: finalStatus,
          customerId: existing.customerId,
          referenceNo: existing.referenceNo,
          ...(sanitizedCustomer ? { committedCustomer: sanitizedCustomer } : {}),
          correlationId,
        },
        `Recovered existing reservation ${existing.customerId} (${finalStatus}).`
      );
    }

    return fail(res, 'No active reservation found for given idempotencyKey.', 404, undefined, 'RESERVATION_NOT_FOUND');
  }));

  app.post('/api/erp/customers', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const startedAt = Date.now();
    const correlationId = extractReservationCorrelationId(req);
    const actor = checkPerm(req, res, 'customers', 'ADD');
    if (!actor) return;

    const b = req.body ?? {};
    const errors: Record<string, string[]> = {};
    const fullName = sanitizeText(String(b.fullName ?? ''));
    const rawMobile = String(b.mobile ?? '').trim();
    const mobileCheck = validateCustomerMobileValue(rawMobile);
    const mobile = mobileCheck.valid ? mobileCheck.normalized : sanitizeText(rawMobile);
    const village = sanitizeText(String(b.village ?? ''));
    if (fullName.length < 2) errors.fullName = ['Customer full name is required.'];
    if (!mobileCheck.valid) errors.mobile = [mobileCheck.message || 'Valid 10-digit mobile number is required.'];
    if (village.length < 2) errors.village = ['Village / Locality is required.'];

    const rawWhatsapp = b.whatsapp !== undefined && b.whatsapp !== null ? String(b.whatsapp).trim() : '';
    if (rawWhatsapp) {
      const waCheck = validateCustomerMobileValue(rawWhatsapp);
      if (!waCheck.valid) {
        errors.whatsapp = ['WhatsApp number must be exactly 10 digits.'];
      }
    }

    let aadhaarEncrypted: string | undefined;
    let aadhaarLast4: string | undefined;
    const rawAadhaar = b.aadhaarNumber ? String(b.aadhaarNumber).replace(/[\s-]/g, '') : '';
    if (rawAadhaar) {
      if (!/^\d{12}$/.test(rawAadhaar)) {
        errors.aadhaarNumber = ['Aadhaar must be exactly 12 digits.'];
      } else {
        aadhaarEncrypted = encryptSensitiveField(rawAadhaar);
        aadhaarLast4 = rawAadhaar.slice(-4);
      }
    }

    const rawPin = b.pinCode !== undefined && b.pinCode !== null ? String(b.pinCode).trim() : '';
    if (rawPin && !/^\d{6}$/.test(rawPin)) {
      errors.pinCode = ['PIN Code must be exactly 6 digits.'];
    }

    const rawPan = (b.panNumber ?? b.pan) ? sanitizeText(String(b.panNumber ?? b.pan).toUpperCase()) : '';
    if (rawPan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(rawPan)) {
      errors.panNumber = ['PAN must follow standard format AAAAA9999A (e.g., ABCDE1234F).'];
    }

    const requestedReservedId =
      typeof b.reservedCustomerId === 'string' ? b.reservedCustomerId.trim() : '';
    const reservationIdemKey =
      typeof b.reservationIdempotencyKey === 'string' ? b.reservationIdempotencyKey.trim() : '';
    const rawPhotoUrlInput = String(b.photoDownloadURL ?? b.photoUrl ?? '').trim();
    const rawPhotoStoragePathInput = String(b.photoStoragePath ?? '').trim();
    const rawPhotoStoragePath = rawPhotoStoragePathInput ? sanitizeText(rawPhotoStoragePathInput).slice(0, 300) : '';
    if (rawPhotoStoragePathInput && !isSafeRelativeStoragePath(rawPhotoStoragePathInput, new Set(['customers']))) {
      errors.photoStoragePath = ['Photograph storage path must be a valid path inside customers/ without traversal sequences.'];
    } else if (rawPhotoStoragePathInput) {
      const pathOwner = rawPhotoStoragePathInput.split('/')[1] || '';
      if (
        pathOwner !== 'temp' &&
        ((requestedReservedId && pathOwner !== requestedReservedId) ||
          (!requestedReservedId && erp.customers.some((c) => c.customerId === pathOwner)))
      ) {
        return fail(res, 'Forbidden: photoStoragePath belongs to another customer record.', 403);
      }
    }
    if (rawPhotoUrlInput && !isSafeRemoteHttpsUrl(rawPhotoUrlInput)) {
      errors.photoDownloadURL = [
        'Photograph URL must be an authenticated backend storage path (/api/erp/storage/files/...) or valid HTTPS URL. Inline Base64 is not allowed for new registrations.',
      ];
    } else if (rawPhotoUrlInput) {
      const privPath = extractStoragePathFromPrivateUrl(rawPhotoUrlInput);
      if (privPath) {
        const privOwner = privPath.split('/')[1] || '';
        if (
          privOwner !== 'temp' &&
          ((requestedReservedId && privOwner !== requestedReservedId) ||
            (!requestedReservedId && erp.customers.some((c) => c.customerId === privOwner)))
        ) {
          return fail(res, 'Forbidden: photoUrl cannot reference another customer folder.', 403);
        }
      }
    }
    const rawPhotoUrl =
      rawPhotoUrlInput ||
      (rawPhotoStoragePath && !errors.photoStoragePath ? buildPrivateStorageFileUrl(rawPhotoStoragePath) : '');

    const requestedAreaType = normalizeBlockAreaType(b.areaType);
    const requestedBlockId = String(b.blockMunicipalityId ?? '').trim();
    const requestedBlockName = sanitizeBlockMunicipalityName(
      b.blockMunicipality ?? b.blockOrMunicipality ?? ''
    );
    let resolvedBlockId: string | undefined;
    let resolvedBlockName: string | undefined;
    let resolvedAreaType: 'Rural' | 'Urban' | undefined = requestedAreaType || undefined;
    if (requestedBlockId || requestedBlockName) {
      const matchedBlock = resolveBlockMunicipalityRecord(p3.blockMunicipalityMaster, {
        blockMunicipalityId: requestedBlockId,
        blockMunicipality: requestedBlockName,
        areaType: requestedAreaType,
      });
      if (matchedBlock) {
        if (matchedBlock.status !== 'Active') {
          errors.blockMunicipality = [
            `"${matchedBlock.name}" is inactive. Please choose an active Block / Municipality.`,
          ];
        } else if (requestedAreaType && matchedBlock.areaType !== requestedAreaType) {
          errors.blockMunicipality = [
            `"${matchedBlock.name}" belongs to ${matchedBlock.areaType}, not ${requestedAreaType}.`,
          ];
        } else {
          resolvedBlockId = matchedBlock.id;
          resolvedBlockName = matchedBlock.name;
          resolvedAreaType = matchedBlock.areaType;
        }
      } else if (requestedBlockId) {
        errors.blockMunicipality = ['Selected Block / Municipality record does not exist.'];
      } else if (requestedBlockName) {
        resolvedBlockName = requestedBlockName;
      }
    }
    const requestedWardId = String(b.wardId ?? '').trim();
    const requestedWardNo = String(b.wardNo ?? '').trim();
    let resolvedWardId: string | undefined;
    let resolvedWardNo: string | undefined;
    if (resolvedBlockId && (requestedWardId || requestedWardNo)) {
      const matchedWard = p3.wardMaster.find(
        (w) => w.municipalityId === resolvedBlockId && (w.wardId === requestedWardId || String(w.wardNo).trim() === requestedWardNo)
      );
      if (matchedWard) {
        if (matchedWard.status !== 'Active') {
          errors.ward = [`Selected Ward ${matchedWard.wardNo} is inactive.`];
        } else {
          resolvedWardId = matchedWard.wardId;
          resolvedWardNo = formatWardLabel(matchedWard.wardNo, matchedWard.wardName);
        }
      } else if (requestedWardNo) {
        resolvedWardNo = requestedWardNo;
      }
    }
    const requestedWardId = String(b.wardId ?? '').trim();
    const requestedWardNo = String(b.wardNo ?? '').trim();
    let resolvedWardId: string | undefined;
    let resolvedWardNo: string | undefined;
    if (resolvedBlockId && (requestedWardId || requestedWardNo)) {
      const matchedWard = p3.wardMaster.find(
        (w) => w.municipalityId === resolvedBlockId && (w.wardId === requestedWardId || String(w.wardNo).trim() === requestedWardNo)
      );
      if (matchedWard) {
        if (matchedWard.status !== 'Active') {
          errors.ward = [`Selected Ward ${matchedWard.wardNo} is inactive.`];
        } else {
          resolvedWardId = matchedWard.wardId;
          resolvedWardNo = formatWardLabel(matchedWard.wardNo, matchedWard.wardName);
        }
      } else if (requestedWardNo) {
        resolvedWardNo = requestedWardNo;
      }
    }

    if (Object.keys(errors).length > 0) {
      return fail(res, 'Customer validation failed.', 422, errors, 'VALIDATION_FAILED');
    }

    const normMob = normalizePhone(mobile);
    const rawReferralCode = String(
      b.referredByCode ?? b.referralCodeUsed ?? b.referredBy ?? ''
    ).trim();

    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevCustomersLen = erp.customers.length;
    let allocatedReserved = false;
    let allocatedCustomerId = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:customers:create',
        actorUserId: actor.userId,
        lockKey: 'erp:customers:create',
        run: async () => {
          // Duplicate Mobile & Aadhaar Check inside serialized lock (prevents concurrent duplicate creation)
          const dupMob = erp.customers.find(
            (c) => !c.deletedAt && normalizePhone(c.mobile) === normMob
          );
          const dupAadhaar = aadhaarLast4
            ? erp.customers.find((c) => {
                if (c.deletedAt || !c.aadhaarEncrypted) return false;
                try {
                  return decryptSensitiveField(c.aadhaarEncrypted) === rawAadhaar;
                } catch {
                  return false;
                }
              })
            : undefined;

          if ((dupMob || dupAadhaar) && !b.overrideDuplicateReason) {
            throw new HttpValidationError(
              `Potential duplicate customer detected (${dupMob ? dupMob.customerId + ' matches mobile' : dupAadhaar!.customerId + ' matches Aadhaar'}). Provide authorized override reason to create anyway.`,
              409,
              'DUPLICATE_CUSTOMER_CONFLICT'
            );
          }

          if (
            (dupMob || dupAadhaar) &&
            b.overrideDuplicateReason &&
            !securityStore.hasPermission(actor, 'customers', 'EDIT') &&
            !securityStore.isMasterAdminUser(actor)
          ) {
            throw new HttpValidationError(
              'Forbidden: Missing customers.EDIT permission to authorize duplicate Customer override.',
              403,
              'FORBIDDEN_DUPLICATE_OVERRIDE'
            );
          }

          const referralCheck = validateAndBindReferralForNewCustomer({
            erp,
            referredByCode: rawReferralCode,
            mobile,
            email: sanitizeText(String(b.email ?? '')),
            aadhaarLast4,
            candidateCustomerId: requestedReservedId || undefined,
          });
          if (!referralCheck.valid) {
            throw new HttpValidationError(referralCheck.error || 'Invalid referral code.', 422, 'INVALID_REFERRAL_CODE');
          }

          const currentFy = p3.docSequence.getCurrentFinancialYear();
          const fyRe = new RegExp(`^MCC-${currentFy}-(\\d+)$`);
          let serverFloor = 0;
          for (const c of erp.customers) {
            const m = fyRe.exec(c.customerId || '');
            if (m) serverFloor = Math.max(serverFloor, Number(m[1]));
          }
          for (const rid of reservedCustomerIds) {
            const m = fyRe.exec(rid);
            if (m) serverFloor = Math.max(maxNum(serverFloor, Number(m[1])));
          }
          function maxNum(a: number, bNum: number): number {
            return Math.max(a, bNum);
          }
          if (serverFloor > 0) {
            p3.docSequence.seed('CUSTOMER', 'MCC', currentFy, serverFloor);
          }

          const useFirestore = isFirestoreReservationActive();
          let durableResIdempDocId = reservationIdemKey ? buildReservationIdempDocId(reservationIdemKey) : '';
          let customerId: string;
          if (requestedReservedId) {
            const seqMatch = /^MCC-(\d{4}-\d{2})-(\d{6})$/.exec(requestedReservedId);
            if (!seqMatch) {
              throw new HttpValidationError('Invalid reservedCustomerId format.', 422, 'INVALID_RESERVED_ID');
            }
            if (erp.customers.some((c) => c.customerId === requestedReservedId)) {
              throw new HttpValidationError(`Customer ID ${requestedReservedId} is already assigned.`, 409, 'RESERVED_ID_ALREADY_ASSIGNED');
            }

            let isReserved = reservedCustomerIds.has(requestedReservedId);
            if (useFirestore) {
              const firestore = await requireAdminFirestore('customers/create-verify-reservation');
              const [custSnap, resSnap] = await Promise.all([
                firestore.collection('erp_customers').doc(requestedReservedId).get(),
                firestore.collection(CUSTOMER_RESERVATIONS_COLLECTION).doc(requestedReservedId).get(),
              ]);
              if (custSnap.exists) {
                throw new HttpValidationError(
                  `Customer ID ${requestedReservedId} is already assigned.`,
                  409,
                  'RESERVED_ID_ALREADY_ASSIGNED'
                );
              }
              if (resSnap.exists) {
                const resDoc = resSnap.data() as {
                  status?: string;
                  actorUserId?: string;
                  idempotencyDocId?: string | null;
                };
                if (resDoc.status === 'COMMITTED') {
                  throw new HttpValidationError(
                    `Customer ID ${requestedReservedId} is already committed.`,
                    409,
                    'RESERVED_ID_ALREADY_ASSIGNED'
                  );
                }
                if (
                  resDoc.actorUserId &&
                  resDoc.actorUserId !== actor.userId &&
                  actor.role !== 'ADMIN' &&
                  actor.role !== 'MANAGER' &&
                  !securityStore.isMasterAdminUser(actor)
                ) {
                  throw new HttpValidationError(
                    'Forbidden: Reserved Customer ID belongs to another operator.',
                    403,
                    'RESERVATION_ACTOR_MISMATCH'
                  );
                }
                isReserved = true;
                if (resDoc.idempotencyDocId) {
                  durableResIdempDocId = String(resDoc.idempotencyDocId);
                }
              }
            }

            if (!isReserved && actor.role !== 'ADMIN' && !securityStore.isMasterAdminUser(actor)) {
              throw new HttpValidationError(
                'Forbidden: Customer ID must be reserved through /api/erp/customers/reserve-id first.',
                403,
                'RESERVATION_REQUIRED'
              );
            }
            if (isReserved) {
              reservedCustomerIds.delete(requestedReservedId);
              allocatedReserved = true;
            }
            customerId = requestedReservedId;
            p3.docSequence.seed('CUSTOMER', 'MCC', seqMatch[1], Number(seqMatch[2]));
          } else {
            customerId = await p3.docSequence.allocateNext('CUSTOMER', 'MCC');
          }
          allocatedCustomerId = customerId;

          const referenceNo = sanitizeText(
            String(b.referenceNo || `MCR-${customerId.replace(/^MCC-/, '')}`)
          ).slice(0, 64);

          const now = new Date().toISOString();
          const presentAddress = sanitizeText(String(b.presentAddress ?? `${village}, ${b.district || 'Murshidabad'}`));
          const sameAsPresent = b.sameAsPresent !== false;
          const permanentAddress = sameAsPresent
            ? presentAddress
            : sanitizeText(String(b.permanentAddress ?? presentAddress));

          const hasExplicitConsents = Array.isArray(b.consents);
          const requestedConsents = hasExplicitConsents ? b.consents : [];
          const consents = DEFAULT_CONSENT_DEFINITIONS.map((def) => {
            const matched = requestedConsents.find((rc: { category?: string }) => rc?.category === def.category);
            const granted = hasExplicitConsents ? Boolean(matched?.granted) : true;
            return {
              category: def.category,
              label: def.label,
              granted,
              recordedAt: granted ? now : null,
              recordedBy: actor.userId,
              verificationMethod: (granted ? matched?.verificationMethod || 'Digital Signature' : 'Not Set') as
                | 'Digital Signature'
                | 'Printed Signed Form'
                | 'OTP Confirmed'
                | 'Not Set',
            };
          });

          const allowedSegments = ['Regular', 'General', 'VIP', 'Individual', 'Corporate', 'Government'];
          const resolvedSegment = (
            allowedSegments.includes(String(b.segment)) ? String(b.segment) : 'Regular'
          ) as ErpCustomer['segment'];

          const normalizedWa = rawWhatsapp ? validateCustomerMobileValue(rawWhatsapp).normalized : mobile;

          const newCustomer: ErpCustomer = {
            id: erp.nextNumericId('customer'),
            customerId,
            referenceNo,
            fullName,
            fatherOrHusbandName: sanitizeText(String(b.fatherOrHusbandName ?? '')),
            dob: sanitizeText(String(b.dob ?? '')),
            gender: (['Male', 'Female', 'Other'].includes(String(b.gender)) ? b.gender : 'Male') as ErpCustomer['gender'],
            mobile,
            whatsapp: normalizedWa || mobile,
            email: sanitizeText(String(b.email ?? '')),
            aadhaarEncrypted,
            aadhaarLast4,
            panNumber: rawPan || undefined,
            voterId: b.voterId ? sanitizeText(String(b.voterId).toUpperCase()) : undefined,
            village,
            postOffice: sanitizeText(String(b.postOffice ?? '')),
            policeStation: sanitizeText(String(b.policeStation ?? '')),
            ...(resolvedAreaType ? { areaType: resolvedAreaType } : {}),
            ...(resolvedBlockId ? { blockMunicipalityId: resolvedBlockId } : {}),
            ...(resolvedBlockName ? { blockMunicipality: resolvedBlockName } : {}),
            ...(resolvedWardId ? { wardId: resolvedWardId } : {}),
            ...(resolvedWardNo ? { wardNo: resolvedWardNo } : {}),
            ...(resolvedWardId ? { wardId: resolvedWardId } : {}),
            ...(resolvedWardNo ? { wardNo: resolvedWardNo } : {}),
            district: sanitizeText(String(b.district ?? 'Murshidabad')),
            country: sanitizeText(String(b.country ?? 'India')) || 'India',
            pinCode: rawPin,
            presentAddress,
            permanentAddress,
            sameAsPresent,
            photoStoragePath: rawPhotoStoragePath || undefined,
            photoDownloadURL: rawPhotoUrl || undefined,
            photoUrl: rawPhotoUrl || undefined,
            photoNicVerified: Boolean(b.photoNicVerified ?? Boolean(rawPhotoUrl)),
            photoNicVerifiedAt:
              typeof b.photoNicVerifiedAt === 'string' && b.photoNicVerifiedAt.trim()
                ? sanitizeText(String(b.photoNicVerifiedAt)).slice(0, 64)
                : rawPhotoUrl || b.photoNicVerified
                ? now
                : null,
            photoNicVerifiedBy:
              typeof b.photoNicVerifiedBy === 'string' && b.photoNicVerifiedBy.trim()
                ? sanitizeText(String(b.photoNicVerifiedBy)).slice(0, 64)
                : rawPhotoUrl || b.photoNicVerified
                ? actor.userId
                : null,
            segment: resolvedSegment,
            crmTag: resolvedSegment === 'VIP' ? 'VIP' : 'New',
            status: 'Active',
            verificationStatus: consents.every((c) => c.category === 'PROMOTIONAL_CONSENT' || c.granted)
              ? 'Consent Verified'
              : 'Unverified',
            mobileOtpVerifiedAt: null,
            consents,
            consentHistory: [],
            contactHistory: [],
            notesAndFollowUps: [],
            statusHistory: [],
            referralCode: generateCustomerReferralCode(customerId),
            referredByCustomerId: referralCheck.referrer?.customerId ?? null,
            referralCodeUsed: referralCheck.referralCodeUsed ?? null,
            referredAt: referralCheck.referrer ? now : null,
            referralLocked: Boolean(referralCheck.referrer),
            isArchived: false,
            deletedAt: null,
            createdBy: actor.userId,
            createdAt: now,
            updatedAt: now,
          };

          erp.customers.unshift(newCustomer);
          await commitRecordRevision({
            req,
            collection: 'erp_customers',
            docId: newCustomer.customerId,
            record: newCustomer as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
            requireExpectedIfExisting: false,
          });

          // Mark durable reservation committed AFTER customer record is persisted
          for (const [k, entry] of customerReservationIdempotencyMap.entries()) {
            if (entry.customerId === newCustomer.customerId) {
              entry.status = 'COMMITTED';
              entry.committedCustomerId = newCustomer.customerId;
              customerReservationIdempotencyMap.set(k, entry);
            }
          }
          if (useFirestore) {
            try {
              const firestore = await requireAdminFirestore('customers/commit-reservation');
              const batch = firestore.batch();
              batch.set(
                firestore.collection(CUSTOMER_RESERVATIONS_COLLECTION).doc(newCustomer.customerId),
                {
                  customerId: newCustomer.customerId,
                  referenceNo: newCustomer.referenceNo,
                  status: 'COMMITTED',
                  committedCustomerId: newCustomer.customerId,
                  updatedAt: now,
                },
                { merge: true }
              );
              if (durableResIdempDocId) {
                batch.set(
                  firestore.collection(CUSTOMER_RESERVATION_IDEMP_COLLECTION).doc(durableResIdempDocId),
                  {
                    status: 'COMMITTED',
                    committedCustomerId: newCustomer.customerId,
                    updatedAt: now,
                  },
                  { merge: true }
                );
              }
              const seqParts = /^MCC-(\d{4}-\d{2})-(\d{6})$/.exec(newCustomer.customerId);
              if (seqParts) {
                const seqRef = firestore.collection('sequences').doc('docSequence');
                const seqSnap = await seqRef.get();
                const seqData = seqSnap.exists ? (seqSnap.data() as { counters?: Record<string, number> } | undefined) : undefined;
                const prevVal = Number(seqData?.counters?.[`CUSTOMER:${seqParts[1]}`] || 0);
                const newVal = Number(seqParts[2]);
                if (newVal > prevVal) {
                  batch.set(
                    seqRef,
                    {
                      counters: { ...(seqData?.counters ?? {}), [`CUSTOMER:${seqParts[1]}`]: newVal },
                      kind: 'docSequence',
                      updatedAt: now,
                    },
                    { merge: true }
                  );
                }
              }
              await batch.commit();
            } catch (resCommitErr) {
              logSafeFirestoreSyncError('customers/commit-reservation', resCommitErr);
            }
          }

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: b.overrideDuplicateReason ? 'CREATE_CUSTOMER_DUPLICATE_OVERRIDE' : 'CREATE_CUSTOMER',
            newValue: newCustomer.customerId,
            reason: b.overrideDuplicateReason ? sanitizeText(String(b.overrideDuplicateReason)) : 'Customer registered',
            ipAddress: getIp(req),
          });

          const sanitizedNew = erp.sanitizePublicCustomer(newCustomer);
          return {
            customerId: newCustomer.customerId,
            payload: {
              ...sanitizedNew,
              name: sanitizedNew.fullName,
              pan: sanitizedNew.panNumber ?? '',
              aadhaar: sanitizedNew.aadhaarMasked ?? '',
              totalBusiness: 0,
              isArchived: false,
            },
          };
        },
      });
      logReservationEvent(duplicate ? 'CREATE_CUSTOMER_REPLAY' : 'CREATE_CUSTOMER_COMMITTED', {
        correlationId,
        actorUserId: actor.userId,
        idempotencyKey: reservationIdemKey || undefined,
        customerId: result.customerId,
        status: 'COMMITTED',
        outcome: duplicate ? 'REPLAY_200' : 'CREATED_201',
        replayed: duplicate,
        durationMs: Date.now() - startedAt,
      });
      if (duplicate) {
        return ok(res, result.payload, `Customer ${result.customerId} already registered (idempotent replay).`, 200);
      }
      return ok(res, result.payload, `Customer ${result.customerId} registered.`, 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.customers.length > prevCustomersLen && allocatedCustomerId) {
          erp.customers = erp.customers.filter((c) => c.customerId !== allocatedCustomerId);
        }
        if (allocatedReserved && requestedReservedId) {
          reservedCustomerIds.add(requestedReservedId);
        }
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  app.put('/api/erp/customers/:customerId', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'EDIT');
    if (!actor) return;

    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    const b = req.body ?? {};
    // Enforce permanent referral immutability once registered/locked
    const attemptedRefOwner =
      b.referredByCustomerId !== undefined
        ? String(b.referredByCustomerId ?? '').trim()
        : undefined;
    const attemptedRefCode =
      b.referredByCode !== undefined
        ? String(b.referredByCode ?? '').trim()
        : b.referralCodeUsed !== undefined
          ? String(b.referralCodeUsed ?? '').trim()
          : undefined;
    if (
      (attemptedRefOwner !== undefined &&
        attemptedRefOwner !== String(customer.referredByCustomerId ?? '')) ||
      (attemptedRefCode !== undefined &&
        attemptedRefCode !== String(customer.referralCodeUsed ?? '')) ||
      b.referralLocked === false
    ) {
      return fail(
        res,
        'Forbidden: Customer referral attribution is permanently locked after registration and cannot be manually altered.',
        403
      );
    }

    const errors: Record<string, string[]> = {};
    if (typeof b.pinCode === 'string' && b.pinCode.trim() && !/^\d{6}$/.test(b.pinCode.trim())) {
      errors.pinCode = ['PIN Code must be exactly 6 digits.'];
    }
    if (typeof b.mobile === 'string' && b.mobile.trim() && !/^\d{10}$/.test(b.mobile.trim())) {
      errors.mobile = ['Mobile number must be exactly 10 digits.'];
    }
    if (typeof b.whatsapp === 'string' && b.whatsapp.trim() && !/^\d{10}$/.test(b.whatsapp.trim())) {
      errors.whatsapp = ['WhatsApp number must be exactly 10 digits.'];
    }
    if (typeof b.panNumber === 'string' || typeof b.pan === 'string') {
      const nextPan = sanitizeText(String(b.panNumber ?? b.pan ?? '').toUpperCase());
      if (nextPan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(nextPan)) {
        errors.panNumber = ['PAN must follow standard format AAAAA9999A.'];
      }
    }
    const rawNextPhotoUrl =
      typeof b.photoDownloadURL === 'string'
        ? b.photoDownloadURL.trim()
        : typeof b.photoUrl === 'string'
        ? b.photoUrl.trim()
        : undefined;
    const pointerCustomerId = rawNextPhotoUrl
      ? extractCustomerIdFromPhotoEndpointUrl(rawNextPhotoUrl)
      : null;
    if (pointerCustomerId && pointerCustomerId !== customer.customerId) {
      return fail(res, 'Forbidden: photoUrl cannot reference another customer.', 403);
    }
    // Preserve full stored Base64/storage URL if client echoed back a compact lazy /photo pointer
    const nextPhotoUrl = pointerCustomerId ? undefined : rawNextPhotoUrl;
    const isPreservedLegacyBase64 =
      Boolean(nextPhotoUrl) &&
      isValidLegacyBase64ImageDataUrl(nextPhotoUrl) &&
      (nextPhotoUrl === customer.photoDownloadURL || nextPhotoUrl === customer.photoUrl);
    if (nextPhotoUrl) {
      const privatePath = extractStoragePathFromPrivateUrl(nextPhotoUrl);
      if (privatePath) {
        const privOwner = privatePath.split('/')[1] || '';
        if (privOwner !== 'temp' && privOwner !== customer.customerId) {
          return fail(res, 'Forbidden: photoUrl cannot reference another customer folder.', 403);
        }
      } else if (!isSafeRemoteHttpsUrl(nextPhotoUrl) && !isPreservedLegacyBase64) {
        errors.photoDownloadURL = [
          'Photograph URL must be an authenticated backend storage path (/api/erp/storage/files/...) or valid HTTPS URL.',
        ];
      }
    }
    const hasBlockEditInput =
      b.areaType !== undefined ||
      b.blockMunicipalityId !== undefined ||
      b.blockMunicipality !== undefined ||
      b.blockOrMunicipality !== undefined;
    let nextAreaType = customer.areaType;
    let nextBlockId = customer.blockMunicipalityId;
    let nextBlockName = customer.blockMunicipality;
    if (hasBlockEditInput) {
      const requestedArea =
        b.areaType !== undefined ? normalizeBlockAreaType(b.areaType) : customer.areaType || '';
      const requestedId =
        b.blockMunicipalityId !== undefined
          ? String(b.blockMunicipalityId ?? '').trim()
          : '';
      const requestedName = sanitizeBlockMunicipalityName(
        b.blockMunicipality ?? b.blockOrMunicipality ?? ''
      );
      if (
        (b.blockMunicipalityId === '' || b.blockMunicipalityId === null) &&
        !requestedName
      ) {
        nextBlockId = undefined;
        nextBlockName = undefined;
        nextAreaType = requestedArea || undefined;
      } else if (requestedId || requestedName) {
        const matchedBlock = resolveBlockMunicipalityRecord(p3.blockMunicipalityMaster, {
          blockMunicipalityId: requestedId,
          blockMunicipality: requestedName,
          areaType: requestedArea,
        });
        if (matchedBlock) {
          const isKeepingExistingBinding =
            Boolean(customer.blockMunicipalityId && matchedBlock.id === customer.blockMunicipalityId) ||
            (!customer.blockMunicipalityId &&
              Boolean(customer.blockMunicipality) &&
              matchedBlock.name.toLowerCase() === customer.blockMunicipality!.trim().toLowerCase());
          if (matchedBlock.status !== 'Active' && !isKeepingExistingBinding) {
            errors.blockMunicipality = [
              `"${matchedBlock.name}" is inactive. Please choose an active Block / Municipality.`,
            ];
          } else if (requestedArea && matchedBlock.areaType !== requestedArea) {
            errors.blockMunicipality = [
              `"${matchedBlock.name}" belongs to ${matchedBlock.areaType}, not ${requestedArea}.`,
            ];
          } else {
            nextBlockId = matchedBlock.id;
            nextBlockName = matchedBlock.name;
            nextAreaType = matchedBlock.areaType;
          }
        } else if (requestedId && !requestedId.startsWith('__legacy__:')) {
          errors.blockMunicipality = ['Selected Block / Municipality record does not exist.'];
        } else {
          nextBlockId = undefined;
          nextBlockName = requestedName || undefined;
          nextAreaType = requestedArea || undefined;
        }
      } else if (b.areaType !== undefined) {
        nextAreaType = requestedArea || undefined;
      }
    }

    const hasWardEditInput = b.wardId !== undefined || b.wardNo !== undefined;
    let nextWardId = customer.wardId;
    let nextWardNo = customer.wardNo;
    if (hasBlockEditInput || hasWardEditInput) {
      const targetMId = nextBlockId;
      const reqWardId = String(b.wardId ?? '').trim();
      const reqWardNo = String(b.wardNo ?? '').trim();
      if (!targetMId || (!reqWardId && !reqWardNo)) {
        nextWardId = undefined;
        nextWardNo = undefined;
      } else {
        const matchedWard = p3.wardMaster.find(
          (w) => w.municipalityId === targetMId && (w.wardId === reqWardId || String(w.wardNo).trim() === reqWardNo)
        );
        if (matchedWard) {
          const isKeepingExisting = customer.wardId === matchedWard.wardId || String(customer.wardNo ?? '').trim() === String(matchedWard.wardNo).trim();
          if (matchedWard.status !== 'Active' && !isKeepingExisting) {
            errors.ward = [`Selected Ward ${matchedWard.wardNo} is inactive.`];
          } else {
            nextWardId = matchedWard.wardId;
            nextWardNo = formatWardLabel(matchedWard.wardNo, matchedWard.wardName);
          }
        } else if (reqWardNo) {
          nextWardNo = reqWardNo;
          nextWardId = undefined;
        } else {
          nextWardId = undefined;
          nextWardNo = undefined;
        }
      }
    }
    const hasWardEditInput = b.wardId !== undefined || b.wardNo !== undefined;
    let nextWardId = customer.wardId;
    let nextWardNo = customer.wardNo;
    if (hasBlockEditInput || hasWardEditInput) {
      const targetMId = nextBlockId;
      const reqWardId = String(b.wardId ?? '').trim();
      const reqWardNo = String(b.wardNo ?? '').trim();
      if (!targetMId || (!reqWardId && !reqWardNo)) {
        nextWardId = undefined;
        nextWardNo = undefined;
      } else {
        const matchedWard = p3.wardMaster.find(
          (w) => w.municipalityId === targetMId && (w.wardId === reqWardId || String(w.wardNo).trim() === reqWardNo)
        );
        if (matchedWard) {
          const isKeepingExisting = customer.wardId === matchedWard.wardId || String(customer.wardNo ?? '').trim() === String(matchedWard.wardNo).trim();
          if (matchedWard.status !== 'Active' && !isKeepingExisting) {
            errors.ward = [`Selected Ward ${matchedWard.wardNo} is inactive.`];
          } else {
            nextWardId = matchedWard.wardId;
            nextWardNo = formatWardLabel(matchedWard.wardNo, matchedWard.wardName);
          }
        } else if (reqWardNo) {
          nextWardNo = reqWardNo;
          nextWardId = undefined;
        } else {
          nextWardId = undefined;
          nextWardNo = undefined;
        }
      }
    }
    if (Object.keys(errors).length > 0) {
      return fail(res, 'Customer validation failed.', 422, errors);
    }

    return withOperationLock(`erp:customers:update:${customer.customerId}`, async () => {
      const prevCustomerSnap = fastCloneSnapshotValue(customer);

      if (typeof b.mobile === 'string' && b.mobile.trim()) {
        const nextMob = sanitizeText(b.mobile.trim());
        if (nextMob !== customer.mobile) {
          customer.contactHistory.unshift({
            id: customer.contactHistory.length + 1,
            field: 'mobile',
            oldValue: customer.mobile,
            newValue: nextMob,
            verifiedByOtp: false,
            adminOverrideReason: 'Updated via Edit Profile form by ' + actor.role,
            changedBy: actor.userId,
            changedAt: new Date().toISOString(),
          });
          customer.mobile = nextMob;
        }
      }
      if (typeof b.whatsapp === 'string') {
        const nextWa = sanitizeText(b.whatsapp.trim());
        if (nextWa && nextWa !== customer.whatsapp) {
          customer.contactHistory.unshift({
            id: customer.contactHistory.length + 1,
            field: 'whatsapp',
            oldValue: customer.whatsapp,
            newValue: nextWa,
            verifiedByOtp: false,
            adminOverrideReason: 'Updated via Edit Profile form by ' + actor.role,
            changedBy: actor.userId,
            changedAt: new Date().toISOString(),
          });
          customer.whatsapp = nextWa;
        }
      }

      if (typeof b.fullName === 'string' && b.fullName.trim().length >= 2) {
        customer.fullName = sanitizeText(b.fullName);
      }
      if (typeof b.fatherOrHusbandName === 'string') {
        customer.fatherOrHusbandName = sanitizeText(b.fatherOrHusbandName);
      }
      if (typeof b.dob === 'string') customer.dob = sanitizeText(b.dob);
      if (['Male', 'Female', 'Other'].includes(String(b.gender))) customer.gender = b.gender;
      if (typeof b.email === 'string') customer.email = sanitizeText(b.email);
      if (typeof b.village === 'string' && b.village.trim()) customer.village = sanitizeText(b.village);
      if (typeof b.postOffice === 'string') customer.postOffice = sanitizeText(b.postOffice);
      if (typeof b.policeStation === 'string') customer.policeStation = sanitizeText(b.policeStation);
      if (hasBlockEditInput || hasWardEditInput) {
        customer.areaType = nextAreaType;
        customer.blockMunicipalityId = nextBlockId;
        customer.blockMunicipality = nextBlockName;
        customer.wardId = nextWardId;
        customer.wardNo = nextWardNo;
      }
      if (typeof b.district === 'string') customer.district = sanitizeText(b.district);
      if (typeof b.country === 'string') customer.country = sanitizeText(b.country) || 'India';
      if (typeof b.pinCode === 'string') customer.pinCode = sanitizeText(b.pinCode.trim());
      if (typeof b.presentAddress === 'string') customer.presentAddress = sanitizeText(b.presentAddress);
      if (typeof b.sameAsPresent === 'boolean') customer.sameAsPresent = b.sameAsPresent;
      if (typeof b.permanentAddress === 'string') {
        customer.permanentAddress = customer.sameAsPresent
          ? customer.presentAddress
          : sanitizeText(b.permanentAddress);
      }
      if (typeof b.panNumber === 'string' || typeof b.pan === 'string') {
        const nextPan = sanitizeText(String(b.panNumber ?? b.pan ?? '').toUpperCase());
        customer.panNumber = nextPan || undefined;
      }
      if (typeof b.photoStoragePath === 'string') {
        const rawNextPath = b.photoStoragePath.trim();
        if (rawNextPath) {
          if (!isSafeRelativeStoragePath(rawNextPath, new Set(['customers']))) {
            return fail(res, 'Invalid photoStoragePath: must be a safe path inside customers/ without traversal.', 422);
          }
          const pathOwnerSeg = rawNextPath.split('/')[1] || '';
          if (pathOwnerSeg !== 'temp' && pathOwnerSeg !== customer.customerId) {
            return fail(res, 'Forbidden: photoStoragePath cannot reference another customer folder.', 403);
          }
          customer.photoStoragePath = sanitizeText(rawNextPath).slice(0, 300);
          if (!nextPhotoUrl) {
            const derived = buildPrivateStorageFileUrl(customer.photoStoragePath);
            customer.photoDownloadURL = derived;
            customer.photoUrl = derived;
            customer.photoNicVerified = true;
            customer.photoNicVerifiedAt = customer.photoNicVerifiedAt || new Date().toISOString();
            customer.photoNicVerifiedBy = customer.photoNicVerifiedBy || actor.userId;
          }
        } else if (b.clearPhoto === true) {
          customer.photoStoragePath = undefined;
        }
      }
      if (nextPhotoUrl !== undefined) {
        if (nextPhotoUrl) {
          customer.photoDownloadURL = nextPhotoUrl;
          customer.photoUrl = nextPhotoUrl;
          customer.photoNicVerified = true;
          customer.photoNicVerifiedAt =
            typeof b.photoNicVerifiedAt === 'string' && b.photoNicVerifiedAt.trim()
              ? sanitizeText(String(b.photoNicVerifiedAt)).slice(0, 64)
              : new Date().toISOString();
          customer.photoNicVerifiedBy =
            typeof b.photoNicVerifiedBy === 'string' && b.photoNicVerifiedBy.trim()
              ? sanitizeText(String(b.photoNicVerifiedBy)).slice(0, 64)
              : actor.userId;
        } else if (b.clearPhoto === true) {
          customer.photoDownloadURL = undefined;
          customer.photoUrl = undefined;
        }
      }
      if (b.photoNicVerified === true) {
        customer.photoNicVerified = true;
        customer.photoNicVerifiedAt =
          customer.photoNicVerifiedAt ||
          (typeof b.photoNicVerifiedAt === 'string' && b.photoNicVerifiedAt.trim()
            ? sanitizeText(String(b.photoNicVerifiedAt)).slice(0, 64)
            : new Date().toISOString());
        customer.photoNicVerifiedBy = customer.photoNicVerifiedBy || actor.userId;
      } else if (b.photoNicVerified === false && b.clearPhoto === true && !customer.photoDownloadURL && !customer.photoUrl) {
        customer.photoNicVerified = false;
        customer.photoNicVerifiedAt = null;
        customer.photoNicVerifiedBy = null;
      }
      if (['Regular', 'General', 'VIP', 'Individual', 'Corporate', 'Government'].includes(String(b.segment))) {
        customer.segment = b.segment;
        if (b.segment === 'VIP') customer.crmTag = 'VIP';
      }
      if (typeof b.crmTag === 'string') customer.crmTag = b.crmTag;

      if (['Active', 'Inactive', 'Blocked'].includes(String(b.status)) && b.status !== customer.status) {
        customer.statusHistory.unshift({
          previousStatus: customer.status,
          newStatus: b.status,
          changedBy: actor.userId,
          reason: sanitizeText(String(b.statusReason ?? 'Status updated by operator')),
          changedAt: new Date().toISOString(),
        });
        customer.status = b.status;
      }

      customer.updatedAt = new Date().toISOString();
      try {
        await commitRecordRevision({
          req,
          collection: 'erp_customers',
          docId: customer.customerId,
          record: customer as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
        });
      } catch (err) {
        if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
          Object.assign(customer, prevCustomerSnap);
        }
        throw err;
      }
      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'UPDATE_CUSTOMER',
        newValue: customer.customerId,
        ipAddress: getIp(req),
      });

      return ok(res, erp.sanitizePublicCustomer(customer), 'Customer profile updated.');
    });
  }));

  // Mobile / WhatsApp OTP Verification & Change
  app.post('/api/erp/customers/:customerId/verify-mobile', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'EDIT');
    if (!actor) return;

    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    const { newMobile, newWhatsapp, verificationToken, adminOverrideReason } = req.body ?? {};

    let verifiedByOtp = false;
    let consumedVerificationToken = '';
    let prevOtpChallengeSnap: typeof securityStore.otpChallenges extends Map<string, infer V> ? V | undefined : never;
    if (verificationToken) {
      const tokenId = String(verificationToken).trim();
      const cloudOtp = await inspectOtpChallengeInFirebase(tokenId).catch(() => null);
      if (cloudOtp?.checked && cloudOtp.consumed) {
        securityStore.otpChallenges.delete(tokenId);
        return fail(res, 'Mobile verification OTP token has already been used.', 422);
      }
      let challenge = securityStore.otpChallenges.get(tokenId);
      if (cloudOtp?.checked && cloudOtp.challenge) {
        challenge = { ...cloudOtp.challenge };
        securityStore.otpChallenges.set(tokenId, challenge);
      }
      if (
        !challenge ||
        !challenge.verified ||
        challenge.purpose !== 'MOBILE_VERIFICATION' ||
        challenge.expiresAt <= Date.now()
      ) {
        return fail(res, 'Mobile verification OTP token is invalid or not verified.', 422);
      }

      const verifiedTargetNorm = normalizePhone(challenge.target);
      if (!verifiedTargetNorm) {
        return fail(res, 'Mobile verification OTP target is invalid.', 422);
      }
      const hasNewMobile = typeof newMobile === 'string' && newMobile.trim().length > 0;
      const hasNewWhatsapp = typeof newWhatsapp === 'string' && newWhatsapp.trim().length > 0;
      const newMobileNorm = hasNewMobile ? normalizePhone(newMobile) : '';
      const newWhatsappNorm = hasNewWhatsapp ? normalizePhone(newWhatsapp) : '';
      const existingMobileNorm = normalizePhone(customer.mobile);
      const existingWhatsappNorm = normalizePhone(customer.whatsapp);
      const mobileChanging = hasNewMobile && newMobileNorm !== existingMobileNorm;
      const whatsappChanging = hasNewWhatsapp && newWhatsappNorm !== existingWhatsappNorm;

      if (mobileChanging && newMobileNorm !== verifiedTargetNorm) {
        return fail(
          res,
          'Mobile verification OTP token does not match the submitted new mobile number.',
          422
        );
      }
      if (whatsappChanging && newWhatsappNorm !== verifiedTargetNorm) {
        return fail(
          res,
          'Mobile verification OTP token does not match the submitted new WhatsApp number.',
          422
        );
      }
      if (!mobileChanging && !whatsappChanging) {
        if (hasNewMobile && newMobileNorm !== verifiedTargetNorm) {
          return fail(
            res,
            'Mobile verification OTP token does not match the customer mobile number.',
            422
          );
        }
        if (!hasNewMobile && hasNewWhatsapp && newWhatsappNorm !== verifiedTargetNorm) {
          return fail(
            res,
            'Mobile verification OTP token does not match the customer WhatsApp number.',
            422
          );
        }
        if (
          !hasNewMobile &&
          !hasNewWhatsapp &&
          verifiedTargetNorm !== existingMobileNorm &&
          verifiedTargetNorm !== existingWhatsappNorm
        ) {
          return fail(
            res,
            'Mobile verification OTP token does not match this customer contact number.',
            422
          );
        }
      }

      consumedVerificationToken = tokenId;
      prevOtpChallengeSnap = fastCloneSnapshotValue(challenge);
      verifiedByOtp = true;
    } else if (
      !adminOverrideReason ||
      (!securityStore.isMasterAdminUser(actor) &&
        !securityStore.hasPermission(actor, 'customers', 'MANAGE'))
    ) {
      return fail(
        res,
        'OTP verification token is required (only authorized Admin may override with documented reason).',
        422
      );
    }

    const prevCustomerSnap = fastCloneSnapshotValue(customer);

    const now = new Date().toISOString();
    if (newMobile && normalizePhone(newMobile) !== normalizePhone(customer.mobile)) {
      customer.contactHistory.unshift({
        id: customer.contactHistory.length + 1,
        field: 'mobile',
        oldValue: customer.mobile,
        newValue: sanitizeText(String(newMobile)),
        verifiedByOtp,
        adminOverrideReason: adminOverrideReason ? sanitizeText(String(adminOverrideReason)) : undefined,
        changedBy: actor.userId,
        changedAt: now,
      });
      customer.mobile = sanitizeText(String(newMobile));
    }
    if (newWhatsapp && normalizePhone(newWhatsapp) !== normalizePhone(customer.whatsapp)) {
      customer.contactHistory.unshift({
        id: customer.contactHistory.length + 1,
        field: 'whatsapp',
        oldValue: customer.whatsapp,
        newValue: sanitizeText(String(newWhatsapp)),
        verifiedByOtp,
        adminOverrideReason: adminOverrideReason ? sanitizeText(String(adminOverrideReason)) : undefined,
        changedBy: actor.userId,
        changedAt: now,
      });
      customer.whatsapp = sanitizeText(String(newWhatsapp));
    }

    if (verifiedByOtp) {
      const lockedCustomer = applyPermanentOtpConsentLockToCustomer(
        {
          ...customer,
          mobileOtpVerifiedAt: customer.mobileOtpVerifiedAt || now,
        },
        {
          actorUserId: actor.userId,
          verifiedAt: customer.mobileOtpVerifiedAt || now,
          recordHistory: true,
        }
      );
      customer.mobileOtpVerifiedAt = lockedCustomer.mobileOtpVerifiedAt;
      customer.verificationStatus = lockedCustomer.verificationStatus;
      customer.consents = lockedCustomer.consents;
      customer.consentHistory = lockedCustomer.consentHistory;
    }
    customer.updatedAt = now;
    try {
      if (consumedVerificationToken) {
        securityStore.otpChallenges.delete(consumedVerificationToken);
        await runCoordinatorProtectedDirectWrite({
          collection: 'otp_challenges',
          docId: consumedVerificationToken,
          label: `otp_challenges consume ${consumedVerificationToken}`,
          rawBody: req.body,
          writeFn: () => consumeOtpChallengeInFirebase(consumedVerificationToken, 422),
        });
      }
      await commitRecordRevision({
        req,
        collection: 'erp_customers',
        docId: customer.customerId,
        record: customer as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(customer, prevCustomerSnap);
        if (consumedVerificationToken && prevOtpChallengeSnap) {
          securityStore.otpChallenges.set(consumedVerificationToken, prevOtpChallengeSnap);
        }
      }
      throw err;
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: verifiedByOtp ? 'CUSTOMER_MOBILE_OTP_VERIFIED' : 'CUSTOMER_CONTACT_ADMIN_OVERRIDE',
      newValue: `${customer.customerId} -> ${customer.mobile}`,
      reason: adminOverrideReason ? sanitizeText(String(adminOverrideReason)) : 'OTP verified & all 7 consents permanently locked',
      ipAddress: getIp(req),
    });

    return ok(res, erp.sanitizePublicCustomer(customer), 'Customer contact verification recorded.');
  }));

  // 7 Separate Customer Consent Categories Update
  app.put('/api/erp/customers/:customerId/consents', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'EDIT');
    if (!actor) return;

    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    if (isCustomerOtpConsentLocked(customer)) {
      const locked = applyPermanentOtpConsentLockToCustomer(customer, {
        actorUserId: actor.userId,
      });
      customer.verificationStatus = locked.verificationStatus;
      customer.mobileOtpVerifiedAt = locked.mobileOtpVerifiedAt;
      customer.consents = locked.consents;
      customer.consentHistory = locked.consentHistory;
      await commitRecordRevision({
        req,
        collection: 'erp_customers',
        docId: customer.customerId,
        record: customer as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
        requireExpectedIfExisting: false,
      });
      return fail(
        res,
        'Customer OTP verification & all 7 consents are permanently verified and locked. Locked consents cannot be revoked or modified.',
        409
      );
    }

    const { updates, verificationMethod, notes } = req.body ?? {};
    if (!Array.isArray(updates) || updates.length === 0) {
      return fail(res, 'Consent updates array is required.', 422);
    }
    const prevCustomerSnap = fastCloneSnapshotValue(customer);

    const now = new Date().toISOString();
    const method = [
      'Digital Signature',
      'Printed Signed Form',
      'OTP Confirmed',
      'OTP Verified + Digital Signature',
    ].includes(String(verificationMethod))
      ? verificationMethod
      : 'Digital Signature';

    if (!Array.isArray(customer.consents) || customer.consents.length < DEFAULT_CONSENT_DEFINITIONS.length) {
      customer.consents = DEFAULT_CONSENT_DEFINITIONS.map((def) => {
        const prev = Array.isArray(customer.consents)
          ? customer.consents.find((c) => c.category === def.category)
          : undefined;
        return (
          prev ?? {
            category: def.category,
            label: def.label,
            granted: false,
            recordedAt: null,
            recordedBy: actor.userId,
            verificationMethod: 'Not Set',
          }
        );
      });
    }

    for (const upd of updates) {
      const cat = upd.category as ConsentCategoryKey;
      const existing = customer.consents.find((c) => c.category === cat);
      if (!existing || existing.locked) continue;
      const newVal = Boolean(upd.granted);
      if (existing.granted !== newVal) {
        customer.consentHistory.unshift({
          id: customer.consentHistory.length + 1,
          category: cat,
          previousGranted: existing.granted,
          newGranted: newVal,
          actorUserId: actor.userId,
          method,
          notes: sanitizeText(String(notes ?? 'Customer consent updated')),
          recordedAt: now,
        });
      }
      existing.granted = newVal;
      existing.recordedAt = now;
      existing.recordedBy = actor.userId;
      existing.verificationMethod = method;
    }

    const privacyOk = customer.consents.find((c) => c.category === 'DATA_PRIVACY_CONSENT')?.granted;
    if (customer.mobileOtpVerifiedAt && privacyOk) {
      customer.verificationStatus = 'Fully Verified';
    } else if (privacyOk) {
      customer.verificationStatus = 'Consent Verified';
    }
    customer.updatedAt = now;
    try {
      await commitRecordRevision({
        req,
        collection: 'erp_customers',
        docId: customer.customerId,
        record: customer as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(customer, prevCustomerSnap);
      }
      throw err;
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'UPDATE_CUSTOMER_CONSENTS',
      newValue: customer.customerId,
      reason: sanitizeText(String(notes ?? method)),
      ipAddress: getIp(req),
    });

    return ok(res, erp.sanitizePublicCustomer(customer), 'Customer consent preferences saved.');
  }));

  app.post('/api/erp/customers/:customerId/notes', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'EDIT');
    if (!actor) return;

    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);

    const { type, text, followUpDate, status } = req.body ?? {};
    if (!text || String(text).trim().length < 2) {
      return fail(res, 'Note text is required.', 422);
    }

    const prevCustomerSnap = fastCloneSnapshotValue(customer);
    customer.notesAndFollowUps.unshift({
      id: customer.notesAndFollowUps.length + 1,
      type: type === 'FOLLOW_UP' ? 'FOLLOW_UP' : 'INTERNAL_NOTE',
      text: sanitizeText(String(text)),
      followUpDate: followUpDate ? sanitizeText(String(followUpDate)) : undefined,
      status: type === 'FOLLOW_UP' ? status || 'Pending' : undefined,
      assignedStaffId: actor.userId,
      authorUserId: actor.userId,
      createdAt: new Date().toISOString(),
    });
    customer.updatedAt = new Date().toISOString();
    try {
      await commitRecordRevision({
        req,
        collection: 'erp_customers',
        docId: customer.customerId,
        record: customer as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(customer, prevCustomerSnap);
      }
      throw err;
    }

    return ok(res, erp.sanitizePublicCustomer(customer), 'Customer CRM note added.', 201);
  }));

  app.get('/api/erp/customers/:customerId/aadhaar', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'customers', 'MANAGE')
    ) {
      return fail(res, 'Forbidden: Missing customers.MANAGE permission to decrypt customer Aadhaar numbers.', 403);
    }
    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer || !customer.aadhaarEncrypted) {
      return fail(res, 'No Aadhaar stored for this customer.', 404);
    }
    const plain = decryptSensitiveField(customer.aadhaarEncrypted);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'AUTHORIZED_CUSTOMER_AADHAAR_DECRYPT',
      newValue: customer.customerId,
      reason: 'Authorized Admin verification (number omitted from logs)',
      ipAddress: getIp(req),
    });
    return ok(res, {
      customerId: customer.customerId,
      aadhaarFormatted: `${plain.slice(0, 4)}-${plain.slice(4, 8)}-${plain.slice(8, 12)}`,
    });
  });

  app.post('/api/erp/customers/:customerId/soft-delete', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'DELETE');
    if (!actor) return;
    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);
    const prevCustomerSnap = fastCloneSnapshotValue(customer);
    customer.isArchived = true;
    customer.deletedAt = new Date().toISOString();
    customer.deletedBy = actor.userId;
    customer.updatedAt = customer.deletedAt;
    try {
      await commitRecordRevision({
        req,
        collection: 'erp_customers',
        docId: customer.customerId,
        record: customer as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(customer, prevCustomerSnap);
      }
      throw err;
    }
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'SOFT_DELETE_CUSTOMER',
      newValue: customer.customerId,
      reason: sanitizeText(String(req.body?.reason ?? 'Archived by Admin')),
      ipAddress: getIp(req),
    });
    return ok(res, { archived: true, customerId: customer.customerId }, 'Customer archived (soft deleted).');
  }));

  app.post('/api/erp/customers/:customerId/restore', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'DELETE');
    if (!actor) return;
    const customer = erp.customers.find((c) => c.customerId === req.params.customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);
    const prevCustomerSnap = fastCloneSnapshotValue(customer);
    customer.isArchived = false;
    customer.deletedAt = null;
    customer.deletedBy = null;
    customer.updatedAt = new Date().toISOString();
    try {
      await commitRecordRevision({
        req,
        collection: 'erp_customers',
        docId: customer.customerId,
        record: customer as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(customer, prevCustomerSnap);
      }
      throw err;
    }
    return ok(res, erp.sanitizePublicCustomer(customer), 'Customer restored from archive.');
  }));

  app.delete('/api/erp/customers/:customerId', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'DELETE');
    if (!actor) return;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'customers', 'MANAGE')
    ) {
      return fail(res, 'Forbidden: Missing customers.MANAGE permission to permanently delete customers.', 403);
    }
    const customerId = decodeURIComponent(req.params.customerId);
    const idx = erp.customers.findIndex((c) => c.customerId === customerId);
    if (idx === -1) return fail(res, 'Customer not found.', 404);

    const hasActiveApps = erp.applications.some(
      (a) => a.customerId === customerId && !a.archivedAt
    );
    const hasConfirmedPayments = erp.payments.some(
      (p) => p.customerId === customerId && p.verificationStatus === 'Confirmed'
    );
    if (hasActiveApps || hasConfirmedPayments) {
      return fail(
        res,
        'Cannot permanently delete customer with active applications or confirmed financial payments. Archive the customer or linked applications first.',
        409
      );
    }

    const removed = erp.customers.splice(idx, 1)[0];
    const prevApps = erp.applications;
    const prevDocs = erp.documents;
    erp.deletedCustomerIds.add(removed.customerId);
    // Clean up archived-only linked drafts if any
    erp.applications = erp.applications.filter((a) => a.customerId !== removed.customerId);
    erp.documents = erp.documents.filter((d) => d.customerId !== removed.customerId);
    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'erp_customers',
        docId: removed.customerId,
        label: 'erp_customers/delete',
        rawBody: req.body,
        writeFn: () => deleteErpCustomerFromFirebaseAdmin(removed.customerId),
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        erp.customers.splice(idx, 0, removed);
        erp.deletedCustomerIds.delete(removed.customerId);
        erp.applications = prevApps;
        erp.documents = prevDocs;
      }
      throw err;
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'DELETE_CUSTOMER_PERMANENT',
      newValue: removed.customerId,
      reason: sanitizeText(String(req.body?.reason ?? 'Permanently deleted by Admin')),
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'CUSTOMER_DELETED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Permanently deleted customer ${removed.customerId} (${removed.fullName}).`,
    });
    return ok(
      res,
      { deleted: true, customerId: removed.customerId },
      `Customer ${removed.customerId} deleted permanently.`
    );
  }));

  app.get('/api/erp/tombstones', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canView =
      securityStore.hasPermission(actor, 'services', 'VIEW') ||
      securityStore.hasPermission(actor, 'customers', 'VIEW') ||
      securityStore.hasPermission(actor, 'applications', 'VIEW') ||
      securityStore.hasPermission(actor, 'invoices', 'VIEW') ||
      securityStore.hasPermission(actor, 'receipts', 'VIEW') ||
      securityStore.hasPermission(actor, 'transactions', 'VIEW');
    if (!canView) {
      return fail(res, 'Forbidden: Missing ERP module VIEW permission.', 403);
    }
    return ok(res, erp.getTombstones());
  });

  // Idempotent customer rehydration across serverless cold starts or multi-instance requests
  app.post('/api/erp/customers/sync', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canSyncCustomers =
      actor.role !== 'CUSTOMER' &&
      (securityStore.hasPermission(actor, 'customers', 'ADD') ||
        securityStore.hasPermission(actor, 'customers', 'EDIT'));
    if (!canSyncCustomers) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Blocked ${actor.role} ${actor.userId} from syncing customers without ADD/EDIT permission.`,
      });
      return fail(res, 'Forbidden: customers.ADD or customers.EDIT permission required to sync customers.', 403);
    }

    return withOperationLock('erp:customers:sync', async () => {
    const rawList = Array.isArray(req.body?.customers) ? req.body.customers.slice(0, 500) : [];
    const canEditExisting = securityStore.hasPermission(actor, 'customers', 'EDIT');
    const prevCustomersSnap = fastCloneSnapshotValue(erp.customers);
    const prevDeletedIds = new Set(erp.deletedCustomerIds);
    const skippedTombstonedIds: string[] = [];
    const syncedRecords: ErpCustomer[] = [];
    const allowedSegments = new Set(['Regular', 'General', 'VIP', 'Individual', 'Corporate', 'Government']);
    const allowedStatuses = new Set(['Active', 'Inactive', 'Blocked']);
    const allowedGenders = new Set(['Male', 'Female', 'Other']);

    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const raw = item as Record<string, unknown>;
      const customerId = sanitizeText(String(raw.customerId ?? '')).slice(0, 64);
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(customerId)) continue;

      const allowUntombstone =
        raw.allowUntombstone === true &&
        (securityStore.isMasterAdminUser(actor) ||
          securityStore.hasPermission(actor, 'customers', 'EDIT'));
      if (erp.deletedCustomerIds.has(customerId)) {
        if (allowUntombstone) {
          erp.deletedCustomerIds.delete(customerId);
        } else {
          skippedTombstonedIds.push(customerId);
          continue;
        }
      }

      const fullName = sanitizeText(String(raw.fullName ?? raw.name ?? '')).slice(0, 120);
      const mobileCheck = validateCustomerMobileValue(raw.mobile);
      if (fullName.length < 2 || !mobileCheck.valid) continue;

      const existing = erp.customers.find((c) => c.customerId === customerId);
      const now = new Date().toISOString();
      const rawPin = raw.pinCode ? String(raw.pinCode).trim() : '';
      const safePin = /^\d{6}$/.test(rawPin) ? rawPin : '';
      const rawPan = (raw.panNumber ?? raw.pan) ? sanitizeText(String(raw.panNumber ?? raw.pan).toUpperCase()) : '';
      const safePan = /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(rawPan) ? rawPan : undefined;
      const rawMasked = String(raw.aadhaarMasked ?? raw.aadhaar ?? '').trim();
      const maskedMatch = /(\d{4})$/.exec(rawMasked.replace(/\D/g, ''));
      const aadhaarLast4 = maskedMatch ? maskedMatch[1] : undefined;
      const rawPhotoUrlInput = String(raw.photoDownloadURL ?? raw.photoUrl ?? '').trim();
      const rawPhotoUrl = isPrivateCustomerPhotoEndpointUrl(rawPhotoUrlInput)
        ? ''
        : rawPhotoUrlInput;
      const rawPhotoPath = typeof raw.photoStoragePath === 'string' ? raw.photoStoragePath.trim() : '';
      const photoPathOwnerSeg = rawPhotoPath ? rawPhotoPath.split('/')[1] || '' : '';
      const safePhotoPath =
        rawPhotoPath &&
        isSafeRelativeStoragePath(rawPhotoPath, new Set(['customers'])) &&
        (photoPathOwnerSeg === 'temp' || photoPathOwnerSeg === customerId)
          ? sanitizeText(rawPhotoPath).slice(0, 300)
          : undefined;
      const safePhotoUrl = isSafeCustomerPhotoUrl(rawPhotoUrl, { allowLegacyBase64: true })
        ? rawPhotoUrl
        : safePhotoPath
        ? buildPrivateStorageFileUrl(safePhotoPath)
        : undefined;
      const deletedAt =
        typeof raw.deletedAt === 'string' && raw.deletedAt.trim().length > 0
          ? raw.deletedAt.trim()
          : null;
      const isArchived = Boolean(raw.isArchived || deletedAt);
      const segment = (allowedSegments.has(String(raw.segment))
        ? String(raw.segment)
        : 'Regular') as ErpCustomer['segment'];
      const rawStatusLower = String(raw.status ?? '').trim().toLowerCase();
      const status = (
        rawStatusLower === 'inactive'
          ? 'Inactive'
          : rawStatusLower === 'blocked'
            ? 'Blocked'
            : 'Active'
      ) as ErpCustomer['status'];
      const gender = (allowedGenders.has(String(raw.gender))
        ? String(raw.gender)
        : 'Male') as ErpCustomer['gender'];

      const rawConsents = Array.isArray(raw.consents) ? raw.consents : [];
      const consents = DEFAULT_CONSENT_DEFINITIONS.map((def) => {
        const matched = rawConsents.find(
          (rc: unknown) =>
            rc && typeof rc === 'object' && (rc as { category?: string }).category === def.category
        ) as
          | {
              granted?: boolean;
              recordedAt?: string | null;
              recordedBy?: string;
              verificationMethod?: string;
              locked?: boolean;
              lockedAt?: string | null;
            }
          | undefined;
        const granted = matched ? Boolean(matched.granted) : true;
        return {
          category: def.category,
          label: def.label,
          granted,
          recordedAt: matched?.recordedAt ?? (granted ? now : null),
          recordedBy: matched?.recordedBy || actor.userId,
          verificationMethod: ([
            'Digital Signature',
            'Printed Signed Form',
            'OTP Confirmed',
            'OTP Verified + Digital Signature',
            'Not Set',
          ].includes(String(matched?.verificationMethod))
            ? matched!.verificationMethod
            : granted
            ? 'Digital Signature'
            : 'Not Set') as
            | 'Digital Signature'
            | 'Printed Signed Form'
            | 'OTP Confirmed'
            | 'OTP Verified + Digital Signature'
            | 'Not Set',
          ...(matched?.locked ? { locked: true, lockedAt: matched.lockedAt ?? matched.recordedAt ?? now } : {}),
        };
      });

      const referenceNo = sanitizeText(
        String(raw.referenceNo || `MCR-${customerId.replace(/^MCC-/, '')}`)
      ).slice(0, 64);

      if (!existing) {
        const village = sanitizeText(String(raw.village ?? 'Local Area')).slice(0, 120) || 'Local Area';
        const district = sanitizeText(String(raw.district ?? 'Murshidabad')).slice(0, 120) || 'Murshidabad';
        const presentAddress = sanitizeText(String(raw.presentAddress ?? `${village}, ${district}`)).slice(0, 300);
        const sameAsPresent = raw.sameAsPresent !== false;
        const permanentAddress = sameAsPresent
          ? presentAddress
          : sanitizeText(String(raw.permanentAddress ?? presentAddress)).slice(0, 300);
        const waCheck = raw.whatsapp ? validateCustomerMobileValue(raw.whatsapp) : null;

        const rawCrmTag = sanitizeText(String(raw.crmTag || (segment === 'VIP' ? 'VIP' : 'New')));
        const crmTag: ErpCustomer['crmTag'] = (
          [
            'New',
            'Regular',
            'VIP',
            'Active',
            'Inactive',
            'Follow-up Required',
            'Pending Payment',
            'Service Completed',
          ].includes(rawCrmTag)
            ? rawCrmTag
            : segment === 'VIP'
            ? 'VIP'
            : 'New'
        ) as ErpCustomer['crmTag'];
        const rawVerificationStatus = sanitizeText(
          String(raw.verificationStatus || 'Consent Verified')
        );
        const mappedVerificationStatus =
          rawVerificationStatus === 'OTP Verified' ? 'Fully Verified' : rawVerificationStatus;
        const verificationStatus: ErpCustomer['verificationStatus'] = (
          [
            'Unverified',
            'Mobile Verified',
            'Consent Verified',
            'Fully Verified',
            'Verification Expired',
            'Re-verification Required',
          ].includes(mappedVerificationStatus)
            ? mappedVerificationStatus
            : 'Consent Verified'
        ) as ErpCustomer['verificationStatus'];

        const baseRestoredCustomer: ErpCustomer = {
          id: erp.nextNumericId('customer'),
          customerId,
          referenceNo,
          fullName,
          fatherOrHusbandName: sanitizeText(String(raw.fatherOrHusbandName ?? '')).slice(0, 120),
          dob: sanitizeText(String(raw.dob ?? '')).slice(0, 32),
          gender,
          mobile: mobileCheck.normalized,
          whatsapp: waCheck?.valid ? waCheck.normalized : mobileCheck.normalized,
          email: sanitizeText(String(raw.email ?? '')).slice(0, 160),
          aadhaarLast4,
          panNumber: safePan,
          voterId: raw.voterId ? sanitizeText(String(raw.voterId).toUpperCase()).slice(0, 32) : undefined,
          village,
          postOffice: sanitizeText(String(raw.postOffice ?? '')).slice(0, 120),
          policeStation: sanitizeText(String(raw.policeStation ?? '')).slice(0, 120),
          district,
          pinCode: safePin,
          presentAddress,
          permanentAddress,
          sameAsPresent,
          photoStoragePath: safePhotoPath,
          photoDownloadURL: safePhotoUrl,
          photoUrl: safePhotoUrl,
          photoNicVerified:
            typeof raw.photoNicVerified === 'boolean'
              ? raw.photoNicVerified
              : Boolean(safePhotoUrl),
          photoNicVerifiedAt:
            typeof raw.photoNicVerifiedAt === 'string' && raw.photoNicVerifiedAt.trim()
              ? raw.photoNicVerifiedAt.trim()
              : safePhotoUrl
              ? typeof raw.updatedAt === 'string' && raw.updatedAt
                ? raw.updatedAt
                : now
              : null,
          photoNicVerifiedBy:
            typeof raw.photoNicVerifiedBy === 'string' && raw.photoNicVerifiedBy.trim()
              ? raw.photoNicVerifiedBy.trim()
              : safePhotoUrl
              ? sanitizeText(String(raw.createdBy || actor.userId)).slice(0, 64)
              : null,
          mergedIntoCustomerId:
            typeof raw.mergedIntoCustomerId === 'string' && raw.mergedIntoCustomerId.trim()
              ? raw.mergedIntoCustomerId.trim()
              : null,
          mergedAt:
            typeof raw.mergedAt === 'string' && raw.mergedAt.trim() ? raw.mergedAt.trim() : null,
          mergedFromCustomerIds: Array.isArray(raw.mergedFromCustomerIds)
            ? raw.mergedFromCustomerIds.map((x) => String(x)).filter(Boolean)
            : [],
          segment,
          crmTag,
          status,
          verificationStatus,
          mobileOtpVerifiedAt:
            typeof raw.mobileOtpVerifiedAt === 'string' && raw.mobileOtpVerifiedAt.trim().length > 0
              ? raw.mobileOtpVerifiedAt
              : null,
          consents,
          consentHistory: Array.isArray(raw.consentHistory)
            ? (raw.consentHistory as ErpCustomer['consentHistory']).slice(0, 100)
            : [],
          contactHistory: Array.isArray(raw.contactHistory)
            ? (raw.contactHistory as ErpCustomer['contactHistory']).slice(0, 50)
            : [],
          notesAndFollowUps: Array.isArray(raw.notesAndFollowUps)
            ? (raw.notesAndFollowUps as ErpCustomer['notesAndFollowUps']).slice(0, 100)
            : [],
          statusHistory: Array.isArray(raw.statusHistory)
            ? (raw.statusHistory as ErpCustomer['statusHistory']).slice(0, 50)
            : [],
          isArchived,
          deletedAt,
          deletedBy: typeof raw.deletedBy === 'string' ? raw.deletedBy : null,
          createdBy: sanitizeText(String(raw.createdBy || actor.userId)).slice(0, 64),
          createdAt:
            typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
          updatedAt:
            typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
        };
        const restoredCustomer = isCustomerOtpConsentLocked(baseRestoredCustomer)
          ? applyPermanentOtpConsentLockToCustomer(baseRestoredCustomer, {
              actorUserId: baseRestoredCustomer.createdBy,
            })
          : baseRestoredCustomer;
        erp.customers.unshift(restoredCustomer);
        erp.seedCustomerSequenceFromId(customerId);
        syncedRecords.push(restoredCustomer);
      } else if (canEditExisting) {
        const incomingTime = Date.parse(String(raw.updatedAt || raw.createdAt || '')) || 0;
        const existingTime = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
        const existingLocked = isCustomerOtpConsentLocked(existing);
        const incomingLocked = isCustomerOtpConsentLocked({
          verificationStatus: String(raw.verificationStatus || '') as ErpCustomer['verificationStatus'],
          mobileOtpVerifiedAt: typeof raw.mobileOtpVerifiedAt === 'string' ? raw.mobileOtpVerifiedAt : null,
          consents,
        });
        let changed = false;

        if (incomingTime > existingTime) {
          existing.fullName = fullName;
          existing.referenceNo = existing.referenceNo || referenceNo;
          if (safePhotoPath && !existing.photoStoragePath) existing.photoStoragePath = safePhotoPath;
          if (safePhotoUrl && !existing.photoDownloadURL) {
            existing.photoDownloadURL = safePhotoUrl;
            existing.photoUrl = safePhotoUrl;
          }
          existing.segment = segment;
          existing.status = status;
          existing.isArchived = isArchived;
          existing.deletedAt = deletedAt;
          existing.updatedAt = String(raw.updatedAt);
          if (!existingLocked && !incomingLocked && rawConsents.length > 0) {
            existing.consents = consents;
            const privacyOk = existing.consents.find((c) => c.category === 'DATA_PRIVACY_CONSENT')?.granted;
            existing.verificationStatus = privacyOk ? 'Consent Verified' : 'Unverified';
          }
          changed = true;
        }

        if (existingLocked || incomingLocked) {
          const verifiedAt =
            existing.mobileOtpVerifiedAt ||
            (typeof raw.mobileOtpVerifiedAt === 'string' && raw.mobileOtpVerifiedAt.trim().length > 0
              ? raw.mobileOtpVerifiedAt
              : undefined) ||
            now;
          const lockedCustomer = applyPermanentOtpConsentLockToCustomer(
            {
              ...existing,
              mobileOtpVerifiedAt: verifiedAt,
              consents: incomingLocked && !existingLocked ? consents : existing.consents,
              consentHistory:
                Array.isArray(raw.consentHistory) && raw.consentHistory.length > existing.consentHistory.length
                  ? (raw.consentHistory as ErpCustomer['consentHistory']).slice(0, 100)
                  : existing.consentHistory,
              contactHistory:
                Array.isArray(raw.contactHistory) && raw.contactHistory.length > existing.contactHistory.length
                  ? (raw.contactHistory as ErpCustomer['contactHistory']).slice(0, 50)
                  : existing.contactHistory,
            },
            { actorUserId: actor.userId, verifiedAt }
          );
          existing.mobileOtpVerifiedAt = lockedCustomer.mobileOtpVerifiedAt;
          existing.verificationStatus = lockedCustomer.verificationStatus;
          existing.consents = lockedCustomer.consents;
          existing.consentHistory = lockedCustomer.consentHistory;
          existing.contactHistory = lockedCustomer.contactHistory;
          changed = true;
        }

        if (changed) {
          syncedRecords.push(existing);
        }
      }
    }

    try {
      for (const rec of syncedRecords) {
        await commitRecordRevision({
          req,
          collection: 'erp_customers',
          docId: rec.customerId,
          record: rec as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
          requireExpectedIfExisting: false,
        });
      }
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        erp.customers = prevCustomersSnap;
        erp.deletedCustomerIds = prevDeletedIds;
      }
      throw err;
    }

    if (syncedRecords.length > 0) {
      erp.customers.sort((a, b) => {
        const aTime = Date.parse(a.createdAt || '') || 0;
        const bTime = Date.parse(b.createdAt || '') || 0;
        if (bTime !== aTime) return bTime - aTime;
        return (b.id || 0) - (a.id || 0);
      });
    }

    return ok(
      res,
      {
        syncedCount: syncedRecords.length,
        skippedTombstonedIds,
        customers: syncedRecords.map((c) => erp.sanitizePublicCustomer(c)),
      },
      `Synchronized ${syncedRecords.length} customer record(s).`
    );
    });
  }));

  // Non-destructive Verified Customer Recovery endpoint (untombstones verified IDs & restores missing customers from active applications)
  app.post('/api/erp/customers/recover-verified', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'VIEW');
    if (!actor) return;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'customers', 'EDIT')
    ) {
      return fail(res, 'Forbidden: Missing customers.EDIT permission to recover verified customer records.', 403);
    }

    return withOperationLock('erp:customers:recover-verified', async () => {
    const requestedIds = Array.isArray(req.body?.customerIds)
      ? req.body.customerIds
          .map((id: unknown) => sanitizeText(String(id ?? '')).slice(0, 64))
          .filter((id: string) => /^[A-Za-z0-9_-]{4,64}$/.test(id))
      : [];

    const prevCustomersSnap = fastCloneSnapshotValue(erp.customers);
    const prevDeletedIds = new Set(erp.deletedCustomerIds);
    const touchedCustomers: ErpCustomer[] = [];

    let untombstonedCount = 0;
    for (const cid of requestedIds) {
      if (erp.deletedCustomerIds.delete(cid)) {
        untombstonedCount += 1;
      }
    }

    let unarchivedCount = 0;
    for (const c of erp.customers) {
      const isVerified =
        Boolean(c.mobileOtpVerifiedAt) ||
        c.verificationStatus === 'Fully Verified' ||
        c.verificationStatus === 'Consent Verified' ||
        c.photoNicVerified === true;
      if (isVerified && (c.isArchived || c.deletedAt) && requestedIds.includes(c.customerId)) {
        c.isArchived = false;
        c.deletedAt = null;
        c.deletedBy = null;
        c.status = c.status === 'Blocked' ? 'Blocked' : 'Active';
        c.updatedAt = new Date().toISOString();
        unarchivedCount += 1;
        touchedCustomers.push(c);
      }
    }

    let reconstructedFromAppsCount = 0;
    const knownIds = new Set(erp.customers.map((c) => c.customerId));
    for (const appItem of erp.applications) {
      if (appItem.archivedAt || !appItem.customerId || knownIds.has(appItem.customerId)) continue;
      const snap = appItem.customerSnapshot;
      if (!snap?.fullName || !snap?.mobile) continue;
      const mobileCheck = validateCustomerMobileValue(snap.mobile);
      if (!mobileCheck.valid) continue;
      erp.deletedCustomerIds.delete(appItem.customerId);
      const now = new Date().toISOString();
      const restored: ErpCustomer = {
        id: erp.nextNumericId('customer'),
        customerId: appItem.customerId,
        referenceNo: `MCR-${appItem.customerId.replace(/^MCC-/, '')}`,
        fullName: sanitizeText(snap.fullName).slice(0, 120),
        fatherOrHusbandName: sanitizeText(snap.fatherOrHusbandName || '').slice(0, 120),
        dob: sanitizeText(snap.dob || '').slice(0, 32),
        gender: snap.gender === 'Female' || snap.gender === 'Other' ? snap.gender : 'Male',
        mobile: mobileCheck.normalized,
        whatsapp: mobileCheck.normalized,
        email: '',
        village: sanitizeText(snap.village || 'Local Area').slice(0, 120) || 'Local Area',
        postOffice: '',
        policeStation: '',
        district: 'Murshidabad',
        pinCode: '',
        presentAddress: sanitizeText(snap.presentAddress || snap.village || '').slice(0, 300),
        permanentAddress: sanitizeText(snap.presentAddress || snap.village || '').slice(0, 300),
        sameAsPresent: true,
        segment: 'Regular',
        crmTag: 'Active',
        status: 'Active',
        verificationStatus: 'Consent Verified',
        mobileOtpVerifiedAt: null,
        consents: DEFAULT_CONSENT_DEFINITIONS.map((def) => ({
          category: def.category,
          label: def.label,
          granted: true,
          recordedAt: appItem.createdAt || now,
          recordedBy: actor.userId,
          verificationMethod: 'Digital Signature',
        })),
        consentHistory: [],
        contactHistory: [],
        notesAndFollowUps: [],
        statusHistory: [],
        isArchived: false,
        deletedAt: null,
        deletedBy: null,
        createdBy: appItem.createdBy || actor.userId,
        createdAt: appItem.createdAt || now,
        updatedAt: now,
      };
      erp.customers.unshift(restored);
      erp.seedCustomerSequenceFromId(restored.customerId);
      knownIds.add(restored.customerId);
      reconstructedFromAppsCount += 1;
      touchedCustomers.push(restored);
    }

    try {
      for (const rec of touchedCustomers) {
        await commitRecordRevision({
          req,
          collection: 'erp_customers',
          docId: rec.customerId,
          record: rec as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
          requireExpectedIfExisting: false,
        });
      }
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        erp.customers = prevCustomersSnap;
        erp.deletedCustomerIds = prevDeletedIds;
      }
      throw err;
    }

    if (untombstonedCount > 0 || unarchivedCount > 0 || reconstructedFromAppsCount > 0) {
      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'RECOVER_VERIFIED_CUSTOMERS',
        newValue: `untombstoned=${untombstonedCount}, unarchived=${unarchivedCount}, reconstructed=${reconstructedFromAppsCount}`,
        reason: 'Authorized verified customer recovery',
        ipAddress: getIp(req),
      });
    }

    return ok(
      res,
      {
        untombstonedCount,
        unarchivedCount,
        reconstructedFromAppsCount,
        totalCustomers: erp.customers.filter((c) => !c.isArchived && !c.deletedAt).length,
        customers: erp.customers
          .filter((c) => !c.isArchived && !c.deletedAt)
          .map((c) => erp.sanitizePublicCustomer(c)),
      },
      'Verified customer recovery completed.'
    );
    });
  }));

  // Admin Customer Merge (supports multi-record merge, surviving field resolution, and CSC + ERP relinking)
  app.post('/api/erp/customers/merge', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'EDIT');
    if (!actor) return;
    const {
      primaryCustomerId,
      duplicateCustomerId,
      duplicateCustomerIds,
      resolvedFields,
      reason,
    } = req.body ?? {};

    const rawDuplicateIds: string[] = Array.isArray(duplicateCustomerIds)
      ? duplicateCustomerIds.map((id: unknown) => String(id || '').trim()).filter(Boolean)
      : duplicateCustomerId
      ? [String(duplicateCustomerId).trim()]
      : [];
    const uniqueDupIds = Array.from(new Set(rawDuplicateIds)).filter(
      (id) => id !== primaryCustomerId
    );

    if (!primaryCustomerId || uniqueDupIds.length === 0) {
      return fail(
        res,
        'Distinct primaryCustomerId and at least one duplicateCustomerId are required.',
        422
      );
    }

    const { duplicate: idempReplay, result: mergeResult } = await executeIdempotentMutation({
      req,
      res,
      scope: `erp:customers:merge:${primaryCustomerId}`,
      actorUserId: actor.userId,
      lockKey: `erp:customers:merge:${primaryCustomerId}`,
      run: async () => {
        const primary = erp.customers.find(
          (c) => c.customerId === primaryCustomerId && !c.deletedAt && !c.isArchived
        );
        if (!primary) {
          throw new HttpValidationError('Primary registered customer must exist and not be archived.', 404);
        }

        const duplicates = uniqueDupIds
          .map((id) => erp.customers.find((c) => c.customerId === id && !c.deletedAt && !c.isArchived))
          .filter((c): c is ErpCustomer => Boolean(c));

        if (duplicates.length !== uniqueDupIds.length) {
          throw new HttpValidationError('All selected duplicate customers must exist and not be archived.', 404);
        }

        const prevPrimary = fastCloneSnapshotValue(primary);
        const prevDups = duplicates.map((d) => fastCloneSnapshotValue(d));
        const prevApps = fastCloneSnapshotValue(erp.applications);
        const prevPayments = fastCloneSnapshotValue(erp.payments);
        const prevDocs = fastCloneSnapshotValue(erp.documents);
        const prevRefunds = fastCloneSnapshotValue(erp.refunds);
        const prevDeliveries = fastCloneSnapshotValue(erp.deliveries);
        const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;

        try {
          const now = new Date().toISOString();
          if (resolvedFields && typeof resolvedFields === 'object') {
            const rf = resolvedFields as Record<string, unknown>;
            if (typeof rf.fullName === 'string' && rf.fullName.trim().length >= 2) {
              primary.fullName = sanitizeText(rf.fullName);
            }
            if (typeof rf.mobile === 'string' && rf.mobile.trim()) {
              const mobCheck = validateCustomerMobileValue(rf.mobile.trim());
              if (mobCheck.valid) primary.mobile = mobCheck.normalized;
            }
            if (typeof rf.whatsapp === 'string' && rf.whatsapp.trim()) {
              const waCheck = validateCustomerMobileValue(rf.whatsapp.trim());
              if (waCheck.valid) primary.whatsapp = waCheck.normalized;
            }
            if (typeof rf.village === 'string' && rf.village.trim()) {
              primary.village = sanitizeText(rf.village);
            }
            if (typeof rf.presentAddress === 'string' && rf.presentAddress.trim()) {
              primary.presentAddress = sanitizeText(rf.presentAddress);
              if (primary.sameAsPresent) primary.permanentAddress = primary.presentAddress;
            }
            if (typeof rf.pinCode === 'string' && /^\d{6}$/.test(rf.pinCode.trim())) {
              primary.pinCode = rf.pinCode.trim();
            }
            if (typeof rf.district === 'string' && rf.district.trim()) {
              primary.district = sanitizeText(rf.district);
            }
            if (
              ['Regular', 'General', 'VIP', 'Individual', 'Corporate', 'Government'].includes(
                String(rf.segment)
              )
            ) {
              primary.segment = rf.segment as ErpCustomer['segment'];
            }
            if (typeof rf.photoDownloadURL === 'string' && rf.photoDownloadURL.trim()) {
              const candidateUrl = rf.photoDownloadURL.trim();
              const refCid = extractCustomerIdFromPhotoEndpointUrl(candidateUrl);
              if (refCid) {
                const refCustomer =
                  refCid === primary.customerId
                    ? primary
                    : duplicates.find((d) => d.customerId === refCid);
                const resolvedActual =
                  refCustomer?.photoDownloadURL || refCustomer?.photoUrl || undefined;
                if (resolvedActual && !isPrivateCustomerPhotoEndpointUrl(resolvedActual)) {
                  primary.photoDownloadURL = resolvedActual;
                  primary.photoUrl = resolvedActual;
                }
              } else if (
                isSafeCustomerPhotoUrl(candidateUrl, { allowLegacyBase64: true })
              ) {
                primary.photoDownloadURL = candidateUrl;
                primary.photoUrl = candidateUrl;
              }
            }
            if (typeof rf.photoStoragePath === 'string' && rf.photoStoragePath.trim()) {
              const mergePhotoPath = rf.photoStoragePath.trim();
              if (!isSafeRelativeStoragePath(mergePhotoPath, new Set(['customers']))) {
                throw new HttpValidationError(
                  'Invalid photoStoragePath: must be a safe path inside customers/ without traversal.',
                  422
                );
              }
              const allowedMergeOwners = new Set([
                'temp',
                primary.customerId,
                ...duplicates.map((d) => d.customerId),
              ]);
              const mergeOwnerSeg = mergePhotoPath.split('/')[1] || '';
              if (!allowedMergeOwners.has(mergeOwnerSeg)) {
                throw new HttpValidationError(
                  'Forbidden: photoStoragePath cannot reference another customer folder.',
                  403
                );
              }
              primary.photoStoragePath = sanitizeText(mergePhotoPath).slice(0, 300);
            }
          }

          for (const dup of duplicates) {
            if (!primary.photoDownloadURL && dup.photoDownloadURL) {
              primary.photoDownloadURL = dup.photoDownloadURL;
              primary.photoUrl = dup.photoUrl || dup.photoDownloadURL;
              primary.photoStoragePath = primary.photoStoragePath || dup.photoStoragePath;
            }
            if (dup.photoNicVerified && !primary.photoNicVerified) {
              primary.photoNicVerified = true;
              primary.photoNicVerifiedAt = dup.photoNicVerifiedAt || now;
              primary.photoNicVerifiedBy = dup.photoNicVerifiedBy || actor.userId;
            }
          }

          let movedApps = 0;
          let movedPayments = 0;
          let movedCscOrders = 0;
          let movedPvcOrders = 0;
          let movedGrievances = 0;

          for (const duplicate of duplicates) {
            for (const a of erp.applications) {
              if (a.customerId === duplicate.customerId) {
                a.customerId = primary.customerId;
                a.customerSnapshot.customerId = primary.customerId;
                a.customerSnapshot.fullName = primary.fullName;
                a.customerSnapshot.mobile = primary.mobile;
                movedApps += 1;
              }
            }
            for (const p of erp.payments) {
              if (p.customerId === duplicate.customerId) {
                p.customerId = primary.customerId;
                p.customerName = primary.fullName;
                movedPayments += 1;
              }
            }
            for (const d of erp.documents) {
              if (d.customerId === duplicate.customerId) d.customerId = primary.customerId;
            }
            for (const r of erp.refunds) {
              if (r.customerId === duplicate.customerId) r.customerId = primary.customerId;
            }
            for (const del of erp.deliveries) {
              if (del.customerId === duplicate.customerId) del.customerId = primary.customerId;
            }
            if (cscStore) {
              const cscCounts = cscStore.relinkCustomer(
                duplicate.customerId,
                primary.customerId,
                primary.fullName
              );
              movedCscOrders += cscCounts.relinkedCscOrders;
              movedPvcOrders += cscCounts.relinkedPvcOrders;
              movedGrievances += cscCounts.relinkedGrievances;
            }

            if (duplicate.status !== 'Inactive') {
              duplicate.statusHistory.unshift({
                previousStatus: duplicate.status,
                newStatus: 'Inactive',
                changedBy: actor.userId,
                reason: sanitizeText(String(reason ?? `Merged into ${primary.customerId}`)),
                changedAt: now,
              });
            }
            duplicate.mergedIntoCustomerId = primary.customerId;
            duplicate.mergedAt = now;
            duplicate.status = 'Inactive';
            duplicate.isArchived = false;
            duplicate.deletedAt = null;
            duplicate.updatedAt = now;
          }

          primary.mergedFromCustomerIds = Array.from(
            new Set([...(primary.mergedFromCustomerIds ?? []), ...duplicates.map((d) => d.customerId)])
          );
          primary.updatedAt = now;

          if (duplicates.length + 1 <= 20) {
            await commitRecordRevisionsAtomic({
              req,
              actorUserId: actor.userId,
              entries: [
                ...duplicates.map((duplicate) => ({
                  collection: 'erp_customers',
                  docId: duplicate.customerId,
                  record: duplicate as unknown as Record<string, unknown>,
                  requireExpectedIfExisting: false,
                })),
                {
                  collection: 'erp_customers',
                  docId: primary.customerId,
                  record: primary as unknown as Record<string, unknown>,
                },
              ],
            });
          } else {
            for (const duplicate of duplicates) {
              await commitRecordRevision({
                req,
                collection: 'erp_customers',
                docId: duplicate.customerId,
                record: duplicate as unknown as Record<string, unknown>,
                actorUserId: actor.userId,
                requireExpectedIfExisting: false,
              });
            }
            await commitRecordRevision({
              req,
              collection: 'erp_customers',
              docId: primary.customerId,
              record: primary as unknown as Record<string, unknown>,
              actorUserId: actor.userId,
            });
          }

          const mergeReason = sanitizeText(
            String(
              reason ??
                `Merged ${duplicates.map((d) => d.customerId).join(', ')} (${movedApps} app(s), ${movedPvcOrders} PVC order(s), ${movedCscOrders} order(s)) into ${primary.customerId}`
            )
          );
          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'MERGE_CUSTOMERS',
            previousValue: duplicates.map((d) => d.customerId).join(','),
            newValue: primary.customerId,
            reason: mergeReason,
            ipAddress: getIp(req),
          });

          return {
            primaryCustomer: erp.sanitizePublicCustomer(primary),
            mergedDuplicates: duplicates.map((d) => erp.sanitizePublicCustomer(d)),
            mergedDuplicateId: duplicates[0]?.customerId,
            mergedDuplicateIds: duplicates.map((d) => d.customerId),
            relinkedApplicationsCount: movedApps,
            relinkedCounts: {
              applications: movedApps,
              payments: movedPayments,
              pvcOrders: movedPvcOrders,
              cscOrders: movedCscOrders,
              grievances: movedGrievances,
            },
          };
        } catch (err) {
          if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
            Object.assign(primary, prevPrimary);
            duplicates.forEach((d, idx) => Object.assign(d, prevDups[idx]));
            erp.applications = prevApps;
            erp.payments = prevPayments;
            erp.documents = prevDocs;
            erp.refunds = prevRefunds;
            erp.deliveries = prevDeliveries;
            if (cscStore && prevCscSnap) cscStore.hydrateSnapshot(prevCscSnap);
          }
          throw err;
        }
      },
    });

    if (idempReplay) {
      return ok(res, mergeResult, `Merge into ${primaryCustomerId} already completed (idempotent replay).`, 200);
    }
    return ok(
      res,
      mergeResult,
      `Merged ${mergeResult.mergedDuplicateIds.length} duplicate customer(s) into ${primaryCustomerId}.`
    );
  }));

  // Bulk Customer CSV/Excel Import (Preview & Commit)
  app.post('/api/erp/customers/bulk-import', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'customers', 'ADD');
    if (!actor) return;

    const { rows, commit } = req.body ?? {};
    if (!Array.isArray(rows) || rows.length === 0) {
      return fail(res, 'Rows array is required for customer bulk import.', 422);
    }

    const { duplicate, result } = await executeIdempotentMutation({
      req,
      res,
      scope: 'erp:customers:bulk-import',
      actorUserId: actor.userId,
      lockKey: 'erp:customers:create',
      run: async () => {
        const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
        const prevCustomersLen = erp.customers.length;
        const preview = [];
        const createdIds: string[] = [];
        const createdRecords: ErpCustomer[] = [];

        try {
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i] ?? {};
            const fullName = sanitizeText(String(r.fullName ?? ''));
            const mobile = sanitizeText(String(r.mobile ?? ''));
            const village = sanitizeText(String(r.village ?? ''));
            const norm = normalizePhone(mobile);

            const rowErrors: string[] = [];
            if (fullName.length < 2) rowErrors.push('Full Name missing');
            if (norm.length < 10) rowErrors.push('Invalid 10-digit Mobile');
            if (village.length < 2) rowErrors.push('Village missing');
            if (
              norm.length >= 10 &&
              erp.customers.some((c) => !c.deletedAt && normalizePhone(c.mobile) === norm)
            ) {
              rowErrors.push('Duplicate mobile already exists');
            }

            preview.push({
              rowNumber: i + 1,
              fullName,
              mobile,
              village,
              valid: rowErrors.length === 0,
              errors: rowErrors,
            });

            if (commit === true && rowErrors.length === 0) {
              const customerId = await p3.docSequence.allocateNext('CUSTOMER', 'MCC');
              const referenceNo = `MCR-${customerId.replace(/^MCC-/, '')}`;
              const now = new Date().toISOString();
              const bulkCustomer: ErpCustomer = {
                id: erp.nextNumericId('customer'),
                customerId,
                referenceNo,
                fullName,
                fatherOrHusbandName: sanitizeText(String(r.fatherOrHusbandName ?? '')),
                dob: sanitizeText(String(r.dob ?? '')),
                gender: 'Male',
                mobile,
                whatsapp: sanitizeText(String(r.whatsapp ?? mobile)),
                email: sanitizeText(String(r.email ?? '')),
                village,
                postOffice: sanitizeText(String(r.postOffice ?? '')),
                policeStation: sanitizeText(String(r.policeStation ?? '')),
                district: sanitizeText(String(r.district ?? 'Murshidabad')),
                country: sanitizeText(String(r.country ?? 'India')) || 'India',
                pinCode: sanitizeText(String(r.pinCode ?? '')),
                presentAddress: `${village}, ${sanitizeText(String(r.district ?? 'Murshidabad'))}`,
                permanentAddress: `${village}, ${sanitizeText(String(r.district ?? 'Murshidabad'))}`,
                sameAsPresent: true,
                segment: 'Individual',
                crmTag: 'New',
                status: 'Active',
                verificationStatus: 'Unverified',
                mobileOtpVerifiedAt: null,
                consents: DEFAULT_CONSENT_DEFINITIONS.map((def) => ({
                  category: def.category,
                  label: def.label,
                  granted: false,
                  recordedAt: null,
                  recordedBy: actor.userId,
                  verificationMethod: 'Not Set',
                })),
                consentHistory: [],
                contactHistory: [],
                notesAndFollowUps: [],
                statusHistory: [],
                referralCode: generateCustomerReferralCode(customerId),
                referredByCustomerId: null,
                referralCodeUsed: null,
                referredAt: null,
                referralLocked: false,
                isArchived: false,
                deletedAt: null,
                createdBy: actor.userId,
                createdAt: now,
                updatedAt: now,
              };
              erp.customers.unshift(bulkCustomer);
              createdRecords.push(bulkCustomer);
              createdIds.push(customerId);
            }
          }

          for (const rec of createdRecords) {
            await commitRecordRevision({
              req,
              collection: 'erp_customers',
              docId: rec.customerId,
              record: rec as unknown as Record<string, unknown>,
              actorUserId: actor.userId,
              requireExpectedIfExisting: false,
            });
          }

          return {
            mode: commit === true ? 'COMMITTED' : 'PREVIEW',
            totalRows: rows.length,
            validCount: preview.filter((p) => p.valid).length,
            invalidCount: preview.filter((p) => !p.valid).length,
            createdIds,
            preview,
          };
        } catch (err) {
          if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
            if (erp.customers.length > prevCustomersLen && createdIds.length > 0) {
              const idSet = new Set(createdIds);
              erp.customers = erp.customers.filter((c) => !idSet.has(c.customerId));
            }
            p3.docSequence.restoreState(prevDocSeqState);
          }
          throw err;
        }
      },
    });

    if (duplicate) {
      return ok(res, result, `Bulk import already processed (idempotent replay).`, 200);
    }
    return ok(
      res,
      result,
      commit === true
        ? `Imported ${result.createdIds.length} valid customer(s).`
        : 'Bulk import validation preview ready.'
    );
  }));

  // ==========================================================================
  // 2. SERVICE CATEGORIES, SUBCATEGORIES, CATALOG, DYNAMIC FORM BUILDER & SLA
  // ==========================================================================
  const parseNonNegativeAmount = (raw: unknown, fallback = 0): number | null => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) return null;
    return Math.round(num * 100) / 100;
  };

  const sanitizeFormFields = (rawFields: unknown[]): DynamicFormFieldDef[] => {
    return rawFields.map((raw, idx) => {
      const f = (raw && typeof raw === 'object' ? raw : {}) as Partial<DynamicFormFieldDef>;
      const rawKey = sanitizeText(String(f.fieldKey || f.label || `field_${idx + 1}`))
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const validTypes = new Set([
        'short_text',
        'long_text',
        'number',
        'date',
        'mobile',
        'email',
        'dropdown',
        'radio',
        'checkbox',
        'multi_select',
        'file_upload',
        'aadhaar',
        'pan',
        'address',
        'yes_no',
      ]);
      const fieldType = validTypes.has(String(f.fieldType))
        ? (f.fieldType as DynamicFormFieldDef['fieldType'])
        : 'short_text';
      const cleaned: DynamicFormFieldDef = {
        fieldKey: rawKey || `field_${idx + 1}`,
        label: sanitizeText(String(f.label || `Field ${idx + 1}`)).slice(0, 120),
        fieldType,
        required: Boolean(f.required),
        displayOrder:
          f.displayOrder !== undefined && Number.isFinite(Number(f.displayOrder))
            ? Number(f.displayOrder)
            : idx + 1,
        enabled: f.enabled !== false,
      };
      if (f.description) cleaned.description = sanitizeText(String(f.description)).slice(0, 240);
      if (f.defaultValue) cleaned.defaultValue = sanitizeText(String(f.defaultValue)).slice(0, 120);
      if (Array.isArray(f.options)) {
        const opts = f.options.map((o) => sanitizeText(String(o))).filter(Boolean);
        if (opts.length > 0) cleaned.options = opts;
      }
      if (f.minLength !== undefined && Number.isFinite(Number(f.minLength))) cleaned.minLength = Number(f.minLength);
      if (f.maxLength !== undefined && Number.isFinite(Number(f.maxLength))) cleaned.maxLength = Number(f.maxLength);
      if (f.minValue !== undefined && Number.isFinite(Number(f.minValue))) cleaned.minValue = Number(f.minValue);
      if (f.maxValue !== undefined && Number.isFinite(Number(f.maxValue))) cleaned.maxValue = Number(f.maxValue);
      return cleaned;
    });
  };

  const sanitizeRequiredDocuments = (rawDocs: unknown[]): ServiceRequiredDocumentDef[] => {
    const allowedFmtSet = new Set(['PDF', 'JPG', 'JPEG', 'PNG']);
    return rawDocs.slice(0, 30).map((raw, idx) => {
      const d = (raw && typeof raw === 'object' ? raw : {}) as Partial<ServiceRequiredDocumentDef>;
      const label = sanitizeText(String(d.label || `Document ${idx + 1}`)).slice(0, 120);
      const rawKey = sanitizeText(String(d.docKey || label || `doc_${idx + 1}`))
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const rawFormats = Array.isArray(d.allowedFormats)
        ? d.allowedFormats
            .map((fmt) => String(fmt).toUpperCase())
            .filter((fmt): fmt is 'PDF' | 'JPG' | 'JPEG' | 'PNG' => allowedFmtSet.has(fmt))
        : [];
      return {
        docKey: rawKey || `doc_${idx + 1}`,
        label: label || `Document ${idx + 1}`,
        category: sanitizeText(String(d.category || 'Identity / Support')).slice(0, 80),
        required: d.required !== false,
        allowMultiple: Boolean(d.allowMultiple),
        allowedFormats: rawFormats.length > 0 ? rawFormats : ['PDF', 'JPG', 'JPEG', 'PNG'],
        maxSizeMb:
          d.maxSizeMb !== undefined && Number.isFinite(Number(d.maxSizeMb))
            ? Math.min(25, Math.max(1, Number(d.maxSizeMb)))
            : 10,
        instructions: sanitizeText(String(d.instructions || 'Upload clear readable scan.')).slice(0, 300),
        enabled: d.enabled !== false,
      };
    });
  };

  const VALID_RULE_TRIGGERS = new Set([
    'APPLICATION_CREATED',
    'APPLICATION_SUBMITTED',
    'STATUS_CHANGED',
    'DOCUMENT_UPLOADED',
    'DOCUMENT_VERIFIED',
    'DOCUMENT_REJECTED',
    'PAYMENT_RECEIVED',
    'PAYMENT_PENDING',
    'FOLLOWUP_DUE',
    'SLA_WARNING',
    'SLA_BREACH',
    'APPLICATION_COMPLETED',
    'DELIVERY_READY',
    'REFUND_PROCESSED',
  ]);

  const VALID_RULE_ACTIONS = new Set([
    'ASSIGN_STAFF',
    'ASSIGN_COUNTER',
    'CREATE_FOLLOWUP',
    'CREATE_REMINDER',
    'GENERATE_NOTIFICATION',
    'ESCALATE_INTERNAL',
    'GENERATE_REF_NO',
  ]);

  const sanitizeAutomationRules = (
    rawRules: unknown[],
    existingRules: ErpService['automationRules'] = []
  ): ErpService['automationRules'] => {
    return rawRules.slice(0, 20).map((raw, idx) => {
      const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<ErpService['automationRules'][number]>;
      const id = sanitizeText(String(r.id || `AUTO-RULE-${idx + 1}`)).slice(0, 64) || `AUTO-RULE-${idx + 1}`;
      const prior = existingRules.find((er) => er.id === id);
      const trigger = VALID_RULE_TRIGGERS.has(String(r.trigger))
        ? (r.trigger as ErpService['automationRules'][number]['trigger'])
        : 'APPLICATION_SUBMITTED';
      const actionType = VALID_RULE_ACTIONS.has(String(r.actionType))
        ? (r.actionType as ErpService['automationRules'][number]['actionType'])
        : 'GENERATE_NOTIFICATION';
      return {
        id,
        name: sanitizeText(String(r.name || `Automation Rule ${idx + 1}`)).slice(0, 120),
        trigger,
        conditionStatus: r.conditionStatus || 'ANY',
        actionType,
        actionParam: sanitizeText(String(r.actionParam || '')).slice(0, 120),
        enabled: r.enabled !== false,
        versionNo: Number(r.versionNo ?? prior?.versionNo ?? 1),
        executionCount: Number(prior?.executionCount ?? r.executionCount ?? 0),
        lastRunAt: prior?.lastRunAt ?? r.lastRunAt ?? null,
        lastError: prior?.lastError ?? r.lastError ?? null,
      };
    });
  };

  const sanitizeSlaConfig = (
    rawSla: Record<string, unknown> | undefined,
    base?: ErpService['sla']
  ): ErpService['sla'] => {
    const fallback: ErpService['sla'] = base ?? {
      processingMode: 'FIXED',
      expectedDays: 3,
      minDays: 1,
      maxDays: 5,
      dayType: 'WORKING',
      excludeHolidays: true,
      startEvent: 'ON_SUBMIT',
      pauseOnStatuses: ['Pending Customer', 'Pending Office', 'On Hold'],
      warningThresholdPct: 75,
      breachThresholdHours: 72,
      escalateToManagerAtWarning: true,
      escalateToAdminAtBreach: true,
    };
    if (!rawSla || typeof rawSla !== 'object') return { ...fallback };
    const expectedDays =
      rawSla.expectedDays !== undefined && Number.isFinite(Number(rawSla.expectedDays))
        ? Math.max(1, Math.round(Number(rawSla.expectedDays)))
        : fallback.expectedDays;
    const minDays =
      rawSla.minDays !== undefined && Number.isFinite(Number(rawSla.minDays))
        ? Math.max(1, Math.round(Number(rawSla.minDays)))
        : fallback.minDays;
    const maxDays =
      rawSla.maxDays !== undefined && Number.isFinite(Number(rawSla.maxDays))
        ? Math.max(minDays, Math.round(Number(rawSla.maxDays)))
        : Math.max(minDays, fallback.maxDays);
    const pauseOnStatuses = Array.isArray(rawSla.pauseOnStatuses)
      ? (rawSla.pauseOnStatuses.map(String) as ErpApplicationStatus[])
      : fallback.pauseOnStatuses;
    return {
      processingMode: rawSla.processingMode === 'RANGE' ? 'RANGE' : rawSla.processingMode === 'FIXED' ? 'FIXED' : fallback.processingMode,
      expectedDays,
      minDays,
      maxDays,
      dayType: rawSla.dayType === 'CALENDAR' ? 'CALENDAR' : rawSla.dayType === 'WORKING' ? 'WORKING' : fallback.dayType,
      excludeHolidays:
        rawSla.excludeHolidays !== undefined ? Boolean(rawSla.excludeHolidays) : fallback.excludeHolidays,
      startEvent: rawSla.startEvent === 'ON_ASSIGN' ? 'ON_ASSIGN' : rawSla.startEvent === 'ON_SUBMIT' ? 'ON_SUBMIT' : fallback.startEvent,
      pauseOnStatuses: pauseOnStatuses.length > 0 ? pauseOnStatuses : ['Pending Customer', 'Pending Office', 'On Hold'],
      warningThresholdPct:
        rawSla.warningThresholdPct !== undefined && Number.isFinite(Number(rawSla.warningThresholdPct))
          ? Math.min(99, Math.max(10, Math.round(Number(rawSla.warningThresholdPct))))
          : fallback.warningThresholdPct,
      breachThresholdHours:
        rawSla.breachThresholdHours !== undefined && Number.isFinite(Number(rawSla.breachThresholdHours))
          ? Math.max(1, Math.round(Number(rawSla.breachThresholdHours)))
          : fallback.breachThresholdHours,
      escalateToManagerAtWarning:
        rawSla.escalateToManagerAtWarning !== undefined
          ? Boolean(rawSla.escalateToManagerAtWarning)
          : fallback.escalateToManagerAtWarning,
      escalateToAdminAtBreach:
        rawSla.escalateToAdminAtBreach !== undefined
          ? Boolean(rawSla.escalateToAdminAtBreach)
          : fallback.escalateToAdminAtBreach,
    };
  };

  const buildSlaSummary = (sla: ErpService['sla']): string => {
    const dur = sla.processingMode === 'RANGE' ? `${sla.minDays}-${sla.maxDays}d` : `${sla.expectedDays}d`;
    return `${sla.processingMode} ${dur} (${sla.dayType}, ${sla.startEvent}, hol:${sla.excludeHolidays ? 'excl' : 'incl'})`;
  };

  app.post('/api/erp/services/sync-catalog', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const restoreDeleted = Boolean(req.body?.restoreDeleted);
    const prevServiceIds = new Set(erp.services.map((s) => s.serviceId));
    erp.syncCatalog675(actor.userId, { restoreDeleted });
    for (const svc of erp.services) {
      if (!svc.deletedAt && !prevServiceIds.has(svc.serviceId)) {
        req.app?.locals?.unifiedServicesStore?.syncFromErpService?.(svc, actor.userId);
      }
    }
    if (restoreDeleted) {
      const firestore = getFirebaseAdminFirestore();
      if (firestore) {
        const snap = await firestore.collection('deleted_services').get();
        if (!snap.empty) {
          const batch = firestore.batch();
          snap.forEach((d) => batch.delete(d.ref));
          await assertRequiredAdminFirestoreWrite('Catalog deleted_services batch delete', () =>
            batch.commit()
          );
        }
      }
    }
    const activeServices = erp.services.filter((s) => !s.deletedAt);
    const sortedCodes = [...activeServices]
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id))
      .map((s) => s.serviceCode);
    const codeRange =
      sortedCodes.length > 0
        ? `${sortedCodes[0]} to ${sortedCodes[sortedCodes.length - 1]}`
        : 'MC2627SRV-001';
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'SYNC_675_CATALOG',
      newValue: `${erp.serviceCategories.length} categories, ${erp.serviceSubcategories.length} subcategories, ${activeServices.length} services (${codeRange})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_CATALOG_SYNCED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Synced master catalog: ${erp.serviceCategories.length} categories, ${erp.serviceSubcategories.length} subcategories, ${activeServices.length} services.`,
    });
    return ok(
      res,
      {
        categoriesCount: erp.serviceCategories.length,
        subcategoriesCount: erp.serviceSubcategories.length,
        servicesCount: activeServices.length,
        codeRange,
        legacyRemovedCount: 0,
      },
      `Synced ${activeServices.length} services (${codeRange}) across ${erp.serviceCategories.length} categories.`
    );
  }));

  app.post('/api/erp/services/cleanup-duplicates', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const result = erp.deduplicateServicesByName();
    if (result.removedCount > 0) {
      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'CLEANUP_DUPLICATE_SERVICES',
        newValue: `Removed ${result.removedCount} duplicate service(s), kept ${result.keptCount} master record(s)`,
        ipAddress: getIp(req),
      });
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'SERVICE_DUPLICATES_CLEANED',
        result: 'SUCCESS',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Cleaned ${result.removedCount} same-name duplicate service(s): ${result.removedCodes.join(', ')}.`,
      });
    }
    const serialMap = erp.getActiveServiceSerialMap();
    const services = erp.services
      .filter((s) => !s.deletedAt)
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id)
      .map((s) => erp.withServiceSerial(s, serialMap));
    return ok(
      res,
      { ...result, services },
      result.removedCount > 0
        ? `Removed ${result.removedCount} duplicate service(s); ${result.keptCount} unique service(s) kept.`
        : 'No duplicate service names found.'
    );
  });

  app.post('/api/erp/services/audit-log', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canWriteServiceAudit =
      actor.role !== 'CUSTOMER' &&
      (securityStore.hasPermission(actor, 'services', 'ADD') ||
        securityStore.hasPermission(actor, 'services', 'EDIT') ||
        securityStore.isMasterAdminUser(actor));
    if (!canWriteServiceAudit) {
      return fail(res, 'Forbidden: services.ADD or services.EDIT permission required to record service catalog audits.', 403);
    }
    const summary = sanitizeText(String(req.body?.summary || 'Service catalog audit')).slice(0, 400);
    const rawEventType = sanitizeText(String(req.body?.eventType || 'SERVICE_CATALOG_SYNCED')).slice(0, 80);
    const allowedServiceEvents: ReadonlySet<SecurityLogRecord['eventType']> = new Set([
      'SERVICE_CREATED',
      'SERVICE_UPDATED',
      'SERVICE_DELETED',
      'SERVICE_CATEGORY_CHANGED',
      'SERVICE_FORM_PUBLISHED',
      'SERVICE_CATALOG_SYNCED',
      'SERVICE_DUPLICATES_CLEANED',
    ]);
    const eventType: SecurityLogRecord['eventType'] = allowedServiceEvents.has(
      rawEventType as SecurityLogRecord['eventType']
    )
      ? (rawEventType as SecurityLogRecord['eventType'])
      : 'SERVICE_CATALOG_SYNCED';
    const logEntry = securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType,
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary,
    });
    return ok(res, logEntry, 'Service audit log recorded.', 201);
  });

  app.get('/api/erp/service-categories', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'VIEW');
    if (!actor) return;
    const sorted = [...erp.serviceCategories].sort(
      (a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id)
    );
    return ok(res, sorted);
  });

  app.post('/api/erp/service-categories', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'ADD');
    if (!actor) return;
    const { name, description, displayOrder } = req.body ?? {};
    if (!name || String(name).trim().length < 2) {
      return fail(res, 'Category name must be at least 2 characters.', 422);
    }
    const cleanName = sanitizeText(String(name));
    const existing = erp.serviceCategories.find(
      (c) => c.name.toLowerCase() === cleanName.toLowerCase()
    );
    if (existing) {
      return fail(res, 'Service Category name already exists.', 409);
    }

    const id = erp.nextNumericId('category');
    const now = new Date().toISOString();
    let seqNum = id;
    let code = `CAT-${String(seqNum).padStart(2, '0')}`;
    while (erp.serviceCategories.some((c) => c.code === code) || erp.deletedCategoryCodes.has(code)) {
      seqNum += 1;
      code = `CAT-${String(seqNum).padStart(2, '0')}`;
    }

    const cat = {
      id,
      code,
      name: cleanName,
      description: sanitizeText(String(description ?? '')),
      displayOrder:
        displayOrder !== undefined && Number.isFinite(Number(displayOrder))
          ? Number(displayOrder)
          : erp.serviceCategories.length + 1,
      status: 'active' as const,
      proposedBy: actor.userId,
      approvedBy: actor.userId,
      createdBy: actor.userId,
      updatedBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    erp.serviceCategories.push(cat);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CREATE_CATEGORY',
      newValue: `${cat.code} (${cat.name})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_CATEGORY_CHANGED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Created Service Category ${cat.code} (${cat.name}).`,
    });
    return ok(res, cat, `Service Category "${cat.name}" created.`, 201);
  });

  app.put('/api/erp/service-categories/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const catId = Number(req.params.id);
    const cat = erp.serviceCategories.find((c) => c.id === catId);
    if (!cat) return fail(res, 'Category not found.', 404);

    const b = req.body ?? {};
    const now = new Date().toISOString();
    if (typeof b.name === 'string') {
      const cleanName = sanitizeText(b.name);
      if (cleanName.length < 2) {
        return fail(res, 'Category name must be at least 2 characters.', 422);
      }
      const dup = erp.serviceCategories.find(
        (c) => c.id !== catId && c.name.toLowerCase() === cleanName.toLowerCase()
      );
      if (dup) {
        return fail(res, 'Another Service Category already uses this name.', 409);
      }
      cat.name = cleanName;
      for (const sub of erp.serviceSubcategories) {
        if (sub.categoryId === cat.id) sub.categoryName = cleanName;
      }
      for (const svc of erp.services) {
        if (svc.categoryId === cat.id) svc.categoryName = cleanName;
      }
    }
    if (typeof b.description === 'string') cat.description = sanitizeText(b.description);
    if (b.displayOrder !== undefined && Number.isFinite(Number(b.displayOrder))) {
      cat.displayOrder = Number(b.displayOrder);
    }
    if (['active', 'pending_approval', 'archived'].includes(String(b.status))) {
      cat.status = b.status;
    }
    cat.updatedBy = actor.userId;
    cat.updatedAt = now;

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'UPDATE_CATEGORY',
      newValue: `${cat.code} (${cat.name})`,
      ipAddress: getIp(req),
    });
    return ok(res, cat, `Service Category "${cat.name}" updated.`);
  });

  app.delete('/api/erp/service-categories/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'DELETE');
    if (!actor) return;
    const catId = Number(req.params.id);
    const idx = erp.serviceCategories.findIndex((c) => c.id === catId);
    if (idx === -1) return fail(res, 'Category not found.', 404);

    const hasSubcategories = erp.serviceSubcategories.some((sc) => sc.categoryId === catId);
    const hasServices = erp.services.some((s) => s.categoryId === catId && !s.deletedAt);
    if (hasSubcategories || hasServices) {
      return fail(
        res,
        'Cannot delete category while subcategories or services are linked to it. Remove or reassign them first.',
        409
      );
    }

    const removed = erp.serviceCategories.splice(idx, 1)[0];
    erp.deletedCategoryCodes.add(removed.code);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'DELETE_CATEGORY',
      newValue: `${removed.code} (${removed.name})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_CATEGORY_CHANGED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Deleted Service Category ${removed.code} (${removed.name}).`,
    });
    return ok(res, { deleted: true, id: removed.id }, `Category "${removed.name}" deleted permanently.`);
  });

  app.post('/api/erp/service-categories/:id/approve', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'APPROVE');
    if (!actor) return;
    const cat = erp.serviceCategories.find((c) => c.id === Number(req.params.id));
    if (!cat) return fail(res, 'Category not found.', 404);
    cat.status = req.body?.action === 'ARCHIVE' ? 'archived' : 'active';
    cat.approvedBy = actor.userId;
    cat.updatedBy = actor.userId;
    cat.updatedAt = new Date().toISOString();
    return ok(res, cat, `Category "${cat.name}" updated to ${cat.status}.`);
  });

  app.get('/api/erp/service-subcategories', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canView =
      securityStore.hasPermission(actor, 'services', 'VIEW') ||
      securityStore.hasPermission(actor, 'applications', 'VIEW') ||
      securityStore.hasPermission(actor, 'appointments', 'VIEW');
    if (!canView) {
      return fail(res, 'Forbidden: Missing services.VIEW permission.', 403);
    }
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : null;
    const list = erp.serviceSubcategories
      .filter((sc) => (categoryId ? sc.categoryId === categoryId : true))
      .sort((a, b) => a.categoryId - b.categoryId || a.displayOrder - b.displayOrder || a.id - b.id);
    return ok(res, list);
  });

  app.post('/api/erp/service-subcategories', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'ADD');
    if (!actor) return;
    const b = req.body ?? {};
    const categoryId = Number(b.categoryId);
    const parentCat = erp.serviceCategories.find((c) => c.id === categoryId);
    if (!parentCat) {
      return fail(res, 'Valid parent Category ID is required.', 422);
    }
    const cleanName = sanitizeText(String(b.name ?? ''));
    if (cleanName.length < 2) {
      return fail(res, 'Subcategory name must be at least 2 characters.', 422);
    }
    const dup = erp.serviceSubcategories.find(
      (sc) => sc.categoryId === categoryId && sc.name.toLowerCase() === cleanName.toLowerCase()
    );
    if (dup) {
      return fail(res, `Subcategory "${cleanName}" already exists under ${parentCat.name}.`, 409);
    }

    const id = erp.nextNumericId('subcategory');
    const now = new Date().toISOString();
    const countInCat = erp.serviceSubcategories.filter((sc) => sc.categoryId === categoryId).length + 1;
    let code = `SUB-${String(categoryId).padStart(2, '0')}-${String(countInCat).padStart(2, '0')}`;
    while (erp.serviceSubcategories.some((sc) => sc.code === code)) {
      code = `SUB-${String(categoryId).padStart(2, '0')}-${String(id).padStart(3, '0')}`;
    }

    const created = {
      id,
      code,
      categoryId: parentCat.id,
      categoryName: parentCat.name,
      name: cleanName,
      description: sanitizeText(String(b.description ?? '')),
      displayOrder:
        b.displayOrder !== undefined && Number.isFinite(Number(b.displayOrder))
          ? Number(b.displayOrder)
          : countInCat,
      status: 'active' as const,
      createdBy: actor.userId,
      updatedBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    erp.serviceSubcategories.push(created);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CREATE_SUBCATEGORY',
      newValue: `${created.code} (${created.name})`,
      ipAddress: getIp(req),
    });
    return ok(res, created, `Subcategory "${created.name}" created.`, 201);
  });

  app.put('/api/erp/service-subcategories/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const subId = Number(req.params.id);
    const sub = erp.serviceSubcategories.find((sc) => sc.id === subId);
    if (!sub) return fail(res, 'Subcategory not found.', 404);

    const b = req.body ?? {};
    const targetCategoryId = b.categoryId !== undefined ? Number(b.categoryId) : sub.categoryId;
    const parentCat = erp.serviceCategories.find((c) => c.id === targetCategoryId);
    if (!parentCat) {
      return fail(res, 'Valid parent Category ID is required.', 422);
    }

    if (typeof b.name === 'string') {
      const cleanName = sanitizeText(b.name);
      if (cleanName.length < 2) {
        return fail(res, 'Subcategory name must be at least 2 characters.', 422);
      }
      const dup = erp.serviceSubcategories.find(
        (sc) =>
          sc.id !== subId &&
          sc.categoryId === parentCat.id &&
          sc.name.toLowerCase() === cleanName.toLowerCase()
      );
      if (dup) {
        return fail(res, `Subcategory "${cleanName}" already exists under ${parentCat.name}.`, 409);
      }
      sub.name = cleanName;
    }

    sub.categoryId = parentCat.id;
    sub.categoryName = parentCat.name;
    if (typeof b.description === 'string') sub.description = sanitizeText(b.description);
    if (b.displayOrder !== undefined && Number.isFinite(Number(b.displayOrder))) {
      sub.displayOrder = Number(b.displayOrder);
    }
    if (['active', 'archived'].includes(String(b.status))) {
      sub.status = b.status;
    }
    sub.updatedBy = actor.userId;
    sub.updatedAt = new Date().toISOString();

    for (const svc of erp.services) {
      if (svc.subcategoryId === sub.id) {
        svc.subcategoryName = sub.name;
        svc.categoryId = parentCat.id;
        svc.categoryName = parentCat.name;
      }
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'UPDATE_SUBCATEGORY',
      newValue: `${sub.code} (${sub.name})`,
      ipAddress: getIp(req),
    });
    return ok(res, sub, `Subcategory "${sub.name}" updated.`);
  });

  app.delete('/api/erp/service-subcategories/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'DELETE');
    if (!actor) return;
    const subId = Number(req.params.id);
    const idx = erp.serviceSubcategories.findIndex((sc) => sc.id === subId);
    if (idx === -1) return fail(res, 'Subcategory not found.', 404);

    const hasServices = erp.services.some((s) => s.subcategoryId === subId && !s.deletedAt);
    if (hasServices) {
      return fail(
        res,
        'Cannot delete subcategory while services are linked to it. Reassign or remove linked services first.',
        409
      );
    }

    const removed = erp.serviceSubcategories.splice(idx, 1)[0];
    erp.deletedSubcategoryCodes.add(removed.code);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'DELETE_SUBCATEGORY',
      newValue: `${removed.code} (${removed.name})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_CATEGORY_CHANGED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Deleted Service Subcategory ${removed.code} (${removed.name}).`,
    });
    return ok(res, { deleted: true, id: removed.id }, `Subcategory "${removed.name}" deleted permanently.`);
  });

  app.get('/api/erp/services', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'VIEW');
    if (!actor) return;

    const includeDeleted = String(req.query.includeDeleted ?? '') === 'true';
    const categoryIdFilter = req.query.categoryId ? Number(req.query.categoryId) : null;
    const subcategoryIdFilter = req.query.subcategoryId ? Number(req.query.subcategoryId) : null;
    const statusFilter = String(req.query.status ?? '').trim();
    const search = String(req.query.q ?? '').trim().toLowerCase();

    const serialMap = erp.getActiveServiceSerialMap();

    const appCountByService = new Map<string, number>();
    for (const a of erp.applications) {
      if (a.archivedAt) continue;
      appCountByService.set(a.serviceId, (appCountByService.get(a.serviceId) ?? 0) + 1);
    }

    const list = erp.services
      .filter((s) => (includeDeleted ? true : !s.deletedAt))
      .map((s) => {
        const linkedCard = cscStore ? cscStore.resolvePvcCardTypeForService(s) : undefined;
        if (linkedCard && !linkedCard.active) {
          return {
            ...s,
            pvcCardTypeId: s.pvcCardTypeId || linkedCard.id,
            status: 'Inactive' as const,
            availability: 'Unavailable' as const,
          };
        }
        if (linkedCard && !s.pvcCardTypeId) {
          return { ...s, pvcCardTypeId: linkedCard.id };
        }
        return s;
      })
      .filter((s) => (categoryIdFilter ? s.categoryId === categoryIdFilter : true))
      .filter((s) => (subcategoryIdFilter ? s.subcategoryId === subcategoryIdFilter : true))
      .filter((s) => (statusFilter ? s.status === statusFilter : true))
      .filter((s) => {
        if (!search) return true;
        const serialNo = serialMap.get(s.serviceId) ?? '';
        return (
          s.name.toLowerCase().includes(search) ||
          s.serviceCode.toLowerCase().includes(search) ||
          s.serviceId.toLowerCase().includes(search) ||
          serialNo.includes(search) ||
          s.categoryName.toLowerCase().includes(search) ||
          (s.subcategoryName || '').toLowerCase().includes(search)
        );
      })
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id)
      .map((s) => ({
        ...erp.withServiceSerial(s, serialMap),
        applicationCount: appCountByService.get(s.serviceId) ?? 0,
      }));

    return ok(res, list);
  });

  app.post('/api/erp/services', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'ADD');
    if (!actor) return;

    const b = req.body ?? {};
    const name = sanitizeText(String(b.name ?? ''));
    if (name.length < 2) {
      return fail(res, 'Service name must be at least 2 characters.', 422);
    }

    const category = erp.serviceCategories.find((c) => c.id === Number(b.categoryId));
    if (!category) {
      return fail(res, 'Valid Category is required.', 422);
    }

    let subcategory: ServiceSubcategory | undefined;
    if (b.subcategoryId !== undefined && b.subcategoryId !== null && b.subcategoryId !== '') {
      subcategory = erp.serviceSubcategories.find(
        (sc) => sc.id === Number(b.subcategoryId) && sc.categoryId === category.id
      );
      if (!subcategory) {
        return fail(res, 'Selected Subcategory does not belong to the chosen Category.', 422);
      }
    } else {
      subcategory = erp.serviceSubcategories.find((sc) => sc.categoryId === category.id);
    }

    const normNewName = normalizeServiceName(name);
    const dup = erp.services.find(
      (s) => !s.deletedAt && normalizeServiceName(s.name) === normNewName
    );
    if (dup) {
      return fail(
        res,
        `Service "${name}" already exists (${dup.serviceCode} · ${dup.categoryName}). Duplicate service names are not allowed.`,
        409
      );
    }

    const serviceChargeInput = b.serviceCharge !== undefined ? b.serviceCharge : b.customerCharge;
    const serviceCharge = parseNonNegativeAmount(serviceChargeInput, 0);
    const serviceCost = parseNonNegativeAmount(b.serviceCost, 0);
    const govtFee = parseNonNegativeAmount(b.govtFee, 0);
    const additionalCharges = parseNonNegativeAmount(b.additionalCharges, 0);

    if (
      serviceCharge === null ||
      serviceCost === null ||
      govtFee === null ||
      additionalCharges === null
    ) {
      return fail(res, 'Service charge, service cost, government fee, and additional charges must be valid numbers >= 0.', 422);
    }

    const totalCustomerCharge = Math.round((serviceCharge + govtFee + additionalCharges) * 100) / 100;
    const profitAmount = Math.round((serviceCharge + additionalCharges - serviceCost) * 100) / 100;

    // Server-side transactional MC{FY}SRV-{NNN} code generation (never reuse, read-only after generation)
    const allocated = await erp.allocateNextServiceCode(
      typeof b.financialYearCode === 'string' ? b.financialYearCode : undefined
    );
    let serviceId = await p3.docSequence.allocateNext('SERVICE', 'MCS');
    while (erp.services.some((s) => s.serviceId === serviceId)) {
      serviceId = await p3.docSequence.allocateNext('SERVICE', 'MCS');
    }
    const now = new Date().toISOString();
    const rawFields = Array.isArray(b.fields) && b.fields.length > 0
      ? b.fields
      : [
          {
            fieldKey: 'applicant_name',
            label: 'Applicant Full Name',
            fieldType: 'short_text',
            required: true,
            displayOrder: 1,
            enabled: true,
          },
          {
            fieldKey: 'applicant_mobile',
            label: 'Mobile Number',
            fieldType: 'mobile',
            required: true,
            displayOrder: 2,
            enabled: true,
          },
          {
            fieldKey: 'applicant_notes',
            label: 'Applicant Details / Request Notes',
            fieldType: 'long_text',
            required: false,
            displayOrder: 3,
            enabled: true,
          },
        ];
    const fields = sanitizeFormFields(rawFields);

    const requiredDocs = Array.isArray(b.requiredDocuments)
      ? sanitizeRequiredDocuments(b.requiredDocuments)
      : [];

    const automationRules = Array.isArray(b.automationRules)
      ? sanitizeAutomationRules(b.automationRules)
      : [];

    const serviceInstructions = sanitizeText(
      String(
        b.serviceInstructions ??
          b.termsAndConditions ??
          'MUN COMPUTER provides private filing & digital assistance; statutory outcomes are governed by respective authorities.'
      )
    );

    const status = (
      ['Active', 'Inactive', 'Temporarily Suspended', 'Archived'].includes(String(b.status))
        ? b.status
        : 'Active'
    ) as ErpService['status'];
    const availability = (
      ['Available', 'Unavailable'].includes(String(b.availability))
        ? b.availability
        : status === 'Active'
          ? 'Available'
          : 'Unavailable'
    ) as ErpService['availability'];

    const activeCount = erp.services.filter((s) => !s.deletedAt).length;

    const created: ErpService = {
      id: erp.nextNumericId('service'),
      serviceId,
      serviceCode: allocated.serviceCode,
      name,
      categoryId: category.id,
      categoryName: category.name,
      subcategoryId: subcategory?.id,
      subcategoryName: subcategory?.name,
      description: sanitizeText(String(b.description ?? '')),
      serviceCharge,
      serviceCost,
      govtFee,
      additionalCharges,
      totalCustomerCharge,
      customerCharge: totalCustomerCharge,
      profitAmount,
      status,
      availability,
      serviceInstructions,
      termsAndConditions: serviceInstructions,
      displayOrder:
        b.displayOrder !== undefined && Number.isFinite(Number(b.displayOrder))
          ? Number(b.displayOrder)
          : activeCount + 1,
      sla: sanitizeSlaConfig(b.sla),
      requiredDocuments: requiredDocs,
      currentFormVersion: 1,
      formVersions: [
        {
          versionNo: 1,
          publishedAt: now,
          publishedBy: actor.userId,
          status: 'published',
          fields,
        },
      ],
      automationRules,
      processingTimeHistory: [],
      deletedAt: null,
      createdBy: actor.userId,
      updatedBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    erp.services.push(created);
    if (normNewName) {
      erp.deletedServiceNames.delete(normNewName);
    }
    erp.reindexServiceDisplayOrder();

    // Keep Phase 03 Service Rate catalog synchronized
    p3.serviceRates.push({
      id: p3.serviceRates.length + 1,
      serviceCode: created.serviceCode,
      serviceName: created.name,
      category: created.categoryName,
      customerCharge: created.totalCustomerCharge,
      serviceCost: created.serviceCost,
      profitAmount: created.profitAmount,
      currentVersion: 1,
      effectiveDate: now.slice(0, 10),
      status: created.status === 'Active' ? 'active' : 'inactive',
      versions: [
        {
          versionNo: 1,
          customerCharge: created.totalCustomerCharge,
          serviceCost: created.serviceCost,
          profitAmount: created.profitAmount,
          effectiveDate: now.slice(0, 10),
          changeReason: 'Created from Services Catalog',
          approvalStatus: 'Approved',
          proposedBy: actor.userId,
          approvedBy: actor.userId,
          createdAt: now,
        },
      ],
    });

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CREATE_SERVICE',
      newValue: `${created.serviceCode} (${created.name})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_CREATED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Created Service ${created.serviceCode} (${created.serviceId}) — ${created.name} [S.No ${created.serialNumber}].`,
    });
    req.app?.locals?.unifiedServicesStore?.syncFromErpService?.(created, actor.userId);

    return ok(res, erp.withServiceSerial(created), `Service ${created.serviceCode} created.`, 201);
  }));

  app.put('/api/erp/services/:serviceId', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;

    const svc = erp.services.find((s) => s.serviceId === req.params.serviceId);
    if (!svc) return fail(res, 'Service not found.', 404);

    const b = req.body ?? {};
    const now = new Date().toISOString();

    let nextName = svc.name;
    if (typeof b.name === 'string') {
      const cleanName = sanitizeText(b.name);
      if (cleanName.length < 2) {
        return fail(res, 'Service name must be at least 2 characters.', 422);
      }
      nextName = cleanName;
    }

    let nextCatId = svc.categoryId;
    let nextCatName = svc.categoryName;
    if (b.categoryId !== undefined) {
      const cat = erp.serviceCategories.find((c) => c.id === Number(b.categoryId));
      if (!cat) return fail(res, 'Selected Category not found.', 422);
      nextCatId = cat.id;
      nextCatName = cat.name;
    }

    let nextSubId = svc.subcategoryId;
    let nextSubName = svc.subcategoryName;
    if (b.subcategoryId !== undefined) {
      if (b.subcategoryId === null || b.subcategoryId === '') {
        nextSubId = undefined;
        nextSubName = undefined;
      } else {
        const sub = erp.serviceSubcategories.find(
          (sc) => sc.id === Number(b.subcategoryId) && sc.categoryId === nextCatId
        );
        if (!sub) {
          return fail(res, 'Selected Subcategory does not belong to the chosen Category.', 422);
        }
        nextSubId = sub.id;
        nextSubName = sub.name;
      }
    }

    const normNextName = normalizeServiceName(nextName);
    const dup = erp.services.find(
      (s) =>
        !s.deletedAt &&
        s.serviceId !== svc.serviceId &&
        normalizeServiceName(s.name) === normNextName
    );
    if (dup) {
      return fail(
        res,
        `Another service "${nextName}" already exists (${dup.serviceCode} · ${dup.categoryName}). Duplicate service names are not allowed.`,
        409
      );
    }

    svc.name = nextName;
    svc.categoryId = nextCatId;
    svc.categoryName = nextCatName;
    svc.subcategoryId = nextSubId;
    svc.subcategoryName = nextSubName;

    if (typeof b.description === 'string') svc.description = sanitizeText(b.description);
    if (typeof b.serviceInstructions === 'string') {
      svc.serviceInstructions = sanitizeText(b.serviceInstructions);
      svc.termsAndConditions = svc.serviceInstructions;
    } else if (typeof b.termsAndConditions === 'string') {
      svc.termsAndConditions = sanitizeText(b.termsAndConditions);
      svc.serviceInstructions = svc.termsAndConditions;
    }

    if (b.displayOrder !== undefined && Number.isFinite(Number(b.displayOrder))) {
      svc.displayOrder = Number(b.displayOrder);
    }

    // Preserve explicit 0 values and compute Total Customer Charge = Service Charge + Govt Fee + Additional Charges
    const nextServiceCharge =
      b.serviceCharge !== undefined
        ? parseNonNegativeAmount(b.serviceCharge, svc.serviceCharge)
        : b.customerCharge !== undefined &&
            b.govtFee === undefined &&
            b.additionalCharges === undefined
          ? parseNonNegativeAmount(b.customerCharge, svc.serviceCharge)
          : svc.serviceCharge;
    const nextServiceCost =
      b.serviceCost !== undefined ? parseNonNegativeAmount(b.serviceCost, svc.serviceCost) : svc.serviceCost;
    const nextGovtFee =
      b.govtFee !== undefined ? parseNonNegativeAmount(b.govtFee, svc.govtFee) : svc.govtFee;
    const nextAdditionalCharges =
      b.additionalCharges !== undefined
        ? parseNonNegativeAmount(b.additionalCharges, svc.additionalCharges)
        : svc.additionalCharges;

    if (
      nextServiceCharge === null ||
      nextServiceCost === null ||
      nextGovtFee === null ||
      nextAdditionalCharges === null
    ) {
      return fail(res, 'Rate fields must be valid numbers >= 0.', 422);
    }

    svc.serviceCharge = nextServiceCharge;
    svc.serviceCost = nextServiceCost;
    svc.govtFee = nextGovtFee;
    svc.additionalCharges = nextAdditionalCharges;
    svc.totalCustomerCharge =
      Math.round((nextServiceCharge + nextGovtFee + nextAdditionalCharges) * 100) / 100;
    svc.customerCharge = svc.totalCustomerCharge;
    svc.profitAmount =
      Math.round((nextServiceCharge + nextAdditionalCharges - nextServiceCost) * 100) / 100;

    if (['Active', 'Inactive', 'Temporarily Suspended', 'Archived'].includes(String(b.status))) {
      svc.status = b.status;
      if (b.availability === undefined) {
        svc.availability = svc.status === 'Active' ? 'Available' : 'Unavailable';
      }
    }
    if (['Available', 'Unavailable'].includes(String(b.availability))) {
      svc.availability = b.availability;
    }
    if (b.sla && typeof b.sla === 'object') {
      const prevSummary = buildSlaSummary(svc.sla);
      svc.sla = sanitizeSlaConfig(b.sla, svc.sla);
      const newSummary = buildSlaSummary(svc.sla);
      if (prevSummary !== newSummary) {
        svc.processingTimeHistory.unshift({
          previousSummary: prevSummary,
          newSummary,
          changedBy: actor.userId,
          changedAt: now,
        });
      }
    }
    if (Array.isArray(b.requiredDocuments)) {
      svc.requiredDocuments = sanitizeRequiredDocuments(b.requiredDocuments);
    }
    if (Array.isArray(b.automationRules)) {
      svc.automationRules = sanitizeAutomationRules(b.automationRules, svc.automationRules);
    }
    // serviceCode & serviceId are strictly read-only after generation — never overwritten
    svc.updatedBy = actor.userId;
    svc.updatedAt = now;

    // Sync Phase 03 Service Rate without mutating historical applications or payments
    const p3Rate = p3.serviceRates.find((r) => r.serviceCode === svc.serviceCode);
    if (p3Rate) {
      p3Rate.serviceName = svc.name;
      p3Rate.category = svc.categoryName;
      p3Rate.customerCharge = svc.totalCustomerCharge;
      p3Rate.serviceCost = svc.serviceCost;
      p3Rate.profitAmount = svc.profitAmount;
      p3Rate.status = svc.status === 'Active' ? 'active' : 'inactive';
      p3Rate.currentVersion += 1;
      p3Rate.versions.unshift({
        versionNo: p3Rate.currentVersion,
        customerCharge: svc.totalCustomerCharge,
        serviceCost: svc.serviceCost,
        profitAmount: svc.profitAmount,
        effectiveDate: now.slice(0, 10),
        changeReason: 'Synced from Services Catalog',
        approvalStatus: 'Approved',
        proposedBy: actor.userId,
        approvedBy: actor.userId,
        createdAt: now,
      });
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'UPDATE_SERVICE',
      newValue: `${svc.serviceCode} (Total: ₹${svc.totalCustomerCharge}, Profit: ₹${svc.profitAmount})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_UPDATED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Updated Service ${svc.serviceCode} (${svc.name}): Charge ₹${svc.totalCustomerCharge}, Status ${svc.status}.`,
    });
    req.app?.locals?.unifiedServicesStore?.syncFromErpService?.(svc, actor.userId);

    return ok(
      res,
      erp.withServiceSerial(svc),
      'Service updated; service code locked and historical applications preserve prior snapshots.'
    );
  });

  app.patch('/api/erp/services/:serviceId/status', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const svc = erp.services.find((s) => s.serviceId === decodeURIComponent(req.params.serviceId));
    if (!svc) return fail(res, 'Service not found.', 404);

    const requested = String(req.body?.status ?? '');
    const nextStatus = (
      ['Active', 'Inactive', 'Temporarily Suspended', 'Archived'].includes(requested)
        ? requested
        : 'Active'
    ) as ErpService['status'];
    svc.status = nextStatus;
    svc.availability = nextStatus === 'Active' ? 'Available' : 'Unavailable';
    svc.updatedBy = actor.userId;
    svc.updatedAt = new Date().toISOString();

    const p3Rate = p3.serviceRates.find((r) => r.serviceCode === svc.serviceCode);
    if (p3Rate) {
      p3Rate.status = nextStatus === 'Active' ? 'active' : 'inactive';
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: nextStatus === 'Active' ? 'ACTIVATE_SERVICE' : 'DEACTIVATE_SERVICE',
      newValue: `${svc.serviceCode} -> ${nextStatus}`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_UPDATED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Service ${svc.serviceCode} (${svc.name}) status changed to ${nextStatus}.`,
    });
    req.app?.locals?.unifiedServicesStore?.syncFromErpService?.(svc, actor.userId);

    return ok(res, erp.withServiceSerial(svc), `Service ${svc.serviceCode} marked ${nextStatus}.`);
  });

  app.delete('/api/erp/services/:serviceId', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'DELETE');
    if (!actor) return;

    const serviceId = decodeURIComponent(req.params.serviceId);
    const idx = erp.services.findIndex((s) => s.serviceId === serviceId || s.serviceCode === serviceId);
    if (idx === -1) {
      return fail(res, 'Service not found.', 404);
    }
    const target = erp.services[idx];
    const hasHistoricalApps = erp.applications.some((a) => a.serviceId === target.serviceId);
    const hasHistoricalPayments = erp.payments.some((p) => p.serviceId === target.serviceId);
    const cscOrders = Array.isArray(req.app?.locals?.cscStore?.orders)
      ? (req.app.locals.cscStore.orders as Array<{ selectedServiceId?: string; items?: Array<{ serviceId?: string }> }>)
      : [];
    const hasCscOrders = cscOrders.some(
      (o) =>
        o.selectedServiceId === target.serviceId ||
        o.selectedServiceId === target.serviceCode ||
        (Array.isArray(o.items) &&
          o.items.some((it) => it.serviceId === target.serviceId || it.serviceId === target.serviceCode))
    );

    if (hasHistoricalApps || hasHistoricalPayments || hasCscOrders) {
      return fail(
        res,
        `Cannot permanently delete service ${target.serviceCode} because historical applications/payments/orders reference it. Deactivate the service instead to preserve historical records.`,
        409
      );
    }

    const removed = erp.services.splice(idx, 1)[0];
    const removedNormName = normalizeServiceName(removed.name);
    const hadDeletedNormName = removedNormName ? erp.deletedServiceNames.has(removedNormName) : false;
    const prevRateSnap = fastCloneSnapshotValue(p3.serviceRates);
    const prevOrder = erp.services.map((s) => s.displayOrder);
    erp.deletedServiceIds.add(removed.serviceId);
    erp.deletedServiceCodes.add(removed.serviceCode);
    if (removedNormName) erp.deletedServiceNames.add(removedNormName);
    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'deleted_services',
        docId: removed.serviceId,
        label: 'deleted_services/create',
        rawBody: req.body,
        writeFn: () => syncDeletedServiceToFirebase(removed.serviceId, removed.serviceCode, removed.name),
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        erp.services.splice(idx, 0, removed);
        erp.deletedServiceIds.delete(removed.serviceId);
        erp.deletedServiceCodes.delete(removed.serviceCode);
        if (removedNormName && !hadDeletedNormName) {
          erp.deletedServiceNames.delete(removedNormName);
        }
        p3.serviceRates = prevRateSnap;
        erp.services.forEach((s, i) => {
          if (prevOrder[i] !== undefined) s.displayOrder = prevOrder[i];
        });
      }
      throw err;
    }
    const p3Idx = p3.serviceRates.findIndex((r) => r.serviceCode === removed.serviceCode || r.serviceName === removed.name);
    if (p3Idx !== -1) {
      p3.serviceRates.splice(p3Idx, 1);
    }
    erp.reindexServiceDisplayOrder();
    req.app?.locals?.unifiedServicesStore?.syncFromErpService?.(
      { ...removed, deletedAt: new Date().toISOString(), status: 'Archived', availability: 'Unavailable' },
      actor.userId
    );

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'DELETE_SERVICE',
      newValue: `${removed.serviceId} (${removed.serviceCode})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_DELETED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Deleted Service ${removed.serviceCode} (${removed.serviceId} - ${removed.name}) and reindexed remaining serial numbers.`,
    });
    return ok(
      res,
      {
        deleted: true,
        serviceId: removed.serviceId,
        serviceCode: removed.serviceCode,
        reindexedCount: erp.services.filter((s) => !s.deletedAt).length,
      },
      `Service ${removed.serviceCode} deleted permanently.`
    );
  }));

  // Publish new version of Service Dynamic Form Builder (Preserves old versions!)
  app.post('/api/erp/services/:serviceId/form-versions', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;

    const svc = erp.services.find((s) => s.serviceId === req.params.serviceId);
    if (!svc) return fail(res, 'Service not found.', 404);

    const { fields } = req.body ?? {};
    if (!Array.isArray(fields) || fields.length === 0) {
      return fail(res, 'At least one form field definition is required.', 422);
    }

    // Archive older published markers visually while preserving exact snapshot
    const nextVersionNo = svc.currentFormVersion + 1;
    const now = new Date().toISOString();
    const cleanedFields = sanitizeFormFields(fields);

    svc.formVersions.push({
      versionNo: nextVersionNo,
      publishedAt: now,
      publishedBy: actor.userId,
      status: 'published',
      fields: cleanedFields,
    });
    svc.currentFormVersion = nextVersionNo;
    svc.updatedAt = now;
    svc.updatedBy = actor.userId;

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PUBLISH_FORM_VERSION',
      newValue: `${svc.serviceId} v${nextVersionNo}`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SERVICE_FORM_PUBLISHED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Published Dynamic Form v${nextVersionNo} (${cleanedFields.length} fields) for ${svc.serviceCode}.`,
    });

    return ok(
      res,
      erp.withServiceSerial(svc),
      `Published Dynamic Form v${nextVersionNo} for ${svc.name}. Existing applications retain prior form snapshots.`,
      201
    );
  });

  // ==========================================================================
  // 3. REFERENCE FIELD CONFIGURATION (ADMIN MANAGES, STAFF/MANAGER ENTRY)
  // ==========================================================================
  app.get('/api/erp/reference-fields', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'VIEW');
    if (!actor) return;
    return ok(res, erp.referenceFields);
  });

  app.post('/api/erp/reference-fields', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const { fieldKey, label, inputType, serviceId, required, uniqueScope } = req.body ?? {};
    const cleanKey = sanitizeText(String(fieldKey ?? '')).replace(/\s+/g, '_').toLowerCase();
    if (!cleanKey || !label) {
      return fail(res, 'fieldKey and label are required.', 422);
    }
    if (erp.referenceFields.some((r) => r.fieldKey === cleanKey)) {
      return fail(res, 'Reference fieldKey already exists.', 409);
    }

    const def = {
      id: erp.nextNumericId('refField'),
      fieldKey: cleanKey,
      label: sanitizeText(String(label)),
      inputType: (['text', 'number', 'date'].includes(String(inputType)) ? inputType : 'text') as 'text' | 'number' | 'date',
      serviceId: serviceId ? String(serviceId) : 'ALL',
      required: Boolean(required),
      uniqueScope: (['NONE', 'GLOBAL', 'PER_SERVICE'].includes(String(uniqueScope)) ? uniqueScope : 'NONE') as 'NONE' | 'GLOBAL' | 'PER_SERVICE',
      enabled: true,
      createdBy: actor.userId,
      createdAt: new Date().toISOString(),
    };
    erp.referenceFields.push(def);
    return ok(res, def, `Reference field "${def.label}" added.`, 201);
  });

  app.patch('/api/erp/reference-fields/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'services', 'EDIT');
    if (!actor) return;
    const def = erp.referenceFields.find((r) => r.id === Number(req.params.id));
    if (!def) return fail(res, 'Reference field not found.', 404);
    const b = req.body ?? {};
    if (typeof b.enabled === 'boolean') def.enabled = b.enabled;
    if (typeof b.required === 'boolean') def.required = b.required;
    if (typeof b.label === 'string' && b.label.trim()) def.label = sanitizeText(b.label);
    if (['NONE', 'GLOBAL', 'PER_SERVICE'].includes(String(b.uniqueScope))) def.uniqueScope = b.uniqueScope;
    if (typeof b.serviceId === 'string') def.serviceId = b.serviceId;
    return ok(res, def, 'Reference field configuration updated (historical values retained).');
  });

  // ==========================================================================
  // 4. APPLICATION WORKFLOW, DUPLICATE CHECK, ASSIGNMENTS, DOCS & HANDOVER
  // ==========================================================================
  app.get('/api/erp/dashboard-summary', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      actor.role === 'EMPLOYEE' ||
      !securityStore.hasPermission(actor, 'dashboard', 'VIEW')
    ) {
      return fail(res, 'Forbidden: Missing dashboard.VIEW permission.', 403);
    }
    const visibleApps = erp.applications.filter(
      (a) =>
        !a.archivedAt &&
        !(a as { deletedAt?: string | null }).deletedAt &&
        !erp.deletedApplicationNos.has(a.applicationNo) &&
        canAccessApplication(actor, a)
    );
    const docsByApp = groupArrayByAppNo(erp.documents, (d) => !d.deletedAt);
    const pendingFollowUps = erp.followUps.filter((f) => {
      if (f.status !== 'Pending') return false;
      if (actor.role === 'STAFF' && f.assignedStaffId !== actor.userId) return false;
      return true;
    });
    const pendingDocApps = visibleApps.filter((a) => {
      const chk = erp.computeDocumentChecklist(a, docsByApp.get(a.applicationNo) ?? []);
      return chk.pendingVerification > 0 || chk.missingCount > 0;
    });
    const unassignedApps = visibleApps.filter((a) => !a.assignedStaffId);
    const overdueApps = visibleApps.filter((a) => erp.computeSlaStatus(a).label === 'Overdue');

    const todayStr = new Date().toISOString().slice(0, 10);
    const approvedCorrections = erp.paymentCorrections.filter((c) => c.status === 'Approved');
    let totalRevenue = 0;
    let todayRevenue = 0;
    for (const p of erp.payments) {
      if (p.verificationStatus !== 'Confirmed') continue;
      if (isPaymentVoided(p, approvedCorrections)) continue;
      totalRevenue += p.amount;
      if (p.recordedAt.startsWith(todayStr)) {
        todayRevenue += p.amount;
      }
    }
    for (const c of approvedCorrections) {
      const dateStr = (c.approvedAt || c.createdAt || '').slice(0, 10);
      if (c.correctionType === 'ADJUSTMENT') {
        const delta = c.adjustmentDirection === 'INCREASE' ? c.amount : -c.amount;
        totalRevenue += delta;
        if (dateStr === todayStr) todayRevenue += delta;
      } else if (c.correctionType === 'REFUND') {
        totalRevenue -= c.amount;
        if (dateStr === todayStr) todayRevenue -= c.amount;
      }
    }
    for (const r of erp.refunds) {
      if (r.status !== 'Processed') continue;
      totalRevenue -= r.refundAmount;
      if ((r.processedAt || r.createdAt || '').startsWith(todayStr)) {
        todayRevenue -= r.refundAmount;
      }
    }
    totalRevenue = round2(Math.max(0, totalRevenue));
    todayRevenue = round2(Math.max(0, todayRevenue));

    const totalExpenses = round2(
      erp.expenses.filter((e) => e.status === 'Approved').reduce((s, e) => s + e.amount, 0)
    );
    const paymentsByApp = groupArrayByAppNo(erp.payments);
    const refundsByApp = groupArrayByAppNo(erp.refunds);
    const correctionsByApp = groupArrayByAppNo(erp.paymentCorrections);
    let totalOutstanding = 0;
    for (const appItem of visibleApps) {
      const st = computeApplicationPaymentState({
        application: appItem,
        payments: paymentsByApp.get(appItem.applicationNo) ?? [],
        refunds: refundsByApp.get(appItem.applicationNo) ?? [],
        corrections: correctionsByApp.get(appItem.applicationNo) ?? [],
      });
      totalOutstanding = round2(totalOutstanding + st.balanceDue);
    }

    return ok(res, {
      kpis: {
        totalCustomers: erp.customers.filter((c) => !c.deletedAt && c.isArchived !== true).length,
        totalApplications: visibleApps.length,
        activeApplications: visibleApps.filter(
          (a) => !['Completed', 'Cancelled', 'Rejected'].includes(a.status)
        ).length,
        pendingApplications: visibleApps.filter((a) =>
          ['Submitted', 'Under Review', 'Pending Customer', 'Pending Office', 'On Hold'].includes(a.status)
        ).length,
        completedApplications: visibleApps.filter((a) => a.status === 'Completed').length,
        rejectedOrCancelled: visibleApps.filter((a) => ['Rejected', 'Cancelled'].includes(a.status)).length,
        todayCollection: todayRevenue,
        totalCollection: totalRevenue,
        totalOutstanding,
        totalExpenses,
        netCashBalance: totalRevenue - totalExpenses,
      },
      reminders: {
        pendingFollowUps: pendingFollowUps.length,
        missingOrPendingDocs: pendingDocApps.length,
        unassignedApplications: unassignedApps.length,
        overdueSlaApplications: overdueApps.length,
        pendingReassignments: erp.reassignmentRequests.filter((r) => r.status === 'Pending').length,
        pendingCancellations: erp.cancellationRequests.filter((c) => c.status === 'Pending').length,
      },
      recentApplications: enrichApplicationsBatch(visibleApps.slice(0, 8), true),
      recentPayments: erp.payments
        .filter((p) => !p.applicationNo || !erp.deletedApplicationNos.has(p.applicationNo))
        .slice(0, 8),
      recentNotifications: erp.notifications
        .filter((n) => !n.applicationNo || !erp.deletedApplicationNos.has(n.applicationNo))
        .slice(0, 8),
      applicationStatusBreakdown: visibleApps.reduce<Record<string, number>>((acc, a) => {
        acc[a.status] = (acc[a.status] || 0) + 1;
        return acc;
      }, {}),
    });
  });

  app.post('/api/erp/applications/check-duplicate', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'ADD');
    if (!actor) return;
    const { customerId, serviceId, serviceIds } = req.body ?? {};
    const targetIds = new Set<string>(
      Array.isArray(serviceIds)
        ? serviceIds.map((id) => String(id)).filter(Boolean)
        : serviceId
          ? [String(serviceId)]
          : []
    );
    const matches = erp.applications.filter(
      (a) =>
        !a.archivedAt &&
        !(a as { deletedAt?: string | null }).deletedAt &&
        !erp.deletedApplicationNos.has(a.applicationNo) &&
        a.customerId === customerId &&
        (targetIds.has(a.serviceId) ||
          (a.serviceSnapshot.serviceItems || []).some((si) => targetIds.has(si.serviceId))) &&
        !['Completed', 'Cancelled', 'Rejected'].includes(a.status)
    );
    return ok(res, {
      hasDuplicate: matches.length > 0,
      matches: matches.map((m) => ({
        applicationNo: m.applicationNo,
        status: m.status,
        createdAt: m.createdAt,
      })),
    });
  });

  app.get('/api/erp/applications', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'VIEW');
    if (!actor) return;

    const search = String(req.query.q ?? '').trim().toLowerCase();
    const status = String(req.query.status ?? '').trim();
    const serviceId = String(req.query.serviceId ?? '').trim();
    const customerId = String(req.query.customerId ?? '').trim();
    const counterCode = String(req.query.counterCode ?? '').trim();
    const scope = String(req.query.scope ?? 'all'); // all | mine | unassigned | pending_docs | overdue
    const includeArchived = String(req.query.includeArchived ?? '') === 'true';
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Math.min(500, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50));
    const rawPage = Number(req.query.page ?? 1);
    const page = Math.max(1, Number.isFinite(rawPage) ? Math.trunc(rawPage) : 1);
    const docsByApp =
      scope === 'pending_docs'
        ? groupArrayByAppNo(erp.documents, (d) => !d.deletedAt)
        : undefined;

    const list = erp.applications.filter((a) => {
      if (
        erp.deletedApplicationNos.has(a.applicationNo) ||
        (a as { deletedAt?: string | null }).deletedAt
      ) {
        return false;
      }
      if (!includeArchived && a.archivedAt) return false;
      if (!canAccessApplication(actor, a)) return false;

      if (scope === 'mine' && a.assignedStaffId !== actor.userId) return false;
      if (scope === 'unassigned' && a.assignedStaffId !== null) return false;
      if (scope === 'pending_docs') {
        const chk = erp.computeDocumentChecklist(a, docsByApp?.get(a.applicationNo) ?? []);
        if (chk.missingCount === 0 && chk.pendingVerification === 0) return false;
      }
      if (scope === 'overdue' && erp.computeSlaStatus(a).label !== 'Overdue') return false;

      if (status && a.status !== status) return false;
      if (
        serviceId &&
        a.serviceId !== serviceId &&
        !(a.serviceSnapshot.serviceItems || []).some((si) => si.serviceId === serviceId)
      ) {
        return false;
      }
      if (customerId && a.customerId !== customerId) return false;
      if (counterCode && a.assignedCounterCode !== counterCode) return false;

      if (search) {
        const refString = a.references.map((r) => `${r.label} ${r.value}`).join(' ');
        const lineServices = (a.serviceSnapshot.serviceItems || []).map((si) => si.name).join(' ');
        const hay = [
          a.applicationNo,
          a.customerId,
          a.customerSnapshot.fullName,
          a.customerSnapshot.mobile,
          a.customerSnapshot.village,
          a.serviceSnapshot.name,
          lineServices,
          a.assignedStaffId ?? '',
          a.assignedCounterCode ?? '',
          refString,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const totalApps = list.length;
    const pagedList = hasPagination
      ? list.slice((page - 1) * limit, page * limit)
      : list;

    return ok(
      res,
      enrichApplicationsBatch(pagedList, true),
      'OK',
      200,
      hasPagination
        ? {
            pagination: {
              total: totalApps,
              page,
              limit,
              totalPages: Math.max(1, Math.ceil(totalApps / limit)),
            },
          }
        : undefined
    );
  });

  app.get('/api/erp/applications/:appNo', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'VIEW');
    if (!actor) return;

    const application = erp.applications.find(
      (a) =>
        a.applicationNo === req.params.appNo &&
        !a.archivedAt &&
        !(a as { deletedAt?: string | null }).deletedAt &&
        !erp.deletedApplicationNos.has(a.applicationNo)
    );
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getIp(req),
        deviceInfo: 'ERP Record Access',
        summary: `Staff ${actor.userId} blocked from accessing another staff application ${application.applicationNo}.`,
      });
      return fail(res, 'Forbidden: you are not assigned to this application.', 403);
    }

    const customer = erp.customers.find((c) => c.customerId === application.customerId) || null;
    const linkedPvcOrders = cscStore
      ? cscStore.pvcOrders.filter(
          (p) =>
            String(p.parentApplicationId || '') === String(application.id) ||
            p.parentApplicationNo === application.applicationNo
        )
      : [];
    return ok(res, {
      application: enrichApplication(application, true),
      customer: customer ? erp.sanitizePublicCustomer(customer) : null,
      linkedPvcOrders,
    });
  });

  app.post('/api/erp/applications', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'ADD');
    if (!actor) return;

    const b = req.body ?? {};
    const requestedCustomerId = String(b.customerId ?? '').trim();
    if (!requestedCustomerId) {
      return fail(res, 'No Customer ID is bound. Please select or register an active Customer.', 422);
    }
    const matchingCustomer =
      erp.customers.find((c) => c.customerId === requestedCustomerId) ??
      erp.customers.find((c) => c.customerId.toUpperCase() === requestedCustomerId.toUpperCase());
    if (!matchingCustomer) {
      return fail(res, 'Customer record not found. Please select or register an active Customer.', 422);
    }
    if (matchingCustomer.deletedAt || matchingCustomer.isArchived) {
      return fail(res, 'Customer selection is invalid because this customer record was archived or deleted.', 422);
    }
    const normalizedCustomerStatus = String(matchingCustomer.status ?? '').trim().toLowerCase();
    if (normalizedCustomerStatus && normalizedCustomerStatus !== 'active') {
      return fail(
        res,
        `Customer status is inactive (${matchingCustomer.status}). Only Active customers can submit applications.`,
        422
      );
    }
    const customer = matchingCustomer;

    const requestedRaw: Array<{ serviceId: string; quantity?: number; unitCharge?: number }> =
      Array.isArray(b.serviceItems) && b.serviceItems.length > 0
        ? b.serviceItems
        : b.serviceId
          ? [
              {
                serviceId: String(b.serviceId),
                quantity: Number(b.quantity ?? 1),
                unitCharge: b.unitCharge !== undefined ? Number(b.unitCharge) : undefined,
              },
            ]
          : [];

    if (requestedRaw.length === 0) {
      return fail(res, 'At least one valid active Service is required.', 422);
    }

    const resolvedItems: Array<{
      service: (typeof erp.services)[number];
      quantity: number;
      unitCharge: number;
      formVersion: (typeof erp.services)[number]['formVersions'][number];
      isPvc: boolean;
      pvcCardTypeId?: string;
      pvcMode?: 'INDIVIDUAL' | 'WHOLESALE';
      slabId?: string;
      slabRange?: string | null;
      appliedRate?: number;
      rateSource?: 'SLAB' | 'SHOP_CUSTOM';
      quotedAt?: string;
    }> = [];

    const validRawLines: Array<{
      service: (typeof erp.services)[number];
      rawItem: { serviceId: string; quantity?: number; unitCharge?: number };
      isPvc: boolean;
      quantity: number;
    }> = [];

    for (const rawItem of requestedRaw) {
      const sid = String(rawItem?.serviceId ?? '').trim();
      if (!sid) continue;

      const svc = erp.services.find((s) => s.serviceId === sid && !s.deletedAt);
      if (!svc) return fail(res, `Valid active Service "${sid}" is required.`, 422);
      if (svc.status !== 'Active' || svc.availability !== 'Available') {
        return fail(res, `Service "${svc.name}" is currently ${svc.status} / ${svc.availability}.`, 422);
      }
      const linkedCardType = cscStore?.resolvePvcCardTypeForService(svc);
      if (linkedCardType && !linkedCardType.active) {
        return fail(res, `PVC Card Type "${linkedCardType.name}" is inactive and hidden from ordering.`, 422);
      }
      const isPvc = Boolean(linkedCardType || svc.pvcCardTypeId);
      if (isPvc && linkedCardType && !svc.pvcCardTypeId) {
        svc.pvcCardTypeId = linkedCardType.id;
      }

      const rawNumQty = Number(rawItem?.quantity ?? 1);
      if (isPvc) {
        const roundedQty = Math.round(rawNumQty);
        if (!Number.isFinite(rawNumQty) || roundedQty < 1 || roundedQty > 9999) {
          return fail(res, `Invalid quantity (${rawItem?.quantity}) for PVC service "${svc.name}". Must be between 1 and 9999.`, 422);
        }
      }
      const qty = isPvc
        ? Math.max(1, Math.min(9999, Math.round(rawNumQty || 1)))
        : Math.max(1, Math.min(99, Math.round(rawNumQty || 1)));

      const svcPerm = securityStore.canExecuteServiceOrder(actor, svc.serviceId, 'EXECUTE');
      if (!svcPerm.allowed) {
        securityStore.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getIp(req),
          deviceInfo: 'ERP Service Execution',
          summary: `Blocked ${actor.role} ${actor.userId} executing ${svc.serviceId}: ${svcPerm.reason}`,
        });
        return fail(res, `Forbidden: ${svcPerm.reason}`, 403);
      }

      validRawLines.push({ service: svc, rawItem, isPvc, quantity: qty });
    }

    if (validRawLines.length === 0) {
      return fail(res, 'Valid active Service is required.', 422);
    }

    const hasPvcSelected = validRawLines.some((l) => l.isPvc);
    const requestedShopId =
      typeof b.wholesaleShopId === 'string' && b.wholesaleShopId.trim()
        ? sanitizeText(b.wholesaleShopId.trim())
        : undefined;

    let pvcQuote: ReturnType<CscStore['quotePvcLinesForApplication']> | null = null;
    if (hasPvcSelected) {
      if (!cscStore) {
        return fail(res, 'PVC pricing engine is unavailable.', 503);
      }
      try {
        pvcQuote = cscStore.quotePvcLinesForApplication({
          erpServices: erp.services,
          customerId: customer.customerId,
          lines: validRawLines
            .filter((l) => l.isPvc)
            .map((l) => ({ serviceId: l.service.serviceId, quantity: l.quantity })),
          shopId: requestedShopId,
          maxDiscountPercent: p3.globalConfig?.maxDiscountPercent,
        });
      } catch (err) {
        return fail(
          res,
          err instanceof Error ? err.message : 'Unable to quote PVC lines from configured slabs.',
          422
        );
      }
    }

    const quotedPvcQueue = [...(pvcQuote?.lines ?? [])];
    for (const candidate of validRawLines) {
      const { service: svc, rawItem, isPvc, quantity: qty } = candidate;
      const formVer =
        svc.formVersions.find((v) => v.versionNo === svc.currentFormVersion) ??
        svc.formVersions[svc.formVersions.length - 1];

      if (isPvc) {
        const quotedLine = quotedPvcQueue.find((q) => q.serviceId === svc.serviceId);
        if (!quotedLine) {
          return fail(res, `Missing PVC pricing quote for service "${svc.name}".`, 422);
        }
        const idxToRemove = quotedPvcQueue.indexOf(quotedLine);
        if (idxToRemove >= 0) quotedPvcQueue.splice(idxToRemove, 1);

        resolvedItems.push({
          service: svc,
          quantity: qty,
          unitCharge: quotedLine.unitCharge,
          formVersion: formVer,
          isPvc: true,
          pvcCardTypeId: quotedLine.cardTypeId,
          pvcMode: quotedLine.pvcMode,
          slabId: quotedLine.slabId,
          slabRange: quotedLine.slabRange,
          appliedRate: quotedLine.unitCharge,
          rateSource: quotedLine.rateSource,
          quotedAt: pvcQuote?.quotedAt,
        });
      } else {
        const unifiedMatch = req.app?.locals?.unifiedServicesStore?.getServiceById?.(svc.serviceId);
        const baseCharge =
          unifiedMatch && Number(svc.customerCharge || 0) === 0 && Number(unifiedMatch.price || 0) > 0
            ? Number(unifiedMatch.price)
            : Number(svc.customerCharge || 0);
        let effectiveUnitCharge = fromPaise(toPaise(baseCharge));
        if (
          rawItem?.unitCharge !== undefined &&
          rawItem?.unitCharge !== null &&
          String(rawItem.unitCharge).trim() !== ''
        ) {
          const overrideCharge = Number(rawItem.unitCharge);
          if (!Number.isFinite(overrideCharge) || overrideCharge < 0) {
            return fail(res, 'Unit charge override must be a valid non-negative number.', 422);
          }
          if (toPaise(overrideCharge) !== toPaise(baseCharge) && actor.role !== 'ADMIN') {
            return fail(res, 'Forbidden: Only Admin may override catalog service rate.', 403);
          }
          effectiveUnitCharge = fromPaise(toPaise(overrideCharge));
        }

        resolvedItems.push({
          service: svc,
          quantity: qty,
          unitCharge: effectiveUnitCharge,
          formVersion: formVer,
          isPvc: false,
        });
      }
    }

    if (resolvedItems.length === 0) {
      return fail(res, 'Valid active Service is required.', 422);
    }

    const primaryItem = resolvedItems[0];
    const service = primaryItem.service;
    const formVersion = primaryItem.formVersion;

    // Merge enabled dynamic form fields across all selected services (deduplicated by fieldKey)
    const fieldByKey = new Map<string, (typeof formVersion.fields)[number]>();
    for (const item of resolvedItems) {
      const itemFields = item.formVersion?.fields ?? [];
      for (const f of itemFields) {
        if (!fieldByKey.has(f.fieldKey)) {
          fieldByKey.set(f.fieldKey, f);
        }
      }
    }
    const formFields = Array.from(fieldByKey.values()).sort(
      (a, b2) => (a.displayOrder ?? 0) - (b2.displayOrder ?? 0)
    );

    const mode: 'Draft' | 'Submitted' = b.submitMode === 'Draft' ? 'Draft' : 'Submitted';

    // Validate Dynamic Form Data against published version schema
    const validation = erp.validateDynamicFormData(
      formFields,
      b.formData && typeof b.formData === 'object' ? b.formData : {},
      mode === 'Submitted'
    );
    if (!validation.valid) {
      const errorBag: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(validation.errors)) errorBag[k] = [v];
      return fail(res, 'Service form validation failed.', 422, errorBag);
    }

    // Duplicate active application check runs inside executeIdempotentMutation so exact idempotent retries replay cleanly
    const selectedServiceIds = new Set(resolvedItems.map((i) => i.service.serviceId));

    // Validate optional initial document metadata first, then reject binary Base64 payloads while Storage is disabled
    const initialDocsInput = Array.isArray(b.initialDocuments) ? b.initialDocuments : [];
    for (const d of initialDocsInput) {
      const mime = String(d.mimeType ?? '');
      const name = String(d.originalName ?? '');
      const ext = name.split('.').pop()?.toLowerCase() ?? '';
      const declaredBytes = Number(d.fileSizeBytes ?? d.sizeBytes ?? 0);
      if (BLOCKED_EXECUTABLE_EXTS.has(ext) || !ALLOWED_MIME_TYPES.has(mime) || !(ALLOWED_EXT_MAP[mime] ?? []).includes(ext)) {
        return fail(res, `File "${name}" rejected: only PDF, JPG, JPEG, PNG are allowed.`, 422);
      }
      if (declaredBytes <= 0 || declaredBytes > MAX_UPLOAD_BYTES) {
        return fail(res, `File "${name}" exceeds 10 MB limit or is empty.`, 422);
      }
      const hasInlineBinary =
        typeof d?.contentBase64 === 'string' && d.contentBase64.trim().length > 0;
      if (hasInlineBinary) {
        return res.status(503).json({
          success: false,
          message:
            'Binary file uploads are unavailable because Firebase Storage is not enabled (STORAGE_NOT_ENABLED).',
          data: { code: 'STORAGE_NOT_ENABLED' },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    }

    // Compute combined service charges, costs & line-item snapshots using integer paise
    const serviceItemsSnapshot = resolvedItems.map((item) => {
      const lineTotalPaise = calculateLineTotalPaise(item.unitCharge, item.quantity);
      return {
        serviceId: item.service.serviceId,
        serviceCode: item.service.serviceCode,
        name: item.service.name,
        categoryName: item.service.categoryName,
        appliedFormVersion: item.formVersion.versionNo,
        quantity: item.quantity,
        unitCharge: item.unitCharge,
        lineTotal: fromPaise(lineTotalPaise),
        unitCost: item.service.serviceCost,
        unitProfit: fromPaise(toPaise(item.unitCharge) - toPaise(item.service.serviceCost)),
        ...(item.isPvc
          ? {
              pvcCardTypeId: item.pvcCardTypeId,
              pvcMode: item.pvcMode,
              slabId: item.slabId,
              slabRange: item.slabRange ?? null,
              appliedRate: item.appliedRate,
              rateSource: item.rateSource,
              quotedAt: item.quotedAt,
            }
          : {}),
      };
    });

    const totalCustomerChargePaise = serviceItemsSnapshot.reduce(
      (sum, item) => sum + toPaise(item.lineTotal),
      0
    );
    const rawGovtFee = b.govtFeeAmount !== undefined && b.govtFeeAmount !== null && String(b.govtFeeAmount) !== ''
      ? Number(b.govtFeeAmount)
      : 0;
    const rawOtherCharges = b.otherChargesAmount !== undefined && b.otherChargesAmount !== null && String(b.otherChargesAmount) !== ''
      ? Number(b.otherChargesAmount)
      : 0;
    if (!Number.isFinite(rawGovtFee) || rawGovtFee < 0) {
      return fail(res, 'Government fee amount must be a valid non-negative number.', 422);
    }
    if (!Number.isFinite(rawOtherCharges) || rawOtherCharges < 0) {
      return fail(res, 'Other charges amount must be a valid non-negative number.', 422);
    }

    const totalCustomerCharge = fromPaise(totalCustomerChargePaise);
    const govtFeePaise = toPaise(rawGovtFee);
    const otherChargesPaise = toPaise(rawOtherCharges);
    const govtFeeAmount = fromPaise(govtFeePaise);
    const otherChargesAmount = fromPaise(otherChargesPaise);
    const grossBillPaise = totalCustomerChargePaise + govtFeePaise + otherChargesPaise;
    const grossBillAmount = fromPaise(grossBillPaise);

    const maxDiscountPercent = p3.globalConfig?.maxDiscountPercent;
    const rawDiscountType =
      b.discountType !== undefined
        ? String(b.discountType).toUpperCase()
        : b.discountMode !== undefined
          ? String(b.discountMode).toUpperCase()
          : 'FLAT';
    const strictBilling = validateAndCalculateBillingPaise({
      subtotal: grossBillAmount,
      discountType: rawDiscountType,
      discountValue:
        b.discountValue !== undefined && b.discountValue !== null && String(b.discountValue) !== ''
          ? Number(b.discountValue)
          : undefined,
      flatDiscountAmount:
        b.discountAmount !== undefined && b.discountValue === undefined && b.discountAmount !== null && String(b.discountAmount) !== ''
          ? Number(b.discountAmount)
          : undefined,
      maxDiscountPercent,
    });
    if (!strictBilling.ok) {
      return fail(res, strictBilling.error, 422);
    }

    if (strictBilling.discountPaise > 0 && actor.role !== 'ADMIN') {
      return fail(res, 'Forbidden: Only Admin may approve or apply billing discounts.', 403);
    }

    const rewardsPreview = previewInvoiceRewards(erp, {
      customerId: customer.customerId,
      serviceIds: resolvedItems.map((i) => i.service.serviceId),
      serviceChargeAmount: totalCustomerCharge,
      govtFeeAmount,
      otherChargesAmount,
      manualDiscountType: strictBilling.discountType,
      manualDiscountValue: strictBilling.discountValue,
      useScratchReward: b.useScratchReward,
      useReferralReward: b.useReferralReward,
      applyRewards: b.applyRewards,
    });

    const manualDiscountPaise = strictBilling.discountPaise;
    const manualDiscountAmount = strictBilling.discountAmount;
    const scratchDiscountAmount = rewardsPreview.scratchDiscountAmount;
    const referralDiscountAmount = rewardsPreview.referralDiscountAmount;
    const totalRewardDiscountAmount = rewardsPreview.totalRewardDiscountAmount;
    const totalRewardDiscountPaise = toPaise(totalRewardDiscountAmount);
    const combinedDiscountPaise = Math.min(grossBillPaise, manualDiscountPaise + totalRewardDiscountPaise);
    const combinedDiscountAmount = fromPaise(combinedDiscountPaise);
    const finalNetPayablePaise = Math.max(0, grossBillPaise - combinedDiscountPaise);
    const finalNetPayable = fromPaise(finalNetPayablePaise);

    // Validate Initial Payment strictly (never clamp; reject Draft with >0 payment)
    let validatedInitialPayAmtPaise = 0;
    let validatedInitialPayMethod: 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Other' = 'Cash';
    let validatedUpiRef = '';
    if (b.initialPayment !== undefined && b.initialPayment !== null) {
      const rawInitAmt =
        b.initialPayment.amount !== undefined &&
        b.initialPayment.amount !== null &&
        String(b.initialPayment.amount).trim() !== ''
          ? Number(b.initialPayment.amount)
          : 0;
      if (!Number.isFinite(rawInitAmt)) {
        return fail(res, 'Initial payment amount must be a valid number.', 422);
      }
      const payAmtPaise = toPaise(rawInitAmt);
      if (payAmtPaise < 0) {
        return fail(res, 'Payment collected now cannot be negative.', 422);
      }
      if (mode === 'Draft' && payAmtPaise > 0) {
        return fail(
          res,
          'Draft applications cannot record payments or issue MCR receipts. Submit the application to collect payment.',
          422
        );
      }
      if (payAmtPaise > finalNetPayablePaise) {
        return fail(
          res,
          `Payment collected now (₹${fromPaise(payAmtPaise).toFixed(2)}) cannot exceed Net Payable (₹${finalNetPayable.toFixed(2)}).`,
          422
        );
      }
      if (payAmtPaise > 0) {
        validatedInitialPayAmtPaise = payAmtPaise;
        validatedInitialPayMethod = (['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'].includes(
          String(b.initialPayment.paymentMethod)
        )
          ? b.initialPayment.paymentMethod
          : 'Cash') as 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Other';
        validatedUpiRef =
          validatedInitialPayMethod === 'UPI' && b.initialPayment.upiReference
            ? sanitizeText(String(b.initialPayment.upiReference)).trim()
            : '';
        if (validatedInitialPayMethod === 'UPI' && validatedUpiRef.length < 4) {
          return fail(res, 'UPI Transaction Reference ID (min 4 characters) is required for UPI settlements.', 422);
        }
      }
    }

    // Validate Phase 11 Promised Payment Date & Next Follow-Up Date
    const todayKolkata = getKolkataDateStr();
    const maxPromiseKolkata = addKolkataDays(todayKolkata, 365);
    const hasQuickDays =
      b.promiseQuickDays !== undefined &&
      b.promiseQuickDays !== null &&
      String(b.promiseQuickDays).trim() !== '';
    const rawPromisedDate =
      typeof b.promisedPaymentDate === 'string' && b.promisedPaymentDate.trim()
        ? b.promisedPaymentDate.trim()
        : '';
    const rawNextFollowUpDate =
      typeof b.nextFollowUpDate === 'string' && b.nextFollowUpDate.trim()
        ? b.nextFollowUpDate.trim()
        : '';
    const syncNextFollowUp = b.syncNextFollowUp !== false;

    if (hasQuickDays || rawPromisedDate || rawNextFollowUpDate) {
      if (actor.role !== 'ADMIN' && actor.role !== 'MANAGER') {
        return fail(
          res,
          'Forbidden: Only Admin or Manager can set promised payment dates or follow-up dates.',
          403
        );
      }
    }

    let resolvedPromisedDate: string | null = null;
    let resolvedQuickDays: number | null = null;
    let resolvedNextFollowUpDate: string | null = null;

    if (hasQuickDays) {
      const qd = Number(b.promiseQuickDays);
      if (!Number.isFinite(qd) || qd < 0 || qd > 365) {
        return fail(res, 'Promised quick days must be between 0 and 365.', 422);
      }
      resolvedQuickDays = Math.trunc(qd);
      resolvedPromisedDate = addKolkataDays(todayKolkata, resolvedQuickDays);
    } else if (rawPromisedDate) {
      if (!isValidIsoDateStr(rawPromisedDate)) {
        return fail(res, 'Invalid promisedPaymentDate format. Use YYYY-MM-DD.', 422);
      }
      if (rawPromisedDate < todayKolkata) {
        return fail(res, 'Promised payment date cannot be in the past.', 422);
      }
      if (rawPromisedDate > maxPromiseKolkata) {
        return fail(res, 'Promised payment date cannot be more than 365 days ahead.', 422);
      }
      resolvedPromisedDate = rawPromisedDate;
    }

    if (rawNextFollowUpDate) {
      if (!isValidIsoDateStr(rawNextFollowUpDate)) {
        return fail(res, 'Invalid nextFollowUpDate format. Use YYYY-MM-DD.', 422);
      }
      if (rawNextFollowUpDate < todayKolkata) {
        return fail(res, 'Next follow-up date cannot be in the past.', 422);
      }
      if (rawNextFollowUpDate > maxPromiseKolkata) {
        return fail(res, 'Next follow-up date cannot be more than 365 days ahead.', 422);
      }
      resolvedNextFollowUpDate = rawNextFollowUpDate;
    } else if (resolvedPromisedDate && syncNextFollowUp) {
      resolvedNextFollowUpDate = resolvedPromisedDate;
    }

    const expectedConfirmedPaidPaise =
      mode === 'Submitted' && validatedInitialPayAmtPaise > 0 && validatedInitialPayMethod !== 'UPI'
        ? validatedInitialPayAmtPaise
        : 0;
    const expectedBalanceDuePaise = Math.max(0, finalNetPayablePaise - expectedConfirmedPaidPaise);

    if (mode === 'Submitted' && resolvedPromisedDate && expectedBalanceDuePaise === 0) {
      return fail(res, 'Cannot set a customer promise date when Balance Due is ₹0.', 422);
    }

    const discountReason = sanitizeText(String(b.discountReason ?? '')).slice(0, 200);
    const totalServiceCostPaise = serviceItemsSnapshot.reduce(
      (sum, item) => sum + toPaise(item.unitCost) * item.quantity,
      0
    );
    const totalServiceCost = fromPaise(totalServiceCostPaise);
    const totalProfitAmount = fromPaise(finalNetPayablePaise - totalServiceCostPaise);
    const combinedServiceName = serviceItemsSnapshot
      .map((item) => (item.quantity > 1 ? `${item.name} × ${item.quantity}` : item.name))
      .join(' + ');

    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevAppsLen = erp.applications.length;
    const prevDocsLen = erp.documents.length;
    const prevPaymentsLen = erp.payments.length;
    const prevPromisesLen = erp.customerPromises.length;
    const prevRecoveryFollowUpsLen = erp.recoveryFollowUps.length;
    const prevReminderEventsLen = erp.reminderEvents.length;
    const prevPaymentAuditLogsLen = erp.paymentAuditLogs.length;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
    const prevNotificationsLen = erp.notifications.length;
    const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevCorrectionsLen = erp.paymentCorrections.length;
    let createdAppNo = '';
    let createdPaymentTxnId = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:applications:create',
        actorUserId: actor.userId,
        lockKey: `erp:applications:create:${customer.customerId}`,
        run: async () => {
          // Enforce active duplicate & duplicate UPI inside idempotent transaction so identical retries replay 200 cleanly
          const dupApps = erp.applications.filter(
            (a) =>
              !a.archivedAt &&
              !(a as { deletedAt?: string | null }).deletedAt &&
              !erp.deletedApplicationNos.has(a.applicationNo) &&
              a.customerId === customer.customerId &&
              (selectedServiceIds.has(a.serviceId) ||
                (a.serviceSnapshot.serviceItems || []).some((si) => selectedServiceIds.has(si.serviceId))) &&
              !['Completed', 'Cancelled', 'Rejected'].includes(a.status)
          );
          if (dupApps.length > 0 && !b.duplicateOverrideReason) {
            throw new HttpValidationError(
              `Duplicate active application detected (${dupApps[0].applicationNo}). Confirm with duplicateOverrideReason to continue.`,
              409
            );
          }
          if (validatedInitialPayAmtPaise > 0 && validatedInitialPayMethod === 'UPI' && validatedUpiRef) {
            const dupUpi = erp.payments.find(
              (p) =>
                p.verificationStatus !== 'Rejected' &&
                String(p.upiReference || '').trim().toLowerCase() === validatedUpiRef.toLowerCase()
            );
            if (dupUpi) {
              throw new HttpValidationError(
                `Duplicate UPI Reference (${validatedUpiRef}) already recorded on ${dupUpi.receiptNo}.`,
                409
              );
            }
          }

          // Atomic Server-side Sequence Allocation (MCA-2026-27-NNNNNN)
          const applicationNo = await p3.docSequence.allocateNext('APPLICATION', p3.globalConfig.prefixes.APPLICATION);
          createdAppNo = applicationNo;
          const fy = p3.docSequence.getCurrentFinancialYear();
          const now = new Date().toISOString();
          const expectedDays = Math.max(
            ...resolvedItems.map((item) =>
              item.service.sla.processingMode === 'RANGE'
                ? item.service.sla.maxDays
                : item.service.sla.expectedDays
            )
          );
          const expectedCompletionDate = addDaysIso(now, expectedDays);

          const assignedStaffId = b.assignedStaffId ? sanitizeText(String(b.assignedStaffId)) : actor.userId;
          const assignedCounterCode = b.assignedCounterCode
            ? sanitizeText(String(b.assignedCounterCode))
            : 'COUNTER-2';
          const assignedStaffUser = securityStore.findUserByUserId(assignedStaffId);
          const assignedStaffName = assignedStaffUser?.fullName || assignedStaffId;

          const makeRecId = (prefix: string) =>
            `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

          const createdMasterEntries: Array<{
            collection: 'masterSettings';
            docId: string;
            record: Record<string, unknown>;
            requireExpectedIfExisting: false;
          }> = [];

          let discountAuditRecord: PaymentAuditLogRecord | null = null;
          if (manualDiscountPaise > 0) {
            discountAuditRecord = {
              auditId: makeRecId('PAUD'),
              applicationNo,
              customerId: customer.customerId,
              action: 'DISCOUNT_APPROVED',
              actorUserId: actor.userId,
              actorName: actor.fullName || actor.userId,
              actorRole: actor.role,
              summary: `Admin ${actor.userId} approved ${strictBilling.discountType} discount (${strictBilling.discountValue} -> ₹${manualDiscountAmount.toFixed(2)}). Net Payable: ₹${finalNetPayable.toFixed(2)}.`,
              metadata: {
                discountType: strictBilling.discountType,
                discountValue: strictBilling.discountValue,
                manualDiscountAmount,
                discountReason: discountReason || undefined,
              },
              createdAt: now,
            };
          }

          let zeroPayableSettlement: ErpApplication['zeroPayableSettlement'] = null;
          let zeroPayableAuditRecord: PaymentAuditLogRecord | null = null;
          if (mode === 'Submitted' && finalNetPayablePaise === 0) {
            const zAuditId = makeRecId('PAUD');
            const zReason =
              discountReason ||
              (totalRewardDiscountAmount > 0
                ? '100% covered by Discount & Rewards'
                : '100% Discount / Zero Payable Settlement');
            zeroPayableSettlement = {
              settledAt: now,
              settledBy: actor.userId,
              reason: zReason,
              auditId: zAuditId,
            };
            zeroPayableAuditRecord = {
              auditId: zAuditId,
              applicationNo,
              customerId: customer.customerId,
              action: 'ZERO_PAYABLE_SETTLED',
              actorUserId: actor.userId,
              actorName: actor.fullName || actor.userId,
              actorRole: actor.role,
              summary: `Application ${applicationNo} settled with ₹0 Net Payable (no MCR receipt issued).`,
              metadata: {
                grossBillAmount,
                discountAmount: combinedDiscountAmount,
                reason: zReason,
              },
              createdAt: now,
            };
          }

          const newApp: ErpApplication = {
            id: erp.nextNumericId('app'),
            applicationNo,
            financialYear: fy,
            customerId: customer.customerId,
            customerSnapshot: {
              customerId: customer.customerId,
              fullName: customer.fullName,
              fatherOrHusbandName: customer.fatherOrHusbandName,
              dob: customer.dob,
              gender: customer.gender,
              mobile: customer.mobile,
              whatsapp: customer.whatsapp,
              village: customer.village,
              presentAddress: customer.presentAddress,
            },
            serviceId: service.serviceId,
            serviceSnapshot: {
              serviceId: service.serviceId,
              serviceCode:
                resolvedItems.length > 1
                  ? `${service.serviceCode} (+${resolvedItems.length - 1})`
                  : service.serviceCode,
              name: combinedServiceName,
              categoryName: Array.from(new Set(resolvedItems.map((i) => i.service.categoryName))).join(', '),
              appliedFormVersion: formVersion.versionNo,
              formFieldsSnapshot: JSON.parse(JSON.stringify(formFields)),
              requiredDocsSnapshot: JSON.parse(JSON.stringify(service.requiredDocuments)),
              customerChargeSnapshot: totalCustomerCharge,
              serviceCostSnapshot: totalServiceCost,
              profitSnapshot: totalProfitAmount,
              termsSnapshot: service.termsAndConditions,
              serviceItems: serviceItemsSnapshot,
              ...(pvcQuote?.wholesaleShop
                ? {
                    wholesaleShopId: pvcQuote.wholesaleShop.id,
                    wholesaleShopName: pvcQuote.wholesaleShop.shopName,
                  }
                : {}),
            },
            subtotalAmount: grossBillAmount,
            govtFeeAmount,
            otherChargesAmount,
            grossBillAmount,
            manualDiscountAmount,
            scratchDiscountAmount,
            referralDiscountAmount,
            totalRewardDiscountAmount,
            rewardsConsentGranted: Boolean(
              b.rewardsConsentGranted ?? b.applyRewards ?? (totalRewardDiscountAmount > 0)
            ),
            rewardsRedeemedApplied: false,
            discountType: strictBilling.discountType,
            discountMode: strictBilling.discountType,
            discountValue: strictBilling.discountValue,
            discountAmount: combinedDiscountAmount,
            discountReason:
              discountReason ||
              (totalRewardDiscountAmount > 0
                ? `Rewards applied (Scratch ₹${scratchDiscountAmount}, Referral ₹${referralDiscountAmount})`
                : undefined),
            discountApprovedBy: manualDiscountPaise > 0 ? actor.userId : null,
            discountApprovedAt: manualDiscountPaise > 0 ? now : null,
            discountAdjustments: manualDiscountPaise > 0 ? [
              {
                adjustmentId: makeRecId('DADJ'),
                previousType: strictBilling.discountType,
                previousValue: 0,
                previousAmount: 0,
                newType: strictBilling.discountType,
                newValue: strictBilling.discountValue,
                newAmount: manualDiscountAmount,
                reason: discountReason || 'Initial discount approved on creation',
                adjustedBy: actor.userId,
                adjustedByRole: actor.role,
                adjustedAt: now,
              },
            ] : [],
            zeroPayableSettlement,
            promisedPaymentDate: mode === 'Submitted' && expectedBalanceDuePaise > 0 ? resolvedPromisedDate : null,
            nextFollowUpDate: mode === 'Submitted' && expectedBalanceDuePaise > 0 ? resolvedNextFollowUpDate : null,
            draftBillingPlan:
              mode === 'Draft' && (b.draftBillingPlan || resolvedPromisedDate || b.initialPayment?.paymentMethod)
                ? {
                    plannedPaymentAmount:
                      b.draftBillingPlan?.plannedPaymentAmount !== undefined
                        ? fromPaise(Math.max(0, toPaise(Number(b.draftBillingPlan.plannedPaymentAmount) || 0)))
                        : undefined,
                    paymentMethod: sanitizeText(String(b.draftBillingPlan?.paymentMethod || b.initialPayment?.paymentMethod || '')),
                    promisedPaymentDate: resolvedPromisedDate,
                    nextFollowUpDate: resolvedNextFollowUpDate,
                  }
                : null,
            formData: validation.cleaned,
            status: mode,
            assignedStaffId,
            assignedCounterCode,
            submissionDate: mode === 'Submitted' ? now : null,
            expectedCompletionDate,
            actualCompletionDate: null,
            slaPausedMinutes: 0,
            mandatoryDocExceptionReason: null,
            duplicateOverrideReason: b.duplicateOverrideReason
              ? sanitizeText(String(b.duplicateOverrideReason))
              : null,
            references: [],
            statusHistory: [
              {
                id: erp.nextNumericId('statusEvt'),
                previousStatus: null,
                newStatus: mode,
                changedBy: actor.userId,
                changedByRole: actor.role,
                remarks: mode === 'Draft' ? 'Saved as Draft application' : 'Application formally submitted',
                reason: 'Initial creation',
                changedAt: now,
              },
            ],
            assignmentHistory: [
              {
                id: erp.nextNumericId('assign'),
                previousStaffId: null,
                newStaffId: assignedStaffId,
                previousCounterCode: null,
                newCounterCode: assignedCounterCode,
                assignedBy: actor.userId,
                reason: 'Initial application intake assignment',
                assignedAt: now,
              },
            ],
            archivedAt: null,
            archivedBy: null,
            deletionProposalStatus: 'None',
            createdBy: actor.userId,
            createdAt: now,
            updatedAt: now,
          };

          erp.applications.unshift(newApp);
          if (discountAuditRecord) {
            erp.paymentAuditLogs.unshift(discountAuditRecord);
            createdMasterEntries.push({
              collection: 'masterSettings',
              docId: `paymentAuditLog:${discountAuditRecord.auditId}`,
              record: discountAuditRecord as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }
          if (zeroPayableAuditRecord) {
            erp.paymentAuditLogs.unshift(zeroPayableAuditRecord);
            createdMasterEntries.push({
              collection: 'masterSettings',
              docId: `paymentAuditLog:${zeroPayableAuditRecord.auditId}`,
              record: zeroPayableAuditRecord as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }

          for (const d of initialDocsInput) {
            const mime = d.mimeType as 'application/pdf' | 'image/jpeg' | 'image/png';
            erp.documents.unshift({
              id: erp.nextNumericId('doc'),
              fileUuid: crypto.randomUUID(),
              applicationNo,
              customerId: customer.customerId,
              docKey: sanitizeText(String(d.docKey || 'supporting_doc')),
              category: sanitizeText(String(d.category || 'Supporting Document')),
              originalName: sanitizeText(String(d.originalName)),
              mimeType: mime,
              fileSizeBytes: Number(d.fileSizeBytes ?? d.sizeBytes ?? 0),
              contentBase64: undefined,
              storageUrl:
                typeof d.storageUrl === 'string' && d.storageUrl.trim()
                  ? sanitizeText(d.storageUrl.trim()).slice(0, 1000)
                  : undefined,
              storagePath:
                typeof d.storagePath === 'string' && d.storagePath.trim()
                  ? sanitizeText(d.storagePath.trim()).slice(0, 300)
                  : undefined,
              verificationStatus: 'Pending',
              versionNo: 1,
              uploadedBy: actor.userId,
              uploadedAt: now,
              deletedAt: null,
              verificationHistory: [
                {
                  status: 'Pending',
                  actor: actor.userId,
                  reason: 'Document metadata recorded during application creation',
                  at: now,
                },
              ],
            });
          }

          let initialPaymentTxnId = '';
          let initialPaymentInvoiceNo: string | undefined;
          let initialPaymentConfirmed = false;
          let createdPaymentRecord: (typeof erp.payments)[number] | null = null;
          if (mode === 'Submitted' && validatedInitialPayAmtPaise > 0) {
            const amt = fromPaise(validatedInitialPayAmtPaise);
            const method = validatedInitialPayMethod;
            const receiptNo = await p3.docSequence.allocateNext('RECEIPT', p3.globalConfig.prefixes.RECEIPT);
            const invoiceNo =
              validatedInitialPayAmtPaise >= finalNetPayablePaise
                ? await p3.docSequence.allocateNext('INVOICE', p3.globalConfig.prefixes.INVOICE)
                : undefined;
            const initialPaymentRecord = {
              id: erp.nextNumericId('payment'),
              transactionId: `TXN-${Date.now().toString().slice(-8)}-${erp.payments.length + 1}`,
              receiptNo,
              invoiceNo,
              applicationNo,
              customerId: customer.customerId,
              customerName: customer.fullName,
              serviceId: service.serviceId,
              serviceName: combinedServiceName,
              counterCode: assignedCounterCode,
              collectedBy: actor.userId,
              paymentType: (validatedInitialPayAmtPaise >= finalNetPayablePaise ? 'Full' : 'Advance') as
                | 'Advance'
                | 'Partial'
                | 'Full',
              paymentMethod: method,
              upiReference: validatedUpiRef || undefined,
              amount: amt,
              signedAmount: amt,
              entryKind: 'PAYMENT' as const,
              verificationStatus: (method === 'UPI' ? 'Pending Verification' : 'Confirmed') as
                | 'Pending Verification'
                | 'Confirmed',
              verifiedBy: method === 'UPI' ? null : actor.userId,
              verifiedAt: method === 'UPI' ? null : now,
              recordedAt: now,
              notes: sanitizeText(String(b.initialPayment?.notes ?? 'Initial intake payment')),
            };
            erp.payments.unshift(initialPaymentRecord);
            createdPaymentRecord = initialPaymentRecord;
            createdPaymentTxnId = initialPaymentRecord.transactionId;
            initialPaymentTxnId = initialPaymentRecord.transactionId;
            initialPaymentInvoiceNo = invoiceNo;
            initialPaymentConfirmed = initialPaymentRecord.verificationStatus === 'Confirmed';

            const payAudit: PaymentAuditLogRecord = {
              auditId: makeRecId('PAUD'),
              applicationNo,
              customerId: customer.customerId,
              action: 'PAYMENT_RECORDED',
              actorUserId: actor.userId,
              actorName: actor.fullName || actor.userId,
              actorRole: actor.role,
              summary: `Initial ${method} payment ₹${amt.toFixed(2)} (${receiptNo}) recorded on submission.`,
              metadata: { transactionId: initialPaymentRecord.transactionId, receiptNo, amount: amt, method },
              createdAt: now,
            };
            erp.paymentAuditLogs.unshift(payAudit);
            createdMasterEntries.push({
              collection: 'masterSettings',
              docId: `paymentAuditLog:${payAudit.auditId}`,
              record: payAudit as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }

          // Phase 11 Promise Date & Due Tracking creation (Submitted apps with remaining due only)
          if (mode === 'Submitted' && expectedBalanceDuePaise > 0 && resolvedPromisedDate) {
            const remainingDueNum = fromPaise(expectedBalanceDuePaise);
            const promiseRec: CustomerPromiseRecord = {
              promiseId: makeRecId('PRM'),
              applicationNo,
              customerId: customer.customerId,
              customerName: customer.fullName,
              remainingDueAtPromise: remainingDueNum,
              previousPromisedDate: null,
              promisedPaymentDate: resolvedPromisedDate,
              nextFollowUpDate: resolvedNextFollowUpDate,
              quickDaysSelected: resolvedQuickDays,
              notes: sanitizeText(String(b.promiseNotes || b.followUpNotes || 'Set during application creation')),
              assignedUserId: assignedStaffId,
              assignedUserName: assignedStaffName,
              status: 'Active',
              source: 'manual',
              syncNextFollowUp,
              setBy: actor.userId,
              setAt: now,
              createdBy: actor.userId,
              createdAt: now,
            };
            erp.customerPromises.unshift(promiseRec);
            createdMasterEntries.push({
              collection: 'masterSettings',
              docId: `customerPromise:${promiseRec.promiseId}`,
              record: promiseRec as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });

            const fuRec: PaymentFollowUpRecord = {
              followUpId: makeRecId('PFU'),
              applicationNo,
              customerId: customer.customerId,
              customerName: customer.fullName,
              customerMobile: customer.mobile || '',
              totalPayable: finalNetPayable,
              cumulativePaid: fromPaise(expectedConfirmedPaidPaise),
              remainingDue: remainingDueNum,
              previousPromisedDate: null,
              currentPromisedDate: resolvedPromisedDate,
              lastContactDate: todayKolkata,
              nextFollowUpDate: resolvedNextFollowUpDate || resolvedPromisedDate,
              contactMethod: 'In-Person',
              notes: promiseRec.notes,
              assignedUserId: assignedStaffId,
              assignedUserName: assignedStaffName,
              status: resolvedPromisedDate === todayKolkata ? 'Due Today' : 'Customer Promised Payment',
              history: [
                {
                  entryId: makeRecId('FHE'),
                  timestamp: now,
                  actorUserId: actor.userId,
                  actorName: actor.fullName || actor.userId,
                  actorRole: actor.role,
                  contactMethod: 'In-Person',
                  previousStatus: null,
                  newStatus: resolvedPromisedDate === todayKolkata ? 'Due Today' : 'Customer Promised Payment',
                  previousPromisedDate: null,
                  newPromisedDate: resolvedPromisedDate,
                  newNextFollowUpDate: resolvedNextFollowUpDate || resolvedPromisedDate,
                  notes: promiseRec.notes,
                },
              ],
              createdBy: actor.userId,
              createdAt: now,
              updatedAt: now,
            };
            erp.recoveryFollowUps.unshift(fuRec);
            createdMasterEntries.push({
              collection: 'masterSettings',
              docId: `recoveryFollowUp:${fuRec.followUpId}`,
              record: fuRec as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });

            const diffDays = diffKolkataDays(todayKolkata, resolvedPromisedDate);
            if (diffDays >= 0 && diffDays <= 3) {
              const kind = diffDays === 0 ? 'DUE_TODAY' : 'UPCOMING';
              const eventKey = `${applicationNo}:${kind}:${resolvedPromisedDate}`;
              const remRec: ReminderEventRecord = {
                reminderId: makeRecId('REM'),
                eventKey,
                kind,
                applicationNo,
                customerId: customer.customerId,
                customerName: customer.fullName,
                customerMobile: customer.mobile || '',
                remainingDue: remainingDueNum,
                targetDate: resolvedPromisedDate,
                assignedUserId: assignedStaffId,
                channel: 'IN_APP',
                deliveryStatus: 'Delivered',
                message:
                  diffDays === 0
                    ? `DUE TODAY: ${customer.fullName} promised ₹${remainingDueNum.toFixed(2)} today for ${applicationNo}.`
                    : `UPCOMING: ${customer.fullName} payment of ₹${remainingDueNum.toFixed(2)} is due on ${resolvedPromisedDate} for ${applicationNo}.`,
                createdAt: now,
                updatedAt: now,
              };
              erp.reminderEvents.unshift(remRec);
              createdMasterEntries.push({
                collection: 'masterSettings',
                docId: `reminderEvent:${remRec.reminderId}`,
                record: remRec as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              });
            }

            const prAudit: PaymentAuditLogRecord = {
              auditId: makeRecId('PAUD'),
              applicationNo,
              customerId: customer.customerId,
              action: 'PROMISE_SET',
              actorUserId: actor.userId,
              actorName: actor.fullName || actor.userId,
              actorRole: actor.role,
              summary: `Promised payment date ${resolvedPromisedDate} set during creation (Due: ₹${remainingDueNum.toFixed(2)}).`,
              metadata: {
                promiseId: promiseRec.promiseId,
                promisedPaymentDate: resolvedPromisedDate,
                nextFollowUpDate: resolvedNextFollowUpDate,
                quickDaysSelected: resolvedQuickDays,
              },
              createdAt: now,
            };
            erp.paymentAuditLogs.unshift(prAudit);
            createdMasterEntries.push({
              collection: 'masterSettings',
              docId: `paymentAuditLog:${prAudit.auditId}`,
              record: prAudit as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }

          const zeroInv =
            (initialPaymentConfirmed ||
              (finalNetPayable === 0 && totalRewardDiscountAmount > 0 && mode === 'Submitted')) &&
            !initialPaymentInvoiceNo &&
            finalNetPayable === 0
              ? await p3.docSequence.allocateNext('INVOICE', p3.globalConfig.prefixes.INVOICE)
              : initialPaymentInvoiceNo;

          let createdPvcOrder: ReturnType<CscStore['createPvcOrder']> | null = null;
          if (hasPvcSelected && cscStore && pvcQuote?.hasPvcLines) {
            const pvcShareRatio =
              grossBillAmount > 0
                ? pvcQuote.subtotalAmount >= grossBillAmount - 0.01
                  ? 1
                  : Math.max(0, Math.min(1, pvcQuote.subtotalAmount / grossBillAmount))
                : 0;
            const allocatedDiscount =
              pvcShareRatio === 1
                ? combinedDiscountAmount
                : round2(combinedDiscountAmount * pvcShareRatio);
            const pvcGrandTotal = round2(Math.max(0, pvcQuote.subtotalAmount - allocatedDiscount));
            const pvcAdvance =
              initialPaymentConfirmed && createdPaymentRecord
                ? round2(
                    Math.min(
                      pvcGrandTotal,
                      pvcShareRatio === 1
                        ? createdPaymentRecord.amount
                        : round2(createdPaymentRecord.amount * pvcShareRatio)
                    )
                  )
                : 0;

            createdPvcOrder = cscStore.createPvcOrder(
              {
                orderMode: pvcQuote.mode,
                customerId: customer.customerId,
                customerName: customer.fullName,
                mobile: customer.mobile,
                address: customer.presentAddress || customer.village,
                country: customer.country || 'India',
                pinCode: customer.pinCode,
                shopId: pvcQuote.wholesaleShop?.id,
                parentApplicationId: String(newApp.id),
                parentApplicationNo: newApp.applicationNo,
                items: pvcQuote.lines.map((l) => ({
                  cardTypeId: l.cardTypeId,
                  quantity: l.quantity,
                })),
                discountType: 'FLAT',
                discountValue: allocatedDiscount,
                discountAmount: allocatedDiscount,
                discountReason: newApp.discountReason,
                maxDiscountPercent: p3.globalConfig?.maxDiscountPercent,
                advancePayment: pvcAdvance,
                paymentMethod: createdPaymentRecord?.paymentMethod,
                paymentReference: createdPaymentRecord?.upiReference,
                initialReceiptNumber:
                  pvcAdvance > 0 && createdPaymentRecord ? createdPaymentRecord.receiptNo : undefined,
                initialPaymentMirrored: true,
                orderDate: now.slice(0, 10),
                remarks: `Linked to ${newApp.applicationNo}`,
              },
              {
                userId: actor.userId,
                fullName: actor.fullName || actor.userId,
              }
            );
          }

          let createdGlVoucher: ReturnType<FinanceStore['syncErpPaymentToGl']> = null;
          if (financeStore && createdPaymentRecord && initialPaymentConfirmed) {
            createdGlVoucher = financeStore.syncErpPaymentToGl(
              createdPaymentRecord.transactionId,
              actor.userId
            );
          }

          erp.runAutomationsForEvent({
            trigger: mode === 'Submitted' ? 'APPLICATION_SUBMITTED' : 'APPLICATION_CREATED',
            app: newApp,
            actorUserId: actor.userId,
            actorRole: actor.role,
          });
          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'applications',
                docId: newApp.applicationNo,
                record: newApp as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
              ...(createdPaymentRecord
                ? [
                    {
                      collection: 'payments' as const,
                      docId: createdPaymentRecord.transactionId,
                      record: createdPaymentRecord as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                      uniqueRefs: [
                        ...(createdPaymentRecord.receiptNo
                          ? [
                              {
                                namespace: 'receipt_no',
                                key: createdPaymentRecord.receiptNo,
                                message: `Duplicate receipt number (${createdPaymentRecord.receiptNo}) detected.`,
                              },
                            ]
                          : []),
                        ...(createdPaymentRecord.invoiceNo
                          ? [
                              {
                                namespace: 'invoice_no',
                                key: createdPaymentRecord.invoiceNo,
                                message: `Duplicate invoice number (${createdPaymentRecord.invoiceNo}) detected.`,
                              },
                            ]
                          : []),
                        ...(createdPaymentRecord.upiReference
                          ? [
                              {
                                namespace: 'upi_ref',
                                key: createdPaymentRecord.upiReference,
                                message: `Duplicate UPI Reference (${createdPaymentRecord.upiReference}) detected.`,
                              },
                            ]
                          : []),
                      ],
                    },
                  ]
                : []),
              ...(createdPvcOrder
                ? [
                    {
                      collection: 'pvcOrders' as const,
                      docId: createdPvcOrder.orderId || String(createdPvcOrder.id),
                      record: createdPvcOrder as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
              ...(createdGlVoucher
                ? [
                    {
                      collection: 'vouchers' as const,
                      docId: createdGlVoucher.voucherNo,
                      record: createdGlVoucher as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
              ...createdMasterEntries,
            ],
          });

          const postCommitTasks: Array<Promise<unknown>> = [];
          if (createdPaymentRecord) {
            postCommitTasks.push(
              dispatchPaymentReceivedNotifications({
                customer,
                applicationNo,
                receiptNo: createdPaymentRecord.receiptNo,
                amount: createdPaymentRecord.amount,
                paymentMethod: createdPaymentRecord.paymentMethod,
                verificationStatus: createdPaymentRecord.verificationStatus,
                actorUserId: actor.userId,
                includeDashboard: true,
              })
            );
          }

          if (
            initialPaymentConfirmed ||
            (finalNetPayable === 0 && totalRewardDiscountAmount > 0 && mode === 'Submitted')
          ) {
            postCommitTasks.push(
              (async () => {
                const prevRedeemedApplied = Boolean(newApp.rewardsRedeemedApplied);
                await resolveApplicationPaymentAndRewardsHooks({
                  erp,
                  application: newApp,
                  actorUserId: actor.userId,
                  paymentTxnId: initialPaymentTxnId || `REWARD-SETTLED-${applicationNo}`,
                  invoiceNo: zeroInv,
                });
                if (!prevRedeemedApplied && newApp.rewardsRedeemedApplied) {
                  newApp.updatedAt = new Date().toISOString();
                  await commitRecordRevision({
                    req,
                    collection: 'applications',
                    docId: newApp.applicationNo,
                    record: newApp as unknown as Record<string, unknown>,
                    actorUserId: actor.userId,
                  });
                }
              })()
            );
          }

          const createDashNotif = erp.dispatchNotification({
            customer,
            applicationNo,
            channel: 'DASHBOARD',
            eventKey: mode === 'Submitted' ? 'APPLICATION_SUBMITTED' : 'APPLICATION_CREATED',
            consentCategory: 'STATUS_UPDATE_CONSENT',
            messagePreview: `Application ${applicationNo} (${combinedServiceName}) created with status ${mode}.`,
            actorUserId: actor.userId,
          });
          postCommitTasks.push(
            runCoordinatorProtectedDirectWrite({
              collection: 'notifications',
              docId: `NOTIF-${createDashNotif.id}`,
              label: 'notifications/application_create',
              rawBody: req.body,
              writeFn: () =>
                syncNotificationToFirebase({
                  ...createDashNotif,
                  recipientUid: customer.portalUid || '',
                  recipientUserId: customer.portalUid || '',
                  createdByUid: actor.firebaseUid || actor.userId,
                  isRead: false,
                  readAt: null,
                }),
            })
          );
          if (mode === 'Submitted') {
            const smsNotif = erp.dispatchNotification({
              customer,
              applicationNo,
              channel: 'SMS',
              eventKey: 'APPLICATION_SUBMITTED',
              consentCategory: 'SMS_CONSENT',
              messagePreview: `Dear ${customer.fullName}, your application ${applicationNo} for ${combinedServiceName} is Submitted.`,
              actorUserId: actor.userId,
            });
            postCommitTasks.push(
              runCoordinatorProtectedDirectWrite({
                collection: 'notifications',
                docId: `NOTIF-${smsNotif.id}`,
                label: 'notifications/application_submit_sms',
                rawBody: req.body,
                writeFn: () =>
                  syncNotificationToFirebase({
                    ...smsNotif,
                    recipientUid: customer.portalUid || '',
                    recipientUserId: customer.portalUid || '',
                    createdByUid: actor.firebaseUid || actor.userId,
                    isRead: false,
                    readAt: null,
                  }),
              })
            );
            if (customer.consents.find((c) => c.category === 'SMS_CONSENT')?.granted && customer.mobile) {
              void sendFast2SmsTemplateMessage({
                mobile: customer.mobile,
                purpose: 'SERVICE_REQUEST',
                variables: [applicationNo, combinedServiceName],
                fallbackText: `Dear ${customer.fullName}, your service request ${applicationNo} (${combinedServiceName}) is registered at MUN COMPUTER.`,
                runtimeConfig: erp.phase03Store.getSmsGatewayConfig(),
              }).catch((err) => {
                console.warn('[Fast2SMS Warning] application create SMS:', err instanceof Error ? err.message : String(err));
              });
            }
          }
          await Promise.all(postCommitTasks);

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: mode === 'Submitted' ? 'CREATE_AND_SUBMIT_APPLICATION' : 'CREATE_DRAFT_APPLICATION',
            applicationNo,
            newValue: `${serviceItemsSnapshot.map((i) => `${i.serviceId}x${i.quantity}`).join(',')} -> ${customer.customerId}`,
            reason: b.duplicateOverrideReason
              ? `Duplicate override: ${sanitizeText(String(b.duplicateOverrideReason))}`
              : 'Application registered',
            ipAddress: getIp(req),
          });

          return {
            applicationNo: newApp.applicationNo,
            payload: enrichApplication(newApp, true),
          };
        },
      });

      if (duplicate) {
        return ok(res, result.payload, `Application ${result.applicationNo} already created (idempotent replay).`, 200);
      }
      return ok(res, result.payload, `Application ${result.applicationNo} (${mode}) created.`, 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.applications.length > prevAppsLen && createdAppNo) {
          erp.applications = erp.applications.filter((a) => a.applicationNo !== createdAppNo);
        }
        if (erp.documents.length > prevDocsLen && createdAppNo) {
          erp.documents = erp.documents.filter((d) => d.applicationNo !== createdAppNo);
        }
        if (erp.payments.length > prevPaymentsLen && createdPaymentTxnId) {
          erp.payments = erp.payments.filter((p) => p.transactionId !== createdPaymentTxnId);
        }
        if (erp.customerPromises.length > prevPromisesLen && createdAppNo) {
          erp.customerPromises = erp.customerPromises.filter((p) => p.applicationNo !== createdAppNo);
        }
        if (erp.recoveryFollowUps.length > prevRecoveryFollowUpsLen && createdAppNo) {
          erp.recoveryFollowUps = erp.recoveryFollowUps.filter((f) => f.applicationNo !== createdAppNo);
        }
        if (erp.reminderEvents.length > prevReminderEventsLen && createdAppNo) {
          erp.reminderEvents = erp.reminderEvents.filter((r) => r.applicationNo !== createdAppNo);
        }
        if (erp.paymentAuditLogs.length > prevPaymentAuditLogsLen && createdAppNo) {
          erp.paymentAuditLogs = erp.paymentAuditLogs.filter((l) => l.applicationNo !== createdAppNo);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
        if (erp.notifications.length > prevNotificationsLen) {
          erp.notifications.splice(0, erp.notifications.length - prevNotificationsLen);
        }
        if (cscStore && prevCscSnap) {
          cscStore.hydrateSnapshot(prevCscSnap);
        }
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  // Validated 12-Status Workflow Transition Engine (supports Draft -> Submitted billing, MCR & promise settlement)
  app.post('/api/erp/applications/:appNo/status', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) {
      return fail(res, 'Forbidden: cannot modify another staff application.', 403);
    }

    const b = req.body ?? {};
    const { nextStatus, reason, remarks } = b;
    const targetStatus = nextStatus as ErpApplicationStatus;

    if (
      REASONS_REQUIRED_STATUSES.includes(targetStatus) &&
      (!reason || String(reason).trim().length < 3)
    ) {
      return fail(res, `A mandatory reason is required to transition to "${targetStatus}".`, 422);
    }

    // Reopening Rejected / Completed / Cancelled requires APPROVE permission (Admin / Manager)
    if (
      targetStatus === 'Reopened' &&
      !securityStore.hasPermission(actor, 'applications', 'APPROVE')
    ) {
      return fail(res, 'Forbidden: Reopening closed applications requires Manager or Admin approval.', 403);
    }

    // Validate Draft -> Submitted initial payment & promise inputs up front
    const isDraftSubmit = application.status === 'Draft' && targetStatus === 'Submitted';
    let draftSubmitPayPaise = 0;
    let draftSubmitPayMethod: 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Other' = 'Cash';
    let draftSubmitUpiRef = '';
    const todayKolkata = getKolkataDateStr();
    const maxPromiseKolkata = addKolkataDays(todayKolkata, 365);
    let resolvedPromisedDate: string | null = null;
    let resolvedQuickDays: number | null = null;
    let resolvedNextFollowUpDate: string | null = null;
    const syncNextFollowUp = b.syncNextFollowUp !== false;

    if (isDraftSubmit) {
      const currPayState = computeApplicationPaymentState({
        application,
        payments: erp.payments,
        refunds: erp.refunds,
        corrections: erp.paymentCorrections,
      });
      const currentDuePaise = toPaise(currPayState.balanceDue);

      if (b.initialPayment !== undefined && b.initialPayment !== null) {
        const rawAmt =
          b.initialPayment.amount !== undefined &&
          b.initialPayment.amount !== null &&
          String(b.initialPayment.amount).trim() !== ''
            ? Number(b.initialPayment.amount)
            : 0;
        if (!Number.isFinite(rawAmt) || rawAmt < 0) {
          return fail(res, 'Payment amount must be a valid non-negative number.', 422);
        }
        const payPaise = toPaise(rawAmt);
        if (payPaise > currentDuePaise) {
          return fail(
            res,
            `Payment collected now (₹${fromPaise(payPaise).toFixed(2)}) cannot exceed remaining Balance Due (₹${currPayState.balanceDue.toFixed(2)}).`,
            422
          );
        }
        if (payPaise > 0) {
          draftSubmitPayPaise = payPaise;
          draftSubmitPayMethod = (['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'].includes(
            String(b.initialPayment.paymentMethod)
          )
            ? b.initialPayment.paymentMethod
            : 'Cash') as 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Other';
          draftSubmitUpiRef =
            draftSubmitPayMethod === 'UPI' && b.initialPayment.upiReference
              ? sanitizeText(String(b.initialPayment.upiReference)).trim()
              : '';
          if (draftSubmitPayMethod === 'UPI' && draftSubmitUpiRef.length < 4) {
            return fail(res, 'UPI Transaction Reference ID (min 4 characters) is required for UPI settlements.', 422);
          }
          if (draftSubmitPayMethod === 'UPI' && draftSubmitUpiRef) {
            const dupUpi = erp.payments.find(
              (p) =>
                p.verificationStatus !== 'Rejected' &&
                String(p.upiReference || '').trim().toLowerCase() === draftSubmitUpiRef.toLowerCase()
            );
            if (dupUpi) {
              return fail(res, `Duplicate UPI Reference (${draftSubmitUpiRef}) already recorded on ${dupUpi.receiptNo}.`, 409);
            }
          }
        }
      }

      const hasQuickDays =
        b.promiseQuickDays !== undefined &&
        b.promiseQuickDays !== null &&
        String(b.promiseQuickDays).trim() !== '';
      const rawPromisedDate =
        typeof b.promisedPaymentDate === 'string' && b.promisedPaymentDate.trim()
          ? b.promisedPaymentDate.trim()
          : '';
      const rawNextFollowUpDate =
        typeof b.nextFollowUpDate === 'string' && b.nextFollowUpDate.trim()
          ? b.nextFollowUpDate.trim()
          : '';

      if (hasQuickDays || rawPromisedDate || rawNextFollowUpDate) {
        if (actor.role !== 'ADMIN' && actor.role !== 'MANAGER') {
          return fail(
            res,
            'Forbidden: Only Admin or Manager can set promised payment dates or follow-up dates.',
            403
          );
        }
      }

      if (hasQuickDays) {
        const qd = Number(b.promiseQuickDays);
        if (!Number.isFinite(qd) || qd < 0 || qd > 365) {
          return fail(res, 'Promised quick days must be between 0 and 365.', 422);
        }
        resolvedQuickDays = Math.trunc(qd);
        resolvedPromisedDate = addKolkataDays(todayKolkata, resolvedQuickDays);
      } else if (rawPromisedDate) {
        if (!isValidIsoDateStr(rawPromisedDate)) {
          return fail(res, 'Invalid promisedPaymentDate format. Use YYYY-MM-DD.', 422);
        }
        if (rawPromisedDate < todayKolkata || rawPromisedDate > maxPromiseKolkata) {
          return fail(res, 'Promised payment date must be between today and 365 days ahead.', 422);
        }
        resolvedPromisedDate = rawPromisedDate;
      }

      if (rawNextFollowUpDate) {
        if (!isValidIsoDateStr(rawNextFollowUpDate) || rawNextFollowUpDate < todayKolkata || rawNextFollowUpDate > maxPromiseKolkata) {
          return fail(res, 'Next follow-up date must be a valid date between today and 365 days ahead.', 422);
        }
        resolvedNextFollowUpDate = rawNextFollowUpDate;
      } else if (resolvedPromisedDate && syncNextFollowUp) {
        resolvedNextFollowUpDate = resolvedPromisedDate;
      }

      const expectedPaidNowPaise =
        draftSubmitPayPaise > 0 && draftSubmitPayMethod !== 'UPI' ? draftSubmitPayPaise : 0;
      const expectedAfterDuePaise = Math.max(0, currentDuePaise - expectedPaidNowPaise);
      if (resolvedPromisedDate && expectedAfterDuePaise === 0) {
        return fail(res, 'Cannot set a customer promise date when Balance Due is ₹0.', 422);
      }
    }

    const prevApp = fastCloneSnapshotValue(application);
    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevPaymentsLen = erp.payments.length;
    const prevPromisesLen = erp.customerPromises.length;
    const prevFollowUpsLen = erp.recoveryFollowUps.length;
    const prevRemindersLen = erp.reminderEvents.length;
    const prevAuditLen = erp.paymentAuditLogs.length;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
    const prevNotificationsLen = erp.notifications.length;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `erp:applications:status:${application.applicationNo}:${targetStatus}`,
        actorUserId: actor.userId,
        lockKey: `erp:applications:${application.applicationNo}`,
        run: async () => {
          const allowedNext = ALLOWED_STATUS_TRANSITIONS[application.status] ?? [];
          if (!allowedNext.includes(targetStatus)) {
            throw new HttpValidationError(
              `Invalid workflow transition: "${application.status}" cannot transition directly to "${targetStatus}".`,
              422
            );
          }

          const now = new Date().toISOString();
          const prevStatus = application.status;
          const makeRecId = (prefix: string) =>
            `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

          if (isDraftSubmit) {
            application.submissionDate = now;
          }

          application.status = targetStatus;
          if (targetStatus === 'Completed' || targetStatus === 'Approved') {
            application.actualCompletionDate = application.actualCompletionDate ?? now;
          }
          application.updatedAt = now;

          const trimmedReason = String(reason ?? '').trim();
          const effectiveReason =
            sanitizeText(trimmedReason) ||
            (targetStatus === 'Completed' ? 'Marked as Completed' : 'Status workflow update');

          if (targetStatus === 'Cancelled' || targetStatus === 'Rejected') {
            await reverseRewardsForInvoice(erp, {
              invoiceRef: application.applicationNo,
              reason: effectiveReason || `Application ${targetStatus}`,
              actorUserId: actor.userId,
            });
          }

          application.statusHistory.unshift({
            id: erp.nextNumericId('statusEvt'),
            previousStatus: prevStatus,
            newStatus: targetStatus,
            changedBy: actor.userId,
            changedByRole: actor.role,
            remarks: sanitizeText(String(remarks ?? '')),
            reason: effectiveReason,
            changedAt: now,
          });

          const atomicEntries: Array<{
            collection: 'applications' | 'payments' | 'pvcOrders' | 'vouchers' | 'masterSettings';
            docId: string;
            record: Record<string, unknown>;
            requireExpectedIfExisting?: boolean;
            uniqueRefs?: Array<{ namespace: string; key: string; message?: string }>;
          }> = [];

          let createdPaymentRecord: (typeof erp.payments)[number] | null = null;
          let createdGlVoucher: ReturnType<FinanceStore['syncErpPaymentToGl']> = null;
          let mirroredPvc: ReturnType<CscStore['mirrorApplicationPaymentToPvcOrder']> = null;
          const customer = erp.customers.find((c) => c.customerId === application.customerId);

          if (isDraftSubmit) {
            const stateBeforePay = computeApplicationPaymentState({
              application,
              payments: erp.payments,
              refunds: erp.refunds,
              corrections: erp.paymentCorrections,
            });
            const dueBeforePaise = toPaise(stateBeforePay.balanceDue);

            if (draftSubmitPayPaise > 0) {
              const amt = fromPaise(draftSubmitPayPaise);
              const receiptNo = await p3.docSequence.allocateNext('RECEIPT', p3.globalConfig.prefixes.RECEIPT);
              const becomesFull = draftSubmitPayPaise >= dueBeforePaise;
              const invoiceNo = becomesFull
                ? await p3.docSequence.allocateNext('INVOICE', p3.globalConfig.prefixes.INVOICE)
                : undefined;

              createdPaymentRecord = {
                id: erp.nextNumericId('payment'),
                transactionId: `TXN-${Date.now().toString().slice(-8)}-${erp.payments.length + 1}`,
                receiptNo,
                invoiceNo,
                applicationNo: application.applicationNo,
                customerId: application.customerId,
                customerName: application.customerSnapshot.fullName,
                serviceId: application.serviceId,
                serviceName: application.serviceSnapshot.name,
                counterCode: application.assignedCounterCode || 'COUNTER-2',
                collectedBy: actor.userId,
                paymentType: (becomesFull ? 'Full' : 'Advance') as 'Advance' | 'Partial' | 'Full',
                paymentMethod: draftSubmitPayMethod,
                upiReference: draftSubmitUpiRef || undefined,
                amount: amt,
                signedAmount: amt,
                entryKind: 'PAYMENT',
                verificationStatus: (draftSubmitPayMethod === 'UPI' ? 'Pending Verification' : 'Confirmed') as
                  | 'Pending Verification'
                  | 'Confirmed',
                verifiedBy: draftSubmitPayMethod === 'UPI' ? null : actor.userId,
                verifiedAt: draftSubmitPayMethod === 'UPI' ? null : now,
                recordedAt: now,
                notes: sanitizeText(String(b.initialPayment?.notes ?? 'Initial payment collected on Draft submit')),
              };
              erp.payments.unshift(createdPaymentRecord);

              atomicEntries.push({
                collection: 'payments',
                docId: createdPaymentRecord.transactionId,
                record: createdPaymentRecord as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
                uniqueRefs: [
                  {
                    namespace: 'receipt_no',
                    key: createdPaymentRecord.receiptNo,
                    message: `Duplicate receipt number (${createdPaymentRecord.receiptNo}) detected.`,
                  },
                  ...(createdPaymentRecord.invoiceNo
                    ? [
                        {
                          namespace: 'invoice_no',
                          key: createdPaymentRecord.invoiceNo,
                          message: `Duplicate invoice number (${createdPaymentRecord.invoiceNo}) detected.`,
                        },
                      ]
                    : []),
                  ...(createdPaymentRecord.upiReference
                    ? [
                        {
                          namespace: 'upi_ref',
                          key: createdPaymentRecord.upiReference,
                          message: `Duplicate UPI Reference (${createdPaymentRecord.upiReference}) detected.`,
                        },
                      ]
                    : []),
                ],
              });

              if (financeStore && createdPaymentRecord.verificationStatus === 'Confirmed') {
                createdGlVoucher = financeStore.syncErpPaymentToGl(
                  createdPaymentRecord.transactionId,
                  actor.userId
                );
                if (createdGlVoucher) {
                  atomicEntries.push({
                    collection: 'vouchers',
                    docId: createdGlVoucher.voucherNo,
                    record: createdGlVoucher as unknown as Record<string, unknown>,
                    requireExpectedIfExisting: false,
                  });
                }
              }

              if (cscStore && createdPaymentRecord.verificationStatus === 'Confirmed') {
                mirroredPvc = cscStore.mirrorApplicationPaymentToPvcOrder({
                  parentApplicationId: String(application.id),
                  parentApplicationNo: application.applicationNo,
                  receiptNumber: createdPaymentRecord.receiptNo,
                  amount: createdPaymentRecord.amount,
                  paymentMethod: createdPaymentRecord.paymentMethod,
                  paymentType: createdPaymentRecord.paymentType,
                  paymentReference: createdPaymentRecord.upiReference,
                  paymentDate: createdPaymentRecord.recordedAt.slice(0, 10),
                  operatorId: actor.userId,
                  operatorName: actor.fullName || actor.userId,
                });
                if (mirroredPvc?.order) {
                  atomicEntries.push({
                    collection: 'pvcOrders',
                    docId: mirroredPvc.order.orderId || String(mirroredPvc.order.id),
                    record: mirroredPvc.order as unknown as Record<string, unknown>,
                    requireExpectedIfExisting: false,
                  });
                }
              }

              const payAudit: PaymentAuditLogRecord = {
                auditId: makeRecId('PAUD'),
                applicationNo: application.applicationNo,
                customerId: application.customerId,
                action: 'PAYMENT_RECORDED',
                actorUserId: actor.userId,
                actorName: actor.fullName || actor.userId,
                actorRole: actor.role,
                summary: `Recorded ${draftSubmitPayMethod} payment ₹${amt.toFixed(2)} (${receiptNo}) on Draft submit.`,
                metadata: { transactionId: createdPaymentRecord.transactionId, receiptNo, amount: amt },
                createdAt: now,
              };
              erp.paymentAuditLogs.unshift(payAudit);
              atomicEntries.push({
                collection: 'masterSettings',
                docId: `paymentAuditLog:${payAudit.auditId}`,
                record: payAudit as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              });
            }

            const stateAfterPay = computeApplicationPaymentState({
              application,
              payments: erp.payments,
              refunds: erp.refunds,
              corrections: erp.paymentCorrections,
            });
            const afterDuePaise = toPaise(stateAfterPay.balanceDue);

            if (toPaise(stateAfterPay.netPayable) === 0 && !application.zeroPayableSettlement) {
              const zAuditId = makeRecId('PAUD');
              application.zeroPayableSettlement = {
                settledAt: now,
                settledBy: actor.userId,
                reason: application.discountReason || 'Zero Payable Settlement on Draft submission',
                auditId: zAuditId,
              };
              const zAudit: PaymentAuditLogRecord = {
                auditId: zAuditId,
                applicationNo: application.applicationNo,
                customerId: application.customerId,
                action: 'ZERO_PAYABLE_SETTLED',
                actorUserId: actor.userId,
                actorName: actor.fullName || actor.userId,
                actorRole: actor.role,
                summary: `Application ${application.applicationNo} submitted with ₹0 Net Payable (no MCR receipt issued).`,
                createdAt: now,
              };
              erp.paymentAuditLogs.unshift(zAudit);
              atomicEntries.push({
                collection: 'masterSettings',
                docId: `paymentAuditLog:${zAudit.auditId}`,
                record: zAudit as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              });
            }

            if (afterDuePaise > 0 && resolvedPromisedDate) {
              application.promisedPaymentDate = resolvedPromisedDate;
              application.nextFollowUpDate = resolvedNextFollowUpDate;
              application.draftBillingPlan = null;

              const assignedUid = application.assignedStaffId || actor.userId;
              const assignedUname = securityStore.findUserByUserId(assignedUid)?.fullName || assignedUid;
              const promiseRec: CustomerPromiseRecord = {
                promiseId: makeRecId('PRM'),
                applicationNo: application.applicationNo,
                customerId: application.customerId,
                customerName: application.customerSnapshot.fullName,
                remainingDueAtPromise: stateAfterPay.balanceDue,
                previousPromisedDate: null,
                promisedPaymentDate: resolvedPromisedDate,
                nextFollowUpDate: resolvedNextFollowUpDate,
                quickDaysSelected: resolvedQuickDays,
                notes: sanitizeText(String(b.promiseNotes || 'Set during Draft submission')),
                assignedUserId: assignedUid,
                assignedUserName: assignedUname,
                status: 'Active',
                source: 'manual',
                syncNextFollowUp,
                setBy: actor.userId,
                setAt: now,
                createdBy: actor.userId,
                createdAt: now,
              };
              erp.customerPromises.unshift(promiseRec);
              atomicEntries.push({
                collection: 'masterSettings',
                docId: `customerPromise:${promiseRec.promiseId}`,
                record: promiseRec as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              });

              const fuRec: PaymentFollowUpRecord = {
                followUpId: makeRecId('PFU'),
                applicationNo: application.applicationNo,
                customerId: application.customerId,
                customerName: application.customerSnapshot.fullName,
                customerMobile: application.customerSnapshot.mobile || '',
                totalPayable: stateAfterPay.netPayable,
                cumulativePaid: stateAfterPay.netCollected,
                remainingDue: stateAfterPay.balanceDue,
                previousPromisedDate: null,
                currentPromisedDate: resolvedPromisedDate,
                lastContactDate: todayKolkata,
                nextFollowUpDate: resolvedNextFollowUpDate || resolvedPromisedDate,
                contactMethod: 'In-Person',
                notes: promiseRec.notes,
                assignedUserId: assignedUid,
                assignedUserName: assignedUname,
                status: resolvedPromisedDate === todayKolkata ? 'Due Today' : 'Customer Promised Payment',
                history: [
                  {
                    entryId: makeRecId('FHE'),
                    timestamp: now,
                    actorUserId: actor.userId,
                    actorName: actor.fullName || actor.userId,
                    actorRole: actor.role,
                    contactMethod: 'In-Person',
                    previousStatus: null,
                    newStatus: resolvedPromisedDate === todayKolkata ? 'Due Today' : 'Customer Promised Payment',
                    previousPromisedDate: null,
                    newPromisedDate: resolvedPromisedDate,
                    newNextFollowUpDate: resolvedNextFollowUpDate || resolvedPromisedDate,
                    notes: promiseRec.notes,
                  },
                ],
                createdBy: actor.userId,
                createdAt: now,
                updatedAt: now,
              };
              erp.recoveryFollowUps.unshift(fuRec);
              atomicEntries.push({
                collection: 'masterSettings',
                docId: `recoveryFollowUp:${fuRec.followUpId}`,
                record: fuRec as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              });

              const prAudit: PaymentAuditLogRecord = {
                auditId: makeRecId('PAUD'),
                applicationNo: application.applicationNo,
                customerId: application.customerId,
                action: 'PROMISE_SET',
                actorUserId: actor.userId,
                actorName: actor.fullName || actor.userId,
                actorRole: actor.role,
                summary: `Promised payment date ${resolvedPromisedDate} set on Draft submit.`,
                metadata: {
                  promiseId: promiseRec.promiseId,
                  promisedPaymentDate: resolvedPromisedDate,
                  nextFollowUpDate: resolvedNextFollowUpDate,
                },
                createdAt: now,
              };
              erp.paymentAuditLogs.unshift(prAudit);
              atomicEntries.push({
                collection: 'masterSettings',
                docId: `paymentAuditLog:${prAudit.auditId}`,
                record: prAudit as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              });
            }
          }

          atomicEntries.unshift({
            collection: 'applications',
            docId: application.applicationNo,
            record: application as unknown as Record<string, unknown>,
          });

          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: atomicEntries,
          });

          erp.runAutomationsForEvent({
            trigger: targetStatus === 'Completed' ? 'APPLICATION_COMPLETED' : 'STATUS_CHANGED',
            app: application,
            actorUserId: actor.userId,
            actorRole: actor.role,
          });

          if (createdPaymentRecord && customer) {
            await dispatchPaymentReceivedNotifications({
              customer,
              applicationNo: application.applicationNo,
              receiptNo: createdPaymentRecord.receiptNo,
              amount: createdPaymentRecord.amount,
              paymentMethod: createdPaymentRecord.paymentMethod,
              verificationStatus: createdPaymentRecord.verificationStatus,
              actorUserId: actor.userId,
              includeDashboard: true,
            });
          }

          if (customer) {
            const statusNotif = erp.dispatchNotification({
              customer,
              applicationNo: application.applicationNo,
              channel: 'DASHBOARD',
              eventKey: 'STATUS_CHANGED',
              consentCategory: 'STATUS_UPDATE_CONSENT',
              messagePreview: `${application.applicationNo}: ${prevStatus} → ${targetStatus}.`,
              actorUserId: actor.userId,
            });
            await runCoordinatorProtectedDirectWrite({
              collection: 'notifications',
              docId: `NOTIF-${statusNotif.id}`,
              label: 'notifications/application_status',
              rawBody: req.body,
              writeFn: () =>
                syncNotificationToFirebase({
                  ...statusNotif,
                  recipientUid: customer.portalUid || '',
                  recipientUserId: customer.portalUid || '',
                  createdByUid: actor.firebaseUid || actor.userId,
                  isRead: false,
                  readAt: null,
                }),
            });
            if (
              (targetStatus === 'Completed' || targetStatus === 'Approved') &&
              customer.consents.find((c) => c.category === 'SMS_CONSENT')?.granted &&
              customer.mobile
            ) {
              void sendFast2SmsTemplateMessage({
                mobile: customer.mobile,
                purpose: 'TASK_COMPLETED',
                variables: [application.applicationNo, application.serviceSnapshot.name],
                fallbackText: `Dear ${customer.fullName}, your service ${application.applicationNo} (${application.serviceSnapshot.name}) is ${targetStatus} at MUN COMPUTER.`,
                runtimeConfig: erp.phase03Store.getSmsGatewayConfig(),
              }).catch((err) => {
                console.warn('[Fast2SMS Warning] application status SMS:', err instanceof Error ? err.message : String(err));
              });
            }
          }

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'STATUS_TRANSITION',
            applicationNo: application.applicationNo,
            previousValue: prevStatus,
            newValue: targetStatus,
            reason: effectiveReason || sanitizeText(String(remarks ?? '')),
            ipAddress: getIp(req),
          });

          return {
            payload: enrichApplication(application, true),
            prevStatus,
            targetStatus,
          };
        },
      });

      return ok(
        res,
        result.payload,
        duplicate
          ? `Application ${application.applicationNo} status transition already processed (idempotent replay).`
          : `Application ${application.applicationNo} moved from ${result.prevStatus} to ${result.targetStatus}.`
      );
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(application, prevApp);
        if (erp.payments.length > prevPaymentsLen) {
          erp.payments.splice(0, erp.payments.length - prevPaymentsLen);
        }
        if (erp.customerPromises.length > prevPromisesLen) {
          erp.customerPromises.splice(0, erp.customerPromises.length - prevPromisesLen);
        }
        if (erp.recoveryFollowUps.length > prevFollowUpsLen) {
          erp.recoveryFollowUps.splice(0, erp.recoveryFollowUps.length - prevFollowUpsLen);
        }
        if (erp.reminderEvents.length > prevRemindersLen) {
          erp.reminderEvents.splice(0, erp.reminderEvents.length - prevRemindersLen);
        }
        if (erp.paymentAuditLogs.length > prevAuditLen) {
          erp.paymentAuditLogs.splice(0, erp.paymentAuditLogs.length - prevAuditLen);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
        if (erp.notifications.length > prevNotificationsLen) {
          erp.notifications.splice(0, erp.notifications.length - prevNotificationsLen);
        }
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        if (cscStore && prevCscSnap) {
          cscStore.hydrateSnapshot(prevCscSnap);
        }
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  // Update Application Form Data (preserves version schema)
  app.put('/api/erp/applications/:appNo/form-data', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) {
      return fail(res, 'Forbidden: cannot edit unassigned/other staff application.', 403);
    }

    const validation = erp.validateDynamicFormData(
      application.serviceSnapshot.formFieldsSnapshot,
      req.body?.formData ?? {},
      application.status !== 'Draft'
    );
    if (!validation.valid) {
      const errorBag: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(validation.errors)) errorBag[k] = [v];
      return fail(res, 'Form data validation failed.', 422, errorBag);
    }

    const prevApp = fastCloneSnapshotValue(application);
    try {
      const snapshotKeys = new Set(application.serviceSnapshot.formFieldsSnapshot.map((f) => f.fieldKey));
      const preservedHistorical: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(application.formData ?? {})) {
        if (!snapshotKeys.has(k) && v !== undefined && v !== null && String(v).trim() !== '') {
          preservedHistorical[k] = v;
        }
      }
      application.formData = {
        ...preservedHistorical,
        ...validation.cleaned,
      };
      application.updatedAt = new Date().toISOString();

      await commitRecordRevision({
        req,
        collection: 'applications',
        docId: application.applicationNo,
        record: application as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'UPDATE_APPLICATION_FORM_DATA',
        applicationNo: application.applicationNo,
        ipAddress: getIp(req),
      });

      return ok(res, enrichApplication(application, true), 'Application form fields updated.');
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(application, prevApp);
      }
      throw err;
    }
  }));

  app.patch('/api/erp/applications/:appNo/discount', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'ADMIN') {
      return fail(res, 'Forbidden: Only Admin may approve or modify billing discounts.', 403);
    }

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);

    const b = req.body ?? {};
    const subtotalPaise = toPaise(
      application.grossBillAmount ?? application.subtotalAmount ?? application.serviceSnapshot.customerChargeSnapshot
    );
    const subtotalAmount = fromPaise(subtotalPaise);
    const maxDiscountPercent = p3.globalConfig?.maxDiscountPercent;
    const rawDiscountType =
      b.discountType !== undefined
        ? String(b.discountType).toUpperCase()
        : b.discountMode !== undefined
          ? String(b.discountMode).toUpperCase()
          : 'FLAT';
    const strictBilling = validateAndCalculateBillingPaise({
      subtotal: subtotalAmount,
      discountType: rawDiscountType,
      discountValue:
        b.discountValue !== undefined && b.discountValue !== null && String(b.discountValue) !== ''
          ? Number(b.discountValue)
          : undefined,
      flatDiscountAmount:
        b.discountAmount !== undefined && b.discountValue === undefined && b.discountAmount !== null && String(b.discountAmount) !== ''
          ? Number(b.discountAmount)
          : undefined,
      maxDiscountPercent,
    });
    if (!strictBilling.ok) {
      return fail(res, strictBilling.error, 422);
    }

    const rewardTotalPaise = Math.max(
      0,
      toPaise(
        Number(
          application.totalRewardDiscountAmount ??
            Number(application.scratchDiscountAmount ?? 0) + Number(application.referralDiscountAmount ?? 0)
        )
      )
    );
    const combinedDiscountPaise = Math.min(subtotalPaise, strictBilling.discountPaise + rewardTotalPaise);
    const combinedDiscount = fromPaise(combinedDiscountPaise);
    const finalNetPayablePaise = Math.max(0, subtotalPaise - combinedDiscountPaise);
    const finalNetPayable = fromPaise(finalNetPayablePaise);

    const existingManualPaise = toPaise(Number(application.manualDiscountAmount ?? 0));
    const discountReason = sanitizeText(String(b.discountReason ?? '')).trim().slice(0, 200);
    if (
      application.status !== 'Draft' &&
      existingManualPaise > 0 &&
      (strictBilling.discountPaise !== existingManualPaise ||
        strictBilling.discountType !== (application.discountType || 'FLAT')) &&
      discountReason.length < 3
    ) {
      return fail(
        res,
        'Adjustment reason (min 3 characters) is required when modifying an already-approved discount.',
        422
      );
    }

    const payStateNow = computeApplicationPaymentState({
      application,
      payments: erp.payments,
      refunds: erp.refunds,
      corrections: erp.paymentCorrections,
    });
    const confirmedNetPaidPaise = toPaise(payStateNow.netCollected);
    if (finalNetPayablePaise < confirmedNetPaidPaise) {
      return fail(
        res,
        `Net payable ₹${finalNetPayable.toFixed(2)} cannot be lower than already collected payments ₹${payStateNow.netCollected.toFixed(2)}.`,
        422
      );
    }

    const prevApp = fastCloneSnapshotValue(application);
    const prevAuditLen = erp.paymentAuditLogs.length;
    const prevFollowUps = fastCloneSnapshotValue(erp.recoveryFollowUps);
    const prevReminders = fastCloneSnapshotValue(erp.reminderEvents);
    try {
      const now = new Date().toISOString();
      const todayKolkata = getKolkataDateStr(now);
      const makeRecId = (prefix: string) =>
        `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const prevType = application.discountType ?? 'FLAT';
      const prevVal = Number(application.discountValue ?? application.manualDiscountAmount ?? 0);
      const prevAmt = Number(application.manualDiscountAmount ?? application.discountAmount ?? 0);

      application.grossBillAmount = subtotalAmount;
      application.subtotalAmount = subtotalAmount;
      application.manualDiscountAmount = strictBilling.discountAmount;
      application.discountType = strictBilling.discountType;
      application.discountMode = strictBilling.discountType;
      application.discountValue = strictBilling.discountValue;
      application.discountAmount = combinedDiscount;
      application.discountReason = discountReason || undefined;
      application.discountApprovedBy = application.discountApprovedBy || actor.userId;
      application.discountApprovedAt = application.discountApprovedAt || now;
      application.discountUpdatedBy = actor.userId;
      application.discountUpdatedAt = now;
      application.discountAdjustments = [
        ...(application.discountAdjustments ?? []),
        {
          adjustmentId: makeRecId('DADJ'),
          previousType: prevType,
          previousValue: prevVal,
          previousAmount: prevAmt,
          newType: strictBilling.discountType,
          newValue: strictBilling.discountValue,
          newAmount: strictBilling.discountAmount,
          reason: discountReason || 'Admin discount update',
          adjustedBy: actor.userId,
          adjustedByRole: actor.role,
          adjustedAt: now,
        },
      ];
      application.serviceSnapshot.profitSnapshot = fromPaise(
        finalNetPayablePaise - toPaise(application.serviceSnapshot.serviceCostSnapshot)
      );

      const newBalanceDuePaise = Math.max(0, finalNetPayablePaise - confirmedNetPaidPaise);
      const newBalanceDue = fromPaise(newBalanceDuePaise);
      const atomicMasterEntries: Array<{
        collection: 'masterSettings';
        docId: string;
        record: Record<string, unknown>;
        requireExpectedIfExisting?: boolean;
      }> = [];

      if (application.status !== 'Draft' && finalNetPayablePaise === 0 && !application.zeroPayableSettlement) {
        const zAuditId = makeRecId('PAUD');
        application.zeroPayableSettlement = {
          settledAt: now,
          settledBy: actor.userId,
          reason: discountReason || 'Adjusted to ₹0 Net Payable',
          auditId: zAuditId,
        };
        const zAudit: PaymentAuditLogRecord = {
          auditId: zAuditId,
          applicationNo: application.applicationNo,
          customerId: application.customerId,
          action: 'ZERO_PAYABLE_SETTLED',
          actorUserId: actor.userId,
          actorName: actor.fullName || actor.userId,
          actorRole: actor.role,
          summary: `Application ${application.applicationNo} reached ₹0 Net Payable after Admin discount adjustment.`,
          createdAt: now,
        };
        erp.paymentAuditLogs.unshift(zAudit);
        atomicMasterEntries.push({
          collection: 'masterSettings',
          docId: `paymentAuditLog:${zAudit.auditId}`,
          record: zAudit as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
      } else if (finalNetPayablePaise > 0 && application.zeroPayableSettlement) {
        application.zeroPayableSettlement = null;
      }

      if (newBalanceDuePaise === 0) {
        application.promisedPaymentDate = null;
        application.nextFollowUpDate = null;
        for (const rem of erp.reminderEvents) {
          if (rem.applicationNo === application.applicationNo && rem.deliveryStatus !== 'Cancelled' && rem.targetDate >= todayKolkata) {
            rem.deliveryStatus = 'Cancelled';
            rem.cancelledReason = 'Balance reached ₹0 after discount adjustment';
            rem.updatedAt = now;
            atomicMasterEntries.push({
              collection: 'masterSettings',
              docId: `reminderEvent:${rem.reminderId}`,
              record: rem as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }
        }
      }
      for (const fu of erp.recoveryFollowUps) {
        if (fu.applicationNo !== application.applicationNo) continue;
        fu.totalPayable = finalNetPayable;
        fu.remainingDue = newBalanceDue;
        fu.updatedAt = now;
        if (newBalanceDuePaise === 0 && fu.status !== 'Closed' && fu.status !== 'Payment Received') {
          fu.status = 'Closed';
          fu.closedAt = now;
          fu.closedReason = 'Balance settled after discount adjustment';
        }
        atomicMasterEntries.push({
          collection: 'masterSettings',
          docId: `recoveryFollowUp:${fu.followUpId}`,
          record: fu as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
      }

      const discAudit: PaymentAuditLogRecord = {
        auditId: makeRecId('PAUD'),
        applicationNo: application.applicationNo,
        customerId: application.customerId,
        action: existingManualPaise > 0 ? 'DISCOUNT_ADJUSTED' : 'DISCOUNT_APPROVED',
        actorUserId: actor.userId,
        actorName: actor.fullName || actor.userId,
        actorRole: actor.role,
        summary: `Discount updated ${prevType}:${prevVal} (-₹${prevAmt.toFixed(2)}) -> ${strictBilling.discountType}:${strictBilling.discountValue} (-₹${strictBilling.discountAmount.toFixed(2)}). Reason: ${discountReason || 'Admin adjustment'}`,
        metadata: {
          previousAmount: prevAmt,
          newAmount: strictBilling.discountAmount,
          netPayable: finalNetPayable,
        },
        createdAt: now,
      };
      erp.paymentAuditLogs.unshift(discAudit);
      atomicMasterEntries.push({
        collection: 'masterSettings',
        docId: `paymentAuditLog:${discAudit.auditId}`,
        record: discAudit as unknown as Record<string, unknown>,
        requireExpectedIfExisting: false,
      });

      application.updatedAt = now;

      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: [
          {
            collection: 'applications',
            docId: application.applicationNo,
            record: application as unknown as Record<string, unknown>,
          },
          ...atomicMasterEntries,
        ],
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'UPDATE_APPLICATION_DISCOUNT',
        applicationNo: application.applicationNo,
        newValue: `${strictBilling.discountType}:${strictBilling.discountValue} (-₹${strictBilling.discountAmount}, total -₹${combinedDiscount})`,
        reason: discountReason || 'Billing discount updated',
        ipAddress: getIp(req),
      });

      return ok(res, enrichApplication(application, true), 'Application billing discount updated.');
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(application, prevApp);
        if (erp.paymentAuditLogs.length > prevAuditLen) {
          erp.paymentAuditLogs.splice(0, erp.paymentAuditLogs.length - prevAuditLen);
        }
        erp.recoveryFollowUps = prevFollowUps;
        erp.reminderEvents = prevReminders;
      }
      throw err;
    }
  }));

  // Assignment & Staff Self-Claim Engine
  app.post('/api/erp/applications/:appNo/assign', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);

    const { assignedStaffId, assignedCounterCode, reason, action } = req.body ?? {};
    const now = new Date().toISOString();

    // Staff self-claim unassigned application
    if (action === 'CLAIM') {
      if (application.assignedStaffId && application.assignedStaffId !== actor.userId) {
        return fail(res, 'Application is already assigned to another staff member.', 403);
      }
      const prevApp = fastCloneSnapshotValue(application);
      try {
        const prevStaff = application.assignedStaffId;
        application.assignedStaffId = actor.userId;
        application.assignedCounterCode =
          assignedCounterCode || application.assignedCounterCode || 'COUNTER-2';
        application.updatedAt = now;
        application.assignmentHistory.unshift({
          id: erp.nextNumericId('assign'),
          previousStaffId: prevStaff,
          newStaffId: actor.userId,
          previousCounterCode: application.assignedCounterCode,
          newCounterCode: application.assignedCounterCode,
          assignedBy: actor.userId,
          reason: sanitizeText(String(reason ?? 'Staff claimed unassigned application')),
          assignedAt: now,
        });
        await commitRecordRevision({
          req,
          collection: 'applications',
          docId: application.applicationNo,
          record: application as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
        });
        erp.addActivity({
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'CLAIM_APPLICATION',
          applicationNo: application.applicationNo,
          newValue: actor.userId,
          ipAddress: getIp(req),
        });
        return ok(res, enrichApplication(application, true), `Claimed by ${actor.userId}.`);
      } catch (err) {
        if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
          Object.assign(application, prevApp);
        }
        throw err;
      }
    }

    // Direct Assign / Reassign requires applications.ASSIGN or applications.APPROVE permission
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'applications', 'ASSIGN') &&
      !securityStore.hasPermission(actor, 'applications', 'APPROVE')
    ) {
      return fail(
        res,
        'Forbidden: Missing applications.ASSIGN permission to transfer applications. Submit a Reassignment Request instead.',
        403
      );
    }

    const prevApp = fastCloneSnapshotValue(application);
    try {
      const prevStaff = application.assignedStaffId;
      const prevCtr = application.assignedCounterCode;
      application.assignedStaffId = assignedStaffId ? sanitizeText(String(assignedStaffId)) : null;
      application.assignedCounterCode = assignedCounterCode
        ? sanitizeText(String(assignedCounterCode))
        : application.assignedCounterCode;
      application.updatedAt = now;

      application.assignmentHistory.unshift({
        id: erp.nextNumericId('assign'),
        previousStaffId: prevStaff,
        newStaffId: application.assignedStaffId,
        previousCounterCode: prevCtr,
        newCounterCode: application.assignedCounterCode,
        assignedBy: actor.userId,
        reason: sanitizeText(String(reason ?? 'Assigned by supervisor')),
        assignedAt: now,
      });

      await commitRecordRevision({
        req,
        collection: 'applications',
        docId: application.applicationNo,
        record: application as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'ASSIGN_APPLICATION',
        applicationNo: application.applicationNo,
        previousValue: `${prevStaff ?? 'Unassigned'} (${prevCtr ?? '-'})`,
        newValue: `${application.assignedStaffId ?? 'Unassigned'} (${application.assignedCounterCode ?? '-'})`,
        reason: sanitizeText(String(reason ?? '')),
        ipAddress: getIp(req),
      });

      return ok(res, enrichApplication(application, true), 'Application assignment updated.');
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(application, prevApp);
      }
      throw err;
    }
  }));

  // Reassignment Request Workflow (Staff Requests -> Manager/Admin Approves)
  app.get('/api/erp/reassignment-requests', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'VIEW');
    if (!actor) return;
    const canSeeAllReassign =
      securityStore.isMasterAdminUser(actor) ||
      securityStore.hasPermission(actor, 'applications', 'ASSIGN') ||
      securityStore.hasPermission(actor, 'applications', 'APPROVE');
    const list = canSeeAllReassign
      ? erp.reassignmentRequests
      : erp.reassignmentRequests.filter((r) => r.requestedBy === actor.userId);
    return ok(res, list);
  });

  app.post('/api/erp/applications/:appNo/reassignment-requests', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) {
      return fail(res, 'Forbidden: cannot request transfer for an application outside your access.', 403);
    }

    const { proposedStaffId, proposedCounterCode, reason } = req.body ?? {};
    if (!reason || String(reason).trim().length < 3) {
      return fail(res, 'Reason for reassignment request is required.', 422);
    }

    const reqItem = {
      id: erp.nextNumericId('reassignReq'),
      requestCode: `REASS-${String(erp.reassignmentRequests.length + 1).padStart(4, '0')}`,
      applicationNo: application.applicationNo,
      requestedBy: actor.userId,
      currentStaffId: application.assignedStaffId,
      proposedStaffId: proposedStaffId ? sanitizeText(String(proposedStaffId)) : null,
      proposedCounterCode: proposedCounterCode ? sanitizeText(String(proposedCounterCode)) : null,
      reason: sanitizeText(String(reason)),
      status: 'Pending' as const,
      reviewedBy: null,
      reviewNotes: null,
      createdAt: new Date().toISOString(),
      reviewedAt: null,
    };
    erp.reassignmentRequests.unshift(reqItem);

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'SUBMIT_REASSIGNMENT_REQUEST',
      applicationNo: application.applicationNo,
      newValue: `${reqItem.requestCode} -> ${reqItem.proposedStaffId ?? 'Queue'}`,
      reason: reqItem.reason,
      ipAddress: getIp(req),
    });

    return ok(res, reqItem, 'Reassignment request submitted for Manager/Admin review.', 201);
  });

  app.post('/api/erp/reassignment-requests/:requestCode/review', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'applications', 'APPROVE')) {
      return fail(res, 'Forbidden: only Manager or Admin may review reassignment requests.', 403);
    }
    const reqItem = erp.reassignmentRequests.find((r) => r.requestCode === req.params.requestCode);
    if (!reqItem) return fail(res, 'Reassignment request not found.', 404);
    if (reqItem.status !== 'Pending') return fail(res, 'Request has already been reviewed.', 400);

    const { decision, reviewNotes } = req.body ?? {};
    if (!['Approved', 'Rejected'].includes(String(decision))) {
      return fail(res, 'Decision must be Approved or Rejected.', 422);
    }

    const now = new Date().toISOString();
    reqItem.status = decision;
    reqItem.reviewedBy = actor.userId;
    reqItem.reviewNotes = sanitizeText(String(reviewNotes ?? ''));
    reqItem.reviewedAt = now;

    if (decision === 'Approved') {
      const application = erp.applications.find((a) => a.applicationNo === reqItem.applicationNo);
      if (application) {
        const prevStaff = application.assignedStaffId;
        const prevCtr = application.assignedCounterCode;
        application.assignedStaffId = reqItem.proposedStaffId;
        if (reqItem.proposedCounterCode) application.assignedCounterCode = reqItem.proposedCounterCode;
        application.updatedAt = now;
        application.assignmentHistory.unshift({
          id: erp.nextNumericId('assign'),
          previousStaffId: prevStaff,
          newStaffId: application.assignedStaffId,
          previousCounterCode: prevCtr,
          newCounterCode: application.assignedCounterCode,
          assignedBy: actor.userId,
          reason: `Reassignment Approved (${reqItem.requestCode}): ${reqItem.reason}`,
          assignedAt: now,
        });
      }
    }

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: `REASSIGNMENT_${decision.toUpperCase()}`,
      applicationNo: reqItem.applicationNo,
      newValue: reqItem.requestCode,
      reason: reqItem.reviewNotes || decision,
      ipAddress: getIp(req),
    });

    return ok(res, reqItem, `Reassignment request ${reqItem.requestCode} ${decision}.`);
  });

  // Dynamic Reference Numbers per Application (with Uniqueness Check + History)
  app.post('/api/erp/applications/:appNo/references', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) {
      return fail(res, 'Forbidden: cannot edit reference numbers on another staff application.', 403);
    }

    const { fieldKey, value, reason } = req.body ?? {};
    const def = erp.referenceFields.find((r) => r.fieldKey === fieldKey && r.enabled);
    if (!def) {
      return fail(res, 'Reference field is invalid or disabled.', 422);
    }
    if (def.serviceId !== 'ALL' && def.serviceId !== application.serviceId) {
      return fail(res, `Reference field "${def.label}" does not apply to this service.`, 422);
    }
    const cleanVal = sanitizeText(String(value ?? ''));
    if (!cleanVal) {
      return fail(res, 'Reference value is required.', 422);
    }

    // Uniqueness enforcement
    if (def.uniqueScope !== 'NONE') {
      const conflict = erp.applications.find((other) => {
        if (other.applicationNo === application.applicationNo || other.archivedAt) return false;
        if (def.uniqueScope === 'PER_SERVICE' && other.serviceId !== application.serviceId) return false;
        return other.references.some(
          (ref) => ref.fieldKey === def.fieldKey && ref.value.toLowerCase() === cleanVal.toLowerCase()
        );
      });
      if (conflict) {
        return fail(
          res,
          `Duplicate ${def.label}: "${cleanVal}" is already linked to ${conflict.applicationNo}.`,
          409
        );
      }
    }

    const now = new Date().toISOString();
    const existing = application.references.find((r) => r.fieldKey === def.fieldKey);
    if (existing) {
      if (existing.value !== cleanVal) {
        existing.history.unshift({
          previousValue: existing.value,
          newValue: cleanVal,
          changedBy: actor.userId,
          changedAt: now,
          reason: sanitizeText(String(reason ?? 'Reference updated')),
        });
        existing.value = cleanVal;
        existing.updatedBy = actor.userId;
        existing.updatedAt = now;
      }
    } else {
      application.references.push({
        id: erp.nextNumericId('appRef'),
        fieldKey: def.fieldKey,
        label: def.label,
        value: cleanVal,
        addedBy: actor.userId,
        addedAt: now,
        updatedBy: actor.userId,
        updatedAt: now,
        history: [],
      });
    }
    application.updatedAt = now;

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'UPSERT_REFERENCE_NUMBER',
      applicationNo: application.applicationNo,
      newValue: `${def.label}: ${cleanVal}`,
      reason: reason ? sanitizeText(String(reason)) : undefined,
      ipAddress: getIp(req),
    });

    return ok(res, enrichApplication(application, true), `${def.label} saved.`);
  });

  // Smart Private Document Upload, Authenticated Download & Verification
  app.post('/api/erp/applications/:appNo/documents', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'documents', 'ADD');
    if (!actor) return;

    const application = erp.applications.find(
      (a) =>
        a.applicationNo === req.params.appNo &&
        !a.archivedAt &&
        !(a as { deletedAt?: string | null }).deletedAt &&
        !erp.deletedApplicationNos.has(a.applicationNo)
    );
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) {
      return fail(res, 'Forbidden: cannot upload documents to another staff application.', 403);
    }

    const {
      docKey,
      category,
      originalName,
      mimeType,
      contentBase64,
      replaceFileUuid,
      expiryDate,
      storageUrl,
      storagePath,
      fileSizeBytes,
    } = req.body ?? {};
    const nameStr = String(originalName ?? '').trim();
    const mimeStr = String(mimeType ?? '').trim().toLowerCase();
    const ext = nameStr.split('.').pop()?.toLowerCase() ?? '';

    if (
      !nameStr ||
      BLOCKED_EXECUTABLE_EXTS.has(ext) ||
      !ALLOWED_MIME_TYPES.has(mimeStr) ||
      !(ALLOWED_EXT_MAP[mimeStr] ?? []).includes(ext)
    ) {
      return fail(
        res,
        'Invalid or unsafe file format. Only PDF, JPG, JPEG, WEBP, and PNG documents are permitted.',
        422
      );
    }

    const rawBase64 = String(contentBase64 ?? '').replace(/^data:[^;]+;base64,/, '').trim();
    let uploadedBinaryMeta: { storagePath: string; privateFileUrl: string; fileSizeBytes: number } | null = null;
    if (rawBase64.length > 0) {
      if (!isFirebaseStorageInitialized()) {
        return res.status(503).json({
          success: false,
          message:
            'Binary file upload is disabled because Firebase Storage is not enabled (STORAGE_NOT_ENABLED). Register file metadata with storagePath/storageUrl once Storage is activated.',
          data: { code: 'STORAGE_NOT_ENABLED' },
          meta: { timestamp: new Date().toISOString() },
        });
      }
      const buffer = Buffer.from(rawBase64, 'base64');
      if (buffer.length <= 0 || buffer.length > MAX_UPLOAD_BYTES) {
        return fail(res, 'File is empty or exceeds maximum 10 MB upload limit.', 422);
      }
      const detected = detectDocumentOrImageMimeFromBytes(buffer);
      const expectedNormalized = mimeStr === 'image/jpg' ? 'image/jpeg' : mimeStr;
      if (!detected || detected !== expectedNormalized) {
        return fail(res, 'File content signature does not match declared document MIME type.', 422);
      }
      const safeDocName = sanitizeText(nameStr).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'document.bin';
      const targetPath = `applications/${application.applicationNo}/${Date.now()}_${safeDocName}`;
      uploadedBinaryMeta = await uploadBufferToFirebaseStorage({
        storagePath: targetPath,
        buffer,
        contentType: expectedNormalized,
        originalName: safeDocName,
        uploadedByUserId: actor.userId,
        customMetadata: {
          applicationNo: application.applicationNo,
          customerId: application.customerId,
          docKey: sanitizeText(String(docKey || 'supporting_doc')),
        },
      });
    }

    const rawStorageUrl = uploadedBinaryMeta
      ? uploadedBinaryMeta.privateFileUrl
      : typeof storageUrl === 'string'
      ? storageUrl.trim()
      : '';
    if (
      rawStorageUrl &&
      !uploadedBinaryMeta &&
      !/^https:\/\/[^\s"'<>]+$/i.test(rawStorageUrl) &&
      !isPrivateBackendStorageUrl(rawStorageUrl)
    ) {
      return fail(res, 'Invalid storageUrl: only authenticated storage URLs or HTTPS URLs are permitted.', 422);
    }
    const cleanStorageUrl = rawStorageUrl ? rawStorageUrl.slice(0, 1000) : undefined;

    const rawStoragePath = uploadedBinaryMeta
      ? uploadedBinaryMeta.storagePath
      : typeof storagePath === 'string'
      ? storagePath.trim()
      : '';
    if (rawStoragePath) {
      if (!isSafeRelativeStoragePath(rawStoragePath, new Set(['applications', 'documents', 'customers']))) {
        return fail(res, 'Invalid storagePath: path traversal or disallowed root folder detected.', 422);
      }
      const allowedAppPrefixes = [
        `applications/${application.applicationNo}/`,
        `applications/${application.customerId}/${application.applicationNo}/`,
        `customers/${application.customerId}/`,
        `documents/${application.applicationNo}/`,
        `documents/${application.customerId}/`,
      ];
      const isTopLevelDocumentsFile = /^documents\/[^/]+$/.test(rawStoragePath);
      if (!isTopLevelDocumentsFile && !allowedAppPrefixes.some((p) => rawStoragePath.startsWith(p))) {
        return fail(
          res,
          'Forbidden: storagePath must be scoped to this application or its owning customer.',
          403
        );
      }
    }
    const cleanStoragePath = rawStoragePath ? sanitizeText(rawStoragePath).slice(0, 300) : undefined;
    const resolvedBytes = Number(uploadedBinaryMeta?.fileSizeBytes ?? fileSizeBytes ?? 0);
    if (!Number.isFinite(resolvedBytes) || resolvedBytes < 0) {
      return fail(res, 'Invalid fileSizeBytes.', 422);
    }
    if (resolvedBytes <= 0 && !cleanStorageUrl && !cleanStoragePath) {
      return fail(res, 'File metadata (fileSizeBytes with storagePath/storageUrl) is required.', 422);
    }
    if (resolvedBytes > MAX_UPLOAD_BYTES) {
      return fail(res, 'File exceeds maximum 10 MB upload limit.', 422);
    }

    let versionNo = 1;
    let replacedUuid: string | null = null;
    if (replaceFileUuid) {
      const targetUuid = String(replaceFileUuid).trim();
      const oldDoc = erp.documents.find((d) => d.fileUuid === targetUuid && !d.deletedAt);
      if (!oldDoc) {
        return fail(res, 'Document to replace was not found or is already deleted.', 404);
      }
      // SL-18 & SL-19: Prevent cross-application / cross-customer document soft-delete IDOR
      if (
        oldDoc.applicationNo !== application.applicationNo ||
        oldDoc.customerId !== application.customerId
      ) {
        securityStore.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'UNAUTHORIZED_ACCESS',
          result: 'BLOCKED',
          ipAddress: getIp(req),
          deviceInfo: 'Document Replace IDOR Guard',
          summary: `Blocked ${actor.role} ${actor.userId} attempting cross-application document replace of ${targetUuid} via ${application.applicationNo}.`,
        });
        return fail(res, 'Forbidden: cannot replace or soft-delete a document belonging to another application or customer.', 403);
      }
      versionNo = oldDoc.versionNo + 1;
      replacedUuid = oldDoc.fileUuid;
      oldDoc.deletedAt = new Date().toISOString();
    }

    const now = new Date().toISOString();
    const newDoc: ApplicationDocumentRecord = {
      id: erp.nextNumericId('doc'),
      fileUuid: crypto.randomUUID(),
      applicationNo: application.applicationNo,
      customerId: application.customerId,
      docKey: sanitizeText(String(docKey || 'supporting_doc')),
      category: sanitizeText(String(category || 'Supporting Document')),
      originalName: sanitizeText(nameStr),
      mimeType: (mimeStr === 'image/jpg' ? 'image/jpeg' : mimeStr) as 'application/pdf' | 'image/jpeg' | 'image/png',
      fileSizeBytes: resolvedBytes,
      contentBase64: undefined,
      storageUrl: cleanStorageUrl,
      storagePath: cleanStoragePath,
      verificationStatus: 'Pending',
      versionNo,
      replacedFileUuid: replacedUuid,
      expiryDate: expiryDate ? sanitizeText(String(expiryDate)) : null,
      uploadedBy: actor.userId,
      uploadedAt: now,
      deletedAt: null,
      verificationHistory: [
        {
          status: 'Pending',
          actor: actor.userId,
          reason: replacedUuid ? `Replacement metadata v${versionNo} recorded` : 'Document metadata recorded',
          at: now,
        },
      ],
    };

    erp.documents.unshift(newDoc);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: replacedUuid ? 'REPLACE_APPLICATION_DOCUMENT' : 'UPLOAD_APPLICATION_DOCUMENT',
      applicationNo: application.applicationNo,
      newValue: `${newDoc.originalName} (${newDoc.fileUuid})`,
      ipAddress: getIp(req),
    });

    return ok(
      res,
      {
        document: erp.sanitizePublicDocument(newDoc),
        checklistSummary: erp.computeDocumentChecklist(application),
      },
      uploadedBinaryMeta
        ? 'Document uploaded to private Firebase Storage and recorded.'
        : 'Document metadata registered.',
      201
    );
  }));

  app.get('/api/erp/documents/:fileUuid/download', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'documents', 'VIEW');
    if (!actor) return;

    const doc = erp.documents.find((d) => d.fileUuid === req.params.fileUuid && !d.deletedAt);
    if (!doc) return fail(res, 'Document not found.', 404);

    // SL-16 & SL-19: Fail closed if parent application is missing/orphaned (except Master Admin)
    const application = erp.applications.find((a) => a.applicationNo === doc.applicationNo);
    if (!application) {
      if (!securityStore.isMasterAdminUser(actor)) {
        return fail(res, 'Forbidden: orphaned document download restricted to Master Admin.', 403);
      }
    } else if (!canAccessApplication(actor, application)) {
      return fail(res, 'Forbidden: unauthorized document download.', 403);
    }

    if (!isFirebaseStorageInitialized()) {
      return res.status(503).json({
        success: false,
        message: 'Document file downloads are unavailable because Firebase Storage is not enabled (STORAGE_NOT_ENABLED).',
        data: {
          code: 'STORAGE_NOT_ENABLED',
          fileUuid: doc.fileUuid,
          originalName: doc.originalName,
          mimeType: doc.mimeType,
          fileSizeBytes: doc.fileSizeBytes,
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    if (!doc.storagePath || !isSafeRelativeStoragePath(doc.storagePath, ALLOWED_STORAGE_ROOTS)) {
      return fail(res, 'Document binary storagePath is not recorded for this metadata-only entry.', 404);
    }
    const found = await downloadFileFromFirebaseStorage(doc.storagePath);
    if (!found) {
      return fail(res, 'Document object not found in private Firebase Storage.', 404);
    }
    const safeMime = ALLOWED_MIME_TYPES.has(found.contentType.toLowerCase())
      ? found.contentType
      : 'application/octet-stream';
    const safeDownloadName = sanitizeText(doc.originalName || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Length', String(found.sizeBytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Content-Disposition', `inline; filename="${safeDownloadName}"`);
    return res.status(200).send(found.buffer);
  }));

  app.post('/api/erp/documents/:fileUuid/verify', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canVerify =
      actor.role !== 'CUSTOMER' &&
      (securityStore.isMasterAdminUser(actor) ||
        securityStore.hasPermission(actor, 'applications', 'APPROVE') ||
        securityStore.hasPermission(actor, 'documents', 'APPROVE') ||
        securityStore.hasPermission(actor, 'documents', 'EDIT'));
    if (!canVerify) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getIp(req),
        deviceInfo: 'Document Verify',
        summary: `Blocked ${actor.role} ${actor.userId} from verifying document ${req.params.fileUuid}.`,
      });
      return fail(res, 'Forbidden: Document verification requires Manager, Admin, or APPROVE permission.', 403);
    }

    const doc = erp.documents.find((d) => d.fileUuid === req.params.fileUuid && !d.deletedAt);
    if (!doc) return fail(res, 'Active document not found.', 404);
    const parentApp = erp.applications.find((a) => a.applicationNo === doc.applicationNo);
    if (!parentApp && !securityStore.isMasterAdminUser(actor)) {
      return fail(res, 'Forbidden: orphaned document verification restricted to Master Admin.', 403);
    }
    if (parentApp && !canAccessApplication(actor, parentApp)) {
      return fail(res, 'Forbidden: cannot verify document belonging to an unauthorized application.', 403);
    }

    const { status, reason } = req.body ?? {};
    if (!['Verified', 'Rejected'].includes(String(status))) {
      return fail(res, 'Verification status must be Verified or Rejected.', 422);
    }
    if (status === 'Rejected' && (!reason || String(reason).trim().length < 3)) {
      return fail(res, 'Rejection reason is mandatory when rejecting a document.', 422);
    }

    const now = new Date().toISOString();
    doc.verificationStatus = status;
    doc.rejectionReason = status === 'Rejected' ? sanitizeText(String(reason)) : undefined;
    doc.verifiedBy = actor.userId;
    doc.verifiedAt = now;
    doc.verificationHistory.unshift({
      status,
      actor: actor.userId,
      reason: sanitizeText(String(reason ?? 'Verified ok')),
      at: now,
    });

    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: status === 'Verified' ? 'VERIFY_DOCUMENT' : 'REJECT_DOCUMENT',
      applicationNo: doc.applicationNo,
      newValue: `${doc.originalName}: ${status}`,
      reason: reason ? sanitizeText(String(reason)) : undefined,
      ipAddress: getIp(req),
    });

    return ok(res, erp.sanitizePublicDocument(doc), `Document marked ${status}.`);
  });

  // Follow-ups & Reminders
  app.post('/api/erp/applications/:appNo/follow-ups', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) return fail(res, 'Forbidden.', 403);

    const { followUpDate, followUpTime, reason, remarks, assignedStaffId } = req.body ?? {};
    if (!followUpDate || !reason) {
      return fail(res, 'Follow-up date and reason are required.', 422);
    }
    const rawFollowUpTime = sanitizeText(String(followUpTime || '11:00')).trim();
    const normalizedFollowUpTime = normalizeTimeTo24h(rawFollowUpTime);
    if (!normalizedFollowUpTime) {
      return fail(res, 'Valid follow-up time (12-hour AM/PM IST) is required.', 422);
    }

    const now = new Date().toISOString();
    const item = {
      id: erp.nextNumericId('followUp'),
      applicationNo: application.applicationNo,
      followUpDate: sanitizeText(String(followUpDate)),
      followUpTime: normalizedFollowUpTime,
      reason: sanitizeText(String(reason)),
      assignedStaffId: sanitizeText(String(assignedStaffId || application.assignedStaffId || actor.userId)),
      status: 'Pending' as const,
      remarks: sanitizeText(String(remarks || '')),
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    erp.followUps.unshift(item);

    return ok(res, item, 'Follow-up scheduled.', 201);
  });

  app.patch('/api/erp/follow-ups/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const item = erp.followUps.find((f) => f.id === Number(req.params.id));
    if (!item) return fail(res, 'Follow-up not found.', 404);
    const parentApp = erp.applications.find((a) => a.applicationNo === item.applicationNo);
    if (parentApp && !canAccessApplication(actor, parentApp)) {
      return fail(res, 'Forbidden.', 403);
    }
    if (['Pending', 'Completed', 'Rescheduled', 'Cancelled'].includes(String(req.body?.status))) {
      item.status = req.body.status;
    }
    if (req.body?.nextFollowUpDate) {
      item.nextFollowUpDate = sanitizeText(String(req.body.nextFollowUpDate));
      item.followUpDate = item.nextFollowUpDate;
    }
    if (req.body?.remarks) item.remarks = sanitizeText(String(req.body.remarks));
    item.updatedAt = new Date().toISOString();
    return ok(res, item, 'Follow-up updated.');
  });

  // Separate Internal Notes vs Customer-Facing Remarks
  app.post('/api/erp/applications/:appNo/notes', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) return fail(res, 'Forbidden.', 403);

    const { noteType, content } = req.body ?? {};
    if (!['INTERNAL', 'CUSTOMER_REMARK'].includes(String(noteType))) {
      return fail(res, 'noteType must be INTERNAL or CUSTOMER_REMARK.', 422);
    }
    if (!content || String(content).trim().length < 2) {
      return fail(res, 'Note content is required.', 422);
    }

    const note = {
      id: erp.nextNumericId('note'),
      applicationNo: application.applicationNo,
      noteType,
      content: sanitizeText(String(content)),
      createdBy: actor.userId,
      createdAt: new Date().toISOString(),
      editHistory: [],
    };
    erp.notes.unshift(note);
    return ok(res, note, `${noteType === 'INTERNAL' ? 'Internal note' : 'Customer remark'} added.`, 201);
  });

  // Customer Delivery & Handover Tracking (MCD-YYYY-YY-NNNNNN)
  app.post('/api/erp/applications/:appNo/delivery', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) return fail(res, 'Forbidden.', 403);

    const b = req.body ?? {};
    if (!b.deliverableType || !b.deliveryMethod || !b.receivedBy) {
      return fail(res, 'Deliverable type, delivery method, and receiver name are required.', 422);
    }
    if (b.status === 'Delivered' && !b.handoverConfirmed) {
      return fail(res, 'Handover confirmation checkbox/acknowledgement is required before marking Delivered.', 422);
    }

    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevApp = fastCloneSnapshotValue(application);
    const prevDeliveriesLen = erp.deliveries.length;
    const now = new Date().toISOString();
    const foundExisting = erp.deliveries.find((d) => d.applicationNo === application.applicationNo);
    const prevExisting = foundExisting ? fastCloneSnapshotValue(foundExisting) : null;
    let existing = foundExisting;
    let createdNewDelivery = false;

    try {
      if (!existing) {
        createdNewDelivery = true;
        const deliveryId = await p3.docSequence.allocateNext('DELIVERY', 'MCD');
        existing = {
          id: erp.nextNumericId('delivery'),
          deliveryId,
          applicationNo: application.applicationNo,
          customerId: application.customerId,
          serviceId: application.serviceId,
          assignedStaffId: application.assignedStaffId,
          counterCode: application.assignedCounterCode,
          deliverableType: sanitizeText(String(b.deliverableType)),
          deliverableDescription: sanitizeText(String(b.deliverableDescription ?? '')),
          deliveryMethod: b.deliveryMethod,
          deliveryDate: sanitizeText(String(b.deliveryDate ?? now.slice(0, 10))),
          deliveryTime: sanitizeText(String(b.deliveryTime ?? now.slice(11, 16))),
          preparedBy: actor.userId,
          deliveredBy: b.status === 'Delivered' ? actor.userId : null,
          receivedBy: sanitizeText(String(b.receivedBy)),
          representativeDetails: b.representativeDetails ? sanitizeText(String(b.representativeDetails)) : undefined,
          handoverConfirmed: Boolean(b.handoverConfirmed),
          otpConfirmed: Boolean(b.otpConfirmed),
          acknowledgementRef: sanitizeText(String(b.acknowledgementRef ?? `ACK-${deliveryId}`)),
          status: b.status || 'Delivered',
          remarks: sanitizeText(String(b.remarks ?? '')),
          createdAt: now,
          updatedAt: now,
        };
        erp.deliveries.unshift(existing);
      } else {
        existing.deliverableType = sanitizeText(String(b.deliverableType));
        existing.deliverableDescription = sanitizeText(String(b.deliverableDescription ?? existing.deliverableDescription));
        existing.deliveryMethod = b.deliveryMethod;
        existing.receivedBy = sanitizeText(String(b.receivedBy));
        existing.handoverConfirmed = Boolean(b.handoverConfirmed);
        existing.status = b.status || existing.status;
        existing.deliveredBy = existing.status === 'Delivered' ? actor.userId : existing.deliveredBy;
        existing.remarks = sanitizeText(String(b.remarks ?? existing.remarks));
        existing.updatedAt = now;
      }

      if (existing.status === 'Delivered' && application.status === 'Approved') {
        application.status = 'Completed';
        application.actualCompletionDate = now;
        application.updatedAt = now;
        application.statusHistory.unshift({
          id: erp.nextNumericId('statusEvt'),
          previousStatus: 'Approved',
          newStatus: 'Completed',
          changedBy: actor.userId,
          changedByRole: actor.role,
          remarks: `Delivered via ${existing.deliveryId}`,
          reason: 'Customer handover confirmed',
          changedAt: now,
        });
        await commitRecordRevisionsAtomic({
          req,
          actorUserId: actor.userId,
          entries: [
            {
              collection: 'applications',
              docId: application.applicationNo,
              record: application as unknown as Record<string, unknown>,
            },
            {
              collection: 'deliveries',
              docId: existing.deliveryId,
              record: existing as unknown as Record<string, unknown>,
              requireExpectedIfExisting: !createdNewDelivery,
            },
          ],
        });
      } else {
        await commitRecordRevision({
          req,
          collection: 'deliveries',
          docId: existing.deliveryId,
          record: existing as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
          requireExpectedIfExisting: !createdNewDelivery,
        });
      }

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'RECORD_DELIVERY_HANDOVER',
        applicationNo: application.applicationNo,
        newValue: `${existing.deliveryId} (${existing.status}) -> ${existing.receivedBy}`,
        ipAddress: getIp(req),
      });

      return ok(res, existing, `Delivery ${existing.deliveryId} saved (${existing.status}).`, 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (createdNewDelivery && erp.deliveries.length > prevDeliveriesLen) {
          erp.deliveries = erp.deliveries.filter((d) => d.deliveryId !== existing?.deliveryId);
        } else if (foundExisting && prevExisting) {
          Object.assign(foundExisting, prevExisting);
        }
        Object.assign(application, prevApp);
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  // Cancellation Request & Approval
  app.post('/api/erp/applications/:appNo/cancellation-requests', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;

    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (!canAccessApplication(actor, application)) return fail(res, 'Forbidden.', 403);

    const { reason } = req.body ?? {};
    if (!reason || String(reason).trim().length < 4) {
      return fail(res, 'Cancellation reason is mandatory.', 422);
    }

    const reqItem = {
      id: erp.nextNumericId('cancelReq'),
      requestCode: `CANC-${String(erp.cancellationRequests.length + 1).padStart(4, '0')}`,
      applicationNo: application.applicationNo,
      reason: sanitizeText(String(reason)),
      requestedBy: actor.userId,
      status: 'Pending' as const,
      reviewedBy: null,
      reviewRemarks: null,
      createdAt: new Date().toISOString(),
      reviewedAt: null,
    };
    erp.cancellationRequests.unshift(reqItem);
    return ok(res, reqItem, 'Cancellation request submitted for Manager/Admin review.', 201);
  });

  app.post('/api/erp/cancellation-requests/:requestCode/review', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'applications', 'APPROVE')) {
      return fail(res, 'Forbidden: only Manager or Admin may review cancellation requests.', 403);
    }
    const reqItem = erp.cancellationRequests.find((c) => c.requestCode === req.params.requestCode);
    if (!reqItem) return fail(res, 'Cancellation request not found.', 404);

    const { decision, reviewRemarks } = req.body ?? {};
    if (!['Approved', 'Rejected'].includes(String(decision))) {
      return fail(res, 'Decision must be Approved or Rejected.', 422);
    }

    const now = new Date().toISOString();
    reqItem.status = decision;
    reqItem.reviewedBy = actor.userId;
    reqItem.reviewRemarks = sanitizeText(String(reviewRemarks ?? ''));
    reqItem.reviewedAt = now;

    if (decision === 'Approved') {
      const appItem = erp.applications.find((a) => a.applicationNo === reqItem.applicationNo);
      if (appItem && appItem.status !== 'Cancelled') {
        const prev = appItem.status;
        appItem.status = 'Cancelled';
        appItem.updatedAt = now;
        appItem.statusHistory.unshift({
          id: erp.nextNumericId('statusEvt'),
          previousStatus: prev,
          newStatus: 'Cancelled',
          changedBy: actor.userId,
          changedByRole: actor.role,
          remarks: reqItem.reviewRemarks || 'Cancellation request approved',
          reason: reqItem.reason,
          changedAt: now,
        });
        await reverseRewardsForInvoice(erp, {
          invoiceRef: appItem.applicationNo,
          reason: reqItem.reason || 'Cancellation request approved',
          actorUserId: actor.userId,
        });
      }
    }

    return ok(res, reqItem, `Cancellation request ${decision}.`);
  }));

  // Archive / Soft-Delete Application
  app.post('/api/erp/applications/:appNo/archive', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'EDIT');
    if (!actor) return;
    const application = erp.applications.find((a) => a.applicationNo === req.params.appNo);
    if (!application) return fail(res, 'Application not found.', 404);

    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'applications', 'DELETE')
    ) {
      application.deletionProposalStatus = 'Pending';
      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PROPOSE_APPLICATION_ARCHIVE',
        applicationNo: application.applicationNo,
        reason: sanitizeText(String(req.body?.reason ?? 'Requested archival')),
        ipAddress: getIp(req),
      });
      return ok(res, { proposed: true }, 'Archive proposal submitted for Admin confirmation.');
    }

    application.archivedAt = new Date().toISOString();
    application.archivedBy = actor.userId;
    application.deletionProposalStatus = 'None';
    return ok(res, { archived: true }, `Application ${application.applicationNo} archived.`);
  });

  app.delete('/api/erp/applications/:appNo', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'DELETE');
    if (!actor) return;
    const appNo = decodeURIComponent(req.params.appNo || '').trim();
    if (!appNo) return fail(res, 'Invalid application number.', 400);

    const outcome = await withOperationLock(`erp:applications:${appNo}`, async () => {
      const idx = erp.applications.findIndex((a) => a.applicationNo === appNo);
      if (idx === -1) {
        return { kind: 'not_found' as const };
      }

      const targetApp = erp.applications[idx];
      if (!canAccessApplication(actor, targetApp)) {
        return { kind: 'forbidden' as const };
      }

      const linkedPayments = erp.payments.filter((p) => p.applicationNo === appNo);
      const approvedCorrections = erp.paymentCorrections.filter((c) => c.status === 'Approved');
      const confirmedPositivePayments = linkedPayments.filter(
        (p) =>
          p.verificationStatus === 'Confirmed' &&
          !isPaymentVoided(p, approvedCorrections) &&
          round2(Number(p.amount || 0)) > 0
      );
      if (confirmedPositivePayments.length > 0) {
        return {
          kind: 'conflict' as const,
          message: `Cannot permanently delete ${appNo} because it has ${confirmedPositivePayments.length} confirmed non-zero payment receipt(s) (${confirmedPositivePayments.map((p) => p.receiptNo || p.transactionId).join(', ')}). Archive it or void the payment first to preserve the accounting audit trail.`,
        };
      }

      const linkedRefunds = erp.refunds.filter((r) => r.applicationNo === appNo);
      const processedPositiveRefunds = linkedRefunds.filter(
        (r) => r.status === 'Processed' && round2(Number(r.refundAmount || 0)) > 0
      );
      if (processedPositiveRefunds.length > 0) {
        return {
          kind: 'conflict' as const,
          message: `Cannot permanently delete ${appNo} because it has processed non-zero refund(s) (${processedPositiveRefunds.map((r) => r.refundId).join(', ')}). Archive it instead to preserve accounting history.`,
        };
      }

      const linkedPvcOrders = cscStore
        ? cscStore.pvcOrders.filter(
            (o) =>
              o.parentApplicationNo === appNo ||
              (o.parentApplicationId && String(o.parentApplicationId) === String(targetApp.id))
          )
        : [];
      const blockedPvc = linkedPvcOrders.find((o) =>
        (o.payments || []).some((pp) => !pp.isMirrored && round2(Number(pp.amount || 0)) > 0)
      );
      if (blockedPvc) {
        return {
          kind: 'conflict' as const,
          message: `Cannot permanently delete ${appNo} because linked PVC order ${blockedPvc.orderId} has independent confirmed payments.`,
        };
      }

      const linkedIncome = erp.incomeVouchers.filter((v) => v.applicationNo === appNo);
      const approvedPositiveIncome = linkedIncome.filter(
        (v) => v.status === 'Approved' && round2(Number(v.amount || 0)) > 0
      );
      if (approvedPositiveIncome.length > 0) {
        return {
          kind: 'conflict' as const,
          message: `Cannot permanently delete ${appNo} because it has approved positive income voucher(s) (${approvedPositiveIncome.map((v) => v.incomeNo).join(', ')}).`,
        };
      }

      const deleteReason =
        sanitizeText(String(req.body?.reason ?? '')).trim().slice(0, 300) ||
        `Permanent delete executed by ${actor.userId}`;
      const now = new Date().toISOString();
      const phase08Store = (app.locals?.phase08Store ?? req.app?.locals?.phase08Store) as
        | Phase08Store
        | undefined;

      // Capture lightweight rollback snapshots in case durable Firestore commit fails
      const prevApps = [...erp.applications];
      const prevDeletedAppNos = new Set(erp.deletedApplicationNos);
      const prevDocs = [...erp.documents];
      const prevNotes = [...erp.notes];
      const prevFollowUps = [...erp.followUps];
      const prevDeliveries = [...erp.deliveries];
      const prevReassigns = [...erp.reassignmentRequests];
      const prevCancels = [...erp.cancellationRequests];
      const prevPayments = [...erp.payments];
      const prevRefunds = [...erp.refunds];
      const prevCorrections = [...erp.paymentCorrections];
      const prevIncome = [...erp.incomeVouchers];
      const prevFeedbacks = [...erp.feedbacks];
      const prevNotifications = [...erp.notifications];
      const prevPromises = [...erp.customerPromises];
      const prevRecoveryFollowUps = [...erp.recoveryFollowUps];
      const prevReminders = [...erp.reminderEvents];
      const prevPaymentAuditLogs = [...erp.paymentAuditLogs];
      const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
      const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
      const prevReferralEarnings = fastCloneSnapshotValue(erp.referralEarnings);
      const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;
      const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
      const prevP8Snap = phase08Store ? fastCloneSnapshotValue(phase08Store.exportSnapshot()) : null;

      try {
        // Restore any redeemed/credited rewards linked to this application before pruning reward records
        await reverseRewardsForInvoice(erp, {
          invoiceRef: appNo,
          reason: deleteReason,
          actorUserId: actor.userId,
        });

        const removed = erp.applications.splice(idx, 1)[0];
        erp.deletedApplicationNos.add(removed.applicationNo);

        const removedDocs = erp.documents.filter((d) => d.applicationNo === removed.applicationNo);
        const removedNotes = erp.notes.filter((n) => n.applicationNo === removed.applicationNo);
        const removedFollowUps = erp.followUps.filter((f) => f.applicationNo === removed.applicationNo);
        const removedDeliveries = erp.deliveries.filter((d) => d.applicationNo === removed.applicationNo);
        const removedReassigns = erp.reassignmentRequests.filter(
          (r) => r.applicationNo === removed.applicationNo
        );
        const removedCancels = erp.cancellationRequests.filter(
          (c) => c.applicationNo === removed.applicationNo
        );
        const removedCorrections = erp.paymentCorrections.filter(
          (c) => c.applicationNo === removed.applicationNo
        );
        const removedFeedbacks = erp.feedbacks.filter((f) => f.applicationNo === removed.applicationNo);
        const removedNotifications = erp.notifications.filter(
          (n) => n.applicationNo === removed.applicationNo
        );

        erp.documents = erp.documents.filter((d) => d.applicationNo !== removed.applicationNo);
        erp.notes = erp.notes.filter((n) => n.applicationNo !== removed.applicationNo);
        erp.followUps = erp.followUps.filter((f) => f.applicationNo !== removed.applicationNo);
        erp.deliveries = erp.deliveries.filter((d) => d.applicationNo !== removed.applicationNo);
        erp.reassignmentRequests = erp.reassignmentRequests.filter(
          (r) => r.applicationNo !== removed.applicationNo
        );
        erp.cancellationRequests = erp.cancellationRequests.filter(
          (c) => c.applicationNo !== removed.applicationNo
        );
        erp.payments = erp.payments.filter((p) => p.applicationNo !== removed.applicationNo);
        erp.refunds = erp.refunds.filter((r) => r.applicationNo !== removed.applicationNo);
        erp.paymentCorrections = erp.paymentCorrections.filter(
          (c) => c.applicationNo !== removed.applicationNo
        );
        erp.incomeVouchers = erp.incomeVouchers.filter((v) => v.applicationNo !== removed.applicationNo);
        erp.feedbacks = erp.feedbacks.filter((f) => f.applicationNo !== removed.applicationNo);
        erp.notifications = erp.notifications.filter((n) => n.applicationNo !== removed.applicationNo);
        const removedPromises = erp.customerPromises.filter(
          (pr) => pr.applicationNo === removed.applicationNo
        );
        const removedRecoveryFollowUps = erp.recoveryFollowUps.filter(
          (rf) => rf.applicationNo === removed.applicationNo
        );
        const removedReminders = erp.reminderEvents.filter(
          (re) => re.applicationNo === removed.applicationNo
        );
        const removedPaymentAudits = erp.paymentAuditLogs.filter(
          (log) => log.applicationNo === removed.applicationNo
        );

        erp.customerPromises = erp.customerPromises.filter(
          (pr) => pr.applicationNo !== removed.applicationNo
        );
        erp.recoveryFollowUps = erp.recoveryFollowUps.filter(
          (rf) => rf.applicationNo !== removed.applicationNo
        );
        erp.reminderEvents = erp.reminderEvents.filter((re) => re.applicationNo !== removed.applicationNo);

        const removedTxnIdSet = new Set(linkedPayments.map((p) => p.transactionId).filter(Boolean));
        const removedReceiptNoSet = new Set(linkedPayments.map((p) => p.receiptNo).filter(Boolean));
        const removedInvoiceNoSet = new Set<string>([`INV-${removed.applicationNo}`]);
        const removedUpiRefSet = new Set<string>();
        const removedExtRefSet = new Set<string>();
        for (const p of linkedPayments) {
          if (p.invoiceNo) removedInvoiceNoSet.add(p.invoiceNo);
          if (p.upiReference) removedUpiRefSet.add(p.upiReference);
          const extRef = (p as unknown as { externalRef?: string }).externalRef;
          if (extRef) removedExtRefSet.add(extRef);
        }

        erp.paymentAuditLogs = erp.paymentAuditLogs.filter(
          (log) => log.applicationNo !== removed.applicationNo
        );

        // Clean orphan scratch cards / reward ledger / referral earnings tied solely to deleted unpaid/Draft/Submitted app
        const removedScratchCards = erp.scratchCards.filter(
          (c) =>
            (c.applicationNo === removed.applicationNo ||
              (c.invoiceNo && removedInvoiceNoSet.has(c.invoiceNo))) &&
            round2(Number(c.redeemedAmount || 0)) <= 0
        );
        const removedCardIds = new Set(removedScratchCards.map((c) => c.cardId));
        if (removedCardIds.size > 0) {
          erp.scratchCards = erp.scratchCards.filter((c) => !removedCardIds.has(c.cardId));
        }

        const removedRefEarnings = erp.referralEarnings.filter(
          (e) =>
            e.applicationNo === removed.applicationNo ||
            (e.invoiceNo && removedInvoiceNoSet.has(e.invoiceNo))
        );
        const removedRefEarningIds = new Set(removedRefEarnings.map((e) => e.earningId));
        if (removedRefEarningIds.size > 0) {
          erp.referralEarnings = erp.referralEarnings.filter(
            (e) => !removedRefEarningIds.has(e.earningId)
          );
        }

        const removedLedgerEntries = erp.rewardLedger.filter(
          (l) =>
            l.applicationNo === removed.applicationNo ||
            l.sourceRef === removed.applicationNo ||
            (l.invoiceNo && removedInvoiceNoSet.has(l.invoiceNo))
        );
        const removedLedgerIds = new Set(removedLedgerEntries.map((l) => l.ledgerId));
        if (removedLedgerIds.size > 0) {
          erp.rewardLedger = erp.rewardLedger.filter((l) => !removedLedgerIds.has(l.ledgerId));
        }

        // Remove linked PVC orders with zero independent payments
        const pvcOrderIdSet = new Set(linkedPvcOrders.map((o) => o.orderId));
        if (cscStore && pvcOrderIdSet.size > 0) {
          for (const o of linkedPvcOrders) {
            if (o.invoiceNo) removedInvoiceNoSet.add(o.invoiceNo);
          }
          cscStore.pvcOrders = cscStore.pvcOrders.filter((o) => !pvcOrderIdSet.has(o.orderId));
        }

        // Remove zero-amount / draft orphan GL vouchers referencing deleted txns/app and recalculate counter balances
        const removedVoucherNos: string[] = [];
        if (financeStore) {
          const removedCorrectionIdSet = new Set(removedCorrections.map((c) => c.correctionId));
          financeStore.vouchers = financeStore.vouchers.filter((v) => {
            const refId = String(v.referenceId || '');
            const matchesDeletedRef =
              Boolean(refId) &&
              ((v.referenceType === 'ERP_PAYMENT' && removedTxnIdSet.has(refId)) ||
                (v.referenceType === 'PAYMENT_CORRECTION' && removedCorrectionIdSet.has(refId)) ||
                refId === removed.applicationNo);
            const totalAmt = round2(
              Math.max(
                ...v.lines.map((l) => Math.max(Number(l.debitAmount || 0), Number(l.creditAmount || 0))),
                0
              )
            );
            const isZeroOrDraft = totalAmt <= 0 || v.status === 'Draft' || v.status === 'Cancelled';
            if (matchesDeletedRef && isZeroOrDraft) {
              removedVoucherNos.push(v.voucherNo);
              return false;
            }
            return true;
          });
          financeStore.recomputeCounterBalances();
        }

        erp.syncSequencesFromCollections();

        if (phase08Store) {
          const recoveryRecord = phase08Store.deletedRecords.find(
            (r) =>
              r.entityType === 'APPLICATION' &&
              r.entityId === removed.applicationNo &&
              r.recoveryStatus !== 'PERMANENTLY_DELETED'
          );
          if (recoveryRecord) {
            recoveryRecord.recoveryStatus = 'PERMANENTLY_DELETED';
            recoveryRecord.permanentDeleteApprovedBy = actor.userId;
            recoveryRecord.permanentDeleteApprovedAt = now;
            phase08Store.dataRecoveryLogs.unshift({
              id: phase08Store.dataRecoveryLogs.length + 1,
              deletionCode: recoveryRecord.deletionCode,
              action: 'PERMANENT_DELETE_APPROVED',
              actorUserId: actor.userId,
              reason: deleteReason,
              createdAt: now,
            });
          }
        }

        await runCoordinatorProtectedDirectWrite({
          collection: 'applications',
          docId: removed.applicationNo,
          label: 'applications/permanent-delete',
          rawBody: req.body,
          writeFn: () =>
            deleteErpApplicationCascadeFromFirebaseAdmin({
              applicationNo: removed.applicationNo,
              transactionIds: Array.from(removedTxnIdSet),
              receiptNos: Array.from(removedReceiptNoSet),
              invoiceNos: Array.from(removedInvoiceNoSet),
              upiRefs: Array.from(removedUpiRefSet),
              extRefs: Array.from(removedExtRefSet),
              documentIds: removedDocs.map((d) => String(d.fileUuid || d.id)),
              deliveryDocIds: removedDeliveries.map((d) =>
                String(d.applicationNo ? `DEL-${d.applicationNo}-${d.id}` : d.id)
              ),
              refundIds: linkedRefunds.map((r) => r.refundId),
              correctionIds: removedCorrections.map((c) => c.correctionId),
              promiseIds: removedPromises.map((p) => p.promiseId),
              recoveryFollowUpIds: removedRecoveryFollowUps.map((f) => f.followUpId),
              reminderIds: removedReminders.map((r) => r.reminderId),
              paymentAuditIds: removedPaymentAudits.map((l) => l.auditId),
              incomeNos: linkedIncome.map((v) => v.incomeNo),
              feedbackDocIds: removedFeedbacks.map((f) => `FB-${String(f.id)}`),
              notificationDocIds: removedNotifications.map((n) => `NOTIF-${String(n.id)}`),
              pvcOrderIds: Array.from(pvcOrderIdSet),
              scratchCardIds: Array.from(removedCardIds),
              referralEarningIds: Array.from(removedRefEarningIds),
              rewardLedgerIds: Array.from(removedLedgerIds),
              voucherNos: removedVoucherNos,
            }),
        });

        const cleanedCounts = {
          payments: linkedPayments.length,
          receipts: removedReceiptNoSet.size,
          invoices: removedInvoiceNoSet.size,
          documents: removedDocs.length,
          notes: removedNotes.length,
          followUps: removedFollowUps.length,
          deliveries: removedDeliveries.length,
          reassignments: removedReassigns.length,
          cancellations: removedCancels.length,
          refunds: linkedRefunds.length,
          corrections: removedCorrections.length,
          incomeVouchers: linkedIncome.length,
          feedbacks: removedFeedbacks.length,
          notifications: removedNotifications.length,
          pvcOrders: pvcOrderIdSet.size,
          rewardEntries: removedCardIds.size + removedRefEarningIds.size + removedLedgerIds.size,
          vouchers: removedVoucherNos.length,
        };

        // Compute clean post-delete summary for the customer
        const remainingApps = erp.applications.filter(
          (a) =>
            a.customerId === removed.customerId &&
            !a.archivedAt &&
            !(a as { deletedAt?: string | null }).deletedAt &&
            !erp.deletedApplicationNos.has(a.applicationNo)
        );
        const remainingPayments = erp.payments.filter((p) => p.customerId === removed.customerId);
        const remainingRefunds = erp.refunds.filter((r) => r.customerId === removed.customerId);
        const remainingCorrections = erp.paymentCorrections.filter(
          (c) => c.customerId === removed.customerId
        );
        const customerSummary = computeCustomerBalanceSummary({
          applications: remainingApps,
          payments: remainingPayments,
          refunds: remainingRefunds,
          corrections: remainingCorrections,
        });

        erp.addActivity({
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'DELETE_APPLICATION_PERMANENT',
          applicationNo: removed.applicationNo,
          previousValue: `${removed.status} · ${removed.customerId} · ₹${round2(removed.subtotalAmount ?? removed.serviceSnapshot?.customerChargeSnapshot ?? 0)}`,
          newValue: `Cleaned ${cleanedCounts.payments} payment(s), ${cleanedCounts.receipts} MCR, ${cleanedCounts.invoices} MCI, ${cleanedCounts.pvcOrders} PVC, ${cleanedCounts.documents} doc(s)`,
          reason: deleteReason,
          ipAddress: getIp(req),
        });
        securityStore.addAuditLog({
          actorUserId: actor.userId,
          action: 'DELETE_APPLICATION_PERMANENT',
          targetType: 'application',
          targetId: removed.applicationNo,
          details: `Permanently deleted ${removed.applicationNo} (${removed.status}) for customer ${removed.customerId}. Cascade cleaned: ${JSON.stringify(cleanedCounts)}. Reason: ${deleteReason}`,
          ipAddress: getIp(req),
        });
        securityStore.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'APPLICATION_DELETED',
          result: 'SUCCESS',
          ipAddress: getIp(req),
          deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
          summary: `Permanently deleted application ${removed.applicationNo} (${removed.status}) and ${cleanedCounts.receipts} receipt(s)/${cleanedCounts.invoices} invoice ref(s).`,
        });
        if (phase08Store) {
          phase08Store.recordBeforeAfterAudit({
            userId: actor.userId,
            userRole: actor.role,
            actionType: 'PERMANENT_DELETE_APPLICATION',
            module: 'applications',
            recordId: removed.applicationNo,
            beforeValues: {
              applicationNo: removed.applicationNo,
              status: removed.status,
              customerId: removed.customerId,
              paymentCount: linkedPayments.length,
              pvcOrderCount: linkedPvcOrders.length,
            },
            afterValues: {
              deleted: true,
              cleaned: cleanedCounts,
              reason: deleteReason,
            },
            ipAddress: getIp(req),
            deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
            actionResult: 'SUCCESS',
          });
        }

        return {
          kind: 'ok' as const,
          data: {
            deleted: true,
            applicationNo: removed.applicationNo,
            previousStatus: removed.status,
            customerId: removed.customerId,
            cleaned: cleanedCounts,
            customerSummary,
          },
        };
      } catch (err) {
        if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
          erp.applications = prevApps;
          erp.deletedApplicationNos = prevDeletedAppNos;
          erp.documents = prevDocs;
          erp.notes = prevNotes;
          erp.followUps = prevFollowUps;
          erp.deliveries = prevDeliveries;
          erp.reassignmentRequests = prevReassigns;
          erp.cancellationRequests = prevCancels;
          erp.payments = prevPayments;
          erp.refunds = prevRefunds;
          erp.paymentCorrections = prevCorrections;
          erp.incomeVouchers = prevIncome;
          erp.feedbacks = prevFeedbacks;
          erp.notifications = prevNotifications;
          erp.customerPromises = prevPromises;
          erp.recoveryFollowUps = prevRecoveryFollowUps;
          erp.reminderEvents = prevReminders;
          erp.paymentAuditLogs = prevPaymentAuditLogs;
          erp.scratchCards = prevScratchCards;
          erp.rewardLedger = prevRewardLedger;
          erp.referralEarnings = prevReferralEarnings;
          if (cscStore && prevCscSnap) cscStore.hydrateSnapshot(prevCscSnap);
          if (financeStore && prevFinSnap) financeStore.hydrateSnapshot(prevFinSnap);
          if (phase08Store && prevP8Snap) phase08Store.hydrateSnapshot(prevP8Snap);
        }
        throw err;
      }
    });

    if (outcome.kind === 'not_found') return fail(res, 'Application not found.', 404);
    if (outcome.kind === 'forbidden') {
      return fail(res, 'Forbidden: you are not authorized to delete this application.', 403);
    }
    if (outcome.kind === 'conflict') {
      return fail(res, outcome.message, 409);
    }
    return ok(
      res,
      outcome.data,
      `Application ${outcome.data.applicationNo} and linked zero/unconfirmed records deleted permanently.`
    );
  }));

  // ==========================================================================
  // 5. FINANCIAL LEDGER: PAYMENTS, UPI VERIFICATION, REFUNDS, DELIVERIES, INVOICES & RECEIPTS
  // ==========================================================================
  app.get('/api/erp/deliveries', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'applications', 'VIEW');
    if (!actor) return;
    if (actor.role === 'CUSTOMER') {
      const custIds = new Set(
        erp.customers
          .filter(
            (c) =>
              (actor.mobile && c.mobile === actor.mobile) ||
              (actor.email && c.email && c.email.toLowerCase() === actor.email.toLowerCase()) ||
              c.customerId === actor.userId
          )
          .map((c) => c.customerId)
      );
      return ok(res, erp.deliveries.filter((d) => custIds.has(d.customerId)));
    }
    const appByNo = new Map(erp.applications.map((a) => [a.applicationNo, a]));
    const items = erp.deliveries.filter((d) => {
      if (d.applicationNo && erp.deletedApplicationNos.has(d.applicationNo)) return false;
      const appItem = appByNo.get(d.applicationNo);
      return appItem ? canAccessApplication(actor, appItem) : true;
    });
    return ok(res, items);
  });

  app.get('/api/erp/invoices', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'invoices', 'VIEW');
    if (!actor) return;
    const customerMap = new Map(erp.customers.map((c) => [c.customerId, c.fullName]));
    const ownCustomerIds =
      actor.role === 'CUSTOMER'
        ? new Set(
            erp.customers
              .filter(
                (c) =>
                  (actor.mobile && c.mobile === actor.mobile) ||
                  (actor.email && c.email && c.email.toLowerCase() === actor.email.toLowerCase()) ||
                  c.customerId === actor.userId
              )
              .map((c) => c.customerId)
          )
        : null;
    const paidByApp = new Map<string, { paidAmount: number; invoiceNo?: string }>();
    for (const p of erp.payments) {
      if (p.applicationNo && erp.deletedApplicationNos.has(p.applicationNo)) continue;
      if (p.verificationStatus !== 'Confirmed' || p.isVoided) continue;
      const entry = paidByApp.get(p.applicationNo);
      if (entry) {
        entry.paidAmount += p.amount;
        if (!entry.invoiceNo && p.invoiceNo) entry.invoiceNo = p.invoiceNo;
      } else {
        paidByApp.set(p.applicationNo, { paidAmount: p.amount, invoiceNo: p.invoiceNo });
      }
    }
    const byInvoiceNo = new Map<string, Record<string, unknown>>();
    for (const appItem of erp.applications) {
      if (
        appItem.archivedAt ||
        (appItem as { deletedAt?: string | null }).deletedAt ||
        erp.deletedApplicationNos.has(appItem.applicationNo)
      ) {
        continue;
      }
      if (ownCustomerIds && !ownCustomerIds.has(appItem.customerId) && appItem.customerId !== actor.userId) {
        continue;
      }
      const paySummary = paidByApp.get(appItem.applicationNo);
      const paidAmount = round2(paySummary?.paidAmount ?? 0);
      const subtotal = round2(appItem.subtotalAmount ?? appItem.serviceSnapshot.customerChargeSnapshot ?? 0);
      const discountAmount = round2(Math.max(0, Number(appItem.discountAmount ?? 0) || 0));
      const netTotal = round2(Math.max(0, subtotal - discountAmount));
      const balanceDue = round2(Math.max(0, netTotal - paidAmount));
      const invoiceNo = paySummary?.invoiceNo || `INV-${appItem.applicationNo}`;
      const status =
        appItem.status === 'Cancelled'
          ? 'Cancelled'
          : balanceDue <= 0
            ? 'Paid'
            : paidAmount > 0
              ? 'Partial'
              : 'Unpaid';
      byInvoiceNo.set(invoiceNo, {
        invoiceNo,
        applicationNo: appItem.applicationNo,
        customerId: appItem.customerId,
        customerName: appItem.customerSnapshot?.fullName || customerMap.get(appItem.customerId) || 'Customer',
        serviceId: appItem.serviceId,
        serviceName: appItem.serviceSnapshot?.name || 'CSC Service',
        subtotal,
        discountType: appItem.discountType || 'FLAT',
        discountValue: appItem.discountValue ?? discountAmount,
        discountAmount,
        discountReason: appItem.discountReason,
        taxAmount: 0,
        totalAmount: netTotal,
        paidAmount,
        balanceDue,
        issuedDate: String(appItem.createdAt || new Date().toISOString()).slice(0, 10),
        status,
        createdAt: appItem.createdAt,
        updatedAt: appItem.updatedAt || appItem.createdAt,
      });
    }
    return ok(res, Array.from(byInvoiceNo.values()));
  });

  app.get('/api/erp/receipts', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'receipts', 'VIEW');
    if (!actor) return;
    const customerMap = new Map(erp.customers.map((c) => [c.customerId, c.fullName]));
    const ownCustomerIds =
      actor.role === 'CUSTOMER'
        ? new Set(
            erp.customers
              .filter(
                (c) =>
                  (actor.mobile && c.mobile === actor.mobile) ||
                  (actor.email && c.email && c.email.toLowerCase() === actor.email.toLowerCase()) ||
                  c.customerId === actor.userId
              )
              .map((c) => c.customerId)
          )
        : null;
    const items = erp.payments
      .filter(
        (p) =>
          (!p.applicationNo || !erp.deletedApplicationNos.has(p.applicationNo)) &&
          (ownCustomerIds ? ownCustomerIds.has(p.customerId) || p.customerId === actor.userId : true)
      )
      .map((p) => ({
        receiptNo: p.receiptNo || p.transactionId,
        transactionId: p.transactionId,
        invoiceNo: p.invoiceNo,
        applicationNo: p.applicationNo,
        customerId: p.customerId,
        customerName: p.customerName || customerMap.get(p.customerId) || 'Customer',
        serviceName: p.serviceName || 'CSC Service',
        paymentMethod: p.paymentMethod || 'Cash',
        amount: p.amount,
        collectedBy: p.collectedBy,
        issuedAt: p.recordedAt,
        isVoided: Boolean(p.isVoided),
        status: p.isVoided || p.verificationStatus === 'Rejected' ? 'Voided' : 'Issued',
        notes: p.notes,
        createdAt: p.recordedAt,
        updatedAt: p.editedAt || p.verifiedAt || p.recordedAt,
      }));
    return ok(res, items);
  });

  app.get('/api/erp/payments', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canSeeFinance =
      actor.role !== 'CUSTOMER' &&
      actor.role !== 'EMPLOYEE' &&
      (securityStore.hasPermission(actor, 'transactions', 'VIEW') ||
        securityStore.hasPermission(actor, 'receipts', 'VIEW'));
    if (!canSeeFinance) {
      return fail(res, 'Forbidden: Missing transactions.VIEW or receipts.VIEW permission.', 403);
    }

    return ok(res, {
      payments: erp.payments.filter(
        (p) => !p.applicationNo || !erp.deletedApplicationNos.has(p.applicationNo)
      ),
      refunds: erp.refunds.filter(
        (r) => !r.applicationNo || !erp.deletedApplicationNos.has(r.applicationNo)
      ),
      corrections: erp.paymentCorrections.filter(
        (c) => !c.applicationNo || !erp.deletedApplicationNos.has(c.applicationNo)
      ),
      expenses: erp.expenses,
    });
  });

  app.post('/api/erp/payments', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'receipts', 'ADD');
    if (!actor) return;

    const { applicationNo, amount, paymentType, paymentMethod, upiReference, counterCode, notes, clientTxnRef, externalRef } =
      req.body ?? {};
    const application = erp.applications.find((a) => a.applicationNo === applicationNo);
    if (!application) return fail(res, 'Application not found.', 404);
    if (application.status === 'Cancelled' || application.status === 'Rejected') {
      return fail(res, `Cannot record payment for ${application.status} application ${application.applicationNo}.`, 422);
    }

    const amt = round2(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0) {
      return fail(res, 'Payment amount must be greater than zero.', 422);
    }

    const method = (['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'].includes(String(paymentMethod))
      ? paymentMethod
      : 'Cash') as 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Other';
    const cleanUpiRef = method === 'UPI' ? sanitizeText(String(upiReference ?? '')).trim() : '';
    if (method === 'UPI' && cleanUpiRef.length < 4) {
      return fail(res, 'UPI Transaction Reference ID is required for UPI settlements.', 422);
    }
    const cleanExtRef = sanitizeText(String(clientTxnRef ?? externalRef ?? '')).trim().slice(0, 120);

    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevApp = fastCloneSnapshotValue(application);
    const prevPaymentsLen = erp.payments.length;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
    const prevNotificationsLen = erp.notifications.length;
    let createdTxnId = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:payments:create',
        actorUserId: actor.userId,
        lockKey: `erp:payments:${application.applicationNo}`,
        run: async () => {
          if (method === 'UPI' && cleanUpiRef) {
            const dupUpi = erp.payments.find(
              (p) =>
                p.verificationStatus !== 'Rejected' &&
                String(p.upiReference || '').trim().toLowerCase() === cleanUpiRef.toLowerCase()
            );
            if (dupUpi) {
              throw new HttpValidationError(
                `Duplicate UPI Reference (${cleanUpiRef}) already recorded on ${dupUpi.receiptNo}.`,
                409
              );
            }
          }

          if (cleanExtRef) {
            const dupExt = erp.payments.find(
              (p) =>
                String((p as unknown as { clientTxnRef?: string }).clientTxnRef || '').trim().toLowerCase() ===
                cleanExtRef.toLowerCase()
            );
            if (dupExt) {
              throw new HttpValidationError(
                `Duplicate payment reference (${cleanExtRef}) already recorded on ${dupExt.receiptNo}.`,
                409
              );
            }
          }

          const appState = computeApplicationPaymentState({
            application,
            payments: erp.payments,
            refunds: erp.refunds,
            corrections: erp.paymentCorrections,
          });
          const maxPayable = appState.balanceDue;
          if (amt > maxPayable) {
            throw new HttpValidationError(
              `Payment ₹${amt} exceeds remaining application balance ₹${Math.max(0, maxPayable)}.`,
              422
            );
          }

          const now = new Date().toISOString();
          const receiptNo = await p3.docSequence.allocateNext('RECEIPT', p3.globalConfig.prefixes.RECEIPT);
          const becomesFull = amt >= maxPayable;
          const invoiceNo = becomesFull
            ? await p3.docSequence.allocateNext('INVOICE', p3.globalConfig.prefixes.INVOICE)
            : undefined;

          const customer = erp.customers.find((c) => c.customerId === application.customerId);
          const paymentNumId = erp.nextNumericId('payment');
          const payment = {
            id: paymentNumId,
            transactionId: `TXN-${Date.now().toString().slice(-6)}-${String(paymentNumId).padStart(4, '0')}`,
            receiptNo,
            invoiceNo,
            applicationNo: application.applicationNo,
            customerId: application.customerId,
            customerName: application.customerSnapshot.fullName,
            serviceId: application.serviceId,
            serviceName: application.serviceSnapshot.name,
            counterCode: sanitizeText(String(counterCode || application.assignedCounterCode || 'COUNTER-2')),
            collectedBy: actor.userId,
            paymentType: (['Advance', 'Partial', 'Full'].includes(String(paymentType))
              ? paymentType
              : becomesFull
                ? 'Full'
                : 'Partial') as 'Advance' | 'Partial' | 'Full',
            paymentMethod: method,
            upiReference: cleanUpiRef || undefined,
            ...(cleanExtRef ? { clientTxnRef: cleanExtRef } : {}),
            amount: amt,
            verificationStatus: (method === 'UPI' ? 'Pending Verification' : 'Confirmed') as
              | 'Pending Verification'
              | 'Confirmed',
            verifiedBy: method === 'UPI' ? null : actor.userId,
            verifiedAt: method === 'UPI' ? null : now,
            recordedAt: now,
            notes: sanitizeText(String(notes ?? '')),
          };

          createdTxnId = payment.transactionId;
          erp.payments.unshift(payment);

          let createdGlVoucher: ReturnType<FinanceStore['syncErpPaymentToGl']> = null;
          if (financeStore && payment.verificationStatus === 'Confirmed') {
            try {
              createdGlVoucher = financeStore.syncErpPaymentToGl(payment.transactionId, actor.userId);
            } catch (err) {
              throw new HttpValidationError(
                err instanceof Error ? err.message : 'GL Period Lock blocked payment posting.',
                422
              );
            }
          }

          let mirroredPvc: ReturnType<CscStore['mirrorApplicationPaymentToPvcOrder']> = null;
          if (cscStore && payment.verificationStatus === 'Confirmed') {
            const items = application.serviceSnapshot?.serviceItems ?? [];
            const pvcSub = round2(
              items
                .filter((it) => Boolean(it.pvcCardTypeId))
                .reduce((s, it) => s + Number(it.lineTotal || 0), 0)
            );
            const appGross = round2(
              Number(
                application.grossBillAmount ??
                  application.subtotalAmount ??
                  application.serviceSnapshot?.customerChargeSnapshot ??
                  0
              )
            );
            const allocateRatio =
              pvcSub > 0 && appGross > 0
                ? pvcSub >= appGross - 0.01
                  ? 1
                  : Math.max(0, Math.min(1, pvcSub / appGross))
                : 1;
            mirroredPvc = cscStore.mirrorApplicationPaymentToPvcOrder({
              parentApplicationId: String(application.id),
              parentApplicationNo: application.applicationNo,
              receiptNumber: payment.receiptNo,
              amount: payment.amount,
              paymentMethod: payment.paymentMethod,
              paymentType: payment.paymentType,
              paymentReference: payment.upiReference,
              paymentDate: payment.recordedAt.slice(0, 10),
              operatorId: actor.userId,
              operatorName: actor.fullName || actor.userId,
              allocateRatio,
            });
          }

          const postPaymentState = computeApplicationPaymentState({
            application,
            payments: erp.payments,
            refunds: erp.refunds,
            corrections: erp.paymentCorrections,
          });
          const postPayMasterEntries: Array<{
            collection: 'masterSettings';
            docId: string;
            record: Record<string, unknown>;
            requireExpectedIfExisting?: boolean;
          }> = [];
          const payRecToday = getKolkataDateStr(now);
          for (const fu of erp.recoveryFollowUps) {
            if (fu.applicationNo !== application.applicationNo) continue;
            fu.totalPayable = postPaymentState.netPayable;
            fu.cumulativePaid = postPaymentState.netCollected;
            fu.remainingDue = postPaymentState.balanceDue;
            fu.updatedAt = now;
            if (toPaise(postPaymentState.balanceDue) === 0 && fu.status !== 'Closed' && fu.status !== 'Payment Received') {
              fu.status = 'Payment Received';
              fu.closedAt = now;
              fu.closedReason = 'Balance fully settled via payment receipt';
            }
            postPayMasterEntries.push({
              collection: 'masterSettings',
              docId: `recoveryFollowUp:${fu.followUpId}`,
              record: fu as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }
          if (toPaise(postPaymentState.balanceDue) === 0) {
            application.promisedPaymentDate = null;
            application.nextFollowUpDate = null;
            for (const pr of erp.customerPromises) {
              if (pr.applicationNo === application.applicationNo && (pr.status === 'Active' || pr.status === 'Overdue')) {
                pr.status = 'Fulfilled';
                postPayMasterEntries.push({
                  collection: 'masterSettings',
                  docId: `customerPromise:${pr.promiseId}`,
                  record: pr as unknown as Record<string, unknown>,
                  requireExpectedIfExisting: false,
                });
              }
            }
            for (const rem of erp.reminderEvents) {
              if (rem.applicationNo === application.applicationNo && rem.deliveryStatus !== 'Cancelled' && rem.targetDate >= payRecToday) {
                rem.deliveryStatus = 'Cancelled';
                rem.cancelledReason = 'Application fully paid';
                rem.updatedAt = now;
                postPayMasterEntries.push({
                  collection: 'masterSettings',
                  docId: `reminderEvent:${rem.reminderId}`,
                  record: rem as unknown as Record<string, unknown>,
                  requireExpectedIfExisting: false,
                });
              }
            }
          }

          application.updatedAt = now;
          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'applications',
                docId: application.applicationNo,
                record: application as unknown as Record<string, unknown>,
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
                  ...(payment.invoiceNo
                    ? [
                        {
                          namespace: 'invoice_no',
                          key: payment.invoiceNo,
                          message: `Duplicate invoice number (${payment.invoiceNo}) detected.`,
                        },
                      ]
                    : []),
                  ...(method === 'UPI' && cleanUpiRef
                    ? [
                        {
                          namespace: 'upi_ref',
                          key: cleanUpiRef,
                          message: `Duplicate UPI Reference (${cleanUpiRef}) already committed in Cloud Firestore.`,
                        },
                      ]
                    : []),
                  ...(cleanExtRef
                    ? [
                        {
                          namespace: 'payment_ext_ref',
                          key: cleanExtRef,
                          message: `Duplicate payment reference (${cleanExtRef}) already committed in Cloud Firestore.`,
                        },
                      ]
                    : []),
                ],
              },
              ...(mirroredPvc
                ? [
                    {
                      collection: 'pvcOrders' as const,
                      docId: mirroredPvc.order.orderId || String(mirroredPvc.order.id),
                      record: mirroredPvc.order as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
              ...(createdGlVoucher
                ? [
                    {
                      collection: 'vouchers' as const,
                      docId: createdGlVoucher.voucherNo,
                      record: createdGlVoucher as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
              ...postPayMasterEntries,
            ],
          });

          const paymentPostTasks: Array<Promise<unknown>> = [];
          if (payment.verificationStatus === 'Confirmed') {
            paymentPostTasks.push(
              (async () => {
                const prevRedeemedApplied = Boolean(application.rewardsRedeemedApplied);
                await resolveApplicationPaymentAndRewardsHooks({
                  erp,
                  application,
                  actorUserId: actor.userId,
                  paymentTxnId: payment.transactionId,
                  invoiceNo: payment.invoiceNo,
                });
                if (!prevRedeemedApplied && application.rewardsRedeemedApplied) {
                  application.updatedAt = new Date().toISOString();
                  await commitRecordRevision({
                    req,
                    collection: 'applications',
                    docId: application.applicationNo,
                    record: application as unknown as Record<string, unknown>,
                    actorUserId: actor.userId,
                  });
                }
              })()
            );
          }

          if (customer) {
            paymentPostTasks.push(
              dispatchPaymentReceivedNotifications({
                customer,
                applicationNo: application.applicationNo,
                receiptNo,
                amount: amt,
                paymentMethod: method,
                verificationStatus: payment.verificationStatus,
                actorUserId: actor.userId,
                includeDashboard: true,
              })
            );
          }
          await Promise.all(paymentPostTasks);

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'RECORD_PAYMENT',
            applicationNo: application.applicationNo,
            newValue: `${receiptNo} · ₹${amt} (${method})`,
            ipAddress: getIp(req),
          });

          return { payment, receiptNo };
        },
      });

      if (duplicate) {
        return ok(res, result.payment, `Payment ${result.receiptNo} already recorded (idempotent replay).`, 200);
      }
      return ok(res, result.payment, `Payment recorded (${result.receiptNo}).`, 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.payments.length > prevPaymentsLen && createdTxnId) {
          erp.payments = erp.payments.filter((p) => p.transactionId !== createdTxnId);
        }
        Object.assign(application, prevApp);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
        if (erp.notifications.length > prevNotificationsLen) {
          erp.notifications.splice(0, erp.notifications.length - prevNotificationsLen);
        }
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  app.post('/api/erp/payments/:transactionId/verify', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'transactions', 'FINANCIAL') &&
      !securityStore.hasPermission(actor, 'approvals', 'APPROVE')
    ) {
      return fail(res, 'Forbidden: UPI settlement verification requires transactions.FINANCIAL or approvals.APPROVE permission.', 403);
    }

    const payment = erp.payments.find((p) => p.transactionId === req.params.transactionId);
    if (!payment) return fail(res, 'Transaction not found.', 404);
    const { decision } = req.body ?? {};
    if (!['Confirmed', 'Rejected'].includes(String(decision))) {
      return fail(res, 'Decision must be Confirmed or Rejected.', 422);
    }

    const application = erp.applications.find((a) => a.applicationNo === payment.applicationNo) || null;
    const prevPayment = fastCloneSnapshotValue(payment);
    const prevApp = application ? fastCloneSnapshotValue(application) : null;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
    const prevNotificationsLen = erp.notifications.length;

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `erp:payments:verify:${payment.transactionId}`,
        actorUserId: actor.userId,
        lockKey: `erp:payments:verify:${payment.transactionId}`,
        run: async () => {
          const prevStatus = payment.verificationStatus;
          if (prevStatus === decision) {
            return payment;
          }
          payment.verificationStatus = decision;
          payment.verifiedBy = actor.userId;
          payment.verifiedAt = new Date().toISOString();
          const glVoucher = financeStore
            ? financeStore.resyncErpPaymentToGl(payment.transactionId, actor.userId)
            : null;
          let updatedPvcOrder: ReturnType<CscStore['recomputePvcOrderFinancials']> | null = null;
          if (cscStore && application) {
            if (decision === 'Confirmed') {
              const items = application.serviceSnapshot?.serviceItems ?? [];
              const pvcSub = round2(
                items
                  .filter((it) => Boolean(it.pvcCardTypeId))
                  .reduce((s, it) => s + Number(it.lineTotal || 0), 0)
              );
              const appGross = round2(
                Number(
                  application.grossBillAmount ??
                    application.subtotalAmount ??
                    application.serviceSnapshot?.customerChargeSnapshot ??
                    0
                )
              );
              const allocateRatio =
                pvcSub > 0 && appGross > 0
                  ? pvcSub >= appGross - 0.01
                    ? 1
                    : Math.max(0, Math.min(1, pvcSub / appGross))
                  : 1;
              const mirrored = cscStore.mirrorApplicationPaymentToPvcOrder({
                parentApplicationId: String(application.id),
                parentApplicationNo: application.applicationNo,
                receiptNumber: payment.receiptNo,
                amount: payment.amount,
                paymentMethod: payment.paymentMethod,
                paymentType: payment.paymentType,
                paymentReference: payment.upiReference,
                paymentDate: payment.recordedAt.slice(0, 10),
                operatorId: actor.userId,
                operatorName: actor.fullName || actor.userId,
                allocateRatio,
              });
              updatedPvcOrder = mirrored?.order ?? null;
            } else {
              const linked = cscStore.pvcOrders.find(
                (o) =>
                  (String(o.parentApplicationId || '') === String(application.id) ||
                    o.parentApplicationNo === application.applicationNo) &&
                  o.payments.some((p) => p.receiptNumber === payment.receiptNo)
              );
              if (linked) {
                linked.payments = linked.payments.filter(
                  (p) => p.receiptNumber !== payment.receiptNo
                );
                cscStore.recomputePvcOrderFinancials(linked);
                linked.updatedAt = new Date().toISOString();
                updatedPvcOrder = linked;
              }
            }
          }
          if (application) {
            application.updatedAt = new Date().toISOString();
            await commitRecordRevisionsAtomic({
              req,
              actorUserId: actor.userId,
              entries: [
                {
                  collection: 'payments',
                  docId: payment.transactionId,
                  record: payment as unknown as Record<string, unknown>,
                },
                {
                  collection: 'applications',
                  docId: application.applicationNo,
                  record: application as unknown as Record<string, unknown>,
                },
                ...(updatedPvcOrder
                  ? [
                      {
                        collection: 'pvcOrders' as const,
                        docId: updatedPvcOrder.orderId || String(updatedPvcOrder.id),
                        record: updatedPvcOrder as unknown as Record<string, unknown>,
                        requireExpectedIfExisting: false,
                      },
                    ]
                  : []),
                ...(glVoucher
                  ? [
                      {
                        collection: 'vouchers' as const,
                        docId: glVoucher.voucherNo,
                        record: glVoucher as unknown as Record<string, unknown>,
                        requireExpectedIfExisting: false,
                      },
                    ]
                  : []),
              ],
            });
          } else {
            await commitRecordRevision({
              req,
              collection: 'payments',
              docId: payment.transactionId,
              record: payment as unknown as Record<string, unknown>,
              actorUserId: actor.userId,
            });
          }

          if (decision === 'Confirmed' && prevStatus !== 'Confirmed') {
            const customer = erp.customers.find((c) => c.customerId === payment.customerId);
            const verifyTasks: Array<Promise<unknown>> = [
              dispatchPaymentReceivedNotifications({
                customer,
                applicationNo: payment.applicationNo,
                receiptNo: payment.receiptNo,
                amount: payment.amount,
                paymentMethod: payment.paymentMethod,
                verificationStatus: 'Confirmed',
                actorUserId: actor.userId,
                includeDashboard: true,
              }),
            ];
            if (application) {
              verifyTasks.push(
                (async () => {
                  const prevRedeemedApplied = Boolean(application.rewardsRedeemedApplied);
                  await resolveApplicationPaymentAndRewardsHooks({
                    erp,
                    application,
                    actorUserId: actor.userId,
                    paymentTxnId: payment.transactionId,
                    invoiceNo: payment.invoiceNo,
                  });
                  if (!prevRedeemedApplied && application.rewardsRedeemedApplied) {
                    application.updatedAt = new Date().toISOString();
                    await commitRecordRevision({
                      req,
                      collection: 'applications',
                      docId: application.applicationNo,
                      record: application as unknown as Record<string, unknown>,
                      actorUserId: actor.userId,
                    });
                  }
                })()
              );
            }
            await Promise.all(verifyTasks);
          } else if (decision === 'Rejected' && prevStatus === 'Confirmed' && application) {
            await reverseRewardsForInvoice(erp, {
              invoiceRef: application.applicationNo,
              reason: `Payment ${payment.transactionId} rejected`,
              actorUserId: actor.userId,
            });
          }
          return payment;
        },
      });

      if (duplicate) {
        return ok(res, result, `Transaction ${result.transactionId} already verified (idempotent replay).`, 200);
      }
      return ok(res, result, `Transaction ${result.transactionId} marked ${decision}.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(payment, prevPayment);
        if (application && prevApp) {
          Object.assign(application, prevApp);
        }
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
        if (erp.notifications.length > prevNotificationsLen) {
          erp.notifications.splice(0, erp.notifications.length - prevNotificationsLen);
        }
      }
      throw err;
    }
  }));

  app.put('/api/erp/payments/:transactionId', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canEditMetadata =
      actor.role === 'ADMIN' ||
      actor.role === 'MANAGER' ||
      securityStore.hasPermission(actor, 'transactions', 'FINANCIAL') ||
      securityStore.hasPermission(actor, 'approvals', 'APPROVE');
    if (!canEditMetadata) {
      return fail(res, 'Forbidden: only Admin or Manager can edit payment receipt metadata.', 403);
    }

    const txnId = decodeURIComponent(req.params.transactionId);
    const payment = erp.payments.find(
      (p) => p.transactionId === txnId || p.receiptNo === txnId
    );
    if (!payment) return fail(res, 'Transaction / Receipt not found.', 404);
    if (payment.isVoided) {
      return fail(res, `Receipt ${payment.receiptNo} has been voided and is locked against edits.`, 422);
    }

    const b = req.body ?? {};
    if (b.amount !== undefined && round2(Number(b.amount)) !== round2(Number(payment.amount))) {
      return fail(
        res,
        'PUT /api/erp/payments/:transactionId is metadata-only. Amount cannot be edited in place; create a linked Payment Correction via POST /api/erp/payments/corrections.',
        422
      );
    }
    if (
      b.verificationStatus !== undefined &&
      String(b.verificationStatus) !== payment.verificationStatus
    ) {
      return fail(
        res,
        'PUT /api/erp/payments/:transactionId is metadata-only. Verification status cannot be edited in place; use /verify or POST /api/erp/payments/corrections.',
        422
      );
    }
    if (
      b.discountType !== undefined ||
      b.discountValue !== undefined ||
      b.discountAmount !== undefined
    ) {
      return fail(
        res,
        'PUT /api/erp/payments/:transactionId is metadata-only and cannot modify application discounts. Use Application Billing adjustments instead.',
        422
      );
    }

    const nextMethod = (
      ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'].includes(String(b.paymentMethod))
        ? b.paymentMethod
        : payment.paymentMethod
    ) as 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Other';

    const nextUpiRef =
      nextMethod === 'UPI'
        ? sanitizeText(String(b.upiReference ?? payment.upiReference ?? '')).slice(0, 80)
        : undefined;
    if (nextMethod === 'UPI' && (!nextUpiRef || nextUpiRef.trim().length < 4)) {
      return fail(res, 'UPI Transaction Reference ID (min 4 chars) is required for UPI receipts.', 422);
    }
    if (nextMethod === 'UPI' && nextUpiRef) {
      const dupUpi = erp.payments.find(
        (p) =>
          p.transactionId !== payment.transactionId &&
          p.verificationStatus !== 'Rejected' &&
          !p.isVoided &&
          String(p.upiReference || '').trim().toLowerCase() === nextUpiRef.trim().toLowerCase()
      );
      if (dupUpi) {
        return fail(
          res,
          `Duplicate UPI Reference (${nextUpiRef}) already recorded on ${dupUpi.receiptNo}.`,
          409
        );
      }
    }

    const nextCounterCode =
      typeof b.counterCode === 'string' && b.counterCode.trim()
        ? sanitizeText(b.counterCode.trim()).slice(0, 40)
        : payment.counterCode;

    let nextRecordedAt = payment.recordedAt;
    if (typeof b.recordedAt === 'string' && b.recordedAt.trim()) {
      const rawDate = b.recordedAt.trim();
      const parsedMs = Date.parse(rawDate.length === 10 ? `${rawDate}T10:00:00.000Z` : rawDate);
      if (!Number.isFinite(parsedMs)) {
        return fail(res, 'Invalid receipt date provided.', 422);
      }
      nextRecordedAt = rawDate.length === 10 ? `${rawDate}T10:00:00.000Z` : new Date(parsedMs).toISOString();
    }

    const nextServiceName =
      typeof b.serviceName === 'string' && b.serviceName.trim()
        ? sanitizeText(b.serviceName.trim()).slice(0, 160)
        : payment.serviceName;

    const nextNotes =
      b.notes !== undefined
        ? sanitizeText(String(b.notes)).slice(0, 400)
        : payment.notes;

    const editReason =
      sanitizeText(String(b.editReason ?? 'Receipt metadata update')).slice(0, 200) ||
      'Receipt metadata update';

    const application = erp.applications.find((a) => a.applicationNo === payment.applicationNo) || null;
    const now = new Date().toISOString();
    const prevSnapshot = fastCloneSnapshotValue(payment);
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `erp:payments:edit:${payment.transactionId}`,
        actorUserId: actor.userId,
        lockKey: `erp:payments:${payment.applicationNo || payment.transactionId}`,
        run: async () => {
          const changes: Array<{ field: string; oldValue: string; newValue: string }> = [];
          const recordDiff = (field: string, oldVal: unknown, newVal: unknown) => {
            const o = String(oldVal ?? '');
            const n = String(newVal ?? '');
            if (o !== n) changes.push({ field, oldValue: o, newValue: n });
          };

          recordDiff('paymentMethod', payment.paymentMethod, nextMethod);
          recordDiff('upiReference', payment.upiReference || '', nextUpiRef || '');
          recordDiff('counterCode', payment.counterCode, nextCounterCode);
          recordDiff('recordedAt', payment.recordedAt.slice(0, 10), nextRecordedAt.slice(0, 10));
          recordDiff('serviceName', payment.serviceName, nextServiceName);
          recordDiff('notes', payment.notes, nextNotes);

          payment.paymentMethod = nextMethod;
          payment.upiReference = nextUpiRef;
          payment.counterCode = nextCounterCode;
          payment.recordedAt = nextRecordedAt;
          payment.serviceName = nextServiceName;
          payment.notes = nextNotes;
          payment.editedAt = now;
          payment.editedBy = actor.userId;
          payment.editHistory = [
            {
              editedAt: now,
              editedBy: actor.userId,
              editedByRole: actor.role,
              reason: editReason,
              changes,
            },
            ...(payment.editHistory ?? []),
          ];

          if (financeStore && payment.verificationStatus === 'Confirmed' && !payment.isVoided) {
            try {
              financeStore.resyncErpPaymentToGl(payment.transactionId, actor.userId);
            } catch (err) {
              throw new HttpValidationError(
                err instanceof Error ? err.message : 'GL Period Lock blocked metadata update.',
                422
              );
            }
          }

          await commitRecordRevision({
            req,
            collection: 'payments',
            docId: payment.transactionId,
            record: payment as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
          });

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'EDIT_PAYMENT_METADATA',
            applicationNo: payment.applicationNo,
            previousValue: `${prevSnapshot.receiptNo} (${prevSnapshot.paymentMethod}, ${prevSnapshot.counterCode})`,
            newValue: `${payment.receiptNo} (${payment.paymentMethod}, ${payment.counterCode})`,
            reason: editReason,
            ipAddress: getIp(req),
          });

          securityStore.addAuditLog({
            actorUserId: actor.userId,
            action: 'EDIT_PAYMENT_METADATA',
            targetType: 'payment_receipt',
            targetId: payment.transactionId,
            details: `Updated metadata on ${payment.receiptNo} (${changes.map((c) => `${c.field}: ${c.oldValue} -> ${c.newValue}`).join('; ') || 'notes'}). Reason: ${editReason}`,
            ipAddress: getIp(req),
          });

          return {
            payment,
            application: application ? enrichApplication(application, true) : null,
          };
        },
      });

      return ok(
        res,
        result,
        duplicate
          ? `Receipt ${payment.receiptNo} metadata already updated (idempotent replay).`
          : `Receipt ${payment.receiptNo} metadata updated.`,
        200
      );
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(payment, prevSnapshot);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      throw err;
    }
  }));

  // Cancellation Refunds (MCRF-YYYY-YY-NNNNNN) with Double-Refund & Amount Guard
  app.post('/api/erp/refunds', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canRefund =
      securityStore.hasPermission(actor, 'transactions', 'FINANCIAL') ||
      securityStore.hasPermission(actor, 'approvals', 'APPROVE');
    if (!canRefund) {
      return fail(res, 'Forbidden: refund initiation requires transactions.FINANCIAL or approvals.APPROVE permission.', 403);
    }

    const { applicationNo, originalTransactionId, refundType, refundAmount, refundMethod, refundReason, clientTxnRef, externalRef } =
      req.body ?? {};
    const application = erp.applications.find((a) => a.applicationNo === applicationNo);
    const payment = erp.payments.find(
      (p) => p.transactionId === originalTransactionId && p.applicationNo === applicationNo
    );
    if (!application || !payment) {
      return fail(res, 'Valid application and original payment transaction are required.', 404);
    }
    if (payment.verificationStatus !== 'Confirmed' || payment.isVoided) {
      return fail(
        res,
        payment.isVoided
          ? `Cannot initiate refund on ${payment.transactionId}: payment receipt has already been voided.`
          : `Cannot initiate refund on ${payment.transactionId}: payment status is ${payment.verificationStatus} (only Confirmed payments can be refunded).`,
        422
      );
    }
    if (!refundReason || String(refundReason).trim().length < 3) {
      return fail(res, 'Refund reason is mandatory.', 422);
    }

    const cleanExtRef = sanitizeText(String(clientTxnRef ?? externalRef ?? '')).trim().slice(0, 120);
    const amt = round2(Number(refundAmount));
    if (!Number.isFinite(amt) || amt < 0) {
      return fail(res, 'Refund amount cannot be negative.', 422);
    }

    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevPayment = fastCloneSnapshotValue(payment);
    const prevRefundsLen = erp.refunds.length;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevCscSnap = cscStore ? fastCloneSnapshotValue(cscStore.exportSnapshot()) : null;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
    let createdRefundId = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:refunds:create',
        actorUserId: actor.userId,
        lockKey: `erp:refunds:${payment.transactionId}`,
        run: async () => {
          if (cleanExtRef) {
            const dupExt = erp.refunds.find(
              (r) =>
                String((r as unknown as { clientTxnRef?: string }).clientTxnRef || '').trim().toLowerCase() ===
                cleanExtRef.toLowerCase()
            );
            if (dupExt) {
              throw new HttpValidationError(
                `Duplicate refund reference (${cleanExtRef}) already recorded on ${dupExt.refundId}.`,
                409
              );
            }
          }

          const remainingRefundable = computeTransactionRemainingReversible({
            payment,
            refunds: erp.refunds,
            corrections: erp.paymentCorrections,
          });
          if (amt > remainingRefundable) {
            throw new HttpValidationError(
              `Refund amount ₹${amt} exceeds refundable balance ₹${remainingRefundable} on ${payment.transactionId}.`,
              422
            );
          }

          const refundId = await p3.docSequence.allocateNext('REFUND', 'MCRF');
          createdRefundId = refundId;
          const now = new Date().toISOString();
          const isAdminDirect =
            securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'transactions', 'FINANCIAL');

          const refundRecord = {
            id: erp.nextNumericId('refund'),
            refundId,
            applicationNo: application.applicationNo,
            customerId: application.customerId,
            originalTransactionId: payment.transactionId,
            refundType: (['Full', 'Partial', 'No Refund'].includes(String(refundType))
              ? refundType
              : amt >= payment.amount
                ? 'Full'
                : 'Partial') as 'Full' | 'Partial' | 'No Refund',
            refundAmount: amt,
            refundMethod: (['Cash', 'UPI', 'Bank Transfer'].includes(String(refundMethod))
              ? refundMethod
              : 'Cash') as 'Cash' | 'UPI' | 'Bank Transfer',
            refundReason: sanitizeText(String(refundReason)),
            status: (isAdminDirect ? 'Processed' : 'Pending') as 'Pending' | 'Processed',
            requestedBy: actor.userId,
            approvedBy: isAdminDirect ? actor.userId : null,
            processedBy: isAdminDirect ? actor.userId : null,
            transactionRef: `RF-REF-${Date.now().toString().slice(-6)}`,
            ...(cleanExtRef ? { clientTxnRef: cleanExtRef } : {}),
            remarks: isAdminDirect ? 'Processed directly by Admin' : 'Awaiting Admin/Manager approval',
            createdAt: now,
            processedAt: isAdminDirect ? now : null,
          };

          erp.refunds.unshift(refundRecord);
          if (financeStore && refundRecord.status === 'Processed') {
            try {
              financeStore.syncErpRefundToGl(refundRecord.refundId, actor.userId);
            } catch (err) {
              throw new HttpValidationError(
                err instanceof Error ? err.message : 'GL Period Lock blocked refund posting.',
                422
              );
            }
          }
          if (refundRecord.status === 'Processed') {
            await reverseRewardsForInvoice(erp, {
              invoiceRef: application.applicationNo,
              reason: `Refund ${refundRecord.refundId}: ${refundRecord.refundReason}`,
              actorUserId: actor.userId,
            });
          }

          (payment as unknown as Record<string, unknown>).updatedAt = now;
          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'payments',
                docId: payment.transactionId,
                record: payment as unknown as Record<string, unknown>,
              },
              {
                collection: 'refunds',
                docId: refundRecord.refundId,
                record: refundRecord as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
                uniqueRefs: [
                  {
                    namespace: 'refund_id',
                    key: refundRecord.refundId,
                    message: `Duplicate refund ID (${refundRecord.refundId}) detected.`,
                  },
                  ...(cleanExtRef
                    ? [
                        {
                          namespace: 'refund_ext_ref',
                          key: cleanExtRef,
                          message: `Duplicate refund reference (${cleanExtRef}) already committed in Cloud Firestore.`,
                        },
                      ]
                    : []),
                ],
              },
            ],
          });

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: isAdminDirect ? 'PROCESS_REFUND' : 'REQUEST_REFUND',
            applicationNo: application.applicationNo,
            newValue: `${refundId} · ₹${amt}`,
            reason: refundRecord.refundReason,
            ipAddress: getIp(req),
          });

          return { refundRecord, refundId, isAdminDirect };
        },
      });

      if (duplicate) {
        return ok(res, result.refundRecord, `Refund ${result.refundId} already recorded (idempotent replay).`, 200);
      }
      return ok(
        res,
        result.refundRecord,
        result.isAdminDirect
          ? `Refund ${result.refundId} (₹${amt}) processed.`
          : `Refund ${result.refundId} submitted for Admin approval.`,
        201
      );
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.refunds.length > prevRefundsLen && createdRefundId) {
          erp.refunds = erp.refunds.filter((r) => r.refundId !== createdRefundId);
        }
        Object.assign(payment, prevPayment);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  app.post('/api/erp/refunds/:refundId/process', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'transactions', 'FINANCIAL')
    ) {
      return fail(res, 'Forbidden: Missing transactions.FINANCIAL permission to finalize/process pending refunds.', 403);
    }
    const refund = erp.refunds.find((r) => r.refundId === req.params.refundId);
    if (!refund) return fail(res, 'Refund record not found.', 404);

    const decision = req.body?.decision === 'Rejected' ? 'Rejected' : 'Processed';
    const prevRefund = fastCloneSnapshotValue(refund);
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `erp:refunds:process:${refund.refundId}`,
        actorUserId: actor.userId,
        lockKey: `erp:refunds:process:${refund.refundId}`,
        run: async () => {
          if (refund.status === 'Processed' || refund.status === 'Rejected') {
            throw new HttpValidationError(`Refund has already been finalized (${refund.status}) — duplicate prevented.`, 409);
          }
          const now = new Date().toISOString();
          refund.status = decision;
          refund.approvedBy = actor.userId;
          if (decision === 'Processed') refund.processedBy = actor.userId;
          refund.processedAt = now;
          if (req.body?.remarks) refund.remarks = sanitizeText(String(req.body.remarks));

          if (financeStore && decision === 'Processed') {
            try {
              financeStore.syncErpRefundToGl(refund.refundId, actor.userId);
            } catch (err) {
              throw new HttpValidationError(
                err instanceof Error ? err.message : 'GL Period Lock blocked refund posting.',
                422
              );
            }
          }

          if (decision === 'Processed') {
            await reverseRewardsForInvoice(erp, {
              invoiceRef: refund.applicationNo,
              reason: `Refund ${refund.refundId} processed`,
              actorUserId: actor.userId,
            });
          }

          await commitRecordRevision({
            req,
            collection: 'refunds',
            docId: refund.refundId,
            record: refund as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
          });

          return refund;
        },
      });

      if (duplicate) {
        return ok(res, result, `Refund ${result.refundId} already processed (idempotent replay).`, 200);
      }
      return ok(res, result, `Refund ${result.refundId} ${decision}.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(refund, prevRefund);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
      }
      throw err;
    }
  }));

  // ==========================================================================
  // LINKED PAYMENT CORRECTIONS (VOID / REFUND / ADJUSTMENT - MCPC-YYYY-YY-NNNNNN)
  // ==========================================================================
  app.get('/api/erp/payments/corrections', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canSeeCorrections =
      actor.role !== 'CUSTOMER' &&
      actor.role !== 'EMPLOYEE' &&
      (securityStore.hasPermission(actor, 'transactions', 'VIEW') ||
        securityStore.hasPermission(actor, 'receipts', 'VIEW'));
    if (!canSeeCorrections) {
      return fail(res, 'Forbidden: Missing transactions.VIEW or receipts.VIEW permission.', 403);
    }
    const appNoFilter = typeof req.query.applicationNo === 'string' ? req.query.applicationNo.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const list = erp.paymentCorrections.filter((c) => {
      if (appNoFilter && c.applicationNo !== appNoFilter) return false;
      if (statusFilter && c.status !== statusFilter) return false;
      return true;
    });
    return ok(res, list);
  });

  app.post('/api/erp/payments/corrections', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canApproveDirectly =
      actor.role === 'ADMIN' &&
      (securityStore.isMasterAdminUser(actor) ||
        securityStore.hasPermission(actor, 'transactions', 'FINANCIAL'));
    const canRequestCorrection = canApproveDirectly || actor.role === 'MANAGER';
    if (!canRequestCorrection) {
      return fail(
        res,
        'Forbidden: Only Admin or Manager can initiate linked payment corrections.',
        403
      );
    }

    const b = req.body ?? {};
    const linkedTransactionId = String(b.linkedTransactionId || '').trim();
    const correctionTypeRaw = String(b.correctionType || '').trim().toUpperCase();
    const directionRaw = b.adjustmentDirection
      ? String(b.adjustmentDirection).trim().toUpperCase()
      : 'DECREASE';
    const reason = sanitizeText(String(b.reason || '')).trim().slice(0, 400);
    const refundMethodRaw = String(b.refundMethod || 'Original Mode').trim();
    const cleanExtRef = sanitizeText(String(b.clientTxnRef ?? b.externalRef ?? '')).trim().slice(0, 120);

    if (!linkedTransactionId) {
      return fail(res, 'linkedTransactionId is required.', 422);
    }
    if (!['VOID', 'REFUND', 'ADJUSTMENT'].includes(correctionTypeRaw)) {
      return fail(res, 'correctionType must be VOID, REFUND, or ADJUSTMENT.', 422);
    }
    const correctionType = correctionTypeRaw as PaymentCorrectionType;
    const adjustmentDirection = (
      correctionType === 'ADJUSTMENT'
        ? directionRaw === 'INCREASE'
          ? 'INCREASE'
          : 'DECREASE'
        : undefined
    ) as PaymentAdjustmentDirection | undefined;

    if (reason.length < 4) {
      return fail(res, 'Correction reason (minimum 4 characters) is mandatory.', 422);
    }

    const payment = erp.payments.find(
      (p) => p.transactionId === linkedTransactionId || p.receiptNo === linkedTransactionId
    );
    if (!payment) {
      return fail(res, 'Linked payment transaction not found.', 404);
    }
    const application = erp.applications.find((a) => a.applicationNo === payment.applicationNo);
    if (!application) {
      return fail(res, 'Linked application not found.', 404);
    }

    const prevDocSeqState = fastCloneSnapshotValue(p3.docSequence.exportState());
    const prevPayment = fastCloneSnapshotValue(payment);
    const prevApp = fastCloneSnapshotValue(application);
    const prevCorrectionsLen = erp.paymentCorrections.length;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);
    let createdCorrectionId = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:payments:correction:create',
        actorUserId: actor.userId,
        lockKey: `erp:payments:${application.applicationNo}`,
        run: async () => {
          if (cleanExtRef) {
            const dupExt = erp.paymentCorrections.find(
              (c) => String(c.clientTxnRef || '').trim().toLowerCase() === cleanExtRef.toLowerCase()
            );
            if (dupExt) {
              throw new HttpValidationError(
                `Duplicate payment correction reference (${cleanExtRef}) already recorded on ${dupExt.correctionId}.`,
                409
              );
            }
          }

          if (payment.verificationStatus !== 'Confirmed') {
            throw new HttpValidationError(
              `Cannot apply ${correctionType} on ${payment.receiptNo}: payment status is ${payment.verificationStatus} (only Confirmed payments can be corrected via linked entries).`,
              422
            );
          }
          if (payment.isVoided) {
            throw new HttpValidationError(
              `Payment receipt ${payment.receiptNo} is already voided.`,
              422
            );
          }

          const remainingReversible = computeTransactionRemainingReversible({
            payment,
            refunds: erp.refunds,
            corrections: erp.paymentCorrections,
          });
          const requestedAmt =
            correctionType === 'VOID' ? round2(payment.amount) : round2(Number(b.amount));
          if (!Number.isFinite(requestedAmt) || requestedAmt <= 0) {
            throw new HttpValidationError('Correction amount must be greater than zero.', 422);
          }

          if (correctionType === 'VOID') {
            if (remainingReversible < round2(payment.amount)) {
              throw new HttpValidationError(
                `Cannot VOID ${payment.receiptNo}: partial refunds or downward adjustments have already been applied (remaining ₹${remainingReversible} of ₹${payment.amount}). Use REFUND or ADJUSTMENT for the remaining balance.`,
                422
              );
            }
          } else if (correctionType === 'REFUND' || adjustmentDirection === 'DECREASE') {
            if (requestedAmt > remainingReversible) {
              throw new HttpValidationError(
                `${correctionType} amount ₹${requestedAmt} exceeds remaining reversible balance ₹${remainingReversible} on ${payment.receiptNo}.`,
                422
              );
            }
          } else if (adjustmentDirection === 'INCREASE') {
            const appState = computeApplicationPaymentState({
              application,
              payments: erp.payments,
              refunds: erp.refunds,
              corrections: erp.paymentCorrections,
            });
            if (appState.isCancelledOrRejected) {
              throw new HttpValidationError(
                `Cannot increase collected payment on ${application.status} application ${application.applicationNo}.`,
                422
              );
            }
            if (requestedAmt > appState.balanceDue) {
              throw new HttpValidationError(
                `Upward adjustment ₹${requestedAmt} exceeds remaining application balance ₹${appState.balanceDue}.`,
                422
              );
            }
          }

          const now = new Date().toISOString();
          const correctionId = await p3.docSequence.allocateNext('PAYMENT_CORRECTION', 'MCPC');
          createdCorrectionId = correctionId;

          const refundMethod = (
            ['Cash', 'UPI', 'Bank Transfer', 'Original Mode'].includes(refundMethodRaw)
              ? refundMethodRaw
              : 'Original Mode'
          ) as 'Cash' | 'UPI' | 'Bank Transfer' | 'Original Mode';

          const status = canApproveDirectly ? 'Approved' : 'Pending';
          const correction: PaymentCorrectionRecord = {
            id: erp.nextNumericId('paymentCorrection'),
            correctionId,
            applicationNo: application.applicationNo,
            customerId: application.customerId,
            customerName: application.customerSnapshot.fullName,
            linkedTransactionId: payment.transactionId,
            linkedReceiptNo: payment.receiptNo,
            correctionType,
            ...(adjustmentDirection ? { adjustmentDirection } : {}),
            amount: requestedAmt,
            ...(correctionType === 'REFUND' ? { refundMethod } : {}),
            reason,
            status,
            requestedBy: actor.userId,
            requestedByRole: actor.role,
            approvedBy: status === 'Approved' ? actor.userId : null,
            approvedAt: status === 'Approved' ? now : null,
            rejectedBy: null,
            rejectedAt: null,
            ...(cleanExtRef ? { clientTxnRef: cleanExtRef } : {}),
            createdAt: now,
            updatedAt: now,
          };

          erp.paymentCorrections.unshift(correction);

          if (status === 'Approved') {
            if (correctionType === 'VOID') {
              payment.isVoided = true;
              payment.voidedAt = now;
              payment.voidedBy = actor.userId;
              payment.voidCorrectionId = correction.correctionId;
              payment.voidReason = reason;
              payment.ledgerStatus = 'VOIDED';
            } else if (correctionType === 'REFUND') {
              payment.ledgerStatus =
                computeTransactionRemainingReversible({
                  payment,
                  refunds: erp.refunds,
                  corrections: erp.paymentCorrections,
                }) <= 0
                  ? 'REFUNDED'
                  : 'ADJUSTED';
            } else {
              payment.ledgerStatus = 'ADJUSTED';
            }

            if (financeStore) {
              try {
                financeStore.syncErpPaymentCorrectionToGl(correction.correctionId, actor.userId);
              } catch (err) {
                throw new HttpValidationError(
                  err instanceof Error ? err.message : 'GL Period Lock blocked payment correction posting.',
                  422
                );
              }
            }

            if (correctionType === 'VOID' || correctionType === 'REFUND') {
              await reverseRewardsForInvoice(erp, {
                invoiceRef: application.applicationNo,
                reason: `Payment correction ${correction.correctionId} (${correctionType}): ${reason}`,
                actorUserId: actor.userId,
              });
            }
          }

          let updatedPvcOrder: ReturnType<CscStore['recomputePvcOrderFinancials']> | null = null;
          if (status === 'Approved' && correctionType === 'VOID' && cscStore) {
            const linked = cscStore.pvcOrders.find(
              (o) =>
                (String(o.parentApplicationId || '') === String(application.id) ||
                  o.parentApplicationNo === application.applicationNo) &&
                o.payments.some((p) => p.receiptNumber === payment.receiptNo)
            );
            if (linked) {
              linked.payments = linked.payments.filter(
                (p) => p.receiptNumber !== payment.receiptNo
              );
              cscStore.recomputePvcOrderFinancials(linked);
              linked.updatedAt = now;
              updatedPvcOrder = linked;
            }
          }

          (payment as unknown as Record<string, unknown>).updatedAt = now;
          application.updatedAt = now;

          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'applications',
                docId: application.applicationNo,
                record: application as unknown as Record<string, unknown>,
              },
              {
                collection: 'payments',
                docId: payment.transactionId,
                record: payment as unknown as Record<string, unknown>,
              },
              {
                collection: 'masterSettings',
                docId: `paymentCorrection:${correction.correctionId}`,
                record: correction as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
              ...(updatedPvcOrder
                ? [
                    {
                      collection: 'pvcOrders' as const,
                      docId: updatedPvcOrder.orderId || String(updatedPvcOrder.id),
                      record: updatedPvcOrder as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
            ],
          });

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: status === 'Approved' ? `PAYMENT_CORRECTION_${correctionType}` : 'REQUEST_PAYMENT_CORRECTION',
            applicationNo: application.applicationNo,
            previousValue: `${payment.receiptNo} · ₹${payment.amount}`,
            newValue: `${correction.correctionId} (${correctionType}${adjustmentDirection ? `:${adjustmentDirection}` : ''} · ₹${requestedAmt} · ${status})`,
            reason,
            ipAddress: getIp(req),
          });

          securityStore.addAuditLog({
            actorUserId: actor.userId,
            action: status === 'Approved' ? `PAYMENT_CORRECTION_${correctionType}` : 'REQUEST_PAYMENT_CORRECTION',
            targetType: 'payment_correction',
            targetId: correction.correctionId,
            details: `${status} ${correctionType} on ${payment.receiptNo} (${application.applicationNo}) for ₹${requestedAmt}. Reason: ${reason}`,
            ipAddress: getIp(req),
          });

          return {
            correction,
            payment,
            application: enrichApplication(application, true),
          };
        },
      });

      if (duplicate) {
        return ok(
          res,
          result,
          `Payment correction ${result.correction.correctionId} already recorded (idempotent replay).`,
          200
        );
      }
      return ok(
        res,
        result,
        result.correction.status === 'Approved'
          ? `Payment correction ${result.correction.correctionId} applied.`
          : `Payment correction ${result.correction.correctionId} submitted for Admin approval.`,
        201
      );
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.paymentCorrections.length > prevCorrectionsLen && createdCorrectionId) {
          erp.paymentCorrections = erp.paymentCorrections.filter(
            (c) => c.correctionId !== createdCorrectionId
          );
        }
        Object.assign(payment, prevPayment);
        Object.assign(application, prevApp);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
        p3.docSequence.restoreState(prevDocSeqState);
      }
      throw err;
    }
  }));

  app.post('/api/erp/payments/corrections/:correctionId/review', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canApprove =
      actor.role === 'ADMIN' &&
      (securityStore.isMasterAdminUser(actor) ||
        securityStore.hasPermission(actor, 'transactions', 'FINANCIAL'));
    if (!canApprove) {
      return fail(
        res,
        'Forbidden: Only Admin with transactions.FINANCIAL permission can approve or reject payment corrections.',
        403
      );
    }

    const correction = erp.paymentCorrections.find(
      (c) => c.correctionId === req.params.correctionId
    );
    if (!correction) {
      return fail(res, 'Payment correction record not found.', 404);
    }

    const decisionRaw = String(req.body?.decision || '').trim();
    if (!['Approved', 'Rejected'].includes(decisionRaw)) {
      return fail(res, 'Decision must be Approved or Rejected.', 422);
    }
    const decision = decisionRaw as 'Approved' | 'Rejected';
    const rejectionReason = sanitizeText(String(req.body?.reason || '')).trim().slice(0, 300);

    const payment = erp.payments.find(
      (p) => p.transactionId === correction.linkedTransactionId
    );
    const application = erp.applications.find(
      (a) => a.applicationNo === correction.applicationNo
    );
    if (!payment || !application) {
      return fail(res, 'Linked payment or application not found.', 404);
    }

    const prevCorrection = fastCloneSnapshotValue(correction);
    const prevPayment = fastCloneSnapshotValue(payment);
    const prevApp = fastCloneSnapshotValue(application);
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    const prevScratchCards = fastCloneSnapshotValue(erp.scratchCards);
    const prevRewardLedger = fastCloneSnapshotValue(erp.rewardLedger);

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `erp:payments:correction:review:${correction.correctionId}`,
        actorUserId: actor.userId,
        lockKey: `erp:payments:${application.applicationNo}`,
        run: async () => {
          if (correction.status !== 'Pending') {
            throw new HttpValidationError(
              `Payment correction ${correction.correctionId} has already been reviewed (${correction.status}).`,
              409
            );
          }

          const now = new Date().toISOString();
          if (decision === 'Approved') {
            if (payment.isVoided) {
              throw new HttpValidationError(
                `Payment receipt ${payment.receiptNo} was already voided before approval.`,
                422
              );
            }
            const remainingExcludingSelf = computeTransactionRemainingReversible({
              payment,
              refunds: erp.refunds,
              corrections: erp.paymentCorrections.filter(
                (c) => c.correctionId !== correction.correctionId
              ),
            });
            if (correction.correctionType === 'VOID') {
              if (remainingExcludingSelf < round2(payment.amount)) {
                throw new HttpValidationError(
                  `Cannot approve VOID on ${payment.receiptNo}: partial refunds/adjustments already applied.`,
                  422
                );
              }
            } else if (
              correction.correctionType === 'REFUND' ||
              correction.adjustmentDirection === 'DECREASE'
            ) {
              if (correction.amount > remainingExcludingSelf) {
                throw new HttpValidationError(
                  `Correction ₹${correction.amount} exceeds remaining reversible balance ₹${remainingExcludingSelf}.`,
                  422
                );
              }
            } else if (correction.adjustmentDirection === 'INCREASE') {
              const appState = computeApplicationPaymentState({
                application,
                payments: erp.payments,
                refunds: erp.refunds,
                corrections: erp.paymentCorrections.filter(
                  (c) => c.correctionId !== correction.correctionId
                ),
              });
              if (appState.isCancelledOrRejected || correction.amount > appState.balanceDue) {
                throw new HttpValidationError(
                  `Upward adjustment ₹${correction.amount} exceeds remaining balance ₹${appState.balanceDue}.`,
                  422
                );
              }
            }

            correction.status = 'Approved';
            correction.approvedBy = actor.userId;
            correction.approvedAt = now;
            correction.updatedAt = now;

            if (correction.correctionType === 'VOID') {
              payment.isVoided = true;
              payment.voidedAt = now;
              payment.voidedBy = actor.userId;
              payment.voidCorrectionId = correction.correctionId;
              payment.voidReason = correction.reason;
              payment.ledgerStatus = 'VOIDED';
            } else if (correction.correctionType === 'REFUND') {
              payment.ledgerStatus =
                computeTransactionRemainingReversible({
                  payment,
                  refunds: erp.refunds,
                  corrections: erp.paymentCorrections,
                }) <= 0
                  ? 'REFUNDED'
                  : 'ADJUSTED';
            } else {
              payment.ledgerStatus = 'ADJUSTED';
            }

            if (financeStore) {
              try {
                financeStore.syncErpPaymentCorrectionToGl(correction.correctionId, actor.userId);
              } catch (err) {
                throw new HttpValidationError(
                  err instanceof Error ? err.message : 'GL Period Lock blocked correction approval.',
                  422
                );
              }
            }

            if (correction.correctionType === 'VOID' || correction.correctionType === 'REFUND') {
              await reverseRewardsForInvoice(erp, {
                invoiceRef: application.applicationNo,
                reason: `Payment correction ${correction.correctionId} approved`,
                actorUserId: actor.userId,
              });
            }
          } else {
            correction.status = 'Rejected';
            correction.rejectedBy = actor.userId;
            correction.rejectedAt = now;
            correction.rejectionReason = rejectionReason || 'Rejected by Admin';
            correction.updatedAt = now;
          }

          let updatedPvcOrder: ReturnType<CscStore['recomputePvcOrderFinancials']> | null = null;
          if (decision === 'Approved' && correction.correctionType === 'VOID' && cscStore) {
            const linked = cscStore.pvcOrders.find(
              (o) =>
                (String(o.parentApplicationId || '') === String(application.id) ||
                  o.parentApplicationNo === application.applicationNo) &&
                o.payments.some((p) => p.receiptNumber === payment.receiptNo)
            );
            if (linked) {
              linked.payments = linked.payments.filter(
                (p) => p.receiptNumber !== payment.receiptNo
              );
              cscStore.recomputePvcOrderFinancials(linked);
              linked.updatedAt = now;
              updatedPvcOrder = linked;
            }
          }

          (payment as unknown as Record<string, unknown>).updatedAt = now;
          application.updatedAt = now;

          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'applications',
                docId: application.applicationNo,
                record: application as unknown as Record<string, unknown>,
              },
              {
                collection: 'payments',
                docId: payment.transactionId,
                record: payment as unknown as Record<string, unknown>,
              },
              {
                collection: 'masterSettings',
                docId: `paymentCorrection:${correction.correctionId}`,
                record: correction as unknown as Record<string, unknown>,
              },
              ...(updatedPvcOrder
                ? [
                    {
                      collection: 'pvcOrders' as const,
                      docId: updatedPvcOrder.orderId || String(updatedPvcOrder.id),
                      record: updatedPvcOrder as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
            ],
          });

          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: `REVIEW_PAYMENT_CORRECTION_${decision.toUpperCase()}`,
            applicationNo: application.applicationNo,
            newValue: `${correction.correctionId} · ${decision}`,
            reason: rejectionReason || correction.reason,
            ipAddress: getIp(req),
          });

          securityStore.addAuditLog({
            actorUserId: actor.userId,
            action: `REVIEW_PAYMENT_CORRECTION_${decision.toUpperCase()}`,
            targetType: 'payment_correction',
            targetId: correction.correctionId,
            details: `${decision} payment correction ${correction.correctionId} (${correction.correctionType} ₹${correction.amount} on ${payment.receiptNo}).`,
            ipAddress: getIp(req),
          });

          return {
            correction,
            payment,
            application: enrichApplication(application, true),
          };
        },
      });

      if (duplicate) {
        return ok(
          res,
          result,
          `Payment correction ${result.correction.correctionId} already reviewed (idempotent replay).`,
          200
        );
      }
      return ok(
        res,
        result,
        `Payment correction ${result.correction.correctionId} ${decision}.`
      );
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(correction, prevCorrection);
        Object.assign(payment, prevPayment);
        Object.assign(application, prevApp);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
        erp.scratchCards = prevScratchCards;
        erp.rewardLedger = prevRewardLedger;
      }
      throw err;
    }
  }));

  app.post('/api/erp/expenses', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'expenses', 'ADD');
    if (!actor) return;

    const {
      category,
      description,
      counterCode,
      amount,
      expenseDate,
      paymentMode,
      payrollRunId,
      clientTxnRef,
      externalRef,
      requireApproval,
      status: requestedStatus,
    } = req.body ?? {};
    const amt = round2(Number(amount));
    if (!category || !description || !Number.isFinite(amt) || amt <= 0) {
      return fail(res, 'Category, description, and positive amount are required.', 422);
    }
    const cleanExpExtRef = sanitizeText(String(clientTxnRef ?? externalRef ?? '')).trim().slice(0, 120);
    const cleanPayrollRunId = sanitizeText(String(payrollRunId ?? '')).trim().slice(0, 80);
    const resolvedPaymentMode: 'Cash' | 'Bank' = paymentMode === 'Bank' ? 'Bank' : 'Cash';

    const prevExpensesLen = erp.expenses.length;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    let createdVoucherNo = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:expenses:create',
        actorUserId: actor.userId,
        lockKey: 'erp:expenses:create',
        run: async () => {
          if (cleanExpExtRef) {
            const dupExp = erp.expenses.find(
              (e) =>
                String((e as unknown as { clientTxnRef?: string }).clientTxnRef || '').trim().toLowerCase() ===
                cleanExpExtRef.toLowerCase()
            );
            if (dupExp) {
              throw new HttpValidationError(
                `Duplicate expense reference (${cleanExpExtRef}) already recorded on ${dupExp.voucherNo}.`,
                409
              );
            }
          }
          let linkedRun: (NonNullable<typeof financeStore>['payrollRuns'])[number] | null = null;
          if (cleanPayrollRunId && financeStore) {
            linkedRun = financeStore.payrollRuns.find((r) => r.runId === cleanPayrollRunId) ?? null;
            if (!linkedRun) {
              throw new HttpValidationError(`Payroll run ${cleanPayrollRunId} not found.`, 404);
            }
            const existingLinked = erp.expenses.find(
              (e) =>
                e.payrollRunId === cleanPayrollRunId &&
                e.status !== 'Rejected' &&
                e.status !== 'Reversed'
            );
            if (existingLinked || linkedRun.expenseVoucherNo) {
              throw new HttpValidationError(
                `Payroll run ${cleanPayrollRunId} is already linked to Salary Expense ${existingLinked?.voucherNo || linkedRun.expenseVoucherNo}.`,
                409
              );
            }
          }
          const now = new Date().toISOString();
          let expId = erp.nextNumericId('expense');
          const expDateStr = sanitizeText(String(expenseDate || now.slice(0, 10))).slice(0, 10);
          let voucherNo = `EXP-${now.slice(0, 10).replace(/-/g, '')}-${String(expId).padStart(3, '0')}`;
          while (erp.expenses.some((e) => e.voucherNo === voucherNo)) {
            expId = erp.nextNumericId('expense');
            voucherNo = `EXP-${now.slice(0, 10).replace(/-/g, '')}-${String(expId).padStart(3, '0')}`;
          }
          const canApprove = securityStore.hasPermission(actor, 'expenses', 'APPROVE');
          const wantsPending = requireApproval === true || requestedStatus === 'Pending';
          const resolvedStatus: 'Approved' | 'Pending' =
            canApprove && !wantsPending ? 'Approved' : 'Pending';
          const exp = {
            id: expId,
            voucherNo,
            category: sanitizeText(String(category)),
            description: sanitizeText(String(description)),
            counterCode: sanitizeText(String(counterCode || 'COUNTER-2')),
            amount: amt,
            expenseDate: expDateStr,
            paymentMode: resolvedPaymentMode,
            ...(cleanPayrollRunId ? { payrollRunId: cleanPayrollRunId } : {}),
            recordedBy: actor.userId,
            ...(cleanExpExtRef ? { clientTxnRef: cleanExpExtRef } : {}),
            status: resolvedStatus,
            approvedBy: resolvedStatus === 'Approved' ? actor.userId : null,
            approvedAt: resolvedStatus === 'Approved' ? now : null,
            createdAt: now,
            updatedAt: now,
          };
          createdVoucherNo = exp.voucherNo;
          erp.expenses.unshift(exp);
          if (financeStore && exp.status === 'Approved') {
            try {
              financeStore.syncErpExpenseToGl(exp.voucherNo, actor.userId);
            } catch (err) {
              throw new HttpValidationError(
                err instanceof Error ? err.message : 'GL Period Lock blocked expense posting.',
                422
              );
            }
            if (linkedRun) {
              linkedRun.expenseVoucherNo = exp.voucherNo;
            }
          }
          const atomicEntries: Parameters<typeof commitRecordRevisionsAtomic>[0]['entries'] = [
            {
              collection: 'expenses',
              docId: exp.voucherNo,
              record: exp as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
              ...(cleanExpExtRef
                ? {
                    uniqueRefs: [
                      {
                        namespace: 'expense_ext_ref',
                        key: cleanExpExtRef,
                        message: `Duplicate expense reference (${cleanExpExtRef}) already committed in Cloud Firestore.`,
                      },
                    ],
                  }
                : {}),
            },
          ];
          if (linkedRun && exp.status === 'Approved') {
            atomicEntries.push({
              collection: 'payrollRuns',
              docId: linkedRun.runId,
              record: linkedRun as unknown as Record<string, unknown>,
              requireExpectedIfExisting: false,
            });
          }
          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: atomicEntries,
          });
          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'CREATE_EXPENSE',
            newValue: `${exp.voucherNo} · ₹${amt} (${exp.status})${cleanPayrollRunId ? ` · Payroll ${cleanPayrollRunId}` : ''}`,
            ipAddress: getIp(req),
          });
          securityStore.addSecurityLog({
            actorUserId: actor.userId,
            eventType: 'EXPENSE_CREATED',
            result: 'SUCCESS',
            ipAddress: getIp(req),
            deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
            summary: `Created Expense ${exp.voucherNo} (₹${amt}, ${exp.category}) with status ${exp.status}.`,
          });
          return exp;
        },
      });
      if (duplicate) {
        return ok(res, result, `Expense voucher ${result.voucherNo} already logged (idempotent replay).`, 200);
      }
      return ok(res, result, `Expense voucher ${result.voucherNo} logged (${result.status}).`, 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.expenses.length > prevExpensesLen && createdVoucherNo) {
          erp.expenses = erp.expenses.filter((e) => e.voucherNo !== createdVoucherNo);
        }
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      throw err;
    }
  }));

  app.post('/api/erp/expenses/:voucherNo/approve', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'expenses', 'APPROVE');
    if (!actor) return;
    const voucherNo = sanitizeText(String(req.params.voucherNo || '')).trim();
    const exp = erp.expenses.find((e) => e.voucherNo === voucherNo);
    if (!exp) return fail(res, 'Expense voucher not found.', 404);
    if (exp.status !== 'Pending') {
      return fail(res, `Only Pending expenses can be approved (current status: ${exp.status}).`, 409);
    }

    const prevExpSnap = fastCloneSnapshotValue(exp);
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    try {
      const now = new Date().toISOString();
      exp.status = 'Approved';
      exp.approvedBy = actor.userId;
      exp.approvedAt = now;
      exp.updatedAt = now;

      let linkedRun: (NonNullable<typeof financeStore>['payrollRuns'])[number] | null = null;
      if (financeStore) {
        try {
          financeStore.syncErpExpenseToGl(exp.voucherNo, actor.userId);
        } catch (err) {
          throw new HttpValidationError(
            err instanceof Error ? err.message : 'GL Period Lock blocked expense posting.',
            422
          );
        }
        if (exp.payrollRunId) {
          linkedRun = financeStore.payrollRuns.find((r) => r.runId === exp.payrollRunId) ?? null;
          if (linkedRun) {
            linkedRun.expenseVoucherNo = exp.voucherNo;
          }
        }
      }

      const approveEntries: Parameters<typeof commitRecordRevisionsAtomic>[0]['entries'] = [
        {
          collection: 'expenses',
          docId: exp.voucherNo,
          record: exp as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
      ];
      if (linkedRun) {
        approveEntries.push({
          collection: 'payrollRuns',
          docId: linkedRun.runId,
          record: linkedRun as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
      }
      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: approveEntries,
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'APPROVE_EXPENSE',
        previousValue: 'Pending',
        newValue: `${exp.voucherNo} Approved (₹${exp.amount})`,
        ipAddress: getIp(req),
      });
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'EXPENSE_APPROVED',
        result: 'SUCCESS',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Approved Expense ${exp.voucherNo} (₹${exp.amount}) and posted to General Ledger.`,
      });
      return ok(res, exp, `Expense voucher ${exp.voucherNo} approved and posted to GL.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(exp, prevExpSnap);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      throw err;
    }
  }));

  app.post('/api/erp/expenses/:voucherNo/reject', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'expenses', 'APPROVE') && !securityStore.hasPermission(actor, 'expenses', 'REJECT')) {
      return fail(res, 'Forbidden: Missing expenses.APPROVE or expenses.REJECT permission.', 403);
    }
    const voucherNo = sanitizeText(String(req.params.voucherNo || '')).trim();
    const exp = erp.expenses.find((e) => e.voucherNo === voucherNo);
    if (!exp) return fail(res, 'Expense voucher not found.', 404);
    if (exp.status !== 'Pending') {
      return fail(res, `Only Pending expenses can be rejected (current status: ${exp.status}).`, 409);
    }
    const reason = sanitizeText(String(req.body?.reason || '')).trim();
    if (reason.length < 3) {
      return fail(res, 'Mandatory rejection reason (at least 3 characters) is required.', 422);
    }

    const prevExpSnap = fastCloneSnapshotValue(exp);
    try {
      const now = new Date().toISOString();
      exp.status = 'Rejected';
      exp.rejectedBy = actor.userId;
      exp.rejectedAt = now;
      exp.rejectionReason = reason;
      exp.updatedAt = now;

      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: [
          {
            collection: 'expenses',
            docId: exp.voucherNo,
            record: exp as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          },
        ],
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'REJECT_EXPENSE',
        previousValue: 'Pending',
        newValue: `${exp.voucherNo} Rejected (₹${exp.amount})`,
        reason,
        ipAddress: getIp(req),
      });
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'EXPENSE_REJECTED',
        result: 'SUCCESS',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Rejected Expense ${exp.voucherNo} (₹${exp.amount}). Reason: ${reason}`,
      });
      return ok(res, exp, `Expense voucher ${exp.voucherNo} rejected.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(exp, prevExpSnap);
      }
      throw err;
    }
  }));

  app.put('/api/erp/expenses/:voucherNo', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const voucherNo = sanitizeText(String(req.params.voucherNo || '')).trim();
    const exp = erp.expenses.find((e) => e.voucherNo === voucherNo);
    if (!exp) return fail(res, 'Expense voucher not found.', 404);
    if (exp.status !== 'Pending') {
      return fail(res, `Cannot edit ${exp.status} expense voucher ${exp.voucherNo}. Approved expenses must be reversed instead.`, 409);
    }
    const isAdminOrManager = actor.role === 'ADMIN' || actor.role === 'MANAGER';
    const isCreator = exp.recordedBy === actor.userId;
    if (!isCreator && !isAdminOrManager) {
      return fail(res, 'Forbidden: Only the creator or Admin/Manager can edit a Pending expense.', 403);
    }

    const { category, description, counterCode, amount, expenseDate } = req.body ?? {};
    const prevExpSnap = fastCloneSnapshotValue(exp);
    try {
      const nextAmt = amount !== undefined ? round2(Number(amount)) : exp.amount;
      if (!Number.isFinite(nextAmt) || nextAmt <= 0) {
        return fail(res, 'Expense amount must be greater than zero.', 422);
      }
      const nextCat = category !== undefined ? sanitizeText(String(category)).trim() : exp.category;
      const nextDesc = description !== undefined ? sanitizeText(String(description)).trim() : exp.description;
      if (!nextCat || !nextDesc) {
        return fail(res, 'Category and description cannot be empty.', 422);
      }
      const now = new Date().toISOString();
      exp.category = nextCat;
      exp.description = nextDesc;
      if (counterCode !== undefined) exp.counterCode = sanitizeText(String(counterCode || 'COUNTER-2'));
      exp.amount = nextAmt;
      if (expenseDate !== undefined) exp.expenseDate = sanitizeText(String(expenseDate)).slice(0, 10);
      exp.editedBy = actor.userId;
      exp.editedAt = now;
      exp.updatedAt = now;

      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: [
          {
            collection: 'expenses',
            docId: exp.voucherNo,
            record: exp as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          },
        ],
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'EDIT_EXPENSE',
        previousValue: `${prevExpSnap.category} · ₹${prevExpSnap.amount}`,
        newValue: `${exp.voucherNo} · ${exp.category} · ₹${exp.amount}`,
        ipAddress: getIp(req),
      });
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'EXPENSE_EDITED',
        result: 'SUCCESS',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Edited Pending Expense ${exp.voucherNo} (₹${prevExpSnap.amount} -> ₹${exp.amount}).`,
      });
      return ok(res, exp, `Expense voucher ${exp.voucherNo} updated.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(exp, prevExpSnap);
      }
      throw err;
    }
  }));

  app.delete('/api/erp/expenses/:voucherNo', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const voucherNo = sanitizeText(String(req.params.voucherNo || '')).trim();
    const exp = erp.expenses.find((e) => e.voucherNo === voucherNo);
    if (!exp) return fail(res, 'Expense voucher not found.', 404);
    if (exp.status === 'Approved' || exp.status === 'Reversed') {
      return fail(res, `Approved/Reversed expense voucher ${exp.voucherNo} cannot be deleted. Use reverse with a mandatory reason instead.`, 409);
    }
    const isAdminOrManager = actor.role === 'ADMIN' || actor.role === 'MANAGER';
    const isCreator = exp.recordedBy === actor.userId;
    if (!isCreator && !isAdminOrManager) {
      return fail(res, 'Forbidden: Only the creator or Admin/Manager can delete a Pending expense.', 403);
    }
    const idx = erp.expenses.findIndex((e) => e.voucherNo === voucherNo);
    if (idx !== -1) {
      erp.expenses.splice(idx, 1);
    }
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'DELETE_PENDING_EXPENSE',
      previousValue: `${exp.voucherNo} · ₹${exp.amount} (${exp.status})`,
      ipAddress: getIp(req),
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'EXPENSE_DELETED',
      result: 'SUCCESS',
      ipAddress: getIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Deleted ${exp.status} Expense ${exp.voucherNo} (₹${exp.amount}).`,
    });
    return ok(res, { voucherNo, deleted: true }, `Expense voucher ${voucherNo} deleted.`);
  }));

  app.post('/api/erp/expenses/:voucherNo/reverse', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'expenses', 'APPROVE') &&
      actor.role !== 'ADMIN' &&
      actor.role !== 'MANAGER'
    ) {
      return fail(res, 'Forbidden: Missing permission to reverse an Approved expense.', 403);
    }
    const voucherNo = sanitizeText(String(req.params.voucherNo || '')).trim();
    const exp = erp.expenses.find((e) => e.voucherNo === voucherNo);
    if (!exp) return fail(res, 'Expense voucher not found.', 404);
    if (exp.status !== 'Approved') {
      return fail(res, `Only Approved expenses can be reversed (current status: ${exp.status}).`, 409);
    }
    const reason = sanitizeText(String(req.body?.reason || '')).trim();
    if (reason.length < 3) {
      return fail(res, 'Mandatory reversal reason (at least 3 characters) is required.', 422);
    }

    const prevExpSnap = fastCloneSnapshotValue(exp);
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    try {
      const now = new Date().toISOString();
      let reversalVoucherNo = '';
      if (financeStore) {
        try {
          const rev = financeStore.reverseErpExpenseGl(exp.voucherNo, reason, actor.userId);
          reversalVoucherNo = rev?.voucherNo || '';
        } catch (err) {
          throw new HttpValidationError(
            err instanceof Error ? err.message : 'GL Period Lock blocked expense reversal.',
            422
          );
        }
      }
      let linkedRunToUnlink: (NonNullable<typeof financeStore>['payrollRuns'])[number] | null = null;
      if (financeStore && exp.payrollRunId) {
        const lr = financeStore.payrollRuns.find((r) => r.runId === exp.payrollRunId);
        if (lr && lr.expenseVoucherNo === exp.voucherNo) {
          delete lr.expenseVoucherNo;
          linkedRunToUnlink = lr;
        }
      }
      exp.status = 'Reversed';
      exp.reversedBy = actor.userId;
      exp.reversedAt = now;
      exp.reversalReason = reason;
      if (reversalVoucherNo) exp.reversalVoucherNo = reversalVoucherNo;
      exp.updatedAt = now;

      const reverseEntries: Parameters<typeof commitRecordRevisionsAtomic>[0]['entries'] = [
        {
          collection: 'expenses',
          docId: exp.voucherNo,
          record: exp as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        },
      ];
      if (linkedRunToUnlink) {
        reverseEntries.push({
          collection: 'payrollRuns',
          docId: linkedRunToUnlink.runId,
          record: linkedRunToUnlink as unknown as Record<string, unknown>,
          requireExpectedIfExisting: false,
        });
      }
      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: reverseEntries,
      });

      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'REVERSE_EXPENSE',
        previousValue: `Approved (₹${exp.amount})`,
        newValue: `${exp.voucherNo} Reversed${reversalVoucherNo ? ` · GL ${reversalVoucherNo}` : ''}`,
        reason,
        ipAddress: getIp(req),
      });
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'EXPENSE_REVERSED',
        result: 'SUCCESS',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Reversed Approved Expense ${exp.voucherNo} (₹${exp.amount}). Reason: ${reason}`,
      });
      return ok(res, exp, `Expense voucher ${exp.voucherNo} reversed in GL.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(exp, prevExpSnap);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      throw err;
    }
  }));

  app.get('/api/erp/income', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'EMPLOYEE') {
      return fail(res, 'Forbidden.', 403);
    }
    const canSeeFinance =
      securityStore.hasPermission(actor, 'transactions', 'VIEW') ||
      securityStore.hasPermission(actor, 'receipts', 'VIEW');
    if (!canSeeFinance) return fail(res, 'Forbidden.', 403);
    return ok(res, erp.incomeVouchers);
  });

  app.post('/api/erp/income', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'receipts', 'ADD');
    if (!actor) return;

    const { category, description, counterCode, paymentMethod, amount, serviceCost, incomeDate, customerId, applicationNo } =
      req.body ?? {};
    const amt = round2(Number(amount));
    if (!category || !description || !Number.isFinite(amt) || amt <= 0) {
      return fail(res, 'Category, description, and positive amount are required.', 422);
    }
    const hasServiceCost =
      serviceCost !== undefined && serviceCost !== null && serviceCost !== '' && Number.isFinite(Number(serviceCost));
    const parsedServiceCost = hasServiceCost ? round2(Math.max(0, Number(serviceCost))) : undefined;

    const prevIncomeLen = erp.incomeVouchers.length;
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    let createdIncomeNo = '';

    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'erp:income:create',
        actorUserId: actor.userId,
        lockKey: 'erp:income:create',
        run: async () => {
          const now = new Date().toISOString();
          const incId = erp.nextNumericId('income');
          const incomeNo = `INC-${now.slice(0, 10).replace(/-/g, '')}-${String(incId).padStart(3, '0')}`;
          createdIncomeNo = incomeNo;
          const validMethods = ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'];
          const method = validMethods.includes(String(paymentMethod)) ? String(paymentMethod) : 'Cash';
          const record: {
            id: number;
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
            status: 'Approved';
            createdAt: string;
            updatedAt: string;
          } = {
            id: incId,
            incomeNo,
            category: sanitizeText(String(category)),
            description: sanitizeText(String(description)),
            ...(customerId ? { customerId: sanitizeText(String(customerId)) } : {}),
            ...(applicationNo ? { applicationNo: sanitizeText(String(applicationNo)) } : {}),
            counterCode: sanitizeText(String(counterCode || 'COUNTER-2')),
            paymentMethod: method,
            amount: amt,
            ...(parsedServiceCost !== undefined
              ? {
                  serviceCost: parsedServiceCost,
                  profitAmount: round2(amt - parsedServiceCost),
                }
              : {}),
            incomeDate: sanitizeText(String(incomeDate || now.slice(0, 10))).slice(0, 10),
            recordedBy: actor.userId,
            status: 'Approved' as const,
            createdAt: now,
            updatedAt: now,
          };
          erp.incomeVouchers.unshift(record);
          if (financeStore) {
            try {
              const glVoucher = financeStore.syncErpIncomeToGl(record.incomeNo, actor.userId);
              if (glVoucher) {
                record.glVoucherNo = glVoucher.voucherNo;
              }
            } catch (err) {
              throw new HttpValidationError(
                err instanceof Error ? err.message : 'GL Period Lock blocked direct income posting.',
                422
              );
            }
          }
          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'income',
                docId: incomeNo,
                record: record as unknown as Record<string, unknown>,
                requireExpectedIfExisting: false,
              },
            ],
          });
          erp.addActivity({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'RECORD_DIRECT_INCOME',
            newValue: `${incomeNo} · ₹${amt} (${method})${record.glVoucherNo ? ` · GL ${record.glVoucherNo}` : ''}`,
            ipAddress: getIp(req),
          });
          return record;
        },
      });
      if (duplicate) {
        return ok(res, result, `Direct income voucher ${result.incomeNo} already saved (idempotent replay).`, 200);
      }
      return ok(res, result, `Direct income voucher ${result.incomeNo} saved and posted to GL.`, 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (erp.incomeVouchers.length > prevIncomeLen && createdIncomeNo) {
          erp.incomeVouchers = erp.incomeVouchers.filter((v) => v.incomeNo !== createdIncomeNo);
        }
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      throw err;
    }
  }));

  // Customer Feedback & Testimonials (Upgraded: private by default, 1-10 stars, duplicate guard, Admin filters & analytics)
  app.get('/api/erp/feedback', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const minRatingRaw = req.query.minRating !== undefined ? Number(req.query.minRating) : undefined;
    const maxRatingRaw = req.query.maxRating !== undefined ? Number(req.query.maxRating) : undefined;
    const filtered = filterFeedbacksForActor(erp, actor, {
      dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : undefined,
      dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : undefined,
      serviceName: typeof req.query.serviceName === 'string' ? req.query.serviceName.trim() : undefined,
      minRating: Number.isFinite(minRatingRaw) ? minRatingRaw : undefined,
      maxRating: Number.isFinite(maxRatingRaw) ? maxRatingRaw : undefined,
      status: typeof req.query.status === 'string' ? req.query.status.trim() : undefined,
      q: typeof req.query.q === 'string' ? req.query.q.trim() : undefined,
    });
    return ok(res, filtered.feedbacks);
  });

  app.get('/api/erp/feedback/analytics', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const minRatingRaw = req.query.minRating !== undefined ? Number(req.query.minRating) : undefined;
    const maxRatingRaw = req.query.maxRating !== undefined ? Number(req.query.maxRating) : undefined;
    const filtered = filterFeedbacksForActor(erp, actor, {
      dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : undefined,
      dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : undefined,
      serviceName: typeof req.query.serviceName === 'string' ? req.query.serviceName.trim() : undefined,
      minRating: Number.isFinite(minRatingRaw) ? minRatingRaw : undefined,
      maxRating: Number.isFinite(maxRatingRaw) ? maxRatingRaw : undefined,
      status: typeof req.query.status === 'string' ? req.query.status.trim() : undefined,
      q: typeof req.query.q === 'string' ? req.query.q.trim() : undefined,
    });
    return ok(res, filtered);
  });

  app.post('/api/erp/feedback', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const b = req.body ?? {};
    const linkedCustomer =
      actor.role === 'CUSTOMER'
        ? resolveLinkedErpCustomerForActor(erp, actor)
        : b.customerId
          ? erp.customers.find((c) => c.customerId === String(b.customerId).trim() && !c.deletedAt)
          : erp.customers.find(
              (c) => !c.deletedAt && normalizePhone(c.mobile) === normalizePhone(String(b.mobile || ''))
            );

    const customerName = sanitizeText(
      String(b.customerName || linkedCustomer?.fullName || (actor.role === 'CUSTOMER' ? actor.fullName : ''))
    );
    const mobileRes = validateCustomerMobileValue(
      b.mobile || linkedCustomer?.mobile || (actor.role === 'CUSTOMER' ? actor.mobile : '')
    );
    const comments = sanitizeText(String(b.comments || ''));
    if (customerName.length < 2 || !mobileRes.valid) {
      return fail(res, 'Customer name and valid 10-digit mobile are required.', 422);
    }

    const ratingRaw = Number(b.rating ?? 0);
    if (!Number.isFinite(ratingRaw) || ratingRaw < 1 || ratingRaw > 10) {
      return fail(res, 'Rating must be between 1 and 10 stars.', 422);
    }
    const ratingNum = Math.min(10, Math.max(1, Math.round(ratingRaw)));

    const applicationNo = b.applicationNo ? sanitizeText(String(b.applicationNo)).trim() : undefined;
    const invoiceNo = b.invoiceNo ? sanitizeText(String(b.invoiceNo)).trim() : undefined;
    const cscOrderId = b.cscOrderId ? sanitizeText(String(b.cscOrderId)).trim() : undefined;

    if (actor.role === 'CUSTOMER' && applicationNo) {
      const appObj = erp.applications.find((a) => a.applicationNo === applicationNo);
      if (appObj && linkedCustomer && appObj.customerId !== linkedCustomer.customerId) {
        return fail(res, 'Forbidden: customers can only submit feedback for their own invoices.', 403);
      }
    }

    // Prevent duplicate feedback for the same invoice/application unless Admin explicitly permits an update
    const invoiceKey = invoiceNo || applicationNo || cscOrderId;
    const now = new Date().toISOString();
    if (invoiceKey) {
      const existing = erp.feedbacks.find(
        (f) =>
          (invoiceNo && f.invoiceNo === invoiceNo) ||
          (applicationNo && f.applicationNo === applicationNo) ||
          (cscOrderId && f.cscOrderId === cscOrderId)
      );
      if (existing) {
        if (
          existing.allowAdminEdit ||
          securityStore.isMasterAdminUser(actor) ||
          securityStore.hasPermission(actor, 'customers', 'MANAGE')
        ) {
          existing.rating = ratingNum;
          existing.comments = comments;
          existing.serviceName = sanitizeText(String(b.serviceName || existing.serviceName || 'General Service'));
          if (b.serviceId) existing.serviceId = sanitizeText(String(b.serviceId));
          if (b.serviceCompletionDate) {
            existing.serviceCompletionDate = sanitizeText(String(b.serviceCompletionDate)).slice(0, 24);
          }
          existing.allowAdminEdit = false;
          existing.updatedAt = now;
          return ok(res, existing, `Feedback ${existing.feedbackNo} updated.`);
        }
        return fail(
          res,
          `Feedback (${existing.feedbackNo}) has already been submitted for invoice/reference ${invoiceKey}. Ask Admin to permit an update if changes are needed.`,
          409
        );
      }
    }

    const appRef = applicationNo
      ? erp.applications.find((a) => a.applicationNo === applicationNo)
      : undefined;
    const serviceCompletionDate = b.serviceCompletionDate
      ? sanitizeText(String(b.serviceCompletionDate)).slice(0, 24)
      : appRef?.actualCompletionDate || appRef?.updatedAt || now.slice(0, 10);

    const waDigits = String(b.whatsapp || '').replace(/\D/g, '').slice(-10);
    const fbId = erp.nextNumericId('feedback');
    const feedbackNo = `FB-${now.slice(0, 4)}-${String(fbId).padStart(5, '0')}`;
    const record = {
      id: feedbackNo,
      feedbackNo,
      customerId: linkedCustomer?.customerId || (b.customerId ? sanitizeText(String(b.customerId)) : undefined),
      customerName,
      mobile: mobileRes.normalized,
      whatsapp: waDigits.length === 10 ? waDigits : mobileRes.normalized,
      serviceId: b.serviceId ? sanitizeText(String(b.serviceId)) : appRef?.serviceId,
      serviceName: sanitizeText(String(b.serviceName || appRef?.serviceSnapshot.name || 'General Service')),
      applicationNo,
      cscOrderId,
      invoiceNo,
      serviceCompletionDate,
      rating: ratingNum,
      comments,
      testimonialConsent: Boolean(b.testimonialConsent === true),
      isPrivate: b.testimonialConsent === true ? false : true,
      allowAdminEdit: false,
      status: 'Submitted' as const,
      reviewed: false,
      internalRemarks: b.internalRemarks ? sanitizeText(String(b.internalRemarks)) : undefined,
      submittedBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    erp.feedbacks.unshift(record);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'SUBMIT_CUSTOMER_FEEDBACK',
      newValue: `${feedbackNo} · ${ratingNum}/10 (${customerName})`,
      ipAddress: getIp(req),
    });
    return ok(res, record, `Feedback ${feedbackNo} saved.`, 201);
  });

  app.patch('/api/erp/feedback/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const target = erp.feedbacks.find(
      (f) => f.id === req.params.id || f.feedbackNo === req.params.id
    );
    if (!target) return fail(res, 'Feedback record not found.', 404);

    const canModerateFeedback =
      actor.role !== 'CUSTOMER' &&
      (securityStore.hasPermission(actor, 'applications', 'APPROVE') ||
        securityStore.hasPermission(actor, 'customers', 'EDIT'));
    if (actor.role === 'CUSTOMER') {
      const linked = resolveLinkedErpCustomerForActor(erp, actor);
      const isOwner =
        target.submittedBy === actor.userId ||
        (linked && target.customerId === linked.customerId) ||
        normalizePhone(target.mobile) === normalizePhone(actor.mobile);
      if (!isOwner) return fail(res, 'Forbidden: cannot modify another customer feedback.', 403);
      if (!target.allowAdminEdit) {
        return fail(res, 'Feedback updates require Admin permission once submitted.', 403);
      }
    } else if (!canModerateFeedback) {
      return fail(res, 'Forbidden: Missing permission to modify feedback records.', 403);
    }

    const b = req.body ?? {};
    if (b.rating !== undefined) {
      const r = Math.min(10, Math.max(1, Math.round(Number(b.rating))));
      target.rating = r;
    }
    if (b.comments !== undefined) {
      target.comments = sanitizeText(String(b.comments || ''));
    }
    if (canModerateFeedback) {
      if (typeof b.allowAdminEdit === 'boolean') target.allowAdminEdit = b.allowAdminEdit;
      if (typeof b.internalRemarks === 'string') {
        target.internalRemarks = sanitizeText(b.internalRemarks);
      }
      if (typeof b.reviewed === 'boolean') {
        target.reviewed = b.reviewed;
        target.reviewedBy = actor.userId;
        target.status = b.reviewed ? 'Reviewed' : 'Submitted';
      }
      if (['Submitted', 'Reviewed', 'Archived'].includes(String(b.status))) {
        target.status = b.status as 'Submitted' | 'Reviewed' | 'Archived';
        if (b.status === 'Reviewed') {
          target.reviewed = true;
          target.reviewedBy = actor.userId;
        }
      }
    } else {
      target.allowAdminEdit = false;
    }
    target.updatedAt = new Date().toISOString();
    return ok(res, target, `Feedback ${target.feedbackNo} updated.`);
  });

  app.patch('/api/erp/feedback/:id/reviewed', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!securityStore.hasPermission(actor, 'applications', 'APPROVE') &&
        !securityStore.hasPermission(actor, 'customers', 'EDIT'))
    ) {
      return fail(res, 'Forbidden: Missing permission to update feedback review status.', 403);
    }
    const target = erp.feedbacks.find(
      (f) => f.id === req.params.id || f.feedbackNo === req.params.id
    );
    if (!target) return fail(res, 'Feedback record not found.', 404);
    const nextReviewed =
      typeof req.body?.reviewed === 'boolean' ? req.body.reviewed : !target.reviewed;
    target.reviewed = nextReviewed;
    target.status = nextReviewed ? 'Reviewed' : 'Submitted';
    target.reviewedBy = actor.userId;
    if (typeof req.body?.allowAdminEdit === 'boolean') {
      target.allowAdminEdit = req.body.allowAdminEdit;
    }
    if (typeof req.body?.internalRemarks === 'string') {
      target.internalRemarks = sanitizeText(req.body.internalRemarks);
    }
    target.updatedAt = new Date().toISOString();
    return ok(res, target, `Feedback ${target.feedbackNo} marked ${nextReviewed ? 'Reviewed' : 'Pending Review'}.`);
  });

  // ==========================================================================
  // 6. NOTIFICATIONS, ACTIVITY AUDIT, 18+ MIS REPORTS & EXPORT AUDIT LOG
  // ==========================================================================
  app.get('/api/erp/notifications', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const hasView = securityStore.hasPermission(actor, 'notifications', 'VIEW');
    if (!hasView && actor.role !== 'CUSTOMER' && actor.role !== 'EMPLOYEE') {
      return fail(res, 'Forbidden: Missing notifications.VIEW permission.', 403);
    }
    if (actor.role === 'CUSTOMER' || actor.role === 'EMPLOYEE') {
      const ownedCustomerIds = new Set(
        erp.customers
          .filter(
            (c) =>
              (actor.mobile && c.mobile === actor.mobile) ||
              (actor.email && c.email && c.email.toLowerCase() === actor.email.toLowerCase()) ||
              c.customerId === actor.userId
          )
          .map((c) => c.customerId)
      );
      return ok(
        res,
        erp.notifications.filter((n) => ownedCustomerIds.has(n.customerId))
      );
    }
    return ok(res, erp.notifications);
  });

  app.post('/api/erp/notifications/send', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'notifications', 'ADD');
    if (!actor) return;

    const { customerId, applicationNo, channel, eventKey, consentCategory, messagePreview } = req.body ?? {};
    const customer = erp.customers.find((c) => c.customerId === customerId);
    if (!customer) return fail(res, 'Customer not found.', 404);
    if (!messagePreview) return fail(res, 'Message preview is required.', 422);

    const dispatch = erp.dispatchNotification({
      customer,
      applicationNo,
      channel: ['DASHBOARD', 'SMS', 'EMAIL_SMTP', 'WHATSAPP'].includes(String(channel))
        ? channel
        : 'DASHBOARD',
      eventKey: sanitizeText(String(eventKey || 'MANUAL_ALERT')),
      consentCategory: (consentCategory || 'SERVICE_NOTIFICATION_CONSENT') as ConsentCategoryKey,
      messagePreview: String(messagePreview),
      actorUserId: actor.userId,
    });

    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'notifications',
        docId: dispatch.notificationId || `NOTIF-${dispatch.id}`,
        label: 'notifications/send',
        rawBody: req.body,
        writeFn: () =>
          syncNotificationToFirebase({
            ...dispatch,
            createdByUid: actor.firebaseUid || actor.userId,
            isRead: false,
            readAt: null,
          }),
      });
    } catch (err) {
      logSafeFirestoreSyncError('notifications/send', err);
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, 'Notification could not be persisted to Firestore.', status);
    }

    return ok(res, dispatch, `Notification logged with status: ${dispatch.status}`, 201);
  }));

  app.patch('/api/erp/notifications/:id/read', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'notifications', 'VIEW');
    if (!actor) return;
    const rawId = sanitizeText(String(req.params.id || '')).trim();
    const numericId = Number(rawId.replace(/^NOTIF-/i, ''));
    const target = erp.notifications.find(
      (n) => String(n.id) === rawId || `NOTIF-${n.id}` === rawId || (Number.isFinite(numericId) && n.id === numericId)
    );
    const readAt = new Date().toISOString();
    if (target) {
      (target as typeof target & { isRead?: boolean; readAt?: string | null }).isRead = true;
      (target as typeof target & { isRead?: boolean; readAt?: string | null }).readAt = readAt;
    }
    const docId = target ? `NOTIF-${target.id}` : rawId;
    try {
      await assertRequiredAdminFirestoreWrite('notifications/mark-read', () =>
        markNotificationReadInFirebase(docId, readAt)
      );
    } catch (err) {
      logSafeFirestoreSyncError('notifications/mark-read', err);
      return fail(res, 'Failed to update notification read status in Firestore.', 503);
    }
    return ok(res, { id: docId, isRead: true, readAt }, 'Notification marked as read.');
  }));

  app.post('/api/erp/notifications/mark-all-read', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'notifications', 'VIEW');
    if (!actor) return;
    const readAt = new Date().toISOString();
    const ids: string[] = [];
    for (const n of erp.notifications) {
      (n as typeof n & { isRead?: boolean; readAt?: string | null }).isRead = true;
      (n as typeof n & { isRead?: boolean; readAt?: string | null }).readAt = readAt;
      ids.push(`NOTIF-${n.id}`);
    }
    try {
      await assertRequiredAdminFirestoreWrite('notifications/mark-all-read', () =>
        markAllNotificationsReadInFirebase(ids, readAt)
      );
    } catch (err) {
      logSafeFirestoreSyncError('notifications/mark-all-read', err);
      return fail(res, 'Failed to mark notifications as read in Firestore.', 503);
    }
    return ok(res, { updatedCount: ids.length, readAt }, 'All notifications marked as read.');
  }));

  app.get('/api/erp/reports/summary', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'reports', 'VIEW');
    if (!actor) return;

    const apps = erp.applications.filter((a) => !a.archivedAt);
    const docsByApp = groupArrayByAppNo(erp.documents, (d) => !d.deletedAt);
    const paymentsByApp = groupArrayByAppNo(erp.payments);
    const refundsByApp = groupArrayByAppNo(erp.refunds);
    const correctionsByApp = groupArrayByAppNo(erp.paymentCorrections);

    const staffMap = new Map<string, { staffId: string; total: number; completed: number; pending: number; overdue: number }>();
    const svcMap = new Map<string, { serviceId: string; serviceName: string; count: number; revenue: number; profit: number }>();
    const statusMap: Record<string, number> = {};
    const pendingDocRawApps: ErpApplication[] = [];
    const overdueRawApps: ErpApplication[] = [];

    for (const appItem of apps) {
      statusMap[appItem.status] = (statusMap[appItem.status] || 0) + 1;
      const sla = erp.computeSlaStatus(appItem);
      const chk = erp.computeDocumentChecklist(appItem, docsByApp.get(appItem.applicationNo) ?? []);

      if (chk.missingCount > 0 || chk.pendingVerification > 0) {
        pendingDocRawApps.push(appItem);
      }
      if (sla.label === 'Overdue') {
        overdueRawApps.push(appItem);
      }

      const sKey = appItem.assignedStaffId || 'Unassigned';
      const sEntry = staffMap.get(sKey) ?? { staffId: sKey, total: 0, completed: 0, pending: 0, overdue: 0 };
      sEntry.total += 1;
      if (appItem.status === 'Completed') sEntry.completed += 1;
      else if (!['Cancelled', 'Rejected'].includes(appItem.status)) sEntry.pending += 1;
      if (sla.label === 'Overdue') sEntry.overdue += 1;
      staffMap.set(sKey, sEntry);

      const vEntry = svcMap.get(appItem.serviceId) ?? {
        serviceId: appItem.serviceId,
        serviceName: appItem.serviceSnapshot.name,
        count: 0,
        revenue: 0,
        profit: 0,
      };
      vEntry.count += 1;
      if (appItem.status !== 'Cancelled' && appItem.status !== 'Rejected') {
        const payState = computeApplicationPaymentState({
          application: appItem,
          payments: paymentsByApp.get(appItem.applicationNo) ?? [],
          refunds: refundsByApp.get(appItem.applicationNo) ?? [],
          corrections: correctionsByApp.get(appItem.applicationNo) ?? [],
        });
        vEntry.revenue = round2(vEntry.revenue + payState.netCollected);
        vEntry.profit = round2(vEntry.profit + payState.profitAmount);
      }
      svcMap.set(appItem.serviceId, vEntry);
    }

    const needEnrichMap = new Map<string, ReturnType<typeof enrichApplicationWithLookups>>();
    if (pendingDocRawApps.length > 0 || overdueRawApps.length > 0) {
      const lookups = buildAppEnrichmentLookups(false);
      for (const a of pendingDocRawApps) {
        if (!needEnrichMap.has(a.applicationNo)) {
          needEnrichMap.set(a.applicationNo, enrichApplicationWithLookups(a, false, lookups));
        }
      }
      for (const a of overdueRawApps) {
        if (!needEnrichMap.has(a.applicationNo)) {
          needEnrichMap.set(a.applicationNo, enrichApplicationWithLookups(a, false, lookups));
        }
      }
    }

    return ok(res, {
      totalApplications: apps.length,
      statusSummary: statusMap,
      staffWorkload: Array.from(staffMap.values()),
      serviceSummary: Array.from(svcMap.values()),
      pendingDocumentsApps: pendingDocRawApps.map((a) => needEnrichMap.get(a.applicationNo)!),
      overdueSlaApps: overdueRawApps.map((a) => needEnrichMap.get(a.applicationNo)!),
      followUps: erp.followUps,
      deliveries: erp.deliveries,
      cancellations: erp.cancellationRequests,
      refunds: erp.refunds,
      exportLogs: erp.exportLogs.slice(0, 40),
      activities: erp.activities.slice(0, 60),
    });
  });

  app.post('/api/erp/reports/export-log', requireAuth, (req: AuthedRequest, res) => {
    const actor = checkPerm(req, res, 'reports', 'EXPORT');
    if (!actor) return;

    const { reportName, format, rowCount } = req.body ?? {};
    const entry = {
      id: erp.nextNumericId('exportLog'),
      reportName: sanitizeText(String(reportName || 'MIS Report')),
      format: (['PDF', 'Excel', 'CSV'].includes(String(format)) ? format : 'CSV') as 'PDF' | 'Excel' | 'CSV',
      rowCount: Number(rowCount || 0),
      exportedBy: actor.userId,
      exportedRole: actor.role,
      exportedAt: new Date().toISOString(),
    };
    erp.exportLogs.unshift(entry);
    erp.addActivity({
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'EXPORT_MIS_REPORT',
      newValue: `${entry.reportName} (${entry.format}, ${entry.rowCount} rows)`,
      ipAddress: getIp(req),
    });
    return ok(res, entry, 'Export audit entry recorded.', 201);
  });

  // ==========================================================================
  // Authenticated Private Firebase Admin Storage APIs
  // Architecture: Browser -> ERP Session -> Backend API -> Admin SDK -> GCS
  // ==========================================================================
  const authorizeStoragePathForActor = (
    actor: ServerUser,
    storagePath: string,
    action: 'UPLOAD' | 'DOWNLOAD' | 'DELETE'
  ): { ok: true; rootFolder: string; ownerSeg: string } | { ok: false; status: number; message: string } => {
    if (!isSafeRelativeStoragePath(storagePath, ALLOWED_STORAGE_ROOTS)) {
      return {
        ok: false,
        status: 403,
        message: 'Invalid storage path: traversal or disallowed root folder detected.',
      };
    }
    const segments = storagePath.split('/');
    const rootFolder = segments[0] || '';
    const ownerSeg = segments[1] || '';

    if (actor.role === 'CUSTOMER') {
      if (action === 'DELETE') {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: customers cannot delete stored objects directly.',
        };
      }
      if (!new Set(['customers', 'documents', 'csc-documents', 'cscDocuments']).has(rootFolder)) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: customers cannot access this storage folder.',
        };
      }
      const ownCust = resolveCustomerRecordForActor(actor);
      if (!ownCust || !ownerSeg || ownerSeg !== ownCust.customerId) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: cross-customer storage access is strictly denied.',
        };
      }
      return { ok: true, rootFolder, ownerSeg };
    }

    if (rootFolder === 'financeAttachments') {
      const allowed =
        action === 'DOWNLOAD'
          ? securityStore.isMasterAdminUser(actor) ||
            actor.role === 'AUDITOR' ||
            securityStore.hasPermission(actor, 'finance_engine', 'VIEW') ||
            securityStore.hasPermission(actor, 'finance_engine', 'ADD') ||
            securityStore.hasPermission(actor, 'transactions', 'FINANCIAL')
          : securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'finance_engine', 'ADD') ||
            securityStore.hasPermission(actor, 'transactions', 'FINANCIAL');
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: financeAttachments requires Finance permission.',
        };
      }
      return { ok: true, rootFolder, ownerSeg };
    }

    if (rootFolder === 'companyAssets') {
      const allowed =
        action === 'DOWNLOAD'
          ? securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'settings', 'VIEW') ||
            actor.role === 'MANAGER' ||
            actor.role === 'STAFF'
          : securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'settings', 'EDIT');
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: companyAssets requires Master Admin or settings permission.',
        };
      }
      return { ok: true, rootFolder, ownerSeg };
    }

    if (rootFolder === 'employees') {
      const allowed =
        action === 'DOWNLOAD'
          ? securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'employees', 'VIEW') ||
            securityStore.hasPermission(actor, 'users', 'VIEW')
          : securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'employees', 'ADD') ||
            securityStore.hasPermission(actor, 'employees', 'EDIT') ||
            securityStore.hasPermission(actor, 'users', 'EDIT');
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: employees storage requires employees/HR permission.',
        };
      }
      return { ok: true, rootFolder, ownerSeg };
    }

    if (rootFolder === 'customers') {
      const allowed =
        action === 'DOWNLOAD'
          ? securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'customers', 'VIEW') ||
            securityStore.hasPermission(actor, 'documents', 'VIEW')
          : action === 'DELETE'
          ? securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'customers', 'EDIT') ||
            securityStore.hasPermission(actor, 'documents', 'DELETE')
          : securityStore.isMasterAdminUser(actor) ||
            securityStore.hasPermission(actor, 'customers', 'ADD') ||
            securityStore.hasPermission(actor, 'customers', 'EDIT') ||
            securityStore.hasPermission(actor, 'documents', 'ADD');
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: missing customer storage permission.',
        };
      }
      return { ok: true, rootFolder, ownerSeg };
    }

    if (rootFolder === 'applications') {
      const candidateAppNo =
        segments[2] && ownerSeg && /^MCC-/i.test(ownerSeg) ? segments[2] : ownerSeg;
      const linkedApp = candidateAppNo
        ? erp.applications.find(
            (a) =>
              a.applicationNo === candidateAppNo &&
              !a.archivedAt &&
              !(a as { deletedAt?: string | null }).deletedAt &&
              !erp.deletedApplicationNos.has(a.applicationNo)
          )
        : undefined;
      if (action === 'UPLOAD' && !linkedApp) {
        return {
          ok: false,
          status: 404,
          message: 'Application not found for storage upload.',
        };
      }
      if (linkedApp && segments[2] && ownerSeg && /^MCC-/i.test(ownerSeg) && linkedApp.customerId !== ownerSeg) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: application storage customer folder mismatch.',
        };
      }
      if (linkedApp && !canAccessApplication(actor, linkedApp)) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden: unauthorized application storage access.',
        };
      }
    }

    const allowedDocRole =
      action === 'DOWNLOAD'
        ? securityStore.isMasterAdminUser(actor) ||
          securityStore.hasPermission(actor, 'documents', 'VIEW') ||
          securityStore.hasPermission(actor, 'applications', 'VIEW') ||
          securityStore.hasPermission(actor, 'customers', 'VIEW')
        : action === 'DELETE'
        ? securityStore.isMasterAdminUser(actor) ||
          securityStore.hasPermission(actor, 'documents', 'DELETE') ||
          securityStore.hasPermission(actor, 'documents', 'EDIT')
        : securityStore.isMasterAdminUser(actor) ||
          securityStore.hasPermission(actor, 'documents', 'ADD') ||
          securityStore.hasPermission(actor, 'customers', 'ADD') ||
          securityStore.hasPermission(actor, 'customers', 'EDIT') ||
          securityStore.hasPermission(actor, 'applications', 'ADD') ||
          securityStore.hasPermission(actor, 'applications', 'EDIT');
    if (!allowedDocRole) {
      return {
        ok: false,
        status: 403,
        message: 'Forbidden: missing document permission for this storage folder.',
      };
    }
    return { ok: true, rootFolder, ownerSeg };
  };

  app.post('/api/erp/storage/upload', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const rawFolderStr = String(req.body?.folder || '').trim();
    // SL-15/SL-19: Explicitly reject path traversal, backslashes, null bytes & encoded traversal
    if (
      !rawFolderStr ||
      rawFolderStr.includes('\0') ||
      rawFolderStr.includes('\\') ||
      /%2e|%2f|%5c/i.test(rawFolderStr) ||
      rawFolderStr
        .split('/')
        .map((s) => s.trim())
        .some((s) => s === '.' || s === '..' || s.includes('..'))
    ) {
      return fail(res, 'Invalid storage folder: path traversal or unsafe characters are prohibited.', 403);
    }
    const rawFolder = rawFolderStr
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    const rootFolder = rawFolder[0] || '';
    if (!rootFolder || !ALLOWED_STORAGE_ROOTS.has(rootFolder)) {
      return fail(res, 'Invalid or unpermitted storage folder.', 403);
    }

    const rawFileNameInput = String(req.body?.fileName || `file_${Date.now()}.png`).trim();
    if (rawFileNameInput.includes('..') || rawFileNameInput.includes('/') || rawFileNameInput.includes('\\') || rawFileNameInput.includes('\0')) {
      return fail(res, 'Invalid fileName: path separators and traversal sequences are prohibited.', 422);
    }
    const reqExt = rawFileNameInput.includes('.') ? rawFileNameInput.split('.').pop()!.toLowerCase() : '';
    if (reqExt && BLOCKED_EXECUTABLE_EXTS.has(reqExt)) {
      return fail(res, `Forbidden file extension (.${reqExt}).`, 422);
    }

    const folder = rawFolder.join('/');
    const safeFileName = sanitizeText(rawFileNameInput)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 80);
    const storagePath = `${folder}/${safeFileName || 'upload.bin'}`;

    const authz = authorizeStoragePathForActor(actor, storagePath, 'UPLOAD');
    if (!authz.ok) {
      return fail(res, authz.message, authz.status);
    }

    const imageOnly = Boolean(req.body?.imageOnly) || rootFolder === 'customers';
    const rawContentType = String(req.body?.contentType || req.body?.mimeType || '').trim().toLowerCase();
    const normalizedDeclaredMime = rawContentType === 'image/jpg' ? 'image/jpeg' : rawContentType;
    if (imageOnly) {
      if (normalizedDeclaredMime && !ALLOWED_CUSTOMER_PHOTO_MIMES.has(normalizedDeclaredMime)) {
        return fail(res, 'Invalid image MIME type. Only JPG, JPEG, PNG, and WEBP are allowed.', 422);
      }
      if (reqExt && !ALLOWED_CUSTOMER_PHOTO_EXTS.has(reqExt)) {
        return fail(res, 'Invalid image file extension. Only JPG, JPEG, PNG, and WEBP are allowed.', 422);
      }
    } else if (
      normalizedDeclaredMime &&
      !ALLOWED_MIME_TYPES.has(normalizedDeclaredMime) &&
      !new Set(['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']).has(
        normalizedDeclaredMime
      )
    ) {
      return fail(res, `Unsupported document MIME type (${normalizedDeclaredMime}).`, 422);
    }

    const rawBase64Input = String(req.body?.base64 ?? req.body?.contentBase64 ?? '')
      .replace(/^data:[^;]+;base64,/, '')
      .trim();
    const maxBytes = imageOnly ? MAX_CUSTOMER_PHOTO_BYTES : MAX_UPLOAD_BYTES;
    const buffer = rawBase64Input ? Buffer.from(rawBase64Input, 'base64') : Buffer.alloc(0);
    if (buffer.length > maxBytes) {
      return fail(
        res,
        imageOnly
          ? 'Photograph exceeds maximum 5 MB upload limit.'
          : 'Document exceeds maximum 10 MB upload limit.',
        422
      );
    }

    if (!isFirebaseStorageInitialized()) {
      return res.status(503).json({
        success: false,
        message:
          'Firebase Storage is not enabled (STORAGE_NOT_ENABLED). Configure Firebase Admin credentials and bucket before uploading files.',
        data: {
          code: 'STORAGE_NOT_ENABLED',
          storagePathRequested: storagePath,
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    if (buffer.length <= 0) {
      return fail(res, 'File payload (base64) is required for storage upload.', 422);
    }

    const detectedMime = imageOnly
      ? detectImageMimeFromBytes(buffer)
      : detectDocumentOrImageMimeFromBytes(buffer);
    if (imageOnly) {
      if (!detectedMime || !ALLOWED_CUSTOMER_PHOTO_MIMES.has(detectedMime)) {
        return fail(res, 'Uploaded image content signature failed validation (JPG, PNG, WEBP only).', 422);
      }
      if (normalizedDeclaredMime && detectedMime !== normalizedDeclaredMime) {
        return fail(res, 'Declared image MIME type does not match actual image file signature.', 422);
      }
    } else if (
      normalizedDeclaredMime &&
      ALLOWED_MIME_TYPES.has(normalizedDeclaredMime) &&
      detectedMime &&
      detectedMime !== normalizedDeclaredMime
    ) {
      return fail(res, 'Declared file MIME type does not match file signature.', 422);
    }

    const effectiveMime = detectedMime || normalizedDeclaredMime || 'application/octet-stream';
    const uploaded = await uploadBufferToFirebaseStorage({
      storagePath,
      buffer,
      contentType: effectiveMime,
      originalName: safeFileName || 'upload.bin',
      uploadedByUserId: actor.userId,
      customMetadata: {
        ownerFolder: authz.rootFolder,
        ownerSegment: authz.ownerSeg,
      },
    });

    return ok(
      res,
      {
        storagePath: uploaded.storagePath,
        downloadUrl: uploaded.privateFileUrl,
        photoStoragePath: uploaded.storagePath,
        photoDownloadURL: uploaded.privateFileUrl,
        fileSizeBytes: uploaded.fileSizeBytes,
        mimeType: uploaded.contentType,
        bucketName: uploaded.bucketName,
      },
      'File uploaded privately via Firebase Admin SDK.',
      201
    );
  }));

  app.get('/api/erp/storage/files/*', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const rawOrigPath = String(req.originalUrl || req.url || '').split('?')[0];
    const prefix = '/api/erp/storage/files/';
    const rawSuffix = rawOrigPath.startsWith(prefix)
      ? rawOrigPath.slice(prefix.length)
      : String((req.params as Record<string, string>)[0] || '');
    if (!rawSuffix || /%2e|%5c|\\/i.test(rawSuffix) || rawSuffix.includes('\0') || rawSuffix.includes('..')) {
      return fail(res, 'Invalid storage file path: traversal sequences are prohibited.', 403);
    }
    let decodedPath = '';
    try {
      decodedPath = decodeURIComponent(rawSuffix).replace(/^\/+/, '').trim();
    } catch {
      return fail(res, 'Malformed storage file path.', 400);
    }

    const authz = authorizeStoragePathForActor(actor, decodedPath, 'DOWNLOAD');
    if (!authz.ok) {
      return fail(res, authz.message, authz.status);
    }

    if (!isFirebaseStorageInitialized()) {
      return res.status(503).json({
        success: false,
        message: 'Firebase Storage is not enabled (STORAGE_NOT_ENABLED).',
        data: { code: 'STORAGE_NOT_ENABLED' },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    if (String(req.query.metadata || '') === '1') {
      const meta = await getFirebaseStorageFileMetadata(decodedPath);
      if (!meta) return fail(res, 'Stored file not found.', 404);
      return ok(res, {
        exists: true,
        storagePath: decodedPath,
        contentType: meta.contentType || 'application/octet-stream',
        sizeBytes: Number(meta.size || 0),
        updated: meta.updated || null,
      });
    }

    const found = await downloadFileFromFirebaseStorage(decodedPath);
    if (!found) {
      return fail(res, 'Stored file not found.', 404);
    }

    const lowerMime = found.contentType.toLowerCase();
    const safeMime =
      ALLOWED_MIME_TYPES.has(lowerMime) || lowerMime === 'text/csv'
        ? found.contentType
        : 'application/octet-stream';
    const fileName = sanitizeText(decodedPath.split('/').pop() || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');

    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Length', String(found.sizeBytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);
    return res.status(200).send(found.buffer);
  }));

  app.delete('/api/erp/storage/files/*', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const rawOrigPath = String(req.originalUrl || req.url || '').split('?')[0];
    const prefix = '/api/erp/storage/files/';
    const rawSuffix = rawOrigPath.startsWith(prefix)
      ? rawOrigPath.slice(prefix.length)
      : String((req.params as Record<string, string>)[0] || '');
    if (!rawSuffix || /%2e|%5c|\\/i.test(rawSuffix) || rawSuffix.includes('\0') || rawSuffix.includes('..')) {
      return fail(res, 'Invalid storage file path: traversal sequences are prohibited.', 403);
    }
    let decodedPath = '';
    try {
      decodedPath = decodeURIComponent(rawSuffix).replace(/^\/+/, '').trim();
    } catch {
      return fail(res, 'Malformed storage file path.', 400);
    }

    const authz = authorizeStoragePathForActor(actor, decodedPath, 'DELETE');
    if (!authz.ok) {
      return fail(res, authz.message, authz.status);
    }

    if (!isFirebaseStorageInitialized()) {
      return res.status(503).json({
        success: false,
        message: 'Firebase Storage is not enabled (STORAGE_NOT_ENABLED).',
        data: { code: 'STORAGE_NOT_ENABLED' },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    const deleted = await deleteFileFromFirebaseStorage(decodedPath);
    return ok(res, { deleted, storagePath: decodedPath }, deleted ? 'File deleted.' : 'File not found in storage.');
  }));

  app.use('/api/erp/storage/files', requireAuth, (_req: AuthedRequest, res) => {
    return fail(res, 'Invalid storage file path or unsupported method.', 404);
  });

  app.get('/api/erp/storage/proxy-image', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      return fail(res, 'Missing required image url query parameter.', 400);
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return fail(res, 'Invalid image URL.', 400);
    }
    if (
      parsed.protocol !== 'https:' ||
      (parsed.hostname !== 'firebasestorage.googleapis.com' &&
        parsed.hostname !== 'storage.googleapis.com')
    ) {
      return fail(res, 'Forbidden: proxy-image only permits verified Firebase Storage bucket objects.', 403);
    }

    let objectPath = '';
    let bucketFromUrl = '';
    if (parsed.hostname === 'firebasestorage.googleapis.com') {
      const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsed.pathname);
      if (!m) {
        return fail(res, 'Forbidden: invalid Firebase Storage object path.', 403);
      }
      bucketFromUrl = decodeURIComponent(m[1]).trim();
      objectPath = decodeURIComponent(m[2]).replace(/^\/+/, '').trim();
    } else {
      const segs = parsed.pathname.replace(/^\/+/, '').split('/');
      bucketFromUrl = decodeURIComponent(segs.shift() || '').trim();
      objectPath = decodeURIComponent(segs.join('/')).trim();
    }

    const allowedBuckets = new Set([
      TARGET_FIREBASE_STORAGE_BUCKET,
      `${TARGET_FIREBASE_STORAGE_BUCKET.replace('.firebasestorage.app', '')}.appspot.com`,
    ]);
    if (!bucketFromUrl || !allowedBuckets.has(bucketFromUrl)) {
      return fail(res, 'Forbidden: target storage bucket is not permitted.', 403);
    }

    const authz = authorizeStoragePathForActor(actor, objectPath, 'DOWNLOAD');
    if (!authz.ok) {
      return fail(res, authz.message, authz.status);
    }

    if (!isFirebaseStorageInitialized()) {
      return res.status(503).json({
        success: false,
        message: 'Firebase Storage is not enabled (STORAGE_NOT_ENABLED).',
        data: { code: 'STORAGE_NOT_ENABLED' },
        meta: { timestamp: new Date().toISOString() },
      });
    }

    const found = await downloadFileFromFirebaseStorage(objectPath);
    if (!found) {
      return fail(res, 'Stored image not found.', 404);
    }
    const lowerMime = found.contentType.toLowerCase();
    const safeMime = ALLOWED_CUSTOMER_PHOTO_MIMES.has(lowerMime)
      ? found.contentType
      : 'application/octet-stream';

    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Length', String(found.sizeBytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    return res.status(200).send(found.buffer);
  }));
}
