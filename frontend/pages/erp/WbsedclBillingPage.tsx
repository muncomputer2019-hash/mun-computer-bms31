import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CreditCard,
  Edit3,
  Plus,
  RefreshCw,
  Zap,
} from 'lucide-react';
import { ErpCustomerItem, UserProfile } from '../../modules/types';
import { erpApi } from '../../services/erpApi';
import {
  estimateWbsedclFeeBreakdown,
  WBSEDCL_RECEIPT_CHARGE,
  wbsedclApi,
  WbsedclChargeSlabItem,
  WbsedclPaymentMethod,
  WbsedclTransactionItem,
} from '../../services/wbsedclApi';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { formatCurrency } from '../../services/apiClient';
import { formatDateIST } from '../../services/formatters';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';

interface WbsedclBillingPageProps {
  currentUser: UserProfile;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `wbsedcl-${crypto.randomUUID()}`;
  }
  return `wbsedcl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const WbsedclBillingPage: React.FC<WbsedclBillingPageProps> = ({
  currentUser,
  onShowToast,
}) => {
  const isAdmin = currentUser.role === 'ADMIN';

  const [slabs, setSlabs] = useState<WbsedclChargeSlabItem[]>([]);
  const [customers, setCustomers] = useState<ErpCustomerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [submittingPayment, setSubmittingPayment] = useState(false);

  const [customerId, setCustomerId] = useState('');
  const [installmentId, setInstallmentId] = useState('');
  const [billAmountText, setBillAmountText] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<WbsedclPaymentMethod>('Cash');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => createIdempotencyKey());
  const [lastTransaction, setLastTransaction] = useState<WbsedclTransactionItem | null>(null);

  const [slabModalOpen, setSlabModalOpen] = useState(false);
  const [editingSlab, setEditingSlab] = useState<WbsedclChargeSlabItem | null>(null);
  const [slabForm, setSlabForm] = useState({
    fromAmount: '',
    toAmount: '',
    charge: '',
    status: 'active' as 'active' | 'inactive',
  });
  const [savingSlab, setSavingSlab] = useState(false);
  const [disablingSlabId, setDisablingSlabId] = useState<string | null>(null);

  const loadSlabsAndCustomers = useCallback(async () => {
    setLoading(true);
    try {
      const [slabsRes, customersRes] = await Promise.all([
        wbsedclApi.getSlabs(),
        erpApi.listCustomers().catch(() => null),
      ]);
      setSlabs(slabsRes.data || []);
      if (customersRes?.data) {
        setCustomers(customersRes.data);
      }
    } catch (err) {
      onShowToast('error', 'Failed to load WBSEDCL slabs', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onShowToast]);

  useEffect(() => {
    void loadSlabsAndCustomers();
  }, [loadSlabsAndCustomers]);

  const parsedBillAmount = useMemo(() => {
    const val = Number(billAmountText);
    return Number.isFinite(val) && val >= 0 ? val : 0;
  }, [billAmountText]);

  const feePreview = useMemo(
    () => estimateWbsedclFeeBreakdown(slabs, parsedBillAmount),
    [slabs, parsedBillAmount]
  );

  const matchedCustomer = useMemo(() => {
    const clean = customerId.trim();
    if (!clean) return null;
    return customers.find((c) => c.customerId === clean) || null;
  }, [customers, customerId]);

  const handlePaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCustomerId = customerId.trim();
    const cleanInstallmentId = installmentId.trim();
    const billVal = Number(billAmountText);

    if (!cleanCustomerId) {
      onShowToast('error', 'Customer ID required', 'Enter or select a WBSEDCL / ERP Customer ID.');
      return;
    }
    if (!cleanInstallmentId) {
      onShowToast('error', 'Installment ID required', 'Enter the WBSEDCL Installment / Bill ID.');
      return;
    }
    if (!Number.isFinite(billVal) || billVal <= 0) {
      onShowToast('error', 'Valid Bill Amount required', 'Enter a positive WBSEDCL bill amount.');
      return;
    }

    setSubmittingPayment(true);
    try {
      const res = await wbsedclApi.payBill({
        customerId: cleanCustomerId,
        installmentId: cleanInstallmentId,
        billAmount: billVal,
        paymentMethod,
        idempotencyKey,
      });
      setLastTransaction(res.data);
      setInstallmentId('');
      setBillAmountText('');
      setIdempotencyKey(createIdempotencyKey());
      window.dispatchEvent(new CustomEvent('mun:payments-changed'));
      onShowToast(
        'success',
        'WBSEDCL Bill Payment Recorded',
        `${res.data.transactionId} · Total ${formatCurrency(res.data.amount)}`
      );
    } catch (err) {
      onShowToast('error', 'WBSEDCL Payment Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSubmittingPayment(false);
    }
  };

  const openCreateSlabModal = () => {
    setEditingSlab(null);
    setSlabForm({ fromAmount: '', toAmount: '', charge: '', status: 'active' });
    setSlabModalOpen(true);
  };

  const openEditSlabModal = (slab: WbsedclChargeSlabItem) => {
    setEditingSlab(slab);
    setSlabForm({
      fromAmount: String(slab.fromAmount),
      toAmount: String(slab.toAmount),
      charge: String(slab.charge),
      status: slab.status,
    });
    setSlabModalOpen(true);
  };

  const handleSaveSlab = async (e: React.FormEvent) => {
    e.preventDefault();
    const fromAmount = Number(slabForm.fromAmount);
    const toAmount = Number(slabForm.toAmount);
    const charge = Number(slabForm.charge);

    if (
      !Number.isFinite(fromAmount) ||
      !Number.isFinite(toAmount) ||
      !Number.isFinite(charge) ||
      fromAmount < 0 ||
      toAmount < fromAmount ||
      charge < 0
    ) {
      onShowToast(
        'error',
        'Invalid slab inputs',
        'From amount, To amount (>= From), and Charge (>= 0) must be valid numbers.'
      );
      return;
    }

    setSavingSlab(true);
    try {
      if (editingSlab) {
        await wbsedclApi.updateSlab(editingSlab.slabId, {
          fromAmount,
          toAmount,
          charge,
          status: slabForm.status,
        });
        onShowToast('success', 'Slab updated', `${editingSlab.slabId} updated.`);
      } else {
        const res = await wbsedclApi.createSlab({ fromAmount, toAmount, charge });
        onShowToast('success', 'Slab added', `${res.data.slabId} added.`);
      }
      setSlabModalOpen(false);
      await loadSlabsAndCustomers();
    } catch (err) {
      onShowToast('error', 'Failed to save slab', extractFriendlyErrorMessage(err));
    } finally {
      setSavingSlab(false);
    }
  };

  const handleDisableSlab = async (slabId: string) => {
    setDisablingSlabId(slabId);
    try {
      await wbsedclApi.disableSlab(slabId);
      onShowToast('info', 'Slab disabled', `${slabId} marked inactive.`);
      await loadSlabsAndCustomers();
    } catch (err) {
      onShowToast('error', 'Failed to disable slab', extractFriendlyErrorMessage(err));
    } finally {
      setDisablingSlabId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-neutral-950 dark:text-white flex items-center gap-2">
            <Zap className="h-5 w-5 text-amber-500" />
            WBSEDCL Bill Payment
          </h1>
          <p className="text-xs text-neutral-600 dark:text-neutral-400 mt-1">
            Collect WBSEDCL electricity bill payments with slab-based service charge and ₹{WBSEDCL_RECEIPT_CHARGE} receipt fee.
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          icon={<RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />}
          onClick={() => void loadSlabsAndCustomers()}
          disabled={loading}
        >
          Refresh Slabs
        </Button>
      </div>

      {/* Explicit Backend Capability Boundary Banner */}
      <div
        role="note"
        className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-4 py-3 text-xs text-amber-950 dark:text-amber-200 flex items-start gap-2.5"
      >
        <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <div className="font-semibold">Backend Scope Notice (Receipt &amp; General Ledger Pending Backend Support)</div>
          <p className="text-amber-900 dark:text-amber-300 leading-relaxed">
            This page is connected directly to <span className="font-mono">/api/wbsedcl/slabs</span> and{' '}
            <span className="font-mono">/api/wbsedcl/pay</span>. Persistent WBSEDCL transaction history/re-printable receipts (
            <span className="font-mono">GET /api/wbsedcl/transactions</span>, <span className="font-mono">docSequence</span>, snapshot/Firestore persistence) and Double-Entry GL Ledger posting (
            <span className="font-mono">financeStore.syncErpPaymentToGl</span> / income voucher) are not yet wired in{' '}
            <span className="font-mono">server/wbsedclRoutes.ts</span>, so standalone receipts and GL ledger entries are intentionally omitted until backend support is added.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Bill Collection Form */}
        <div className="lg:col-span-5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 pb-3">
            <h2 className="text-sm font-semibold text-neutral-950 dark:text-white flex items-center gap-2">
              <CreditCard className="h-4 w-4 text-blue-700 dark:text-blue-400" />
              Collect WBSEDCL Payment
            </h2>
            <span className="text-[11px] font-mono text-neutral-500">
              Service: WBSEDCL-BILL
            </span>
          </div>

          <form onSubmit={handlePaySubmit} className="space-y-4">
            <div>
              <label
                htmlFor="wbsedcl-customer-id"
                className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
              >
                Customer / Consumer ID <span className="text-red-600">*</span>
              </label>
              <input
                id="wbsedcl-customer-id"
                list="wbsedcl-erp-customers"
                type="text"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                placeholder="Enter WBSEDCL Consumer ID or ERP Customer ID"
                className="w-full px-3 py-2 text-sm rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-700"
                required
              />
              {customers.length > 0 && (
                <datalist id="wbsedcl-erp-customers">
                  {customers.slice(0, 200).map((c) => (
                    <option key={c.customerId} value={c.customerId}>
                      {c.fullName} ({c.mobile})
                    </option>
                  ))}
                </datalist>
              )}
              {matchedCustomer && (
                <p className="mt-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                  ERP Customer: {matchedCustomer.fullName} ({matchedCustomer.mobile})
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="wbsedcl-installment-id"
                className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
              >
                Installment / Bill ID <span className="text-red-600">*</span>
              </label>
              <input
                id="wbsedcl-installment-id"
                type="text"
                value={installmentId}
                onChange={(e) => setInstallmentId(e.target.value)}
                placeholder="e.g. 521004981234"
                className="w-full px-3 py-2 text-sm rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-700"
                required
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="wbsedcl-bill-amount"
                  className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
                >
                  Bill Amount (₹) <span className="text-red-600">*</span>
                </label>
                <input
                  id="wbsedcl-bill-amount"
                  type="number"
                  min="1"
                  step="0.01"
                  value={billAmountText}
                  onChange={(e) => setBillAmountText(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-3 py-2 text-sm font-mono rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-700"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="wbsedcl-payment-method"
                  className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
                >
                  Payment Method
                </label>
                <select
                  id="wbsedcl-payment-method"
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value as WbsedclPaymentMethod)}
                  className="w-full px-3 py-2 text-sm rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-700"
                >
                  <option value="Cash">Cash</option>
                  <option value="UPI">UPI</option>
                  <option value="Card">Card</option>
                  <option value="Bank Transfer">Bank Transfer</option>
                </select>
              </div>
            </div>

            {/* Live Charge Breakdown Preview */}
            <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 p-3.5 space-y-2 text-xs">
              <div className="flex justify-between text-neutral-600 dark:text-neutral-400">
                <span>Electricity Bill Amount</span>
                <span className="font-mono tabular-nums text-neutral-950 dark:text-white">
                  {formatCurrency(feePreview.billAmount)}
                </span>
              </div>
              <div className="flex justify-between text-neutral-600 dark:text-neutral-400">
                <span>
                  Service Charge <span className="font-mono text-[11px]">({feePreview.slabId})</span>
                </span>
                <span className="font-mono tabular-nums text-neutral-950 dark:text-white">
                  {formatCurrency(feePreview.serviceCharge)}
                </span>
              </div>
              <div className="flex justify-between text-neutral-600 dark:text-neutral-400">
                <span>Receipt Charge</span>
                <span className="font-mono tabular-nums text-neutral-950 dark:text-white">
                  {formatCurrency(feePreview.receiptCharge)}
                </span>
              </div>
              <div className="border-t border-neutral-200 dark:border-neutral-800 pt-2 flex justify-between font-bold text-sm text-neutral-950 dark:text-white">
                <span>Total Payable</span>
                <span className="font-mono tabular-nums">
                  {formatCurrency(feePreview.totalAmount)}
                </span>
              </div>
            </div>

            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={submittingPayment || loading}
            >
              {submittingPayment
                ? 'Processing WBSEDCL Payment...'
                : `Submit Payment (${formatCurrency(feePreview.totalAmount)})`}
            </Button>
          </form>

          {lastTransaction && (
            <div className="rounded-md border border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-800 p-3.5 space-y-1.5 text-xs">
              <div className="flex items-center gap-1.5 font-semibold text-emerald-900 dark:text-emerald-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                Last Processed Payment (API Response)
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-emerald-950 dark:text-emerald-100 font-mono text-[11px]">
                <span className="text-emerald-700 dark:text-emerald-400">Transaction ID:</span>
                <span className="truncate">{lastTransaction.transactionId}</span>
                <span className="text-emerald-700 dark:text-emerald-400">Reference No:</span>
                <span>{lastTransaction.receiptNo}</span>
                <span className="text-emerald-700 dark:text-emerald-400">Customer:</span>
                <span className="truncate">
                  {lastTransaction.customerName} ({lastTransaction.customerId})
                </span>
                <span className="text-emerald-700 dark:text-emerald-400">Installment ID:</span>
                <span>{lastTransaction.installmentId}</span>
                <span className="text-emerald-700 dark:text-emerald-400">Total Collected:</span>
                <span>
                  {formatCurrency(lastTransaction.amount)} ({lastTransaction.paymentMethod})
                </span>
                <span className="text-emerald-700 dark:text-emerald-400">Timestamp:</span>
                <span>{formatDateIST(lastTransaction.createdAt)}</span>
              </div>
            </div>
          )}
        </div>

        {/* Service Charge Slabs Table + Admin Controls */}
        <div className="lg:col-span-7 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-neutral-950 dark:text-white">
                WBSEDCL Service Charge Slabs
              </h2>
              <p className="text-[11px] text-neutral-500 mt-0.5">
                Bills above the highest active slab add ₹10 per ₹1,000 (or part thereof).
              </p>
            </div>
            {isAdmin && (
              <Button
                size="sm"
                variant="primary"
                icon={<Plus className="h-3.5 w-3.5" />}
                onClick={openCreateSlabModal}
              >
                Add Slab
              </Button>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-neutral-200 dark:border-neutral-800 text-neutral-500 dark:text-neutral-400">
                  <th className="py-2 pr-3 font-medium">Slab ID</th>
                  <th className="py-2 px-3 font-medium">Bill Range (₹)</th>
                  <th className="py-2 px-3 font-medium">Service Charge</th>
                  <th className="py-2 px-3 font-medium">Status</th>
                  <th className="py-2 px-3 font-medium">Ver</th>
                  {isAdmin && <th className="py-2 pl-3 text-right font-medium">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {loading && slabs.length === 0 ? (
                  <tr>
                    <td colSpan={isAdmin ? 6 : 5} className="py-6 text-center text-neutral-500">
                      Loading WBSEDCL slabs...
                    </td>
                  </tr>
                ) : slabs.length === 0 ? (
                  <tr>
                    <td colSpan={isAdmin ? 6 : 5} className="py-6 text-center text-neutral-500">
                      No WBSEDCL charge slabs configured.
                    </td>
                  </tr>
                ) : (
                  slabs.map((slab) => (
                    <tr key={slab.slabId} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/40">
                      <td className="py-2.5 pr-3 font-mono font-semibold text-neutral-950 dark:text-white">
                        {slab.slabId}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-neutral-700 dark:text-neutral-300">
                        {formatCurrency(slab.fromAmount)} – {formatCurrency(slab.toAmount)}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold tabular-nums text-neutral-950 dark:text-white">
                        {formatCurrency(slab.charge)}
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium ${
                            slab.status === 'active'
                              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                              : 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400'
                          }`}
                        >
                          {slab.status === 'active' ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-neutral-500">
                        v{slab.version}
                      </td>
                      {isAdmin && (
                        <td className="py-2.5 pl-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              icon={<Edit3 className="h-3 w-3" />}
                              onClick={() => openEditSlabModal(slab)}
                            >
                              Edit
                            </Button>
                            {slab.status === 'active' && (
                              <Button
                                size="sm"
                                variant="danger"
                                icon={<Ban className="h-3 w-3" />}
                                disabled={disablingSlabId === slab.slabId}
                                onClick={() => void handleDisableSlab(slab.slabId)}
                              >
                                Disable
                              </Button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Admin Add / Edit Slab Modal */}
      <Modal
        isOpen={slabModalOpen}
        onClose={() => setSlabModalOpen(false)}
        title={editingSlab ? `Edit Slab · ${editingSlab.slabId}` : 'Add WBSEDCL Charge Slab'}
      >
        <form onSubmit={handleSaveSlab} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="slab-from-amount"
                className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
              >
                From Amount (₹)
              </label>
              <input
                id="slab-from-amount"
                type="number"
                min="0"
                step="1"
                value={slabForm.fromAmount}
                onChange={(e) => setSlabForm((f) => ({ ...f, fromAmount: e.target.value }))}
                className="w-full px-3 py-2 text-sm font-mono rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white"
                required
              />
            </div>

            <div>
              <label
                htmlFor="slab-to-amount"
                className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
              >
                To Amount (₹)
              </label>
              <input
                id="slab-to-amount"
                type="number"
                min="0"
                step="1"
                value={slabForm.toAmount}
                onChange={(e) => setSlabForm((f) => ({ ...f, toAmount: e.target.value }))}
                className="w-full px-3 py-2 text-sm font-mono rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white"
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="slab-charge"
                className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
              >
                Service Charge (₹)
              </label>
              <input
                id="slab-charge"
                type="number"
                min="0"
                step="1"
                value={slabForm.charge}
                onChange={(e) => setSlabForm((f) => ({ ...f, charge: e.target.value }))}
                className="w-full px-3 py-2 text-sm font-mono rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white"
                required
              />
            </div>

            {editingSlab && (
              <div>
                <label
                  htmlFor="slab-status"
                  className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1"
                >
                  Status
                </label>
                <select
                  id="slab-status"
                  value={slabForm.status}
                  onChange={(e) =>
                    setSlabForm((f) => ({
                      ...f,
                      status: e.target.value as 'active' | 'inactive',
                    }))
                  }
                  className="w-full px-3 py-2 text-sm rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-950 dark:text-white"
                >
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setSlabModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={savingSlab}>
              {savingSlab ? 'Saving...' : editingSlab ? 'Save Slab' : 'Create Slab'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
