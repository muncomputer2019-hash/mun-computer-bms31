export interface CatalogCountCategoryInput {
  status?: string | null;
  active?: boolean | null;
}

export interface CatalogCountSubcategoryInput {
  status?: string | null;
  active?: boolean | null;
  categoryId?: number | string | null;
}

export interface CatalogCountServiceInput {
  deletedAt?: string | null;
  active?: boolean | null;
  status?: string | null;
  availability?: string | null;
  rateConfigured?: boolean | null;
  price?: number | null;
  totalCustomerCharge?: number | null;
  customerCharge?: number | null;
  serviceCharge?: number | null;
  govtFee?: number | null;
}

export interface CanonicalCatalogCounts {
  categories: number;
  totalCategories: number;
  subcategories: number;
  totalSubcategories: number;
  total_services: number;
  totalServices: number;
  active_services: number;
  activeServices: number;
  inactive_services: number;
  inactiveServices: number;
  configuredRateServices: number;
  blankRateServices: number;
  summaryText: string;
}

function isCatalogEntryActive(entry: { status?: string | null; active?: boolean | null }): boolean {
  if (entry.active === false) return false;
  const st = String(entry.status || '').trim().toLowerCase();
  if (st === 'archived' || st === 'inactive') return false;
  return true;
}

export function isCatalogServiceActive(svc: CatalogCountServiceInput): boolean {
  if (svc.deletedAt) return false;
  if (typeof svc.active === 'boolean') return svc.active;
  return svc.status === 'Active' && svc.availability === 'Available';
}

export function isCatalogServiceRateConfigured(svc: CatalogCountServiceInput): boolean {
  if (typeof svc.rateConfigured === 'boolean') return svc.rateConfigured;
  const total = Number(svc.price ?? svc.totalCustomerCharge ?? svc.customerCharge ?? 0);
  const sc = Number(svc.serviceCharge ?? 0);
  const gf = Number(svc.govtFee ?? 0);
  return total > 0 || sc > 0 || gf > 0;
}

export function formatCatalogCountSummary(counts: {
  categories?: number;
  totalCategories?: number;
  subcategories?: number;
  totalSubcategories?: number;
  totalServices?: number;
  total_services?: number;
}): string {
  const cats = Number(counts.categories ?? counts.totalCategories ?? 0);
  const subs = Number(counts.subcategories ?? counts.totalSubcategories ?? 0);
  const svcs = Number(counts.totalServices ?? counts.total_services ?? 0);
  return `${cats} Categories · ${subs} Subcategories · ${svcs} Services`;
}

export function computeCanonicalCatalogCounts(params: {
  categories: CatalogCountCategoryInput[];
  subcategories: CatalogCountSubcategoryInput[];
  services: CatalogCountServiceInput[];
}): CanonicalCatalogCounts {
  const activeCats = params.categories.filter(isCatalogEntryActive);
  const activeSubs = params.subcategories.filter(isCatalogEntryActive);
  const validSvcs = params.services.filter((s) => !s.deletedAt);
  const activeSvcs = validSvcs.filter(isCatalogServiceActive);
  const inactiveSvcs = Math.max(0, validSvcs.length - activeSvcs.length);
  const configuredRateServices = validSvcs.filter(isCatalogServiceRateConfigured).length;
  const blankRateServices = Math.max(0, validSvcs.length - configuredRateServices);

  return {
    categories: activeCats.length,
    totalCategories: activeCats.length,
    subcategories: activeSubs.length,
    totalSubcategories: activeSubs.length,
    total_services: validSvcs.length,
    totalServices: validSvcs.length,
    active_services: activeSvcs.length,
    activeServices: activeSvcs.length,
    inactive_services: inactiveSvcs,
    inactiveServices: inactiveSvcs,
    configuredRateServices,
    blankRateServices,
    summaryText: formatCatalogCountSummary({
      categories: activeCats.length,
      subcategories: activeSubs.length,
      totalServices: validSvcs.length,
    }),
  };
}
