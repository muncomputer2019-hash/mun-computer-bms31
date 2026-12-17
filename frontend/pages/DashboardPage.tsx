import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  CreditCard,
  DollarSign,
  ExternalLink,
  Eye,
  FileBarChart2,
  FilePlus2,
  FileText,
  FolderKanban,
  Layers,
  MoreHorizontal,
  Printer,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  TrendingUp,
  User,
  UserPlus,
  Users,
  Wallet,
} from 'lucide-react';
import { CscAdminDashboardKpis } from '../../shared/cscTypes';
import {
  ApplicationRecord,
  ApplicationStatus,
  CustomerRecord,
  DashboardPreferenceConfig,
  ErpDashboardSummary,
  PageKey,
  ServiceRateItem,
  SingleStepCompletionOptions,
  TransactionRecord,
  UserProfile,
} from '../modules/types';
import { Button } from '../components/Button';
import { DataTable, TableColumn } from '../components/DataTable';
import { StatusText } from '../components/StatusText';
import { KpiSkeletonGrid } from '../components/LoadingSkeleton';
import { ApplicationReportModal } from '../components/ApplicationReportModal';
import { formatCurrency, paginateArray } from '../services/apiClient';
import { cscApi } from '../services/cscApi';
import { SecurityApiError } from '../services/securityApi';
import { extractFriendlyErrorMessage } from '../services/firebase';
import { formatDateIST, formatINR, getCurrentFyLabelIST, getTodayIsoIST } from '../services/formatters';
import { QuickCreateMode } from '../components/QuickCreateModal';
import { useLanguage } from '../i18n/translations';
import { useServicesStore } from '../services/servicesStore';
import { formatCatalogCountSummary } from '../../shared/catalogStats';
import { API_SYNC_TOPICS, emitApiSyncTopic } from '../services/realtimeApiSync';

