import type {
  AnnapurnaCaseRecord,
  AnnapurnaCaseStatus,
} from '../../shared/annapurnaTypes';
import {
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import {
  ListenerAccessOptions,
  resolveFirestoreListenerScope,
} from './firestoreAccess';
import {
  API_SYNC_TOPICS,
  assertAuthenticatedApiSession,
  emitApiSyncTopic,
  hasActiveApiSession,
  subscribeApiResource,
} from './realtimeApiSync';
import { securityRequest } from './securityApi';

export const ANNAPURNA_COLLECTION = 'annapurnaCases';

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

export async function saveAnnapurnaCaseToFirestore(
  record: AnnapurnaCaseRecord
): Promise<AnnapurnaCaseRecord> {
  assertAuthenticatedApiSession('save Annapurna case');
  const safeId = String(record.caseId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safeId) {
    throw new Error('[invalid-argument] Annapurna caseId is required.');
  }
  const nowIso = new Date().toISOString();
  const normalized: AnnapurnaCaseRecord = {
    ...stripUndefinedDeep(record),
    caseId: safeId,
    createdAt: record.createdAt || nowIso,
    updatedAt: record.updatedAt || nowIso,
  };
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.annapurna, { caseId: safeId });
  return normalized;
}

export function subscribeAnnapurnaCasesFromFirestore(
  onData: (cases: AnnapurnaCaseRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('annapurnaCases', options);
  if (!scope.allowed) {
    reportModuleSyncState('annapurnaCases', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('annapurnaCases', { phase: 'loading' });
  return subscribeApiResource<AnnapurnaCaseRecord[]>(
    API_SYNC_TOPICS.annapurna,
    async () => {
      const res = await annapurnaApi.listCases();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('annapurnaCases', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync Annapurna cases';
      recordCloudSyncError(msg);
      reportModuleSyncError('annapurnaCases', error);
      if (onError) onError(error);
    }
  );
}

export const annapurnaApi = {
  getSummary: () =>
    securityRequest<{
      totalCases: number;
      pendingVerificationCount?: number;
      approvedCount: number;
      disbursedCount: number;
      rejectedCount?: number;
      totalBeneficiaries?: number;
      totalDisbursedAmount: number;
      byStatus?: Record<AnnapurnaCaseStatus, number>;
    }>('/api/annapurna/summary'),

  listCases: (params?: { status?: string; rationCardCategory?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.rationCardCategory) qs.set('rationCardCategory', params.rationCardCategory);
    if (params?.q) qs.set('q', params.q);
    const qStr = qs.toString();
    return securityRequest<AnnapurnaCaseRecord[]>(
      `/api/annapurna/cases${qStr ? `?${qStr}` : ''}`
    );
  },

  createCase: (payload: Record<string, unknown>) =>
    securityRequest<AnnapurnaCaseRecord>('/api/annapurna/cases', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  transitionStatus: (
    caseId: string,
    payload: { nextStatus: AnnapurnaCaseStatus; remarks?: string }
  ) =>
    securityRequest<AnnapurnaCaseRecord>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/status`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  disburseTranche: (
    caseId: string,
    payload: {
      amount: number;
      entitlementKg?: number;
      installmentMonth: string;
      paymentMode: 'DBT' | 'Bank Transfer' | 'Cash' | 'Food Grain Voucher';
      referenceNo?: string;
      remarks?: string;
    }
  ) =>
    securityRequest<AnnapurnaCaseRecord>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/disburse`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  updateCase: (caseId: string, payload: Record<string, unknown>) =>
    securityRequest<AnnapurnaCaseRecord>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),
};
