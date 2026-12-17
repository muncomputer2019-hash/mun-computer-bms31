import { useCallback, useEffect, useState } from 'react';
import {
  BLOCK_MUNICIPALITY_NAME_MAX_LENGTH,
  BlockAreaType,
  BlockMunicipalityAuditEntry,
  BlockMunicipalityRecord,
  BlockMunicipalityStatus,
  BlockMunicipalityWithUsage,
  WardRecord,
  cloneDefaultBlockMunicipalitySeed,
  formatWardLabel,
  getBlockMunicipalityDropdownOptions,
  parseWardNumberValue,
  resolveBlockMunicipalityDisplay,
  resolveBlockMunicipalityRecord,
  validateBlockMunicipalityInput,
} from '../../shared/blockMunicipalityMaster';
import { SecurityApiError, clearSecurityReadCache, securityRequest } from './securityApi';
import { hasActiveApiSession } from './realtimeApiSync';

export {
  BLOCK_MUNICIPALITY_NAME_MAX_LENGTH,
  formatWardLabel,
  getBlockMunicipalityDropdownOptions,
  parseWardNumberValue,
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
  WardRecord,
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

export type WardStatus = 'Active' | 'Inactive';

export interface WardDropdownOption {
  wardId: string;
  municipalityId: string;
  wardNo: string;
  wardName: string;
  label: string;
  storedValue: string;
  status: WardStatus;
  isInactive: boolean;
  isLegacyUnmatched: boolean;
}

export const WARD_MASTER_CHANGED_EVENT = 'mun:ward-master-changed';

let cachedWardRecords: WardRecord[] = [];
let hasLoadedWardsFromServer = false;
let inFlightWardFetch: Promise<WardRecord[]> | null = null;
const wardSubscribers = new Set<(items: WardRecord[]) => void>();

function notifyWardSubscribers(items: WardRecord[]): void {
  cachedWardRecords = items;
  for (const cb of wardSubscribers) {
    try {
      cb(items);
    } catch {
      // Ignore subscriber render error
    }
  }
}

export function broadcastWardMasterChanged(items?: WardRecord[]): void {
  clearSecurityReadCache('/api/master-settings/wards');
  if (items) {
    hasLoadedWardsFromServer = true;
    notifyWardSubscribers(items);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(WARD_MASTER_CHANGED_EVENT));
  }
}

export async function fetchWardsFresh(params?: {
  municipalityId?: string;
  status?: WardStatus | '';
}): Promise<WardRecord[]> {
  const qs = new URLSearchParams();
  if (params?.municipalityId) qs.set('municipalityId', params.municipalityId);
  if (params?.status) qs.set('status', params.status);
  const queryStr = qs.toString();
  const res = await securityRequest<WardRecord[]>(
    `/api/master-settings/wards${queryStr ? `?${queryStr}` : ''}`,
    { cacheTtlMs: 0, dedupe: false }
  );
  const items = Array.isArray(res.data) ? res.data : [];
  if (!params?.municipalityId && !params?.status) {
    hasLoadedWardsFromServer = true;
    notifyWardSubscribers(items);
  }
  return items;
}

async function ensureWardsLoaded(force = false): Promise<WardRecord[]> {
  if (!hasActiveApiSession()) {
    return cachedWardRecords;
  }
  if (!force && hasLoadedWardsFromServer) {
    return cachedWardRecords;
  }
  if (!force && inFlightWardFetch) {
    return inFlightWardFetch;
  }
  inFlightWardFetch = fetchWardsFresh().finally(() => {
    inFlightWardFetch = null;
  });
  return inFlightWardFetch;
}

export function formatWardOptionLabel(ward: Pick<WardRecord, 'wardNo' | 'wardName' | 'status'>): string {
  const num = parseWardNumberValue(ward.wardNo);
  const numPrefix = num !== null ? `Ward ${num}` : String(ward.wardNo ?? '').trim();
  const cleanName = String(ward.wardName ?? '').trim();
  const baseLabel =
    cleanName && cleanName.toLowerCase() !== numPrefix.toLowerCase()
      ? `${numPrefix} — ${cleanName}`
      : numPrefix || cleanName;
  return ward.status === 'Inactive' ? `${baseLabel} (inactive)` : baseLabel;
}

