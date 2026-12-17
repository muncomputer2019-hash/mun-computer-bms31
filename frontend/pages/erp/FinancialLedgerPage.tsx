import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CreditCard,
  FileText,
  History,
  Pencil,
  Plus,
  Printer,
  Receipt,
  RotateCcw,
  Scissors,
  Wallet,
} from 'lucide-react';
import {
  DailyCashClosingRecord,
  ErpApplicationItem,
  ErpExpenseItem,
  ErpPaymentItem,
  ErpRefundItem,
  PageKey,
  PaymentCorrectionItem,
  UserProfile,
} from '../../modules/types';
import { erpApi } from '../../services/erpApi';
import { financeApi } from '../../services/financeApi';
import {
  PayrollRunDoc,
  saveApplicationToFirestore,
  saveExpenseToFirestore,
  savePaymentToFirestore,
  saveRefundToFirestore,
  subscribeApplicationsFromFirestore,
  subscribeExpensesFromFirestore,
  subscribePaymentsFromFirestore,
  subscribeRefundsFromFirestore,
} from '../../services/erpFirestore';
import {
  IncomeVoucherDoc,
  InvoiceDoc,
  ReceiptDoc,
  saveIncomeToFirestore,
  subscribeIncomeFromFirestore,
  subscribeInvoicesFromFirestore,
  subscribeReceiptsFromFirestore,
} from '../../services/erpLedgerFirestore';
import { useCloudSync } from '../../services/cloudSync';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { useCompanyBranding } from '../../services/companyBranding';
import { PrintDocumentFooter, PrintDocumentHeader } from '../../components/PrintLayout';
import { PaymentQrBox } from '../../components/PaymentQrBox';
import { computeTransactionRemainingReversible } from '../../../shared/paymentLedger';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { Pagination } from '../../components/Pagination';
import { StatusText } from '../../components/StatusText';
import { formatCurrency, paginateArray } from '../../services/apiClient';
import { formatAmountInWordsINR, formatDateIST, getTodayIsoIST } from '../../services/formatters';
import { CashbookDailyCounting } from './CashbookDailyCounting';

const EXPENSE_CATEGORIES = [
  'Employee Salary',
  'Office Utilities',
  'Rent & Premises',
  'Internet & Telecom',
  'Stationery & Printing',
  'Equipment & Maintenance',
  'Staff Welfare',
  'Travel & Conveyance',
] as const;

interface FinancialLedgerPageProps {
  currentUser: UserProfile;
  mode: 'transactions' | 'cashbook' | 'expenses' | 'income';
  dailyCashClosings: DailyCashClosingRecord[];
  onNavigate?: (page: PageKey) => void;
  onOpenApplicationBill?: (appNo: string) => void;
  onOpenCustomerProfile?: (customerId: string) => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const FinancialLedgerPage: React.FC<FinancialLedgerPageProps> = ({
  currentUser,
  mode,
  dailyCashClosings,
  onNavigate,
  onOpenApplicationBill,
  onOpenCustomerProfile,
  onShowToast,
}) => {
  const [basePayments, setBasePayments] = useState<ErpPaymentItem[]>([]);
  const [baseRefunds, setBaseRefunds] = useState<ErpRefundItem[]>([]);
  const [baseExpenses, setBaseExpenses] = useState<ErpExpenseItem[]>([]);
  const [baseIncome, setBaseIncome] = useState<IncomeVoucherDoc[]>([]);
  const [baseApplications, setBaseApplications] = useState<ErpApplicationItem[]>([]);
  const [cloudPayments, setCloudPayments] = useState<ErpPaymentItem[]>([]);
  const [cloudRefunds, setCloudRefunds] = useState<ErpRefundItem[]>([]);
  const [cloudExpenses, setCloudExpenses] = useState<ErpExpenseItem[]>([]);
  const [cloudInvoices, setCloudInvoices] = useState<InvoiceDoc[]>([]);
  const [cloudReceipts, setCloudReceipts] = useState<ReceiptDoc[]>([]);
  const [cloudIncome, setCloudIncome] = useState<IncomeVoucherDoc[]>([]);
  const [cloudApplications, setCloudApplications] = useState<ErpApplicationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingExp, setSavingExp] = useState(false);
  const [savingInc, setSavingInc] = useState(false);

  const [payrollRuns, setPayrollRuns] = useState<PayrollRunDoc[]>([]);
  const [expModalOpen, setExpModalOpen] = useState(false);
  const [expForm, setExpForm] = useState({
    category: 'Employee Salary',
    customCategory: '',
    description: '',
    counterCode: 'COUNTER-2',
    amount: 0,
    expenseDate: getTodayIsoIST(),
    payrollRunId: '',
    requireApproval: false,
  });

  const [editingExpense, setEditingExpense] = useState<ErpExpenseItem | null>(null);
  const [editExpForm, setEditExpForm] = useState({
    category: '',
    description: '',
    counterCode: 'COUNTER-2',
    amount: 0,
    expenseDate: getTodayIsoIST(),
    reason: '',
  });
  const [savingExpEdit, setSavingExpEdit] = useState(false);

  const [expActionModal, setExpActionModal] = useState<{
    mode: 'reject' | 'reverse';
    expense: ErpExpenseItem;
  } | null>(null);
  const [expActionReason, setExpActionReason] = useState('');
  const [expActionBusy, setExpActionBusy] = useState<string | null>(null);

  const [incModalOpen, setIncModalOpen] = useState(false);
  const [incForm, setIncForm] = useState({
    category: 'Printing & Lamination',
    description: '',
    counterCode: 'COUNTER-2',
    paymentMethod: 'Cash',
    amount: 0,
    serviceCost: '',
  });

  const [editingPayment, setEditingPayment] = useState<ErpPaymentItem | null>(null);
  const [editPayForm, setEditPayForm] = useState<{
    paymentMethod: ErpPaymentItem['paymentMethod'];
    upiReference: string;
    serviceName: string;
    notes: string;
    counterCode: string;
    recordedAt: string;
    editReason: string;
  }>({
    paymentMethod: 'Cash',
    upiReference: '',
    serviceName: '',
    notes: '',
    counterCode: 'COUNTER-2',
    recordedAt: getTodayIsoIST(),
    editReason: '',
  });
  const [editPayError, setEditPayError] = useState<string | null>(null);
  const [savingPayEdit, setSavingPayEdit] = useState(false);

  const [corrections, setCorrections] = useState<PaymentCorrectionItem[]>([]);
  const [correctingPayment, setCorrectingPayment] = useState<ErpPaymentItem | null>(null);
  const [corrForm, setCorrForm] = useState<{
    correctionType: 'VOID' | 'REFUND' | 'ADJUSTMENT';
    adjustmentDirection: 'DECREASE' | 'INCREASE';
    amount: number;
    refundMethod: 'Cash' | 'UPI' | 'Bank Transfer' | 'Original Mode';
    reason: string;
  }>({
    correctionType: 'VOID',
    adjustmentDirection: 'DECREASE',
    amount: 0,
    refundMethod: 'Cash',
    reason: '',
  });
  const [corrError, setCorrError] = useState<string | null>(null);
  const [savingCorr, setSavingCorr] = useState(false);
  const [reviewingCorrId, setReviewingCorrId] = useState<string | null>(null);
  const [corrRejectReasons, setCorrRejectReasons] = useState<Record<string, string>>({});

  const [printReceipt, setPrintReceipt] = useState<ErpPaymentItem | null>(null);
  const [printInvoice, setPrintInvoice] = useState<InvoiceDoc | null>(null);
  const [printCopyMode, setPrintCopyMode] = useState<'dual' | 'single'>('dual');
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [invoicesPage, setInvoicesPage] = useState(1);
  const [expensesPage, setExpensesPage] = useState(1);
  const { companyProfile, printSettings, paymentQrSettings } = useCompanyBranding();
  const cloudSync = useCloudSync();

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  const onShowToastRef = useRef(onShowToast);
  onShowToastRef.current = onShowToast;
  const hasLoadedFinanceRef = useRef(false);

