import { CscStore } from './cscStore.js';
import { sanitizeText } from './crypto.js';
import { ErpStore } from './erpStore.js';
import { ErpService, ServiceCategory } from './erpTypes.js';
import { Phase03Store } from './phase03Store.js';
import { CscCategory, CscService, UnitType } from '../shared/cscTypes.js';
import { normalizeServiceName, dedupeServicesByNormalizedName } from '../shared/serviceDedupe.js';
import {
  UnifiedCatalogStats,
  UnifiedCategory,
  UnifiedService,
  UnifiedSubcategory,
} from '../shared/unifiedServicesTypes.js';
import { computeApplicationPaymentState } from '../shared/paymentLedger.js';
import { computeCanonicalCatalogCounts } from '../shared/catalogStats.js';
import { round2 } from './finance/accountingEngine.js';

export interface UnifiedServicesFilter {
  categoryId?: string;
  subcategoryId?: string;
  activeOnly?: boolean;
  includeInactive?: boolean;
  search?: string;
  includeInternalCost?: boolean;
}

export class UnifiedServicesStore {
  constructor(
    private readonly erp: ErpStore,
    private readonly csc: CscStore,
    private readonly p3: Phase03Store
  ) {}

  private buildCscLookups() {
    const byId = new Map<string, CscService>();
    const byCode = new Map<string, CscService>();
    const byNormName = new Map<string, CscService>();
    for (const s of this.csc.services) {
      if (this.csc.deletedServiceIds?.has?.(s.id)) continue;
      byId.set(s.id, s);
      byCode.set(s.code.toUpperCase(), s);
      const norm = normalizeServiceName(s.name);
      if (norm && !byNormName.has(norm)) byNormName.set(norm, s);
    }
    return { byId, byCode, byNormName };
  }

  private findLinkedCscService(
    svc: ErpService,
    lookups = this.buildCscLookups()
  ): CscService | undefined {
    const ext = svc as ErpService & { cscServiceId?: string; cscServiceCode?: string };
    if (ext.cscServiceId && lookups.byId.has(ext.cscServiceId)) {
      return lookups.byId.get(ext.cscServiceId);
    }
    if (ext.cscServiceCode && lookups.byCode.has(ext.cscServiceCode.toUpperCase())) {
      return lookups.byCode.get(ext.cscServiceCode.toUpperCase());
    }
    if (lookups.byId.has(svc.serviceId)) return lookups.byId.get(svc.serviceId);
    if (lookups.byCode.has(svc.serviceCode.toUpperCase())) {
      return lookups.byCode.get(svc.serviceCode.toUpperCase());
    }
    return lookups.byNormName.get(normalizeServiceName(svc.name));
  }

  private findLinkedErpService(cscSvc: CscService): ErpService | undefined {
    const byDirect = this.erp.services.find(
      (s) =>
        !s.deletedAt &&
        ((s as ErpService & { cscServiceId?: string }).cscServiceId === cscSvc.id ||
          s.serviceId === cscSvc.id ||
          s.serviceCode.toUpperCase() === cscSvc.code.toUpperCase())
    );
    if (byDirect) return byDirect;
    const norm = normalizeServiceName(cscSvc.name);
    if (!norm) return undefined;
    return this.erp.services.find(
      (s) => !s.deletedAt && normalizeServiceName(s.name) === norm
    );
  }

  private resolveCategoryForCsc(cscCat: CscCategory): ServiceCategory {
    const normCat = normalizeServiceName(cscCat.name);
    const existing = this.erp.serviceCategories.find(
      (c) =>
        c.code.toUpperCase() === cscCat.id.toUpperCase() ||
        c.code.toUpperCase() === cscCat.code.toUpperCase() ||
        normalizeServiceName(c.name) === normCat
    );
    if (existing) return existing;
    const nextId =
      this.erp.serviceCategories.reduce((m, c) => Math.max(m, c.id), 0) + 1;
    const now = new Date().toISOString();
    const created: ServiceCategory = {
      id: nextId,
      code: cscCat.id || `CAT-${nextId}`,
      name: cscCat.name,
      description: cscCat.description,
      displayOrder: cscCat.displayOrder ?? nextId,
      status: cscCat.active ? 'active' : 'archived',
      proposedBy: 'SYSTEM_SYNC',
      approvedBy: 'ADMIN',
      createdAt: now,
      updatedAt: now,
    };
    this.erp.serviceCategories.push(created);
    return created;
  }

