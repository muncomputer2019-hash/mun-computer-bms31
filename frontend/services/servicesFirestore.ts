import {
  ErpServiceItem,
  ServiceCategoryItem,
  ServiceSubcategoryItem,
} from '../modules/types';
import { erpApi } from './erpApi';
import { optionalTimestampToIso } from './firebase';
import { recordCloudSyncSuccess } from './cloudSync';
import {
  API_SYNC_TOPICS,
  assertAuthenticatedApiSession,
  emitApiSyncTopic,
  hasActiveApiSession,
} from './realtimeApiSync';

export const SERVICE_CATEGORIES_COLLECTION = 'serviceCategories';
export const SERVICE_SUBCATEGORIES_COLLECTION = 'serviceSubcategories';
export const SERVICES_COLLECTION = 'services';
export const SECURITY_LOGS_COLLECTION = 'securityLogs';
export const SETTINGS_COLLECTION = 'settings';
export const CATALOG_SEED_DOC_ID = 'catalogSeed';

export interface CatalogSeedMeta {
  seeded: boolean;
  deletedServiceIds: string[];
  deletedServiceCodes: string[];
  deletedServiceNames?: string[];
  deletedCategoryCodes: string[];
  deletedSubcategoryCodes: string[];
  updatedAtIso?: string;
}

export function parseCatalogSeedMeta(raw: unknown): CatalogSeedMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const meta = (obj.catalogSeedMeta && typeof obj.catalogSeedMeta === 'object'
    ? obj.catalogSeedMeta
    : obj) as Record<string, unknown>;
  return {
    seeded: Boolean(meta.seeded),
    deletedServiceIds: Array.isArray(meta.deletedServiceIds)
      ? meta.deletedServiceIds.map((v) => String(v))
      : [],
    deletedServiceCodes: Array.isArray(meta.deletedServiceCodes)
      ? meta.deletedServiceCodes.map((v) => String(v))
      : [],
    deletedServiceNames: Array.isArray(meta.deletedServiceNames)
      ? meta.deletedServiceNames.map((v) => String(v))
      : [],
    deletedCategoryCodes: Array.isArray(meta.deletedCategoryCodes)
      ? meta.deletedCategoryCodes.map((v) => String(v))
      : [],
    deletedSubcategoryCodes: Array.isArray(meta.deletedSubcategoryCodes)
      ? meta.deletedSubcategoryCodes.map((v) => String(v))
      : [],
    updatedAtIso: typeof meta.updatedAtIso === 'string' ? meta.updatedAtIso : undefined,
  };
}

export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function hashIdToPositiveInt(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.max(1, Math.abs(hash));
}

