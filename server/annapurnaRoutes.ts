import { Express, Request, RequestHandler, Response } from 'express';
import {
  ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES,
  ALL_ANNAPURNA_CASE_STATUSES,
  ALLOWED_ANNAPURNA_TRANSITIONS,
  AnnapurnaCaseRecord,
  AnnapurnaCaseReference,
  AnnapurnaCaseStatus,
  AnnapurnaDepartmentConfig,
  AnnapurnaFollowUpSlotStatus,
  AnnapurnaFollowUpTask,
  AnnapurnaHolidayCategory,
  AnnapurnaHolidayEntry,
  AnnapurnaPermissionMatrix,
  AnnapurnaPortalReference,
  AnnapurnaReferenceStatus,
  AnnapurnaRoleKey,
  AnnapurnaStatusConfig,
  AnnapurnaTrancheRecord,
  CASE_MANAGEMENT_RATION_CATEGORIES,
  CaseManagementRationCategory,
  DEFAULT_ANNAPURNA_CHECKLIST,
  MERGED_WCD_SWM_DEPT_CODE,
  MERGED_WCD_SWM_DEPT_NAME,
  RATION_CARD_CATEGORIES,
  RationCardCategory,
  RationCardFieldMode,
  createDefaultAnnapurnaSettings,
  filterSelectableAnnapurnaPortalDepartments,
  isWbsedclDepartment,
  isWcdSocialWelfareDepartment,
  maskRationCardNumber,
  mergeWcdAndSocialWelfareDepartments,
  normalizePortalDepartmentScope,
} from '../shared/annapurnaTypes.js';
import {
  buildFollowUpSlotKey,
  formatIsoDateDdMmYyyy,
  formatSlotRange12h,
  formatTime12h,
  normalizeTimeTo24h,
  parseFollowUpSlotKey,
  parseTimeToMinutes,
} from '../shared/appointmentHelpers.js';
import {
  normalizeBlockAreaType,
  resolveBlockMunicipalityDisplay,
  resolveBlockMunicipalityRecord,
  sanitizeBlockMunicipalityName,
} from '../shared/blockMunicipalityMaster.js';
import {
  AnnapurnaCalendarEngine,
  AnnapurnaSlotLockEntry,
  AnnapurnaSlotLockOverlay,
} from './annapurnaCalendar.js';
import { AnnapurnaStore, getCurrentFinancialYearIst } from './annapurnaStore.js';
import { getClientIp } from './clientIp.js';
import { decryptSensitiveField, generateToken, maskAadhaar, sanitizeText, sha256 } from './crypto.js';
import { assertNoForbiddenSensitiveFields, CscStore } from './cscStore.js';
import { ErpStore } from './erpStore.js';
import { AppointmentRecord, AppointmentSettings, AppointmentSlotInfo, ErpCustomer, ErpNotificationDispatch } from './erpTypes.js';
import {
  FirestorePersistenceError,
  getFirebaseAdminFirestore,
  isTestRuntimeWithoutEmulator,
  logSafeFirestoreSyncError,
  stripUndefinedDeep,
  syncNotificationToFirebase,
} from './firebaseAdminDb.js';
import {
  commitRecordRevision,
  commitRecordRevisionsAtomic,
  executeIdempotentMutation,
  hasContextDurableOrUncertainWrites,
  operationContextStorage,
  runCoordinatorProtectedDirectWrite,
} from './firestoreRepo.js';
import { Phase03Store } from './phase03Store.js';
import { Phase08Store } from './phase08/phase08Store.js';
import { SecurityStore } from './securityStore.js';
import { ServerSession, ServerUser } from './types.js';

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

