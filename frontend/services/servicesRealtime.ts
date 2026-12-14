import {
  ErpServiceItem,
  ServiceCategoryItem,
  ServiceSubcategoryItem,
} from '../modules/types';
import { erpApi } from './erpApi';
import {
  ListenerAccessOptions,
  resolveFirestoreListenerScope,
} from './firestoreAccess';
import {
  API_SYNC_TOPICS,
  hasActiveApiSession,
  subscribeApiResource,
} from './realtimeApiSync';
import {
  CatalogSeedMeta,
  computeContinuousServiceSerials,
} from './servicesFirestore';

export interface ServicesRealtimeCallbacks {
  onCategories: (items: ServiceCategoryItem[]) => void;
  onSubcategories: (items: ServiceSubcategoryItem[]) => void;
  onServices: (items: ErpServiceItem[]) => void;
  onCatalogSeedMeta?: (meta: CatalogSeedMeta | null) => void;
  onError?: (err: unknown) => void;
  accessOptions?: ListenerAccessOptions;
}

/**
 * Subscribes to live backend updates for serviceCategories, serviceSubcategories, services,
 * and catalogSeed tombstone metadata via authenticated API + SSE sync.
 */
export function subscribeServicesModuleRealtime(
  callbacks: ServicesRealtimeCallbacks
): () => void {
  if (!hasActiveApiSession()) {
    return () => {};
  }

  const catScope = resolveFirestoreListenerScope('serviceCategories', callbacks.accessOptions);
  const subScope = resolveFirestoreListenerScope('serviceSubcategories', callbacks.accessOptions);
  const svcScope = resolveFirestoreListenerScope('services', callbacks.accessOptions);
  if (!catScope.allowed || !subScope.allowed || !svcScope.allowed) {
    return () => {};
  }

  const unsubCats = subscribeApiResource<ServiceCategoryItem[]>(
    API_SYNC_TOPICS.services,
    async () => {
      const res = await erpApi.listServiceCategories();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort(
        (a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id
      );
    },
    callbacks.onCategories,
    callbacks.onError
  );

  const unsubSubs = subscribeApiResource<ServiceSubcategoryItem[]>(
    API_SYNC_TOPICS.services,
    async () => {
      const res = await erpApi.listServiceSubcategories();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort(
        (a, b) => a.categoryId - b.categoryId || a.displayOrder - b.displayOrder || a.id - b.id
      );
    },
    callbacks.onSubcategories,
    callbacks.onError
  );

  const unsubSvcs = subscribeApiResource<ErpServiceItem[]>(
    API_SYNC_TOPICS.services,
    async () => {
      const res = await erpApi.listServices(false);
      const rawItems = (Array.isArray(res.data) ? res.data : []).filter((s) => !s.deletedAt);
      return computeContinuousServiceSerials(rawItems);
    },
    callbacks.onServices,
    callbacks.onError
  );

  const seedScope = resolveFirestoreListenerScope('catalogSeed', callbacks.accessOptions);
  const unsubSeedMeta =
    callbacks.onCatalogSeedMeta && seedScope.allowed
      ? subscribeApiResource<CatalogSeedMeta | null>(
          API_SYNC_TOPICS.services,
          async () => {
            const res = await erpApi.getTombstones();
            const t = res.data;
            return {
              seeded: true,
              deletedServiceIds: Array.isArray(t?.deletedServiceIds) ? t.deletedServiceIds : [],
              deletedServiceCodes: Array.isArray(t?.deletedServiceCodes) ? t.deletedServiceCodes : [],
              deletedCategoryCodes: Array.isArray(t?.deletedCategoryCodes)
                ? t.deletedCategoryCodes
                : [],
              deletedSubcategoryCodes: Array.isArray(t?.deletedSubcategoryCodes)
                ? t.deletedSubcategoryCodes
                : [],
              updatedAtIso: new Date().toISOString(),
            };
          },
          (meta) => callbacks.onCatalogSeedMeta?.(meta),
          callbacks.onError
        )
      : () => {};

  return () => {
    unsubCats();
    unsubSubs();
    unsubSvcs();
    unsubSeedMeta();
  };
}
