import { Express, Request, Response   // --- Ward Management Endpoints ---
  app.get('/api/master-settings/wards', requireAuth, (req: AuthedRequest, res) => {
    p3.ensureDomkalWardsSeeded();
    const municipalityId = String(req.query.municipalityId ?? '').trim();
    const list = municipalityId
      ? p3.wardMaster.filter((w) => w.municipalityId === municipalityId)
      : p3.wardMaster;
    return apiOk(res, list);
  });

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards/seed-domkal',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      p3.ensureDomkalWardsSeeded();
      const domkalWards = p3.wardMaster.filter((w) => w.municipalityId === 'BM-0005');
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, { count: domkalWards.length, wards: domkalWards }, 'Domkal Municipality wards (1-21) verified and seeded successfully.');
    }
  );

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const municipalityId = req.params.municipalityId;
      const mRecord = p3.blockMunicipalityMaster.find((m) => m.id === municipalityId);
      if (!mRecord) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const wardNoInput = req.body?.wardNo;
      const wardNameInput = sanitizeText(req.body?.wardName ?? '');
      const numVal = parseWardNumberValue(wardNoInput);
      if (!numVal || numVal <= 0) {
        return apiFail(res, 'Valid ward number is required.', 422);
      }
      const existing = p3.wardMaster.find(
        (w) => w.municipalityId === municipalityId && parseWardNumberValue(w.wardNo) === numVal
      );
      if (existing) {
        return apiFail(res, `Ward ${numVal} already exists in this Municipality.`, 422);
      }
      const now = new Date().toISOString();
      const wardId = `WARD-${municipalityId}-${String(numVal).padStart(2, '0')}-${Date.now().toString().slice(-4)}`;
      const newWard: WardRecord = {
        wardId,
        municipalityId,
        wardNo: numVal,
        wardName: wardNameInput || `Ward ${numVal}`,
        status: 'Active',
        createdAt: now,
        updatedAt: now,
        updatedBy: actor.userId,
      };
      p3.wardMaster.push(newWard);
      p3.wardMasterSeeded = true;
      p3.blockMunicipalityAuditLogs.unshift({
        id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action: 'WARD_ADD',
        recordId: wardId,
        details: `Added Ward ${numVal} to Municipality ${municipalityId} (${mRecord.name})`,
        actorId: actor.userId,
        timestamp: now,
      });
      p3.addHistory({
        settingModule: 'Block / Municipality Master',
        settingName: `Ward ${numVal} (${mRecord.name})`,
        oldValue: 'None',
        newValue: `Created Ward ${numVal} (${wardId})`,
        changeReason: 'Admin added new ward',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, newWard, `Ward ${numVal} created successfully.`);
    }
  );

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards/range',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const municipalityId = req.params.municipalityId;
      const mRecord = p3.blockMunicipalityMaster.find((m) => m.id === municipalityId);
      if (!mRecord) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const fromVal = Number(req.body?.from);
      const toVal = Number(req.body?.to);
      if (!Number.isFinite(fromVal) || !Number.isFinite(toVal) || fromVal <= 0 || toVal < fromVal || toVal - fromVal > 200) {
        return apiFail(res, 'Invalid ward range (max 200 wards per batch).', 422);
      }
      const now = new Date().toISOString();
      let addedCount = 0;
      const createdList: WardRecord[] = [];
      for (let i = fromVal; i <= toVal; i++) {
        const exists = p3.wardMaster.some(
          (w) => w.municipalityId === municipalityId && parseWardNumberValue(w.wardNo) === i
        );
        if (!exists) {
          const wardId = `WARD-${municipalityId}-${String(i).padStart(2, '0')}-${Date.now().toString().slice(-4)}`;
          const rec: WardRecord = {
            wardId,
            municipalityId,
            wardNo: i,
            wardName: `Ward ${i}`,
            status: 'Active',
            createdAt: now,
            updatedAt: now,
            updatedBy: actor.userId,
          };
          p3.wardMaster.push(rec);
          createdList.push(rec);
          addedCount++;
        }
      }
      p3.wardMasterSeeded = true;
      if (addedCount > 0) {
        p3.blockMunicipalityAuditLogs.unshift({
          id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          action: 'WARD_RANGE_ADD',
          recordId: municipalityId,
          details: `Added ward range ${fromVal} to ${toVal} for ${municipalityId} (${mRecord.name}), added ${addedCount} wards.`,
          actorId: actor.userId,
          timestamp: now,
        });
      }
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, { addedCount, createdList }, `Added ${addedCount} wards (range ${fromVal}-${toVal}).`);
    }
  );

  app.put(
    '/api/master-settings/wards/:wardId',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const wardId = req.params.wardId;
      const ward = p3.wardMaster.find((w) => w.wardId === wardId);
      if (!ward) {
        return apiFail(res, 'Ward not found.', 404);
      }
      const { wardName, status } = req.body || {};
      const now = new Date().toISOString();
      const oldSummary = `Ward ${ward.wardNo} (${ward.status})`;

      if (status === 'Inactive' && ward.status === 'Active') {
        const customers = erpStore?.customers ?? [];
        const isUsed = customers.some(
          (c: any) => c.wardId === ward.wardId || (String(c.wardNo).trim() === String(ward.wardNo).trim() && c.blockMunicipalityId === ward.municipalityId)
        );
        if (isUsed) {
          return apiFail(res, `Cannot deactivate Ward ${ward.wardNo} because it is referenced by existing customer records.`, 422);
        }
      }

      if (wardName !== undefined) {
        ward.wardName = sanitizeText(wardName);
      }
      if (status === 'Active' || status === 'Inactive') {
        ward.status = status;
      }
      ward.updatedAt = now;
      ward.updatedBy = actor.userId;

      const newSummary = `Ward ${ward.wardNo} (${ward.status})`;
      p3.blockMunicipalityAuditLogs.unshift({
        id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action: 'WARD_EDIT',
        recordId: ward.wardId,
        details: `Updated Ward ${ward.wardNo}: ${oldSummary} -> ${newSummary}`,
        actorId: actor.userId,
        timestamp: now,
      });

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, ward, `Ward ${ward.wardNo} updated successfully.`);
    }
  );

  // --- Ward Management Endpoints ---
  app.get('/api/master-settings/wards', requireAuth, (req: AuthedRequest, res) => {
    p3.ensureDomkalWardsSeeded();
    const municipalityId = String(req.query.municipalityId ?? '').trim();
    const list = municipalityId
      ? p3.wardMaster.filter((w) => w.municipalityId === municipalityId)
      : p3.wardMaster;
    return apiOk(res, list);
  });

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards/seed-domkal',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      p3.ensureDomkalWardsSeeded();
      const domkalWards = p3.wardMaster.filter((w) => w.municipalityId === 'BM-0005');
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, { count: domkalWards.length, wards: domkalWards }, 'Domkal Municipality wards (1-21) verified and seeded successfully.');
    }
  );

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const municipalityId = req.params.municipalityId;
      const mRecord = p3.blockMunicipalityMaster.find((m) => m.id === municipalityId);
      if (!mRecord) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const wardNoInput = req.body?.wardNo;
      const wardNameInput = sanitizeText(req.body?.wardName ?? '');
      const numVal = parseWardNumberValue(wardNoInput);
      if (!numVal || numVal <= 0) {
        return apiFail(res, 'Valid ward number is required.', 422);
      }
      const existing = p3.wardMaster.find(
        (w) => w.municipalityId === municipalityId && parseWardNumberValue(w.wardNo) === numVal
      );
      if (existing) {
        return apiFail(res, `Ward ${numVal} already exists in this Municipality.`, 422);
      }
      const now = new Date().toISOString();
      const wardId = `WARD-${municipalityId}-${String(numVal).padStart(2, '0')}-${Date.now().toString().slice(-4)}`;
      const newWard: WardRecord = {
        wardId,
        municipalityId,
        wardNo: numVal,
        wardName: wardNameInput || `Ward ${numVal}`,
        status: 'Active',
        createdAt: now,
        updatedAt: now,
        updatedBy: actor.userId,
      };
      p3.wardMaster.push(newWard);
      p3.wardMasterSeeded = true;
      p3.blockMunicipalityAuditLogs.unshift({
        id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action: 'WARD_ADD',
        targetId: wardId,
        details: `Added Ward ${numVal} to Municipality ${municipalityId} (${mRecord.name})`,
        actorId: actor.userId,
        timestamp: now,
      });
      p3.addHistory({
        settingModule: 'Block / Municipality Master',
        settingName: `Ward ${numVal} (${mRecord.name})`,
        oldValue: 'None',
        newValue: `Created Ward ${numVal} (${wardId})`,
        changeReason: 'Admin added new ward',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, newWard, `Ward ${numVal} created successfully.`);
    }
  );

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards/range',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const municipalityId = req.params.municipalityId;
      const mRecord = p3.blockMunicipalityMaster.find((m) => m.id === municipalityId);
      if (!mRecord) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const fromVal = Number(req.body?.from);
      const toVal = Number(req.body?.to);
      if (!Number.isFinite(fromVal) || !Number.isFinite(toVal) || fromVal <= 0 || toVal < fromVal || toVal - fromVal > 200) {
        return apiFail(res, 'Invalid ward range (max 200 wards per batch).', 422);
      }
      const now = new Date().toISOString();
      let addedCount = 0;
      const createdList: WardRecord[] = [];
      for (let i = fromVal; i <= toVal; i++) {
        const exists = p3.wardMaster.some(
          (w) => w.municipalityId === municipalityId && parseWardNumberValue(w.wardNo) === i
        );
        if (!exists) {
          const wardId = `WARD-${municipalityId}-${String(i).padStart(2, '0')}-${Date.now().toString().slice(-4)}`;
          const rec: WardRecord = {
            wardId,
            municipalityId,
            wardNo: i,
            wardName: `Ward ${i}`,
            status: 'Active',
            createdAt: now,
            updatedAt: now,
            updatedBy: actor.userId,
          };
          p3.wardMaster.push(rec);
          createdList.push(rec);
          addedCount++;
        }
      }
      p3.wardMasterSeeded = true;
      if (addedCount > 0) {
        p3.blockMunicipalityAuditLogs.unshift({
          id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          action: 'WARD_RANGE_ADD',
          targetId: municipalityId,
          details: `Added ward range ${fromVal} to ${toVal} for ${municipalityId} (${mRecord.name}), added ${addedCount} wards.`,
          actorId: actor.userId,
          timestamp: now,
        });
      }
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, { addedCount, createdList }, `Added ${addedCount} wards (range ${fromVal}-${toVal}).`);
    }
  );

  app.put(
    '/api/master-settings/wards/:wardId',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const wardId = req.params.wardId;
      const ward = p3.wardMaster.find((w) => w.wardId === wardId);
      if (!ward) {
        return apiFail(res, 'Ward not found.', 404);
      }
      const { wardName, status } = req.body || {};
      const now = new Date().toISOString();
      const oldSummary = `Ward ${ward.wardNo} (${ward.status})`;

      if (status === 'Inactive' && ward.status === 'Active') {
        const customers = erpStore?.customers ?? [];
        const isUsed = customers.some(
          (c: any) => c.wardId === ward.wardId || (String(c.wardNo).trim() === String(ward.wardNo).trim() && c.blockMunicipalityId === ward.municipalityId)
        );
        if (isUsed) {
          return apiFail(res, `Cannot deactivate Ward ${ward.wardNo} because it is referenced by existing customer records.`, 422);
        }
      }

      if (wardName !== undefined) {
        ward.wardName = sanitizeText(wardName);
      }
      if (status === 'Active' || status === 'Inactive') {
        ward.status = status;
      }
      ward.updatedAt = now;
      ward.updatedBy = actor.userId;

      const newSummary = `Ward ${ward.wardNo} (${ward.status})`;
      p3.blockMunicipalityAuditLogs.unshift({
        id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action: 'WARD_EDIT',
        targetId: ward.wardId,
        details: `Updated Ward ${ward.wardNo}: ${oldSummary} -> ${newSummary}`,
        actorId: actor.userId,
        timestamp: now,
      });

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, ward, `Ward ${ward.wardNo} updated successfully.`);
    }
  );
} from 'express';
import crypto from 'node:crypto';
import { SecurityStore } from './securityStore.js';
import { Phase03Store } from './phase03Store.js';
import type { ErpStore } from './erpStore.js';
import type { CscStore } from './cscStore.js';
import type { AnnapurnaStore } from './annapurnaStore.js';
import type { FinanceStore } from './finance/financeStore.js';
import { normalizeCounterCode } from './finance/counterMigration.js';
import { ServerUser } from './types.js';
import {
  CashDenominationBreakdown,
  DocumentType,
  LanguageCode,
  NotificationTemplateItem,
} from './phase03Types.js';
import { decryptSensitiveField, generateNumericOtp, sanitizeText, sha256 } from './crypto.js';
import { sanitizePaymentQrImageUrl } from '../shared/paymentQr.js';
import { normalizeTimeTo24h } from '../shared/appointmentHelpers.js';
import {
  BlockAreaType,
  BlockMunicipalityRecord,
  BlockMunicipalityUsageCounts,
  BlockMunicipalityWithUsage,
  WardRecord,
  parseWardNumberValue,
  formatWardLabel,
  normalizeBlockAreaType,
  normalizeBlockNameKey,
  resolveBlockMunicipalityRecord,
  validateBlockMunicipalityInput,
} from '../shared/blockMunicipalityMaster.js';
import {
  cleanFast2SmsApiKey,
  sendFast2SmsOtp,
  verifyFast2SmsApiKey,
} from './fast2smsService.js';
import {
  cleanFast2SmsTemplateId,
  FAST2SMS_TEMPLATE_PURPOSES,
  Fast2SmsTemplatePurpose,
  getDefaultFast2SmsGatewayConfig,
  resolveFast2SmsEnvDefaultTemplateId,
} from './smsDefaults.js';
import {
  FirestorePersistenceError,
  hydratePhase03IntegrationsFromFirebase,
  logSafeFirestoreSyncError,
  markPhase03IntegrationsFresh,
} from './firebaseAdminDb.js';
import {
  commitRecordRevision,
  executeIdempotentMutation,
  hasContextDurableOrUncertainWrites,
  operationContextStorage,
} from './firestoreRepo.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
}

