import { round2 } from './accountingEngine.js';
import type { FinanceStore } from './financeStore.js';
import type { ErpStore } from '../erpStore.js';
import type { Phase03Store } from '../phase03Store.js';

export const COUNTER_1_KIOSK = 'COUNTER-1' as const;
export const COUNTER_2_SHOP = 'COUNTER-2' as const;

export type ConsolidatedCounterCode = typeof COUNTER_1_KIOSK | typeof COUNTER_2_SHOP;

// Historical counter consolidation mapping (no data deletion)
const LEGACY_COUNTER_MAP: Record<string, ConsolidatedCounterCode> = {
  'CTR-01': COUNTER_2_SHOP,
  'CTR-02': COUNTER_2_SHOP,
  'PETTY-01': COUNTER_2_SHOP,
  'PNB-CSP-01': COUNTER_1_KIOSK,
  'COUNTER-1': COUNTER_1_KIOSK,
  'COUNTER-2': COUNTER_2_SHOP,
};

export function normalizeCounterCode(
  raw?: string | null,
  fallback: ConsolidatedCounterCode = COUNTER_2_SHOP
): ConsolidatedCounterCode {
  const key = String(raw || '').trim().toUpperCase();
  if (!key) return fallback;
  if (LEGACY_COUNTER_MAP[key]) return LEGACY_COUNTER_MAP[key];
  if (key.includes('CSP') || key.includes('KIOSK') || key === '1') {
    return COUNTER_1_KIOSK;
  }
  return fallback;
}

export function isShopCounterCode(raw?: string | null): boolean {
  return normalizeCounterCode(raw, COUNTER_2_SHOP) === COUNTER_2_SHOP;
}

