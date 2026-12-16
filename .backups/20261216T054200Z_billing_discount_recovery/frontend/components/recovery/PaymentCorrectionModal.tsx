import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  History,
  IndianRupee,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  addKolkataDays,
  ALL_FOLLOW_UP_STATUSES,
  getKolkataDateStr,
  PROMISE_QUICK_DAYS,
  roundMoney,
  type ContactMethod,
  type FollowUpStatus,
  type RecoveryPaymentStatus,
} from '../../../shared/paymentRecovery';
import { formatCurrency } from '../../services/apiClient';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import {
  paymentRecoveryApi,
  type RecoveryApplicationDossier,
  type RecoveryAssignableUser,
} from '../../services/paymentRecoveryApi';
import type { UserProfile } from '../../modules/types';
import { Button } from '../Button';

interface PaymentCorrectionModalProps {
  applicationNo: string;
  currentUser: UserProfile;
  initialTab?: 'correct' | 'pay' | 'promise' | 'followup' | 'history';
  assignableUsers?: RecoveryAssignableUser[];
  onClose: () => void;
  onUpdated: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

function makeClientIdemKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const PaymentCorrectionModal: React.FC<PaymentCorrectionModalProps> = ({
  applicationNo,
  currentUser,
  initialTab = 'correct',
  assignableUsers = [],
  onClose,
  onUpdated,
  onShowToast,
}) => {
  const isAdmin = currentUser.role === 'ADMIN';
  const canSetPromise = currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER';
  const [tab, setTab] = useState<'correct' | 'pay' | 'promise' | 'followup' | 'history'>(
    initialTab === 'correct' && !isAdmin ? 'followup' : initialTab
  );
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [dossier, setDossier] = useState<RecoveryApplicationDossier | null>(null);

  // Payment Correction state
  const [newStatus, setNewStatus] = useState<RecoveryPaymentStatus>('Due');
  const [correctedPaid, setCorrectedPaid] = useState('0');
  const [paymentMethod, setPaymentMethod] = useState('Cash');
  const [correctionReason, setCorrectionReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  // Shared Promise Date state (Asia/Kolkata)
  const todayKolkata = dossier?.todayKolkata || getKolkataDateStr();
  const [quickDays, setQuickDays] = useState<number | null>(7);
  const [promisedDate, setPromisedDate] = useState(() => addKolkataDays(getKolkataDateStr(), 7));
  const [nextFollowUpDate, setNextFollowUpDate] = useState(() => addKolkataDays(getKolkataDateStr(), 7));
  const [extensionReason, setExtensionReason] = useState('');
  const [promiseNotes, setPromiseNotes] = useState('');
  const [assignedUserId, setAssignedUserId] = useState(currentUser.userId);

  // Record Payment state
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState('Cash');
  const [payUpiRef, setPayUpiRef] = useState('');
  const [payNotes, setPayNotes] = useState('');

  // Follow-up state
  const [fuStatus, setFuStatus] = useState<FollowUpStatus>('Contacted');
  const [fuMethod, setFuMethod] = useState<ContactMethod>('Phone Call');
  const [fuNotes, setFuNotes] = useState('');
  const [fuResponse, setFuResponse] = useState('');

  const loadDossier = async () => {
    setLoading(true);
    try {
      const res = await paymentRecoveryApi.getApplicationDossier(applicationNo);
      setDossier(res.data);
      const st = res.data.financialState;
      setNewStatus(st.paymentStatus);
      setCorrectedPaid(String(st.cumulativePaid));
      setPayAmount(st.remainingDue > 0 ? String(st.remainingDue) : '');
      const base = res.data.todayKolkata || getKolkataDateStr();
      const existingPromise = res.data.row.promisedPaymentDate;
      setPromisedDate(existingPromise || addKolkataDays(base, 7));
      setNextFollowUpDate(res.data.row.nextFollowUpDate || existingPromise || addKolkataDays(base, 7));
      setAssignedUserId(res.data.row.assignedUserId || currentUser.userId);
    } catch (err) {
      onShowToast('error', 'Failed to load recovery dossier', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDossier();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applicationNo]);

  const handleStatusSelect = (target: RecoveryPaymentStatus) => {
    setNewStatus(target);
    if (!dossier) return;
    const net = dossier.financialState.netPayable;
    if (target === 'Due') setCorrectedPaid('0');
    else if (target === 'Fully Paid') setCorrectedPaid(String(net));
    else if (Number(correctedPaid) <= 0 || Number(correctedPaid) >= net) {
      setCorrectedPaid(String(roundMoney(Math.max(1, net / 2))));
    }
  };

  const handleQuickDays = (days: number) => {
    setQuickDays(days);
    const calc = addKolkataDays(todayKolkata, days);
    setPromisedDate(calc);
    setNextFollowUpDate(calc);
  };

  const previewRemainingDue = useMemo(() => {
    if (!dossier) return 0;
    const val = Math.max(0, Number(correctedPaid) || 0);
    return roundMoney(Math.max(0, dossier.financialState.netPayable - val));
  }, [dossier, correctedPaid]);

  const handleCorrectionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dossier || !isAdmin) return;
    if (!confirmed) {
      onShowToast('error', 'Confirmation required', 'Please confirm the payment correction checkbox.');
      return;
    }
    if (correctionReason.trim().length < 5) {
      onShowToast('error', 'Reason required', 'Enter a clear correction reason (min 5 chars).');
      return;
    }
    setSubmitting(true);
    try {
      await paymentRecoveryApi.correctPayment(applicationNo, {
        newPaymentStatus: newStatus,
        correctedPaidAmount: roundMoney(Number(correctedPaid) || 0),
        expectedPaidAmount: dossier.financialState.cumulativePaid,
        paymentMethod,
        reason: correctionReason.trim(),
        confirmed: true,
        idempotencyKey: makeClientIdemKey('cor'),
        ...(newStatus !== 'Fully Paid'
          ? {
              quickDays: quickDays ?? undefined,
              promisedPaymentDate: promisedDate,
              nextFollowUpDate,
              extensionReason: extensionReason.trim() || correctionReason.trim(),
              followUpNotes: promiseNotes.trim() || correctionReason.trim(),
              assignedUserId,
            }
          : {}),
      });
      onShowToast('success', 'Payment correction saved', `${applicationNo} updated to ${newStatus}.`);
      setConfirmed(false);
      setCorrectionReason('');
      await loadDossier();
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Correction rejected', extractFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dossier) return;
    const amt = roundMoney(Number(payAmount) || 0);
    if (amt <= 0) {
      onShowToast('error', 'Invalid amount', 'Enter a positive payment amount.');
      return;
    }
    setSubmitting(true);
    try {
      await paymentRecoveryApi.recordPayment(applicationNo, {
        amount: amt,
        paymentMethod: payMethod,
        upiReference: payMethod === 'UPI' ? payUpiRef.trim() : undefined,
        notes: payNotes.trim() || 'Recorded via Payment Recovery',
        nextFollowUpDate: amt < dossier.financialState.remainingDue ? nextFollowUpDate : undefined,
        idempotencyKey: makeClientIdemKey('pay'),
      });
      onShowToast('success', 'Payment recorded & reconciled', `Collected ${formatCurrency(amt)}.`);
      setPayNotes('');
      setPayUpiRef('');
      await loadDossier();
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Payment failed', extractFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSavePromise = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dossier) return;
    setSubmitting(true);
    try {
      await paymentRecoveryApi.setPromiseDate(applicationNo, {
        quickDays: quickDays ?? undefined,
        promisedPaymentDate: promisedDate,
        nextFollowUpDate,
        extensionReason: extensionReason.trim(),
        notes: promiseNotes.trim(),
        assignedUserId,
      });
      onShowToast('success', 'Promise date saved', `Promised payment date: ${promisedDate} (IST).`);
      setExtensionReason('');
      setPromiseNotes('');
      await loadDossier();
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Failed to save promise date', extractFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dossier) return;
    if (!fuNotes.trim()) {
      onShowToast('error', 'Notes required', 'Please enter follow-up notes.');
      return;
    }
    setSubmitting(true);
    try {
      const existing = dossier.followUps[0];
      if (existing) {
        await paymentRecoveryApi.addFollowUpEntry(existing.followUpId, {
          status: fuStatus,
          contactMethod: fuMethod,
          notes: fuNotes.trim(),
          customerResponse: fuResponse.trim(),
          nextFollowUpDate,
          newPromisedDate: fuStatus === 'Customer Promised Payment' ? promisedDate : undefined,
          extensionReason: extensionReason.trim() || undefined,
          assignedUserId,
        });
      } else {
        await paymentRecoveryApi.createFollowUp({
          applicationNo,
          status: fuStatus,
          contactMethod: fuMethod,
          notes: fuNotes.trim(),
          customerResponse: fuResponse.trim(),
          nextFollowUpDate,
          currentPromisedDate: promisedDate,
          assignedUserId,
        });
      }
      onShowToast('success', 'Follow-up saved', `History entry added (${fuStatus}).`);
      setFuNotes('');
      setFuResponse('');
      await loadDossier();
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Failed to save follow-up', extractFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-6">
      <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-xl bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 shadow-xl">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-5 py-3.5">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-neutral-950 dark:text-white flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-blue-700 dark:text-blue-400" />
              Payment Correction &amp; Recovery · {applicationNo}
            </h2>
            {dossier && (
              <p className="text-xs text-neutral-500 mt-0.5">
                {dossier.row.customerName} ({dossier.row.customerId}) · {dossier.row.serviceName}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-500 cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {loading || !dossier ? (
          <div className="p-10 text-center text-xs text-neutral-500">
            <RefreshCw className="h-5 w-5 animate-spin mx-auto mb-2" />
            Loading payment dossier...
          </div>
        ) : (
          <div className="p-5 space-y-4">
            {/* Live Financial Summary Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-3">
                <div className="text-[11px] text-neutral-500">Total Payable</div>
                <div className="font-mono font-bold text-neutral-950 dark:text-white mt-0.5">
                  {formatCurrency(dossier.financialState.netPayable)}
                </div>
              </div>
              <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/50 dark:bg-emerald-950/20 p-3">
                <div className="text-[11px] text-emerald-700 dark:text-emerald-400">Cumulative Paid</div>
                <div className="font-mono font-bold text-emerald-800 dark:text-emerald-300 mt-0.5">
                  {formatCurrency(dossier.financialState.cumulativePaid)}
                </div>
              </div>
              <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 p-3">
                <div className="text-[11px] text-amber-700 dark:text-amber-400">Remaining Due</div>
                <div className="font-mono font-bold text-amber-800 dark:text-amber-300 mt-0.5">
                  {formatCurrency(dossier.financialState.remainingDue)}
                </div>
              </div>
              <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-3">
                <div className="text-[11px] text-neutral-500">Current Status</div>
                <div className="font-bold text-neutral-950 dark:text-white mt-0.5">
                  {dossier.financialState.paymentStatus}
                </div>
              </div>
            </div>

            {/* Tabs */}
            <div className="flex flex-wrap gap-1.5 border-b border-neutral-200 dark:border-neutral-800 pb-2">
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => setTab('correct')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                    tab === 'correct'
                      ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                      : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                  }`}
                >
                  Correct Status
                </button>
              )}
              {(isAdmin || currentUser.role === 'MANAGER') && dossier.financialState.remainingDue > 0 && (
                <button
                  type="button"
                  onClick={() => setTab('pay')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                    tab === 'pay'
                      ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                      : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                  }`}
                >
                  Record Payment
                </button>
              )}
              {canSetPromise && dossier.financialState.remainingDue > 0 && (
                <button
                  type="button"
                  onClick={() => setTab('promise')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                    tab === 'promise'
                      ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                      : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                  }`}
                >
                  Promise Date
                </button>
              )}
              <button
                type="button"
                onClick={() => setTab('followup')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                  tab === 'followup'
                    ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                    : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                Add Follow-up
              </button>
              <button
                type="button"
                onClick={() => setTab('history')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1 ${
                  tab === 'history'
                    ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                    : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                <History className="h-3.5 w-3.5" />
                Audit &amp; History ({dossier.corrections.length + dossier.promises.length + (dossier.followUps[0]?.history.length || 0)})
              </button>
            </div>

            {/* Tab: Admin Payment Correction */}
            {tab === 'correct' && isAdmin && (
              <form onSubmit={handleCorrectionSubmit} className="space-y-4 text-xs">
                <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3 flex items-start gap-2 text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>
                    Corrections never delete or overwrite financial history. Reducing paid amount creates an immutable linked reversal/adjustment transaction.
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium mb-1">New Payment Status</label>
                    <select
                      value={newStatus}
                      onChange={(e) => handleStatusSelect(e.target.value as RecoveryPaymentStatus)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    >
                      <option value="Due">Due (₹0 Paid)</option>
                      <option value="Partial Paid">Partial Paid</option>
                      <option value="Fully Paid">Fully Paid</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Corrected Paid Amount (₹)</label>
                    <input
                      type="number"
                      min="0"
                      max={dossier.financialState.netPayable}
                      step="0.01"
                      value={correctedPaid}
                      onChange={(e) => {
                        const val = Number(e.target.value) || 0;
                        setCorrectedPaid(e.target.value);
                        if (val <= 0) setNewStatus('Due');
                        else if (val >= dossier.financialState.netPayable) setNewStatus('Fully Paid');
                        else setNewStatus('Partial Paid');
                      }}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Payment Method (Separate)</label>
                    <select
                      value={paymentMethod}
                      onChange={(e) => setPaymentMethod(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                      <option value="Card">Card</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                </div>

                <div className="rounded-lg bg-neutral-50 dark:bg-neutral-800/60 p-3 flex flex-wrap gap-4 font-mono text-[11px]">
                  <span>Prev: {dossier.financialState.paymentStatus} ({formatCurrency(dossier.financialState.cumulativePaid)})</span>
                  <span>→</span>
                  <span className="font-bold text-neutral-950 dark:text-white">
                    New: {newStatus} ({formatCurrency(Number(correctedPaid) || 0)}) · Due {formatCurrency(previewRemainingDue)}
                  </span>
                </div>

                {newStatus !== 'Fully Paid' && (
                  <div className="rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/40 dark:bg-blue-950/20 p-3.5 space-y-3">
                    <div className="font-semibold text-blue-900 dark:text-blue-200 flex items-center gap-1.5">
                      <Calendar className="h-3.5 w-3.5" />
                      Customer Promised Payment Date (Asia/Kolkata)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {PROMISE_QUICK_DAYS.map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => handleQuickDays(d)}
                          className={`px-2.5 py-1 rounded border text-[11px] font-medium cursor-pointer ${
                            quickDays === d
                              ? 'bg-blue-700 text-white border-blue-700'
                              : 'bg-white dark:bg-neutral-900 border-neutral-300 dark:border-neutral-700'
                          }`}
                        >
                          {d} {d === 1 ? 'Day' : 'Days'}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block font-medium mb-1">Promised Payment Date</label>
                        <input
                          type="date"
                          value={promisedDate}
                          onChange={(e) => {
                            setQuickDays(null);
                            setPromisedDate(e.target.value);
                          }}
                          className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 text-xs"
                        />
                      </div>
                      <div>
                        <label className="block font-medium mb-1">Next Follow-up Date (Separate)</label>
                        <input
                          type="date"
                          value={nextFollowUpDate}
                          onChange={(e) => setNextFollowUpDate(e.target.value)}
                          className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 text-xs"
                        />
                      </div>
                    </div>
                  </div>
                )}

                <div>
                  <label className="block font-medium mb-1">Correction Reason *</label>
                  <textarea
                    required
                    rows={2}
                    value={correctionReason}
                    onChange={(e) => setCorrectionReason(e.target.value)}
                    placeholder="Explain why this payment status/amount is being corrected..."
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>

                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span className="text-neutral-700 dark:text-neutral-300">
                    I confirm this payment correction is authorized and accurate. I understand previous transactions will remain preserved in the audit trail.
                  </span>
                </label>

                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={onClose}>
                    Cancel
                  </Button>
                  <Button type="submit" variant="primary" size="sm" disabled={submitting}>
                    {submitting ? 'Saving...' : 'Save Payment Correction'}
                  </Button>
                </div>
              </form>
            )}

            {/* Tab: Record Payment */}
            {tab === 'pay' && (
              <form onSubmit={handleRecordPayment} className="space-y-3 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium mb-1">Payment Amount (₹)</label>
                    <input
                      type="number"
                      min="1"
                      max={dossier.financialState.remainingDue}
                      step="0.01"
                      required
                      value={payAmount}
                      onChange={(e) => setPayAmount(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Payment Method</label>
                    <select
                      value={payMethod}
                      onChange={(e) => setPayMethod(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                      <option value="Card">Card</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                </div>
                {payMethod === 'UPI' && (
                  <div>
                    <label className="block font-medium mb-1">UPI Reference</label>
                    <input
                      type="text"
                      value={payUpiRef}
                      onChange={(e) => setPayUpiRef(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                    />
                  </div>
                )}
                <div>
                  <label className="block font-medium mb-1">Notes</label>
                  <input
                    type="text"
                    value={payNotes}
                    onChange={(e) => setPayNotes(e.target.value)}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Button type="submit" variant="primary" size="sm" disabled={submitting} icon={<IndianRupee className="h-3.5 w-3.5" />}>
                    {submitting ? 'Recording...' : 'Record & Reconcile Payment'}
                  </Button>
                </div>
              </form>
            )}

            {/* Tab: Promise Date */}
            {tab === 'promise' && (
              <form onSubmit={handleSavePromise} className="space-y-3 text-xs">
                <div className="text-[11px] text-neutral-500">
                  Start Date (Asia/Kolkata): <span className="font-mono font-semibold">{todayKolkata}</span> · A promise date is not a confirmed payment.
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PROMISE_QUICK_DAYS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => handleQuickDays(d)}
                      className={`px-2.5 py-1 rounded border text-[11px] font-medium cursor-pointer ${
                        quickDays === d
                          ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                          : 'bg-white dark:bg-neutral-950 border-neutral-300 dark:border-neutral-700'
                      }`}
                    >
                      {d} {d === 1 ? 'Day' : 'Days'}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium mb-1">Promised Payment Date</label>
                    <input
                      type="date"
                      required
                      value={promisedDate}
                      onChange={(e) => {
                        setQuickDays(null);
                        setPromisedDate(e.target.value);
                      }}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Next Follow-up Date (Separate)</label>
                    <input
                      type="date"
                      required
                      value={nextFollowUpDate}
                      onChange={(e) => setNextFollowUpDate(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    />
                  </div>
                </div>
                {assignableUsers.length > 0 && (
                  <div>
                    <label className="block font-medium mb-1">Assigned Admin / User</label>
                    <select
                      value={assignedUserId}
                      onChange={(e) => setAssignedUserId(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    >
                      {assignableUsers.map((u) => (
                        <option key={u.userId} value={u.userId}>
                          {u.fullName} ({u.role})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div>
                  <label className="block font-medium mb-1">Extension / Reschedule Reason</label>
                  <input
                    type="text"
                    value={extensionReason}
                    onChange={(e) => setExtensionReason(e.target.value)}
                    placeholder="Why did customer request this date?"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Follow-up Notes</label>
                  <textarea
                    rows={2}
                    value={promiseNotes}
                    onChange={(e) => setPromiseNotes(e.target.value)}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>
                <div className="flex justify-end">
                  <Button type="submit" variant="primary" size="sm" disabled={submitting} icon={<Clock className="h-3.5 w-3.5" />}>
                    {submitting ? 'Saving...' : 'Save Promise Date'}
                  </Button>
                </div>
              </form>
            )}

            {/* Tab: Add Follow-up */}
            {tab === 'followup' && (
              <form onSubmit={handleAddFollowUp} className="space-y-3 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium mb-1">Follow-up Status</label>
                    <select
                      value={fuStatus}
                      onChange={(e) => setFuStatus(e.target.value as FollowUpStatus)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    >
                      {ALL_FOLLOW_UP_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Contact Method</label>
                    <select
                      value={fuMethod}
                      onChange={(e) => setFuMethod(e.target.value as ContactMethod)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    >
                      {['Phone Call', 'WhatsApp', 'SMS', 'In-Person', 'Email', 'Other'].map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Next Follow-up Date</label>
                    <input
                      type="date"
                      value={nextFollowUpDate}
                      onChange={(e) => setNextFollowUpDate(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                    />
                  </div>
                </div>
                <div>
                  <label className="block font-medium mb-1">Customer Response</label>
                  <input
                    type="text"
                    value={fuResponse}
                    onChange={(e) => setFuResponse(e.target.value)}
                    placeholder="Summary of customer response..."
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Follow-up Notes *</label>
                  <textarea
                    required
                    rows={2}
                    value={fuNotes}
                    onChange={(e) => setFuNotes(e.target.value)}
                    placeholder="Every entry is appended permanently to history..."
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>
                <div className="flex justify-end">
                  <Button type="submit" variant="primary" size="sm" disabled={submitting} icon={<CheckCircle2 className="h-3.5 w-3.5" />}>
                    {submitting ? 'Saving...' : 'Append Follow-up Entry'}
                  </Button>
                </div>
              </form>
            )}

            {/* Tab: Audit & History */}
            {tab === 'history' && (
              <div className="space-y-4 text-xs">
                <div>
                  <h4 className="font-semibold mb-1.5">Payment Corrections ({dossier.corrections.length})</h4>
                  {dossier.corrections.length === 0 ? (
                    <div className="text-neutral-500">No corrections recorded yet.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {dossier.corrections.map((c) => (
                        <div key={c.correctionId} className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-2.5">
                          <div className="font-mono font-semibold">
                            {c.previousStatus} ({formatCurrency(c.previousPaidAmount)}) → {c.newStatus} ({formatCurrency(c.correctedPaidAmount)})
                          </div>
                          <div className="text-neutral-600 dark:text-neutral-400 mt-0.5">
                            {c.reason} · by {c.adminName} · {c.createdAt.slice(0, 19).replace('T', ' ')}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="font-semibold mb-1.5">Promise Date History ({dossier.promises.length})</h4>
                  {dossier.promises.length === 0 ? (
                    <div className="text-neutral-500">No promises recorded yet.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {dossier.promises.map((p) => (
                        <div key={p.promiseId} className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-2.5">
                          <div className="font-mono font-semibold">
                            {p.previousPromisedDate ? `${p.previousPromisedDate} → ` : ''}{p.promisedPaymentDate} ({p.status})
                          </div>
                          <div className="text-neutral-600 dark:text-neutral-400 mt-0.5">
                            Next follow-up: {p.nextFollowUpDate || '—'} · {p.extensionReason || p.notes || '—'}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="font-semibold mb-1.5">Follow-up Contact History</h4>
                  {dossier.followUps.length === 0 ? (
                    <div className="text-neutral-500">No follow-up history yet.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {dossier.followUps.flatMap((f) => f.history).map((h) => (
                        <div key={h.entryId} className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-2.5">
                          <div className="font-semibold">
                            {h.newStatus} · {h.contactMethod} · <span className="font-normal text-neutral-500">{h.actorName}</span>
                          </div>
                          <div className="text-neutral-600 dark:text-neutral-400 mt-0.5">{h.notes}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
