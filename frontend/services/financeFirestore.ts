import {
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import { financeApi, FinanceOverviewPayload } from './financeApi';
import {
  FirestoreListenerResource,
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

export const FINANCE_COLLECTIONS = {
  accounts: 'financeAccounts',
  vouchers: 'financeVouchers',
  periods: 'financePeriods',
  pnbCsp: 'pnbCspLedger',
  suppliers: 'financeSuppliers',
  supplierBills: 'financeSupplierBills',
  bankStatements: 'financeBankStatements',
  assetsLoans: 'financeAssetsLoans',
  vaultDocs: 'financeVaultDocs',
  tasks: 'financeTasks',
  fraudAlerts: 'financeFraudAlerts',
} as const;

export type FinanceCollectionKey = keyof typeof FINANCE_COLLECTIONS;

function sanitizeDocId(val: unknown, prefix: string): string {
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

function extractFinanceCollectionFromOverview(
  collectionKey: FinanceCollectionKey,
  overview: FinanceOverviewPayload | null | undefined
): Record<string, unknown>[] {
  if (!overview) return [];
  switch (collectionKey) {
    case 'accounts':
      return overview.chartOfAccounts || [];
    case 'vouchers':
      return overview.vouchers || [];
    case 'periods':
      return overview.fiscalPeriods || [];
    case 'pnbCsp':
      return overview.pnbCspLedger || [];
    case 'suppliers':
      return overview.suppliers || [];
    case 'supplierBills':
      return overview.supplierBills || [];
    case 'bankStatements':
      return overview.bankStatements || [];
    case 'assetsLoans':
      return [...(overview.fixedAssets || []), ...(overview.loans || [])];
    case 'vaultDocs':
      return overview.documentVault || [];
    case 'tasks':
      return overview.tasks || [];
    case 'fraudAlerts':
      return overview.fraudAlerts || [];
    default:
      return [];
  }
}

export async function saveFinanceRecordToFirestore<T extends Record<string, unknown>>(
  collectionKey: FinanceCollectionKey,
  docIdRaw: string,
  data: T,
  statusFallback = 'Active'
): Promise<T & { docId: string; recordId: string; businessId: string }> {
  assertAuthenticatedApiSession(`save finance ${collectionKey}`);
  const docId = sanitizeDocId(docIdRaw, 'FIN');
  const nowIso = new Date().toISOString();
  const status = String(data.status || statusFallback).slice(0, 64) || 'Active';
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.finance, { collectionKey, docId });
  return {
    ...stripUndefinedDeep(data),
    docId,
    recordId: String(data.recordId || docId),
    businessId: String(data.businessId || 'MUN_COMPUTER_MAIN'),
    status,
    createdAt: (data.createdAt as string) || nowIso,
    updatedAt: (data.updatedAt as string) || nowIso,
  } as T & { docId: string; recordId: string; businessId: string };
}

export async function deleteFinanceRecordFromFirestore(
  collectionKey: FinanceCollectionKey,
  docIdRaw: string
): Promise<void> {
  assertAuthenticatedApiSession(`delete finance ${collectionKey}`);
  const docId = sanitizeDocId(docIdRaw, 'FIN');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.finance, { collectionKey, docId, deleted: true });
}

export function subscribeFinanceCollectionFromFirestore<T extends Record<string, unknown>>(
  collectionKey: FinanceCollectionKey,
  onData: (items: T[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const colName = FINANCE_COLLECTIONS[collectionKey];
  const scope = resolveFirestoreListenerScope(colName as FirestoreListenerResource, options);
  if (!scope.allowed) {
    reportModuleSyncState(`finance:${collectionKey}`, { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState(`finance:${collectionKey}`, { phase: 'loading' });

  return subscribeApiResource<T[]>(
    API_SYNC_TOPICS.finance,
    async () => {
      const res = await financeApi.getOverview();
      const rows = extractFinanceCollectionFromOverview(collectionKey, res.data);
      return rows.map((row) => ({
        ...row,
        docId: String(row.docId || row.recordId || row.voucherNo || row.code || row.id || ''),
      })) as unknown as T[];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState(`finance:${collectionKey}`, {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : `Failed to sync ${colName}`;
      recordCloudSyncError(msg);
      reportModuleSyncError(`finance:${collectionKey}`, error);
      if (onError) onError(error);
    }
  );
}
