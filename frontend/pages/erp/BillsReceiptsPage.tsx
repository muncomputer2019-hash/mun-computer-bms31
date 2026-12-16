import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileText, Printer, Receipt, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import {
  ErpApplicationItem,
  ErpPaymentItem,
  UserProfile,
} from '../../modules/types';
import { erpApi } from '../../services/erpApi';
import {
  subscribeApplicationsFromFirestore,
  subscribePaymentsFromFirestore,
} from '../../services/erpFirestore';
import { useCloudSync } from '../../services/cloudSync';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { formatCurrency, paginateArray } from '../../services/apiClient';
import { formatDateIST, formatIndianMobile } from '../../services/formatters';
import { Button } from '../../components/Button';
import { Pagination } from '../../components/Pagination';
import { ApplicationProfileView } from './ApplicationProfileView';
import { PaymentCorrectionModal } from '../../components/recovery/PaymentCorrectionModal';
import { DueRecoveryReportModal } from '../../components/recovery/DueRecoveryReportModal';
import {
  BillFilterKind,
  BillOrReceiptRow,
  buildUnifiedBillAndReceiptRows,
} from '../../../shared/billsDedupe';

interface BillsReceiptsPageProps {
  currentUser: UserProfile;
  onOpenApplicationBill?: (appNo: string) => void;
  onOpenCustomerProfile?: (customerId: string) => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const BillsReceiptsPage: React.FC<BillsReceiptsPageProps> = ({
  currentUser,
  onOpenCustomerProfile,
  onShowToast,
}) => {
  const cloudSync = useCloudSync();
  const [apiApplications, setApiApplications] = useState<ErpApplicationItem[]>([]);
  const [fsApplications, setFsApplications] = useState<ErpApplicationItem[]>([]);
  const [apiPayments, setApiPayments] = useState<ErpPaymentItem[]>([]);
  const [fsPayments, setFsPayments] = useState<ErpPaymentItem[]>([]);
  const [deletedAppNos, setDeletedAppNos] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  const [query, setQuery] = useState('');
  const [filterKind, setFilterKind] = useState<BillFilterKind>('all');
  const [page, setPage] = useState(1);
  const [printAppNo, setPrintAppNo] = useState<string | null>(null);
  const [printInitialTab, setPrintInitialTab] = useState<'print' | 'overview'>('print');
  const [recoveryAppNo, setRecoveryAppNo] = useState<string | null>(null);
  const [showRecoveryReport, setShowRecoveryReport] = useState(false);

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [appsRes, payRes, tombRes] = await Promise.all([
        erpApi.listApplications(),
        erpApi.getFinanceLedger(),
        erpApi.getTombstones().catch(() => null),
      ]);
      setApiApplications(appsRes.data || []);
      setApiPayments(payRes.data.payments || []);
      if (tombRes?.data?.deletedApplicationNos) {
        setDeletedAppNos((prev) => Array.from(new Set([...prev, ...tombRes.data.deletedApplicationNos])));
      }
    } catch (err) {
      onShowToast('error', 'Failed to load Bills & Receipts', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onShowToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (!activeSessionUid) {
      setFsApplications([]);
      setFsPayments([]);
      return;
    }
    const accessOpts = {
      role: currentUser.role,
      status: currentUser.status,
      uid: activeSessionUid,
    };
    const unsubApps = subscribeApplicationsFromFirestore(
      (docs) => setFsApplications(docs),
      (err) => onShowToast('error', 'Applications Sync Error', extractFriendlyErrorMessage(err)),
      accessOpts
    );
    const unsubPay = subscribePaymentsFromFirestore(
      (docs) => setFsPayments(docs),
      (err) => onShowToast('error', 'Receipts Sync Error', extractFriendlyErrorMessage(err)),
      accessOpts
    );
    return () => {
      unsubApps();
      unsubPay();
    };
  }, [activeSessionUid, currentUser.role, currentUser.status, onShowToast]);

  const mergedApplications = useMemo(() => {
    const deletedSet = new Set(deletedAppNos);
    const byId = new Map<string, ErpApplicationItem>();
    for (const a of fsApplications) {
      if (deletedSet.has(a.applicationNo) || a.archivedAt) continue;
      byId.set(a.applicationNo, a);
    }
    for (const a of apiApplications) {
      if (deletedSet.has(a.applicationNo) || a.archivedAt) continue;
      const fsMatch = byId.get(a.applicationNo);
      if (!fsMatch) {
        byId.set(a.applicationNo, a);
        continue;
      }
      const fsTs = Date.parse(fsMatch.updatedAt || fsMatch.createdAt || '') || 0;
      const apiTs = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      byId.set(a.applicationNo, fsTs > apiTs ? fsMatch : a);
    }
    return Array.from(byId.values());
  }, [apiApplications, fsApplications, deletedAppNos]);

