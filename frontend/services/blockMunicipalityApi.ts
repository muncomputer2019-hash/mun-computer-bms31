import { useCallback, useEffect, useState } from 'react';
import {
  BLOCK_MUNICIPALITY_NAME_MAX_LENGTH,
  BlockAreaType,
  BlockMunicipalityAuditEntry,
  BlockMunicipalityRecord,
  BlockMunicipalityStatus,
  BlockMunicipalityWithUsage,
  cloneDefaultBlockMunicipalitySeed,
  getBlockMunicipalityDropdownOptions,
  resolveBlockMunicipalityDisplay,
  resolveBlockMunicipalityRecord,
  validateBlockMunicipalityInput,
} from '../../shared/blockMunicipalityMaster';
import { SecurityApiError, clearSecurityReadCache, securityRequest } from './securityApi';
import { hasActiveApiSession } from './realtimeApiSync';

export {
  BLOCK_MUNICIPALITY_NAME_MAX_LENGTH,
  getBlockMunicipalityDropdownOptions,
  resolveBlockMunicipalityDisplay,
  resolveBlockMunicipalityRecord,
  validateBlockMunicipalityInput,
};
export type {
  BlockAreaType,
  BlockMunicipalityAuditEntry,
  BlockMunicipalityRecord,
  BlockMunicipalityStatus,
  BlockMunicipalityWithUsage,
};

export interface BlockMunicipalityListResponse {
  items: BlockMunicipalityWithUsage[];
  seeded: boolean;
  nextSeq?: number;
  isAdmin?: boolean;
}

export const BLOCK_MASTER_CHANGED_EVENT = 'mun:block-master-changed';

let cachedMasterRecords: BlockMunicipalityWithUsage[] = cloneDefaultBlockMunicipalitySeed().map(
  (rec) => ({
    ...rec,
    customerCount: 0,
    caseCount: 0,
    totalUsageCount: 0,
  })
);
let hasLoadedFromServer = false;
let inFlightFetch: Promise<BlockMunicipalityWithUsage[]> | null = null;
const subscribers = new Set<(items: BlockMunicipalityWithUsage[]) => void>();

function notifySubscribers(items: BlockMunicipalityWithUsage[]): void {
  cachedMasterRecords = items;
  for (const cb of subscribers) {
    try {
      cb(items);
    } catch {
      // Ignore subscriber render error
    }
  }
}

export function broadcastBlockMasterChanged(items?: BlockMunicipalityWithUsage[]): void {
  clearSecurityReadCache('/api/master-settings/block-municipalities');
  if (items) {
    hasLoadedFromServer = true;
    notifySubscribers(items);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(BLOCK_MASTER_CHANGED_EVENT));
  }
}

export function getCachedBlockMunicipalities(): BlockMunicipalityWithUsage[] {
  return cachedMasterRecords;
}

export async function fetchBlockMunicipalitiesFresh(params?: {
  areaType?: BlockAreaType | '';
  status?: BlockMunicipalityStatus | '';
  q?: string;
}): Promise<BlockMunicipalityListResponse> {
  const qs = new URLSearchParams();
  if (params?.areaType) qs.set('areaType', params.areaType);
  if (params?.status) qs.set('status', params.status);
  if (params?.q) qs.set('q', params.q);
  const queryStr = qs.toString();
  const res = await securityRequest<BlockMunicipalityListResponse>(
    `/api/master-settings/block-municipalities${queryStr ? `?${queryStr}` : ''}`,
    { cacheTtlMs: 0, dedupe: false }
  );
  const items = Array.isArray(res.data?.items) ? res.data.items : [];
  if (!params?.areaType && !params?.status && !params?.q) {
    hasLoadedFromServer = true;
    notifySubscribers(items);
  }
  return {
    items,
    seeded: Boolean(res.data?.seeded),
    nextSeq: res.data?.nextSeq,
    isAdmin: res.data?.isAdmin,
  };
}

async function ensureMasterLoaded(force = false): Promise<BlockMunicipalityWithUsage[]> {
  if (!hasActiveApiSession()) {
    return cachedMasterRecords;
  }
  if (!force && hasLoadedFromServer) {
    return cachedMasterRecords;
  }
  if (!force && inFlightFetch) {
    return inFlightFetch;
  }
  inFlightFetch = fetchBlockMunicipalitiesFresh()
    .then((res) => res.items)
    .finally(() => {
      inFlightFetch = null;
    });
  return inFlightFetch;
}

