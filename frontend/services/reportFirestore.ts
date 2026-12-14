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
import {
  CustomReportTemplate,
  reportApi,
  ReportArchiveItem,
  ReportAuditLogItem,
  ScheduledReportItem,
  ScheduleRunItem,
} from './reportApi';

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

export async function saveReportTemplateToFirestore(
  template: CustomReportTemplate
): Promise<CustomReportTemplate> {
  assertAuthenticatedApiSession('save report template');
  const normalized = stripUndefinedDeep(template);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.reports, {
    entity: 'template',
    templateCode: normalized.templateCode,
  });
  return normalized;
}

export async function deleteReportTemplateFromFirestore(templateCode: string): Promise<void> {
  assertAuthenticatedApiSession('delete report template');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.reports, {
    entity: 'template',
    templateCode,
    deleted: true,
  });
}

export function subscribeReportTemplatesFromFirestore(
  onData: (templates: CustomReportTemplate[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('reportTemplates', options);
  if (!scope.allowed) {
    reportModuleSyncState('reportTemplates', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('reportTemplates', { phase: 'loading' });
  return subscribeApiResource<CustomReportTemplate[]>(
    API_SYNC_TOPICS.reports,
    async () => {
      const res = await reportApi.listTemplates();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('reportTemplates', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync report templates';
      recordCloudSyncError(msg);
      reportModuleSyncError('reportTemplates', error);
      if (onError) onError(error);
    }
  );
}

export async function saveReportArchiveToFirestore(
  archive: ReportArchiveItem
): Promise<ReportArchiveItem> {
  assertAuthenticatedApiSession('save report archive');
  const normalized = stripUndefinedDeep(archive);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.reports, {
    entity: 'archive',
    archiveCode: normalized.archiveCode,
  });
  return normalized;
}

export function subscribeReportArchivesFromFirestore(
  onData: (archives: ReportArchiveItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('reportArchives', options);
  if (!scope.allowed) {
    reportModuleSyncState('reportArchives', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('reportArchives', { phase: 'loading' });
  return subscribeApiResource<ReportArchiveItem[]>(
    API_SYNC_TOPICS.reports,
    async () => {
      const res = await reportApi.listArchives();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('reportArchives', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync report archives';
      recordCloudSyncError(msg);
      reportModuleSyncError('reportArchives', error);
      if (onError) onError(error);
    }
  );
}

export async function saveReportScheduleToFirestore(
  schedule: ScheduledReportItem
): Promise<ScheduledReportItem> {
  assertAuthenticatedApiSession('save report schedule');
  const normalized = stripUndefinedDeep(schedule);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.reports, {
    entity: 'schedule',
    scheduleCode: normalized.scheduleCode,
  });
  return normalized;
}

export function subscribeReportSchedulesFromFirestore(
  onData: (schedules: ScheduledReportItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('reportSchedules', options);
  if (!scope.allowed) {
    reportModuleSyncState('reportSchedules', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('reportSchedules', { phase: 'loading' });
  return subscribeApiResource<ScheduledReportItem[]>(
    API_SYNC_TOPICS.reports,
    async () => {
      const res = await reportApi.getSchedules();
      return Array.isArray(res.data?.schedules) ? res.data.schedules : [];
    },
    (items) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('reportSchedules', {
        phase: items.length > 0 ? 'ready' : 'empty',
        count: items.length,
      });
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync report schedules';
      recordCloudSyncError(msg);
      reportModuleSyncError('reportSchedules', error);
      if (onError) onError(error);
    }
  );
}

export async function saveReportScheduleRunToFirestore(
  run: ScheduleRunItem
): Promise<ScheduleRunItem> {
  assertAuthenticatedApiSession('save report schedule run');
  const normalized = stripUndefinedDeep(run);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.reports, {
    entity: 'scheduleRun',
    runCode: normalized.runCode,
  });
  return normalized;
}

export function subscribeReportScheduleRunsFromFirestore(
  onData: (runs: ScheduleRunItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('reportScheduleRuns', options);
  if (!scope.allowed) {
    return () => {};
  }
  return subscribeApiResource<ScheduleRunItem[]>(
    API_SYNC_TOPICS.reports,
    async () => {
      const res = await reportApi.getSchedules();
      const rows = Array.isArray(res.data?.runs) ? res.data.runs : [];
      return [...rows].sort((a, b) =>
        String(b.completedAt || b.startedAt || '').localeCompare(
          String(a.completedAt || a.startedAt || '')
        )
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync schedule runs';
      recordCloudSyncError(msg);
      if (onError) onError(error);
    }
  );
}

export async function saveReportAuditLogToFirestore(
  log: ReportAuditLogItem
): Promise<ReportAuditLogItem> {
  assertAuthenticatedApiSession('save report audit log');
  const normalized = stripUndefinedDeep(log);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.reports, { entity: 'auditLog', id: normalized.id });
  return normalized;
}

export function subscribeReportAuditLogsFromFirestore(
  onData: (logs: ReportAuditLogItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('reportAuditLogs', options);
  if (!scope.allowed) {
    return () => {};
  }
  return subscribeApiResource<ReportAuditLogItem[]>(
    API_SYNC_TOPICS.reports,
    async () => {
      const res = await reportApi.listAuditLogs();
      const rows = Array.isArray(res.data) ? res.data : [];
      return [...rows].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
    },
    (items) => {
      recordCloudSyncSuccess();
      onData(items);
    },
    (error) => {
      const msg = error instanceof Error ? error.message : 'Failed to sync report audit logs';
      recordCloudSyncError(msg);
      if (onError) onError(error);
    }
  );
}