  const mergedPayments = useMemo(() => {
    const deletedSet = new Set(deletedAppNos);
    const byId = new Map<string, ErpPaymentItem>();
    for (const p of apiPayments) {
      if (p.applicationNo && deletedSet.has(p.applicationNo)) continue;
      byId.set(p.transactionId || p.receiptNo, p);
    }
    for (const p of fsPayments) {
      if (p.applicationNo && deletedSet.has(p.applicationNo)) continue;
      byId.set(p.transactionId || p.receiptNo, p);
    }
    return Array.from(byId.values());
  }, [apiPayments, fsPayments, deletedAppNos]);

  const unifiedRows = useMemo<BillOrReceiptRow[]>(
    () =>
      buildUnifiedBillAndReceiptRows({
        applications: mergedApplications,
        payments: mergedPayments,
        filterKind,
        query,
      }),
    [mergedApplications, mergedPayments, filterKind, query]
  );

  const paginated = useMemo(() => paginateArray(unifiedRows, page, 12), [unifiedRows, page]);

  const summary = useMemo(() => {
    const billsCount = mergedApplications.length;
    const appNoSet = new Set<string>();
    let dueCount = 0;
    let totalDueAmount = 0;
    for (const a of mergedApplications) {
      appNoSet.add(a.applicationNo);
      const due = Math.max(0, Number(a.financialSummary?.balanceDue ?? 0));
      if (due > 0) {
        dueCount += 1;
        totalDueAmount += due;
      }
    }
    let receiptsCount = 0;
    let orphanReceiptCount = 0;
    for (const p of mergedPayments) {
      if (p.applicationNo) {
        receiptsCount += 1;
        if (!appNoSet.has(p.applicationNo)) {
          orphanReceiptCount += 1;
        }
      } else {
        orphanReceiptCount += 1;
      }
    }
    const allCount = billsCount + orphanReceiptCount;
    return { allCount, billsCount, receiptsCount, dueCount, totalDueAmount };
  }, [mergedApplications, mergedPayments]);

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-neutral-950 dark:text-white flex items-center gap-2">
            <Receipt className="h-5 w-5" />
            Customer Bills &amp; Payment Receipts
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
            Find any Customer Bill, Acknowledgement (MCA), or MCR Payment Receipt immediately by Customer Name, MCC ID, or Application / Receipt No.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={() => setShowRecoveryReport(true)}
            icon={<ShieldCheck className="h-3.5 w-3.5" />}
          >
            Due &amp; Recovery Report
          </Button>
          <Button
            size="sm"
            variant="outline"
            loading={loading}
            onClick={() => void loadData()}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            Refresh Bills
          </Button>
        </div>
      </div>

