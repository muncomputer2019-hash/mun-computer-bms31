import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { collection, onSnapshot } from 'firebase/firestore';
import { db } from '../services/firebase';
import { getAuthToken } from '../services/securityApi';
import { API_SYNC_TOPICS, emitApiSyncTopic } from '../services/realtimeApiSync';

export interface UnifiedCategory {
  id: number;
  cscCategoryId: string;
  code: string;
  name: string;
  description: string;
  displayOrder: number;
  active: boolean;
  status: 'active' | 'pending_approval' | 'archived';
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedSubcategory {
  id: number;
  code: string;
  category_id: number;
  categoryId: number;
  categoryName: string;
  name: string;
  description: string;
  displayOrder: number;
  active: boolean;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedService {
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
  active: boolean;
  status: 'Active' | 'Inactive' | 'Temporarily Suspended' | 'Archived';
  availability: 'Available' | 'Disabled';
  rateConfigured: boolean;
  unitType: string;
  effectiveDate: string | null;
  requiredDocuments: Array<{
    docCode: string;
    label: string;
    mandatory: boolean;
    acceptedFormats?: string;
    maxSizeKb?: number;
  }>;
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

export interface UnifiedOrderStats {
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

export interface ServicesStoreContextValue {
  categories: UnifiedCategory[];
  subcategories: UnifiedSubcategory[];
  services: UnifiedService[];
  stats: UnifiedCatalogStats;
  orderStats: UnifiedOrderStats;
  loading: boolean;
  error: string | null;
  lastSyncedAt: string | null;
  refresh: (options?: { silent?: boolean }) => Promise<void>;
  getServiceById: (idOrCode?: string | number | null) => UnifiedService | undefined;
  getServicePrice: (idOrCode?: string | number | null) => number;
  getCategoryById: (idOrCode?: string | number | null) => UnifiedCategory | undefined;
  getSubcategoryById: (id?: number | null) => UnifiedSubcategory | undefined;
}

const SYNC_CHANNEL_NAME = 'mun-services-sync';
const SYNC_STORAGE_KEY = 'mun:services-sync-ping';

const EMPTY_CATALOG_STATS: UnifiedCatalogStats = {
  categories: 0,
  totalCategories: 0,
  activeCategories: 0,
  subcategories: 0,
  totalSubcategories: 0,
  activeSubcategories: 0,
  total_services: 0,
  totalServices: 0,
  active_services: 0,
  activeServices: 0,
  inactive_services: 0,
  inactiveServices: 0,
  summaryLabel: '0 Categories · 0 Subcategories · 0 Services',
};

const EMPTY_ORDER_STATS: UnifiedOrderStats = {
  orders: 0,
  sales: 0,
  collection: 0,
  due: 0,
  todaysSales: 0,
  monthlySales: 0,
  pendingApplications: 0,
  processingApplications: 0,
  completedApplications: 0,
};

const ServicesStoreContext = createContext<ServicesStoreContextValue | null>(null);

export function emitCrossTabServicesSync(detail?: Record<string, unknown>): void {
  const payload = {
    at: Date.now(),
    ...(detail || {}),
  };

  emitApiSyncTopic(
    [
      API_SYNC_TOPICS.services,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.serviceRates,
      API_SYNC_TOPICS.appointments,
      API_SYNC_TOPICS.reports,
    ],
    payload
  );

  if (typeof window === 'undefined') return;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
      ch.postMessage({ type: 'CATALOG_UPDATED', payload });
      ch.close();
    }
  } catch {
    // BroadcastChannel unavailable
  }
  try {
    window.localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage restriction
  }
}

function buildComputedStats(
  categories: UnifiedCategory[],
  subcategories: UnifiedSubcategory[],
  services: UnifiedService[]
): UnifiedCatalogStats {
  const totalCategories = categories.length;
  const activeCategories = categories.filter((c) => c.active).length;
  const totalSubcategories = subcategories.length;
  const activeSubcategories = subcategories.filter((s) => s.active).length;
  const totalServices = services.length;
  const activeServices = services.filter((s) => s.active).length;
  const inactiveServices = Math.max(0, totalServices - activeServices);
  return {
    categories: totalCategories,
    totalCategories,
    activeCategories,
    subcategories: totalSubcategories,
    totalSubcategories,
    activeSubcategories,
    total_services: totalServices,
    totalServices,
    active_services: activeServices,
    activeServices,
    inactive_services: inactiveServices,
    inactiveServices,
    summaryLabel: `${totalCategories} Categories · ${totalSubcategories} Subcategories · ${totalServices} Services`,
  };
}

async function fetchJsonWithOptionalAuth<T>(url: string): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) {
    throw new Error(json?.message || `Failed to load ${url} (${res.status})`);
  }
  return (json?.data !== undefined ? json.data : json) as T;
}