function fail(
  res: Response,
  message: string,
  status = 400,
  code?: string,
  extra?: Record<string, unknown>
) {
  return res.status(status).json({
    success: false,
    message,
    data: code || extra ? { ...(code ? { code } : {}), ...(extra || {}) } : null,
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

function extractAadhaarLast4(body: Record<string, unknown>): string | undefined {
  const rawLast4 = body.aadhaarLast4;
  if (typeof rawLast4 === 'string') {
    const digits = rawLast4.replace(/\D/g, '').slice(-4);
    if (digits.length === 4) return digits;
  }
  const masked = resolveAadhaarMasked(body);
  if (masked) return masked.slice(-4);
  return undefined;
}

function resolveBlockMunicipalityFromCustomer(c?: ErpCustomer): string {
  if (!c) return '';
  const extra = c as ErpCustomer & {
    blockMunicipality?: string;
    municipality?: string;
    block?: string;
  };
  if (extra.blockMunicipality) return sanitizeText(String(extra.blockMunicipality)).trim();
  if (extra.municipality) return sanitizeText(String(extra.municipality)).trim();
  if (extra.block) return sanitizeText(String(extra.block)).trim();
  return sanitizeText(c.policeStation || c.postOffice || '').trim();
}

function resolveGuardianNameFromCustomer(c?: ErpCustomer): string {
  if (!c) return '';
  const extra = c as ErpCustomer & { guardianName?: string; careOf?: string };
  return sanitizeText(
    String(c.fatherOrHusbandName || extra.guardianName || extra.careOf || '')
  ).trim();
}

function resolveVillageWardFromCustomer(c?: ErpCustomer): string {
  if (!c) return '';
  const extra = c as ErpCustomer & { ward?: string; wardNo?: string };
  const village = sanitizeText(String(c.village || '')).trim();
  if (village) return village;
  const present = sanitizeText(String(c.presentAddress || '')).trim();
  if (present) {
    const firstPart = present.split(',')[0]?.trim() || '';
    const ward = sanitizeText(String(extra.ward || extra.wardNo || '')).trim();
    if (
      firstPart &&
      firstPart.toLowerCase() !== String(c.district || '').trim().toLowerCase() &&
      firstPart !== String(c.pinCode || '').trim() &&
      firstPart.toLowerCase() !== ward.toLowerCase()
    ) {
      return firstPart;
    }
  }
  return '';
}

function resolveCustomerAadhaarLast4(c?: ErpCustomer): string {
  if (!c) return '';
  const extra = c as ErpCustomer & { aadhaarMasked?: string; aadhaar?: string };
  const direct = String(c.aadhaarLast4 || '').replace(/\D/g, '').slice(-4);
  if (direct.length === 4) return direct;
  const maskedRaw = String(extra.aadhaarMasked || extra.aadhaar || '').trim();
  const match = maskedRaw.match(/(\d{4})$/);
  if (match) return match[1];
  if (typeof c.aadhaarEncrypted === 'string' && c.aadhaarEncrypted.trim()) {
    try {
      const decDigits = decryptSensitiveField(c.aadhaarEncrypted).replace(/\D/g, '').slice(-4);
      if (decDigits.length === 4) return decDigits;
    } catch {
      // Ignore if key unavailable for legacy ciphertexts
    }
  }
  return '';
}

function formatSpaceMaskedAadhaar(last4?: string): string {
  const digits = String(last4 || '').replace(/\D/g, '').slice(-4);
  return digits.length === 4 ? `XXXX XXXX ${digits}` : '';
}

function maskPanNumber(raw?: unknown): string {
  const clean = sanitizeText(String(raw ?? ''))
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9*]/g, '');
  if (!clean) return '';
  if (clean.length >= 7) {
    return `${clean.slice(0, 5)}****${clean.slice(-1)}`;
  }
  if (clean.length >= 3) {
    return `${clean[0]}${'*'.repeat(clean.length - 2)}${clean.slice(-1)}`;
  }
  return '****';
}

function resolveCustomerPanMasked(c?: ErpCustomer): string {
  if (!c) return '';
  const extra = c as ErpCustomer & { panMasked?: string };
  const rawPan = extra.panNumber || extra.pan || '';
  if (rawPan) return maskPanNumber(rawPan);
  if (extra.panMasked) return maskPanNumber(extra.panMasked);
  return '';
}

export function registerAnnapurnaRoutes(
  app: Express,
  securityStore: SecurityStore,
  annapurnaStore: AnnapurnaStore,
  requireAuth: RequestHandler,
  options: {
    erpStore?: ErpStore;
    cscStore?: CscStore;
    phase03Store?: Phase03Store;
    phase08Store?: Phase08Store;
    onPersistRuntime?: () => void;
  } = {}
): void {
  const { erpStore, phase03Store, phase08Store, onPersistRuntime } = options;

  const hasMatrixPermission = (
    actor: ServerUser,
    key: keyof AnnapurnaPermissionMatrix
  ): boolean => {
    if (actor.status !== 'ACTIVE') return false;
    const defaultMatrix = createDefaultAnnapurnaSettings().permissionMatrix;
    const allowedRoles = annapurnaStore.settings.permissionMatrix?.[key] ?? defaultMatrix[key] ?? [];
    if (actor.role === 'ADMIN' && key === 'manageSettings') return true;
    return allowedRoles.includes(actor.role as AnnapurnaRoleKey);
  };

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
      return (
        securityStore.hasPermission(actor, 'applications', 'ADD') &&
        hasMatrixPermission(actor, 'createCase')
      );
    }
    return (
      securityStore.hasPermission(actor, 'applications', 'EDIT') &&
      hasMatrixPermission(actor, 'editCase')
    );
  };

  const resolveCustomerOwnershipFilter = (actor: ServerUser, row: AnnapurnaCaseRecord): boolean => {
    if (actor.role !== 'CUSTOMER') return true;
    if (row.customerUid && actor.firebaseUid && row.customerUid === actor.firebaseUid) return true;
    if (row.customerId && row.customerId === actor.userId) return true;
    if (actor.mobile && row.mobile && row.mobile.slice(-10) === actor.mobile.slice(-10)) return true;
    return false;
  };

  const isTerminalStatus = (status: string): boolean => {
    const cfg = annapurnaStore.settings.statuses.find((s) => s.label === status || s.code === status);
    if (cfg?.isTerminal) return true;
    return status === 'Disposed / Closed' || status === 'Completed';
  };

  const findCustomerRecord = (customerId?: string): ErpCustomer | undefined => {
    if (!customerId || !erpStore) return undefined;
    const clean = customerId.trim().toUpperCase();
    return erpStore.customers.find(
      (c) => !c.deletedAt && c.customerId.toUpperCase() === clean
    );
  };

  const resolveMasterBlock = (input?: {
    blockMunicipalityId?: unknown;
    blockMunicipality?: unknown;
    areaType?: unknown;
  }) =>
    resolveBlockMunicipalityDisplay(phase03Store?.blockMunicipalityMaster ?? [], input);

  const resolveCustomerBlockFromMaster = (c?: ErpCustomer) => {
    if (!c) {
      return { blockMunicipalityId: '', blockMunicipality: '', areaType: '' as '' | 'Rural' | 'Urban' };
    }
    const fallbackName = resolveBlockMunicipalityFromCustomer(c);
    return resolveMasterBlock({
      blockMunicipalityId: c.blockMunicipalityId,
      blockMunicipality: c.blockMunicipality || fallbackName,
      areaType: c.areaType,
    });
  };

  const resolveCustomerWardInfo = (c?: ErpCustomer) => {
    if (!c) return { wardId: '', wardNo: '' };
    const extra = c as ErpCustomer & { ward?: string };
    let wardId = sanitizeText(String(c.wardId || '')).trim();
    let wardNo = sanitizeText(String(c.wardNo || extra.ward || '')).trim();
    const wards = phase03Store?.wardMaster ?? [];
    if (wardId && !wardNo) {
      const matched = wards.find((w) => w.wardId === wardId);
      if (matched) {
        wardNo = String(matched.wardName || `Ward ${matched.wardNo}`).trim();
      }
    } else if (!wardId && wardNo && c.blockMunicipalityId) {
      const cleanWardLower = wardNo.toLowerCase();
      const matched = wards.find(
        (w) =>
          w.municipalityId === c.blockMunicipalityId &&
          (String(w.wardNo).trim().toLowerCase() === cleanWardLower ||
            String(w.wardName || '').trim().toLowerCase() === cleanWardLower ||
            `ward ${String(w.wardNo).trim()}`.toLowerCase() === cleanWardLower)
      );
      if (matched) {
        wardId = matched.wardId;
      }
    }
    return { wardId, wardNo };
  };

  const computeCustomerDiff = (record: AnnapurnaCaseRecord) => {
    if (!record.customerId || !record.customerSnapshot) {
      return { profileSyncAvailable: false, profileDiffFields: [] as string[] };
    }
    const live = findCustomerRecord(record.customerId);
    if (!live) return { profileSyncAvailable: false, profileDiffFields: [] as string[] };
    const snap = record.customerSnapshot;
    const diffs: string[] = [];
    const liveGuardian = resolveGuardianNameFromCustomer(live);
    const liveVillage = resolveVillageWardFromCustomer(live);
    const liveBlock = resolveCustomerBlockFromMaster(live).blockMunicipality;
    const snapBlock = resolveMasterBlock({
      blockMunicipalityId: snap.blockMunicipalityId,
      blockMunicipality: snap.blockMunicipality,
      areaType: snap.areaType,
    }).blockMunicipality;
    if (sanitizeText(live.fullName || '') !== sanitizeText(snap.fullName || '')) diffs.push('Beneficiary Name');
    if (liveGuardian !== sanitizeText(snap.fatherOrHusbandName || '')) {
      diffs.push('Guardian Name');
    }
    if (String(live.mobile || '').slice(-10) !== String(snap.mobile || '').slice(-10)) {
      diffs.push('Mobile');
    }
    if (liveVillage !== sanitizeText(snap.village || '')) diffs.push('Village / Ward');
    if (liveBlock !== sanitizeText(snapBlock || '')) diffs.push('Block / Municipality');
    if (sanitizeText(live.district || '') !== sanitizeText(snap.district || '')) diffs.push('District');
    if (sanitizeText(live.pinCode || '') !== sanitizeText(snap.pinCode || '')) diffs.push('PIN Code');
    return {
      profileSyncAvailable: diffs.length > 0,
      profileDiffFields: diffs,
    };
  };

  const projectCaseForActor = (record: AnnapurnaCaseRecord, actor: ServerUser): AnnapurnaCaseRecord => {
    const canSeeFullRation =
      actor.role !== 'CUSTOMER' && hasMatrixPermission(actor, 'viewFullRationCard');
    const canSeeFamily =
      actor.role !== 'CUSTOMER' && hasMatrixPermission(actor, 'viewFamilyDetails');
    const maskedRation = maskRationCardNumber(record.rationCardNumber);
    const diff = computeCustomerDiff(record);
    const caseRefs = annapurnaStore.references.filter(
      (r) => r.caseId === record.caseId && !r.isArchived
    );
    const resolvedCaseBlock = resolveMasterBlock({
      blockMunicipalityId: record.blockMunicipalityId,
      blockMunicipality: record.blockMunicipality,
      areaType: record.areaType,
    });
    const resolvedSnapBlock = record.customerSnapshot
      ? resolveMasterBlock({
          blockMunicipalityId: record.customerSnapshot.blockMunicipalityId,
          blockMunicipality: record.customerSnapshot.blockMunicipality,
          areaType: record.customerSnapshot.areaType,
        })
      : null;
    return {
      ...record,
      ...(resolvedCaseBlock.areaType ? { areaType: resolvedCaseBlock.areaType } : {}),
      ...(resolvedCaseBlock.blockMunicipalityId
        ? { blockMunicipalityId: resolvedCaseBlock.blockMunicipalityId }
        : {}),
      blockMunicipality: resolvedCaseBlock.blockMunicipality || record.blockMunicipality,
      ...(record.customerSnapshot && resolvedSnapBlock
        ? {
            customerSnapshot: {
              ...record.customerSnapshot,
              ...(resolvedSnapBlock.areaType ? { areaType: resolvedSnapBlock.areaType } : {}),
              ...(resolvedSnapBlock.blockMunicipalityId
                ? { blockMunicipalityId: resolvedSnapBlock.blockMunicipalityId }
                : {}),
              blockMunicipality:
                resolvedSnapBlock.blockMunicipality || record.customerSnapshot.blockMunicipality,
            },
          }
        : {}),
      temporaryApplicationId: record.temporaryApplicationId || record.caseId,
      rationCardNumber: canSeeFullRation ? record.rationCardNumber : maskedRation,
      rationCardMasked: maskedRation,
      rationCardRedacted: !canSeeFullRation,
      headOfFamilyName: canSeeFamily ? record.headOfFamilyName : record.headOfFamilyName ? 'Restricted (Authorized Role Only)' : undefined,
      references: caseRefs.length > 0 ? caseRefs : record.references || [],
      profileSyncAvailable: diff.profileSyncAvailable,
      profileDiffFields: diff.profileDiffFields,
    };
  };

  const findDuplicateCases = (params: {
    customerId?: string;
    rationCardNumber?: string;
    mobile?: string;
    excludeCaseId?: string;
  }) => {
    const cleanCid = String(params.customerId || '').trim().toUpperCase();
    const cleanRation = String(params.rationCardNumber || '').trim().toUpperCase();
    const cleanMob10 = String(params.mobile || '').replace(/\D/g, '').slice(-10);

    const matches: Array<{
      caseId: string;
      beneficiaryName: string;
      status: string;
      createdAt: string;
      rationCardMasked: string;
      matchedBy: string[];
      matchReasons: string[];
    }> = [];

    for (const c of annapurnaStore.cases) {
      if (c.isArchived) continue;
      if (params.excludeCaseId && c.caseId === params.excludeCaseId) continue;

      const reasons: string[] = [];
      const isOpen = !isTerminalStatus(c.status) && c.status !== 'Rejected';

      if (cleanCid && c.customerId && c.customerId.toUpperCase() === cleanCid && isOpen) {
        reasons.push('Same Customer has an open Case');
      }
      if (cleanRation && c.rationCardNumber && c.rationCardNumber.toUpperCase() === cleanRation && c.status !== 'Rejected') {
        reasons.push('Same Ration Card Number');
      }
      if (cleanMob10.length === 10 && c.mobile && c.mobile.replace(/\D/g, '').slice(-10) === cleanMob10) {
        reasons.push('Same Mobile Number');
      }

      if (reasons.length > 0) {
        matches.push({
          caseId: c.caseId,
          beneficiaryName: c.beneficiaryName,
          status: c.status,
          createdAt: c.createdAt,
          rationCardMasked: maskRationCardNumber(c.rationCardNumber),
          matchedBy: reasons,
          matchReasons: reasons,
        });
      }
    }

    return matches;
  };

  const checkUniqueDepartmentReference = (
    departmentCode: string,
    referenceNumber: string,
    excludeRefId?: string,
    excludeCaseId?: string
  ): { caseId: string; referenceId?: string } | undefined => {
    const dept = normalizePortalDepartmentScope(sanitizeText(departmentCode));
    const refNo = sanitizeText(referenceNumber).trim().toUpperCase();
    if (!dept || !refNo) return undefined;

    const existingRef = annapurnaStore.references.find(
      (r) =>
        !r.isArchived &&
        r.referenceId !== excludeRefId &&
        (!excludeCaseId || r.caseId !== excludeCaseId) &&
        normalizePortalDepartmentScope(r.departmentCode) === dept &&
        r.referenceNumber.trim().toUpperCase() === refNo
    );
    if (existingRef) return existingRef;

    const existingCase = annapurnaStore.cases.find((c) => {
      if (c.isArchived) return false;
      if (excludeCaseId && c.caseId === excludeCaseId) return false;
      const legacyMatch =
        Boolean(c.portalClaimRefNo) &&
        c.portalClaimRefNo!.trim().toUpperCase() === refNo &&
        normalizePortalDepartmentScope(c.portalClaimDepartmentCode || 'CITIZEN_PORTAL') === dept;
      if (legacyMatch) return true;
      if (Array.isArray(c.portalReferences)) {
        return c.portalReferences.some(
          (pr) =>
            normalizePortalDepartmentScope(pr.scope) === dept &&
            String(pr.refNo || '').trim().toUpperCase() === refNo
        );
      }
      return false;
    });
    if (existingCase) {
      return { caseId: existingCase.caseId };
    }
    return undefined;
  };

  const getEffectiveSchedulerSettings = (): AppointmentSettings =>
    erpStore?.appointmentSettings ?? {
      publicBookingEnabled: true,
      confirmationMode: 'AUTOMATIC',
      otpRequired: false,
      dailyCapacity: 30,
      slotDurationMinutes: 15,
      timezone: 'Asia/Kolkata',
      workingDays: [1, 2, 3, 4, 5, 6],
      startTime: '09:30',
      endTime: '16:00',
      lunchBreakEnabled: true,
      lunchStartTime: '13:00',
      lunchEndTime: '14:00',
      advanceBookingDays: 14,
      updatedAt: new Date().toISOString(),
      updatedBy: 'SYSTEM',
    };

  type SlotsForDateResult = ReturnType<typeof AnnapurnaCalendarEngine.buildSlotsForDate>;
  type AnnapurnaSlotItem = SlotsForDateResult['slots'][number];

  interface PreparedCaseAppointmentBooking {
    apptRecord: AppointmentRecord;
    matchedSlot: AnnapurnaSlotItem;
    slotsInfo: SlotsForDateResult;
    isBeyondAdvanceWindow: boolean;
    advanceBookingReason: string;
    tokenAlloc: { tokenNumber: string; tokenSequence: number };
  }

  interface PreAllocatedCaseApptIds {
    formattedAppointmentId: string;
    financialYear: string;
    tokenAlloc: { tokenNumber: string; tokenSequence: number };
    trackingToken: string;
  }

  const loadAuthoritativeSlotInputsForDate = async (
    dateStr: string,
    opts?: { tx?: FirebaseFirestore.Transaction | null; slotStartTime?: string | null }
  ): Promise<{
    appointments: AppointmentRecord[];
    cases: AnnapurnaCaseRecord[];
    slotLockOverlay: AnnapurnaSlotLockOverlay | null;
  }> => {
    const baseAppointments = [...(erpStore?.appointments || [])];
    const baseCases = [...annapurnaStore.cases];
    const firestore = !isTestRuntimeWithoutEmulator() ? getFirebaseAdminFirestore() : null;
    if (!firestore) {
      return { appointments: baseAppointments, cases: baseCases, slotLockOverlay: null };
    }

    try {
      const capRef = firestore.collection('sequences').doc(`annapurnaSlotCap_${dateStr}`);
      const slotLockId = opts?.slotStartTime
        ? `annapurnaSlotLock_${buildFollowUpSlotKey(dateStr, opts.slotStartTime)}`
        : null;
      const slotLockRef = slotLockId ? firestore.collection('sequences').doc(slotLockId) : null;
      const apptsCol = firestore.collection('appointments');
      const casesCol = firestore.collection('annapurnaCases');
      const canQueryAppts = typeof apptsCol?.where === 'function';
      const canQueryCases = typeof casesCol?.where === 'function';

      const readDoc = <T extends FirebaseFirestore.DocumentReference>(ref: T) =>
        opts?.tx ? opts.tx.get(ref) : ref.get();
      const readQuery = <T extends FirebaseFirestore.Query>(q: T) =>
        opts?.tx ? opts.tx.get(q) : q.get();

      const [capSnap, slotLockSnap, apptQuerySnap, caseQuerySnap] = await Promise.all([
        readDoc(capRef),
        slotLockRef ? readDoc(slotLockRef) : Promise.resolve(null),
        canQueryAppts
          ? readQuery(apptsCol.where('appointmentDate', '==', dateStr)).catch(() => null)
          : Promise.resolve(null),
        canQueryCases
          ? readQuery(casesCol.where('followUpDate', '==', dateStr)).catch(() => null)
          : Promise.resolve(null),
      ]);

      const apptMap = new Map<string, AppointmentRecord>();
      for (const a of baseAppointments) {
        if (a?.appointmentId) apptMap.set(a.appointmentId, a);
      }
      if (apptQuerySnap && Array.isArray(apptQuerySnap.docs)) {
        for (const d of apptQuerySnap.docs) {
          const data = d.data() as AppointmentRecord | undefined;
          if (data?.appointmentId) {
            apptMap.set(data.appointmentId, data);
          }
        }
      }

      const caseMap = new Map<string, AnnapurnaCaseRecord>();
      for (const c of baseCases) {
        if (c?.caseId) caseMap.set(c.caseId, c);
      }
      if (caseQuerySnap && Array.isArray(caseQuerySnap.docs)) {
        for (const d of caseQuerySnap.docs) {
          const data = d.data() as AnnapurnaCaseRecord | undefined;
          if (data?.caseId) {
            caseMap.set(data.caseId, data);
          }
        }
      }

      const capData = (capSnap?.exists ? capSnap.data() : null) as AnnapurnaSlotLockOverlay | null;
      const slotLockData = (slotLockSnap?.exists ? slotLockSnap.data() : null) as AnnapurnaSlotLockEntry | null;
      const overlay: AnnapurnaSlotLockOverlay | null =
        capData || slotLockData
          ? {
              ...(capData || {}),
              ...(slotLockData && opts?.slotStartTime
                ? {
                    slotLocks: {
                      ...(capData?.slotLocks || {}),
                      [opts.slotStartTime]: slotLockData,
                    },
                  }
                : {}),
            }
          : null;

      return {
        appointments: Array.from(apptMap.values()),
        cases: Array.from(caseMap.values()),
        slotLockOverlay: overlay,
      };
    } catch {
      return { appointments: baseAppointments, cases: baseCases, slotLockOverlay: null };
    }
  };

  /**
   * Shared helper used by BOTH POST /api/annapurna/cases/:caseId/appointments
   * and POST /api/annapurna/cases so appointment creation and slot validation
   * share ONE authoritative implementation.
   */
  const prepareAnnapurnaCaseAppointment = async (params: {
    actor: ServerUser;
    caseId: string;
    beneficiaryName: string;
    guardianName?: string;
    mobile10: string;
    customerId?: string;
    totalFee?: number;
    appointmentDate: string;
    slotStartTime: string;
    remarks?: string;
    advanceBookingReason?: string;
    bookingNote?: string;
    nowIso?: string;
    precomputedSlotsInfo?: SlotsForDateResult;
    preAllocatedIds?: PreAllocatedCaseApptIds;
  }): Promise<PreparedCaseAppointmentBooking> => {
    if (!erpStore || !phase03Store) {
      throw new FirestorePersistenceError('Scheduler store unavailable.', 503, 'SCHEDULER_UNAVAILABLE');
    }
    const { actor, appointmentDate, slotStartTime, mobile10 } = params;
    const settings = erpStore.appointmentSettings;
    const canOverrideAdvance = hasMatrixPermission(actor, 'advanceBooking');
    const slotsInfo =
      params.precomputedSlotsInfo ||
      AnnapurnaCalendarEngine.buildSlotsForDate({
        dateStr: appointmentDate,
        schedulerSettings: settings,
        calendar: annapurnaStore.settings.calendar,
        existingAppointments: erpStore.appointments,
        caseFollowUpSlots: annapurnaStore.cases,
        ignoreAdvanceWindow: canOverrideAdvance,
      });

    if (slotsInfo.isClosed || !slotsInfo.isWorkingDay) {
      throw new FirestorePersistenceError(
        `Booking closed on ${appointmentDate} (${slotsInfo.closedReason || 'Non-working day'}).`,
        422,
        'DATE_CLOSED'
      );
    }
    if (slotsInfo.isPastDate) {
      throw new FirestorePersistenceError('Cannot book an appointment in the past.', 422, 'PAST_DATE');
    }
    if (slotsInfo.isBeyondAdvanceWindow) {
      if (!canOverrideAdvance) {
        throw new FirestorePersistenceError(
          `Slots beyond ${slotsInfo.advanceBookingDays} days need advance booking permission.`,
          403,
          'ADVANCE_BOOKING_FORBIDDEN'
        );
      }
      const cleanReason = sanitizeText(String(params.advanceBookingReason || '')).trim();
      if (cleanReason.length < 3) {
        throw new FirestorePersistenceError(
          `An advance booking reason (at least 3 characters) is required for bookings beyond ${slotsInfo.advanceBookingDays} days.`,
          422,
          'ADVANCE_BOOKING_REASON_REQUIRED'
        );
      }
    }

    const matchedSlot = slotsInfo.slots.find((s) => s.slotStartTime === slotStartTime);
    if (!matchedSlot) {
      throw new FirestorePersistenceError(
        `Invalid slot ${formatTime12h(slotStartTime)} on ${appointmentDate}.`,
        422,
        'INVALID_SLOT'
      );
    }
    if (slotsInfo.remainingCapacity <= 0) {
      throw new FirestorePersistenceError(
        `Daily capacity (${slotsInfo.dailyCapacity}/${slotsInfo.dailyCapacity}) reached for ${appointmentDate}.`,
        409,
        'DAILY_CAPACITY_FULL'
      );
    }
    const matchedSlotCapacity = Math.max(
      1,
      Number(matchedSlot.capacity ?? matchedSlot.maxCustomersPerSlot ?? slotsInfo.maxCustomersPerSlot) || 1
    );
    if (matchedSlot.status !== 'AVAILABLE' || matchedSlot.bookedCount >= matchedSlotCapacity) {
      throw new FirestorePersistenceError(
        'This slot just got full! Please pick another available slot.',
        409,
        'SLOT_UNAVAILABLE'
      );
    }

    const duplicateBooking = erpStore.appointments.find(
      (a) =>
        a.appointmentDate === appointmentDate &&
        a.mobile === mobile10 &&
        a.referenceNumber === params.caseId &&
        a.status !== 'Cancelled' &&
        a.status !== 'Rescheduled' &&
        a.status !== 'Completed'
    );
    if (duplicateBooking) {
      throw new FirestorePersistenceError(
        `Duplicate booking prevented: ${duplicateBooking.appointmentId} is already scheduled for ${params.caseId} on ${appointmentDate}.`,
        409,
        'DUPLICATE_APPOINTMENT'
      );
    }

    const prefix = phase03Store.globalConfig.prefixes.APPOINTMENT || 'MAP';
    const formattedAppointmentId =
      params.preAllocatedIds?.formattedAppointmentId ||
      (await phase03Store.docSequence.allocateNext('APPOINTMENT', prefix));
    const financialYear =
      params.preAllocatedIds?.financialYear || phase03Store.docSequence.getCurrentFinancialYear();
    const tokenAlloc =
      params.preAllocatedIds?.tokenAlloc || erpStore.allocateNextDailyToken(appointmentDate);
    const trackingToken = params.preAllocatedIds?.trackingToken || generateToken(18);
    const nowIso = params.nowIso || new Date().toISOString();
    const cleanAdvReason = sanitizeText(String(params.advanceBookingReason || '')).trim();

    const annapurnaSvc =
      erpStore.services.find((s) => /annapurna/i.test(s.name)) || erpStore.services[0];

    const auditHistory: AppointmentRecord['auditHistory'] = [
      {
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'BOOKED',
        newValue: `${appointmentDate} ${formatTime12h(matchedSlot.slotStartTime)} IST (${tokenAlloc.tokenNumber})`,
        notes: params.bookingNote || `Optional appointment booked from Annapurna Case ${params.caseId}`,
      },
    ];
    if (slotsInfo.isBeyondAdvanceWindow && cleanAdvReason) {
      auditHistory.push({
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'ADVANCE_BOOKING_OVERRIDE',
        newValue: `${appointmentDate} ${matchedSlot.label} IST (>${slotsInfo.advanceBookingDays}d limit)`,
        reason: cleanAdvReason,
        notes: `ADVANCE_BOOKING_OVERRIDE actor=${actor.userId} role=${actor.role} caseId=${params.caseId} customerId=${params.customerId || ''} date=${appointmentDate} slot=${matchedSlot.slotStartTime} (${matchedSlot.label}) window=${slotsInfo.advanceBookingDays}d reason=${cleanAdvReason}`,
      });
    }

    const apptRecord: AppointmentRecord = {
      id: erpStore.nextNumericId('appointment'),
      appointmentId: formattedAppointmentId,
      financialYear,
      tokenNumber: tokenAlloc.tokenNumber,
      tokenSequence: tokenAlloc.tokenSequence,
      bookingSource: 'Admin Created Booking',
      confirmationMode: settings.confirmationMode,
      status: 'Confirmed',
      serviceId: annapurnaSvc?.serviceId || 'ANNAPURNA_CASE',
      serviceCode: annapurnaSvc?.serviceCode || 'ANNAPURNA',
      serviceName: `Annapurna Yojana Case (${params.caseId})`,
      categoryName: annapurnaSvc?.categoryName || 'Annapurna Yojana',
      estimatedCharge: Number(params.totalFee || 0),
      appointmentDate,
      slotStartTime: matchedSlot.slotStartTime,
      slotEndTime: matchedSlot.slotEndTime,
      slotStartTimeDisplay: formatTime12h(matchedSlot.slotStartTime),
      slotEndTimeDisplay: formatTime12h(matchedSlot.slotEndTime),
      slotLabelDisplay: formatSlotRange12h(matchedSlot.slotStartTime, matchedSlot.slotEndTime),
      slotDurationMinutes: slotsInfo.slotDurationMinutes,
      customerName: params.beneficiaryName,
      fatherOrHusbandName: params.guardianName || undefined,
      mobile: mobile10,
      existingCustomerId: params.customerId,
      referenceNumber: params.caseId,
      remarks: params.remarks
        ? sanitizeText(String(params.remarks)).slice(0, 300)
        : `Case follow-up visit for ${params.caseId}`,
      otpVerified: false,
      assignedStaffId: actor.userId,
      assignedStaffName: actor.fullName,
      assignedCounterCode: null,
      trackingTokenHash: sha256(trackingToken),
      qrPayload: `?trackAppointment=${encodeURIComponent(formattedAppointmentId)}&token=${encodeURIComponent(trackingToken)}`,
      auditHistory,
      createdBy: actor.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return {
      apptRecord,
      matchedSlot,
      slotsInfo,
      isBeyondAdvanceWindow: slotsInfo.isBeyondAdvanceWindow,
      advanceBookingReason: cleanAdvReason,
      tokenAlloc,
    };
  };

  const applyConfirmedAppointmentToCase = (params: {
    targetCase: AnnapurnaCaseRecord;
    apptRecord: AppointmentRecord;
    matchedSlot: AnnapurnaSlotItem;
    appointmentDate: string;
    actor: ServerUser;
    nowIso: string;
    slotAutoSyncedAt?: string | null;
    isBeyondAdvanceWindow?: boolean;
    advanceBookingDays?: number;
    advanceBookingReason?: string;
    smsConsent?: boolean;
    whatsappConsent?: boolean;
    auditNote?: string;
    followUpId?: string;
  }): void => {
    const { targetCase, apptRecord, matchedSlot, appointmentDate, actor, nowIso } = params;
    if (params.smsConsent !== undefined) targetCase.smsConsentGranted = params.smsConsent;
    if (params.whatsappConsent !== undefined) targetCase.whatsappConsentGranted = params.whatsappConsent;
    targetCase.linkedAppointmentIds = targetCase.linkedAppointmentIds || [];
    if (!targetCase.linkedAppointmentIds.includes(apptRecord.appointmentId)) {
      targetCase.linkedAppointmentIds.push(apptRecord.appointmentId);
    }
    targetCase.followUpSlotId = buildFollowUpSlotKey(appointmentDate, matchedSlot.slotStartTime);
    targetCase.followUpSlotLabel = matchedSlot.label;
    targetCase.followUpAppointmentId = apptRecord.appointmentId;
    targetCase.followUpSlotStatus = 'CONFIRMED';
    targetCase.scheduledDate = appointmentDate;
    targetCase.followUpDate = targetCase.followUpDate || targetCase.nextFollowUpDate || appointmentDate;
    targetCase.nextFollowUpDate = targetCase.nextFollowUpDate || appointmentDate;
    targetCase.slotAutoSyncedAt = params.slotAutoSyncedAt || nowIso;
    if (params.isBeyondAdvanceWindow && params.advanceBookingReason) {
      targetCase.advanceBookingOverrideUsed = true;
      targetCase.advanceBookingReason = params.advanceBookingReason;
    }
    targetCase.updatedAt = nowIso;

    const apptAudit = annapurnaStore.appendAuditLog({
      timestamp: nowIso,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'APPOINTMENT_BOOKED',
      caseId: targetCase.caseId,
      note:
        params.auditNote ||
        `Booked follow-up appointment ${apptRecord.appointmentId} (${formatIsoDateDdMmYyyy(appointmentDate)} ${matchedSlot.label} IST)`,
    });
    targetCase.auditTrail.push(apptAudit);

    if (params.isBeyondAdvanceWindow && params.advanceBookingReason) {
      const windowDays = params.advanceBookingDays ?? 14;
      const slotDesc = `${matchedSlot.slotStartTime} (${matchedSlot.label})`;
      const advAudit = annapurnaStore.appendAuditLog({
        timestamp: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'ADVANCE_BOOKING_OVERRIDE',
        caseId: targetCase.caseId,
        reason: params.advanceBookingReason,
        afterValues: {
          actor: actor.userId,
          role: actor.role,
          caseId: targetCase.caseId,
          customerId: targetCase.customerId || null,
          date: appointmentDate,
          slot: slotDesc,
          reason: params.advanceBookingReason,
          window: windowDays,
        },
        note: `ADVANCE_BOOKING_OVERRIDE actor=${actor.userId} role=${actor.role} caseId=${targetCase.caseId} customerId=${targetCase.customerId || ''} date=${appointmentDate} slot=${slotDesc} window=${windowDays}d reason=${params.advanceBookingReason}`,
      });
      advAudit.customerId = targetCase.customerId;
      advAudit.date = appointmentDate;
      advAudit.slot = slotDesc;
      advAudit.window = windowDays;
      targetCase.auditTrail.push(advAudit);
    }

    if (params.followUpId) {
      const fup = annapurnaStore.followUps.find((f) => f.followUpId === String(params.followUpId));
      if (fup) {
        fup.linkedAppointmentId = apptRecord.appointmentId;
        fup.scheduledDate = appointmentDate;
        fup.updatedAt = nowIso;
      }
    }
  };

  const dispatchPendingSlotAdminManagerAlert = async (params: {
    caseRecord: AnnapurnaCaseRecord;
    followUpDate: string;
    reason: string;
    actorUserId: string;
    nowIso: string;
  }): Promise<void> => {
    if (!erpStore) return;
    const notifNum = erpStore.nextNumericId('notif');
    const notifId = `NOTIF-${Date.now()}-${notifNum}`;
    const dispatch: ErpNotificationDispatch = {
      id: notifNum,
      notificationId: notifId,
      applicationNo: params.caseRecord.caseId,
      customerId: 'ADMIN_MANAGER',
      channel: 'DASHBOARD',
      eventKey: 'ANNAPURNA_SLOT_PENDING_ALLOCATION',
      recipient: 'ADMIN_MANAGER',
      messagePreview: `Annapurna case ${params.caseRecord.caseId} (${params.caseRecord.beneficiaryName}) saved with follow-up date ${formatIsoDateDdMmYyyy(params.followUpDate)} without slot booking (${params.reason}). Admin/Manager allocation required.`,
      consentChecked: true,
      consentGranted: true,
      status: 'Delivered (Internal)',
      statusReason: 'Pending follow-up slot allocation requires Admin/Manager review',
      isRead: false,
      readAt: null,
      createdBy: params.actorUserId,
      createdAt: params.nowIso,
    };
    erpStore.notifications.unshift(dispatch);
    if (!isTestRuntimeWithoutEmulator() && getFirebaseAdminFirestore()) {
      await syncNotificationToFirebase({
        ...dispatch,
        notificationId: notifId,
      }).catch((err) => logSafeFirestoreSyncError('notifications/annapurna-pending-slot', err));
    }
  };

  const persistAuxSettingsIfPossible = async () => {
    if (isTestRuntimeWithoutEmulator()) return;
    const db = getFirebaseAdminFirestore();
    if (!db) return;
    const snap = annapurnaStore.exportSnapshot();
    await db
      .collection('masterSettings')
      .doc('annapurnaSettings')
      .set(stripUndefinedDeep({ settings: snap.settings }) as Record<string, unknown>);
    await db
      .collection('masterSettings')
      .doc('annapurnaCaseAux')
      .set(
        stripUndefinedDeep({
          references: snap.references || [],
          followUps: snap.followUps || [],
          auditLogs: snap.auditLogs || [],
        }) as Record<string, unknown>
      );
  };

  const ensureWbsedclRemovedFromDefaultSettings = (persistIfChanged = false): boolean => {
    if (annapurnaStore.settings.wbsedclRemovedFromDefaults) return false;
    if (!Array.isArray(annapurnaStore.settings.departments)) {
      annapurnaStore.settings.departments = [];
    }
    const beforeCount = annapurnaStore.settings.departments.length;
    annapurnaStore.settings.departments = annapurnaStore.settings.departments.filter(
      (d) => !isWbsedclDepartment(d.code) && !isWbsedclDepartment(d.name)
    );
    const didChange = annapurnaStore.settings.departments.length !== beforeCount;
    annapurnaStore.settings.wbsedclDepartmentMigrated = false;
    annapurnaStore.settings.wbsedclRemovedFromDefaults = true;
    if (didChange && persistIfChanged) {
      void persistAuxSettingsIfPossible().catch(() => {});
      onPersistRuntime?.();
    }
    return didChange;
  };

  const ensureWcdSocialWelfareDepartmentMerged = (persistIfChanged = false): boolean => {
    if (annapurnaStore.settings.wcdSocialWelfareMerged) return false;
    if (!Array.isArray(annapurnaStore.settings.departments)) {
      annapurnaStore.settings.departments = [];
    }
    const { departments: mergedList, changed } = mergeWcdAndSocialWelfareDepartments(
      annapurnaStore.settings.departments
    );
    let didChange = changed;
    annapurnaStore.settings.departments = mergedList;

    const hasMerged = annapurnaStore.settings.departments.some(
      (d) => normalizePortalDepartmentScope(d.code) === MERGED_WCD_SWM_DEPT_CODE
    );
    if (!hasMerged) {
      const maxOrder = annapurnaStore.settings.departments.reduce(
        (max, d) => Math.max(max, Number(d.displayOrder) || 0),
        0
      );
      annapurnaStore.settings.departments.push({
        code: MERGED_WCD_SWM_DEPT_CODE,
        name: MERGED_WCD_SWM_DEPT_NAME,
        contactMethods: [
          'Official Email',
          'Department Portal',
          'District Office Mail',
          'Block Office Submission',
        ],
        defaultFollowUpIntervalDays: 10,
        defaultRecipientEmail: '',
        active: true,
        displayOrder: maxOrder + 1,
        updatedAt: new Date().toISOString(),
      });
      didChange = true;
    }

    annapurnaStore.settings.wcdSocialWelfareMerged = true;
    if (didChange && persistIfChanged) {
      void persistAuxSettingsIfPossible().catch(() => {});
      onPersistRuntime?.();
    }
    return didChange;
  };

  // Run settings migrations once on route initialization
  ensureWbsedclRemovedFromDefaultSettings(false);
  ensureWcdSocialWelfareDepartmentMerged(false);

  const isValidOptionalEmail = (email: string): boolean => {
    if (!email) return true;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  };

  const validatePortalReferencesInput = (
    rawInput: unknown,
    options?: {
      fallbackRefNo?: unknown;
      fallbackScope?: unknown;
      excludeCaseId?: string;
    }
  ):
    | { ok: true; portalReferences: AnnapurnaPortalReference[] }
    | { ok: false; status: number; code: string; message: string } => {
    ensureWbsedclRemovedFromDefaultSettings(false);
    ensureWcdSocialWelfareDepartmentMerged(false);
    const activeDeptCodes = new Set(
      filterSelectableAnnapurnaPortalDepartments(annapurnaStore.settings.departments || [])
        .map((d) => normalizePortalDepartmentScope(d.code))
        .filter(Boolean)
    );
    const isValidScope = (scope: string): boolean => {
      if (!scope || scope === 'GEN' || scope === 'NONE' || isWbsedclDepartment(scope)) return false;
      return scope === 'CITIZEN_PORTAL' || activeDeptCodes.has(scope);
    };

    const result: AnnapurnaPortalReference[] = [];
    const seenPairs = new Set<string>();

    if (Array.isArray(rawInput)) {
      for (const item of rawInput) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const rawScope = sanitizeText(String(row.scope ?? '')).trim().toUpperCase().slice(0, 40);
        const scope = normalizePortalDepartmentScope(rawScope);
        const refNo = sanitizeText(String(row.refNo ?? '')).trim().slice(0, 80);

        const isWcdMailRow = isWcdSocialWelfareDepartment(scope);
        const recipientEmail = isWcdMailRow
          ? sanitizeText(String(row.recipientEmail ?? '')).trim().slice(0, 160)
          : '';
        const mailSubject = isWcdMailRow
          ? sanitizeText(String(row.mailSubject ?? '')).trim().slice(0, 240)
          : '';
        const rawMailStatus = isWcdMailRow
          ? String(row.mailStatus ?? '').trim().toUpperCase()
          : '';
        const mailStatus =
          rawMailStatus === 'SENT' || rawMailStatus === 'LOGGED' || rawMailStatus === 'DRAFT'
            ? (rawMailStatus as 'SENT' | 'LOGGED' | 'DRAFT')
            : undefined;
        const mailSentAt = isWcdMailRow
          ? sanitizeText(String(row.mailSentAt ?? '')).trim().slice(0, 64)
          : '';
        const mailLoggedBy = isWcdMailRow
          ? sanitizeText(String(row.mailLoggedBy ?? '')).trim().slice(0, 64)
          : '';
        const rawDelivery = isWcdMailRow
          ? String(row.mailDeliveryMethod ?? '').trim().toUpperCase()
          : '';
        const mailDeliveryMethod =
          rawDelivery === 'MAILTO' ||
          rawDelivery === 'EMAIL_SERVICE' ||
          rawDelivery === 'MANUAL_LOG'
            ? (rawDelivery as 'MAILTO' | 'EMAIL_SERVICE' | 'MANUAL_LOG')
            : undefined;

        const hasLoggedMailPayload =
          isWcdMailRow &&
          Boolean(mailSubject || mailSentAt || mailStatus === 'SENT' || mailStatus === 'LOGGED');

        if (!rawScope && !refNo && !hasLoggedMailPayload) {
          continue; // ignore fully empty row
        }
        if (refNo && !rawScope) {
          return {
            ok: false,
            status: 422,
            code: 'PORTAL_SCOPE_REQUIRED',
            message: `Portal / Dept Scope is required for Reference Number "${refNo}".`,
          };
        }
        if (!refNo && !hasLoggedMailPayload) {
          continue; // empty optional row with no refNo and no mail action
        }
        if (!isValidScope(scope)) {
          return {
            ok: false,
            status: 422,
            code: 'INVALID_PORTAL_SCOPE',
            message: `Invalid or archived Portal / Dept Scope "${rawScope || scope}".`,
          };
        }
        if (isWcdMailRow && recipientEmail && !isValidOptionalEmail(recipientEmail)) {
          return {
            ok: false,
            status: 422,
            code: 'INVALID_RECIPIENT_EMAIL',
            message: `Invalid Recipient Department Email "${recipientEmail}".`,
          };
        }

        if (refNo) {
          const pairKey = `${scope}::${refNo.toUpperCase()}`;
          if (seenPairs.has(pairKey)) {
            return {
              ok: false,
              status: 409,
              code: 'DUPLICATE_REFERENCE_NO',
              message: `Duplicate Portal / Department Reference Number "${refNo}" under ${scope} in the same submission.`,
            };
          }
          seenPairs.add(pairKey);

          const conflict = checkUniqueDepartmentReference(
            scope,
            refNo,
            undefined,
            options?.excludeCaseId
          );
          if (conflict) {
            return {
              ok: false,
              status: 409,
              code: 'DUPLICATE_REFERENCE_NO',
              message: `Duplicate Citizen Portal / Department Reference Number "${refNo}" under ${scope} (Case ${conflict.caseId}).`,
            };
          }
        }

        const effectiveMailStatus = isWcdMailRow
          ? mailStatus || (mailSentAt ? 'LOGGED' : mailSubject || recipientEmail ? 'DRAFT' : undefined)
          : undefined;

        result.push({
          scope,
          refNo,
          ...(isWcdMailRow && recipientEmail ? { recipientEmail } : {}),
          ...(isWcdMailRow && mailSubject ? { mailSubject } : {}),
          ...(isWcdMailRow && effectiveMailStatus ? { mailStatus: effectiveMailStatus } : {}),
          ...(isWcdMailRow && mailSentAt ? { mailSentAt } : {}),
          ...(isWcdMailRow && mailLoggedBy ? { mailLoggedBy } : {}),
          ...(isWcdMailRow && mailDeliveryMethod ? { mailDeliveryMethod } : {}),
        });
      }
      return { ok: true, portalReferences: result };
    }

    const legacyRefNo = options?.fallbackRefNo
      ? sanitizeText(String(options.fallbackRefNo)).trim().slice(0, 80)
      : '';
    const legacyScope = options?.fallbackScope
      ? normalizePortalDepartmentScope(sanitizeText(String(options.fallbackScope)).slice(0, 40))
      : 'CITIZEN_PORTAL';
    if (legacyRefNo) {
      if (!isValidScope(legacyScope)) {
        return {
          ok: false,
          status: 422,
          code: 'INVALID_PORTAL_SCOPE',
          message: `Invalid or archived Portal / Dept Scope "${legacyScope}".`,
        };
      }
      const conflict = checkUniqueDepartmentReference(
        legacyScope,
        legacyRefNo,
        undefined,
        options?.excludeCaseId
      );
      if (conflict) {
        return {
          ok: false,
          status: 409,
          code: 'DUPLICATE_REFERENCE_NO',
          message: `Duplicate Citizen Portal / Department Reference Number "${legacyRefNo}" under ${legacyScope} (Case ${conflict.caseId}).`,
        };
      }
      result.push({ scope: legacyScope, refNo: legacyRefNo });
    }
    return { ok: true, portalReferences: result };
  };

  // =========================================================================
  // 1. SUMMARY & CASE DIRECTORY
  // =========================================================================
  app.get('/api/annapurna/summary', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) {
      return fail(res, 'Forbidden: insufficient permission to view Annapurna Yojana summary.', 403);
    }
    if (actor.role === 'CUSTOMER') {
      const ownCases = annapurnaStore.cases.filter(
        (c) => !c.isArchived && resolveCustomerOwnershipFilter(actor, c)
      );
      return ok(res, {
        totalCases: ownCases.length,
        approvedCount: ownCases.filter((c) => ['Verified', 'Approved', 'Disbursed', 'Completed', 'Payment Released'].includes(c.status)).length,
        disbursedCount: ownCases.filter((c) => ['Disbursed', 'Completed', 'Payment Released'].includes(c.status)).length,
        totalDisbursedAmount: ownCases.reduce(
          (sum, c) => sum + c.trancheHistory.reduce((s, t) => s + Number(t.amount || 0), 0),
          0
        ),
      });
    }
    return ok(res, annapurnaStore.getSummary(AnnapurnaCalendarEngine.getTodayIstDate()));
  });

  app.get('/api/annapurna/cases', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) {
      return fail(res, 'Forbidden: insufficient permission to view Annapurna Yojana cases.', 403);
    }
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const categoryParam = typeof req.query.rationCardCategory === 'string' ? req.query.rationCardCategory.trim() : '';
    const includeArchived = req.query.includeArchived === 'true';

    const items = annapurnaStore.cases
      .filter((c) => includeArchived || !c.isArchived)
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
          (c.customerId || '').toLowerCase().includes(q) ||
          (c.portalClaimRefNo || '').toLowerCase().includes(q) ||
          (c.portalClaimDepartmentCode || '').toLowerCase().includes(q) ||
          (isWcdSocialWelfareDepartment(c.portalClaimDepartmentCode) &&
            (MERGED_WCD_SWM_DEPT_NAME.toLowerCase().includes(q) ||
              'women & child development'.includes(q) ||
              'social welfare mail'.includes(q))) ||
          (Array.isArray(c.portalReferences) &&
            c.portalReferences.some(
              (pr) =>
                String(pr.refNo || '').toLowerCase().includes(q) ||
                String(pr.scope || '').toLowerCase().includes(q) ||
                String(pr.recipientEmail || '').toLowerCase().includes(q) ||
                String(pr.mailSubject || '').toLowerCase().includes(q) ||
                (isWcdSocialWelfareDepartment(pr.scope) &&
                  (MERGED_WCD_SWM_DEPT_NAME.toLowerCase().includes(q) ||
                    'women & child development'.includes(q) ||
                    'social welfare mail'.includes(q)))
            ))
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((c) => projectCaseForActor(c, actor));

    return ok(res, items);
  });

  // =========================================================================
  // 2. EXISTING CUSTOMER SEARCH (NO DUPLICATE CUSTOMER CREATION)
  // =========================================================================
  app.get('/api/annapurna/customers/search', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW') || actor.role === 'CUSTOMER') {
      return fail(res, 'Forbidden: staff/operator access required to search customers.', 403);
    }
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const list = (erpStore?.customers || [])
      .filter((c) => !c.deletedAt && !c.isArchived)
      .filter((c) => {
        if (!q) return true;
        const guardian = resolveGuardianNameFromCustomer(c).toLowerCase();
        const villageWard = resolveVillageWardFromCustomer(c).toLowerCase();
        const blockMun = resolveCustomerBlockFromMaster(c).blockMunicipality.toLowerCase();
        return (
          c.customerId.toLowerCase().includes(q) ||
          c.fullName.toLowerCase().includes(q) ||
          guardian.includes(q) ||
          c.mobile.toLowerCase().includes(q) ||
          (c.whatsapp || '').toLowerCase().includes(q) ||
          villageWard.includes(q) ||
          blockMun.includes(q) ||
          (c.district || '').toLowerCase().includes(q) ||
          (c.pinCode || '').toLowerCase().includes(q) ||
          (c.presentAddress || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) =>
        String(b.updatedAt || b.createdAt || '').localeCompare(
          String(a.updatedAt || a.createdAt || '')
        )
      )
      .slice(0, 50)
      .map((c) => {
        const smsConsent = Boolean(
          c.consents?.find((cn) => cn.category === 'SMS_CONSENT')?.granted
        );
        const whatsappConsent = Boolean(
          c.consents?.find((cn) => cn.category === 'WHATSAPP_CONSENT')?.granted
        );
        const mobile10 = String(c.mobile || c.whatsapp || '').replace(/\D/g, '').slice(-10);
        const whatsapp10 = String(c.whatsapp || '').replace(/\D/g, '').slice(-10);
        const aadhaarLast4 = resolveCustomerAadhaarLast4(c);
        const aadhaarMasked = formatSpaceMaskedAadhaar(aadhaarLast4);
        const panMasked = resolveCustomerPanMasked(c);
        const duplicateCases = findDuplicateCases({
          customerId: c.customerId,
          mobile: mobile10,
        });
        const resolvedBlock = resolveCustomerBlockFromMaster(c);
        const resolvedWard = resolveCustomerWardInfo(c);
        return {
          customerId: c.customerId,
          customerDocId: c.customerId, // Firestore doc ID in erp_customers / customers
          fullName: c.fullName,
          guardianName: resolveGuardianNameFromCustomer(c),
          mobile: mobile10,
          whatsapp: whatsapp10,
          panMasked,
          aadhaarMasked,
          village: resolveVillageWardFromCustomer(c),
          ...(resolvedBlock.areaType ? { areaType: resolvedBlock.areaType } : {}),
          ...(resolvedBlock.blockMunicipalityId
            ? { blockMunicipalityId: resolvedBlock.blockMunicipalityId }
            : {}),
          blockMunicipality: resolvedBlock.blockMunicipality,
          wardId: resolvedWard.wardId,
          wardNo: resolvedWard.wardNo,
          district: sanitizeText(String(c.district || '')).trim(),
          pinCode: String(c.pinCode || '').replace(/\D/g, '').slice(0, 6),
          country: sanitizeText(String(c.country || '')).trim(),
          aadhaarLast4,
          smsConsent,
          whatsappConsent,
          updatedAt: c.updatedAt,
          duplicateCases,
        };
      });

    return ok(res, list);
  });

  // =========================================================================
  // 3. DUPLICATE WARNING CHECK
  // =========================================================================
  app.post('/api/annapurna/cases/check-duplicate', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW') || actor.role === 'CUSTOMER') {
      return fail(res, 'Forbidden.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const matches = findDuplicateCases({
      customerId: typeof body.customerId === 'string' ? body.customerId : undefined,
      rationCardNumber: typeof body.rationCardNumber === 'string' ? body.rationCardNumber : undefined,
      mobile: typeof body.mobile === 'string' ? body.mobile : undefined,
      excludeCaseId: typeof body.excludeCaseId === 'string' ? body.excludeCaseId : undefined,
    });
    return ok(res, {
      hasDuplicates: matches.length > 0,
      canOverride: hasMatrixPermission(actor, 'duplicateOverride'),
      matches,
    });
  });

  // =========================================================================
  // 4. CREATE CASE (ATOMIC FY COUNTER + TRANSACTION + AUDIT)
  // =========================================================================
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

    const isCaseManagementMode = body.caseFormMode === 'CASE_MANAGEMENT' || Boolean(body.customerId);
    const settings = annapurnaStore.settings;

    const linkedCustomer = body.customerId
      ? findCustomerRecord(String(body.customerId))
      : undefined;

    if (body.caseFormMode === 'CASE_MANAGEMENT' && !linkedCustomer) {
      return fail(res, 'Select an existing Customer from Customer Search (Customer ID required).', 422);
    }

    const beneficiaryName = sanitizeText(
      String(body.beneficiaryName || linkedCustomer?.fullName || '')
    ).trim();
    const guardianName = sanitizeText(
      String(body.guardianName ?? resolveGuardianNameFromCustomer(linkedCustomer))
    ).trim();
    const mobileRaw = sanitizeText(
      String(body.mobile || linkedCustomer?.mobile || linkedCustomer?.whatsapp || '')
    ).replace(/\D/g, '');
    const rationCardNumber = sanitizeText(String(body.rationCardNumber || ''))
      .toUpperCase()
      .replace(/[^A-Z0-9/-]/g, '')
      .trim();
    const pinCode = sanitizeText(String(body.pinCode ?? linkedCustomer?.pinCode ?? ''))
      .replace(/\D/g, '')
      .slice(0, 6);

    if (!beneficiaryName || beneficiaryName.length < 2) {
      return fail(res, 'Beneficiary full name is required.', 422);
    }
    if (mobileRaw.length < 10) {
      return fail(res, 'Valid 10-digit beneficiary mobile number is required.', 422);
    }
    if (isCaseManagementMode && pinCode && !/^\d{6}$/.test(pinCode)) {
      return fail(res, 'PIN Code must be a valid 6-digit number.', 422);
    }

    if (isCaseManagementMode) {
      if (settings.rationCardMode === 'MANDATORY' && (!rationCardNumber || rationCardNumber.length < 4)) {
        return fail(res, 'Ration Card Number is mandatory per Admin Settings.', 422);
      }
      if (settings.rationCardMode === 'HIDDEN' && rationCardNumber) {
        return fail(res, 'Ration Card field is currently hidden by Admin Settings.', 422);
      }
    } else if (!rationCardNumber || rationCardNumber.length < 5) {
      return fail(res, 'Valid Ration Card Number is required.', 422);
    }

    // Strict financial validation: reject negative numbers; zero hardcoded defaults
    const rawServiceCharge =
      body.serviceCharge === undefined || body.serviceCharge === null || body.serviceCharge === ''
        ? settings.defaultServiceCharge ?? null
        : Number(body.serviceCharge);
    const rawGovtFee =
      body.govtFee === undefined || body.govtFee === null || body.govtFee === ''
        ? settings.defaultGovtFee ?? null
        : Number(body.govtFee);

    if (rawServiceCharge !== null && (!Number.isFinite(rawServiceCharge) || rawServiceCharge < 0)) {
      return fail(res, 'CSC Service Charge cannot be negative.', 422);
    }
    if (rawGovtFee !== null && (!Number.isFinite(rawGovtFee) || rawGovtFee < 0)) {
      return fail(res, 'Government Fee cannot be negative.', 422);
    }

    const serviceChargeNum = rawServiceCharge === null ? 0 : Math.round(rawServiceCharge * 100) / 100;
    const govtFeeNum = rawGovtFee === null ? 0 : Math.round(rawGovtFee * 100) / 100;
    const totalFee = Math.round((serviceChargeNum + govtFeeNum) * 100) / 100;
    const paidAmount = Math.max(0, Math.min(totalFee, Number(body.paidAmount || 0) || 0));

    const categoryRaw = String(
      body.rationCardCategory || (isCaseManagementMode ? 'PHH' : 'Annapurna')
    ).trim() as RationCardCategory;
    if (
      isCaseManagementMode &&
      !CASE_MANAGEMENT_RATION_CATEGORIES.includes(categoryRaw as CaseManagementRationCategory)
    ) {
      return fail(res, 'Ration Card Category must be PHH, AAY, SPHH, RKSY-I, or RKSY-II.', 422);
    }
    const rationCardCategory: RationCardCategory = RATION_CARD_CATEGORIES.includes(categoryRaw)
      ? categoryRaw
      : isCaseManagementMode
        ? 'PHH'
        : 'Annapurna';

    const portalValidation = validatePortalReferencesInput(body.portalReferences, {
      fallbackRefNo: body.portalClaimRefNo,
      fallbackScope: body.portalClaimDepartmentCode,
    });
    if (!portalValidation.ok) {
      return fail(res, portalValidation.message, portalValidation.status, portalValidation.code);
    }
    const validatedPortalRefs = portalValidation.portalReferences;
    const latestPortalRef =
      [...validatedPortalRefs].reverse().find((r) => Boolean(r.refNo)) ||
      (validatedPortalRefs.length > 0
        ? validatedPortalRefs[validatedPortalRefs.length - 1]
        : undefined);
    const portalClaimRefNo = latestPortalRef?.refNo || undefined;
    const portalClaimDepartmentCode = latestPortalRef?.refNo ? latestPortalRef.scope : undefined;

    const todayIstForFollowUp = AnnapurnaCalendarEngine.getTodayIstDate();
    const hasIntervalInput =
      body.followUpIntervalDays !== undefined &&
      body.followUpIntervalDays !== null &&
      body.followUpIntervalDays !== '';
    const manualFollowUpDateRaw =
      typeof body.nextFollowUpDate === 'string' ? sanitizeText(body.nextFollowUpDate).trim() : '';
    const followUpStartAnchor =
      typeof body.followUpStartingDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(body.followUpStartingDate.trim())
        ? body.followUpStartingDate.trim()
        : todayIstForFollowUp;

    let resolvedFollowUpIntervalDays: number | null | undefined = undefined;
    let resolvedNextFollowUpDate: string | null | undefined = undefined;
    let pendingFollowUpCalc:
      | {
          startingDate: string;
          intervalDays: number;
          scheduledDate: string;
          originalComputedDate: string;
          shiftReason: string | null;
        }
      | null = null;

    if (hasIntervalInput) {
      const intervalNum = Number(body.followUpIntervalDays);
      if (!Number.isFinite(intervalNum) || !Number.isInteger(intervalNum) || intervalNum < 0 || intervalNum > 3650) {
        return fail(res, 'Follow-up interval days must be a valid non-negative integer.', 422);
      }
      const calc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
        followUpStartAnchor,
        intervalNum,
        getEffectiveSchedulerSettings(),
        annapurnaStore.settings.calendar
      );
      resolvedFollowUpIntervalDays = intervalNum;
      resolvedNextFollowUpDate = calc.scheduledDate;
      pendingFollowUpCalc = {
        startingDate: followUpStartAnchor,
        intervalDays: intervalNum,
        scheduledDate: calc.scheduledDate,
        originalComputedDate: calc.originalComputedDate,
        shiftReason: calc.shiftReason,
      };
    } else if (manualFollowUpDateRaw) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(manualFollowUpDateRaw)) {
        return fail(res, 'Next Follow-up Date must be YYYY-MM-DD.', 422);
      }
      if (manualFollowUpDateRaw < todayIstForFollowUp) {
        return fail(res, 'Next Follow-up Date cannot be in the past.', 422, 'PAST_FOLLOWUP_DATE');
      }
      const calc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
        manualFollowUpDateRaw,
        0,
        getEffectiveSchedulerSettings(),
        annapurnaStore.settings.calendar
      );
      resolvedFollowUpIntervalDays = null;
      resolvedNextFollowUpDate = calc.scheduledDate;
      pendingFollowUpCalc = {
        startingDate: manualFollowUpDateRaw,
        intervalDays: 0,
        scheduledDate: calc.scheduledDate,
        originalComputedDate: calc.originalComputedDate,
        shiftReason: calc.shiftReason,
      };
    }

    const rawFollowUpSlotMode = sanitizeText(String(body.followUpSlotMode || '')).trim().toUpperCase();
    const rawFollowUpSlotId = typeof body.followUpSlotId === 'string' ? sanitizeText(body.followUpSlotId).trim() : '';
    const parsedSlotKey = parseFollowUpSlotKey(rawFollowUpSlotId);
    const rawFollowUpSlotStart = normalizeTimeTo24h(
      String(body.followUpSlotStartTime || parsedSlotKey?.slotStartTime || '')
    ) || '';
    const hasExplicitSlotBookingPayload =
      body.followUpSlotMode !== undefined ||
      body.followUpSlotStartTime !== undefined ||
      body.followUpSlotId !== undefined;
    const requestedSlotMode: 'AUTO' | 'MANUAL' | 'NONE' =
      rawFollowUpSlotMode === 'NONE'
        ? 'NONE'
        : rawFollowUpSlotMode === 'MANUAL' || (rawFollowUpSlotMode !== 'AUTO' && rawFollowUpSlotStart)
          ? 'MANUAL'
          : 'AUTO';
    if (requestedSlotMode === 'MANUAL' && !rawFollowUpSlotStart) {
      return fail(res, 'Select a valid time slot (12-hour AM/PM IST) for manual follow-up slot booking.', 422);
    }
    const advanceBookingReasonInput = sanitizeText(String(body.advanceBookingReason || '')).trim().slice(0, 300);
    const slotAutoSyncedAtInput =
      typeof body.slotAutoSyncedAt === 'string' && !Number.isNaN(Date.parse(body.slotAutoSyncedAt))
        ? new Date(body.slotAutoSyncedAt).toISOString()
        : null;

    const requestedStatusRaw = String(
      body.status || (isCaseManagementMode ? 'New Application' : 'Submitted')
    ).trim() as AnnapurnaCaseStatus;
    const validStatusLabels = new Set<string>([
      ...ALL_ANNAPURNA_CASE_STATUSES,
      ...settings.statuses.filter((s) => s.active && !s.archivedAt).map((s) => s.label),
    ]);
    if (!validStatusLabels.has(requestedStatusRaw)) {
      return fail(res, `Invalid application status "${requestedStatusRaw}".`, 422);
    }

    const now = new Date().toISOString();
    const fy = getCurrentFinancialYearIst();
    const mobile10 = mobileRaw.slice(-10);
    const mobile = isCaseManagementMode ? mobile10 : `+91${mobile10}`;
    const duplicateOverride = Boolean(body.duplicateOverride);
    const duplicateOverrideReason = sanitizeText(String(body.duplicateOverrideReason || '')).trim();

    let record: AnnapurnaCaseRecord | null = null;
    let pendingAllocationAlertParams: { followUpDate: string; reason: string } | null = null;

    try {
      const { duplicate: idempReplay, result: persistedRecord } = await executeIdempotentMutation({
        req,
        res,
        scope: 'annapurna:cases:create',
        actorUserId: actor.userId,
        run: async () =>
          annapurnaStore.runAtomic(async () => {
            // Re-check duplicates inside atomic mutex / Firestore transaction
            const dupMatches = findDuplicateCases({
              customerId: linkedCustomer?.customerId || (body.customerId ? String(body.customerId) : undefined),
              rationCardNumber,
              mobile: mobile10,
            });
            if (dupMatches.length > 0) {
              if (!duplicateOverride) {
                throw {
                  httpStatus: 409,
                  code: 'DUPLICATE_CASE_WARNING',
                  message: `Duplicate active/matching case detected (${dupMatches.map((m) => m.caseId).join(', ')}).`,
                  extra: { matches: dupMatches },
                };
              }
              if (!hasMatrixPermission(actor, 'duplicateOverride')) {
                throw {
                  httpStatus: 403,
                  code: 'DUPLICATE_OVERRIDE_FORBIDDEN',
                  message: 'Forbidden: your role is not authorized to override duplicate Annapurna cases.',
                };
              }
              if (!duplicateOverrideReason || duplicateOverrideReason.length < 3) {
                throw {
                  httpStatus: 422,
                  code: 'DUPLICATE_OVERRIDE_REASON_REQUIRED',
                  message: 'A clear reason is mandatory to override a duplicate Case warning.',
                };
              }
            }

            const firestore = !isTestRuntimeWithoutEmulator() ? getFirebaseAdminFirestore() : null;
            let caseId = '';

            const buildRecordWithCaseId = (allocatedId: string): AnnapurnaCaseRecord => {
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

              const remarksText = body.remarks ? sanitizeText(String(body.remarks)).slice(0, 500) : '';
              const customerMasterBlock = resolveCustomerBlockFromMaster(linkedCustomer);
              const customerWard = resolveCustomerWardInfo(linkedCustomer);
              const customerAadhaarLast4 = resolveCustomerAadhaarLast4(linkedCustomer);
              const customerAadhaarMasked = formatSpaceMaskedAadhaar(customerAadhaarLast4);
              const customerPanMasked = resolveCustomerPanMasked(linkedCustomer);
              const customerMobile10 = linkedCustomer
                ? String(linkedCustomer.mobile || linkedCustomer.whatsapp || '').replace(/\D/g, '').slice(-10)
                : '';
              const customerWhatsapp10 = linkedCustomer
                ? String(linkedCustomer.whatsapp || '').replace(/\D/g, '').slice(-10)
                : '';
              const customerCountry = linkedCustomer
                ? sanitizeText(String(linkedCustomer.country || '')).trim()
                : '';
              const snapshot = linkedCustomer
                ? {
                    temporaryApplicationId: allocatedId,
                    customerId: linkedCustomer.customerId,
                    customerDocId: linkedCustomer.customerId,
                    fullName: linkedCustomer.fullName,
                    fatherOrHusbandName: resolveGuardianNameFromCustomer(linkedCustomer),
                    mobile: customerMobile10,
                    whatsapp: customerWhatsapp10,
                    whatsappSameAsMobile: Boolean(
                      customerWhatsapp10 && customerMobile10 && customerWhatsapp10 === customerMobile10
                    ),
                    aadhaarMasked: customerAadhaarMasked,
                    panMasked: customerPanMasked,
                    village: resolveVillageWardFromCustomer(linkedCustomer),
                    ...(customerMasterBlock.areaType ? { areaType: customerMasterBlock.areaType } : {}),
                    ...(customerMasterBlock.blockMunicipalityId
                      ? { blockMunicipalityId: customerMasterBlock.blockMunicipalityId }
                      : {}),
                    blockMunicipality: customerMasterBlock.blockMunicipality,
                    wardId: customerWard.wardId,
                    wardNo: customerWard.wardNo,
                    district: sanitizeText(String(linkedCustomer.district || '')).trim(),
                    pinCode: String(linkedCustomer.pinCode || '').replace(/\D/g, '').slice(0, 6),
                    country: customerCountry,
                    smsConsent: Boolean(
                      linkedCustomer.consents?.find((cn) => cn.category === 'SMS_CONSENT')?.granted
                    ),
                    whatsappConsent: Boolean(
                      linkedCustomer.consents?.find((cn) => cn.category === 'WHATSAPP_CONSENT')?.granted
                    ),
                    customerUpdatedAt: linkedCustomer.updatedAt,
                    capturedAt: now,
                    snapshotAt: now,
                  }
                : undefined;

              const caseWhatsappDigits =
                typeof body.whatsapp === 'string'
                  ? body.whatsapp.replace(/\D/g, '').slice(-10)
                  : customerWhatsapp10;
              const caseWhatsappSameAsMobile =
                body.whatsappSameAsMobile !== undefined
                  ? Boolean(body.whatsappSameAsMobile)
                  : Boolean(
                      caseWhatsappDigits &&
                        mobileRaw.slice(-10) &&
                        caseWhatsappDigits === mobileRaw.slice(-10)
                    );
              const casePanMasked = linkedCustomer
                ? customerPanMasked || undefined
                : body.panMasked
                  ? maskPanNumber(body.panMasked) || undefined
                  : undefined;
              const caseWardId =
                typeof body.wardId === 'string'
                  ? sanitizeText(body.wardId).trim().slice(0, 80) || undefined
                  : customerWard.wardId || undefined;
              const caseWardNo =
                typeof body.wardNo === 'string'
                  ? sanitizeText(body.wardNo).trim().slice(0, 80) || undefined
                  : customerWard.wardNo || undefined;
              const caseCountry =
                typeof body.country === 'string'
                  ? sanitizeText(body.country).trim().slice(0, 80) || undefined
                  : customerCountry || undefined;

              const smsConsentGranted =
                body.smsConsentGranted !== undefined
                  ? Boolean(body.smsConsentGranted)
                  : Boolean(snapshot?.smsConsent);
              const whatsappConsentGranted =
                body.whatsappConsentGranted !== undefined
                  ? Boolean(body.whatsappConsentGranted)
                  : Boolean(snapshot?.whatsappConsent);

              const auditTrail = [
                {
                  timestamp: now,
                  actorUserId: actor.userId,
                  actorRole: actor.role,
                  action: 'CASE_CREATED',
                  caseId: allocatedId,
                  toStatus: requestedStatusRaw,
                  note: `Registered Annapurna case ${allocatedId}${rationCardNumber ? ` (${maskRationCardNumber(rationCardNumber)})` : ''}`,
                },
                ...(duplicateOverride && dupMatches.length > 0
                  ? [
                      {
                        timestamp: now,
                        actorUserId: actor.userId,
                        actorRole: actor.role,
                        action: 'DUPLICATE_OVERRIDE',
                        caseId: allocatedId,
                        reason: duplicateOverrideReason,
                        note: `Override approved by ${actor.userId} for matches [${dupMatches.map((m) => m.caseId).join(', ')}]: ${duplicateOverrideReason}`,
                      },
                    ]
                  : []),
              ];

              return {
                id: annapurnaStore.cases.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1,
                caseId: allocatedId,
                temporaryApplicationId: allocatedId,
                financialYear: fy,
                beneficiaryName,
                guardianName: guardianName || (isCaseManagementMode ? '' : 'N/A'),
                mobile,
                ...(caseWhatsappDigits ? { whatsapp: caseWhatsappDigits } : {}),
                ...(body.whatsappSameAsMobile !== undefined
                  ? { whatsappSameAsMobile: caseWhatsappSameAsMobile }
                  : {}),
                altMobile: body.altMobile ? sanitizeText(String(body.altMobile)).slice(0, 20) : undefined,
                customerId: linkedCustomer?.customerId || (body.customerId ? sanitizeText(String(body.customerId)) : undefined),
                customerDocId: linkedCustomer?.customerId || (body.customerDocId ? sanitizeText(String(body.customerDocId)) : undefined),
                customerUid:
                  (linkedCustomer as { customerUid?: string; portalUid?: string } | undefined)?.portalUid ||
                  (body.customerUid ? sanitizeText(String(body.customerUid)) : undefined),
                customerSnapshot: snapshot,
                headOfFamilyName: body.headOfFamilyName
                  ? sanitizeText(String(body.headOfFamilyName)).trim().slice(0, 120)
                  : undefined,
                rationCardNumber,
                rationCardMasked: maskRationCardNumber(rationCardNumber),
                rationCardCategory,
                aadhaarMasked: resolveAadhaarMasked(body),
                aadhaarLast4: extractAadhaarLast4(body),
                ...(casePanMasked ? { panMasked: casePanMasked } : {}),
                familyMembersCount: Math.max(1, Math.min(30, Number(body.familyMembersCount || 1) || 1)),
                headOfFamilyAge: body.headOfFamilyAge ? Math.max(1, Math.min(120, Number(body.headOfFamilyAge) || 60)) : undefined,
                village: sanitizeText(String(body.village ?? resolveVillageWardFromCustomer(linkedCustomer))).slice(0, 120),
                ...(() => {
                  const reqArea = normalizeBlockAreaType(body.areaType);
                  const reqId = String(body.blockMunicipalityId ?? '').trim();
                  const reqName = sanitizeBlockMunicipalityName(body.blockMunicipality ?? '');
                  if (reqId || reqName) {
                    const matched = resolveBlockMunicipalityRecord(
                      phase03Store?.blockMunicipalityMaster ?? [],
                      {
                        blockMunicipalityId: reqId,
                        blockMunicipality: reqName,
                        areaType: reqArea,
                      }
                    );
                    if (matched) {
                      return {
                        areaType: matched.areaType,
                        blockMunicipalityId: matched.id,
                        blockMunicipality: matched.name,
                      };
                    }
                    return {
                      ...(reqArea ? { areaType: reqArea } : {}),
                      ...(reqId && !reqId.startsWith('__legacy__:') ? { blockMunicipalityId: reqId } : {}),
                      blockMunicipality: reqName,
                    };
                  }
                  return {
                    ...(customerMasterBlock.areaType || reqArea
                      ? { areaType: customerMasterBlock.areaType || (reqArea as 'Rural' | 'Urban') }
                      : {}),
                    ...(customerMasterBlock.blockMunicipalityId
                      ? { blockMunicipalityId: customerMasterBlock.blockMunicipalityId }
                      : {}),
                    blockMunicipality: customerMasterBlock.blockMunicipality,
                  };
                })(),
                ...(caseWardId ? { wardId: caseWardId } : {}),
                ...(caseWardNo ? { wardNo: caseWardNo } : {}),
                district: sanitizeText(String(body.district ?? linkedCustomer?.district ?? '')).slice(0, 120),
                pinCode,
                ...(caseCountry ? { country: caseCountry } : {}),
                bankAccountMasked: body.bankAccountNumber ? maskBankAccount(String(body.bankAccountNumber)) : undefined,
                ifscCode: body.ifscCode ? sanitizeText(String(body.ifscCode)).toUpperCase().slice(0, 16) : undefined,
                schemeSubType:
                  body.schemeSubType === 'Antyodaya Senior Support' ||
                  body.schemeSubType === 'State Food Subsidy Assistance'
                    ? body.schemeSubType
                    : 'Annapurna Anna Yojana',
                entitlementKgPerMonth: isCaseManagementMode
                  ? 0
                  : Math.max(0, Number(body.entitlementKgPerMonth ?? 0) || 0),
                monthlySubsidyAmount: isCaseManagementMode
                  ? 0
                  : Math.max(0, Number(body.monthlySubsidyAmount ?? 0) || 0),
                serviceCharge: rawServiceCharge === null ? null : serviceChargeNum,
                govtFee: rawGovtFee === null ? null : govtFeeNum,
                totalFee,
                paidAmount,
                portalClaimRefNo,
                portalClaimDepartmentCode: portalClaimRefNo ? portalClaimDepartmentCode : undefined,
                ...(validatedPortalRefs.length > 0 ? { portalReferences: validatedPortalRefs } : {}),
                ...(resolvedFollowUpIntervalDays !== undefined
                  ? { followUpIntervalDays: resolvedFollowUpIntervalDays }
                  : {}),
                ...(resolvedNextFollowUpDate !== undefined
                  ? { nextFollowUpDate: resolvedNextFollowUpDate }
                  : {}),
                smsConsentGranted,
                whatsappConsentGranted,
                status: requestedStatusRaw,
                references: [],
                statusHistory: [
                  {
                    id: `ST-${Date.now()}`,
                    oldStatus: '',
                    newStatus: requestedStatusRaw,
                    changedBy: actor.userId,
                    changedByRole: actor.role,
                    timestamp: now,
                    reason: duplicateOverride ? `Created with duplicate override: ${duplicateOverrideReason}` : 'Case initialized',
                  },
                ],
                remarksHistory: remarksText
                  ? [
                      {
                        id: `RM-${Date.now()}`,
                        previousRemarks: '',
                        newRemarks: remarksText,
                        changedBy: actor.userId,
                        changedByRole: actor.role,
                        timestamp: now,
                      },
                    ]
                  : [],
                linkedAppointmentIds: [],
                duplicateOverrideUsed: duplicateOverride && dupMatches.length > 0,
                duplicateOverrideReason: duplicateOverride && dupMatches.length > 0 ? duplicateOverrideReason : null,
                duplicateMatchedCaseIds: dupMatches.map((m) => m.caseId),
                trancheHistory: [],
                documentsChecklist: incomingChecklist,
                assignedStaffId: body.assignedStaffId
                  ? sanitizeText(String(body.assignedStaffId))
                  : actor.userId,
                createdBy: actor.userId,
                createdByUid: actor.firebaseUid || actor.userId,
                remarks: remarksText || undefined,
                isArchived: false,
                archivedAt: null,
                archivedBy: null,
                createdAt: now,
                updatedAt: now,
                auditTrail,
              };
            };

            let createdApptRecord: AppointmentRecord | null = null;

            const finalizeAndBuildFollowUpTask = (
              savedCase: AnnapurnaCaseRecord
            ): AnnapurnaFollowUpTask | null => {
              if (!pendingFollowUpCalc) return null;
              return {
                followUpId: `FUP-${Date.now()}-${annapurnaStore.followUps.length + 1}`,
                caseId: savedCase.caseId,
                customerId: savedCase.customerId,
                beneficiaryName: savedCase.beneficiaryName,
                mobile: savedCase.mobile,
                referenceId: null,
                ...(latestPortalRef ? { departmentCode: latestPortalRef.scope, referenceNumber: latestPortalRef.refNo } : {}),
                startingDate: pendingFollowUpCalc.startingDate,
                intervalDays: pendingFollowUpCalc.intervalDays,
                scheduledDate: pendingFollowUpCalc.scheduledDate,
                originalComputedDate: pendingFollowUpCalc.originalComputedDate,
                shiftReason: pendingFollowUpCalc.shiftReason,
                status: 'Open',
                linkedAppointmentId: savedCase.followUpAppointmentId || null,
                notes:
                  pendingFollowUpCalc.intervalDays > 0 || resolvedFollowUpIntervalDays !== null
                    ? `Scheduled case follow-up (${pendingFollowUpCalc.intervalDays}d interval)`
                    : 'Scheduled case follow-up (manual date)',
                createdBy: actor.userId,
                createdAt: now,
                updatedAt: now,
              };
            };

            const persistCaseOnly = async (
              decorateCase?: (c: AnnapurnaCaseRecord) => void
            ): Promise<AnnapurnaCaseRecord> => {
              let savedCase!: AnnapurnaCaseRecord;
              if (firestore && typeof firestore.runTransaction === 'function') {
                await runCoordinatorProtectedDirectWrite({
                  collection: 'annapurnaCases',
                  docId: `fy-${fy}`,
                  label: 'annapurnaCases/create-tx',
                  rawBody: req.body,
                  writeFn: () =>
                    firestore.runTransaction(async (tx) => {
                      const seqRef = firestore.collection('sequences').doc('annapurnaSequences');
                      const seqSnap = await tx.get(seqRef);
                      const seqData = (seqSnap.exists ? seqSnap.data() : {}) as {
                        caseCounter?: number;
                        fyCounters?: Record<string, number>;
                      };
                      const fyCounters = { ...(seqData.fyCounters || {}) };
                      const memSeq = annapurnaStore.getFyCounter(fy);
                      const fsSeq = Number(seqData.fyCounters?.[fy] || 0);
                      const nextSeq = Math.max(memSeq, fsSeq) + 1;
                      const nextCaseCounter = Math.max(Number(seqData.caseCounter || 0) + 1, nextSeq);
                      const allocatedId = `ANN-${fy}-${String(nextSeq).padStart(6, '0')}`;
                      fyCounters[fy] = nextSeq;
                      caseId = allocatedId;
                      annapurnaStore.seedFyCounter(fy, nextSeq);
                      annapurnaStore.syncCaseCounter(nextCaseCounter);

                      savedCase = buildRecordWithCaseId(allocatedId);
                      decorateCase?.(savedCase);
                      tx.set(seqRef, {
                        caseCounter: nextCaseCounter,
                        fyCounters,
                        updatedAt: now,
                      });
                      tx.set(
                        firestore.collection('annapurnaCases').doc(allocatedId),
                        stripUndefinedDeep(savedCase) as unknown as Record<string, unknown>
                      );
                    }),
                });
              } else {
                caseId = annapurnaStore.nextCaseId();
                savedCase = buildRecordWithCaseId(caseId);
                decorateCase?.(savedCase);
                await commitRecordRevision({
                  req,
                  collection: 'annapurnaCases',
                  docId: savedCase.caseId,
                  record: savedCase as unknown as Record<string, unknown>,
                  actorUserId: actor.userId,
                  requireExpectedIfExisting: false,
                });
              }
              return savedCase;
            };

            if (pendingFollowUpCalc && requestedSlotMode !== 'NONE' && erpStore && phase03Store) {
              await erpStore.runAppointmentAtomic(async () => {
                // Re-resolve effective working date inside atomic lock in case calendar rules changed
                const freshCalc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
                  hasIntervalInput ? pendingFollowUpCalc!.startingDate : pendingFollowUpCalc!.originalComputedDate,
                  hasIntervalInput ? pendingFollowUpCalc!.intervalDays : 0,
                  getEffectiveSchedulerSettings(),
                  annapurnaStore.settings.calendar
                );
                pendingFollowUpCalc = {
                  ...pendingFollowUpCalc!,
                  scheduledDate: freshCalc.scheduledDate,
                  originalComputedDate: freshCalc.originalComputedDate,
                  shiftReason: freshCalc.shiftReason,
                };
                resolvedNextFollowUpDate = freshCalc.scheduledDate;
                const effectiveDate = freshCalc.scheduledDate;

                const canBookAppt =
                  actor.role !== 'CUSTOMER' &&
                  actor.role !== 'AUDITOR' &&
                  hasMatrixPermission(actor, 'bookAppointment') &&
                  securityStore.hasPermission(actor, 'appointments', 'ADD');
                const canOverrideAdvance = hasMatrixPermission(actor, 'advanceBooking');

                const initialSlotInputs = await loadAuthoritativeSlotInputsForDate(effectiveDate, {
                  slotStartTime: rawFollowUpSlotStart || null,
                });
                const slotsInfo = AnnapurnaCalendarEngine.buildSlotsForDate({
                  dateStr: effectiveDate,
                  schedulerSettings: erpStore.appointmentSettings,
                  calendar: annapurnaStore.settings.calendar,
                  existingAppointments: initialSlotInputs.appointments,
                  caseFollowUpSlots: initialSlotInputs.cases,
                  slotLockOverlay: initialSlotInputs.slotLockOverlay,
                  ignoreAdvanceWindow: canOverrideAdvance,
                });

                let chosenSlot: AnnapurnaSlotItem | null = null;
                let pendingSlotReason: string | null = null;

                if (requestedSlotMode === 'MANUAL') {
                  if (!canBookAppt) {
                    throw new FirestorePersistenceError(
                      'Forbidden: insufficient permissions to book a follow-up appointment slot.',
                      403,
                      'APPOINTMENT_BOOKING_FORBIDDEN'
                    );
                  }
                  if (!/^[6-9]\d{9}$/.test(mobile10)) {
                    throw new FirestorePersistenceError(
                      'Beneficiary mobile number must be valid 10 digits (starting with 6-9) to book a follow-up slot.',
                      422,
                      'INVALID_MOBILE_FOR_APPOINTMENT'
                    );
                  }
                  if (slotsInfo.isBeyondAdvanceWindow && !canOverrideAdvance) {
                    throw {
                      httpStatus: 403,
                      statusCode: 403,
                      code: 'ADVANCE_BOOKING_FORBIDDEN',
                      message: `Slots beyond ${slotsInfo.advanceBookingDays} days need advance booking permission.`,
                      extra: { slotsData: { ...slotsInfo, canOverrideAdvanceBooking: false } },
                    };
                  }
                  if (parsedSlotKey?.date && parsedSlotKey.date !== effectiveDate) {
                    throw {
                      httpStatus: 409,
                      statusCode: 409,
                      code: 'SLOT_UNAVAILABLE',
                      message: `Selected follow-up date shifted to ${formatIsoDateDdMmYyyy(effectiveDate)}. Please review available slots before saving.`,
                      extra: { slotsData: { ...slotsInfo, canOverrideAdvanceBooking: canOverrideAdvance } },
                    };
                  }
                  const manualMatched = slotsInfo.slots.find(
                    (s) => s.slotStartTime === rawFollowUpSlotStart
                  );
                  const manualCap = Math.max(
                    1,
                    Number(manualMatched?.capacity ?? manualMatched?.maxCustomersPerSlot ?? slotsInfo.maxCustomersPerSlot) || 1
                  );
                  if (
                    slotsInfo.isClosed ||
                    !slotsInfo.isWorkingDay ||
                    slotsInfo.isPastDate ||
                    slotsInfo.remainingCapacity <= 0 ||
                    !manualMatched ||
                    manualMatched.status !== 'AVAILABLE' ||
                    manualMatched.bookedCount >= manualCap
                  ) {
                    throw {
                      httpStatus: 409,
                      statusCode: 409,
                      code: 'SLOT_UNAVAILABLE',
                      message:
                        manualMatched && manualMatched.status === 'BOOKED'
                          ? 'This slot just got full! Please pick another available slot.'
                          : manualMatched
                            ? `Selected slot ${manualMatched.label} on ${formatIsoDateDdMmYyyy(effectiveDate)} is no longer available (${manualMatched.status}).`
                            : `Selected slot is no longer available on ${formatIsoDateDdMmYyyy(effectiveDate)}.`,
                      extra: { slotsData: { ...slotsInfo, canOverrideAdvanceBooking: canOverrideAdvance } },
                    };
                  }
                  chosenSlot = manualMatched;
                } else {
                  // AUTO-ASSIGN MODE
                  if (!canBookAppt) {
                    pendingSlotReason = 'User role lacks appointment booking permission';
                  } else if (!/^[6-9]\d{9}$/.test(mobile10)) {
                    pendingSlotReason = 'Invalid beneficiary mobile number for appointment booking';
                  } else if (slotsInfo.isClosed || !slotsInfo.isWorkingDay || slotsInfo.isPastDate) {
                    pendingSlotReason = slotsInfo.closedReason || 'No working schedule on resolved follow-up date';
                  } else if (slotsInfo.isBeyondAdvanceWindow && !canOverrideAdvance) {
                    pendingSlotReason = `Slots beyond ${slotsInfo.advanceBookingDays} days need advance booking permission`;
                  } else if (slotsInfo.remainingCapacity <= 0) {
                    pendingSlotReason = `Daily capacity reached on ${formatIsoDateDdMmYyyy(effectiveDate)}`;
                  } else {
                    const firstAvail =
                      slotsInfo.slots.find((s) => {
                        const sCap = Math.max(
                          1,
                          Number(s.capacity ?? s.maxCustomersPerSlot ?? slotsInfo.maxCustomersPerSlot) || 1
                        );
                        return s.status === 'AVAILABLE' && s.bookedCount < sCap;
                      }) || null;
                    if (!firstAvail) {
                      pendingSlotReason = `No available slots remaining on ${formatIsoDateDdMmYyyy(effectiveDate)}`;
                    } else if (
                      slotsInfo.isBeyondAdvanceWindow &&
                      canOverrideAdvance &&
                      !hasExplicitSlotBookingPayload &&
                      advanceBookingReasonInput.length < 3
                    ) {
                      // Legacy API calls without explicit slot payload & without advance reason fall back gracefully
                      pendingSlotReason = `Date beyond ${slotsInfo.advanceBookingDays}-day advance window without override reason`;
                    } else {
                      chosenSlot = firstAvail;
                    }
                  }
                }

                if (chosenSlot) {
                  if (slotsInfo.isBeyondAdvanceWindow && advanceBookingReasonInput.length < 3) {
                    throw new FirestorePersistenceError(
                      `An advance booking reason (at least 3 characters) is required when booking beyond ${slotsInfo.advanceBookingDays} days.`,
                      422,
                      'ADVANCE_BOOKING_REASON_REQUIRED'
                    );
                  }

                  let cachedPreAllocIds: PreAllocatedCaseApptIds | undefined;
                  const getOrAllocatePreIds = async (): Promise<PreAllocatedCaseApptIds> => {
                    if (cachedPreAllocIds) return cachedPreAllocIds;
                    const prefix = phase03Store.globalConfig.prefixes.APPOINTMENT || 'MAP';
                    cachedPreAllocIds = {
                      formattedAppointmentId: await phase03Store.docSequence.allocateNext('APPOINTMENT', prefix),
                      financialYear: phase03Store.docSequence.getCurrentFinancialYear(),
                      tokenAlloc: erpStore.allocateNextDailyToken(effectiveDate),
                      trackingToken: generateToken(18),
                    };
                    return cachedPreAllocIds;
                  };

                  const applyBookingOnCaseAndPrepareAppt = async (
                    allocatedCaseId: string,
                    savedCase: AnnapurnaCaseRecord,
                    slotToBook: AnnapurnaSlotItem,
                    authoritativeSlotsInfo: SlotsForDateResult,
                    preAlloc?: PreAllocatedCaseApptIds
                  ): Promise<PreparedCaseAppointmentBooking> => {
                    const prep = await prepareAnnapurnaCaseAppointment({
                      actor,
                      caseId: allocatedCaseId,
                      beneficiaryName: savedCase.beneficiaryName,
                      guardianName: savedCase.guardianName,
                      mobile10,
                      customerId: savedCase.customerId,
                      totalFee: savedCase.totalFee,
                      appointmentDate: effectiveDate,
                      slotStartTime: slotToBook.slotStartTime,
                      remarks: `Follow-up visit for ${allocatedCaseId}`,
                      advanceBookingReason: advanceBookingReasonInput,
                      bookingNote: `Follow-up slot booked during creation of Annapurna Case ${allocatedCaseId}`,
                      nowIso: now,
                      precomputedSlotsInfo: authoritativeSlotsInfo,
                      preAllocatedIds: preAlloc,
                    });
                    savedCase.followUpDate = effectiveDate;
                    savedCase.scheduledDate = effectiveDate;
                    savedCase.nextFollowUpDate = effectiveDate;
                    savedCase.followUpOriginalComputedDate = pendingFollowUpCalc!.originalComputedDate;
                    savedCase.followUpShiftReason = pendingFollowUpCalc!.shiftReason;
                    applyConfirmedAppointmentToCase({
                      targetCase: savedCase,
                      apptRecord: prep.apptRecord,
                      matchedSlot: prep.matchedSlot,
                      appointmentDate: effectiveDate,
                      actor,
                      nowIso: now,
                      slotAutoSyncedAt: slotAutoSyncedAtInput || now,
                      isBeyondAdvanceWindow: prep.isBeyondAdvanceWindow,
                      advanceBookingDays: authoritativeSlotsInfo.advanceBookingDays,
                      advanceBookingReason: prep.advanceBookingReason,
                      auditNote: `Confirmed follow-up appointment ${prep.apptRecord.appointmentId} (${formatIsoDateDdMmYyyy(effectiveDate)} ${prep.matchedSlot.label} IST)`,
                    });
                    return prep;
                  };

                  if (firestore && typeof firestore.runTransaction === 'function') {
                    let bookedPrep: PreparedCaseAppointmentBooking | null = null;
                    let committedNextSeq = 0;
                    let committedNextCaseCounter = 0;
                    await runCoordinatorProtectedDirectWrite({
                      collection: 'annapurnaCases',
                      docId: `fy-${fy}`,
                      label: 'annapurnaCases/create-with-appointment-tx',
                      rawBody: req.body,
                      writeFn: () =>
                        firestore.runTransaction(async (tx) => {
                          const seqRef = firestore.collection('sequences').doc('annapurnaSequences');
                          const capRef = firestore.collection('sequences').doc(`annapurnaSlotCap_${effectiveDate}`);
                          const targetInitialSlotKey = chosenSlot!.slotStartTime;
                          const initialLockRef = firestore
                            .collection('sequences')
                            .doc(`annapurnaSlotLock_${buildFollowUpSlotKey(effectiveDate, targetInitialSlotKey)}`);

                          const apptsCol = firestore.collection('appointments');
                          const casesCol = firestore.collection('annapurnaCases');
                          const canQueryAppts = typeof apptsCol?.where === 'function';
                          const canQueryCases = typeof casesCol?.where === 'function';

                          const [seqSnap, capSnap, initialLockSnap, apptQuerySnap, caseQuerySnap] = await Promise.all([
                            tx.get(seqRef),
                            tx.get(capRef),
                            tx.get(initialLockRef),
                            canQueryAppts
                              ? tx.get(apptsCol.where('appointmentDate', '==', effectiveDate)).catch(() => null)
                              : Promise.resolve(null),
                            canQueryCases
                              ? tx.get(casesCol.where('followUpDate', '==', effectiveDate)).catch(() => null)
                              : Promise.resolve(null),
                          ]);

                          const apptMap = new Map<string, AppointmentRecord>();
                          for (const a of erpStore.appointments) {
                            if (a?.appointmentId) apptMap.set(a.appointmentId, a);
                          }
                          if (apptQuerySnap && Array.isArray(apptQuerySnap.docs)) {
                            for (const d of apptQuerySnap.docs) {
                              const data = d.data() as AppointmentRecord | undefined;
                              if (data?.appointmentId) apptMap.set(data.appointmentId, data);
                            }
                          }

                          const caseMap = new Map<string, AnnapurnaCaseRecord>();
                          for (const c of annapurnaStore.cases) {
                            if (c?.caseId) caseMap.set(c.caseId, c);
                          }
                          if (caseQuerySnap && Array.isArray(caseQuerySnap.docs)) {
                            for (const d of caseQuerySnap.docs) {
                              const data = d.data() as AnnapurnaCaseRecord | undefined;
                              if (data?.caseId) caseMap.set(data.caseId, data);
                            }
                          }

                          const capData = (capSnap.exists ? capSnap.data() : {}) as {
                            dayBooked?: number;
                            dailyCapacity?: number;
                            slots?: Record<string, number>;
                            slotLocks?: Record<string, AnnapurnaSlotLockEntry>;
                          };
                          const initialLockData = (
                            initialLockSnap.exists ? initialLockSnap.data() : null
                          ) as AnnapurnaSlotLockEntry | null;

                          const txOverlay: AnnapurnaSlotLockOverlay = {
                            ...(capData || {}),
                            slotLocks: {
                              ...(capData.slotLocks || {}),
                              ...(initialLockData ? { [targetInitialSlotKey]: initialLockData } : {}),
                            },
                          };

                          const txSlotsInfo = AnnapurnaCalendarEngine.buildSlotsForDate({
                            dateStr: effectiveDate,
                            schedulerSettings: erpStore.appointmentSettings,
                            calendar: annapurnaStore.settings.calendar,
                            existingAppointments: Array.from(apptMap.values()),
                            caseFollowUpSlots: Array.from(caseMap.values()),
                            slotLockOverlay: txOverlay,
                            ignoreAdvanceWindow: canOverrideAdvance,
                          });

                          let txSelectedSlot: AnnapurnaSlotItem | undefined;
                          let finalLockRef = initialLockRef;
                          let finalLockData = initialLockData;

                          if (requestedSlotMode === 'MANUAL') {
                            txSelectedSlot = txSlotsInfo.slots.find(
                              (s) => s.slotStartTime === targetInitialSlotKey
                            );
                            const txSlotCap = Math.max(
                              1,
                              Number(
                                txSelectedSlot?.capacity ??
                                  txSelectedSlot?.maxCustomersPerSlot ??
                                  txSlotsInfo.maxCustomersPerSlot
                              ) || 1
                            );
                            const slotBlockedByCap =
                              !txSelectedSlot ||
                              txSelectedSlot.status !== 'AVAILABLE' ||
                              txSelectedSlot.bookedCount >= txSlotCap ||
                              txSelectedSlot.isFull ||
                              txSelectedSlot.isLocked ||
                              initialLockData?.active === false ||
                              txSlotsInfo.remainingCapacity <= 0 ||
                              txSlotsInfo.isClosed ||
                              !txSlotsInfo.isWorkingDay ||
                              txSlotsInfo.isPastDate;
                            if (slotBlockedByCap) {
                              throw {
                                httpStatus: 409,
                                statusCode: 409,
                                code: 'SLOT_UNAVAILABLE',
                                message: 'This slot just got full! Please pick another available slot.',
                                extra: {
                                  slotsData: {
                                    ...txSlotsInfo,
                                    canOverrideAdvanceBooking: canOverrideAdvance,
                                  },
                                  followUpSlotId: buildFollowUpSlotKey(effectiveDate, targetInitialSlotKey),
                                },
                              };
                            }
                          } else {
                            // AUTO mode: re-verify candidate slots; if the originally previewed slot filled,
                            // pick the next available un-locked slot cleanly without double-booking.
                            const availCandidates =
                              !txSlotsInfo.isClosed &&
                              txSlotsInfo.isWorkingDay &&
                              !txSlotsInfo.isPastDate &&
                              txSlotsInfo.remainingCapacity > 0
                                ? txSlotsInfo.slots.filter((s) => {
                                    const sCap = Math.max(
                                      1,
                                      Number(s.capacity ?? s.maxCustomersPerSlot ?? txSlotsInfo.maxCustomersPerSlot) || 1
                                    );
                                    return s.status === 'AVAILABLE' && s.bookedCount < sCap && !s.isFull && !s.isLocked;
                                  })
                                : [];

                            for (const candidate of availCandidates) {
                              if (candidate.slotStartTime === targetInitialSlotKey) {
                                if (initialLockData?.active !== false) {
                                  txSelectedSlot = candidate;
                                  finalLockRef = initialLockRef;
                                  break;
                                }
                              } else {
                                const candLockRef = firestore
                                  .collection('sequences')
                                  .doc(`annapurnaSlotLock_${buildFollowUpSlotKey(effectiveDate, candidate.slotStartTime)}`);
                                const candLockSnap = await tx.get(candLockRef);
                                const candLockData = (
                                  candLockSnap.exists ? candLockSnap.data() : null
                                ) as AnnapurnaSlotLockEntry | null;
                                if (candLockData?.active !== false) {
                                  txSelectedSlot = candidate;
                                  finalLockRef = candLockRef;
                                  break;
                                }
                              }
                            }

                            if (!txSelectedSlot) {
                              throw {
                                httpStatus: 409,
                                statusCode: 409,
                                code: 'SLOT_UNAVAILABLE',
                                message: 'This slot just got full! Please pick another available slot.',
                                extra: {
                                  slotsData: {
                                    ...txSlotsInfo,
                                    canOverrideAdvanceBooking: canOverrideAdvance,
                                  },
                                },
                              };
                            }
                          }

                          const seqData = (seqSnap.exists ? seqSnap.data() : {}) as {
                            caseCounter?: number;
                            fyCounters?: Record<string, number>;
                          };
                          const fyCounters = { ...(seqData.fyCounters || {}) };
                          const memSeq = annapurnaStore.getFyCounter(fy);
                          const fsSeq = Number(seqData.fyCounters?.[fy] || 0);
                          const nextSeq = Math.max(memSeq, fsSeq) + 1;
                          const nextCaseCounter = Math.max(Number(seqData.caseCounter || 0) + 1, nextSeq);
                          const allocatedId = `ANN-${fy}-${String(nextSeq).padStart(6, '0')}`;
                          fyCounters[fy] = nextSeq;
                          caseId = allocatedId;
                          committedNextSeq = nextSeq;
                          committedNextCaseCounter = nextCaseCounter;

                          const preAlloc = await getOrAllocatePreIds();
                          const candidateCase = buildRecordWithCaseId(allocatedId);
                          const prep = await applyBookingOnCaseAndPrepareAppt(
                            allocatedId,
                            candidateCase,
                            txSelectedSlot!,
                            txSlotsInfo,
                            preAlloc
                          );
                          bookedPrep = prep;
                          record = candidateCase;

                          const slotCapacity = Math.max(
                            1,
                            Number(
                              txSelectedSlot!.capacity ??
                                txSelectedSlot!.maxCustomersPerSlot ??
                                txSlotsInfo.maxCustomersPerSlot
                            ) || 1
                          );
                          const nextSlotCount = txSelectedSlot!.bookedCount + 1;
                          const nextDayCount = txSlotsInfo.bookedCount + 1;
                          const lockedSlotKey = buildFollowUpSlotKey(
                            effectiveDate,
                            txSelectedSlot!.slotStartTime
                          );
                          const nextBookedCaseIds = Array.from(
                            new Set([...(txSelectedSlot!.bookedCaseIds || []), allocatedId])
                          );
                          const nextBookedApptIds = Array.from(
                            new Set([
                              ...(txSelectedSlot!.bookedAppointmentIds || []),
                              prep.apptRecord.appointmentId,
                            ])
                          );
                          const nextSlotLockPayload = {
                            followUpSlotId: lockedSlotKey,
                            date: effectiveDate,
                            slotStartTime: txSelectedSlot!.slotStartTime,
                            slotLabel: prep.matchedSlot.label,
                            capacity: slotCapacity,
                            bookedCount: nextSlotCount,
                            bookedCaseIds: nextBookedCaseIds,
                            bookedAppointmentIds: nextBookedApptIds,
                            isFull: nextSlotCount >= slotCapacity,
                            locked: nextSlotCount >= slotCapacity,
                            active: true,
                            updatedAt: now,
                          };

                          const txSlots = {
                            ...(capData.slots || {}),
                            [txSelectedSlot!.slotStartTime]: nextSlotCount,
                          };
                          const txSlotLocks = {
                            ...(capData.slotLocks || {}),
                            [txSelectedSlot!.slotStartTime]: nextSlotLockPayload,
                          };

                          tx.set(seqRef, {
                            caseCounter: nextCaseCounter,
                            fyCounters,
                            updatedAt: now,
                          });
                          tx.set(capRef, {
                            date: effectiveDate,
                            dayBooked: nextDayCount,
                            dailyCapacity: txSlotsInfo.dailyCapacity,
                            slots: txSlots,
                            slotLocks: txSlotLocks,
                            updatedAt: now,
                          });
                          tx.set(finalLockRef, nextSlotLockPayload);
                          const { trackingTokenHash: _omit, ...safeAppt } = prep.apptRecord;
                          tx.set(
                            firestore.collection('appointments').doc(prep.apptRecord.appointmentId),
                            stripUndefinedDeep(safeAppt) as Record<string, unknown>
                          );
                          tx.set(
                            firestore.collection('annapurnaCases').doc(allocatedId),
                            stripUndefinedDeep(candidateCase) as unknown as Record<string, unknown>
                          );
                        }),
                    });
                    if (committedNextSeq > 0) {
                      annapurnaStore.seedFyCounter(fy, committedNextSeq);
                    }
                    if (committedNextCaseCounter > 0) {
                      annapurnaStore.syncCaseCounter(committedNextCaseCounter);
                    }
                    createdApptRecord = bookedPrep!.apptRecord;
                  } else {
                    caseId = annapurnaStore.nextCaseId();
                    const candidateCase = buildRecordWithCaseId(caseId);
                    const preAlloc = await getOrAllocatePreIds();
                    const prep = await applyBookingOnCaseAndPrepareAppt(
                      caseId,
                      candidateCase,
                      chosenSlot,
                      slotsInfo,
                      preAlloc
                    );
                    const slotKey = buildFollowUpSlotKey(effectiveDate, chosenSlot.slotStartTime);
                    await commitRecordRevisionsAtomic({
                      req,
                      actorUserId: actor.userId,
                      entries: [
                        {
                          collection: 'appointments',
                          docId: prep.apptRecord.appointmentId,
                          record: prep.apptRecord as unknown as Record<string, unknown>,
                          requireExpectedIfExisting: false,
                        },
                        {
                          collection: 'annapurnaCases',
                          docId: candidateCase.caseId,
                          record: candidateCase as unknown as Record<string, unknown>,
                          requireExpectedIfExisting: false,
                          ...(slotsInfo.maxCustomersPerSlot === 1
                            ? {
                                uniqueRefs: [
                                  {
                                    namespace: 'annapurna_slot_lock',
                                    key: slotKey,
                                    message: 'This slot just got full! Please pick another available slot.',
                                  },
                                ],
                              }
                            : {}),
                        },
                      ],
                    });
                    createdApptRecord = prep.apptRecord;
                    record = candidateCase;
                  }
                } else {
                  // PENDING_SLOT_ALLOCATION path: case saved with follow-up date, NO appointment created
                  const reasonText = pendingSlotReason || `No available slot on ${formatIsoDateDdMmYyyy(effectiveDate)}`;
                  record = await persistCaseOnly((c) => {
                    c.followUpDate = effectiveDate;
                    c.scheduledDate = effectiveDate;
                    c.nextFollowUpDate = effectiveDate;
                    c.followUpSlotId = null;
                    c.followUpSlotLabel = null;
                    c.followUpAppointmentId = null;
                    c.followUpSlotStatus = 'PENDING_SLOT_ALLOCATION';
                    c.slotAutoSyncedAt = slotAutoSyncedAtInput || now;
                    c.followUpOriginalComputedDate = pendingFollowUpCalc!.originalComputedDate;
                    c.followUpShiftReason = pendingFollowUpCalc!.shiftReason;
                    c.auditTrail.push({
                      timestamp: now,
                      actorUserId: actor.userId,
                      actorRole: actor.role,
                      action: 'FOLLOWUP_SLOT_PENDING_ALLOCATION',
                      caseId: c.caseId,
                      note: `Follow-up date ${formatIsoDateDdMmYyyy(effectiveDate)} saved as PENDING_SLOT_ALLOCATION (${reasonText})`,
                    });
                  });
                  pendingAllocationAlertParams = {
                    followUpDate: effectiveDate,
                    reason: reasonText,
                  };
                }
              });
            } else {
              record = await persistCaseOnly((c) => {
                if (pendingFollowUpCalc) {
                  c.followUpDate = pendingFollowUpCalc.scheduledDate;
                  c.scheduledDate = pendingFollowUpCalc.scheduledDate;
                  c.followUpOriginalComputedDate = pendingFollowUpCalc.originalComputedDate;
                  c.followUpShiftReason = pendingFollowUpCalc.shiftReason;
                }
              });
            }

            // Commit in-memory store updates only after atomic durability succeeds
            if (createdApptRecord && erpStore) {
              erpStore.appointments.unshift(createdApptRecord);
            }
            annapurnaStore.cases.unshift(record!);

            // Append immutable module audit logs
            for (const entry of record!.auditTrail) {
              annapurnaStore.appendAuditLog(entry);
            }

            if (pendingFollowUpCalc) {
              const followUpTaskToAdd = finalizeAndBuildFollowUpTask(record!);
              if (followUpTaskToAdd) {
                annapurnaStore.followUps.unshift(followUpTaskToAdd);
                annapurnaStore.appendAuditLog({
                  timestamp: now,
                  actorUserId: actor.userId,
                  actorRole: actor.role,
                  action: 'FOLLOWUP_CREATED',
                  caseId: record!.caseId,
                  note: `Initial follow-up scheduled for ${followUpTaskToAdd.scheduledDate}${pendingFollowUpCalc.shiftReason ? ` (shifted: ${pendingFollowUpCalc.shiftReason})` : ''}${record!.followUpAppointmentId ? ` [Appointment ${record!.followUpAppointmentId}]` : ' [Pending Slot Allocation]'}`,
                });
              }
              await persistAuxSettingsIfPossible();
            }

            if (pendingAllocationAlertParams && record) {
              await dispatchPendingSlotAdminManagerAlert({
                caseRecord: record,
                followUpDate: pendingAllocationAlertParams.followUpDate,
                reason: pendingAllocationAlertParams.reason,
                actorUserId: actor.userId,
                nowIso: now,
              });
            }

            return record!;
          }),
      });

      if (idempReplay) {
        return ok(
          res,
          projectCaseForActor(persistedRecord, actor),
          `Annapurna Yojana case ${persistedRecord.caseId} already created (idempotent replay).`,
          200
        );
      }
      record = persistedRecord;
    } catch (err) {
      if (err && typeof err === 'object' && 'httpStatus' in err) {
        const custom = err as { httpStatus: number; message: string; code?: string; extra?: Record<string, unknown> };
        return fail(res, custom.message, custom.httpStatus, custom.code, custom.extra);
      }
      if (record && !hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        annapurnaStore.cases = annapurnaStore.cases.filter((c) => c.caseId !== record!.caseId);
        annapurnaStore.followUps = annapurnaStore.followUps.filter((f) => f.caseId !== record!.caseId);
      }
      logSafeFirestoreSyncError(`POST /api/annapurna/cases`, err);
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
        customerId: record.customerId,
        rationCardCategory: record.rationCardCategory,
        status: record.status,
        serviceCharge: record.serviceCharge,
        govtFee: record.govtFee,
        duplicateOverrideUsed: record.duplicateOverrideUsed,
        duplicateOverrideReason: record.duplicateOverrideReason,
      },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
      actionResult: 'SUCCESS',
    });

    onPersistRuntime?.();
    return ok(res, projectCaseForActor(record, actor), `Annapurna Yojana case ${record.caseId} created.`, 201);
  });

  // =========================================================================
  // 5. CUSTOMER PROFILE MANUAL SYNC (NEVER AUTO-OVERWRITES)
  // =========================================================================
  app.post('/api/annapurna/cases/:caseId/sync-customer', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'EDIT') || actor.role === 'CUSTOMER' || actor.role === 'AUDITOR') {
      return fail(res, 'Forbidden: insufficient permissions to sync customer snapshot.', 403);
    }
    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!target) return fail(res, 'Annapurna case not found.', 404);
    if (!target.customerId) return fail(res, 'Case is not linked to an ERP Customer record.', 422);
    const live = findCustomerRecord(target.customerId);
    if (!live) return fail(res, 'Linked Customer record not found.', 404);

    const diff = computeCustomerDiff(target);
    if (!diff.profileSyncAvailable) {
      return ok(res, projectCaseForActor(target, actor), 'Case snapshot is already up to date with Customer Profile.');
    }

    const prevSnapshot = structuredClone(target);
    const now = new Date().toISOString();
    const nextGuardian = resolveGuardianNameFromCustomer(live);
    const nextVillage = resolveVillageWardFromCustomer(live);
    const nextMasterBlock = resolveCustomerBlockFromMaster(live);
    const nextBlock = nextMasterBlock.blockMunicipality;
    const prevFields = {
      beneficiaryName: target.beneficiaryName,
      guardianName: target.guardianName,
      mobile: target.mobile,
      village: target.village,
      blockMunicipality: target.blockMunicipality,
      district: target.district,
      pinCode: target.pinCode,
    };

    target.beneficiaryName = live.fullName;
    if (nextGuardian) target.guardianName = nextGuardian;
    const syncedMobile = String(live.mobile || live.whatsapp || '').replace(/\D/g, '').slice(-10) || target.mobile;
    const syncedWa = String(live.whatsapp || '').replace(/\D/g, '').slice(-10);
    const syncedAadhaarLast4 = resolveCustomerAadhaarLast4(live);
    const syncedAadhaarMasked = formatSpaceMaskedAadhaar(syncedAadhaarLast4);
    const syncedPanMasked = resolveCustomerPanMasked(live);
    const syncedWard = resolveCustomerWardInfo(live);
    const syncedCountry = sanitizeText(String(live.country || '')).trim();

    target.mobile = syncedMobile;
    if (syncedWa) target.whatsapp = syncedWa;
    target.village = nextVillage || target.village;
    if (nextMasterBlock.areaType) target.areaType = nextMasterBlock.areaType;
    if (nextMasterBlock.blockMunicipalityId) {
      target.blockMunicipalityId = nextMasterBlock.blockMunicipalityId;
    }
    target.blockMunicipality = nextBlock || target.blockMunicipality;
    if (syncedWard.wardId) target.wardId = syncedWard.wardId;
    if (syncedWard.wardNo) target.wardNo = syncedWard.wardNo;
    target.district = live.district || target.district;
    target.pinCode = live.pinCode || target.pinCode;
    if (syncedCountry) target.country = syncedCountry;
    if (syncedPanMasked) target.panMasked = syncedPanMasked;
    target.customerSnapshot = {
      temporaryApplicationId: target.temporaryApplicationId || target.caseId,
      customerId: live.customerId,
      customerDocId: live.customerId,
      fullName: live.fullName,
      fatherOrHusbandName: nextGuardian,
      mobile: syncedMobile,
      whatsapp: syncedWa,
      whatsappSameAsMobile: Boolean(syncedWa && syncedMobile && syncedWa === syncedMobile),
      aadhaarMasked: syncedAadhaarMasked,
      panMasked: syncedPanMasked,
      village: nextVillage,
      ...(nextMasterBlock.areaType ? { areaType: nextMasterBlock.areaType } : {}),
      ...(nextMasterBlock.blockMunicipalityId
        ? { blockMunicipalityId: nextMasterBlock.blockMunicipalityId }
        : {}),
      blockMunicipality: nextBlock,
      wardId: syncedWard.wardId,
      wardNo: syncedWard.wardNo,
      district: live.district || '',
      pinCode: live.pinCode || '',
      country: syncedCountry,
      customerUpdatedAt: live.updatedAt,
      capturedAt: now,
      snapshotAt: now,
    };
    target.updatedAt = now;

    const auditEntry = annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CUSTOMER_PROFILE_SYNCED',
      caseId: target.caseId,
      beforeValues: prevFields,
      afterValues: {
        beneficiaryName: target.beneficiaryName,
        guardianName: target.guardianName,
        mobile: target.mobile,
        village: target.village,
        blockMunicipality: target.blockMunicipality,
        district: target.district,
        pinCode: target.pinCode,
      },
      note: `Synced updated fields (${diff.profileDiffFields.join(', ')}) from Customer ${live.customerId}`,
    });
    target.auditTrail.push(auditEntry);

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
      return fail(res, 'Failed to save synced case snapshot.', 503);
    }

    phase08Store?.recordBeforeAfterAudit({
      userId: actor.userId,
      userRole: actor.role,
      actionType: 'ANNAPURNA_CUSTOMER_SYNC',
      module: 'annapurna_yojana',
      recordId: target.caseId,
      beforeValues: prevFields,
      afterValues: { syncedFields: diff.profileDiffFields },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Web').slice(0, 140),
      actionResult: 'SUCCESS',
    });

    onPersistRuntime?.();
    return ok(res, projectCaseForActor(target, actor), `Synced ${diff.profileDiffFields.join(', ')} from Customer Profile.`);
  });

  // =========================================================================
  // 6. STATUS TRANSITION & RE-APPEAL WORKFLOW
  // =========================================================================
  app.post('/api/annapurna/cases/:caseId/status', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !canAccessAnnapurna(actor, 'EDIT')) {
      return fail(res, 'Forbidden: insufficient permissions to update Annapurna case status.', 403);
    }

    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId);
    if (!target || target.isArchived) {
      return fail(res, 'Annapurna Yojana case not found.', 404);
    }

    if (isTerminalStatus(target.status)) {
      return fail(
        res,
        `Case ${target.caseId} is in terminal status "${target.status}". Cannot change status once Disposed / Closed.`,
        422,
        'TERMINAL_STATUS_LOCKED'
      );
    }
    if (target.status === 'Rejected') {
      return fail(
        res,
        `Case ${target.caseId} is Rejected. Cannot transition normally — use the Re-appeal workflow to create a new Re-appeal Reference.`,
        422,
        'REJECTED_REAPPEAL_ONLY'
      );
    }

    const nextStatus = String(req.body?.nextStatus || '').trim() as AnnapurnaCaseStatus;
    const statusCfg = annapurnaStore.settings.statuses.find((s) => s.label === nextStatus || s.code === nextStatus);
    const isCustomActiveStatus = Boolean(statusCfg && statusCfg.active && !statusCfg.archivedAt);
    if (!ALL_ANNAPURNA_CASE_STATUSES.includes(nextStatus) && !isCustomActiveStatus) {
      return fail(res, 'Invalid or archived Annapurna Yojana case status.', 422);
    }
    if (statusCfg && (!statusCfg.active || statusCfg.archivedAt)) {
      return fail(res, `Status "${nextStatus}" is archived and cannot be selected.`, 422);
    }

    const requiresApproval =
      ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES.has(nextStatus) || Boolean(statusCfg?.requiresApprovalPermission);
    if (
      requiresApproval &&
      (!securityStore.hasPermission(actor, 'applications', 'APPROVE') || !hasMatrixPermission(actor, 'approveStatus'))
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
        `Forbidden: missing approval permission to transition case to ${nextStatus}.`,
        403
      );
    }

    // Check workflow transition validity (legacy strict transitions + dynamic Admin statuses)
    const isLegacyCase = ['Draft', 'Submitted', 'Document Verification', 'Verified', 'Disbursed', 'On Hold'].includes(target.status);
    if (isLegacyCase) {
      const allowedNext = ALLOWED_ANNAPURNA_TRANSITIONS[target.status] || [];
      if (!allowedNext.includes(nextStatus) && !isCustomActiveStatus) {
        return fail(
          res,
          `Invalid workflow transition from ${target.status} to ${nextStatus}.`,
          422
        );
      }
    }

    // Confirm step required for Approved / Payment Released in Case Management
    if (
      (nextStatus === 'Approved' || nextStatus === 'Payment Released') &&
      (req.body?.requireConfirmStep === true || !isLegacyCase) &&
      req.body?.confirmed !== true
    ) {
      return fail(
        res,
        `Explicit confirmation (confirmed: true) is required before changing status to "${nextStatus}".`,
        422,
        'CONFIRMATION_REQUIRED'
      );
    }

    const remarks = req.body?.remarks ? sanitizeText(String(req.body.remarks)).slice(0, 400) : '';
    const reason = req.body?.reason ? sanitizeText(String(req.body.reason)).slice(0, 400) : remarks;
    if ((nextStatus === 'Rejected' || nextStatus === 'On Hold') && !reason) {
      return fail(res, `Reason/remarks is mandatory when moving a case to ${nextStatus}.`, 422);
    }

    const prevSnapshot = JSON.parse(JSON.stringify(target)) as AnnapurnaCaseRecord;
    const now = new Date().toISOString();
    target.status = nextStatus;
    target.updatedAt = now;
    if (nextStatus === 'Rejected') target.rejectionReason = reason;
    if (nextStatus === 'On Hold') target.holdReason = reason;
    if (remarks) target.remarks = remarks;

    target.statusHistory = target.statusHistory || [];
    target.statusHistory.push({
      id: `ST-${Date.now()}-${target.statusHistory.length + 1}`,
      oldStatus: prevSnapshot.status,
      newStatus: nextStatus,
      changedBy: actor.userId,
      changedByRole: actor.role,
      timestamp: now,
      reason: reason || undefined,
      confirmed: Boolean(req.body?.confirmed),
    });

    const auditEntry = annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'STATUS_TRANSITION',
      caseId: target.caseId,
      fromStatus: prevSnapshot.status,
      toStatus: nextStatus,
      reason: reason || undefined,
      note: reason || `Moved from ${prevSnapshot.status} to ${nextStatus}`,
    });
    target.auditTrail.push(auditEntry);

    try {
      await commitRecordRevision({
        req,
        collection: 'annapurnaCases',
        docId: target.caseId,
        record: target as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
      await persistAuxSettingsIfPossible();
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
      afterValues: { status: target.status, reason },
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Unknown Client').slice(0, 140),
      actionResult: 'SUCCESS',
    });

    onPersistRuntime?.();
    return ok(res, projectCaseForActor(target, actor), `Case ${target.caseId} transitioned to ${nextStatus}.`);
  });

  // =========================================================================
  // 7. RE-APPEAL FROM REJECTED CASE (ADDS NEW REFERENCE RECORD)
  // =========================================================================
  app.post('/api/annapurna/cases/:caseId/reappeal', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'EDIT') || !hasMatrixPermission(actor, 'createReference')) {
      return fail(res, 'Forbidden: permission required to submit Re-appeal.', 403);
    }

    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!target) return fail(res, 'Annapurna case not found.', 404);
    if (target.status !== 'Rejected') {
      return fail(res, 'Re-appeal is only allowed for Rejected cases.', 422);
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const departmentCode = normalizePortalDepartmentScope(
      sanitizeText(String(body.departmentCode || ''))
    );
    const contactMethod = sanitizeText(String(body.contactMethod || '')).trim();
    const referenceNumber = sanitizeText(String(body.referenceNumber || '')).trim();
    const otherOptionName = sanitizeText(String(body.otherOptionName || '')).trim();
    const filingDate = sanitizeText(String(body.filingDate || AnnapurnaCalendarEngine.getTodayIstDate())).trim();
    const remarks = sanitizeText(String(body.remarks || '')).trim();

    const deptCfg = filterSelectableAnnapurnaPortalDepartments(
      annapurnaStore.settings.departments || []
    ).find((d) => normalizePortalDepartmentScope(d.code) === departmentCode);
    if (!deptCfg) return fail(res, 'Select a valid active Department.', 422);
    if (deptCfg.isOtherType) {
      const validOther = (deptCfg.otherSubOptions || []).some(
        (opt) => opt.toLowerCase() === otherOptionName.toLowerCase()
      );
      if (!validOther) {
        return fail(res, 'For "Other" department, select an Admin-defined option (free text is not allowed).', 422);
      }
    }
    if (!contactMethod) return fail(res, 'Contact Method is required.', 422);
    if (!referenceNumber) return fail(res, 'Re-appeal Reference Number is required.', 422);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filingDate)) return fail(res, 'Filing Date must be YYYY-MM-DD.', 422);
    if (!remarks) return fail(res, 'Re-appeal remarks/grounds are required.', 422);

    const dupRef = checkUniqueDepartmentReference(deptCfg.code, referenceNumber);
    if (dupRef) {
      return fail(
        res,
        `Reference Number "${referenceNumber}" already exists under ${deptCfg.name} (Case ${dupRef.caseId}).`,
        409,
        'DUPLICATE_REFERENCE_NO'
      );
    }

    const intervalRaw =
      body.followUpIntervalDays !== undefined && body.followUpIntervalDays !== null && body.followUpIntervalDays !== ''
        ? Number(body.followUpIntervalDays)
        : deptCfg.defaultFollowUpIntervalDays;
    const intervalDays =
      intervalRaw !== null && Number.isFinite(intervalRaw) && intervalRaw >= 0 ? Math.trunc(intervalRaw) : null;

    const schedulerSettings = erpStore?.appointmentSettings;
    const followUpCalc =
      intervalDays !== null && schedulerSettings
        ? AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
            filingDate,
            intervalDays,
            schedulerSettings,
            annapurnaStore.settings.calendar
          )
        : null;

    const now = new Date().toISOString();
    const refRecord: AnnapurnaCaseReference = {
      referenceId: `REF-${Date.now()}-${annapurnaStore.references.length + 1}`,
      caseId: target.caseId,
      departmentCode: deptCfg.code,
      departmentName: deptCfg.name,
      ...(deptCfg.isOtherType ? { otherOptionName } : {}),
      contactMethod,
      referenceNumber,
      filingDate,
      status: 'Re-appeal',
      remarks,
      followUpIntervalDays: intervalDays,
      nextFollowUpDate: followUpCalc?.scheduledDate || null,
      isReappeal: true,
      parentReferenceId: body.parentReferenceId ? String(body.parentReferenceId) : null,
      statusHistory: [
        {
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          newStatus: 'Re-appeal',
          note: `Re-appeal filed on Rejected case ${target.caseId}`,
        },
      ],
      remarksHistory: [
        {
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          newRemarks: remarks,
        },
      ],
      isArchived: false,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    annapurnaStore.references.unshift(refRecord);
    if (followUpCalc && intervalDays !== null) {
      const task: AnnapurnaFollowUpTask = {
        followUpId: `FUP-${Date.now()}-${annapurnaStore.followUps.length + 1}`,
        caseId: target.caseId,
        customerId: target.customerId,
        beneficiaryName: target.beneficiaryName,
        mobile: target.mobile,
        referenceId: refRecord.referenceId,
        departmentCode: deptCfg.code,
        departmentName: deptCfg.name,
        referenceNumber,
        startingDate: filingDate,
        intervalDays,
        scheduledDate: followUpCalc.scheduledDate,
        originalComputedDate: followUpCalc.originalComputedDate,
        shiftReason: followUpCalc.shiftReason,
        status: 'Open',
        notes: `Re-appeal follow-up (${deptCfg.name}: ${referenceNumber})`,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      };
      annapurnaStore.followUps.unshift(task);
    }

    target.updatedAt = now;
    const auditEntry = annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'REAPPEAL_REFERENCE_ADDED',
      caseId: target.caseId,
      note: `Re-appeal reference ${referenceNumber} added under ${deptCfg.name}: ${remarks}`,
    });
    target.auditTrail.push(auditEntry);

    await commitRecordRevision({
      req,
      collection: 'annapurnaCases',
      docId: target.caseId,
      record: target as unknown as Record<string, unknown>,
      actorUserId: actor.userId,
    });
    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, { caseRecord: projectCaseForActor(target, actor), reference: refRecord }, 'Re-appeal reference created.', 201);
  });

  // =========================================================================
  // 8. LEGACY TRANCHE ENDPOINT (PRESERVED FOR EXISTING TESTS)
  // =========================================================================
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
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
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
    return ok(res, projectCaseForActor(target, actor), `Disbursement tranche ${latestTranche!.trancheId} recorded.`, 201);
  });

  // =========================================================================
  // 9. PATCH CASE (FEES WITH AUDIT, REMARKS HISTORY, FIELDS) + SOFT ARCHIVE
  // =========================================================================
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
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!target) {
      return fail(res, 'Annapurna Yojana case not found.', 404);
    }

    const prevSnapshot = JSON.parse(JSON.stringify(target)) as AnnapurnaCaseRecord;
    const now = new Date().toISOString();

    if (body.serviceCharge !== undefined) {
      const nextSc = body.serviceCharge === null || body.serviceCharge === '' ? null : Number(body.serviceCharge);
      if (nextSc !== null && (!Number.isFinite(nextSc) || nextSc < 0)) {
        return fail(res, 'CSC Service Charge cannot be negative.', 422);
      }
      const cleanSc = nextSc === null ? null : Math.round(nextSc * 100) / 100;
      if (cleanSc !== target.serviceCharge) {
        const feeAudit = annapurnaStore.appendAuditLog({
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'FEE_UPDATED',
          caseId: target.caseId,
          beforeValues: { serviceCharge: target.serviceCharge },
          afterValues: { serviceCharge: cleanSc },
          reason: body.feeChangeReason ? sanitizeText(String(body.feeChangeReason)) : undefined,
          note: `CSC Service Charge updated from ${target.serviceCharge ?? 'blank'} to ${cleanSc ?? 'blank'}`,
        });
        target.auditTrail.push(feeAudit);
        target.serviceCharge = cleanSc;
      }
    }

    if (body.govtFee !== undefined) {
      const nextGf = body.govtFee === null || body.govtFee === '' ? null : Number(body.govtFee);
      if (nextGf !== null && (!Number.isFinite(nextGf) || nextGf < 0)) {
        return fail(res, 'Government Fee cannot be negative.', 422);
      }
      const cleanGf = nextGf === null ? null : Math.round(nextGf * 100) / 100;
      if (cleanGf !== target.govtFee) {
        const feeAudit = annapurnaStore.appendAuditLog({
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'FEE_UPDATED',
          caseId: target.caseId,
          beforeValues: { govtFee: target.govtFee },
          afterValues: { govtFee: cleanGf },
          reason: body.feeChangeReason ? sanitizeText(String(body.feeChangeReason)) : undefined,
          note: `Government Fee updated from ${target.govtFee ?? 'blank'} to ${cleanGf ?? 'blank'}`,
        });
        target.auditTrail.push(feeAudit);
        target.govtFee = cleanGf;
      }
    }
    target.totalFee = Math.round(((target.serviceCharge ?? 0) + (target.govtFee ?? 0)) * 100) / 100;

    if (typeof body.beneficiaryName === 'string' && body.beneficiaryName.trim().length >= 2) {
      target.beneficiaryName = sanitizeText(body.beneficiaryName).trim();
    }
    if (typeof body.guardianName === 'string') {
      target.guardianName = sanitizeText(body.guardianName).trim();
    }
    if (typeof body.headOfFamilyName === 'string') {
      target.headOfFamilyName = sanitizeText(body.headOfFamilyName).trim().slice(0, 120);
    }
    if (body.rationCardCategory !== undefined) {
      const nextCat = sanitizeText(String(body.rationCardCategory || '')).trim() as RationCardCategory;
      if (nextCat !== target.rationCardCategory) {
        if (!CASE_MANAGEMENT_RATION_CATEGORIES.includes(nextCat as CaseManagementRationCategory)) {
          return fail(res, 'Ration Card Category must be PHH, AAY, SPHH, RKSY-I, or RKSY-II.', 422);
        }
        const catAudit = annapurnaStore.appendAuditLog({
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'RATION_CARD_CATEGORY_UPDATED',
          caseId: target.caseId,
          beforeValues: { rationCardCategory: target.rationCardCategory },
          afterValues: { rationCardCategory: nextCat },
          note: `Ration Card Category updated from ${target.rationCardCategory} to ${nextCat}`,
        });
        target.auditTrail.push(catAudit);
        target.rationCardCategory = nextCat;
      }
    }
    if (typeof body.village === 'string') {
      target.village = sanitizeText(body.village).slice(0, 120);
    }
    if (
      body.areaType !== undefined ||
      body.blockMunicipalityId !== undefined ||
      typeof body.blockMunicipality === 'string'
    ) {
      const reqArea =
        body.areaType !== undefined
          ? normalizeBlockAreaType(body.areaType)
          : target.areaType || '';
      const reqId =
        body.blockMunicipalityId !== undefined
          ? String(body.blockMunicipalityId ?? '').trim()
          : '';
      const reqName =
        body.blockMunicipality !== undefined
          ? sanitizeBlockMunicipalityName(body.blockMunicipality)
          : '';
      if ((body.blockMunicipalityId === '' || body.blockMunicipalityId === null) && !reqName) {
        target.blockMunicipalityId = undefined;
        target.blockMunicipality = '';
        target.areaType = reqArea || undefined;
      } else if (reqId || reqName) {
        const matched = resolveBlockMunicipalityRecord(
          phase03Store?.blockMunicipalityMaster ?? [],
          {
            blockMunicipalityId: reqId,
            blockMunicipality: reqName,
            areaType: reqArea,
          }
        );
        if (matched) {
          const keepingExisting =
            Boolean(target.blockMunicipalityId && matched.id === target.blockMunicipalityId) ||
            (!target.blockMunicipalityId &&
              Boolean(target.blockMunicipality) &&
              matched.name.toLowerCase() === target.blockMunicipality.trim().toLowerCase());
          if (matched.status !== 'Active' && !keepingExisting) {
            return fail(
              res,
              `"${matched.name}" is inactive. Please choose an active Block / Municipality.`,
              422
            );
          }
          target.areaType = matched.areaType;
          target.blockMunicipalityId = matched.id;
          target.blockMunicipality = matched.name;
        } else {
          target.areaType = reqArea || target.areaType;
          target.blockMunicipalityId = undefined;
          target.blockMunicipality = reqName.slice(0, 120);
        }
      } else if (body.areaType !== undefined) {
        target.areaType = reqArea || undefined;
      }
    }
    if (typeof body.district === 'string') {
      target.district = sanitizeText(body.district).slice(0, 120);
    }
    if (typeof body.pinCode === 'string') {
      const p = body.pinCode.replace(/\D/g, '').slice(0, 6);
      if (p && !/^\d{6}$/.test(p)) return fail(res, 'PIN Code must be 6 digits.', 422);
      target.pinCode = p;
    }
    if (typeof body.whatsapp === 'string') {
      target.whatsapp = body.whatsapp.replace(/\D/g, '').slice(-10);
    }
    if (body.whatsappSameAsMobile !== undefined) {
      target.whatsappSameAsMobile = Boolean(body.whatsappSameAsMobile);
    }
    if (typeof body.wardId === 'string') {
      target.wardId = sanitizeText(body.wardId).trim().slice(0, 80) || undefined;
    }
    if (typeof body.wardNo === 'string') {
      target.wardNo = sanitizeText(body.wardNo).trim().slice(0, 80) || undefined;
    }
    if (typeof body.country === 'string') {
      target.country = sanitizeText(body.country).trim().slice(0, 80) || undefined;
    }
    if (Array.isArray(body.portalReferences)) {
      const portalValidation = validatePortalReferencesInput(body.portalReferences, {
        excludeCaseId: target.caseId,
      });
      if (!portalValidation.ok) {
        return fail(res, portalValidation.message, portalValidation.status, portalValidation.code);
      }
      target.portalReferences = portalValidation.portalReferences;
      const latest =
        [...portalValidation.portalReferences].reverse().find((r) => Boolean(r.refNo)) ||
        (portalValidation.portalReferences.length > 0
          ? portalValidation.portalReferences[portalValidation.portalReferences.length - 1]
          : undefined);
      target.portalClaimRefNo = latest?.refNo || undefined;
      target.portalClaimDepartmentCode = latest?.refNo ? latest.scope : undefined;
    } else if (typeof body.portalClaimRefNo === 'string') {
      const refNo = sanitizeText(body.portalClaimRefNo).trim().slice(0, 80);
      const dept = sanitizeText(
        String(body.portalClaimDepartmentCode || target.portalClaimDepartmentCode || 'CITIZEN_PORTAL')
      )
        .trim()
        .toUpperCase();
      if (dept === 'GEN' || dept === 'NONE') {
        return fail(res, 'Invalid Portal / Dept Scope.', 422);
      }
      if (refNo) {
        if (checkUniqueDepartmentReference(dept, refNo, undefined, target.caseId)) {
          return fail(res, `Reference Number "${refNo}" already exists under ${dept}.`, 409, 'DUPLICATE_REFERENCE_NO');
        }
      }
      target.portalClaimRefNo = refNo || undefined;
      target.portalClaimDepartmentCode = refNo ? dept : undefined;
    }
    if (typeof body.remarks === 'string') {
      const nextRemarks = sanitizeText(body.remarks).slice(0, 500);
      if (nextRemarks !== (target.remarks || '')) {
        target.remarksHistory = target.remarksHistory || [];
        target.remarksHistory.push({
          id: `RM-${Date.now()}-${target.remarksHistory.length + 1}`,
          previousRemarks: target.remarks || '',
          newRemarks: nextRemarks,
          changedBy: actor.userId,
          changedByRole: actor.role,
          timestamp: now,
        });
        target.remarks = nextRemarks;
      }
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
    const updAudit = annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CASE_UPDATED',
      caseId: target.caseId,
      note: 'Updated beneficiary details, fees, remarks or verification checklist',
    });
    target.auditTrail.push(updAudit);

    try {
      await commitRecordRevision({
        req,
        collection: 'annapurnaCases',
        docId: target.caseId,
        record: target as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
      await persistAuxSettingsIfPossible();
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
    return ok(res, projectCaseForActor(target, actor), `Case ${target.caseId} updated.`);
  });

  app.post('/api/annapurna/cases/:caseId/archive', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'archiveCase') || actor.role === 'CUSTOMER' || actor.role === 'AUDITOR') {
      return fail(res, 'Forbidden: missing permission to soft-archive Annapurna cases.', 403);
    }
    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!target) return fail(res, 'Annapurna case not found.', 404);
    const reason = sanitizeText(String(req.body?.reason || '')).trim();
    if (!reason || reason.length < 3) {
      return fail(res, 'Archive reason is mandatory (records are never deleted).', 422);
    }

    const now = new Date().toISOString();
    target.isArchived = true;
    target.archivedAt = now;
    target.archivedBy = actor.userId;
    target.archiveReason = reason;
    target.updatedAt = now;

    const audit = annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CASE_SOFT_ARCHIVED',
      caseId: target.caseId,
      reason,
      note: `Soft-archived case ${target.caseId}: ${reason}`,
    });
    target.auditTrail.push(audit);

    await commitRecordRevision({
      req,
      collection: 'annapurnaCases',
      docId: target.caseId,
      record: target as unknown as Record<string, unknown>,
      actorUserId: actor.userId,
    });
    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, projectCaseForActor(target, actor), `Case ${target.caseId} archived (audit history preserved).`);
  });

  // =========================================================================
  // 10. CASE REFERENCES (MULTIPLE INDEPENDENT RECORDS + AUTO FOLLOW-UP CLOSURE)
  // =========================================================================
  app.get('/api/annapurna/cases/:caseId/references', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) return fail(res, 'Forbidden.', 403);
    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const refs = annapurnaStore.references
      .filter((r) => r.caseId === caseId && !r.isArchived)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return ok(res, refs);
  });

  app.post('/api/annapurna/cases/:caseId/references', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !hasMatrixPermission(actor, 'createReference')) {
      return fail(res, 'Forbidden: insufficient permissions to add Case Reference.', 403);
    }
    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!target) return fail(res, 'Annapurna case not found.', 404);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const departmentCode = normalizePortalDepartmentScope(
      sanitizeText(String(body.departmentCode || ''))
    );
    const contactMethod = sanitizeText(String(body.contactMethod || '')).trim();
    const referenceNumber = sanitizeText(String(body.referenceNumber || '')).trim();
    const otherOptionName = sanitizeText(String(body.otherOptionName || '')).trim();
    const filingDate = sanitizeText(String(body.filingDate || AnnapurnaCalendarEngine.getTodayIstDate())).trim();
    const status = (sanitizeText(String(body.status || 'Open')).trim() || 'Open') as AnnapurnaReferenceStatus;
    const remarks = sanitizeText(String(body.remarks || '')).trim();

    const deptCfg = filterSelectableAnnapurnaPortalDepartments(
      annapurnaStore.settings.departments || []
    ).find((d) => normalizePortalDepartmentScope(d.code) === departmentCode);
    if (!deptCfg) return fail(res, 'Select a valid active Department.', 422);
    if (deptCfg.isOtherType) {
      const validOther = (deptCfg.otherSubOptions || []).some(
        (opt) => opt.toLowerCase() === otherOptionName.toLowerCase()
      );
      if (!validOther) {
        return fail(res, 'For "Other" department, select an option from Admin-managed list (free text is disallowed).', 422);
      }
    }
    if (!contactMethod) return fail(res, 'Contact Method is required.', 422);
    if (!referenceNumber) return fail(res, 'Reference Number is required.', 422);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filingDate)) return fail(res, 'Filing Date must be YYYY-MM-DD.', 422);

    const dupRef = checkUniqueDepartmentReference(deptCfg.code, referenceNumber);
    if (dupRef) {
      return fail(
        res,
        `Reference Number "${referenceNumber}" already exists in ${deptCfg.name} (Case ${dupRef.caseId}).`,
        409,
        'DUPLICATE_REFERENCE_NO'
      );
    }

    const intervalRaw =
      body.followUpIntervalDays !== undefined && body.followUpIntervalDays !== null && body.followUpIntervalDays !== ''
        ? Number(body.followUpIntervalDays)
        : deptCfg.defaultFollowUpIntervalDays;
    const intervalDays =
      intervalRaw !== null && Number.isFinite(intervalRaw) && intervalRaw >= 0 ? Math.trunc(intervalRaw) : null;

    const schedulerSettings = erpStore?.appointmentSettings;
    const followUpCalc =
      status !== 'Closed' && intervalDays !== null && schedulerSettings
        ? AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
            filingDate,
            intervalDays,
            schedulerSettings,
            annapurnaStore.settings.calendar
          )
        : null;

    const now = new Date().toISOString();
    const refRecord: AnnapurnaCaseReference = {
      referenceId: `REF-${Date.now()}-${annapurnaStore.references.length + 1}`,
      caseId: target.caseId,
      departmentCode: deptCfg.code,
      departmentName: deptCfg.name,
      ...(deptCfg.isOtherType ? { otherOptionName } : {}),
      contactMethod,
      referenceNumber,
      filingDate,
      status,
      remarks,
      followUpIntervalDays: intervalDays,
      nextFollowUpDate: followUpCalc?.scheduledDate || null,
      isReappeal: Boolean(body.isReappeal),
      statusHistory: [
        {
          timestamp: now,
          actorUserId: actor.userId,
          actorRole: actor.role,
          newStatus: status,
          note: 'Reference created',
        },
      ],
      remarksHistory: remarks
        ? [
            {
              timestamp: now,
              actorUserId: actor.userId,
              actorRole: actor.role,
              newRemarks: remarks,
            },
          ]
        : [],
      isArchived: false,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    annapurnaStore.references.unshift(refRecord);

    let createdFollowUp: AnnapurnaFollowUpTask | null = null;
    if (followUpCalc && intervalDays !== null && status !== 'Closed') {
      createdFollowUp = {
        followUpId: `FUP-${Date.now()}-${annapurnaStore.followUps.length + 1}`,
        caseId: target.caseId,
        customerId: target.customerId,
        beneficiaryName: target.beneficiaryName,
        mobile: target.mobile,
        referenceId: refRecord.referenceId,
        departmentCode: deptCfg.code,
        departmentName: deptCfg.name,
        referenceNumber,
        startingDate: filingDate,
        intervalDays,
        scheduledDate: followUpCalc.scheduledDate,
        originalComputedDate: followUpCalc.originalComputedDate,
        shiftReason: followUpCalc.shiftReason,
        status: 'Open',
        notes: `Check ${deptCfg.name} (${referenceNumber}) status`,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      };
      annapurnaStore.followUps.unshift(createdFollowUp);
    }

    target.updatedAt = now;
    const refAudit = annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'REFERENCE_ADDED',
      caseId: target.caseId,
      note: `Added ${deptCfg.name} reference ${referenceNumber} (${contactMethod})`,
    });
    target.auditTrail.push(refAudit);

    await commitRecordRevision({
      req,
      collection: 'annapurnaCases',
      docId: target.caseId,
      record: target as unknown as Record<string, unknown>,
      actorUserId: actor.userId,
    });
    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(
      res,
      { reference: refRecord, followUp: createdFollowUp },
      `Reference ${referenceNumber} added to ${target.caseId}.`,
      201
    );
  });

  app.post('/api/annapurna/portal-mail/log', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      actor.role === 'AUDITOR' ||
      (!canAccessAnnapurna(actor, 'ADD') && !canAccessAnnapurna(actor, 'EDIT'))
    ) {
      return fail(res, 'Forbidden: insufficient permission to send or log department mail.', 403);
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawScope = sanitizeText(String(body.scope || MERGED_WCD_SWM_DEPT_CODE))
      .trim()
      .toUpperCase()
      .slice(0, 40);
    const scope = normalizePortalDepartmentScope(rawScope);
    if (!isWcdSocialWelfareDepartment(scope)) {
      return fail(
        res,
        'Portal mail dispatch is only enabled for Women & Child Department / Social Welfare Mail.',
        422
      );
    }

    const recipientEmail = sanitizeText(String(body.recipientEmail ?? ''))
      .trim()
      .slice(0, 160);
    if (recipientEmail && !isValidOptionalEmail(recipientEmail)) {
      return fail(res, `Invalid Recipient Department Email "${recipientEmail}".`, 422);
    }
    const mailSubject = sanitizeText(String(body.mailSubject ?? '')).trim().slice(0, 240);
    const refNo = sanitizeText(String(body.refNo ?? '')).trim().slice(0, 80);
    const beneficiaryName = sanitizeText(String(body.beneficiaryName ?? '')).trim().slice(0, 140);
    const actionRaw = String(body.action ?? 'LOG').trim().toUpperCase();
    const isSendAction = actionRaw === 'SEND';
    const mailStatus: 'SENT' | 'LOGGED' = isSendAction ? 'SENT' : 'LOGGED';
    const mailDeliveryMethod: 'MAILTO' | 'MANUAL_LOG' = isSendAction ? 'MAILTO' : 'MANUAL_LOG';
    const now = new Date().toISOString();

    const optionalCaseId = sanitizeText(String(body.caseId ?? '')).trim();
    if (optionalCaseId) {
      const target = annapurnaStore.cases.find(
        (c) => c.caseId === optionalCaseId && !c.isArchived
      );
      if (!target) {
        return fail(res, 'Annapurna case not found.', 404);
      }
      const nextEntry: AnnapurnaPortalReference = {
        scope,
        refNo,
        ...(recipientEmail ? { recipientEmail } : {}),
        ...(mailSubject ? { mailSubject } : {}),
        mailStatus,
        mailSentAt: now,
        mailLoggedBy: actor.userId,
        mailDeliveryMethod,
      };
      const refs = Array.isArray(target.portalReferences) ? [...target.portalReferences] : [];
      const matchIdx = refs.findIndex(
        (pr) =>
          normalizePortalDepartmentScope(pr.scope) === scope &&
          (!refNo || String(pr.refNo || '').trim().toUpperCase() === refNo.toUpperCase())
      );
      if (matchIdx >= 0) {
        refs[matchIdx] = { ...refs[matchIdx], ...nextEntry };
      } else {
        refs.push(nextEntry);
      }
      target.portalReferences = refs;
      target.updatedAt = now;
      await commitRecordRevision({
        req,
        collection: 'annapurnaCases',
        docId: target.caseId,
        record: target as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
    }

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PORTAL_MAIL_LOGGED',
      ...(optionalCaseId ? { caseId: optionalCaseId } : {}),
      note: `${mailStatus} mail for ${MERGED_WCD_SWM_DEPT_NAME}${refNo ? ` (${refNo})` : ''}${recipientEmail ? ` -> ${recipientEmail}` : ''}${mailSubject ? ` | Subject: ${mailSubject}` : ''}${beneficiaryName ? ` | Beneficiary: ${beneficiaryName}` : ''}`,
    });
    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();

    return ok(
      res,
      {
        scope,
        ...(refNo ? { refNo } : {}),
        ...(recipientEmail ? { recipientEmail } : {}),
        ...(mailSubject ? { mailSubject } : {}),
        mailStatus,
        mailSentAt: now,
        mailLoggedBy: actor.userId,
        mailDeliveryMethod,
      },
      isSendAction ? 'Portal mail client launched & logged.' : 'Portal mail entry logged.',
      200
    );
  });

  app.patch('/api/annapurna/cases/:caseId/references/:referenceId', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !canAccessAnnapurna(actor, 'EDIT')) {
      return fail(res, 'Forbidden.', 403);
    }
    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const referenceId = sanitizeText(String(req.params.referenceId || '')).trim();
    const ref = annapurnaStore.references.find(
      (r) => r.caseId === caseId && r.referenceId === referenceId && !r.isArchived
    );
    if (!ref) return fail(res, 'Reference record not found.', 404);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();

    if (typeof body.status === 'string' && body.status.trim() && body.status.trim() !== ref.status) {
      const nextStatus = body.status.trim() as AnnapurnaReferenceStatus;
      ref.statusHistory.push({
        timestamp: now,
        actorUserId: actor.userId,
        actorRole: actor.role,
        oldStatus: ref.status,
        newStatus: nextStatus,
        note: body.note ? sanitizeText(String(body.note)) : undefined,
      });
      ref.status = nextStatus;

      // Auto-close linked Follow-ups when Reference becomes Closed
      if (nextStatus === 'Closed') {
        for (const fup of annapurnaStore.followUps) {
          if (fup.referenceId === ref.referenceId && fup.status === 'Open') {
            fup.status = 'Auto-Closed';
            fup.completionNotes = 'Auto-closed because linked Reference was marked Closed';
            fup.completedAt = now;
            fup.completedBy = actor.userId;
            fup.updatedAt = now;
          }
        }
      }
    }

    if (typeof body.remarks === 'string' && sanitizeText(body.remarks).trim() !== ref.remarks) {
      const nextRemarks = sanitizeText(body.remarks).trim();
      ref.remarksHistory.push({
        timestamp: now,
        actorUserId: actor.userId,
        actorRole: actor.role,
        oldRemarks: ref.remarks,
        newRemarks: nextRemarks,
      });
      ref.remarks = nextRemarks;
    }

    ref.updatedAt = now;
    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'REFERENCE_UPDATED',
      caseId,
      note: `Updated reference ${ref.referenceNumber} -> Status: ${ref.status}`,
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, ref, 'Reference updated.');
  });

  // =========================================================================
  // 11. FOLLOW-UPS (INTERNAL TASKS: OVERDUE / TODAY / UPCOMING)
  // =========================================================================
  app.get('/api/annapurna/follow-ups', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW') || actor.role === 'CUSTOMER') {
      return fail(res, 'Forbidden.', 403);
    }
    const todayIst = AnnapurnaCalendarEngine.getTodayIstDate();
    const caseIdFilter = typeof req.query.caseId === 'string' ? req.query.caseId.trim() : '';
    const activeCaseIds = new Set(annapurnaStore.cases.filter((c) => !c.isArchived).map((c) => c.caseId));

    const visible = annapurnaStore.followUps
      .filter((f) => activeCaseIds.has(f.caseId))
      .filter((f) => !caseIdFilter || f.caseId === caseIdFilter)
      .sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate));

    const overdue = visible.filter((f) => f.status === 'Open' && f.scheduledDate < todayIst);
    const today = visible.filter((f) => f.status === 'Open' && f.scheduledDate === todayIst);
    const upcoming = visible.filter((f) => f.status === 'Open' && f.scheduledDate > todayIst);
    const completed = visible.filter((f) => f.status === 'Completed' || f.status === 'Auto-Closed');

    return ok(res, {
      todayIst,
      overdue,
      today,
      upcoming,
      completed,
      all: visible,
    });
  });

  app.get('/api/annapurna/follow-ups/preview', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW') || actor.role === 'CUSTOMER') {
      return fail(res, 'Forbidden.', 403);
    }
    const todayIst = AnnapurnaCalendarEngine.getTodayIstDate();
    const startingDate =
      typeof req.query.startingDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.startingDate.trim())
        ? req.query.startingDate.trim()
        : todayIst;
    const manualDate =
      typeof req.query.manualDate === 'string' ? sanitizeText(req.query.manualDate).trim() : '';
    const hasInterval =
      typeof req.query.intervalDays === 'string' && req.query.intervalDays.trim() !== '';

    const schedulerSettings = getEffectiveSchedulerSettings();
    const advanceBookingDays = Math.max(
      1,
      Math.round(Number(schedulerSettings.advanceBookingDays) || 14)
    );
    const maxAdvanceDate = AnnapurnaCalendarEngine.addCalendarDays(todayIst, advanceBookingDays);
    const canOverrideAdvanceBooking = hasMatrixPermission(actor, 'advanceBooking');

    if (manualDate) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(manualDate)) {
        return fail(res, 'manualDate must be YYYY-MM-DD.', 422);
      }
      if (manualDate < todayIst) {
        return fail(res, 'Next Follow-up Date cannot be in the past.', 422, 'PAST_FOLLOWUP_DATE');
      }
      const calc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
        manualDate,
        0,
        schedulerSettings,
        annapurnaStore.settings.calendar
      );
      return ok(res, {
        todayIst,
        mode: 'manual' as const,
        intervalDays: null,
        originalComputedDate: calc.originalComputedDate,
        scheduledDate: calc.scheduledDate,
        shiftReason: calc.shiftReason,
        advanceBookingDays,
        maxAdvanceDate,
        isBeyondAdvanceWindow: calc.scheduledDate > maxAdvanceDate,
        canOverrideAdvanceBooking,
      });
    }

    if (hasInterval) {
      const intervalNum = Number(req.query.intervalDays);
      if (!Number.isFinite(intervalNum) || !Number.isInteger(intervalNum) || intervalNum < 0 || intervalNum > 3650) {
        return fail(res, 'intervalDays must be a valid non-negative integer.', 422);
      }
      const calc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
        startingDate,
        intervalNum,
        schedulerSettings,
        annapurnaStore.settings.calendar
      );
      return ok(res, {
        todayIst,
        mode: 'interval' as const,
        intervalDays: intervalNum,
        originalComputedDate: calc.originalComputedDate,
        scheduledDate: calc.scheduledDate,
        shiftReason: calc.shiftReason,
        advanceBookingDays,
        maxAdvanceDate,
        isBeyondAdvanceWindow: calc.scheduledDate > maxAdvanceDate,
        canOverrideAdvanceBooking,
      });
    }

    return fail(res, 'Provide intervalDays or manualDate to calculate follow-up date.', 422);
  });

  app.post('/api/annapurna/follow-ups', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !hasMatrixPermission(actor, 'createFollowUp')) {
      return fail(res, 'Forbidden: insufficient permissions to create Follow-up.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const caseId = sanitizeText(String(body.caseId || '')).trim();
    const target = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!target) return fail(res, 'Annapurna case not found.', 404);

    const startingDate = sanitizeText(
      String(body.startingDate || AnnapurnaCalendarEngine.getTodayIstDate())
    ).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startingDate)) {
      return fail(res, 'Starting Date must be YYYY-MM-DD.', 422);
    }
    const intervalDays = Number(body.intervalDays);
    if (!Number.isFinite(intervalDays) || intervalDays < 0) {
      return fail(res, 'Follow-up Interval (days) must be 0 or positive.', 422);
    }

    const schedulerSettings = erpStore?.appointmentSettings;
    if (!schedulerSettings) return fail(res, 'Scheduler settings unavailable.', 503);

    const ref = body.referenceId
      ? annapurnaStore.references.find((r) => r.referenceId === String(body.referenceId) && r.caseId === caseId)
      : undefined;
    if (ref && ref.status === 'Closed') {
      return fail(res, 'Cannot create follow-up on a Closed Reference.', 422);
    }

    const calc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
      startingDate,
      intervalDays,
      schedulerSettings,
      annapurnaStore.settings.calendar
    );

    const now = new Date().toISOString();
    const task: AnnapurnaFollowUpTask = {
      followUpId: `FUP-${Date.now()}-${annapurnaStore.followUps.length + 1}`,
      caseId: target.caseId,
      customerId: target.customerId,
      beneficiaryName: target.beneficiaryName,
      mobile: target.mobile,
      referenceId: ref?.referenceId || null,
      departmentCode: ref?.departmentCode,
      departmentName: ref?.departmentName,
      referenceNumber: ref?.referenceNumber,
      startingDate,
      intervalDays: Math.trunc(intervalDays),
      scheduledDate: calc.scheduledDate,
      originalComputedDate: calc.originalComputedDate,
      shiftReason: calc.shiftReason,
      status: 'Open',
      notes: sanitizeText(String(body.notes || 'Check portal / department application status')).slice(0, 300),
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    annapurnaStore.followUps.unshift(task);
    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'FOLLOWUP_CREATED',
      caseId: target.caseId,
      note: `Internal follow-up scheduled for ${task.scheduledDate} (interval ${task.intervalDays}d${calc.shiftReason ? `; shifted: ${calc.shiftReason}` : ''})`,
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, task, `Internal follow-up scheduled for ${task.scheduledDate}.`, 201);
  });

  app.post('/api/annapurna/follow-ups/:followUpId/complete', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !hasMatrixPermission(actor, 'createFollowUp')) {
      return fail(res, 'Forbidden.', 403);
    }
    const followUpId = sanitizeText(String(req.params.followUpId || '')).trim();
    const task = annapurnaStore.followUps.find((f) => f.followUpId === followUpId);
    if (!task) return fail(res, 'Follow-up task not found.', 404);
    const now = new Date().toISOString();
    task.status = 'Completed';
    task.completedBy = actor.userId;
    task.completedAt = now;
    task.completionNotes = req.body?.notes ? sanitizeText(String(req.body.notes)).slice(0, 300) : 'Completed';
    task.updatedAt = now;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'FOLLOWUP_COMPLETED',
      caseId: task.caseId,
      note: `Follow-up ${task.followUpId} completed: ${task.completionNotes}`,
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, task, 'Follow-up marked completed.');
  });

  // =========================================================================
  // 12. ADMIN SETTINGS (DEPARTMENTS, STATUSES, RATION RULE, PERMISSION MATRIX)
  // =========================================================================
  app.get('/api/annapurna/settings', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) return fail(res, 'Forbidden.', 403);
    ensureWbsedclRemovedFromDefaultSettings(true);
    ensureWcdSocialWelfareDepartmentMerged(true);
    const schedulerSettings = erpStore?.appointmentSettings;
    const todayIst = AnnapurnaCalendarEngine.getTodayIstDate();
    const daySchedule = schedulerSettings
      ? AnnapurnaCalendarEngine.resolveScheduleForDate(schedulerSettings, annapurnaStore.settings.calendar, todayIst)
      : null;

    return ok(res, {
      settings: {
        ...annapurnaStore.settings,
        permissionMatrix: {
          ...createDefaultAnnapurnaSettings().permissionMatrix,
          ...(annapurnaStore.settings.permissionMatrix || {}),
        },
      },
      schedulerSnapshot: schedulerSettings
        ? {
            dailyCapacity: schedulerSettings.dailyCapacity,
            slotDurationMinutes: schedulerSettings.slotDurationMinutes,
            maxCustomersPerSlot: schedulerSettings.maxCustomersPerSlot ?? 1,
            advanceBookingDays: schedulerSettings.advanceBookingDays ?? 14,
            startTime: schedulerSettings.startTime,
            endTime: schedulerSettings.endTime,
            startTimeDisplay: formatTime12h(schedulerSettings.startTime),
            endTimeDisplay: formatTime12h(schedulerSettings.endTime),
            lunchBreakEnabled: schedulerSettings.lunchBreakEnabled !== false,
            lunchStartTime: schedulerSettings.lunchStartTime || '13:00',
            lunchEndTime: schedulerSettings.lunchEndTime || '14:00',
            lunchStartDisplay: formatTime12h(schedulerSettings.lunchStartTime || '13:00'),
            lunchEndDisplay: formatTime12h(schedulerSettings.lunchEndTime || '14:00'),
            timezone: schedulerSettings.timezone,
          }
        : null,
      todaySlotSummary: daySchedule,
    });
  });

  app.patch('/api/annapurna/settings', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required to modify Annapurna module settings.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    const prev = structuredClone(annapurnaStore.settings);

    if (body.rationCardMode) {
      const m = String(body.rationCardMode) as RationCardFieldMode;
      if (!['MANDATORY', 'OPTIONAL', 'HIDDEN'].includes(m)) {
        return fail(res, 'rationCardMode must be MANDATORY, OPTIONAL, or HIDDEN.', 422);
      }
      annapurnaStore.settings.rationCardMode = m;
    }
    if (body.defaultServiceCharge !== undefined) {
      const v = body.defaultServiceCharge === null || body.defaultServiceCharge === '' ? null : Number(body.defaultServiceCharge);
      if (v !== null && (!Number.isFinite(v) || v < 0)) {
        return fail(res, 'Default CSC Service Charge cannot be negative.', 422);
      }
      annapurnaStore.settings.defaultServiceCharge = v === null ? null : Math.round(v * 100) / 100;
    }
    if (body.defaultGovtFee !== undefined) {
      const v = body.defaultGovtFee === null || body.defaultGovtFee === '' ? null : Number(body.defaultGovtFee);
      if (v !== null && (!Number.isFinite(v) || v < 0)) {
        return fail(res, 'Default Government Fee cannot be negative.', 422);
      }
      annapurnaStore.settings.defaultGovtFee = v === null ? null : Math.round(v * 100) / 100;
    }

    annapurnaStore.settings.updatedAt = now;
    annapurnaStore.settings.updatedBy = actor.userId;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'SETTINGS_UPDATED',
      beforeValues: {
        rationCardMode: prev.rationCardMode,
        defaultServiceCharge: prev.defaultServiceCharge,
        defaultGovtFee: prev.defaultGovtFee,
      },
      afterValues: {
        rationCardMode: annapurnaStore.settings.rationCardMode,
        defaultServiceCharge: annapurnaStore.settings.defaultServiceCharge,
        defaultGovtFee: annapurnaStore.settings.defaultGovtFee,
      },
      note: 'Updated Annapurna general & fee settings',
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, annapurnaStore.settings, 'Annapurna module settings updated.');
  });

  app.patch('/api/annapurna/settings/departments', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required.', 403);
    }
    const items = Array.isArray(req.body?.departments) ? (req.body.departments as AnnapurnaDepartmentConfig[]) : null;
    if (!items || items.length === 0) {
      return fail(res, 'departments array is required.', 422);
    }
    const now = new Date().toISOString();
    const cleaned: AnnapurnaDepartmentConfig[] = [];
    for (let idx = 0; idx < items.length; idx += 1) {
      const d = items[idx];
      const name = sanitizeText(String(d.name || '')).trim();
      const code = sanitizeText(String(d.code || name)).toUpperCase().replace(/[^A-Z0-9_]+/g, '_');
      if (!name || !code) return fail(res, 'Each department requires a valid name and code.', 422);
      const defaultRecipientEmail = sanitizeText(String(d.defaultRecipientEmail || ''))
        .trim()
        .slice(0, 160);
      if (defaultRecipientEmail && !isValidOptionalEmail(defaultRecipientEmail)) {
        return fail(
          res,
          `Invalid default recipient email "${defaultRecipientEmail}" on department "${name}".`,
          422
        );
      }
      const interval =
        d.defaultFollowUpIntervalDays === null || d.defaultFollowUpIntervalDays === undefined
          ? null
          : Math.max(0, Math.trunc(Number(d.defaultFollowUpIntervalDays)));
      cleaned.push({
        code,
        name,
        contactMethods: Array.isArray(d.contactMethods) && d.contactMethods.length > 0
          ? d.contactMethods.map((m) => sanitizeText(String(m)).trim()).filter(Boolean)
          : ['Official Portal'],
        defaultFollowUpIntervalDays: interval,
        ...(defaultRecipientEmail ? { defaultRecipientEmail } : {}),
        isOtherType: Boolean(d.isOtherType),
        otherSubOptions: Array.isArray(d.otherSubOptions)
          ? d.otherSubOptions.map((o) => sanitizeText(String(o)).trim()).filter(Boolean)
          : undefined,
        active: d.active !== false,
        archivedAt: d.active === false ? d.archivedAt || now : null,
        displayOrder: Number.isFinite(Number(d.displayOrder)) ? Number(d.displayOrder) : idx + 1,
        updatedBy: actor.userId,
        updatedAt: now,
      });
    }
    annapurnaStore.settings.departments = mergeWcdAndSocialWelfareDepartments(cleaned, now).departments;
    annapurnaStore.settings.wbsedclDepartmentMigrated = false;
    annapurnaStore.settings.wbsedclRemovedFromDefaults = true;
    annapurnaStore.settings.wcdSocialWelfareMerged = true;
    annapurnaStore.settings.updatedAt = now;
    annapurnaStore.settings.updatedBy = actor.userId;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'DEPARTMENTS_UPDATED',
      note: `Updated ${cleaned.length} Annapurna departments`,
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, annapurnaStore.settings.departments, 'Departments updated.');
  });

  app.patch('/api/annapurna/settings/statuses', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required.', 403);
    }
    const items = Array.isArray(req.body?.statuses) ? (req.body.statuses as AnnapurnaStatusConfig[]) : null;
    if (!items || items.length === 0) {
      return fail(res, 'statuses array is required.', 422);
    }
    const now = new Date().toISOString();
    const cleaned: AnnapurnaStatusConfig[] = items.map((s, idx) => ({
      code: sanitizeText(String(s.code || s.label)).toUpperCase().replace(/[^A-Z0-9_]+/g, '_'),
      label: sanitizeText(String(s.label || '')).trim(),
      displayOrder: Number.isFinite(Number(s.displayOrder)) ? Number(s.displayOrder) : idx + 1,
      isDefault: Boolean(s.isDefault),
      isTerminal: Boolean(s.isTerminal),
      isRejected: Boolean(s.isRejected),
      allowsReappeal: Boolean(s.allowsReappeal),
      requiresConfirmation: Boolean(s.requiresConfirmation),
      requiresApprovalPermission: Boolean(s.requiresApprovalPermission),
      active: s.active !== false,
      archivedAt: s.active === false ? s.archivedAt || now : null,
      updatedBy: actor.userId,
      updatedAt: now,
    }));
    if (cleaned.some((s) => !s.label)) {
      return fail(res, 'Every status must have a label.', 422);
    }
    annapurnaStore.settings.statuses = cleaned.sort((a, b) => a.displayOrder - b.displayOrder);
    annapurnaStore.settings.updatedAt = now;
    annapurnaStore.settings.updatedBy = actor.userId;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'STATUSES_UPDATED',
      note: `Updated ${cleaned.length} application statuses`,
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, annapurnaStore.settings.statuses, 'Statuses updated.');
  });

  app.patch('/api/annapurna/settings/permissions', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required.', 403);
    }
    const matrix = req.body?.permissionMatrix as Partial<AnnapurnaPermissionMatrix> | undefined;
    if (!matrix || typeof matrix !== 'object') {
      return fail(res, 'permissionMatrix object is required.', 422);
    }
    const validRoles = new Set<AnnapurnaRoleKey>(['ADMIN', 'MANAGER', 'STAFF', 'AUDITOR', 'EMPLOYEE', 'CUSTOMER']);
    const next = {
      ...createDefaultAnnapurnaSettings().permissionMatrix,
      ...(annapurnaStore.settings.permissionMatrix || {}),
    };
    for (const k of Object.keys(next) as Array<keyof AnnapurnaPermissionMatrix>) {
      if (Array.isArray(matrix[k])) {
        const filtered = (matrix[k] as AnnapurnaRoleKey[]).filter((r) => validRoles.has(r));
        if (k === 'manageSettings') {
          next[k] = ['ADMIN']; // Always Admin-only
        } else {
          next[k] = filtered;
        }
      }
    }
    const now = new Date().toISOString();
    annapurnaStore.settings.permissionMatrix = next;
    annapurnaStore.settings.updatedAt = now;
    annapurnaStore.settings.updatedBy = actor.userId;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PERMISSION_MATRIX_UPDATED',
      note: 'Updated Annapurna Permission Matrix',
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, next, 'Permission matrix updated.');
  });

  // =========================================================================
  // 13. CALENDAR, HOLIDAYS, CLOSURES & AFFECTED ITEMS RESCHEDULER
  // =========================================================================
  app.get('/api/annapurna/calendar', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) return fail(res, 'Forbidden.', 403);
    const date =
      typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : AnnapurnaCalendarEngine.getTodayIstDate();
    const schedulerSettings = erpStore?.appointmentSettings;
    const resolved = schedulerSettings
      ? AnnapurnaCalendarEngine.resolveScheduleForDate(
          schedulerSettings,
          annapurnaStore.settings.calendar,
          date
        )
      : null;

    return ok(res, {
      calendar: annapurnaStore.settings.calendar,
      resolvedDate: resolved,
    });
  });

  app.patch('/api/annapurna/calendar/rules', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required to modify calendar rules.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();

    if (Array.isArray(body.weeklyOffDays)) {
      annapurnaStore.settings.calendar.weeklyOffDays = body.weeklyOffDays
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    }
    if (body.halfDayRules && typeof body.halfDayRules === 'object') {
      const nextHalf: Record<number, { enabled: boolean; startTime: string; endTime: string; tiffinEnabled: boolean }> = {};
      for (const [k, v] of Object.entries(body.halfDayRules as Record<string, unknown>)) {
        const dow = Number(k);
        if (!Number.isInteger(dow) || dow < 0 || dow > 6 || !v || typeof v !== 'object') continue;
        const rule = v as Record<string, unknown>;
        const startTime = normalizeTimeTo24h(String(rule.startTime || '09:00')) || '';
        const endTime = normalizeTimeTo24h(String(rule.endTime || '13:00')) || '';
        if (!startTime || !endTime || !Number.isFinite(parseTimeToMinutes(startTime)) || !Number.isFinite(parseTimeToMinutes(endTime))) {
          return fail(res, 'Invalid half-day start or end time (expected 12-hour AM/PM IST or HH:mm).', 422);
        }
        nextHalf[dow] = {
          enabled: Boolean(rule.enabled),
          startTime,
          endTime,
          tiffinEnabled: Boolean(rule.tiffinEnabled),
        };
      }
      annapurnaStore.settings.calendar.halfDayRules = nextHalf;
    }
    annapurnaStore.settings.calendar.updatedAt = now;
    annapurnaStore.settings.calendar.updatedBy = actor.userId;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CALENDAR_RULES_UPDATED',
      note: 'Updated Weekly Off / Half-day schedule rules',
    });

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, annapurnaStore.settings.calendar, 'Calendar rules updated.');
  });

  const collectAffectedForDate = (dateStr: string) => {
    const affectedBookings = (erpStore?.appointments || []).filter(
      (a) =>
        a.appointmentDate === dateStr &&
        a.status !== 'Cancelled' &&
        a.status !== 'Rescheduled' &&
        a.status !== 'Completed'
    );
    const affectedFollowUps = annapurnaStore.followUps.filter(
      (f) => f.status === 'Open' && f.scheduledDate === dateStr
    );
    return { affectedBookings, affectedFollowUps };
  };

  app.post('/api/annapurna/calendar/holidays', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const date = sanitizeText(String(body.date || '')).trim();
    const name = sanitizeText(String(body.name || '')).trim();
    const category = (String(body.category || 'LOCAL_HOLIDAY') as AnnapurnaHolidayCategory);
    const closureType = body.closureType === 'HALF_DAY' ? 'HALF_DAY' : 'FULL_DAY';

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 'Valid date (YYYY-MM-DD) is required.', 422);
    if (!name) return fail(res, 'Holiday / closure title is required.', 422);

    const rawStartTime = typeof body.startTime === 'string' ? body.startTime.trim() : '';
    const rawEndTime = typeof body.endTime === 'string' ? body.endTime.trim() : '';
    const startTime = rawStartTime ? normalizeTimeTo24h(rawStartTime) : undefined;
    const endTime = rawEndTime ? normalizeTimeTo24h(rawEndTime) : undefined;
    if ((rawStartTime && !startTime) || (rawEndTime && !endTime)) {
      return fail(res, 'Valid start/end time (12-hour AM/PM IST) is required.', 422);
    }

    const now = new Date().toISOString();
    const entry: AnnapurnaHolidayEntry = {
      holidayId: `ANNHOL-${date}-${Date.now()}`,
      date,
      name,
      category,
      closureType,
      ...(startTime ? { startTime } : {}),
      ...(endTime ? { endTime } : {}),
      ...(body.tiffinEnabled !== undefined ? { tiffinEnabled: Boolean(body.tiffinEnabled) } : {}),
      active: true,
      archivedAt: null,
      notes: body.notes ? sanitizeText(String(body.notes)).slice(0, 300) : undefined,
      history: [
        {
          action: 'CREATED',
          actorUserId: actor.userId,
          timestamp: now,
          note: `${name} (${category} - ${closureType})`,
        },
      ],
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    };

    annapurnaStore.settings.calendar.holidays.unshift(entry);
    annapurnaStore.settings.calendar.updatedAt = now;
    annapurnaStore.settings.calendar.updatedBy = actor.userId;

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'HOLIDAY_ADDED',
      note: `Added ${name} on ${date} (${category} / ${closureType})`,
    });

    // Identify affected Bookings & Follow-ups without auto-cancelling anything
    const affected = category === 'SPECIAL_WORKING_DAY'
      ? { affectedBookings: [], affectedFollowUps: [] }
      : collectAffectedForDate(date);

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, { holiday: entry, ...affected }, `Saved calendar entry for ${date}.`, 201);
  });

  app.patch('/api/annapurna/calendar/holidays/:holidayId', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'manageSettings')) {
      return fail(res, 'Forbidden: Admin access required.', 403);
    }
    const holidayId = sanitizeText(String(req.params.holidayId || '')).trim();
    const item = annapurnaStore.settings.calendar.holidays.find((h) => h.holidayId === holidayId);
    if (!item) return fail(res, 'Calendar entry not found.', 404);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    let histAction: 'UPDATED' | 'ARCHIVED' | 'RESTORED' = 'UPDATED';

    if (typeof body.name === 'string' && body.name.trim()) item.name = sanitizeText(body.name).trim();
    if (body.closureType === 'FULL_DAY' || body.closureType === 'HALF_DAY') item.closureType = body.closureType;
    if (body.startTime !== undefined) {
      const rawStart = String(body.startTime || '').trim();
      if (!rawStart) {
        item.startTime = undefined;
      } else {
        const normalizedStart = normalizeTimeTo24h(rawStart);
        if (!normalizedStart) return fail(res, 'Valid start time (12-hour AM/PM IST) is required.', 422);
        item.startTime = normalizedStart;
      }
    }
    if (body.endTime !== undefined) {
      const rawEnd = String(body.endTime || '').trim();
      if (!rawEnd) {
        item.endTime = undefined;
      } else {
        const normalizedEnd = normalizeTimeTo24h(rawEnd);
        if (!normalizedEnd) return fail(res, 'Valid end time (12-hour AM/PM IST) is required.', 422);
        item.endTime = normalizedEnd;
      }
    }
    if (body.active === false) {
      item.active = false;
      item.archivedAt = now;
      histAction = 'ARCHIVED';
    } else if (body.active === true && !item.active) {
      item.active = true;
      item.archivedAt = null;
      histAction = 'RESTORED';
    }
    item.updatedAt = now;
    item.history.push({
      action: histAction,
      actorUserId: actor.userId,
      timestamp: now,
      note: body.note ? sanitizeText(String(body.note)) : histAction,
    });

    annapurnaStore.appendAuditLog({
      timestamp: now,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: `HOLIDAY_${histAction}`,
      note: `${histAction} holiday ${item.name} (${item.date})`,
    });

    const affected =
      item.active && item.category !== 'SPECIAL_WORKING_DAY'
        ? collectAffectedForDate(item.date)
        : { affectedBookings: [], affectedFollowUps: [] };

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, { holiday: item, ...affected }, 'Calendar entry updated.');
  });

  app.post('/api/annapurna/calendar/reschedule-affected', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || actor.role === 'AUDITOR' || !canAccessAnnapurna(actor, 'EDIT')) {
      return fail(res, 'Forbidden.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const followUpIds = Array.isArray(body.followUpIds) ? body.followUpIds.map(String) : [];
    const targetDateInput = typeof body.targetDate === 'string' ? body.targetDate.trim() : '';
    const schedulerSettings = erpStore?.appointmentSettings;
    if (!schedulerSettings) return fail(res, 'Scheduler settings unavailable.', 503);

    const now = new Date().toISOString();
    const rescheduledFollowUps: AnnapurnaFollowUpTask[] = [];
    for (const fId of followUpIds) {
      const fup = annapurnaStore.followUps.find((f) => f.followUpId === fId && f.status === 'Open');
      if (!fup) continue;
      const startAnchor = targetDateInput || AnnapurnaCalendarEngine.addCalendarDays(fup.scheduledDate, 1);
      const calc = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
        startAnchor,
        0,
        schedulerSettings,
        annapurnaStore.settings.calendar
      );
      const prevDate = fup.scheduledDate;
      fup.rescheduleHistory = fup.rescheduleHistory || [];
      fup.rescheduleHistory.push({
        fromDate: prevDate,
        toDate: calc.scheduledDate,
        reason: 'Holiday/Closure manual reschedule',
        changedBy: actor.userId,
        changedAt: now,
      });
      fup.scheduledDate = calc.scheduledDate;
      fup.shiftReason = calc.shiftReason;
      fup.updatedAt = now;
      rescheduledFollowUps.push(fup);
    }

    const bookingMoves = Array.isArray(body.appointmentMoves)
      ? (body.appointmentMoves as Array<{ appointmentId: string; newDate: string; newSlotStartTime: string }>)
      : [];
    const rescheduledBookings: AppointmentRecord[] = [];
    if (erpStore && bookingMoves.length > 0) {
      await erpStore.runAppointmentAtomic(async () => {
        for (const move of bookingMoves) {
          const appt = erpStore.appointments.find((a) => a.appointmentId === move.appointmentId);
          if (!appt) continue;
          const slotsInfo = AnnapurnaCalendarEngine.buildSlotsForDate({
            dateStr: move.newDate,
            schedulerSettings,
            calendar: annapurnaStore.settings.calendar,
            existingAppointments: erpStore.appointments,
          });
          const targetSlotTime24 = normalizeTimeTo24h(move.newSlotStartTime) || move.newSlotStartTime;
          const targetSlot = slotsInfo.slots.find(
            (s) => s.slotStartTime === targetSlotTime24 && s.status === 'AVAILABLE'
          );
          if (!targetSlot) {
            throw new Error(`Target slot ${move.newDate} ${formatTime12h(targetSlotTime24)} IST is unavailable.`);
          }
          appt.rescheduledFromDate = appt.appointmentDate;
          appt.rescheduledFromSlot = appt.slotStartTime;
          appt.appointmentDate = move.newDate;
          appt.slotStartTime = targetSlot.slotStartTime;
          appt.slotEndTime = targetSlot.slotEndTime;
          appt.slotStartTimeDisplay = formatTime12h(targetSlot.slotStartTime);
          appt.slotEndTimeDisplay = formatTime12h(targetSlot.slotEndTime);
          appt.slotLabelDisplay = formatSlotRange12h(targetSlot.slotStartTime, targetSlot.slotEndTime);
          appt.updatedAt = now;
          appt.auditHistory.push({
            at: now,
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'RESCHEDULED',
            previousValue: `${appt.rescheduledFromDate} ${formatTime12h(appt.rescheduledFromSlot)} IST`,
            newValue: `${move.newDate} ${formatTime12h(targetSlot.slotStartTime)} IST`,
            reason: 'Holiday/Closure reschedule',
          });
          rescheduledBookings.push(appt);
        }
      });
    }

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(
      res,
      { rescheduledFollowUps, rescheduledBookings },
      `Rescheduled ${rescheduledFollowUps.length} follow-up(s) and ${rescheduledBookings.length} booking(s).`
    );
  });

  // =========================================================================
  // 14. SLOTS AVAILABILITY & ATOMIC APPOINTMENT BOOKING (EXISTING SCHEDULER)
  // =========================================================================
  app.get('/api/annapurna/slots', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canAccessAnnapurna(actor, 'VIEW')) return fail(res, 'Forbidden.', 403);
    const date =
      typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : AnnapurnaCalendarEngine.getTodayIstDate();
    if (!erpStore) return fail(res, 'ERP appointment scheduler unavailable.', 503);

    const excludeCaseId =
      typeof req.query.excludeCaseId === 'string' ? sanitizeText(req.query.excludeCaseId).trim() : undefined;
    const canOverrideAdvanceBooking = hasMatrixPermission(actor, 'advanceBooking');
    const slotInputs = await loadAuthoritativeSlotInputsForDate(date);
    const data = AnnapurnaCalendarEngine.buildSlotsForDate({
      dateStr: date,
      schedulerSettings: erpStore.appointmentSettings,
      calendar: annapurnaStore.settings.calendar,
      existingAppointments: slotInputs.appointments,
      caseFollowUpSlots: slotInputs.cases,
      slotLockOverlay: slotInputs.slotLockOverlay,
      excludeCaseId,
      ignoreAdvanceWindow: canOverrideAdvanceBooking,
    });
    return ok(res, {
      ...data,
      canOverrideAdvanceBooking,
      ...(data.isBeyondAdvanceWindow && !canOverrideAdvanceBooking
        ? {
            advanceBookingNotice: `Slots beyond ${data.advanceBookingDays} days need advance booking permission`,
          }
        : {}),
    });
  });

  app.post('/api/annapurna/cases/:caseId/appointments', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      actor.role === 'AUDITOR' ||
      !hasMatrixPermission(actor, 'bookAppointment') ||
      !securityStore.hasPermission(actor, 'appointments', 'ADD')
    ) {
      return fail(res, 'Forbidden: insufficient permissions to schedule appointment.', 403);
    }
    if (!erpStore || !phase03Store) {
      return fail(res, 'Scheduler store unavailable.', 503);
    }

    const caseId = sanitizeText(String(req.params.caseId || '')).trim();
    const targetCase = annapurnaStore.cases.find((c) => c.caseId === caseId && !c.isArchived);
    if (!targetCase) return fail(res, 'Annapurna case not found.', 404);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const appointmentDate = sanitizeText(String(body.appointmentDate || '')).trim();
    const rawSlotStart = sanitizeText(String(body.slotStartTime || '')).trim();
    const slotStartTime = normalizeTimeTo24h(rawSlotStart) || '';
    const smsConsent = body.smsConsent !== undefined ? Boolean(body.smsConsent) : Boolean(targetCase.smsConsentGranted);
    const whatsappConsent =
      body.whatsappConsent !== undefined ? Boolean(body.whatsappConsent) : Boolean(targetCase.whatsappConsentGranted);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(appointmentDate)) {
      return fail(res, 'Valid appointmentDate (YYYY-MM-DD) is required.', 422);
    }
    if (!slotStartTime) {
      return fail(res, 'Valid appointment time (12-hour AM/PM IST) is required.', 422);
    }
    if (body.notifyCustomer && !smsConsent && !whatsappConsent) {
      return fail(res, 'Customer SMS or WhatsApp consent is required to send appointment notifications.', 422);
    }

    const mobile10 = String(targetCase.mobile || '').replace(/\D/g, '').slice(-10);
    if (!/^[6-9]\d{9}$/.test(mobile10)) {
      return fail(res, 'Case beneficiary mobile number must be valid 10 digits for appointment booking.', 422);
    }

    let createdAppointment: AppointmentRecord | null = null;
    try {
      await erpStore.runAppointmentAtomic(async () => {
        const nowIso = new Date().toISOString();
        const canOverrideAdvance = hasMatrixPermission(actor, 'advanceBooking');
        const initialInputs = await loadAuthoritativeSlotInputsForDate(appointmentDate, {
          slotStartTime,
        });
        const initialSlotsInfo = AnnapurnaCalendarEngine.buildSlotsForDate({
          dateStr: appointmentDate,
          schedulerSettings: erpStore.appointmentSettings,
          calendar: annapurnaStore.settings.calendar,
          existingAppointments: initialInputs.appointments,
          caseFollowUpSlots: initialInputs.cases,
          slotLockOverlay: initialInputs.slotLockOverlay,
          ignoreAdvanceWindow: canOverrideAdvance,
        });

        const firestore = !isTestRuntimeWithoutEmulator() ? getFirebaseAdminFirestore() : null;
        if (firestore && typeof firestore.runTransaction === 'function') {
          let cachedPreAllocIds: PreAllocatedCaseApptIds | undefined;
          const prevCaseSnapshot = structuredClone(targetCase);
          try {
            await runCoordinatorProtectedDirectWrite({
              collection: 'appointments',
              docId: `${targetCase.caseId}-${appointmentDate}-${slotStartTime}`,
              label: `appointments/${targetCase.caseId}`,
              rawBody: req.body,
              writeFn: () =>
                firestore.runTransaction(async (tx) => {
                  Object.assign(targetCase, structuredClone(prevCaseSnapshot));
                  const capRef = firestore.collection('sequences').doc(`annapurnaSlotCap_${appointmentDate}`);
                  const followUpSlotKey = buildFollowUpSlotKey(appointmentDate, slotStartTime);
                  const slotLockRef = firestore
                    .collection('sequences')
                    .doc(`annapurnaSlotLock_${followUpSlotKey}`);
                  const apptsCol = firestore.collection('appointments');
                  const casesCol = firestore.collection('annapurnaCases');
                  const canQueryAppts = typeof apptsCol?.where === 'function';
                  const canQueryCases = typeof casesCol?.where === 'function';

                  const [capSnap, slotLockSnap, apptQuerySnap, caseQuerySnap] = await Promise.all([
                    tx.get(capRef),
                    tx.get(slotLockRef),
                    canQueryAppts
                      ? tx.get(apptsCol.where('appointmentDate', '==', appointmentDate)).catch(() => null)
                      : Promise.resolve(null),
                    canQueryCases
                      ? tx.get(casesCol.where('followUpDate', '==', appointmentDate)).catch(() => null)
                      : Promise.resolve(null),
                  ]);

                  const apptMap = new Map<string, AppointmentRecord>();
                  for (const a of erpStore.appointments) {
                    if (a?.appointmentId) apptMap.set(a.appointmentId, a);
                  }
                  if (apptQuerySnap && Array.isArray(apptQuerySnap.docs)) {
                    for (const d of apptQuerySnap.docs) {
                      const data = d.data() as AppointmentRecord | undefined;
                      if (data?.appointmentId) apptMap.set(data.appointmentId, data);
                    }
                  }

                  const caseMap = new Map<string, AnnapurnaCaseRecord>();
                  for (const c of annapurnaStore.cases) {
                    if (c?.caseId) caseMap.set(c.caseId, c);
                  }
                  if (caseQuerySnap && Array.isArray(caseQuerySnap.docs)) {
                    for (const d of caseQuerySnap.docs) {
                      const data = d.data() as AnnapurnaCaseRecord | undefined;
                      if (data?.caseId) caseMap.set(data.caseId, data);
                    }
                  }

                  const capData = (capSnap.exists ? capSnap.data() : {}) as {
                    dayBooked?: number;
                    dailyCapacity?: number;
                    slots?: Record<string, number>;
                    slotLocks?: Record<string, AnnapurnaSlotLockEntry>;
                  };
                  const slotLockData = (
                    slotLockSnap.exists ? slotLockSnap.data() : null
                  ) as AnnapurnaSlotLockEntry | null;

                  const txSlotsInfo = AnnapurnaCalendarEngine.buildSlotsForDate({
                    dateStr: appointmentDate,
                    schedulerSettings: erpStore.appointmentSettings,
                    calendar: annapurnaStore.settings.calendar,
                    existingAppointments: Array.from(apptMap.values()),
                    caseFollowUpSlots: Array.from(caseMap.values()),
                    slotLockOverlay: {
                      ...(capData || {}),
                      slotLocks: {
                        ...(capData.slotLocks || {}),
                        ...(slotLockData ? { [slotStartTime]: slotLockData } : {}),
                      },
                    },
                    ignoreAdvanceWindow: canOverrideAdvance,
                  });

                  const txSlot = txSlotsInfo.slots.find((s) => s.slotStartTime === slotStartTime);
                  const txSlotCap = Math.max(
                    1,
                    Number(txSlot?.capacity ?? txSlot?.maxCustomersPerSlot ?? txSlotsInfo.maxCustomersPerSlot) || 1
                  );

                  if (txSlotsInfo.remainingCapacity <= 0) {
                    throw new FirestorePersistenceError(
                      `Daily capacity (${txSlotsInfo.dailyCapacity}) exceeded inside Firestore transaction.`,
                      409,
                      'DAILY_CAPACITY_FULL'
                    );
                  }
                  if (
                    !txSlot ||
                    txSlot.status !== 'AVAILABLE' ||
                    txSlot.bookedCount >= txSlotCap ||
                    txSlot.isFull ||
                    txSlot.isLocked ||
                    slotLockData?.active === false
                  ) {
                    throw {
                      httpStatus: 409,
                      statusCode: 409,
                      code: 'SLOT_UNAVAILABLE',
                      message: 'This slot just got full! Please pick another available slot.',
                      extra: {
                        slotsData: {
                          ...txSlotsInfo,
                          canOverrideAdvanceBooking: canOverrideAdvance,
                        },
                        followUpSlotId: followUpSlotKey,
                      },
                    };
                  }

                  if (!cachedPreAllocIds) {
                    const prefix = phase03Store.globalConfig.prefixes.APPOINTMENT || 'MAP';
                    cachedPreAllocIds = {
                      formattedAppointmentId: await phase03Store.docSequence.allocateNext('APPOINTMENT', prefix),
                      financialYear: phase03Store.docSequence.getCurrentFinancialYear(),
                      tokenAlloc: erpStore.allocateNextDailyToken(appointmentDate),
                      trackingToken: generateToken(18),
                    };
                  }

                  const prep = await prepareAnnapurnaCaseAppointment({
                    actor,
                    caseId: targetCase.caseId,
                    beneficiaryName: targetCase.beneficiaryName,
                    guardianName: targetCase.guardianName,
                    mobile10,
                    customerId: targetCase.customerId,
                    totalFee: targetCase.totalFee,
                    appointmentDate,
                    slotStartTime,
                    remarks: body.remarks ? String(body.remarks) : undefined,
                    advanceBookingReason: body.advanceBookingReason ? String(body.advanceBookingReason) : undefined,
                    nowIso,
                    precomputedSlotsInfo: txSlotsInfo,
                    preAllocatedIds: cachedPreAllocIds,
                  });

                  applyConfirmedAppointmentToCase({
                    targetCase,
                    apptRecord: prep.apptRecord,
                    matchedSlot: prep.matchedSlot,
                    appointmentDate,
                    actor,
                    nowIso,
                    isBeyondAdvanceWindow: prep.isBeyondAdvanceWindow,
                    advanceBookingDays: prep.slotsInfo.advanceBookingDays,
                    advanceBookingReason: prep.advanceBookingReason,
                    smsConsent,
                    whatsappConsent,
                    followUpId: body.followUpId ? String(body.followUpId) : undefined,
                    auditNote: `Booked optional appointment ${prep.apptRecord.appointmentId} (${appointmentDate} ${prep.matchedSlot.label})`,
                  });

                  const nextSlotCount = txSlot.bookedCount + 1;
                  const nextDayCount = txSlotsInfo.bookedCount + 1;
                  const nextSlotLockPayload = {
                    followUpSlotId: followUpSlotKey,
                    date: appointmentDate,
                    slotStartTime,
                    slotLabel: prep.matchedSlot.label,
                    capacity: txSlotCap,
                    bookedCount: nextSlotCount,
                    bookedCaseIds: Array.from(
                      new Set([...(txSlot.bookedCaseIds || []), targetCase.caseId])
                    ),
                    bookedAppointmentIds: Array.from(
                      new Set([...(txSlot.bookedAppointmentIds || []), prep.apptRecord.appointmentId])
                    ),
                    isFull: nextSlotCount >= txSlotCap,
                    locked: nextSlotCount >= txSlotCap,
                    active: true,
                    updatedAt: nowIso,
                  };

                  const txSlots = { ...(capData.slots || {}), [slotStartTime]: nextSlotCount };
                  const txSlotLocks = { ...(capData.slotLocks || {}), [slotStartTime]: nextSlotLockPayload };
                  tx.set(capRef, {
                    date: appointmentDate,
                    dayBooked: nextDayCount,
                    dailyCapacity: txSlotsInfo.dailyCapacity,
                    slots: txSlots,
                    slotLocks: txSlotLocks,
                    updatedAt: nowIso,
                  });
                  tx.set(slotLockRef, nextSlotLockPayload);
                  const { trackingTokenHash: _omit, ...safeAppt } = prep.apptRecord;
                  tx.set(
                    firestore.collection('appointments').doc(prep.apptRecord.appointmentId),
                    stripUndefinedDeep(safeAppt) as Record<string, unknown>
                  );
                  tx.set(
                    firestore.collection('annapurnaCases').doc(targetCase.caseId),
                    stripUndefinedDeep(targetCase) as unknown as Record<string, unknown>
                  );
                  createdAppointment = prep.apptRecord;
                }),
            });
          } catch (txErr) {
            Object.assign(targetCase, prevCaseSnapshot);
            throw txErr;
          }
        } else {
          const prep = await prepareAnnapurnaCaseAppointment({
            actor,
            caseId: targetCase.caseId,
            beneficiaryName: targetCase.beneficiaryName,
            guardianName: targetCase.guardianName,
            mobile10,
            customerId: targetCase.customerId,
            totalFee: targetCase.totalFee,
            appointmentDate,
            slotStartTime,
            remarks: body.remarks ? String(body.remarks) : undefined,
            advanceBookingReason: body.advanceBookingReason ? String(body.advanceBookingReason) : undefined,
            nowIso,
            precomputedSlotsInfo: initialSlotsInfo,
          });

          const prevCaseSnapshot = structuredClone(targetCase);
          applyConfirmedAppointmentToCase({
            targetCase,
            apptRecord: prep.apptRecord,
            matchedSlot: prep.matchedSlot,
            appointmentDate,
            actor,
            nowIso,
            isBeyondAdvanceWindow: prep.isBeyondAdvanceWindow,
            advanceBookingDays: prep.slotsInfo.advanceBookingDays,
            advanceBookingReason: prep.advanceBookingReason,
            smsConsent,
            whatsappConsent,
            followUpId: body.followUpId ? String(body.followUpId) : undefined,
            auditNote: `Booked optional appointment ${prep.apptRecord.appointmentId} (${appointmentDate} ${prep.matchedSlot.label})`,
          });

          try {
            const slotKey = buildFollowUpSlotKey(appointmentDate, slotStartTime);
            await commitRecordRevisionsAtomic({
              req,
              actorUserId: actor.userId,
              entries: [
                {
                  collection: 'appointments',
                  docId: prep.apptRecord.appointmentId,
                  record: prep.apptRecord as unknown as Record<string, unknown>,
                  requireExpectedIfExisting: false,
                },
                {
                  collection: 'annapurnaCases',
                  docId: targetCase.caseId,
                  record: targetCase as unknown as Record<string, unknown>,
                  ...(initialSlotsInfo.maxCustomersPerSlot === 1
                    ? {
                        uniqueRefs: [
                          {
                            namespace: 'annapurna_slot_lock',
                            key: slotKey,
                            message: 'This slot just got full! Please pick another available slot.',
                          },
                        ],
                      }
                    : {}),
                },
              ],
            });
          } catch (persistErr) {
            Object.assign(targetCase, prevCaseSnapshot);
            throw persistErr;
          }
          createdAppointment = prep.apptRecord;
        }

        if (createdAppointment) {
          erpStore.appointments.unshift(createdAppointment);
        }
      });
    } catch (err) {
      if (err && typeof err === 'object' && 'httpStatus' in err) {
        const custom = err as { httpStatus: number; message: string; code?: string; extra?: Record<string, unknown> };
        return fail(res, custom.message, custom.httpStatus, custom.code, custom.extra);
      }
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode, err.code);
      }
      return fail(res, err instanceof Error ? err.message : 'Failed to book appointment.', 503);
    }

    await persistAuxSettingsIfPossible();
    onPersistRuntime?.();
    return ok(res, createdAppointment, `Appointment ${createdAppointment!.appointmentId} confirmed.`, 201);
  });

  // =========================================================================
  // 15. APPEND-ONLY AUDIT LOGS VIEWER (NO EDIT / DELETE)
  // =========================================================================
  app.get('/api/annapurna/audit-logs', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasMatrixPermission(actor, 'viewAuditLogs') || !securityStore.hasPermission(actor, 'security_logs', 'VIEW')) {
      return fail(res, 'Forbidden: audit log view permission required.', 403);
    }
    const caseId = typeof req.query.caseId === 'string' ? req.query.caseId.trim() : '';
    const logs = annapurnaStore.auditLogs
      .filter((l) => !caseId || l.caseId === caseId)
      .slice(0, 300);
    return ok(res, logs);
  });
}
