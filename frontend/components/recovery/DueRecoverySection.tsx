import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CalendarClock,
  CheckCircle2,
  Clock,
  HelpCircle,
  IndianRupee,
  PhoneOff,
  ShieldAlert,
  Users,
} from 'lucide-react';
import type { ReportFilterBucket } from '../../../shared/paymentRecovery';
import { formatCurrency } from '../../services/apiClient';
import {
  paymentRecoveryApi,
  type RecoverySummaryResponse,
} from '../../services/paymentRecoveryApi';
import type { UserProfile } from '../../modules/types';
import { DueRecoveryReportModal } from './DueRecoveryReportModal';

interface DueRecoverySectionProps {
  currentUser: UserProfile;
  onOpenCustomerProfile?: (customerId: string) => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const DueRecoverySection: React.FC<DueRecoverySectionProps> = ({
  currentUser,
  onOpenCustomerProfile,
  onShowToast,
}) => {
  const [summary, setSummary] = useState<RecoverySummaryResponse | null>(null);
  const [reportBucket, setReportBucket] = useState<ReportFilterBucket | null>(null);

  const loadSummary = useCallback(async () => {
    try {
      const res = await paymentRecoveryApi.getSummary();
      setSummary(res.data);
    } catch {
      // Quietly skip if user lacks session/read access
    }
  }, []);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  if (!summary) return null;

  const cards: Array<{
    key: ReportFilterBucket;
    label: string;
    value: string | number;
    tone: string;
    icon: React.ReactNode;
  }> = [
    {
      key: 'due_customers',
      label: 'Total Outstanding Amount',
      value: formatCurrency(summary.totalOutstandingAmount),
      tone: 'text-red-700 dark:text-red-400',
      icon: <IndianRupee className="h-4 w-4 text-red-600 dark:text-red-400" />,
    },
    {
      key: 'due_customers',
      label: 'Total Due Customers',
      value: summary.totalDueCustomers,
      tone: 'text-neutral-950 dark:text-white',
      icon: <Users className="h-4 w-4 text-neutral-600 dark:text-neutral-400" />,
    },
    {
      key: 'today',
      label: 'Due Today',
      value: summary.dueToday,
      tone: 'text-amber-700 dark:text-amber-400',
      icon: <Clock className="h-4 w-4 text-amber-600 dark:text-amber-400" />,
    },
    {
      key: 'next_7_days',
      label: 'Due This Week',
      value: summary.dueThisWeek ?? 0,
      tone: 'text-indigo-700 dark:text-indigo-400',
      icon: <CalendarClock className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />,
    },
    {
      key: 'next_30_days',
      label: 'Upcoming Payments',
      value: summary.upcomingPayments,
      tone: 'text-blue-700 dark:text-blue-400',
      icon: <CalendarClock className="h-4 w-4 text-blue-600 dark:text-blue-400" />,
    },
    {
      key: 'overdue',
      label: 'Overdue Payments',
      value: summary.overduePayments,
      tone: 'text-red-700 dark:text-red-400',
      icon: <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400" />,
    },
    {
      key: 'promised_pending',
      label: 'Promised Payments Pending',
      value: summary.promisedPaymentsPending,
      tone: 'text-indigo-700 dark:text-indigo-400',
      icon: <HelpCircle className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />,
    },
    {
      key: 'followups_today',
      label: 'Follow-ups Scheduled Today',
      value: summary.followUpsScheduledToday,
      tone: 'text-amber-700 dark:text-amber-400',
      icon: <Bell className="h-4 w-4 text-amber-600 dark:text-amber-400" />,
    },
    {
      key: 'followups_completed',
      label: 'Follow-ups Completed',
      value: summary.followUpsCompleted,
      tone: 'text-emerald-700 dark:text-emerald-400',
      icon: <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />,
    },
    {
      key: 'no_response',
      label: 'No Response Customers',
      value: summary.noResponseCustomers,
      tone: 'text-orange-700 dark:text-orange-400',
      icon: <PhoneOff className="h-4 w-4 text-orange-600 dark:text-orange-400" />,
    },
    {
      key: 'disputed',
      label: 'Disputed Payments',
      value: summary.disputedPayments,
      tone: 'text-rose-700 dark:text-rose-400',
      icon: <ShieldAlert className="h-4 w-4 text-rose-600 dark:text-rose-400" />,
    },
  ];

  return (
    <section aria-label="Customer Due and Payment Recovery" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xs font-bold uppercase tracking-wider text-neutral-700 dark:text-neutral-200">
            Customer Due &amp; Payment Recovery
          </h2>
          <p className="text-[11px] text-neutral-500">
            Live Firestore-reconciled balances as of {summary.asOfDateKolkata} (Asia/Kolkata) · Click any card for filtered report
          </p>
        </div>
        <button
          type="button"
          onClick={() => setReportBucket('all')}
          className="text-xs font-semibold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
        >
          Open Full Due Report &rarr;
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-3">
        {cards.map((c) => (
          <button
            key={c.label}
            type="button"
            onClick={() => setReportBucket(c.key)}
            className="text-left bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 hover:border-neutral-950 dark:hover:border-white rounded-lg p-3.5 transition-colors cursor-pointer"
          >
            <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
              <span className="truncate">{c.label}</span>
              {c.icon}
            </div>
            <div className={`mt-1.5 text-lg font-bold font-mono tabular-nums ${c.tone}`}>
              {c.value}
            </div>
          </button>
        ))}
      </div>

      {reportBucket && (
        <DueRecoveryReportModal
          currentUser={currentUser}
          initialBucket={reportBucket}
          onOpenCustomerProfile={onOpenCustomerProfile}
          onClose={() => {
            setReportBucket(null);
            void loadSummary();
          }}
          onShowToast={onShowToast}
        />
      )}
    </section>
  );
};