export function runCounterConsolidationMigration(params: {
  financeStore: FinanceStore;
  erpStore?: ErpStore | null;
  phase03Store?: Phase03Store | null;
  actorUserId?: string;
}): {
  transferredGl1002: number;
  transferredGl1003: number;
  transferVoucherNo: string | null;
  remappedRecords: number;
} {
  const { financeStore, erpStore, phase03Store, actorUserId = 'SYSTEM_MIGRATION' } = params;
  let remappedRecords = 0;

  // 1. Remap FinanceStore transfers & CSP ledger
  for (const xfer of financeStore.cashTransfers) {
    const nextFrom = normalizeCounterCode(xfer.fromCounterCode, COUNTER_2_SHOP);
    if (xfer.fromCounterCode !== nextFrom) {
      xfer.fromCounterCode = nextFrom;
      remappedRecords++;
    }
    if (xfer.toTargetType === 'COUNTER' || xfer.toTargetType === 'PETTY_CASH') {
      const nextTo = normalizeCounterCode(xfer.toTargetCode, COUNTER_2_SHOP);
      if (xfer.toTargetCode !== nextTo) {
        xfer.toTargetCode = nextTo;
        remappedRecords++;
      }
    }
  }
  for (const csp of financeStore.pnbCspLedger) {
    const nextCsp = normalizeCounterCode(csp.cspCounterCode, COUNTER_1_KIOSK);
    if (csp.cspCounterCode !== nextCsp) {
      csp.cspCounterCode = nextCsp;
      remappedRecords++;
    }
  }

  // 2. Remap ERP Store records non-destructively
  if (erpStore) {
    for (const a of erpStore.applications) {
      if (a.assignedCounterCode) {
        const next = normalizeCounterCode(a.assignedCounterCode, COUNTER_2_SHOP);
        if (a.assignedCounterCode !== next) {
          a.assignedCounterCode = next;
          remappedRecords++;
        }
      }
      if (Array.isArray(a.assignmentHistory)) {
        for (const h of a.assignmentHistory) {
          if (h.previousCounterCode) {
            const pNext = normalizeCounterCode(h.previousCounterCode, COUNTER_2_SHOP);
            if (h.previousCounterCode !== pNext) {
              h.previousCounterCode = pNext;
              remappedRecords++;
            }
          }
          if (h.newCounterCode) {
            const nNext = normalizeCounterCode(h.newCounterCode, COUNTER_2_SHOP);
            if (h.newCounterCode !== nNext) {
              h.newCounterCode = nNext;
              remappedRecords++;
            }
          }
        }
      }
    }
    for (const p of erpStore.payments) {
      const next = normalizeCounterCode(p.counterCode, COUNTER_2_SHOP);
      if (p.counterCode !== next) {
        p.counterCode = next;
        remappedRecords++;
      }
    }
    for (const e of erpStore.expenses) {
      const next = normalizeCounterCode(e.counterCode, COUNTER_2_SHOP);
      if (e.counterCode !== next) {
        e.counterCode = next;
        remappedRecords++;
      }
    }
    for (const inc of erpStore.incomeVouchers) {
      const next = normalizeCounterCode(inc.counterCode, COUNTER_2_SHOP);
      if (inc.counterCode !== next) {
        inc.counterCode = next;
        remappedRecords++;
      }
    }
    for (const ap of erpStore.appointments) {
      if (ap.assignedCounterCode) {
        const next = normalizeCounterCode(ap.assignedCounterCode, COUNTER_2_SHOP);
        if (ap.assignedCounterCode !== next) {
          ap.assignedCounterCode = next;
          remappedRecords++;
        }
      }
    }
    for (const svc of erpStore.services) {
      if (Array.isArray(svc.automationRules)) {
        for (const r of svc.automationRules) {
          if (r.actionType === 'ASSIGN_COUNTER' && r.actionParam) {
            const next = normalizeCounterCode(r.actionParam, COUNTER_2_SHOP);
            if (r.actionParam !== next) {
              r.actionParam = next;
              remappedRecords++;
            }
          }
        }
      }
    }
  }

  // 3. Remap Phase03Store daily cash closings & consolidate counters list
  if (phase03Store) {
    for (const dcc of phase03Store.dailyCashClosings) {
      const next = normalizeCounterCode(dcc.counterCode, COUNTER_2_SHOP);
      if (dcc.counterCode !== next) {
        dcc.counterCode = next;
        remappedRecords++;
      }
    }
    const existingKiosk = phase03Store.counters.find(
      (c) => normalizeCounterCode(c.counterCode, COUNTER_2_SHOP) === COUNTER_1_KIOSK
    );
    const existingShop = phase03Store.counters.find(
      (c) => normalizeCounterCode(c.counterCode, COUNTER_2_SHOP) === COUNTER_2_SHOP
    );
    phase03Store.counters = [
      {
        id: 1,
        branchId: 1,
        counterCode: COUNTER_1_KIOSK,
        name: 'Counter 1 – Kiosk Banking / PNB CSP',
        assignedUserId: existingKiosk?.assignedUserId || 'MC2627110001',
        status: 'active',
      },
      {
        id: 2,
        branchId: 1,
        counterCode: COUNTER_2_SHOP,
        name: 'Counter 2 – Shop Cash Drawer',
        assignedUserId: existingShop?.assignedUserId || 'MC2627110002',
        status: 'active',
      },
    ];
  }

  // 4. Transfer any non-zero GL 1002 & GL 1003 balances into GL 1001 via idempotent balanced JV
  const transferKey = 'migration:counter-consolidation:gl-transfer';
  let existingJv = financeStore.vouchers.find((v) => v.idempotencyKey === transferKey);
  const bal1002 = round2(financeStore.getAccountBalance('1002', 'ENT-MAIN'));
  const bal1003 = round2(financeStore.getAccountBalance('1003', 'ENT-MAIN'));

  let transferredGl1002 = 0;
  let transferredGl1003 = 0;

  if (!existingJv && (Math.abs(bal1002) >= 0.01 || Math.abs(bal1003) >= 0.01)) {
    const lines: Array<{
      accountCode: string;
      debitAmount: number;
      creditAmount: number;
      description: string;
    }> = [];
    let netTo1001 = 0;

    if (Math.abs(bal1002) >= 0.01) {
      transferredGl1002 = bal1002;
      netTo1001 = round2(netTo1001 + bal1002);
      if (bal1002 > 0) {
        lines.push({
          accountCode: '1002',
          debitAmount: 0,
          creditAmount: bal1002,
          description: 'Consolidate legacy GL 1002 balance to GL 1001 (COUNTER-2)',
        });
      } else {
        lines.push({
          accountCode: '1002',
          debitAmount: Math.abs(bal1002),
          creditAmount: 0,
          description: 'Clear negative legacy GL 1002 balance to GL 1001 (COUNTER-2)',
        });
      }
    }

    if (Math.abs(bal1003) >= 0.01) {
      transferredGl1003 = bal1003;
      netTo1001 = round2(netTo1001 + bal1003);
      if (bal1003 > 0) {
        lines.push({
          accountCode: '1003',
          debitAmount: 0,
          creditAmount: bal1003,
          description: 'Consolidate legacy GL 1003 Petty Cash balance to GL 1001 (COUNTER-2)',
        });
      } else {
        lines.push({
          accountCode: '1003',
          debitAmount: Math.abs(bal1003),
          creditAmount: 0,
          description: 'Clear negative legacy GL 1003 balance to GL 1001 (COUNTER-2)',
        });
      }
    }

    if (Math.abs(netTo1001) >= 0.01) {
      if (netTo1001 > 0) {
        lines.unshift({
          accountCode: '1001',
          debitAmount: netTo1001,
          creditAmount: 0,
          description: 'Consolidated Shop Cash Drawer (COUNTER-2) transfer-in',
        });
      } else {
        lines.push({
          accountCode: '1001',
          debitAmount: 0,
          creditAmount: Math.abs(netTo1001),
          description: 'Consolidated Shop Cash Drawer (COUNTER-2) net adjustment',
        });
      }
    }

    if (lines.length >= 2) {
      const todayIso = new Date().toISOString().slice(0, 10);
      existingJv = financeStore.postSystemVoucher({
        idempotencyKey: transferKey,
        entityCode: 'ENT-MAIN',
        costCenter: 'TREASURY',
        voucherDate: todayIso,
        voucherType: 'Journal',
        referenceType: 'COUNTER_CONSOLIDATION_MIGRATION',
        referenceId: COUNTER_2_SHOP,
        narration: 'One-time idempotent consolidation of legacy cash drawers (GL 1002 & GL 1003) into COUNTER-2 (GL 1001)',
        createdBy: actorUserId,
        approvedBy: actorUserId,
        allowClosedPeriodOverride: true,
        lines,
      });
    }
  }

  // 5. Mark GL 1002 & 1003 inactive/archived and rename GL 1001 cleanly
  for (const acc of financeStore.chartOfAccounts) {
    if (acc.accountCode === '1001') {
      acc.accountName = 'Cash Drawer — COUNTER-2 (Shop)';
      acc.status = 'active';
    } else if (acc.accountCode === '1002' || acc.accountCode === '1003') {
      acc.status = 'archived';
    }
  }

  // 6. Consolidate FinanceStore cashCounters strictly to COUNTER-1 and COUNTER-2
  const existingCsp = financeStore.cashCounters.find((c) => c.isCspCounter || normalizeCounterCode(c.counterCode, COUNTER_2_SHOP) === COUNTER_1_KIOSK);
  const existingShopCounters = financeStore.cashCounters.filter((c) => !c.isCspCounter && normalizeCounterCode(c.counterCode, COUNTER_2_SHOP) === COUNTER_2_SHOP);
  const shopOpeningSum = round2(
    existingShopCounters.reduce((sum, c) => sum + Number(c.openingBalance || 0), 0)
  );

  financeStore.cashCounters = [
    {
      counterCode: COUNTER_1_KIOSK,
      counterName: 'COUNTER-1 · Kiosk Banking / PNB CSP (Isolated)',
      entityCode: 'ENT-PNB-CSP',
      custodianUserId: existingCsp?.custodianUserId || 'MC2627110001',
      coaAccountCode: 'ISOLATED-CSP',
      openingBalance: round2(Number(existingCsp?.openingBalance || 0)),
      currentBalance: round2(Number(existingCsp?.currentBalance || 0)),
      isCspCounter: true,
      status: 'Open',
    },
    {
      counterCode: COUNTER_2_SHOP,
      counterName: 'COUNTER-2 · Shop Cash Drawer (GL 1001)',
      entityCode: 'ENT-MAIN',
      custodianUserId: existingShopCounters[0]?.custodianUserId || 'MC2627110002',
      coaAccountCode: '1001',
      openingBalance: shopOpeningSum,
      currentBalance: 0,
      isCspCounter: false,
      status: 'Open',
    },
  ];
  financeStore.recomputeCounterBalances();

  return {
    transferredGl1002,
    transferredGl1003,
    transferVoucherNo: existingJv?.voucherNo ?? null,
    remappedRecords,
  };
}