  const loadFinance = useCallback(async (options?: { silent?: boolean }) => {
    const silent = Boolean(options?.silent) || hasLoadedFinanceRef.current;
    if (!silent) {
      setLoading(true);
    }
    try {
      const [res, incRes, appsRes, corrRes, empRes] = await Promise.all([
        erpApi.getFinanceLedger(),
        erpApi.listIncome().catch(() => ({ data: [] as IncomeVoucherDoc[] })),
        erpApi.listApplications().catch(() => ({ data: [] as ErpApplicationItem[] })),
        erpApi.listPaymentCorrections().catch(() => ({ data: [] as PaymentCorrectionItem[] })),
        financeApi.getEmployees().catch(() => ({ data: { employees: [], payrollRuns: [] as PayrollRunDoc[] } })),
      ]);
      hasLoadedFinanceRef.current = true;
      setBasePayments(res.data.payments);
      setBaseRefunds(res.data.refunds);
      setBaseExpenses(res.data.expenses);
      setBaseIncome(incRes.data);
      setBaseApplications(appsRes.data);
      setPayrollRuns(Array.isArray(empRes.data?.payrollRuns) ? empRes.data.payrollRuns : []);
      setCorrections(
        Array.isArray(res.data.corrections) && res.data.corrections.length > 0
          ? res.data.corrections
          : corrRes.data
      );
    } catch (err) {
      onShowToastRef.current('error', 'Finance Load Failed', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFinance({ silent: false });
    const handleRefresh = () => {
      void loadFinance({ silent: true });
    };
    window.addEventListener('mun:applications-changed', handleRefresh);
    window.addEventListener('mun:payments-changed', handleRefresh);
    return () => {
      window.removeEventListener('mun:applications-changed', handleRefresh);
      window.removeEventListener('mun:payments-changed', handleRefresh);
    };
  }, [loadFinance]);

  useEffect(() => {
    if (!activeSessionUid) return;
    const accessOpts = {
      role: currentUser.role,
      status: currentUser.status,
      uid: activeSessionUid,
    };
    const onSubError = (label: string) => (err: unknown) => {
      onShowToastRef.current('error', `${label} Sync Error`, extractFriendlyErrorMessage(err));
    };
    const unsubPay = subscribePaymentsFromFirestore(setCloudPayments, onSubError('Payments'), accessOpts);
    const unsubRef = subscribeRefundsFromFirestore(setCloudRefunds, onSubError('Refunds'), accessOpts);
    const unsubExp = subscribeExpensesFromFirestore(setCloudExpenses, onSubError('Expenses'), accessOpts);
    const unsubInv = subscribeInvoicesFromFirestore(setCloudInvoices, onSubError('Invoices'), accessOpts);
    const unsubRcpt = subscribeReceiptsFromFirestore(setCloudReceipts, onSubError('Receipts'), accessOpts);
    const unsubInc = subscribeIncomeFromFirestore(setCloudIncome, onSubError('Income'), accessOpts);
    const unsubApps = subscribeApplicationsFromFirestore(setCloudApplications, onSubError('Applications'), accessOpts);
    return () => {
      unsubPay();
      unsubRef();
      unsubExp();
      unsubInv();
      unsubRcpt();
      unsubInc();
      unsubApps();
    };
  }, [activeSessionUid, currentUser.role, currentUser.status]);

  const payments = useMemo(() => {
    const map = new Map<string, ErpPaymentItem>();
    for (const p of basePayments) map.set(p.transactionId, p);
    for (const p of cloudPayments) map.set(p.transactionId, p);
    return Array.from(map.values()).sort((a, b) =>
      String(b.recordedAt || '').localeCompare(String(a.recordedAt || ''))
    );
  }, [basePayments, cloudPayments]);

  const refunds = useMemo(() => {
    const map = new Map<string, ErpRefundItem>();
    for (const r of baseRefunds) map.set(r.refundId, r);
    for (const r of cloudRefunds) map.set(r.refundId, r);
    return Array.from(map.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }, [baseRefunds, cloudRefunds]);

  const expenses = useMemo(() => {
    const map = new Map<string, ErpExpenseItem>();
    for (const e of baseExpenses) map.set(e.voucherNo, e);
    for (const e of cloudExpenses) map.set(e.voucherNo, e);
    return Array.from(map.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }, [baseExpenses, cloudExpenses]);

  const incomeVouchers = useMemo(() => {
    const map = new Map<string, IncomeVoucherDoc>();
    for (const inc of baseIncome) map.set(inc.incomeNo, inc);
    for (const inc of cloudIncome) map.set(inc.incomeNo, inc);
    return Array.from(map.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }, [baseIncome, cloudIncome]);

  const directIncomeTotal = useMemo(
    () => incomeVouchers.filter((i) => i.status !== 'Pending').reduce((s, i) => s + Number(i.amount || 0), 0),
    [incomeVouchers]
  );

  const approvedCorrections = useMemo(
    () => corrections.filter((c) => c.status === 'Approved'),
    [corrections]
  );
  const approvedAdjustmentNet = useMemo(
    () =>
      approvedCorrections
        .filter((c) => c.correctionType === 'ADJUSTMENT')
        .reduce((s, c) => s + (c.adjustmentDirection === 'INCREASE' ? c.amount : -c.amount), 0),
    [approvedCorrections]
  );
  const approvedCorrectionRefunds = useMemo(
    () =>
      approvedCorrections
        .filter((c) => c.correctionType === 'REFUND')
        .reduce((s, c) => s + c.amount, 0),
    [approvedCorrections]
  );

  const totalCollected = Math.max(
    0,
    payments
      .filter((p) => p.verificationStatus === 'Confirmed' && !p.isVoided)
      .reduce((s, p) => s + p.amount, 0) +
      approvedAdjustmentNet +
      directIncomeTotal
  );
  const totalRefunded =
    refunds.filter((r) => r.status === 'Processed').reduce((s, r) => s + r.refundAmount, 0) +
    approvedCorrectionRefunds;
  const approvedExpensesCount = useMemo(
    () => expenses.filter((e) => e.status === 'Approved').length,
    [expenses]
  );
  const pendingExpensesCount = useMemo(
    () => expenses.filter((e) => e.status === 'Pending').length,
    [expenses]
  );
  const totalExpenses = useMemo(
    () => expenses.filter((e) => e.status === 'Approved').reduce((s, e) => s + Number(e.amount || 0), 0),
    [expenses]
  );
  const netCashbook = totalCollected - totalRefunded - totalExpenses;
  const totalInvoiceDiscounts = useMemo(
    () => cloudInvoices.reduce((s, inv) => s + Math.max(0, Number(inv.discountAmount || 0)), 0),
    [cloudInvoices]
  );

  const applicationsByNo = useMemo(() => {
    const map = new Map<string, ErpApplicationItem>();
    for (const a of baseApplications) map.set(a.applicationNo, a);
    for (const a of cloudApplications) map.set(a.applicationNo, a);
    return map;
  }, [baseApplications, cloudApplications]);

  const paymentByAppNo = useMemo(() => {
    const map = new Map<string, ErpPaymentItem>();
    for (const p of payments) {
      if (p.applicationNo && !p.isVoided && !map.has(p.applicationNo)) {
        map.set(p.applicationNo, p);
      }
    }
    return map;
  }, [payments]);

  const paginatedPayments = useMemo(() => paginateArray(payments, paymentsPage, 25), [payments, paymentsPage]);
  const paginatedInvoices = useMemo(
    () => paginateArray(cloudInvoices, invoicesPage, 25),
    [cloudInvoices, invoicesPage]
  );
  const paginatedExpenses = useMemo(
    () => paginateArray(expenses, expensesPage, 25),
    [expenses, expensesPage]
  );

  const isAdmin = currentUser.role === 'ADMIN';
  const isAuditor = currentUser.role === 'AUDITOR';
  const canManage = (currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && !isAuditor;
  const canApproveExpenses =
    !isAuditor &&
    Boolean(
      currentUser.permissions?.['expenses.APPROVE'] ||
        currentUser.role === 'ADMIN' ||
        currentUser.isMasterAdmin
    );
  const canEditTransactions = canManage;

  const openEditPaymentModal = useCallback((p: ErpPaymentItem) => {
    setEditPayError(null);
    setEditingPayment(p);
    setEditPayForm({
      paymentMethod: p.paymentMethod || 'Cash',
      upiReference: p.upiReference || '',
      serviceName: p.serviceName || '',
      notes: p.notes || '',
      counterCode: p.counterCode || 'COUNTER-2',
      recordedAt: String(p.recordedAt || getTodayIsoIST()).slice(0, 10),
      editReason: 'Receipt metadata correction',
    });
  }, []);

  const openCorrectPaymentModal = useCallback(
    (p: ErpPaymentItem) => {
      const rem = computeTransactionRemainingReversible({
        payment: p,
        refunds,
        corrections,
      });
      setCorrError(null);
      setCorrectingPayment(p);
      setCorrForm({
        correctionType: 'VOID',
        adjustmentDirection: 'DECREASE',
        amount: rem > 0 ? rem : Number(p.amount || 0),
        refundMethod: 'Cash',
        reason: '',
      });
    },
    [refunds, corrections]
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-neutral-950 dark:text-white capitalize">
            {mode === 'transactions'
              ? 'Transactions, Receipts & Refunds'
              : mode === 'cashbook'
                ? 'Counter Cashbook & Reconciliation'
                : mode === 'expenses'
                  ? 'Expenses & Disbursement Vouchers'
                  : 'Service Income & Net Revenue'}
          </h2>
          <p className="text-xs text-neutral-500 mt-1">
            Linked strictly to MCA Applications, MCR Receipts, MCI Invoices, MCRF Refund Guards &amp; Double-Entry General Ledger
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onNavigate && (
            <>
              <Button size="sm" variant="outline" onClick={() => onNavigate('chart-of-accounts')}>
                GL Vouchers &amp; CoA
              </Button>
              <Button size="sm" variant="outline" onClick={() => onNavigate('banking-csp')}>
                PNB CSP Isolated Desk
              </Button>
            </>
          )}
          {!isAuditor && mode === 'income' && (
            <Button size="sm" variant="primary" onClick={() => setIncModalOpen(true)} icon={<Plus className="h-3.5 w-3.5" />}>
              Log Income Voucher
            </Button>
          )}
          {!isAuditor && (mode === 'expenses' || mode === 'cashbook') && (
            <Button size="sm" variant="primary" onClick={() => setExpModalOpen(true)} icon={<Plus className="h-3.5 w-3.5" />}>
              Log Expense Voucher
            </Button>
          )}
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400 flex items-center justify-between">
            <span>Confirmed Collections &amp; Income</span>
            <CreditCard className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-xl font-bold font-mono tracking-tight text-neutral-950 dark:text-white">{formatCurrency(totalCollected)}</div>
          <div className="mt-1 text-[11px] text-neutral-500">
            {incomeVouchers.length} income voucher(s) · {cloudInvoices.length} invoice(s)
            {totalInvoiceDiscounts > 0 ? ` · Discounts: ${formatCurrency(totalInvoiceDiscounts)}` : ''}
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400 flex items-center justify-between">
            <span>Processed Refunds</span>
            <Receipt className="h-4 w-4 text-amber-600" />
          </div>
          <div className="mt-2 text-xl font-bold font-mono tracking-tight text-neutral-950 dark:text-white">{formatCurrency(totalRefunded)}</div>
          <div className="mt-1 text-[11px] text-neutral-500">{cloudReceipts.length} cloud receipt(s)</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400 flex items-center justify-between">
            <span>Operating Expenses (Approved)</span>
            <Wallet className="h-4 w-4 text-neutral-500" />
          </div>
          <div className="mt-2 text-xl font-bold font-mono tracking-tight text-neutral-950 dark:text-white">{formatCurrency(totalExpenses)}</div>
          <div className="mt-1 text-[11px] text-neutral-500">
            {approvedExpensesCount} approved{pendingExpensesCount > 0 ? ` · ${pendingExpensesCount} pending` : ''}
          </div>
        </div>
        <div className="bg-neutral-950 text-white dark:bg-black border border-neutral-900 dark:border-neutral-800 rounded-xl p-4 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Net Ledger Balance</div>
          <div className="mt-2 text-xl font-bold font-mono tracking-tight text-white">
            {formatCurrency(netCashbook)}
          </div>
          <div className="mt-1 text-[11px] text-neutral-400">
            Collections − Refunds − Approved Expenses
          </div>
        </div>
      </div>

      {loading ? (
        <div className="p-6 text-xs text-neutral-500">Loading financial records...</div>
      ) : (mode === 'transactions' || mode === 'income') ? (
        <div className="space-y-4">
          {incomeVouchers.length > 0 && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 text-xs font-semibold flex items-center justify-between">
                <span>Direct Service &amp; Counter Income Vouchers ({incomeVouchers.length})</span>
                <span className="font-mono text-emerald-700 dark:text-emerald-400">{formatCurrency(directIncomeTotal)}</span>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
                {incomeVouchers.map((inc) => {
                  const hasCost = typeof inc.serviceCost === 'number' && Number.isFinite(inc.serviceCost);
                  const netProfit = hasCost
                    ? Number(inc.profitAmount ?? Math.round((Number(inc.amount || 0) - Number(inc.serviceCost || 0)) * 100) / 100)
                    : null;
                  return (
                    <div key={inc.incomeNo} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="font-mono font-bold flex flex-wrap items-center gap-2">
                          <span>{inc.incomeNo} · {inc.category}</span>
                          <StatusText status={inc.status} />
                          {inc.glVoucherNo && (
                            <span className="text-[11px] font-normal text-neutral-500">GL {inc.glVoucherNo}</span>
                          )}
                        </div>
                        <div className="text-neutral-600 dark:text-neutral-300">
                          {inc.description} ({inc.paymentMethod}) · Counter {inc.counterCode}
                        </div>
                        <div className="text-[11px] text-neutral-500">
                          Date {formatDateIST(inc.incomeDate)} · By {inc.recordedBy}
                          {hasCost && netProfit !== null ? (
                            <span className="ml-2 font-mono text-neutral-700 dark:text-neutral-200">
                              · Service Cost: {formatCurrency(inc.serviceCost!)} · Net Profit (Service Income − Service Cost):{' '}
                              <strong className={netProfit >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600'}>
                                {formatCurrency(netProfit)}
                              </strong>
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="text-right font-mono">
                        <div className="font-bold text-sm text-emerald-700 dark:text-emerald-400">
                          {formatCurrency(inc.amount)}
                        </div>
                        {hasCost && netProfit !== null && (
                          <div className="text-[11px] text-neutral-600 dark:text-neutral-400">
                            Net Profit: {formatCurrency(netProfit)}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 text-xs font-semibold">
              Payment Receipts &amp; Tax Invoices ({payments.length})
            </div>
            <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
              {paginatedPayments.items.map((p) => {
                const latestEdit = p.editHistory && p.editHistory.length > 0 ? p.editHistory[0] : null;
                return (
                <div key={p.transactionId} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="font-mono font-bold flex flex-wrap items-center gap-2">
                      <span className={p.isVoided ? 'line-through text-neutral-400' : ''}>
                        {p.receiptNo} {p.invoiceNo ? `· ${p.invoiceNo}` : ''} · {p.applicationNo}
                      </span>
                      <StatusText status={p.isVoided ? 'VOIDED' : p.verificationStatus} />
                    </div>
                    <div className="text-neutral-600 dark:text-neutral-300 flex flex-wrap items-center gap-1">
                      {onOpenCustomerProfile && p.customerId ? (
                        <button
                          type="button"
                          onClick={() => onOpenCustomerProfile(p.customerId)}
                          className="font-medium text-blue-800 dark:text-blue-400 hover:underline cursor-pointer text-left"
                          title={`Open ${p.customerName} (${p.customerId}) profile`}
                        >
                          {p.customerName} ({p.customerId})
                        </button>
                      ) : (
                        <span>{p.customerName}</span>
                      )}
                      <span>
                        — {p.serviceName} ({p.paymentMethod}{p.upiReference ? ` · ${p.upiReference}` : ''})
                      </span>
                    </div>
                    <div className="text-[11px] text-neutral-500 flex flex-wrap items-center gap-2">
                      <span>
                        Counter {p.counterCode} · {formatDateIST(p.recordedAt.slice(0, 10))}
                      </span>
                      {p.isVoided && (
                        <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-medium">
                          <Ban className="h-3 w-3 shrink-0" />
                          Voided{p.voidCorrectionId ? ` (${p.voidCorrectionId})` : ''}
                          {p.voidReason ? ` · ${p.voidReason}` : ''}
                        </span>
                      )}
                      {latestEdit && (
                        <span className="inline-flex items-center gap-1 text-blue-800 dark:text-blue-400 font-medium">
                          <History className="h-3 w-3 shrink-0" />
                          Metadata edited by {latestEdit.editedBy} on {formatDateIST(latestEdit.editedAt.slice(0, 10))}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`font-mono font-bold text-sm ${p.isVoided ? 'line-through text-neutral-400' : ''}`}>
                      {formatCurrency(p.amount)}
                    </span>
                    {canManage && !p.isVoided && p.verificationStatus === 'Pending Verification' && (
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<CheckCircle2 className="h-3 w-3" />}
                        onClick={async () => {
                          try {
                            let updated: ErpPaymentItem | null = null;
                            try {
                              const res = await erpApi.verifyPayment(p.transactionId, 'Confirmed');
                              updated = res.data;
                            } catch (apiErr) {
                              const msg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
                              if (!(msg.includes('not found') || msg.includes('404'))) throw apiErr;
                              updated = {
                                ...p,
                                verificationStatus: 'Confirmed',
                                verifiedBy: currentUser.userId,
                              };
                            }
                            const saved = await savePaymentToFirestore(updated);
                            setCloudPayments((prev) => [
                              saved,
                              ...prev.filter((item) => item.transactionId !== saved.transactionId),
                            ]);
                            onShowToast('success', 'UPI Settlement Verified & Saved');
                          } catch (err) {
                            onShowToast('error', 'Verification Failed', extractFriendlyErrorMessage(err));
                          }
                        }}
                      >
                        Verify UPI
                      </Button>
                    )}
                    {canEditTransactions && !p.isVoided && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<Pencil className="h-3 w-3" />}
                        onClick={() => openEditPaymentModal(p)}
                      >
                        Edit Metadata
                      </Button>
                    )}
                    {canEditTransactions && !p.isVoided && p.verificationStatus === 'Confirmed' && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<RotateCcw className="h-3 w-3" />}
                        onClick={() => openCorrectPaymentModal(p)}
                      >
                        Correct Payment
                      </Button>
                    )}
                    {onOpenApplicationBill && p.applicationNo && (
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<Printer className="h-3 w-3" />}
                        onClick={() => onOpenApplicationBill(p.applicationNo)}
                      >
                        View / Print Bill
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      icon={<Printer className="h-3 w-3" />}
                      onClick={() => setPrintReceipt(p)}
                    >
                      A4 Print
                    </Button>
                  </div>
                </div>
                );
              })}
              {payments.length === 0 && (
                <div className="p-6 text-center text-neutral-500">
                  No payment receipts recorded yet.
                </div>
              )}
            </div>
            {paginatedPayments.pagination.totalPages > 1 && (
              <Pagination pagination={paginatedPayments.pagination} onPageChange={setPaymentsPage} />
            )}
          </div>

          {corrections.length > 0 && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 text-xs font-semibold flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <RotateCcw className="h-3.5 w-3.5 text-neutral-500" />
                  <span>Linked Payment Corrections &amp; Approvals ({corrections.length})</span>
                </span>
                <span className="text-[11px] text-neutral-500 font-normal">
                  {corrections.filter((c) => c.status === 'Pending').length} pending Admin approval
                </span>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
                {corrections.map((c) => (
                  <div key={c.correctionId} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-0.5">
                      <div className="font-mono font-bold flex flex-wrap items-center gap-2">
                        <span>{c.correctionId}</span>
                        <span className="text-neutral-500">·</span>
                        <span>
                          {c.correctionType}
                          {c.adjustmentDirection ? ` (${c.adjustmentDirection})` : ''}
                        </span>
                        <span className="text-neutral-500">·</span>
                        <span>{c.linkedReceiptNo || c.linkedTransactionId}</span>
                        <span className="text-neutral-500">·</span>
                        <span>{c.applicationNo}</span>
                        <StatusText status={c.status} />
                      </div>
                      <div className="text-neutral-600 dark:text-neutral-300">
                        {c.customerName} ({c.customerId}) — Reason: {c.reason}
                      </div>
                      <div className="text-[11px] text-neutral-500 font-mono">
                        Requested by {c.requestedBy} ({c.requestedByRole}) · {formatDateIST(c.createdAt.slice(0, 10))}
                        {c.approvedBy ? ` · Approved by ${c.approvedBy}` : ''}
                        {c.rejectedBy ? ` · Rejected by ${c.rejectedBy}${c.rejectionReason ? ` (${c.rejectionReason})` : ''}` : ''}
                        {c.glVoucherNo ? ` · GL ${c.glVoucherNo}` : ''}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-sm">{formatCurrency(c.amount)}</span>
                      {isAdmin && c.status === 'Pending' && (
                        <>
                          <input
                            type="text"
                            value={corrRejectReasons[c.correctionId] ?? ''}
                            onChange={(e) =>
                              setCorrRejectReasons((prev) => ({
                                ...prev,
                                [c.correctionId]: e.target.value,
                              }))
                            }
                            placeholder="Rejection note (optional)"
                            className="h-8 px-2 text-[11px] border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 w-40"
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            loading={reviewingCorrId === c.correctionId}
                            disabled={Boolean(reviewingCorrId)}
                            onClick={async () => {
                              setReviewingCorrId(c.correctionId);
                              try {
                                const res = await erpApi.reviewPaymentCorrection(c.correctionId, 'Approved');
                                if (res.data.payment) {
                                  await savePaymentToFirestore(
                                    res.data.payment,
                                    res.data.application || undefined
                                  ).catch(() => {});
                                }
                                onShowToast('success', 'Correction Approved & GL Posted', c.correctionId);
                                void loadFinance();
                              } catch (err) {
                                onShowToast('error', 'Approval Failed', extractFriendlyErrorMessage(err));
                              } finally {
                                setReviewingCorrId(null);
                              }
                            }}
                          >
                            Approve
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            loading={reviewingCorrId === c.correctionId}
                            disabled={Boolean(reviewingCorrId)}
                            onClick={async () => {
                              setReviewingCorrId(c.correctionId);
                              try {
                                const reasonNote =
                                  (corrRejectReasons[c.correctionId] || '').trim() ||
                                  'Rejected by Admin';
                                await erpApi.reviewPaymentCorrection(c.correctionId, 'Rejected', reasonNote);
                                onShowToast('info', 'Correction Rejected', c.correctionId);
                                void loadFinance();
                              } catch (err) {
                                onShowToast('error', 'Rejection Failed', extractFriendlyErrorMessage(err));
                              } finally {
                                setReviewingCorrId(null);
                              }
                            }}
                          >
                            Reject
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {cloudInvoices.length > 0 && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 text-xs font-semibold flex items-center gap-1.5">
                <FileText className="h-3.5 w-3.5 text-neutral-500" />
                <span>Synced Tax &amp; Service Invoices ({cloudInvoices.length})</span>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
                {paginatedInvoices.items.map((inv) => {
                  const linkedPay = paymentByAppNo.get(inv.applicationNo);
                  return (
                  <div key={inv.invoiceNo} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-mono font-bold">
                        {inv.invoiceNo} · {inv.applicationNo}
                      </div>
                      <div className="text-neutral-600 dark:text-neutral-300">
                        {onOpenCustomerProfile && inv.customerId ? (
                          <button
                            type="button"
                            onClick={() => onOpenCustomerProfile(inv.customerId)}
                            className="font-medium text-blue-800 dark:text-blue-400 hover:underline cursor-pointer text-left"
                          >
                            {inv.customerName} ({inv.customerId})
                          </button>
                        ) : (
                          <span>
                            {inv.customerName} ({inv.customerId})
                          </span>
                        )}{' '}
                        — {inv.serviceName}
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        Status: {inv.status} · Issued {formatDateIST(inv.issuedDate)}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="text-right font-mono tabular-nums mr-1">
                        <div className="font-bold">{formatCurrency(inv.totalAmount)}</div>
                        {(inv.discountAmount ?? 0) > 0 && (
                          <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                            Sub {formatCurrency(inv.subtotal)} − Disc {formatCurrency(inv.discountAmount!)}
                            {inv.discountType === 'PERCENT' && inv.discountValue ? ` (${inv.discountValue}%)` : ''}
                            {inv.discountReason ? ` · ${inv.discountReason}` : ''}
                          </div>
                        )}
                        <div className="text-[11px] text-neutral-500">
                          Paid {formatCurrency(inv.paidAmount)} · Due {formatCurrency(inv.balanceDue)}
                        </div>
                      </div>
                      {canEditTransactions && linkedPay && !linkedPay.isVoided && (
                        <Button
                          size="sm"
                          variant="outline"
                          icon={<Pencil className="h-3 w-3" />}
                          onClick={() => openEditPaymentModal(linkedPay)}
                        >
                          Edit Metadata
                        </Button>
                      )}
                      {onOpenApplicationBill && inv.applicationNo && (
                        <Button
                          size="sm"
                          variant="primary"
                          icon={<Printer className="h-3 w-3" />}
                          onClick={() => onOpenApplicationBill(inv.applicationNo)}
                        >
                          View / Print Bill
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<Printer className="h-3 w-3" />}
                        onClick={() => setPrintInvoice(inv)}
                      >
                        A4 Print
                      </Button>
                    </div>
                  </div>
                  );
                })}
              </div>
              {paginatedInvoices.pagination.totalPages > 1 && (
                <Pagination pagination={paginatedInvoices.pagination} onPageChange={setInvoicesPage} />
              )}
            </div>
          )}

          {refunds.length > 0 && (
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 text-xs font-semibold">
                Cancellation Refunds ({refunds.length})
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
                {refunds.map((r) => (
                  <div key={r.refundId} className="p-3 flex items-center justify-between">
                    <div>
                      <span className="font-mono font-bold">{r.refundId}</span> · {r.applicationNo} · {r.refundReason} ({r.status})
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold">{formatCurrency(r.refundAmount)}</span>
                      {currentUser.role === 'ADMIN' && r.status === 'Pending' && (
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={async () => {
                            try {
                              let updated: ErpRefundItem | null = null;
                              try {
                                const res = await erpApi.processRefund(r.refundId, 'Processed');
                                updated = res.data;
                              } catch (apiErr) {
                                const msg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
                                if (!(msg.includes('not found') || msg.includes('404'))) throw apiErr;
                                updated = {
                                  ...r,
                                  status: 'Processed',
                                  approvedBy: r.approvedBy || currentUser.userId,
                                  processedBy: currentUser.userId,
                                  processedAt: new Date().toISOString(),
                                };
                              }
                              const saved = await saveRefundToFirestore(updated);
                              setCloudRefunds((prev) => [
                                saved,
                                ...prev.filter((item) => item.refundId !== saved.refundId),
                              ]);
                              onShowToast('success', 'Refund Processed & Saved', r.refundId);
                            } catch (err) {
                              onShowToast('error', 'Refund Failed', extractFriendlyErrorMessage(err));
                            }
                          }}
                        >
                          Process Refund
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : mode === 'expenses' ? (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden text-xs">
          <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold flex flex-wrap items-center justify-between gap-2">
            <span>Expense Vouchers ({expenses.length})</span>
            <span className="font-mono text-neutral-600 dark:text-neutral-300">
              Approved Total: {formatCurrency(totalExpenses)}
              {pendingExpensesCount > 0 ? ` · ${pendingExpensesCount} Pending Approval` : ''}
            </span>
          </div>
          <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {paginatedExpenses.items.map((e) => {
              const canEditPending =
                !isAuditor &&
                e.status === 'Pending' &&
                (e.recordedBy === currentUser.userId || canManage);
              const canReverseApproved =
                !isAuditor && e.status === 'Approved' && (canApproveExpenses || canManage);
              return (
                <div key={e.voucherNo} className="p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-mono font-bold flex flex-wrap items-center gap-2">
                      <span className={e.status === 'Reversed' || e.status === 'Rejected' ? 'line-through text-neutral-400' : ''}>
                        {e.voucherNo} · {e.category}
                      </span>
                      <StatusText status={e.status} />
                    </div>
                    <div className="text-neutral-600 dark:text-neutral-300">
                      {e.description} · Counter {e.counterCode} · Mode {e.paymentMode || 'Cash'} · Date {formatDateIST(e.expenseDate)} · By {e.recordedBy}
                    </div>
                    <div className="text-[11px] text-neutral-500 flex flex-wrap items-center gap-2">
                      {e.payrollRunId && (
                        <span className="font-mono text-neutral-700 dark:text-neutral-300">
                          Payroll Run: {e.payrollRunId}
                        </span>
                      )}
                      {e.glVoucherNo && (
                        <span className="font-mono text-neutral-700 dark:text-neutral-300">
                          GL: {e.glVoucherNo}
                        </span>
                      )}
                      {e.approvedBy && <span>Approved by {e.approvedBy}</span>}
                      {e.rejectedBy && (
                        <span className="text-red-600 dark:text-red-400">
                          Rejected by {e.rejectedBy}{e.rejectionReason ? `: ${e.rejectionReason}` : ''}
                        </span>
                      )}
                      {e.reversedBy && (
                        <span className="text-amber-700 dark:text-amber-400">
                          Reversed by {e.reversedBy}
                          {e.reversalVoucherNo ? ` (${e.reversalVoucherNo})` : ''}
                          {e.reversalReason ? `: ${e.reversalReason}` : ''}
                        </span>
                      )}
                      {e.editedBy && <span>Edited by {e.editedBy}</span>}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`font-mono font-bold text-sm ${
                        e.status === 'Reversed' || e.status === 'Rejected'
                          ? 'line-through text-neutral-400'
                          : ''
                      }`}
                    >
                      {formatCurrency(e.amount)}
                    </span>
                    {e.status === 'Pending' && canApproveExpenses && (
                      <>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={expActionBusy === e.voucherNo}
                          disabled={Boolean(expActionBusy)}
                          onClick={async () => {
                            setExpActionBusy(e.voucherNo);
                            try {
                              const res = await erpApi.approveExpense(e.voucherNo);
                              const saved = await saveExpenseToFirestore(res.data);
                              setBaseExpenses((prev) =>
                                prev.map((item) => (item.voucherNo === saved.voucherNo ? saved : item))
                              );
                              setCloudExpenses((prev) => [
                                saved,
                                ...prev.filter((item) => item.voucherNo !== saved.voucherNo),
                              ]);
                              onShowToast('success', 'Expense Approved & Posted to GL', saved.voucherNo);
                            } catch (err) {
                              onShowToast('error', 'Approval Failed', extractFriendlyErrorMessage(err));
                            } finally {
                              setExpActionBusy(null);
                            }
                          }}
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={Boolean(expActionBusy)}
                          onClick={() => {
                            setExpActionReason('');
                            setExpActionModal({ mode: 'reject', expense: e });
                          }}
                        >
                          Reject
                        </Button>
                      </>
                    )}
                    {canEditPending && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<Pencil className="h-3 w-3" />}
                        onClick={() => {
                          setEditingExpense(e);
                          setEditExpForm({
                            category: e.category,
                            description: e.description,
                            counterCode: e.counterCode || 'COUNTER-2',
                            amount: Number(e.amount),
                            expenseDate: String(e.expenseDate || getTodayIsoIST()).slice(0, 10),
                            reason: '',
                          });
                        }}
                      >
                        Edit
                      </Button>
                    )}
                    {canReverseApproved && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<RotateCcw className="h-3 w-3" />}
                        onClick={() => {
                          setExpActionReason('');
                          setExpActionModal({ mode: 'reverse', expense: e });
                        }}
                      >
                        Reverse
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
            {expenses.length === 0 && (
              <div className="p-6 text-center text-neutral-500">No expense vouchers recorded yet.</div>
            )}
          </div>
          {paginatedExpenses.pagination.totalPages > 1 && (
            <Pagination pagination={paginatedExpenses.pagination} onPageChange={setExpensesPage} />
          )}
        </div>
      ) : (
        <CashbookDailyCounting
          currentUser={currentUser}
          dailyCashClosings={dailyCashClosings}
          onRefreshFinance={() => {
            void loadFinance();
          }}
          onShowToast={onShowToast}
          onNavigate={onNavigate}
        />
      )}

      {/* Direct Income Voucher Modal */}
      <Modal isOpen={incModalOpen} onClose={() => setIncModalOpen(false)} title="Record Direct Income Voucher">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSavingInc(true);
            try {
              const trimmedCost = incForm.serviceCost.trim();
              const parsedCost = trimmedCost !== '' ? Number(trimmedCost) : undefined;
              const apiRes = await erpApi.createIncome({
                category: incForm.category.trim() || 'Service Income',
                description: incForm.description.trim() || 'Counter Income',
                counterCode: incForm.counterCode.trim() || 'COUNTER-2',
                paymentMethod: incForm.paymentMethod,
                amount: Number(incForm.amount),
                ...(parsedCost !== undefined && Number.isFinite(parsedCost) ? { serviceCost: parsedCost } : {}),
                incomeDate: getTodayIsoIST(),
              });
              const saved = await saveIncomeToFirestore(apiRes.data);
              setBaseIncome((prev) => [saved, ...prev.filter((item) => item.incomeNo !== saved.incomeNo)]);
              setCloudIncome((prev) => [saved, ...prev.filter((item) => item.incomeNo !== saved.incomeNo)]);
              setIncModalOpen(false);
              setIncForm({
                category: 'Printing & Lamination',
                description: '',
                counterCode: 'COUNTER-2',
                paymentMethod: 'Cash',
                amount: 0,
                serviceCost: '',
              });
              onShowToast('success', 'Income Voucher Saved & Posted to GL', saved.incomeNo);
            } catch (err) {
              onShowToast('error', 'Income Recording Failed', extractFriendlyErrorMessage(err));
            } finally {
              setSavingInc(false);
            }
          }}
          className="space-y-3 text-xs"
        >
          <input
            required
            value={incForm.category}
            onChange={(e) => setIncForm({ ...incForm, category: e.target.value })}
            placeholder="Income Category (e.g. Printing & Lamination)"
            className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
          />
          <input
            required
            value={incForm.description}
            onChange={(e) => setIncForm({ ...incForm, description: e.target.value })}
            placeholder="Description"
            className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
          />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Service Income (₹)</label>
              <input
                type="number"
                required
                min={1}
                step="0.01"
                value={incForm.amount}
                onChange={(e) => setIncForm({ ...incForm, amount: Number(e.target.value) })}
                placeholder="Amount (₹)"
                className="w-full h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Service Cost (Optional, ₹)</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={incForm.serviceCost}
                onChange={(e) => setIncForm({ ...incForm, serviceCost: e.target.value })}
                placeholder="Optional cost"
                className="w-full h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Payment Mode</label>
              <select
                value={incForm.paymentMethod}
                onChange={(e) => setIncForm({ ...incForm, paymentMethod: e.target.value })}
                className="w-full h-9 px-2 border rounded bg-white dark:bg-neutral-950"
              >
                <option value="Cash">Cash</option>
                <option value="UPI">UPI</option>
                <option value="Card">Card</option>
                <option value="Bank Transfer">Bank Transfer</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Counter</label>
              <input
                value={incForm.counterCode}
                onChange={(e) => setIncForm({ ...incForm, counterCode: e.target.value })}
                className="w-full h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
              />
            </div>
          </div>
          {incForm.serviceCost.trim() !== '' && Number.isFinite(Number(incForm.serviceCost)) && (
            <div className="p-2.5 rounded border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 font-mono">
              Net Profit = Service Income − Service Cost:{' '}
              <strong>
                {formatCurrency(Math.round((Number(incForm.amount || 0) - Number(incForm.serviceCost || 0)) * 100) / 100)}
              </strong>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setIncModalOpen(false)}>Cancel</Button>
            <Button type="submit" size="sm" variant="primary" loading={savingInc}>Save Income Voucher</Button>
          </div>
        </form>
      </Modal>

      {/* Expense Modal */}
      <Modal isOpen={expModalOpen} onClose={() => setExpModalOpen(false)} title="Record Expense Voucher">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const resolvedCategory =
              expForm.category === '__CUSTOM__'
                ? expForm.customCategory.trim()
                : expForm.category.trim();
            if (!resolvedCategory) {
              onShowToast('error', 'Category Required', 'Select or enter an expense category.');
              return;
            }
            setSavingExp(true);
            try {
              const res = await erpApi.createExpense({
                category: resolvedCategory,
                description: expForm.description,
                counterCode: expForm.counterCode,
                amount: Number(expForm.amount),
                expenseDate: expForm.expenseDate || getTodayIsoIST(),
                paymentMode: 'Cash',
                ...(expForm.payrollRunId ? { payrollRunId: expForm.payrollRunId } : {}),
                ...(expForm.requireApproval ? { requireApproval: true, status: 'Pending' } : {}),
              });
              const saved = await saveExpenseToFirestore(res.data);
              setBaseExpenses((prev) => [saved, ...prev.filter((item) => item.voucherNo !== saved.voucherNo)]);
              setCloudExpenses((prev) => [
                saved,
                ...prev.filter((item) => item.voucherNo !== saved.voucherNo),
              ]);
              setExpModalOpen(false);
              setExpForm({
                category: 'Employee Salary',
                customCategory: '',
                description: '',
                counterCode: 'COUNTER-2',
                amount: 0,
                expenseDate: getTodayIsoIST(),
                payrollRunId: '',
                requireApproval: false,
              });
              void loadFinance();
              onShowToast(
                'success',
                saved.status === 'Pending' ? 'Expense Submitted for Approval' : 'Expense Approved & Saved to GL',
                saved.voucherNo
              );
            } catch (err) {
              onShowToast('error', 'Expense Recording Failed', extractFriendlyErrorMessage(err));
            } finally {
              setSavingExp(false);
            }
          }}
          className="space-y-3 text-xs"
        >
          <div>
            <label className="block text-[11px] text-neutral-500 mb-1">Expense Category</label>
            <select
              value={expForm.category}
              onChange={(e) =>
                setExpForm((prev) => ({
                  ...prev,
                  category: e.target.value,
                  payrollRunId: e.target.value === 'Employee Salary' ? prev.payrollRunId : '',
                }))
              }
              className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
            >
              {EXPENSE_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
              <option value="__CUSTOM__">Other (Custom Category)</option>
            </select>
          </div>

          {expForm.category === '__CUSTOM__' && (
            <input
              required
              value={expForm.customCategory}
              onChange={(e) => setExpForm({ ...expForm, customCategory: e.target.value })}
              placeholder="Enter custom expense category"
              className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
            />
          )}

          {expForm.category === 'Employee Salary' && payrollRuns.length > 0 && (
            <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-1.5">
              <label className="block text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
                Link Payroll Run from Employees &amp; Payroll (Optional)
              </label>
              <select
                value={expForm.payrollRunId}
                onChange={(e) => {
                  const runId = e.target.value;
                  const chosen = payrollRuns.find((r) => r.runId === runId);
                  if (!chosen) {
                    setExpForm((prev) => ({ ...prev, payrollRunId: '' }));
                    return;
                  }
                  setExpForm((prev) => ({
                    ...prev,
                    payrollRunId: chosen.runId,
                    description: `Salary Disbursement · Payroll ${chosen.monthCode} (${chosen.runId}, ${chosen.employeeCount} staff)`,
                    amount: Number(chosen.netPayableTotal ?? chosen.totalNet ?? 0),
                    expenseDate: chosen.runDate || getTodayIsoIST(),
                  }));
                }}
                className="w-full h-8 px-2.5 border rounded bg-white dark:bg-neutral-950 font-mono"
              >
                <option value="">-- Manual Salary Entry (No Payroll Batch Link) --</option>
                {payrollRuns.map((run) => {
                  const alreadyLinked = Boolean(run.expenseVoucherNo) || expenses.some(
                    (ex) => ex.payrollRunId === run.runId && ex.status !== 'Rejected' && ex.status !== 'Reversed'
                  );
                  return (
                    <option key={run.runId} value={run.runId} disabled={alreadyLinked}>
                      {run.runId} · {run.monthCode} · {formatCurrency(run.netPayableTotal ?? run.totalNet ?? 0)}
                      {alreadyLinked ? ` (Already linked: ${run.expenseVoucherNo || 'Recorded'})` : ''}
                    </option>
                  );
                })}
              </select>
            </div>
          )}

          <input
            required
            value={expForm.description}
            onChange={(e) => setExpForm({ ...expForm, description: e.target.value })}
            placeholder="Description"
            className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
          />
          <div className="grid grid-cols-3 gap-2">
            <input
              type="number"
              required
              min={1}
              step="0.01"
              value={expForm.amount}
              onChange={(e) => setExpForm({ ...expForm, amount: Number(e.target.value) })}
              placeholder="Amount (₹)"
              className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
            />
            <input
              value={expForm.counterCode}
              onChange={(e) => setExpForm({ ...expForm, counterCode: e.target.value })}
              className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
            />
            <input
              type="date"
              value={expForm.expenseDate}
              onChange={(e) => setExpForm({ ...expForm, expenseDate: e.target.value })}
              className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
            />
          </div>
          {canApproveExpenses ? (
            <label className="flex items-center gap-2 text-neutral-600 dark:text-neutral-300">
              <input
                type="checkbox"
                checked={expForm.requireApproval}
                onChange={(e) => setExpForm({ ...expForm, requireApproval: e.target.checked })}
              />
              <span>Submit as Pending for two-person review (otherwise auto-approved &amp; posted to GL)</span>
            </label>
          ) : (
            <div className="text-[11px] text-amber-700 dark:text-amber-400">
              Submitted as Pending until approved by an authorized approver (`expenses.APPROVE`).
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setExpModalOpen(false)}>Cancel</Button>
            <Button type="submit" size="sm" variant="primary" loading={savingExp}>Save Voucher</Button>
          </div>
        </form>
      </Modal>

      {/* Edit Pending Expense Modal */}
      <Modal
        isOpen={Boolean(editingExpense)}
        onClose={() => setEditingExpense(null)}
        title={editingExpense ? `Edit Pending Expense · ${editingExpense.voucherNo}` : 'Edit Pending Expense'}
      >
        {editingExpense && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setSavingExpEdit(true);
              try {
                const res = await erpApi.updateExpense(editingExpense.voucherNo, {
                  category: editExpForm.category.trim(),
                  description: editExpForm.description.trim(),
                  counterCode: editExpForm.counterCode.trim() || 'COUNTER-2',
                  amount: Number(editExpForm.amount),
                  expenseDate: editExpForm.expenseDate,
                  reason: editExpForm.reason.trim(),
                });
                const saved = await saveExpenseToFirestore(res.data);
                setBaseExpenses((prev) =>
                  prev.map((item) => (item.voucherNo === saved.voucherNo ? saved : item))
                );
                setCloudExpenses((prev) => [
                  saved,
                  ...prev.filter((item) => item.voucherNo !== saved.voucherNo),
                ]);
                setEditingExpense(null);
                onShowToast('success', 'Pending Expense Updated', saved.voucherNo);
              } catch (err) {
                onShowToast('error', 'Update Failed', extractFriendlyErrorMessage(err));
              } finally {
                setSavingExpEdit(false);
              }
            }}
            className="space-y-3 text-xs"
          >
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Expense Category</label>
              <select
                value={
                  (EXPENSE_CATEGORIES as readonly string[]).includes(editExpForm.category)
                    ? editExpForm.category
                    : '__CUSTOM__'
                }
                onChange={(e) => {
                  const val = e.target.value;
                  setEditExpForm({
                    ...editExpForm,
                    category: val === '__CUSTOM__' ? '' : val,
                  });
                }}
                className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
              >
                {EXPENSE_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
                <option value="__CUSTOM__">Other (Custom)</option>
              </select>
              {!(EXPENSE_CATEGORIES as readonly string[]).includes(editExpForm.category) && (
                <input
                  required
                  value={editExpForm.category}
                  onChange={(e) => setEditExpForm({ ...editExpForm, category: e.target.value })}
                  placeholder="Custom Expense Category"
                  className="w-full h-9 px-3 mt-2 border rounded bg-white dark:bg-neutral-950"
                />
              )}
            </div>
            <input
              required
              value={editExpForm.description}
              onChange={(e) => setEditExpForm({ ...editExpForm, description: e.target.value })}
              placeholder="Description"
              className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
            />
            <div className="grid grid-cols-3 gap-2">
              <input
                type="number"
                required
                min={0.01}
                step="0.01"
                value={editExpForm.amount}
                onChange={(e) => setEditExpForm({ ...editExpForm, amount: Number(e.target.value) })}
                className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
              />
              <input
                value={editExpForm.counterCode}
                onChange={(e) => setEditExpForm({ ...editExpForm, counterCode: e.target.value })}
                className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
              />
              <input
                type="date"
                value={editExpForm.expenseDate}
                onChange={(e) => setEditExpForm({ ...editExpForm, expenseDate: e.target.value })}
                className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
              />
            </div>
            <input
              value={editExpForm.reason}
              onChange={(e) => setEditExpForm({ ...editExpForm, reason: e.target.value })}
              placeholder="Edit reason (optional)"
              className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setEditingExpense(null)}>Cancel</Button>
              <Button type="submit" size="sm" variant="primary" loading={savingExpEdit}>Save Changes</Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Reject / Reverse Expense Mandatory Reason Modal */}
      <Modal
        isOpen={Boolean(expActionModal)}
        onClose={() => setExpActionModal(null)}
        title={
          expActionModal
            ? `${expActionModal.mode === 'reject' ? 'Reject Expense' : 'Reverse Approved Expense'} · ${expActionModal.expense.voucherNo}`
            : 'Expense Action'
        }
      >
        {expActionModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const reason = expActionReason.trim();
              if (reason.length < 3) {
                onShowToast('error', 'Reason Required', 'Please provide a reason of at least 3 characters.');
                return;
              }
              const target = expActionModal.expense;
              setExpActionBusy(target.voucherNo);
              try {
                const res =
                  expActionModal.mode === 'reject'
                    ? await erpApi.rejectExpense(target.voucherNo, reason)
                    : await erpApi.reverseExpense(target.voucherNo, reason);
                const saved = await saveExpenseToFirestore(res.data);
                setBaseExpenses((prev) =>
                  prev.map((item) => (item.voucherNo === saved.voucherNo ? saved : item))
                );
                setCloudExpenses((prev) => [
                  saved,
                  ...prev.filter((item) => item.voucherNo !== saved.voucherNo),
                ]);
                setExpActionModal(null);
                setExpActionReason('');
                onShowToast(
                  'info',
                  expActionModal.mode === 'reject' ? 'Expense Rejected' : 'Expense Reversed & GL Contra Posted',
                  saved.voucherNo
                );
              } catch (err) {
                onShowToast('error', 'Action Failed', extractFriendlyErrorMessage(err));
              } finally {
                setExpActionBusy(null);
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 font-mono">
              {expActionModal.expense.voucherNo} · {expActionModal.expense.category} ·{' '}
              {formatCurrency(expActionModal.expense.amount)}
            </div>
            <div>
              <label className="block font-medium mb-1">
                {expActionModal.mode === 'reject' ? 'Mandatory Rejection Reason *' : 'Mandatory Reversal Reason *'}
              </label>
              <input
                required
                minLength={3}
                value={expActionReason}
                onChange={(e) => setExpActionReason(e.target.value)}
                placeholder="Enter reason (minimum 3 characters)"
                className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setExpActionModal(null)}>Cancel</Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={expActionBusy === expActionModal.expense.voucherNo}
              >
                {expActionModal.mode === 'reject' ? 'Confirm Reject' : 'Confirm Reverse'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Metadata-Only Edit Receipt Modal */}
      <Modal
        isOpen={Boolean(editingPayment)}
        onClose={() => {
          setEditingPayment(null);
          setEditPayError(null);
        }}
        title={editingPayment ? `Edit Receipt Metadata · ${editingPayment.receiptNo}` : 'Edit Receipt Metadata'}
        description="Update payment mode, UPI reference, counter, receipt date, service label, or notes. Use Correct Payment for voids, refunds, or amount adjustments."
        maxWidthClass="max-w-2xl"
      >
        {editingPayment && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setEditPayError(null);

                if (editPayForm.paymentMethod === 'UPI' && editPayForm.upiReference.trim().length < 4) {
                  setEditPayError('Valid UPI transaction reference (at least 4 characters) is required.');
                  return;
                }
                if (editPayForm.editReason.trim().length < 3) {
                  setEditPayError('Audit reason for metadata edit (at least 3 characters) is required.');
                  return;
                }

                setSavingPayEdit(true);
                try {
                  const res = await erpApi.updatePayment(editingPayment.transactionId, {
                    paymentMethod: editPayForm.paymentMethod,
                    upiReference:
                      editPayForm.paymentMethod === 'UPI'
                        ? editPayForm.upiReference.trim()
                        : editPayForm.upiReference.trim() || undefined,
                    serviceName: editPayForm.serviceName.trim() || editingPayment.serviceName,
                    notes: editPayForm.notes.trim(),
                    counterCode: editPayForm.counterCode.trim() || editingPayment.counterCode,
                    recordedAt: editPayForm.recordedAt,
                    editReason: editPayForm.editReason.trim(),
                  });
                  const updatedPay = res.data.payment;
                  const updatedApp = res.data.application;

                  const savedPay = await savePaymentToFirestore(updatedPay, updatedApp || undefined);
                  if (updatedApp) {
                    await saveApplicationToFirestore(updatedApp);
                    setBaseApplications((prev) =>
                      prev.map((a) => (a.applicationNo === updatedApp.applicationNo ? updatedApp : a))
                    );
                    setCloudApplications((prev) => [
                      updatedApp,
                      ...prev.filter((a) => a.applicationNo !== updatedApp.applicationNo),
                    ]);
                  }

                  setBasePayments((prev) =>
                    prev.map((p) => (p.transactionId === savedPay.transactionId ? savedPay : p))
                  );
                  setCloudPayments((prev) => [
                    savedPay,
                    ...prev.filter((p) => p.transactionId !== savedPay.transactionId),
                  ]);

                  setEditingPayment(null);
                  void loadFinance();
                  onShowToast(
                    'success',
                    'Receipt Metadata Updated',
                    `${savedPay.receiptNo} metadata saved cleanly.`
                  );
                } catch (err) {
                  setEditPayError(extractFriendlyErrorMessage(err));
                } finally {
                  setSavingPayEdit(false);
                }
              }}
              className="space-y-4 text-xs"
            >
              <div className="bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded p-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-mono font-bold text-neutral-950 dark:text-white">
                    {editingPayment.receiptNo} {editingPayment.invoiceNo ? `· ${editingPayment.invoiceNo}` : ''} · {editingPayment.applicationNo}
                  </div>
                  <div className="text-neutral-500">
                    {editingPayment.customerName} ({editingPayment.customerId})
                  </div>
                </div>
                <div className="text-right font-mono">
                  <div className="font-bold text-neutral-950 dark:text-white">
                    {formatCurrency(editingPayment.amount)} ({editingPayment.verificationStatus})
                  </div>
                  <div className="text-[11px] text-neutral-500">TXN: {editingPayment.transactionId}</div>
                </div>
              </div>

              <div className="p-2.5 rounded border border-amber-300 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  Amount &amp; verification status are locked on metadata edits. To reverse or adjust amounts, use <strong>Correct Payment (VOID / REFUND / ADJUSTMENT)</strong>.
                </span>
              </div>

              {editPayError && (
                <div className="p-2.5 rounded border border-red-300 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
                  {editPayError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Payment Mode</label>
                  <select
                    value={editPayForm.paymentMethod}
                    onChange={(e) =>
                      setEditPayForm((prev) => ({
                        ...prev,
                        paymentMethod: e.target.value as ErpPaymentItem['paymentMethod'],
                      }))
                    }
                    className="w-full h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  >
                    <option value="Cash">Cash</option>
                    <option value="UPI">UPI</option>
                    <option value="Card">Card</option>
                    <option value="Bank Transfer">Bank Transfer</option>
                    <option value="Other">Other</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium mb-1">
                    UPI / Reference No {editPayForm.paymentMethod === 'UPI' ? '*' : '(Optional)'}
                  </label>
                  <input
                    value={editPayForm.upiReference}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, upiReference: e.target.value }))}
                    placeholder="e.g. UPI-REF-94810"
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Counter Code</label>
                  <input
                    value={editPayForm.counterCode}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, counterCode: e.target.value }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Receipt Date</label>
                  <input
                    type="date"
                    value={editPayForm.recordedAt}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, recordedAt: e.target.value }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Service / Order Details</label>
                  <input
                    value={editPayForm.serviceName}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, serviceName: e.target.value }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Receipt Notes</label>
                  <input
                    value={editPayForm.notes}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, notes: e.target.value }))}
                    placeholder="Optional notes"
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium mb-1">Audit Reason for Metadata Edit *</label>
                <input
                  required
                  value={editPayForm.editReason}
                  onChange={(e) => setEditPayForm((prev) => ({ ...prev, editReason: e.target.value }))}
                  placeholder="Why is this receipt metadata being updated?"
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                />
              </div>

              {(editingPayment.editHistory?.length ?? 0) > 0 && (
                <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 space-y-2 max-h-40 overflow-y-auto">
                  <div className="font-semibold flex items-center gap-1.5">
                    <History className="h-3.5 w-3.5 text-neutral-500" />
                    <span>Previous Edit Audit Log ({editingPayment.editHistory!.length})</span>
                  </div>
                  {editingPayment.editHistory!.map((entry, idx) => (
                    <div key={`${entry.editedAt}-${idx}`} className="border-t border-neutral-100 dark:border-neutral-800 pt-1.5 text-[11px]">
                      <div className="font-medium text-neutral-800 dark:text-neutral-200">
                        {entry.editedBy} ({entry.editedByRole}) · {formatDateIST(entry.editedAt.slice(0, 10))} · {entry.reason}
                      </div>
                      <div className="font-mono text-neutral-500">
                        {entry.changes.map((c) => `${c.field}: ${c.oldValue} -> ${c.newValue}`).join(' | ')}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setEditingPayment(null)}
                  disabled={savingPayEdit}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={savingPayEdit}
                  disabled={savingPayEdit}
                >
                  Save Metadata
                </Button>
              </div>
            </form>
        )}
      </Modal>

      {/* Linked Payment Correction Modal (VOID / REFUND / ADJUSTMENT) */}
      <Modal
        isOpen={Boolean(correctingPayment)}
        onClose={() => {
          setCorrectingPayment(null);
          setCorrError(null);
        }}
        title={correctingPayment ? `Correct Payment · ${correctingPayment.receiptNo}` : 'Correct Payment'}
        description={
          isAdmin
            ? 'Admin Mode: Correction is approved immediately, posts a balanced GL contra/adjustment voucher, and updates application due.'
            : 'Manager Mode: Submits a Pending correction (MCPC) for Admin approval before ledger balances change.'
        }
        maxWidthClass="max-w-xl"
      >
        {correctingPayment && (() => {
          const remainingReversible = computeTransactionRemainingReversible({
            payment: correctingPayment,
            refunds,
            corrections,
          });
          const linkedApp = correctingPayment.applicationNo
            ? applicationsByNo.get(correctingPayment.applicationNo)
            : undefined;
          const appRemainingDue = linkedApp ? Math.max(0, Number(linkedApp.financialSummary?.balanceDue ?? 0)) : 0;

          return (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setCorrError(null);
                if (corrForm.reason.trim().length < 4) {
                  setCorrError('Provide an audit reason of at least 4 characters.');
                  return;
                }
                const targetAmount =
                  corrForm.correctionType === 'VOID'
                    ? correctingPayment.amount
                    : Number(corrForm.amount || 0);
                if (!Number.isFinite(targetAmount) || targetAmount <= 0) {
                  setCorrError('Correction amount must be greater than ₹0.00.');
                  return;
                }
                setSavingCorr(true);
                try {
                  const res = await erpApi.createPaymentCorrection({
                    linkedTransactionId: correctingPayment.transactionId,
                    correctionType: corrForm.correctionType,
                    adjustmentDirection:
                      corrForm.correctionType === 'ADJUSTMENT'
                        ? corrForm.adjustmentDirection
                        : undefined,
                    amount: Math.round(targetAmount * 100) / 100,
                    refundMethod:
                      corrForm.correctionType === 'REFUND' ? corrForm.refundMethod : undefined,
                    reason: corrForm.reason.trim(),
                  });
                  if (res.data.payment) {
                    await savePaymentToFirestore(
                      res.data.payment,
                      res.data.application || undefined
                    ).catch(() => {});
                  }
                  if (res.data.application) {
                    await saveApplicationToFirestore(res.data.application).catch(() => {});
                  }
                  setCorrectingPayment(null);
                  void loadFinance();
                  onShowToast(
                    res.data.correction.status === 'Approved' ? 'success' : 'info',
                    res.data.correction.status === 'Approved'
                      ? 'Payment Correction Applied & GL Posted'
                      : 'Payment Correction Submitted for Admin Approval',
                    res.data.correction.correctionId
                  );
                } catch (err) {
                  setCorrError(extractFriendlyErrorMessage(err));
                } finally {
                  setSavingCorr(false);
                }
              }}
              className="space-y-4 text-xs"
            >
              <div className="bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded p-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-mono font-bold">
                    {correctingPayment.receiptNo} · {correctingPayment.applicationNo}
                  </div>
                  <div className="text-neutral-500">
                    {correctingPayment.customerName} ({correctingPayment.customerId})
                  </div>
                </div>
                <div className="text-right font-mono">
                  <div className="font-bold">Original: {formatCurrency(correctingPayment.amount)}</div>
                  <div className="text-[11px] text-neutral-500">
                    Reversible: {formatCurrency(remainingReversible)} · App Due: {formatCurrency(appRemainingDue)}
                  </div>
                </div>
              </div>

              {corrError && (
                <div className="p-2.5 rounded border border-red-300 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
                  {corrError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Correction Type</label>
                  <select
                    value={corrForm.correctionType}
                    onChange={(e) => {
                      const nextType = e.target.value as 'VOID' | 'REFUND' | 'ADJUSTMENT';
                      setCorrForm((prev) => ({
                        ...prev,
                        correctionType: nextType,
                        amount:
                          nextType === 'VOID'
                            ? correctingPayment.amount
                            : nextType === 'ADJUSTMENT' && prev.adjustmentDirection === 'INCREASE'
                              ? appRemainingDue
                              : remainingReversible,
                      }));
                    }}
                    className="w-full h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  >
                    <option value="VOID">VOID (Full Receipt Reversal)</option>
                    <option value="REFUND">REFUND (Partial / Full Refund)</option>
                    <option value="ADJUSTMENT">ADJUSTMENT (Decrease / Increase)</option>
                  </select>
                </div>

                {corrForm.correctionType === 'ADJUSTMENT' ? (
                  <div>
                    <label className="block font-medium mb-1">Adjustment Direction</label>
                    <select
                      value={corrForm.adjustmentDirection}
                      onChange={(e) =>
                        setCorrForm((prev) => ({
                          ...prev,
                          adjustmentDirection: e.target.value as 'DECREASE' | 'INCREASE',
                        }))
                      }
                      className="w-full h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                    >
                      <option value="DECREASE">DECREASE (Over-recorded)</option>
                      <option value="INCREASE">INCREASE (Under-recorded)</option>
                    </select>
                  </div>
                ) : corrForm.correctionType === 'REFUND' ? (
                  <div>
                    <label className="block font-medium mb-1">Refund Method</label>
                    <select
                      value={corrForm.refundMethod}
                      onChange={(e) =>
                        setCorrForm((prev) => ({
                          ...prev,
                          refundMethod: e.target.value as 'Cash' | 'UPI' | 'Bank Transfer' | 'Original Mode',
                        }))
                      }
                      className="w-full h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                      <option value="Original Mode">Original Mode</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="block font-medium mb-1">Void Amount (₹)</label>
                    <input
                      type="text"
                      disabled
                      value={formatCurrency(correctingPayment.amount)}
                      className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-neutral-100 dark:bg-neutral-900 opacity-80"
                    />
                  </div>
                )}
              </div>

              {corrForm.correctionType !== 'VOID' && (
                <div>
                  <label className="block font-medium mb-1">Correction Amount (₹) *</label>
                  <input
                    type="number"
                    min={0.01}
                    step="0.01"
                    required
                    value={corrForm.amount}
                    onChange={(e) => setCorrForm((prev) => ({ ...prev, amount: Number(e.target.value) }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
              )}

              <div>
                <label className="block font-medium mb-1">Mandatory Audit Reason *</label>
                <input
                  required
                  value={corrForm.reason}
                  onChange={(e) => setCorrForm((prev) => ({ ...prev, reason: e.target.value }))}
                  placeholder="Why is this receipt being voided, refunded, or adjusted?"
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setCorrectingPayment(null)}
                  disabled={savingCorr}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={savingCorr}
                  disabled={savingCorr}
                >
                  {isAdmin ? 'Apply Correction & Post GL' : 'Submit for Admin Approval'}
                </Button>
              </div>
            </form>
          );
        })()}
      </Modal>

      {/* Receipt Print Preview */}
      <Modal
        isOpen={Boolean(printReceipt)}
        onClose={() => setPrintReceipt(null)}
        title={`A4 Print Preview · ${printReceipt?.receiptNo}`}
        maxWidthClass="max-w-4xl"
      >
        {printReceipt && (() => {
          const linkedApp = printReceipt.applicationNo
            ? applicationsByNo.get(printReceipt.applicationNo)
            : undefined;
          const subtotal = linkedApp
            ? Number(linkedApp.financialSummary.subtotalAmount ?? linkedApp.financialSummary.serviceCharge ?? printReceipt.amount)
            : printReceipt.amount;
          const discountAmt = linkedApp ? Number(linkedApp.financialSummary.discountAmount ?? 0) : 0;
          const netPayable = linkedApp
            ? Number(linkedApp.financialSummary.netPayable ?? linkedApp.financialSummary.serviceCharge ?? printReceipt.amount)
            : printReceipt.amount;
          const totalPaid = linkedApp
            ? Number(linkedApp.financialSummary.netCollected ?? linkedApp.financialSummary.totalPaid ?? printReceipt.amount)
            : printReceipt.amount;
          const balanceDue = linkedApp ? Math.max(0, Number(linkedApp.financialSummary.balanceDue ?? 0)) : 0;

          const renderReceiptSheet = (copyLabel?: 'CUSTOMER COPY' | 'OFFICE COPY', compact = false) => (
            <div
              className={`${
                compact ? 'mun-dual-copy-panel p-4 border-2' : 'mun-print-sheet p-6 sm:p-8 border-2'
              } border-neutral-950 rounded bg-white text-neutral-950 text-xs space-y-2.5`}
            >
              {copyLabel && (
                <div className="flex items-center justify-between border-b border-neutral-300 pb-1">
                  <span className="font-mono font-bold text-[10px] tracking-widest uppercase px-2 py-0.5 border border-neutral-900 text-neutral-950 rounded-sm">
                    {copyLabel}
                  </span>
                  <span className="font-mono text-[10px] text-neutral-500">
                    {printReceipt.receiptNo} · {printReceipt.applicationNo}
                  </span>
                </div>
              )}

              {printReceipt.isVoided && (
                <div className="border-2 border-red-700 bg-red-50 text-red-800 rounded p-2 text-center font-mono font-bold uppercase tracking-wider">
                  VOIDED RECEIPT{printReceipt.voidCorrectionId ? ` · ${printReceipt.voidCorrectionId}` : ''}
                  {printReceipt.voidReason ? ` (${printReceipt.voidReason})` : ''}
                </div>
              )}

              <PrintDocumentHeader
                company={companyProfile}
                documentTitle={printReceipt.isVoided ? 'OFFICIAL PAYMENT RECEIPT · VOIDED' : 'OFFICIAL PAYMENT RECEIPT'}
                documentSubtitle={printReceipt.isVoided ? 'Voided MCR Receipt (Cancelled in Ledger)' : 'MCR Counter Receipt'}
                referenceNo={printReceipt.receiptNo}
                secondaryRefLabel={printReceipt.invoiceNo ? `Invoice: ${printReceipt.invoiceNo}` : `TXN: ${printReceipt.transactionId}`}
                dateValue={printReceipt.recordedAt}
                includeLogo={printSettings.includeLogo}
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 bg-neutral-50 border border-neutral-200 rounded p-2.5">
                <div className="space-y-0.5">
                  <div>
                    <span className="text-neutral-500">Customer: </span>
                    <strong>{printReceipt.customerName}</strong>{' '}
                    <span className="font-mono text-[11px]">({printReceipt.customerId})</span>
                  </div>
                  <div>
                    <span className="text-neutral-500">Application Ref: </span>
                    <strong className="font-mono">{printReceipt.applicationNo}</strong>
                  </div>
                  <div>
                    <span className="text-neutral-500">Service: </span>
                    <span>{printReceipt.serviceName}</span>
                  </div>
                </div>
                <div className="space-y-0.5 sm:text-right">
                  <div>
                    <span className="text-neutral-500">Payment Mode: </span>
                    <strong>{printReceipt.paymentMethod}</strong> ({printReceipt.paymentType}) ·{' '}
                    <strong>{printReceipt.verificationStatus}</strong>
                  </div>
                  {printReceipt.upiReference && (
                    <div>
                      <span className="text-neutral-500">UPI / Ref No: </span>
                      <span className="font-mono">{printReceipt.upiReference}</span>
                    </div>
                  )}
                  <div>
                    <span className="text-neutral-500">Counter / Collected By: </span>
                    <span className="font-mono">{printReceipt.counterCode} · {printReceipt.collectedBy}</span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-stretch print-avoid-break">
                <div className="sm:col-span-7 border border-neutral-300 rounded p-2.5 bg-neutral-50 flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[10px] uppercase tracking-wider font-semibold text-neutral-500">
                      Amount Settled in Words
                    </div>
                    <div className="font-semibold text-neutral-950 mt-0.5">
                      {formatAmountInWordsINR(printReceipt.amount)}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[10px] uppercase text-neutral-500">Receipt Paid</div>
                    <div className="text-base font-bold font-mono tabular-nums text-neutral-950">
                      {formatCurrency(printReceipt.amount)}
                    </div>
                  </div>
                </div>

                <div className="sm:col-span-5 border border-neutral-300 rounded p-2.5 font-mono tabular-nums space-y-0.5">
                  <div className="flex justify-between">
                    <span className="text-neutral-600">Subtotal</span>
                    <span>{formatCurrency(subtotal)}</span>
                  </div>
                  {discountAmt > 0 && (
                    <div className="flex justify-between text-emerald-700">
                      <span>Discount</span>
                      <span>-{formatCurrency(discountAmt)}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-neutral-600">Total Paid (App)</span>
                    <span className="font-semibold text-emerald-700">{formatCurrency(totalPaid)}</span>
                  </div>
                  <div className="flex justify-between border-t border-neutral-300 pt-0.5">
                    <span className="font-semibold">Balance Due</span>
                    <span className="font-bold">{formatCurrency(balanceDue)}</span>
                  </div>
                </div>
              </div>

              <PaymentQrBox
                settings={paymentQrSettings}
                context="receipt"
                referenceNo={printReceipt.receiptNo}
                totalFee={netPayable}
                balanceDue={balanceDue}
                receiptAmount={printReceipt.amount}
                customerName={printReceipt.customerName}
                compact={compact}
              />

              <PrintDocumentFooter
                company={companyProfile}
                printSettings={printSettings}
                generatedBy={currentUser.userId}
              />
            </div>
          );

          return (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 no-print">
                <div className="inline-flex border border-neutral-300 dark:border-neutral-700 rounded overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setPrintCopyMode('dual')}
                    className={`px-3 py-1.5 font-medium cursor-pointer ${
                      printCopyMode === 'dual'
                        ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                        : 'bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300'
                    }`}
                  >
                    2-Copy (Customer + Office)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrintCopyMode('single')}
                    className={`px-3 py-1.5 font-medium cursor-pointer ${
                      printCopyMode === 'single'
                        ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                        : 'bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300'
                    }`}
                  >
                    Single Detailed Copy
                  </button>
                </div>
                <Button size="sm" variant="primary" onClick={() => window.print()} icon={<Printer className="h-3.5 w-3.5" />}>
                  Print A4 Receipt
                </Button>
              </div>

              {printCopyMode === 'dual' ? (
                <div className="mun-dual-copy-sheet space-y-3">
                  {renderReceiptSheet('CUSTOMER COPY', true)}
                  <div className="mun-cut-divider flex items-center gap-2 text-[10px] font-mono uppercase tracking-widest text-neutral-500">
                    <div className="flex-1 border-t border-dashed border-neutral-400" />
                    <span className="inline-flex items-center gap-1 px-2">
                      <Scissors className="h-3 w-3" />
                      Cut Here · Customer Copy Above / Office Copy Below
                    </span>
                    <div className="flex-1 border-t border-dashed border-neutral-400" />
                  </div>
                  {renderReceiptSheet('OFFICE COPY', true)}
                </div>
              ) : (
                renderReceiptSheet(undefined, false)
              )}
            </div>
          );
        })()}
      </Modal>

      {/* Invoice Print Preview */}
      <Modal
        isOpen={Boolean(printInvoice)}
        onClose={() => setPrintInvoice(null)}
        title={`Invoice Print Preview · ${printInvoice?.invoiceNo}`}
        maxWidthClass="max-w-4xl"
      >
        {printInvoice && (() => {
          const renderInvoiceSheet = (copyLabel?: 'CUSTOMER COPY' | 'OFFICE COPY', compact = false) => (
            <div
              className={`${
                compact ? 'mun-dual-copy-panel p-4 border-2' : 'mun-print-sheet p-6 sm:p-8 border-2'
              } border-neutral-950 rounded bg-white text-neutral-950 text-xs space-y-2.5`}
            >
              {copyLabel && (
                <div className="flex items-center justify-between border-b border-neutral-300 pb-1">
                  <span className="font-mono font-bold text-[10px] tracking-widest uppercase px-2 py-0.5 border border-neutral-900 text-neutral-950 rounded-sm">
                    {copyLabel}
                  </span>
                  <span className="font-mono text-[10px] text-neutral-500">
                    {printInvoice.invoiceNo} · {printInvoice.applicationNo}
                  </span>
                </div>
              )}

              <PrintDocumentHeader
                company={companyProfile}
                documentTitle="TAX / SERVICE INVOICE"
                documentSubtitle={`Status: ${printInvoice.status}`}
                referenceNo={printInvoice.invoiceNo}
                secondaryRefLabel={`App Ref: ${printInvoice.applicationNo}`}
                dateValue={printInvoice.issuedDate}
                includeLogo={printSettings.includeLogo}
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 bg-neutral-50 border border-neutral-200 rounded p-2.5">
                <div className="space-y-0.5">
                  <div>
                    <span className="text-neutral-500">Billed To: </span>
                    <strong>{printInvoice.customerName}</strong>{' '}
                    <span className="font-mono text-[11px]">({printInvoice.customerId})</span>
                  </div>
                  <div>
                    <span className="text-neutral-500">Application Ref: </span>
                    <span className="font-mono font-semibold">{printInvoice.applicationNo}</span>
                  </div>
                </div>
                <div className="space-y-0.5 sm:text-right">
                  <div>
                    <span className="text-neutral-500">Invoice Status: </span>
                    <strong>{printInvoice.status}</strong>
                  </div>
                  <div>
                    <span className="text-neutral-500">Service Code: </span>
                    <span className="font-mono">{printInvoice.serviceId}</span>
                  </div>
                </div>
              </div>

              <table className="w-full border-collapse border border-neutral-300 text-xs">
                <thead>
                  <tr className="bg-neutral-100 border-b border-neutral-300 text-[11px] font-semibold">
                    <th className="py-1.5 px-3 text-left">Service / Particular</th>
                    <th className="py-1.5 px-3 text-right">Subtotal</th>
                    <th className="py-1.5 px-3 text-right">Tax</th>
                    <th className="py-1.5 px-3 text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="py-2 px-3 font-medium">{printInvoice.serviceName}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatCurrency(printInvoice.subtotal)}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatCurrency(printInvoice.taxAmount)}</td>
                    <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums">{formatCurrency(printInvoice.totalAmount)}</td>
                  </tr>
                </tbody>
              </table>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-stretch print-avoid-break">
                <div className="sm:col-span-7 border border-neutral-300 rounded p-2.5 bg-neutral-50">
                  <div className="text-[10px] uppercase tracking-wider font-semibold text-neutral-500">
                    Total Invoice Amount in Words
                  </div>
                  <div className="font-semibold text-neutral-950 mt-0.5">
                    {formatAmountInWordsINR(printInvoice.totalAmount)}
                  </div>
                </div>
                <div className="sm:col-span-5 border border-neutral-300 rounded p-2.5 space-y-0.5 font-mono tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-neutral-600">Subtotal</span>
                    <span className="font-semibold">{formatCurrency(printInvoice.subtotal)}</span>
                  </div>
                  {(printInvoice.discountAmount ?? 0) > 0 && (
                    <div className="flex justify-between text-emerald-700">
                      <span>
                        Discount
                        {printInvoice.discountType === 'PERCENT' && printInvoice.discountValue
                          ? ` (${printInvoice.discountValue}%)`
                          : ''}
                      </span>
                      <span className="font-semibold">
                        -{formatCurrency(printInvoice.discountAmount!)}
                      </span>
                    </div>
                  )}
                  {(printInvoice.discountAmount ?? 0) > 0 && printInvoice.discountReason && (
                    <div className="text-[10px] text-neutral-600 text-right font-sans">
                      Reason: {printInvoice.discountReason}
                    </div>
                  )}
                  <div className="flex justify-between border-t border-neutral-200 pt-0.5">
                    <span className="text-neutral-600">Net Payable</span>
                    <span className="font-bold">{formatCurrency(printInvoice.totalAmount)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-neutral-600">Paid</span>
                    <span className="font-semibold text-emerald-700">{formatCurrency(printInvoice.paidAmount)}</span>
                  </div>
                  <div className="flex justify-between border-t border-neutral-300 pt-0.5">
                    <span className="font-semibold">Balance Due</span>
                    <span className="font-bold">{formatCurrency(printInvoice.balanceDue)}</span>
                  </div>
                </div>
              </div>

              <PaymentQrBox
                settings={paymentQrSettings}
                context="invoice"
                referenceNo={printInvoice.invoiceNo}
                totalFee={printInvoice.totalAmount}
                balanceDue={printInvoice.balanceDue}
                customerName={printInvoice.customerName}
                compact={compact}
              />

              <PrintDocumentFooter
                company={companyProfile}
                printSettings={printSettings}
                generatedBy={currentUser.userId}
              />
            </div>
          );

          return (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 no-print">
                <div className="inline-flex border border-neutral-300 dark:border-neutral-700 rounded overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setPrintCopyMode('dual')}
                    className={`px-3 py-1.5 font-medium cursor-pointer ${
                      printCopyMode === 'dual'
                        ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                        : 'bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300'
                    }`}
                  >
                    2-Copy (Customer + Office)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrintCopyMode('single')}
                    className={`px-3 py-1.5 font-medium cursor-pointer ${
                      printCopyMode === 'single'
                        ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                        : 'bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300'
                    }`}
                  >
                    Single Detailed Copy
                  </button>
                </div>
                <Button size="sm" variant="primary" onClick={() => window.print()} icon={<Printer className="h-3.5 w-3.5" />}>
                  Print A4 Invoice
                </Button>
              </div>

              {printCopyMode === 'dual' ? (
                <div className="mun-dual-copy-sheet space-y-3">
                  {renderInvoiceSheet('CUSTOMER COPY', true)}
                  <div className="mun-cut-divider flex items-center gap-2 text-[10px] font-mono uppercase tracking-widest text-neutral-500">
                    <div className="flex-1 border-t border-dashed border-neutral-400" />
                    <span className="inline-flex items-center gap-1 px-2">
                      <Scissors className="h-3 w-3" />
                      Cut Here · Customer Copy Above / Office Copy Below
                    </span>
                    <div className="flex-1 border-t border-dashed border-neutral-400" />
                  </div>
                  {renderInvoiceSheet('OFFICE COPY', true)}
                </div>
              ) : (
                renderInvoiceSheet(undefined, false)
              )}
            </div>
          );
        })()}
      </Modal>
    </div>
  );
};