export const ServicesStoreProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [categories, setCategories] = useState<UnifiedCategory[]>([]);
  const [subcategories, setSubcategories] = useState<UnifiedSubcategory[]>([]);
  const [services, setServices] = useState<UnifiedService[]>([]);
  const [serverCatalogStats, setServerCatalogStats] = useState<UnifiedCatalogStats | null>(null);
  const [orderStats, setOrderStats] = useState<UnifiedOrderStats>(EMPTY_ORDER_STATS);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const hasServicesRef = useRef(false);
  hasServicesRef.current = services.length > 0;
  const lastCatalogSigRef = useRef<string>('');
  const lastVisibilityRefreshAtRef = useRef<number>(0);

  const refresh = useCallback(async (options?: { silent?: boolean }) => {
    if (inFlightRef.current) {
      pendingRef.current = true;
      return;
    }
    inFlightRef.current = true;
    if (!options?.silent && !hasServicesRef.current) {
      setLoading(true);
    }
    try {
      const [servicesPayload, statsPayload] = await Promise.all([
        fetchJsonWithOptionalAuth<{
          categories: UnifiedCategory[];
          subcategories: UnifiedSubcategory[];
          services: UnifiedService[];
          stats: UnifiedCatalogStats;
        }>('/api/services'),
        fetchJsonWithOptionalAuth<{
          catalogStats?: UnifiedCatalogStats;
          orderStats?: UnifiedOrderStats;
          categories?: number;
          totalServices?: number;
        }>('/api/stats').catch(() => null),
      ]);

      const nextCats = Array.isArray(servicesPayload?.categories) ? servicesPayload.categories : [];
      const nextSubs = Array.isArray(servicesPayload?.subcategories)
        ? servicesPayload.subcategories
        : [];
      const nextSvcs = Array.isArray(servicesPayload?.services) ? servicesPayload.services : [];

      const nextSig = `${nextCats.length}:${nextSubs.length}:${nextSvcs.length}:${nextSvcs
        .map((s) => `${s.id}:${s.price ?? s.totalCustomerCharge ?? ''}:${s.active ? 1 : 0}:${s.updatedAt ?? ''}`)
        .join('|')}`;

      if (nextSig !== lastCatalogSigRef.current) {
        lastCatalogSigRef.current = nextSig;
        setCategories(nextCats);
        setSubcategories(nextSubs);
        setServices(nextSvcs);
        setServerCatalogStats(
          statsPayload?.catalogStats || servicesPayload?.stats || buildComputedStats(nextCats, nextSubs, nextSvcs)
        );
      }
      if (statsPayload?.orderStats) {
        const nextStats = statsPayload.orderStats;
        setOrderStats((prev) =>
          prev.orders === nextStats.orders &&
          prev.sales === nextStats.sales &&
          prev.collection === nextStats.collection &&
          prev.due === nextStats.due &&
          prev.todaysSales === nextStats.todaysSales &&
          prev.monthlySales === nextStats.monthlySales &&
          prev.pendingApplications === nextStats.pendingApplications &&
          prev.processingApplications === nextStats.processingApplications &&
          prev.completedApplications === nextStats.completedApplications
            ? prev
            : nextStats
        );
      }
      setError(null);
      setLastSyncedAt(new Date().toISOString());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync services catalog.');
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      if (pendingRef.current) {
        pendingRef.current = false;
        void refresh({ silent: true });
      }
    }
  }, []);

  const scheduleSilentRefresh = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void refresh({ silent: true });
    }, 150);
  }, [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 1. In-tab CustomEvent listeners, BroadcastChannel & cross-tab storage listeners
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const topics = [
      API_SYNC_TOPICS.services,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.serviceRates,
      API_SYNC_TOPICS.appointments,
      API_SYNC_TOPICS.applications,
      API_SYNC_TOPICS.payments,
      API_SYNC_TOPICS.reports,
      'mun:cloud-reconnected',
    ];

    const onSignal = () => {
      scheduleSilentRefresh();
    };

    for (const topic of topics) {
      window.addEventListener(topic, onSignal);
    }

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
        channel.onmessage = () => {
          scheduleSilentRefresh();
        };
      }
    } catch {
      channel = null;
    }

    const onStorage = (e: StorageEvent) => {
      if (e.key === SYNC_STORAGE_KEY) {
        scheduleSilentRefresh();
      }
    };
    window.addEventListener('storage', onStorage);

    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        const now = Date.now();
        if (now - lastVisibilityRefreshAtRef.current < 20_000) return;
        lastVisibilityRefreshAtRef.current = now;
        scheduleSilentRefresh();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return () => {
      for (const topic of topics) {
        window.removeEventListener(topic, onSignal);
      }
      if (channel) {
        try {
          channel.close();
        } catch {
          // Ignore close error
        }
      }
      window.removeEventListener('storage', onStorage);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [scheduleSilentRefresh]);

  // 2. Public & cross-device Server-Sent Events stream (/api/public/catalog-stream)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    let source: EventSource | null = null;
    let closed = false;
    let retryTimer: number | null = null;
    let attempts = 0;

    const connect = () => {
      if (closed) return;
      try {
        source = new EventSource('/api/public/catalog-stream');
        source.addEventListener('open', () => {
          attempts = 0;
        });
        source.addEventListener('catalog_updated', () => {
          scheduleSilentRefresh();
        });
        source.addEventListener('runtime_updated', () => {
          scheduleSilentRefresh();
        });
        source.addEventListener('error', () => {
          if (source) {
            try {
              source.close();
            } catch {
              // Ignore
            }
            source = null;
          }
          if (!closed && attempts < 3) {
            attempts += 1;
            retryTimer = window.setTimeout(connect, Math.min(30_000, 4_000 * attempts));
          }
        });
      } catch {
        // SSE unsupported
      }
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      if (source) {
        try {
          source.close();
        } catch {
          // Ignore
        }
      }
    };
  }, [scheduleSilentRefresh]);

  // 3. Firebase Firestore realtime onSnapshot listeners (when Cloud Firestore SDK is initialized)
  useEffect(() => {
    if (!db || typeof window === 'undefined') return;
    const unsubs: Array<() => void> = [];
    const collectionNames = [
      'serviceCategories',
      'serviceSubcategories',
      'services',
      'cscServiceOverrides',
    ];
    for (const colName of collectionNames) {
      try {
        let initialSnapshot = true;
        const unsub = onSnapshot(
          collection(db, colName),
          () => {
            if (initialSnapshot) {
              initialSnapshot = false;
              return;
            }
            scheduleSilentRefresh();
          },
          () => {
            // Permission denied / unauthenticated public viewer: public SSE + REST remains active
          }
        );
        unsubs.push(unsub);
      } catch {
        // Ignore Firestore listener setup error in restricted runtime
      }
    }
    return () => {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // Ignore
        }
      }
    };
  }, [scheduleSilentRefresh]);

  const serviceByLookupMap = useMemo(() => {
    const map = new Map<string, UnifiedService>();
    for (const svc of services) {
      if (svc.serviceId) map.set(svc.serviceId, svc);
      if (svc.serviceCode) map.set(svc.serviceCode.toUpperCase(), svc);
      if (svc.service_code) map.set(svc.service_code.toUpperCase(), svc);
      if (svc.cscServiceId) map.set(svc.cscServiceId, svc);
      map.set(String(svc.id), svc);
    }
    return map;
  }, [services]);

  const categoryByLookupMap = useMemo(() => {
    const map = new Map<string, UnifiedCategory>();
    for (const cat of categories) {
      map.set(String(cat.id), cat);
      if (cat.code) map.set(cat.code.toUpperCase(), cat);
      if (cat.cscCategoryId) map.set(cat.cscCategoryId.toUpperCase(), cat);
    }
    return map;
  }, [categories]);

  const subcategoryByIdMap = useMemo(() => {
    const map = new Map<number, UnifiedSubcategory>();
    for (const sub of subcategories) {
      map.set(sub.id, sub);
    }
    return map;
  }, [subcategories]);

  const getServiceById = useCallback(
    (idOrCode?: string | number | null): UnifiedService | undefined => {
      if (idOrCode === null || idOrCode === undefined) return undefined;
      const raw = String(idOrCode).trim();
      if (!raw) return undefined;
      return serviceByLookupMap.get(raw) ?? serviceByLookupMap.get(raw.toUpperCase());
    },
    [serviceByLookupMap]
  );

  const getServicePrice = useCallback(
    (idOrCode?: string | number | null): number => {
      const svc = getServiceById(idOrCode);
      if (!svc) return 0;
      return Number(svc.price ?? svc.totalCustomerCharge ?? svc.customerCharge ?? 0);
    },
    [getServiceById]
  );

  const getCategoryById = useCallback(
    (idOrCode?: string | number | null): UnifiedCategory | undefined => {
      if (idOrCode === null || idOrCode === undefined) return undefined;
      const raw = String(idOrCode).trim();
      if (!raw) return undefined;
      return categoryByLookupMap.get(raw) ?? categoryByLookupMap.get(raw.toUpperCase());
    },
    [categoryByLookupMap]
  );

  const getSubcategoryById = useCallback(
    (id?: number | null): UnifiedSubcategory | undefined => {
      if (id === null || id === undefined) return undefined;
      return subcategoryByIdMap.get(id);
    },
    [subcategoryByIdMap]
  );

  const stats = useMemo<UnifiedCatalogStats>(() => {
    if (categories.length > 0 || services.length > 0) {
      return buildComputedStats(categories, subcategories, services);
    }
    return serverCatalogStats ?? EMPTY_CATALOG_STATS;
  }, [categories, subcategories, services, serverCatalogStats]);

  const value = useMemo<ServicesStoreContextValue>(
    () => ({
      categories,
      subcategories,
      services,
      stats,
      orderStats,
      loading,
      error,
      lastSyncedAt,
      refresh,
      getServiceById,
      getServicePrice,
      getCategoryById,
      getSubcategoryById,
    }),
    [
      categories,
      subcategories,
      services,
      stats,
      orderStats,
      loading,
      error,
      lastSyncedAt,
      refresh,
      getServiceById,
      getServicePrice,
      getCategoryById,
      getSubcategoryById,
    ]
  );

  return <ServicesStoreContext.Provider value={value}>{children}</ServicesStoreContext.Provider>;
};

export function useServicesStore(): ServicesStoreContextValue {
  const ctx = useContext(ServicesStoreContext);
  if (!ctx) {
    throw new Error('useServicesStore must be used inside <ServicesStoreProvider>.');
  }
  return ctx;
}
