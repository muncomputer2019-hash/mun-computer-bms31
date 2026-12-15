import {
  AnnapurnaAuditLogEntrySeed,
  AnnapurnaCalendarEngine,
} from './annapurnaCalendar.js';
import {
  AnnapurnaCaseAuditEntry,
  AnnapurnaCaseRecord,
  AnnapurnaCaseReference,
  AnnapurnaCaseStatus,
  AnnapurnaFollowUpTask,
  AnnapurnaModuleSettings,
  createDefaultAnnapurnaSettings,
} from '../shared/annapurnaTypes.js';

export interface AnnapurnaSnapshot {
  cases: AnnapurnaCaseRecord[];
  caseCounter: number;
  fyCounters?: Record<string, number>;
  references?: AnnapurnaCaseReference[];
  followUps?: AnnapurnaFollowUpTask[];
  settings?: AnnapurnaModuleSettings;
  auditLogs?: AnnapurnaCaseAuditEntry[];
}

export interface AnnapurnaSummaryStats {
  totalCases: number;
  activeCases: number;
  archivedCases: number;
  pendingVerificationCount: number;
  approvedCount: number;
  disbursedCount: number;
  rejectedCount: number;
  disposedCount: number;
  totalBeneficiaries: number;
  totalDisbursedAmount: number;
  followUpSummary: {
    overdue: number;
    today: number;
    upcoming: number;
    completed: number;
  };
  byStatus: Record<string, number>;
}

