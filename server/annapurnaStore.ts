import {
  AnnapurnaCaseRecord,
  AnnapurnaCaseStatus,
} from '../shared/annapurnaTypes.js';

export interface AnnapurnaSnapshot {
  cases: AnnapurnaCaseRecord[];
  caseCounter: number;
}

export interface AnnapurnaSummaryStats {
  totalCases: number;
  pendingVerificationCount: number;
  approvedCount: number;
  disbursedCount: number;
  rejectedCount: number;
  totalBeneficiaries: number;
  totalDisbursedAmount: number;
  byStatus: Record<AnnapurnaCaseStatus, number>;
}

export class AnnapurnaStore {
  public cases: AnnapurnaCaseRecord[] = [];
  private caseCounter = 0;

  public nextCaseId(): string {
    const year = new Date().getFullYear();
    this.caseCounter += 1;
    let candidate = `ANN-${year}-${String(this.caseCounter).padStart(4, '0')}`;
    const existingIds = new Set(this.cases.map((c) => c.caseId));
    while (existingIds.has(candidate)) {
      this.caseCounter += 1;
      candidate = `ANN-${year}-${String(this.caseCounter).padStart(4, '0')}`;
    }
    return candidate;
  }

  public getSummary(): AnnapurnaSummaryStats {
    const byStatus: Record<AnnapurnaCaseStatus, number> = {
      Draft: 0,
      Submitted: 0,
      'Document Verification': 0,
      Verified: 0,
      Approved: 0,
      Disbursed: 0,
      Completed: 0,
      'On Hold': 0,
      Rejected: 0,
    };

    let totalBeneficiaries = 0;
    let totalDisbursedAmount = 0;
    let pendingVerificationCount = 0;
    let approvedCount = 0;
    let disbursedCount = 0;
    let rejectedCount = 0;

    for (const c of this.cases) {
      byStatus[c.status] = (byStatus[c.status] || 0) + 1;
      if (c.status !== 'Rejected') {
        totalBeneficiaries += Number(c.familyMembersCount || 1);
      }
      if (['Draft', 'Submitted', 'Document Verification', 'On Hold'].includes(c.status)) {
        pendingVerificationCount += 1;
      }
      if (c.status === 'Approved' || c.status === 'Verified') {
        approvedCount += 1;
      }
      if (c.status === 'Disbursed' || c.status === 'Completed') {
        disbursedCount += 1;
      }
      if (c.status === 'Rejected') {
        rejectedCount += 1;
      }
      for (const tr of c.trancheHistory || []) {
        totalDisbursedAmount += Number(tr.amount || 0);
      }
    }

    return {
      totalCases: this.cases.length,
      pendingVerificationCount,
      approvedCount,
      disbursedCount,
      rejectedCount,
      totalBeneficiaries,
      totalDisbursedAmount: Math.round(totalDisbursedAmount * 100) / 100,
      byStatus,
    };
  }

  public exportSnapshot(): AnnapurnaSnapshot {
    return {
      cases: JSON.parse(JSON.stringify(this.cases)) as AnnapurnaCaseRecord[],
      caseCounter: this.caseCounter,
    };
  }

  public hydrateSnapshot(
    snap?: AnnapurnaSnapshot | null,
    opts?: { exactRestore?: boolean }
  ): void {
    if (!snap || typeof snap !== 'object') return;
    if (Array.isArray(snap.cases)) {
      this.cases = JSON.parse(JSON.stringify(snap.cases)) as AnnapurnaCaseRecord[];
    }
    if (typeof snap.caseCounter === 'number' && Number.isFinite(snap.caseCounter)) {
      this.caseCounter = opts?.exactRestore
        ? snap.caseCounter
        : Math.max(this.caseCounter, snap.caseCounter);
    }
  }

  public purgeOperationalRecords(): void {
    this.cases = [];
    this.caseCounter = 0;
  }
}
