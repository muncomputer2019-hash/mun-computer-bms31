import { round2 } from './finance/accountingEngine.js';
import { sanitizeText } from './crypto.js';
import { compareCustomerFreshness } from './customerIntegrity.js';
import { fastCloneSnapshotValue } from './snapshotClone.js';
import {
  ALL_CSC_APPLICATION_STATUSES,
  ALL_GRIEVANCE_STATUSES,
  ALL_UNIT_TYPES,
  CscAdminDashboardKpis,
  CscApplicationStatus,
  CscCategory,
  CscCustomerExtended,
  CscDocumentRecord,
  CscOrderItemSnapshot,
  CscOrderRecord,
  CscPaymentEntry,
  CscPaymentStatus,
  CscRateHistoryEntry,
  CscService,
  CscServiceHistoryEntry,
  GRIEVANCE_SERVICE_TYPES,
  GrievanceRecord,
  GrievanceServiceType,
  GrievanceStatus,
  PvcCardType,
  PvcOrder,
  PvcOrderItem,
  PvcRateHistoryEntry,
  PvcRateSlab,
  PvcReportKey,
  UnitType,
  WholesaleShop,
} from '../shared/cscTypes.js';
import {
  buildInitialCscCategories,
  buildInitialCscServices,
  buildInitialIndividualPvcSlabs,
  buildInitialPvcCardTypes,
  normalizePvcCardTypeName,
} from '../shared/cscCatalogSeed.js';
import {
  dedupeServicesByNormalizedName,
  normalizeServiceName,
} from '../shared/serviceDedupe.js';
import { calculateDiscountedBilling, DiscountType } from '../shared/billingDiscount.js';

const FORBIDDEN_FIELD_REGEX =
  /^(otp|aadhaar_?otp|upi_?pin|atm_?pin|pin|cvv|card_?cvv|bank_?password|netbanking_?password|mpin)$/i;

