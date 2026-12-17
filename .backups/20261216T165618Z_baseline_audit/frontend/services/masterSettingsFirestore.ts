import type {
  ApiIntegrationItem,
  BranchItem,
  CounterItem,
  ServiceRateItem,
  SettingsProposalItem,
  UploadedDocumentItem,
} from '../modules/types';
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

export type CloudUploadedDocumentItem = UploadedDocumentItem & {
  storagePath?: string;
  downloadUrl?: string;
};

function sanitizeId(val: unknown, prefix: string): string {
  const cleaned = String(val ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  return cleaned.length >= 2 ? cleaned : `${prefix}_${Date.now()}`;
}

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

const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|secret|token|password|private[_-]?key|auth[_-]?token|webhook[_-]?secret|bot[_-]?token|client[_-]?secret)/i;

/**
 * Strips any secret/credential fields from third-party integrations config so secrets are NEVER stored or synced client-side.
 */
export function sanitizeNonSecretIntegrationsConfig(
  raw: Record<string, unknown>
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw || {})) {
    if (SENSITIVE_KEY_PATTERN.test(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      safe[key] = sanitizeNonSecretIntegrationsConfig(value as Record<string, unknown>);
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

export async function saveServiceRateToFirestore(
  rate: ServiceRateItem
): Promise<ServiceRateItem> {
  assertAuthenticatedApiSession('save service rate');
  const normalized = stripUndefinedDeep(rate);
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.serviceRates, API_SYNC_TOPICS.masterSettings], {
    serviceCode: normalized.serviceCode || rate.id,
  });
  return normalized;
}

export function subscribeServiceRatesFromFirestore(
  onData: (rates: ServiceRateItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('serviceRates', options);
  if (!scope.allowed) {
    reportModuleSyncState('serviceRates', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('serviceRates', { phase: 'loading' });
  return subscribeApiResource<ServiceRateItem[]>(
    API_SYNC_TOPICS.serviceRates,
    async () => {
      const res = await securityRequest<ServiceRateItem[]>('/api/service-rates');
      return Array.isArray(res.data) ? res.data : [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('serviceRates', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync service rates';
      recordCloudSyncError(msg);
      reportModuleSyncError('serviceRates', error);
      if (onError) onError(error);
    }
  );
}

export async function saveBranchToFirestore(branch: BranchItem): Promise<BranchItem> {
  assertAuthenticatedApiSession('save branch');
  const normalized = stripUndefinedDeep(branch);
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.branches, API_SYNC_TOPICS.masterSettings], {
    branchCode: normalized.branchCode || branch.id,
  });
  return normalized;
}

export function subscribeBranchesFromFirestore(
  onData: (branches: BranchItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('branches', options);
  if (!scope.allowed) {
    reportModuleSyncState('branches', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('branches', { phase: 'loading' });
  return subscribeApiResource<BranchItem[]>(
    API_SYNC_TOPICS.branches,
    async () => {
      const res = await securityRequest<BranchItem[]>('/api/branches');
      return Array.isArray(res.data) ? res.data : [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('branches', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync branches';
      recordCloudSyncError(msg);
      reportModuleSyncError('branches', error);
      if (onError) onError(error);
    }
  );
}

export async function saveCounterToFirestore(counter: CounterItem): Promise<CounterItem> {
  assertAuthenticatedApiSession('save counter');
  const normalized = stripUndefinedDeep(counter);
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.counters, API_SYNC_TOPICS.masterSettings], {
    counterCode: normalized.counterCode || counter.id,
  });
  return normalized;
}

export function subscribeCountersFromFirestore(
  onData: (counters: CounterItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('counters', options);
  if (!scope.allowed) {
    reportModuleSyncState('counters', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('counters', { phase: 'loading' });
  return subscribeApiResource<CounterItem[]>(
    API_SYNC_TOPICS.counters,
    async () => {
      const res = await securityRequest<CounterItem[]>('/api/counters');
      return Array.isArray(res.data) ? res.data : [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('counters', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync counters';
      recordCloudSyncError(msg);
      reportModuleSyncError('counters', error);
      if (onError) onError(error);
    }
  );
}

export async function saveSettingsProposalToFirestore(
  proposal: SettingsProposalItem
): Promise<SettingsProposalItem> {
  assertAuthenticatedApiSession('save settings proposal');
  const normalized = stripUndefinedDeep(proposal);
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.settingsProposals, API_SYNC_TOPICS.masterSettings], {
    proposalId: normalized.proposalId || proposal.id,
  });
  return normalized;
}

export function subscribeSettingsProposalsFromFirestore(
  onData: (proposals: SettingsProposalItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('settingsProposals', options);
  if (!scope.allowed) {
    reportModuleSyncState('settingsProposals', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('settingsProposals', { phase: 'loading' });
  return subscribeApiResource<SettingsProposalItem[]>(
    API_SYNC_TOPICS.settingsProposals,
    async () => {
      const res = await securityRequest<SettingsProposalItem[]>('/api/settings-proposals');
      return Array.isArray(res.data) ? res.data : [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('settingsProposals', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync settings proposals';
      recordCloudSyncError(msg);
      reportModuleSyncError('settingsProposals', error);
      if (onError) onError(error);
    }
  );
}

export async function saveUploadedDocumentMetaToFirestore(
  docItem: CloudUploadedDocumentItem
): Promise<CloudUploadedDocumentItem> {
  assertAuthenticatedApiSession('save uploaded document metadata');
  const normalized = stripUndefinedDeep(docItem);
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.uploadedDocuments, API_SYNC_TOPICS.masterSettings], {
    fileUuid: normalized.fileUuid || docItem.id,
  });
  return normalized;
}

export async function deleteUploadedDocumentMetaFromFirestore(fileUuid: string): Promise<void> {
  assertAuthenticatedApiSession('delete uploaded document metadata');
  const docId = sanitizeId(fileUuid, 'DOC');
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.uploadedDocuments, API_SYNC_TOPICS.masterSettings], {
    fileUuid: docId,
    deleted: true,
  });
}

export function subscribeUploadedDocumentsFromFirestore(
  onData: (docs: CloudUploadedDocumentItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('uploadedDocuments', options);
  if (!scope.allowed) {
    reportModuleSyncState('uploadedDocuments', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('uploadedDocuments', { phase: 'loading' });
  return subscribeApiResource<CloudUploadedDocumentItem[]>(
    API_SYNC_TOPICS.uploadedDocuments,
    async () => {
      const res = await securityRequest<CloudUploadedDocumentItem[]>('/api/documents');
      return (Array.isArray(res.data) ? res.data : []).filter((d) => d.status !== 'deleted');
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('uploadedDocuments', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync uploaded documents';
      recordCloudSyncError(msg);
      reportModuleSyncError('uploadedDocuments', error);
      if (onError) onError(error);
    }
  );
}

export async function saveIntegrationsMetadataToFirestore(
  integrationsConfig: Record<string, unknown>
): Promise<void> {
  assertAuthenticatedApiSession('save integrations metadata');
  void sanitizeNonSecretIntegrationsConfig(stripUndefinedDeep(integrationsConfig));
  recordCloudSyncSuccess();
  emitApiSyncTopic([API_SYNC_TOPICS.integrations, API_SYNC_TOPICS.masterSettings]);
}

export function subscribeIntegrationsMetadataFromFirestore(
  onData: (config: Record<string, Partial<ApiIntegrationItem>> | null) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('settings_integrations', options);
  if (!scope.allowed) {
    return () => {};
  }
  return subscribeApiResource<Record<string, Partial<ApiIntegrationItem>> | null>(
    API_SYNC_TOPICS.integrations,
    async () => {
      const res = await securityRequest<ApiIntegrationItem[]>('/api/integrations');
      const items = Array.isArray(res.data) ? res.data : [];
      if (items.length === 0) return null;
      const out: Record<string, Partial<ApiIntegrationItem>> = {};
      for (const item of items) {
        if (item?.channel) out[item.channel] = item;
      }
      return out;
    },
    (config) => {
      recordCloudSyncSuccess();
      onData(config);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync integrations metadata';
      recordCloudSyncError(msg);
      if (onError) onError(error);
    }
  );
}
