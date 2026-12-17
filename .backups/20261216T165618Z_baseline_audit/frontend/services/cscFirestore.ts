import {
  CscCategory,
  CscDocumentRecord,
  CscOrderRecord,
  CscRateHistoryEntry,
  CscService,
  GrievanceRecord,
  PvcOrder,
  PvcRateHistoryEntry,
  PvcRateSlab,
  WholesaleShop,
} from '../../shared/cscTypes';
import { cscApi } from './cscApi';
import { timestampToIso } from './firebase';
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

export async function saveCscCategoryToFirestore(cat: CscCategory): Promise<CscCategory> {
  assertAuthenticatedApiSession('save CSC category');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return cat;
}

export async function saveCscServiceOverrideToFirestore(
  svc: CscService,
  _rateHistoryEntry?: CscRateHistoryEntry
): Promise<CscService> {
  assertAuthenticatedApiSession('save CSC service');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return svc;
}

export async function deleteCscServiceOverrideFromFirestore(_serviceId: string): Promise<void> {
  assertAuthenticatedApiSession('delete CSC service');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
}

export async function cleanupDuplicateCscServicesInFirestore(): Promise<{
  removedCount: number;
  removedIds: string[];
}> {
  if (!hasActiveApiSession()) {
    return { removedCount: 0, removedIds: [] };
  }
  const res = await cscApi.cleanupDuplicateCscServices();
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return {
    removedCount: Number(res.data?.removedCount ?? 0),
    removedIds: [],
  };
}

export async function savePvcSlabToFirestore(slab: PvcRateSlab): Promise<PvcRateSlab> {
  assertAuthenticatedApiSession('save PVC rate slab');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return slab;
}

export async function deletePvcSlabFromFirestore(_slabId: string): Promise<void> {
  assertAuthenticatedApiSession('delete PVC rate slab');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
}

export async function saveWholesaleShopToFirestore(
  shop: WholesaleShop
): Promise<WholesaleShop> {
  assertAuthenticatedApiSession('save wholesale shop');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return shop;
}

export async function savePvcRateHistoryToFirestore(
  entry: PvcRateHistoryEntry
): Promise<PvcRateHistoryEntry> {
  assertAuthenticatedApiSession('save PVC rate history');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return entry;
}

export function mapFirestoreCscOrderDoc(
  docId: string,
  data: Record<string, unknown>
): CscOrderRecord {
  const orderId = String(data.orderId || docId);
  return {
    ...(data as unknown as CscOrderRecord),
    id: String(data.id || orderId),
    orderId,
    items: Array.isArray(data.items) ? (data.items as CscOrderRecord['items']) : [],
    documents: Array.isArray(data.documents) ? (data.documents as CscOrderRecord['documents']) : [],
    payments: Array.isArray(data.payments) ? (data.payments as CscOrderRecord['payments']) : [],
    statusHistory: Array.isArray(data.statusHistory)
      ? (data.statusHistory as CscOrderRecord['statusHistory'])
      : [],
    createdAt: timestampToIso(data.createdAt),
    updatedAt: timestampToIso(data.updatedAt),
  };
}

export async function saveCscOrderToFirestore(order: CscOrderRecord): Promise<CscOrderRecord> {
  assertAuthenticatedApiSession('save CSC order');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return order;
}

export function mapFirestorePvcOrderDoc(
  docId: string,
  data: Record<string, unknown>
): PvcOrder {
  const orderId = String(data.orderId || docId);
  return {
    ...(data as unknown as PvcOrder),
    id: String(data.id || orderId),
    orderId,
    items: Array.isArray(data.items) ? (data.items as PvcOrder['items']) : [],
    payments: Array.isArray(data.payments) ? (data.payments as PvcOrder['payments']) : [],
    createdAt: timestampToIso(data.createdAt),
    updatedAt: timestampToIso(data.updatedAt),
  };
}

export async function savePvcOrderToFirestore(order: PvcOrder): Promise<PvcOrder> {
  assertAuthenticatedApiSession('save PVC order');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return order;
}

export function mapFirestoreGrievanceDoc(
  docId: string,
  data: Record<string, unknown>
): GrievanceRecord {
  const internalTrackingId = String(data.internalTrackingId || docId);
  return {
    ...(data as unknown as GrievanceRecord),
    id: String(data.id || internalTrackingId),
    internalTrackingId,
    uploadedDocuments: Array.isArray(data.uploadedDocuments)
      ? (data.uploadedDocuments as CscDocumentRecord[])
      : [],
    followUps: Array.isArray(data.followUps)
      ? (data.followUps as GrievanceRecord['followUps'])
      : [],
    statusHistory: Array.isArray(data.statusHistory)
      ? (data.statusHistory as GrievanceRecord['statusHistory'])
      : [],
    createdAt: timestampToIso(data.createdAt),
    updatedAt: timestampToIso(data.updatedAt),
  };
}

export async function saveCscGrievanceToFirestore(
  grievance: GrievanceRecord
): Promise<GrievanceRecord> {
  assertAuthenticatedApiSession('save CSC grievance');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return grievance;
}