interface DashboardPageProps {
  currentUser?: UserProfile;
  dashboardPreferences?: DashboardPreferenceConfig;
  serviceRates?: ServiceRateItem[];
  pendingApprovalsCount?: number;
  erpSummary?: ErpDashboardSummary | null;
  customers: CustomerRecord[];
  applications: ApplicationRecord[];
  transactions: TransactionRecord[];
  onNavigate: (page: PageKey) => void;
  onOpenApplicationScope?: (scope: string, appNo?: string) => void;
  onOpenApplicationBill?: (appNo: string) => void;
  onOpenCustomerProfile?: (customerId: string) => void;
  onRefreshErp?: () => Promise<boolean | void> | void;
  onOpenQuickCreate: (mode: QuickCreateMode) => void;
  onSelectApplication: (app: ApplicationRecord) => void;
  onCompleteApplication?: (
    app: ApplicationRecord,
    options?: SingleStepCompletionOptions
  ) => Promise<boolean>;
  onUpdateApplicationStatus?: (
    id: number,
    status: ApplicationRecord['status']
  ) => Promise<boolean | void> | void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const STATUS_FILTERS: Array<'All' | ApplicationStatus> = [
  'All',
  'Processing',
  'Pending',
  'Completed',
  'On Hold',
];

export const DashboardPage: React.FC<DashboardPageProps> = ({
  currentUser,
  dashboardPreferences,
  serviceRates = [],
  pendingApprovalsCount = 0,
  erpSummary,
  customers,
  applications,
  transactions,
  onNavigate,
  onOpenApplicationScope,
  onOpenApplicationBill,
  onOpenCustomerProfile,
  onRefreshErp,
  onOpenQuickCreate,
  onSelectApplication,
  onCompleteApplication,
  onUpdateApplicationStatus,
  onShowToast,
}) => {
  const { t } = useLanguage();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [appSearch, setAppSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'All' | ApplicationStatus>('All');
  const [appPage, setAppPage] = useState(1);
  const [txnPage, setTxnPage] = useState(1);
  const [period, setPeriod] = useState<'Today' | 'This Week' | 'This Month'>(
    dashboardPreferences?.defaultPeriod ?? 'Today'
  );
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [operationMenuOpen, setOperationMenuOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [completingAppNos, setCompletingAppNos] = useState<Record<string, boolean>>({});
  const completingLockRef = useRef<Set<string>>(new Set());
  const operationMenuRef = useRef<HTMLDivElement>(null);
  const [rowMenuState, setRowMenuState] = useState<{
    app: ApplicationRecord;
    top: number;
    left: number;
  } | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);

  // Part 13: CSC 24 Operational KPIs & Date Filter
  const [cscKpis, setCscKpis] = useState<CscAdminDashboardKpis | null>(null);
  const [kpiFromDate, setKpiFromDate] = useState('');
  const [kpiToDate, setKpiToDate] = useState('');
  const [cscKpiLoading, setCscKpiLoading] = useState(false);

  const role = currentUser?.role ?? 'ADMIN';
  const {
    stats: unifiedStats,
    refreshServices: refreshUnifiedServices,
    refreshStats: refreshUnifiedStats,
  } = useServicesStore();

  const loadCscKpis = useCallback(async (opts?: { notifyOnError?: boolean }): Promise<{ ok: boolean; error?: string }> => {
    if (role === 'CUSTOMER') return { ok: true };
    setCscKpiLoading(true);
    try {
      const [res] = await Promise.all([
        cscApi.getDashboardKpis({
          fromDate: kpiFromDate || undefined,
          toDate: kpiToDate || undefined,
        }),
        refreshUnifiedStats({
          fromDate: kpiFromDate || undefined,
          toDate: kpiToDate || undefined,
        }).catch(() => null),
        refreshUnifiedServices().catch(() => null),
      ]);
      setCscKpis(res.data);
      return { ok: true };
    } catch (err) {
      if (err instanceof SecurityApiError && err.status === 401) {
        return { ok: false };
      }
      const msg = extractFriendlyErrorMessage(err, 'Failed to load CSC operational KPIs.');
      if (opts?.notifyOnError) {
        onShowToast('error', 'CSC Dashboard Metrics Unavailable', msg);
      }
      return { ok: false, error: msg };
    } finally {
      setCscKpiLoading(false);
    }
  }, [role, kpiFromDate, kpiToDate, onShowToast, refreshUnifiedServices, refreshUnifiedStats]);

  useEffect(() => {
    void loadCscKpis({ notifyOnError: true });
  }, [loadCscKpis]);

  useEffect(() => {
    if (typeof window === 'undefined' || role === 'CUSTOMER') return;
    const topics = [
      API_SYNC_TOPICS.services,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.serviceRates,
      API_SYNC_TOPICS.appointments,
      API_SYNC_TOPICS.reports,
    ];
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    const handleSync = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        void loadCscKpis({ notifyOnError: false });
      }, 100);
    };
    for (const evt of topics) window.addEventListener(evt, handleSync);
    return () => {
      if (syncTimer) clearTimeout(syncTimer);
      for (const evt of topics) window.removeEventListener(evt, handleSync);
    };
  }, [role, loadCscKpis]);

  const defaultRoleWidgets = useMemo(() => {
    if (dashboardPreferences && dashboardPreferences.enabledWidgets.length > 0) {
      return dashboardPreferences.enabledWidgets;
    }
    if (role === 'ADMIN') {
      return [
        'Total Customers',
        'Total Applications',
        'Today Collection',
        'Pending Payments',
        'Total Expenses',
        'Today Profit',
        'Recent Activities',
        'Pending Approvals',
        'Service-wise Reports',
        'Monthly Collection',
      ];
    }
    if (role === 'MANAGER') {
      return [
        'Total Customers',
        'Total Applications',
        'Today Collection',
        'Pending Payments',
        'Pending Approvals',
        'Recent Activities',
      ];
    }
    return ['Total Customers', 'Total Applications', 'Today Collection', 'Pending Payments', 'Recent Activities'];
  }, [dashboardPreferences, role]);

  const [hiddenWidgets, setHiddenWidgets] = useState<Record<string, boolean>>({});
  const isWidgetVisible = (name: string) =>
    defaultRoleWidgets.includes(name) && !hiddenWidgets[name];

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      const [erpResult, kpiResult] = await Promise.allSettled([
        Promise.resolve(onRefreshErp?.()),
        loadCscKpis(),
      ]);
      const errors: string[] = [];
      if (erpResult.status === 'rejected') {
        if (!(erpResult.reason instanceof SecurityApiError && erpResult.reason.status === 401)) {
          errors.push(`ERP: ${extractFriendlyErrorMessage(erpResult.reason)}`);
        }
      } else if (erpResult.value === false) {
        errors.push('ERP workspace sync reported errors.');
      }
      if (kpiResult.status === 'rejected') {
        if (!(kpiResult.reason instanceof SecurityApiError && kpiResult.reason.status === 401)) {
          errors.push(`CSC KPIs: ${extractFriendlyErrorMessage(kpiResult.reason)}`);
        }
      } else if (!kpiResult.value.ok && kpiResult.value.error) {
        errors.push(`CSC KPIs: ${kpiResult.value.error}`);
      }

      if (errors.length > 0) {
        onShowToast('error', 'Dashboard Refresh Partial Error', errors.join(' | '));
      } else {
        onShowToast('info', 'Dashboard Refreshed', 'Displaying latest live ERP & CSC operational dataset.');
      }
    } finally {
      setIsRefreshing(false);
    }
  };

  useEffect(() => {
    if (!operationMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (operationMenuRef.current && !operationMenuRef.current.contains(event.target as Node)) {
        setOperationMenuOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOperationMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKey);
    };
  }, [operationMenuOpen]);

  useEffect(() => {
    if (!rowMenuState) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (rowMenuRef.current && !rowMenuRef.current.contains(event.target as Node)) {
        setRowMenuState(null);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRowMenuState(null);
    };
    const handleScroll = () => setRowMenuState(null);
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKey);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKey);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [rowMenuState]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleOpenReportEvent = () => setReportModalOpen(true);
    window.addEventListener('mun:open-dashboard-report', handleOpenReportEvent);
    return () => window.removeEventListener('mun:open-dashboard-report', handleOpenReportEvent);
  }, []);

  const handleRowSingleStepComplete = useCallback(
    async (row: ApplicationRecord) => {
      if (completingLockRef.current.has(row.applicationNo)) return;
      completingLockRef.current.add(row.applicationNo);
      setCompletingAppNos((prev) => ({ ...prev, [row.applicationNo]: true }));
      try {
        const succeeded = onCompleteApplication
          ? await onCompleteApplication(row)
          : onUpdateApplicationStatus
            ? (await onUpdateApplicationStatus(row.id, 'Completed')) !== false
            : false;
        if (succeeded) {
          await loadCscKpis({ notifyOnError: false });
        }
      } finally {
        completingLockRef.current.delete(row.applicationNo);
        setCompletingAppNos((prev) => {
          const next = { ...prev };
          delete next[row.applicationNo];
          return next;
        });
      }
    },
    [onCompleteApplication, onUpdateApplicationStatus, loadCscKpis]
  );

  // Map live ERP recent applications & payments into table shape while retaining full ErpApplicationItem context
  const displayApplications = useMemo<ApplicationRecord[]>(() => {
    if (erpSummary?.recentApplications && erpSummary.recentApplications.length > 0) {
      return erpSummary.recentApplications.map((a) => ({
        id: a.id,
        applicationNo: a.applicationNo,
        customerId: 0,
        customerCode: a.customerId,
        customerName: a.customerSnapshot.fullName,
        customerPhone: a.customerSnapshot.mobile,
        serviceName: a.serviceSnapshot.name,
        serviceCode: a.serviceSnapshot.serviceCode,
        category: a.serviceSnapshot.categoryName,
        feeAmount: a.financialSummary.serviceCharge,
        paidAmount: a.financialSummary.totalPaid,
        assignedTo: a.assignedStaffId || 'Unassigned',
        counterCode: a.assignedCounterCode || undefined,
        status:
          a.status === 'Completed' || a.status === 'Approved'
            ? 'Completed'
            : a.status === 'On Hold' || a.status === 'Rejected' || a.status === 'Cancelled'
            ? 'On Hold'
            : a.status === 'Processing' || a.status === 'Under Review'
            ? 'Processing'
            : 'Pending',
        liveStatus: a.status,
        submittedAt: a.createdAt,
        dueDate: a.expectedCompletionDate,
        completedAt: a.actualCompletionDate,
        updatedAt: a.updatedAt,
        notes: `Live Status: ${a.status}`,
        erpApplication: a,
      }));
    }
    return applications;
  }, [erpSummary, applications]);

  const displayTransactions = useMemo<TransactionRecord[]>(() => {
    if (erpSummary?.recentPayments && erpSummary.recentPayments.length > 0) {
      return erpSummary.recentPayments.map((p) => ({
        id: p.id,
        referenceNo: p.receiptNo || p.transactionId,
        applicationNo: p.applicationNo,
        customerCode: p.customerId,
        customerName: p.customerName || p.customerId,
        paymentMethod:
          p.paymentMethod === 'UPI'
            ? 'Mobile Banking'
            : p.paymentMethod === 'Other'
            ? 'Cash'
            : p.paymentMethod,
        amount: p.amount,
        type: 'Collection',
        status: p.verificationStatus === 'Confirmed' ? 'Paid' : 'Pending',
        recordedAt: p.recordedAt,
      }));
    }
    return transactions;
  }, [erpSummary, transactions]);

  // KPI computations (Live ERP when loaded, period-aware fallback)
  const totalCustomers = erpSummary ? erpSummary.kpis.totalCustomers : customers.length;
  const totalAppsCount = erpSummary ? erpSummary.kpis.totalApplications : applications.length;
  const activeApplications = erpSummary
    ? erpSummary.kpis.activeApplications
    : applications.filter((a) => a.status === 'Processing' || a.status === 'Pending').length;
  const pendingApplications = erpSummary
    ? erpSummary.kpis.pendingApplications
    : applications.filter((a) => a.status === 'Pending').length;

  const periodCollection = useMemo(() => {
    if (erpSummary) {
      return period === 'Today' ? erpSummary.kpis.todayCollection : erpSummary.kpis.totalCollection;
    }
    const paid = transactions.filter((txn) => txn.status === 'Paid');
    if (period === 'Today') {
      const todayIso = getTodayIsoIST(0);
      return paid
        .filter((txn) => txn.recordedAt.startsWith(todayIso))
        .reduce((sum, txn) => sum + txn.amount, 0);
    }
    if (period === 'This Week') {
      const weekStartIso = getTodayIsoIST(-6);
      return paid
        .filter((txn) => txn.recordedAt >= weekStartIso)
        .reduce((sum, txn) => sum + txn.amount, 0);
    }
    return paid.reduce((sum, txn) => sum + txn.amount, 0);
  }, [erpSummary, transactions, period]);

  const monthlyCollection = useMemo(
    () =>
      erpSummary
        ? erpSummary.kpis.totalCollection
        : transactions.filter((txn) => txn.status === 'Paid').reduce((sum, txn) => sum + txn.amount, 0),
    [erpSummary, transactions]
  );

  const pendingPaymentsTotal = useMemo(() => {
    if (typeof erpSummary?.kpis?.totalOutstanding === 'number') {
      return Math.max(0, erpSummary.kpis.totalOutstanding);
    }
    if (erpSummary?.recentApplications && erpSummary.kpis.totalApplications <= erpSummary.recentApplications.length) {
      return erpSummary.recentApplications.reduce(
        (sum, app) => sum + Math.max(0, app.financialSummary.balanceDue),
        0
      );
    }
    return applications.reduce(
      (sum, app) => sum + Math.max(0, app.feeAmount - app.paidAmount),
      0
    );
  }, [erpSummary, applications]);

  const totalExpenses = erpSummary ? erpSummary.kpis.totalExpenses : 0;
  const todayProfit = useMemo(() => {
    if (erpSummary) {
      return Math.max(0, erpSummary.kpis.netCashBalance);
    }
    if (serviceRates.length > 0) {
      const avgMargin = 0.62;
      return Math.max(0, Math.round(periodCollection * avgMargin) - totalExpenses);
    }
    return Math.max(0, Math.round(periodCollection * 0.62) - totalExpenses);
  }, [erpSummary, periodCollection, totalExpenses, serviceRates]);

  const statusCountsMap = useMemo(() => {
    const map: Record<'All' | ApplicationStatus, number> = {
      All: displayApplications.length,
      Processing: 0,
      Pending: 0,
      Completed: 0,
      'On Hold': 0,
    };
    for (const app of displayApplications) {
      map[app.status] = (map[app.status] ?? 0) + 1;
    }
    return map;
  }, [displayApplications]);

  // Filtered Recent Applications
  const filteredApplications = useMemo(() => {
    const q = appSearch.trim().toLowerCase();
    return displayApplications.filter((app) => {
      const matchesStatus = statusFilter === 'All' || app.status === statusFilter;
      const matchesQuery =
        !q ||
        app.applicationNo.toLowerCase().includes(q) ||
        app.customerName.toLowerCase().includes(q) ||
        (app.customerCode || '').toLowerCase().includes(q) ||
        app.serviceName.toLowerCase().includes(q) ||
        app.category.toLowerCase().includes(q);
      return matchesStatus && matchesQuery;
    });
  }, [displayApplications, appSearch, statusFilter]);

  const paginatedApps = useMemo(
    () => paginateArray(filteredApplications, appPage, 5),
    [filteredApplications, appPage]
  );

  const paginatedTxns = useMemo(
    () => paginateArray(displayTransactions, txnPage, 5),
    [displayTransactions, txnPage]
  );

  // Status Overview counts
  const statusBreakdown = useMemo(() => {
    if (erpSummary) {
      const sb = erpSummary.applicationStatusBreakdown || {};
      const total = Math.max(1, erpSummary.kpis.totalApplications);
      const completed = (sb['Completed'] || 0) + (sb['Approved'] || 0);
      const processing = (sb['Processing'] || 0) + (sb['Under Review'] || 0);
      const pending =
        (sb['Draft'] || 0) +
        (sb['Submitted'] || 0) +
        (sb['Pending Customer'] || 0) +
        (sb['Pending Office'] || 0) +
        (sb['Reopened'] || 0);
      const onHold = (sb['On Hold'] || 0) + (sb['Rejected'] || 0) + (sb['Cancelled'] || 0);
      return {
        total: erpSummary.kpis.totalApplications,
        items: [
          { label: 'Completed' as const, count: completed, pct: Math.round((completed / total) * 100), barColor: 'bg-emerald-600' },
          { label: 'Processing' as const, count: processing, pct: Math.round((processing / total) * 100), barColor: 'bg-blue-800' },
          { label: 'Pending' as const, count: pending, pct: Math.round((pending / total) * 100), barColor: 'bg-amber-500' },
          { label: 'On Hold' as const, count: onHold, pct: Math.round((onHold / total) * 100), barColor: 'bg-neutral-400' },
        ],
      };
    }
    const total = Math.max(1, applications.length);
    const counts: Record<ApplicationStatus, number> = {
      Completed: applications.filter((a) => a.status === 'Completed').length,
      Processing: applications.filter((a) => a.status === 'Processing').length,
      Pending: applications.filter((a) => a.status === 'Pending').length,
      'On Hold': applications.filter((a) => a.status === 'On Hold').length,
    };
    return {
      total: applications.length,
      items: [
        { label: 'Completed' as const, count: counts.Completed, pct: Math.round((counts.Completed / total) * 100), barColor: 'bg-emerald-600' },
        { label: 'Processing' as const, count: counts.Processing, pct: Math.round((counts.Processing / total) * 100), barColor: 'bg-blue-800' },
        { label: 'Pending' as const, count: counts.Pending, pct: Math.round((counts.Pending / total) * 100), barColor: 'bg-amber-500' },
        { label: 'On Hold' as const, count: counts['On Hold'], pct: Math.round((counts['On Hold'] / total) * 100), barColor: 'bg-neutral-400' },
      ],
    };
  }, [erpSummary, applications]);

  // Customer Overview breakdown
  const customerSegments = useMemo(() => {
    const individual = customers.filter((c) => c.segment === 'Individual').length;
    const corporate = customers.filter((c) => c.segment === 'Corporate').length;
    const government = customers.filter((c) => c.segment === 'Government').length;
    const active = customers.filter((c) => c.status === 'Active').length;
    return { individual, corporate, government, active };
  }, [customers]);

  const applicationColumns: TableColumn<ApplicationRecord>[] = [
    {
      key: 'applicationNo',
      header: 'Application ID',
      render: (row) => (
        <span className="font-mono text-xs font-medium text-neutral-950 dark:text-neutral-100 whitespace-nowrap">
          {row.applicationNo}
        </span>
      ),
    },
    {
      key: 'customerName',
      header: 'Customer',
      render: (row) => (
        <div className="min-w-0">
          {onOpenCustomerProfile && row.customerCode ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenCustomerProfile(row.customerCode!);
              }}
              className="font-medium text-neutral-950 dark:text-white hover:text-blue-800 dark:hover:text-blue-400 hover:underline cursor-pointer truncate text-left block max-w-full"
              title={`Open ${row.customerName} (${row.customerCode}) profile`}
            >
              {row.customerName}{' '}
              <span className="font-mono text-[11px] text-blue-800 dark:text-blue-400">
                ({row.customerCode})
              </span>
            </button>
          ) : (
            <div className="font-medium text-neutral-950 dark:text-white truncate">{row.customerName}</div>
          )}
          <div className="text-xs text-neutral-500 dark:text-neutral-400 truncate">{row.serviceName}</div>
        </div>
      ),
    },
    {
      key: 'assignedTo',
      header: 'Assigned',
      className: 'hidden sm:table-cell',
      render: (row) => (
        <span className="text-xs text-neutral-700 dark:text-neutral-300 whitespace-nowrap">
          {row.assignedTo}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => <StatusText status={row.status} />,
    },
    {
      key: 'feeAmount',
      header: 'Fee',
      align: 'right',
      render: (row) => (
        <span className="font-mono text-xs font-medium text-neutral-950 dark:text-neutral-100 whitespace-nowrap tabular-nums">
          {formatCurrency(row.feeAmount)}
        </span>
      ),
    },
    {
      key: 'operationsAction',
      header: 'Operations',
      align: 'right',
      render: (row: ApplicationRecord) => {
        const isRowBusy = Boolean(completingAppNos[row.applicationNo]);
        const isMenuOpen = rowMenuState?.app.applicationNo === row.applicationNo;
        return (
          <div className="flex items-center justify-end gap-1.5">
            {onOpenApplicationBill && (
              <Button
                size="sm"
                variant="outline"
                icon={<Printer className="h-3 w-3" />}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenApplicationBill(row.applicationNo);
                }}
              >
                Bill
              </Button>
            )}
            <button
              type="button"
              aria-label={`Operations for ${row.applicationNo}`}
              aria-expanded={isMenuOpen}
              disabled={isRowBusy}
              onClick={(e) => {
                e.stopPropagation();
                if (isMenuOpen) {
                  setRowMenuState(null);
                  return;
                }
                const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                const menuWidth = 236;
                const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
                const estimatedHeight = 290;
                const openAbove = rect.bottom + estimatedHeight > window.innerHeight - 12;
                const top = openAbove
                  ? Math.max(8, rect.top - estimatedHeight)
                  : rect.bottom + 6;
                setRowMenuState({ app: row, top, left });
              }}
              className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800 transition-colors cursor-pointer disabled:opacity-50"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{isRowBusy ? 'Saving...' : 'Actions'}</span>
            </button>
          </div>
        );
      },
    },
  ];

  const transactionColumns: TableColumn<TransactionRecord>[] = [
    {
      key: 'referenceNo',
      header: 'Reference',
      render: (row) => (
        <span className="font-mono text-xs font-medium text-neutral-950 dark:text-neutral-100 whitespace-nowrap">
          {row.referenceNo}
        </span>
      ),
    },
    {
      key: 'customerName',
      header: 'Customer',
      render: (row) => (
        <div>
          {onOpenCustomerProfile && row.customerCode ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenCustomerProfile(row.customerCode!);
              }}
              className="text-sm font-medium text-neutral-950 dark:text-white hover:text-blue-800 dark:hover:text-blue-400 hover:underline cursor-pointer text-left"
              title={`Open ${row.customerName} (${row.customerCode}) profile`}
            >
              {row.customerName}{' '}
              <span className="font-mono text-[11px] text-blue-800 dark:text-blue-400">
                ({row.customerCode})
              </span>
            </button>
          ) : (
            <div className="text-sm font-medium text-neutral-950 dark:text-white">{row.customerName}</div>
          )}
          <div className="text-xs text-neutral-500 dark:text-neutral-400 font-mono">{row.applicationNo}</div>
        </div>
      ),
    },
    {
      key: 'paymentMethod',
      header: 'Method',
      className: 'hidden sm:table-cell',
      render: (row) => <span className="text-xs text-neutral-700 dark:text-neutral-300">{row.paymentMethod}</span>,
    },
    {
      key: 'recordedAt',
      header: 'Recorded',
      className: 'hidden md:table-cell',
      render: (row) => (
        <span className="font-mono text-xs text-neutral-500 dark:text-neutral-400 tabular-nums whitespace-nowrap">
          {formatDateIST(row.recordedAt.slice(0, 10))}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => <StatusText status={row.status} />,
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      render: (row) => (
        <span className="font-mono text-xs font-semibold text-neutral-950 dark:text-white whitespace-nowrap tabular-nums">
          {formatCurrency(row.amount)}
        </span>
      ),
    },
    ...(onOpenApplicationBill
      ? [
          {
            key: 'billAction',
            header: 'Bill / Print',
            align: 'right' as const,
            render: (row: TransactionRecord) =>
              row.applicationNo ? (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="outline"
                    icon={<Printer className="h-3 w-3" />}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenApplicationBill(row.applicationNo);
                    }}
                  >
                    View / Print Bill
                  </Button>
                </div>
              ) : null,
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-6">
      {/* Page Header, Period Filter & Customize Widgets */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-neutral-950 dark:text-white">
            {t.operationsDashboard}
          </h2>
          <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            {role} Workspace · Operational preview (INR ₹ · IST DD/MM/YYYY)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Default Period Filter */}
          <div className="inline-flex items-center border border-neutral-200 dark:border-neutral-700 rounded-md overflow-hidden bg-neutral-50 dark:bg-neutral-900">
            {(['Today', 'This Week', 'This Month'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriod(p)}
                className={`px-2.5 h-8 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  period === p
                    ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                    : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                {p === 'Today' ? t.today : p === 'This Week' ? t.thisWeek : t.thisMonth}
              </button>
            ))}
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={() => setCustomizeOpen((prev) => !prev)}
            icon={<SlidersHorizontal className="h-3.5 w-3.5" />}
          >
            {t.customizableWidgets}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            loading={isRefreshing}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            {t.refreshView}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenQuickCreate('application')}
            icon={<FilePlus2 className="h-3.5 w-3.5" />}
          >
            {t.newApplication}
          </Button>
        </div>
      </div>

      {/* Customizable Widgets Drawer */}
      {customizeOpen && (
        <section className="bg-neutral-50 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-neutral-900 dark:text-white">
              Visible Dashboard Widgets ({role})
            </span>
            <button
              type="button"
              onClick={() => setHiddenWidgets({})}
              className="text-xs text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
            >
              Reset Default
            </button>
          </div>
          <div className="flex flex-wrap gap-3">
            {defaultRoleWidgets.map((w) => (
              <label
                key={w}
                className="inline-flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300 cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={!hiddenWidgets[w]}
                  onChange={() =>
                    setHiddenWidgets((prev) => ({ ...prev, [w]: !prev[w] }))
                  }
                  className="h-3.5 w-3.5 rounded border-neutral-300 dark:border-neutral-700"
                />
                <span>{t.dashboardWidgets[w] ?? w}</span>
              </label>
            ))}
          </div>
        </section>
      )}

      {/* Primary KPI Statistic Cards */}
      {isRefreshing ? (
        <KpiSkeletonGrid />
      ) : (
        <section aria-label="Key Statistics" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {isWidgetVisible('Total Customers') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Total Customers']}</span>
                <Users className="h-4 w-4 text-neutral-400" aria-hidden="true" />
              </div>
              <div className="mt-2.5 text-2xl font-bold tracking-tight text-neutral-950 dark:text-white tabular-nums">
                {totalCustomers}
              </div>
              <div className="mt-1.5 text-xs text-neutral-500 dark:text-neutral-400 tabular-nums">
                {customerSegments.active} active · Individual &amp; Corporate
              </div>
            </div>
          )}

          {isWidgetVisible('Total Applications') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Total Applications']}</span>
                <FileText className="h-4 w-4 text-blue-800 dark:text-blue-400" aria-hidden="true" />
              </div>
              <div className="mt-2.5 text-2xl font-bold tracking-tight text-neutral-950 dark:text-white tabular-nums">
                {activeApplications} <span className="text-sm font-normal text-neutral-400">/ {totalAppsCount}</span>
              </div>
              <div className="mt-1.5 text-xs text-neutral-500 dark:text-neutral-400 tabular-nums">
                {pendingApplications} pending action
              </div>
            </div>
          )}

          {isWidgetVisible('Today Collection') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{period === 'Today' ? t.dashboardWidgets['Today Collection'] : `${period} Collection`}</span>
                <DollarSign className="h-4 w-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
              </div>
              <div className="mt-2.5 text-2xl font-bold tracking-tight text-neutral-950 dark:text-white font-mono tabular-nums">
                {formatCurrency(periodCollection)}
              </div>
              <div className="mt-1.5 text-xs text-neutral-500 dark:text-neutral-400 tabular-nums">
                Settled counter receipts · {formatDateIST(new Date())}
              </div>
            </div>
          )}

          {isWidgetVisible('Pending Payments') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Pending Payments']}</span>
                <Clock className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              </div>
              <div className="mt-2.5 text-2xl font-bold tracking-tight text-neutral-950 dark:text-white font-mono tabular-nums">
                {formatCurrency(pendingPaymentsTotal)}
              </div>
              <div className="mt-1.5 text-xs text-neutral-500 dark:text-neutral-400 tabular-nums">
                Outstanding fee balance across {pendingApplications} pending filings
              </div>
            </div>
          )}
        </section>
      )}

      {/* Role-Specific Financial & Governance Widgets (Admin / Manager) */}
      {(isWidgetVisible('Total Expenses') ||
        isWidgetVisible('Today Profit') ||
        isWidgetVisible('Pending Approvals') ||
        isWidgetVisible('Monthly Collection')) && (
        <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {role === 'ADMIN' && isWidgetVisible('Total Expenses') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Total Expenses']} ({period})</span>
                <Wallet className="h-4 w-4 text-neutral-500" />
              </div>
              <div className="mt-2 text-xl font-bold font-mono text-neutral-950 dark:text-white tabular-nums">
                {formatCurrency(totalExpenses)}
              </div>
              <div className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                Admin financial visibility
              </div>
            </div>
          )}

          {role === 'ADMIN' && isWidgetVisible('Today Profit') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Today Profit']}</span>
                <TrendingUp className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              </div>
              <div className="mt-2 text-xl font-bold font-mono text-emerald-700 dark:text-emerald-400 tabular-nums">
                {formatCurrency(todayProfit)}
              </div>
              <div className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                Service Charge − Cost − Expenses
              </div>
            </div>
          )}

          {isWidgetVisible('Pending Approvals') && (
            <button
              type="button"
              onClick={() => onNavigate(role === 'ADMIN' ? 'master-settings' : 'approvals')}
              className="text-left bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 hover:border-neutral-950 dark:hover:border-white rounded-lg p-5 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Pending Approvals']}</span>
                <ArrowUpRight className="h-4 w-4 text-blue-800 dark:text-blue-400" />
              </div>
              <div className="mt-2 text-xl font-bold font-mono text-neutral-950 dark:text-white tabular-nums">
                {pendingApprovalsCount}
              </div>
              <div className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                Registration, Cash Variance &amp; Settings Proposals
              </div>
            </button>
          )}

          {role === 'ADMIN' && isWidgetVisible('Monthly Collection') && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
                <span>{t.dashboardWidgets['Monthly Collection']}</span>
                <CreditCard className="h-4 w-4 text-blue-800 dark:text-blue-400" />
              </div>
              <div className="mt-2 text-xl font-bold font-mono text-neutral-950 dark:text-white tabular-nums">
                {formatCurrency(monthlyCollection)}
              </div>
              <div className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                {getCurrentFyLabelIST()} current month total
              </div>
            </div>
          )}
        </section>
      )}

      {/* Operational Alerts & Drill-Down Reminders */}
      {erpSummary && (
        <section
          aria-label="Operational Reminders"
          className="grid grid-cols-2 lg:grid-cols-4 gap-3"
        >
          <button
            type="button"
            onClick={() => (onOpenApplicationScope ? onOpenApplicationScope('all') : onNavigate('applications'))}
            className="text-left bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 hover:border-neutral-950 dark:hover:border-white rounded-lg p-3.5 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
              Pending Follow-ups
            </div>
            <div className="mt-1 text-lg font-bold font-mono text-neutral-950 dark:text-white tabular-nums">
              {erpSummary.reminders.pendingFollowUps}
            </div>
            <div className="text-[11px] text-blue-800 dark:text-blue-400 mt-0.5">
              Open queue &rarr;
            </div>
          </button>

          <button
            type="button"
            onClick={() =>
              onOpenApplicationScope ? onOpenApplicationScope('pending_docs') : onNavigate('applications')
            }
            className="text-left bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 hover:border-neutral-950 dark:hover:border-white rounded-lg p-3.5 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
              Missing / Pending Docs
            </div>
            <div className="mt-1 text-lg font-bold font-mono text-amber-600 dark:text-amber-400 tabular-nums">
              {erpSummary.reminders.missingOrPendingDocs}
            </div>
            <div className="text-[11px] text-blue-800 dark:text-blue-400 mt-0.5">
              Verify checklist &rarr;
            </div>
          </button>

          <button
            type="button"
            onClick={() =>
              onOpenApplicationScope ? onOpenApplicationScope('unassigned') : onNavigate('applications')
            }
            className="text-left bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 hover:border-neutral-950 dark:hover:border-white rounded-lg p-3.5 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
              Unassigned Queue
            </div>
            <div className="mt-1 text-lg font-bold font-mono text-neutral-950 dark:text-white tabular-nums">
              {erpSummary.reminders.unassignedApplications}
            </div>
            <div className="text-[11px] text-blue-800 dark:text-blue-400 mt-0.5">
              Claim / assign &rarr;
            </div>
          </button>

          <button
            type="button"
            onClick={() =>
              onOpenApplicationScope ? onOpenApplicationScope('overdue') : onNavigate('applications')
            }
            className="text-left bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 hover:border-neutral-950 dark:hover:border-white rounded-lg p-3.5 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
              Overdue SLA
            </div>
            <div className="mt-1 text-lg font-bold font-mono text-red-600 dark:text-red-400 tabular-nums">
              {erpSummary.reminders.overdueSlaApplications}
            </div>
            <div className="text-[11px] text-blue-800 dark:text-blue-400 mt-0.5">
              Inspect SLA &rarr;
            </div>
          </button>
        </section>
      )}

      {/* 5 Quick Actions Strip */}
      <section
        aria-label="Quick Actions"
        className="bg-neutral-50 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3"
      >
        <span className="text-xs font-semibold text-neutral-700 dark:text-neutral-200">
          {t.quickActions}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onNavigate('customers')}
            icon={<UserPlus className="h-3.5 w-3.5" />}
          >
            {t.addCustomer}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenQuickCreate('application')}
            icon={<FilePlus2 className="h-3.5 w-3.5" />}
          >
            {t.newApplication}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onNavigate('transactions')}
            icon={<CreditCard className="h-3.5 w-3.5" />}
          >
            {t.newPayment}
          </Button>
          {(role === 'ADMIN' || role === 'MANAGER') && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate('cashbook')}
              icon={<Printer className="h-3.5 w-3.5" />}
            >
              {t.createReceipt}
            </Button>
          )}
          {role === 'ADMIN' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate('expenses')}
              icon={<Receipt className="h-3.5 w-3.5" />}
            >
              {t.addExpense}
            </Button>
          )}
          {(role === 'ADMIN' || role === 'MANAGER') && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate('master-settings')}
              icon={<Settings className="h-3.5 w-3.5" />}
            >
              {t.navLabels['master-settings']}
            </Button>
          )}
        </div>
      </section>

      {/* Part 13: CSC Digital Service Center — 24 Operational KPIs */}
      {role !== 'CUSTOMER' && cscKpis && (() => {
        const useUnifiedCatalog = unifiedStats.totalServices > 0 || unifiedStats.categories > 0;
        const liveCategoriesCount = unifiedStats.categories || unifiedStats.totalCategories;
        const liveSubcategoriesCount = unifiedStats.subcategories || unifiedStats.totalSubcategories;
        const liveTotalServicesCount = unifiedStats.totalServices;
        const liveActiveServicesCount = unifiedStats.activeServices;
        const liveInactiveServicesCount = unifiedStats.inactiveServices;
        const liveCatalogSummary = formatCatalogCountSummary({
          categories: liveCategoriesCount,
          subcategories: liveSubcategoriesCount,
          totalServices: liveTotalServicesCount,
        });
        const liveOrdersCount = useUnifiedCatalog && unifiedStats.orders !== undefined ? unifiedStats.orders : cscKpis.totalOrders;
        const liveSalesAmount = useUnifiedCatalog && unifiedStats.sales !== undefined ? unifiedStats.sales : cscKpis.totalSales;
        const liveCollectionAmount = useUnifiedCatalog && unifiedStats.collection !== undefined ? unifiedStats.collection : cscKpis.totalCollection;
        const liveDueAmount = useUnifiedCatalog && unifiedStats.due !== undefined ? unifiedStats.due : cscKpis.totalDue;
        const liveTodaysSales = useUnifiedCatalog && unifiedStats.todaysSales !== undefined ? unifiedStats.todaysSales : cscKpis.todaysSales;
        const liveMonthlySales = useUnifiedCatalog && unifiedStats.monthlySales !== undefined ? unifiedStats.monthlySales : cscKpis.monthlySales;
        const liveCustomersCount = useUnifiedCatalog && unifiedStats.totalCustomers !== undefined ? Math.max(unifiedStats.totalCustomers, cscKpis.totalCustomers) : cscKpis.totalCustomers;
        return (
        <section
          aria-label="CSC Digital Center 24 Operational KPIs"
          className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-4"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-neutral-100 dark:border-neutral-800 pb-4">
            <div>
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                CSC Digital Service Center · 24 Live Operational KPIs
              </h3>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5 tabular-nums">
                Real-time telemetry across {liveCatalogSummary} ({liveActiveServicesCount} Active · {liveInactiveServicesCount} Inactive), PVC Printing, Grievances, PM-JAY, MMSBY &amp; e-KYC
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300">
                <span>From</span>
                <input
                  type="date"
                  value={kpiFromDate}
                  onChange={(e) => setKpiFromDate(e.target.value)}
                  className="h-8 px-2 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md font-mono text-neutral-900 dark:text-neutral-100"
                />
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300">
                <span>To</span>
                <input
                  type="date"
                  value={kpiToDate}
                  onChange={(e) => setKpiToDate(e.target.value)}
                  className="h-8 px-2 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md font-mono text-neutral-900 dark:text-neutral-100"
                />
              </label>
              {(kpiFromDate || kpiToDate) && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setKpiFromDate('');
                    setKpiToDate('');
                  }}
                >
                  Clear Dates
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => void loadCscKpis({ notifyOnError: true })} loading={cscKpiLoading}>
                Sync KPIs
              </Button>
            </div>
          </div>

          {/* 24 KPI Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Total Customers', value: String(liveCustomersCount), mono: false },
              { label: 'Total Categories', value: String(liveCategoriesCount), mono: false },
              { label: 'Total Services', value: String(liveTotalServicesCount), mono: false },
              { label: 'Active Services', value: String(liveActiveServicesCount), mono: false, tone: 'text-emerald-700 dark:text-emerald-400' },
              { label: 'Inactive Services', value: String(liveInactiveServicesCount), mono: false },
              { label: 'Total Orders', value: String(liveOrdersCount), mono: false },
              { label: 'Pending Applications', value: String(cscKpis.pendingApplications), mono: false, tone: 'text-amber-600 dark:text-amber-400' },
              { label: 'Processing Apps', value: String(cscKpis.processingApplications), mono: false, tone: 'text-blue-800 dark:text-blue-400' },
              { label: 'Completed Apps', value: String(cscKpis.completedApplications), mono: false, tone: 'text-emerald-700 dark:text-emerald-400' },
              { label: 'Total Sales', value: formatINR(liveSalesAmount), mono: true },
              { label: 'Total Collection', value: formatINR(liveCollectionAmount), mono: true, tone: 'text-emerald-700 dark:text-emerald-400' },
              { label: 'Total Due', value: formatINR(liveDueAmount), mono: true, tone: 'text-red-600 dark:text-red-400' },
              { label: "Today's Sales", value: formatINR(liveTodaysSales), mono: true },
              { label: 'Monthly Sales', value: formatINR(liveMonthlySales), mono: true },
              { label: 'PVC Individual Orders', value: String(cscKpis.pvcIndividualOrders), mono: false },
              { label: 'PVC Wholesale Orders', value: String(cscKpis.pvcWholesaleOrders), mono: false },
              { label: 'Total PVC Cards Printed', value: String(cscKpis.totalPvcCardsPrinted), mono: false },
              { label: 'PVC Pending Orders', value: String(cscKpis.pvcPendingOrders), mono: false, tone: 'text-amber-600 dark:text-amber-400' },
              { label: 'Total Grievances', value: String(cscKpis.totalGrievances), mono: false },
              { label: 'Pending Grievances', value: String(cscKpis.pendingGrievances), mono: false, tone: 'text-amber-600 dark:text-amber-400' },
              { label: 'MMSBY Orders', value: String(cscKpis.mmsbyOrders), mono: false },
              { label: 'Ayushman Bharat Orders', value: String(cscKpis.ayushmanBharatOrders), mono: false },
              { label: 'e-KYC Pending', value: String(cscKpis.ekycPending), mono: false, tone: 'text-amber-600 dark:text-amber-400' },
              { label: 'e-KYC Completed', value: String(cscKpis.ekycCompleted), mono: false, tone: 'text-emerald-700 dark:text-emerald-400' },
            ].map((kpi) => (
              <div
                key={kpi.label}
                className="bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md p-3"
              >
                <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400 truncate">
                  {kpi.label}
                </div>
                <div
                  className={`mt-1 text-base font-bold tabular-nums truncate ${
                    kpi.mono ? 'font-mono ' : ''
                  }${kpi.tone ?? 'text-neutral-950 dark:text-white'}`}
                >
                  {kpi.value}
                </div>
              </div>
            ))}
          </div>

          {/* Quick Module Links & Category / Trend Breakdown */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-2 border-t border-neutral-100 dark:border-neutral-800">
            <div className="lg:col-span-6 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-neutral-900 dark:text-white">
                  Category Revenue Breakdown
                </span>
                <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
                  Top active service categories
                </span>
              </div>
              {cscKpis.categoryBreakdown.length === 0 ? (
                <p className="text-xs text-neutral-500 dark:text-neutral-400 py-2">
                  Configure service rates and place CSC orders to view category revenue breakdown.
                </p>
              ) : (
                <div className="space-y-2">
                  {cscKpis.categoryBreakdown.slice(0, 5).map((cat) => {
                    const maxSales = Math.max(
                      1,
                      ...cscKpis.categoryBreakdown.map((c) => c.sales)
                    );
                    const pct = Math.min(100, Math.round((cat.sales / maxSales) * 100));
                    return (
                      <div key={cat.categoryName} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-neutral-800 dark:text-neutral-200 truncate">
                            {cat.categoryName} ({cat.orders})
                          </span>
                          <span className="font-mono font-medium text-neutral-950 dark:text-white tabular-nums shrink-0">
                            {formatINR(cat.sales)}
                          </span>
                        </div>
                        <div className="h-1.5 bg-neutral-100 dark:bg-neutral-800 rounded-full overflow-hidden">
                          <div className="h-full bg-blue-800 dark:bg-blue-500" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="lg:col-span-6 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-neutral-900 dark:text-white">
                    Recent Daily Sales Trend
                  </span>
                  <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
                    Sales vs Collection (INR)
                  </span>
                </div>
                {cscKpis.dailySalesTrend.length === 0 ? (
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 py-2">
                    No CSC orders recorded in the selected date window yet.
                  </p>
                ) : (
                  <div className="divide-y divide-neutral-100 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-md overflow-hidden">
                    {cscKpis.dailySalesTrend.slice(-4).map((d) => (
                      <div
                        key={d.date}
                        className="px-3 py-1.5 flex items-center justify-between text-xs bg-neutral-50/50 dark:bg-neutral-950/50"
                      >
                        <span className="font-mono text-neutral-700 dark:text-neutral-300 tabular-nums">
                          {formatDateIST(d.date)} · {d.orders} ord
                        </span>
                        <span className="font-mono text-neutral-950 dark:text-white tabular-nums">
                          Sales {formatINR(d.sales)} · Coll {formatINR(d.collection)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => onNavigate('csc-services')}>
                  CSC Services &amp; Rates
                </Button>
                <Button variant="outline" size="sm" onClick={() => onNavigate('csc-orders')}>
                  CSC Orders
                </Button>
                <Button variant="outline" size="sm" onClick={() => onNavigate('csc-pvc')}>
                  PVC Printing
                </Button>
                <Button variant="outline" size="sm" onClick={() => onNavigate('csc-grievances')}>
                  Grievance &amp; RTI
                </Button>
                <Button variant="outline" size="sm" onClick={() => onNavigate('csc-schemes')}>
                  Schemes Hub
                </Button>
                <Button variant="outline" size="sm" onClick={() => onNavigate('annapurna-yojana')}>
                  Annapurna Yojana
                </Button>
              </div>
            </div>
          </div>
        </section>
        );
      })()}

      {/* Main Content Split: Recent Applications Table + Overviews */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Recent Applications Operation Hub (8 cols) */}
        <section className="lg:col-span-8 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-4 sm:px-5 py-4 border-b border-neutral-200 dark:border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                  Recent Applications
                </h3>
                {statusFilter !== 'All' && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800">
                    {statusFilter} ({filteredApplications.length})
                  </span>
                )}
              </div>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
                Click any row to inspect full service details, or use the Operation Menu for filters, reports, and quick actions
              </p>
            </div>

            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 w-full sm:w-auto">
              <div className="relative flex-1 sm:w-52">
                <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={appSearch}
                  onChange={(e) => {
                    setAppSearch(e.target.value);
                    setAppPage(1);
                  }}
                  placeholder="Filter applications..."
                  aria-label="Filter recent applications"
                  className="w-full h-9 pl-8 pr-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md text-neutral-950 dark:text-neutral-100 focus:outline-none focus:border-blue-800"
                />
              </div>

              {/* Unified Operation Menu Dropdown */}
              <div ref={operationMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  aria-expanded={operationMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setOperationMenuOpen((prev) => !prev)}
                  className={`inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                    statusFilter !== 'All' || operationMenuOpen
                      ? 'border-blue-800 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200'
                      : 'border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                  }`}
                >
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                  <span>Operation Menu</span>
                  {statusFilter !== 'All' && (
                    <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded bg-blue-800 text-white dark:bg-blue-500 dark:text-neutral-950">
                      {statusFilter}
                    </span>
                  )}
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform ${operationMenuOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {operationMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 z-40 mt-2 w-80 sm:w-96 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg shadow-xl p-3 space-y-3"
                  >
                    {/* Section 1: Status Filter + Reset Filter */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                          Status Filter
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setStatusFilter('All');
                            setAppSearch('');
                            setAppPage(1);
                            setOperationMenuOpen(false);
                          }}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Reset Filter
                        </button>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                        {STATUS_FILTERS.map((status) => {
                          const active = statusFilter === status;
                          return (
                            <button
                              key={status}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              onClick={() => {
                                setStatusFilter(status);
                                setAppPage(1);
                                setOperationMenuOpen(false);
                              }}
                              className={`flex items-center justify-between px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                                active
                                  ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950 dark:border-white'
                                  : 'bg-neutral-50 dark:bg-neutral-950 text-neutral-700 dark:text-neutral-300 border-neutral-200 dark:border-neutral-800 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                              }`}
                            >
                              <span className="truncate">{status}</span>
                              <span className="font-mono text-[10px] opacity-80 tabular-nums ml-1">
                                {statusCountsMap[status]}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Section 2: Quick Operations Across All Services */}
                    <div className="pt-2.5 border-t border-neutral-100 dark:border-neutral-800 space-y-2">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                        All-Service Quick Operations
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 text-xs">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onOpenQuickCreate('application');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left font-medium text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <FilePlus2 className="h-3.5 w-3.5 text-blue-800 dark:text-blue-400 shrink-0" />
                          <span className="truncate">New Application</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            if (onOpenApplicationScope) {
                              onOpenApplicationScope('all');
                            } else {
                              onNavigate('applications');
                            }
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left font-medium text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <FolderKanban className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">All Applications</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onNavigate('csc-services');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <Layers className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">CSC Services &amp; Rates</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onNavigate('csc-orders');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <FileText className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">PAN / Aadhaar / Voter / Ration</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onNavigate('csc-pvc');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <CreditCard className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">PVC Card Printing</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onNavigate('csc-schemes');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <ArrowUpRight className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">Schemes Hub</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onNavigate('csc-grievances');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <Receipt className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">Grievance &amp; RTI</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOperationMenuOpen(false);
                            onNavigate('annapurna-yojana');
                          }}
                          className="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                        >
                          <Users className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
                          <span className="truncate">Annapurna Yojana</span>
                        </button>
                      </div>
                    </div>

                    {/* Section 3: Reports & Snapshot Sync */}
                    <div className="pt-2.5 border-t border-neutral-100 dark:border-neutral-800 flex flex-col gap-1">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOperationMenuOpen(false);
                          setReportModalOpen(true);
                        }}
                        className="w-full flex items-center justify-between px-2.5 py-2 rounded-md text-xs font-medium text-neutral-900 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-2">
                          <FileBarChart2 className="h-3.5 w-3.5 text-blue-800 dark:text-blue-400" />
                          View / Export Application Report
                        </span>
                        <span className="font-mono text-[10px] text-neutral-500">
                          {filteredApplications.length} rows
                        </span>
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOperationMenuOpen(false);
                          emitApiSyncTopic([
                            API_SYNC_TOPICS.applications,
                            API_SYNC_TOPICS.csc,
                            API_SYNC_TOPICS.reports,
                          ]);
                          void handleRefresh();
                        }}
                        className="w-full flex items-center justify-between px-2.5 py-2 rounded-md text-xs font-medium text-neutral-900 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-2">
                          <RefreshCw className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                          Sync Dashboard, KPIs &amp; Snapshot
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <DataTable
            columns={applicationColumns}
            data={paginatedApps.items}
            rowKey={(r) => r.applicationNo}
            loading={isRefreshing}
            pagination={paginatedApps.pagination}
            onPageChange={setAppPage}
            onRowClick={(row) => onSelectApplication(row)}
            emptyTitle="No matching applications"
            emptyDescription="Clear the filter or create a new application."
            emptyActionLabel="Reset Filters"
            onEmptyAction={() => {
              setAppSearch('');
              setStatusFilter('All');
              setAppPage(1);
            }}
          />
        </section>

        {/* Per-row Floating Operation / Actions Menu (Portal to prevent table overflow clipping) */}
        {rowMenuState &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={rowMenuRef}
              role="menu"
              style={{
                position: 'fixed',
                top: `${rowMenuState.top}px`,
                left: `${rowMenuState.left}px`,
                width: '236px',
              }}
              className="z-50 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg shadow-xl py-1.5 text-xs"
            >
              <div className="px-3 py-1.5 border-b border-neutral-100 dark:border-neutral-800">
                <div className="font-mono font-semibold text-neutral-950 dark:text-white truncate">
                  {rowMenuState.app.applicationNo}
                </div>
                <div className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                  {rowMenuState.app.customerName} · {rowMenuState.app.serviceName}
                </div>
              </div>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = rowMenuState.app;
                  setRowMenuState(null);
                  onSelectApplication(target);
                }}
                className="w-full flex items-center gap-2 px-3 py-2 text-left text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
              >
                <Eye className="h-3.5 w-3.5 text-neutral-500" />
                <span>Inspect Full Details</span>
              </button>

              {rowMenuState.app.status !== 'Completed' &&
                rowMenuState.app.liveStatus !== 'Rejected' &&
                rowMenuState.app.liveStatus !== 'Cancelled' && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={Boolean(completingAppNos[rowMenuState.app.applicationNo])}
                      onClick={() => {
                        const target = rowMenuState.app;
                        setRowMenuState(null);
                        void handleRowSingleStepComplete(target);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-left font-medium text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 cursor-pointer disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>Mark as Completed</span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        const target = rowMenuState.app;
                        setRowMenuState(null);
                        onSelectApplication(target);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-left text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                    >
                      <Wallet className="h-3.5 w-3.5 text-neutral-500" />
                      <span>Complete with Payment / Note...</span>
                    </button>
                  </>
                )}

              {rowMenuState.app.status === 'Pending' && onUpdateApplicationStatus && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    const target = rowMenuState.app;
                    setRowMenuState(null);
                    const ok = (await onUpdateApplicationStatus(target.id, 'Processing')) !== false;
                    if (ok) {
                      await loadCscKpis({ notifyOnError: false });
                    }
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-blue-800 dark:text-blue-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                >
                  <Clock className="h-3.5 w-3.5" />
                  <span>Move to Processing</span>
                </button>
              )}

              <div className="my-1 border-t border-neutral-100 dark:border-neutral-800" />

              {onOpenApplicationBill && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const appNo = rowMenuState.app.applicationNo;
                    setRowMenuState(null);
                    onOpenApplicationBill(appNo);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                >
                  <Printer className="h-3.5 w-3.5 text-neutral-500" />
                  <span>View / Print Bill</span>
                </button>
              )}

              {onOpenApplicationScope && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const appNo = rowMenuState.app.applicationNo;
                    setRowMenuState(null);
                    onOpenApplicationScope('all', appNo);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                >
                  <ExternalLink className="h-3.5 w-3.5 text-neutral-500" />
                  <span>Open Full Workspace</span>
                </button>
              )}

              {onOpenCustomerProfile && rowMenuState.app.customerCode && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const code = rowMenuState.app.customerCode!;
                    setRowMenuState(null);
                    onOpenCustomerProfile(code);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                >
                  <User className="h-3.5 w-3.5 text-neutral-500" />
                  <span>View Customer Profile</span>
                </button>
              )}
            </div>,
            document.body
          )}

        <ApplicationReportModal
          isOpen={reportModalOpen}
          onClose={() => setReportModalOpen(false)}
          applications={filteredApplications}
          totalWorkspaceApps={erpSummary?.kpis.totalApplications ?? displayApplications.length}
          activeStatusFilter={statusFilter}
          searchQuery={appSearch}
          erpSummary={erpSummary}
          isSyncing={isRefreshing}
          onSyncDashboard={async () => {
            await handleRefresh();
          }}
          onInspectApplication={onSelectApplication}
          onOpenApplicationBill={onOpenApplicationBill}
        />

        {/* Right Column: Application Status Overview + Service/Customer Overview (4 cols) */}
        <div className="lg:col-span-4 space-y-6">
          <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                Application Status Overview
              </h3>
              <span className="text-xs font-mono text-neutral-500 dark:text-neutral-400 tabular-nums">
                {statusBreakdown.total} total
              </span>
            </div>

            <div className="mt-4 h-2.5 w-full rounded-full bg-neutral-100 dark:bg-neutral-800 overflow-hidden flex">
              {statusBreakdown.items.map(
                (item) =>
                  item.count > 0 && (
                    <div
                      key={item.label}
                      style={{ width: `${item.pct}%` }}
                      className={`${item.barColor} h-full`}
                      title={`${item.label}: ${item.count}`}
                    />
                  )
              )}
            </div>

            <div className="mt-4 divide-y divide-neutral-100 dark:divide-neutral-800">
              {statusBreakdown.items.map((item) => (
                <div
                  key={item.label}
                  className="py-2.5 flex items-center justify-between text-xs"
                >
                  <StatusText status={item.label} />
                  <div className="flex items-center gap-3 font-mono tabular-nums">
                    <span className="text-neutral-950 dark:text-white font-semibold">{item.count}</span>
                    <span className="text-neutral-400 w-9 text-right">{item.pct}%</span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {role === 'ADMIN' && isWidgetVisible('Service-wise Reports') && serviceRates.length > 0 && (
            <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                  {t.dashboardWidgets['Service-wise Reports']}
                </h3>
                <button
                  type="button"
                  onClick={() => onNavigate('reports')}
                  className="text-xs font-medium text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  Open Reports
                </button>
              </div>
              <div className="mt-3 divide-y divide-neutral-100 dark:divide-neutral-800">
                {serviceRates.slice(0, 4).map((sr) => (
                  <div key={sr.serviceCode} className="py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-medium text-neutral-950 dark:text-white truncate">{sr.serviceName}</div>
                      <div className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400">
                        Charge {formatCurrency(sr.customerCharge)} · Cost {formatCurrency(sr.serviceCost)}
                      </div>
                    </div>
                    <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 shrink-0 tabular-nums">
                      +{formatCurrency(sr.profitAmount)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                Customer Overview
              </h3>
              <button
                type="button"
                onClick={() => onNavigate('customers')}
                className="text-xs font-medium text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
              >
                View all
              </button>
            </div>

            <div className="mt-4 grid grid-cols-3 gap-2 pb-4 border-b border-neutral-100 dark:border-neutral-800 text-center">
              <div className="py-2 bg-neutral-50 dark:bg-neutral-950 rounded">
                <div className="text-base font-bold text-neutral-950 dark:text-white tabular-nums">
                  {customerSegments.individual}
                </div>
                <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Individual</div>
              </div>
              <div className="py-2 bg-neutral-50 dark:bg-neutral-950 rounded">
                <div className="text-base font-bold text-neutral-950 dark:text-white tabular-nums">
                  {customerSegments.corporate}
                </div>
                <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Corporate</div>
              </div>
              <div className="py-2 bg-neutral-50 dark:bg-neutral-950 rounded">
                <div className="text-base font-bold text-neutral-950 dark:text-white tabular-nums">
                  {customerSegments.government}
                </div>
                <div className="text-[11px] text-neutral-500 dark:text-neutral-400">Gov.</div>
              </div>
            </div>

            <div className="mt-3 divide-y divide-neutral-100 dark:divide-neutral-800">
              {customers.slice(0, 4).map((cust) => (
                <div
                  key={cust.id}
                  className="py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    {onOpenCustomerProfile && cust.customerCode ? (
                      <button
                        type="button"
                        onClick={() => onOpenCustomerProfile(cust.customerCode)}
                        className="text-xs font-medium text-neutral-950 dark:text-white hover:text-blue-800 dark:hover:text-blue-400 hover:underline cursor-pointer truncate text-left block max-w-full"
                      >
                        {cust.fullName}{' '}
                        <span className="font-mono text-[11px] text-blue-800 dark:text-blue-400">
                          ({cust.customerCode})
                        </span>
                      </button>
                    ) : (
                      <div className="text-xs font-medium text-neutral-950 dark:text-white truncate">
                        {cust.fullName}
                      </div>
                    )}
                    <div className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                      {cust.segment} · {cust.totalApplications} applications
                    </div>
                  </div>
                  <div className="font-mono text-xs font-medium text-neutral-900 dark:text-neutral-200 tabular-nums shrink-0">
                    {formatCurrency(cust.totalSpent)}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      {/* Recent Transactions / Recent Activities Table */}
      {isWidgetVisible('Recent Activities') && (
        <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-4 sm:px-5 py-4 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                Recent Transactions
              </h3>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
                Latest payment collections across service counters
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate('transactions')}
            >
              View Ledger
            </Button>
          </div>

          <DataTable
            columns={transactionColumns}
            data={paginatedTxns.items}
            rowKey={(tRow) => tRow.id}
            loading={isRefreshing}
            pagination={paginatedTxns.pagination}
            onPageChange={setTxnPage}
          />
        </section>
      )}
    </div>
  );
};
