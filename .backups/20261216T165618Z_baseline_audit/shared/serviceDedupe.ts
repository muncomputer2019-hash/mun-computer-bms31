export interface DedupeCandidateLike {
  name?: string | null;
  serviceId?: string;
  serviceCode?: string;
  id?: string | number;
  displayOrder?: number;
  status?: string;
  active?: boolean;
  deletedAt?: string | null;
  totalCustomerCharge?: number | null;
  customerCharge?: number | null;
  serviceCharge?: number | null;
  totalAmount?: number | null;
  rateConfigured?: boolean;
  currentFormVersion?: number;
  requiredDocuments?: unknown[];
  updatedAt?: string | null;
  createdAt?: string | null;
}

export function normalizeServiceName(name: unknown): string {
  return String(name ?? '').trim().toLowerCase();
}

export function hasValidNonZeroServiceRate(svc: DedupeCandidateLike): boolean {
  const charge = Number(
    svc.totalAmount ??
      svc.totalCustomerCharge ??
      svc.customerCharge ??
      svc.serviceCharge ??
      0
  );
  if (!Number.isFinite(charge)) return false;
  if ('rateConfigured' in svc && svc.rateConfigured === false) {
    return charge > 0;
  }
  return charge > 0;
}

function getRateConfiguredRank(svc: DedupeCandidateLike): number {
  if (hasValidNonZeroServiceRate(svc)) return 2;
  if ('rateConfigured' in svc && svc.rateConfigured === true) return 1;
  return 0;
}

function getTimestampMs(svc: DedupeCandidateLike): number {
  const raw = svc.updatedAt || svc.createdAt || '';
  if (!raw) return 0;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareServiceMasterPriority<T extends DedupeCandidateLike>(a: T, b: T): number {
  // 1. Non-deleted first
  const aDel = Boolean(a.deletedAt);
  const bDel = Boolean(b.deletedAt);
  if (aDel !== bDel) return aDel ? 1 : -1;

  // 2. Valid non-zero rate first (then explicitly configured zero rate)
  const aRateRank = getRateConfiguredRank(a);
  const bRateRank = getRateConfiguredRank(b);
  if (aRateRank !== bRateRank) return bRateRank - aRateRank;

  // 3. Most recently updated record
  const aTs = getTimestampMs(a);
  const bTs = getTimestampMs(b);
  if (aTs !== bTs) return bTs - aTs;

  // 4. Active status preferred
  const aActive = a.status ? a.status === 'Active' : a.active !== false;
  const bActive = b.status ? b.status === 'Active' : b.active !== false;
  if (aActive !== bActive) return aActive ? -1 : 1;

  // 5. Higher configured form/document metadata
  const aMeta =
    (typeof a.currentFormVersion === 'number' ? a.currentFormVersion : 1) +
    (Array.isArray(a.requiredDocuments) ? a.requiredDocuments.length : 0);
  const bMeta =
    (typeof b.currentFormVersion === 'number' ? b.currentFormVersion : 1) +
    (Array.isArray(b.requiredDocuments) ? b.requiredDocuments.length : 0);
  if (aMeta !== bMeta) return bMeta - aMeta;

  // 6. Earlier display order / stable deterministic fallback
  const aOrder = typeof a.displayOrder === 'number' ? a.displayOrder : Number.MAX_SAFE_INTEGER;
  const bOrder = typeof b.displayOrder === 'number' ? b.displayOrder : Number.MAX_SAFE_INTEGER;
  if (aOrder !== bOrder) return aOrder - bOrder;

  const aKey = String(a.serviceId ?? a.id ?? '');
  const bKey = String(b.serviceId ?? b.id ?? '');
  return aKey.localeCompare(bKey);
}

export interface DedupeServiceGroup<T extends DedupeCandidateLike> {
  normalizedName: string;
  kept: T;
  removed: T[];
}

export interface DedupeServicesResult<T extends DedupeCandidateLike> {
  masters: T[];
  duplicates: T[];
  deletedPreserved: T[];
  groups: DedupeServiceGroup<T>[];
}

export function dedupeServicesByNormalizedName<T extends DedupeCandidateLike>(
  items: readonly T[]
): DedupeServicesResult<T> {
  const activeIndexed: Array<{ item: T; originalIdx: number }> = [];
  const deletedPreserved: T[] = [];

  items.forEach((item, originalIdx) => {
    if (!item) return;
    if (item.deletedAt) {
      deletedPreserved.push(item);
    } else {
      activeIndexed.push({ item, originalIdx });
    }
  });

  const grouped = new Map<string, Array<{ item: T; originalIdx: number }>>();
  const unnamed: Array<{ item: T; originalIdx: number }> = [];

  for (const entry of activeIndexed) {
    const key = normalizeServiceName(entry.item.name);
    if (!key) {
      unnamed.push(entry);
      continue;
    }
    const list = grouped.get(key);
    if (list) list.push(entry);
    else grouped.set(key, [entry]);
  }

  const keptWithOrder: Array<{ item: T; originalIdx: number }> = [...unnamed];
  const duplicates: T[] = [];
  const groups: DedupeServiceGroup<T>[] = [];

  for (const [normalizedName, candidates] of grouped.entries()) {
    if (candidates.length === 1) {
      keptWithOrder.push(candidates[0]);
      continue;
    }
    const sorted = [...candidates].sort((x, y) => {
      const cmp = compareServiceMasterPriority(x.item, y.item);
      return cmp !== 0 ? cmp : x.originalIdx - y.originalIdx;
    });
    const keeper = sorted[0];
    const removed = sorted.slice(1).map((e) => e.item);
    keptWithOrder.push(keeper);
    duplicates.push(...removed);
    groups.push({
      normalizedName,
      kept: keeper.item,
      removed,
    });
  }

  keptWithOrder.sort((a, b) => a.originalIdx - b.originalIdx);

  return {
    masters: keptWithOrder.map((e) => e.item),
    duplicates,
    deletedPreserved,
    groups,
  };
}

export const BUSINESS_TAX_CATEGORY_CODE = 'CAT-11';
export const GST_INCOME_TAX_SUBCATEGORY_NAME = 'GST & Income Tax Services';
export const ADDITIVE_PAN_TAX_SERVICE_NAMES = [
  'PAN Card Reprint',
  'PAN Card Find',
] as const;
