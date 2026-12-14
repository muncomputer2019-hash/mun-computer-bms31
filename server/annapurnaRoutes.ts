import { Express, Request, RequestHandler, Response } from 'express';
import {
  ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES,
  ALL_ANNAPURNA_CASE_STATUSES,
  ALLOWED_ANNAPURNA_TRANSITIONS,
  AnnapurnaCaseRecord,
  AnnapurnaCaseStatus,
  AnnapurnaTrancheRecord,
  DEFAULT_ANNAPURNA_CHECKLIST,
  RATION_CARD_CATEGORIES,
  RationCardCategory,
} from '../shared/annapurnaTypes.js';
import { AnnapurnaStore } from './annapurnaStore.js';
import { maskAadhaar, sanitizeText } from './crypto.js';
import { assertNoForbiddenSensitiveFields, CscStore } from './cscStore.js';
import { ErpStore } from './erpStore.js';
import {
  FirestorePersistenceError,
  logSafeFirestoreSyncError,
} from './firebaseAdminDb.js';
import {
  commitRecordRevision,
  executeIdempotentMutation,
  hasContextDurableOrUncertainWrites,
  operationContextStorage,
} from './firestoreRepo.js';
import { Phase08Store } from './phase08/phase08Store.js';
import { SecurityStore } from './securityStore.js';
import { ServerSession, ServerUser } from './types.js';
import { getClientIp } from './clientIp.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
  authSession?: ServerSession;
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
    data: code ? { code } : null,
    meta: { timestamp: new Date().toISOString() },
  });
}

function hasAnyBase64OrBinaryPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (Array.isArray(payload)) return payload.some(hasAnyBase64OrBinaryPayload);
  for (const [key, val] of Object.entries(payload as Record<string, unknown>)) {
    if (/(contentBase64|fileBase64|base64Data|base64Content|dataUri)/i.test(key) && val) {
      return true;
    }
    if (typeof val === 'string' && /^data:[a-z0-9+/.-]+;base64,/i.test(val.trim())) {
      return true;
    }
    if (val && typeof val === 'object' && hasAnyBase64OrBinaryPayload(val)) {
      return true;
    }
  }
  return false;
}

function maskBankAccount(raw?: string | null): string {
  const digits = String(raw || '').replace(/\s+/g, '');
  if (!digits) return '';
  if (digits.length <= 4) return digits;
  return `XXXX-XXXX-${digits.slice(-4)}`;
}

function resolveAadhaarMasked(body: Record<string, unknown>): string | undefined {
  const rawFull = body.aadhaarNumber ?? body.aadhaar;
  const rawLast4 = body.aadhaarLast4 ?? body.aadhaarMasked;
  if (typeof rawFull === 'string') {
    const digits = rawFull.replace(/\D/g, '');
    if (digits.length === 12) {
      return maskAadhaar(digits.slice(-4));
    }
  }
  if (typeof rawLast4 === 'string') {
    const digits = rawLast4.trim().replace(/\D/g, '');
    const last4 = digits.slice(-4);
    if (last4.length === 4) {
      return maskAadhaar(last4);
    }
  }
  return undefined;
}

