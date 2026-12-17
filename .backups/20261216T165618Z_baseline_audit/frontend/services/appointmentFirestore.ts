import { AppointmentRecord } from '../modules/types';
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

const MODULE_KEY = 'appointments';

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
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

export async function saveAppointmentToFirestore(
  record: AppointmentRecord
): Promise<AppointmentRecord> {
  assertAuthenticatedApiSession('save appointment');
  if (!record?.appointmentId) {
    throw new Error('[invalid-argument] appointmentId is required.');
  }
  const nowIso = new Date().toISOString();
  const normalized: AppointmentRecord = {
    ...stripUndefinedDeep(record),
    createdAt: record.createdAt || nowIso,
    updatedAt: record.updatedAt || nowIso,
  };
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.appointments, { appointmentId: normalized.appointmentId });
  return normalized;
}

export async function deleteAppointmentFromFirestore(appointmentId: string): Promise<void> {
  assertAuthenticatedApiSession('delete appointment');
  if (!appointmentId) return;
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.appointments, { appointmentId, deleted: true });
}

export function subscribeAppointmentsFromFirestore(
  onData: (items: AppointmentRecord[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('appointments', options);
  if (!scope.allowed) {
    reportModuleSyncState(MODULE_KEY, { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState(MODULE_KEY, { phase: 'loading' });

  const endpoint =
    scope.scope === 'CUSTOMER_UID' ? '/api/appointments/my' : '/api/appointments';

  return subscribeApiResource<AppointmentRecord[]>(
    API_SYNC_TOPICS.appointments,
    async () => {
      const res = await securityRequest<AppointmentRecord[] | { appointments?: AppointmentRecord[] }>(
        endpoint
      );
      const raw = res.data;
      const rows = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.appointments)
        ? raw.appointments
        : [];
      return [...rows].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (rows) => {
      recordCloudSyncSuccess();
      reportModuleSyncState(MODULE_KEY, {
        phase: rows.length > 0 ? 'ready' : 'empty',
        count: rows.length,
      });
      onData(rows);
    },
    (err) => {
      const msg = err instanceof Error ? err.message : 'Failed to sync appointments';
      recordCloudSyncError(msg);
      reportModuleSyncError(MODULE_KEY, err);
      if (onError) onError(err);
    }
  );
}