export function extractBlockMasterApiError(
  err: unknown,
  fallback = 'Failed to save Block / Municipality.'
): {
  message: string;
  code?: string;
  status?: number;
  fieldErrors?: Record<string, string[]>;
  inUseData?: {
    id: string;
    name: string;
    customerCount: number;
    caseCount: number;
    totalUsageCount: number;
    canDeactivate?: boolean;
  };
} {
  if (err instanceof SecurityApiError) {
    const rawData =
      err.data && typeof err.data === 'object' && !Array.isArray(err.data)
        ? (err.data as Record<string, unknown>)
        : undefined;
    const isBlockInUse =
      err.status === 409 &&
      Boolean(rawData?.canDeactivate || typeof rawData?.totalUsageCount === 'number');
    return {
      message: err.message || fallback,
      code: err.code,
      status: err.status,
      fieldErrors: err.errors,
      inUseData: isBlockInUse
        ? {
            id: String(rawData?.id ?? ''),
            name: String(rawData?.name ?? ''),
            customerCount: Number(rawData?.customerCount ?? 0),
            caseCount: Number(rawData?.caseCount ?? 0),
            totalUsageCount: Number(rawData?.totalUsageCount ?? 0),
            canDeactivate: Boolean(rawData?.canDeactivate ?? true),
          }
        : undefined,
    };
  }
  if (err instanceof Error) {
    return { message: err.message || fallback };
  }
  return { message: fallback };
}

export const blockMunicipalityApi = {
  list: (params?: { areaType?: BlockAreaType | ''; status?: BlockMunicipalityStatus | ''; q?: string }) =>
    fetchBlockMunicipalitiesFresh(params),

  getAuditLogs: () =>
    securityRequest<BlockMunicipalityAuditEntry[]>(
      '/api/master-settings/block-municipalities/audit-logs',
      { cacheTtlMs: 0, dedupe: false }
    ),

  create: async (payload: { name: string; areaType: BlockAreaType }) => {
    const res = await securityRequest<BlockMunicipalityWithUsage>(
      '/api/master-settings/block-municipalities',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    await fetchBlockMunicipalitiesFresh().catch(() => undefined);
    broadcastBlockMasterChanged();
    return res;
  },

  update: async (id: string, payload: { name: string; areaType: BlockAreaType }) => {
    const res = await securityRequest<BlockMunicipalityWithUsage>(
      `/api/master-settings/block-municipalities/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
    await fetchBlockMunicipalitiesFresh().catch(() => undefined);
    broadcastBlockMasterChanged();
    return res;
  },

  toggleStatus: async (id: string, status: BlockMunicipalityStatus) => {
    const res = await securityRequest<BlockMunicipalityWithUsage>(
      `/api/master-settings/block-municipalities/${encodeURIComponent(id)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }
    );
    await fetchBlockMunicipalitiesFresh().catch(() => undefined);
    broadcastBlockMasterChanged();
    return res;
  },

  remove: async (id: string) => {
    const res = await securityRequest<{ id: string; name: string; deleted: boolean }>(
      `/api/master-settings/block-municipalities/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({}),
      }
    );
    await fetchBlockMunicipalitiesFresh().catch(() => undefined);
    broadcastBlockMasterChanged();
    return res;
  },
};

export function useBlockMunicipalityMaster(): {
  records: BlockMunicipalityWithUsage[];
  loading: boolean;
  error: string | null;
  refresh: (force?: boolean) => Promise<void>;
} {
  const [records, setRecords] = useState<BlockMunicipalityWithUsage[]>(() => cachedMasterRecords);
  const [loading, setLoading] = useState<boolean>(() => !hasLoadedFromServer);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (force = true) => {
    if (!hasActiveApiSession()) return;
    setLoading(true);
    setError(null);
    try {
      const items = await ensureMasterLoaded(force);
      setRecords(items);
    } catch (err) {
      setError(extractBlockMasterApiError(err, 'Unable to load Block / Municipality Master.').message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const sub = (items: BlockMunicipalityWithUsage[]) => {
      setRecords(items);
    };
    subscribers.add(sub);

    void refresh(!hasLoadedFromServer);

    const onChanged = () => {
      void ensureMasterLoaded(true)
        .then((items) => setRecords(items))
        .catch(() => undefined);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(BLOCK_MASTER_CHANGED_EVENT, onChanged);
    }
    return () => {
      subscribers.delete(sub);
      if (typeof window !== 'undefined') {
        window.removeEventListener(BLOCK_MASTER_CHANGED_EVENT, onChanged);
      }
    };
  }, [refresh]);

  return { records, loading, error, refresh };
}