  private resolveSlaDays(svc: ErpService): number {
    if (!svc.sla) return 3;
    if (svc.sla.processingMode === 'RANGE') {
      return Math.max(1, Number(svc.sla.maxDays || svc.sla.expectedDays || 3));
    }
    return Math.max(1, Number(svc.sla.expectedDays || 3));
  }

  private formatSlaSummary(svc: ErpService): string {
    if (!svc.sla) return 'Standard 3 day(s)';
    const suffix = svc.sla.dayType === 'WORKING' ? 'working day(s)' : 'day(s)';
    if (svc.sla.processingMode === 'RANGE') {
      return `${svc.sla.minDays}–${svc.sla.maxDays} ${suffix}`;
    }
    return `${svc.sla.expectedDays} ${suffix}`;
  }

  public toUnifiedService(
    svc: ErpService,
    options?: { includeInternalCost?: boolean },
    cscLookups?: ReturnType<UnifiedServicesStore['buildCscLookups']>
  ): UnifiedService {
    const withSerial = this.erp.withServiceSerial(svc);
    const linkedCsc = this.findLinkedCscService(svc, cscLookups);
    const cat = this.erp.serviceCategories.find((c) => c.id === svc.categoryId);

    const rawTotal = round2(Number(svc.totalCustomerCharge ?? 0));
    const rawCustomerCharge = round2(Number(svc.customerCharge ?? 0));
    const rawLineSum = round2(
      Number(svc.serviceCharge ?? 0) +
        Number(svc.govtFee ?? 0) +
        Number(svc.additionalCharges ?? 0)
    );
    const erpTotal = rawTotal > 0 ? rawTotal : rawCustomerCharge > 0 ? rawCustomerCharge : rawLineSum;
    const useCscRates = Boolean(
      linkedCsc &&
        linkedCsc.rateConfigured &&
        linkedCsc.totalAmount !== null &&
        (erpTotal === 0 || linkedCsc.updatedAt > svc.updatedAt)
    );

    const serviceCharge = useCscRates
      ? round2(Number(linkedCsc?.serviceCharge ?? 0))
      : round2(Number(svc.serviceCharge ?? 0));
    const govtFee = useCscRates
      ? round2(Number(linkedCsc?.govtFee ?? 0))
      : round2(Number(svc.govtFee ?? 0));
    const additionalCharges = round2(Number(svc.additionalCharges ?? 0));
    const price = useCscRates
      ? round2(Number(linkedCsc?.totalAmount ?? serviceCharge + govtFee))
      : round2(
          erpTotal > 0
            ? erpTotal
            : serviceCharge + govtFee + additionalCharges
        );
    const serviceCost = round2(Number(svc.serviceCost ?? 0));
    const profitAmount = round2(serviceCharge + additionalCharges - serviceCost);
    const slaDays = this.resolveSlaDays(svc);
    const isActive = svc.status === 'Active' && svc.availability === 'Available' && !svc.deletedAt;
    const perSvc = this.erp.appointmentSettings?.perServiceSettings?.[svc.serviceId];

    const record: UnifiedService = {
      id: svc.serviceId,
      serviceId: svc.serviceId,
      service_code: svc.serviceCode,
      serviceCode: svc.serviceCode,
      serialNumber: withSerial.serialNumber,
      name: svc.name,
      category_id: svc.categoryId,
      categoryId: svc.categoryId,
      categoryCode: cat?.code || `CAT-${svc.categoryId}`,
      categoryName: svc.categoryName,
      subcategory_id: svc.subcategoryId ?? null,
      subcategoryId: svc.subcategoryId,
      subcategoryName: svc.subcategoryName,
      subGroup: linkedCsc?.subGroup || svc.subcategoryName,
      price,
      serviceCharge,
      govtFee,
      additionalCharges,
      customerCharge: price,
      totalCustomerCharge: price,
      unitType: linkedCsc?.unitType || 'Per Application',
      rateConfigured: Boolean(linkedCsc?.rateConfigured || price > 0 || serviceCharge > 0 || govtFee > 0),
      sla_days: slaDays,
      slaDays,
      slaSummary: this.formatSlaSummary(svc),
      active: isActive,
      status: svc.status,
      availability: svc.availability,
      description: svc.description || '',
      requiredDocuments: (svc.requiredDocuments || []).map((d) => ({
        id: d.docKey,
        name: d.label,
        mandatory: d.required,
      })),
      cscServiceId: linkedCsc?.id,
      cscServiceCode: linkedCsc?.code,
      displayOrder: svc.displayOrder ?? 9999,
      appointmentBookingEnabled: perSvc ? perSvc.bookingEnabled : true,
      updatedAt: svc.updatedAt,
    };

    if (options?.includeInternalCost) {
      record.serviceCost = serviceCost;
      record.profitAmount = profitAmount;
    }

    return record;
  }

