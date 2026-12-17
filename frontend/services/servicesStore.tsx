import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  collection,
  doc,
  getDocFromServer,
  onSnapshot,
} from 'firebase/firestore';
import {
  UnifiedCatalogStats,
  UnifiedCategory,
  UnifiedService,
  UnifiedSubcategory,
} from '../../shared/unifiedServicesTypes';
import { computeCanonicalCatalogCounts } from '../../shared/catalogStats';
import { auth, db, isFirebaseConfigured } from './firebase';
import {
  API_SYNC_TOPICS,
  hasActiveApiSession,
  subscribeApiResource,
} from './realtimeApiSync';

export interface UnifiedCatalogPayload {
  categories: UnifiedCategory[];
  subcategories: UnifiedSubcategory[];
  services: UnifiedService[];
  stats: UnifiedCatalogStats;
}

export interface ServicesStoreContextValue {
  categories: UnifiedCategory[];
  subcategories: UnifiedSubcategory[];
  services: UnifiedService[];
  activeServices: UnifiedService[];
  stats: UnifiedCatalogStats;
  loading: boolean;
  error: string | null;
  lastUpdatedAt: string | null;
  getServiceById: (idOrCode: string) => UnifiedService | undefined;
  getServicePrice: (idOrCode: string) => number;
  getServicesByCategory: (categoryIdOrCode: string | number) => UnifiedService[];
  getSubcategoriesByCategory: (categoryId: number) => UnifiedSubcategory[];
  refreshServices: () => Promise<void>;
  refreshStats: (filter?: { fromDate?: string; toDate?: string }) => Promise<UnifiedCatalogStats | null>;
}

const EMPTY_STATS: UnifiedCatalogStats = {
  categories: 0,
  totalCategories: 0,
  subcategories: 0,
  totalSubcategories: 0,
  total_services: 0,
  totalServices: 0,
  active_services: 0,
  activeServices: 0,
  inactive_services: 0,
  inactiveServices: 0,
  configuredRateServices: 0,
  blankRateServices: 0,
  orders: 0,
  totalOrders: 0,
  sales: 0,
  totalSales: 0,
  collection: 0,
  totalCollection: 0,
  due: 0,
  totalDue: 0,
  todaysSales: 0,
  monthlySales: 0,
  totalCustomers: 0,
};

function computeCatalogStatsFromLists(
  categories: UnifiedCategory[],
  subcategories: UnifiedSubcategory[],
  services: UnifiedService[],
  prevStats: UnifiedCatalogStats
): UnifiedCatalogStats {
  const counts = computeCanonicalCatalogCounts({
    categories,
    subcategories,
    services,
  });
  return {
    ...prevStats,
    categories: counts.categories,
    totalCategories: counts.totalCategories,
    subcategories: counts.subcategories,
    totalSubcategories: counts.totalSubcategories,
    total_services: counts.total_services,
    totalServices: counts.totalServices,
    active_services: counts.active_services,
    activeServices: counts.activeServices,
    inactive_services: counts.inactive_services,
    inactiveServices: counts.inactiveServices,
    configuredRateServices: counts.configuredRateServices,
    blankRateServices: counts.blankRateServices,
  };
}

enum FirestoreOperationType {
  GET = 'get',
  LIST = 'list',
}

function logUnifiedFirestoreError(
  error: unknown,
  operationType: FirestoreOperationType,
  path: string | null
): void {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
    },
  };
  console.warn('[ServicesStore Firestore]', JSON.stringify(errInfo));
}

const ServicesStoreContext = createContext<ServicesStoreContextValue | null>(null);

async function fetchJsonWithCredentials<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { success?: boolean; data?: T };
    if (json && json.success !== false && json.data !== undefined) {
      return json.data;
    }
    return null;
  } catch {
    return null;
  }
}