export function getCurrentFinancialYearIst(date = new Date()): string {
  const ist = new Date(date.getTime() + 330 * 60_000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${String(startYear + 1).slice(-2)}`;
}

export class AnnapurnaStore {
  public cases: AnnapurnaCaseRecord[] = [];
  public references: AnnapurnaCaseReference[] = [];
  public followUps: AnnapurnaFollowUpTask[] = [];
  public settings: AnnapurnaModuleSettings = createDefaultAnnapurnaSettings();
  public auditLogs: AnnapurnaCaseAuditEntry[] = [];
  private caseCounter = 0;
  private fyCounters: Record<string, number> = {};
  private atomicMutex: Promise<void> = Promise.resolve();

  public async runAtomic<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.atomicMutex;
    let release!: () => void;
    this.atomicMutex = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public getFyCounter(fy = getCurrentFinancialYearIst()): number {
    return this.fyCounters[fy] ?? 0;
  }

  public seedFyCounter(fy: string, seq: number): void {
    if (!fy || !Number.isFinite(seq) || seq <= 0) return;
    this.fyCounters[fy] = Math.max(this.fyCounters[fy] ?? 0, Math.trunc(seq));
  }

  public syncCaseCounter(count: number): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.caseCounter = Math.max(this.caseCounter, Math.trunc(count));
  }

  /**
   * Allocates ERP-style Financial-Year atomic Case ID: ANN-2026-27-000001
   * Resets sequence automatically when Financial Year changes (2026-27 -> 2027-28).
   */
  public nextCaseId(date = new Date()): string {
    const fy = getCurrentFinancialYearIst(date);
    const existingIds = new Set(this.cases.map((c) => c.caseId));
    const fyPrefix = `ANN-${fy}-`;
    let maxExistingInFy = 0;
    for (const c of this.cases) {
      if (c.caseId.startsWith(fyPrefix)) {
        const suffix = Number(c.caseId.slice(fyPrefix.length));
        if (Number.isFinite(suffix)) maxExistingInFy = Math.max(maxExistingInFy, suffix);
      }
    }
    let seq = Math.max(this.fyCounters[fy] ?? 0, maxExistingInFy) + 1;
    let candidate = `${fyPrefix}${String(seq).padStart(6, '0')}`;
    while (existingIds.has(candidate)) {
      seq += 1;
      candidate = `${fyPrefix}${String(seq).padStart(6, '0')}`;
    }
    this.fyCounters[fy] = seq;
    this.caseCounter = Math.max(this.caseCounter + 1, seq);
    return candidate;
  }

  public appendAuditLog(entry: AnnapurnaAuditLogEntrySeed): AnnapurnaCaseAuditEntry {
    const record: AnnapurnaCaseAuditEntry = {
      auditId: entry.auditId || `ANNAUD-${Date.now()}-${this.auditLogs.length + 1}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      actorUserId: entry.actorUserId,
      actorRole: entry.actorRole,
      action: entry.action,
      ...(entry.caseId ? { caseId: entry.caseId } : {}),
      ...(entry.fromStatus ? { fromStatus: entry.fromStatus } : {}),
      ...(entry.toStatus ? { toStatus: entry.toStatus } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.beforeValues !== undefined ? { beforeValues: entry.beforeValues } : {}),
      ...(entry.afterValues !== undefined ? { afterValues: entry.afterValues } : {}),
      ...(entry.note ? { note: entry.note } : {}),
    };
    this.auditLogs.unshift(record);
    return record;
  }

  public getSummary(todayIst?: string): AnnapurnaSummaryStats {
    const byStatus: Record<string, number> = {
      'New Application': 0,
      'Under Process': 0,
      'Under Further Verification': 0,
      'Document Verification Pending': 0,
      'Sent to Higher Authority': 0,
      Approved: 0,
      Rejected: 0,
      'Payment Pending': 0,
      'Payment Released': 0,
      'Disposed / Closed': 0,
      Draft: 0,
      Submitted: 0,
      'Document Verification': 0,
      Verified: 0,
      Disbursed: 0,
      Completed: 0,
      'On Hold': 0,
    };

    let totalBeneficiaries = 0;
    let totalDisbursedAmount = 0;
    let pendingVerificationCount = 0;
    let approvedCount = 0;
    let disbursedCount = 0;
    let rejectedCount = 0;
    let disposedCount = 0;
    let activeCases = 0;
    let archivedCases = 0;

    for (const c of this.cases) {
      if (c.isArchived) {
        archivedCases += 1;
        continue;
      }
      activeCases += 1;
      byStatus[c.status] = (byStatus[c.status] || 0) + 1;
      if (c.status !== 'Rejected') {
        totalBeneficiaries += Number(c.familyMembersCount || 1);
      }
      if (
        [
          'New Application',
          'Under Process',
          'Under Further Verification',
          'Document Verification Pending',
          'Sent to Higher Authority',
          'Draft',
          'Submitted',
          'Document Verification',
          'On Hold',
        ].includes(c.status)
      ) {
        pendingVerificationCount += 1;
      }
      if (c.status === 'Approved' || c.status === 'Verified') {
        approvedCount += 1;
      }
      if (c.status === 'Disbursed' || c.status === 'Completed' || c.status === 'Payment Released') {
        disbursedCount += 1;
      }
      if (c.status === 'Rejected') {
        rejectedCount += 1;
      }
      if (c.status === 'Disposed / Closed' || c.status === 'Completed') {
        disposedCount += 1;
      }
      for (const tr of c.trancheHistory || []) {
        totalDisbursedAmount += Number(tr.amount || 0);
      }
    }

    const today = todayIst || AnnapurnaCalendarEngine.getTodayIstDate();
    let overdue = 0;
    let dueToday = 0;
    let upcoming = 0;
    let completed = 0;
    for (const f of this.followUps) {
      if (f.status === 'Completed' || f.status === 'Auto-Closed') {
        completed += 1;
      } else if (f.scheduledDate < today) {
        overdue += 1;
      } else if (f.scheduledDate === today) {
        dueToday += 1;
      } else {
        upcoming += 1;
      }
    }

    return {
      totalCases: activeCases,
      activeCases,
      archivedCases,
      pendingVerificationCount,
      approvedCount,
      disbursedCount,
      rejectedCount,
      disposedCount,
      totalBeneficiaries,
      totalDisbursedAmount: Math.round(totalDisbursedAmount * 100) / 100,
      followUpSummary: {
        overdue,
        today: dueToday,
        upcoming,
        completed,
      },
      byStatus: byStatus as Record<AnnapurnaCaseStatus, number>,
    };
  }

  public exportSnapshot(): AnnapurnaSnapshot {
    return {
      cases: JSON.parse(JSON.stringify(this.cases)) as AnnapurnaCaseRecord[],
      caseCounter: this.caseCounter,
      fyCounters: { ...this.fyCounters },
      references: JSON.parse(JSON.stringify(this.references)) as AnnapurnaCaseReference[],
      followUps: JSON.parse(JSON.stringify(this.followUps)) as AnnapurnaFollowUpTask[],
      settings: JSON.parse(JSON.stringify(this.settings)) as AnnapurnaModuleSettings,
      auditLogs: JSON.parse(JSON.stringify(this.auditLogs)) as AnnapurnaCaseAuditEntry[],
    };
  }

  public hydrateSnapshot(
    snap?: AnnapurnaSnapshot | null,
    opts?: { exactRestore?: boolean }
  ): void {
    if (!snap || typeof snap !== 'object') return;
    if (Array.isArray(snap.cases)) {
      this.cases = JSON.parse(JSON.stringify(snap.cases)) as AnnapurnaCaseRecord[];
      for (const c of this.cases) {
        const m = /^ANN-(\d{4}-\d{2})-(\d+)$/.exec(String(c.caseId || ''));
        if (m) this.seedFyCounter(m[1], Number(m[2]));
      }
    }
    if (typeof snap.caseCounter === 'number' && Number.isFinite(snap.caseCounter)) {
      this.caseCounter = opts?.exactRestore
        ? snap.caseCounter
        : Math.max(this.caseCounter, snap.caseCounter);
    }
    if (snap.fyCounters && typeof snap.fyCounters === 'object') {
      if (opts?.exactRestore) {
        this.fyCounters = { ...snap.fyCounters };
      } else {
        for (const [fy, count] of Object.entries(snap.fyCounters)) {
          this.seedFyCounter(fy, Number(count));
        }
      }
    }
    if (Array.isArray(snap.references)) {
      this.references = JSON.parse(JSON.stringify(snap.references)) as AnnapurnaCaseReference[];
    }
    if (Array.isArray(snap.followUps)) {
      this.followUps = JSON.parse(JSON.stringify(snap.followUps)) as AnnapurnaFollowUpTask[];
    }
    if (snap.settings && typeof snap.settings === 'object') {
      const defaults = createDefaultAnnapurnaSettings();
      this.settings = {
        ...defaults,
        ...JSON.parse(JSON.stringify(snap.settings)),
        calendar: {
          ...defaults.calendar,
          ...(snap.settings.calendar || {}),
          halfDayRules: {
            ...defaults.calendar.halfDayRules,
            ...(snap.settings.calendar?.halfDayRules || {}),
          },
        },
        permissionMatrix: {
          ...defaults.permissionMatrix,
          ...(snap.settings.permissionMatrix || {}),
        },
      };
    }
    if (Array.isArray(snap.auditLogs)) {
      this.auditLogs = JSON.parse(JSON.stringify(snap.auditLogs)) as AnnapurnaCaseAuditEntry[];
    }
  }

  public purgeOperationalRecords(): void {
    this.cases = [];
    this.references = [];
    this.followUps = [];
    this.auditLogs = [];
    this.caseCounter = 0;
    this.fyCounters = {};
  }
}