export function subscribeCscOrdersFromFirestore(
  onData: (orders: CscOrderRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('cscOrders', options);
  if (!scope.allowed) {
    reportModuleSyncState('cscOrders', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('cscOrders', { phase: 'loading' });
  return subscribeApiResource<CscOrderRecord[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getCscOrders();
      return [...(res.data || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('cscOrders', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync CSC orders.');
      reportModuleSyncError('cscOrders', error);
      if (onError) onError(error);
    }
  );
}

export function subscribePvcOrdersFromFirestore(
  onData: (orders: PvcOrder[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('pvcOrders', options);
  if (!scope.allowed) {
    reportModuleSyncState('pvcOrders', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('pvcOrders', { phase: 'loading' });
  return subscribeApiResource<PvcOrder[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getPvcOrders();
      return [...(res.data || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('pvcOrders', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync PVC orders.');
      reportModuleSyncError('pvcOrders', error);
      if (onError) onError(error);
    }
  );
}

export function subscribePvcSlabsFromFirestore(
  onData: (slabs: PvcRateSlab[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('pvcSlabs', options);
  if (!scope.allowed) {
    reportModuleSyncState('pvcSlabs', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('pvcSlabs', { phase: 'loading' });
  return subscribeApiResource<PvcRateSlab[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getPvcSlabs();
      return res.data || [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('pvcSlabs', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync PVC slabs.');
      reportModuleSyncError('pvcSlabs', error);
      if (onError) onError(error);
    }
  );
}

export function subscribePvcRateHistoryFromFirestore(
  onData: (history: PvcRateHistoryEntry[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('pvcRateHistory', options);
  if (!scope.allowed) return () => {};
  return subscribeApiResource<PvcRateHistoryEntry[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getPvcRateHistory();
      return [...(res.data || [])].sort((a, b) =>
        String(b.changedAt || '').localeCompare(String(a.changedAt || ''))
      );
    },
    (entries) => {
      recordCloudSyncSuccess();
      onData(entries);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync PVC rate history.');
      if (onError) onError(error);
    }
  );
}

export function subscribeWholesaleShopsFromFirestore(
  onData: (shops: WholesaleShop[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('wholesaleShops', options);
  if (!scope.allowed) {
    reportModuleSyncState('wholesaleShops', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('wholesaleShops', { phase: 'loading' });
  return subscribeApiResource<WholesaleShop[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getWholesaleShops();
      return res.data || [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('wholesaleShops', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync wholesale shops.');
      reportModuleSyncError('wholesaleShops', error);
      if (onError) onError(error);
    }
  );
}

export function subscribeCscGrievancesFromFirestore(
  onData: (grievances: GrievanceRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('cscGrievances', options);
  if (!scope.allowed) {
    reportModuleSyncState('cscGrievances', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('cscGrievances', { phase: 'loading' });
  return subscribeApiResource<GrievanceRecord[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getGrievances();
      return [...(res.data || [])].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('cscGrievances', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync grievances.');
      reportModuleSyncError('cscGrievances', error);
      if (onError) onError(error);
    }
  );
}

export function subscribeCscOverridesFromFirestore(
  onCategories: (cats: CscCategory[]) => void,
  onOverrides: (svcs: CscService[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const catScope = resolveFirestoreListenerScope('cscCustomCategories', options);
  const svcScope = resolveFirestoreListenerScope('cscServiceOverrides', options);
  if (!catScope.allowed || !svcScope.allowed) {
    reportModuleSyncState('cscServices', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('cscServices', { phase: 'loading' });
  const unsubCats = subscribeApiResource<CscCategory[]>(
    API_SYNC_TOPICS.csc,
    async () => (await cscApi.getCategories()).data || [],
    (cats) => {
      recordCloudSyncSuccess();
      onCategories(cats);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync CSC categories.');
      reportModuleSyncError('cscServices', error);
      if (onError) onError(error);
    }
  );
  const unsubSvcs = subscribeApiResource<CscService[]>(
    API_SYNC_TOPICS.csc,
    async () => (await cscApi.getServices()).data || [],
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('cscServices', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onOverrides(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync CSC services.');
      reportModuleSyncError('cscServices', error);
      if (onError) onError(error);
    }
  );
  return () => {
    unsubCats();
    unsubSvcs();
  };
}

export function subscribeCscRateHistoryFromFirestore(
  onData: (history: CscRateHistoryEntry[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('cscRateHistory', options);
  if (!scope.allowed) return () => {};
  return subscribeApiResource<CscRateHistoryEntry[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getRateHistory();
      return [...(res.data || [])].sort((a, b) =>
        String(b.changedAt || '').localeCompare(String(a.changedAt || ''))
      );
    },
    (entries) => {
      recordCloudSyncSuccess();
      onData(entries);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync CSC rate history.');
      if (onError) onError(error);
    }
  );
}

export async function saveCscDocumentToFirestore(
  docRecord: CscDocumentRecord
): Promise<CscDocumentRecord> {
  assertAuthenticatedApiSession('save CSC document');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.csc);
  return {
    ...docRecord,
    contentBase64: undefined,
  };
}

export function subscribeCscDocumentsFromFirestore(
  onData: (docs: CscDocumentRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('cscDocuments', options);
  if (!scope.allowed) {
    reportModuleSyncState('cscDocuments', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('cscDocuments', { phase: 'loading' });
  return subscribeApiResource<CscDocumentRecord[]>(
    API_SYNC_TOPICS.csc,
    async () => {
      const res = await cscApi.getCscDocuments();
      return [...(res.data || [])].sort((a, b) =>
        String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('cscDocuments', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync CSC documents.');
      reportModuleSyncError('cscDocuments', error);
      if (onError) onError(error);
    }
  );
}
