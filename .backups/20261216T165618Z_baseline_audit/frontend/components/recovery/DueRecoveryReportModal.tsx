import React, { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Download,
  FileSpreadsheet,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  ALL_FOLLOW_UP_STATUSES,
  type ReportFilterBucket,
  type ReportSortMode,
} from '../../../shared/paymentRecovery';
import { formatCurrency } from '../../services/apiClient';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import {
  paymentRecoveryApi,
  type RecoveryReportResponse,
} from '../../services/paymentRecoveryApi';
import type { UserProfile } from '../../modules/types';
import { Button } from '../Button';
import { PaymentCorrectionModal } from './PaymentCorrectionModal';

interface DueRecoveryReportModalProps {
  currentUser: UserProfile;
  initialBucket?: ReportFilterBucket;
  onOpenCustomerProfile?: (customerId: string) => void;
  onClose: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const BUCKET_OPTIONS: Array<{ value: ReportFilterBucket; label: string }> = [
  { value: 'all', label: 'All Applications' },
  { value: 'due_customers', label: 'All Outstanding Due' },
  { value: 'today', label: 'Today' },
  { value: 'tomorrow', label: 'Tomorrow' },
  { value: 'next_7_days', label: 'Due This Week (0–7 Days)' },
  { value: 'next_15_days', label: 'Next 15 Days' },
  { value: 'next_30_days', label: 'Next 30 Days' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'due', label: 'Due (₹0 Paid)' },
  { value: 'partial_paid', label: 'Partial Paid' },
  { value: 'fully_paid', label: 'Fully Paid' },
  { value: 'promised_pending', label: 'Promised Pending' },
  { value: 'followups_today', label: 'Follow-ups Today' },
  { value: 'followups_completed', label: 'Follow-ups Completed' },
  { value: 'no_response', label: 'No Response' },
  { value: 'disputed', label: 'Disputed' },
];

export const DueRecoveryReportModal: React.FC<DueRecoveryReportModalProps> = ({
  currentUser,
  initialBucket = 'all',
  onOpenCustomerProfile,
  onClose,
  onShowToast,
}) => {
  const [bucket, setBucket] = useState<ReportFilterBucket>(initialBucket);
  const [sortBy, setSortBy] = useState<ReportSortMode>('highest_due');
  const [followUpStatus, setFollowUpStatus] = useState('');
  const [assignedUser, setAssignedUser] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [runningReminders, setRunningReminders] = useState(false);
  const [exporting, setExporting] = useState<'excel' | 'pdf' | null>(null);
  const [report, setReport] = useState<RecoveryReportResponse | null>(null);
  const [selectedAppNo, setSelectedAppNo] = useState<string | null>(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    try {
      const res = await paymentRecoveryApi.getReport({
        bucket,
        sortBy,
        followUpStatus: followUpStatus || undefined,
        assignedUser: assignedUser || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        search: search || undefined,
      });
      setReport(res.data);
    } catch (err) {
      onShowToast('error', 'Failed to load recovery report', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [bucket, sortBy, followUpStatus, assignedUser, dateFrom, dateTo, search, onShowToast]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const handleRunReminders = async () => {
    setRunningReminders(true);
    try {
      const res = await paymentRecoveryApi.runReminders(false);
      onShowToast(
        'success',
        'Reminder engine completed',
        `${res.data.createdCount} new alerts · ${res.data.skippedDuplicates} duplicates prevented`
      );
      await loadReport();
    } catch (err) {
      onShowToast('error', 'Reminder sweep failed', extractFriendlyErrorMessage(err));
    } finally {
      setRunningReminders(false);
    }
  };

  const handleExport = async (format: 'excel' | 'pdf') => {
    setExporting(format);
    try {
      await paymentRecoveryApi.downloadExport(format, {
        bucket,
        sortBy,
        followUpStatus: followUpStatus || undefined,
        assignedUser: assignedUser || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        search: search || undefined,
      });
      onShowToast('success', `${format.toUpperCase()} exported`, 'Exported totals match displayed records.');
    } catch (err) {
      onShowToast('error', 'Export failed', extractFriendlyErrorMessage(err));
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-2 sm:p-5">
      <div className="w-full max-w-[1400px] max-h-[94vh] flex flex-col rounded-xl bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-b border-neutral-200 dark:border-neutral-800">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-neutral-950 dark:text-white">
              CUSTOMER DUE &amp; PAYMENT FOLLOW-UP REPORT
            </h2>
            <p className="text-[11px] text-neutral-500">
              Asia/Kolkata: {report?.todayKolkata || '—'} · Totals match displayed records &amp; exports
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && (
              <Button
                size="sm"
                variant="outline"
                disabled={runningReminders}
                icon={<Bell className="h-3.5 w-3.5" />}
                onClick={() => void handleRunReminders()}
              >
                {runningReminders ? 'Running...' : 'Run Reminders'}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={exporting !== null}
              icon={<FileSpreadsheet className="h-3.5 w-3.5" />}
              onClick={() => void handleExport('excel')}
            >
              Excel
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={exporting !== null}
              icon={<Download className="h-3.5 w-3.5" />}
              onClick={() => void handleExport('pdf')}
            >
              PDF
            </Button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-500 cursor-pointer"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Filters */}
        <div className="px-5 py-3 border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/60 space-y-2.5 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2">
            <div className="relative col-span-2 sm:col-span-2">
              <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-neutral-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search Customer, MCC, MCA, Mobile..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-xs"
              />
            </div>
            <select
              value={bucket}
              onChange={(e) => setBucket(e.target.value as ReportFilterBucket)}
              className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs"
            >
              {BUCKET_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <select
              value={followUpStatus}
              onChange={(e) => setFollowUpStatus(e.target.value)}
              className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs"
            >
              <option value="">All Follow-up Statuses</option>
              {ALL_FOLLOW_UP_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              value={assignedUser}
              onChange={(e) => setAssignedUser(e.target.value)}
              className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs"
            >
              <option value="">All Assigned Users</option>
              {(report?.assignableUsers || []).map((u) => (
                <option key={u.userId} value={u.userId}>
                  {u.fullName}
                </option>
              ))}
            </select>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as ReportSortMode)}
              className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs"
            >
              <option value="highest_due">Sort: Highest Due</option>
              <option value="oldest_due">Sort: Oldest Due</option>
              <option value="nearest_promise">Sort: Nearest Promise</option>
              <option value="most_overdue">Sort: Most Overdue</option>
              <option value="next_follow_up">Sort: Next Follow-up</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-neutral-500">Custom Range:</span>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2 py-1 text-[11px]"
            />
            <span className="text-neutral-400">to</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2 py-1 text-[11px]"
            />
            {(dateFrom || dateTo || followUpStatus || assignedUser || search) && (
              <button
                type="button"
                onClick={() => {
                  setDateFrom('');
                  setDateTo('');
                  setFollowUpStatus('');
                  setAssignedUser('');
                  setSearch('');
                }}
                className="text-[11px] text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Reset filters
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadReport()}
              className="ml-auto inline-flex items-center gap-1 text-[11px] text-neutral-600 dark:text-neutral-400 hover:text-neutral-950 dark:hover:text-white cursor-pointer"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* Totals Strip */}
        {report && (
          <div className="px-5 py-2 border-b border-neutral-200 dark:border-neutral-800 flex flex-wrap gap-5 text-xs font-mono bg-white dark:bg-neutral-900">
            <span>Records: <strong>{report.totals.count}</strong></span>
            <span>Total Payable: <strong>{formatCurrency(report.totals.totalPayable)}</strong></span>
            <span className="text-emerald-700 dark:text-emerald-400">Cumulative Paid: <strong>{formatCurrency(report.totals.cumulativePaid)}</strong></span>
            <span className="text-red-700 dark:text-red-400">Remaining Due: <strong>{formatCurrency(report.totals.remainingDue)}</strong></span>
          </div>
        )}

        {/* Data Table (All 15 Required Columns) */}
        <div className="flex-1 overflow-auto">
          <table className="w-full text-left border-collapse text-xs min-w-[1250px]">
            <thead className="sticky top-0 bg-neutral-100 dark:bg-neutral-800 text-[11px] uppercase tracking-wide text-neutral-600 dark:text-neutral-300">
              <tr>
                <th className="px-3 py-2.5">Customer Name</th>
                <th className="px-3 py-2.5">Customer ID</th>
                <th className="px-3 py-2.5">Mobile</th>
                <th className="px-3 py-2.5">Application ID</th>
                <th className="px-3 py-2.5 text-right">Payable</th>
                <th className="px-3 py-2.5 text-right">Paid</th>
                <th className="px-3 py-2.5 text-right">Due</th>
                <th className="px-3 py-2.5">Payment Status</th>
                <th className="px-3 py-2.5">Promised Date</th>
                <th className="px-3 py-2.5 text-right">Days Left</th>
                <th className="px-3 py-2.5 text-right">Overdue</th>
                <th className="px-3 py-2.5">Last Follow-up</th>
                <th className="px-3 py-2.5">Next Follow-up</th>
                <th className="px-3 py-2.5">Follow-up Status</th>
                <th className="px-3 py-2.5">Assigned</th>
                <th className="px-3 py-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {loading ? (
                <tr>
                  <td colSpan={16} className="p-8 text-center text-neutral-500">
                    Loading live report...
                  </td>
                </tr>
              ) : !report || report.rows.length === 0 ? (
                <tr>
                  <td colSpan={16} className="p-8 text-center text-neutral-500">
                    No matching records found for selected filters.
                  </td>
                </tr>
              ) : (
                report.rows.map((r) => (
                  <tr key={r.applicationNo} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/40">
                    <td className="px-3 py-2 font-medium">
                      {onOpenCustomerProfile ? (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenCustomerProfile(r.customerId);
                          }}
                          className="text-blue-700 dark:text-blue-400 hover:underline cursor-pointer text-left"
                        >
                          {r.customerName}
                        </button>
                      ) : (
                        r.customerName
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono">{r.customerId}</td>
                    <td className="px-3 py-2 font-mono">{r.mobileNumber || '—'}</td>
                    <td className="px-3 py-2 font-mono font-semibold">{r.applicationNo}</td>
                    <td className="px-3 py-2 font-mono text-right">{formatCurrency(r.totalPayable)}</td>
                    <td className="px-3 py-2 font-mono text-right text-emerald-700 dark:text-emerald-400">
                      {formatCurrency(r.cumulativePaid)}
                    </td>
                    <td className="px-3 py-2 font-mono text-right font-bold text-red-700 dark:text-red-400">
                      {formatCurrency(r.remainingDue)}
                    </td>
                    <td className="px-3 py-2 font-semibold">{r.paymentStatusDisplay || r.paymentStatus}</td>
                    <td className="px-3 py-2 font-mono">{r.promisedPaymentDate || '—'}</td>
                    <td className="px-3 py-2 font-mono text-right">{r.daysRemaining ?? '—'}</td>
                    <td className={`px-3 py-2 font-mono text-right ${r.daysOverdue > 0 ? 'font-bold text-red-600' : ''}`}>
                      {r.daysOverdue > 0 ? `${r.daysOverdue}d` : '0'}
                    </td>
                    <td className="px-3 py-2 font-mono">{r.lastFollowUpDate || '—'}</td>
                    <td className="px-3 py-2 font-mono">{r.nextFollowUpDate || '—'}</td>
                    <td className="px-3 py-2">{r.followUpStatus}</td>
                    <td className="px-3 py-2">{r.assignedUserName || '—'}</td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<ShieldCheck className="h-3.5 w-3.5" />}
                        onClick={() => setSelectedAppNo(r.applicationNo)}
                      >
                        Manage
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedAppNo && (
        <PaymentCorrectionModal
          applicationNo={selectedAppNo}
          currentUser={currentUser}
          assignableUsers={report?.assignableUsers || []}
          onClose={() => setSelectedAppNo(null)}
          onUpdated={() => {
            void loadReport();
          }}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
