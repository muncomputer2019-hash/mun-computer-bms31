import React, { useCallback, useEffect, useState } from 'react';
import { CalendarClock, RefreshCw, ShieldCheck } from 'lucide-react';
import { formatCurrency } from '../../services/apiClient';
import {
  paymentRecoveryApi,
  type RecoveryCustomerProfileResponse,
} from '../../services/paymentRecoveryApi';
import type { UserProfile } from '../../modules/types';
import { Button } from '../Button';
import { PaymentCorrectionModal } from './PaymentCorrectionModal';

interface CustomerRecoveryPanelProps {
  customerId: string;
  currentUser: UserProfile;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const CustomerRecoveryPanel: React.FC<CustomerRecoveryPanelProps> = ({
  customerId,
  currentUser,
  onShowToast,
}) => {
  const [data, setData] = useState<RecoveryCustomerProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedAppNo, setSelectedAppNo] = useState<string | null>(null);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const res = await paymentRecoveryApi.getCustomerProfile(customerId);
      setData(res.data);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  if (loading) {
    return (
      <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-4 text-xs text-neutral-500 flex items-center gap-2">
        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
        Loading payment recovery summary...
      </div>
    );
  }

  if (!data) return null;

  const { summary } = data;

  return (
    <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-neutral-900/60 p-4 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-bold text-neutral-950 dark:text-white flex items-center gap-1.5">
          <CalendarClock className="h-4 w-4 text-blue-700 dark:text-blue-400" />
          Payment Recovery &amp; Due Summary ({summary.customerId})
        </div>
        <button
          type="button"
          onClick={() => void loadProfile()}
          className="text-[11px] text-neutral-500 hover:text-neutral-900 dark:hover:text-white cursor-pointer"
        >
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div className="rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-2.5">
          <div className="text-[10px] text-neutral-500">Total Applications</div>
          <div className="font-mono font-bold text-sm">{summary.totalApplications}</div>
          <div className="text-[10px] text-neutral-500">
            Due {summary.dueApplications} · Partial {summary.partialPaidApplications} · Paid {summary.fullyPaidApplications}
          </div>
        </div>
        <div className="rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-2.5">
          <div className="text-[10px] text-neutral-500">Total Billing</div>
          <div className="font-mono font-bold text-sm">{formatCurrency(summary.totalBilling)}</div>
        </div>
        <div className="rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-2.5">
          <div className="text-[10px] text-emerald-700 dark:text-emerald-400">Cumulative Paid</div>
          <div className="font-mono font-bold text-sm text-emerald-700 dark:text-emerald-400">
            {formatCurrency(summary.cumulativePaid)}
          </div>
        </div>
        <div className="rounded border border-red-200 dark:border-red-900/60 bg-white dark:bg-neutral-950 p-2.5">
          <div className="text-[10px] text-red-700 dark:text-red-400">Total Balance Due</div>
          <div className="font-mono font-bold text-sm text-red-700 dark:text-red-400">
            {formatCurrency(summary.totalBalanceDue)}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-4 text-[11px] font-mono">
        <span>Next Promised Date: <strong>{summary.nextPromisedPaymentDate || '—'}</strong></span>
        <span>Upcoming Follow-ups: <strong>{summary.upcomingFollowUps}</strong></span>
        <span className={summary.overdueFollowUps > 0 ? 'text-red-600 font-bold' : ''}>
          Overdue Follow-ups: <strong>{summary.overdueFollowUps}</strong>
        </span>
      </div>

      {summary.applications.length > 0 && (
        <div className="space-y-1.5">
          <div className="font-semibold text-[11px] text-neutral-600 dark:text-neutral-300">
            Per-Application Balances (Calculated Separately)
          </div>
          {summary.applications.map((a) => (
            <div
              key={a.applicationNo}
              className="rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-3 py-2 flex flex-wrap items-center justify-between gap-2"
            >
              <div>
                <span className="font-mono font-semibold">{a.applicationNo}</span>{' '}
                <span className="text-neutral-500">· {a.serviceName}</span>
                <div className="text-[11px] font-mono text-neutral-500">
                  {a.paymentStatus} · Paid {formatCurrency(a.cumulativePaid)} / {formatCurrency(a.totalPayable)} · Due {formatCurrency(a.remainingDue)}
                  {a.promisedPaymentDate ? ` · Promise: ${a.promisedPaymentDate}` : ''}
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                icon={<ShieldCheck className="h-3.5 w-3.5" />}
                onClick={() => setSelectedAppNo(a.applicationNo)}
              >
                Manage
              </Button>
            </div>
          ))}
        </div>
      )}

      {data.followUpHistory.length > 0 && (
        <div className="space-y-1">
          <div className="font-semibold text-[11px] text-neutral-600 dark:text-neutral-300">
            Recent Follow-up History
          </div>
          {data.followUpHistory.slice(0, 3).map((fu) => (
            <div
              key={fu.followUpId}
              className="rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-3 py-1.5 text-[11px]"
            >
              <span className="font-mono font-semibold">{fu.applicationNo}</span> · {fu.status} · Next: {fu.nextFollowUpDate || '—'} · {fu.notes}
            </div>
          ))}
        </div>
      )}

      {selectedAppNo && (
        <PaymentCorrectionModal
          applicationNo={selectedAppNo}
          currentUser={currentUser}
          onClose={() => setSelectedAppNo(null)}
          onUpdated={() => void loadProfile()}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