export function assertNoForbiddenSensitiveFields(payload: unknown, path = 'body'): void {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((item, idx) => assertNoForbiddenSensitiveFields(item, `${path}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (FORBIDDEN_FIELD_REGEX.test(k.trim())) {
      throw new Error(
        `Security Policy Violation: Sensitive credential field '${k}' must NEVER be transmitted or stored.`
      );
    }
    if (v && typeof v === 'object') {
      assertNoForbiddenSensitiveFields(v, `${path}.${k}`);
    }
  }
}

export function maskAadhaarString(raw?: string | null): string {
  if (!raw) return '';
  const str = String(raw).trim();
  const masked = str.replace(/\b(\d{4})[-\s]?(\d{4})[-\s]?(\d{4})\b/g, 'XXXX-XXXX-$3');
  if (/^\d{4}$/.test(masked)) return `XXXX-XXXX-${masked}`;
  return masked;
}

export function computePaymentStatus(
  totalAmount: number,
  totalPaid: number,
  refundedAmount = 0,
  explicitDueFlag = false
): CscPaymentStatus {
  if (refundedAmount > 0 && refundedAmount >= totalPaid && totalPaid > 0) {
    return 'Refunded';
  }
  const netPaid = round2(Math.max(0, totalPaid - refundedAmount));
  if (totalAmount <= 0) {
    return netPaid > 0 ? 'Paid' : 'Unpaid';
  }
  if (netPaid >= round2(totalAmount)) return 'Paid';
  if (netPaid > 0) return 'Partial';
  return explicitDueFlag ? 'Due' : 'Unpaid';
}

export class CscStore {
  public categories: CscCategory[] = [];
  public services: CscService[] = [];
  public rateHistory: CscRateHistoryEntry[] = [];
  public serviceHistory: CscServiceHistoryEntry[] = [];

  public pvcCardTypes: PvcCardType[] = [];
  public pvcSlabs: PvcRateSlab[] = [];
  public pvcRateHistory: PvcRateHistoryEntry[] = [];
  public wholesaleShops: WholesaleShop[] = [];
  public pvcOrders: PvcOrder[] = [];

  public customers: CscCustomerExtended[] = [];
  public orders: CscOrderRecord[] = [];
  public grievances: GrievanceRecord[] = [];
  public documents: CscDocumentRecord[] = [];

  public paymentMethods: Array<{ id: string; name: string; active: boolean }> = [
    { id: 'PM-CASH', name: 'Cash', active: true },
    { id: 'PM-UPI', name: 'UPI', active: true },
    { id: 'PM-BANK', name: 'Bank Transfer', active: true },
    { id: 'PM-CARD', name: 'Debit / Credit Card', active: true },
  ];

  public deletedSlabIds: Set<string> = new Set();
  public deletedCategoryIds: Set<string> = new Set();
  public deletedServiceIds: Set<string> = new Set();

  private orderSeq = 1;
  private pvcOrderSeq = 1;
  private pvcOrderYearSeq: Record<string, number> = {};
  private grievanceSeq = 1;
  private receiptSeq = 1;
  private docSeq = 1;
  private customSvcSeq = 1000;
  private shopSeq = 1;
  private custSeq = 1;

  constructor() {
    const now = new Date().toISOString();
    this.categories = buildInitialCscCategories(now);
    this.services = buildInitialCscServices(now);
    this.pvcCardTypes = buildInitialPvcCardTypes(now);
    // Wholesale PVC slabs MUST initialize EMPTY — only 5 default editable Individual slabs loaded
    this.pvcSlabs = buildInitialIndividualPvcSlabs(now);
  }

  private nextOrderId(): string {
    const yr = new Date().getFullYear();
    return `CSC-ORD-${yr}-${String(this.orderSeq++).padStart(4, '0')}`;
  }

  private syncPvcYearSequencesFromOrders(): void {
    for (const ord of this.pvcOrders) {
      const m = /^PVC-(\d{4})-(\d{6})$/.exec(String(ord?.orderId || '').trim());
      if (m) {
        const yr = m[1];
        const serial = Number(m[2]);
        if (Number.isFinite(serial) && serial > (this.pvcOrderYearSeq[yr] ?? 0)) {
          this.pvcOrderYearSeq[yr] = serial;
        }
      }
    }
  }

  private nextPvcOrderId(_mode?: 'INDIVIDUAL' | 'WHOLESALE'): string {
    const yr = String(new Date().getFullYear());
    this.syncPvcYearSequencesFromOrders();
    let nextSerial = (this.pvcOrderYearSeq[yr] ?? 0) + 1;
    let candidate = `PVC-${yr}-${String(nextSerial).padStart(6, '0')}`;
    while (this.pvcOrders.some((o) => o.orderId === candidate || o.id === candidate)) {
      nextSerial += 1;
      candidate = `PVC-${yr}-${String(nextSerial).padStart(6, '0')}`;
    }
    this.pvcOrderYearSeq[yr] = nextSerial;
    this.pvcOrderSeq = Math.max(this.pvcOrderSeq + 1, nextSerial + 1);
    return candidate;
  }

  private nextGrievanceId(): string {
    const yr = new Date().getFullYear();
    return `GRV-${yr}-${String(this.grievanceSeq++).padStart(4, '0')}`;
  }

  private nextReceiptNo(): string {
    const yr = new Date().getFullYear();
    return `CSCRCP-${yr}-${String(this.receiptSeq++).padStart(5, '0')}`;
  }

  private nextDocId(): string {
    return `CSCDOC-${String(this.docSeq++).padStart(5, '0')}`;
  }

  private nextShopCode(): string {
    return `WSHP-${String(this.shopSeq++).padStart(4, '0')}`;
  }

  public nextCustomerId(): string {
    return `CSC-CUST-${String(this.custSeq++).padStart(4, '0')}`;
  }

  // ==========================================================================
  // CATEGORIES & SERVICES + RATE ENGINE
  // ==========================================================================
  public createCategory(input: {
    name: string;
    code?: string;
    icon?: string;
    description?: string;
    noticeText?: string;
  }): CscCategory {
    const name = sanitizeText(String(input.name || ''));
    if (name.length < 2) throw new Error('Category name must be at least 2 characters.');
    if (this.categories.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`Category '${name}' already exists.`);
    }
    const now = new Date().toISOString();
    const num = this.categories.length + 1;
    const cat: CscCategory = {
      id: `CAT-${String(num).padStart(2, '0')}`,
      code: sanitizeText(input.code || `CAT-${num}`).toUpperCase(),
      name,
      icon: input.icon || 'FolderKanban',
      description: sanitizeText(input.description || `${name} digital center services.`),
      displayOrder: num,
      active: true,
      noticeText: input.noticeText ? sanitizeText(input.noticeText) : undefined,
      moduleTag: 'GENERAL',
      createdAt: now,
      updatedAt: now,
    };
    this.categories.push(cat);
    return cat;
  }

  public updateCategory(
    id: string,
    patch: Partial<Pick<CscCategory, 'name' | 'description' | 'active' | 'displayOrder' | 'noticeText' | 'icon'>>
  ): CscCategory {
    const cat = this.categories.find((c) => c.id === id);
    if (!cat) throw new Error('Category not found.');
    if (patch.name !== undefined) {
      const cleaned = sanitizeText(patch.name);
      if (cleaned.length < 2) throw new Error('Category name must be at least 2 characters.');
      cat.name = cleaned;
      for (const svc of this.services) {
        if (svc.categoryId === cat.id && svc.categoryName !== 'Ayushman Bharat PM-JAY') {
          svc.categoryName = cleaned;
        }
      }
    }
    if (patch.description !== undefined) cat.description = sanitizeText(patch.description);
    if (patch.active !== undefined) cat.active = Boolean(patch.active);
    if (patch.displayOrder !== undefined && Number.isFinite(Number(patch.displayOrder))) {
      cat.displayOrder = Number(patch.displayOrder);
    }
    if (patch.noticeText !== undefined) cat.noticeText = sanitizeText(patch.noticeText);
    if (patch.icon !== undefined) cat.icon = sanitizeText(patch.icon);
    cat.updatedAt = new Date().toISOString();
    return cat;
  }

  public createService(
    input: {
      categoryId: string;
      name: string;
      subGroup?: string;
      description?: string;
      requiredDocuments?: string[];
      moduleTag?: CscService['moduleTag'];
      availability?: 'Available' | 'Unavailable';
    },
    actorId: string
  ): CscService {
    const cat = this.categories.find((c) => c.id === input.categoryId);
    if (!cat) throw new Error('Selected category not found.');
    const name = sanitizeText(String(input.name || ''));
    if (name.length < 2) throw new Error('Service name must be at least 2 characters.');
    const normalizedName = normalizeServiceName(name);
    const duplicate = this.services.find(
      (s) => !this.deletedServiceIds.has(s.id) && normalizeServiceName(s.name) === normalizedName
    );
    if (duplicate) {
      throw new Error(`A service named '${duplicate.name}' already exists (${duplicate.code}). Duplicate service names are not allowed.`);
    }

    const seq = ++this.customSvcSeq;
    const now = new Date().toISOString();
    const svc: CscService = {
      id: `CSRV-C${seq}`,
      code: `${cat.code}-C${seq}`,
      categoryId: cat.id,
      categoryName: input.moduleTag === 'PMJAY' ? 'Ayushman Bharat PM-JAY' : cat.name,
      subGroup: input.subGroup ? sanitizeText(input.subGroup) : undefined,
      name,
      description: sanitizeText(input.description || `${cat.name} — ${name}`),
      // Strictly blank rate on creation until configured via Rate Editor
      serviceCharge: null,
      govtFee: null,
      totalAmount: null,
      unitType: null,
      rateConfigured: false,
      effectiveDate: null,
      requiredDocuments:
        Array.isArray(input.requiredDocuments) && input.requiredDocuments.length > 0
          ? input.requiredDocuments.map((d) => sanitizeText(d)).filter(Boolean)
          : ['Applicant ID Proof'],
      availability: input.availability === 'Unavailable' ? 'Unavailable' : 'Available',
      active: true,
      moduleTag: input.moduleTag ?? cat.moduleTag,
      createdAt: now,
      updatedAt: now,
      updatedBy: actorId,
    };
    this.services.unshift(svc);
    this.serviceHistory.unshift({
      id: `SH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serviceId: svc.id,
      action: 'CREATED',
      actorId,
      summary: `Created service '${svc.name}' under ${cat.name} (rate initially blank).`,
      changedAt: now,
    });
    return svc;
  }

  public updateService(
    serviceId: string,
    patch: Partial<{
      name: string;
      categoryId: string;
      subGroup: string;
      description: string;
      requiredDocuments: string[];
      availability: 'Available' | 'Unavailable';
      active: boolean;
    }>,
    actorId: string
  ): CscService {
    const svc = this.services.find((s) => s.id === serviceId);
    if (!svc) throw new Error('Service not found.');
    const now = new Date().toISOString();
    if (patch.name !== undefined) {
      const cleaned = sanitizeText(patch.name);
      if (cleaned.length < 2) throw new Error('Service name cannot be empty.');
      const normalized = normalizeServiceName(cleaned);
      const conflict = this.services.find(
        (s) => s.id !== svc.id && !this.deletedServiceIds.has(s.id) && normalizeServiceName(s.name) === normalized
      );
      if (conflict) {
        throw new Error(`Another service named '${conflict.name}' (${conflict.code}) already exists.`);
      }
      svc.name = cleaned;
    }
    if (patch.categoryId !== undefined && patch.categoryId !== svc.categoryId) {
      const cat = this.categories.find((c) => c.id === patch.categoryId);
      if (!cat) throw new Error('Target category not found.');
      svc.categoryId = cat.id;
      svc.categoryName = cat.name;
    }
    if (patch.subGroup !== undefined) svc.subGroup = sanitizeText(patch.subGroup) || undefined;
    if (patch.description !== undefined) svc.description = sanitizeText(patch.description);
    if (Array.isArray(patch.requiredDocuments)) {
      svc.requiredDocuments = patch.requiredDocuments.map((d) => sanitizeText(d)).filter(Boolean);
    }
    if (patch.availability !== undefined) {
      svc.availability = patch.availability === 'Unavailable' ? 'Unavailable' : 'Available';
    }
    if (patch.active !== undefined) {
      svc.active = Boolean(patch.active);
    }
    svc.updatedAt = now;
    svc.updatedBy = actorId;
    this.serviceHistory.unshift({
      id: `SH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serviceId: svc.id,
      action: 'UPDATED',
      actorId,
      summary: `Updated metadata/availability for '${svc.name}'.`,
      changedAt: now,
    });
    return svc;
  }

  public duplicateService(serviceId: string, actorId: string): CscService {
    const src = this.services.find((s) => s.id === serviceId);
    if (!src) throw new Error('Source service not found.');
    const existingNames = new Set(this.services.map((s) => normalizeServiceName(s.name)));
    let candidateName = `${src.name} (Copy)`;
    let copyIdx = 2;
    while (existingNames.has(normalizeServiceName(candidateName))) {
      candidateName = `${src.name} (Copy ${copyIdx++})`;
    }
    const created = this.createService(
      {
        categoryId: src.categoryId,
        name: candidateName,
        subGroup: src.subGroup,
        description: src.description,
        requiredDocuments: [...src.requiredDocuments],
        moduleTag: src.moduleTag,
        availability: src.availability,
      },
      actorId
    );
    this.serviceHistory.unshift({
      id: `SH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serviceId: created.id,
      action: 'DUPLICATED',
      actorId,
      summary: `Duplicated from ${src.code} (${src.name}).`,
      changedAt: created.createdAt,
    });
    return created;
  }

  public deduplicateServicesByName(): {
    removedCount: number;
    keptCount: number;
    removedIds: string[];
    mergedGroups: Array<{ normalizedName: string; keptId: string; removedIds: string[] }>;
  } {
    const { masters, duplicates, groups } = dedupeServicesByNormalizedName(this.services);
    if (duplicates.length === 0) {
      return {
        removedCount: 0,
        keptCount: this.services.length,
        removedIds: [],
        mergedGroups: [],
      };
    }

    const removedToKept = new Map<string, string>();
    const mappedGroups: Array<{ normalizedName: string; keptId: string; removedIds: string[] }> = [];
    for (const grp of groups) {
      const remIds = grp.removed.map((r) => r.id);
      mappedGroups.push({
        normalizedName: grp.normalizedName,
        keptId: grp.kept.id,
        removedIds: remIds,
      });
      for (const remId of remIds) {
        removedToKept.set(remId, grp.kept.id);
      }
    }

    for (const rem of duplicates) {
      this.deletedServiceIds.add(rem.id);
    }

    // Re-link any CSC order references to the surviving master service record while keeping immutable snapshots intact
    for (const ord of this.orders) {
      const mappedPrimary = removedToKept.get(ord.selectedServiceId);
      if (mappedPrimary) ord.selectedServiceId = mappedPrimary;
      for (const line of ord.items) {
        const mappedLine = removedToKept.get(line.serviceId);
        if (mappedLine) line.serviceId = mappedLine;
      }
    }

    this.services = masters;
    return {
      removedCount: duplicates.length,
      keptCount: this.services.length,
      removedIds: duplicates.map((r) => r.id),
      mergedGroups: mappedGroups,
    };
  }

  public updateServiceRate(
    serviceId: string,
    input: {
      serviceCharge: number;
      govtFee: number;
      unitType: UnitType;
      effectiveDate?: string;
      changeReason?: string;
    },
    actorId: string
  ): { service: CscService; historyEntry: CscRateHistoryEntry } {
    const svc = this.services.find((s) => s.id === serviceId);
    if (!svc) throw new Error('Service not found.');

    const serviceCharge = Number(input.serviceCharge);
    const govtFee = Number(input.govtFee);
    if (!Number.isFinite(serviceCharge) || serviceCharge < 0) {
      throw new Error('Service Charge must be a valid non-negative number.');
    }
    if (!Number.isFinite(govtFee) || govtFee < 0) {
      throw new Error('Government Fee must be a valid non-negative number.');
    }
    if (!ALL_UNIT_TYPES.includes(input.unitType)) {
      throw new Error('Invalid Unit Type selected.');
    }

    const totalAmount = round2(serviceCharge + govtFee);
    const effectiveDate = input.effectiveDate
      ? sanitizeText(input.effectiveDate)
      : new Date().toISOString().slice(0, 10);
    const now = new Date().toISOString();

    const historyEntry: CscRateHistoryEntry = {
      id: `RATEH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serviceId: svc.id,
      serviceCode: svc.code,
      serviceName: svc.name,
      categoryName: svc.categoryName,
      adminId: actorId,
      oldServiceCharge: svc.serviceCharge,
      newServiceCharge: round2(serviceCharge),
      oldGovtFee: svc.govtFee,
      newGovtFee: round2(govtFee),
      oldTotalAmount: svc.totalAmount,
      newTotalAmount: totalAmount,
      oldUnitType: svc.unitType,
      newUnitType: input.unitType,
      effectiveDate,
      changeReason: sanitizeText(input.changeReason || 'Rate configuration updated'),
      changedAt: now,
    };

    svc.serviceCharge = round2(serviceCharge);
    svc.govtFee = round2(govtFee);
    svc.totalAmount = totalAmount;
    svc.unitType = input.unitType;
    svc.rateConfigured = true;
    svc.effectiveDate = effectiveDate;
    svc.updatedAt = now;
    svc.updatedBy = actorId;

    this.rateHistory.unshift(historyEntry);
    this.serviceHistory.unshift({
      id: `SH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serviceId: svc.id,
      action: 'RATE_UPDATED',
      actorId,
      summary: `Rate set to SC ₹${svc.serviceCharge} + Govt ₹${svc.govtFee} = ₹${svc.totalAmount} (${svc.unitType}).`,
      changedAt: now,
    });

    return { service: svc, historyEntry };
  }

  // ==========================================================================
  // PVC PRINTING ENGINE (PART 5)
  // ==========================================================================
  public createPvcCardType(name: string, description?: string): PvcCardType {
    const cleaned = sanitizeText(name);
    if (cleaned.length < 2) throw new Error('PVC Card Type name is required.');
    if (this.pvcCardTypes.some((t) => t.name.toLowerCase() === cleaned.toLowerCase())) {
      throw new Error(`Card Type '${cleaned}' already exists.`);
    }
    const now = new Date().toISOString();
    const idx = this.pvcCardTypes.length + 1;
    const item: PvcCardType = {
      id: `PVC-TYPE-${String(idx).padStart(2, '0')}`,
      code: `PVC-${String(idx).padStart(2, '0')}`,
      name: cleaned,
      description: sanitizeText(description || `${cleaned} duplex thermal PVC card.`),
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    this.pvcCardTypes.push(item);
    return item;
  }

  public updatePvcCardType(id: string, patch: Partial<Pick<PvcCardType, 'name' | 'description' | 'active'>>): PvcCardType {
    const card = this.pvcCardTypes.find((c) => c.id === id);
    if (!card) throw new Error('PVC Card Type not found.');
    if (patch.name !== undefined) card.name = sanitizeText(patch.name);
    if (patch.description !== undefined) card.description = sanitizeText(patch.description);
    if (patch.active !== undefined) card.active = Boolean(patch.active);
    card.updatedAt = new Date().toISOString();
    return card;
  }

  public savePvcRateSlab(
    input: {
      id?: string;
      mode: 'INDIVIDUAL' | 'WHOLESALE';
      minQty: number;
      maxQty: number;
      ratePerCard: number;
      active?: boolean;
      reason?: string;
    },
    actorId: string
  ): PvcRateSlab {
    const minQty = Number(input.minQty);
    const maxQty = Number(input.maxQty);
    const ratePerCard = round2(Number(input.ratePerCard));
    const isActive = input.active !== undefined ? Boolean(input.active) : true;

    if (!Number.isInteger(minQty) || minQty < 1) {
      throw new Error('Minimum card quantity must be a whole number >= 1.');
    }
    if (!Number.isInteger(maxQty) || maxQty < minQty) {
      throw new Error('Maximum quantity must be a whole number >= Minimum quantity.');
    }
    if (!Number.isFinite(ratePerCard) || ratePerCard < 0) {
      throw new Error('Rate per card must be >= 0.');
    }

    if (isActive) {
      const conflict = this.pvcSlabs.find(
        (s) =>
          s.id !== input.id &&
          s.mode === input.mode &&
          s.active &&
          minQty <= s.maxQty &&
          maxQty >= s.minQty
      );
      if (conflict) {
        throw new Error(
          `Overlapping ${input.mode} PVC slab range (${minQty}–${maxQty}) conflicts with existing active slab (${conflict.minQty}–${conflict.maxQty}).`
        );
      }
    }

    const now = new Date().toISOString();
    if (input.id) {
      const existing = this.pvcSlabs.find((s) => s.id === input.id);
      if (!existing) throw new Error('PVC Rate Slab not found.');
      const oldRate = existing.ratePerCard;
      const oldRange = `${existing.minQty}–${existing.maxQty} PC`;
      existing.minQty = minQty;
      existing.maxQty = maxQty;
      existing.ratePerCard = ratePerCard;
      existing.active = isActive;
      existing.updatedAt = now;
      existing.updatedBy = actorId;
      this.pvcRateHistory.unshift({
        id: `PVCRH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        targetType: existing.mode === 'WHOLESALE' ? 'WHOLESALE_SLAB' : 'INDIVIDUAL_SLAB',
        targetId: existing.id,
        label: `${existing.mode} Slab (${minQty}–${maxQty} PC)`,
        oldRate,
        newRate: ratePerCard,
        oldRange,
        newRange: `${minQty}–${maxQty} PC`,
        reason: sanitizeText(input.reason || 'Slab rate updated'),
        adminId: actorId,
        changedAt: now,
      });
      return existing;
    }

    const created: PvcRateSlab = {
      id: `PVC-${input.mode === 'WHOLESALE' ? 'WHL' : 'IND'}-SLAB-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      mode: input.mode,
      minQty,
      maxQty,
      ratePerCard,
      active: isActive,
      createdAt: now,
      updatedAt: now,
      updatedBy: actorId,
    };
    this.pvcSlabs.push(created);
    this.pvcRateHistory.unshift({
      id: `PVCRH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      targetType: created.mode === 'WHOLESALE' ? 'WHOLESALE_SLAB' : 'INDIVIDUAL_SLAB',
      targetId: created.id,
      label: `${created.mode} Slab (${minQty}–${maxQty} PC)`,
      oldRate: null,
      newRate: ratePerCard,
      newRange: `${minQty}–${maxQty} PC`,
      reason: sanitizeText(input.reason || 'New slab created'),
      adminId: actorId,
      changedAt: now,
    });
    return created;
  }

  public deletePvcRateSlab(id: string, actorId = 'ADMIN'): void {
    const idx = this.pvcSlabs.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error('PVC Rate Slab not found.');
    const [removed] = this.pvcSlabs.splice(idx, 1);
    if (removed?.id) {
      this.deletedSlabIds.add(removed.id);
      this.pvcRateHistory.unshift({
        id: `PVCRH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        targetType: removed.mode === 'WHOLESALE' ? 'WHOLESALE_SLAB' : 'INDIVIDUAL_SLAB',
        targetId: removed.id,
        label: `${removed.mode} Slab (${removed.minQty}–${removed.maxQty} PC)`,
        oldRate: removed.ratePerCard,
        newRate: null,
        oldRange: `${removed.minQty}–${removed.maxQty} PC`,
        newRange: 'Deleted',
        reason: 'Slab removed',
        adminId: actorId,
        changedAt: new Date().toISOString(),
      });
    }
  }

  public resolvePvcSlab(mode: 'INDIVIDUAL' | 'WHOLESALE', quantity: number): PvcRateSlab {
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new Error('Card quantity must be a whole number >= 1.');
    }
    const slab = this.pvcSlabs.find(
      (s) => s.mode === mode && s.active && quantity >= s.minQty && quantity <= s.maxQty
    );
    if (!slab) {
      if (mode === 'WHOLESALE') {
        throw new Error(
          `No matching wholesale PVC rate slab configured for ${quantity} card(s). Admin must configure a wholesale slab or shop custom rate.`
        );
      }
      throw new Error(
        `No matching individual PVC rate slab configured for ${quantity} card(s).`
      );
    }
    return slab;
  }

  public createWholesaleShop(input: {
    shopName: string;
    ownerName: string;
    mobile: string;
    altMobile?: string;
    whatsapp?: string;
    address: string;
    country?: string;
    pinCode?: string;
    gstNumber?: string;
    customRatePerCard?: number | null;
    approvalStatus?: WholesaleShop['approvalStatus'];
    registrationDate?: string;
    remarks?: string;
  }): WholesaleShop {
    const shopName = sanitizeText(input.shopName || '');
    const ownerName = sanitizeText(input.ownerName || '');
    const mobile = sanitizeText(input.mobile || '');
    const address = sanitizeText(input.address || '');
    const pinCode = sanitizeText(input.pinCode || '');
    if (shopName.length < 2 || ownerName.length < 2 || mobile.length < 8) {
      throw new Error('Shop Name, Owner Name, and valid +91 Mobile number are required.');
    }
    if (pinCode && !/^\d{6}$/.test(pinCode)) {
      throw new Error('PIN Code must be a valid 6-digit Indian postal code.');
    }
    const customRate =
      input.customRatePerCard !== undefined &&
      input.customRatePerCard !== null &&
      String(input.customRatePerCard).trim() !== ''
        ? round2(Number(input.customRatePerCard))
        : null;
    if (customRate !== null && (!Number.isFinite(customRate) || customRate < 0)) {
      throw new Error('Shop custom rate per card must be >= 0.');
    }
    const now = new Date().toISOString();
    const shop: WholesaleShop = {
      id: `WSHOP-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      shopCode: this.nextShopCode(),
      shopName,
      ownerName,
      mobile,
      altMobile: sanitizeText(input.altMobile || ''),
      whatsapp: sanitizeText(input.whatsapp || mobile),
      address,
      country: sanitizeText(input.country || 'India') || 'India',
      pinCode: pinCode || undefined,
      gstNumber: input.gstNumber ? sanitizeText(input.gstNumber).toUpperCase() : undefined,
      customRatePerCard: customRate,
      approvalStatus: input.approvalStatus || 'Approved',
      registrationDate: sanitizeText(input.registrationDate || now.slice(0, 10)),
      remarks: sanitizeText(input.remarks || ''),
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    this.wholesaleShops.unshift(shop);
    return shop;
  }

  public updateWholesaleShop(
    id: string,
    patch: Partial<
      Pick<
        WholesaleShop,
        | 'shopName'
        | 'ownerName'
        | 'mobile'
        | 'altMobile'
        | 'whatsapp'
        | 'address'
        | 'country'
        | 'pinCode'
        | 'gstNumber'
        | 'customRatePerCard'
        | 'approvalStatus'
        | 'remarks'
        | 'active'
      >
    > & { reason?: string },
    actorId = 'ADMIN'
  ): WholesaleShop {
    const shop = this.wholesaleShops.find((s) => s.id === id);
    if (!shop) throw new Error('Wholesale shop not found.');
    const now = new Date().toISOString();
    if (patch.shopName !== undefined) shop.shopName = sanitizeText(patch.shopName);
    if (patch.ownerName !== undefined) shop.ownerName = sanitizeText(patch.ownerName);
    if (patch.mobile !== undefined) shop.mobile = sanitizeText(patch.mobile);
    if (patch.altMobile !== undefined) shop.altMobile = sanitizeText(patch.altMobile);
    if (patch.whatsapp !== undefined) shop.whatsapp = sanitizeText(patch.whatsapp);
    if (patch.address !== undefined) shop.address = sanitizeText(patch.address);
    if (patch.country !== undefined) shop.country = sanitizeText(patch.country || 'India') || 'India';
    if (patch.pinCode !== undefined) {
      const cleanedPin = sanitizeText(patch.pinCode || '');
      if (cleanedPin && !/^\d{6}$/.test(cleanedPin)) {
        throw new Error('PIN Code must be a valid 6-digit Indian postal code.');
      }
      shop.pinCode = cleanedPin || undefined;
    }
    if (patch.gstNumber !== undefined) {
      const gst = sanitizeText(patch.gstNumber || '').toUpperCase();
      shop.gstNumber = gst || undefined;
    }
    if (patch.customRatePerCard !== undefined) {
      const nextRate =
        patch.customRatePerCard === null || String(patch.customRatePerCard).trim() === ''
          ? null
          : round2(Number(patch.customRatePerCard));
      if (nextRate !== null && (!Number.isFinite(nextRate) || nextRate < 0)) {
        throw new Error('Shop custom rate per card must be >= 0.');
      }
      if (shop.customRatePerCard !== nextRate) {
        this.pvcRateHistory.unshift({
          id: `PVCRH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          targetType: 'SHOP_CUSTOM_RATE',
          targetId: shop.id,
          label: `${shop.shopName} (${shop.shopCode})`,
          oldRate: shop.customRatePerCard ?? null,
          newRate: nextRate,
          oldRange: shop.customRatePerCard != null ? `₹${shop.customRatePerCard}/card` : 'Slab Default',
          newRange: nextRate != null ? `₹${nextRate}/card` : 'Slab Default',
          reason: sanitizeText(patch.reason || 'Admin updated wholesale shop custom rate'),
          adminId: actorId,
          changedAt: now,
        });
        shop.customRatePerCard = nextRate;
      }
    }
    if (patch.approvalStatus !== undefined && patch.approvalStatus !== shop.approvalStatus) {
      this.pvcRateHistory.unshift({
        id: `PVCRH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        targetType: 'SHOP_APPROVAL',
        targetId: shop.id,
        label: `${shop.shopName} (${shop.shopCode})`,
        oldRate: null,
        newRate: null,
        oldRange: shop.approvalStatus || 'Approved',
        newRange: patch.approvalStatus,
        reason: sanitizeText(patch.reason || 'Shop approval status updated'),
        adminId: actorId,
        changedAt: now,
      });
      shop.approvalStatus = patch.approvalStatus;
    }
    if (patch.remarks !== undefined) shop.remarks = sanitizeText(patch.remarks);
    if (patch.active !== undefined) shop.active = Boolean(patch.active);
    shop.updatedAt = now;
    return shop;
  }

  public getWholesaleShopProfile(shopId: string) {
    const shop = this.wholesaleShops.find((s) => s.id === shopId);
    if (!shop) throw new Error('Wholesale shop not found.');
    const shopOrders = this.pvcOrders.filter((o) => o.shopId === shopId);
    const totalOrders = shopOrders.length;
    const totalCardsPrinted = shopOrders.reduce((s, o) => s + o.totalCards, 0);
    const totalAmount = round2(shopOrders.reduce((s, o) => s + o.grandTotal, 0));
    const totalPaid = round2(shopOrders.reduce((s, o) => s + o.totalPaid, 0));
    const pendingDue = round2(shopOrders.reduce((s, o) => s + o.remainingDue, 0));
    return {
      shop,
      totalOrders,
      totalCardsPrinted,
      totalAmount,
      totalPaid,
      pendingDue,
      orders: shopOrders,
    };
  }

  public quotePvcOrder(input: {
    mode: 'INDIVIDUAL' | 'WHOLESALE';
    items: Array<{ cardTypeId: string; quantity: number }>;
    shopId?: string;
    discountType?: DiscountType;
    discountValue?: number;
    discountAmount?: number;
    maxDiscountPercent?: number;
  }) {
    const mode = input.mode === 'WHOLESALE' ? 'WHOLESALE' : 'INDIVIDUAL';
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('At least one PVC card item is required.');
    }
    let shop: WholesaleShop | undefined;
    if (mode === 'WHOLESALE' || input.shopId) {
      if (!input.shopId) {
        throw new Error('Wholesale shop selection is required for Wholesale PVC orders.');
      }
      shop = this.wholesaleShops.find((s) => s.id === input.shopId);
      if (!shop) throw new Error('Selected Wholesale Shop not found.');
      const approvalStatus = shop.approvalStatus || 'Approved';
      if (!shop.active || approvalStatus !== 'Approved') {
        throw new Error(
          `Wholesale Shop '${shop.shopName}' is ${!shop.active ? 'inactive' : approvalStatus} and cannot be selected.`
        );
      }
    }

    const useShopCustomRate =
      mode === 'WHOLESALE' &&
      shop &&
      shop.customRatePerCard !== undefined &&
      shop.customRatePerCard !== null &&
      shop.customRatePerCard >= 0;

    const normalizedLines = input.items.map((line, idx) => {
      const cardType = this.pvcCardTypes.find((c) => c.id === line.cardTypeId);
      if (!cardType) {
        throw new Error(`PVC Card Type '${line.cardTypeId}' was not found.`);
      }
      if (!cardType.active) {
        throw new Error(`PVC Card Type '${cardType.name}' is currently inactive.`);
      }
      const qty = Number(line.quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        throw new Error(`Invalid card quantity at line ${idx + 1}.`);
      }
      return {
        cardTypeId: line.cardTypeId,
        cardTypeName: cardType.name,
        qty,
      };
    });

    const totalCards = normalizedLines.reduce((s, l) => s + l.qty, 0);
    const matchedSlab =
      useShopCustomRate && shop ? null : this.resolvePvcSlab(mode, totalCards);
    const appliedRatePerCard =
      useShopCustomRate && shop
        ? round2(Number(shop.customRatePerCard))
        : matchedSlab!.ratePerCard;
    const appliedSlabId =
      useShopCustomRate && shop ? 'SHOP_CUSTOM' : matchedSlab!.id;

    const quotedLines: PvcOrderItem[] = normalizedLines.map((line, idx) => ({
      lineId: `PVL-${idx + 1}`,
      cardTypeId: line.cardTypeId,
      cardTypeName: line.cardTypeName,
      quantity: line.qty,
      ratePerCard: appliedRatePerCard,
      lineTotal: round2(line.qty * appliedRatePerCard),
      slabId: appliedSlabId,
    }));

    const subtotalAmount = round2(quotedLines.reduce((s, l) => s + l.lineTotal, 0));
    const billing = calculateDiscountedBilling({
      subtotal: subtotalAmount,
      discountType: input.discountType,
      discountValue: input.discountValue,
      flatDiscountAmount: input.discountAmount,
      maxDiscountPercent: input.maxDiscountPercent,
    });
    if (billing.exceedsMaxCap) {
      throw new Error(
        `Discount exceeds maximum allowed cap of ${billing.maxAllowedPercent}% (₹${billing.maxAllowedDiscountAmount}).`
      );
    }
    const discountAmount = billing.discountAmount;
    const grandTotal = billing.netPayable;
    const appliedRateType: PvcOrder['appliedRateType'] =
      mode === 'INDIVIDUAL'
        ? 'INDIVIDUAL_SLAB'
        : useShopCustomRate
        ? 'SHOP_CUSTOM_RATE'
        : 'WHOLESALE_SLAB';

    return {
      mode,
      appliedRateType,
      appliedRatePerCard,
      appliedSlab: matchedSlab
        ? {
            id: matchedSlab.id,
            mode: matchedSlab.mode,
            minQty: matchedSlab.minQty,
            maxQty: matchedSlab.maxQty,
            ratePerCard: matchedSlab.ratePerCard,
          }
        : null,
      appliedSlabRange: matchedSlab
        ? `${matchedSlab.minQty}-${matchedSlab.maxQty}`
        : null,
      rateSource: (useShopCustomRate ? 'SHOP_CUSTOM' : 'SLAB') as 'SLAB' | 'SHOP_CUSTOM',
      wholesaleShop: shop
        ? {
            id: shop.id,
            shopCode: shop.shopCode,
            shopName: shop.shopName,
            ownerName: shop.ownerName,
            customRatePerCard: shop.customRatePerCard ?? null,
            approvalStatus: shop.approvalStatus || 'Approved',
          }
        : null,
      items: quotedLines,
      totalCards,
      subtotalAmount,
      discountType: billing.discountType,
      discountValue: billing.discountValue,
      discountAmount,
      effectiveDiscountPercent: billing.effectiveDiscountPercent,
      maxAllowedPercent: billing.maxAllowedPercent,
      grandTotal,
    };
  }

  public resolvePvcCardTypeForService(service: {
    pvcCardTypeId?: string;
    name?: string;
    subcategoryName?: string;
    subcategoryId?: number;
  }): PvcCardType | null {
    if (service.pvcCardTypeId) {
      return this.pvcCardTypes.find((c) => c.id === service.pvcCardTypeId) ?? null;
    }
    const isPvcSub =
      normalizePvcCardTypeName(service.subcategoryName || '') === 'pvc card types' ||
      service.subcategoryId === 33;
    if (!isPvcSub) return null;
    const normName = normalizePvcCardTypeName(service.name || '');
    return (
      this.pvcCardTypes.find((c) => normalizePvcCardTypeName(c.name) === normName) ??
      null
    );
  }

  public quotePvcLinesForApplication(input: {
    erpServices: Array<{
      serviceId: string;
      serviceCode?: string;
      name: string;
      pvcCardTypeId?: string;
      subcategoryId?: number;
      subcategoryName?: string;
    }>;
    customerId?: string;
    lines: Array<{ serviceId: string; quantity: number }>;
    shopId?: string;
    discountType?: DiscountType;
    discountValue?: number;
    discountAmount?: number;
    maxDiscountPercent?: number;
  }) {
    const cleanShopId = String(input.shopId || '').trim() || undefined;
    const mode: 'INDIVIDUAL' | 'WHOLESALE' = cleanShopId ? 'WHOLESALE' : 'INDIVIDUAL';
    const byServiceId = new Map(input.erpServices.map((s) => [s.serviceId, s]));

    const pvcRequests: Array<{
      serviceId: string;
      serviceName: string;
      cardTypeId: string;
      quantity: number;
    }> = [];

    for (const line of input.lines) {
      const svc = byServiceId.get(String(line.serviceId || '').trim());
      if (!svc) continue;
      const cardType = this.resolvePvcCardTypeForService(svc);
      if (!cardType) continue;
      if (!cardType.active) {
        throw new Error(`PVC Card Type '${cardType.name}' is inactive and cannot be billed.`);
      }
      const qty = Math.round(Number(line.quantity || 1));
      if (!Number.isInteger(qty) || qty < 1 || qty > 9999) {
        throw new Error(
          `Invalid quantity (${line.quantity}) for PVC service '${svc.name}'. Must be between 1 and 9999.`
        );
      }
      pvcRequests.push({
        serviceId: svc.serviceId,
        serviceName: svc.name,
        cardTypeId: cardType.id,
        quantity: qty,
      });
    }

    if (pvcRequests.length === 0) {
      return {
        hasPvcLines: false as const,
        mode,
        totalCards: 0,
        appliedRateType: null,
        appliedRatePerCard: 0,
        appliedSlab: null,
        appliedSlabRange: null,
        rateSource: 'SLAB' as const,
        wholesaleShop: null,
        quotedAt: new Date().toISOString(),
        lines: [] as Array<{
          serviceId: string;
          cardTypeId: string;
          cardTypeName: string;
          quantity: number;
          unitCharge: number;
          lineTotal: number;
          slabId: string;
          slabRange: string | null;
          pvcMode: 'INDIVIDUAL' | 'WHOLESALE';
          rateSource: 'SLAB' | 'SHOP_CUSTOM';
        }>,
        subtotalAmount: 0,
      };
    }

    const quoted = this.quotePvcOrder({
      mode,
      items: pvcRequests.map((r) => ({ cardTypeId: r.cardTypeId, quantity: r.quantity })),
      shopId: cleanShopId,
      discountType: input.discountType,
      discountValue: input.discountValue,
      discountAmount: input.discountAmount,
      maxDiscountPercent: input.maxDiscountPercent,
    });
    const quotedAt = new Date().toISOString();

    return {
      hasPvcLines: true as const,
      mode,
      totalCards: quoted.totalCards,
      appliedRateType: quoted.appliedRateType,
      appliedRatePerCard: quoted.appliedRatePerCard,
      appliedSlab: quoted.appliedSlab,
      appliedSlabRange: quoted.appliedSlabRange,
      rateSource: quoted.rateSource,
      wholesaleShop: quoted.wholesaleShop,
      quotedAt,
      subtotalAmount: quoted.subtotalAmount,
      lines: quoted.items.map((item, idx) => ({
        serviceId: pvcRequests[idx].serviceId,
        cardTypeId: item.cardTypeId,
        cardTypeName: item.cardTypeName,
        quantity: item.quantity,
        unitCharge: item.ratePerCard,
        lineTotal: item.lineTotal,
        slabId: item.slabId,
        slabRange: quoted.appliedSlabRange,
        pvcMode: mode,
        rateSource: quoted.rateSource,
      })),
    };
  }

  public createPvcOrder(
    input: {
      orderMode: 'INDIVIDUAL' | 'WHOLESALE';
      customerId?: string;
      customerName?: string;
      mobile?: string;
      shopId?: string;
      parentApplicationId?: string;
      parentApplicationNo?: string;
      address?: string;
      country?: string;
      pinCode?: string;
      items: Array<{ cardTypeId: string; quantity: number }>;
      discountType?: DiscountType;
      discountValue?: number;
      discountAmount?: number;
      discountReason?: string;
      maxDiscountPercent?: number;
      advancePayment?: number;
      paymentMethod?: string;
      paymentReference?: string;
      initialReceiptNumber?: string;
      initialPaymentMirrored?: boolean;
      remarks?: string;
      orderDate?: string;
    },
    actor: { userId: string; fullName: string }
  ): PvcOrder {
    assertNoForbiddenSensitiveFields(input);
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('At least one PVC card item is required.');
    }

    const customerId = sanitizeText(input.customerId || '').trim();
    const parentApplicationId = sanitizeText(input.parentApplicationId || '').trim();
    const parentApplicationNo = sanitizeText(input.parentApplicationNo || '').trim();
    if (!customerId) {
      throw new Error('Existing customerId is mandatory to create a PVC order.');
    }
    if (!parentApplicationId || !parentApplicationNo) {
      throw new Error(
        'PVC orders must be created from an ERP Service Application (parentApplicationId is required).'
      );
    }

    let shop: WholesaleShop | undefined;
    let customerName = sanitizeText(input.customerName || '');
    let mobile = sanitizeText(input.mobile || '');
    let address = sanitizeText(input.address || '');
    let country = sanitizeText(input.country || 'India') || 'India';
    let pinCode = sanitizeText(input.pinCode || '');

    if (input.orderMode === 'WHOLESALE') {
      if (!input.shopId) throw new Error('Wholesale shop selection is required for Wholesale PVC orders.');
      shop = this.wholesaleShops.find((s) => s.id === input.shopId);
      if (!shop) throw new Error('Selected Wholesale Shop not found.');
      const approvalStatus = shop.approvalStatus || 'Approved';
      if (!shop.active || approvalStatus !== 'Approved') {
        throw new Error(
          `Wholesale Shop '${shop.shopName}' is ${!shop.active ? 'inactive' : approvalStatus} and cannot place orders.`
        );
      }
      customerName = customerName || shop.shopName;
      mobile = mobile || shop.mobile;
      address = address || shop.address;
      country = sanitizeText(input.country || shop.country || 'India') || 'India';
      pinCode = pinCode || shop.pinCode || '';
    } else if (customerId) {
      const cust = this.customers.find((c) => c.customerId === customerId);
      if (cust) {
        customerName = customerName || cust.fullName;
        mobile = mobile || cust.mobile;
        address = address || cust.address;
      }
    }

    if (customerName.length < 2 || mobile.length < 8) {
      throw new Error('Customer / Shop name and valid mobile number are required.');
    }

    for (let idx = 0; idx < input.items.length; idx++) {
      const line = input.items[idx];
      const cardType = this.pvcCardTypes.find((c) => c.id === line.cardTypeId && c.active);
      if (!cardType) throw new Error(`Invalid or inactive PVC Card Type at line ${idx + 1}.`);
    }

    const quoted = this.quotePvcOrder({
      mode: input.orderMode,
      items: input.items,
      shopId: input.shopId,
      discountType: input.discountType,
      discountValue: input.discountValue,
      discountAmount: input.discountAmount,
      maxDiscountPercent: input.maxDiscountPercent,
    } as Parameters<CscStore['quotePvcOrder']>[0]);

    const builtItems = quoted.items;
    const totalCards = quoted.totalCards;
    const subtotalAmount = quoted.subtotalAmount;
    const discountAmount = quoted.discountAmount;
    const grandTotal = quoted.grandTotal;
    const advancePayment = round2(Math.max(0, Number(input.advancePayment ?? 0)));
    if (advancePayment > grandTotal + 0.01) {
      throw new Error('Advance payment cannot exceed Grand Total.');
    }

    const now = new Date().toISOString();
    const orderId = this.nextPvcOrderId(input.orderMode);
    const invoiceNo = `INV-${orderId}`;
    const orderDate = input.orderDate ? sanitizeText(input.orderDate) : now.slice(0, 10);
    const cappedAdvance = round2(Math.min(grandTotal, advancePayment));
    const remainingDue = round2(Math.max(0, grandTotal - cappedAdvance));

    const payments: CscPaymentEntry[] = [];
    if (cappedAdvance > 0) {
      payments.push({
        receiptNumber: sanitizeText(input.initialReceiptNumber || '') || this.nextReceiptNo(),
        orderId,
        orderType: 'PVC_ORDER',
        customerId,
        customerName,
        mobile,
        amount: cappedAdvance,
        paymentType: cappedAdvance >= grandTotal ? 'Full' : 'Advance',
        paymentMethod: sanitizeText(input.paymentMethod || 'Cash'),
        paymentReference: input.paymentReference ? sanitizeText(input.paymentReference) : undefined,
        paymentDate: orderDate,
        operatorId: actor.userId,
        operatorName: actor.fullName,
        remarks: sanitizeText(input.remarks || 'Initial PVC Order Payment'),
        reprintCount: 0,
        isMirrored: input.initialPaymentMirrored ?? true,
        createdAt: now,
      });
    }

    const order: PvcOrder = {
      id: orderId,
      orderId,
      invoiceNo,
      parentApplicationId,
      parentApplicationNo,
      orderMode: input.orderMode,
      customerId,
      customerName,
      mobile,
      shopId: shop?.id,
      shopName: shop?.shopName,
      shopOwnerName: shop?.ownerName,
      address,
      country,
      pinCode: pinCode || undefined,
      items: builtItems,
      totalCards,
      subtotalAmount,
      discountType: quoted.discountType,
      discountValue: quoted.discountValue,
      discountAmount,
      discountReason: discountAmount > 0 ? sanitizeText(input.discountReason || 'Counter Discount') : undefined,
      appliedRateType: quoted.appliedRateType,
      appliedSlabRange: quoted.appliedSlabRange ?? null,
      grandTotal,
      advancePayment: cappedAdvance,
      additionalPayments: 0,
      totalPaid: cappedAdvance,
      remainingDue,
      paymentStatus: computePaymentStatus(grandTotal, cappedAdvance),
      deliveryStatus: 'Pending',
      orderDate,
      operatorId: actor.userId,
      operatorName: actor.fullName,
      remarks: sanitizeText(input.remarks || ''),
      payments,
      createdAt: now,
      updatedAt: now,
    };

    this.pvcOrders.unshift(order);
    return order;
  }

  public recomputePvcOrderFinancials(order: PvcOrder): PvcOrder {
    const confirmedSum = round2(
      order.payments.reduce((sum, p) => sum + Math.max(0, Number(p.amount || 0)), 0)
    );
    const totalPaid = round2(Math.min(order.grandTotal, confirmedSum));
    const advancePayment = round2(Math.min(totalPaid, Number(order.payments[0]?.amount || 0)));
    order.advancePayment = advancePayment;
    order.additionalPayments = round2(Math.max(0, totalPaid - advancePayment));
    order.totalPaid = totalPaid;
    order.remainingDue = round2(Math.max(0, order.grandTotal - totalPaid));
    order.paymentStatus = computePaymentStatus(order.grandTotal, totalPaid);
    return order;
  }

  public mirrorApplicationPaymentToPvcOrder(input: {
    parentApplicationId?: string;
    parentApplicationNo?: string;
    receiptNumber: string;
    amount: number;
    paymentMethod: string;
    paymentType?: 'Advance' | 'Partial' | 'Full' | 'Due Collection';
    paymentReference?: string;
    paymentDate?: string;
    operatorId: string;
    operatorName: string;
    remarks?: string;
    allocateRatio?: number;
  }): { order: PvcOrder; receipt: CscPaymentEntry; duplicated: boolean } | null {
    const order = this.pvcOrders.find(
      (o) =>
        (input.parentApplicationId && o.parentApplicationId === input.parentApplicationId) ||
        (input.parentApplicationNo && o.parentApplicationNo === input.parentApplicationNo)
    );
    if (!order) return null;

    const cleanReceipt = sanitizeText(input.receiptNumber || '').trim();
    if (!cleanReceipt) return null;

    const existing = order.payments.find((p) => p.receiptNumber === cleanReceipt);
    if (existing) {
      return { order, receipt: existing, duplicated: true };
    }

    const ratio =
      typeof input.allocateRatio === 'number' && Number.isFinite(input.allocateRatio)
        ? Math.max(0, Math.min(1, input.allocateRatio))
        : 1;
    const rawAllocated = round2(Math.max(0, Number(input.amount || 0)) * ratio);
    const cappedAmount = round2(Math.min(order.remainingDue, rawAllocated));
    if (cappedAmount <= 0) {
      return null;
    }

    const now = new Date().toISOString();
    const isFirstPayment = order.payments.length === 0;
    const resolvedType: CscPaymentEntry['paymentType'] =
      cappedAmount >= order.grandTotal && isFirstPayment
        ? 'Full'
        : isFirstPayment
        ? 'Advance'
        : input.paymentType || 'Due Collection';

    const receipt: CscPaymentEntry = {
      receiptNumber: cleanReceipt,
      orderId: order.orderId,
      orderType: 'PVC_ORDER',
      customerId: order.customerId,
      customerName: order.customerName,
      mobile: order.mobile,
      amount: cappedAmount,
      paymentType: resolvedType,
      paymentMethod: sanitizeText(input.paymentMethod || 'Cash'),
      paymentReference: input.paymentReference ? sanitizeText(input.paymentReference) : undefined,
      paymentDate: input.paymentDate ? sanitizeText(input.paymentDate).slice(0, 10) : now.slice(0, 10),
      operatorId: input.operatorId,
      operatorName: input.operatorName,
      remarks: sanitizeText(input.remarks || `Mirrored from ${order.parentApplicationNo || 'Parent Application'}`),
      reprintCount: 0,
      isMirrored: true,
      createdAt: now,
    };

    order.payments.push(receipt);
    this.recomputePvcOrderFinancials(order);
    order.updatedAt = now;
    return { order, receipt, duplicated: false };
  }

  public getPvcCustomerProfiles() {
    type ProfileBucket = {
      profileKey: string;
      orderMode: 'INDIVIDUAL' | 'WHOLESALE';
      customerId?: string;
      shopId?: string;
      shopCode?: string;
      displayName: string;
      ownerName?: string;
      mobile: string;
      whatsapp?: string;
      address: string;
      country: string;
      pinCode?: string;
      gstNumber?: string;
      customRatePerCard?: number | null;
      approvalStatus?: WholesaleShop['approvalStatus'];
      totalOrders: number;
      totalCards: number;
      totalDiscount: number;
      totalBilled: number;
      totalPaid: number;
      pendingDue: number;
      lastOrderDate: string;
      orders: PvcOrder[];
    };

    const map = new Map<string, ProfileBucket>();

    for (const shop of this.wholesaleShops) {
      map.set(`SHOP:${shop.id}`, {
        profileKey: `SHOP:${shop.id}`,
        orderMode: 'WHOLESALE',
        shopId: shop.id,
        shopCode: shop.shopCode,
        displayName: shop.shopName,
        ownerName: shop.ownerName,
        mobile: shop.mobile,
        whatsapp: shop.whatsapp || shop.mobile,
        address: shop.address,
        country: shop.country || 'India',
        pinCode: shop.pinCode,
        gstNumber: shop.gstNumber,
        customRatePerCard: shop.customRatePerCard ?? null,
        approvalStatus: shop.approvalStatus || 'Approved',
        totalOrders: 0,
        totalCards: 0,
        totalDiscount: 0,
        totalBilled: 0,
        totalPaid: 0,
        pendingDue: 0,
        lastOrderDate: shop.registrationDate || '',
        orders: [],
      });
    }

    for (const ord of this.pvcOrders) {
      const key =
        ord.orderMode === 'WHOLESALE' && ord.shopId
          ? `SHOP:${ord.shopId}`
          : ord.customerId
          ? `IND:${ord.customerId}`
          : `IND:${ord.mobile || ord.customerName}`;
      const existing = map.get(key) ?? {
        profileKey: key,
        orderMode: ord.orderMode,
        customerId: ord.customerId,
        shopId: ord.shopId,
        displayName: ord.shopName || ord.customerName,
        ownerName: ord.shopOwnerName,
        mobile: ord.mobile,
        address: ord.address || '',
        country: ord.country || 'India',
        pinCode: ord.pinCode,
        totalOrders: 0,
        totalCards: 0,
        totalDiscount: 0,
        totalBilled: 0,
        totalPaid: 0,
        pendingDue: 0,
        lastOrderDate: ord.orderDate,
        orders: [],
      };

      existing.totalOrders += 1;
      existing.totalCards += ord.totalCards;
      existing.totalDiscount = round2(existing.totalDiscount + (ord.discountAmount || 0));
      if (ord.deliveryStatus !== 'Cancelled') {
        existing.totalBilled = round2(existing.totalBilled + ord.grandTotal);
        existing.totalPaid = round2(existing.totalPaid + ord.totalPaid);
        existing.pendingDue = round2(existing.pendingDue + ord.remainingDue);
      }
      if (!existing.lastOrderDate || ord.orderDate > existing.lastOrderDate) {
        existing.lastOrderDate = ord.orderDate;
      }
      existing.orders.push(ord);
      map.set(key, existing);
    }

    return Array.from(map.values()).sort(
      (a, b) => b.pendingDue - a.pendingDue || b.totalBilled - a.totalBilled
    );
  }

  public getPvcReport(
    reportKey: PvcReportKey,
    filter?: { fromDate?: string; toDate?: string; mode?: string }
  ) {
    const orders = this.pvcOrders.filter((o) => {
      const d = (o.orderDate || o.createdAt || '').slice(0, 10);
      if (filter?.fromDate && d < filter.fromDate) return false;
      if (filter?.toDate && d > filter.toDate) return false;
      if (filter?.mode && filter.mode !== 'ALL' && o.orderMode !== filter.mode) return false;
      return true;
    });

    const activeOrders = orders.filter((o) => o.deliveryStatus !== 'Cancelled');
    const totalRevenue = round2(activeOrders.reduce((s, o) => s + o.grandTotal, 0));
    const totalCollected = round2(activeOrders.reduce((s, o) => s + o.totalPaid, 0));
    const totalDue = round2(activeOrders.reduce((s, o) => s + o.remainingDue, 0));
    const totalCards = activeOrders.reduce((s, o) => s + o.totalCards, 0);
    const totalDiscount = round2(activeOrders.reduce((s, o) => s + (o.discountAmount || 0), 0));

    const summary = {
      totalOrders: activeOrders.length,
      totalCards,
      totalRevenue,
      totalCollected,
      totalDue,
      totalDiscount,
    };

    const generatedAt = new Date().toISOString();

    switch (reportKey) {
      case 'daily-summary': {
        const byDay = new Map<
          string,
          { date: string; orders: number; cards: number; subtotal: number; discount: number; billed: number; paid: number; due: number }
        >();
        for (const o of activeOrders) {
          const day = o.orderDate.slice(0, 10);
          const cur = byDay.get(day) ?? {
            date: day,
            orders: 0,
            cards: 0,
            subtotal: 0,
            discount: 0,
            billed: 0,
            paid: 0,
            due: 0,
          };
          cur.orders += 1;
          cur.cards += o.totalCards;
          cur.subtotal = round2(cur.subtotal + (o.subtotalAmount ?? o.grandTotal));
          cur.discount = round2(cur.discount + (o.discountAmount ?? 0));
          cur.billed = round2(cur.billed + o.grandTotal);
          cur.paid = round2(cur.paid + o.totalPaid);
          cur.due = round2(cur.due + o.remainingDue);
          byDay.set(day, cur);
        }
        return {
          reportKey,
          title: '1. Daily PVC Production & Revenue Summary',
          generatedAt,
          summary,
          columns: ['Date', 'Orders', 'Total Cards', 'Subtotal (₹)', 'Discount (₹)', 'Billed (₹)', 'Collected (₹)', 'Due (₹)'],
          rows: Array.from(byDay.values())
            .sort((a, b) => b.date.localeCompare(a.date))
            .map((r) => [r.date, r.orders, r.cards, r.subtotal, r.discount, r.billed, r.paid, r.due]),
        };
      }
      case 'mode-comparison': {
        const rows = (['INDIVIDUAL', 'WHOLESALE'] as const).map((mode) => {
          const list = activeOrders.filter((o) => o.orderMode === mode);
          const cards = list.reduce((s, o) => s + o.totalCards, 0);
          const billed = round2(list.reduce((s, o) => s + o.grandTotal, 0));
          const paid = round2(list.reduce((s, o) => s + o.totalPaid, 0));
          const due = round2(list.reduce((s, o) => s + o.remainingDue, 0));
          const avgRate = cards > 0 ? round2(billed / cards) : 0;
          return [mode, list.length, cards, avgRate, billed, paid, due];
        });
        return {
          reportKey,
          title: '2. Individual vs Wholesale Mode Comparison',
          generatedAt,
          summary,
          columns: ['Order Mode', 'Orders', 'Total Cards', 'Avg Rate/Card (₹)', 'Billed (₹)', 'Collected (₹)', 'Due (₹)'],
          rows,
        };
      }
      case 'card-type-volume': {
        const byType = new Map<string, { name: string; orders: number; qty: number; revenue: number }>();
        for (const o of activeOrders) {
          for (const it of o.items) {
            const cur = byType.get(it.cardTypeName) ?? {
              name: it.cardTypeName,
              orders: 0,
              qty: 0,
              revenue: 0,
            };
            cur.orders += 1;
            cur.qty += it.quantity;
            cur.revenue = round2(cur.revenue + it.lineTotal);
            byType.set(it.cardTypeName, cur);
          }
        }
        return {
          reportKey,
          title: '3. PVC Card Type Breakdown & Volume Share',
          generatedAt,
          summary,
          columns: ['Card Type', 'Line Orders', 'Total Cards', 'Share %', 'Gross Value (₹)'],
          rows: Array.from(byType.values())
            .sort((a, b) => b.qty - a.qty)
            .map((r) => [
              r.name,
              r.orders,
              r.qty,
              totalCards > 0 ? `${round2((r.qty / totalCards) * 100)}%` : '0%',
              r.revenue,
            ]),
        };
      }
      case 'slab-utilization': {
        const bySlab = new Map<string, { label: string; lines: number; cards: number; revenue: number }>();
        for (const o of activeOrders) {
          for (const it of o.items) {
            const label =
              it.slabId === 'SHOP_CUSTOM'
                ? `Shop Custom Rate (₹${it.ratePerCard}/card)`
                : `${o.orderMode} @ ₹${it.ratePerCard}/card (${it.slabId})`;
            const cur = bySlab.get(label) ?? { label, lines: 0, cards: 0, revenue: 0 };
            cur.lines += 1;
            cur.cards += it.quantity;
            cur.revenue = round2(cur.revenue + it.lineTotal);
            bySlab.set(label, cur);
          }
        }
        return {
          reportKey,
          title: '4. Rate Slab & Custom Rate Utilization Report',
          generatedAt,
          summary,
          columns: ['Slab / Rate Tier', 'Line Items', 'Total Cards', 'Value (₹)'],
          rows: Array.from(bySlab.values())
            .sort((a, b) => b.cards - a.cards)
            .map((r) => [r.label, r.lines, r.cards, r.revenue]),
        };
      }
      case 'wholesale-ledger': {
        const profiles = this.getPvcCustomerProfiles().filter((p) => p.orderMode === 'WHOLESALE');
        return {
          reportKey,
          title: '5. Wholesale Shops Ledger & Due Aging Report',
          generatedAt,
          summary,
          columns: ['Shop Code', 'Shop Name', 'Owner', 'Mobile', 'PIN', 'Custom Rate', 'Orders', 'Cards', 'Billed (₹)', 'Paid (₹)', 'Due (₹)'],
          rows: profiles.map((p) => [
            p.shopCode || '-',
            p.displayName,
            p.ownerName || '-',
            p.mobile,
            p.pinCode || '-',
            p.customRatePerCard != null ? `₹${p.customRatePerCard}` : 'Slab',
            p.totalOrders,
            p.totalCards,
            p.totalBilled,
            p.totalPaid,
            p.pendingDue,
          ]),
        };
      }
      case 'individual-ledger': {
        const profiles = this.getPvcCustomerProfiles().filter((p) => p.orderMode === 'INDIVIDUAL');
        return {
          reportKey,
          title: '6. Individual Customers PVC Ledger & Due Report',
          generatedAt,
          summary,
          columns: ['Customer Name', 'Mobile', 'Country', 'Orders', 'Cards', 'Billed (₹)', 'Paid (₹)', 'Pending Due (₹)', 'Last Order'],
          rows: profiles.map((p) => [
            p.displayName,
            p.mobile,
            p.country || 'India',
            p.totalOrders,
            p.totalCards,
            p.totalBilled,
            p.totalPaid,
            p.pendingDue,
            p.lastOrderDate || '-',
          ]),
        };
      }
      case 'payment-discount-register': {
        return {
          reportKey,
          title: '7. PVC Payments, Advances & Discount Register',
          generatedAt,
          summary,
          columns: ['Order ID', 'Date', 'Mode', 'Customer / Shop', 'Subtotal (₹)', 'Discount (₹)', 'Reason', 'Net Billed (₹)', 'Advance (₹)', 'Paid Total (₹)', 'Due (₹)', 'Status'],
          rows: orders.map((o) => [
            o.orderId,
            o.orderDate,
            o.orderMode,
            o.shopName || o.customerName,
            o.subtotalAmount ?? o.grandTotal,
            o.discountAmount ?? 0,
            o.discountReason || '-',
            o.grandTotal,
            o.advancePayment,
            o.totalPaid,
            o.remainingDue,
            o.paymentStatus,
          ]),
        };
      }
      case 'delivery-pipeline':
      default: {
        const stages = ['Pending', 'Printing', 'Ready for Delivery', 'Delivered', 'Cancelled'] as const;
        return {
          reportKey: 'delivery-pipeline' as PvcReportKey,
          title: '8. Delivery Turnaround & Print Queue Pipeline',
          generatedAt,
          summary,
          columns: ['Delivery Stage', 'Orders', 'Total Cards', 'Billed Value (₹)', 'Pending Collection (₹)'],
          rows: stages.map((st) => {
            const list = orders.filter((o) => o.deliveryStatus === st);
            return [
              st,
              list.length,
              list.reduce((s, o) => s + o.totalCards, 0),
              round2(list.reduce((s, o) => s + o.grandTotal, 0)),
              round2(list.reduce((s, o) => s + o.remainingDue, 0)),
            ];
          }),
        };
      }
    }
  }

  public collectPvcPayment(
    orderId: string,
    input: { amount: number; paymentMethod?: string; paymentReference?: string; remarks?: string },
    actor: { userId: string; fullName: string }
  ): { order: PvcOrder; receipt: CscPaymentEntry } {
    assertNoForbiddenSensitiveFields(input);
    const order = this.pvcOrders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!order) throw new Error('PVC Order not found.');
    if (order.parentApplicationId) {
      throw new Error(
        `Application-linked PVC order (${order.parentApplicationNo || order.parentApplicationId}) must collect payments through the parent application.`
      );
    }
    const amount = round2(Number(input.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Payment amount must be greater than zero.');
    }
    if (amount > order.remainingDue) {
      throw new Error(`Payment ₹${amount} exceeds remaining due ₹${order.remainingDue}.`);
    }

    const now = new Date().toISOString();
    const receipt: CscPaymentEntry = {
      receiptNumber: this.nextReceiptNo(),
      orderId: order.orderId,
      orderType: 'PVC_ORDER',
      customerId: order.customerId,
      customerName: order.customerName,
      mobile: order.mobile,
      amount,
      paymentType: 'Due Collection',
      paymentMethod: sanitizeText(input.paymentMethod || 'Cash'),
      paymentReference: input.paymentReference ? sanitizeText(input.paymentReference) : undefined,
      paymentDate: now.slice(0, 10),
      operatorId: actor.userId,
      operatorName: actor.fullName,
      remarks: sanitizeText(input.remarks || 'PVC Due Collection'),
      reprintCount: 0,
      createdAt: now,
    };

    order.payments.push(receipt);
    order.additionalPayments = round2(order.additionalPayments + amount);
    order.totalPaid = round2(order.totalPaid + amount);
    order.remainingDue = round2(Math.max(0, order.grandTotal - order.totalPaid));
    order.paymentStatus = computePaymentStatus(order.grandTotal, order.totalPaid);
    order.updatedAt = now;
    return { order, receipt };
  }

  public updatePvcDeliveryStatus(
    orderId: string,
    deliveryStatus: PvcOrder['deliveryStatus']
  ): PvcOrder {
    const order = this.pvcOrders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!order) throw new Error('PVC Order not found.');
    order.deliveryStatus = deliveryStatus;
    order.updatedAt = new Date().toISOString();
    return order;
  }

  // ==========================================================================
  // CUSTOMERS EXTENDED
  // ==========================================================================
  public upsertCustomer(input: {
    customerId?: string;
    fullName: string;
    mobile: string;
    altMobile?: string;
    email?: string;
    address: string;
    district?: string;
    areaType?: 'Rural' | 'Urban';
    blockMunicipalityId?: string;
    blockOrMunicipality?: string;
    aadhaarRawOrLast4?: string;
    remarks?: string;
    accountStatus?: CscCustomerExtended['accountStatus'];
    portalUid?: string;
    referralCode?: string;
    referredByCustomerId?: string;
    referredByCode?: string;
    referralLocked?: boolean;
  }): CscCustomerExtended {
    assertNoForbiddenSensitiveFields(input);
    const fullName = sanitizeText(input.fullName || '');
    const mobile = sanitizeText(input.mobile || '');
    const address = sanitizeText(input.address || '');
    if (fullName.length < 2 || mobile.length < 8) {
      throw new Error('Customer full name and valid mobile number are required.');
    }

    const now = new Date().toISOString();
    const cleanedAadhaar = input.aadhaarRawOrLast4
      ? String(input.aadhaarRawOrLast4).replace(/[^0-9]/g, '')
      : '';
    const aadhaarMasked =
      cleanedAadhaar.length >= 4 ? `XXXX-XXXX-${cleanedAadhaar.slice(-4)}` : undefined;

    if (input.customerId) {
      const existing = this.customers.find((c) => c.customerId === input.customerId);
      if (existing) {
        existing.fullName = fullName;
        existing.mobile = mobile;
        existing.altMobile = sanitizeText(input.altMobile || '');
        existing.email = sanitizeText(input.email || '');
        existing.address = address;
        existing.district = sanitizeText(input.district || existing.district);
        if (input.areaType === 'Rural' || input.areaType === 'Urban') {
          existing.areaType = input.areaType;
        }
        if (input.blockMunicipalityId !== undefined) {
          existing.blockMunicipalityId = sanitizeText(input.blockMunicipalityId) || undefined;
        }
        existing.blockOrMunicipality = sanitizeText(
          input.blockOrMunicipality ?? existing.blockOrMunicipality
        );
        if (aadhaarMasked) existing.aadhaarMasked = aadhaarMasked;
        if (input.remarks !== undefined) existing.remarks = sanitizeText(input.remarks);
        if (input.accountStatus) existing.accountStatus = input.accountStatus;
        if (input.portalUid) existing.portalUid = input.portalUid;
        if (input.referralCode && !existing.referralCode) existing.referralCode = input.referralCode;
        if (!existing.referralLocked && !existing.referredByCustomerId && input.referredByCustomerId) {
          existing.referredByCustomerId = input.referredByCustomerId;
          existing.referredByCode = input.referredByCode;
          existing.referralLocked = true;
        }
        existing.updatedAt = now;
        return existing;
      }
    }

    const cid = input.customerId || this.nextCustomerId();
    const cust: CscCustomerExtended = {
      customerId: cid,
      fullName,
      mobile,
      altMobile: sanitizeText(input.altMobile || ''),
      email: sanitizeText(input.email || ''),
      address: address || 'Local Address',
      district: sanitizeText(input.district || 'North 24 Parganas'),
      ...(input.areaType === 'Rural' || input.areaType === 'Urban'
        ? { areaType: input.areaType }
        : {}),
      ...(input.blockMunicipalityId
        ? { blockMunicipalityId: sanitizeText(input.blockMunicipalityId) }
        : {}),
      blockOrMunicipality: sanitizeText(input.blockOrMunicipality || ''),
      aadhaarMasked,
      registrationDate: now.slice(0, 10),
      remarks: sanitizeText(input.remarks || ''),
      accountStatus: input.accountStatus || 'Active',
      portalUid: input.portalUid,
      referralCode: input.referralCode || `REF-${cid}`,
      referredByCustomerId: input.referredByCustomerId,
      referredByCode: input.referredByCode,
      referralLocked: Boolean(input.referralLocked || input.referredByCustomerId),
      createdAt: now,
      updatedAt: now,
    };
    this.customers.unshift(cust);
    return cust;
  }

  // ==========================================================================
  // CSC ORDERS & APPLICATIONS (PARTS 3, 4, 8, 10, 12, 18)
  // ==========================================================================
  public createCscOrder(
    input: {
      customerId?: string;
      customerName?: string;
      mobile?: string;
      address?: string;
      district?: string;
      areaType?: 'Rural' | 'Urban';
      blockMunicipalityId?: string;
      blockOrMunicipality?: string;
      items: Array<{ serviceId: string; quantity?: number }>;
      applicationDetails?: Record<string, string>;
      discountType?: DiscountType;
      discountValue?: number;
      discountAmount?: number;
      discountReason?: string;
      maxDiscountPercent?: number;
      advancePayment?: number;
      paymentMethod?: string;
      paymentReference?: string;
      adminRemarks?: string;
      ekycMethod?: CscOrderRecord['ekycMethod'];
      ekycStatus?: CscOrderRecord['ekycStatus'];
      externalAckNo?: string;
      pmjayDetails?: CscOrderRecord['pmjayDetails'];
      mmsbyDetails?: CscOrderRecord['mmsbyDetails'];
      npciDetails?: CscOrderRecord['npciDetails'];
      cyberCrimeDetails?: CscOrderRecord['cyberCrimeDetails'];
      orderDate?: string;
      rewardPreview?: {
        scratchDiscountAmount: number;
        referralDiscountAmount: number;
        totalRewardDiscountAmount: number;
        rewardsConsentGranted?: boolean;
      };
    },
    actor: { userId: string; fullName: string }
  ): CscOrderRecord {
    assertNoForbiddenSensitiveFields(input);
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('At least one service must be selected for an order.');
    }

    // Resolve customer (create lightweight record if new customer details provided)
    let customer = input.customerId
      ? this.customers.find((c) => c.customerId === input.customerId)
      : undefined;
    if (!customer && input.customerName && input.mobile) {
      customer = this.customers.find((c) => c.mobile === sanitizeText(input.mobile!));
      if (!customer) {
        customer = this.upsertCustomer({
          fullName: input.customerName,
          mobile: input.mobile,
          address: input.address || 'Walk-in Citizen',
          district: input.district,
          areaType: input.areaType,
          blockMunicipalityId: input.blockMunicipalityId,
          blockOrMunicipality: input.blockOrMunicipality,
        });
      }
    }
    if (!customer) {
      throw new Error('Customer selection or full name + mobile number is required.');
    }

    // Build immutable rate snapshots and reject any service with BLANK / unconfigured rates!
    const snapshots: CscOrderItemSnapshot[] = input.items.map((line, idx) => {
      const svc = this.services.find((s) => s.id === line.serviceId || s.code === line.serviceId);
      if (!svc) throw new Error(`Service '${line.serviceId}' not found.`);
      if (!svc.active || svc.availability === 'Unavailable') {
        throw new Error(`Service '${svc.name}' is currently inactive or unavailable.`);
      }
      if (
        !svc.rateConfigured ||
        svc.serviceCharge === null ||
        svc.govtFee === null ||
        svc.totalAmount === null ||
        svc.unitType === null
      ) {
        throw new Error(
          `Rate is not configured for '${svc.name}'. Admin must configure Service Charge, Government Fee, and Unit Type before creating an order.`
        );
      }

      const qty = Math.max(1, Math.floor(Number(line.quantity ?? 1)));
      const lineServiceCharge = round2(svc.serviceCharge * qty);
      const lineGovtFee = round2(svc.govtFee * qty);
      const lineTotal = round2(lineServiceCharge + lineGovtFee);

      return {
        lineId: `ORDL-${idx + 1}`,
        categoryId: svc.categoryId,
        categoryName: svc.categoryName,
        serviceId: svc.id,
        serviceCode: svc.code,
        serviceName: svc.name,
        quantity: qty,
        unitType: svc.unitType,
        serviceChargeSnapshot: svc.serviceCharge,
        govtFeeSnapshot: svc.govtFee,
        unitTotalSnapshot: svc.totalAmount,
        lineServiceCharge,
        lineGovtFee,
        lineTotal,
        rateEffectiveDate: svc.effectiveDate,
      };
    });

    const primarySnap = snapshots[0];
    const primarySvc = this.services.find((s) => s.id === primarySnap.serviceId)!;
    const totalServiceCharge = round2(snapshots.reduce((s, i) => s + i.lineServiceCharge, 0));
    const totalGovtFee = round2(snapshots.reduce((s, i) => s + i.lineGovtFee, 0));
    const subtotalAmount = round2(totalServiceCharge + totalGovtFee);
    const billing = calculateDiscountedBilling({
      subtotal: subtotalAmount,
      discountType: input.discountType,
      discountValue: input.discountValue,
      flatDiscountAmount: input.discountAmount,
      maxDiscountPercent: input.maxDiscountPercent,
    });
    if (billing.exceedsMaxCap) {
      throw new Error(
        `Discount exceeds maximum allowed cap of ${billing.maxAllowedPercent}% (₹${billing.maxAllowedDiscountAmount}).`
      );
    }
    const manualDiscountAmount = billing.discountAmount;
    const scratchDiscountAmount = round2(Math.max(0, input.rewardPreview?.scratchDiscountAmount ?? 0));
    const referralDiscountAmount = round2(Math.max(0, input.rewardPreview?.referralDiscountAmount ?? 0));
    const totalRewardDiscountAmount = round2(
      Math.min(
        Math.max(0, subtotalAmount - manualDiscountAmount),
        scratchDiscountAmount + referralDiscountAmount
      )
    );
    const combinedDiscount = round2(
      Math.min(subtotalAmount, manualDiscountAmount + totalRewardDiscountAmount)
    );
    const totalAmount = round2(Math.max(0, subtotalAmount - combinedDiscount));
    const advancePayment = round2(Math.max(0, Number(input.advancePayment ?? 0)));
    if (advancePayment > totalAmount) {
      throw new Error(`Advance payment ₹${advancePayment} cannot exceed order Net Payable ₹${totalAmount}.`);
    }

    const now = new Date().toISOString();
    const orderId = this.nextOrderId();
    const orderDate = input.orderDate ? sanitizeText(input.orderDate) : now.slice(0, 10);
    const remainingDue = round2(Math.max(0, totalAmount - advancePayment));

    // Sanitize and mask any Aadhaar numbers inside free-form application details
    const sanitizedDetails: Record<string, string> = {};
    if (input.applicationDetails && typeof input.applicationDetails === 'object') {
      for (const [k, v] of Object.entries(input.applicationDetails)) {
        sanitizedDetails[sanitizeText(k)] = maskAadhaarString(sanitizeText(String(v ?? '')));
      }
    }
    const resolvedOrderAreaType = input.areaType ?? customer.areaType;
    const resolvedOrderBlockId = input.blockMunicipalityId ?? customer.blockMunicipalityId;
    const resolvedOrderBlockName = sanitizeText(
      input.blockOrMunicipality ?? customer.blockOrMunicipality ?? ''
    );
    if (resolvedOrderAreaType) sanitizedDetails.areaType = resolvedOrderAreaType;
    if (resolvedOrderBlockId) sanitizedDetails.blockMunicipalityId = resolvedOrderBlockId;
    if (resolvedOrderBlockName) {
      sanitizedDetails.blockOrMunicipality = resolvedOrderBlockName;
      sanitizedDetails.blockMunicipality = resolvedOrderBlockName;
    }

    const payments: CscPaymentEntry[] = [];
    if (advancePayment > 0) {
      payments.push({
        receiptNumber: this.nextReceiptNo(),
        orderId,
        orderType: 'CSC_ORDER',
        customerId: customer.customerId,
        customerName: customer.fullName,
        mobile: customer.mobile,
        amount: advancePayment,
        paymentType: advancePayment >= totalAmount ? 'Full' : 'Advance',
        paymentMethod: sanitizeText(input.paymentMethod || 'Cash'),
        paymentReference: input.paymentReference ? sanitizeText(input.paymentReference) : undefined,
        paymentDate: orderDate,
        operatorId: actor.userId,
        operatorName: actor.fullName,
        remarks: sanitizeText(input.adminRemarks || 'Initial Order Payment'),
        reprintCount: 0,
        createdAt: now,
      });
    }

    const moduleTag = primarySvc.moduleTag;

    const order: CscOrderRecord = {
      id: orderId,
      orderId,
      customerId: customer.customerId,
      customerName: customer.fullName,
      mobile: customer.mobile,
      ...(resolvedOrderAreaType ? { areaType: resolvedOrderAreaType } : {}),
      ...(resolvedOrderBlockId ? { blockMunicipalityId: resolvedOrderBlockId } : {}),
      ...(resolvedOrderBlockName ? { blockOrMunicipality: resolvedOrderBlockName } : {}),
      selectedCategoryId: primarySnap.categoryId,
      selectedCategoryName: primarySnap.categoryName,
      selectedServiceId: primarySnap.serviceId,
      selectedServiceName: primarySnap.serviceName,
      items: snapshots,
      applicationDetails: sanitizedDetails,
      documents: [],
      serviceCharge: totalServiceCharge,
      govtFee: totalGovtFee,
      subtotalAmount,
      discountType: billing.discountType,
      discountValue: billing.discountValue,
      discountAmount: combinedDiscount,
      manualDiscountAmount,
      scratchDiscountAmount,
      referralDiscountAmount,
      totalRewardDiscountAmount,
      rewardsConsentGranted: input.rewardPreview?.rewardsConsentGranted,
      rewardsRedeemedApplied: false,
      discountReason:
        combinedDiscount > 0 ? sanitizeText(input.discountReason || (totalRewardDiscountAmount > 0 ? 'Counter / Reward Discount' : 'Counter Discount')) : undefined,
      totalAmount,
      advancePayment,
      additionalPayments: 0,
      refundedAmount: 0,
      totalPaid: advancePayment,
      remainingDue,
      orderDate,
      applicationStatus: 'Pending',
      paymentStatus:
        totalAmount === 0 && totalRewardDiscountAmount > 0
          ? 'Paid'
          : computePaymentStatus(totalAmount, advancePayment),
      operatorId: actor.userId,
      operatorName: actor.fullName,
      adminRemarks: sanitizeText(input.adminRemarks || ''),
      moduleTag,
      ekycMethod: input.ekycMethod ?? (moduleTag === 'PMJAY' || moduleTag === 'MMSBY' ? 'Aadhaar OTP' : 'Not Applicable'),
      ekycStatus: input.ekycStatus ?? (moduleTag === 'PMJAY' || moduleTag === 'MMSBY' ? 'Pending' : 'Not Applicable'),
      externalAckNo: input.externalAckNo ? sanitizeText(input.externalAckNo) : undefined,
      pmjayDetails: moduleTag === 'PMJAY' ? input.pmjayDetails : undefined,
      mmsbyDetails:
        moduleTag === 'MMSBY'
          ? {
              beneficiaryName: sanitizeText(input.mmsbyDetails?.beneficiaryName || customer.fullName),
              rationCardNo: input.mmsbyDetails?.rationCardNo
                ? sanitizeText(input.mmsbyDetails.rationCardNo)
                : undefined,
              distinctFromSwasthyaSathiConfirmed: true,
            }
          : undefined,
      npciDetails:
        moduleTag === 'NPCI'
          ? {
              subGroup: primarySvc.subGroup,
              bankName: input.npciDetails?.bankName ? sanitizeText(input.npciDetails.bankName) : undefined,
              pspApp: input.npciDetails?.pspApp ? sanitizeText(input.npciDetails.pspApp) : undefined,
              routedViaBankOrPspConfirmed: true,
            }
          : undefined,
      cyberCrimeDetails:
        moduleTag === 'CYBER_CRIME'
          ? {
              subGroup: primarySvc.subGroup,
              incidentDate: input.cyberCrimeDetails?.incidentDate
                ? sanitizeText(input.cyberCrimeDetails.incidentDate)
                : undefined,
              fraudAmount:
                input.cyberCrimeDetails?.fraudAmount !== undefined
                  ? Number(input.cyberCrimeDetails.fraudAmount)
                  : undefined,
              cyberAcknowledgementNo: input.cyberCrimeDetails?.cyberAcknowledgementNo
                ? sanitizeText(input.cyberCrimeDetails.cyberAcknowledgementNo)
                : undefined,
              helpline1930Advised: true,
              portalUrl: 'https://cybercrime.gov.in/',
            }
          : undefined,
      payments,
      statusHistory: [
        {
          id: `STH-${Date.now()}`,
          previousStatus: null,
          newStatus: 'Pending',
          changedBy: actor.userId,
          remarks: 'Order created with immutable rate snapshot.',
          changedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.orders.unshift(order);
    return order;
  }

  public updateOrderStatus(
    orderId: string,
    nextStatus: CscApplicationStatus,
    actorId: string,
    remarks?: string,
    ekycStatus?: CscOrderRecord['ekycStatus'],
    externalAckNo?: string
  ): CscOrderRecord {
    const order = this.orders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!order) throw new Error('CSC Order not found.');
    if (!ALL_CSC_APPLICATION_STATUSES.includes(nextStatus)) {
      throw new Error(`Invalid CSC application status '${nextStatus}'.`);
    }
    const now = new Date().toISOString();
    const prev = order.applicationStatus;
    order.applicationStatus = nextStatus;
    if (ekycStatus) order.ekycStatus = ekycStatus;
    if (externalAckNo !== undefined) order.externalAckNo = sanitizeText(externalAckNo);
    if (remarks) order.adminRemarks = sanitizeText(remarks);
    order.statusHistory.unshift({
      id: `STH-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      previousStatus: prev,
      newStatus: nextStatus,
      changedBy: actorId,
      remarks: sanitizeText(remarks || `Status changed from ${prev} to ${nextStatus}`),
      changedAt: now,
    });
    order.updatedAt = now;
    return order;
  }

  public collectOrderPayment(
    orderId: string,
    input: {
      amount: number;
      paymentMethod?: string;
      paymentReference?: string;
      remarks?: string;
      isRefund?: boolean;
    },
    actor: { userId: string; fullName: string }
  ): { order: CscOrderRecord; receipt: CscPaymentEntry } {
    assertNoForbiddenSensitiveFields(input);
    const order = this.orders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!order) throw new Error('CSC Order not found.');

    const amount = round2(Number(input.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Amount must be greater than zero.');
    }

    const now = new Date().toISOString();

    if (input.isRefund) {
      const netPaid = round2(order.totalPaid - order.refundedAmount);
      if (amount > netPaid) {
        throw new Error(`Refund ₹${amount} exceeds net paid ₹${netPaid}.`);
      }
      const receipt: CscPaymentEntry = {
        receiptNumber: this.nextReceiptNo(),
        orderId: order.orderId,
        orderType: 'CSC_ORDER',
        customerId: order.customerId,
        customerName: order.customerName,
        mobile: order.mobile,
        amount,
        paymentType: 'Refund',
        paymentMethod: sanitizeText(input.paymentMethod || 'Cash'),
        paymentReference: input.paymentReference ? sanitizeText(input.paymentReference) : undefined,
        paymentDate: now.slice(0, 10),
        operatorId: actor.userId,
        operatorName: actor.fullName,
        remarks: sanitizeText(input.remarks || 'Order Refund'),
        reprintCount: 0,
        createdAt: now,
      };
      order.payments.push(receipt);
      order.refundedAmount = round2(order.refundedAmount + amount);
      const effectivePaid = round2(Math.max(0, order.totalPaid - order.refundedAmount));
      order.remainingDue = round2(Math.max(0, order.totalAmount - effectivePaid));
      order.paymentStatus = computePaymentStatus(
        order.totalAmount,
        order.totalPaid,
        order.refundedAmount
      );
      order.updatedAt = now;
      return { order, receipt };
    }

    if (amount > order.remainingDue) {
      throw new Error(`Payment ₹${amount} exceeds remaining due ₹${order.remainingDue}.`);
    }

    const receipt: CscPaymentEntry = {
      receiptNumber: this.nextReceiptNo(),
      orderId: order.orderId,
      orderType: 'CSC_ORDER',
      customerId: order.customerId,
      customerName: order.customerName,
      mobile: order.mobile,
      amount,
      paymentType: 'Due Collection',
      paymentMethod: sanitizeText(input.paymentMethod || 'Cash'),
      paymentReference: input.paymentReference ? sanitizeText(input.paymentReference) : undefined,
      paymentDate: now.slice(0, 10),
      operatorId: actor.userId,
      operatorName: actor.fullName,
      remarks: sanitizeText(input.remarks || 'Due Collection'),
      reprintCount: 0,
      createdAt: now,
    };

    order.payments.push(receipt);
    order.additionalPayments = round2(order.additionalPayments + amount);
    order.totalPaid = round2(order.totalPaid + amount);
    const effectivePaid = round2(Math.max(0, order.totalPaid - order.refundedAmount));
    order.remainingDue = round2(Math.max(0, order.totalAmount - effectivePaid));
    order.paymentStatus = computePaymentStatus(order.totalAmount, order.totalPaid, order.refundedAmount);
    order.updatedAt = now;
    return { order, receipt };
  }

  // ==========================================================================
  // PRIVATE DOCUMENTS VAULT (PART 10)
  // ==========================================================================
  public uploadDocument(
    input: {
      customerId: string;
      orderId?: string;
      grievanceId?: string;
      category: string;
      docName: string;
      mimeType?: string;
      fileSizeBytes?: number;
      contentBase64?: string;
      storageUrl?: string;
      storagePath?: string;
    },
    actorId: string
  ): CscDocumentRecord {
    assertNoForbiddenSensitiveFields(input);
    const docName = maskAadhaarString(sanitizeText(input.docName || ''));
    if (docName.length < 2) throw new Error('Document name is required.');
    const blockedExts = new Set(['exe', 'bat', 'cmd', 'sh', 'ps1', 'js', 'mjs', 'cjs', 'php', 'html', 'htm', 'svg', 'dll', 'msi']);
    const nameExt = docName.includes('.') ? docName.split('.').pop()!.toLowerCase() : '';
    if (nameExt && blockedExts.has(nameExt)) {
      throw new Error(`Unsafe file extension (.${nameExt}) is prohibited.`);
    }
    const allowedMimes = new Set([
      'application/pdf',
      'image/jpeg',
      'image/jpg',
      'image/png',
      'image/webp',
    ]);
    const mimeType = sanitizeText(input.mimeType || 'application/pdf').toLowerCase();
    if (!allowedMimes.has(mimeType)) {
      throw new Error(`Unsupported MIME type (${mimeType}). Only PDF, JPEG, PNG, and WEBP are allowed.`);
    }
    const fileSizeBytes = Number(input.fileSizeBytes ?? 0);
    if (!Number.isFinite(fileSizeBytes) || fileSizeBytes < 0 || fileSizeBytes > 10 * 1024 * 1024) {
      throw new Error('File size must be between 0 and 10 MB.');
    }

    let safeStorageUrl: string | undefined;
    if (typeof input.storageUrl === 'string' && input.storageUrl.trim()) {
      const candidate = input.storageUrl.trim();
      if (!/^https:\/\/[^\s"'<>]+$/i.test(candidate)) {
        throw new Error('Invalid storageUrl: only HTTPS URLs are permitted.');
      }
      safeStorageUrl = candidate.slice(0, 1000);
    }

    let safeStoragePath: string | undefined;
    if (typeof input.storagePath === 'string' && input.storagePath.trim()) {
      const candidate = input.storagePath.trim();
      if (
        candidate.includes('\0') ||
        candidate.includes('\\') ||
        /%2e|%2f|%5c/i.test(candidate) ||
        candidate.split('/').some((s) => s === '.' || s === '..' || s.includes('..'))
      ) {
        throw new Error('Invalid storagePath: path traversal or disallowed characters detected.');
      }
      const root = candidate.split('/').filter(Boolean)[0] || '';
      if (!['csc-documents', 'cscDocuments', 'customers', 'documents'].includes(root)) {
        throw new Error(`Invalid storagePath root "${root}".`);
      }
      safeStoragePath = sanitizeText(candidate).slice(0, 300);
    }

    const now = new Date().toISOString();
    const doc: CscDocumentRecord = {
      docId: this.nextDocId(),
      customerId: input.customerId,
      orderId: input.orderId,
      grievanceId: input.grievanceId,
      category: sanitizeText(input.category || 'Supporting Proof'),
      docName,
      mimeType,
      fileSizeBytes,
      contentBase64: undefined,
      storageUrl: safeStorageUrl,
      storagePath: safeStoragePath,
      verificationStatus: 'Pending',
      uploadedBy: actorId,
      uploadedAt: now,
      auditTrail: [
        {
          id: `DA-${Date.now()}`,
          action: 'UPLOADED',
          actorId,
          note: `Uploaded private document '${docName}'`,
          at: now,
        },
      ],
    };

    this.documents.unshift(doc);
    if (input.orderId) {
      const ord = this.orders.find((o) => o.orderId === input.orderId && o.customerId === input.customerId);
      if (ord) ord.documents.unshift(doc);
    }
    if (input.grievanceId) {
      const grv = this.grievances.find(
        (g) => g.internalTrackingId === input.grievanceId && (!g.customerId || g.customerId === input.customerId)
      );
      if (grv) grv.uploadedDocuments.unshift(doc);
    }
    return doc;
  }

  public verifyOrRejectDocument(
    docId: string,
    status: 'Verified' | 'Rejected' | 'Re-upload Requested',
    actorId: string,
    reason?: string
  ): CscDocumentRecord {
    const doc = this.documents.find((d) => d.docId === docId);
    if (!doc) throw new Error('Document not found.');
    const now = new Date().toISOString();
    doc.verificationStatus = status;
    doc.verifiedBy = actorId;
    doc.verifiedAt = now;
    if (status !== 'Verified') {
      doc.rejectionReason = sanitizeText(reason || 'Document requires correction.');
    } else {
      doc.rejectionReason = undefined;
    }
    doc.auditTrail.unshift({
      id: `DA-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      action:
        status === 'Verified'
          ? 'VERIFIED'
          : status === 'Re-upload Requested'
          ? 'REUPLOAD_REQUESTED'
          : 'REJECTED',
      actorId,
      note: sanitizeText(reason || `Marked ${status}`),
      at: now,
    });
    return doc;
  }

  // ==========================================================================
  // GRIEVANCE & RTI TRACKING (PART 9)
  // ==========================================================================
  public createGrievance(
    input: {
      customerId?: string;
      customerName: string;
      mobile: string;
      address?: string;
      district?: string;
      areaType?: 'Rural' | 'Urban';
      blockMunicipalityId?: string;
      blockOrMunicipality?: string;
      complaintCategory: string;
      serviceType: GrievanceServiceType;
      department?: string;
      authority?: string;
      complaintSubject: string;
      complaintDetails: string;
      externalAckNo?: string;
      serviceCharge?: number;
      govtFee?: number;
      paidAmount?: number;
      followUpDate?: string;
      isRti?: boolean;
      rtiType?: GrievanceRecord['rtiType'];
      pioName?: string;
      faaName?: string;
      adminRemarks?: string;
    },
    actor: { userId: string; fullName: string }
  ): GrievanceRecord {
    assertNoForbiddenSensitiveFields(input);
    if (!GRIEVANCE_SERVICE_TYPES.includes(input.serviceType)) {
      throw new Error('Invalid Grievance / RTI Service Type selected.');
    }
    const linkedCust = input.customerId
      ? this.customers.find((c) => c.customerId === input.customerId)
      : undefined;
    const customerName = sanitizeText(input.customerName || linkedCust?.fullName || '');
    const mobile = sanitizeText(input.mobile || linkedCust?.mobile || '');
    const complaintSubject = sanitizeText(input.complaintSubject || '');
    if (customerName.length < 2 || mobile.length < 8 || complaintSubject.length < 3) {
      throw new Error('Customer name, mobile, and complaint subject are required.');
    }

    const serviceCharge = round2(Math.max(0, Number(input.serviceCharge ?? 0)));
    const govtFee = round2(Math.max(0, Number(input.govtFee ?? 0)));
    const totalAmount = round2(serviceCharge + govtFee);
    const paidAmount = round2(Math.max(0, Number(input.paidAmount ?? 0)));
    if (paidAmount > totalAmount) {
      throw new Error('Paid amount cannot exceed Total Grievance Fee.');
    }

    const now = new Date().toISOString();
    const trackingId = this.nextGrievanceId();
    const resolvedAreaType = input.areaType ?? linkedCust?.areaType;
    const resolvedBlockId = input.blockMunicipalityId ?? linkedCust?.blockMunicipalityId;
    const resolvedBlockName = sanitizeText(
      input.blockOrMunicipality ?? linkedCust?.blockOrMunicipality ?? ''
    );
    const record: GrievanceRecord = {
      id: trackingId,
      internalTrackingId: trackingId,
      externalAckNo: sanitizeText(input.externalAckNo || ''),
      customerId: linkedCust?.customerId ?? input.customerId,
      customerName,
      mobile,
      address: sanitizeText(input.address || linkedCust?.address || ''),
      district: sanitizeText(input.district || 'North 24 Parganas'),
      ...(resolvedAreaType ? { areaType: resolvedAreaType } : {}),
      ...(resolvedBlockId ? { blockMunicipalityId: resolvedBlockId } : {}),
      blockOrMunicipality: resolvedBlockName,
      complaintCategory: sanitizeText(input.complaintCategory),
      serviceType: input.serviceType,
      department: sanitizeText(input.department || 'General Administration'),
      authority: sanitizeText(input.authority || 'Public Grievance Officer'),
      complaintSubject,
      complaintDetails: maskAadhaarString(sanitizeText(input.complaintDetails || '')),
      uploadedDocuments: [],
      serviceCharge,
      govtFee,
      totalAmount,
      paidAmount,
      remainingDue: round2(Math.max(0, totalAmount - paidAmount)),
      paymentStatus: computePaymentStatus(totalAmount, paidAmount),
      submissionDate: now.slice(0, 10),
      followUpDate: input.followUpDate
        ? sanitizeText(input.followUpDate)
        : new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10),
      complaintStatus: 'Submitted',
      isRti: Boolean(input.isRti || input.complaintCategory.toLowerCase().includes('rti')),
      rtiType: input.rtiType,
      pioName: input.pioName ? sanitizeText(input.pioName) : undefined,
      faaName: input.faaName ? sanitizeText(input.faaName) : undefined,
      adminRemarks: sanitizeText(input.adminRemarks || ''),
      operatorId: actor.userId,
      operatorName: actor.fullName,
      followUps: [],
      statusHistory: [
        {
          id: `GSTH-${Date.now()}`,
          previousStatus: null,
          newStatus: 'Submitted',
          changedBy: actor.userId,
          remarks: 'Grievance / RTI dossier registered for tracking.',
          changedAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.grievances.unshift(record);
    return record;
  }

  public updateGrievanceStatus(
    trackingId: string,
    input: {
      complaintStatus?: GrievanceStatus;
      status?: GrievanceStatus;
      externalAckNo?: string;
      replySummary?: string;
      followUpDate?: string;
      followUpNotes?: string;
      followUpNote?: string;
      paymentAmount?: number;
      adminRemarks?: string;
    },
    actorId: string
  ): GrievanceRecord {
    const grv = this.grievances.find(
      (g) => g.internalTrackingId === trackingId || g.id === trackingId
    );
    if (!grv) throw new Error('Grievance / RTI record not found.');
    const nextStatus = input.complaintStatus ?? input.status;
    if (!nextStatus || !ALL_GRIEVANCE_STATUSES.includes(nextStatus)) {
      throw new Error(`Invalid grievance status '${nextStatus}'.`);
    }

    const now = new Date().toISOString();
    const prev = grv.complaintStatus;
    grv.complaintStatus = nextStatus;
    if (input.externalAckNo !== undefined) grv.externalAckNo = sanitizeText(input.externalAckNo);
    if (input.replySummary !== undefined) grv.replySummary = sanitizeText(input.replySummary);
    if (input.followUpDate) grv.followUpDate = sanitizeText(input.followUpDate);
    if (input.adminRemarks !== undefined) grv.adminRemarks = sanitizeText(input.adminRemarks);

    if (input.paymentAmount !== undefined && Number(input.paymentAmount) > 0) {
      const addAmt = round2(Number(input.paymentAmount));
      if (addAmt > grv.remainingDue) {
        throw new Error(`Payment ₹${addAmt} exceeds remaining grievance due ₹${grv.remainingDue}.`);
      }
      grv.paidAmount = round2(grv.paidAmount + addAmt);
      grv.remainingDue = round2(Math.max(0, grv.totalAmount - grv.paidAmount));
      grv.paymentStatus = computePaymentStatus(grv.totalAmount, grv.paidAmount);
    }

    const noteText = input.followUpNotes ?? input.followUpNote;
    if (noteText) {
      grv.followUps.unshift({
        id: `GFU-${Date.now()}`,
        followUpDate: now.slice(0, 10),
        notes: sanitizeText(noteText),
        nextActionDate: input.followUpDate,
        recordedBy: actorId,
        createdAt: now,
      });
    }

    grv.statusHistory.unshift({
      id: `GSTH-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      previousStatus: prev,
      newStatus: nextStatus,
      changedBy: actorId,
      remarks: sanitizeText(noteText || input.adminRemarks || `Moved to ${nextStatus}`),
      changedAt: now,
    });
    grv.updatedAt = now;
    return grv;
  }

  // ==========================================================================
  // RECEIPT LOOKUP, PVC A4 INVOICE & REPRINT (PART 12)
  // ==========================================================================
  private static readonly DEFAULT_CENTER = {
    name: 'MUN COMPUTER',
    address: 'Authorized CSC & Citizen Services Center, India',
    mobile: '+91 9000000000',
    email: 'support@muncomputer.in',
    website: '',
  };

  public getReceiptPayload(receiptNumber: string, incrementReprint = false) {
    for (const ord of this.orders) {
      const p = ord.payments.find((pay) => pay.receiptNumber === receiptNumber);
      if (p) {
        if (incrementReprint) p.reprintCount += 1;
        const paidAmt = round2(ord.totalPaid - ord.refundedAmount);
        return {
          receipt: p,
          center: CscStore.DEFAULT_CENTER,
          orderSummary: {
            orderId: ord.orderId,
            customerName: ord.customerName,
            mobile: ord.mobile,
            country: 'India',
            items: ord.items.map((it) => ({
              name: it.serviceName,
              qty: it.quantity,
              serviceCharge: it.serviceChargeSnapshot,
              govtFee: it.govtFeeSnapshot,
              total: it.lineTotal,
            })),
            subtotalAmount: ord.subtotalAmount ?? round2(ord.serviceCharge + ord.govtFee),
            discountType: ord.discountType,
            discountValue: ord.discountValue,
            discountAmount: ord.discountAmount ?? 0,
            manualDiscountAmount: ord.manualDiscountAmount ?? ord.discountAmount ?? 0,
            scratchDiscountAmount: ord.scratchDiscountAmount ?? 0,
            referralDiscountAmount: ord.referralDiscountAmount ?? 0,
            totalRewardDiscountAmount: ord.totalRewardDiscountAmount ?? 0,
            discountReason: ord.discountReason,
            totalAmount: ord.totalAmount,
            paidAmount: paidAmt,
            remainingDue: ord.remainingDue,
          },
          orderId: ord.orderId,
          orderType: 'CSC_ORDER' as const,
          customerName: ord.customerName,
          mobile: ord.mobile,
          serviceCharge: ord.serviceCharge,
          govtFee: ord.govtFee,
          totalAmount: ord.totalAmount,
          totalPaid: paidAmt,
          remainingDue: ord.remainingDue,
          orderDate: ord.orderDate,
          items: ord.items.map((it) => ({
            name: it.serviceName,
            quantity: it.quantity,
            unitLabel: it.unitType,
            serviceCharge: it.lineServiceCharge,
            govtFee: it.lineGovtFee,
            lineTotal: it.lineTotal,
          })),
        };
      }
    }
    for (const pvc of this.pvcOrders) {
      const p = pvc.payments.find((pay) => pay.receiptNumber === receiptNumber);
      if (p) {
        if (incrementReprint) p.reprintCount += 1;
        return this.buildPvcInvoiceOrReceiptPayload(pvc, p);
      }
    }
    throw new Error(`Receipt '${receiptNumber}' not found.`);
  }

  public buildPvcInvoiceOrReceiptPayload(pvc: PvcOrder, payment?: CscPaymentEntry) {
    if (!pvc.invoiceNo) {
      pvc.invoiceNo = `INV-${pvc.orderId}`;
    }
    const invoiceNo = pvc.invoiceNo;
    const shop = pvc.shopId ? this.wholesaleShops.find((s) => s.id === pvc.shopId) : undefined;
    const customerLabel = pvc.shopName ? `${pvc.shopName} (${pvc.customerName})` : pvc.customerName;
    const receipt: CscPaymentEntry = payment ?? {
      receiptNumber: invoiceNo,
      orderId: pvc.orderId,
      orderType: 'PVC_ORDER',
      customerId: pvc.customerId,
      customerName: customerLabel,
      mobile: pvc.mobile,
      amount: pvc.totalPaid,
      paymentType: pvc.totalPaid >= pvc.grandTotal ? 'Full' : pvc.totalPaid > 0 ? 'Advance' : 'Due Collection',
      paymentMethod: pvc.payments[0]?.paymentMethod || 'Counter Bill',
      paymentDate: pvc.orderDate,
      operatorId: pvc.operatorId,
      operatorName: pvc.operatorName,
      remarks: pvc.remarks || 'PVC Card Printing A4 Invoice',
      reprintCount: 0,
      createdAt: pvc.createdAt,
    };

    return {
      receipt,
      invoiceNo,
      parentApplicationId: pvc.parentApplicationId,
      parentApplicationNo: pvc.parentApplicationNo,
      center: CscStore.DEFAULT_CENTER,
      orderSummary: {
        orderId: pvc.orderId,
        invoiceNo,
        parentApplicationNo: pvc.parentApplicationNo,
        customerName: customerLabel,
        mobile: pvc.mobile,
        address: pvc.address,
        country: pvc.country || 'India',
        pinCode: pvc.pinCode,
        gstNumber: shop?.gstNumber,
        subtotalAmount: pvc.subtotalAmount ?? pvc.grandTotal,
        discountType: pvc.discountType,
        discountValue: pvc.discountValue,
        discountAmount: pvc.discountAmount ?? 0,
        discountReason: pvc.discountReason,
        items: pvc.items.map((it) => ({
          name: `${it.cardTypeName} (${pvc.orderMode} @ ₹${it.ratePerCard}/card)`,
          qty: it.quantity,
          serviceCharge: it.ratePerCard,
          govtFee: 0,
          total: it.lineTotal,
        })),
        totalAmount: pvc.grandTotal,
        paidAmount: pvc.totalPaid,
        remainingDue: pvc.remainingDue,
      },
      orderId: pvc.orderId,
      orderType: 'PVC_ORDER' as const,
      customerName: customerLabel,
      mobile: pvc.mobile,
      serviceCharge: pvc.grandTotal,
      govtFee: 0,
      totalAmount: pvc.grandTotal,
      totalPaid: pvc.totalPaid,
      remainingDue: pvc.remainingDue,
      orderDate: pvc.orderDate,
      items: pvc.items.map((it) => ({
        name: `${it.cardTypeName} (${pvc.orderMode})`,
        quantity: it.quantity,
        unitLabel: `₹${it.ratePerCard}/card`,
        serviceCharge: it.lineTotal,
        govtFee: 0,
        lineTotal: it.lineTotal,
      })),
    };
  }

  public getPvcInvoicePayload(orderId: string) {
    const pvc = this.pvcOrders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!pvc) throw new Error(`PVC Order '${orderId}' not found.`);
    if (!pvc.invoiceNo) {
      pvc.invoiceNo = `INV-${pvc.orderId}`;
    }
    const latestPayment = pvc.payments[pvc.payments.length - 1];
    return this.buildPvcInvoiceOrReceiptPayload(pvc, latestPayment);
  }

  public listAllReceipts(): CscPaymentEntry[] {
    const list: CscPaymentEntry[] = [];
    for (const o of this.orders) list.push(...o.payments);
    for (const p of this.pvcOrders) list.push(...p.payments);
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  // ==========================================================================
  // ADMIN 24-KPI DASHBOARD (PART 13)
  // ==========================================================================
  public getDashboardKpis(filter?: { fromDate?: string; toDate?: string }): CscAdminDashboardKpis {
    const todayIso = new Date().toISOString().slice(0, 10);
    const monthPrefix = todayIso.slice(0, 7);

    const inRange = (dStr: string) => {
      const iso = dStr.slice(0, 10);
      if (filter?.fromDate && iso < filter.fromDate) return false;
      if (filter?.toDate && iso > filter.toDate) return false;
      return true;
    };

    const filteredOrders = this.orders.filter((o) => inRange(o.orderDate));
    const filteredPvc = this.pvcOrders.filter((p) => inRange(p.orderDate));
    const filteredGrievances = this.grievances.filter((g) => inRange(g.submissionDate));

    const pendingStatuses = new Set<CscApplicationStatus>([
      'Draft',
      'Pending',
      'Document Required',
      'e-KYC Pending',
    ]);
    const processingStatuses = new Set<CscApplicationStatus>([
      'Document Verified',
      'Ready to Process',
      'Processing',
      'e-KYC Completed',
      'Submitted',
      'Under Verification',
      'Approved',
      'Card Generated',
      'Card Downloaded',
    ]);
    const completedStatuses = new Set<CscApplicationStatus>(['Delivered', 'Completed']);

    const orderSales = filteredOrders
      .filter((o) => o.applicationStatus !== 'Cancelled')
      .reduce((s, o) => s + o.totalAmount, 0);
    const pvcSales = filteredPvc
      .filter((p) => p.deliveryStatus !== 'Cancelled')
      .reduce((s, p) => s + p.grandTotal, 0);
    const grvSales = filteredGrievances.reduce((s, g) => s + g.totalAmount, 0);
    const totalSales = round2(orderSales + pvcSales + grvSales);

    const orderCollection = filteredOrders.reduce(
      (s, o) => s + Math.max(0, o.totalPaid - o.refundedAmount),
      0
    );
    const pvcCollection = filteredPvc.reduce((s, p) => s + p.totalPaid, 0);
    const grvCollection = filteredGrievances.reduce((s, g) => s + g.paidAmount, 0);
    const totalCollection = round2(orderCollection + pvcCollection + grvCollection);

    const totalDue = round2(
      filteredOrders
        .filter((o) => o.applicationStatus !== 'Cancelled')
        .reduce((s, o) => s + o.remainingDue, 0) +
        filteredPvc
          .filter((p) => p.deliveryStatus !== 'Cancelled')
          .reduce((s, p) => s + p.remainingDue, 0) +
        filteredGrievances.reduce((s, g) => s + g.remainingDue, 0)
    );

    const todaysSales = round2(
      this.orders
        .filter((o) => o.orderDate === todayIso && o.applicationStatus !== 'Cancelled')
        .reduce((s, o) => s + o.totalAmount, 0) +
        this.pvcOrders
          .filter((p) => p.orderDate === todayIso && p.deliveryStatus !== 'Cancelled')
          .reduce((s, p) => s + p.grandTotal, 0)
    );
    const monthlySales = round2(
      this.orders
        .filter((o) => o.orderDate.startsWith(monthPrefix) && o.applicationStatus !== 'Cancelled')
        .reduce((s, o) => s + o.totalAmount, 0) +
        this.pvcOrders
          .filter((p) => p.orderDate.startsWith(monthPrefix) && p.deliveryStatus !== 'Cancelled')
          .reduce((s, p) => s + p.grandTotal, 0)
    );

    const statusBreakdown: Record<string, number> = {};
    for (const o of filteredOrders) {
      statusBreakdown[o.applicationStatus] = (statusBreakdown[o.applicationStatus] ?? 0) + 1;
    }

    const catMap = new Map<string, { categoryName: string; orders: number; sales: number }>();
    for (const o of filteredOrders) {
      const cur = catMap.get(o.selectedCategoryName) ?? {
        categoryName: o.selectedCategoryName,
        orders: 0,
        sales: 0,
      };
      cur.orders += 1;
      cur.sales = round2(cur.sales + o.totalAmount);
      catMap.set(o.selectedCategoryName, cur);
    }

    const dayMap = new Map<string, { date: string; sales: number; collection: number; orders: number }>();
    for (const o of filteredOrders) {
      const cur = dayMap.get(o.orderDate) ?? { date: o.orderDate, sales: 0, collection: 0, orders: 0 };
      cur.sales = round2(cur.sales + o.totalAmount);
      cur.collection = round2(cur.collection + Math.max(0, o.totalPaid - o.refundedAmount));
      cur.orders += 1;
      dayMap.set(o.orderDate, cur);
    }
    for (const p of filteredPvc) {
      const cur = dayMap.get(p.orderDate) ?? { date: p.orderDate, sales: 0, collection: 0, orders: 0 };
      cur.sales = round2(cur.sales + p.grandTotal);
      cur.collection = round2(cur.collection + p.totalPaid);
      cur.orders += 1;
      dayMap.set(p.orderDate, cur);
    }

    return {
      totalCustomers: this.customers.length,
      totalCategories: this.categories.length,
      totalServices: this.services.length,
      activeServices: this.services.filter((s) => s.active).length,
      inactiveServices: this.services.filter((s) => !s.active).length,
      totalOrders: filteredOrders.length + filteredPvc.length,
      pendingApplications: filteredOrders.filter((o) => pendingStatuses.has(o.applicationStatus)).length,
      processingApplications: filteredOrders.filter((o) => processingStatuses.has(o.applicationStatus)).length,
      completedApplications: filteredOrders.filter((o) => completedStatuses.has(o.applicationStatus)).length,
      totalSales,
      totalCollection,
      totalDue,
      todaysSales,
      monthlySales,
      pvcIndividualOrders: filteredPvc.filter((p) => p.orderMode === 'INDIVIDUAL').length,
      pvcWholesaleOrders: filteredPvc.filter((p) => p.orderMode === 'WHOLESALE').length,
      totalPvcCardsPrinted: filteredPvc
        .filter((p) => p.deliveryStatus !== 'Cancelled')
        .reduce((s, p) => s + p.totalCards, 0),
      pvcPendingOrders: filteredPvc.filter(
        (p) => p.deliveryStatus === 'Pending' || p.deliveryStatus === 'Printing'
      ).length,
      totalGrievances: filteredGrievances.length,
      pendingGrievances: filteredGrievances.filter(
        (g) => !['Resolved', 'Rejected', 'Closed'].includes(g.complaintStatus)
      ).length,
      mmsbyOrders: filteredOrders.filter((o) => o.moduleTag === 'MMSBY').length,
      ayushmanBharatOrders: filteredOrders.filter((o) => o.moduleTag === 'PMJAY').length,
      ekycPending: filteredOrders.filter((o) => o.ekycStatus === 'Pending').length,
      ekycCompleted: filteredOrders.filter((o) => o.ekycStatus === 'Completed').length,
      statusBreakdown,
      dailySalesTrend: Array.from(dayMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
      categoryBreakdown: Array.from(catMap.values()).sort((a, b) => b.sales - a.sales),
    };
  }

  public purgeOperationalRecords(): void {
    this.customers = [];
    this.orders = [];
    this.pvcOrders = [];
    this.grievances = [];
    this.documents = [];
    this.rateHistory = [];
    this.serviceHistory = [];
  }

  public purgeDemoRecords(): void {
    const isDemoText = (v: unknown) => {
      const s = String(v ?? '').trim().toLowerCase();
      return (
        s.includes('+880') ||
        s.includes('dhaka') ||
        s.includes('bangladesh') ||
        s.includes('rabiul sk') ||
        s.includes('sultana khatun') ||
        s.includes('9830100991') ||
        s.includes('9830100992') ||
        /\b(demo|sample|dummy|fixture|test_seed)\b/i.test(s)
      );
    };
    const removedCustomerIds = new Set<string>();
    this.customers = this.customers.filter((c) => {
      const demo = isDemoText(c.fullName) || isDemoText(c.mobile);
      if (demo && c.customerId) removedCustomerIds.add(c.customerId);
      return !demo;
    });
    this.orders = this.orders.filter((o) => !isDemoText(o.customerName) && !isDemoText(o.mobile));
    this.pvcOrders = this.pvcOrders.filter((p) => !isDemoText(p.customerName) && !isDemoText(p.mobile));
    this.grievances = this.grievances.filter((g) => !isDemoText(g.customerName) && !isDemoText(g.mobile));
    this.documents = this.documents.filter(
      (d) => !removedCustomerIds.has(d.customerId) && !isDemoText(d.docName)
    );
  }

  public exportSnapshot() {
    return {
      categories: this.categories,
      services: this.services,
      rateHistory: this.rateHistory,
      serviceHistory: this.serviceHistory,
      pvcCardTypes: this.pvcCardTypes,
      pvcSlabs: this.pvcSlabs,
      pvcRateHistory: this.pvcRateHistory,
      wholesaleShops: this.wholesaleShops,
      pvcOrders: this.pvcOrders,
      customers: this.customers,
      orders: this.orders,
      grievances: this.grievances,
      documents: this.documents,
      paymentMethods: this.paymentMethods,
      deletedSlabIds: Array.from(this.deletedSlabIds),
      deletedCategoryIds: Array.from(this.deletedCategoryIds),
      deletedServiceIds: Array.from(this.deletedServiceIds),
      sequences: {
        orderSeq: this.orderSeq,
        pvcOrderSeq: this.pvcOrderSeq,
        pvcOrderYearSeq: { ...this.pvcOrderYearSeq },
        grievanceSeq: this.grievanceSeq,
        receiptSeq: this.receiptSeq,
        docSeq: this.docSeq,
        customSvcSeq: this.customSvcSeq,
        shopSeq: this.shopSeq,
        custSeq: this.custSeq,
      },
    };
  }

  public hydrateSnapshot(
    snapshot?: ReturnType<CscStore['exportSnapshot']> | null,
    opts?: { exactRestore?: boolean }
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const exact = Boolean(opts?.exactRestore);
    this.deletedSlabIds = new Set(
      Array.isArray(snapshot.deletedSlabIds) ? snapshot.deletedSlabIds.filter(Boolean) : []
    );
    this.deletedCategoryIds = new Set(
      Array.isArray(snapshot.deletedCategoryIds) ? snapshot.deletedCategoryIds.filter(Boolean) : []
    );
    this.deletedServiceIds = new Set(
      Array.isArray(snapshot.deletedServiceIds) ? snapshot.deletedServiceIds.filter(Boolean) : []
    );

    if (Array.isArray(snapshot.categories)) {
      this.categories = snapshot.categories.filter((c) => c && !this.deletedCategoryIds.has(c.id));
    }
    if (Array.isArray(snapshot.services)) {
      this.services = snapshot.services.filter((s) => s && !this.deletedServiceIds.has(s.id));
    }
    if (Array.isArray(snapshot.rateHistory)) this.rateHistory = snapshot.rateHistory;
    if (Array.isArray(snapshot.serviceHistory)) this.serviceHistory = snapshot.serviceHistory;
    if (Array.isArray(snapshot.pvcCardTypes)) this.pvcCardTypes = snapshot.pvcCardTypes;
    if (Array.isArray(snapshot.pvcSlabs)) {
      const hydratedSlabs = snapshot.pvcSlabs.filter((s) => s && !this.deletedSlabIds.has(s.id));
      const indSlabs = hydratedSlabs.filter((s) => s.mode === 'INDIVIDUAL');
      const allUntouchedOldSample =
        indSlabs.length > 0 &&
        indSlabs.every(
          (s) =>
            /^PVC-IND-SLAB-[1-6]$/.test(s.id) &&
            (s.updatedBy === 'SYSTEM_SAMPLE' || !s.updatedBy)
        );
      if (
        !exact &&
        allUntouchedOldSample &&
        (indSlabs.some((s) => s.id === 'PVC-IND-SLAB-6') || indSlabs.length !== 5)
      ) {
        const wholesaleSlabs = hydratedSlabs.filter((s) => s.mode !== 'INDIVIDUAL');
        this.pvcSlabs = [
          ...buildInitialIndividualPvcSlabs(new Date().toISOString()),
          ...wholesaleSlabs,
        ];
      } else {
        this.pvcSlabs = hydratedSlabs;
      }
    }
    if (Array.isArray(snapshot.pvcRateHistory)) this.pvcRateHistory = snapshot.pvcRateHistory;
    if (Array.isArray(snapshot.wholesaleShops)) this.wholesaleShops = snapshot.wholesaleShops;
    if (Array.isArray(snapshot.pvcOrders)) this.pvcOrders = snapshot.pvcOrders;
    if (Array.isArray(snapshot.customers)) {
      if (exact) {
        this.customers = fastCloneSnapshotValue(snapshot.customers);
      } else {
        const merged = new Map<string, CscCustomerExtended>();
        for (const live of this.customers) {
          if (live && live.customerId) {
            merged.set(live.customerId, live);
          }
        }
        for (const incoming of snapshot.customers) {
          if (!incoming || !incoming.customerId) continue;
          const cloned = fastCloneSnapshotValue(incoming);
          const existing = merged.get(cloned.customerId);
          if (!existing || compareCustomerFreshness(cloned, existing, 1, 2) > 0) {
            merged.set(cloned.customerId, cloned);
          }
        }
        this.customers = Array.from(merged.values());
      }
    }
    if (Array.isArray(snapshot.orders)) this.orders = snapshot.orders;
    if (Array.isArray(snapshot.grievances)) this.grievances = snapshot.grievances;
    if (Array.isArray(snapshot.documents)) this.documents = snapshot.documents;
    if (Array.isArray(snapshot.paymentMethods)) this.paymentMethods = snapshot.paymentMethods;

    if (snapshot.sequences && typeof snapshot.sequences === 'object') {
      const s = snapshot.sequences as {
        orderSeq?: number;
        pvcOrderSeq?: number;
        pvcOrderYearSeq?: Record<string, number>;
        grievanceSeq?: number;
        receiptSeq?: number;
        docSeq?: number;
        customSvcSeq?: number;
        shopSeq?: number;
        custSeq?: number;
      };
      if (typeof s.orderSeq === 'number') this.orderSeq = exact ? s.orderSeq : Math.max(this.orderSeq, s.orderSeq);
      if (typeof s.pvcOrderSeq === 'number') this.pvcOrderSeq = exact ? s.pvcOrderSeq : Math.max(this.pvcOrderSeq, s.pvcOrderSeq);
      if (s.pvcOrderYearSeq && typeof s.pvcOrderYearSeq === 'object') {
        if (exact) this.pvcOrderYearSeq = {};
        for (const [yr, val] of Object.entries(s.pvcOrderYearSeq)) {
          if (typeof val === 'number' && Number.isFinite(val)) {
            this.pvcOrderYearSeq[yr] = exact ? val : Math.max(this.pvcOrderYearSeq[yr] ?? 0, val);
          }
        }
      }
      if (typeof s.grievanceSeq === 'number') this.grievanceSeq = exact ? s.grievanceSeq : Math.max(this.grievanceSeq, s.grievanceSeq);
      if (typeof s.receiptSeq === 'number') this.receiptSeq = exact ? s.receiptSeq : Math.max(this.receiptSeq, s.receiptSeq);
      if (typeof s.docSeq === 'number') this.docSeq = exact ? s.docSeq : Math.max(this.docSeq, s.docSeq);
      if (typeof s.customSvcSeq === 'number') this.customSvcSeq = exact ? s.customSvcSeq : Math.max(this.customSvcSeq, s.customSvcSeq);
      if (typeof s.shopSeq === 'number') this.shopSeq = exact ? s.shopSeq : Math.max(this.shopSeq, s.shopSeq);
      if (typeof s.custSeq === 'number') this.custSeq = exact ? s.custSeq : Math.max(this.custSeq, s.custSeq);
    }
    this.syncPvcYearSequencesFromOrders();

    // Automatically clean up any legacy same-name duplicate CSC services on hydration (preserve exact snapshots on verified restore)
    if (!exact) {
      this.deduplicateServicesByName();
    }
  }

  public relinkCustomer(
    fromCustomerId: string,
    toCustomerId: string,
    survivingName?: string
  ): {
    relinkedPvcOrders: number;
    relinkedCscOrders: number;
    relinkedGrievances: number;
    relinkedDocuments: number;
  } {
    let relinkedPvcOrders = 0;
    let relinkedCscOrders = 0;
    let relinkedGrievances = 0;
    let relinkedDocuments = 0;
    const now = new Date().toISOString();

    for (const pvc of this.pvcOrders) {
      if (pvc.customerId === fromCustomerId) {
        pvc.customerId = toCustomerId;
        if (survivingName && pvc.orderMode === 'INDIVIDUAL') {
          pvc.customerName = survivingName;
        }
        pvc.updatedAt = now;
        for (const pay of pvc.payments) {
          if (pay.customerId === fromCustomerId) pay.customerId = toCustomerId;
        }
        relinkedPvcOrders += 1;
      }
    }

    for (const ord of this.orders) {
      if (ord.customerId === fromCustomerId) {
        ord.customerId = toCustomerId;
        if (survivingName) ord.customerName = survivingName;
        ord.updatedAt = now;
        for (const pay of ord.payments) {
          if (pay.customerId === fromCustomerId) pay.customerId = toCustomerId;
        }
        relinkedCscOrders += 1;
      }
    }

    for (const g of this.grievances) {
      if (g.customerId === fromCustomerId) {
        g.customerId = toCustomerId;
        if (survivingName) g.customerName = survivingName;
        g.updatedAt = now;
        relinkedGrievances += 1;
      }
    }

    for (const doc of this.documents) {
      if (doc.customerId === fromCustomerId) {
        doc.customerId = toCustomerId;
        relinkedDocuments += 1;
      }
    }

    return {
      relinkedPvcOrders,
      relinkedCscOrders,
      relinkedGrievances,
      relinkedDocuments,
    };
  }
}