export function getWardDropdownOptions(
  wards: ReadonlyArray<WardRecord>,
  municipalityId: string,
  currentSelection?: {
    wardId?: string | null;
    wardNo?: string | null;
  } | null
): WardDropdownOption[] {
  const cleanMId = String(municipalityId ?? '').trim();
  if (!cleanMId) {
    return [];
  }

  const scoped = wards
    .filter((w) => w.municipalityId === cleanMId)
    .slice()
    .sort((a, b) => {
      const na = parseWardNumberValue(a.wardNo) ?? Number.MAX_SAFE_INTEGER;
      const nb = parseWardNumberValue(b.wardNo) ?? Number.MAX_SAFE_INTEGER;
      if (na !== nb) return na - nb;
      return String(a.wardName ?? '').localeCompare(String(b.wardName ?? ''));
    });

  const activeOptions: WardDropdownOption[] = scoped
    .filter((w) => w.status === 'Active')
    .map((w) => ({
      wardId: w.wardId,
      municipalityId: w.municipalityId,
      wardNo: String(w.wardNo),
      wardName: w.wardName,
      label: formatWardOptionLabel(w),
      storedValue: formatWardLabel(w.wardNo, w.wardName),
      status: w.status,
      isInactive: false,
      isLegacyUnmatched: false,
    }));

  const currentWardId = String(currentSelection?.wardId ?? '').trim();
  const currentWardNo = String(currentSelection?.wardNo ?? '').trim();
  if (!currentWardId && !currentWardNo) {
    return activeOptions;
  }

  const currentNum = parseWardNumberValue(currentWardNo);
  const alreadyPresent = activeOptions.some(
    (opt) =>
      (currentWardId && opt.wardId === currentWardId) ||
      (!currentWardId &&
        currentWardNo &&
        (opt.storedValue.toLowerCase() === currentWardNo.toLowerCase() ||
          opt.wardNo === currentWardNo ||
          (currentNum !== null && parseWardNumberValue(opt.wardNo) === currentNum)))
  );
  if (alreadyPresent) {
    return activeOptions;
  }

  const matchedInactive = scoped.find(
    (w) =>
      (currentWardId && w.wardId === currentWardId) ||
      (currentWardNo &&
        (formatWardLabel(w.wardNo, w.wardName).toLowerCase() === currentWardNo.toLowerCase() ||
          String(w.wardNo).trim() === currentWardNo ||
          (currentNum !== null && parseWardNumberValue(w.wardNo) === currentNum)))
  );
  if (matchedInactive) {
    activeOptions.push({
      wardId: matchedInactive.wardId,
      municipalityId: matchedInactive.municipalityId,
      wardNo: String(matchedInactive.wardNo),
      wardName: matchedInactive.wardName,
      label: formatWardOptionLabel(matchedInactive),
      storedValue: formatWardLabel(matchedInactive.wardNo, matchedInactive.wardName),
      status: matchedInactive.status,
      isInactive: matchedInactive.status !== 'Active',
      isLegacyUnmatched: false,
    });
    return activeOptions;
  }

  if (currentWardNo) {
    activeOptions.push({
      wardId: currentWardId || `__legacy__:${currentWardNo}`,
      municipalityId: cleanMId,
      wardNo: currentWardNo,
      wardName: currentWardNo,
      label: `${currentWardNo} (legacy)`,
      storedValue: currentWardNo,
      status: 'Inactive',
      isInactive: true,
      isLegacyUnmatched: true,
    });
  }

  return activeOptions;
}

export const wardMasterApi = {
  list: async (params?: { municipalityId?: string; status?: WardStatus | '' }) =>
    fetchWardsFresh(params),

  getAuditLogs: () =>
    securityRequest<BlockMunicipalityAuditEntry[]>('/api/master-settings/wards/audit-logs', {
      cacheTtlMs: 0,
      dedupe: false,
    }),

  create: async (payload: {
    municipalityId: string;
    wardNo: number | string;
    wardName: string;
    status: WardStatus;
  }) => {
    const res = await securityRequest<WardRecord>('/api/master-settings/wards', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    await fetchWardsFresh().catch(() => undefined);
    broadcastWardMasterChanged();
    return res;
  },

  update: async (
    wardId: string,
    payload: {
      municipalityId: string;
      wardNo: number | string;
      wardName: string;
      status: WardStatus;
    }
  ) => {
    const res = await securityRequest<WardRecord>(
      `/api/master-settings/wards/${encodeURIComponent(wardId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
    await fetchWardsFresh().catch(() => undefined);
    broadcastWardMasterChanged();
    return res;
  },

  toggleStatus: async (wardId: string, status: WardStatus) => {
    const res = await securityRequest<WardRecord>(
      `/api/master-settings/wards/${encodeURIComponent(wardId)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }
    );
    await fetchWardsFresh().catch(() => undefined);
    broadcastWardMasterChanged();
    return res;
  },
};

export function useWardMaster(municipalityId?: string): {
  wards: WardRecord[];
  loading: boolean;
  error: string | null;
  refresh: (force?: boolean) => Promise<void>;
} {
  const [allWards, setAllWards] = useState<WardRecord[]>(() => cachedWardRecords);
  const [loading, setLoading] = useState<boolean>(() => !hasLoadedWardsFromServer);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (force = true) => {
    if (!hasActiveApiSession()) return;
    setLoading(true);
    setError(null);
    try {
      const items = await ensureWardsLoaded(force);
      setAllWards(items);
    } catch (err) {
      setError(extractBlockMasterApiError(err, 'Unable to load Ward Master.').message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const sub = (items: WardRecord[]) => {
      setAllWards(items);
    };
    wardSubscribers.add(sub);

    void refresh(!hasLoadedWardsFromServer);

    const onChanged = () => {
      void ensureWardsLoaded(true)
        .then((items) => setAllWards(items))
        .catch(() => undefined);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(WARD_MASTER_CHANGED_EVENT, onChanged);
    }
    return () => {
      wardSubscribers.delete(sub);
      if (typeof window !== 'undefined') {
        window.removeEventListener(WARD_MASTER_CHANGED_EVENT, onChanged);
      }
    };
  }, [refresh]);

  const cleanMId = String(municipalityId ?? '').trim();
  const wards = cleanMId
    ? allWards.filter((w) => w.municipalityId === cleanMId)
    : allWards;

  return { wards, loading, error, refresh };
}