  public listCategories(includeInactive = false): UnifiedCategory[] {
    const cscCatByNorm = new Map<string, CscCategory>();
    for (const c of this.csc.categories) {
      cscCatByNorm.set(normalizeServiceName(c.name), c);
    }
    return this.erp.serviceCategories
      .filter((c) => includeInactive || c.status !== 'archived')
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id)
      .map((c) => {
        const matchCsc = cscCatByNorm.get(normalizeServiceName(c.name));
        return {
          id: c.id,
          code: c.code,
          name: c.name,
          description: c.description || '',
          displayOrder: c.displayOrder ?? c.id,
          active: c.status !== 'archived',
          status: c.status === 'archived' ? 'inactive' : c.status,
          cscCategoryId: matchCsc?.id,
        };
      });
  }

  public listSubcategories(includeInactive = false): UnifiedSubcategory[] {
    return this.erp.serviceSubcategories
      .filter((sc) => includeInactive || sc.status !== 'archived')
      .sort(
        (a, b) => a.categoryId - b.categoryId || (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id)
      )
      .map((sc) => ({
        id: sc.id,
        code: sc.code,
        category_id: sc.categoryId,
        categoryId: sc.categoryId,
        categoryName: sc.categoryName,
        name: sc.name,
        description: sc.description || '',
        displayOrder: sc.displayOrder ?? sc.id,
        active: sc.status !== 'archived',
        status: sc.status === 'archived' ? 'inactive' : 'active',
      }));
  }

  public listServices(filter: UnifiedServicesFilter = {}): UnifiedService[] {
    const cscLookups = this.buildCscLookups();
    let rawList = this.erp.services
      .filter((s) => !s.deletedAt)
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id)
      .map((s) =>
        this.toUnifiedService(s, { includeInternalCost: filter.includeInternalCost }, cscLookups)
      );

    let list = dedupeServicesByNormalizedName(rawList).masters;

    if (filter.activeOnly) {
      list = list.filter((s) => s.active);
    }
    if (filter.categoryId && filter.categoryId !== 'ALL') {
      const target = String(filter.categoryId).trim();
      list = list.filter(
        (s) =>
          String(s.categoryId) === target ||
          s.categoryCode.toUpperCase() === target.toUpperCase()
      );
    }
    if (filter.subcategoryId && filter.subcategoryId !== 'ALL') {
      const targetSub = String(filter.subcategoryId).trim();
      list = list.filter((s) => String(s.subcategoryId ?? '') === targetSub);
    }
    if (filter.search && filter.search.trim()) {
      const q = filter.search.trim().toLowerCase();
      list = list.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.serviceCode.toLowerCase().includes(q) ||
          s.serviceId.toLowerCase().includes(q) ||
          s.categoryName.toLowerCase().includes(q) ||
          (s.subcategoryName || '').toLowerCase().includes(q) ||
          (s.cscServiceCode || '').toLowerCase().includes(q)
      );
    }
    return list;
  }

  public getServiceById(
    idOrCode: string,
    includeInternalCost = false
  ): UnifiedService | null {
    const target = String(idOrCode || '').trim();
    if (!target) return null;
    const upper = target.toUpperCase();

    const byErp = this.erp.services.find(
      (s) =>
        !s.deletedAt &&
        (s.serviceId === target ||
          s.serviceCode.toUpperCase() === upper ||
          String(s.id) === target)
    );
    if (byErp) {
      return this.toUnifiedService(byErp, { includeInternalCost });
    }

    const byCsc = this.csc.services.find(
      (s) =>
        !this.csc.deletedServiceIds?.has?.(s.id) &&
        (s.id === target || s.code.toUpperCase() === upper)
    );
    if (byCsc) {
      const erpMatch = this.findLinkedErpService(byCsc);
      if (erpMatch) {
        return this.toUnifiedService(erpMatch, { includeInternalCost });
      }
    }
    return null;
  }

  /**
   * Computes live catalog counts + real-time order metrics from the single central store.
   * Categories & Subcategories reflect active entries; Services reflect total, active, and inactive.
   * Order KPIs aggregate live from CSC Orders + PVC Orders + Grievances + ERP Applications.
   */
  public getStats(options?: {
    includeOrders?: boolean;
    fromDate?: string;
    toDate?: string;
  }): UnifiedCatalogStats {
    const allSvcs = this.listServices({ includeInternalCost: false });
    const canonical = computeCanonicalCatalogCounts({
      categories: this.erp.serviceCategories,
      subcategories: this.erp.serviceSubcategories,
      services: allSvcs,
    });

    const base: UnifiedCatalogStats = {
      categories: canonical.categories,
      totalCategories: canonical.totalCategories,
      subcategories: canonical.subcategories,
      totalSubcategories: canonical.totalSubcategories,
      total_services: canonical.total_services,
      totalServices: canonical.totalServices,
      active_services: canonical.active_services,
      activeServices: canonical.activeServices,
      inactive_services: canonical.inactive_services,
      inactiveServices: canonical.inactiveServices,
      configuredRateServices: canonical.configuredRateServices,
      blankRateServices: canonical.blankRateServices,
    };

    if (options?.includeOrders === false) {
      return base;
    }

    const fromDate = options?.fromDate;
    const toDate = options?.toDate;
    const inRange = (dStr: string | null | undefined) => {
      if (!fromDate && !toDate) return true;
      const iso = String(dStr || '').slice(0, 10);
      if (!iso) return false;
      if (fromDate && iso < fromDate) return false;
      if (toDate && iso > toDate) return false;
      return true;
    };

    const todayIso = new Date().toISOString().slice(0, 10);
    const monthPrefix = todayIso.slice(0, 7);

    const cscKpis = this.csc.getDashboardKpis({ fromDate, toDate });

    // Include live ERP applications + confirmed payments so all center order modules roll into KPIs cleanly
    const activeErpApps = this.erp.applications.filter(
      (a) => !a.archivedAt && inRange(a.submissionDate || a.createdAt)
    );
    let erpSales = 0;
    let erpCollection = 0;
    let erpDue = 0;
    let erpTodaysSales = 0;
    let erpMonthlySales = 0;

    for (const appItem of activeErpApps) {
      const st = computeApplicationPaymentState({
        application: appItem,
        payments: this.erp.payments.filter((p) => p.applicationNo === appItem.applicationNo),
        refunds: this.erp.refunds.filter((r) => r.applicationNo === appItem.applicationNo),
        corrections: this.erp.paymentCorrections.filter((c) => c.applicationNo === appItem.applicationNo),
      });
      if (st.isCancelledOrRejected) continue;
      const netBill = st.netPayable;
      const netPaid = st.netCollected;
      const appDate = String(appItem.submissionDate || appItem.createdAt || '').slice(0, 10);
      erpSales = round2(erpSales + netBill);
      erpCollection = round2(erpCollection + netPaid);
      erpDue = round2(erpDue + st.balanceDue);
      if (appDate === todayIso) erpTodaysSales = round2(erpTodaysSales + netBill);
      if (appDate.startsWith(monthPrefix)) erpMonthlySales = round2(erpMonthlySales + netBill);
    }

    const totalOrders = cscKpis.totalOrders + activeErpApps.length;
    const totalSales = round2(cscKpis.totalSales + erpSales);
    const totalCollection = round2(cscKpis.totalCollection + erpCollection);
    const totalDue = round2(cscKpis.totalDue + erpDue);
    const todaysSales = round2(cscKpis.todaysSales + erpTodaysSales);
    const monthlySales = round2(cscKpis.monthlySales + erpMonthlySales);

    const uniqueCustomerIds = new Set<string>();
    for (const c of this.erp.customers) {
      if (!c.deletedAt && !c.isArchived) uniqueCustomerIds.add(c.customerId);
    }

    return {
      ...base,
      orders: totalOrders,
      totalOrders,
      sales: totalSales,
      totalSales,
      collection: totalCollection,
      totalCollection,
      due: totalDue,
      totalDue,
      todaysSales,
      monthlySales,
      totalCustomers: Math.max(uniqueCustomerIds.size, cscKpis.totalCustomers),
    };
  }

  /**
   * Synchronizes changes made on CSC side (category/service/rate) into ErpStore + Phase03Store.
   */
  public syncFromCscService(cscSvc: CscService, actorId = 'SYSTEM_SYNC'): ErpService | null {
    const now = new Date().toISOString();
    let erpSvc = this.findLinkedErpService(cscSvc);
    const cscCat = this.csc.categories.find((c) => c.id === cscSvc.categoryId);
    const targetErpCat = cscCat ? this.resolveCategoryForCsc(cscCat) : this.erp.serviceCategories[0];

    const nextServiceCharge = round2(Number(cscSvc.serviceCharge ?? 0));
    const nextGovtFee = round2(Number(cscSvc.govtFee ?? 0));
    const nextTotal = round2(
      cscSvc.totalAmount !== null && cscSvc.totalAmount !== undefined
        ? Number(cscSvc.totalAmount)
        : nextServiceCharge + nextGovtFee
    );

    if (!erpSvc && targetErpCat) {
      const nextId = this.erp.nextNumericId('service');
      const serviceCode = `MC-${String(nextId).padStart(4, '0')}`;
      const serviceId = `MC2627SRV${String(nextId).padStart(4, '0')}`;
      erpSvc = {
        id: nextId,
        serviceId,
        serviceCode,
        name: sanitizeText(cscSvc.name),
        categoryId: targetErpCat.id,
        categoryName: targetErpCat.name,
        subcategoryId: undefined,
        subcategoryName: cscSvc.subGroup,
        description: cscSvc.description || `${targetErpCat.name} — ${cscSvc.name}`,
        serviceInstructions: 'Standard citizen service instructions apply.',
        termsAndConditions: 'Standard citizen service instructions apply.',
        displayOrder: this.erp.services.length + 1,
        serviceCharge: nextServiceCharge,
        serviceCost: 0,
        govtFee: nextGovtFee,
        additionalCharges: 0,
        totalCustomerCharge: nextTotal,
        customerCharge: nextTotal,
        profitAmount: nextServiceCharge,
        status: cscSvc.active ? 'Active' : 'Inactive',
        availability: cscSvc.availability,
        sla: {
          processingMode: 'FIXED',
          expectedDays: 3,
          minDays: 2,
          maxDays: 5,
          dayType: 'CALENDAR',
          excludeHolidays: false,
          startEvent: 'ON_SUBMIT',
          pauseOnStatuses: [],
          warningThresholdPct: 80,
          breachThresholdHours: 24,
          escalateToManagerAtWarning: true,
          escalateToAdminAtBreach: true,
        },
        requiredDocuments: (cscSvc.requiredDocuments || []).map((docName, idx) => ({
          docKey: `DOC-${nextId}-${idx + 1}`,
          label: sanitizeText(docName),
          category: 'Identity & Supporting',
          required: idx === 0,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG', 'PNG'],
          maxSizeMb: 5,
          instructions: 'Clear legible scan required.',
          enabled: true,
        })),
        currentFormVersion: 1,
        formVersions: [
          {
            versionNo: 1,
            publishedBy: actorId,
            publishedAt: now,
            status: 'published',
            fields: [],
          },
        ],
        automationRules: [],
        processingTimeHistory: [],
        deletedAt: null,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: cscSvc.createdAt || now,
        updatedAt: now,
      };
      this.erp.services.push(erpSvc);
    } else if (erpSvc) {
      erpSvc.name = sanitizeText(cscSvc.name);
      if (targetErpCat) {
        erpSvc.categoryId = targetErpCat.id;
        erpSvc.categoryName = targetErpCat.name;
      }
      if (cscSvc.rateConfigured) {
        erpSvc.serviceCharge = nextServiceCharge;
        erpSvc.govtFee = nextGovtFee;
        erpSvc.totalCustomerCharge = round2(
          nextTotal + Number(erpSvc.additionalCharges || 0)
        );
        erpSvc.customerCharge = erpSvc.totalCustomerCharge;
        erpSvc.profitAmount = round2(
          nextServiceCharge + Number(erpSvc.additionalCharges || 0) - Number(erpSvc.serviceCost || 0)
        );
      }
      erpSvc.status = cscSvc.active ? 'Active' : 'Inactive';
      erpSvc.availability = cscSvc.availability;
      erpSvc.updatedBy = actorId;
      erpSvc.updatedAt = now;
    }

    if (erpSvc) {
      const p3Rate = this.p3.serviceRates.find((r) => r.serviceCode === erpSvc!.serviceCode);
      if (p3Rate) {
        p3Rate.serviceName = erpSvc.name;
        p3Rate.category = erpSvc.categoryName;
        p3Rate.customerCharge = erpSvc.totalCustomerCharge;
        p3Rate.serviceCost = erpSvc.serviceCost;
        p3Rate.profitAmount = erpSvc.profitAmount;
        p3Rate.status = erpSvc.status === 'Active' ? 'active' : 'inactive';
      }
    }

    return erpSvc ?? null;
  }

  public syncFromCscCategory(cscCat: CscCategory): ServiceCategory {
    const erpCat = this.resolveCategoryForCsc(cscCat);
    erpCat.name = cscCat.name;
    erpCat.description = cscCat.description;
    erpCat.status = cscCat.active ? 'active' : 'archived';
    erpCat.updatedAt = new Date().toISOString();
    for (const s of this.erp.services) {
      if (s.categoryId === erpCat.id) {
        s.categoryName = erpCat.name;
      }
    }
    return erpCat;
  }

  /**
   * Synchronizes changes made on ERP Services Catalog side into CscStore.
   */
  public syncFromErpService(erpSvc: ErpService, actorId = 'SYSTEM_SYNC'): CscService | null {
    const now = new Date().toISOString();
    const isDeleted = Boolean(erpSvc.deletedAt);
    let cscSvc = this.findLinkedCscService(erpSvc);

    let cscCat = this.csc.categories.find(
      (c) => normalizeServiceName(c.name) === normalizeServiceName(erpSvc.categoryName)
    );
    if (!cscCat && !isDeleted) {
      const erpCat = this.erp.serviceCategories.find((c) => c.id === erpSvc.categoryId);
      const nextNum = this.csc.categories.length + 1;
      cscCat = {
        id: erpCat?.code || `CAT-${String(nextNum).padStart(2, '0')}`,
        code: erpCat?.code || `CAT-${nextNum}`,
        name: erpSvc.categoryName,
        icon: 'FolderKanban',
        description: erpCat?.description || `${erpSvc.categoryName} services.`,
        displayOrder: erpCat?.displayOrder ?? nextNum,
        active: erpCat ? erpCat.status !== 'archived' : true,
        moduleTag: 'GENERAL',
        createdAt: now,
        updatedAt: now,
      };
      this.csc.categories.push(cscCat);
    }

    const total = round2(Number(erpSvc.totalCustomerCharge ?? erpSvc.customerCharge ?? 0));
    const sc = round2(Number(erpSvc.serviceCharge ?? 0));
    const gf = round2(Number(erpSvc.govtFee ?? 0));
    const hasConfiguredPrice = total > 0 || sc > 0 || gf > 0;

    if (isDeleted) {
      if (cscSvc) {
        cscSvc.active = false;
        cscSvc.availability = 'Unavailable';
        cscSvc.updatedAt = now;
        cscSvc.updatedBy = actorId;
      }
      return cscSvc ?? null;
    }

    if (!cscSvc && cscCat) {
      const seqNum = this.csc.services.length + 1;
      cscSvc = {
        id: erpSvc.serviceId,
        code: erpSvc.serviceCode || `${cscCat.code}-${String(seqNum).padStart(4, '0')}`,
        categoryId: cscCat.id,
        categoryName: cscCat.name,
        subGroup: erpSvc.subcategoryName,
        name: erpSvc.name,
        description: erpSvc.description || `${cscCat.name} — ${erpSvc.name}`,
        serviceCharge: hasConfiguredPrice ? sc : null,
        govtFee: hasConfiguredPrice ? gf : null,
        totalAmount: hasConfiguredPrice ? total : null,
        unitType: hasConfiguredPrice ? ('Per Application' as UnitType) : null,
        rateConfigured: hasConfiguredPrice,
        effectiveDate: hasConfiguredPrice ? now.slice(0, 10) : null,
        requiredDocuments: (erpSvc.requiredDocuments || []).map((d) => d.label),
        availability: erpSvc.availability,
        active: erpSvc.status === 'Active',
        moduleTag: cscCat.moduleTag || 'GENERAL',
        createdAt: erpSvc.createdAt || now,
        updatedAt: now,
        updatedBy: actorId,
      };
      this.csc.services.unshift(cscSvc);
    } else if (cscSvc) {
      cscSvc.name = erpSvc.name;
      if (cscCat) {
        cscSvc.categoryId = cscCat.id;
        if (cscSvc.categoryName !== 'Ayushman Bharat PM-JAY') {
          cscSvc.categoryName = cscCat.name;
        }
      }
      if (erpSvc.subcategoryName !== undefined) {
        cscSvc.subGroup = erpSvc.subcategoryName;
      }
      cscSvc.description = erpSvc.description || cscSvc.description;
      cscSvc.active = erpSvc.status === 'Active';
      cscSvc.availability = erpSvc.availability;
      if (hasConfiguredPrice) {
        cscSvc.serviceCharge = sc;
        cscSvc.govtFee = gf;
        cscSvc.totalAmount = total;
        cscSvc.unitType = cscSvc.unitType || ('Per Application' as UnitType);
        cscSvc.rateConfigured = true;
        cscSvc.effectiveDate = cscSvc.effectiveDate || now.slice(0, 10);
      }
      cscSvc.updatedAt = now;
      cscSvc.updatedBy = actorId;
    }

    return cscSvc ?? null;
  }

  /**
   * Synchronizes changes made in Master Settings -> Service Rate Management into ErpStore + CscStore.
   */
  public syncFromPhase03Rate(
    rate: {
      serviceCode: string;
      serviceName: string;
      customerCharge: number;
      serviceCost: number;
      status?: 'active' | 'inactive';
    },
    actorId = 'SYSTEM_SYNC'
  ): ErpService | null {
    const codeUpper = String(rate.serviceCode || '').trim().toUpperCase();
    const normName = normalizeServiceName(rate.serviceName || '');
    const erpSvc = this.erp.services.find(
      (s) =>
        !s.deletedAt &&
        (s.serviceCode.toUpperCase() === codeUpper ||
          s.serviceId.toUpperCase() === codeUpper ||
          (normName && normalizeServiceName(s.name) === normName))
    );
    if (!erpSvc) return null;

    const now = new Date().toISOString();
    const total = round2(Math.max(0, Number(rate.customerCharge || 0)));
    const cost = round2(Math.max(0, Number(rate.serviceCost || 0)));
    const govtFee = round2(Math.max(0, Number(erpSvc.govtFee || 0)));
    const additional = round2(Math.max(0, Number(erpSvc.additionalCharges || 0)));
    const serviceCharge = round2(Math.max(0, total - govtFee - additional));

    erpSvc.serviceCharge = serviceCharge;
    erpSvc.serviceCost = cost;
    erpSvc.totalCustomerCharge = total;
    erpSvc.customerCharge = total;
    erpSvc.profitAmount = round2(serviceCharge + additional - cost);
    if (rate.status === 'inactive') {
      erpSvc.status = 'Inactive';
      erpSvc.availability = 'Unavailable';
    } else if (rate.status === 'active') {
      erpSvc.status = 'Active';
      erpSvc.availability = 'Available';
    }
    erpSvc.updatedBy = actorId;
    erpSvc.updatedAt = now;

    this.syncFromErpService(erpSvc, actorId);
    return erpSvc;
  }
}
