import { ErpStore } from './erpStore.js';
import { CscStore } from './cscStore.js';
import { Phase03Store } from './phase03Store.js';
import {
  ErpApplication,
  ErpService,
  ServiceCategory,
  ServiceRequiredDocumentDef,
  ServiceSlaConfig,
  ServiceSubcategory,
} from './erpTypes.js';
import {
  CscAdminDashboardKpis,
  CscCategory,
  CscModuleTag,
  CscService,
  UnitType,
} from '../shared/cscTypes.js';
import { normalizeServiceName } from '../shared/serviceDedupe.js';
import { round2 } from './finance/accountingEngine.js';

export interface UnifiedCategoryDto {
  id: number;
  cscCategoryId: string;
  code: string;
  name: string;
  description: string;
  displayOrder: number;
  active: boolean;
  status: ServiceCategory['status'];
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedSubcategoryDto {
  id: number;
  code: string;
  category_id: number;
  categoryId: number;
  categoryName: string;
  name: string;
  description: string;
  displayOrder: number;
  active: boolean;
  status: ServiceSubcategory['status'];
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedServiceDto {
  id: number;
  serialNumber: string;
  serviceId: string;
  service_code: string;
  serviceCode: string;
  cscServiceId: string;
  name: string;
  description: string;
  category_id: number;
  categoryId: number;
  categoryCode: string;
  categoryName: string;
  subcategory_id: number | null;
  subcategoryId: number | null;
  subcategoryCode: string | null;
  subcategoryName: string | null;
  price: number;
  serviceCharge: number;
  govtFee: number;
  additionalCharges: number;
  totalCustomerCharge: number;
  customerCharge: number;
  serviceCost: number;
  profitAmount: number;
  sla_days: number;
  slaDays: number;
  sla: ServiceSlaConfig;
  active: boolean;
  status: ErpService['status'];
  availability: ErpService['availability'];
  rateConfigured: boolean;
  unitType: UnitType;
  effectiveDate: string | null;
  requiredDocuments: ServiceRequiredDocumentDef[];
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedCatalogStats {
  categories: number;
  totalCategories: number;
  activeCategories: number;
  subcategories: number;
  totalSubcategories: number;
  activeSubcategories: number;
  total_services: number;
  totalServices: number;
  active_services: number;
  activeServices: number;
  inactive_services: number;
  inactiveServices: number;
  summaryLabel: string;
}

export interface UnifiedOrderKpis {
  orders: number;
  sales: number;
  collection: number;
  due: number;
  todaysSales: number;
  monthlySales: number;
  pendingApplications: number;
  processingApplications: number;
  completedApplications: number;
}

export interface CatalogStoreBundle {
  erpStore: ErpStore;
  cscStore: CscStore;
  phase03Store?: Phase03Store;
}

function defaultSla(expectedDays = 3): ServiceSlaConfig {
  return {
    processingMode: 'FIXED',
    expectedDays,
    minDays: 1,
    maxDays: Math.max(expectedDays, 3),
    dayType: 'WORKING',
    excludeHolidays: true,
    startEvent: 'ON_SUBMIT',
    pauseOnStatuses: ['Pending Customer', 'On Hold'],
    warningThresholdPct: 75,
    breachThresholdHours: expectedDays * 24,
    escalateToManagerAtWarning: true,
    escalateToAdminAtBreach: true,
  };
}

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function inferCscModuleTag(categoryName: string, code: string): CscModuleTag {
  const lower = `${code} ${categoryName}`.toLowerCase();
  if (lower.includes('pm-jay') || lower.includes('ayushman')) return 'PMJAY';
  if (lower.includes('mmsby')) return 'MMSBY';
  if (lower.includes('npci') || lower.includes('digital payment')) return 'NPCI';
  if (lower.includes('cyber')) return 'CYBER_CRIME';
  if (lower.includes('pvc')) return 'PVC';
  if (lower.includes('rti')) return 'RTI';
  if (lower.includes('grievance')) return 'GRIEVANCE';
  return 'GENERAL';
}

function canonicalCatalogKey(name: unknown): string {
  return normalizeServiceName(name).replace(/^online blackmail complaint$/, 'blackmail complaint');
}

function findMatchingCscCategory(erpCat: ServiceCategory, cscCategories: CscCategory[]): CscCategory | undefined {
  const erpCodeUpper = String(erpCat.code || '').trim().toUpperCase();
  const erpNormName = canonicalCatalogKey(erpCat.name);
  return (
    cscCategories.find((c) => String(c.id || '').trim().toUpperCase() === erpCodeUpper) ??
    cscCategories.find((c) => String(c.code || '').trim().toUpperCase() === erpCodeUpper) ??
    cscCategories.find((c) => canonicalCatalogKey(c.name) === erpNormName)
  );
}

function findMatchingErpCategory(cscCat: CscCategory, erpCategories: ServiceCategory[]): ServiceCategory | undefined {
  const cscIdUpper = String(cscCat.id || '').trim().toUpperCase();
  const cscCodeUpper = String(cscCat.code || '').trim().toUpperCase();
  const cscNormName = normalizeServiceName(cscCat.name);
  return (
    erpCategories.find((c) => String(c.code || '').trim().toUpperCase() === cscIdUpper) ??
    erpCategories.find((c) => String(c.code || '').trim().toUpperCase() === cscCodeUpper) ??
    erpCategories.find((c) => normalizeServiceName(c.name) === cscNormName)
  );
}

/**
 * Reconciles Categories, Subcategories, Services, and Rates bidirectionally between
 * ErpStore, CscStore, and Phase03Store so all pages and APIs share one single truth.
 */
export function reconcileUnifiedCatalog(
  bundle: CatalogStoreBundle,
  options?: { preferredSource?: 'auto' | 'erp' | 'csc' }
): void {
  const { erpStore, cscStore, phase03Store } = bundle;
  const preferred = options?.preferredSource ?? 'auto';
  const now = new Date().toISOString();

  // ---------------------------------------------------------------------------
  // 1. CATEGORIES RECONCILIATION
  // ---------------------------------------------------------------------------
  for (const cscCat of cscStore.categories) {
    const existingErp = findMatchingErpCategory(cscCat, erpStore.serviceCategories);
    if (!existingErp) {
      const code = cscCat.id.startsWith('CAT-')
        ? cscCat.id
        : cscCat.code || `CAT-${String(erpStore.serviceCategories.length + 1).padStart(2, '0')}`;
      if (erpStore.deletedCategoryCodes.has(code)) continue;
      const maxId = erpStore.serviceCategories.reduce((m, c) => Math.max(m, c.id), 0);
      const nextId = maxId + 1;
      erpStore.serviceCategories.push({
        id: nextId,
        code,
        name: cscCat.name,
        description: cscCat.description || '',
        displayOrder: cscCat.displayOrder ?? nextId,
        status: cscCat.active === false ? 'archived' : 'active',
        proposedBy: 'CSC_SYNC',
        approvedBy: 'CSC_SYNC',
        createdBy: 'CSC_SYNC',
        updatedBy: 'CSC_SYNC',
        createdAt: cscCat.createdAt || now,
        updatedAt: cscCat.updatedAt || now,
      });
      erpStore.serviceSubcategories.push({
        id: erpStore.nextNumericId('subcategory'),
        code: `SUB-${String(nextId).padStart(2, '0')}-01`,
        categoryId: nextId,
        categoryName: cscCat.name,
        name: 'General Services',
        description: `${cscCat.name} services`,
        displayOrder: 1,
        status: 'active',
        createdBy: 'CSC_SYNC',
        updatedBy: 'CSC_SYNC',
        createdAt: now,
        updatedAt: now,
      });
    } else {
      const erpTs = parseTimestampMs(existingErp.updatedAt || existingErp.createdAt);
      const cscTs = parseTimestampMs(cscCat.updatedAt || cscCat.createdAt);
      const cscWins = preferred === 'csc' || (preferred === 'auto' && cscTs > erpTs);
      if (cscWins) {
        existingErp.name = cscCat.name;
        existingErp.description = cscCat.description || existingErp.description;
        existingErp.displayOrder = cscCat.displayOrder ?? existingErp.displayOrder;
        existingErp.status = cscCat.active === false ? 'archived' : 'active';
        existingErp.updatedAt = cscCat.updatedAt || now;
        for (const sub of erpStore.serviceSubcategories) {
          if (sub.categoryId === existingErp.id) sub.categoryName = existingErp.name;
        }
        for (const svc of erpStore.services) {
          if (svc.categoryId === existingErp.id) svc.categoryName = existingErp.name;
        }
      } else {
        cscCat.name = existingErp.name;
        cscCat.description = existingErp.description || cscCat.description;
        cscCat.displayOrder = existingErp.displayOrder ?? cscCat.displayOrder;
        cscCat.active = existingErp.status === 'active';
        cscCat.updatedAt = existingErp.updatedAt || cscCat.updatedAt;
      }
    }
  }

  for (const erpCat of erpStore.serviceCategories) {
    const existingCsc = findMatchingCscCategory(erpCat, cscStore.categories);
    if (!existingCsc) {
      cscStore.categories.push({
        id: erpCat.code || `CAT-${String(erpCat.id).padStart(2, '0')}`,
        code: erpCat.code || `CAT-${String(erpCat.id).padStart(2, '0')}`,
        name: erpCat.name,
        icon: 'FileText',
        description: erpCat.description || '',
        displayOrder: erpCat.displayOrder ?? erpCat.id,
        active: erpCat.status === 'active',
        moduleTag: inferCscModuleTag(erpCat.name, erpCat.code),
        createdAt: erpCat.createdAt || now,
        updatedAt: erpCat.updatedAt || erpCat.createdAt || now,
      });
    }
  }

  // Prune any CSC categories whose ERP counterpart was explicitly tombstoned
  cscStore.categories = cscStore.categories
    .filter((c) => !erpStore.deletedCategoryCodes.has(c.id) && !erpStore.deletedCategoryCodes.has(c.code))
    .sort((a, b) => (a.displayOrder ?? 999) - (b.displayOrder ?? 999));

  // Ensure every non-custom/seeded ERP category without explicitly deleted subcategories has a default subcategory only on auto/csc sync
  if (preferred !== 'erp') {
    for (const erpCat of erpStore.serviceCategories) {
      const hasSub = erpStore.serviceSubcategories.some((sc) => sc.categoryId === erpCat.id);
      if (!hasSub) {
        const autoCode = `SUB-${String(erpCat.id).padStart(2, '0')}-01`;
        if (erpStore.deletedSubcategoryCodes.has(autoCode)) continue;
        erpStore.serviceSubcategories.push({
          id: erpStore.nextNumericId('subcategory'),
          code: autoCode,
          categoryId: erpCat.id,
          categoryName: erpCat.name,
          name: 'General Services',
          description: `${erpCat.name} services`,
          displayOrder: 1,
          status: erpCat.status === 'archived' ? 'archived' : 'active',
          createdBy: 'UNIFIED_SYNC',
          updatedBy: 'UNIFIED_SYNC',
          createdAt: now,
          updatedAt: now,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2. SERVICES & PRICING RECONCILIATION
  // ---------------------------------------------------------------------------
  // Remove tombstoned or deleted services from CSC first
  cscStore.services = cscStore.services.filter(
    (s) =>
      !erpStore.deletedServiceIds.has(s.id) &&
      !erpStore.deletedServiceCodes.has(s.code) &&
      !erpStore.deletedServiceNames.has(normalizeServiceName(s.name))
  );

  // Deduplicate CSC services by normalized name (preserving configured rates and oldest/primary IDs)
  const dedupedCscByNorm = new Map<string, CscService>();
  for (const cscSvc of cscStore.services) {
    const norm = canonicalCatalogKey(cscSvc.name);
    if (!norm) continue;
    const prev = dedupedCscByNorm.get(norm);
    if (!prev) {
      dedupedCscByNorm.set(norm, cscSvc);
    } else {
      const cscBetter =
        (cscSvc.rateConfigured && !prev.rateConfigured) ||
        (cscSvc.rateConfigured === prev.rateConfigured &&
          parseTimestampMs(cscSvc.updatedAt) > parseTimestampMs(prev.updatedAt));
      if (cscBetter) {
        dedupedCscByNorm.set(norm, cscSvc);
      }
    }
  }
  cscStore.services = Array.from(dedupedCscByNorm.values());

  const activeErpServices = erpStore.services.filter((s) => !s.deletedAt);
  const erpById = new Map<string, ErpService>();
  const erpByCode = new Map<string, ErpService>();
  const erpByNorm = new Map<string, ErpService>();
  for (const s of activeErpServices) {
    erpById.set(s.serviceId, s);
    erpByCode.set(s.serviceCode.toUpperCase(), s);
    const norm = canonicalCatalogKey(s.name);
    if (norm && !erpByNorm.has(norm)) erpByNorm.set(norm, s);
  }

  // Ensure every CSC service exists in ERP and sync matching pairs
  const matchedErpIds = new Set<string>();
  const syncedCscServices: CscService[] = [];
  const usedCscIds = new Set<string>();

  for (const cscSvc of cscStore.services) {
    const norm = canonicalCatalogKey(cscSvc.name);
    const matchedErp =
      erpById.get(cscSvc.id) ??
      erpByCode.get(String(cscSvc.code || '').toUpperCase()) ??
      erpByNorm.get(norm);

    if (!matchedErp) {
      if (erpStore.deletedServiceIds.has(cscSvc.id) || erpStore.deletedServiceCodes.has(cscSvc.code)) {
        continue;
      }
      // Create missing service in ErpStore
      const cscCat = cscStore.categories.find((c) => c.id === cscSvc.categoryId);
      let erpCat = cscCat
        ? findMatchingErpCategory(cscCat, erpStore.serviceCategories)
        : erpStore.serviceCategories.find(
            (c) => normalizeServiceName(c.name) === normalizeServiceName(cscSvc.categoryName)
          );
      if (!erpCat) {
        erpCat = erpStore.serviceCategories[0];
      }
      const erpSub = erpCat
        ? erpStore.serviceSubcategories.find(
            (sc) =>
              sc.categoryId === erpCat!.id &&
              (!cscSvc.subGroup || normalizeServiceName(sc.name) === normalizeServiceName(cscSvc.subGroup))
          ) ?? erpStore.serviceSubcategories.find((sc) => sc.categoryId === erpCat!.id)
        : undefined;

      const sCharge = round2(Math.max(0, Number(cscSvc.serviceCharge ?? 0)));
      const gFee = round2(Math.max(0, Number(cscSvc.govtFee ?? 0)));
      const total = round2(
        cscSvc.totalAmount !== null && cscSvc.totalAmount !== undefined
          ? Math.max(0, Number(cscSvc.totalAmount))
          : sCharge + gFee
      );
      const nextNumId = erpStore.nextNumericId('service');
      const fyMatch = erpStore.services[0]?.serviceId?.match(/^MCS-(\d{4}-\d{2})-/);
      const fy = fyMatch?.[1] || '2026-27';
      let serviceId = `MCS-${fy}-${String(nextNumId).padStart(6, '0')}`;
      while (erpById.has(serviceId)) {
        serviceId = `MCS-${fy}-${String(erpStore.nextNumericId('service')).padStart(6, '0')}`;
      }
      let serviceCode = cscSvc.code || `MC2627SRV-${String(nextNumId).padStart(3, '0')}`;
      while (erpByCode.has(serviceCode.toUpperCase())) {
        serviceCode = `MC2627SRV-${String(erpStore.nextNumericId('service')).padStart(3, '0')}`;
      }

      const createdErp: ErpService = {
        id: nextNumId,
        serviceId,
        serviceCode,
        name: cscSvc.name,
        categoryId: erpCat?.id ?? 1,
        categoryName: erpCat?.name ?? cscSvc.categoryName,
        subcategoryId: erpSub?.id,
        subcategoryName: erpSub?.name ?? cscSvc.subGroup,
        description: cscSvc.description || '',
        serviceCharge: sCharge,
        serviceCost: 0,
        govtFee: gFee,
        additionalCharges: 0,
        totalCustomerCharge: total,
        customerCharge: total,
        profitAmount: sCharge,
        status: cscSvc.active ? 'Active' : 'Inactive',
        availability: cscSvc.active && cscSvc.availability !== 'Unavailable' ? 'Available' : 'Unavailable',
        serviceInstructions: 'Standard citizen service assistance.',
        termsAndConditions: 'Standard citizen service assistance.',
        displayOrder: activeErpServices.length + 1,
        sla: defaultSla(3),
        requiredDocuments: (cscSvc.requiredDocuments || []).map((doc, idx) => ({
          docKey: `doc_${idx + 1}`,
          label: doc,
          category: 'Identity / Support',
          required: idx === 0,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'],
          maxSizeMb: 5,
          instructions: `Provide ${doc}`,
          enabled: true,
        })),
        currentFormVersion: 1,
        formVersions: [
          {
            versionNo: 1,
            publishedAt: now,
            publishedBy: 'CSC_SYNC',
            status: 'published',
            fields: [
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
            ],
          },
        ],
        automationRules: [],
        processingTimeHistory: [],
        deletedAt: null,
        createdBy: cscSvc.updatedBy || 'CSC_SYNC',
        updatedBy: cscSvc.updatedBy || 'CSC_SYNC',
        createdAt: cscSvc.createdAt || now,
        updatedAt: cscSvc.updatedAt || now,
      };
      erpStore.services.push(createdErp);
      erpById.set(createdErp.serviceId, createdErp);
      erpByCode.set(createdErp.serviceCode.toUpperCase(), createdErp);
      erpByNorm.set(norm, createdErp);
      matchedErpIds.add(createdErp.serviceId);
      usedCscIds.add(cscSvc.id);
      syncedCscServices.push(cscSvc);
      continue;
    }

    if (matchedErpIds.has(matchedErp.serviceId)) {
      continue;
    }
    matchedErpIds.add(matchedErp.serviceId);

    const erpTs = parseTimestampMs(matchedErp.updatedAt || matchedErp.createdAt);
    const cscTs = parseTimestampMs(cscSvc.updatedAt || cscSvc.createdAt);
    const erpTotal = round2(
      Number(matchedErp.totalCustomerCharge ?? matchedErp.customerCharge ?? 0)
    );
    const erpHasPrice =
      erpTotal > 0 || Number(matchedErp.serviceCharge || 0) > 0 || Number(matchedErp.govtFee || 0) > 0;
    const cscTotal =
      cscSvc.totalAmount !== null && cscSvc.totalAmount !== undefined
        ? round2(Number(cscSvc.totalAmount))
        : round2(Number(cscSvc.serviceCharge ?? 0) + Number(cscSvc.govtFee ?? 0));
    const cscHasPrice =
      Boolean(cscSvc.rateConfigured) &&
      (cscTotal > 0 || Number(cscSvc.serviceCharge ?? 0) > 0 || Number(cscSvc.govtFee ?? 0) > 0);
    const cscWasEdited = Boolean(
      cscSvc.rateConfigured ||
        (cscSvc.updatedBy && !['SYSTEM', 'SYSTEM_SEED', 'ERP_SYNC'].includes(cscSvc.updatedBy)) ||
        (cscSvc.updatedAt && cscSvc.createdAt && parseTimestampMs(cscSvc.updatedAt) > parseTimestampMs(cscSvc.createdAt))
    );

    let cscWins = false;
    if (preferred === 'csc') {
      cscWins = true;
    } else if (preferred === 'erp') {
      cscWins = false;
    } else {
      if (cscHasPrice && !erpHasPrice) {
        cscWins = true;
      } else if (!cscHasPrice && erpHasPrice) {
        cscWins = false;
      } else if (cscWasEdited) {
        cscWins = cscTs > erpTs;
      } else {
        cscWins = false;
      }
    }

    if (cscWins) {
      const sCharge = round2(Math.max(0, Number(cscSvc.serviceCharge ?? 0)));
      const gFee = round2(Math.max(0, Number(cscSvc.govtFee ?? 0)));
      const addCharges = round2(Math.max(0, Number(matchedErp.additionalCharges ?? 0)));
      const nextTotal = round2(
        cscSvc.totalAmount !== null && cscSvc.totalAmount !== undefined
          ? Math.max(0, Number(cscSvc.totalAmount) + addCharges)
          : sCharge + gFee + addCharges
      );

      matchedErp.name = cscSvc.name;
      matchedErp.description = cscSvc.description || matchedErp.description;
      if (cscSvc.rateConfigured || cscHasPrice) {
        matchedErp.serviceCharge = sCharge;
        matchedErp.govtFee = gFee;
        matchedErp.totalCustomerCharge = nextTotal;
        matchedErp.customerCharge = nextTotal;
        matchedErp.profitAmount = round2(sCharge + addCharges - Number(matchedErp.serviceCost || 0));
      }
      matchedErp.status = cscSvc.active ? 'Active' : 'Inactive';
      matchedErp.availability =
        cscSvc.active && cscSvc.availability !== 'Unavailable' ? 'Available' : 'Unavailable';

      const matchingErpCat = findMatchingErpCategory(
        cscStore.categories.find((c) => c.id === cscSvc.categoryId) || {
          id: cscSvc.categoryId,
          code: cscSvc.categoryId,
          name: cscSvc.categoryName,
          icon: 'FileText',
          description: '',
          displayOrder: 99,
          active: true,
          moduleTag: 'GENERAL',
          createdAt: now,
          updatedAt: now,
        },
        erpStore.serviceCategories
      );
      if (matchingErpCat) {
        matchedErp.categoryId = matchingErpCat.id;
        matchedErp.categoryName = matchingErpCat.name;
      }
      if (cscSvc.subGroup) {
        matchedErp.subcategoryName = cscSvc.subGroup;
      }
      matchedErp.updatedAt = cscSvc.updatedAt || now;
      matchedErp.updatedBy = cscSvc.updatedBy || matchedErp.updatedBy;
    } else {
      const erpCat = erpStore.serviceCategories.find((c) => c.id === matchedErp.categoryId);
      const matchingCscCat = erpCat
        ? findMatchingCscCategory(erpCat, cscStore.categories)
        : undefined;
      if (matchingCscCat) {
        cscSvc.categoryId = matchingCscCat.id;
        cscSvc.categoryName = matchingCscCat.name;
      } else {
        cscSvc.categoryName = matchedErp.categoryName;
      }
      cscSvc.name = matchedErp.name;
      cscSvc.description = matchedErp.description || cscSvc.description;
      if (matchedErp.subcategoryName) {
        cscSvc.subGroup = matchedErp.subcategoryName;
      }
      const nextSvcCharge = round2(Number(matchedErp.serviceCharge ?? 0));
      const nextGovtFee = round2(Number(matchedErp.govtFee ?? 0));
      const nextTotal = round2(
        Number(matchedErp.totalCustomerCharge ?? matchedErp.customerCharge ?? nextSvcCharge + nextGovtFee)
      );
      const hasNonZero = nextTotal > 0 || nextSvcCharge > 0 || nextGovtFee > 0;
      if (hasNonZero || cscSvc.rateConfigured) {
        cscSvc.serviceCharge = nextSvcCharge;
        cscSvc.govtFee = nextGovtFee;
        cscSvc.totalAmount = nextTotal;
        cscSvc.unitType = cscSvc.unitType || 'Per Application';
        cscSvc.rateConfigured = true;
        cscSvc.effectiveDate = cscSvc.effectiveDate || (matchedErp.updatedAt || now).slice(0, 10);
      } else {
        cscSvc.serviceCharge = null;
        cscSvc.govtFee = null;
        cscSvc.totalAmount = null;
        cscSvc.rateConfigured = false;
      }
      cscSvc.active = matchedErp.status === 'Active';
      cscSvc.availability =
        matchedErp.status === 'Active' && matchedErp.availability === 'Available'
          ? 'Available'
          : 'Unavailable';
      cscSvc.updatedAt = matchedErp.updatedAt || cscSvc.updatedAt;
      cscSvc.updatedBy = matchedErp.updatedBy || cscSvc.updatedBy;
    }

    usedCscIds.add(cscSvc.id);
    syncedCscServices.push(cscSvc);
  }

  // Add all ERP services missing from CSC store (e.g. Agriculture & Farmer Services, custom ERP services)
  for (const erpSvc of activeErpServices) {
    if (matchedErpIds.has(erpSvc.serviceId)) continue;
    const erpCat = erpStore.serviceCategories.find((c) => c.id === erpSvc.categoryId);
    const matchingCscCat = erpCat ? findMatchingCscCategory(erpCat, cscStore.categories) : undefined;
    const catId = matchingCscCat?.id || erpCat?.code || `CAT-${String(erpSvc.categoryId).padStart(2, '0')}`;
    const catName = matchingCscCat?.name || erpSvc.categoryName;
    const nextSvcCharge = round2(Number(erpSvc.serviceCharge ?? 0));
    const nextGovtFee = round2(Number(erpSvc.govtFee ?? 0));
    const nextTotal = round2(
      Number(erpSvc.totalCustomerCharge ?? erpSvc.customerCharge ?? nextSvcCharge + nextGovtFee)
    );
    const hasRate = nextTotal > 0 || nextSvcCharge > 0 || nextGovtFee > 0;

    let cscId = erpSvc.serviceId;
    if (usedCscIds.has(cscId)) {
      cscId = erpSvc.serviceCode;
    }
    usedCscIds.add(cscId);

    syncedCscServices.push({
      id: cscId,
      code: erpSvc.serviceCode,
      categoryId: catId,
      categoryName: catName,
      subGroup: erpSvc.subcategoryName,
      name: erpSvc.name,
      description: erpSvc.description || '',
      serviceCharge: hasRate ? nextSvcCharge : null,
      govtFee: hasRate ? nextGovtFee : null,
      totalAmount: hasRate ? nextTotal : null,
      unitType: hasRate ? 'Per Application' : null,
      rateConfigured: hasRate,
      effectiveDate: hasRate ? (erpSvc.updatedAt || now).slice(0, 10) : null,
      requiredDocuments: (erpSvc.requiredDocuments || []).map((d) => d.label),
      availability: erpSvc.status === 'Active' && erpSvc.availability === 'Available' ? 'Available' : 'Unavailable',
      active: erpSvc.status === 'Active',
      moduleTag: inferCscModuleTag(catName, erpCat?.code || ''),
      createdAt: erpSvc.createdAt || now,
      updatedAt: erpSvc.updatedAt || erpSvc.createdAt || now,
      updatedBy: erpSvc.updatedBy || erpSvc.createdBy || 'ERP_SYNC',
    });
  }

  cscStore.services = syncedCscServices;

  // ---------------------------------------------------------------------------
  // 3. SYNC PHASE 03 SERVICE RATES
  // ---------------------------------------------------------------------------
  if (phase03Store) {
    for (const erpSvc of erpStore.services) {
      if (erpSvc.deletedAt) continue;
      const p3Rate = phase03Store.serviceRates.find(
        (r) => r.serviceCode.toUpperCase() === erpSvc.serviceCode.toUpperCase()
      );
      if (p3Rate) {
        p3Rate.serviceName = erpSvc.name;
        p3Rate.category = erpSvc.categoryName;
        p3Rate.customerCharge = round2(Number(erpSvc.totalCustomerCharge ?? erpSvc.customerCharge ?? 0));
        p3Rate.serviceCost = round2(Number(erpSvc.serviceCost ?? 0));
        p3Rate.profitAmount = round2(p3Rate.customerCharge - p3Rate.serviceCost);
        p3Rate.status = erpSvc.status === 'Active' ? 'active' : 'inactive';
      } else if (Number(erpSvc.totalCustomerCharge ?? erpSvc.customerCharge ?? 0) > 0) {
        const effDate = (erpSvc.updatedAt || now).slice(0, 10);
        const charge = round2(Number(erpSvc.totalCustomerCharge ?? erpSvc.customerCharge ?? 0));
        const cost = round2(Number(erpSvc.serviceCost ?? 0));
        const profit = round2(charge - cost);
        phase03Store.serviceRates.push({
          id: phase03Store.nextRateNumericId(),
          serviceCode: erpSvc.serviceCode,
          serviceName: erpSvc.name,
          category: erpSvc.categoryName,
          customerCharge: charge,
          serviceCost: cost,
          profitAmount: profit,
          currentVersion: 1,
          effectiveDate: effDate,
          status: erpSvc.status === 'Active' ? 'active' : 'inactive',
          versions: [
            {
              versionNo: 1,
              customerCharge: charge,
              serviceCost: cost,
              profitAmount: profit,
              effectiveDate: effDate,
              changeReason: 'Synced from Unified Services Store',
              approvalStatus: 'Approved',
              proposedBy: erpSvc.updatedBy || 'SYSTEM',
              approvedBy: erpSvc.updatedBy || 'SYSTEM',
              createdAt: erpSvc.updatedAt || now,
            },
          ],
        });
      }
    }
  }
}

export function getUnifiedCatalogSnapshot(bundle: CatalogStoreBundle): {
  categories: UnifiedCategoryDto[];
  subcategories: UnifiedSubcategoryDto[];
  services: UnifiedServiceDto[];
  stats: UnifiedCatalogStats;
} {
  reconcileUnifiedCatalog(bundle);
  const { erpStore, cscStore } = bundle;
  const serialMap = erpStore.getActiveServiceSerialMap();
  const cscByCode = new Map<string, CscService>();
  const cscByNorm = new Map<string, CscService>();
  for (const s of cscStore.services) {
    cscByCode.set(String(s.code || '').toUpperCase(), s);
    cscByNorm.set(canonicalCatalogKey(s.name), s);
  }

  const categories: UnifiedCategoryDto[] = erpStore.serviceCategories
    .slice()
    .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id)
    .map((c) => {
      const cscCat = findMatchingCscCategory(c, cscStore.categories);
      return {
        id: c.id,
        cscCategoryId: cscCat?.id || c.code,
        code: c.code,
        name: c.name,
        description: c.description || '',
        displayOrder: c.displayOrder ?? c.id,
        active: c.status === 'active',
        status: c.status,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt || c.createdAt,
      };
    });

  const subcategories: UnifiedSubcategoryDto[] = erpStore.serviceSubcategories
    .slice()
    .sort((a, b) => a.categoryId - b.categoryId || a.displayOrder - b.displayOrder || a.id - b.id)
    .map((sc) => ({
      id: sc.id,
      code: sc.code,
      category_id: sc.categoryId,
      categoryId: sc.categoryId,
      categoryName: sc.categoryName,
      name: sc.name,
      description: sc.description || '',
      displayOrder: sc.displayOrder,
      active: sc.status === 'active',
      status: sc.status,
      createdAt: sc.createdAt,
      updatedAt: sc.updatedAt || sc.createdAt,
    }));

  const catCodeById = new Map(categories.map((c) => [c.id, c.code]));
  const subCodeById = new Map(subcategories.map((sc) => [sc.id, sc.code]));

  const services: UnifiedServiceDto[] = erpStore.services
    .filter((s) => !s.deletedAt)
    .slice()
    .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id)
    .map((s) => {
      const cscSvc =
        cscByCode.get(s.serviceCode.toUpperCase()) ?? cscByNorm.get(canonicalCatalogKey(s.name));
      const serviceCharge = round2(Number(s.serviceCharge ?? 0));
      const govtFee = round2(Number(s.govtFee ?? 0));
      const additionalCharges = round2(Number(s.additionalCharges ?? 0));
      const totalCustomerCharge = round2(
        Number(s.totalCustomerCharge ?? s.customerCharge ?? serviceCharge + govtFee + additionalCharges)
      );
      const slaDays =
        s.sla?.processingMode === 'RANGE'
          ? Math.max(1, Number(s.sla?.maxDays || s.sla?.expectedDays || 1))
          : Math.max(1, Number(s.sla?.expectedDays || 1));
      const isActive = s.status === 'Active';

      return {
        id: s.id,
        serialNumber: serialMap.get(s.serviceId) ?? String(s.displayOrder ?? s.id).padStart(3, '0'),
        serviceId: s.serviceId,
        service_code: s.serviceCode,
        serviceCode: s.serviceCode,
        cscServiceId: cscSvc?.id || s.serviceId,
        name: s.name,
        description: s.description || '',
        category_id: s.categoryId,
        categoryId: s.categoryId,
        categoryCode: catCodeById.get(s.categoryId) || `CAT-${String(s.categoryId).padStart(2, '0')}`,
        categoryName: s.categoryName,
        subcategory_id: s.subcategoryId ?? null,
        subcategoryId: s.subcategoryId ?? null,
        subcategoryCode: s.subcategoryId ? subCodeById.get(s.subcategoryId) ?? null : null,
        subcategoryName: s.subcategoryName ?? null,
        price: totalCustomerCharge,
        serviceCharge,
        govtFee,
        additionalCharges,
        totalCustomerCharge,
        customerCharge: totalCustomerCharge,
        serviceCost: round2(Number(s.serviceCost ?? 0)),
        profitAmount: round2(Number(s.profitAmount ?? 0)),
        sla_days: slaDays,
        slaDays,
        sla: s.sla,
        active: isActive,
        status: s.status,
        availability: s.availability,
        rateConfigured: Boolean(cscSvc?.rateConfigured) || totalCustomerCharge > 0 || serviceCharge > 0 || govtFee > 0,
        unitType: cscSvc?.unitType || 'Per Application',
        effectiveDate: cscSvc?.effectiveDate || (s.updatedAt || s.createdAt).slice(0, 10),
        requiredDocuments: s.requiredDocuments,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    });

  const activeCategories = categories.filter((c) => c.active).length;
  const activeSubcategories = subcategories.filter((sc) => sc.active).length;
  const totalServices = services.length;
  const activeServices = services.filter((s) => s.active).length;
  const inactiveServices = totalServices - activeServices;

  const stats: UnifiedCatalogStats = {
    categories: activeCategories,
    totalCategories: categories.length,
    activeCategories,
    subcategories: activeSubcategories,
    totalSubcategories: subcategories.length,
    activeSubcategories,
    total_services: totalServices,
    totalServices,
    active_services: activeServices,
    activeServices,
    inactive_services: inactiveServices,
    inactiveServices,
    summaryLabel: `${activeCategories} Categories · ${activeSubcategories} Subcategories · ${totalServices} Services`,
  };

  return { categories, subcategories, services, stats };
}

export function getUnifiedCatalogStats(bundle: CatalogStoreBundle): UnifiedCatalogStats {
  return getUnifiedCatalogSnapshot(bundle).stats;
}

function computeErpAppFinance(erpStore: ErpStore, app: ErpApplication) {
  const subtotal = round2(
    Number(app.subtotalAmount ?? app.serviceSnapshot?.customerChargeSnapshot ?? 0)
  );
  const serviceCharge = round2(Number(app.serviceSnapshot?.customerChargeSnapshot ?? subtotal));
  const govtFee = round2(Math.max(0, Number(app.govtFeeAmount ?? 0) || 0));
  const otherCharges = round2(Math.max(0, Number(app.otherChargesAmount ?? 0) || 0));
  const gross = round2(app.grossBillAmount ?? Math.max(subtotal, serviceCharge + govtFee + otherCharges));
  const discount = round2(Math.min(gross, Math.max(0, Number(app.discountAmount ?? 0) || 0)));
  const netPayable = round2(Math.max(0, gross - discount));

  let paidSum = 0;
  for (const p of erpStore.payments) {
    if (p.applicationNo === app.applicationNo && p.verificationStatus === 'Confirmed') {
      paidSum += Number(p.amount || 0);
    }
  }
  let refundSum = 0;
  for (const r of erpStore.refunds) {
    if (r.applicationNo === app.applicationNo && r.status === 'Processed') {
      refundSum += Number(r.refundAmount || 0);
    }
  }
  const totalPaid = round2(paidSum);
  const totalRefunded = round2(refundSum);
  const netCollected = round2(Math.max(0, totalPaid - totalRefunded));
  const balanceDue = round2(Math.max(0, netPayable - totalPaid));
  return { netPayable, totalPaid, totalRefunded, netCollected, balanceDue };
}

export function getUnifiedDashboardOrderStats(
  bundle: CatalogStoreBundle,
  filter?: { fromDate?: string; toDate?: string }
): UnifiedOrderKpis {
  const { erpStore, cscStore } = bundle;
  const todayIso = new Date().toISOString().slice(0, 10);
  const monthPrefix = todayIso.slice(0, 7);

  const inRange = (dStr?: string | null) => {
    if (!dStr) return !filter?.fromDate && !filter?.toDate;
    const iso = dStr.slice(0, 10);
    if (filter?.fromDate && iso < filter.fromDate) return false;
    if (filter?.toDate && iso > filter.toDate) return false;
    return true;
  };

  const erpApps = erpStore.applications.filter((a) => !a.archivedAt && inRange(a.createdAt));
  const cscOrders = cscStore.orders.filter((o) => inRange(o.orderDate));
  const pvcOrders = cscStore.pvcOrders.filter((p) => inRange(p.orderDate));
  const grievances = cscStore.grievances.filter((g) => inRange(g.submissionDate));

  let erpSales = 0;
  let erpCollection = 0;
  let erpDue = 0;
  for (const app of erpApps) {
    const fin = computeErpAppFinance(erpStore, app);
    const isCancelledOrRejected = app.status === 'Cancelled' || app.status === 'Rejected';
    if (!isCancelledOrRejected) {
      erpSales += fin.netPayable;
      erpDue += fin.balanceDue;
    }
    erpCollection += fin.netCollected;
  }

  const cscSales = cscOrders
    .filter((o) => o.applicationStatus !== 'Cancelled' && o.applicationStatus !== 'Rejected')
    .reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const pvcSales = pvcOrders
    .filter((p) => p.deliveryStatus !== 'Cancelled')
    .reduce((s, p) => s + Number(p.grandTotal || 0), 0);
  const grvSales = grievances.reduce((s, g) => s + Number(g.totalAmount || 0), 0);

  const cscCollection = cscOrders.reduce(
    (s, o) => s + Math.max(0, Number(o.totalPaid || 0) - Number(o.refundedAmount || 0)),
    0
  );
  const pvcCollection = pvcOrders.reduce((s, p) => s + Number(p.totalPaid || 0), 0);
  const grvCollection = grievances.reduce((s, g) => s + Number(g.paidAmount || 0), 0);

  const cscDue = cscOrders
    .filter((o) => o.applicationStatus !== 'Cancelled' && o.applicationStatus !== 'Rejected')
    .reduce((s, o) => s + Number(o.remainingDue || 0), 0);
  const pvcDue = pvcOrders
    .filter((p) => p.deliveryStatus !== 'Cancelled')
    .reduce((s, p) => s + Number(p.remainingDue || 0), 0);
  const grvDue = grievances.reduce((s, g) => s + Number(g.remainingDue || 0), 0);

  const todaysSales = round2(
    erpStore.applications
      .filter((a) => !a.archivedAt && (a.createdAt || '').slice(0, 10) === todayIso && a.status !== 'Cancelled' && a.status !== 'Rejected')
      .reduce((s, a) => s + computeErpAppFinance(erpStore, a).netPayable, 0) +
      cscStore.orders
        .filter((o) => o.orderDate === todayIso && o.applicationStatus !== 'Cancelled')
        .reduce((s, o) => s + Number(o.totalAmount || 0), 0) +
      cscStore.pvcOrders
        .filter((p) => p.orderDate === todayIso && p.deliveryStatus !== 'Cancelled')
        .reduce((s, p) => s + Number(p.grandTotal || 0), 0)
  );

  const monthlySales = round2(
    erpStore.applications
      .filter((a) => !a.archivedAt && (a.createdAt || '').startsWith(monthPrefix) && a.status !== 'Cancelled' && a.status !== 'Rejected')
      .reduce((s, a) => s + computeErpAppFinance(erpStore, a).netPayable, 0) +
      cscStore.orders
        .filter((o) => o.orderDate.startsWith(monthPrefix) && o.applicationStatus !== 'Cancelled')
        .reduce((s, o) => s + Number(o.totalAmount || 0), 0) +
      cscStore.pvcOrders
        .filter((p) => p.orderDate.startsWith(monthPrefix) && p.deliveryStatus !== 'Cancelled')
        .reduce((s, p) => s + Number(p.grandTotal || 0), 0)
  );

  const erpPending = erpApps.filter((a) =>
    ['Draft', 'Submitted', 'Pending Customer', 'Pending Office', 'On Hold'].includes(a.status)
  ).length;
  const erpProcessing = erpApps.filter((a) =>
    ['Under Review', 'Processing', 'Approved', 'Reopened'].includes(a.status)
  ).length;
  const erpCompleted = erpApps.filter((a) => a.status === 'Completed').length;

  const cscKpis = cscStore.getDashboardKpis(filter);

  return {
    orders: erpApps.length + cscOrders.length + pvcOrders.length,
    sales: round2(erpSales + cscSales + pvcSales + grvSales),
    collection: round2(erpCollection + cscCollection + pvcCollection + grvCollection),
    due: round2(erpDue + cscDue + pvcDue + grvDue),
    todaysSales,
    monthlySales,
    pendingApplications: erpPending + cscKpis.pendingApplications,
    processingApplications: erpProcessing + cscKpis.processingApplications,
    completedApplications: erpCompleted + cscKpis.completedApplications,
  };
}

export function getUnifiedDashboardKpis(
  bundle: CatalogStoreBundle,
  filter?: { fromDate?: string; toDate?: string }
): CscAdminDashboardKpis & {
  catalogStats: UnifiedCatalogStats;
  orderStats: UnifiedOrderKpis;
} {
  const { stats } = getUnifiedCatalogSnapshot(bundle);
  const cscKpis = bundle.cscStore.getDashboardKpis(filter);
  const orderStats = getUnifiedDashboardOrderStats(bundle, filter);
  const erpCustomerCount = bundle.erpStore.customers.filter((c) => !c.deletedAt && !c.isArchived).length;

  return {
    ...cscKpis,
    totalCustomers: Math.max(cscKpis.totalCustomers, erpCustomerCount),
    totalCategories: stats.totalCategories,
    totalServices: stats.totalServices,
    activeServices: stats.activeServices,
    inactiveServices: stats.inactiveServices,
    totalOrders: orderStats.orders,
    pendingApplications: orderStats.pendingApplications,
    processingApplications: orderStats.processingApplications,
    completedApplications: orderStats.completedApplications,
    totalSales: orderStats.sales,
    totalCollection: orderStats.collection,
    totalDue: orderStats.due,
    todaysSales: orderStats.todaysSales,
    monthlySales: orderStats.monthlySales,
    catalogStats: stats,
    orderStats,
  };
}
