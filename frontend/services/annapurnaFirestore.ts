import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import type {
  AnnapurnaCalendarSettings,
  AnnapurnaCaseAuditEntry,
  AnnapurnaCaseRecord,
  AnnapurnaCaseReference,
  AnnapurnaCaseStatus,
  AnnapurnaDepartmentConfig,
  AnnapurnaFollowUpTask,
  AnnapurnaHolidayCategory,
  AnnapurnaHolidayEntry,
  AnnapurnaModuleSettings,
  AnnapurnaPermissionMatrix,
  AnnapurnaReferenceStatus,
  AnnapurnaStatusConfig,
  RationCardFieldMode,
} from '../../shared/annapurnaTypes';
import {
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import { auth, db, isFirebaseConfigured } from './firebase';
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

export interface AnnapurnaCustomerSearchItem {
  customerId: string;
  customerDocId: string;
  fullName: string;
  guardianName: string;
  mobile: string;
  whatsapp: string;
  panMasked: string;
  aadhaarMasked: string;
  village: string;
  areaType?: 'Rural' | 'Urban';
  blockMunicipalityId?: string;
  blockMunicipality: string;
  wardId: string;
  wardNo: string;
  district: string;
  pinCode: string;
  country: string;
  aadhaarLast4?: string;
  smsConsent: boolean;
  whatsappConsent: boolean;
  updatedAt?: string;
  duplicateCases: Array<{
    caseId: string;
    beneficiaryName: string;
    status: string;
    matchedBy: string[];
  }>;
}

export interface AnnapurnaDuplicateCheckResult {
  hasDuplicates: boolean;
  canOverride: boolean;
  matches: Array<{
    caseId: string;
    beneficiaryName: string;
    status: string;
    matchedBy: string[];
  }>;
}

export interface AnnapurnaFollowUpsResponse {
  todayIst: string;
  overdue: AnnapurnaFollowUpTask[];
  today: AnnapurnaFollowUpTask[];
  upcoming: AnnapurnaFollowUpTask[];
  completed: AnnapurnaFollowUpTask[];
  all: AnnapurnaFollowUpTask[];
}

export interface AnnapurnaFollowUpPreviewResponse {
  todayIst: string;
  mode: 'interval' | 'manual';
  intervalDays: number | null;
  originalComputedDate: string;
  scheduledDate: string;
  shiftReason: string | null;
  advanceBookingDays?: number;
  maxAdvanceDate?: string;
  daysFromToday?: number;
  isBeyondAdvanceWindow?: boolean;
  canOverrideAdvanceBooking?: boolean;
}

export interface AnnapurnaSchedulerSnapshot {
  dailyCapacity: number;
  slotDurationMinutes: number;
  maxCustomersPerSlot: number;
  advanceBookingDays?: number;
  startTime: string;
  endTime: string;
  startTimeDisplay: string;
  endTimeDisplay: string;
  lunchBreakEnabled: boolean;
  lunchStartTime: string;
  lunchEndTime: string;
  lunchStartDisplay: string;
  lunchEndDisplay: string;
  timezone: string;
}

export interface AnnapurnaDaySlotInfo {
  slotId?: string;
  followUpSlotId?: string;
  slotStartTime: string;
  slotEndTime: string;
  slotStartTimeDisplay?: string;
  slotEndTimeDisplay?: string;
  session: 'MORNING' | 'AFTERNOON' | 'Morning' | 'Afternoon' | 'Evening';
  label: string;
  status: 'AVAILABLE' | 'BOOKED' | 'CLOSED' | 'PAST';
  bookedCount: number;
  capacity?: number;
  maxCustomersPerSlot: number;
  remainingSlotCapacity: number;
  capacityRemainingForDay: number;
  dailyCapacity: number;
  isFull?: boolean;
  isLocked?: boolean;
  bookedCaseIds?: string[];
  bookedAppointmentIds?: string[];
  appointmentId?: string;
}

export interface AnnapurnaDayScheduleResponse {
  date: string;
  dayOfWeek: number;
  isWorkingDay: boolean;
  isWeeklyOff: boolean;
  isHalfDay: boolean;
  isHoliday: boolean;
  isSpecialWorkingDay: boolean;
  isClosed: boolean;
  closedReason: string | null;
  startTime: string;
  endTime: string;
  startTimeDisplay: string;
  endTimeDisplay: string;
  tiffinEnabled: boolean;
  tiffinStartTime: string;
  tiffinEndTime: string;
  tiffinStartDisplay: string;
  tiffinEndDisplay: string;
  slotDurationMinutes: number;
  maxCustomersPerSlot: number;
  dailyCapacity: number;
  totalGeneratedSlots: number;
  totalSlotCapacity: number;
  capacityMismatchWarning: string | null;
  isPastDate?: boolean;
  advanceBookingDays?: number;
  maxAdvanceDate?: string;
  daysFromToday?: number;
  isBeyondAdvanceWindow?: boolean;
  canOverrideAdvanceBooking?: boolean;
  advanceBookingNotice?: string;
  isWithinWindow?: boolean;
  bookedCount?: number;
  remainingCapacity?: number;
  slots?: AnnapurnaDaySlotInfo[];
}

export interface AnnapurnaSettingsResponse {
  settings: AnnapurnaModuleSettings;
  schedulerSnapshot: AnnapurnaSchedulerSnapshot | null;
  todaySlotSummary: AnnapurnaDayScheduleResponse | null;
}

export interface AnnapurnaAffectedBookingItem {
  appointmentId: string;
  customerName: string;
  mobile: string;
  appointmentDate: string;
  slotStartTime: string;
  slotLabelDisplay?: string;
  referenceNumber?: string;
  status: string;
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
  emitApiSyncTopic([API_SYNC_TOPICS.annapurna, API_SYNC_TOPICS.appointments], { caseId: safeId });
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

/**
 * Real-time Firestore listener for Annapurna follow-up slot occupancy on a specific working date.
 * Supplements SSE + fast polling so cross-user bookings update immediately without page reload.
 * Falls back cleanly to SSE/API sync when Firestore direct client rules reject direct reads.
 */
export function subscribeAnnapurnaFollowUpSlotsLive(
  date: string,
  onChanged: () => void
): () => void {
  const cleanDate = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) return () => {};
  if (!isFirebaseConfigured() || !db || !auth?.currentUser) return () => {};

  const unsubscribers: Array<() => void> = [];
  const handleSnapshotErr = (err: unknown) => {
    const code = String((err as { code?: string })?.code || '');
    if (code === 'permission-denied' || code === 'unauthenticated') {
      return;
    }
    reportModuleSyncError('annapurnaSlots', err);
  };

  try {
    let slotCapInitialized = false;
    unsubscribers.push(
      onSnapshot(
        doc(db, 'sequences', `annapurnaSlotCap_${cleanDate}`),
        () => {
          if (!slotCapInitialized) {
            slotCapInitialized = true;
            return;
          }
          onChanged();
        },
        handleSnapshotErr
      )
    );

    let apptsInitialized = false;
    unsubscribers.push(
      onSnapshot(
        query(collection(db, 'appointments'), where('appointmentDate', '==', cleanDate), limit(200)),
        () => {
          if (!apptsInitialized) {
            apptsInitialized = true;
            return;
          }
          onChanged();
        },
        handleSnapshotErr
      )
    );

    let casesInitialized = false;
    unsubscribers.push(
      onSnapshot(
        query(collection(db, 'annapurnaCases'), where('followUpDate', '==', cleanDate), limit(200)),
        () => {
          if (!casesInitialized) {
            casesInitialized = true;
            return;
          }
          onChanged();
        },
        handleSnapshotErr
      )
    );

    let annSettingsInitialized = false;
    unsubscribers.push(
      onSnapshot(
        doc(db, 'masterSettings', 'annapurnaSettings'),
        () => {
          if (!annSettingsInitialized) {
            annSettingsInitialized = true;
            return;
          }
          onChanged();
        },
        handleSnapshotErr
      )
    );

    let apptSettingsInitialized = false;
    unsubscribers.push(
      onSnapshot(
        doc(db, 'masterSettings', 'appointmentSettings'),
        () => {
          if (!apptSettingsInitialized) {
            apptSettingsInitialized = true;
            return;
          }
          onChanged();
        },
        handleSnapshotErr
      )
    );
  } catch (err) {
    handleSnapshotErr(err);
  }

  return () => {
    for (const unsub of unsubscribers) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors
      }
    }
  };
}

