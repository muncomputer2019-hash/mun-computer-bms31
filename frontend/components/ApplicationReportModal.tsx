import React, { useMemo } from 'react';
import { Download, Eye, Printer, RefreshCw } from 'lucide-react';
import { Modal } from './Modal';
import { Button } from './Button';
import { StatusText } from './StatusText';
import { ApplicationRecord, ApplicationStatus, ErpDashboardSummary } from '../modules/types';
import { formatCurrency } from '../services/apiClient';
import { formatDateIST } from '../services/formatters';

interface ApplicationReportModalProps {
  isOpen: boolean;
  onClose: () => void;
  applications: ApplicationRecord[];
  totalWorkspaceApps?: number;
  activeStatusFilter: string;
  searchQuery: string;
  erpSummary?: ErpDashboardSummary | null;
  onSyncDashboard?: () => Promise<void> | void;
  isSyncing?: boolean;
  onInspectApplication?: (app: ApplicationRecord) => void;
  onOpenApplicationBill?: (appNo: string) => void;
}

function roundMoney(value: number): number {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function escapeCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  if (/[",\n\r]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export const ApplicationReportModal: React.FC<ApplicationReportModalProps> = ({
  isOpen,
  onClose,
  applications,
  totalWorkspaceApps,
  activeStatusFilter,
  searchQuery,
  erpSummary,
  onSyncDashboard,
  isSyncing = false,
  onInspectApplication,
  onOpenApplicationBill,
}) => {
  const summary = useMemo(() => {
    const statusCounts: Record<ApplicationStatus, { count: number; fee: number; paid: number; due: number }> = {
      Completed: { count: 0, fee: 0, paid: 0, due: 0 },
      Processing: { count: 0, fee: 0, paid: 0, due: 0 },
      Pending: { count: 0, fee: 0, paid: 0, due: 0 },
      'On Hold': { count: 0, fee: 0, paid: 0, due: 0 },
    };

    const serviceMap = new Map<
      string,
      { serviceName: string; category: string; count: number; completed: number; fee: number; paid: number; due: number }
    >();

    let totalFee = 0;
    let totalCollected = 0;
    let totalDue = 0;

    for (const app of applications) {
      const fee = Math.max(0, Number(app.feeAmount || 0));
      const paid = Math.max(0, Number(app.paidAmount || 0));
      const due = Math.max(
        0,
        app.erpApplication?.financialSummary?.balanceDue !== undefined
          ? Number(app.erpApplication.financialSummary.balanceDue)
          : fee - paid
      );

      totalFee += fee;
      totalCollected += paid;
      totalDue += due;

      const bucket = statusCounts[app.status] ?? statusCounts.Pending;
      bucket.count += 1;
      bucket.fee = roundMoney(bucket.fee + fee);
      bucket.paid = roundMoney(bucket.paid + paid);
      bucket.due = roundMoney(bucket.due + due);

      const catKey = `${app.category || 'General'}::${app.serviceName || 'Service'}`;
      const existingSvc = serviceMap.get(catKey);
      if (existingSvc) {
        existingSvc.count += 1;
        if (app.status === 'Completed') existingSvc.completed += 1;
        existingSvc.fee = roundMoney(existingSvc.fee + fee);
        existingSvc.paid = roundMoney(existingSvc.paid + paid);
        existingSvc.due = roundMoney(existingSvc.due + due);
      } else {
        serviceMap.set(catKey, {
          serviceName: app.serviceName || 'Service',
          category: app.category || 'General',
          count: 1,
          completed: app.status === 'Completed' ? 1 : 0,
          fee: roundMoney(fee),
          paid: roundMoney(paid),
          due: roundMoney(due),
        });
      }
    }

    const services = Array.from(serviceMap.values()).sort((a, b) => b.count - a.count || b.fee - a.fee);

    return {
      totalCount: applications.length,
      totalFee: roundMoney(totalFee),
      totalCollected: roundMoney(totalCollected),
      totalDue: roundMoney(totalDue),
      collectionPct: totalFee > 0 ? Math.min(100, Math.round((totalCollected / totalFee) * 100)) : 100,
      statusCounts,
      services,
    };
  }, [applications]);

  const handleExportCsv = () => {
    const headers = [
      'Application No',
      'Customer ID',
      'Customer Name',
      'Phone',
      'Service',
      'Category',
      'Assigned Staff',
      'Dashboard Status',
      'Live Workflow Status',
      'Total Fee (INR)',
      'Paid (INR)',
      'Balance Due (INR)',
      'Submitted Date',
      'Due Date',
      'Completed At',
    ];

    const rows = applications.map((app) => {
      const due = Math.max(
        0,
        app.erpApplication?.financialSummary?.balanceDue !== undefined
          ? Number(app.erpApplication.financialSummary.balanceDue)
          : app.feeAmount - app.paidAmount
      );
      return [
        app.applicationNo,
        app.customerCode || '',
        app.customerName,
        app.customerPhone || '',
        app.serviceName,
        app.category,
        app.assignedTo,
        app.status,
        app.liveStatus || app.erpApplication?.status || app.status,
        roundMoney(app.feeAmount).toFixed(2),
        roundMoney(app.paidAmount).toFixed(2),
        roundMoney(due).toFixed(2),
        app.submittedAt ? formatDateIST(app.submittedAt) : '',
        app.dueDate ? formatDateIST(app.dueDate) : '',
        app.completedAt ? formatDateIST(app.completedAt) : '',
      ]
        .map(escapeCsvCell)
        .join(',');
    });

    const csv = `\uFEFF${[headers.map(escapeCsvCell).join(','), ...rows].join('\r\n')}`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `mun-applications-report-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const filterLabel = [
    activeStatusFilter !== 'All' ? `Status: ${activeStatusFilter}` : 'All Statuses',
    searchQuery.trim() ? `Query: "${searchQuery.trim()}"` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Applications Operation Report"
      subtitle={`${filterLabel} · ${summary.totalCount} matching${
        totalWorkspaceApps !== undefined ? ` of ${totalWorkspaceApps} total workspace applications` : ''
      }`}
      maxWidthClass="max-w-4xl"
      footer={
        <div className="flex flex-wrap items-center justify-between w-full gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              icon={<Download className="h-3.5 w-3.5" />}
              disabled={applications.length === 0}
              onClick={handleExportCsv}
            >
              Export CSV
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<Printer className="h-3.5 w-3.5" />}
              disabled={applications.length === 0}
              onClick={() => window.print()}
            >
              Print Report
            </Button>
            {onSyncDashboard && (
              <Button
                variant="outline"
                size="sm"
                icon={<RefreshCw className="h-3.5 w-3.5" />}
                loading={isSyncing}
                onClick={() => void onSyncDashboard()}
              >
                Sync Dashboard &amp; KPIs
              </Button>
            )}
          </div>
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 p-3">
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Matching Applications</div>
            <div className="mt-1 text-lg font-bold text-neutral-950 dark:text-white tabular-nums">
              {summary.totalCount}
            </div>
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
              {summary.statusCounts.Completed.count} completed
            </div>
          </div>

          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 p-3">
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Total Fee Billed</div>
            <div className="mt-1 text-lg font-bold font-mono text-neutral-950 dark:text-white tabular-nums">
              {formatCurrency(summary.totalFee)}
            </div>
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
              Across {summary.services.length} services
            </div>
          </div>

          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 p-3">
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Collected Amount</div>
            <div className="mt-1 text-lg font-bold font-mono text-emerald-700 dark:text-emerald-400 tabular-nums">
              {formatCurrency(summary.totalCollected)}
            </div>
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
              {summary.collectionPct}% collected
            </div>
          </div>

          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 p-3">
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Pending Balance Due</div>
            <div
              className={`mt-1 text-lg font-bold font-mono tabular-nums ${
                summary.totalDue > 0
                  ? 'text-amber-700 dark:text-amber-400'
                  : 'text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {formatCurrency(summary.totalDue)}
            </div>
            <div className="text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
              {erpSummary ? `Workspace due ${formatCurrency(erpSummary.kpis.totalOutstanding ?? 0)}` : 'Filtered view'}
            </div>
          </div>
        </div>

        {/* Status Breakdown + Service Breakdown */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 p-3.5">
            <h4 className="text-xs font-semibold text-neutral-950 dark:text-white mb-2.5">
              Status Breakdown (Filtered)
            </h4>
            <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {(['Completed', 'Processing', 'Pending', 'On Hold'] as const).map((status) => {
                const row = summary.statusCounts[status];
                return (
                  <div key={status} className="py-2 flex items-center justify-between gap-2 text-xs">
                    <StatusText status={status} />
                    <div className="flex items-center gap-3 font-mono tabular-nums">
                      <span className="font-semibold text-neutral-950 dark:text-white">{row.count}</span>
                      <span className="text-neutral-500 dark:text-neutral-400">
                        Fee {formatCurrency(row.fee)}
                      </span>
                      <span className="text-amber-700 dark:text-amber-400">
                        Due {formatCurrency(row.due)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 p-3.5">
            <h4 className="text-xs font-semibold text-neutral-950 dark:text-white mb-2.5">
              Service &amp; Category Breakdown
            </h4>
            {summary.services.length === 0 ? (
              <p className="text-xs text-neutral-500 dark:text-neutral-400 py-4 text-center">
                No matching services in current filter.
              </p>
            ) : (
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800 max-h-48 overflow-y-auto">
                {summary.services.map((svc) => (
                  <div
                    key={`${svc.category}::${svc.serviceName}`}
                    className="py-2 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-neutral-950 dark:text-white truncate">
                        {svc.serviceName}
                      </div>
                      <div className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                        {svc.category} · {svc.completed}/{svc.count} completed
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums shrink-0">
                      <div className="font-semibold text-neutral-950 dark:text-white">
                        {formatCurrency(svc.fee)}
                      </div>
                      <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                        Paid {formatCurrency(svc.paid)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Matching Applications Detail List */}
        <div className="rounded-md border border-neutral-200 dark:border-neutral-800 overflow-hidden">
          <div className="px-3.5 py-2.5 bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
            <h4 className="text-xs font-semibold text-neutral-950 dark:text-white">
              Matching Applications Ledger ({applications.length})
            </h4>
            <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
              All amounts in INR ₹
            </span>
          </div>
          {applications.length === 0 ? (
            <p className="p-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
              No applications match the active filter.
            </p>
          ) : (
            <div className="overflow-x-auto max-h-64">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-neutral-50/80 dark:bg-neutral-900 border-b border-neutral-200 dark:border-neutral-800 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400">App ID</th>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400">Customer</th>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400">Service</th>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400">Status</th>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400 text-right">Fee</th>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400 text-right">Paid</th>
                    <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400 text-right">Due</th>
                    {(onInspectApplication || onOpenApplicationBill) && (
                      <th className="px-3 py-2 font-semibold text-neutral-600 dark:text-neutral-400 text-right">
                        Quick Actions
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {applications.map((app) => {
                    const due = Math.max(
                      0,
                      app.erpApplication?.financialSummary?.balanceDue !== undefined
                        ? Number(app.erpApplication.financialSummary.balanceDue)
                        : app.feeAmount - app.paidAmount
                    );
                    return (
                      <tr key={app.applicationNo} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/50">
                        <td className="px-3 py-2 font-mono font-medium whitespace-nowrap">
                          {app.applicationNo}
                        </td>
                        <td className="px-3 py-2">
                          <div className="font-medium text-neutral-950 dark:text-white">{app.customerName}</div>
                          {app.customerCode && (
                            <div className="font-mono text-[10px] text-neutral-500">{app.customerCode}</div>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <div className="text-neutral-900 dark:text-neutral-200">{app.serviceName}</div>
                          <div className="text-[10px] text-neutral-500">{app.category}</div>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <StatusText status={app.status} />
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                          {formatCurrency(app.feeAmount)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap text-emerald-700 dark:text-emerald-400">
                          {formatCurrency(app.paidAmount)}
                        </td>
                        <td
                          className={`px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap ${
                            due > 0 ? 'text-amber-700 dark:text-amber-400 font-semibold' : 'text-neutral-500'
                          }`}
                        >
                          {formatCurrency(due)}
                        </td>
                        {(onInspectApplication || onOpenApplicationBill) && (
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {onInspectApplication && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    onClose();
                                    onInspectApplication(app);
                                  }}
                                  title="Inspect full details"
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-neutral-200 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                                >
                                  <Eye className="h-3 w-3" />
                                  Inspect
                                </button>
                              )}
                              {onOpenApplicationBill && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    onClose();
                                    onOpenApplicationBill(app.applicationNo);
                                  }}
                                  title="View / Print Bill"
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-neutral-200 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                                >
                                  <Printer className="h-3 w-3" />
                                  Bill
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
};
