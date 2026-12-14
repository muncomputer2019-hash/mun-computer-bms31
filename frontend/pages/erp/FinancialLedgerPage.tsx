import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, CreditCard, FileText, History, Pencil, Plus, Printer, Receipt, Scissors, Wallet } from 'lucide-react';
import {
  DailyCashClosingRecord,
  ErpApplicationItem,
  ErpExpenseItem,
  ErpPaymentItem,
  ErpRefundItem,
  PageKey,
  UserProfile,
} from '../../modules/types';
import { erpApi } from '../../services/erpApi';
import {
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
import { calculateDiscountedBilling, DiscountType } from '../../../shared/billingDiscount';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { Pagination } from '../../components/Pagination';
import { formatCurrency, paginateArray } from '../../services/apiClient';
import { formatAmountInWordsINR, formatDateIST, getTodayIsoIST } from '../../services/formatters';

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

  const [expModalOpen, setExpModalOpen] = useState(false);
  const [expForm, setExpForm] = useState({
    category: 'Office Utilities',
    description: '',
    counterCode: 'CTR-01',
    amount: 0,
  });

  const [incModalOpen, setIncModalOpen] = useState(false);
  const [incForm, setIncForm] = useState({
    category: 'Printing & Lamination',
    description: '',
    counterCode: 'CTR-01',
    paymentMethod: 'Cash',
    amount: 0,
  });

  const [editingPayment, setEditingPayment] = useState<ErpPaymentItem | null>(null);
  const [editPayForm, setEditPayForm] = useState<{
    paymentMethod: ErpPaymentItem['paymentMethod'];
    upiReference: string;
    amount: number;
    serviceName: string;
    notes: string;
    verificationStatus: ErpPaymentItem['verificationStatus'];
    counterCode: string;
    recordedAt: string;
    discountType: DiscountType;
    discountValue: number;
    discountReason: string;
    editReason: string;
  }>({
    paymentMethod: 'Cash',
    upiReference: '',
    amount: 0,
    serviceName: '',
    notes: '',
    verificationStatus: 'Confirmed',
    counterCode: 'CTR-01',
    recordedAt: getTodayIsoIST(),
    discountType: 'FLAT',
    discountValue: 0,
    discountReason: '',
    editReason: '',
  });
  const [editPayError, setEditPayError] = useState<string | null>(null);
  const [savingPayEdit, setSavingPayEdit] = useState(false);

  const [printReceipt, setPrintReceipt] = useState<ErpPaymentItem | null>(null);
  const [printInvoice, setPrintInvoice] = useState<InvoiceDoc | null>(null);
  const [printCopyMode, setPrintCopyMode] = useState<'dual' | 'single'>('dual');
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [invoicesPage, setInvoicesPage] = useState(1);
  const { companyProfile, printSettings, paymentQrSettings, maxDiscountPercent } = useCompanyBranding();
  const cloudSync = useCloudSync();

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  const loadFinance = useCallback(async () => {
    setLoading(true);
    try {
      const [res, incRes, appsRes] = await Promise.all([
        erpApi.getFinanceLedger(),
        erpApi.listIncome().catch(() => ({ data: [] as IncomeVoucherDoc[] })),
        erpApi.listApplications().catch(() => ({ data: [] as ErpApplicationItem[] })),
      ]);
      setBasePayments(res.data.payments);
      setBaseRefunds(res.data.refunds);
      setBaseExpenses(res.data.expenses);
      setBaseIncome(incRes.data);
      setBaseApplications(appsRes.data);
    } catch (err) {
      onShowToast('error', 'Finance Load Failed', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onShowToast]);

  useEffect(() => {
    void loadFinance();
  }, [loadFinance]);

  useEffect(() => {
    if (!activeSessionUid) return;
    const accessOpts = {
      role: currentUser.role,
      status: currentUser.status,
      uid: activeSessionUid,
    };
    const onSubError = (label: string) => (err: unknown) => {
      onShowToast('error', `${label} Sync Error`, extractFriendlyErrorMessage(err));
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
  }, [activeSessionUid, currentUser.role, currentUser.status, onShowToast]);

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

  const totalCollected =
    payments
      .filter((p) => p.verificationStatus === 'Confirmed')
      .reduce((s, p) => s + p.amount, 0) + directIncomeTotal;
  const totalRefunded = refunds
    .filter((r) => r.status === 'Processed')
    .reduce((s, r) => s + r.refundAmount, 0);
  const totalExpenses = expenses.reduce((s, e) => s + e.amount, 0);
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
      if (p.applicationNo && !map.has(p.applicationNo)) {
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

  const canManage = currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER';
  const canEditTransactions =
    currentUser.role === 'ADMIN' ||
    currentUser.role === 'MANAGER' ||
    (currentUser.role === 'STAFF' && currentUser.permissions?.managePayments !== false);
  const isAuditor = currentUser.role === 'AUDITOR';

  const openEditPaymentModal = useCallback(
    (p: ErpPaymentItem) => {
      const linkedApp = p.applicationNo ? applicationsByNo.get(p.applicationNo) : undefined;
      setEditPayError(null);
      setEditingPayment(p);
      setEditPayForm({
        paymentMethod: p.paymentMethod || 'Cash',
        upiReference: p.upiReference || '',
        amount: Number(p.amount || 0),
        serviceName: p.serviceName || '',
        notes: p.notes || '',
        verificationStatus: p.verificationStatus || 'Confirmed',
        counterCode: p.counterCode || 'CTR-01',
        recordedAt: String(p.recordedAt || getTodayIsoIST()).slice(0, 10),
        discountType: (linkedApp?.financialSummary.discountType as DiscountType) || 'FLAT',
        discountValue: Number(linkedApp?.financialSummary.discountValue || 0),
        discountReason: linkedApp?.financialSummary.discountReason || '',
        editReason: 'Post-bill receipt correction',
      });
    },
    [applicationsByNo]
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
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500 flex items-center justify-between">
            <span>Confirmed Collections &amp; Income</span>
            <CreditCard className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-lg font-bold font-mono">{formatCurrency(totalCollected)}</div>
          <div className="mt-1 text-[11px] text-neutral-500">
            {incomeVouchers.length} income voucher(s) · {cloudInvoices.length} invoice(s)
            {totalInvoiceDiscounts > 0 ? ` · Discounts: ${formatCurrency(totalInvoiceDiscounts)}` : ''}
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500 flex items-center justify-between">
            <span>Processed Refunds</span>
            <Receipt className="h-4 w-4 text-amber-600" />
          </div>
          <div className="mt-2 text-lg font-bold font-mono">{formatCurrency(totalRefunded)}</div>
          <div className="mt-1 text-[11px] text-neutral-500">{cloudReceipts.length} cloud receipt(s)</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500 flex items-center justify-between">
            <span>Operating Expenses</span>
            <Wallet className="h-4 w-4 text-neutral-500" />
          </div>
          <div className="mt-2 text-lg font-bold font-mono">{formatCurrency(totalExpenses)}</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Net Ledger Balance</div>
          <div className="mt-2 text-lg font-bold font-mono text-neutral-950 dark:text-white">
            {formatCurrency(netCashbook)}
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
                {incomeVouchers.map((inc) => (
                  <div key={inc.incomeNo} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-mono font-bold">
                        {inc.incomeNo} · {inc.category}
                      </div>
                      <div className="text-neutral-600 dark:text-neutral-300">
                        {inc.description} ({inc.paymentMethod}) · Counter {inc.counterCode}
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        Status: {inc.status} · Date {formatDateIST(inc.incomeDate)} · By {inc.recordedBy}
                      </div>
                    </div>
                    <div className="font-mono font-bold text-sm text-emerald-700 dark:text-emerald-400">
                      {formatCurrency(inc.amount)}
                    </div>
                  </div>
                ))}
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
                    <div className="font-mono font-bold">
                      {p.receiptNo} {p.invoiceNo ? `· ${p.invoiceNo}` : ''} · {p.applicationNo}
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
                        Status: {p.verificationStatus} · Counter {p.counterCode} · {formatDateIST(p.recordedAt.slice(0, 10))}
                      </span>
                      {latestEdit && (
                        <span className="inline-flex items-center gap-1 text-blue-800 dark:text-blue-400 font-medium">
                          <History className="h-3 w-3 shrink-0" />
                          Edited by {latestEdit.editedBy} on {formatDateIST(latestEdit.editedAt.slice(0, 10))}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-sm">{formatCurrency(p.amount)}</span>
                    {canManage && p.verificationStatus === 'Pending Verification' && (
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
                    {canEditTransactions && !isAuditor && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<Pencil className="h-3 w-3" />}
                        onClick={() => openEditPaymentModal(p)}
                      >
                        Edit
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
                      {canEditTransactions && !isAuditor && linkedPay && (
                        <Button
                          size="sm"
                          variant="outline"
                          icon={<Pencil className="h-3 w-3" />}
                          onClick={() => openEditPaymentModal(linkedPay)}
                        >
                          Edit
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
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
          {expenses.map((e) => (
            <div key={e.voucherNo} className="p-4 flex items-center justify-between">
              <div>
                <div className="font-mono font-bold">{e.voucherNo} · {e.category}</div>
                <div className="text-neutral-500">{e.description} · Counter {e.counterCode} · By {e.recordedBy}</div>
              </div>
              <div className="font-mono font-bold text-sm">{formatCurrency(e.amount)}</div>
            </div>
          ))}
        </div>
      ) : (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
          <div className="p-4 font-semibold">Daily Cash Closing &amp; Counter Reconciliation</div>
          {dailyCashClosings.map((c) => (
            <div key={c.closingCode} className="p-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-mono font-bold">{c.closingCode} · {c.counterCode} ({c.closingDate})</div>
                <div className="text-neutral-500">
                  Opening {formatCurrency(c.openingCash)} + Received {formatCurrency(c.cashReceived)} − Expenses {formatCurrency(c.cashExpenses)} = Expected {formatCurrency(c.expectedCash)}
                </div>
              </div>
              <div className="text-right font-mono">
                <div className="font-bold">Actual: {formatCurrency(c.actualCashCount)}</div>
                <div className="text-neutral-500">{c.approvalStatus}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Direct Income Voucher Modal */}
      <Modal isOpen={incModalOpen} onClose={() => setIncModalOpen(false)} title="Record Direct Income Voucher">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSavingInc(true);
            try {
              const apiRes = await erpApi.createIncome({
                category: incForm.category.trim() || 'Service Income',
                description: incForm.description.trim() || 'Counter Income',
                counterCode: incForm.counterCode.trim() || 'CTR-01',
                paymentMethod: incForm.paymentMethod,
                amount: Number(incForm.amount),
                incomeDate: getTodayIsoIST(),
              });
              const saved = await saveIncomeToFirestore(apiRes.data);
              setBaseIncome((prev) => [saved, ...prev.filter((item) => item.incomeNo !== saved.incomeNo)]);
              setCloudIncome((prev) => [saved, ...prev.filter((item) => item.incomeNo !== saved.incomeNo)]);
              setIncModalOpen(false);
              setIncForm({
                category: 'Printing & Lamination',
                description: '',
                counterCode: 'CTR-01',
                paymentMethod: 'Cash',
                amount: 0,
              });
              onShowToast('success', 'Income Voucher Saved', saved.incomeNo);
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
          <div className="grid grid-cols-3 gap-2">
            <input
              type="number"
              required
              min={1}
              value={incForm.amount}
              onChange={(e) => setIncForm({ ...incForm, amount: Number(e.target.value) })}
              placeholder="Amount (₹)"
              className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
            />
            <select
              value={incForm.paymentMethod}
              onChange={(e) => setIncForm({ ...incForm, paymentMethod: e.target.value })}
              className="h-9 px-2 border rounded bg-white dark:bg-neutral-950"
            >
              <option value="Cash">Cash</option>
              <option value="UPI">UPI</option>
              <option value="Card">Card</option>
              <option value="Bank Transfer">Bank Transfer</option>
            </select>
            <input
              value={incForm.counterCode}
              onChange={(e) => setIncForm({ ...incForm, counterCode: e.target.value })}
              className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
            />
          </div>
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
            setSavingExp(true);
            try {
              const res = await erpApi.createExpense(expForm);
              const saved = await saveExpenseToFirestore(res.data);
              setCloudExpenses((prev) => [
                saved,
                ...prev.filter((item) => item.voucherNo !== saved.voucherNo),
              ]);
              setExpModalOpen(false);
              setExpForm({ category: 'Office Utilities', description: '', counterCode: 'CTR-01', amount: 0 });
              onShowToast('success', 'Expense Voucher Saved to Cloud', saved.voucherNo);
            } catch (err) {
              onShowToast('error', 'Expense Recording Failed', extractFriendlyErrorMessage(err));
            } finally {
              setSavingExp(false);
            }
          }}
          className="space-y-3 text-xs"
        >
          <input
            required
            value={expForm.category}
            onChange={(e) => setExpForm({ ...expForm, category: e.target.value })}
            placeholder="Expense Category"
            className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
          />
          <input
            required
            value={expForm.description}
            onChange={(e) => setExpForm({ ...expForm, description: e.target.value })}
            placeholder="Description"
            className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              type="number"
              required
              min={1}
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
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setExpModalOpen(false)}>Cancel</Button>
            <Button type="submit" size="sm" variant="primary" loading={savingExp}>Save Voucher</Button>
          </div>
        </form>
      </Modal>

      {/* Edit Receipt / Transaction Modal */}
      <Modal
        isOpen={Boolean(editingPayment)}
        onClose={() => {
          setEditingPayment(null);
          setEditPayError(null);
        }}
        title={editingPayment ? `Edit Receipt / Transaction · ${editingPayment.receiptNo}` : 'Edit Receipt'}
        description="Update payment mode, amount, discount, service details, status or counter/date with automatic MCA/MCR/MCI/GL recalculation."
        maxWidthClass="max-w-2xl"
      >
        {editingPayment && (() => {
          const linkedApp = editingPayment.applicationNo
            ? applicationsByNo.get(editingPayment.applicationNo)
            : undefined;
          const otherConfirmedSum = linkedApp
            ? payments
                .filter(
                  (p) =>
                    p.applicationNo === linkedApp.applicationNo &&
                    p.transactionId !== editingPayment.transactionId &&
                    p.verificationStatus === 'Confirmed'
                )
                .reduce((s, p) => s + Number(p.amount || 0), 0)
            : 0;
          const billingPreview = linkedApp
            ? calculateDiscountedBilling({
                subtotal: linkedApp.financialSummary.subtotalAmount ?? linkedApp.financialSummary.serviceCharge,
                discountType: editPayForm.discountType,
                discountValue: Number(editPayForm.discountValue || 0),
                maxDiscountPercent,
              })
            : null;
          const totalAfterEdit =
            otherConfirmedSum +
            (editPayForm.verificationStatus === 'Confirmed' ? Number(editPayForm.amount || 0) : 0);
          const previewBalanceDue = billingPreview
            ? Math.max(0, Math.round((billingPreview.netPayable - totalAfterEdit) * 100) / 100)
            : 0;
          const previewPaymentStatus: 'Paid' | 'Partial' | 'Unpaid' =
            previewBalanceDue <= 0 ? 'Paid' : totalAfterEdit > 0 ? 'Partial' : 'Unpaid';
          const exceedsNet =
            Boolean(linkedApp && billingPreview && totalAfterEdit > billingPreview.netPayable + 0.01);

          return (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setEditPayError(null);

                const amt = Number(editPayForm.amount);
                if (!Number.isFinite(amt) || amt <= 0) {
                  setEditPayError('Payment amount must be greater than ₹0.00.');
                  return;
                }
                if (editPayForm.paymentMethod === 'UPI' && editPayForm.upiReference.trim().length < 4) {
                  setEditPayError('Valid UPI transaction reference (at least 4 characters) is required.');
                  return;
                }
                if (editPayForm.discountValue < 0) {
                  setEditPayError('Discount value cannot be negative.');
                  return;
                }
                if (
                  editPayForm.discountType === 'PERCENT' &&
                  maxDiscountPercent > 0 &&
                  editPayForm.discountValue > maxDiscountPercent
                ) {
                  setEditPayError(`Discount percentage cannot exceed ${maxDiscountPercent}%.`);
                  return;
                }
                if (exceedsNet && billingPreview) {
                  setEditPayError(
                    `Confirmed payments (${formatCurrency(totalAfterEdit)}) exceed Net Payable (${formatCurrency(billingPreview.netPayable)}). Reduce payment or discount.`
                  );
                  return;
                }

                setSavingPayEdit(true);
                try {
                  let updatedPay: ErpPaymentItem;
                  let updatedApp: ErpApplicationItem | null = null;
                  try {
                    const res = await erpApi.updatePayment(editingPayment.transactionId, {
                      paymentMethod: editPayForm.paymentMethod,
                      upiReference:
                        editPayForm.paymentMethod === 'UPI'
                          ? editPayForm.upiReference.trim()
                          : editPayForm.upiReference.trim() || undefined,
                      amount: Math.round(amt * 100) / 100,
                      serviceName: editPayForm.serviceName.trim() || editingPayment.serviceName,
                      notes: editPayForm.notes.trim(),
                      verificationStatus: editPayForm.verificationStatus,
                      counterCode: canManage ? editPayForm.counterCode.trim() : undefined,
                      recordedAt: canManage ? editPayForm.recordedAt : undefined,
                      discountType: linkedApp ? editPayForm.discountType : undefined,
                      discountValue: linkedApp ? Number(editPayForm.discountValue || 0) : undefined,
                      discountReason: linkedApp ? editPayForm.discountReason.trim() : undefined,
                      editReason: editPayForm.editReason.trim() || 'Post-bill correction',
                    });
                    updatedPay = res.data.payment;
                    updatedApp = res.data.application;
                  } catch (apiErr) {
                    const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
                    if (!msg.includes('not found') && !msg.includes('404')) {
                      throw apiErr;
                    }
                    // Cloud-only record fallback
                    const nowIso = new Date().toISOString();
                    const prevHistory = editingPayment.editHistory ?? [];
                    updatedPay = {
                      ...editingPayment,
                      paymentMethod: editPayForm.paymentMethod,
                      upiReference:
                        editPayForm.paymentMethod === 'UPI' ? editPayForm.upiReference.trim() : undefined,
                      amount: Math.round(amt * 100) / 100,
                      serviceName: editPayForm.serviceName.trim() || editingPayment.serviceName,
                      notes: editPayForm.notes.trim(),
                      verificationStatus: editPayForm.verificationStatus,
                      counterCode: canManage
                        ? editPayForm.counterCode.trim() || editingPayment.counterCode
                        : editingPayment.counterCode,
                      recordedAt:
                        canManage && editPayForm.recordedAt
                          ? `${editPayForm.recordedAt}T12:00:00.000Z`
                          : editingPayment.recordedAt,
                      editedAt: nowIso,
                      editedBy: currentUser.userId,
                      editHistory: [
                        {
                          editedAt: nowIso,
                          editedBy: currentUser.userId,
                          editedByRole: currentUser.role,
                          reason: editPayForm.editReason.trim() || 'Post-bill correction',
                          changes: [
                            {
                              field: 'Amount',
                              oldValue: String(editingPayment.amount),
                              newValue: String(Math.round(amt * 100) / 100),
                            },
                            {
                              field: 'Payment Mode',
                              oldValue: editingPayment.paymentMethod,
                              newValue: editPayForm.paymentMethod,
                            },
                          ],
                        },
                        ...prevHistory,
                      ].slice(0, 30),
                    };
                    if (linkedApp && billingPreview) {
                      updatedApp = {
                        ...linkedApp,
                        financialSummary: {
                          ...linkedApp.financialSummary,
                          serviceCharge: billingPreview.netPayable,
                          discountType: editPayForm.discountType,
                          discountValue: Number(editPayForm.discountValue || 0),
                          discountAmount: billingPreview.discountAmount,
                          discountReason: editPayForm.discountReason.trim() || undefined,
                          netPayable: billingPreview.netPayable,
                          totalPaid: totalAfterEdit,
                          netCollected: Math.max(0, totalAfterEdit - linkedApp.financialSummary.totalRefunded),
                          balanceDue: previewBalanceDue,
                          paymentStatus: previewPaymentStatus,
                        },
                        updatedAt: nowIso,
                      };
                    }
                  }

                  const savedPay = await savePaymentToFirestore(updatedPay, updatedApp || undefined);
                  if (updatedApp) {
                    await saveApplicationToFirestore(updatedApp);
                    setBaseApplications((prev) =>
                      prev.map((a) => (a.applicationNo === updatedApp!.applicationNo ? updatedApp! : a))
                    );
                    setCloudApplications((prev) => [
                      updatedApp!,
                      ...prev.filter((a) => a.applicationNo !== updatedApp!.applicationNo),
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
                    'Receipt Updated & Ledger Synced',
                    `${savedPay.receiptNo} (${formatCurrency(savedPay.amount)}) updated cleanly.`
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
                <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-neutral-300 dark:border-neutral-700">
                  TXN: {editingPayment.transactionId}
                </span>
              </div>

              {editPayError && (
                <div className="p-2.5 rounded border border-red-300 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
                  {editPayError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                  <label className="block font-medium mb-1">Amount Paid (₹)</label>
                  <input
                    type="number"
                    min={1}
                    step="0.01"
                    required
                    value={editPayForm.amount}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, amount: Number(e.target.value) }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Verification Status</label>
                  <select
                    value={editPayForm.verificationStatus}
                    disabled={!canManage}
                    onChange={(e) =>
                      setEditPayForm((prev) => ({
                        ...prev,
                        verificationStatus: e.target.value as ErpPaymentItem['verificationStatus'],
                      }))
                    }
                    className="w-full h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                  >
                    <option value="Confirmed">Confirmed</option>
                    <option value="Pending Verification">Pending Verification</option>
                    <option value="Rejected">Rejected</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                <div>
                  <label className="block font-medium mb-1">Counter Code</label>
                  <input
                    value={editPayForm.counterCode}
                    disabled={!canManage}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, counterCode: e.target.value }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Receipt Date</label>
                  <input
                    type="date"
                    value={editPayForm.recordedAt}
                    disabled={!canManage}
                    onChange={(e) => setEditPayForm((prev) => ({ ...prev, recordedAt: e.target.value }))}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950 disabled:opacity-60"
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
                    placeholder="Optional notes or correction remark"
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  />
                </div>
              </div>

              {linkedApp && billingPreview && (
                <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 space-y-3 bg-neutral-50/70 dark:bg-neutral-950/60">
                  <div className="font-semibold text-neutral-950 dark:text-white">
                    Linked Application Discount &amp; Balance Sync ({linkedApp.applicationNo})
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div>
                      <label className="block font-medium mb-1">Discount Type</label>
                      <select
                        value={editPayForm.discountType}
                        onChange={(e) =>
                          setEditPayForm((prev) => ({
                            ...prev,
                            discountType: e.target.value as DiscountType,
                          }))
                        }
                        className="w-full h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                      >
                        <option value="FLAT">Flat Amount (₹)</option>
                        <option value="PERCENT">Percentage (%)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium mb-1">Discount Value</label>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={editPayForm.discountValue}
                        onChange={(e) =>
                          setEditPayForm((prev) => ({ ...prev, discountValue: Number(e.target.value) }))
                        }
                        className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                      />
                    </div>
                    <div>
                      <label className="block font-medium mb-1">Discount Reason</label>
                      <input
                        value={editPayForm.discountReason}
                        onChange={(e) =>
                          setEditPayForm((prev) => ({ ...prev, discountReason: e.target.value }))
                        }
                        placeholder="e.g. Concession / Adjustment"
                        className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800 font-mono tabular-nums text-[11px]">
                    <div>
                      <span className="text-neutral-500 block">Gross Fee</span>
                      <span className="font-semibold">{formatCurrency(billingPreview.subtotal)}</span>
                    </div>
                    <div>
                      <span className="text-neutral-500 block">Net Payable</span>
                      <span className="font-semibold">{formatCurrency(billingPreview.netPayable)}</span>
                    </div>
                    <div>
                      <span className="text-neutral-500 block">Total Paid (All)</span>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                        {formatCurrency(totalAfterEdit)}
                      </span>
                    </div>
                    <div>
                      <span className="text-neutral-500 block">Balance Due</span>
                      <span className={`font-bold ${exceedsNet ? 'text-red-600' : 'text-amber-600 dark:text-amber-400'}`}>
                        {formatCurrency(previewBalanceDue)}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block font-medium mb-1">Audit Reason for Edit *</label>
                <input
                  required
                  value={editPayForm.editReason}
                  onChange={(e) => setEditPayForm((prev) => ({ ...prev, editReason: e.target.value }))}
                  placeholder="Why is this receipt being modified?"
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
                  disabled={savingPayEdit || exceedsNet}
                >
                  Save Changes &amp; Sync Ledger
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

              <PrintDocumentHeader
                company={companyProfile}
                documentTitle="OFFICIAL PAYMENT RECEIPT"
                documentSubtitle="MCR Counter Receipt"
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

