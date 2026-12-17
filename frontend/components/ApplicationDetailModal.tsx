import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  FileBarChart2,
  Printer,
  User,
} from 'lucide-react';
import { Modal } from './Modal';
import { Button } from './Button';
import { StatusText } from './StatusText';
import { PvcOrder } from '../../shared/cscTypes';
import {
  ApplicationRecord,
  ErpApplicationItem,
  ErpCustomerItem,
  SingleStepCompletionOptions,
} from '../modules/types';
import { formatCurrency } from '../services/apiClient';
import { erpApi } from '../services/erpApi';
import { formatDateIST, formatDateTimeIST, formatIndianMobile } from '../services/formatters';

interface ApplicationDetailModalProps {
  application: ApplicationRecord | null;
  onClose: () => void;
  onUpdateStatus: (id: number, status: ApplicationRecord['status']) => Promise<boolean | void> | void;
  onCompleteApplication?: (
    application: ApplicationRecord,
    options?: SingleStepCompletionOptions
  ) => Promise<boolean | void> | void;
  onOpenApplicationBill?: (appNo: string) => void;
  onOpenApplicationScope?: (scope: string, appNo?: string) => void;
  onOpenCustomerProfile?: (customerId: string) => void;
  onOpenReport?: () => void;
}

function prettifyKey(rawKey: string): string {
  return rawKey
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim();
}

function formatMetadataValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.map((item) => formatMetadataValue(item)).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export const ApplicationDetailModal: React.FC<ApplicationDetailModalProps> = ({
  application,
  onClose,
  onUpdateStatus,
  onCompleteApplication,
  onOpenApplicationBill,
  onOpenApplicationScope,
  onOpenCustomerProfile,
  onOpenReport,
}) => {
  const [updatingAction, setUpdatingAction] = useState<'Completed' | 'Processing' | null>(null);
  const submitLockRef = useRef(false);

  const [detailLoading, setDetailLoading] = useState(false);
  const [liveErpApp, setLiveErpApp] = useState<ErpApplicationItem | null>(null);
  const [liveCustomer, setLiveCustomer] = useState<ErpCustomerItem | null>(null);
  const [linkedPvcOrders, setLinkedPvcOrders] = useState<PvcOrder[]>([]);

  // Single-step completion optional controls
  const [confirmPayment, setConfirmPayment] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'Cash' | 'UPI' | 'Card' | 'Bank Transfer'>('Cash');
  const [upiReference, setUpiReference] = useState('');
  const [completionNote, setCompletionNote] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const appNo = application?.applicationNo ?? '';

  useEffect(() => {
    if (!application) return;
    setLiveErpApp(application.erpApplication ?? null);
    setLiveCustomer(null);
    setLinkedPvcOrders([]);
    setConfirmPayment(false);
    setPaymentMethod('Cash');
    setUpiReference('');
    setCompletionNote('');
    setValidationError(null);
    submitLockRef.current = false;
    setUpdatingAction(null);

    let cancelled = false;
    if (!appNo) return;

    setDetailLoading(true);
    erpApi
      .getApplicationDetail(appNo)
      .then((res) => {
        if (cancelled) return;
        if (res.data?.application) {
          setLiveErpApp(res.data.application);
        }
        if (res.data?.customer) {
          setLiveCustomer(res.data.customer);
        }
        if (Array.isArray(res.data?.linkedPvcOrders)) {
          setLinkedPvcOrders(res.data.linkedPvcOrders);
        }
      })
      .catch(() => {
        // Gracefully rely on passed ApplicationRecord snapshot when detail endpoint is unavailable
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [appNo, application]);

  const erpApp = liveErpApp ?? application?.erpApplication ?? null;

  const feeAmount = erpApp?.financialSummary?.serviceCharge ?? application?.feeAmount ?? 0;
  const paidAmount = erpApp?.financialSummary?.totalPaid ?? application?.paidAmount ?? 0;
  const balanceDue = Math.max(
    0,
    erpApp?.financialSummary?.balanceDue !== undefined
      ? Number(erpApp.financialSummary.balanceDue)
      : feeAmount - paidAmount
  );

  useEffect(() => {
    if (confirmPayment && !paymentAmount) {
      setPaymentAmount(balanceDue > 0 ? String(balanceDue) : '');
    }
  }, [confirmPayment, balanceDue, paymentAmount]);

  const liveWorkflowStatus = erpApp?.status ?? application?.liveStatus ?? application?.status ?? 'Pending';
  const isCompleted =
    application?.status === 'Completed' ||
    liveWorkflowStatus === 'Completed' ||
    liveWorkflowStatus === 'Approved';
  const isClosedRejectedOrCancelled =
    liveWorkflowStatus === 'Rejected' || liveWorkflowStatus === 'Cancelled';

  const serviceItems = erpApp?.serviceSnapshot?.serviceItems ?? [];
  const formMetadataRows = useMemo(() => {
    const formData = erpApp?.formData;
    if (!formData || typeof formData !== 'object') return [];
    const fieldDefs = erpApp?.serviceSnapshot?.formFieldsSnapshot ?? [];
    const labelByKey = new Map<string, string>();
    for (const def of fieldDefs) {
      if (def.fieldKey && def.label) {
        labelByKey.set(def.fieldKey, def.label);
      }
    }
    return Object.entries(formData)
      .map(([key, val]) => ({
        key,
        label: labelByKey.get(key) ?? prettifyKey(key),
        value: formatMetadataValue(val),
      }))
      .filter((row) => row.value.length > 0);
  }, [erpApp]);

  if (!application) return null;

  const customerCode = erpApp?.customerId || application.customerCode || '';
  const customerName = erpApp?.customerSnapshot?.fullName || application.customerName;
  const customerPhone = erpApp?.customerSnapshot?.mobile || application.customerPhone;
  const assignedStaff = erpApp?.assignedStaffId || application.assignedTo || 'Unassigned';
  const counterCode = erpApp?.assignedCounterCode || application.counterCode;
  const completedAt = erpApp?.actualCompletionDate || application.completedAt || null;
  const updatedAt = erpApp?.updatedAt || application.updatedAt || null;
  const submittedAt = erpApp?.submissionDate || erpApp?.createdAt || application.submittedAt;
  const dueDate = erpApp?.expectedCompletionDate || application.dueDate;
  const discountAmount = erpApp?.financialSummary?.discountAmount ?? erpApp?.discountAmount ?? 0;

  const handleSingleStepComplete = async () => {
    if (submitLockRef.current || updatingAction) return;
    setValidationError(null);

    let paymentPayload: SingleStepCompletionOptions['payment'] | undefined;
    if (confirmPayment && balanceDue > 0) {
      const parsedAmt = Math.round(Number(paymentAmount) * 100) / 100;
      if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
        setValidationError('Enter a valid payment amount greater than ₹0, or uncheck payment confirmation.');
        return;
      }
      if (parsedAmt > balanceDue) {
        setValidationError(`Payment amount cannot exceed remaining balance due (${formatCurrency(balanceDue)}).`);
        return;
      }
      if (paymentMethod === 'UPI' && upiReference.trim().length < 4) {
        setValidationError('Enter a valid UPI Transaction Reference (minimum 4 characters).');
        return;
      }
      paymentPayload = {
        amount: parsedAmt,
        paymentMethod,
        ...(paymentMethod === 'UPI' ? { upiReference: upiReference.trim() } : {}),
      };
    }

    submitLockRef.current = true;
    setUpdatingAction('Completed');
    try {
      const trimmedNote = completionNote.trim();
      let result: boolean | void;
      if (onCompleteApplication) {
        result = await onCompleteApplication(application, {
          ...(trimmedNote ? { completionNote: trimmedNote } : {}),
          ...(paymentPayload ? { payment: paymentPayload } : {}),
        });
      } else {
        result = await onUpdateStatus(application.id, 'Completed');
      }
      if (result !== false) {
        onClose();
      }
    } finally {
      submitLockRef.current = false;
      setUpdatingAction(null);
    }
  };

  return (
    <Modal
      isOpen={Boolean(application)}
      onClose={onClose}
      title={application.applicationNo}
      subtitle={`${erpApp?.serviceSnapshot?.name || application.serviceName} · Submitted ${
        submittedAt ? formatDateIST(submittedAt) : '—'
      }`}
      maxWidthClass="max-w-2xl"
      footer={
        <div className="flex flex-wrap items-center justify-between w-full gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {onOpenApplicationBill && (
              <Button
                variant="primary"
                size="sm"
                icon={<Printer className="h-3.5 w-3.5" />}
                onClick={() => {
                  const targetNo = application.applicationNo;
                  onClose();
                  onOpenApplicationBill(targetNo);
                }}
              >
                View / Print Bill
              </Button>
            )}
            {onOpenApplicationScope && (
              <Button
                variant="outline"
                size="sm"
                icon={<ExternalLink className="h-3.5 w-3.5" />}
                onClick={() => {
                  const targetNo = application.applicationNo;
                  onClose();
                  onOpenApplicationScope('all', targetNo);
                }}
              >
                Full Workspace
              </Button>
            )}
            {onOpenReport && (
              <Button
                variant="outline"
                size="sm"
                icon={<FileBarChart2 className="h-3.5 w-3.5" />}
                onClick={() => {
                  onClose();
                  onOpenReport();
                }}
              >
                Report
              </Button>
            )}
            {application.status === 'Pending' && !isCompleted && (
              <Button
                variant="outline"
                size="sm"
                loading={updatingAction === 'Processing'}
                disabled={Boolean(updatingAction)}
                onClick={async () => {
                  if (submitLockRef.current) return;
                  submitLockRef.current = true;
                  setUpdatingAction('Processing');
                  try {
                    const result = await onUpdateStatus(application.id, 'Processing');
                    if (result !== false) onClose();
                  } finally {
                    submitLockRef.current = false;
                    setUpdatingAction(null);
                  }
                }}
              >
                Move to Processing
              </Button>
            )}
          </div>
          <Button variant="outline" size="sm" disabled={Boolean(updatingAction)} onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Status & Live Service Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-neutral-100 dark:border-neutral-800">
          <div className="flex flex-wrap items-center gap-2">
            <StatusText status={application.status} />
            {liveWorkflowStatus && liveWorkflowStatus !== application.status && (
              <span className="text-[11px] font-mono text-neutral-500 dark:text-neutral-400">
                ({liveWorkflowStatus})
              </span>
            )}
            {erpApp?.slaStatus?.label && (
              <span className="text-[11px] font-medium px-2 py-0.5 rounded border border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300">
                SLA: {erpApp.slaStatus.label}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono text-neutral-500 dark:text-neutral-400">
            {detailLoading && <span>Syncing details...</span>}
            {(erpApp?.serviceSnapshot?.serviceCode || application.serviceCode) && (
              <span>Code: {erpApp?.serviceSnapshot?.serviceCode || application.serviceCode}</span>
            )}
          </div>
        </div>

        {/* Core All-Service Details Grid */}
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
            <dt className="text-xs text-neutral-500 dark:text-neutral-400">Customer &amp; ID</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 flex-wrap">
              <span className="font-medium text-neutral-950 dark:text-neutral-100">{customerName}</span>
              {customerCode && (
                onOpenCustomerProfile ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenCustomerProfile(customerCode);
                    }}
                    className="inline-flex items-center gap-1 font-mono text-xs text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    <User className="h-3 w-3" />
                    {customerCode}
                  </button>
                ) : (
                  <span className="font-mono text-xs text-neutral-500">({customerCode})</span>
                )
              )}
            </dd>
            {(liveCustomer?.fatherOrHusbandName || erpApp?.customerSnapshot?.fatherOrHusbandName) && (
              <div className="text-[11px] text-neutral-500 dark:text-neutral-400 mt-0.5">
                C/O {liveCustomer?.fatherOrHusbandName || erpApp?.customerSnapshot?.fatherOrHusbandName}
                {(liveCustomer?.village || erpApp?.customerSnapshot?.village)
                  ? ` · ${liveCustomer?.village || erpApp?.customerSnapshot?.village}`
                  : ''}
              </div>
            )}
          </div>

          <div>
            <dt className="text-xs text-neutral-500 dark:text-neutral-400">Contact Phone</dt>
            <dd className="font-mono text-xs text-neutral-800 dark:text-neutral-200 mt-1">
              {customerPhone ? formatIndianMobile(customerPhone) : '—'}
            </dd>
          </div>

          <div>
            <dt className="text-xs text-neutral-500 dark:text-neutral-400">Service &amp; Category</dt>
            <dd className="text-neutral-900 dark:text-neutral-200 mt-0.5">
              {erpApp?.serviceSnapshot?.name || application.serviceName}
              <span className="block text-xs text-neutral-500 dark:text-neutral-400">
                {erpApp?.serviceSnapshot?.categoryName || application.category}
              </span>
            </dd>
          </div>

          <div>
            <dt className="text-xs text-neutral-500 dark:text-neutral-400">Assigned Operator &amp; Counter</dt>
            <dd className="text-neutral-900 dark:text-neutral-200 mt-0.5">
              {assignedStaff}
              {counterCode && (
                <span className="ml-1.5 font-mono text-xs text-neutral-500 dark:text-neutral-400">
                  ({counterCode})
                </span>
              )}
            </dd>
          </div>

          <div>
            <dt className="text-xs text-neutral-500 dark:text-neutral-400">Submitted / Due Date</dt>
            <dd className="font-mono text-xs text-neutral-800 dark:text-neutral-200 mt-1 tabular-nums">
              {submittedAt ? formatDateIST(submittedAt) : '—'} → {dueDate ? formatDateIST(dueDate) : '—'}
            </dd>
          </div>

          <div>
            <dt className="text-xs text-neutral-500 dark:text-neutral-400">Completed / Last Updated</dt>
            <dd className="font-mono text-xs text-neutral-800 dark:text-neutral-200 mt-1 tabular-nums">
              {completedAt ? formatDateTimeIST(completedAt) : 'Pending completion'}
              {updatedAt && (
                <span className="block text-[11px] text-neutral-500 dark:text-neutral-400">
                  Updated {formatDateTimeIST(updatedAt)}
                </span>
              )}
            </dd>
          </div>
        </dl>

        {/* Multi-Service Line Items (when present) */}
        {serviceItems.length > 0 && (
          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 overflow-hidden">
            <div className="px-3 py-2 bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-xs font-semibold text-neutral-900 dark:text-white">
              Service Items &amp; Quantities ({serviceItems.length})
            </div>
            <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {serviceItems.map((item, idx) => (
                <div
                  key={`${item.serviceId}-${idx}`}
                  className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-neutral-950 dark:text-white truncate">{item.name}</div>
                    <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                      {item.categoryName} · Code {item.serviceCode}
                      {item.pvcMode ? ` · PVC ${item.pvcMode}` : ''}
                      {item.slabRange ? ` (${item.slabRange})` : ''}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="font-semibold text-neutral-950 dark:text-white">
                      {item.quantity} × {formatCurrency(item.unitCharge)} = {formatCurrency(item.lineTotal)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Financial & Payment Breakdown */}
        <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-neutral-950/60 p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-neutral-600 dark:text-neutral-400">
              Total Fee {discountAmount > 0 ? `(incl. ₹${discountAmount} discount)` : ''}
            </span>
            <span className="font-mono font-medium text-neutral-950 dark:text-neutral-100 tabular-nums">
              {formatCurrency(feeAmount)} · Paid {formatCurrency(paidAmount)}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm pt-1.5 border-t border-neutral-200/80 dark:border-neutral-800">
            <span className="font-medium text-neutral-700 dark:text-neutral-300">
              Balance Due {erpApp?.financialSummary?.paymentStatusDisplay ? `(${erpApp.financialSummary.paymentStatusDisplay})` : ''}
            </span>
            <span
              className={`font-mono font-semibold tabular-nums ${
                balanceDue > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {formatCurrency(balanceDue)}
            </span>
          </div>

          {erpApp?.payments && erpApp.payments.length > 0 && (
            <div className="pt-2 border-t border-neutral-200/80 dark:border-neutral-800 space-y-1">
              <div className="text-[11px] font-semibold text-neutral-600 dark:text-neutral-400">
                Recorded Receipts ({erpApp.payments.length})
              </div>
              {erpApp.payments.slice(0, 3).map((p) => (
                <div key={p.transactionId} className="flex items-center justify-between text-[11px] font-mono">
                  <span className="text-neutral-700 dark:text-neutral-300">
                    {p.receiptNo} · {p.paymentMethod} ({p.verificationStatus})
                  </span>
                  <span className="font-semibold text-neutral-950 dark:text-white tabular-nums">
                    {formatCurrency(p.amount)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Service-Specific Metadata (Form Data, References, Linked PVC Orders) */}
        {(formMetadataRows.length > 0 ||
          (erpApp?.references && erpApp.references.length > 0) ||
          linkedPvcOrders.length > 0) && (
          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 p-3.5 space-y-3">
            <div className="text-xs font-semibold text-neutral-950 dark:text-white">
              Service-Specific Metadata
            </div>

            {formMetadataRows.length > 0 && (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
                {formMetadataRows.map((row) => (
                  <div key={row.key}>
                    <dt className="text-[11px] text-neutral-500 dark:text-neutral-400">{row.label}</dt>
                    <dd className="font-medium text-neutral-900 dark:text-neutral-200 break-words">
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}

            {erpApp?.references && erpApp.references.length > 0 && (
              <div className="pt-2 border-t border-neutral-100 dark:border-neutral-800">
                <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400 mb-1.5">
                  Official References &amp; Acknowledgements
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {erpApp.references.map((refItem) => (
                    <div
                      key={refItem.id || refItem.fieldKey}
                      className="text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded px-2.5 py-1.5"
                    >
                      <div className="text-[10px] text-neutral-500 dark:text-neutral-400">{refItem.label}</div>
                      <div className="font-mono font-semibold text-neutral-950 dark:text-white">
                        {refItem.value}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {linkedPvcOrders.length > 0 && (
              <div className="pt-2 border-t border-neutral-100 dark:border-neutral-800">
                <div className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400 mb-1.5">
                  Linked PVC Print Orders ({linkedPvcOrders.length})
                </div>
                <div className="space-y-1.5">
                  {linkedPvcOrders.map((pvc, idx) => (
                    <div
                      key={pvc.orderId || pvc.id || idx}
                      className="flex items-center justify-between text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded px-2.5 py-1.5"
                    >
                      <span className="font-medium text-neutral-900 dark:text-neutral-100">
                        {pvc.orderId || `PVC-${idx + 1}`} ·{' '}
                        {pvc.items?.[0]?.cardTypeName || `PVC (${pvc.orderMode})`} (×{pvc.totalCards})
                      </span>
                      <span className="font-mono text-[11px] text-blue-800 dark:text-blue-400">
                        {pvc.deliveryStatus} · {pvc.paymentStatus}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Notes & History */}
        {(application.notes || (erpApp?.notes && erpApp.notes.length > 0)) && (
          <div className="pt-2 border-t border-neutral-100 dark:border-neutral-800 space-y-1.5">
            <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">Operational Notes</p>
            {erpApp?.notes && erpApp.notes.length > 0 ? (
              <div className="space-y-1">
                {erpApp.notes.slice(0, 3).map((note) => (
                  <div key={note.id} className="text-xs text-neutral-700 dark:text-neutral-300">
                    <span className="font-mono text-[10px] text-neutral-500 mr-1.5">
                      [{note.noteType}]
                    </span>
                    {note.content}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-neutral-700 dark:text-neutral-300">{application.notes}</p>
            )}
          </div>
        )}

        {/* Single-Step Atomic Completion Panel */}
        {!isCompleted && !isClosedRejectedOrCancelled && (
          <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-neutral-950 dark:text-white">
                  Single-Step Atomic Completion
                </h4>
                <p className="text-[11px] text-neutral-600 dark:text-neutral-400">
                  Marks Completed, timestamps completion, clears pending action flags, and syncs KPIs in one step.
                </p>
              </div>
            </div>

            {balanceDue > 0 && (
              <div className="space-y-2.5 pt-1">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-neutral-800 dark:text-neutral-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmPayment}
                    onChange={(e) => {
                      setConfirmPayment(e.target.checked);
                      setValidationError(null);
                      if (e.target.checked) {
                        setPaymentAmount(String(balanceDue));
                      }
                    }}
                    className="h-3.5 w-3.5 rounded border-neutral-300 dark:border-neutral-700"
                  />
                  <span>
                    Confirm payment receipt in this same step (Balance Due: {formatCurrency(balanceDue)})
                  </span>
                </label>

                {!confirmPayment && (
                  <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                    Leave unchecked to complete service now while keeping {formatCurrency(balanceDue)} tracked in Pending Payments / Due.
                  </p>
                )}

                {confirmPayment && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 bg-white dark:bg-neutral-900 p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                    <div>
                      <label className="block text-[11px] text-neutral-500 dark:text-neutral-400 mb-1">
                        Amount (₹)
                      </label>
                      <input
                        type="number"
                        min="1"
                        max={balanceDue}
                        step="0.01"
                        value={paymentAmount}
                        onChange={(e) => setPaymentAmount(e.target.value)}
                        className="w-full h-8 px-2 text-xs font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded text-neutral-950 dark:text-white focus:outline-none focus:border-blue-800"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-neutral-500 dark:text-neutral-400 mb-1">
                        Method
                      </label>
                      <select
                        value={paymentMethod}
                        onChange={(e) =>
                          setPaymentMethod(e.target.value as 'Cash' | 'UPI' | 'Card' | 'Bank Transfer')
                        }
                        className="w-full h-8 px-2 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded text-neutral-950 dark:text-white focus:outline-none focus:border-blue-800"
                      >
                        <option value="Cash">Cash</option>
                        <option value="UPI">UPI</option>
                        <option value="Card">Card</option>
                        <option value="Bank Transfer">Bank Transfer</option>
                      </select>
                    </div>
                    {paymentMethod === 'UPI' && (
                      <div>
                        <label className="block text-[11px] text-neutral-500 dark:text-neutral-400 mb-1">
                          UPI Ref ID
                        </label>
                        <input
                          type="text"
                          value={upiReference}
                          onChange={(e) => setUpiReference(e.target.value)}
                          placeholder="Min 4 chars"
                          className="w-full h-8 px-2 text-xs font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded text-neutral-950 dark:text-white focus:outline-none focus:border-blue-800"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center gap-2">
              <input
                type="text"
                value={completionNote}
                onChange={(e) => setCompletionNote(e.target.value)}
                placeholder="Optional completion / handover note..."
                className="flex-1 h-9 px-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md text-neutral-950 dark:text-white focus:outline-none focus:border-blue-800"
              />
              <Button
                variant="secondary"
                size="sm"
                icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                loading={updatingAction === 'Completed'}
                disabled={Boolean(updatingAction)}
                onClick={() => void handleSingleStepComplete()}
              >
                {confirmPayment && balanceDue > 0 ? 'Complete & Confirm Payment' : 'Mark as Completed'}
              </Button>
            </div>

            {validationError && (
              <p className="text-xs text-red-600 dark:text-red-400">{validationError}</p>
            )}
          </div>
        )}

        {isClosedRejectedOrCancelled && (
          <div className="rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 p-3 text-xs text-neutral-600 dark:text-neutral-300">
            This application is currently <strong>{liveWorkflowStatus}</strong>. Open Full Workspace if Manager/Admin reopening is required.
          </div>
        )}
      </div>
    </Modal>
  );
};