function apiOk(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function apiFail(
  res: Response,
  message: string,
  status = 400,
  errors?: Record<string, string[]>
) {
  return res.status(status).json({
    success: false,
    message,
    data: null,
    meta: { timestamp: new Date().toISOString() },
    ...(errors ? { errors } : {}),
  });
}

export function registerPhase03Routes(
  app: Express,
  securityStore: SecurityStore,
  p3: Phase03Store,
  requireAuth: (req: AuthedRequest, res: Response, next: () => void) => void,
  persistSecurityState?: () => void,
  erpStore?: ErpStore,
  extraDeps?: {
    cscStore?: CscStore;
    annapurnaStore?: AnnapurnaStore;
    financeStore?: FinanceStore;
    onPersistRuntime?: () => void;
  }
) {
  const logUnauthorized = (user: ServerUser, req: Request) => {
    securityStore.addSecurityLog({
      actorUserId: user.userId,
      eventType: 'UNAUTHORIZED_ACCESS',
      result: 'BLOCKED',
      ipAddress: req.socket?.remoteAddress || '127.0.0.1',
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Blocked unauthorized (${user.role}) Master Settings action: ${req.method} ${req.path}`,
    });
  };

  const requireAdmin = (req: AuthedRequest, res: Response, next: () => void) => {
    const user = req.authUser;
    if (!user || !securityStore.hasPermission(user, 'settings', 'EDIT')) {
      if (user) logUnauthorized(user, req);
      return apiFail(res, 'Forbidden: Missing settings.EDIT permission.', 403);
    }
    return next();
  };

  const requireMasterAdmin = (req: AuthedRequest, res: Response, next: () => void) => {
    const user = req.authUser;
    if (!user || !securityStore.isMasterAdminUser(user)) {
      if (user) logUnauthorized(user, req);
      return apiFail(res, 'Forbidden: Only Master Admin is authorized for this configuration.', 403);
    }
    return next();
  };

  const requireStrictAdminRole = (req: AuthedRequest, res: Response, next: () => void) => {
    const user = req.authUser;
    if (!user || user.role !== 'ADMIN') {
      if (user) logUnauthorized(user, req);
      return apiFail(
        res,
        'Forbidden: Only Admin role can manage Block / Municipality Master.',
        403
      );
    }
    return next();
  };

  const computeBlockUsageMap = (): Map<string, BlockMunicipalityUsageCounts> => {
    const counts = new Map<string, BlockMunicipalityUsageCounts>();
    for (const rec of p3.blockMunicipalityMaster) {
      counts.set(rec.id, { customerCount: 0, caseCount: 0, totalUsageCount: 0 });
    }
    const matchMasterId = (
      refId?: unknown,
      refName?: unknown,
      refArea?: unknown
    ): string | null => {
      const cleanId = String(refId ?? '').trim();
      if (cleanId && counts.has(cleanId)) return cleanId;
      const matched = resolveBlockMunicipalityRecord(p3.blockMunicipalityMaster, {
        blockMunicipalityId: cleanId,
        blockMunicipality: refName,
        areaType: refArea,
      });
      return matched ? matched.id : null;
    };

    const countedCustomerIds = new Set<string>();
    for (const cust of erpStore?.customers ?? []) {
      if (cust.deletedAt || cust.isArchived) continue;
      const matchedId = matchMasterId(
        cust.blockMunicipalityId,
        cust.blockMunicipality,
        cust.areaType
      );
      if (matchedId) {
        const entry = counts.get(matchedId)!;
        entry.customerCount += 1;
        entry.totalUsageCount += 1;
      }
      if (cust.customerId) {
        countedCustomerIds.add(cust.customerId);
      }
    }

    for (const cscCust of extraDeps?.cscStore?.customers ?? []) {
      if (cscCust.customerId && countedCustomerIds.has(cscCust.customerId)) continue;
      const matchedId = matchMasterId(
        cscCust.blockMunicipalityId,
        cscCust.blockOrMunicipality,
        cscCust.areaType
      );
      if (matchedId) {
        const entry = counts.get(matchedId)!;
        entry.customerCount += 1;
        entry.totalUsageCount += 1;
      }
    }

    for (const aCase of extraDeps?.annapurnaStore?.cases ?? []) {
      if (aCase.isArchived) continue;
      const matchedId = matchMasterId(
        aCase.blockMunicipalityId ?? aCase.customerSnapshot?.blockMunicipalityId,
        aCase.blockMunicipality || aCase.customerSnapshot?.blockMunicipality,
        aCase.areaType ?? aCase.customerSnapshot?.areaType
      );
      if (matchedId) {
        const entry = counts.get(matchedId)!;
        entry.caseCount += 1;
        entry.totalUsageCount += 1;
      }
    }

    for (const grievance of extraDeps?.cscStore?.grievances ?? []) {
      const matchedId = matchMasterId(
        grievance.blockMunicipalityId,
        grievance.blockOrMunicipality,
        grievance.areaType
      );
      if (matchedId) {
        const entry = counts.get(matchedId)!;
        entry.caseCount += 1;
        entry.totalUsageCount += 1;
      }
    }

    for (const order of extraDeps?.cscStore?.orders ?? []) {
      const appDetails = order.applicationDetails ?? {};
      const matchedId = matchMasterId(
        order.blockMunicipalityId ?? appDetails.blockMunicipalityId,
        order.blockOrMunicipality ?? appDetails.blockOrMunicipality ?? appDetails.blockMunicipality,
        order.areaType ?? appDetails.areaType
      );
      if (matchedId) {
        const entry = counts.get(matchedId)!;
        entry.caseCount += 1;
        entry.totalUsageCount += 1;
      }
    }

    return counts;
  };

  const propagateBlockMasterUpdateToLinkedRecords = (
    updated: BlockMunicipalityRecord,
    prevName: string,
    prevAreaType: BlockAreaType
  ): void => {
    const prevKey = normalizeBlockNameKey(prevName);
    const nowIso = updated.updatedAt;

    const matchesRef = (refId?: unknown, refName?: unknown, refArea?: unknown): boolean => {
      const cleanId = String(refId ?? '').trim();
      if (cleanId) return cleanId === updated.id;
      const nameKey = normalizeBlockNameKey(refName);
      if (!nameKey || nameKey !== prevKey) return false;
      const normArea = normalizeBlockAreaType(refArea);
      return !normArea || normArea === prevAreaType;
    };

    for (const cust of erpStore?.customers ?? []) {
      if (matchesRef(cust.blockMunicipalityId, cust.blockMunicipality, cust.areaType)) {
        cust.blockMunicipalityId = updated.id;
        cust.blockMunicipality = updated.name;
        cust.areaType = updated.areaType;
        cust.updatedAt = nowIso;
      }
    }

    for (const appItem of erpStore?.applications ?? []) {
      const snap = appItem.customerSnapshot as unknown as Record<string, unknown> | undefined;
      if (snap && matchesRef(snap.blockMunicipalityId, snap.blockMunicipality, snap.areaType)) {
        snap.blockMunicipalityId = updated.id;
        snap.blockMunicipality = updated.name;
        snap.areaType = updated.areaType;
      }
    }

    for (const aCase of extraDeps?.annapurnaStore?.cases ?? []) {
      let touched = false;
      if (matchesRef(aCase.blockMunicipalityId, aCase.blockMunicipality, aCase.areaType)) {
        aCase.blockMunicipalityId = updated.id;
        aCase.blockMunicipality = updated.name;
        aCase.areaType = updated.areaType;
        touched = true;
      }
      if (
        aCase.customerSnapshot &&
        matchesRef(
          aCase.customerSnapshot.blockMunicipalityId,
          aCase.customerSnapshot.blockMunicipality,
          aCase.customerSnapshot.areaType
        )
      ) {
        aCase.customerSnapshot.blockMunicipalityId = updated.id;
        aCase.customerSnapshot.blockMunicipality = updated.name;
        aCase.customerSnapshot.areaType = updated.areaType;
        touched = true;
      }
      if (touched) {
        aCase.updatedAt = nowIso;
      }
    }

    for (const cscCust of extraDeps?.cscStore?.customers ?? []) {
      if (matchesRef(cscCust.blockMunicipalityId, cscCust.blockOrMunicipality, cscCust.areaType)) {
        cscCust.blockMunicipalityId = updated.id;
        cscCust.blockOrMunicipality = updated.name;
        cscCust.areaType = updated.areaType;
        cscCust.updatedAt = nowIso;
      }
    }

    for (const grievance of extraDeps?.cscStore?.grievances ?? []) {
      if (matchesRef(grievance.blockMunicipalityId, grievance.blockOrMunicipality, grievance.areaType)) {
        grievance.blockMunicipalityId = updated.id;
        grievance.blockOrMunicipality = updated.name;
        grievance.areaType = updated.areaType;
        grievance.updatedAt = nowIso;
      }
    }

    for (const order of extraDeps?.cscStore?.orders ?? []) {
      const details = order.applicationDetails ?? {};
      if (
        matchesRef(
          order.blockMunicipalityId ?? details.blockMunicipalityId,
          order.blockOrMunicipality ?? details.blockOrMunicipality ?? details.blockMunicipality,
          order.areaType ?? details.areaType
        )
      ) {
        order.blockMunicipalityId = updated.id;
        order.blockOrMunicipality = updated.name;
        order.areaType = updated.areaType;
        if (order.applicationDetails) {
          order.applicationDetails.blockMunicipalityId = updated.id;
          order.applicationDetails.blockOrMunicipality = updated.name;
          order.applicationDetails.blockMunicipality = updated.name;
          order.applicationDetails.areaType = updated.areaType;
        }
        order.updatedAt = nowIso;
      }
    }
  };

  const requireProposalApprove = (req: AuthedRequest, res: Response, next: () => void) => {
    const user = req.authUser;
    if (!user || !securityStore.hasPermission(user, 'settings_proposal', 'APPROVE')) {
      if (user) logUnauthorized(user, req);
      return apiFail(res, 'Forbidden: Missing settings_proposal.APPROVE permission.', 403);
    }
    return next();
  };

  const requireDailyCashApprove = (req: AuthedRequest, res: Response, next: () => void) => {
    const user = req.authUser;
    if (!user || !securityStore.hasPermission(user, 'daily_cash', 'APPROVE')) {
      if (user) logUnauthorized(user, req);
      return apiFail(res, 'Forbidden: Missing daily_cash.APPROVE permission.', 403);
    }
    return next();
  };

  // ==========================================================================
  // 1. MASTER SETTINGS OVERVIEW & USER LANGUAGE PREFERENCE
  // ==========================================================================
  app.get('/api/master-settings/overview', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (!['ADMIN', 'MANAGER', 'STAFF'].includes(user.role)) {
      return apiFail(res, 'Forbidden: Master settings access requires an authorized ERP role.', 403);
    }
    const userLang = p3.userLanguagePrefs.get(user.userId) ?? p3.globalConfig.defaultLanguage;
    const hasSettingsView = securityStore.hasPermission(user, 'settings', 'VIEW');

    return apiOk(res, {
      companyProfile: p3.companyProfile,
      globalConfig: p3.globalConfig,
      userLanguage: userLang,
      appearanceTheme: p3.appearanceTheme,
      securityPolicy: p3.securityPolicy,
      printSettings: p3.printSettings,
      documentTemplates: p3.documentTemplates,
      paymentQrSettings: p3.paymentQrSettings,
      notificationTemplates: p3.notificationTemplates,
      branches: p3.branches,
      counters: user.status === 'ACTIVE'
        ? (hasSettingsView ? p3.counters : p3.counters.filter((c) => c.assignedUserId === user.userId))
        : [],
      customerPrivacy: p3.customerPrivacy,
      dashboardPreferences: Object.prototype.hasOwnProperty.call(p3.dashboardPreferences, user.role)
        ? p3.dashboardPreferences[user.role as 'ADMIN' | 'MANAGER' | 'STAFF']
        : p3.dashboardPreferences.STAFF,
      reportSettings: p3.reportSettings,
      maintenanceSettings: p3.maintenanceSettings,
      documentCounters: p3.docSequence.getCountersSnapshot(p3.globalConfig.prefixes),
      pendingProposalsCount: p3.settingsProposals.filter((p) => p.approvalStatus === 'Pending').length,
    });
  });

  app.put('/api/master-settings/user-language', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const lang = String(req.body?.language ?? 'en') as LanguageCode;
    if (!['en', 'bn', 'hi'].includes(lang)) {
      return apiFail(res, 'Unsupported language code.', 422);
    }
    p3.userLanguagePrefs.set(user.userId, lang);
    return apiOk(res, { language: lang }, 'Language preference saved.');
  });

  // ==========================================================================
  // 2. COMPANY PROFILE (MASTER ADMIN ONLY)
  // ==========================================================================
  app.put(
    '/api/master-settings/company-profile',
    requireAuth,
    requireMasterAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const body = req.body ?? {};
      if (!body.companyName || !body.addressLine || !body.pinCode || !body.mobile) {
        return apiFail(res, 'Company name, address, PIN, and mobile are required.', 422);
      }

      const isSafeCompanyAssetUrl = (val: unknown): val is string => {
        if (typeof val !== 'string') return false;
        const trimmed = val.trim();
        if (!trimmed) return true;
        if (trimmed.length > 500000 || /[\0\r\n<>]/.test(trimmed)) return false;
        if (
          trimmed.startsWith('/assets/') &&
          !trimmed.includes('..') &&
          !trimmed.includes('\\') &&
          !/%2e|%2f|%5c/i.test(trimmed)
        ) {
          return true;
        }
        if (/^https:\/\/[^\s"'<>]+$/i.test(trimmed)) return true;
        if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) return true;
        return false;
      };
      for (const [field, val] of [
        ['logoUrl', body.logoUrl],
        ['signatureUrl', body.signatureUrl],
        ['stampUrl', body.stampUrl],
      ] as const) {
        if (val !== undefined && !isSafeCompanyAssetUrl(val)) {
          return apiFail(
            res,
            `Invalid ${field}: only /assets/... paths (without traversal), https:// URLs, or PNG/JPEG/WEBP image data URIs are permitted.`,
            422
          );
        }
      }

      const prevName = p3.companyProfile.companyName;
      p3.companyProfile = {
        ...p3.companyProfile,
        companyName: sanitizeText(String(body.companyName)),
        addressLine: sanitizeText(String(body.addressLine)),
        postOffice: sanitizeText(String(body.postOffice || p3.companyProfile.postOffice)),
        policeStation: sanitizeText(String(body.policeStation || p3.companyProfile.policeStation)),
        district: sanitizeText(String(body.district || p3.companyProfile.district)),
        stateName: sanitizeText(String(body.stateName || p3.companyProfile.stateName)),
        countryName: sanitizeText(String(body.countryName || p3.companyProfile.countryName)),
        pinCode: sanitizeText(String(body.pinCode)),
        mobile: sanitizeText(String(body.mobile)),
        whatsapp: sanitizeText(String(body.whatsapp || body.mobile)),
        email: sanitizeText(String(body.email || p3.companyProfile.email)),
        website: sanitizeText(String(body.website ?? '')),
        gstNumber: sanitizeText(String(body.gstNumber ?? '')),
        panNumber: sanitizeText(String(body.panNumber ?? '')),
        upiId: sanitizeText(String(body.upiId ?? '')),
        bankDetails: sanitizeText(String(body.bankDetails ?? '')),
        logoUrl:
          typeof body.logoUrl === 'string' && body.logoUrl.trim()
            ? body.logoUrl.trim()
            : p3.companyProfile.logoUrl,
        signatureUrl:
          typeof body.signatureUrl === 'string'
            ? body.signatureUrl.trim()
            : p3.companyProfile.signatureUrl,
        stampUrl:
          typeof body.stampUrl === 'string' ? body.stampUrl.trim() : p3.companyProfile.stampUrl,
        updatedAt: new Date().toISOString(),
      };

      p3.addHistory({
        settingModule: 'Company Profile',
        settingName: 'Company Profile Details',
        oldValue: prevName,
        newValue: `${p3.companyProfile.companyName} (${p3.companyProfile.pinCode})`,
        changeReason: sanitizeText(String(body.changeReason || 'Admin profile update')),
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });

      return apiOk(res, p3.companyProfile, 'Company Profile saved.');
    }
  );

  // ==========================================================================
  // 3. SERVICE RATE MANAGEMENT (PROFIT FORMULA, VERSIONING, SNAPSHOTS)
  // ==========================================================================
  app.get('/api/service-rates', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (!['ADMIN', 'MANAGER', 'STAFF'].includes(user.role)) {
      return apiFail(res, 'Forbidden: Service rate access requires an authorized ERP role.', 403);
    }
    return apiOk(res, {
      rates: p3.serviceRates,
      completedSnapshots: p3.completedRateSnapshots,
    });
  });

  app.post(
    '/api/service-rates',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const { serviceCode, serviceName, category, customerCharge, serviceCost, effectiveDate, changeReason } =
        req.body ?? {};
      const charge = Number(customerCharge);
      const cost = Number(serviceCost);

      if (!serviceCode || !serviceName || Number.isNaN(charge) || Number.isNaN(cost) || charge < 0 || cost < 0) {
        return apiFail(res, 'Valid service code, name, charge, and cost are required.', 422);
      }

      const profit = charge - cost;
      const now = new Date().toISOString();
      const existing = p3.serviceRates.find(
        (r) => r.serviceCode.toUpperCase() === String(serviceCode).trim().toUpperCase()
      );

      if (existing) {
        const nextVer = existing.currentVersion + 1;
        const oldCharge = existing.customerCharge;
        existing.customerCharge = charge;
        existing.serviceCost = cost;
        existing.profitAmount = profit;
        existing.currentVersion = nextVer;
        existing.effectiveDate = String(effectiveDate || now.slice(0, 10));
        existing.versions.unshift({
          versionNo: nextVer,
          customerCharge: charge,
          serviceCost: cost,
          profitAmount: profit,
          effectiveDate: existing.effectiveDate,
          changeReason: sanitizeText(String(changeReason || 'Admin rate revision')),
          approvalStatus: 'Approved',
          proposedBy: actor.userId,
          approvedBy: actor.userId,
          createdAt: now,
        });

        p3.addHistory({
          settingModule: 'Service Rate Management',
          settingName: `${existing.serviceCode} Rate v${nextVer}`,
          oldValue: `₹${oldCharge}`,
          newValue: `Charge ₹${charge} - Cost ₹${cost} = Profit ₹${profit}`,
          changeReason: sanitizeText(String(changeReason || 'Rate updated')),
          changedBy: actor.userId,
          approvedBy: actor.userId,
        });
        req.app?.locals?.unifiedServicesStore?.syncFromPhase03Rate?.(existing, actor.userId);
        return apiOk(res, existing, `Updated ${existing.serviceCode} to v${nextVer}.`);
      }

      const newRate = {
        id: p3.nextRateNumericId(),
        serviceCode: sanitizeText(String(serviceCode).toUpperCase()),
        serviceName: sanitizeText(String(serviceName)),
        category: sanitizeText(String(category || 'General Service')),
        customerCharge: charge,
        serviceCost: cost,
        profitAmount: profit,
        currentVersion: 1,
        effectiveDate: String(effectiveDate || now.slice(0, 10)),
        status: 'active' as const,
        versions: [
          {
            versionNo: 1,
            customerCharge: charge,
            serviceCost: cost,
            profitAmount: profit,
            effectiveDate: String(effectiveDate || now.slice(0, 10)),
            changeReason: sanitizeText(String(changeReason || 'Initial rate creation')),
            approvalStatus: 'Approved' as const,
            proposedBy: actor.userId,
            approvedBy: actor.userId,
            createdAt: now,
          },
        ],
      };
      p3.serviceRates.unshift(newRate);
      req.app?.locals?.unifiedServicesStore?.syncFromPhase03Rate?.(newRate, actor.userId);
      return apiOk(res, newRate, `Created service rate ${newRate.serviceCode}.`, 201);
    }
  );

  // ==========================================================================
  // 4. GLOBAL CONFIGURATION & FINANCIAL-YEAR DOCUMENT SEQUENCES
  // ==========================================================================
  app.put(
    '/api/master-settings/global-config',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const body = req.body ?? {};
      const oldSummary = `${p3.globalConfig.defaultLanguage} / ${p3.globalConfig.prefixes.RECEIPT}`;
      const rawMaxDiscount = body.maxDiscountPercent;
      const nextMaxDiscountPercent =
        rawMaxDiscount !== undefined && Number.isFinite(Number(rawMaxDiscount))
          ? Math.max(0, Math.min(100, Math.round(Number(rawMaxDiscount) * 100) / 100))
          : p3.globalConfig.maxDiscountPercent ?? 100;
      p3.globalConfig = {
        ...p3.globalConfig,
        defaultLanguage: (['en', 'bn', 'hi'].includes(body.defaultLanguage)
          ? body.defaultLanguage
          : p3.globalConfig.defaultLanguage) as LanguageCode,
        maxDiscountPercent: nextMaxDiscountPercent,
        prefixes: {
          RECEIPT: sanitizeText(String(body.prefixes?.RECEIPT || 'MCR')).toUpperCase(),
          INVOICE: sanitizeText(String(body.prefixes?.INVOICE || 'MCI')).toUpperCase(),
          APPLICATION: sanitizeText(String(body.prefixes?.APPLICATION || 'MCA')).toUpperCase(),
          APPOINTMENT: sanitizeText(
            String(body.prefixes?.APPOINTMENT || p3.globalConfig.prefixes.APPOINTMENT || 'MAP')
          ).toUpperCase(),
        },
      };
      p3.addHistory({
        settingModule: 'Global Configuration',
        settingName: 'FY Prefixes & Localization',
        oldValue: oldSummary,
        newValue: `${p3.globalConfig.defaultLanguage} / ${p3.globalConfig.prefixes.RECEIPT} / ${p3.globalConfig.prefixes.APPOINTMENT || 'MAP'} / MaxDiscount ${nextMaxDiscountPercent}%`,
        changeReason: sanitizeText(String(body.changeReason || 'Global config updated')),
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      return apiOk(res, p3.globalConfig, 'Global configuration updated.');
    }
  );

  app.post('/api/document-sequences/next', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canAllocateSequence =
      actor.status === 'ACTIVE' &&
      actor.role !== 'CUSTOMER' &&
      (securityStore.isMasterAdminUser(actor) ||
        securityStore.hasPermission(actor, 'applications', 'ADD') ||
        securityStore.hasPermission(actor, 'receipts', 'ADD') ||
        securityStore.hasPermission(actor, 'invoices', 'ADD') ||
        securityStore.hasPermission(actor, 'appointments', 'ADD') ||
        securityStore.hasPermission(actor, 'settings', 'EDIT'));
    if (!canAllocateSequence) {
      logUnauthorized(actor, req);
      return apiFail(res, 'Forbidden: missing document creation or settings permission to allocate sequences.', 403);
    }
    const docType = String(req.body?.docType ?? 'RECEIPT').toUpperCase() as DocumentType;
    if (!['RECEIPT', 'INVOICE', 'APPLICATION', 'APPOINTMENT'].includes(docType)) {
      return apiFail(res, 'Invalid document type.', 422);
    }
    const prefix =
      p3.globalConfig.prefixes[docType as 'RECEIPT' | 'INVOICE' | 'APPLICATION' | 'APPOINTMENT'] ||
      (docType === 'APPOINTMENT' ? 'MAP' : 'DOC');
    const generatedNumber = await p3.docSequence.allocateNext(docType, prefix);
    return apiOk(res, {
      docType,
      generatedNumber,
      counters: p3.docSequence.getCountersSnapshot(p3.globalConfig.prefixes),
    });
  });

  // ==========================================================================
  // 5. NOTIFICATIONS, PRINT, DOCUMENT TEMPLATES, PAYMENT & QR
  // ==========================================================================
  app.put(
    '/api/master-settings/notifications',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      if (!Array.isArray(req.body?.templates)) {
        return apiFail(res, 'Notification templates array is required.', 422);
      }
      const allowedEventKeys = new Set<NotificationTemplateItem['eventKey']>([
        'PAYMENT_RECEIVED',
        'PAYMENT_PENDING',
        'APPLICATION_STATUS_UPDATE',
        'SERVICE_COMPLETED',
        'SECURE_LOGIN_OTP',
        'PASSWORD_RESET_OTP',
        'SERVICE_THANK_YOU',
        'APPOINTMENT_CONFIRMED',
        'APPOINTMENT_RESCHEDULED',
        'APPOINTMENT_CANCELLED',
      ]);
      const stripHtml = (val: unknown, maxLen: number) =>
        sanitizeText(String(val ?? '').replace(/<[^>]*>/g, '')).slice(0, maxLen);

      const sanitizedTemplates: NotificationTemplateItem[] = [];
      for (const rawTpl of req.body.templates) {
        if (!rawTpl || typeof rawTpl !== 'object') {
          return apiFail(res, 'Invalid notification template item.', 422);
        }
        const tplObj = rawTpl as Record<string, unknown>;
        const eventKey = String(tplObj.eventKey ?? '') as NotificationTemplateItem['eventKey'];
        if (!allowedEventKeys.has(eventKey)) {
          return apiFail(res, `Unsupported notification eventKey: ${eventKey || '(empty)'}`, 422);
        }
        const existing = p3.notificationTemplates.find((x) => x.eventKey === eventKey);
        sanitizedTemplates.push({
          eventKey,
          eventLabel: stripHtml(tplObj.eventLabel ?? existing?.eventLabel ?? eventKey, 120) || eventKey,
          smsEnabled: Boolean(tplObj.smsEnabled),
          emailEnabled: Boolean(tplObj.emailEnabled),
          whatsappEnabled: Boolean(tplObj.whatsappEnabled),
          dashboardEnabled:
            typeof tplObj.dashboardEnabled === 'boolean'
              ? tplObj.dashboardEnabled
              : (existing?.dashboardEnabled ?? true),
          subject: stripHtml(tplObj.subject ?? existing?.subject ?? '', 200),
          body: stripHtml(tplObj.body ?? existing?.body ?? '', 1000),
        });
      }
      p3.notificationTemplates = sanitizedTemplates;
      p3.addHistory({
        settingModule: 'Notification Settings',
        settingName: 'Channels & Templates',
        oldValue: 'Previous templates',
        newValue: `${p3.notificationTemplates.length} event templates updated`,
        changeReason: 'Admin notification template update',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      persistSecurityState?.();
      return apiOk(res, p3.notificationTemplates, 'Notification templates saved.');
    }
  );

  app.put(
    '/api/master-settings/print-settings',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const body = req.body ?? {};
      p3.printSettings = {
        paperSize: 'A4',
        printMode: 'Print Preview then Print',
        includeLogo: Boolean(body.includeLogo),
        includeDigitalSignature: Boolean(body.includeDigitalSignature),
        includeCompanyStamp: Boolean(body.includeCompanyStamp),
        defaultCopies: Math.max(1, Math.min(10, Number(body.defaultCopies || 1))),
      };
      p3.addHistory({
        settingModule: 'Print Settings',
        settingName: 'A4 Print Layout',
        oldValue: 'Updated',
        newValue: `Copies=${p3.printSettings.defaultCopies}, Logo=${p3.printSettings.includeLogo}`,
        changeReason: 'Admin print settings update',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      return apiOk(res, p3.printSettings, 'Print settings updated.');
    }
  );

  app.put(
    '/api/master-settings/document-templates',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const { docType, designVariant, termsAndConditions, disclaimer, showQr } = req.body ?? {};
      const target = p3.documentTemplates.find((d) => d.docType === docType);
      if (!target) return apiFail(res, 'Template not found.', 404);

      const now = new Date().toISOString();
      target.designVariant = designVariant === 'Detailed Professional' ? 'Detailed Professional' : 'Simple Professional';
      target.termsAndConditions = sanitizeText(String(termsAndConditions ?? target.termsAndConditions));
      target.disclaimer = sanitizeText(String(disclaimer ?? target.disclaimer));
      target.showQr = Boolean(showQr);
      target.versionNo += 1;
      target.updatedAt = now;
      target.snapshots.unshift({
        versionNo: target.versionNo,
        designVariant: target.designVariant,
        termsAndConditions: target.termsAndConditions,
        disclaimer: target.disclaimer,
        savedAt: now,
      });

      p3.addHistory({
        settingModule: 'Document Templates',
        settingName: `${docType} Template v${target.versionNo}`,
        oldValue: `v${target.versionNo - 1}`,
        newValue: `${target.designVariant} (v${target.versionNo})`,
        changeReason: 'Template version snapshot saved',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      return apiOk(res, p3.documentTemplates, `${docType} template v${target.versionNo} saved.`);
    }
  );

  app.put(
    '/api/master-settings/payment-qr',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const b = req.body ?? {};
      let nextStaticQrUrl = p3.paymentQrSettings.staticQrPreviewUrl;
      if (b.staticQrPreviewUrl !== undefined) {
        if (typeof b.staticQrPreviewUrl !== 'string') {
          return apiFail(res, 'Invalid staticQrPreviewUrl.', 422);
        }
        const trimmedQr = b.staticQrPreviewUrl.trim();
        if (trimmedQr) {
          const sanitizedQr = sanitizePaymentQrImageUrl(trimmedQr);
          if (!sanitizedQr) {
            return apiFail(
              res,
              'Invalid or unsafe staticQrPreviewUrl. Only /assets/... paths, https:// URLs, or PNG/JPEG/WEBP/GIF data URIs are permitted.',
              422
            );
          }
          nextStaticQrUrl = sanitizedQr;
        } else {
          nextStaticQrUrl = '';
        }
      }
      const validSource =
        b.qrAmountSource === 'TOTAL_FEE' || b.qrAmountSource === 'OPEN_AMOUNT'
          ? b.qrAmountSource
          : 'BALANCE_DUE';
      p3.paymentQrSettings = {
        ...p3.paymentQrSettings,
        cashEnabled: Boolean(b.cashEnabled),
        upiEnabled: Boolean(b.upiEnabled),
        otherEnabled: Boolean(b.otherEnabled),
        qrType: b.qrType === 'Dynamic QR' ? 'Dynamic QR' : 'Static QR',
        qrOnReceipt: Boolean(b.qrOnReceipt),
        qrOnInvoice: Boolean(b.qrOnInvoice),
        qrOnAcknowledgement: Boolean(b.qrOnAcknowledgement),
        manualVerificationRequired: Boolean(b.manualVerificationRequired),
        upiId: sanitizeText(String(b.upiId ?? '')).slice(0, 120),
        payeeName: sanitizeText(String(b.payeeName ?? 'MUN COMPUTER')).slice(0, 120) || 'MUN COMPUTER',
        staticQrPreviewUrl: nextStaticQrUrl,
        qrAmountSource: validSource,
        hideQrWhenZeroDue: Boolean(b.hideQrWhenZeroDue),
      };
      p3.addHistory({
        settingModule: 'Payment & QR Settings',
        settingName: 'Payment Methods & QR',
        oldValue: 'Updated',
        newValue: `UPI=${p3.paymentQrSettings.upiEnabled}, AckQR=${p3.paymentQrSettings.qrOnAcknowledgement}, Source=${p3.paymentQrSettings.qrAmountSource}`,
        changeReason: 'Admin payment settings update',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      persistSecurityState?.();
      return apiOk(res, p3.paymentQrSettings, 'Payment & QR settings saved.');
    }
  );

  // ==========================================================================
  // 6. MASTER SETTINGS APPROVAL WORKFLOW (MANAGER -> PROPOSES -> ADMIN REVIEWS)
  // ==========================================================================
  app.get('/api/settings-proposals', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (
      !securityStore.hasPermission(user, 'settings_proposal', 'VIEW') &&
      !securityStore.hasPermission(user, 'settings', 'VIEW')
    ) {
      return apiFail(res, 'Forbidden: Missing settings_proposal.VIEW permission.', 403);
    }
    const canSeeAll =
      securityStore.hasPermission(user, 'settings_proposal', 'APPROVE') ||
      securityStore.hasPermission(user, 'settings', 'EDIT');
    const list = canSeeAll
      ? p3.settingsProposals
      : p3.settingsProposals.filter((p) => p.proposedBy === user.userId);
    return apiOk(res, list);
  });

  app.post('/api/settings-proposals', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'settings_proposal', 'ADD')) {
      return apiFail(res, 'Forbidden: Missing settings_proposal.ADD permission.', 403);
    }

    const { settingModule, settingName, oldValue, proposedValue, changeReason } = req.body ?? {};
    if (!settingModule || !settingName || !proposedValue || !changeReason) {
      return apiFail(res, 'Module, setting name, proposed value, and change reason are required.', 422);
    }

    // Operators without direct settings.EDIT may propose ONLY permitted modules
    const managerPermitted = [
      'Service Rate Management',
      'Notification Settings',
      'Print Settings',
      'Customer Settings',
    ];
    if (
      !securityStore.hasPermission(actor, 'settings', 'EDIT') &&
      !managerPermitted.includes(String(settingModule))
    ) {
      return apiFail(
        res,
        `Cannot propose changes to restricted module without settings.EDIT permission: ${settingModule}.`,
        403
      );
    }

    const proposal = {
      id: p3.settingsProposals.length + 1,
      proposalId: p3.nextProposalCode(),
      proposedBy: actor.userId,
      proposedDate: new Date().toISOString(),
      settingModule: sanitizeText(String(settingModule)),
      settingName: sanitizeText(String(settingName)),
      oldValue: oldValue ?? null,
      proposedValue,
      changeReason: sanitizeText(String(changeReason)),
      approvalStatus: 'Pending' as const,
      reviewedBy: null,
      approvalDate: null,
      rejectionReason: null,
    };
    p3.settingsProposals.unshift(proposal);

    securityStore.addAuditLog({
      actorUserId: actor.userId,
      action: 'PROPOSE_SETTING_CHANGE',
      targetType: 'settings_proposal',
      targetId: proposal.proposalId,
      details: `Proposed change to ${proposal.settingModule} -> ${proposal.settingName}. Live settings remain untouched until Admin approval.`,
      ipAddress: req.socket?.remoteAddress || '127.0.0.1',
    });

    return apiOk(
      res,
      proposal,
      `Proposal ${proposal.proposalId} submitted for Admin approval. Live settings remain unchanged.`,
      201
    );
  });

  app.post(
    '/api/settings-proposals/:id/approve',
    requireAuth,
    requireProposalApprove,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const proposal = p3.settingsProposals.find(
        (p) => p.proposalId === req.params.id || String(p.id) === req.params.id
      );
      if (!proposal) return apiFail(res, 'Proposal not found.', 404);
      if (proposal.approvalStatus !== 'Pending') {
        return apiFail(res, `Proposal is already ${proposal.approvalStatus}.`, 400);
      }
      if (proposal.proposedBy === actor.userId) {
        return apiFail(res, 'Proposer cannot approve their own proposal.', 403);
      }

      const now = new Date().toISOString();
      const pvObj =
        proposal.proposedValue && typeof proposal.proposedValue === 'object'
          ? (proposal.proposedValue as Record<string, unknown>)
          : null;

      if (proposal.settingModule === 'Service Rate Management') {
        if (!pvObj) {
          return apiFail(res, 'Proposed value object is required for Service Rate Management.', 422);
        }
        const rate = p3.serviceRates.find((r) => r.serviceCode === pvObj.serviceCode);
        if (!rate) {
          return apiFail(res, 'Target service code not found for rate update.', 422);
        }
        const charge = Number(pvObj.customerCharge);
        const cost =
          pvObj.serviceCost !== undefined ? Number(pvObj.serviceCost) : rate.serviceCost;
        if (!Number.isFinite(charge) || charge < 0 || !Number.isFinite(cost) || cost < 0) {
          return apiFail(
            res,
            'Customer charge and service cost must be valid non-negative numbers.',
            422
          );
        }
        rate.customerCharge = charge;
        rate.serviceCost = cost;
        rate.profitAmount = charge - cost;
        rate.currentVersion += 1;
        rate.effectiveDate = String(pvObj.effectiveDate || now.slice(0, 10));
        rate.versions.unshift({
          versionNo: rate.currentVersion,
          customerCharge: charge,
          serviceCost: cost,
          profitAmount: rate.profitAmount,
          effectiveDate: rate.effectiveDate,
          changeReason: proposal.changeReason,
          approvalStatus: 'Approved',
          proposedBy: proposal.proposedBy,
          approvedBy: actor.userId,
          createdAt: now,
        });
        req.app?.locals?.unifiedServicesStore?.syncFromPhase03Rate?.(rate, actor.userId);
      } else if (proposal.settingModule === 'Notification Settings') {
        if (!pvObj) {
          return apiFail(res, 'Proposed value object is required for Notification Settings.', 422);
        }
        const stripHtml = (val: unknown, maxLen: number) =>
          sanitizeText(String(val ?? '').replace(/<[^>]*>/g, '')).slice(0, maxLen);
        const targetTpl = p3.notificationTemplates.find((t) => t.eventKey === pvObj.eventKey);
        if (!targetTpl) {
          return apiFail(res, 'Unknown notification template eventKey in proposal.', 422);
        }
        if (typeof pvObj.smsEnabled === 'boolean') targetTpl.smsEnabled = pvObj.smsEnabled;
        if (typeof pvObj.emailEnabled === 'boolean') targetTpl.emailEnabled = pvObj.emailEnabled;
        if (typeof pvObj.whatsappEnabled === 'boolean') targetTpl.whatsappEnabled = pvObj.whatsappEnabled;
        if (typeof pvObj.dashboardEnabled === 'boolean') targetTpl.dashboardEnabled = pvObj.dashboardEnabled;
        if (typeof pvObj.subject === 'string') targetTpl.subject = stripHtml(pvObj.subject, 200);
        if (typeof pvObj.body === 'string') targetTpl.body = stripHtml(pvObj.body, 1000);
        if (typeof pvObj.eventLabel === 'string' && pvObj.eventLabel.trim()) {
          targetTpl.eventLabel = stripHtml(pvObj.eventLabel, 120);
        }
      } else if (proposal.settingModule === 'Print Settings') {
        if (!pvObj) {
          return apiFail(res, 'Proposed value object is required for Print Settings.', 422);
        }
        if (pvObj.defaultCopies !== undefined) {
          const copies = Number(pvObj.defaultCopies);
          if (!Number.isFinite(copies) || copies < 1 || copies > 10) {
            return apiFail(res, 'defaultCopies must be between 1 and 10.', 422);
          }
          p3.printSettings.defaultCopies = Math.round(copies);
        }
        if (typeof pvObj.includeLogo === 'boolean') {
          p3.printSettings.includeLogo = pvObj.includeLogo;
        }
        if (typeof pvObj.includeDigitalSignature === 'boolean') {
          p3.printSettings.includeDigitalSignature = pvObj.includeDigitalSignature;
        }
        if (typeof pvObj.includeCompanyStamp === 'boolean') {
          p3.printSettings.includeCompanyStamp = pvObj.includeCompanyStamp;
        }
      } else if (proposal.settingModule === 'Customer Settings') {
        if (!pvObj) {
          return apiFail(res, 'Proposed value object is required for Customer Settings.', 422);
        }
        const cur = p3.customerPrivacy;
        const allowedDeclModes = Array.isArray(pvObj.declarationModes)
          ? pvObj.declarationModes.filter(
              (m): m is 'Digital' | 'Printed' => m === 'Digital' || m === 'Printed'
            )
          : cur.declarationModes;
        p3.customerPrivacy = {
          duplicateCheckMobile:
            typeof pvObj.duplicateCheckMobile === 'boolean'
              ? pvObj.duplicateCheckMobile
              : cur.duplicateCheckMobile,
          duplicateCheckAadhaar:
            typeof pvObj.duplicateCheckAadhaar === 'boolean'
              ? pvObj.duplicateCheckAadhaar
              : cur.duplicateCheckAadhaar,
          consentMandatory:
            typeof pvObj.consentMandatory === 'boolean'
              ? pvObj.consentMandatory
              : cur.consentMandatory,
          maskAadhaarByDefault:
            typeof pvObj.maskAadhaarByDefault === 'boolean'
              ? pvObj.maskAadhaarByDefault
              : cur.maskAadhaarByDefault,
          dataExportAdminOnly:
            typeof pvObj.dataExportAdminOnly === 'boolean'
              ? pvObj.dataExportAdminOnly
              : cur.dataExportAdminOnly,
          retentionPolicy:
            typeof pvObj.retentionPolicy === 'string' && pvObj.retentionPolicy.trim()
              ? sanitizeText(pvObj.retentionPolicy)
              : cur.retentionPolicy,
          declarationModes:
            allowedDeclModes.length > 0 ? allowedDeclModes : cur.declarationModes,
          termsEditableByAdmin:
            typeof pvObj.termsEditableByAdmin === 'string'
              ? sanitizeText(pvObj.termsEditableByAdmin)
              : cur.termsEditableByAdmin,
        };
      }

      proposal.approvalStatus = 'Approved';
      proposal.reviewedBy = actor.userId;
      proposal.approvalDate = now;

      p3.addHistory({
        settingModule: proposal.settingModule,
        settingName: proposal.settingName,
        oldValue: JSON.stringify(proposal.oldValue),
        newValue: JSON.stringify(proposal.proposedValue),
        changeReason: proposal.changeReason,
        changedBy: proposal.proposedBy,
        approvedBy: actor.userId,
      });

      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'APPROVE_SETTING_PROPOSAL',
        targetType: 'settings_proposal',
        targetId: proposal.proposalId,
        details: `Admin approved ${proposal.proposalId} (${proposal.settingName}) proposed by ${proposal.proposedBy}.`,
        ipAddress: req.socket?.remoteAddress || '127.0.0.1',
      });
      persistSecurityState?.();

      return apiOk(res, proposal, `Proposal ${proposal.proposalId} approved and applied.`);
    }
  );

  app.post(
    '/api/settings-proposals/:id/reject',
    requireAuth,
    requireProposalApprove,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const proposal = p3.settingsProposals.find(
        (p) => p.proposalId === req.params.id || String(p.id) === req.params.id
      );
      if (!proposal) return apiFail(res, 'Proposal not found.', 404);
      if (proposal.approvalStatus !== 'Pending') {
        return apiFail(res, `Proposal is already ${proposal.approvalStatus}.`, 400);
      }

      const reason = sanitizeText(String(req.body?.rejectionReason || ''));
      if (!reason) {
        return apiFail(res, 'Rejection reason is required.', 422);
      }

      proposal.approvalStatus = 'Rejected';
      proposal.reviewedBy = actor.userId;
      proposal.approvalDate = new Date().toISOString();
      proposal.rejectionReason = reason;

      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'REJECT_SETTING_PROPOSAL',
        targetType: 'settings_proposal',
        targetId: proposal.proposalId,
        details: `Admin rejected ${proposal.proposalId}: ${reason}`,
        ipAddress: req.socket?.remoteAddress || '127.0.0.1',
      });

      return apiOk(res, proposal, `Proposal ${proposal.proposalId} rejected.`);
    }
  );

  // ==========================================================================
  // 7. SETTINGS HISTORY, BACKUP & RESTORE
  // ==========================================================================
  app.get('/api/master-settings/history', requireAuth, (req: AuthedRequest, res) => {
    if (!securityStore.hasPermission(req.authUser!, 'settings', 'VIEW')) {
      return apiFail(res, 'Forbidden: Missing settings.VIEW permission.', 403);
    }
    return apiOk(res, p3.settingsHistory);
  });

  app.get('/api/backups', requireAuth, requireMasterAdmin, (_req, res) => {
    const safeBackups = p3.backupLogs.map(({ encryptedPayload: _omit, ...rest }) => rest);
    return apiOk(res, {
      backups: safeBackups,
      lastSuccessfulBackup: p3.lastSuccessfulBackupAt,
      nextScheduledBackup: p3.nextScheduledBackupNote,
    });
  });

  app.post('/api/backups', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const target =
      req.body?.storageTarget === 'Computer Download'
        ? 'Computer Download'
        : 'Hosting Server';
    const record = p3.createEncryptedBackup(target, actor.userId);

    securityStore.addAuditLog({
      actorUserId: actor.userId,
      action: 'CREATE_ENCRYPTED_BACKUP',
      targetType: 'backup',
      targetId: record.backupCode,
      details: `Generated AES-256-GCM encrypted backup (${record.storageTarget}) SHA-256 ${record.checksumSha256.slice(0, 12)}...`,
      ipAddress: req.socket?.remoteAddress || '127.0.0.1',
    });
    persistSecurityState?.();

    const { encryptedPayload: _omit, ...safeRecord } = record;
    return apiOk(res, safeRecord, `Encrypted backup ${record.backupCode} created.`, 201);
  });

  app.get('/api/backups/:code/download', requireAuth, requireMasterAdmin, (req, res) => {
    const record = p3.backupLogs.find((b) => b.backupCode === req.params.code);
    if (!record || !record.encryptedPayload) {
      return apiFail(res, 'Backup artifact not found.', 404);
    }
    const bundle = JSON.stringify(
      {
        backupCode: record.backupCode,
        encryptionAlgo: record.encryptionAlgo,
        checksumSha256: record.checksumSha256,
        createdAt: record.createdAt,
        payload: record.encryptedPayload,
      },
      null,
      2
    );
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${record.backupCode}.munbak.json"`
    );
    return res.send(bundle);
  });

  app.post(
    '/api/backups/:code/restore',
    requireAuth,
    requireMasterAdmin,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const record = p3.backupLogs.find((b) => b.backupCode === req.params.code);
      if (!record || !record.encryptedPayload) {
        return apiFail(res, 'Backup artifact not found.', 404);
      }

      // Integrity verification via SHA-256 checksum before decryption
      if (sha256(record.encryptedPayload) !== record.checksumSha256) {
        return apiFail(res, 'Backup integrity verification failed.', 400);
      }

      const preRestoreSnap = structuredClone(p3.exportSnapshot());
      try {
        const decrypted = JSON.parse(decryptSensitiveField(record.encryptedPayload));
        if (!decrypted || typeof decrypted !== 'object') {
          throw new Error('Decrypted backup payload is not a valid configuration object.');
        }
        if (decrypted.companyProfile) p3.companyProfile = decrypted.companyProfile;
        if (decrypted.globalConfig) p3.globalConfig = decrypted.globalConfig;
        if (Array.isArray(decrypted.serviceRates)) p3.serviceRates = decrypted.serviceRates;
        if (Array.isArray(decrypted.notificationTemplates)) {
          p3.notificationTemplates = decrypted.notificationTemplates;
        }
        if (decrypted.printSettings) p3.printSettings = decrypted.printSettings;
        if (Array.isArray(decrypted.documentTemplates)) {
          p3.documentTemplates = decrypted.documentTemplates;
        }
        if (decrypted.paymentQrSettings) p3.paymentQrSettings = decrypted.paymentQrSettings;
        if (decrypted.securityPolicy) p3.securityPolicy = decrypted.securityPolicy;
        if (Array.isArray(decrypted.branches)) p3.branches = decrypted.branches;
        if (Array.isArray(decrypted.counters)) p3.counters = decrypted.counters;
        if (decrypted.customerPrivacy) p3.customerPrivacy = decrypted.customerPrivacy;
        record.status = 'Restored';

        securityStore.addAuditLog({
          actorUserId: actor.userId,
          action: 'RESTORE_ENCRYPTED_BACKUP',
          targetType: 'backup',
          targetId: record.backupCode,
          details: `Verified checksum and restored configuration snapshot ${record.backupCode}.`,
          ipAddress: req.socket?.remoteAddress || '127.0.0.1',
        });
        persistSecurityState?.();

        return apiOk(res, { restored: true, backupCode: record.backupCode }, 'Backup verified and restored.');
      } catch (err) {
        p3.hydrateSnapshot(preRestoreSnap);
        return apiFail(
          res,
          err instanceof Error ? `Backup restore rolled back safely: ${err.message}` : 'Backup restore failed and rolled back.',
          400
        );
      }
    }
  );

  // ==========================================================================
  // 8. BRANCHES, COUNTERS & DAILY CASH CLOSING
  // ==========================================================================
  app.get('/api/branches', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.status !== 'ACTIVE' || actor.role === 'CUSTOMER') {
      logUnauthorized(actor, req);
      return apiFail(res, 'Forbidden: branch configuration is restricted to internal staff.', 403);
    }
    return apiOk(res, p3.branches);
  });

  app.post('/api/branches', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const rawCode = sanitizeText(String(req.body?.branchCode || '')).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const name = sanitizeText(String(req.body?.name || '')).slice(0, 120);
    const address = sanitizeText(String(req.body?.address || '')).slice(0, 240);
    const pinCode = sanitizeText(String(req.body?.pinCode || '')).slice(0, 12);
    const status = req.body?.status === 'inactive' ? 'inactive' : 'active';
    if (!rawCode || !name) {
      return apiFail(res, 'Branch code and branch name are required.', 422);
    }
    if (p3.branches.some((b) => b.branchCode === rawCode)) {
      return apiFail(res, `Branch code ${rawCode} already exists.`, 409);
    }
    const created = {
      id: p3.branches.reduce((max, b) => Math.max(max, Number(b.id) || 0), 0) + 1,
      branchCode: rawCode,
      name,
      address,
      pinCode,
      isDefault: Boolean(req.body?.isDefault),
      status: status as 'active' | 'inactive',
    };
    p3.branches.push(created);
    try {
      await commitRecordRevision({
        req,
        collection: 'branches',
        docId: created.branchCode,
        record: {
          ...(created as unknown as Record<string, unknown>),
          recordId: created.branchCode,
          businessId: created.branchCode,
          createdByUid: actor.firebaseUid || actor.userId,
        },
        actorUserId: actor.userId,
        requireExpectedIfExisting: false,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        p3.branches = p3.branches.filter((b) => b.branchCode !== created.branchCode);
      }
      logSafeFirestoreSyncError(`POST /api/branches/${created.branchCode}`, err);
      if (err instanceof FirestorePersistenceError) {
        return apiFail(res, err.message, err.statusCode);
      }
      return apiFail(res, 'Failed to persist branch to Firestore.', 503);
    }
    p3.addHistory({
      settingModule: 'Branches & Counters',
      settingName: `Branch ${created.branchCode}`,
      oldValue: 'None',
      newValue: `${created.name} (${created.status})`,
      changeReason: 'Branch created',
      changedBy: actor.userId,
      approvedBy: actor.userId,
    });
    persistSecurityState?.();
    return apiOk(res, created, `Branch ${created.branchCode} created.`, 201);
  });

  app.put('/api/branches/:branchCode', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const branchCode = sanitizeText(String(req.params.branchCode || '')).toUpperCase();
    const target = p3.branches.find((b) => b.branchCode === branchCode);
    if (!target) {
      return apiFail(res, 'Branch not found.', 404);
    }
    const prevSnapshot = { ...target };
    if (req.body?.name !== undefined) {
      const cleanedName = sanitizeText(String(req.body.name || '')).slice(0, 120);
      if (!cleanedName) return apiFail(res, 'Branch name cannot be empty.', 422);
      target.name = cleanedName;
    }
    if (req.body?.address !== undefined) {
      target.address = sanitizeText(String(req.body.address || '')).slice(0, 240);
    }
    if (req.body?.pinCode !== undefined) {
      target.pinCode = sanitizeText(String(req.body.pinCode || '')).slice(0, 12);
    }
    if (req.body?.status === 'active' || req.body?.status === 'inactive') {
      target.status = req.body.status;
    }
    try {
      await commitRecordRevision({
        req,
        collection: 'branches',
        docId: target.branchCode,
        record: {
          ...(target as unknown as Record<string, unknown>),
          recordId: target.branchCode,
          businessId: target.branchCode,
          createdByUid: actor.firebaseUid || actor.userId,
        },
        actorUserId: actor.userId,
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        Object.assign(target, prevSnapshot);
      }
      logSafeFirestoreSyncError(`PUT /api/branches/${target.branchCode}`, err);
      if (err instanceof FirestorePersistenceError) {
        return apiFail(res, err.message, err.statusCode);
      }
      return apiFail(res, 'Failed to update branch in Firestore.', 503);
    }
    p3.addHistory({
      settingModule: 'Branches & Counters',
      settingName: `Branch ${target.branchCode}`,
      oldValue: `${prevSnapshot.name} (${prevSnapshot.status})`,
      newValue: `${target.name} (${target.status})`,
      changeReason: 'Branch updated',
      changedBy: actor.userId,
      approvedBy: actor.userId,
    });
    persistSecurityState?.();
    return apiOk(res, target, `Branch ${target.branchCode} updated.`);
  });

  app.post('/api/counters', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const { counterCode, name, assignedUserId } = req.body ?? {};
    if (!counterCode || !name) {
      return apiFail(res, 'Counter code and name are required.', 422);
    }
    const created = {
      id: p3.counters.length + 1,
      branchId: 1,
      counterCode: sanitizeText(String(counterCode).toUpperCase()),
      name: sanitizeText(String(name)),
      assignedUserId: sanitizeText(String(assignedUserId || '')),
      status: 'active' as const,
    };
    p3.counters.push(created);
    return apiOk(res, created, `Counter ${created.counterCode} added.`, 201);
  });

  app.get('/api/counters', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (user.role === 'CUSTOMER') return apiFail(res, 'Forbidden.', 403);
    const list = securityStore.hasPermission(user, 'settings', 'VIEW')
      ? p3.counters
      : p3.counters.filter((c) => c.assignedUserId === user.userId);
    return apiOk(res, list);
  });

  app.put('/api/counters/:counterCode', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const code = sanitizeText(String(req.params.counterCode || '')).toUpperCase();
    const target = p3.counters.find((c) => c.counterCode === code);
    if (!target) return apiFail(res, 'Counter not found.', 404);
    if (typeof req.body?.name === 'string' && req.body.name.trim()) {
      target.name = sanitizeText(req.body.name);
    }
    if (req.body?.assignedUserId !== undefined) {
      target.assignedUserId = sanitizeText(String(req.body.assignedUserId || ''));
    }
    if (req.body?.status === 'active' || req.body?.status === 'inactive') {
      target.status = req.body.status;
    }
    persistSecurityState?.();
    return apiOk(res, target, `Counter ${target.counterCode} updated.`);
  });

  const round2Cash = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

  const getTodayIstYmd = (): string => {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    } catch {
      return new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
    }
  };

  const normalizeDateYmd = (raw: unknown): string => {
    const s = String(raw ?? '').trim();
    if (!s) return getTodayIstYmd();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
    if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    return getTodayIstYmd();
  };

  const normalizeCashCounter = (raw: unknown): 'COUNTER-1' | 'COUNTER-2' => {
    const norm = normalizeCounterCode(String(raw ?? '').trim() || 'COUNTER-2');
    return norm === 'COUNTER-1' ? 'COUNTER-1' : 'COUNTER-2';
  };

  const normalizeDenominations = (raw: unknown): CashDenominationBreakdown => {
    const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const nonNegInt = (v: unknown) => {
      const n = Math.floor(Number(v) || 0);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    const coins = round2Cash(Math.max(0, Number(obj.coins) || 0));
    return {
      n500: nonNegInt(obj.n500),
      n200: nonNegInt(obj.n200),
      n100: nonNegInt(obj.n100),
      n50: nonNegInt(obj.n50),
      n20: nonNegInt(obj.n20),
      n10: nonNegInt(obj.n10),
      coins,
    };
  };

  const computeDenominationTotal = (b: CashDenominationBreakdown): number =>
    round2Cash(
      b.n500 * 500 +
        b.n200 * 200 +
        b.n100 * 100 +
        b.n50 * 50 +
        b.n20 * 20 +
        b.n10 * 10 +
        b.coins
    );

  const computeCounterCashStatus = (
    counterCode: 'COUNTER-1' | 'COUNTER-2',
    dateYmd: string
  ) => {
    const openingRecord =
      p3.dailyCashClosings.find(
        (r) =>
          normalizeCashCounter(r.counterCode) === counterCode &&
          normalizeDateYmd(r.closingDate) === dateYmd &&
          r.entryType === 'OPENING'
      ) || null;

    const closingRecord =
      p3.dailyCashClosings.find(
        (r) =>
          normalizeCashCounter(r.counterCode) === counterCode &&
          normalizeDateYmd(r.closingDate) === dateYmd &&
          (r.entryType === 'CLOSING' || !r.entryType)
      ) || null;

    const priorApprovedClosings = p3.dailyCashClosings
      .filter(
        (r) =>
          normalizeCashCounter(r.counterCode) === counterCode &&
          (r.entryType === 'CLOSING' || !r.entryType) &&
          normalizeDateYmd(r.closingDate) < dateYmd &&
          (r.approvalStatus === 'Approved' ||
            r.approvalStatus === 'Locked' ||
            r.approvalStatus === 'Saved')
      )
      .sort((a, b) =>
        normalizeDateYmd(b.closingDate).localeCompare(normalizeDateYmd(a.closingDate))
      );

    const priorRec = priorApprovedClosings[0] || null;
    const previousApprovedClosing = priorRec
      ? round2Cash(priorRec.actualCashCount)
      : null;
    const previousApprovedAccountBalance =
      counterCode === 'COUNTER-1' && priorRec
        ? round2Cash(Number(priorRec.accountBalance ?? 0))
        : null;
    const previousApprovedCashInHand = priorRec
      ? round2Cash(
          priorRec.cashInHand !== undefined
            ? Number(priorRec.cashInHand)
            : priorRec.denominationBreakdown
              ? computeDenominationTotal(priorRec.denominationBreakdown)
              : Number(priorRec.actualCashCount ?? 0)
        )
      : null;
    const previousApprovedDenomination = priorRec?.denominationBreakdown ?? null;

    const openingCash = openingRecord
      ? round2Cash(openingRecord.actualCashCount)
      : previousApprovedClosing ?? 0;

    if (counterCode === 'COUNTER-2') {
      const paymentById = new Map((erpStore?.payments ?? []).map((p) => [p.transactionId, p]));
      const cashPaymentsBase = (erpStore?.payments ?? [])
        .filter(
          (p) =>
            !p.isVoided &&
            p.verificationStatus === 'Confirmed' &&
            p.paymentMethod === 'Cash' &&
            normalizeCashCounter(p.counterCode) === 'COUNTER-2' &&
            normalizeDateYmd(p.recordedAt) === dateYmd
        )
        .reduce((s, p) => s + Number(p.amount || 0), 0);

      const corrIncrease = (erpStore?.paymentCorrections ?? [])
        .filter((c) => {
          if (c.status !== 'Approved' || c.correctionType !== 'ADJUSTMENT' || c.adjustmentDirection !== 'INCREASE') {
            return false;
          }
          const linked = paymentById.get(c.linkedTransactionId);
          return (
            linked &&
            linked.paymentMethod === 'Cash' &&
            normalizeCashCounter(linked.counterCode) === 'COUNTER-2' &&
            normalizeDateYmd(c.approvedAt || c.createdAt) === dateYmd
          );
        })
        .reduce((s, c) => s + Number(c.amount || 0), 0);

      const erpReceiptSet = new Set(
        (erpStore?.payments ?? []).map((p) => p.receiptNo).filter(Boolean)
      );
      const directPvcCashPayments = round2Cash(
        (extraDeps?.cscStore?.pvcOrders ?? [])
          .filter((o) => !o.parentApplicationId && o.deliveryStatus !== 'Cancelled')
          .flatMap((o) => o.payments)
          .filter(
            (pay) =>
              !pay.isMirrored &&
              !erpReceiptSet.has(pay.receiptNumber) &&
              pay.paymentMethod === 'Cash' &&
              normalizeDateYmd(pay.paymentDate || pay.createdAt) === dateYmd
          )
          .reduce((s, pay) => s + Number(pay.amount || 0), 0)
      );

      const cashPayments = round2Cash(cashPaymentsBase + corrIncrease + directPvcCashPayments);

      const cashIncome = round2Cash(
        (erpStore?.incomeVouchers ?? [])
          .filter(
            (i) =>
              i.status !== 'Pending' &&
              i.paymentMethod === 'Cash' &&
              normalizeCashCounter(i.counterCode) === 'COUNTER-2' &&
              normalizeDateYmd(i.incomeDate) === dateYmd
          )
          .reduce((s, i) => s + Number(i.amount || 0), 0)
      );

      const approvedShopCashExpenses = (erpStore?.expenses ?? []).filter(
        (e) =>
          e.status === 'Approved' &&
          normalizeCashCounter(e.counterCode) === 'COUNTER-2' &&
          (!e.paymentMode || e.paymentMode === 'Cash') &&
          normalizeDateYmd(e.expenseDate) === dateYmd
      );
      const cashExpenses = round2Cash(
        approvedShopCashExpenses.reduce((s, e) => s + Number(e.amount || 0), 0)
      );
      const salaryExpenses = round2Cash(
        approvedShopCashExpenses
          .filter(
            (e) =>
              String(e.category || '').toLowerCase().includes('salary') ||
              Boolean(e.payrollRunId)
          )
          .reduce((s, e) => s + Number(e.amount || 0), 0)
      );

      const directCashRefunds = (erpStore?.refunds ?? [])
        .filter(
          (r) =>
            r.status === 'Processed' &&
            r.refundMethod === 'Cash' &&
            normalizeDateYmd(r.processedAt || r.createdAt) === dateYmd
        )
        .reduce((s, r) => s + Number(r.refundAmount || 0), 0);

      const corrOutflow = (erpStore?.paymentCorrections ?? [])
        .filter((c) => {
          if (c.status !== 'Approved') return false;
          if (c.correctionType === 'ADJUSTMENT' && c.adjustmentDirection === 'INCREASE') return false;
          const linked = paymentById.get(c.linkedTransactionId);
          if (!linked || normalizeCashCounter(linked.counterCode) !== 'COUNTER-2') return false;
          const outMethod =
            c.correctionType === 'REFUND' && c.refundMethod && c.refundMethod !== 'Original Mode'
              ? c.refundMethod
              : linked.paymentMethod;
          return outMethod === 'Cash' && normalizeDateYmd(c.approvedAt || c.createdAt) === dateYmd;
        })
        .reduce((s, c) => s + Number(c.amount || 0), 0);

      const cashRefunds = round2Cash(directCashRefunds + corrOutflow);

      let cashTransfersNet = 0;
      for (const tr of extraDeps?.financeStore?.cashTransfers ?? []) {
        if (normalizeDateYmd(tr.transferDate) !== dateYmd) continue;
        if (
          tr.toTargetType === 'COUNTER' &&
          normalizeCashCounter(tr.toTargetCode) === 'COUNTER-2'
        ) {
          cashTransfersNet += Number(tr.amount || 0);
        }
        if (normalizeCashCounter(tr.fromCounterCode) === 'COUNTER-2') {
          cashTransfersNet -= Number(tr.amount || 0);
        }
      }
      cashTransfersNet = round2Cash(cashTransfersNet);

      const cashIn = round2Cash(
        cashPayments + cashIncome + Math.max(0, cashTransfersNet)
      );
      const cashOut = round2Cash(
        cashExpenses + cashRefunds + Math.max(0, -cashTransfersNet)
      );
      const expectedClosing = round2Cash(
        openingCash + cashPayments + cashIncome - cashExpenses - cashRefunds + cashTransfersNet
      );

      return {
        counterCode,
        date: dateYmd,
        previousApprovedClosing,
        previousApprovedAccountBalance: null,
        previousApprovedCashInHand,
        previousApprovedDenomination,
        openingRecord,
        closingRecord,
        openingSaved: Boolean(openingRecord),
        closingSaved: Boolean(closingRecord),
        openingCash,
        expectedClosing,
        breakdown: {
          cashPayments,
          cashIncome,
          cashExpenses,
          salaryExpenses,
          cashRefunds,
          cashTransfersNet,
          cashIn,
          cashOut,
        },
      };
    }

    // COUNTER-1 (Kiosk Banking / PNB CSP): Account Balance + Cash in Hand comparison model
    const openingAccountBalance = openingRecord
      ? round2Cash(Number(openingRecord.accountBalance ?? 0))
      : previousApprovedAccountBalance ?? 0;
    const openingCashInHand = openingRecord
      ? round2Cash(
          openingRecord.cashInHand !== undefined
            ? Number(openingRecord.cashInHand)
            : openingRecord.denominationBreakdown
              ? computeDenominationTotal(openingRecord.denominationBreakdown)
              : Number(openingRecord.actualCashCount ?? 0)
        )
      : previousApprovedCashInHand ?? 0;
    const kioskCommission = round2Cash(
      (extraDeps?.financeStore?.pnbCspLedger ?? [])
        .filter((entry) => normalizeDateYmd(entry.txnDate) === dateYmd)
        .reduce((s, entry) => s + Number(entry.commissionIncome || 0), 0)
    );
    const expectedClosing = openingRecord
      ? round2Cash(openingRecord.actualCashCount)
      : previousApprovedClosing ?? 0;

    return {
      counterCode,
      date: dateYmd,
      previousApprovedClosing,
      previousApprovedAccountBalance,
      previousApprovedCashInHand,
      previousApprovedDenomination,
      openingRecord,
      closingRecord,
      openingSaved: Boolean(openingRecord),
      closingSaved: Boolean(closingRecord),
      openingCash,
      openingAccountBalance,
      openingCashInHand,
      kioskCommissionRef: kioskCommission,
      expectedClosing,
      breakdown: {
        kioskCommission,
        cashIn: 0,
        cashOut: 0,
      },
    };
  };

  app.get('/api/daily-cash', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (!securityStore.hasPermission(user, 'daily_cash', 'VIEW')) {
      return apiFail(res, 'Forbidden: Missing daily_cash.VIEW permission.', 403);
    }
    const canViewAll =
      securityStore.hasPermission(user, 'daily_cash', 'APPROVE') ||
      securityStore.hasPermission(user, 'daily_cash', 'EXPORT') ||
      securityStore.hasPermission(user, 'approvals', 'VIEW');
    if (canViewAll) return apiOk(res, p3.dailyCashClosings);
    const assignedCounters = p3.counters
      .filter((c) => c.assignedUserId === user.userId)
      .map((c) => c.counterCode);
    const filtered = p3.dailyCashClosings.filter(
      (c) => assignedCounters.includes(c.counterCode) || c.submittedBy === user.userId
    );
    return apiOk(res, filtered);
  });

  app.get('/api/daily-cash/status', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (!securityStore.hasPermission(user, 'daily_cash', 'VIEW')) {
      return apiFail(res, 'Forbidden: Missing daily_cash.VIEW permission.', 403);
    }
    const dateYmd = normalizeDateYmd(req.query.date);
    const shop = computeCounterCashStatus('COUNTER-2', dateYmd);
    const kiosk = computeCounterCashStatus('COUNTER-1', dateYmd);

    const shopOpening = shop.openingRecord ? round2Cash(shop.openingRecord.actualCashCount) : 0;
    const shopClosing = shop.closingRecord ? round2Cash(shop.closingRecord.actualCashCount) : 0;
    const kioskOpening = kiosk.openingRecord ? round2Cash(kiosk.openingRecord.actualCashCount) : 0;
    const kioskClosing = kiosk.closingRecord ? round2Cash(kiosk.closingRecord.actualCashCount) : 0;
    const kioskOpeningAccountBalance = kiosk.openingRecord
      ? round2Cash(Number(kiosk.openingRecord.accountBalance ?? 0))
      : 0;
    const kioskOpeningCashInHand = kiosk.openingRecord
      ? round2Cash(
          kiosk.openingRecord.cashInHand !== undefined
            ? Number(kiosk.openingRecord.cashInHand)
            : Number(kiosk.openingRecord.actualCashCount ?? 0)
        )
      : 0;
    const kioskClosingAccountBalance = kiosk.closingRecord
      ? round2Cash(Number(kiosk.closingRecord.accountBalance ?? 0))
      : 0;
    const kioskClosingCashInHand = kiosk.closingRecord
      ? round2Cash(
          kiosk.closingRecord.cashInHand !== undefined
            ? Number(kiosk.closingRecord.cashInHand)
            : Number(kiosk.closingRecord.actualCashCount ?? 0)
        )
      : 0;
    const grandOpeningTotal = round2Cash(shopOpening + kioskOpening);
    const grandClosingTotal = round2Cash(shopClosing + kioskClosing);
    const grandTotal = round2Cash(
      (shop.closingRecord ? shopClosing : shopOpening) +
        (kiosk.closingRecord ? kioskClosing : kioskOpening)
    );

    return apiOk(res, {
      date: dateYmd,
      counters: {
        'COUNTER-2': shop,
        'COUNTER-1': kiosk,
      },
      grandSummary: {
        shopOpening,
        shopClosing,
        kioskOpening,
        kioskClosing,
        kioskOpeningAccountBalance,
        kioskOpeningCashInHand,
        kioskClosingAccountBalance,
        kioskClosingCashInHand,
        grandOpeningTotal,
        grandClosingTotal,
        grandTotal,
      },
    });
  });

  app.post('/api/daily-cash', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'daily_cash', 'ADD')) {
      return apiFail(res, 'Forbidden: Missing daily_cash.ADD permission.', 403);
    }
    const {
      entryType,
      counterCode,
      closingDate,
      accountBalance,
      cashInHand,
      denominationBreakdown,
      openingCash,
      cashReceived,
      cashExpenses,
      actualCashCount,
      differenceReason,
    } = req.body ?? {};

    const isStructuredEntry = entryType === 'OPENING' || entryType === 'CLOSING';
    const normCounter = isStructuredEntry
      ? normalizeCashCounter(counterCode)
      : sanitizeText(String(counterCode || 'COUNTER-2'));
    const normDate = isStructuredEntry
      ? normalizeDateYmd(closingDate)
      : sanitizeText(String(closingDate || getTodayIstYmd()));

    const normalizedDenom =
      denominationBreakdown && typeof denominationBreakdown === 'object'
        ? normalizeDenominations(denominationBreakdown)
        : undefined;

    if (isStructuredEntry) {
      const targetCounter = normCounter as 'COUNTER-1' | 'COUNTER-2';
      const existingDup = p3.dailyCashClosings.find(
        (r) =>
          normalizeCashCounter(r.counterCode) === targetCounter &&
          normalizeDateYmd(r.closingDate) === normDate &&
          (entryType === 'OPENING' ? r.entryType === 'OPENING' : r.entryType === 'CLOSING' || !r.entryType)
      );
      if (existingDup) {
        return apiFail(
          res,
          `${entryType === 'OPENING' ? 'Opening' : 'Closing'} cash is already recorded for ${targetCounter} on ${normDate}. Duplicate entries are blocked; Admin/Manager can edit with a mandatory reason.`,
          409
        );
      }

      const statusInfo = computeCounterCashStatus(targetCounter, normDate);
      if (entryType === 'CLOSING' && !statusInfo.openingSaved) {
        return apiFail(
          res,
          `Opening cash must be saved for ${targetCounter} on ${normDate} before saving Closing cash.`,
          422
        );
      }

      let parsedAccountBalance: number | undefined;
      let parsedCashInHand: number | undefined;
      let actual: number;

      if (targetCounter === 'COUNTER-1') {
        parsedAccountBalance =
          accountBalance !== undefined && accountBalance !== null && accountBalance !== ''
            ? round2Cash(Number(accountBalance))
            : 0;
        if (Number.isNaN(parsedAccountBalance) || parsedAccountBalance < 0) {
          return apiFail(res, 'Kiosk Account Balance must be a valid non-negative number.', 422);
        }
        parsedCashInHand = normalizedDenom
          ? computeDenominationTotal(normalizedDenom)
          : cashInHand !== undefined && cashInHand !== null && cashInHand !== ''
            ? round2Cash(Number(cashInHand))
            : accountBalance === undefined && actualCashCount !== undefined
              ? round2Cash(Number(actualCashCount))
              : 0;
        if (Number.isNaN(parsedCashInHand) || parsedCashInHand < 0) {
          return apiFail(res, 'Cash in Hand must be a valid non-negative number.', 422);
        }
        actual = round2Cash(parsedAccountBalance + parsedCashInHand);
      } else {
        actual = normalizedDenom
          ? computeDenominationTotal(normalizedDenom)
          : round2Cash(Number(actualCashCount));
        if (Number.isNaN(actual) || actual < 0) {
          return apiFail(res, 'Counted cash amount must be a valid non-negative number.', 422);
        }
      }

      const expected =
        entryType === 'OPENING'
          ? statusInfo.previousApprovedClosing !== null
            ? round2Cash(statusInfo.previousApprovedClosing)
            : actual
          : statusInfo.expectedClosing;
      const diff = round2Cash(actual - expected);

      const cleanReason = sanitizeText(String(differenceReason || ''));
      if (
        ((entryType === 'OPENING' && statusInfo.previousApprovedClosing !== null && diff !== 0) ||
          (entryType === 'CLOSING' && diff !== 0)) &&
        !cleanReason
      ) {
        return apiFail(
          res,
          'Reason is mandatory whenever Counted Cash differs from Expected Cash.',
          422,
          { differenceReason: ['Provide an explanation for the cash difference.'] }
        );
      }

      const openVal = entryType === 'OPENING' ? actual : statusInfo.openingCash;
      const inVal = entryType === 'OPENING' ? 0 : statusInfo.breakdown.cashIn;
      const outVal = entryType === 'OPENING' ? 0 : statusInfo.breakdown.cashOut;
      const approvalStatus: 'Approved' | 'Pending Admin Approval' | 'Locked' =
        entryType === 'OPENING'
          ? 'Locked'
          : diff !== 0
            ? 'Pending Admin Approval'
            : 'Approved';
      const isLocked = entryType === 'OPENING' || diff === 0;

      const prevClosingsSnap = structuredClone(p3.dailyCashClosings);
      try {
        const { duplicate, result } = await executeIdempotentMutation({
          req,
          res,
          scope: `phase03:daily-cash:create:${entryType}`,
          actorUserId: actor.userId,
          run: async () => {
            const now = new Date().toISOString();
            const record = {
              id: p3.dailyCashClosings.length + 1,
              closingCode: p3.nextClosingCode(),
              branchId: 1,
              counterCode: targetCounter,
              closingDate: normDate,
              entryType: entryType as 'OPENING' | 'CLOSING',
              ...(targetCounter === 'COUNTER-1'
                ? {
                    accountBalance: parsedAccountBalance ?? 0,
                    cashInHand: parsedCashInHand ?? 0,
                  }
                : {}),
              ...(normalizedDenom ? { denominationBreakdown: normalizedDenom } : {}),
              openingCash: openVal,
              cashReceived: inVal,
              cashExpenses: outVal,
              expectedCash: expected,
              actualCashCount: actual,
              cashDifference: diff,
              differenceReason:
                cleanReason ||
                (diff === 0
                  ? targetCounter === 'COUNTER-1' && entryType === 'CLOSING'
                    ? 'Matched'
                    : 'Balanced'
                  : 'No prior closing'),
              submittedBy: actor.userId,
              approvedBy: approvalStatus === 'Pending Admin Approval' ? null : actor.userId,
              approvalStatus,
              isLocked,
              createdAt: now,
              correctionAudit: [
                {
                  action:
                    entryType === 'OPENING'
                      ? diff === 0
                        ? 'OPENING_LOCKED'
                        : 'OPENING_LOCKED_WITH_DIFFERENCE'
                      : diff === 0
                        ? 'CLOSING_APPROVED_BALANCED'
                        : 'CLOSING_PENDING_VARIANCE',
                  actor: actor.userId,
                  note:
                    diff === 0
                      ? `${entryType} Counted ₹${actual} (Expected ₹${expected})`
                      : `${entryType} Difference ₹${diff}: ${cleanReason}`,
                  at: now,
                },
              ],
            };

            const structuredType: 'OPENING' | 'CLOSING' =
              entryType === 'OPENING' ? 'OPENING' : 'CLOSING';
            const cashAuditAction:
              | 'CASHBOOK_OPENING_SAVED'
              | 'CASHBOOK_CLOSING_SAVED' =
              structuredType === 'OPENING'
                ? 'CASHBOOK_OPENING_SAVED'
                : 'CASHBOOK_CLOSING_SAVED';
            p3.dailyCashClosings.unshift(record);
            erpStore?.addActivity({
              actorUserId: actor.userId,
              actorRole: actor.role,
              action: cashAuditAction,
              newValue: `${targetCounter} ${normDate} ₹${actual} (${approvalStatus})`,
              reason: cleanReason || 'Balanced',
              ipAddress: req.socket?.remoteAddress || '127.0.0.1',
            });
            securityStore.addSecurityLog({
              actorUserId: actor.userId,
              eventType: cashAuditAction,
              result: 'SUCCESS',
              ipAddress: req.socket?.remoteAddress || '127.0.0.1',
              deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
              summary: `${entryType} Cash ${record.closingCode} (${targetCounter} · ${normDate}) = ₹${actual}, Diff ₹${diff}, Status=${approvalStatus}`,
            });
            await commitRecordRevision({
              req,
              collection: 'dailyCashClosings',
              docId: record.closingCode,
              record: record as unknown as Record<string, unknown>,
              actorUserId: actor.userId,
              requireExpectedIfExisting: false,
            });
            return record;
          },
        });
        if (duplicate) {
          return apiOk(res, result, `Cash record ${result.closingCode} already recorded (idempotent replay).`, 200);
        }
        return apiOk(
          res,
          result,
          entryType === 'OPENING'
            ? 'Opening cash counted and locked.'
            : diff !== 0
              ? 'Closing cash recorded; variance requires Admin approval.'
              : 'Closing cash balanced and approved.',
          201
        );
      } catch (err) {
        if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
          p3.dailyCashClosings = prevClosingsSnap;
        }
        if (err instanceof FirestorePersistenceError) {
          return apiFail(res, err.message, err.statusCode);
        }
        return apiFail(res, err instanceof Error ? err.message : 'Failed to save daily cash count.', 503);
      }
    }

    // Legacy closing payload support (preserves backward compatibility)
    const open = round2Cash(Number(openingCash));
    const received = round2Cash(Number(cashReceived));
    const expenses = round2Cash(Number(cashExpenses));
    const actual = normalizedDenom
      ? computeDenominationTotal(normalizedDenom)
      : round2Cash(Number(actualCashCount));

    if ([open, received, expenses, actual].some((n) => Number.isNaN(n) || n < 0)) {
      return apiFail(res, 'All cash fields must be valid non-negative numbers.', 422);
    }

    const expected = round2Cash(open + received - expenses);
    const diff = round2Cash(actual - expected);

    if (diff !== 0 && !String(differenceReason || '').trim()) {
      return apiFail(
        res,
        'Reason is mandatory whenever Actual Cash differs from Expected Cash.',
        422,
        { differenceReason: ['Provide an explanation for the cash difference.'] }
      );
    }

    const requiresAdminApproval =
      diff !== 0 && !securityStore.hasPermission(actor, 'daily_cash', 'APPROVE');
    const prevClosingsSnap = structuredClone(p3.dailyCashClosings);
    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: 'phase03:daily-cash:create',
        actorUserId: actor.userId,
        run: async () => {
          const now = new Date().toISOString();
          const record = {
            id: p3.dailyCashClosings.length + 1,
            closingCode: p3.nextClosingCode(),
            branchId: 1,
            counterCode: normCounter,
            closingDate: normDate,
            entryType: 'CLOSING' as const,
            ...(normalizedDenom ? { denominationBreakdown: normalizedDenom } : {}),
            openingCash: open,
            cashReceived: received,
            cashExpenses: expenses,
            expectedCash: expected,
            actualCashCount: actual,
            cashDifference: diff,
            differenceReason: sanitizeText(String(differenceReason || 'Balanced')),
            submittedBy: actor.userId,
            approvedBy: requiresAdminApproval ? null : actor.userId,
            approvalStatus: (requiresAdminApproval ? 'Pending Admin Approval' : 'Approved') as
              | 'Approved'
              | 'Pending Admin Approval',
            isLocked: !requiresAdminApproval,
            createdAt: now,
            correctionAudit: [
              {
                action: diff === 0 ? 'SUBMITTED_BALANCED' : 'SUBMITTED_WITH_DIFFERENCE',
                actor: actor.userId,
                note:
                  diff === 0
                    ? `Expected ₹${expected}, Counted ₹${actual}`
                    : `Difference ₹${diff}: ${sanitizeText(String(differenceReason))}`,
                at: now,
              },
            ],
          };

          p3.dailyCashClosings.unshift(record);
          await commitRecordRevision({
            req,
            collection: 'dailyCashClosings',
            docId: record.closingCode,
            record: record as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
            requireExpectedIfExisting: false,
          });
          return record;
        },
      });
      if (duplicate) {
        return apiOk(res, result, `Daily cash closing ${result.closingCode} already recorded (idempotent replay).`, 200);
      }
      return apiOk(
        res,
        result,
        requiresAdminApproval
          ? 'Daily cash closing recorded; cash difference requires approval.'
          : 'Daily cash closing recorded and approved.',
        201
      );
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        p3.dailyCashClosings = prevClosingsSnap;
      }
      if (err instanceof FirestorePersistenceError) {
        return apiFail(res, err.message, err.statusCode);
      }
      return apiFail(res, err instanceof Error ? err.message : 'Failed to record daily cash closing.', 503);
    }
  });

  app.put('/api/daily-cash/:code', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const canEditLocked =
      actor.role === 'ADMIN' ||
      actor.role === 'MANAGER' ||
      securityStore.hasPermission(actor, 'daily_cash', 'APPROVE');
    if (!canEditLocked) {
      logUnauthorized(actor, req);
      return apiFail(
        res,
        'Forbidden: Only Admin or Manager can edit locked Daily Cash Counting records.',
        403
      );
    }

    const record = p3.dailyCashClosings.find((c) => c.closingCode === req.params.code);
    if (!record) return apiFail(res, 'Cash counting record not found.', 404);

    const {
      accountBalance,
      cashInHand,
      denominationBreakdown,
      actualCashCount,
      editReason,
      differenceReason,
    } = req.body ?? {};
    const cleanEditReason = sanitizeText(String(editReason || ''));
    if (cleanEditReason.length < 3) {
      return apiFail(
        res,
        'Edit reason (minimum 3 characters) is mandatory to modify a locked cash record.',
        422,
        { editReason: ['Provide an audit reason for modifying this locked cash record.'] }
      );
    }

    const targetCounter = normalizeCashCounter(record.counterCode);
    const normDate = normalizeDateYmd(record.closingDate);
    const normalizedDenom =
      denominationBreakdown && typeof denominationBreakdown === 'object'
        ? normalizeDenominations(denominationBreakdown)
        : undefined;

    let nextAccountBal: number | undefined;
    let nextCashInHand: number | undefined;
    let nextActual: number;

    if (targetCounter === 'COUNTER-1') {
      nextAccountBal =
        accountBalance !== undefined && accountBalance !== null && accountBalance !== ''
          ? round2Cash(Number(accountBalance))
          : round2Cash(Number(record.accountBalance ?? 0));
      if (Number.isNaN(nextAccountBal) || nextAccountBal < 0) {
        return apiFail(res, 'Kiosk Account Balance must be a valid non-negative number.', 422);
      }
      nextCashInHand = normalizedDenom
        ? computeDenominationTotal(normalizedDenom)
        : cashInHand !== undefined && cashInHand !== null && cashInHand !== ''
          ? round2Cash(Number(cashInHand))
          : accountBalance === undefined && actualCashCount !== undefined
            ? round2Cash(Math.max(0, Number(actualCashCount) - nextAccountBal))
            : round2Cash(
                Number(
                  record.cashInHand ??
                    (record.denominationBreakdown
                      ? computeDenominationTotal(record.denominationBreakdown)
                      : record.actualCashCount)
                )
              );
      if (Number.isNaN(nextCashInHand) || nextCashInHand < 0) {
        return apiFail(res, 'Cash in Hand must be a valid non-negative number.', 422);
      }
      nextActual = round2Cash(nextAccountBal + nextCashInHand);
    } else {
      nextActual = normalizedDenom
        ? computeDenominationTotal(normalizedDenom)
        : round2Cash(Number(actualCashCount ?? record.actualCashCount));
      if (Number.isNaN(nextActual) || nextActual < 0) {
        return apiFail(res, 'Counted cash amount must be a valid non-negative number.', 422);
      }
    }

    const statusInfo = computeCounterCashStatus(targetCounter, normDate);

    const prevSnap = structuredClone(p3.dailyCashClosings);
    try {
      const now = new Date().toISOString();
      const prevActual = record.actualCashCount;
      if (normalizedDenom) record.denominationBreakdown = normalizedDenom;
      if (targetCounter === 'COUNTER-1') {
        record.accountBalance = nextAccountBal ?? 0;
        record.cashInHand = nextCashInHand ?? 0;
      }
      record.actualCashCount = nextActual;

      if (record.entryType === 'OPENING') {
        record.openingCash = nextActual;
        record.expectedCash =
          statusInfo.previousApprovedClosing !== null
            ? round2Cash(statusInfo.previousApprovedClosing)
            : nextActual;
        record.cashDifference = round2Cash(nextActual - record.expectedCash);
        record.approvalStatus = 'Locked';
        record.isLocked = true;
      } else {
        const refreshedStatus = computeCounterCashStatus(targetCounter, normDate);
        record.openingCash = refreshedStatus.openingCash;
        record.cashReceived = refreshedStatus.breakdown.cashIn;
        record.cashExpenses = refreshedStatus.breakdown.cashOut;
        record.expectedCash = refreshedStatus.expectedClosing;
        record.cashDifference = round2Cash(nextActual - record.expectedCash);
        record.approvalStatus =
          record.cashDifference !== 0 ? 'Pending Admin Approval' : 'Approved';
        record.isLocked = record.cashDifference === 0;
        record.approvedBy = record.cashDifference !== 0 ? null : actor.userId;
      }

      if (typeof differenceReason === 'string' && differenceReason.trim()) {
        record.differenceReason = sanitizeText(differenceReason);
      } else if (record.cashDifference === 0) {
        record.differenceReason =
          targetCounter === 'COUNTER-1' && record.entryType !== 'OPENING' ? 'Matched' : 'Balanced';
      } else {
        record.differenceReason = cleanEditReason;
      }

      record.editedBy = actor.userId;
      record.editedAt = now;
      record.editReason = cleanEditReason;
      record.correctionAudit.push({
        action: `ADMIN_EDITED_${record.entryType || 'CLOSING'}`,
        actor: actor.userId,
        note: `₹${prevActual} -> ₹${nextActual} | Reason: ${cleanEditReason}`,
        at: now,
      });

      // Keep same-day Closing aligned if Admin edited Opening
      let linkedClosingToCommit: typeof record | null = null;
      if (record.entryType === 'OPENING') {
        const siblingClosing = p3.dailyCashClosings.find(
          (c) =>
            c.closingCode !== record.closingCode &&
            normalizeCashCounter(c.counterCode) === targetCounter &&
            normalizeDateYmd(c.closingDate) === normDate &&
            (c.entryType === 'CLOSING' || !c.entryType)
        );
        if (siblingClosing) {
          const updatedStatus = computeCounterCashStatus(targetCounter, normDate);
          siblingClosing.openingCash = updatedStatus.openingCash;
          siblingClosing.expectedCash = updatedStatus.expectedClosing;
          siblingClosing.cashDifference = round2Cash(
            siblingClosing.actualCashCount - siblingClosing.expectedCash
          );
          siblingClosing.approvalStatus =
            siblingClosing.cashDifference !== 0 ? 'Pending Admin Approval' : 'Approved';
          siblingClosing.isLocked = siblingClosing.cashDifference === 0;
          siblingClosing.approvedBy =
            siblingClosing.cashDifference !== 0 ? null : actor.userId;
          siblingClosing.correctionAudit.push({
            action: 'RECOMPUTED_FROM_OPENING_EDIT',
            actor: actor.userId,
            note: `Opening updated to ₹${nextActual}; Expected Closing recalculated to ₹${siblingClosing.expectedCash}`,
            at: now,
          });
          linkedClosingToCommit = siblingClosing;
        }
      }

      erpStore?.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: `CASHBOOK_${record.entryType || 'CLOSING'}_EDITED`,
        previousValue: `₹${prevActual}`,
        newValue: `₹${nextActual}`,
        reason: cleanEditReason,
        ipAddress: req.socket?.remoteAddress || '127.0.0.1',
      });
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: `CASHBOOK_${record.entryType || 'CLOSING'}_EDITED`,
        result: 'SUCCESS',
        ipAddress: req.socket?.remoteAddress || '127.0.0.1',
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Edited ${record.closingCode} (${targetCounter} · ${normDate}) ₹${prevActual} -> ₹${nextActual}: ${cleanEditReason}`,
      });

      await commitRecordRevision({
        req,
        collection: 'dailyCashClosings',
        docId: record.closingCode,
        record: record as unknown as Record<string, unknown>,
        actorUserId: actor.userId,
      });
      if (linkedClosingToCommit) {
        await commitRecordRevision({
          req,
          collection: 'dailyCashClosings',
          docId: linkedClosingToCommit.closingCode,
          record: linkedClosingToCommit as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
        });
      }
      return apiOk(res, record, `Cash record ${record.closingCode} updated and audited.`);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        p3.dailyCashClosings = prevSnap;
      }
      if (err instanceof FirestorePersistenceError) {
        return apiFail(res, err.message, err.statusCode);
      }
      return apiFail(res, err instanceof Error ? err.message : 'Failed to edit daily cash record.', 503);
    }
  });

  app.post(
    '/api/daily-cash/:code/approve',
    requireAuth,
    requireDailyCashApprove,
    async (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const record = p3.dailyCashClosings.find((c) => c.closingCode === req.params.code);
      if (!record) return apiFail(res, 'Closing record not found.', 404);
      const prevSnap = structuredClone(record);
      try {
        record.approvalStatus = 'Approved';
        record.isLocked = true;
        record.approvedBy = actor.userId;
        record.correctionAudit.push({
          action: 'ADMIN_APPROVED_VARIANCE',
          actor: actor.userId,
          note: sanitizeText(String(req.body?.note || 'Variance approved by Admin')),
          at: new Date().toISOString(),
        });
        securityStore.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'CASHBOOK_VARIANCE_APPROVED',
          result: 'SUCCESS',
          ipAddress: req.socket?.remoteAddress || '127.0.0.1',
          deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
          summary: `Approved cash closing ${record.closingCode} (${record.counterCode} · ${record.closingDate})`,
        });
        await commitRecordRevision({
          req,
          collection: 'dailyCashClosings',
          docId: record.closingCode,
          record: record as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
        });
        return apiOk(res, record, `Closing ${record.closingCode} approved.`);
      } catch (err) {
        if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
          Object.assign(record, prevSnap);
        }
        if (err instanceof FirestorePersistenceError) {
          return apiFail(res, err.message, err.statusCode);
        }
        return apiFail(res, err instanceof Error ? err.message : 'Failed to approve daily cash closing.', 503);
      }
    }
  );

  // ==========================================================================
  // 9. API INTEGRATIONS, DOCUMENT UPLOADS, PRIVACY, DASHBOARD, APPEARANCE, MAINTENANCE
  // ==========================================================================
  app.get('/api/integrations', requireAuth, requireMasterAdmin, async (_req, res) => {
    await hydratePhase03IntegrationsFromFirebase(p3);
    p3.syncSmsIntegrationMetadataFromRuntime();
    return apiOk(res, p3.apiIntegrations);
  });

  app.put('/api/integrations/:channel', requireAuth, requireMasterAdmin, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const item = p3.apiIntegrations.find((i) => i.channel === req.params.channel);
    if (!item) return apiFail(res, 'Integration channel not found.', 404);

    const {
      providerName,
      endpointOrHost,
      senderOrFrom,
      apiSecret,
      smsRoute,
      dltTemplateId,
      dltTemplates,
    } = req.body ?? {};
    if (providerName) item.providerName = sanitizeText(String(providerName));
    if (typeof endpointOrHost === 'string') {
      const cleanedEndpoint = sanitizeText(endpointOrHost);
      item.endpointOrHost =
        item.channel === 'SMS' && !cleanedEndpoint
          ? 'https://www.fast2sms.com/dev/bulkV2'
          : cleanedEndpoint;
    }
    if (typeof senderOrFrom === 'string') item.senderOrFrom = sanitizeText(senderOrFrom);
    if (item.channel === 'SMS') {
      if (typeof smsRoute === 'string') {
        const cleanRoute = smsRoute.trim().toLowerCase();
        if (
          cleanRoute === 'dlt' ||
          cleanRoute === 'dlt_manual' ||
          cleanRoute === 'otp' ||
          cleanRoute === 'q'
        ) {
          item.smsRoute = cleanRoute;
        }
      }
      if (dltTemplates && typeof dltTemplates === 'object') {
        const cleanedMap: Partial<Record<Fast2SmsTemplatePurpose, string>> = {};
        for (const { key } of FAST2SMS_TEMPLATE_PURPOSES) {
          const rawVal = (dltTemplates as Record<string, unknown>)[key];
          if (typeof rawVal === 'string' && rawVal.trim()) {
            cleanedMap[key] = cleanFast2SmsTemplateId(sanitizeText(rawVal));
          }
        }
        item.dltTemplates = p3.buildMergedDltTemplates(cleanedMap);
      } else {
        item.dltTemplates = p3.buildMergedDltTemplates(item.dltTemplates);
      }
      if (typeof dltTemplateId === 'string') {
        item.dltTemplateId = cleanFast2SmsTemplateId(sanitizeText(dltTemplateId));
      }
      if (!item.dltTemplateId) {
        item.dltTemplateId =
          item.dltTemplates?.LOGIN_OTP || resolveFast2SmsEnvDefaultTemplateId();
      }
      if (!item.endpointOrHost) {
        item.endpointOrHost = 'https://www.fast2sms.com/dev/bulkV2';
      }
    }
    if (typeof apiSecret === 'string') {
      const cleanedSecret =
        item.channel === 'SMS' ? cleanFast2SmsApiKey(apiSecret) : apiSecret.trim();
      if (cleanedSecret) {
        p3.saveIntegrationCredential(item.channel, cleanedSecret);
        item.hasSecret = true;
      }
    }
    if (item.channel === 'SMS') {
      item.hasSecret = Boolean(
        p3.getIntegrationCredential('SMS') ||
          cleanFast2SmsApiKey(process.env.FAST2SMS_API_KEY || process.env.SMS_API_KEY)
      );
    }
    item.isConfigured = Boolean(item.endpointOrHost && item.hasSecret);
    markPhase03IntegrationsFresh(p3);
    persistSecurityState?.();

    // Never log or echo apiSecret!
    securityStore.addAuditLog({
      actorUserId: actor.userId,
      action: 'UPDATE_API_INTEGRATION',
      targetType: 'api_integration',
      targetId: item.channel,
      details: `Updated ${item.channel} integration configuration (credentials encrypted; secret omitted).`,
      ipAddress: req.socket?.remoteAddress || '127.0.0.1',
    });

    return apiOk(res, item, `${item.channel} integration configuration updated.`);
  });

  app.post('/api/integrations/:channel/test', requireAuth, requireMasterAdmin, async (req, res) => {
    const item = p3.apiIntegrations.find((i) => i.channel === req.params.channel);
    if (!item) return apiFail(res, 'Channel not found.', 404);
    item.lastTestedAt = new Date().toISOString();

    if (item.channel === 'SMS') {
      const savedCfg = p3.getSmsGatewayConfig();
      const body = (req.body ?? {}) as {
        endpointOrHost?: string;
        senderOrFrom?: string;
        smsRoute?: string;
        dltTemplateId?: string;
        dltTemplates?: Partial<Record<Fast2SmsTemplatePurpose, string>>;
        apiSecret?: string;
        testMobile?: string;
      };
      const effectiveApiKey = cleanFast2SmsApiKey(
        typeof body.apiSecret === 'string' && body.apiSecret.trim()
          ? body.apiSecret
          : savedCfg.apiKey
      );
      const effectiveEndpoint = (
        typeof body.endpointOrHost === 'string' && body.endpointOrHost.trim()
          ? sanitizeText(body.endpointOrHost)
          : savedCfg.endpoint || 'https://www.fast2sms.com/dev/bulkV2'
      ).trim();
      const effectiveSenderId = (
        typeof body.senderOrFrom === 'string' && body.senderOrFrom.trim()
          ? sanitizeText(body.senderOrFrom)
          : savedCfg.senderId || 'MUNCMP'
      ).trim();
      const rawRoute =
        typeof body.smsRoute === 'string' && body.smsRoute.trim()
          ? body.smsRoute.trim().toLowerCase()
          : savedCfg.route;
      const effectiveRoute = ['dlt', 'dlt_manual', 'otp', 'q'].includes(rawRoute)
        ? rawRoute
        : 'dlt';
      const sanitizedTemplatesInput: Partial<Record<Fast2SmsTemplatePurpose, string>> = {};
      if (body.dltTemplates && typeof body.dltTemplates === 'object') {
        for (const { key } of FAST2SMS_TEMPLATE_PURPOSES) {
          const rawVal = (body.dltTemplates as Record<string, unknown>)[key];
          if (typeof rawVal === 'string' && rawVal.trim()) {
            sanitizedTemplatesInput[key] = cleanFast2SmsTemplateId(sanitizeText(rawVal));
          }
        }
      }
      const effectiveDltTemplates =
        Object.keys(sanitizedTemplatesInput).length > 0
          ? p3.buildMergedDltTemplates({
              ...(savedCfg.dltTemplates || {}),
              ...sanitizedTemplatesInput,
            })
          : savedCfg.dltTemplates;
      const effectiveTemplateId = (
        typeof body.dltTemplateId === 'string' && body.dltTemplateId.trim()
          ? cleanFast2SmsTemplateId(sanitizeText(body.dltTemplateId))
          : savedCfg.dltTemplateId ||
            effectiveDltTemplates?.LOGIN_OTP ||
            resolveFast2SmsEnvDefaultTemplateId()
      ).trim();

      if (!effectiveApiKey) {
        item.lastTestStatus = 'Failed';
        persistSecurityState?.();
        return apiFail(
          res,
          'Fast2SMS API key is not configured. Enter your Fast2SMS API key before testing.',
          400
        );
      }

      if (effectiveEndpoint.includes('fast2sms.com')) {
        const walletCheck = await verifyFast2SmsApiKey(effectiveApiKey);
        if (!walletCheck.ok) {
          item.lastTestStatus = 'Failed';
          persistSecurityState?.();
          return apiFail(res, walletCheck.detail, 400);
        }

        if ((effectiveRoute === 'dlt' || effectiveRoute === 'dlt_manual') && !effectiveTemplateId) {
          item.lastTestStatus = 'Failed';
          persistSecurityState?.();
          return apiFail(
            res,
            `${walletCheck.detail} However, DLT route (${effectiveSenderId}) requires your Fast2SMS DLT Template Message ID — or switch Fast2SMS Route to Quick SMS (q).`,
            400
          );
        }

        if (effectiveRoute === 'dlt' && (!effectiveSenderId || effectiveSenderId.length < 3)) {
          item.lastTestStatus = 'Failed';
          persistSecurityState?.();
          return apiFail(
            res,
            'Fast2SMS DLT route requires an approved Sender ID (e.g. MUNCMP).',
            400
          );
        }

        if (walletCheck.walletBalance !== null && walletCheck.walletBalance <= 0) {
          item.lastTestStatus = 'Failed';
          persistSecurityState?.();
          return apiFail(
            res,
            'Fast2SMS API Key verified, but your wallet balance is ₹0. Recharge your Fast2SMS wallet to send SMS.',
            400
          );
        }

        const persistValidatedSmsSettings = () => {
          item.endpointOrHost = effectiveEndpoint || 'https://www.fast2sms.com/dev/bulkV2';
          item.senderOrFrom = effectiveSenderId || 'MUNCMP';
          item.smsRoute = effectiveRoute as 'dlt' | 'dlt_manual' | 'otp' | 'q';
          item.dltTemplateId = effectiveTemplateId;
          item.dltTemplates = effectiveDltTemplates;
          if (typeof body.apiSecret === 'string' && cleanFast2SmsApiKey(body.apiSecret)) {
            p3.saveIntegrationCredential('SMS', effectiveApiKey);
            item.hasSecret = true;
          } else {
            item.hasSecret = Boolean(
              p3.getIntegrationCredential('SMS') ||
                cleanFast2SmsApiKey(
                  process.env.FAST2SMS_API_KEY ||
                    process.env.SMS_API_KEY
                )
            );
          }
          item.isConfigured = Boolean(item.endpointOrHost && item.hasSecret);
          item.lastTestStatus = 'Connected';
          markPhase03IntegrationsFresh(p3);
          persistSecurityState?.();
        };

        const rawTestMobile = typeof body.testMobile === 'string' ? body.testMobile.trim() : '';
        if (rawTestMobile) {
          const smsRes = await sendFast2SmsOtp({
            mobile: rawTestMobile,
            otp: generateNumericOtp(6),
            purpose: effectiveTemplateId ? undefined : 'LOGIN_OTP',
            runtimeConfig: {
              apiKey: effectiveApiKey,
              senderId: effectiveSenderId,
              route: effectiveRoute,
              dltTemplateId: effectiveTemplateId,
              dltTemplates: effectiveDltTemplates,
              endpoint: effectiveEndpoint,
            },
          });
          if (!smsRes.sent) {
            item.lastTestStatus = 'Failed';
            persistSecurityState?.();
            return apiFail(res, smsRes.detail, 400);
          }
          persistValidatedSmsSettings();
          return apiOk(
            res,
            item,
            `${walletCheck.detail} ${smsRes.detail} Credentials saved for live OTP.`
          );
        }

        persistValidatedSmsSettings();
        return apiOk(
          res,
          item,
          `${walletCheck.detail} Route: ${effectiveRoute.toUpperCase()} ready & saved for live OTP.`
        );
      }

      if ((effectiveRoute === 'dlt' || effectiveRoute === 'dlt_manual') && !effectiveTemplateId) {
        item.lastTestStatus = 'Failed';
        persistSecurityState?.();
        return apiFail(
          res,
          `Fast2SMS DLT route (${effectiveSenderId}) requires a DLT Template Message ID (FAST2SMS_TEMPLATE_ID). Enter it in DLT Template ID before testing.`,
          400
        );
      }
      if (effectiveRoute === 'dlt' && (!effectiveSenderId || effectiveSenderId.length < 3)) {
        item.lastTestStatus = 'Failed';
        persistSecurityState?.();
        return apiFail(
          res,
          'Fast2SMS DLT route requires an approved Sender ID (e.g. MUNCMP).',
          400
        );
      }

      item.lastTestStatus = 'Connected';
      persistSecurityState?.();
      return apiOk(res, item, `${item.channel} configuration validated.`);
    }

    if (!item.isConfigured) {
      item.lastTestStatus = 'Failed';
      persistSecurityState?.();
      return apiFail(
        res,
        `${item.channel} credentials are not configured. Enter provider endpoint and API secret before testing.`,
        400
      );
    }

    item.lastTestStatus = 'Connected';
    persistSecurityState?.();
    return apiOk(res, item, `${item.channel} configuration validated.`);
  });

  app.get('/api/documents', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    if (
      user.status !== 'ACTIVE' ||
      user.role === 'CUSTOMER' ||
      (!securityStore.hasPermission(user, 'documents', 'VIEW') &&
        !securityStore.hasPermission(user, 'settings', 'VIEW'))
    ) {
      logUnauthorized(user, req);
      return apiFail(res, 'Forbidden: Missing documents.VIEW permission.', 403);
    }
    return apiOk(res, p3.uploadedDocuments.filter((d) => d.status === 'active'));
  });

  app.post('/api/documents/validate-upload', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.status !== 'ACTIVE' ||
      actor.role === 'CUSTOMER' ||
      (!securityStore.hasPermission(actor, 'documents', 'ADD') &&
        !securityStore.hasPermission(actor, 'settings', 'EDIT'))
    ) {
      logUnauthorized(actor, req);
      return apiFail(res, 'Forbidden: Missing documents.ADD permission.', 403);
    }
    const { originalName, mimeType, fileSizeBytes, category } = req.body ?? {};
    const allowedMimes = ['application/pdf', 'image/jpeg', 'image/png'];
    const allowedExtMap: Record<string, string[]> = {
      'application/pdf': ['pdf'],
      'image/jpeg': ['jpg', 'jpeg'],
      'image/png': ['png'],
    };
    const maxBytes = 10 * 1024 * 1024; // 10 MB
    const rawName = String(originalName || 'document.pdf').trim();
    if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\') || rawName.includes('\0')) {
      return apiFail(res, 'Invalid file name: path separators and traversal sequences are prohibited.', 422);
    }

    const mimeStr = String(mimeType || '').trim().toLowerCase();
    if (!allowedMimes.includes(mimeStr)) {
      return apiFail(res, 'Only PDF, JPEG, and PNG files are allowed.', 422);
    }
    const ext = rawName.includes('.') ? rawName.split('.').pop()!.toLowerCase() : '';
    if (!ext || !(allowedExtMap[mimeStr] ?? []).includes(ext)) {
      return apiFail(res, 'File extension does not match declared MIME type.', 422);
    }
    if (!fileSizeBytes || !Number.isFinite(Number(fileSizeBytes)) || Number(fileSizeBytes) > maxBytes || Number(fileSizeBytes) <= 0) {
      return apiFail(res, 'File size must be between 1 byte and 10 MB.', 422);
    }

    const linkedApplicationNo =
      typeof req.body?.applicationNo === 'string' ? req.body.applicationNo.trim() : '';
    if (linkedApplicationNo) {
      const storeErp = erpStore || (req.app?.locals?.storeBundle?.erpStore as ErpStore | undefined);
      if (storeErp) {
        const linkedApp = storeErp.applications.find(
          (a) =>
            a.applicationNo === linkedApplicationNo &&
            !a.archivedAt &&
            !(a as { deletedAt?: string | null }).deletedAt &&
            !storeErp.deletedApplicationNos.has(a.applicationNo)
        );
        if (!linkedApp) {
          return apiFail(res, 'Linked application not found or has been deleted.', 404);
        }
      }
    }

    const item = {
      id: p3.uploadedDocuments.length + 1,
      fileUuid: `doc-${crypto.randomUUID()}`,
      originalName: sanitizeText(rawName),
      mimeType: mimeStr as 'application/pdf' | 'image/jpeg' | 'image/png',
      fileSizeBytes: Number(fileSizeBytes),
      category: sanitizeText(String(category || 'Customer Document')),
      uploadedBy: actor.userId,
      createdAt: new Date().toISOString(),
      status: 'active' as const,
    };
    p3.uploadedDocuments.unshift(item);
    persistSecurityState?.();
    return apiOk(res, item, 'Document metadata validated and registered in private storage.', 201);
  });

  app.delete('/api/documents/:uuid', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const doc = p3.uploadedDocuments.find((d) => d.fileUuid === req.params.uuid && d.status !== 'deleted');
    if (!doc) return apiFail(res, 'Document not found.', 404);
    doc.status = 'deleted';
    securityStore.addAuditLog({
      actorUserId: req.authUser!.userId,
      action: 'DELETE_PRIVATE_DOCUMENT',
      targetType: 'document',
      targetId: doc.fileUuid,
      details: `Admin deleted document ${doc.originalName}.`,
      ipAddress: req.socket?.remoteAddress || '127.0.0.1',
    });
    persistSecurityState?.();
    return apiOk(res, { deleted: true }, 'Document deleted.');
  });

  app.put(
    '/api/master-settings/customer-privacy',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const cur = p3.customerPrivacy;
      const allowedDeclModes = Array.isArray(body.declarationModes)
        ? body.declarationModes.filter(
            (m): m is 'Digital' | 'Printed' => m === 'Digital' || m === 'Printed'
          )
        : cur.declarationModes;
      p3.customerPrivacy = {
        duplicateCheckMobile:
          typeof body.duplicateCheckMobile === 'boolean'
            ? body.duplicateCheckMobile
            : cur.duplicateCheckMobile,
        duplicateCheckAadhaar:
          typeof body.duplicateCheckAadhaar === 'boolean'
            ? body.duplicateCheckAadhaar
            : cur.duplicateCheckAadhaar,
        consentMandatory:
          typeof body.consentMandatory === 'boolean'
            ? body.consentMandatory
            : cur.consentMandatory,
        maskAadhaarByDefault:
          typeof body.maskAadhaarByDefault === 'boolean'
            ? body.maskAadhaarByDefault
            : cur.maskAadhaarByDefault,
        dataExportAdminOnly:
          typeof body.dataExportAdminOnly === 'boolean'
            ? body.dataExportAdminOnly
            : cur.dataExportAdminOnly,
        retentionPolicy:
          typeof body.retentionPolicy === 'string' && body.retentionPolicy.trim()
            ? sanitizeText(body.retentionPolicy)
            : cur.retentionPolicy,
        declarationModes:
          allowedDeclModes.length > 0 ? allowedDeclModes : cur.declarationModes,
        termsEditableByAdmin:
          typeof body.termsEditableByAdmin === 'string'
            ? sanitizeText(body.termsEditableByAdmin)
            : cur.termsEditableByAdmin,
      };
      p3.addHistory({
        settingModule: 'Customer & Privacy Settings',
        settingName: 'Privacy & Duplicate Checks',
        oldValue: 'Updated',
        newValue: `Consent=${p3.customerPrivacy.consentMandatory}, Mask=${p3.customerPrivacy.maskAadhaarByDefault}`,
        changeReason: 'Admin privacy policy update',
        changedBy: req.authUser!.userId,
        approvedBy: req.authUser!.userId,
      });
      persistSecurityState?.();
      return apiOk(res, p3.customerPrivacy, 'Customer & Privacy settings saved.');
    }
  );

  app.put(
    '/api/master-settings/dashboard-preferences',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const role = String(req.body?.role ?? 'ADMIN');
      if (!Object.prototype.hasOwnProperty.call(p3.dashboardPreferences, role)) {
        return apiFail(res, 'Invalid role.', 422);
      }
      const validRole = role as 'ADMIN' | 'MANAGER' | 'STAFF';
      const defaultPeriod =
        req.body?.defaultPeriod === 'This Week' || req.body?.defaultPeriod === 'This Month'
          ? req.body.defaultPeriod
          : 'Today';
      p3.dashboardPreferences[validRole] = {
        role: validRole,
        defaultPeriod,
        enabledWidgets: Array.isArray(req.body?.enabledWidgets)
          ? req.body.enabledWidgets.map((w: unknown) => sanitizeText(String(w)).slice(0, 80)).filter(Boolean)
          : p3.dashboardPreferences[validRole].enabledWidgets,
      };
      persistSecurityState?.();
      return apiOk(res, p3.dashboardPreferences[validRole], `Dashboard widgets updated for ${validRole}.`);
    }
  );

  app.put(
    '/api/master-settings/reports',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const cur = p3.reportSettings;
      const nextFormat =
        body.defaultExportFormat === 'PDF' ||
        body.defaultExportFormat === 'Excel' ||
        body.defaultExportFormat === 'CSV'
          ? body.defaultExportFormat
          : cur.defaultExportFormat;
      const normalizedAutoTime =
        typeof body.autoReportTime === 'string'
          ? normalizeTimeTo24h(body.autoReportTime.trim())
          : null;
      const nextTime = normalizedAutoTime ?? cur.autoReportTime;
      p3.reportSettings = {
        defaultExportFormat: nextFormat,
        autoDailyReportEnabled:
          typeof body.autoDailyReportEnabled === 'boolean'
            ? body.autoDailyReportEnabled
            : cur.autoDailyReportEnabled,
        autoReportTime: nextTime,
      };
      persistSecurityState?.();
      return apiOk(res, p3.reportSettings, 'Report & Export settings saved.');
    }
  );

  app.put('/api/master-settings/appearance', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const theme = req.body?.theme === 'dark' ? 'dark' : 'light';
    p3.appearanceTheme = theme;
    persistSecurityState?.();
    return apiOk(res, { theme }, 'Appearance theme updated.');
  });

  app.put(
    '/api/master-settings/maintenance',
    requireAuth,
    requireMasterAdmin,
    (req: AuthedRequest, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const cur = p3.maintenanceSettings;
      p3.maintenanceSettings = {
        maintenanceMode:
          typeof body.maintenanceMode === 'boolean' ? body.maintenanceMode : cur.maintenanceMode,
        maintenanceMessage:
          typeof body.maintenanceMessage === 'string' && body.maintenanceMessage.trim()
            ? sanitizeText(body.maintenanceMessage)
            : cur.maintenanceMessage,
        debugMode: typeof body.debugMode === 'boolean' ? body.debugMode : cur.debugMode,
        errorAlertAdmin:
          typeof body.errorAlertAdmin === 'boolean' ? body.errorAlertAdmin : cur.errorAlertAdmin,
        errorAlertManager:
          typeof body.errorAlertManager === 'boolean'
            ? body.errorAlertManager
            : cur.errorAlertManager,
        lastHealthCheckAt: new Date().toISOString(),
      };
      persistSecurityState?.();
      return apiOk(res, p3.maintenanceSettings, 'Maintenance settings saved.');
    }
  );

  app.get('/api/master-settings/ui-prefs', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const prefs = p3.userUiPrefs.get(user.userId) ?? {
      lang: p3.userLanguagePrefs.get(user.userId) ?? p3.globalConfig.defaultLanguage,
      theme: p3.appearanceTheme,
    };
    return apiOk(res, prefs);
  });

  app.put('/api/master-settings/ui-prefs', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const existing = p3.userUiPrefs.get(user.userId) ?? {
      lang: p3.userLanguagePrefs.get(user.userId) ?? p3.globalConfig.defaultLanguage,
      theme: p3.appearanceTheme,
    };
    const nextLang = ['en', 'bn', 'hi'].includes(String(req.body?.lang))
      ? String(req.body.lang)
      : existing.lang;
    const nextTheme =
      req.body?.theme === 'dark' || req.body?.theme === 'light'
        ? req.body.theme
        : existing.theme;
    const updated = { lang: nextLang, theme: nextTheme };
    p3.userUiPrefs.set(user.userId, updated);
    if (nextLang && ['en', 'bn', 'hi'].includes(nextLang)) {
      p3.userLanguagePrefs.set(user.userId, nextLang as LanguageCode);
    }
    return apiOk(res, updated, 'UI preferences saved.');
  });

  // ==========================================================================
  // BLOCK / MUNICIPALITY MASTER (ADMIN-MANAGED, ID-LINKED EVERYWHERE)
  // ==========================================================================
  app.get('/api/master-settings/block-municipalities', requireAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const isAdmin = user.role === 'ADMIN';
    const usageMap = isAdmin ? computeBlockUsageMap() : null;
    const areaFilter = normalizeBlockAreaType(req.query.areaType);
    const statusFilter =
      req.query.status === 'Active' || req.query.status === 'Inactive' ? req.query.status : '';
    const q = normalizeBlockNameKey(req.query.q ?? '');

    const list: Array<BlockMunicipalityRecord | BlockMunicipalityWithUsage> =
      p3.blockMunicipalityMaster
        .filter((rec) => {
          if (areaFilter && rec.areaType !== areaFilter) return false;
          if (statusFilter && rec.status !== statusFilter) return false;
          if (q && !normalizeBlockNameKey(rec.name).includes(q)) return false;
          return true;
        })
        .map((rec) => {
          if (!isAdmin || !usageMap) return { ...rec };
          const usage = usageMap.get(rec.id) ?? {
            customerCount: 0,
            caseCount: 0,
            totalUsageCount: 0,
          };
          return {
            ...rec,
            ...usage,
          };
        });

    return apiOk(res, {
      items: list,
      seeded: p3.blockMunicipalityMasterSeeded,
      nextSeq: isAdmin ? p3.exportCounters().blockMunicipalityNextSeq : undefined,
      isAdmin,
    });
  });

  app.get(
    '/api/master-settings/block-municipalities/audit-logs',
    requireAuth,
    requireStrictAdminRole,
    (_req: AuthedRequest, res) => {
      return apiOk(res, p3.blockMunicipalityAuditLogs);
    }
  );

  app.post(
    '/api/master-settings/block-municipalities',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const validation = validateBlockMunicipalityInput(p3.blockMunicipalityMaster, {
        name: req.body?.name,
        areaType: req.body?.areaType,
      });
      if (!validation.ok) {
        return apiFail(res, validation.error, 422, { [validation.field]: [validation.error] });
      }

      const nowIso = new Date().toISOString();
      const created: BlockMunicipalityRecord = {
        id: p3.nextBlockMunicipalityId(),
        name: validation.name,
        areaType: validation.areaType,
        status: 'Active',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      p3.blockMunicipalityMaster.push(created);
      p3.blockMunicipalityMasterSeeded = true;

      p3.addBlockMunicipalityAudit({
        action: 'ADD',
        recordId: created.id,
        recordName: created.name,
        areaType: created.areaType,
        actorUserId: actor.userId,
        actorName: actor.fullName || actor.userId,
        actorRole: actor.role,
        oldValue: 'None',
        newValue: `${created.name} (${created.areaType}, Active)`,
      });
      p3.addHistory({
        settingModule: 'Block / Municipality Master',
        settingName: `${created.id} — ${created.name}`,
        oldValue: 'None',
        newValue: `${created.name} (${created.areaType}, Active)`,
        changeReason: 'Admin created Block / Municipality record',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(
        res,
        {
          ...created,
          customerCount: 0,
          caseCount: 0,
          totalUsageCount: 0,
        },
        `Block / Municipality "${created.name}" added.`,
        201
      );
    }
  );

  app.put(
    '/api/master-settings/block-municipalities/:id',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const targetId = String(req.params.id ?? '').trim();
      const target = p3.blockMunicipalityMaster.find((item) => item.id === targetId);
      if (!target) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }

      const validation = validateBlockMunicipalityInput(p3.blockMunicipalityMaster, {
        name: req.body?.name ?? target.name,
        areaType: req.body?.areaType ?? target.areaType,
        excludeId: target.id,
      });
      if (!validation.ok) {
        return apiFail(res, validation.error, 422, { [validation.field]: [validation.error] });
      }

      const usageMap = computeBlockUsageMap();
      const usage = usageMap.get(target.id) ?? {
        customerCount: 0,
        caseCount: 0,
        totalUsageCount: 0,
      };
      if (validation.areaType !== target.areaType && usage.totalUsageCount > 0) {
        return apiFail(
          res,
          'This block is already used. Create a new one or deactivate this one instead.',
          409,
          {
            areaType: ['This block is already used. Create a new one or deactivate this one instead.'],
          }
        );
      }

      const prevName = target.name;
      const prevAreaType = target.areaType;
      const nowIso = new Date().toISOString();
      target.name = validation.name;
      target.areaType = validation.areaType;
      target.updatedAt = nowIso;

      if (prevName !== target.name || prevAreaType !== target.areaType) {
        propagateBlockMasterUpdateToLinkedRecords(target, prevName, prevAreaType);
      }

      const isRenameOnly = prevName !== target.name && prevAreaType === target.areaType;
      p3.addBlockMunicipalityAudit({
        action: isRenameOnly ? 'RENAME' : 'EDIT',
        recordId: target.id,
        recordName: target.name,
        areaType: target.areaType,
        actorUserId: actor.userId,
        actorName: actor.fullName || actor.userId,
        actorRole: actor.role,
        oldValue: `${prevName} (${prevAreaType})`,
        newValue: `${target.name} (${target.areaType})`,
      });
      p3.addHistory({
        settingModule: 'Block / Municipality Master',
        settingName: `${target.id} — ${target.name}`,
        oldValue: `${prevName} (${prevAreaType})`,
        newValue: `${target.name} (${target.areaType})`,
        changeReason: isRenameOnly
          ? 'Admin renamed Block / Municipality'
          : 'Admin updated Block / Municipality',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(
        res,
        {
          ...target,
          ...usage,
        },
        `Block / Municipality "${target.name}" updated.`
      );
    }
  );

  app.patch(
    '/api/master-settings/block-municipalities/:id/status',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const targetId = String(req.params.id ?? '').trim();
      const target = p3.blockMunicipalityMaster.find((item) => item.id === targetId);
      if (!target) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }

      const nextStatus =
        req.body?.status === 'Active' || req.body?.status === 'Inactive'
          ? req.body.status
          : target.status === 'Active'
            ? 'Inactive'
            : 'Active';

      const prevStatus = target.status;
      target.status = nextStatus;
      target.updatedAt = new Date().toISOString();

      const usageMap = computeBlockUsageMap();
      const usage = usageMap.get(target.id) ?? {
        customerCount: 0,
        caseCount: 0,
        totalUsageCount: 0,
      };

      if (prevStatus !== nextStatus) {
        const auditAction = nextStatus === 'Active' ? 'ACTIVATE' : 'DEACTIVATE';
        p3.addBlockMunicipalityAudit({
          action: auditAction,
          recordId: target.id,
          recordName: target.name,
          areaType: target.areaType,
          actorUserId: actor.userId,
          actorName: actor.fullName || actor.userId,
          actorRole: actor.role,
          oldValue: `${target.name} (${prevStatus})`,
          newValue: `${target.name} (${nextStatus})`,
        });
        p3.addHistory({
          settingModule: 'Block / Municipality Master',
          settingName: `${target.id} — ${target.name}`,
          oldValue: prevStatus,
          newValue: nextStatus,
          changeReason: `Admin ${nextStatus === 'Active' ? 'activated' : 'deactivated'} Block / Municipality`,
          changedBy: actor.userId,
          approvedBy: actor.userId,
        });
      }

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(
        res,
        {
          ...target,
          ...usage,
        },
        `Block / Municipality "${target.name}" marked ${nextStatus}.`
      );
    }
  );

  app.delete(
    '/api/master-settings/block-municipalities/:id',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const targetId = String(req.params.id ?? '').trim();
      const idx = p3.blockMunicipalityMaster.findIndex((item) => item.id === targetId);
      if (idx === -1) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const target = p3.blockMunicipalityMaster[idx];

      const usageMap = computeBlockUsageMap();
      const usage = usageMap.get(target.id) ?? {
        customerCount: 0,
        caseCount: 0,
        totalUsageCount: 0,
      };

      if (usage.totalUsageCount > 0) {
        return res.status(409).json({
          success: false,
          code: 'BLOCK_IN_USE',
          message: `Used by ${usage.totalUsageCount} customers / cases. You can deactivate it instead.`,
          data: {
            id: target.id,
            name: target.name,
            ...usage,
            canDeactivate: true,
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }

      p3.blockMunicipalityMaster.splice(idx, 1);
      p3.blockMunicipalityMasterSeeded = true;

      p3.addBlockMunicipalityAudit({
        action: 'DELETE',
        recordId: target.id,
        recordName: target.name,
        areaType: target.areaType,
        actorUserId: actor.userId,
        actorName: actor.fullName || actor.userId,
        actorRole: actor.role,
        oldValue: `${target.name} (${target.areaType}, ${target.status})`,
        newValue: 'Deleted permanently',
      });
      p3.addHistory({
        settingModule: 'Block / Municipality Master',
        settingName: `${target.id} — ${target.name}`,
        oldValue: `${target.name} (${target.areaType}, ${target.status})`,
        newValue: 'Deleted permanently',
        changeReason: 'Admin permanently deleted unused Block / Municipality record',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(
        res,
        { id: target.id, name: target.name, deleted: true },
        `Block / Municipality "${target.name}" permanently deleted.`
      );
    }
  );

  // --- Ward Management Endpoints ---
  app.get('/api/master-settings/wards', requireAuth, (req: AuthedRequest, res) => {
    p3.ensureDomkalWardsSeeded();
    const municipalityId = String(req.query.municipalityId ?? '').trim();
    const list = municipalityId
      ? p3.wardMaster.filter((w) => w.municipalityId === municipalityId)
      : p3.wardMaster;
    return apiOk(res, list);
  });

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards/seed-domkal',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      p3.ensureDomkalWardsSeeded();
      const domkalWards = p3.wardMaster.filter((w) => w.municipalityId === 'BM-0005');
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, { count: domkalWards.length, wards: domkalWards }, 'Domkal Municipality wards (1-21) verified and seeded successfully.');
    }
  );

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const municipalityId = req.params.municipalityId;
      const mRecord = p3.blockMunicipalityMaster.find((m) => m.id === municipalityId);
      if (!mRecord) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const wardNoInput = req.body?.wardNo;
      const wardNameInput = sanitizeText(req.body?.wardName ?? '');
      const numVal = parseWardNumberValue(wardNoInput);
      if (!numVal || numVal <= 0) {
        return apiFail(res, 'Valid ward number is required.', 422);
      }
      const existing = p3.wardMaster.find(
        (w) => w.municipalityId === municipalityId && parseWardNumberValue(w.wardNo) === numVal
      );
      if (existing) {
        return apiFail(res, `Ward ${numVal} already exists in this Municipality.`, 422);
      }
      const now = new Date().toISOString();
      const wardId = `WARD-${municipalityId}-${String(numVal).padStart(2, '0')}-${Date.now().toString().slice(-4)}`;
      const newWard: WardRecord = {
        wardId,
        municipalityId,
        wardNo: numVal,
        wardName: wardNameInput || `Ward ${numVal}`,
        status: 'Active',
        createdAt: now,
        updatedAt: now,
        updatedBy: actor.userId,
      };
      p3.wardMaster.push(newWard);
      p3.wardMasterSeeded = true;
      p3.blockMunicipalityAuditLogs.unshift({
        id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action: 'WARD_ADD',
        recordId: wardId,
        details: `Added Ward ${numVal} to Municipality ${municipalityId} (${mRecord.name})`,
        actorId: actor.userId,
        timestamp: now,
      });
      p3.addHistory({
        settingModule: 'Block / Municipality Master',
        settingName: `Ward ${numVal} (${mRecord.name})`,
        oldValue: 'None',
        newValue: `Created Ward ${numVal} (${wardId})`,
        changeReason: 'Admin added new ward',
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, newWard, `Ward ${numVal} created successfully.`);
    }
  );

  app.post(
    '/api/master-settings/block-municipalities/:municipalityId/wards/range',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const municipalityId = req.params.municipalityId;
      const mRecord = p3.blockMunicipalityMaster.find((m) => m.id === municipalityId);
      if (!mRecord) {
        return apiFail(res, 'Block / Municipality record not found.', 404);
      }
      const fromVal = Number(req.body?.from);
      const toVal = Number(req.body?.to);
      if (!Number.isFinite(fromVal) || !Number.isFinite(toVal) || fromVal <= 0 || toVal < fromVal || toVal - fromVal > 200) {
        return apiFail(res, 'Invalid ward range (max 200 wards per batch).', 422);
      }
      const now = new Date().toISOString();
      let addedCount = 0;
      const createdList: WardRecord[] = [];
      for (let i = fromVal; i <= toVal; i++) {
        const exists = p3.wardMaster.some(
          (w) => w.municipalityId === municipalityId && parseWardNumberValue(w.wardNo) === i
        );
        if (!exists) {
          const wardId = `WARD-${municipalityId}-${String(i).padStart(2, '0')}-${Date.now().toString().slice(-4)}`;
          const rec: WardRecord = {
            wardId,
            municipalityId,
            wardNo: i,
            wardName: `Ward ${i}`,
            status: 'Active',
            createdAt: now,
            updatedAt: now,
            updatedBy: actor.userId,
          };
          p3.wardMaster.push(rec);
          createdList.push(rec);
          addedCount++;
        }
      }
      p3.wardMasterSeeded = true;
      if (addedCount > 0) {
        p3.blockMunicipalityAuditLogs.unshift({
          id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          action: 'WARD_RANGE_ADD',
          recordId: municipalityId,
          details: `Added ward range ${fromVal} to ${toVal} for ${municipalityId} (${mRecord.name}), added ${addedCount} wards.`,
          actorId: actor.userId,
          timestamp: now,
        });
      }
      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, { addedCount, createdList }, `Added ${addedCount} wards (range ${fromVal}-${toVal}).`);
    }
  );

  app.put(
    '/api/master-settings/wards/:wardId',
    requireAuth,
    requireStrictAdminRole,
    (req: AuthedRequest, res) => {
      const actor = req.authUser!;
      const wardId = req.params.wardId;
      const ward = p3.wardMaster.find((w) => w.wardId === wardId);
      if (!ward) {
        return apiFail(res, 'Ward not found.', 404);
      }
      const { wardName, status } = req.body || {};
      const now = new Date().toISOString();
      const oldSummary = `Ward ${ward.wardNo} (${ward.status})`;

      if (status === 'Inactive' && ward.status === 'Active') {
        const customers = erpStore?.customers ?? [];
        const isUsed = customers.some(
          (c: any) => c.wardId === ward.wardId || (String(c.wardNo).trim() === String(ward.wardNo).trim() && c.blockMunicipalityId === ward.municipalityId)
        );
        if (isUsed) {
          return apiFail(res, `Cannot deactivate Ward ${ward.wardNo} because it is referenced by existing customer records.`, 422);
        }
      }

      if (wardName !== undefined) {
        ward.wardName = sanitizeText(wardName);
      }
      if (status === 'Active' || status === 'Inactive') {
        ward.status = status;
      }
      ward.updatedAt = now;
      ward.updatedBy = actor.userId;

      const newSummary = `Ward ${ward.wardNo} (${ward.status})`;
      p3.blockMunicipalityAuditLogs.unshift({
        id: `BM-AUDIT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action: 'WARD_EDIT',
        recordId: ward.wardId,
        details: `Updated Ward ${ward.wardNo}: ${oldSummary} -> ${newSummary}`,
        actorId: actor.userId,
        timestamp: now,
      });

      persistSecurityState?.();
      extraDeps?.onPersistRuntime?.();
      return apiOk(res, ward, `Ward ${ward.wardNo} updated successfully.`);
    }
  );
}