export function computeContinuousServiceSerials(
  list: ErpServiceItem[]
): ErpServiceItem[] {
  const sorted = [...list].sort(
    (a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id
  );
  let activeCounter = 0;
  return sorted.map((svc) => {
    if (svc.deletedAt) {
      return { ...svc, serialNumber: 'ARCHIVED' };
    }
    activeCounter += 1;
    return {
      ...svc,
      displayOrder: activeCounter,
      serialNumber: String(activeCounter).padStart(3, '0'),
    };
  });
}

export function mapFirestoreCategoryDoc(
  docId: string,
  data: Record<string, unknown>
): ServiceCategoryItem {
  const code = String(data.code || docId);
  const numMatch = code.match(/(\d+)$/);
  const fallbackId = numMatch ? Number(numMatch[1]) : hashIdToPositiveInt(docId);
  const resolvedUpdatedAt =
    optionalTimestampToIso(data.updatedAt) ??
    optionalTimestampToIso(data.createdAt) ??
    '';
  const resolvedCreatedAt =
    optionalTimestampToIso(data.createdAt) ?? resolvedUpdatedAt;
  return {
    id: typeof data.id === 'number' && Number.isFinite(data.id) ? data.id : fallbackId,
    code,
    name: String(data.name || ''),
    description: String(data.description || ''),
    displayOrder:
      typeof data.displayOrder === 'number' && Number.isFinite(data.displayOrder)
        ? data.displayOrder
        : fallbackId,
    status: (data.status as ServiceCategoryItem['status']) || 'active',
    proposedBy: String(data.proposedBy || 'SYSTEM'),
    approvedBy: data.approvedBy ? String(data.approvedBy) : null,
    createdAt: resolvedCreatedAt,
    updatedAt: resolvedUpdatedAt,
  };
}

export function mapFirestoreSubcategoryDoc(
  docId: string,
  data: Record<string, unknown>
): ServiceSubcategoryItem {
  const code = String(data.code || docId);
  const fallbackId = hashIdToPositiveInt(docId);
  const resolvedUpdatedAt =
    optionalTimestampToIso(data.updatedAt) ??
    optionalTimestampToIso(data.createdAt) ??
    '';
  const resolvedCreatedAt =
    optionalTimestampToIso(data.createdAt) ?? resolvedUpdatedAt;
  return {
    id: typeof data.id === 'number' && Number.isFinite(data.id) ? data.id : fallbackId,
    code,
    categoryId: typeof data.categoryId === 'number' ? data.categoryId : 1,
    categoryName: String(data.categoryName || ''),
    name: String(data.name || ''),
    description: String(data.description || ''),
    displayOrder:
      typeof data.displayOrder === 'number' && Number.isFinite(data.displayOrder)
        ? data.displayOrder
        : 1,
    status: (data.status as ServiceSubcategoryItem['status']) || 'active',
    createdBy: String(data.createdBy || 'SYSTEM'),
    createdAt: resolvedCreatedAt,
    updatedAt: resolvedUpdatedAt,
  };
}

export function mapFirestoreServiceDoc(
  docId: string,
  data: Record<string, unknown>
): ErpServiceItem {
  const serviceId = String(data.serviceId || docId);
  const serviceCharge = Number(data.serviceCharge ?? data.customerCharge ?? 0);
  const govtFee = Number(data.govtFee ?? 0);
  const additionalCharges = Number(data.additionalCharges ?? 0);
  const serviceCost = Number(data.serviceCost ?? 0);
  const totalCustomerCharge = Number(
    data.totalCustomerCharge ?? data.customerCharge ?? serviceCharge + govtFee + additionalCharges
  );
  const profitAmount = Number(
    data.profitAmount ?? serviceCharge + additionalCharges - serviceCost
  );
  const resolvedUpdatedAt =
    optionalTimestampToIso(data.updatedAt) ??
    optionalTimestampToIso(data.createdAt) ??
    '';
  const resolvedCreatedAt =
    optionalTimestampToIso(data.createdAt) ?? resolvedUpdatedAt;

  return {
    id:
      typeof data.id === 'number' && Number.isFinite(data.id)
        ? data.id
        : hashIdToPositiveInt(serviceId),
    serviceId,
    serviceCode: String(data.serviceCode || serviceId),
    name: String(data.name || ''),
    categoryId: typeof data.categoryId === 'number' ? data.categoryId : 1,
    categoryName: String(data.categoryName || 'General'),
    subcategoryId:
      typeof data.subcategoryId === 'number' ? data.subcategoryId : undefined,
    subcategoryName:
      typeof data.subcategoryName === 'string' && data.subcategoryName
        ? data.subcategoryName
        : undefined,
    description: String(data.description || ''),
    serviceCharge,
    serviceCost,
    govtFee,
    additionalCharges,
    totalCustomerCharge,
    customerCharge: totalCustomerCharge,
    profitAmount,
    status: (data.status as ErpServiceItem['status']) || 'Active',
    availability: (data.availability as ErpServiceItem['availability']) || 'Available',
    serviceInstructions: String(data.serviceInstructions || data.termsAndConditions || ''),
    termsAndConditions: String(data.termsAndConditions || data.serviceInstructions || ''),
    displayOrder:
      typeof data.displayOrder === 'number' && Number.isFinite(data.displayOrder)
        ? data.displayOrder
        : undefined,
    sla: (data.sla as ErpServiceItem['sla']) || {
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
    },
    requiredDocuments: Array.isArray(data.requiredDocuments)
      ? (data.requiredDocuments as ErpServiceItem['requiredDocuments'])
      : [],
    currentFormVersion:
      typeof data.currentFormVersion === 'number' ? data.currentFormVersion : 1,
    formVersions: Array.isArray(data.formVersions)
      ? (data.formVersions as ErpServiceItem['formVersions'])
      : [],
    automationRules: Array.isArray(data.automationRules)
      ? (data.automationRules as ErpServiceItem['automationRules'])
      : [],
    processingTimeHistory: Array.isArray(data.processingTimeHistory)
      ? (data.processingTimeHistory as ErpServiceItem['processingTimeHistory'])
      : [],
    deletedAt: typeof data.deletedAt === 'string' && data.deletedAt ? data.deletedAt : null,
    createdBy: String(data.createdBy || 'SYSTEM'),
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    createdAt: resolvedCreatedAt,
    updatedAt: resolvedUpdatedAt,
  };
}

export async function saveServiceCategoryToFirestore(
  cat: ServiceCategoryItem
): Promise<ServiceCategoryItem> {
  assertAuthenticatedApiSession('save service category');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return stripUndefinedDeep(cat);
}

export async function getCatalogSeedMetaFromFirestore(): Promise<CatalogSeedMeta | null> {
  if (!hasActiveApiSession()) return null;
  try {
    const res = await erpApi.getTombstones();
    return {
      seeded: true,
      deletedServiceIds: res.data?.deletedServiceIds ?? [],
      deletedServiceCodes: res.data?.deletedServiceCodes ?? [],
      deletedServiceNames: res.data?.deletedServiceNames ?? [],
      deletedCategoryCodes: res.data?.deletedCategoryCodes ?? [],
      deletedSubcategoryCodes: res.data?.deletedSubcategoryCodes ?? [],
      updatedAtIso: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function saveCatalogSeedMetaInFirestore(
  _meta: CatalogSeedMeta
): Promise<boolean> {
  if (!hasActiveApiSession()) return false;
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return true;
}

export async function recordCatalogTombstoneInFirestore(_delta: {
  deletedServiceIds?: string[];
  deletedServiceCodes?: string[];
  deletedCategoryCodes?: string[];
  deletedSubcategoryCodes?: string[];
  seeded?: boolean;
}): Promise<boolean> {
  if (!hasActiveApiSession()) return false;
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return true;
}

export async function deleteServiceCategoryFromFirestore(_code: string): Promise<boolean> {
  assertAuthenticatedApiSession('delete service category');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return true;
}

export async function saveServiceSubcategoryToFirestore(
  sub: ServiceSubcategoryItem
): Promise<ServiceSubcategoryItem> {
  assertAuthenticatedApiSession('save service subcategory');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return stripUndefinedDeep(sub);
}

export async function deleteServiceSubcategoryFromFirestore(_code: string): Promise<boolean> {
  assertAuthenticatedApiSession('delete service subcategory');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return true;
}

export async function saveServiceToFirestore(
  svc: ErpServiceItem,
  _opts?: { isExplicitCreate?: boolean }
): Promise<ErpServiceItem> {
  assertAuthenticatedApiSession('save service');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return stripUndefinedDeep(svc);
}

export async function deleteServiceFromFirestore(
  _serviceId: string,
  _serviceCode?: string
): Promise<boolean> {
  assertAuthenticatedApiSession('delete service');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return true;
}

export async function resequenceServicesDisplayOrderInFirestore(
  _orderedServices: ErpServiceItem[]
): Promise<number> {
  if (!hasActiveApiSession()) return 0;
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return 0;
}

export async function syncMissingCatalogToFirestore(params: {
  categories: ServiceCategoryItem[];
  subcategories: ServiceSubcategoryItem[];
  services: ErpServiceItem[];
  restoreDeleted?: boolean;
}): Promise<{
  createdCategories: number;
  createdSubcategories: number;
  createdServices: number;
  rehomedServices: number;
}> {
  if (!hasActiveApiSession()) {
    return {
      createdCategories: 0,
      createdSubcategories: 0,
      createdServices: 0,
      rehomedServices: 0,
    };
  }
  const beforeCats = new Set(params.categories.map((c) => c.code));
  const beforeSubs = new Set(params.subcategories.map((s) => s.code));
  const beforeSvcsById = new Map<string, ErpServiceItem>();
  for (const svc of params.services) {
    if (!svc.deletedAt) {
      beforeSvcsById.set(svc.serviceId, svc);
    }
  }

  const syncRes = await erpApi.syncCatalog675(Boolean(params.restoreDeleted));
  const [afterCatsRes, afterSubsRes, afterSvcsRes] = await Promise.all([
    erpApi.listServiceCategories(),
    erpApi.listServiceSubcategories(),
    erpApi.listServices(),
  ]);

  const createdCategories = afterCatsRes.data.filter((c) => !beforeCats.has(c.code)).length;
  const createdSubcategories = afterSubsRes.data.filter((s) => !beforeSubs.has(s.code)).length;
  const createdServices = afterSvcsRes.data.filter(
    (s) => !s.deletedAt && !beforeSvcsById.has(s.serviceId)
  ).length;
  const rehomedServices = afterSvcsRes.data.filter((s) => {
    const prev = beforeSvcsById.get(s.serviceId);
    return Boolean(prev && prev.categoryId !== s.categoryId);
  }).length;

  recordCloudSyncSuccess();
  if (
    createdCategories > 0 ||
    createdSubcategories > 0 ||
    createdServices > 0 ||
    rehomedServices > 0 ||
    Number(syncRes.data?.servicesCount ?? 0) !== beforeSvcsById.size
  ) {
    emitApiSyncTopic(API_SYNC_TOPICS.services);
  }
  return {
    createdCategories,
    createdSubcategories,
    createdServices,
    rehomedServices,
  };
}

export async function cleanupDuplicateServicesInFirestore(): Promise<{
  removedCount: number;
  removedIds: string[];
  removedCodes: string[];
  mergedGroups: Array<{ normalizedName: string; keptId: string; removedIds: string[] }>;
}> {
  if (!hasActiveApiSession()) {
    return { removedCount: 0, removedIds: [], removedCodes: [], mergedGroups: [] };
  }
  const res = await erpApi.cleanupDuplicateServices();
  emitApiSyncTopic(API_SYNC_TOPICS.services);
  return {
    removedCount: Number(res.data?.removedCount ?? 0),
    removedIds: res.data?.removedIds ?? [],
    removedCodes: res.data?.removedCodes ?? [],
    mergedGroups: (res.data?.mergedGroups ?? []).map((g) => ({
      normalizedName: g.normalizedName,
      keptId: g.keptId,
      removedIds: g.removedIds,
    })),
  };
}

export async function writeServiceAuditLogToFirestore(_params: {
  actorUserId: string;
  eventType: string;
  summary: string;
  result?: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
}): Promise<boolean> {
  if (!hasActiveApiSession()) return false;
  recordCloudSyncSuccess();
  return true;
}