export function registerAnnapurnaRoutes(
  app: Express,
  securityStore: SecurityStore,
  annapurnaStore: AnnapurnaStore,
  requireAuth: RequestHandler,
  options: {
    erpStore?: ErpStore;
    cscStore?: CscStore;
    phase08Store?: Phase08Store;
    onPersistRuntime?: () => void;
  } = {}
): void {
  const { erpStore, phase08Store, onPersistRuntime } = options;

  const canAccessAnnapurna = (actor: ServerUser, action: 'VIEW' | 'ADD' | 'EDIT'): boolean => {
    if (actor.status !== 'ACTIVE') return false;
    if (actor.role === 'CUSTOMER') return action === 'VIEW';
    if (action === 'VIEW') {
      return (
        securityStore.hasPermission(actor, 'applications', 'VIEW') ||
        securityStore.hasPermission(actor, 'services', 'VIEW')
      );
    }
    if (action === 'ADD') {
      return securityStore.hasPermission(actor, 'applications', 'ADD');
    }
    return securityStore.hasPermission(actor, 'applications', 'EDIT');
  };

  const resolveCustomerOwnershipFilter = (actor: ServerUser, row: AnnapurnaCaseRecord): boolean => {
    if (actor.role !== 'CUSTOMER') return true;
    if (row.customerUid && actor.firebaseUid && row.customerUid === actor.firebaseUid) return true;
    if (row.customerId && row.customerId === actor.userId) return true;
    if (actor.mobile && row.mobile && row.mobile.slice(-10) === actor.mobile.slice(-10)) return true;
    return false;
  };

  app.get('/api/annapurna/summary', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) {
      return fail(res, 'Forbidden: insufficient permission to view Annapurna Yojana summary.', 403);
    }
    if (actor.role === 'CUSTOMER') {
      const ownCases = annapurnaStore.cases.filter((c) => resolveCustomerOwnershipFilter(actor, c));
      return ok(res, {
        totalCases: ownCases.length,
        approvedCount: ownCases.filter((c) => ['Verified', 'Approved', 'Disbursed', 'Completed'].includes(c.status)).length,
        disbursedCount: ownCases.filter((c) => ['Disbursed', 'Completed'].includes(c.status)).length,
        totalDisbursedAmount: ownCases.reduce(
          (sum, c) => sum + c.trancheHistory.reduce((s, t) => s + Number(t.amount || 0), 0),
          0
        ),
      });
    }
    return ok(res, annapurnaStore.getSummary());
  });

  app.get('/api/annapurna/cases', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) {
      return fail(res, 'Forbidden: insufficient permission to view Annapurna Yojana cases.', 403);
    }
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const categoryParam = typeof req.query.rationCardCategory === 'string' ? req.query.rationCardCategory.trim() : '';

    const items = annapurnaStore.cases
      .filter((c) => resolveCustomerOwnershipFilter(actor, c))
      .filter((c) => !statusParam || statusParam === 'ALL' || c.status === statusParam)
      .filter((c) => !categoryParam || categoryParam === 'ALL' || c.rationCardCategory === categoryParam)
      .filter(
        (c) =>
          !q ||
          c.caseId.toLowerCase().includes(q) ||
          c.beneficiaryName.toLowerCase().includes(q) ||
          c.rationCardNumber.toLowerCase().includes(q) ||
          c.mobile.toLowerCase().includes(q) ||
          (c.customerId || '').toLowerCase().includes(q)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return ok(res, items);
  });

  app.post('/api/annapurna/cases', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !canAccessAnnapurna(actor, 'ADD')) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
        summary: `Blocked ${actor.role} ${actor.userId} from creating Annapurna Yojana case.`,
      });
      return fail(res, 'Forbidden: active operator with applications.ADD permission required.', 403);
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      assertNoForbiddenSensitiveFields(body);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Forbidden sensitive field in payload.', 422);
    }

    if (hasAnyBase64OrBinaryPayload(body)) {
      return fail(
        res,
        'Binary or Base64 file payloads cannot be persisted (STORAGE_NOT_ENABLED). Enable Firebase Storage first.',
        503,
        'STORAGE_NOT_ENABLED'
      );
    }

    const beneficiaryName = sanitizeText(String(body.beneficiaryName || '')).trim();
    const guardianName = sanitizeText(String(body.guardianName || '')).trim();
    const mobileRaw = sanitizeText(String(body.mobile || '')).replace(/\D/g, '');
    const rationCardNumber = sanitizeText(String(body.rationCardNumber || ''))
      .toUpperCase()
      .replace(/[^A-Z0-9/-]/g, '')
      .trim();

    if (!beneficiaryName || beneficiaryName.length < 2) {
      return fail(res, 'Beneficiary full name is required.', 422);
    }
    if (mobileRaw.length < 10) {
      return fail(res, 'Valid 10-digit beneficiary mobile number is required.', 422);
    }
    if (!rationCardNumber || rationCardNumber.length < 5) {
      return fail(res, 'Valid Ration Card Number is required.', 422);
    }

    const duplicate = annapurnaStore.cases.find(
      (c) =>
        c.rationCardNumber.toUpperCase() === rationCardNumber &&
        c.status !== 'Rejected'
    );
    if (duplicate) {
      return fail(
        res,
        `Duplicate active Annapurna Yojana case (${duplicate.caseId}) already exists for Ration Card ${rationCardNumber}.`,
        409
      );
    }

    const categoryRaw = String(body.rationCardCategory || 'Annapurna').trim() as RationCardCategory;
    const rationCardCategory: RationCardCategory = RATION_CARD_CATEGORIES.includes(categoryRaw)
      ? categoryRaw
      : 'Annapurna';

    const requestedStatusRaw = String(body.status || 'Submitted').trim() as AnnapurnaCaseStatus;
    const initialStatus: AnnapurnaCaseStatus =
      requestedStatusRaw === 'Draft' || requestedStatusRaw === 'Submitted'
        ? requestedStatusRaw
        : 'Submitted';

    const linkedCustomer = body.customerId
      ? erpStore?.customers.find((c) => c.customerId === String(body.customerId).trim() && !c.deletedAt)
      : undefined;

    const serviceCharge = Math.max(0, Number(body.serviceCharge || 0) || 0);
    const govtFee = Math.max(0, Number(body.govtFee || 0) || 0);
    const totalFee = Math.round((serviceCharge + govtFee) * 100) / 100;
    const paidAmount = Math.max(0, Math.min(totalFee, Number(body.paidAmount || 0) || 0));

    const now = new Date().toISOString();
    const caseId = annapurnaStore.nextCaseId();
    const mobile = `+91${mobileRaw.slice(-10)}`;

    const incomingChecklist = Array.isArray(body.documentsChecklist)
      ? body.documentsChecklist
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            key: sanitizeText(String(item.key || 'doc')).slice(0, 64),
            label: sanitizeText(String(item.label || 'Supporting Document')).slice(0, 120),
            required: Boolean(item.required),
            verified: Boolean(item.verified),
            referenceNo: item.referenceNo ? sanitizeText(String(item.referenceNo)).slice(0, 80) : undefined,
            note: item.note ? sanitizeText(String(item.note)).slice(0, 200) : undefined,
            verifiedBy: item.verified ? actor.userId : undefined,
            verifiedAt: item.verified ? now : undefined,
          }))
      : DEFAULT_ANNAPURNA_CHECKLIST.map((d) => ({ ...d }));

    const record: AnnapurnaCaseRecord = {
      id: annapurnaStore.cases.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1,
      caseId,
      beneficiaryName,
      guardianName: guardianName || 'N/A',
      mobile,
      altMobile: body.altMobile ? sanitizeText(String(body.altMobile)).slice(0, 20) : undefined,
      customerId: linkedCustomer?.customerId || (body.customerId ? sanitizeText(String(body.customerId)) : undefined),
      customerUid:
        (linkedCustomer as { customerUid?: string } | undefined)?.customerUid ||
        (body.customerUid ? sanitizeText(String(body.customerUid)) : undefined),
      rationCardNumber,
      rationCardCategory,
      aadhaarMasked: resolveAadhaarMasked(body),
      familyMembersCount: Math.max(1, Math.min(30, Number(body.familyMembersCount || 1) || 1)),
      headOfFamilyAge: Math.max(18, Math.min(120, Number(body.headOfFamilyAge || 65) || 65)),
      village: sanitizeText(String(body.village || linkedCustomer?.village || 'Mamudpur')).slice(0, 120),
      blockMunicipality: sanitizeText(String(body.blockMunicipality || 'Domkal')).slice(0, 120),
      district: sanitizeText(String(body.district || linkedCustomer?.district || 'Murshidabad')).slice(0, 120),
      pinCode: sanitizeText(String(body.pinCode || linkedCustomer?.pinCode || '742406')).slice(0, 12),
      bankAccountMasked: body.bankAccountNumber ? maskBankAccount(String(body.bankAccountNumber)) : undefined,
      ifscCode: body.ifscCode ? sanitizeText(String(body.ifscCode)).toUpperCase().slice(0, 16) : undefined,
      schemeSubType:
        body.schemeSubType === 'Antyodaya Senior Support' ||
        body.schemeSubType === 'State Food Subsidy Assistance'
          ? body.schemeSubType
          : 'Annapurna Anna Yojana',
      entitlementKgPerMonth: Math.max(0, Number(body.entitlementKgPerMonth ?? 10) || 0),
      monthlySubsidyAmount: Math.max(0, Number(body.monthlySubsidyAmount ?? 0) || 0),
      serviceCharge,
      govtFee,
      totalFee,
      paidAmount,
      status: initialStatus,
      trancheHistory: [],
      documentsChecklist: incomingChecklist,
      assignedStaffId: body.assignedStaffId
        ? sanitizeText(String(body.assignedStaffId))
        : actor.userId,
      createdBy: actor.userId,
      createdByUid: actor.firebaseUid || actor.userId,
      remarks: body.remarks ? sanitizeText(String(body.remarks)).slice(0, 500) : undefined,
      createdAt: now,
      updatedAt: now,
      auditTrail: [
        {
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'CASE_CREATED',
          toStatus: initialStatus,
          note: `Registered Annapurna Yojana case for Ration Card ${rationCardNumber}`,
        },
      ],
    };

    try {
      const { duplicate, result: persistedRecord } = await executeIdempotentMutation({
        req,
        res,
        scope: 'annapurna:cases:create',
        actorUserId: actor.userId,
        run: async () => {
          annapurnaStore.cases.unshift(record);
          await commitRecordRevision({
            req,
            collection: 'annapurnaCases',
            docId: record.caseId,
            record: record as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
            requireExpectedIfExisting: false,
          });
          return record;
        },
      });
      if (duplicate) {
        return ok(res, persistedRecord, `Annapurna Yojana case ${persistedRecord.caseId} already created (idempotent replay).`, 200);
      }
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        annapurnaStore.cases = annapurnaStore.cases.filter((c) => c.caseId !== record.caseId);
      }
      logSafeFirestoreSyncError(`POST /api/annapurna/cases/${record.caseId}`, err);
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode, err.code);
      }
      return fail(res, 'Failed to persist Annapurna Yojana case to Firestore.', 503);
    }

    phase08Store?.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'ANNAPURNA_CASE_CREATE',
      module: 'annapurna_yojana',
      recordId: record.caseId,
      beforeValues: null,
      afterValues: {
        caseId: record.caseId,
        rationCardCategory: record.rationCardCategory,
        status: record.status,
      },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
      actionResult: 'SUCCESS',
    });

    onPersistRuntime?.();
    return ok(res, record, `Annapurna Yojana case ${record.caseId} created.`, 201);
  });

  app.post('/api/annapurna/cases/:caseId/status', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !canAccessAnnapurna(actor, 'EDIT')) {
      return fail(res, 'Forbidden: insufficient permissions to update Annapurna case status.', 403);
    }

    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId);
    if (!target) {
      return fail(res, 'Annapurna Yojana case not found.', 404);
    }

    const nextStatus = String(req.body?.nextStatus || '').trim() as AnnapurnaCaseStatus;
    if (!ALL_ANNAPURNA_CASE_STATUSES.includes(nextStatus)) {
      return fail(res, 'Invalid Annapurna Yojana case status.', 422);
    }

    if (
      ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES.has(nextStatus) &&
      !securityStore.hasPermission(actor, 'applications', 'APPROVE')
    ) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
        summary: `Blocked ${actor.role} ${actor.userId} from transitioning ${caseId} to ${nextStatus}.`,
      });
      return fail(
        res,
        `Forbidden: missing applications.APPROVE permission to transition case to ${nextStatus}.`,
        403
      );
    }

    const allowedNext = ALLOWED_ANNAPURNA_TRANSITIONS[target.status] || [];
    if (!allowedNext.includes(nextStatus)) {
      return fail(
        res,
        `Invalid workflow transition from ${target.status} to ${nextStatus}.`,
        422
      );
    }

    const remarks = req.body?.remarks ? sanitizeText(String(req.body.remarks)).slice(0, 400) : '';
    if ((nextStatus === 'Rejected' || nextStatus === 'On Hold') && !remarks) {
      return fail(res, `Reason/remarks is mandatory when moving a case to ${nextStatus}.`, 422);
    }

    const prevSnapshot = JSON.parse(JSON.stringify(target)) as AnnapurnaCaseRecord;
    const now = new Date().toISOString();
    target.status = nextStatus;
    target.updatedAt = now;
    if (nextStatus === 'Rejected') target.rejectionReason = remarks;
    if (nextStatus === 'On Hold') target.holdReason = remarks;
    if (remarks) target.remarks = remarks;
    target.auditTrail.push({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'STATUS_TRANSITION',
      fromStatus: prevSnapshot.status,
      toStatus: nextStatus,
      note: remarks || `Moved from ${prevSnapshot.status} to ${nextStatus}`,
    });

    try {
      await commitRecordRevision({
        req,
        collection: 'annapurnaCases',
        docId: target.caseId,
        record: target as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(target, prevSnapshot);
      }
      logSafeFirestoreSyncError(`POST /api/annapurna/cases/${target.caseId}/status`, err);
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode, err.code);
      }
      return fail(res, 'Failed to persist Annapurna status transition to Firestore.', 503);
    }

    phase08Store?.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'ANNAPURNA_STATUS_CHANGE',
      module: 'annapurna_yojana',
      recordId: target.caseId,
      beforeValues: { status: prevSnapshot.status },
      afterValues: { status: target.status, remarks },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
      actionResult: 'SUCCESS',
    });

    onPersistRuntime?.();
    return ok(res, target, `Case ${target.caseId} transitioned to ${nextStatus}.`);
  });

  app.post('/api/annapurna/cases/:caseId/disburse', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'applications', 'APPROVE')) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
        summary: `Blocked ${actor.role} ${actor.userId} from recording Annapurna disbursement.`,
      });
      return fail(
        res,
        'Forbidden: missing applications.APPROVE permission to disburse Annapurna Yojana tranches.',
        403
      );
    }

    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId);
    if (!target) {
      return fail(res, 'Annapurna Yojana case not found.', 404);
    }
    if (!['Approved', 'Disbursed'].includes(target.status)) {
      return fail(
        res,
        `Disbursement requires Approved or Disbursed status (current status: ${target.status}).`,
        422
      );
    }

    const amount = Math.max(0, Number(req.body?.amount ?? 0) || 0);
    const entitlementKg = Math.max(0, Number(req.body?.entitlementKg ?? target.entitlementKgPerMonth) || 0);
    const installmentMonth = sanitizeText(String(req.body?.installmentMonth || '')).trim();
    const referenceNo = sanitizeText(String(req.body?.referenceNo || '')).trim();
    if (!installmentMonth) {
      return fail(res, 'Installment month (e.g. 2026-11) is required.', 422);
    }
    if (amount <= 0 && entitlementKg <= 0) {
      return fail(res, 'Specify either positive disbursement amount or grain entitlement kg.', 422);
    }

    const explicitRef = req.body?.referenceNo ? sanitizeText(String(req.body.referenceNo)).trim() : '';
    if (
      explicitRef &&
      target.trancheHistory.some(
        (t) =>
          t.installmentMonth === installmentMonth &&
          String(t.referenceNo || '').trim().toUpperCase() === explicitRef.toUpperCase()
      )
    ) {
      return fail(
        res,
        `Duplicate disbursement prevented: tranche with reference ${explicitRef} for ${installmentMonth} already exists.`,
        409,
        'DUPLICATE_DISBURSEMENT'
      );
    }

    const prevSnapshot = structuredClone(target);
    let latestTranche: AnnapurnaTrancheRecord | null = null;
    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `annapurna:disburse:${target.caseId}`,
        actorUserId: actor.userId,
        run: async () => {
          const now = new Date().toISOString();
          const trancheNo = target.trancheHistory.length + 1;
          const paymentModeRaw = String(req.body?.paymentMode || 'DBT');
          const paymentMode: AnnapurnaTrancheRecord['paymentMode'] =
            paymentModeRaw === 'Bank Transfer' ||
            paymentModeRaw === 'Cash' ||
            paymentModeRaw === 'Food Grain Voucher'
              ? paymentModeRaw
              : 'DBT';

          const tranche: AnnapurnaTrancheRecord = {
            trancheId: `${target.caseId}-TR${String(trancheNo).padStart(2, '0')}`,
            trancheNo,
            amount: Math.round(amount * 100) / 100,
            entitlementKg,
            installmentMonth,
            paymentMode,
            referenceNo: referenceNo || `REF-${Date.now()}`,
            disbursedBy: actor.userId,
            disbursedAt: now,
            remarks: req.body?.remarks ? sanitizeText(String(req.body.remarks)).slice(0, 300) : undefined,
          };

          target.trancheHistory.push(tranche);
          target.status = 'Disbursed';
          target.updatedAt = now;
          target.auditTrail.push({
            timestamp: now,
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'TRANCHE_DISBURSED',
            fromStatus: prevSnapshot.status,
            toStatus: 'Disbursed',
            note: `Tranche #${trancheNo} (${installmentMonth}): Rs.${tranche.amount} / ${entitlementKg}kg (${paymentMode})`,
          });

          await commitRecordRevision({
            req,
            collection: 'annapurnaCases',
            docId: target.caseId,
            record: target as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
          });
          return { caseRecord: target, tranche };
        },
      });
      if (duplicate) {
        return ok(res, result.caseRecord, `Disbursement tranche ${result.tranche.trancheId} already recorded (idempotent replay).`, 200);
      }
      latestTranche = result.tranche;
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(target, prevSnapshot);
      }
      logSafeFirestoreSyncError(`POST /api/annapurna/cases/${target.caseId}/disburse`, err);
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode, err.code);
      }
      return fail(res, 'Failed to persist Annapurna tranche disbursement to Firestore.', 503);
    }

    phase08Store?.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'ANNAPURNA_TRANCHE_DISBURSE',
      module: 'annapurna_yojana',
      recordId: target.caseId,
      beforeValues: { trancheCount: prevSnapshot.trancheHistory.length, status: prevSnapshot.status },
      afterValues: { trancheCount: target.trancheHistory.length, latestTranche },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
      actionResult: 'SUCCESS',
    });

    onPersistRuntime?.();
    return ok(res, target, `Disbursement tranche ${latestTranche!.trancheId} recorded.`, 201);
  });

  app.patch('/api/annapurna/cases/:caseId', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !canAccessAnnapurna(actor, 'EDIT')) {
      return fail(res, 'Forbidden: insufficient permissions to edit Annapurna case.', 403);
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      assertNoForbiddenSensitiveFields(body);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Forbidden sensitive field.', 422);
    }
    if (hasAnyBase64OrBinaryPayload(body)) {
      return fail(
        res,
        'Binary or Base64 uploads are disabled (STORAGE_NOT_ENABLED). Store metadata references only.',
        503,
        'STORAGE_NOT_ENABLED'
      );
    }

    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId);
    if (!target) {
      return fail(res, 'Annapurna Yojana case not found.', 404);
    }

    const prevSnapshot = JSON.parse(JSON.stringify(target)) as AnnapurnaCaseRecord;
    const now = new Date().toISOString();

    if (typeof body.beneficiaryName === 'string' && body.beneficiaryName.trim().length >= 2) {
      target.beneficiaryName = sanitizeText(body.beneficiaryName).trim();
    }
    if (typeof body.guardianName === 'string') {
      target.guardianName = sanitizeText(body.guardianName).trim() || target.guardianName;
    }
    if (typeof body.village === 'string') {
      target.village = sanitizeText(body.village).slice(0, 120);
    }
    if (typeof body.blockMunicipality === 'string') {
      target.blockMunicipality = sanitizeText(body.blockMunicipality).slice(0, 120);
    }
    if (typeof body.remarks === 'string') {
      target.remarks = sanitizeText(body.remarks).slice(0, 500);
    }
    if (body.familyMembersCount !== undefined) {
      target.familyMembersCount = Math.max(1, Math.min(30, Number(body.familyMembersCount) || 1));
    }
    if (Array.isArray(body.documentsChecklist)) {
      target.documentsChecklist = body.documentsChecklist
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          key: sanitizeText(String(item.key || 'doc')).slice(0, 64),
          label: sanitizeText(String(item.label || 'Document')).slice(0, 120),
          required: Boolean(item.required),
          verified: Boolean(item.verified),
          referenceNo: item.referenceNo ? sanitizeText(String(item.referenceNo)).slice(0, 80) : undefined,
          note: item.note ? sanitizeText(String(item.note)).slice(0, 200) : undefined,
          verifiedBy: item.verified ? actor.userId : undefined,
          verifiedAt: item.verified ? now : undefined,
        }));
    }

    target.updatedAt = now;
    target.auditTrail.push({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CASE_UPDATED',
      note: 'Updated beneficiary details or verification checklist',
    });

    try {
      await commitRecordRevision({
        req,
        collection: 'annapurnaCases',
        docId: target.caseId,
        record: target as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(target, prevSnapshot);
      }
      logSafeFirestoreSyncError(`PATCH /api/annapurna/cases/${target.caseId}`, err);
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode, err.code);
      }
      return fail(res, 'Failed to save Annapurna case updates to Firestore.', 503);
    }

    onPersistRuntime?.();
    return ok(res, target, `Case ${target.caseId} updated.`);
  });
}
