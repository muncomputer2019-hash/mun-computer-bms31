import { Express, Request, RequestHandler, Response } from 'express';
import { hashPassword, sanitizeText } from './crypto.js';
import { CscStore, assertNoForbiddenSensitiveFields, maskAadhaarString } from './cscStore.js';
import { SecurityStore } from './securityStore.js';
import { OperatorPermissionKey } from '../shared/cscTypes.js';
import { ServerSession, ServerUser } from './types.js';
import type { Phase03Store } from './phase03Store.js';
import type { ErpStore } from './erpStore.js';
import type { FinanceStore } from './finance/financeStore.js';
import type { ErpCustomer } from './erpTypes.js';
import type { CscCustomerExtended, CscOrderRecord } from '../shared/cscTypes.js';
import {
  normalizeBlockAreaType,
  resolveBlockMunicipalityRecord,
  sanitizeBlockMunicipalityName,
} from '../shared/blockMunicipalityMaster.js';
import { sendFast2SmsTemplateMessage } from './fast2smsService.js';
import {
  creditReferralIncomeForInvoice,
  filterFeedbacksForActor,
  generateCustomerReferralCode,
  getCustomerRewardsOverview,
  issueScratchCardForInvoice,
  previewInvoiceRewards,
  redeemRewardsForInvoice,
  reverseRewardsForInvoice,
  validateAndBindReferralForNewCustomer,
} from './rewardsService.js';
import {
  assertRequiredAdminFirestoreWrite,
  FirestorePersistenceError,
  isFirebaseStorageInitialized,
  syncUserRecordToFirebase,
  uploadBufferToFirebaseStorage,
} from './firebaseAdminDb.js';
import {
  buildPrivateStorageFileUrl,
  detectDocumentOrImageMimeFromBytes,
  MAX_DOCUMENT_STORAGE_BYTES,
} from '../shared/photoPolicy.js';
import { validateStrongPassword } from '../shared/passwordPolicy.js';
import {
  commitRecordRevision,
  commitRecordRevisionsAtomic,
  executeIdempotentMutation,
  fastCloneSnapshotValue,
  hasContextDurableOrUncertainWrites,
  operationContextStorage,
  withOperationLock,
} from './firestoreRepo.js';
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

function fail(res: Response, message: string, status = 400) {
  return res.status(status).json({
    success: false,
    message,
    data: null,
    meta: { timestamp: new Date().toISOString() },
  });
}