export const ServicesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [categories, setCategories] = useState<UnifiedCategory[]>([]);
  const [subcategories, setSubcategories] = useState<UnifiedSubcategory[]>([]);
  const [services, setServices] = useState<UnifiedService[]>([]);
  const [stats, setStats] = useState<UnifiedCatalogStats>(EMPTY_STATS);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const lastPayloadSigRef = useRef<string>('');
  const lastVisibilityRefreshAtRef = useRef<number>(0);

  const applyCatalogPayload = useCallback((payload: UnifiedCatalogPayload) => {
    if (!mountedRef.current) return;
    const nextCats = Array.isArray(payload.categories) ? payload.categories : [];
    const nextSubs = Array.isArray(payload.subcategories) ? payload.subcategories : [];
    const nextSvcs = Array.isArray(payload.services) ? payload.services : [];
    const sig = `${nextCats.length}:${nextSubs.length}:${nextSvcs.length}:${nextSvcs
      .map((s) => `${s.id}:${s.price ?? s.totalCustomerCharge ?? ''}:${s.active ? 1 : 0}:${s.updatedAt ?? ''}`)
      .join('|')}`;
    if (sig === lastPayloadSigRef.current) {
      setError(null);
      return;
    }
    lastPayloadSigRef.current = sig;
    setCategories(nextCats);
    setSubcategories(nextSubs);
    setServices(nextSvcs);
    setStats((prev) => ({
      ...computeCatalogStatsFromLists(nextCats, nextSubs, nextSvcs, prev),
      ...(payload.stats ?? {}),
    }));
    setLastUpdatedAt(new Date().toISOString());
    setError(null);
  }, []);

  const refreshServices = useCallback(async () => {
    try {
      const payload = await fetchJsonWithCredentials<UnifiedCatalogPayload>('/api/services/catalog');
      if (payload) {
        applyCatalogPayload(payload);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to load services catalog.');
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [applyCatalogPayload]);

  const refreshStats = useCallback(
    async (filter?: { fromDate?: string; toDate?: string }): Promise<UnifiedCatalogStats | null> => {
      const params = new URLSearchParams();
      if (filter?.fromDate) params.set('fromDate', filter.fromDate);
      if (filter?.toDate) params.set('toDate', filter.toDate);
      const qs = params.toString();
      const nextStats = await fetchJsonWithCredentials<UnifiedCatalogStats>(
        `/api/stats${qs ? `?${qs}` : ''}`
      );
      if (nextStats && mountedRef.current) {
        setStats((prev) => ({ ...prev, ...nextStats }));
        setLastUpdatedAt(new Date().toISOString());
      }
      return nextStats;
    },
    []
  );

  const [sessionEpoch, setSessionEpoch] = useState<number>(0);

  // Initial load & window custom sync listeners (works for both public booking & signed-in ERP)
  useEffect(() => {
    mountedRef.current = true;
    void refreshServices();

    if (typeof window === 'undefined') {
      return () => {
        mountedRef.current = false;
      };
    }

    const syncEvents = [
      API_SYNC_TOPICS.services,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.applications,
      API_SYNC_TOPICS.payments,
      API_SYNC_TOPICS.masterSettings,
      API_SYNC_TOPICS.serviceRates,
      API_SYNC_TOPICS.appointments,
      API_SYNC_TOPICS.reports,
    ];
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        void refreshServices();
      }, 60);
    };
    const handleSessionChanged = () => {
      setSessionEpoch((n) => n + 1);
      scheduleRefresh();
    };

    for (const evtName of syncEvents) {
      window.addEventListener(evtName, scheduleRefresh);
    }
    const handleVisibilityRefresh = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        const now = Date.now();
        if (now - lastVisibilityRefreshAtRef.current < 20_000) return;
        lastVisibilityRefreshAtRef.current = now;
        scheduleRefresh();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityRefresh);
    window.addEventListener('mun:api-session-changed', handleSessionChanged);

    return () => {
      mountedRef.current = false;
      if (refreshTimer) clearTimeout(refreshTimer);
      for (const evtName of syncEvents) {
        window.removeEventListener(evtName, scheduleRefresh);
      }
      document.removeEventListener('visibilitychange', handleVisibilityRefresh);
      window.removeEventListener('mun:api-session-changed', handleSessionChanged);
    };
  }, [refreshServices]);

  // Authenticated SSE / polling subscription for instant cross-tab / cross-session sync
  useEffect(() => {
    if (!hasActiveApiSession()) return;
    const unsubCatalog = subscribeApiResource<UnifiedCatalogPayload>(
      [
        API_SYNC_TOPICS.services,
        API_SYNC_TOPICS.csc,
        API_SYNC_TOPICS.serviceRates,
        API_SYNC_TOPICS.appointments,
        API_SYNC_TOPICS.reports,
      ],
      async () => {
        const res = await fetch('/api/services/catalog', {
          cache: 'no-store',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { data: UnifiedCatalogPayload };
        return json.data;
      },
      (payload) => {
        if (payload) applyCatalogPayload(payload);
      },
      () => {
        // Non-blocking: transient API errors do not crash provider
      },
      { pollIntervalMs: 15_000, immediate: true }
    );

    const unsubStats = subscribeApiResource<UnifiedCatalogStats>(
      [
        API_SYNC_TOPICS.services,
        API_SYNC_TOPICS.csc,
        API_SYNC_TOPICS.serviceRates,
        API_SYNC_TOPICS.applications,
        API_SYNC_TOPICS.payments,
        API_SYNC_TOPICS.reports,
      ],
      async () => {
        const res = await fetch('/api/stats', {
          cache: 'no-store',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { data: UnifiedCatalogStats };
        return json.data;
      },
      (nextStats) => {
        if (nextStats && mountedRef.current) {
          setStats((prev) => ({ ...prev, ...nextStats }));
        }
      },
      () => {},
      { pollIntervalMs: 15_000, immediate: true }
    );

    return () => {
      unsubCatalog();
      unsubStats();
    };
  }, [applyCatalogPayload, sessionEpoch]);

  // Real-time Firestore onSnapshot listeners when Firestore SDK is enabled & reachable
  useEffect(() => {
    const activeDb = db;
    if (!isFirebaseConfigured() || !activeDb) return;

    let cancelled = false;
    const unsubs: Array<() => void> = [];
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerSyncFromSnapshot = () => {
      if (cancelled) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void refreshServices();
      }, 120);
    };

    void (async () => {
      try {
        await getDocFromServer(doc(activeDb, 'serviceCategories', '_connection_probe'));
      } catch (probeErr) {
        const msg = probeErr instanceof Error ? probeErr.message.toLowerCase() : '';
        if (msg.includes('client is offline') || msg.includes('failed to get document because the client is offline')) {
          logUnifiedFirestoreError(probeErr, FirestoreOperationType.GET, 'serviceCategories/_connection_probe');
          return;
        }
        // permission-denied or not-found still confirms server reachability; proceed only if auth/read permitted
        if (msg.includes('permission') && !auth?.currentUser) {
          return;
        }
      }

      if (cancelled) return;

      const watchedCollections = [
        'serviceCategories',
        'serviceSubcategories',
        'services',
        'cscServiceOverrides',
        'cscCustomCategories',
      ];
      for (const colName of watchedCollections) {
        try {
          let isInitialSnapshot = true;
          const unsub = onSnapshot(
            collection(activeDb, colName),
            () => {
              if (isInitialSnapshot) {
                isInitialSnapshot = false;
                return;
              }
              triggerSyncFromSnapshot();
            },
            (err) => {
              logUnifiedFirestoreError(err, FirestoreOperationType.LIST, colName);
            }
          );
          unsubs.push(unsub);
        } catch (err) {
          logUnifiedFirestoreError(err, FirestoreOperationType.LIST, colName);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // ignore cleanup failures
        }
      }
    };
  }, [refreshServices]);

  const activeServices = useMemo(
    () => services.filter((s) => s.active),
    [services]
  );

  const serviceLookup = useMemo(() => {
    const map = new Map<string, UnifiedService>();
    for (const s of services) {
      map.set(s.id, s);
      map.set(s.serviceId, s);
      map.set(s.serviceCode.toUpperCase(), s);
      if (s.cscServiceId) map.set(s.cscServiceId, s);
      if (s.cscServiceCode) map.set(s.cscServiceCode.toUpperCase(), s);
    }
    return map;
  }, [services]);

  const getServiceById = useCallback(
    (idOrCode: string): UnifiedService | undefined => {
      const key = String(idOrCode || '').trim();
      if (!key) return undefined;
      return serviceLookup.get(key) ?? serviceLookup.get(key.toUpperCase());
    },
    [serviceLookup]
  );

  const getServicePrice = useCallback(
    (idOrCode: string): number => {
      const svc = getServiceById(idOrCode);
      return svc ? Number(svc.price ?? svc.totalCustomerCharge ?? svc.customerCharge ?? 0) : 0;
    },
    [getServiceById]
  );

  const getServicesByCategory = useCallback(
    (categoryIdOrCode: string | number): UnifiedService[] => {
      const key = String(categoryIdOrCode || '').trim();
      if (!key || key === 'ALL') return services;
      const upper = key.toUpperCase();
      return services.filter(
        (s) => String(s.categoryId) === key || s.categoryCode.toUpperCase() === upper
      );
    },
    [services]
  );

  const getSubcategoriesByCategory = useCallback(
    (categoryId: number): UnifiedSubcategory[] =>
      subcategories.filter((sc) => sc.categoryId === categoryId),
    [subcategories]
  );

  const value = useMemo<ServicesStoreContextValue>(
    () => ({
      categories,
      subcategories,
      services,
      activeServices,
      stats,
      loading,
      error,
      lastUpdatedAt,
      getServiceById,
      getServicePrice,
      getServicesByCategory,
      getSubcategoriesByCategory,
      refreshServices,
      refreshStats,
    }),
    [
      categories,
      subcategories,
      services,
      activeServices,
      stats,
      loading,
      error,
      lastUpdatedAt,
      getServiceById,
      getServicePrice,
      getServicesByCategory,
      getSubcategoriesByCategory,
      refreshServices,
      refreshStats,
    ]
  );

  return (
    <ServicesStoreContext.Provider value={value}>
      {children}
    </ServicesStoreContext.Provider>
  );
};

export function useServicesStore(): ServicesStoreContextValue {
  const ctx = useContext(ServicesStoreContext);
  if (!ctx) {
    throw new Error('useServicesStore must be used inside a <ServicesProvider>.');
  }
  return ctx;
}
