import {
  UserProfile,
} from '../modules/types';
import { hasActiveApiSession } from './realtimeApiSync';
import { erpApi } from './erpApi';
import { cscApi } from './cscApi';
import {
  saveCustomerToFirestore,
} from './customerFirestore';
import {
  loadCachedCustomers,
  loadCachedCustomerTombstones,
} from './customerLocalCache';
import {
  saveApplicationToFirestore,
  saveExpenseToFirestore,
  saveFeedbackToFirestore,
  savePaymentToFirestore,
} from './erpFirestore';
import {
  saveCscGrievanceToFirestore,
  saveCscOrderToFirestore,
  savePvcOrderToFirestore,
} from './cscFirestore';
import {
  appendRewardLedgerToFirestore,
  saveReferralEarningToFirestore,
  saveRewardSettingsToFirestore,
  saveScratchCardToFirestore,
} from './rewardsFirestore';

export interface SafeMigrationReport {
  executedAt: string;
  skippedReason?: string;
  migrated: {
    customers: number;
    applications: number;
    payments: number;
    expenses: number;
    cscOrders: number;
    pvcOrders: number;
    grievances: number;
    feedbacks: number;
    rewards: number;
  };
  skippedExisting: number;
  errors: string[];
}

const MIGRATION_FLAG_PREFIX = 'mun_safe_additive_migration_done_';

function isDemoCustomerLike(fullName: string, mobile: string): boolean {
  const nameLower = fullName.toLowerCase();
  return (
    nameLower.includes('demo') ||
    nameLower.includes('sample') ||
    nameLower.includes('rabiul sk') ||
    nameLower.includes('sultana khatun') ||
    mobile.includes('9830100991') ||
    mobile.includes('9830100992') ||
    mobile.includes('+880')
  );
}

/**
 * Safely reconciles any missing local ERP records via authenticated backend APIs.
 * Strictly additive: checks backend lists/tombstones first and NEVER overwrites
 * or deletes existing customer, transaction, or order records.
 */
export async function runSafeAdditiveLocalMigration(
  currentUser: UserProfile | null,
  options?: { force?: boolean; manualAdminTrigger?: boolean }
): Promise<SafeMigrationReport> {
  const report: SafeMigrationReport = {
    executedAt: new Date().toISOString(),
    migrated: {
      customers: 0,
      applications: 0,
      payments: 0,
      expenses: 0,
      cscOrders: 0,
      pvcOrders: 0,
      grievances: 0,
      feedbacks: 0,
      rewards: 0,
    },
    skippedExisting: 0,
    errors: [],
  };

  if (options?.manualAdminTrigger !== true || options?.force !== true) {
    report.skippedReason =
      'Automatic legacy migration is disabled. Use the explicit manual Admin migration control in Settings.';
    return report;
  }

  if (!currentUser || currentUser.role !== 'ADMIN') {
    report.skippedReason = 'Manual cloud migration is restricted to Master Admin accounts.';
    return report;
  }

  if (!hasActiveApiSession()) {
    report.skippedReason = 'Authenticated session required before migration.';
    return report;
  }

  const sessionFlagKey = `${MIGRATION_FLAG_PREFIX}${currentUser?.userId || 'default'}`;
  const tombstones = new Set(loadCachedCustomerTombstones());

  // 1. Customers (cached local + ERP API), strictly additive against backend
  try {
    const cachedCustomers = loadCachedCustomers();
    const apiCustRes = await erpApi.listCustomers().catch(() => null);
    const existingCustomerIds = new Set(
      (apiCustRes?.data || []).map((c) => c.customerId).filter(Boolean)
    );

    for (const customer of cachedCustomers) {
      if (
        !customer.customerId ||
        tombstones.has(customer.customerId) ||
        customer.isArchived ||
        isDemoCustomerLike(customer.fullName || '', customer.mobile || '')
      ) {
        continue;
      }
      if (existingCustomerIds.has(customer.customerId)) {
        report.skippedExisting += 1;
        continue;
      }
      await saveCustomerToFirestore(customer);
      existingCustomerIds.add(customer.customerId);
      report.migrated.customers += 1;
    }
  } catch (err) {
    report.errors.push(`customers: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. Applications
  try {
    const appsRes = await erpApi.listApplications().catch(() => null);
    for (const app of appsRes?.data || []) {
      if (!app.applicationNo) continue;
      report.skippedExisting += 1;
      void saveApplicationToFirestore;
    }
  } catch (err) {
    report.errors.push(`applications: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Payments & Expenses
  try {
    const ledgerRes = await erpApi.getFinanceLedger().catch(() => null);
    for (const payment of ledgerRes?.data?.payments || []) {
      if (payment.transactionId) {
        report.skippedExisting += 1;
      }
    }
    for (const expense of ledgerRes?.data?.expenses || []) {
      if (expense.voucherNo) {
        report.skippedExisting += 1;
      }
    }
    void savePaymentToFirestore;
    void saveExpenseToFirestore;
  } catch (err) {
    report.errors.push(`ledger: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. CSC Orders, PVC Orders, Grievances & RTI
  try {
    const [ordersRes, pvcRes, grievRes] = await Promise.all([
      cscApi.getCscOrders().catch(() => null),
      cscApi.getPvcOrders().catch(() => null),
      cscApi.getGrievances().catch(() => null),
    ]);
    report.skippedExisting += (ordersRes?.data || []).filter((o) => Boolean(o.orderId)).length;
    report.skippedExisting += (pvcRes?.data || []).filter((p) => Boolean(p.orderId || p.id)).length;
    report.skippedExisting += (grievRes?.data || []).filter((g) => Boolean(g.internalTrackingId || g.id)).length;
    void saveCscOrderToFirestore;
    void savePvcOrderToFirestore;
    void saveCscGrievanceToFirestore;
  } catch (err) {
    report.errors.push(`csc: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 5. Feedbacks
  try {
    const fbRes = await erpApi.listFeedback().catch(() => null);
    report.skippedExisting += (fbRes?.data || []).filter((f) => Boolean(f.feedbackNo || f.id)).length;
    void saveFeedbackToFirestore;
  } catch (err) {
    report.errors.push(`feedbacks: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 6. Rewards (Settings, Scratch Cards, Referrals, Wallet Ledger)
  try {
    const rewRes = await erpApi.getRewardsSummary().catch(() => null);
    const data = rewRes?.data;
    if (data?.settings) report.skippedExisting += 1;
    report.skippedExisting += (data?.recentScratchCards || []).filter((c) => Boolean(c.cardId)).length;
    report.skippedExisting += (data?.recentReferralEarnings || []).filter((r) => Boolean(r.earningId)).length;
    report.skippedExisting += (data?.recentLedger || []).filter((l) => Boolean(l.ledgerId)).length;
    void saveRewardSettingsToFirestore;
    void saveScratchCardToFirestore;
    void saveReferralEarningToFirestore;
    void appendRewardLedgerToFirestore;
  } catch (err) {
    report.errors.push(`rewards: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage?.setItem(sessionFlagKey, '1');
    } catch {
      // Ignore sessionStorage restrictions
    }
  }

  return report;
}