export function registerCscRoutes(
  app: Express,
  securityStore: SecurityStore,
  cscStore: CscStore,
  requireAuth: RequestHandler,
  persistSecurityState?: () => void,
  phase03Store?: Phase03Store,
  erpStore?: ErpStore,
  onPersistRuntime?: () => void,
  financeStore?: FinanceStore
): void {
  const resolveCustomerForPortal = (actor: ServerUser) =>
    cscStore.customers.find(
      (c) => c.portalUid === actor.userId || (actor.mobile && c.mobile === actor.mobile)
    );

  const norm10 = (m?: string) => String(m || '').replace(/\D/g, '').slice(-10);

  const findOrSyncErpCustomer = (
    cscCust: CscCustomerExtended,
    actorUserId = 'CSC_PORTAL'
  ): ErpCustomer | undefined => {
    if (!erpStore) return undefined;
    const mob10 = norm10(cscCust.mobile);
    let erpCust = erpStore.customers.find(
      (c) =>
        !c.deletedAt &&
        (c.customerId === cscCust.customerId ||
          (cscCust.portalUid && c.portalUid === cscCust.portalUid) ||
          (mob10 && norm10(c.mobile) === mob10))
    );
    if (!erpCust) {
      const now = new Date().toISOString();
      const cid = cscStore.nextCustomerId();
      const newCust: ErpCustomer = {
        id: erpStore.nextNumericId('customer'),
        customerId: cid,
        referenceNo: `MCR-${cid.replace(/^CSC-CUST-/, '')}`,
        fullName: cscCust.fullName,
        fatherOrHusbandName: 'N/A',
        dob: '2000-01-01',
        gender: 'Other',
        mobile: cscCust.mobile,
        whatsapp: cscCust.altMobile || cscCust.mobile || '',
        email: cscCust.email || '',
        aadhaarLast4: cscCust.aadhaarMasked ? cscCust.aadhaarMasked.slice(-4) : undefined,
        village: 'Local Village',
        postOffice: 'Local PO',
        policeStation: 'Local PS',
        district: 'Local District',
        country: 'India',
        pinCode: '700001',
        presentAddress: cscCust.address || 'Local Address',
        permanentAddress: cscCust.address || 'Local Address',
        sameAsPresent: true,
        segment: 'Regular',
        crmTag: 'New',
        status: cscCust.accountStatus === 'Blocked' ? 'Blocked' : cscCust.accountStatus === 'Inactive' ? 'Inactive' : 'Active',
        verificationStatus: 'Unverified',
        mobileOtpVerifiedAt: null,
        consents: [
          {
            category: 'DATA_PRIVACY_CONSENT',
            label: 'Data Privacy Consent',
            granted: Boolean(cscCust.portalUid),
            recordedAt: now,
            recordedBy: actorUserId,
            verificationMethod: 'OTP Confirmed',
          },
        ],
        consentHistory: [],
        contactHistory: [],
        notesAndFollowUps: [],
        statusHistory: [],
        portalUid: cscCust.portalUid,
        referralCode: cscCust.referralCode || generateCustomerReferralCode(cid),
        referredByCustomerId: cscCust.referredByCustomerId,
        referralCodeUsed: cscCust.referredByCode,
        referralLocked: Boolean(cscCust.referralLocked || cscCust.referredByCustomerId),
        createdBy: actorUserId,
        createdAt: now,
        updatedAt: now,
        isArchived: false,
        deletedAt: null,
      };
      erpStore.customers.unshift(newCust);
      erpCust = newCust;
    } else {
      if (!erpCust.referralCode) {
        erpCust.referralCode = cscCust.referralCode || generateCustomerReferralCode(erpCust.customerId);
      }
      if (!cscCust.referralCode) {
        cscCust.referralCode = erpCust.referralCode;
      }
    }
    return erpCust;
  };

  const resolveCscOrderRewardsHooks = async (
    order: CscOrderRecord,
    actorUserId: string,
    receiptNumber?: string
  ) => {
    if (!erpStore) return;
    if (order.applicationStatus === 'Cancelled' || order.applicationStatus === 'Rejected') return;
    const isPaid =
      order.paymentStatus === 'Paid' ||
      (order.totalAmount === 0 && (order.totalRewardDiscountAmount ?? 0) > 0);
    if (!isPaid) return;

    const cscCust = cscStore.customers.find((c) => c.customerId === order.customerId);
    const erpCust = cscCust ? findOrSyncErpCustomer(cscCust, actorUserId) : undefined;
    if (!erpCust) return;

    const scratchDisc = Number(order.scratchDiscountAmount ?? 0);
    const referralDisc = Number(order.referralDiscountAmount ?? 0);
    const resolvedInv = receiptNumber || order.payments[0]?.receiptNumber || order.orderId;

    if ((scratchDisc > 0 || referralDisc > 0) && !order.rewardsRedeemedApplied) {
      await redeemRewardsForInvoice(erpStore, {
        customerId: erpCust.customerId,
        invoiceRef: order.orderId,
        invoiceNo: resolvedInv,
        scratchDiscountAmount: scratchDisc,
        referralDiscountAmount: referralDisc,
        actorUserId,
      });
      order.rewardsRedeemedApplied = true;
    }

    const serviceIds = order.items.map((i) => i.serviceId).filter(Boolean);
    await issueScratchCardForInvoice(erpStore, {
      customerId: erpCust.customerId,
      invoiceRef: order.orderId,
      invoiceNo: resolvedInv,
      cscOrderId: order.orderId,
      sourceTxnId: resolvedInv,
      serviceIds,
      serviceName: order.selectedServiceName,
      invoiceNetAmount: order.totalAmount,
      actorUserId,
    });

    await creditReferralIncomeForInvoice(erpStore, {
      referredCustomerId: erpCust.customerId,
      invoiceRef: order.orderId,
      invoiceNo: resolvedInv,
      cscOrderId: order.orderId,
      paymentTxnId: resolvedInv,
      serviceIds,
      serviceName: order.selectedServiceName,
      invoiceNetAmount: order.totalAmount,
      actorUserId,
    });
  };

  const hasOperatorPerm = (actor: ServerUser, perm: OperatorPermissionKey): boolean => {
    if (actor.status !== 'ACTIVE') return false;
    if (securityStore.isMasterAdminUser(actor)) return true;
    if (!['ADMIN', 'MANAGER', 'STAFF'].includes(actor.role)) return false;
    const effective = securityStore.getEffectivePermissions(actor);
    return Boolean(effective[perm]);
  };

  const canEditRates = (actor: ServerUser): boolean => {
    if (actor.status !== 'ACTIVE') return false;
    if (securityStore.isMasterAdminUser(actor)) return true;
    if (!['ADMIN', 'MANAGER', 'STAFF'].includes(actor.role)) return false;
    const effective = securityStore.getEffectivePermissions(actor);
    return Boolean(effective['csc.rateEdit']);
  };

  // Global middleware for /api/csc/* to reject any forbidden sensitive credentials (OTP/PIN/CVV/Password)
  app.use('/api/csc', (req, res, next) => {
    try {
      if (req.body && Object.keys(req.body).length > 0) {
        assertNoForbiddenSensitiveFields(req.body);
      }
      return next();
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Forbidden sensitive field.', 422);
    }
  });

  // ==========================================================================
  // 1. BOOTSTRAP & PUBLIC-SAFE CATALOG METADATA
  // ==========================================================================
  app.get('/api/csc/workspace', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const effective = securityStore.getEffectivePermissions(actor);
    const portalCust = actor.role === 'CUSTOMER' ? resolveCustomerForPortal(actor) : undefined;

    const myOrders =
      actor.role === 'CUSTOMER'
        ? cscStore.orders.filter(
            (o) =>
              o.customerId === portalCust?.customerId ||
              (actor.mobile && o.mobile === actor.mobile)
          )
        : cscStore.orders;

    const myPvcOrders =
      actor.role === 'CUSTOMER'
        ? cscStore.pvcOrders.filter(
            (o) =>
              o.customerId === portalCust?.customerId ||
              (actor.mobile && o.mobile === actor.mobile)
          )
        : cscStore.pvcOrders;

    const myGrievances =
      actor.role === 'CUSTOMER'
        ? cscStore.grievances.filter(
            (g) =>
              g.customerId === portalCust?.customerId ||
              (actor.mobile && g.mobile === actor.mobile)
          )
        : cscStore.grievances;

    const myCustomers =
      actor.role === 'CUSTOMER'
        ? portalCust
          ? [portalCust]
          : []
        : cscStore.customers;

    return ok(res, {
      categories: cscStore.categories,
      servicesCount: cscStore.services.length,
      pvcCardTypes: cscStore.pvcCardTypes,
      pvcSlabs: actor.role === 'CUSTOMER' ? [] : cscStore.pvcSlabs,
      pvcRateHistory: actor.role === 'CUSTOMER' ? [] : cscStore.pvcRateHistory,
      wholesaleShops: actor.role === 'CUSTOMER' ? [] : cscStore.wholesaleShops,
      customers: myCustomers,
      orders: myOrders,
      pvcOrders: myPvcOrders,
      grievances: myGrievances,
      paymentMethods: cscStore.paymentMethods,
      effectivePermissions: effective,
      kpis:
        actor.role === 'CUSTOMER'
          ? null
          : cscStore.getDashboardKpis(),
    });
  });

  app.get('/api/csc/dashboard-kpis', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !['ADMIN', 'MANAGER', 'STAFF'].includes(actor.role) ||
      (!hasOperatorPerm(actor, 'csc.reportView') &&
        !securityStore.hasPermission(actor, 'reports', 'VIEW'))
    ) {
      return fail(res, 'Forbidden: Admin/Operator dashboard KPIs are not available for this account.', 403);
    }
    const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate : undefined;
    const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : undefined;
    return ok(res, cscStore.getDashboardKpis({ fromDate, toDate }));
  });

  // ==========================================================================
  // 2. CATEGORIES & SERVICES + DYNAMIC RATE ENGINE (PARTS 1, 2, 3, 4)
  // ==========================================================================
  app.get('/api/csc/categories', requireAuth, (_req, res) => {
    return ok(res, cscStore.categories);
  });

  app.post('/api/csc/categories', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'services', 'ADD')) {
      return fail(res, 'Forbidden: Missing services.ADD permission to create categories.', 403);
    }
    try {
      const cat = cscStore.createCategory(req.body ?? {});
      req.app?.locals?.unifiedServicesStore?.syncFromCscCategory?.(cat);
      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'CSC_CATEGORY_CREATE',
        targetType: 'csc_category',
        targetId: cat.id,
        details: `Created CSC category '${cat.name}'.`,
        ipAddress: getClientIp(req),
      });
      return ok(res, cat, 'Category created.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to create category.', 422);
    }
  });

  app.put('/api/csc/categories/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'services', 'EDIT')) {
      return fail(res, 'Forbidden: Missing services.EDIT permission to edit categories.', 403);
    }
    try {
      const cat = cscStore.updateCategory(req.params.id, req.body ?? {});
      req.app?.locals?.unifiedServicesStore?.syncFromCscCategory?.(cat);
      return ok(res, cat, 'Category updated.');
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to update category.', 422);
    }
  });

  app.get('/api/csc/services', requireAuth, (req: AuthedRequest, res) => {
    const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';
    const moduleTag = typeof req.query.moduleTag === 'string' ? req.query.moduleTag : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const rateStatus = typeof req.query.rateStatus === 'string' ? req.query.rateStatus : 'ALL';
    const activeOnly = req.query.activeOnly === 'true';

    let list = cscStore.services;
    if (categoryId && categoryId !== 'ALL') {
      list = list.filter((s) => s.categoryId === categoryId);
    }
    if (moduleTag && moduleTag !== 'ALL') {
      list = list.filter((s) => s.moduleTag === moduleTag);
    }
    if (activeOnly) {
      list = list.filter((s) => s.active && s.availability === 'Available');
    }
    if (rateStatus === 'CONFIGURED') {
      list = list.filter((s) => s.rateConfigured);
    } else if (rateStatus === 'BLANK') {
      list = list.filter((s) => !s.rateConfigured);
    }
    if (search) {
      list = list.filter(
        (s) =>
          s.name.toLowerCase().includes(search) ||
          s.code.toLowerCase().includes(search) ||
          s.categoryName.toLowerCase().includes(search) ||
          (s.subGroup || '').toLowerCase().includes(search)
      );
    }
    return ok(res, list);
  });

  app.post('/api/csc/services', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'services', 'ADD')) {
      return fail(res, 'Forbidden: Missing services.ADD permission to create CSC services.', 403);
    }
    try {
      const svc = cscStore.createService(req.body ?? {}, actor.userId);
      req.app?.locals?.unifiedServicesStore?.syncFromCscService?.(svc, actor.userId);
      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'CSC_SERVICE_CREATE',
        targetType: 'csc_service',
        targetId: svc.id,
        details: `Created CSC service '${svc.name}' with blank initial rates.`,
        ipAddress: getClientIp(req),
      });
      return ok(res, svc, 'Service created with blank initial rate.', 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to create service.';
      return fail(res, msg, msg.includes('already exists') ? 409 : 422);
    }
  });

  app.put('/api/csc/services/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'services', 'EDIT')) {
      return fail(res, 'Forbidden: Missing services.EDIT permission to modify services.', 403);
    }
    try {
      const svc = cscStore.updateService(req.params.id, req.body ?? {}, actor.userId);
      req.app?.locals?.unifiedServicesStore?.syncFromCscService?.(svc, actor.userId);
      return ok(res, svc, 'Service updated.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to update service.';
      return fail(res, msg, msg.includes('already exists') ? 409 : 422);
    }
  });

  app.post('/api/csc/services/cleanup-duplicates', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'services', 'EDIT')) {
      return fail(res, 'Forbidden: Missing services.EDIT permission to clean up duplicate services.', 403);
    }
    const result = cscStore.deduplicateServicesByName();
    securityStore.addAuditLog({
      actorUserId: actor.userId,
      action: 'CSC_SERVICE_DEDUPE',
      targetType: 'csc_service',
      targetId: 'CATALOG',
      details: `Removed ${result.removedCount} same-name duplicate CSC service(s), kept ${result.keptCount}.`,
      ipAddress: getClientIp(req),
    });
    return ok(
      res,
      {
        ...result,
        services: cscStore.services,
      },
      `Removed ${result.removedCount} duplicate CSC service(s).`
    );
  });

  app.post('/api/csc/services/:id/duplicate', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.hasPermission(actor, 'services', 'ADD')) {
      return fail(res, 'Forbidden: Missing services.ADD permission to duplicate services.', 403);
    }
    try {
      const copy = cscStore.duplicateService(req.params.id, actor.userId);
      req.app?.locals?.unifiedServicesStore?.syncFromCscService?.(copy, actor.userId);
      return ok(res, copy, 'Service duplicated with blank rate.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to duplicate service.', 422);
    }
  });

  app.put('/api/csc/services/:id/rate', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canEditRates(actor)) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: req.headers['user-agent'] || 'Client',
        summary: `Blocked unauthorized service rate edit attempt by ${actor.userId} (${actor.role}).`,
      });
      return fail(
        res,
        'Forbidden: Only ADMIN (or an Operator explicitly granted Rate Edit permission) can configure service rates.',
        403
      );
    }
    try {
      const result = cscStore.updateServiceRate(req.params.id, req.body ?? {}, actor.userId);
      req.app?.locals?.unifiedServicesStore?.syncFromCscService?.(result.service, actor.userId);
      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'CSC_RATE_UPDATE',
        targetType: 'csc_service',
        targetId: result.service.id,
        details: `Rate updated for '${result.service.name}' -> ₹${result.service.totalAmount} (${result.service.unitType}).`,
        ipAddress: getClientIp(req),
      });
      return ok(res, result, 'Service rate updated and history recorded.');
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Invalid rate update payload.', 422);
    }
  });

  app.get('/api/csc/rate-history', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.orderCreate') &&
        !canEditRates(actor) &&
        !securityStore.hasPermission(actor, 'services', 'VIEW'))
    ) {
      return fail(res, 'Forbidden.', 403);
    }
    const serviceId = typeof req.query.serviceId === 'string' ? req.query.serviceId : '';
    const rows = serviceId
      ? cscStore.rateHistory.filter((h) => h.serviceId === serviceId)
      : cscStore.rateHistory;
    return ok(res, rows);
  });

  // ==========================================================================
  // 3. PVC CARD PRINTING MODULE (PART 5)
  // ==========================================================================
  app.get('/api/csc/pvc/card-types', requireAuth, (_req, res) => {
    return ok(res, cscStore.pvcCardTypes);
  });

  app.post('/api/csc/pvc/card-types', requireAuth, async (req: AuthedRequest, res) => {
    if (!securityStore.hasPermission(req.authUser!, 'services', 'ADD')) {
      return fail(res, 'Forbidden: Missing services.ADD permission to add card types.', 403);
    }
    try {
      const created = cscStore.createPvcCardType(req.body?.name, req.body?.description);
      let syncedService: unknown = null;
      if (erpStore) {
        const synced = erpStore.syncCustomPvcCardTypeService({
          pvcCardType: created,
          actorUserId: req.authUser!.userId,
        });
        syncedService = synced.service;
        await commitRecordRevision({
          req,
          collection: 'services',
          docId: synced.service.serviceId,
          record: synced.service as unknown as Record<string, unknown>,
          actorUserId: req.authUser!.userId,
          requireExpectedIfExisting: false,
        });
      }
      onPersistRuntime?.();
      return ok(res, { ...created, syncedService }, 'PVC Card Type added.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to add card type.', 422);
    }
  });

  app.put('/api/csc/pvc/card-types/:id', requireAuth, async (req: AuthedRequest, res) => {
    if (!securityStore.hasPermission(req.authUser!, 'services', 'EDIT')) {
      return fail(res, 'Forbidden: Missing services.EDIT permission to update card types.', 403);
    }
    try {
      const updated = cscStore.updatePvcCardType(req.params.id, req.body ?? {});
      if (erpStore) {
        const synced = erpStore.syncCustomPvcCardTypeService({
          pvcCardType: updated,
          actorUserId: req.authUser!.userId,
        });
        await commitRecordRevision({
          req,
          collection: 'services',
          docId: synced.service.serviceId,
          record: synced.service as unknown as Record<string, unknown>,
          actorUserId: req.authUser!.userId,
          requireExpectedIfExisting: false,
        });
      }
      onPersistRuntime?.();
      return ok(res, updated);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to update card type.', 422);
    }
  });

  app.get('/api/csc/pvc/slabs', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !canEditRates(actor) &&
        !securityStore.hasPermission(actor, 'services', 'VIEW'))
    ) {
      return fail(res, 'Forbidden.', 403);
    }
    const mode = typeof req.query.mode === 'string' ? req.query.mode.toUpperCase() : '';
    const slabs =
      mode === 'INDIVIDUAL' || mode === 'WHOLESALE'
        ? cscStore.pvcSlabs.filter((s) => s.mode === mode)
        : cscStore.pvcSlabs;
    return ok(res, slabs);
  });

  app.post('/api/csc/pvc/slabs', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canEditRates(actor)) {
      return fail(res, 'Only ADMIN (or Rate-Edit authorized operator) can configure PVC slabs.', 403);
    }
    try {
      const saved = cscStore.savePvcRateSlab(req.body ?? {}, actor.userId);
      return ok(res, saved, 'PVC rate slab saved.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Slab validation error.', 422);
    }
  });

  app.put('/api/csc/pvc/slabs/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!canEditRates(actor)) {
      return fail(res, 'Only ADMIN (or Rate-Edit authorized operator) can edit PVC slabs.', 403);
    }
    try {
      const saved = cscStore.savePvcRateSlab({ ...(req.body ?? {}), id: req.params.id }, actor.userId);
      return ok(res, saved, 'PVC rate slab updated.');
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Slab validation error.', 422);
    }
  });

  app.delete('/api/csc/pvc/slabs/:id', requireAuth, (req: AuthedRequest, res) => {
    if (!securityStore.hasPermission(req.authUser!, 'services', 'DELETE') && !canEditRates(req.authUser!)) {
      return fail(res, 'Forbidden: Missing services.DELETE / rate edit permission.', 403);
    }
    try {
      cscStore.deletePvcRateSlab(req.params.id, req.authUser!.userId);
      return ok(res, { deleted: true }, 'PVC rate slab deleted.');
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Slab not found.', 404);
    }
  });

  app.get('/api/csc/pvc/rate-history', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !canEditRates(actor) &&
        !securityStore.hasPermission(actor, 'services', 'VIEW'))
    ) {
      return fail(res, 'Forbidden.', 403);
    }
    return ok(res, cscStore.pvcRateHistory);
  });

  app.post('/api/csc/pvc/quote', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') && !canEditRates(actor)) {
      return fail(res, 'Forbidden: missing csc.pvcOrderEntry permission.', 403);
    }
    try {
      const mode = req.body?.mode === 'WHOLESALE' ? 'WHOLESALE' : 'INDIVIDUAL';
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      if (items.length === 0) return fail(res, 'At least one PVC item is required.', 422);
      const quote = cscStore.quotePvcOrder({
        mode,
        items,
        shopId: typeof req.body?.shopId === 'string' ? req.body.shopId : undefined,
        discountType: req.body?.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
        discountValue: req.body?.discountValue !== undefined ? Number(req.body.discountValue) : undefined,
        discountAmount: req.body?.discountAmount !== undefined ? Number(req.body.discountAmount) : undefined,
        maxDiscountPercent: phase03Store?.globalConfig?.maxDiscountPercent,
      } as Parameters<CscStore['quotePvcOrder']>[0]);
      return ok(res, quote);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to quote PVC order.', 422);
    }
  });

  app.post('/api/csc/pvc/quote-lines', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!securityStore.hasPermission(actor, 'applications', 'ADD') &&
        !securityStore.hasPermission(actor, 'applications', 'VIEW') &&
        !hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !canEditRates(actor))
    ) {
      return fail(res, 'Forbidden: missing application or PVC quote permission.', 403);
    }
    try {
      const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
      const lines = rawLines
        .map((line: { serviceId?: string; quantity?: number }) => ({
          serviceId: String(line?.serviceId || '').trim(),
          quantity: Number(line?.quantity ?? 1),
        }))
        .filter((line: { serviceId: string }) => Boolean(line.serviceId));

      const quote = cscStore.quotePvcLinesForApplication({
        erpServices: erpStore?.services ?? [],
        customerId: typeof req.body?.customerId === 'string' ? req.body.customerId : undefined,
        lines,
        shopId: typeof req.body?.shopId === 'string' ? req.body.shopId : undefined,
        discountType: req.body?.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
        discountValue: req.body?.discountValue !== undefined ? Number(req.body.discountValue) : undefined,
        discountAmount: req.body?.discountAmount !== undefined ? Number(req.body.discountAmount) : undefined,
        maxDiscountPercent: phase03Store?.globalConfig?.maxDiscountPercent,
      });
      return ok(res, quote);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to quote PVC lines.', 422);
    }
  });

  app.get('/api/csc/pvc/approved-shops', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!securityStore.hasPermission(actor, 'applications', 'ADD') &&
        !securityStore.hasPermission(actor, 'applications', 'VIEW') &&
        !hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !canEditRates(actor) &&
        !hasOperatorPerm(actor, 'csc.reportView'))
    ) {
      return fail(res, 'Forbidden: missing wholesale shop view permission.', 403);
    }
    const approvedShops = cscStore.wholesaleShops.filter(
      (s) => s.active && (s.approvalStatus || 'Approved') === 'Approved'
    );
    return ok(res, approvedShops);
  });

  app.get('/api/csc/pvc/shops', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !canEditRates(actor) &&
        !hasOperatorPerm(actor, 'csc.reportView'))
    ) {
      return fail(res, 'Forbidden: missing wholesale shop view permission.', 403);
    }
    return ok(res, cscStore.wholesaleShops);
  });

  app.post('/api/csc/pvc/shops', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.pvcOrderEntry')) {
      return fail(res, 'Forbidden: missing csc.pvcOrderEntry permission.', 403);
    }
    try {
      const body = { ...(req.body ?? {}) };
      if (!canEditRates(actor)) {
        delete body.customRatePerCard;
        body.approvalStatus = 'Pending';
      }
      const shop = cscStore.createWholesaleShop(body);
      return ok(res, shop, 'Wholesale shop registered.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to register shop.', 422);
    }
  });

  app.put('/api/csc/pvc/shops/:id', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') && !canEditRates(actor)) {
      return fail(res, 'Forbidden: missing csc.pvcOrderEntry or rate edit permission.', 403);
    }
    const body = req.body ?? {};
    const touchesRateOrApproval =
      body.customRatePerCard !== undefined || body.approvalStatus !== undefined;
    if (touchesRateOrApproval && !canEditRates(actor)) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getClientIp(req),
        deviceInfo: req.headers['user-agent'] || 'Client',
        summary: `Blocked unauthorized wholesale shop rate/approval change by ${actor.userId} (${actor.role}).`,
      });
      return fail(res, 'Forbidden: Rate Edit permission required to set wholesale custom rates or approval status.', 403);
    }
    try {
      return ok(res, cscStore.updateWholesaleShop(req.params.id, body, actor.userId));
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to update shop.', 422);
    }
  });

  app.get('/api/csc/pvc/shops/:id/profile', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !canEditRates(actor) &&
        !hasOperatorPerm(actor, 'csc.reportView'))
    ) {
      return fail(res, 'Forbidden.', 403);
    }
    try {
      return ok(res, cscStore.getWholesaleShopProfile(req.params.id));
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Shop not found.', 404);
    }
  });

  app.get('/api/csc/pvc/customers/profiles', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !hasOperatorPerm(actor, 'csc.customerSearch') &&
        !hasOperatorPerm(actor, 'csc.reportView'))
    ) {
      return fail(res, 'Forbidden.', 403);
    }
    return ok(res, cscStore.getPvcCustomerProfiles());
  });

  app.get('/api/csc/pvc/reports', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!hasOperatorPerm(actor, 'csc.reportView') &&
        !securityStore.hasReportPermission(actor, 'report.view') &&
        !securityStore.hasPermission(actor, 'reports', 'VIEW'))
    ) {
      return fail(res, 'Forbidden: missing report view permission.', 403);
    }
    const reportKey = (typeof req.query.reportKey === 'string'
      ? req.query.reportKey
      : 'daily-summary') as import('../shared/cscTypes.js').PvcReportKey;
    const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate : undefined;
    const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : undefined;
    const mode = typeof req.query.mode === 'string' ? req.query.mode : undefined;
    return ok(res, cscStore.getPvcReport(reportKey, { fromDate, toDate, mode }));
  });

  app.get('/api/csc/pvc/orders', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      return ok(
        res,
        cscStore.pvcOrders.filter(
          (o) => o.customerId === cust?.customerId || (actor.mobile && o.mobile === actor.mobile)
        )
      );
    }
    if (
      !hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
      !hasOperatorPerm(actor, 'csc.receiptPrint') &&
      !hasOperatorPerm(actor, 'csc.reportView')
    ) {
      return fail(res, 'Forbidden: missing PVC order view permission.', 403);
    }
    return ok(res, cscStore.pvcOrders);
  });

  app.post('/api/csc/pvc/orders', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.pvcOrderEntry')) {
      return fail(res, 'Forbidden: missing csc.pvcOrderEntry permission.', 403);
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedCustomerId = sanitizeText(String(body.customerId || '')).trim();
    const requestedParentRef = sanitizeText(
      String(body.parentApplicationId || body.parentApplicationNo || '')
    ).trim();

    if (!requestedCustomerId) {
      return fail(res, 'Existing active customerId is required to create a PVC order.', 422);
    }
    if (!requestedParentRef) {
      return fail(
        res,
        'Direct PVC order creation is disabled. PVC orders must be linked to an ERP Service Application (parentApplicationId is required).',
        422
      );
    }

    let resolvedCustomerName = sanitizeText(String(body.customerName || ''));
    let resolvedMobile = sanitizeText(String(body.mobile || ''));
    let resolvedAddress = sanitizeText(String(body.address || ''));
    let resolvedParentAppId = requestedParentRef;
    let resolvedParentAppNo = sanitizeText(String(body.parentApplicationNo || '')).trim();

    if (erpStore) {
      const cust = erpStore.customers.find(
        (c) => !c.deletedAt && !c.isArchived && c.customerId === requestedCustomerId
      );
      if (!cust) {
        return fail(res, `Customer "${requestedCustomerId}" not found or inactive.`, 422);
      }
      const parentApp = erpStore.applications.find(
        (a) =>
          !a.archivedAt &&
          (a.applicationNo === requestedParentRef || String(a.id) === requestedParentRef)
      );
      if (!parentApp) {
        return fail(res, `Parent ERP application "${requestedParentRef}" not found.`, 422);
      }
      if (parentApp.customerId !== cust.customerId) {
        return fail(
          res,
          `Parent ERP application ${parentApp.applicationNo} belongs to customer ${parentApp.customerId}, not ${cust.customerId}.`,
          422
        );
      }
      if (parentApp.status === 'Cancelled' || parentApp.status === 'Rejected') {
        return fail(
          res,
          `Cannot link PVC order to ${parentApp.status} application ${parentApp.applicationNo}.`,
          422
        );
      }
      resolvedParentAppId = String(parentApp.id);
      resolvedParentAppNo = parentApp.applicationNo;
      resolvedCustomerName = resolvedCustomerName || cust.fullName;
      resolvedMobile = resolvedMobile || cust.mobile;
      resolvedAddress = resolvedAddress || cust.presentAddress || cust.village;
    }

    const prevCscSnap = fastCloneSnapshotValue(cscStore.exportSnapshot());
    try {
      const { duplicate, result: order } = await executeIdempotentMutation({
        req,
        res,
        scope: 'csc:pvc:orders:create',
        actorUserId: actor.userId,
        lockKey: 'csc:pvc:orders:create',
        run: async () => {
          const created = cscStore.createPvcOrder(
            {
              ...(body as Parameters<CscStore['createPvcOrder']>[0]),
              customerId: requestedCustomerId,
              customerName: resolvedCustomerName,
              mobile: resolvedMobile,
              address: resolvedAddress,
              parentApplicationId: resolvedParentAppId,
              parentApplicationNo: resolvedParentAppNo || resolvedParentAppId,
              maxDiscountPercent: phase03Store?.globalConfig?.maxDiscountPercent,
            },
            actor
          );
          await commitRecordRevision({
            req,
            collection: 'pvcOrders',
            docId: created.orderId || String(created.id),
            record: created as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
            requireExpectedIfExisting: false,
          });
          return created;
        },
      });
      if (duplicate) {
        return ok(res, order, 'PVC order already created (idempotent replay).', 200);
      }
      onPersistRuntime?.();
      return ok(res, order, 'PVC order created.', 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        cscStore.hydrateSnapshot(prevCscSnap);
      }
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode);
      }
      return fail(res, err instanceof Error ? err.message : 'Unable to create PVC order.', 422);
    }
  });

  app.get('/api/csc/pvc/orders/:orderId/invoice', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    try {
      const payload = cscStore.getPvcInvoicePayload(req.params.orderId);
      if (actor.role === 'CUSTOMER') {
        const cust = resolveCustomerForPortal(actor);
        if (
          payload.receipt.customerId !== cust?.customerId &&
          payload.receipt.mobile !== actor.mobile
        ) {
          return fail(res, 'Forbidden: customers can only view their own PVC invoices.', 403);
        }
      } else if (
        !hasOperatorPerm(actor, 'csc.pvcOrderEntry') &&
        !hasOperatorPerm(actor, 'csc.receiptPrint') &&
        !hasOperatorPerm(actor, 'csc.reportView')
      ) {
        return fail(res, 'Forbidden: missing PVC invoice print/view permission.', 403);
      }
      return ok(res, payload, 'PVC A4 Invoice prepared.');
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'PVC order not found.', 404);
    }
  });

  app.post('/api/csc/pvc/orders/:id/payments', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.paymentEntry')) {
      return fail(res, 'Forbidden: missing csc.paymentEntry permission.', 403);
    }
    const prevCscSnap = fastCloneSnapshotValue(cscStore.exportSnapshot());
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `csc:pvc:orders:payment:${req.params.id}`,
        actorUserId: actor.userId,
        lockKey: `csc:pvc:orders:payment:${req.params.id}`,
        run: async () => {
          const collected = cscStore.collectPvcPayment(req.params.id, req.body ?? {}, actor);
          const glVoucher = financeStore
            ? financeStore.syncPvcPaymentToGl(
                collected.order.orderId,
                collected.receipt.receiptNumber,
                actor.userId
              )
            : null;
          await commitRecordRevisionsAtomic({
            req,
            actorUserId: actor.userId,
            entries: [
              {
                collection: 'pvcOrders',
                docId: collected.order.orderId || String(collected.order.id),
                record: collected.order as unknown as Record<string, unknown>,
              },
              ...(glVoucher
                ? [
                    {
                      collection: 'vouchers',
                      docId: glVoucher.voucherNo,
                      record: glVoucher as unknown as Record<string, unknown>,
                      requireExpectedIfExisting: false,
                    },
                  ]
                : []),
            ],
          });
          return collected;
        },
      });
      if (duplicate) {
        return ok(res, result, 'PVC payment already recorded (idempotent replay).', 200);
      }
      onPersistRuntime?.();
      return ok(res, result, 'PVC payment recorded.', 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        cscStore.hydrateSnapshot(prevCscSnap);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode);
      }
      return fail(res, err instanceof Error ? err.message : 'Payment error.', 422);
    }
  });

  app.patch('/api/csc/pvc/orders/:id/delivery', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.statusUpdate')) {
      return fail(res, 'Forbidden: missing csc.statusUpdate permission.', 403);
    }
    const prevCscSnap = fastCloneSnapshotValue(cscStore.exportSnapshot());
    const prevFinSnap = financeStore ? fastCloneSnapshotValue(financeStore.exportSnapshot()) : null;
    try {
      const updated = cscStore.updatePvcDeliveryStatus(req.params.id, req.body?.deliveryStatus);
      const reversedVouchers =
        updated.deliveryStatus === 'Cancelled' && financeStore
          ? financeStore.reversePvcOrderGl(
              updated.orderId,
              sanitizeText(String(req.body?.reason || 'PVC Order Cancelled')),
              actor.userId
            )
          : [];
      await commitRecordRevisionsAtomic({
        req,
        actorUserId: actor.userId,
        entries: [
          {
            collection: 'pvcOrders',
            docId: updated.orderId || String(updated.id),
            record: updated as unknown as Record<string, unknown>,
          },
          ...reversedVouchers.map((rv) => ({
            collection: 'vouchers' as const,
            docId: rv.voucherNo,
            record: rv as unknown as Record<string, unknown>,
            requireExpectedIfExisting: false,
          })),
        ],
      });
      onPersistRuntime?.();
      return ok(res, updated);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        cscStore.hydrateSnapshot(prevCscSnap);
        if (financeStore && prevFinSnap) {
          financeStore.hydrateSnapshot(prevFinSnap);
        }
      }
      return fail(res, err instanceof Error ? err.message : 'Unable to update delivery.', 422);
    }
  });

  // ==========================================================================
  // 4. CUSTOMERS DIRECTORY + PORTAL REGISTRATION (PART 6 & PART 8)
  // ==========================================================================
  app.get('/api/csc/customers', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      return ok(res, cust ? [cust] : []);
    }
    if (!hasOperatorPerm(actor, 'csc.customerSearch') && !hasOperatorPerm(actor, 'csc.customerReg') && !hasOperatorPerm(actor, 'csc.reportView')) {
      return fail(res, 'Forbidden: missing customer search permission.', 403);
    }
    return ok(res, cscStore.customers);
  });

  app.post('/api/csc/customers', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.customerReg')) {
      return fail(res, 'Forbidden: missing csc.customerReg permission.', 403);
    }
    const prevCscSnap = structuredClone(cscStore.exportSnapshot());
    try {
      const b = req.body ?? {};
      const { duplicate, result: cust } = await executeIdempotentMutation({
        req,
        res,
        scope: 'csc:customers:upsert',
        actorUserId: actor.userId,
        lockKey: `csc:customers:${String(b.customerId || b.mobile || 'create')}`,
        run: async () => {
          const existing = b.customerId
            ? cscStore.customers.find((c) => c.customerId === b.customerId)
            : undefined;
          if (
            existing &&
            (existing.referralLocked || existing.referredByCustomerId) &&
            (b.referredByCustomerId !== undefined || b.referredByCode !== undefined || b.referralLocked === false)
          ) {
            throw new FirestorePersistenceError(
              'Referral attribution is permanently locked after registration and cannot be changed manually.',
              403,
              'REFERRAL_LOCKED'
            );
          }

          let referredByCustomerId: string | undefined;
          let referredByCode: string | undefined;
          if (erpStore && !existing && (b.referredByCode || b.referralCodeUsed)) {
            const refCheck = validateAndBindReferralForNewCustomer({
              erp: erpStore,
              referredByCode: String(b.referredByCode || b.referralCodeUsed),
              mobile: String(b.mobile || ''),
              email: b.email ? String(b.email) : undefined,
            });
            if (!refCheck.valid) {
              throw new Error(refCheck.error || 'Invalid referral code.');
            }
            referredByCustomerId = refCheck.referrer?.customerId;
            referredByCode = refCheck.referralCodeUsed;
          }

          const reqArea = normalizeBlockAreaType(b.areaType);
          const reqBlockId = String(b.blockMunicipalityId ?? '').trim();
          const reqBlockName = sanitizeBlockMunicipalityName(
            b.blockOrMunicipality ?? b.blockMunicipality ?? ''
          );
          let resolvedBlockPatch: {
            areaType?: 'Rural' | 'Urban';
            blockMunicipalityId?: string;
            blockOrMunicipality?: string;
          } = {};
          if (reqBlockId || reqBlockName) {
            const matched = resolveBlockMunicipalityRecord(
              phase03Store?.blockMunicipalityMaster ?? [],
              {
                blockMunicipalityId: reqBlockId,
                blockMunicipality: reqBlockName,
                areaType: reqArea,
              }
            );
            if (matched) {
              if (matched.status !== 'Active' && matched.id !== existing?.blockMunicipalityId) {
                throw new Error(
                  `"${matched.name}" is inactive. Please choose an active Block / Municipality.`
                );
              }
              if (reqArea && matched.areaType !== reqArea) {
                throw new Error(
                  `"${matched.name}" belongs to ${matched.areaType}, not ${reqArea}.`
                );
              }
              resolvedBlockPatch = {
                areaType: matched.areaType,
                blockMunicipalityId: matched.id,
                blockOrMunicipality: matched.name,
              };
            } else {
              resolvedBlockPatch = {
                ...(reqArea ? { areaType: reqArea } : {}),
                ...(reqBlockId ? { blockMunicipalityId: reqBlockId } : {}),
                ...(reqBlockName ? { blockOrMunicipality: reqBlockName } : {}),
              };
            }
          } else if (reqArea) {
            resolvedBlockPatch = { areaType: reqArea };
          }

          const savedCust = cscStore.upsertCustomer({
            ...b,
            ...resolvedBlockPatch,
            referredByCustomerId,
            referredByCode,
            referralLocked: Boolean(referredByCustomerId),
          });
          if (erpStore) {
            findOrSyncErpCustomer(savedCust, actor.userId);
          }
          await commitRecordRevision({
            req,
            collection: 'erp_customers',
            docId: `CSC-${String(savedCust.customerId)}`,
            record: { ...(savedCust as unknown as Record<string, unknown>), _cscExtended: true },
            actorUserId: actor.userId,
            requireExpectedIfExisting: Boolean(existing),
          });
          return savedCust;
        },
      });
      if (duplicate) {
        return ok(res, cust, 'Customer profile already saved (idempotent replay).', 200);
      }
      onPersistRuntime?.();
      return ok(res, cust, 'Customer profile saved.', 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        cscStore.hydrateSnapshot(prevCscSnap);
      }
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode);
      }
      return fail(res, err instanceof Error ? err.message : 'Customer save error.', 422);
    }
  });

  app.post('/api/csc/customers/:customerId/portal-account', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'UNAUTHORIZED_ACCESS',
      result: 'BLOCKED',
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
      summary: `Blocked attempt by ${actor.userId} to provision disabled CUSTOMER portal login for ${req.params.customerId}.`,
    });
    return fail(
      res,
      'Customer portal login provisioning is disabled under the three-role security architecture (ADMIN, MANAGER, STAFF). Manage customers strictly as CRM business records via /api/csc/customers.',
      403
    );
  });

  // ==========================================================================
  // 5. CSC SERVICE ORDERS, 17-STATUS UPDATES, PAYMENTS & RECEIPTS (PART 8, 12)
  // ==========================================================================
  app.get('/api/csc/orders', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      return ok(
        res,
        cscStore.orders.filter(
          (o) => o.customerId === cust?.customerId || (actor.mobile && o.mobile === actor.mobile)
        )
      );
    }
    if (
      !hasOperatorPerm(actor, 'csc.orderCreate') &&
      !hasOperatorPerm(actor, 'csc.appEntry') &&
      !hasOperatorPerm(actor, 'csc.statusUpdate') &&
      !hasOperatorPerm(actor, 'csc.receiptPrint') &&
      !hasOperatorPerm(actor, 'csc.reportView')
    ) {
      return fail(res, 'Forbidden: missing CSC order view permission.', 403);
    }
    const moduleTag = typeof req.query.moduleTag === 'string' ? req.query.moduleTag : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    let list = cscStore.orders;
    if (moduleTag && moduleTag !== 'ALL') {
      list = list.filter((o) => o.moduleTag === moduleTag);
    }
    if (status && status !== 'ALL') {
      list = list.filter((o) => o.applicationStatus === status);
    }
    return ok(res, list);
  });

  app.post('/api/csc/orders', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.orderCreate') && !hasOperatorPerm(actor, 'csc.appEntry')) {
      return fail(res, 'Forbidden: missing csc.orderCreate / csc.appEntry permission.', 403);
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    for (const item of items) {
      if (item?.serviceId) {
        const svcCheck = securityStore.canExecuteServiceOrder(actor, String(item.serviceId), 'EXECUTE');
        if (!svcCheck.allowed) {
          securityStore.addSecurityLog({
            actorUserId: actor.userId,
            eventType: 'UNAUTHORIZED_ACCESS',
            result: 'BLOCKED',
            ipAddress: getClientIp(req),
            deviceInfo: 'CSC Order Execution',
            summary: `Blocked ${actor.role} ${actor.userId} executing CSC service ${item.serviceId}: ${svcCheck.reason}`,
          });
          return fail(res, `Forbidden: ${svcCheck.reason}`, 403);
        }
      }
    }
    const prevCscSnap = structuredClone(cscStore.exportSnapshot());
    try {
      const b = req.body ?? {};
      const { duplicate, result: order } = await executeIdempotentMutation({
        req,
        res,
        scope: 'csc:orders:create',
        actorUserId: actor.userId,
        lockKey: `csc:orders:create:${String(b.customerId || b.mobile || 'walkin')}`,
        run: async () => {
          let rewardPreview:
            | {
                scratchDiscountAmount: number;
                referralDiscountAmount: number;
                totalRewardDiscountAmount: number;
                rewardsConsentGranted?: boolean;
              }
            | undefined;

          if (erpStore && Array.isArray(items) && items.length > 0) {
            let totalSvc = 0;
            let totalGov = 0;
            const svcIds: string[] = [];
            for (const line of items) {
              const svc = cscStore.services.find((s) => s.id === line.serviceId || s.code === line.serviceId);
              if (svc && svc.serviceCharge !== null && svc.govtFee !== null) {
                const qty = Math.max(1, Math.floor(Number(line.quantity ?? 1)));
                totalSvc += svc.serviceCharge * qty;
                totalGov += svc.govtFee * qty;
                svcIds.push(svc.id);
              }
            }
            const cscCust = b.customerId
              ? cscStore.customers.find((c) => c.customerId === b.customerId)
              : b.mobile
              ? cscStore.customers.find((c) => norm10(c.mobile) === norm10(String(b.mobile)))
              : undefined;
            const erpCust = cscCust ? findOrSyncErpCustomer(cscCust, actor.userId) : undefined;
            if (erpCust && totalSvc + totalGov > 0) {
              const prev = previewInvoiceRewards(erpStore, {
                customerId: erpCust.customerId,
                serviceChargeAmount: totalSvc,
                govtFeeAmount: totalGov,
                otherChargesAmount: 0,
                manualDiscountValue: b.discountType === 'PERCENT'
                  ? Math.round((((totalSvc + totalGov) * Math.min(100, Math.max(0, Number(b.discountValue || 0)))) / 100) * 100) / 100
                  : Math.max(0, Number(b.discountAmount ?? b.discountValue ?? 0)),
                manualDiscountType: b.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
                serviceIds: svcIds,
                useScratchReward: b.applyScratchRewards !== undefined ? Boolean(b.applyScratchRewards) : undefined,
                useReferralReward: b.applyReferralRewards !== undefined ? Boolean(b.applyReferralRewards) : undefined,
              });
              rewardPreview = {
                scratchDiscountAmount: prev.scratchDiscountAmount,
                referralDiscountAmount: prev.referralDiscountAmount,
                totalRewardDiscountAmount: prev.totalRewardDiscountAmount,
                rewardsConsentGranted: b.rewardsConsentGranted !== undefined ? Boolean(b.rewardsConsentGranted) : true,
              };
            }
          }

          const reqArea = normalizeBlockAreaType(b.areaType);
          const reqBlockId = String(b.blockMunicipalityId ?? '').trim();
          const reqBlockName = sanitizeBlockMunicipalityName(
            b.blockOrMunicipality ?? b.blockMunicipality ?? ''
          );
          let resolvedOrderBlockPatch: {
            areaType?: 'Rural' | 'Urban';
            blockMunicipalityId?: string;
            blockOrMunicipality?: string;
          } = {};
          if (reqBlockId || reqBlockName) {
            const matched = resolveBlockMunicipalityRecord(
              phase03Store?.blockMunicipalityMaster ?? [],
              {
                blockMunicipalityId: reqBlockId,
                blockMunicipality: reqBlockName,
                areaType: reqArea,
              }
            );
            if (matched) {
              if (matched.status !== 'Active') {
                throw new Error(
                  `"${matched.name}" is inactive. Please choose an active Block / Municipality.`
                );
              }
              if (reqArea && matched.areaType !== reqArea) {
                throw new Error(
                  `"${matched.name}" belongs to ${matched.areaType}, not ${reqArea}.`
                );
              }
              resolvedOrderBlockPatch = {
                areaType: matched.areaType,
                blockMunicipalityId: matched.id,
                blockOrMunicipality: matched.name,
              };
            } else {
              resolvedOrderBlockPatch = {
                ...(reqArea ? { areaType: reqArea } : {}),
                ...(reqBlockId ? { blockMunicipalityId: reqBlockId } : {}),
                ...(reqBlockName ? { blockOrMunicipality: reqBlockName } : {}),
              };
            }
          } else if (reqArea) {
            resolvedOrderBlockPatch = { areaType: reqArea };
          }

          const createdOrder = cscStore.createCscOrder(
            {
              ...b,
              ...resolvedOrderBlockPatch,
              maxDiscountPercent: phase03Store?.globalConfig?.maxDiscountPercent,
              rewardPreview,
            },
            actor
          );

          await commitRecordRevision({
            req,
            collection: 'cscOrders',
            docId: createdOrder.orderId,
            record: createdOrder as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
            requireExpectedIfExisting: false,
          });
          const prevRedeemedApplied = Boolean(createdOrder.rewardsRedeemedApplied);
          await resolveCscOrderRewardsHooks(createdOrder, actor.userId, createdOrder.payments[0]?.receiptNumber);
          if (!prevRedeemedApplied && createdOrder.rewardsRedeemedApplied) {
            await commitRecordRevision({
              req,
              collection: 'cscOrders',
              docId: createdOrder.orderId,
              record: createdOrder as unknown as Record<string, unknown>,
              actorUserId: actor.userId,
            });
          }
          return createdOrder;
        },
      });

      if (duplicate) {
        return ok(res, order, 'CSC Order already created (idempotent replay).', 200);
      }

      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'CSC_ORDER_CREATE',
        targetType: 'csc_order',
        targetId: order.orderId,
        details: `Created CSC order ${order.orderId} for ${order.customerName} (₹${order.totalAmount}).`,
        ipAddress: getClientIp(req),
      });
      if (phase03Store && order.mobile) {
        void sendFast2SmsTemplateMessage({
          mobile: order.mobile,
          purpose: 'SERVICE_REQUEST',
          variables: [order.orderId, order.customerName],
          fallbackText: `Dear ${order.customerName}, service request ${order.orderId} registered at MUN COMPUTER.`,
          runtimeConfig: phase03Store.getSmsGatewayConfig(),
        }).catch((err) => {
          console.warn('[Fast2SMS Warning] csc order create SMS:', err instanceof Error ? err.message : 'SMS send failed');
        });
      }
      onPersistRuntime?.();
      return ok(res, order, 'CSC Order created.', 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        cscStore.hydrateSnapshot(prevCscSnap);
      }
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode);
      }
      return fail(res, err instanceof Error ? err.message : 'Unable to create CSC order.', 422);
    }
  });

  app.patch('/api/csc/orders/:orderId/status', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.statusUpdate')) {
      return fail(res, 'Forbidden: missing csc.statusUpdate permission.', 403);
    }
    return withOperationLock(`csc:orders:status:${req.params.orderId}`, async () => {
      const prevCscSnap = structuredClone(cscStore.exportSnapshot());
      try {
        const updated = cscStore.updateOrderStatus(
          req.params.orderId,
          req.body?.status,
          actor.userId,
          req.body?.remarks,
          req.body?.ekycStatus,
          req.body?.externalAckNo
        );
        await commitRecordRevision({
          req,
          collection: 'cscOrders',
          docId: updated.orderId,
          record: updated as unknown as Record<string, unknown>,
          actorUserId: actor.userId,
        });
        if (erpStore && (updated.applicationStatus === 'Cancelled' || updated.applicationStatus === 'Rejected')) {
          await reverseRewardsForInvoice(erpStore, {
            invoiceRef: updated.orderId,
            reason: `CSC Order moved to ${updated.applicationStatus}`,
            actorUserId: actor.userId,
          });
        }
        if (
          phase03Store &&
          updated.mobile &&
          (updated.applicationStatus === 'Completed' ||
            updated.applicationStatus === 'Delivered' ||
            updated.applicationStatus === 'Approved')
        ) {
          void sendFast2SmsTemplateMessage({
            mobile: updated.mobile,
            purpose: 'TASK_COMPLETED',
            variables: [updated.orderId, updated.applicationStatus],
            fallbackText: `Dear ${updated.customerName}, your CSC order ${updated.orderId} is ${updated.applicationStatus} at MUN COMPUTER.`,
            runtimeConfig: phase03Store.getSmsGatewayConfig(),
          }).catch((err) => {
            console.warn('[Fast2SMS Warning] csc order status SMS:', err instanceof Error ? err.message : 'SMS send failed');
          });
        }
        onPersistRuntime?.();
        return ok(res, updated, `Order moved to '${updated.applicationStatus}'.`);
      } catch (err) {
        if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
          cscStore.hydrateSnapshot(prevCscSnap);
        }
        if (err instanceof FirestorePersistenceError) {
          return fail(res, err.message, err.statusCode);
        }
        return fail(res, err instanceof Error ? err.message : 'Unable to update status.', 422);
      }
    });
  });

  app.post('/api/csc/orders/:orderId/payments', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!hasOperatorPerm(actor, 'csc.paymentEntry')) {
      return fail(res, 'Forbidden: missing csc.paymentEntry permission.', 403);
    }
    const existingOrder = cscStore.orders.find(
      (o) => o.orderId === req.params.orderId || o.id === req.params.orderId
    );
    const prevOrderSnap = existingOrder ? structuredClone(existingOrder) : null;
    const prevErpSnap = erpStore ? structuredClone(erpStore.exportSnapshot()) : null;
    try {
      const { duplicate, result } = await executeIdempotentMutation({
        req,
        res,
        scope: `csc:orders:payment:${req.params.orderId}`,
        actorUserId: actor.userId,
        lockKey: `csc:orders:payment:${req.params.orderId}`,
        run: async () => {
          const collected = cscStore.collectOrderPayment(req.params.orderId, req.body ?? {}, actor);
          await commitRecordRevision({
            req,
            collection: 'cscOrders',
            docId: collected.order.orderId,
            record: collected.order as unknown as Record<string, unknown>,
            actorUserId: actor.userId,
          });
          if (erpStore) {
            if (collected.order.paymentStatus === 'Refunded') {
              await reverseRewardsForInvoice(erpStore, {
                invoiceRef: collected.order.orderId,
                reason: `CSC Order payment refunded (${collected.receipt.receiptNumber})`,
                actorUserId: actor.userId,
              });
            } else if (collected.order.paymentStatus === 'Paid') {
              const prevRedeemedApplied = Boolean(collected.order.rewardsRedeemedApplied);
              await resolveCscOrderRewardsHooks(
                collected.order,
                actor.userId,
                collected.receipt.receiptNumber
              );
              if (!prevRedeemedApplied && collected.order.rewardsRedeemedApplied) {
                await commitRecordRevision({
                  req,
                  collection: 'cscOrders',
                  docId: collected.order.orderId,
                  record: collected.order as unknown as Record<string, unknown>,
                  actorUserId: actor.userId,
                });
              }
            }
          }
          return collected;
        },
      });
      if (duplicate) {
        return ok(res, result, 'Order payment already recorded (idempotent replay).', 200);
      }
      if (phase03Store && result.order?.mobile) {
        const paidAmt = Number(req.body?.amount ?? result.order.totalPaid ?? 0);
        void sendFast2SmsTemplateMessage({
          mobile: result.order.mobile,
          purpose: 'PAYMENT_RECEIVED',
          variables: [String(paidAmt), result.order.orderId],
          fallbackText: `MUN COMPUTER: Payment of Rs.${paidAmt} received for CSC order ${result.order.orderId}.`,
          runtimeConfig: phase03Store.getSmsGatewayConfig(),
        }).catch((err) => {
          console.warn('[Fast2SMS Warning] csc payment SMS:', err instanceof Error ? err.message : 'SMS send failed');
        });
      }
      onPersistRuntime?.();
      return ok(res, result, 'Order payment updated.', 201);
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (existingOrder && prevOrderSnap) {
          Object.assign(existingOrder, prevOrderSnap);
        }
        if (erpStore && prevErpSnap) {
          erpStore.hydrateSnapshot(prevErpSnap);
        }
      }
      if (err instanceof FirestorePersistenceError) {
        return fail(res, err.message, err.statusCode);
      }
      return fail(res, err instanceof Error ? err.message : 'Payment error.', 422);
    }
  });

  // ==========================================================================
  // 6. PRIVATE DOCUMENTS VAULT (PART 10)
  // ==========================================================================
  app.get('/api/csc/documents', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      return ok(
        res,
        cscStore.documents.filter((d) => cust && d.customerId === cust.customerId)
      );
    }
    if (!hasOperatorPerm(actor, 'csc.docUpload') && !hasOperatorPerm(actor, 'csc.reportView')) {
      return fail(res, 'Forbidden: missing document view permission.', 403);
    }
    const customerId = typeof req.query.customerId === 'string' ? req.query.customerId : '';
    const orderId = typeof req.query.orderId === 'string' ? req.query.orderId : '';
    let list = cscStore.documents;
    if (customerId) list = list.filter((d) => d.customerId === customerId);
    if (orderId) list = list.filter((d) => d.orderId === orderId);
    return ok(res, list);
  });

  app.post('/api/csc/documents', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const rawBody = req.body ?? {};
    const requestedCustomerId = typeof rawBody.customerId === 'string' ? rawBody.customerId.trim() : '';
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      if (!cust || !requestedCustomerId || requestedCustomerId !== cust.customerId) {
        return fail(res, 'Forbidden: customers can only upload documents to their own profile.', 403);
      }
      if (typeof rawBody.storagePath === 'string' && rawBody.storagePath.trim()) {
        const sp = rawBody.storagePath.trim();
        const allowedPrefixes = [
          `csc-documents/${cust.customerId}/`,
          `cscDocuments/${cust.customerId}/`,
          `customers/${cust.customerId}/`,
        ];
        if (!allowedPrefixes.some((p) => sp.startsWith(p))) {
          return fail(res, 'Forbidden: storagePath must stay inside your own customer folder.', 403);
        }
      }
    } else if (!hasOperatorPerm(actor, 'csc.docUpload')) {
      return fail(res, 'Forbidden: missing csc.docUpload permission.', 403);
    }

    // SL-19: Verify linked orderId / grievanceId belongs to the declared customerId (blocks cross-customer injection)
    if (typeof rawBody.orderId === 'string' && rawBody.orderId.trim()) {
      const ord = cscStore.orders.find((o) => o.orderId === rawBody.orderId.trim());
      if (!ord) {
        return fail(res, 'Linked CSC order not found.', 404);
      }
      if (requestedCustomerId && ord.customerId !== requestedCustomerId) {
        return fail(res, 'Forbidden: cannot attach document to another customer order.', 403);
      }
    }
    if (typeof rawBody.grievanceId === 'string' && rawBody.grievanceId.trim()) {
      const grv = cscStore.grievances.find((g) => g.internalTrackingId === rawBody.grievanceId.trim());
      if (!grv) {
        return fail(res, 'Linked grievance record not found.', 404);
      }
      if (requestedCustomerId && grv.customerId && grv.customerId !== requestedCustomerId) {
        return fail(res, 'Forbidden: cannot attach document to another customer grievance.', 403);
      }
    }

    const rawBase64 = String(rawBody.contentBase64 ?? '').replace(/^data:[^;]+;base64,/, '').trim();
    const docBody = { ...rawBody } as Record<string, unknown>;
    delete docBody.contentBase64;
    if (rawBase64.length > 0) {
      if (!isFirebaseStorageInitialized()) {
        return res.status(503).json({
          success: false,
          message:
            'Binary or Base64 uploads are disabled because Firebase Storage is not enabled (STORAGE_NOT_ENABLED). Record file metadata only.',
          data: { code: 'STORAGE_NOT_ENABLED' },
          meta: { timestamp: new Date().toISOString() },
        });
      }
      const buffer = Buffer.from(rawBase64, 'base64');
      if (buffer.length <= 0 || buffer.length > MAX_DOCUMENT_STORAGE_BYTES) {
        return fail(res, 'Document size must be between 1 byte and 10 MB.', 422);
      }
      const safeName =
        String(rawBody.docName || rawBody.fileName || 'document.pdf')
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .slice(0, 80) || 'document.pdf';
      const declaredMime = String(rawBody.mimeType || rawBody.contentType || 'application/pdf').toLowerCase();
      const detectedMime = detectDocumentOrImageMimeFromBytes(buffer);
      const allowedSpreadsheetMimes = new Set([
        'text/csv',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ]);
      const resolvedMime =
        detectedMime || (allowedSpreadsheetMimes.has(declaredMime) ? declaredMime : '');
      if (!resolvedMime) {
        return fail(res, 'Unsupported or invalid document binary signature.', 422);
      }
      const ownerFolder = requestedCustomerId
        ? requestedCustomerId.replace(/[^a-zA-Z0-9_-]/g, '')
        : 'general';
      const targetPath = `documents/csc/${ownerFolder}/${Date.now()}_${safeName}`;
      try {
        const uploaded = await uploadBufferToFirebaseStorage({
          storagePath: targetPath,
          buffer,
          contentType: resolvedMime,
          originalName: safeName,
          uploadedByUserId: actor.userId,
          customMetadata: {
            customerId: requestedCustomerId || '',
          },
        });
        docBody.storagePath = uploaded.storagePath;
        docBody.storageUrl = buildPrivateStorageFileUrl(uploaded.storagePath);
        docBody.fileSizeBytes = uploaded.fileSizeBytes;
        docBody.mimeType = uploaded.contentType;
      } catch (storageErr) {
        const code =
          storageErr && typeof storageErr === 'object' && 'code' in storageErr
            ? String((storageErr as { code?: unknown }).code || 'STORAGE_UNAVAILABLE')
            : 'STORAGE_UNAVAILABLE';
        const statusCode =
          storageErr && typeof storageErr === 'object' && 'statusCode' in storageErr
            ? Number((storageErr as { statusCode?: unknown }).statusCode || 503)
            : 503;
        return res.status(statusCode).json({
          success: false,
          message: storageErr instanceof Error ? storageErr.message : 'Firebase Storage upload unavailable.',
          data: { code },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    }
    try {
      const doc = cscStore.uploadDocument(
        docBody as Parameters<typeof cscStore.uploadDocument>[0],
        actor.userId
      );
      return ok(res, doc, 'Document uploaded & metadata recorded.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Document metadata save failed.', 422);
    }
  });

  app.patch('/api/csc/documents/:docId/verify', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      actor.role === 'CUSTOMER' ||
      (!securityStore.isMasterAdminUser(actor) &&
        !securityStore.hasPermission(actor, 'documents', 'APPROVE') &&
        !securityStore.hasPermission(actor, 'applications', 'APPROVE') &&
        !securityStore.hasPermission(actor, 'documents', 'EDIT'))
    ) {
      return fail(res, 'Forbidden: document verification requires Manager, Admin, or APPROVE permission.', 403);
    }
    try {
      const updated = cscStore.verifyOrRejectDocument(
        req.params.docId,
        req.body?.status,
        actor.userId,
        req.body?.reason
      );
      return ok(res, updated, `Document marked '${updated.verificationStatus}'.`);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to update document status.', 422);
    }
  });

  // ==========================================================================
  // 7. GRIEVANCE & RTI TRACKING (PART 9)
  // ==========================================================================
  app.get('/api/csc/grievances', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      return ok(
        res,
        cscStore.grievances.filter(
          (g) => g.customerId === cust?.customerId || (actor.mobile && g.mobile === actor.mobile)
        )
      );
    }
    if (
      !hasOperatorPerm(actor, 'csc.appEntry') &&
      !hasOperatorPerm(actor, 'csc.statusUpdate') &&
      !hasOperatorPerm(actor, 'csc.reportView')
    ) {
      return fail(res, 'Forbidden: missing grievance view permission.', 403);
    }
    return ok(res, cscStore.grievances);
  });

  app.post('/api/csc/grievances', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const resolveGrievanceBlockPatch = (raw: Record<string, unknown>) => {
      const reqArea = normalizeBlockAreaType(raw.areaType);
      const reqBlockId = String(raw.blockMunicipalityId ?? '').trim();
      const reqBlockName = sanitizeBlockMunicipalityName(
        raw.blockOrMunicipality ?? raw.blockMunicipality ?? ''
      );
      if (!reqBlockId && !reqBlockName) {
        return reqArea ? { areaType: reqArea } : {};
      }
      const matched = resolveBlockMunicipalityRecord(
        phase03Store?.blockMunicipalityMaster ?? [],
        {
          blockMunicipalityId: reqBlockId,
          blockMunicipality: reqBlockName,
          areaType: reqArea,
        }
      );
      if (matched) {
        if (matched.status !== 'Active') {
          throw new Error(
            `"${matched.name}" is inactive. Please choose an active Block / Municipality.`
          );
        }
        if (reqArea && matched.areaType !== reqArea) {
          throw new Error(`"${matched.name}" belongs to ${matched.areaType}, not ${reqArea}.`);
        }
        return {
          areaType: matched.areaType,
          blockMunicipalityId: matched.id,
          blockOrMunicipality: matched.name,
        };
      }
      return {
        ...(reqArea ? { areaType: reqArea } : {}),
        ...(reqBlockId ? { blockMunicipalityId: reqBlockId } : {}),
        ...(reqBlockName ? { blockOrMunicipality: reqBlockName } : {}),
      };
    };

    if (actor.role === 'CUSTOMER') {
      try {
        const cust = resolveCustomerForPortal(actor);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const blockPatch = resolveGrievanceBlockPatch(body);
        const created = cscStore.createGrievance(
          {
            ...(req.body ?? {}),
            ...blockPatch,
            customerId: cust?.customerId,
            customerName: cust?.fullName || actor.fullName,
            mobile: cust?.mobile || actor.mobile,
          },
          actor
        );
        return ok(res, created, 'Grievance / RTI dossier registered.', 201);
      } catch (err) {
        return fail(res, err instanceof Error ? err.message : 'Unable to create grievance.', 422);
      }
    }
    if (!hasOperatorPerm(actor, 'csc.appEntry') && !hasOperatorPerm(actor, 'csc.orderCreate')) {
      return fail(res, 'Forbidden: missing csc.appEntry permission.', 403);
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const blockPatch = resolveGrievanceBlockPatch(body);
      const created = cscStore.createGrievance({ ...(req.body ?? {}), ...blockPatch }, actor);
      return ok(res, created, 'Grievance / RTI dossier created.', 201);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to create grievance.', 422);
    }
  });

  app.patch('/api/csc/grievances/:trackingId/status', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') return fail(res, 'Forbidden.', 403);
    if (!hasOperatorPerm(actor, 'csc.statusUpdate')) {
      return fail(res, 'Forbidden: missing csc.statusUpdate permission.', 403);
    }
    try {
      const updated = cscStore.updateGrievanceStatus(req.params.trackingId, req.body ?? {}, actor.userId);
      return ok(res, updated, `Grievance status updated to '${updated.complaintStatus}'.`);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to update grievance.', 422);
    }
  });

  // ==========================================================================
  // 8. PAYMENT METHODS & A4 RECEIPTS (PARTS 8 & 12)
  // ==========================================================================
  app.get('/api/csc/payment-methods', requireAuth, (_req, res) => {
    return ok(res, cscStore.paymentMethods);
  });

  app.post('/api/csc/payment-methods', requireAuth, (req: AuthedRequest, res) => {
    if (!securityStore.hasPermission(req.authUser!, 'settings', 'EDIT')) {
      return fail(res, 'Forbidden: Missing settings.EDIT permission to configure payment methods.', 403);
    }
    const name = sanitizeText(String(req.body?.name || ''));
    if (name.length < 2) return fail(res, 'Payment method name is required.', 422);
    if (cscStore.paymentMethods.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
      return fail(res, 'Payment method already exists.', 409);
    }
    const item = { id: `PM-${Date.now()}`, name, active: true };
    cscStore.paymentMethods.push(item);
    return ok(res, item, 'Payment method added.', 201);
  });

  app.get('/api/csc/receipts', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const all = cscStore.listAllReceipts();
    if (actor.role === 'CUSTOMER') {
      const cust = resolveCustomerForPortal(actor);
      return ok(
        res,
        all.filter((r) => r.customerId === cust?.customerId || (actor.mobile && r.mobile === actor.mobile))
      );
    }
    if (
      !hasOperatorPerm(actor, 'csc.receiptPrint') &&
      !hasOperatorPerm(actor, 'csc.paymentEntry') &&
      !hasOperatorPerm(actor, 'csc.reportView')
    ) {
      return fail(res, 'Forbidden: missing receipt view permission.', 403);
    }
    return ok(res, all);
  });

  app.post('/api/csc/receipts/:receiptNumber/reprint', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    try {
      const payload = cscStore.getReceiptPayload(req.params.receiptNumber, true);
      if (actor.role === 'CUSTOMER') {
        const cust = resolveCustomerForPortal(actor);
        if (
          payload.receipt.customerId !== cust?.customerId &&
          payload.receipt.mobile !== actor.mobile
        ) {
          return fail(res, 'Forbidden: customers can only print their own receipts.', 403);
        }
      } else if (!hasOperatorPerm(actor, 'csc.receiptPrint')) {
        return fail(res, 'Forbidden: missing csc.receiptPrint permission.', 403);
      }
      return ok(res, payload, 'Receipt prepared for print.');
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Receipt not found.', 404);
    }
  });

  // ==========================================================================
  // 9. OPERATOR CONTROL & CUSTOMER PORTAL SELF-SERVICE (PARTS 7 & 15)
  // ==========================================================================
  app.get('/api/csc/operators', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'permissions', 'VIEW') &&
      !securityStore.hasPermission(actor, 'users', 'VIEW')
    ) {
      return fail(res, 'Forbidden: Missing permissions.VIEW or users.VIEW permission.', 403);
    }
    const list = securityStore.users
      .filter((u) => u.role === 'STAFF' || u.role === 'MANAGER')
      .map((u) => ({
        userId: u.userId,
        fullName: u.fullName,
        role: u.role,
        status: u.status,
        mobile: u.mobile,
        permissions: securityStore.getEffectivePermissions(u),
      }));
    return ok(res, list);
  });

  app.get('/api/csc/portal/me', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const cust = resolveCustomerForPortal(actor);
    const orders = cscStore.orders.filter(
      (o) => o.customerId === cust?.customerId || (actor.mobile && o.mobile === actor.mobile)
    );
    const pvcOrders = cscStore.pvcOrders.filter(
      (o) => o.customerId === cust?.customerId || (actor.mobile && o.mobile === actor.mobile)
    );
    const grievances = cscStore.grievances.filter(
      (g) => g.customerId === cust?.customerId || (actor.mobile && g.mobile === actor.mobile)
    );
    const documents = cscStore.documents.filter((d) => cust && d.customerId === cust.customerId);
    const receipts = cscStore
      .listAllReceipts()
      .filter((r) => r.customerId === cust?.customerId || (actor.mobile && r.mobile === actor.mobile));

    const erpCust = erpStore
      ? erpStore.customers.find(
          (c) =>
            !c.deletedAt &&
            (c.portalUid === actor.userId ||
              (cust && c.customerId === cust.customerId) ||
              (actor.mobile && norm10(c.mobile) === norm10(actor.mobile)))
        )
      : undefined;

    const rewardsOverview =
      erpStore && erpCust
        ? await getCustomerRewardsOverview(erpStore, erpCust.customerId)
        : null;
    const feedbacks = erpStore ? filterFeedbacksForActor(erpStore, actor).feedbacks : [];

    return ok(res, {
      customer: cust ?? {
        customerId: erpCust?.customerId || actor.userId,
        fullName: actor.fullName,
        mobile: actor.mobile,
        address: actor.address,
        aadhaarMasked: actor.aadhaarLast4 ? maskAadhaarString(actor.aadhaarLast4) : undefined,
        referralCode: erpCust?.referralCode,
      },
      erpCustomerId: erpCust?.customerId || cust?.customerId,
      referralCode: erpCust?.referralCode || cust?.referralCode,
      orders,
      pvcOrders,
      grievances,
      documents,
      receipts,
      rewardsOverview,
      feedbacks,
    });
  });
}