      {/* Quick KPI Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Customer Service Bills (MCA)</div>
          <div className="mt-1.5 text-xl font-bold font-mono">{summary.billsCount}</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Issued Payment Receipts (MCR)</div>
          <div className="mt-1.5 text-xl font-bold font-mono">{summary.receiptsCount}</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Applications With Balance Due ({summary.dueCount})</div>
          <div className="mt-1.5 text-xl font-bold font-mono text-amber-700 dark:text-amber-400">
            {formatCurrency(summary.totalDueAmount)}
          </div>
        </div>
      </div>

      {/* Search & Filter Bar */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-lg">
          <Search className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Search Customer Name, MCC ID, Application No (MCA...), or Receipt No (MCR...)..."
            className="w-full h-9 pl-9 pr-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md focus:outline-none focus:border-neutral-950 dark:focus:border-white"
          />
        </div>

        <div className="flex flex-wrap gap-1.5 text-xs">
          {(
            [
              ['all', `All (${summary.allCount})`],
              ['bills', `Service Bills (${summary.billsCount})`],
              ['receipts', `Payment Receipts (${summary.receiptsCount})`],
              ['due', `Balance Due (${summary.dueCount})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setFilterKind(key);
                setPage(1);
              }}
              className={`px-3 py-1.5 rounded border font-medium cursor-pointer ${
                filterKind === key
                  ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                  : 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Bills & Receipts List */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
        <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
          {loading && unifiedRows.length === 0 ? (
            <div className="p-8 text-center text-xs text-neutral-500">
              Loading customer bills &amp; receipts...
            </div>
          ) : paginated.items.length === 0 ? (
            <div className="p-8 text-center text-xs text-neutral-500">
              No matching bills or receipts found. Create an application or clear your search filter.
            </div>
          ) : (
            paginated.items.map((row) => (
              <div
                key={row.rowKey}
                className="p-3.5 sm:px-5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-neutral-50 dark:hover:bg-neutral-800/40 transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold ${
                        row.kind === 'BILL'
                          ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                          : 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                      }`}
                    >
                      {row.kind === 'BILL' ? (
                        <FileText className="h-3 w-3" />
                      ) : (
                        <Receipt className="h-3 w-3" />
                      )}
                      {row.kind === 'BILL' ? 'Customer Bill' : 'MCR Receipt'}
                    </span>
                    <span className="font-mono text-xs font-bold text-neutral-950 dark:text-white">
                      {row.primaryNo}
                    </span>
                    {row.kind === 'RECEIPT' && (
                      <span className="font-mono text-[11px] text-neutral-500">
                        · App: {row.applicationNo}
                      </span>
                    )}
                    <span className="text-[11px] text-neutral-500 font-mono">
                      · {formatDateIST(row.dateIso)}
                    </span>
                  </div>

                  <div className="text-xs text-neutral-800 dark:text-neutral-200">
                    {onOpenCustomerProfile && row.customerId ? (
                      <button
                        type="button"
                        onClick={() => onOpenCustomerProfile(row.customerId)}
                        className="font-semibold text-blue-800 dark:text-blue-400 hover:underline cursor-pointer text-left"
                      >
                        {row.customerName}{' '}
                        <span className="font-mono text-neutral-600 dark:text-neutral-300">({row.customerId})</span>
                      </button>
                    ) : (
                      <>
                        <span className="font-semibold">{row.customerName}</span>{' '}
                        <span className="font-mono text-neutral-500">({row.customerId})</span>
                      </>
                    )}
                    {row.mobile && (
                      <span className="ml-2 font-mono text-neutral-600 dark:text-neutral-400">
                        {formatIndianMobile(row.mobile)}
                      </span>
                    )}
                  </div>

                  <div className="text-[11px] text-neutral-500">
                    {row.serviceName} · {row.statusLabel}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between lg:justify-end gap-3 shrink-0">
                  <div className="text-left lg:text-right font-mono text-xs tabular-nums">
                    <div className="font-bold text-neutral-950 dark:text-white">
                      {row.kind === 'RECEIPT'
                        ? `Paid ${formatCurrency(row.paidAmount)}`
                        : `Net Payable ${formatCurrency(row.totalAmount)}`}
                    </div>
                    {row.discountAmount > 0 && (
                      <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                        Sub {formatCurrency(row.subtotalAmount)} − Disc {formatCurrency(row.discountAmount)}
                        {row.discountType === 'PERCENT' && row.discountValue ? ` (${row.discountValue}%)` : ''}
                        {row.discountReason ? ` · ${row.discountReason}` : ''}
                      </div>
                    )}
                    <div className="text-[11px] text-neutral-500">
                      {row.kind === 'RECEIPT'
                        ? `Bill Net ${formatCurrency(row.totalAmount)}`
                        : `Paid ${formatCurrency(row.paidAmount)}`}
                      {row.balanceDue > 0 ? ` · Due ${formatCurrency(row.balanceDue)}` : ' · Settled'}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<Printer className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setPrintInitialTab('print');
                        setPrintAppNo(row.applicationNo);
                      }}
                    >
                      View / Print Bill
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      icon={<ShieldCheck className="h-3.5 w-3.5" />}
                      onClick={() => setRecoveryAppNo(row.applicationNo)}
                    >
                      {currentUser.role === 'ADMIN' ? 'Correct / Recovery' : 'Recovery'}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setPrintInitialTab('overview');
                        setPrintAppNo(row.applicationNo);
                      }}
                    >
                      Details
                    </Button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <Pagination
          pagination={paginated.pagination}
          onPageChange={setPage}
        />
      </div>

      {printAppNo && (
        <ApplicationProfileView
          applicationNo={printAppNo}
          currentUser={currentUser}
          initialTab={printInitialTab}
          onOpenCustomerProfile={onOpenCustomerProfile}
          onClose={() => setPrintAppNo(null)}
          onUpdated={loadData}
          onShowToast={onShowToast}
        />
      )}

      {recoveryAppNo && (
        <PaymentCorrectionModal
          applicationNo={recoveryAppNo}
          currentUser={currentUser}
          onClose={() => setRecoveryAppNo(null)}
          onUpdated={() => {
            void loadData();
          }}
          onShowToast={onShowToast}
        />
      )}

      {showRecoveryReport && (
        <DueRecoveryReportModal
          currentUser={currentUser}
          onOpenCustomerProfile={onOpenCustomerProfile}
          onClose={() => {
            setShowRecoveryReport(false);
            void loadData();
          }}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