/**
 * Real-time Firestore listener for Annapurna module settings (including custom statuses & calendar rules).
 */
export function subscribeAnnapurnaSettingsLive(onChanged: () => void): () => void {
  if (!isFirebaseConfigured() || !db || !auth?.currentUser) return () => {};
  let initialized = false;
  try {
    return onSnapshot(
      doc(db, 'masterSettings', 'annapurnaSettings'),
      () => {
        if (!initialized) {
          initialized = true;
          return;
        }
        onChanged();
      },
      (err) => {
        const code = String((err as { code?: string })?.code || '');
        if (code === 'permission-denied' || code === 'unauthenticated') return;
        reportModuleSyncError('annapurnaSettings', err);
      }
    );
  } catch {
    return () => {};
  }
}

export const annapurnaApi = {
  getSummary: () =>
    securityRequest<{
      totalCases: number;
      activeCases?: number;
      archivedCases?: number;
      pendingVerificationCount?: number;
      approvedCount: number;
      disbursedCount: number;
      rejectedCount?: number;
      disposedCount?: number;
      totalBeneficiaries?: number;
      totalDisbursedAmount: number;
      followUpSummary?: {
        overdue: number;
        today: number;
        upcoming: number;
        completed: number;
      };
      byStatus?: Record<string, number>;
    }>('/api/annapurna/summary'),

  listCases: (params?: { status?: string; rationCardCategory?: string; q?: string; includeArchived?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.rationCardCategory) qs.set('rationCardCategory', params.rationCardCategory);
    if (params?.q) qs.set('q', params.q);
    if (params?.includeArchived) qs.set('includeArchived', 'true');
    const qStr = qs.toString();
    return securityRequest<AnnapurnaCaseRecord[]>(
      `/api/annapurna/cases${qStr ? `?${qStr}` : ''}`
    );
  },

  searchCustomers: (q: string) =>
    securityRequest<AnnapurnaCustomerSearchItem[]>(
      `/api/annapurna/customers/search?q=${encodeURIComponent(q)}`
    ),

  checkDuplicate: (payload: {
    customerId?: string;
    rationCardNumber?: string;
    mobile?: string;
    excludeCaseId?: string;
  }) =>
    securityRequest<AnnapurnaDuplicateCheckResult>('/api/annapurna/cases/check-duplicate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createCase: (payload: Record<string, unknown>) =>
    securityRequest<AnnapurnaCaseRecord>('/api/annapurna/cases', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  syncCustomerSnapshot: (caseId: string) =>
    securityRequest<AnnapurnaCaseRecord>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/sync-customer`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  transitionStatus: (
    caseId: string,
    payload: {
      nextStatus: AnnapurnaCaseStatus | string;
      remarks?: string;
      reason?: string;
      confirmed?: boolean;
      requireConfirmStep?: boolean;
    }
  ) =>
    securityRequest<AnnapurnaCaseRecord>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/status`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  reappealCase: (
    caseId: string,
    payload: {
      departmentCode: string;
      contactMethod: string;
      referenceNumber: string;
      otherOptionName?: string;
      filingDate: string;
      followUpIntervalDays?: number | null;
      remarks: string;
    }
  ) =>
    securityRequest<{ case: AnnapurnaCaseRecord; reference: AnnapurnaCaseReference; followUp: AnnapurnaFollowUpTask | null }>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/reappeal`,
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

  archiveCase: (caseId: string, reason: string) =>
    securityRequest<AnnapurnaCaseRecord>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),

  listReferences: (caseId: string) =>
    securityRequest<AnnapurnaCaseReference[]>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/references`
    ),

  addReference: (
    caseId: string,
    payload: {
      departmentCode: string;
      contactMethod: string;
      referenceNumber: string;
      otherOptionName?: string;
      filingDate: string;
      status?: AnnapurnaReferenceStatus;
      followUpIntervalDays?: number | null;
      remarks?: string;
    }
  ) =>
    securityRequest<{ reference: AnnapurnaCaseReference; followUp: AnnapurnaFollowUpTask | null }>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/references`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  updateReference: (
    caseId: string,
    referenceId: string,
    payload: { status?: AnnapurnaReferenceStatus; remarks?: string; note?: string }
  ) =>
    securityRequest<AnnapurnaCaseReference>(
      `/api/annapurna/cases/${encodeURIComponent(caseId)}/references/${encodeURIComponent(referenceId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  logPortalMail: (payload: {
    caseId?: string;
    scope: string;
    refNo?: string;
    recipientEmail?: string;
    mailSubject?: string;
    beneficiaryName?: string;
    action: 'SEND' | 'LOG';
  }) =>
    securityRequest<{
      scope: string;
      refNo?: string;
      recipientEmail?: string;
      mailSubject?: string;
      mailStatus: 'SENT' | 'LOGGED';
      mailSentAt: string;
      mailLoggedBy: string;
      mailDeliveryMethod: 'MAILTO' | 'EMAIL_SERVICE' | 'MANUAL_LOG';
    }>('/api/annapurna/portal-mail/log', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listFollowUps: (caseId?: string) =>
    securityRequest<AnnapurnaFollowUpsResponse>(
      `/api/annapurna/follow-ups${caseId ? `?caseId=${encodeURIComponent(caseId)}` : ''}`
    ),

  previewFollowUpDate: (params: {
    intervalDays?: number;
    manualDate?: string;
    startingDate?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.intervalDays !== undefined && params.intervalDays !== null) {
      qs.set('intervalDays', String(params.intervalDays));
    }
    if (params.manualDate) {
      qs.set('manualDate', params.manualDate);
    }
    if (params.startingDate) {
      qs.set('startingDate', params.startingDate);
    }
    return securityRequest<AnnapurnaFollowUpPreviewResponse>(
      `/api/annapurna/follow-ups/preview?${qs.toString()}`,
      { dedupe: false }
    );
  },

  createFollowUp: (payload: {
    caseId: string;
    referenceId?: string | null;
    startingDate: string;
    intervalDays: number;
    notes?: string;
  }) =>
    securityRequest<AnnapurnaFollowUpTask>('/api/annapurna/follow-ups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  completeFollowUp: (followUpId: string, notes?: string) =>
    securityRequest<AnnapurnaFollowUpTask>(
      `/api/annapurna/follow-ups/${encodeURIComponent(followUpId)}/complete`,
      {
        method: 'POST',
        body: JSON.stringify({ notes }),
      }
    ),

  getSettings: () =>
    securityRequest<AnnapurnaSettingsResponse>('/api/annapurna/settings'),

  updateGeneralSettings: (payload: {
    rationCardMode?: RationCardFieldMode;
    defaultServiceCharge?: number | null;
    defaultGovtFee?: number | null;
  }) =>
    securityRequest<AnnapurnaModuleSettings>('/api/annapurna/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  updateDepartments: (departments: AnnapurnaDepartmentConfig[]) =>
    securityRequest<AnnapurnaDepartmentConfig[]>('/api/annapurna/settings/departments', {
      method: 'PATCH',
      body: JSON.stringify({ departments }),
    }),

  updateStatuses: async (statuses: AnnapurnaStatusConfig[]) => {
    const res = await securityRequest<AnnapurnaStatusConfig[]>('/api/annapurna/settings/statuses', {
      method: 'PATCH',
      body: JSON.stringify({ statuses }),
    });
    emitApiSyncTopic([API_SYNC_TOPICS.annapurna, API_SYNC_TOPICS.masterSettings]);
    return res;
  },

  addCustomStatus: async (label: string) => {
    const res = await securityRequest<{
      status: AnnapurnaStatusConfig;
      statuses: AnnapurnaStatusConfig[];
    }>('/api/annapurna/settings/statuses', {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
    emitApiSyncTopic([API_SYNC_TOPICS.annapurna, API_SYNC_TOPICS.masterSettings]);
    return res;
  },

  updatePermissions: (permissionMatrix: Partial<AnnapurnaPermissionMatrix>) =>
    securityRequest<AnnapurnaPermissionMatrix>('/api/annapurna/settings/permissions', {
      method: 'PATCH',
      body: JSON.stringify({ permissionMatrix }),
    }),

  getCalendar: (date?: string) =>
    securityRequest<{
      calendar: AnnapurnaCalendarSettings;
      resolvedDate: AnnapurnaDayScheduleResponse | null;
    }>(`/api/annapurna/calendar${date ? `?date=${encodeURIComponent(date)}` : ''}`),

  updateCalendarRules: (payload: {
    weeklyOffDays?: number[];
    halfDayRules?: AnnapurnaCalendarSettings['halfDayRules'];
  }) =>
    securityRequest<AnnapurnaCalendarSettings>('/api/annapurna/calendar/rules', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  addHoliday: (payload: {
    date: string;
    name: string;
    category: AnnapurnaHolidayCategory;
    closureType: 'FULL_DAY' | 'HALF_DAY';
    startTime?: string;
    endTime?: string;
    tiffinEnabled?: boolean;
    notes?: string;
  }) =>
    securityRequest<{
      holiday: AnnapurnaHolidayEntry;
      affectedBookings: AnnapurnaAffectedBookingItem[];
      affectedFollowUps: AnnapurnaFollowUpTask[];
    }>('/api/annapurna/calendar/holidays', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateHoliday: (
    holidayId: string,
    payload: {
      name?: string;
      closureType?: 'FULL_DAY' | 'HALF_DAY';
      startTime?: string;
      endTime?: string;
      active?: boolean;
      note?: string;
    }
  ) =>
    securityRequest<{
      holiday: AnnapurnaHolidayEntry;
      affectedBookings: AnnapurnaAffectedBookingItem[];
      affectedFollowUps: AnnapurnaFollowUpTask[];
    }>(`/api/annapurna/calendar/holidays/${encodeURIComponent(holidayId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  rescheduleAffected: (payload: {
    followUpIds?: string[];
    targetDate?: string;
    appointmentMoves?: Array<{ appointmentId: string; newDate: string; newSlotStartTime: string }>;
  }) =>
    securityRequest<{
      rescheduledFollowUps: AnnapurnaFollowUpTask[];
      rescheduledBookings: AnnapurnaAffectedBookingItem[];
    }>('/api/annapurna/calendar/reschedule-affected', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getSlots: (date: string, opts?: { context?: 'followup'; dedupe?: boolean }) => {
    const qs = new URLSearchParams({ date });
    if (opts?.context) qs.set('context', opts.context);
    return securityRequest<AnnapurnaDayScheduleResponse>(
      `/api/annapurna/slots?${qs.toString()}`,
      { dedupe: opts?.dedupe ?? false }
    );
  },

  bookAppointmentForCase: (
    caseId: string,
    payload: {
      appointmentDate: string;
      slotStartTime: string;
      followUpId?: string;
      remarks?: string;
      smsConsent?: boolean;
      whatsappConsent?: boolean;
      notifyCustomer?: boolean;
      advanceBookingReason?: string;
      allocatePendingFollowUp?: boolean;
    }
  ) =>
    securityRequest<{
      appointmentId: string;
      tokenNumber: string;
      appointmentDate: string;
      slotLabelDisplay: string;
    }>(`/api/annapurna/cases/${encodeURIComponent(caseId)}/appointments`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getAuditLogs: (caseId?: string) =>
    securityRequest<AnnapurnaCaseAuditEntry[]>(
      `/api/annapurna/audit-logs${caseId ? `?caseId=${encodeURIComponent(caseId)}` : ''}`
    ),
};
