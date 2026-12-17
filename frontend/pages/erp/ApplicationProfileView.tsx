import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  CreditCard,
  Download,
  Edit3,
  FileCheck2,
  Printer,
  Send,
  Trash2,
  Truck,
  Upload,
  UserCheck,
  XCircle,
} from 'lucide-react';
import {
  ApplicationServiceLineItem,
  DynamicFormFieldDef,
  ErpApplicationItem,
  ErpApplicationStatus,
  ErpPaymentItem,
  ErpRefundItem,
  ErpServiceItem,
  ReferenceFieldDefItem,
  UserProfile,
} from '../../modules/types';
import type { PvcOrder } from '../../../shared/cscTypes';
import {
  collectDisplayableFormEntries,
  resolveFieldColSpan,
} from '../../../shared/farmerFormHelpers';
import {
  computeApplicationPaymentState,
  formatPaymentStatusLabel,
} from '../../../shared/paymentLedger';
import { erpApi, readFileAsBase64 } from '../../services/erpApi';
import { SecurityApiError } from '../../services/securityApi';
import { cscApi, CscReceiptPayload } from '../../services/cscApi';
import { CscReceiptPrintModal } from '../csc/CscReceiptPrintModal';
import {
  deleteApplicationFromFirestore,
  getApplicationFromFirestore,
  saveApplicationToFirestore,
  saveNotificationToFirestore,
  savePaymentToFirestore,
  saveRefundToFirestore,
} from '../../services/erpFirestore';
import { saveDeliveryRecordToFirestore } from '../../services/erpLedgerFirestore';
import { saveRuntimeSnapshotNow } from '../../services/runtimeSync';
import {
  downloadCloudAttachment,
  uploadAttachmentToFirebaseStorage,
} from '../../services/storageService';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { useCompanyBranding } from '../../services/companyBranding';
import {
  calculateDiscountedBilling,
  DiscountType,
  fromPaise,
  toPaise,
  validateAndCalculateBillingPaise,
} from '../../../shared/billingDiscount';
import {
  addKolkataDays,
  getKolkataDateStr,
  isValidIsoDateStr,
} from '../../../shared/paymentRecovery';
import { PrintDocumentFooter, PrintDocumentHeader, ShopLogoContainer } from '../../components/PrintLayout';
import { PaymentQrBox } from '../../components/PaymentQrBox';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { StatusText } from '../../components/StatusText';
import { AmPmTimePicker } from '../../components/annapurna/AmPmTimePicker';
import { formatCurrency } from '../../services/apiClient';
import { formatAmountInWordsINR, formatDateIST, formatIndianMobile, formatTimeIST } from '../../services/formatters';

interface ApplicationProfileViewProps {
  applicationNo: string;
  currentUser: UserProfile;
  initialTab?: 'overview' | 'docs' | 'refs' | 'notes' | 'finance' | 'delivery' | 'print';
  onOpenCustomerProfile?: (customerId: string) => void;
  onClose: () => void;
  onUpdated: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const ALLOWED_TRANSITIONS: Record<ErpApplicationStatus, ErpApplicationStatus[]> = {
  Draft: ['Submitted', 'Completed', 'Cancelled'],
  Submitted: ['Under Review', 'Processing', 'Pending Customer', 'Completed', 'On Hold', 'Cancelled', 'Rejected'],
  'Under Review': ['Processing', 'Pending Customer', 'Pending Office', 'Approved', 'Completed', 'Rejected', 'On Hold', 'Cancelled'],
  Processing: ['Pending Customer', 'Pending Office', 'Approved', 'Completed', 'Rejected', 'On Hold', 'Cancelled'],
  'Pending Customer': ['Under Review', 'Processing', 'Completed', 'On Hold', 'Cancelled', 'Rejected'],
  'Pending Office': ['Under Review', 'Processing', 'Approved', 'Completed', 'Rejected', 'On Hold', 'Cancelled'],
  Approved: ['Processing', 'Completed', 'Cancelled', 'On Hold'],
  Rejected: ['Reopened'],
  Completed: ['Reopened'],
  Cancelled: ['Reopened'],
  'On Hold': ['Under Review', 'Processing', 'Pending Customer', 'Pending Office', 'Completed', 'Cancelled', 'Rejected'],
  Reopened: ['Under Review', 'Processing', 'Pending Customer', 'Pending Office', 'Approved', 'Completed', 'Cancelled'],
};

const REASONS_REQUIRED_STATUSES = new Set<string>(['On Hold', 'Rejected', 'Cancelled', 'Reopened']);

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export const ApplicationProfileView: React.FC<ApplicationProfileViewProps> = ({
  applicationNo,
  currentUser,
  initialTab,
  onOpenCustomerProfile,
  onClose,
  onUpdated,
  onShowToast,
}) => {
  const [app, setApp] = useState<ErpApplicationItem | null>(null);
  const [linkedPvcOrders, setLinkedPvcOrders] = useState<PvcOrder[]>([]);
  const [pvcInvoicePreview, setPvcInvoicePreview] = useState<CscReceiptPayload | null>(null);
  const [refFields, setRefFields] = useState<ReferenceFieldDefItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'overview' | 'docs' | 'refs' | 'notes' | 'finance' | 'delivery' | 'print'>(
    initialTab ?? 'overview'
  );

  // Action states
  const [nextStatus, setNextStatus] = useState<string>('');
  const [statusReason, setStatusReason] = useState('');
  const [assignStaffId, setAssignStaffId] = useState('');
  const [assignCounterCode, setAssignCounterCode] = useState('COUNTER-2');
  const [reassignReason, setReassignReason] = useState('');

  // Reference entry
  const [refKey, setRefKey] = useState('');
  const [refVal, setRefVal] = useState('');
  const [refReason, setRefReason] = useState('');

  // Notes & Followups
  const [noteType, setNoteType] = useState<'INTERNAL' | 'CUSTOMER_REMARK'>('CUSTOMER_REMARK');
  const [noteContent, setNoteContent] = useState('');
  const [fuDate, setFuDate] = useState('');
  const [fuTime, setFuTime] = useState('11:00');
  const [fuReason, setFuReason] = useState('');

  // Payment, Discount & Refund
  const [payAmountInput, setPayAmountInput] = useState('0');
  const [payMethod, setPayMethod] = useState<'Cash' | 'UPI' | 'Card'>('Cash');
  const [payUpiRef, setPayUpiRef] = useState('');
  const [discountTypeDraft, setDiscountTypeDraft] = useState<DiscountType>('FLAT');
  const [discountValueInput, setDiscountValueInput] = useState<string>('0');
  const [discountReasonDraft, setDiscountReasonDraft] = useState<string>('');
  const [savingDiscount, setSavingDiscount] = useState(false);
  const [draftSubmitPromisedDate, setDraftSubmitPromisedDate] = useState<string>('');
  const [draftSubmitSyncFollowUp, setDraftSubmitSyncFollowUp] = useState<boolean>(true);
  const [draftSubmitNextFollowUpDate, setDraftSubmitNextFollowUpDate] = useState<string>('');
  const transitionKeyRef = useRef<string | null>(null);
  const paymentKeyRef = useRef<string | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [refundAmount, setRefundAmount] = useState(0);
  const [refundTxnId, setRefundTxnId] = useState('');

  // Delivery & Cancellation
  const [deliverableType, setDeliverableType] = useState('Original Document / Printout');
  const [deliveryMethod, setDeliveryMethod] = useState('Physical Handover');
  const [receivedBy, setReceivedBy] = useState('');
  const [handoverConfirmed, setHandoverConfirmed] = useState(true);
  const [cancelReason, setCancelReason] = useState('');

  // Notification test
  const [notifChannel, setNotifChannel] = useState<'DASHBOARD' | 'SMS' | 'WHATSAPP' | 'EMAIL_SMTP'>('SMS');
  const [confirmPermanentDelete, setConfirmPermanentDelete] = useState(false);
  const [deletingApp, setDeletingApp] = useState(false);
  const [archivingApp, setArchivingApp] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [editingForm, setEditingForm] = useState(false);
  const [editFormValues, setEditFormValues] = useState<Record<string, unknown>>({});
  const [editFormErrors, setEditFormErrors] = useState<Record<string, string>>({});
  const [savingFormEdit, setSavingFormEdit] = useState(false);

  const [catalogServices, setCatalogServices] = useState<ErpServiceItem[]>([]);
  const [printCopyLayout, setPrintCopyLayout] = useState<'dual' | 'single'>('dual');
  const { companyProfile, printSettings, paymentQrSettings, maxDiscountPercent } = useCompanyBranding();

  const onShowToastRef = useRef(onShowToast);
  onShowToastRef.current = onShowToast;
  const loadedAppNoRef = useRef<string | null>(null);
  const editingFormRef = useRef(editingForm);
  editingFormRef.current = editingForm;
  const appliedInitialTabKeyRef = useRef<string | null>(null);

  const loadDetail = useCallback(async (): Promise<ErpApplicationItem | null> => {
    const isSameAppRefresh = loadedAppNoRef.current === applicationNo;
    if (!isSameAppRefresh) {
      setLoading(true);
    }
    try {
      let loadedApp: ErpApplicationItem | null = null;
      let loadedRefs: ReferenceFieldDefItem[] = [];
      let loadedServices: ErpServiceItem[] = [];
      let loadedLinkedPvcOrders: PvcOrder[] = [];
      try {
        const [detRes, refRes, svcRes] = await Promise.all([
          erpApi.getApplicationDetail(applicationNo),
          erpApi.listReferenceFields(),
          erpApi.listServices().catch(() => ({ data: [] as ErpServiceItem[] })),
        ]);
        loadedApp = detRes.data.application;
        loadedLinkedPvcOrders = detRes.data.linkedPvcOrders || [];
        loadedRefs = refRes.data;
        loadedServices = svcRes.data || [];
      } catch (apiErr) {
        const cloudApp = await getApplicationFromFirestore(applicationNo);
        if (!cloudApp) {
          throw apiErr;
        }
        loadedApp = cloudApp;
        const [refRes, svcRes] = await Promise.all([
          erpApi.listReferenceFields().catch(() => ({ data: [] as ReferenceFieldDefItem[] })),
          erpApi.listServices().catch(() => ({ data: [] as ErpServiceItem[] })),
        ]);
        loadedRefs = refRes.data;
        loadedServices = svcRes.data || [];
      }
      setApp(loadedApp);
      loadedAppNoRef.current = applicationNo;
      if (!isSameAppRefresh || !editingFormRef.current) {
        setEditingForm(false);
        setEditFormErrors({});
      }
      setLinkedPvcOrders(loadedLinkedPvcOrders);
      setRefFields(loadedRefs);
      if (loadedServices.length > 0) setCatalogServices(loadedServices);
      const nextOpts = ALLOWED_TRANSITIONS[loadedApp.status] ?? [];
      setNextStatus(nextOpts[0] ?? '');
      setPayAmountInput(String(loadedApp.financialSummary?.balanceDue || 0));
      paymentKeyRef.current = null;
      transitionKeyRef.current = null;
      setDiscountTypeDraft(
        loadedApp.discountType ||
          loadedApp.financialSummary?.discountType ||
          'FLAT'
      );
      setDiscountValueInput(
        String(
          Number(
            loadedApp.discountValue ??
              loadedApp.financialSummary?.discountValue ??
              loadedApp.discountAmount ??
              loadedApp.financialSummary?.discountAmount ??
              0
          )
        )
      );
      setDiscountReasonDraft(
        loadedApp.discountReason ||
          loadedApp.financialSummary?.discountReason ||
          ''
      );
      setDraftSubmitPromisedDate(
        loadedApp.promisedPaymentDate || loadedApp.draftBillingPlan?.promisedPaymentDate || ''
      );
      setDraftSubmitSyncFollowUp(
        loadedApp.draftBillingPlan?.syncNextFollowUp ?? true
      );
      setDraftSubmitNextFollowUpDate(
        loadedApp.nextFollowUpDate || loadedApp.draftBillingPlan?.nextFollowUpDate || ''
      );
      setReceivedBy(loadedApp.customerSnapshot?.fullName || '');
      const reversiblePayments = (loadedApp.payments || []).filter(
        (p) => p.verificationStatus === 'Confirmed' && !p.isVoided
      );
      if (reversiblePayments.length > 0) {
        setRefundTxnId(reversiblePayments[0].transactionId);
        setRefundAmount(reversiblePayments[0].amount);
      } else {
        setRefundTxnId('');
        setRefundAmount(0);
      }
      if (loadedRefs.length > 0) {
        setRefKey((prev) => prev || loadedRefs[0].fieldKey);
      }
      return loadedApp;
    } catch (err) {
      onShowToastRef.current('error', 'Failed to inspect Application', extractFriendlyErrorMessage(err));
      return null;
    } finally {
      if (!isSameAppRefresh) {
        setLoading(false);
      }
    }
  }, [applicationNo]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    const key = `${applicationNo}:${initialTab || ''}`;
    if (initialTab && appliedInitialTabKeyRef.current !== key) {
      appliedInitialTabKeyRef.current = key;
      setTab(initialTab);
    }
  }, [initialTab, applicationNo]);

  const syncMutatedApp = useCallback(
    async (fallbackUpdater?: (prev: ErpApplicationItem) => ErpApplicationItem): Promise<ErpApplicationItem> => {
      try {
        const detRes = await erpApi.getApplicationDetail(applicationNo);
        const saved = await saveApplicationToFirestore(detRes.data.application);
        setApp(saved);
        return saved;
      } catch (err) {
        if (app && fallbackUpdater) {
          const updated = fallbackUpdater(app);
          const saved = await saveApplicationToFirestore(updated);
          setApp(saved);
          return saved;
        }
        throw err;
      }
    },
    [app, applicationNo]
  );

  const handleStatusTransition = async () => {
    if (!app || !nextStatus || busyAction) return;
    const trimmedReason = statusReason.trim();
    if (REASONS_REQUIRED_STATUSES.has(nextStatus) && trimmedReason.length < 3) {
      onShowToast(
        'error',
        'Reason / Remarks Required',
        `Enter at least 3 characters in Reason / Remarks before transitioning to "${nextStatus}".`
      );
      return;
    }
    const isDraftSubmit = app.status === 'Draft' && nextStatus === 'Submitted';
    const canSetPromise = currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER';
    const todayKolkata = getKolkataDateStr();
    const maxPromiseKolkata = addKolkataDays(todayKolkata, 365);
    const trimmedPromise =
      isDraftSubmit && canSetPromise && acknowledgementFinancials.balanceDue > 0
        ? draftSubmitPromisedDate.trim()
        : '';
    if (trimmedPromise) {
      if (!isValidIsoDateStr(trimmedPromise)) {
        onShowToast('error', 'Invalid Promised Date', 'Select a valid YYYY-MM-DD promised payment date.');
        return;
      }
      if (trimmedPromise < todayKolkata) {
        onShowToast('error', 'Past Promised Date Rejected', 'Promised Payment Date cannot be in the past.');
        return;
      }
      if (trimmedPromise > maxPromiseKolkata) {
        onShowToast('error', 'Promised Date Too Far', 'Promised Payment Date cannot be more than 365 days in the future.');
        return;
      }
    }
    const effectiveFollowUpDate =
      trimmedPromise && canSetPromise
        ? draftSubmitSyncFollowUp
          ? trimmedPromise
          : draftSubmitNextFollowUpDate.trim()
        : '';
    if (effectiveFollowUpDate && !isValidIsoDateStr(effectiveFollowUpDate)) {
      onShowToast('error', 'Invalid Follow-up Date', 'Next follow-up date must be a valid YYYY-MM-DD date.');
      return;
    }
    const effectiveReason =
      trimmedReason || (nextStatus === 'Completed' ? 'Marked as Completed' : 'Status updated');
    if (!transitionKeyRef.current) {
      transitionKeyRef.current = `stat-${app.applicationNo}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }
    const idempotencyKey = transitionKeyRef.current;
    setBusyAction('status');
    try {
      let updatedFromExpress: ErpApplicationItem | null = null;
      try {
        const res = await erpApi.transitionStatus(
          app.applicationNo,
          {
            nextStatus,
            reason: effectiveReason,
            remarks: effectiveReason,
            ...(isDraftSubmit && canSetPromise && trimmedPromise
              ? {
                  promisedPaymentDate: trimmedPromise,
                  syncNextFollowUp: draftSubmitSyncFollowUp,
                  ...(effectiveFollowUpDate ? { nextFollowUpDate: effectiveFollowUpDate } : {}),
                }
              : {}),
          },
          { idempotencyKey }
        );
        updatedFromExpress = res.data;
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!(msg.includes('not found') || msg.includes('404'))) throw err;
        const nowIso = new Date().toISOString();
        const nextSt = nextStatus as ErpApplicationStatus;
        updatedFromExpress = {
          ...app,
          status: nextSt,
          submissionDate: app.status === 'Draft' && nextSt === 'Submitted' ? app.submissionDate || nowIso : app.submissionDate,
          actualCompletionDate: nextSt === 'Completed' || nextSt === 'Approved' ? app.actualCompletionDate || nowIso : app.actualCompletionDate,
          ...(trimmedPromise ? { promisedPaymentDate: trimmedPromise } : {}),
          ...(effectiveFollowUpDate ? { nextFollowUpDate: effectiveFollowUpDate } : {}),
          statusHistory: [
            {
              id: Date.now(),
              previousStatus: app.status,
              newStatus: nextSt,
              changedBy: currentUser.userId,
              changedByRole: currentUser.role,
              remarks: effectiveReason,
              reason: effectiveReason,
              changedAt: nowIso,
            },
            ...app.statusHistory,
          ],
          updatedAt: nowIso,
        };
      }
      const saved = await saveApplicationToFirestore(updatedFromExpress);
      await saveRuntimeSnapshotNow().catch(() => false);
      transitionKeyRef.current = null;
      setApp(saved);
      const nextFollowupOpts = ALLOWED_TRANSITIONS[saved.status] ?? [];
      setNextStatus(nextFollowupOpts[0] ?? '');
      setStatusReason('');
      onShowToast('success', 'Workflow Saved to Cloud', `${app.applicationNo} -> ${nextStatus}`);
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Transition Rejected', extractFriendlyErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAssignOrReassign = async () => {
    if (!app || busyAction) return;
    setBusyAction('assign');
    try {
      const nowIso = new Date().toISOString();
      if (currentUser.role === 'STAFF') {
        try {
          await erpApi.requestReassignment(app.applicationNo, {
            proposedStaffId: assignStaffId || null,
            proposedCounterCode: assignCounterCode,
            reason: reassignReason,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : '';
          if (!(msg.includes('not found') || msg.includes('404'))) throw err;
        }
        await syncMutatedApp((prev) => ({
          ...prev,
          reassignments: [
            {
              requestCode: `REASGN_${Date.now()}`,
              applicationNo: prev.applicationNo,
              requestedBy: currentUser.userId,
              currentStaffId: prev.assignedStaffId,
              proposedStaffId: assignStaffId || null,
              proposedCounterCode: assignCounterCode,
              reason: reassignReason,
              status: 'Pending',
              reviewedBy: null,
              createdAt: nowIso,
            },
            ...prev.reassignments,
          ],
          updatedAt: nowIso,
        }));
        onShowToast('success', 'Reassignment Request Saved', 'Pending Manager/Admin approval.');
      } else {
        try {
          await erpApi.assignApplication(app.applicationNo, {
            assignedStaffId: assignStaffId || null,
            assignedCounterCode: assignCounterCode,
            reason: reassignReason || 'Supervisor assignment',
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : '';
          if (!(msg.includes('not found') || msg.includes('404'))) throw err;
        }
        await syncMutatedApp((prev) => ({
          ...prev,
          assignedStaffId: assignStaffId || null,
          assignedCounterCode: assignCounterCode,
          assignmentHistory: [
            {
              id: Date.now(),
              previousStaffId: prev.assignedStaffId,
              newStaffId: assignStaffId || null,
              previousCounterCode: prev.assignedCounterCode,
              newCounterCode: assignCounterCode,
              assignedBy: currentUser.userId,
              reason: reassignReason || 'Supervisor assignment',
              assignedAt: nowIso,
            },
            ...prev.assignmentHistory,
          ],
          updatedAt: nowIso,
        }));
        onShowToast('success', 'Application Assignment Saved');
      }
      setReassignReason('');
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Assignment Failed', extractFriendlyErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadPrivateDoc = async (docItem: ErpApplicationItem['documents'][0]) => {
    try {
      await downloadCloudAttachment({
        storageUrl: docItem.storageUrl,
        storagePath: docItem.storagePath,
        fileName: docItem.originalName,
        fallbackMimeType: docItem.mimeType,
      });
      onShowToast('info', 'Cloud Attachment Downloaded', docItem.originalName);
    } catch (err) {
      onShowToast('error', 'Download Unavailable', extractFriendlyErrorMessage(err));
    }
  };

  const handleUploadDoc = async (docKey: string, category: string, file: File | null, replaceUuid?: string) => {
    if (!app || !file || busyAction) return;
    setBusyAction(`upload:${docKey}`);
    try {
      const cloudFile = await uploadAttachmentToFirebaseStorage({
        file,
        folder: `applications/${app.customerId}/${app.applicationNo}`,
        fileName: file.name,
        contentType: file.type,
      });
      let uploadedDoc: ErpApplicationItem['documents'][0] | null = null;
      try {
        const upRes = await erpApi.uploadDocument(app.applicationNo, {
          docKey,
          category,
          originalName: file.name,
          mimeType: file.type,
          contentBase64: '',
          fileSizeBytes: cloudFile.fileSizeBytes,
          storageUrl: cloudFile.downloadUrl,
          storagePath: cloudFile.storagePath,
          replaceFileUuid: replaceUuid,
        });
        const cleanedDoc = {
          ...upRes.data.document,
          storageUrl: cloudFile.downloadUrl,
          storagePath: cloudFile.storagePath,
        };
        uploadedDoc = cleanedDoc;
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!(msg.includes('not found') || msg.includes('404'))) throw err;
        uploadedDoc = {
          id: Date.now(),
          fileUuid: `DOC_${Date.now()}`,
          applicationNo: app.applicationNo,
          customerId: app.customerId,
          docKey,
          category,
          originalName: file.name,
          mimeType: (file.type as 'application/pdf' | 'image/jpeg' | 'image/png') || 'application/pdf',
          fileSizeBytes: cloudFile.fileSizeBytes || file.size,
          storageUrl: cloudFile.downloadUrl,
          storagePath: cloudFile.storagePath,
          verificationStatus: 'Pending',
          versionNo: 1,
          replacedFileUuid: replaceUuid ?? null,
          uploadedBy: currentUser.userId,
          uploadedAt: new Date().toISOString(),
        };
      }
      await syncMutatedApp((prev) => ({
        ...prev,
        documents: uploadedDoc ? [uploadedDoc, ...prev.documents] : prev.documents,
        checklistSummary: {
          ...prev.checklistSummary,
          uploadedDocuments: prev.documents.length + 1,
          pendingVerification: prev.checklistSummary.pendingVerification + 1,
        },
        updatedAt: new Date().toISOString(),
      }));
      onShowToast('success', 'Document Uploaded & Saved to Cloud', file.name);
      onUpdated();
    } catch (err) {
      onShowToast('error', 'Upload Rejected', extractFriendlyErrorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const acknowledgementFinancials = useMemo(() => {
    if (!app) {
      return {
        items: [] as ApplicationServiceLineItem[],
        subtotalAmount: 0,
        discountType: 'FLAT' as DiscountType,
        discountValue: 0,
        discountAmount: 0,
        discountReason: '',
        netPayable: 0,
        totalFee: 0,
        paidAmount: 0,
        totalVoided: 0,
        totalRefunded: 0,
        balanceDue: 0,
        pendingVerificationAmount: 0,
        paymentStatusDisplay: 'Due' as ReturnType<typeof formatPaymentStatusLabel>,
        isCancelledOrRejected: false,
        amountInWords: formatAmountInWordsINR(0),
      };
    }

    const svcById = new Map<string, ErpServiceItem>();
    for (const s of catalogServices) {
      svcById.set(s.serviceId, s);
      if (s.serviceCode) svcById.set(s.serviceCode, s);
    }

    const ledgerState = computeApplicationPaymentState({
      application: app,
      payments: app.payments || [],
      refunds: app.refunds || [],
      corrections: app.paymentCorrections || [],
    });
    const paidAmount = ledgerState.netCollected;
    const pendingVerificationAmount = ledgerState.pendingVerificationAmount;

    const rawItems: ApplicationServiceLineItem[] =
      Array.isArray(app.serviceSnapshot?.serviceItems) && app.serviceSnapshot.serviceItems.length > 0
        ? app.serviceSnapshot.serviceItems
        : [
            {
              serviceId: app.serviceId,
              serviceCode: app.serviceSnapshot?.serviceCode || app.serviceId,
              name: app.serviceSnapshot?.name || 'CSC Service',
              categoryName: app.serviceSnapshot?.categoryName || 'General',
              appliedFormVersion: app.serviceSnapshot?.appliedFormVersion || 1,
              quantity: 1,
              unitCharge: Number(
                app.serviceSnapshot?.customerChargeSnapshot ||
                  app.subtotalAmount ||
                  app.financialSummary?.subtotalAmount ||
                  app.financialSummary?.serviceCharge ||
                  0
              ),
              lineTotal: Number(
                app.serviceSnapshot?.customerChargeSnapshot ||
                  app.subtotalAmount ||
                  app.financialSummary?.subtotalAmount ||
                  app.financialSummary?.serviceCharge ||
                  0
              ),
              unitCost: Number(app.serviceSnapshot?.serviceCostSnapshot || 0),
              unitProfit: Number(app.serviceSnapshot?.profitSnapshot || 0),
            },
          ];

    const savedTotal = round2(
      Math.max(
        Number(app.subtotalAmount ?? app.financialSummary?.subtotalAmount ?? 0),
        Number(app.serviceSnapshot?.customerChargeSnapshot || 0),
        Number(app.financialSummary?.serviceCharge || 0)
      )
    );

    const resolvedItems: ApplicationServiceLineItem[] = rawItems.map((item) => {
      const qty = Math.max(1, Math.round(Number(item.quantity || 1)));
      const catalogSvc = svcById.get(item.serviceId) || svcById.get(item.serviceCode);
      const catalogCharge = round2(
        Math.max(
          Number(catalogSvc?.customerCharge || 0),
          Number(catalogSvc?.totalCustomerCharge || 0),
          Number(catalogSvc?.serviceCharge || 0)
        )
      );
      const rawUnit = round2(Number(item.unitCharge || 0));
      const rawLine = round2(Number(item.lineTotal || 0));

      let unitCharge = rawUnit;
      if (unitCharge <= 0 && rawLine > 0) {
        unitCharge = round2(rawLine / qty);
      } else if (unitCharge <= 0 && catalogCharge > 0) {
        unitCharge = catalogCharge;
      } else if (unitCharge <= 0 && rawItems.length === 1 && savedTotal > 0) {
        unitCharge = round2(savedTotal / qty);
      } else if (unitCharge <= 0 && rawItems.length === 1 && paidAmount > 0) {
        unitCharge = round2(paidAmount / qty);
      }

      const lineTotal = round2(unitCharge * qty);
      const unitCost = round2(Number(item.unitCost ?? catalogSvc?.serviceCost ?? 0));
      return {
        ...item,
        quantity: qty,
        unitCharge,
        lineTotal,
        unitCost,
        unitProfit: round2(unitCharge - unitCost),
      };
    });

    const itemsSum = round2(resolvedItems.reduce((acc, item) => acc + item.lineTotal, 0));
    const subtotalAmount = itemsSum > 0 ? itemsSum : Math.max(savedTotal, paidAmount);
    const billing = calculateDiscountedBilling({
      subtotal: subtotalAmount,
      discountType: app.discountType ?? app.financialSummary?.discountType,
      discountValue: app.discountValue ?? app.financialSummary?.discountValue,
      flatDiscountAmount: app.discountAmount ?? app.financialSummary?.discountAmount,
    });
    const netPayable = billing.netPayable;
    const balanceDue = ledgerState.isCancelledOrRejected
      ? 0
      : round2(Math.max(0, netPayable - paidAmount));
    const isZeroPayableSettled =
      netPayable === 0 && !ledgerState.isCancelledOrRejected && ledgerState.totalRefunded === 0;
    const paymentStatusDisplay = isZeroPayableSettled
      ? 'Fully Paid - Zero Payable'
      : formatPaymentStatusLabel(ledgerState.paymentStatus);
    const wordsBase = netPayable > 0 ? netPayable : paidAmount;

    return {
      items: resolvedItems,
      subtotalAmount: billing.subtotal,
      discountType: billing.discountType,
      discountValue: billing.discountValue,
      discountAmount: billing.discountAmount,
      discountReason: app.discountReason || app.financialSummary?.discountReason || '',
      netPayable,
      totalFee: netPayable,
      paidAmount,
      totalVoided: ledgerState.totalVoided,
      totalRefunded: ledgerState.totalRefunded,
      balanceDue,
      pendingVerificationAmount,
      isZeroPayableSettled,
      paymentStatusDisplay,
      isCancelledOrRejected: ledgerState.isCancelledOrRejected,
      amountInWords: formatAmountInWordsINR(wordsBase),
    };
  }, [app, catalogServices]);

  const draftBillingValidation = useMemo(() => {
    const rawStr = discountValueInput.trim();
    const parsed = rawStr === '' ? 0 : Number(rawStr);
    if (rawStr !== '' && !Number.isFinite(parsed)) {
      return {
        ok: false as const,
        error: 'Discount must be a valid number.',
        result: calculateDiscountedBilling({
          subtotal: acknowledgementFinancials.subtotalAmount,
          discountType: discountTypeDraft,
          discountValue: 0,
          maxDiscountPercent,
        }),
      };
    }
    const res = validateAndCalculateBillingPaise({
      subtotal: acknowledgementFinancials.subtotalAmount,
      discountType: discountTypeDraft,
      discountValue: parsed,
      maxDiscountPercent,
    });
    if (!res.ok) {
      return {
        ok: false as const,
        error: res.error,
        result: calculateDiscountedBilling({
          subtotal: acknowledgementFinancials.subtotalAmount,
          discountType: discountTypeDraft,
          discountValue: 0,
          maxDiscountPercent,
        }),
      };
    }
    return { ok: true as const, error: '', result: res };
  }, [acknowledgementFinancials.subtotalAmount, discountTypeDraft, discountValueInput, maxDiscountPercent]);

  const draftBillingPreview = draftBillingValidation.result;

  const payAmountValidation = useMemo(() => {
    const rawStr = payAmountInput.trim();
    const parsed = rawStr === '' ? 0 : Number(rawStr);
    if (rawStr === '' || !Number.isFinite(parsed)) {
      return { ok: false as const, paise: 0, rupees: 0, error: 'Enter a valid payment amount.' };
    }
    const paise = toPaise(parsed);
    const balPaise = toPaise(acknowledgementFinancials.balanceDue);
    if (paise <= 0) {
      return { ok: false as const, paise, rupees: fromPaise(paise), error: 'Payment amount must be greater than ₹0.' };
    }
    if (paise > balPaise) {
      return {
        ok: false as const,
        paise,
        rupees: fromPaise(paise),
        error: `Payment (${formatCurrency(fromPaise(paise))}) cannot exceed Balance Due (${formatCurrency(fromPaise(balPaise))}).`,
      };
    }
    return { ok: true as const, paise, rupees: fromPaise(paise), error: '' };
  }, [payAmountInput, acknowledgementFinancials.balanceDue]);

  if (!app && loading) {
    return (
      <Modal isOpen={true} onClose={onClose} title={`Loading ${applicationNo}...`}>
        <div className="p-6 text-xs text-neutral-500">Fetching full 25-point application profile...</div>
      </Modal>
    );
  }
  if (!app) return null;

  const canApproveDocs = currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER';
  const nextStatuses = ALLOWED_TRANSITIONS[app.status] ?? [];
  const applicableRefDefs = refFields.filter(
    (r) => r.enabled && (r.serviceId === 'ALL' || r.serviceId === app.serviceId)
  );

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={`${app.applicationNo} · ${app.serviceSnapshot.name}`}
      description={`${app.customerSnapshot.fullName} (${app.customerId}) · SLA: ${app.slaStatus.label} · Due ${formatDateIST(app.expectedCompletionDate)}`}
      maxWidthClass="max-w-6xl"
    >
      <div className="space-y-4">
        {/* Top Workflow & Quick Stats Strip */}
        <div className="no-print bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            {onOpenCustomerProfile && (
              <div>
                <span className="text-neutral-500">Customer: </span>
                <button
                  type="button"
                  onClick={() => {
                    const cid = app.customerId;
                    onClose();
                    onOpenCustomerProfile(cid);
                  }}
                  className="font-semibold text-blue-800 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  {app.customerSnapshot.fullName} ({app.customerId})
                </button>
              </div>
            )}
            <div>
              <span className="text-neutral-500">Status: </span>
              <span className="font-bold text-neutral-950 dark:text-white">{app.status}</span>
            </div>
            <div>
              <span className="text-neutral-500">Assigned: </span>
              <span className="font-mono font-semibold">{app.assignedStaffId || 'Unassigned'}</span> ({app.assignedCounterCode || '-'})
            </div>
            <div>
              <span className="text-neutral-500">Documents: </span>
              <span className="font-mono font-semibold">
                {app.checklistSummary.verifiedDocuments} verified / {app.checklistSummary.uploadedDocuments} uploaded
              </span>
            </div>
            <div>
              <span className="text-neutral-500">Payment: </span>
              <span className="font-mono font-semibold">
                {acknowledgementFinancials.paymentStatusDisplay} ({formatCurrency(acknowledgementFinancials.paidAmount)} / {formatCurrency(acknowledgementFinancials.totalFee)})
              </span>
            </div>
            {app.promisedPaymentDate && acknowledgementFinancials.balanceDue > 0 && (
              <div>
                <span className="text-neutral-500">Promised Pay: </span>
                <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                  {formatDateIST(app.promisedPaymentDate)}
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              onClick={() => setTab('print')}
              icon={<Printer className="h-3.5 w-3.5" />}
            >
              View / Print Bill
            </Button>
            {!app.assignedStaffId && (
              <Button
                size="sm"
                variant="primary"
                onClick={async () => {
                  try {
                    try {
                      await erpApi.assignApplication(app.applicationNo, { action: 'CLAIM' });
                    } catch (err) {
                      const msg = err instanceof Error ? err.message.toLowerCase() : '';
                      if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                    }
                    await syncMutatedApp((prev) => ({
                      ...prev,
                      assignedStaffId: currentUser.userId,
                      assignedCounterCode: 'COUNTER-2',
                      updatedAt: new Date().toISOString(),
                    }));
                    onShowToast('success', 'Application Claimed & Saved');
                    onUpdated();
                  } catch (err) {
                    onShowToast('error', 'Claim Failed', extractFriendlyErrorMessage(err));
                  }
                }}
                icon={<UserCheck className="h-3.5 w-3.5" />}
              >
                Claim Unassigned
              </Button>
            )}

            {currentUser.role === 'ADMIN' && !app.archivedAt && (
              <Button
                size="sm"
                variant="outline"
                loading={archivingApp}
                onClick={async () => {
                  setArchivingApp(true);
                  try {
                    try {
                      await erpApi.archiveApplication(app.applicationNo, 'Archived by Admin');
                    } catch (err) {
                      const msg = err instanceof Error ? err.message.toLowerCase() : '';
                      if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                    }
                    await syncMutatedApp((prev) => ({
                      ...prev,
                      archivedAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                    }));
                    onShowToast('info', 'Application Archived', app.applicationNo);
                    window.dispatchEvent(new CustomEvent('mun:applications-changed'));
                    onUpdated();
                    onClose();
                  } catch (err) {
                    onShowToast('error', 'Archive Failed', extractFriendlyErrorMessage(err));
                  } finally {
                    setArchivingApp(false);
                  }
                }}
                icon={<Archive className="h-3.5 w-3.5" />}
              >
                Archive
              </Button>
            )}

            {currentUser.role === 'ADMIN' &&
              (!confirmPermanentDelete ? (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => setConfirmPermanentDelete(true)}
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                >
                  Delete Permanently
                </Button>
              ) : (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="danger"
                    loading={deletingApp}
                    onClick={async () => {
                      setDeletingApp(true);
                      try {
                        let cleanedSummary = '';
                        try {
                          const delRes = await erpApi.deleteApplication(
                            app.applicationNo,
                            'Permanent delete via Application Profile'
                          );
                          const c = delRes.data?.cleaned;
                          if (c && (c.invoices || c.receipts || c.payments || c.pvcOrders)) {
                            cleanedSummary = ` (cleaned ${c.invoices ?? 0} invoice ref(s), ${c.receipts ?? 0} MCR receipt(s), ${c.payments ?? 0} ledger entry(s))`;
                          }
                        } catch (err) {
                          const msg = err instanceof Error ? err.message.toLowerCase() : '';
                          if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                        }
                        await deleteApplicationFromFirestore(app.applicationNo);
                        onShowToast(
                          'success',
                          'Application Permanently Deleted',
                          `${app.applicationNo}${cleanedSummary}`
                        );
                        window.dispatchEvent(new CustomEvent('mun:applications-changed'));
                        window.dispatchEvent(new CustomEvent('mun:payments-changed'));
                        window.dispatchEvent(new CustomEvent('mun:customers-changed'));
                        onUpdated();
                        onClose();
                      } catch (err) {
                        onShowToast('error', 'Delete Blocked', extractFriendlyErrorMessage(err));
                        setConfirmPermanentDelete(false);
                      } finally {
                        setDeletingApp(false);
                      }
                    }}
                  >
                    Confirm Delete
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={deletingApp}
                    onClick={() => setConfirmPermanentDelete(false)}
                  >
                    Cancel
                  </Button>
                </div>
              ))}
          </div>
        </div>

        {/* Sub-navigation Tabs */}
        <div className="flex flex-wrap gap-1.5 border-b border-neutral-200 dark:border-neutral-800 pb-2 text-xs no-print">
          {(
            [
              ['overview', 'Workflow & Form Data'],
              ['docs', `Documents (${app.documents.length})`],
              ['refs', `References (${app.references.length})`],
              ['notes', `Notes & Follow-ups (${app.notes.length + app.followUps.length})`],
              ['finance', `Payments & Refunds (${app.payments.length})`],
              ['delivery', 'Delivery & Cancel'],
              ['print', 'A4 Customer Print Preview'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 rounded border font-medium cursor-pointer ${
                tab === id
                  ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                  : 'border-neutral-200 dark:border-neutral-700'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'overview' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 text-xs">
            <div className="lg:col-span-6 space-y-4">
              {/* Status Transition Box */}
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                <div className="font-semibold text-sm">Transition Workflow Status</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select
                    value={nextStatus}
                    onChange={(e) => setNextStatus(e.target.value)}
                    className="h-9 px-2 border rounded bg-white dark:bg-neutral-950"
                  >
                    {nextStatuses.map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                  <input
                    value={statusReason}
                    onChange={(e) => setStatusReason(e.target.value)}
                    placeholder="Reason / Remarks (Mandatory for Hold/Reject/Cancel/Reopen)"
                    className="h-9 px-2.5 border rounded bg-white dark:bg-neutral-950"
                  />
                </div>
                {app.status === 'Draft' &&
                  nextStatus === 'Submitted' &&
                  acknowledgementFinancials.balanceDue > 0 &&
                  (currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && (
                    <div className="p-2.5 rounded border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 space-y-2">
                      <div className="font-semibold text-[11px] text-indigo-950 dark:text-indigo-200">
                        Customer Promised Payment Date (Balance Due: {formatCurrency(acknowledgementFinancials.balanceDue)})
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {[
                          { label: 'Today', days: 0 },
                          { label: '7 days', days: 7 },
                          { label: '14 days', days: 14 },
                          { label: '30 days', days: 30 },
                        ].map((opt) => {
                          const target = addKolkataDays(getKolkataDateStr(), opt.days);
                          return (
                            <button
                              key={opt.label}
                              type="button"
                              onClick={() => {
                                setDraftSubmitPromisedDate(target);
                                if (draftSubmitSyncFollowUp) setDraftSubmitNextFollowUpDate(target);
                              }}
                              className={`px-2 py-0.5 text-[11px] font-mono rounded border cursor-pointer ${
                                draftSubmitPromisedDate === target
                                  ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                                  : 'bg-white dark:bg-neutral-900 border-neutral-300 dark:border-neutral-700'
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                        {draftSubmitPromisedDate && (
                          <button
                            type="button"
                            onClick={() => {
                              setDraftSubmitPromisedDate('');
                              setDraftSubmitNextFollowUpDate('');
                            }}
                            className="px-2 py-0.5 text-[11px] rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-600 cursor-pointer"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="date"
                          value={draftSubmitPromisedDate}
                          min={getKolkataDateStr()}
                          max={addKolkataDays(getKolkataDateStr(), 365)}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setDraftSubmitPromisedDate(nextVal);
                            if (draftSubmitSyncFollowUp) setDraftSubmitNextFollowUpDate(nextVal);
                          }}
                          className="h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                        />
                        {!draftSubmitSyncFollowUp && (
                          <input
                            type="date"
                            value={draftSubmitNextFollowUpDate}
                            min={getKolkataDateStr()}
                            max={addKolkataDays(getKolkataDateStr(), 365)}
                            onChange={(e) => setDraftSubmitNextFollowUpDate(e.target.value)}
                            className="h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                          />
                        )}
                      </div>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-neutral-700 dark:text-neutral-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={draftSubmitSyncFollowUp}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setDraftSubmitSyncFollowUp(checked);
                            if (checked && draftSubmitPromisedDate) {
                              setDraftSubmitNextFollowUpDate(draftSubmitPromisedDate);
                            }
                          }}
                        />
                        <span>Set next follow-up date same as promised date</span>
                      </label>
                    </div>
                  )}
                <Button size="sm" variant="primary" loading={busyAction === 'status'} onClick={handleStatusTransition} disabled={!nextStatus || Boolean(busyAction)}>
                  Apply Status Transition
                </Button>
              </div>

              {/* Assignment / Reassignment Box */}
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                <div className="font-semibold text-sm">
                  {currentUser.role === 'STAFF' ? 'Request Reassignment (Needs Approval)' : 'Assign / Transfer Staff & Counter'}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={assignStaffId}
                    onChange={(e) => setAssignStaffId(e.target.value)}
                    placeholder="Staff User ID (MCYYFFMMSSSS)"
                    className="h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                  />
                  <input
                    value={assignCounterCode}
                    onChange={(e) => setAssignCounterCode(e.target.value)}
                    placeholder="Counter (e.g. COUNTER-2)"
                    className="h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
                <input
                  value={reassignReason}
                  onChange={(e) => setReassignReason(e.target.value)}
                  placeholder="Assignment / transfer reason..."
                  className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                />
                <Button size="sm" variant="outline" loading={busyAction === 'assign'} disabled={Boolean(busyAction)} onClick={handleAssignOrReassign}>
                  {currentUser.role === 'STAFF' ? 'Submit Reassignment Request' : 'Update Assignment'}
                </Button>
              </div>

              {/* Linked PVC Print Order(s) */}
              {linkedPvcOrders.length > 0 && (
                <div className="border border-blue-200 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20 rounded p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold text-sm text-neutral-950 dark:text-white">
                      Linked PVC Print Order{linkedPvcOrders.length > 1 ? 's' : ''} ({linkedPvcOrders.length})
                    </div>
                    <span className="text-[11px] font-mono text-neutral-500">
                      Production status separate from App workflow
                    </span>
                  </div>
                  <div className="space-y-2">
                    {linkedPvcOrders.map((pvcOrder) => {
                      const invoiceNo = pvcOrder.invoiceNo || `INV-${pvcOrder.orderId}`;
                      return (
                        <div
                          key={pvcOrder.orderId}
                          className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-mono font-semibold text-neutral-950 dark:text-white">
                              {pvcOrder.orderId} · {invoiceNo}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800">
                                Delivery: {pvcOrder.deliveryStatus}
                              </span>
                              <Button
                                size="sm"
                                variant="outline"
                                icon={<Printer className="h-3 w-3" />}
                                onClick={async () => {
                                  try {
                                    const res = await cscApi.getPvcOrderInvoice(pvcOrder.orderId);
                                    setPvcInvoicePreview(res.data);
                                  } catch (err) {
                                    onShowToast('error', 'Invoice Load Failed', extractFriendlyErrorMessage(err));
                                  }
                                }}
                              >
                                PVC Invoice
                              </Button>
                            </div>
                          </div>
                          <div className="text-[11px] font-mono text-neutral-500">
                            Mode: {pvcOrder.orderMode}
                            {pvcOrder.shopName ? ` (${pvcOrder.shopName})` : ''} · {pvcOrder.totalCards} card
                            {pvcOrder.totalCards === 1 ? '' : 's'} · Paid {formatCurrency(pvcOrder.totalPaid)} / Due{' '}
                            {formatCurrency(pvcOrder.remainingDue)}
                          </div>
                          {pvcOrder.payments.length > 0 && (
                            <div className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono">
                              Mirrored Receipts: {pvcOrder.payments.map((pay) => pay.receiptNumber).join(', ')}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Services Breakdown (Multi-Service & Single-Service Support) */}
              {acknowledgementFinancials.items.length > 0 && (
                <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="font-semibold text-sm">
                      Services Included ({acknowledgementFinancials.items.length})
                    </div>
                    <div className="font-mono font-bold text-sm tabular-nums">
                      {formatCurrency(acknowledgementFinancials.totalFee)}
                    </div>
                  </div>
                  <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                    {acknowledgementFinancials.items.map((item, idx) => (
                      <div key={`${item.serviceId}-${idx}`} className="py-1.5 flex items-center justify-between gap-3">
                        <div>
                          <div className="font-medium text-neutral-950 dark:text-white">
                            {item.name} <span className="text-neutral-500 font-mono tabular-nums">(v{item.appliedFormVersion})</span>
                          </div>
                          <div className="text-[11px] text-neutral-500 font-mono tabular-nums">
                            {formatCurrency(item.unitCharge)} × {item.quantity}
                          </div>
                        </div>
                        <div className="font-mono tabular-nums font-semibold">{formatCurrency(item.lineTotal)}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Submitted Form Values (Snapshot Versioned + Historical Fallback + Inline Edit) */}
              {(() => {
                const displayEntries = collectDisplayableFormEntries(
                  app.serviceSnapshot.formFieldsSnapshot,
                  app.formData
                );
                const historicalExtras = displayEntries.filter((e) => e.isHistoricalExtra);
                const canEditFormData =
                  !app.archivedAt &&
                  (currentUser.role === 'ADMIN' ||
                    currentUser.role === 'MANAGER' ||
                    currentUser.role === 'STAFF' ||
                    currentUser.role === 'EMPLOYEE');
                const snapshotFields = [...app.serviceSnapshot.formFieldsSnapshot]
                  .filter((f) => f.enabled !== false)
                  .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));

                const startEditForm = () => {
                  const initial: Record<string, unknown> = {};
                  for (const field of snapshotFields) {
                    const cur = app.formData?.[field.fieldKey];
                    if (field.fieldType === 'checkbox') {
                      initial[field.fieldKey] = Boolean(cur);
                    } else if (field.fieldType === 'multi_select') {
                      initial[field.fieldKey] = Array.isArray(cur) ? [...cur] : [];
                    } else {
                      initial[field.fieldKey] = cur ?? field.defaultValue ?? '';
                    }
                  }
                  setEditFormValues(initial);
                  setEditFormErrors({});
                  setEditingForm(true);
                };

                const handleSaveFormEdit = async () => {
                  const enforceRequired = app.status !== 'Draft';
                  if (enforceRequired) {
                    const localErrors: Record<string, string> = {};
                    for (const f of snapshotFields) {
                      if (!f.required) continue;
                      const v = editFormValues[f.fieldKey];
                      if (f.fieldType === 'checkbox' && v !== true && String(v) !== 'true') {
                        localErrors[f.fieldKey] = `${f.label} must be checked.`;
                      } else if (f.fieldType === 'multi_select') {
                        if (!Array.isArray(v) || v.length === 0) {
                          localErrors[f.fieldKey] = `${f.label} requires at least one selection.`;
                        }
                      } else if (v === undefined || v === null || String(v).trim() === '') {
                        localErrors[f.fieldKey] = `${f.label} is required.`;
                      }
                    }
                    if (Object.keys(localErrors).length > 0) {
                      setEditFormErrors(localErrors);
                      onShowToast('error', 'Validation Failed', Object.values(localErrors)[0]);
                      return;
                    }
                  }
                  setEditFormErrors({});
                  setSavingFormEdit(true);
                  try {
                    const payload: Record<string, unknown> = {};
                    for (const f of snapshotFields) {
                      payload[f.fieldKey] = editFormValues[f.fieldKey] ?? '';
                    }
                    const res = await erpApi.updateFormData(app.applicationNo, payload);
                    await syncMutatedApp(() => res.data);
                    setEditingForm(false);
                    onShowToast('success', 'Form Data Updated', `Saved updated details for ${app.applicationNo}.`);
                    onUpdated();
                  } catch (err) {
                    if (err instanceof SecurityApiError && err.errors) {
                      const nextErrs: Record<string, string> = {};
                      for (const [k, msgs] of Object.entries(err.errors)) {
                        if (Array.isArray(msgs) && msgs[0]) nextErrs[k] = String(msgs[0]);
                      }
                      if (Object.keys(nextErrs).length > 0) setEditFormErrors(nextErrs);
                    }
                    onShowToast('error', 'Failed to Save Form Data', extractFriendlyErrorMessage(err));
                  } finally {
                    setSavingFormEdit(false);
                  }
                };

                const renderEditFieldInput = (field: DynamicFormFieldDef) => {
                  const val = editFormValues[field.fieldKey];
                  const borderCls = editFormErrors[field.fieldKey]
                    ? 'border-red-500 dark:border-red-500'
                    : 'border-neutral-300 dark:border-neutral-700';
                  const setFieldVal = (nextVal: unknown) => {
                    setEditFormValues((prev) => ({ ...prev, [field.fieldKey]: nextVal }));
                    setEditFormErrors((prev) => {
                      if (!prev[field.fieldKey]) return prev;
                      const cp = { ...prev };
                      delete cp[field.fieldKey];
                      return cp;
                    });
                  };

                  if (field.fieldType === 'long_text' || field.fieldType === 'address') {
                    return (
                      <textarea
                        rows={2}
                        value={String(val ?? '')}
                        onChange={(e) => setFieldVal(e.target.value)}
                        className={`w-full p-2 border ${borderCls} rounded bg-white dark:bg-neutral-950 text-xs`}
                      />
                    );
                  }
                  if (field.fieldType === 'dropdown') {
                    return (
                      <select
                        value={String(val ?? '')}
                        onChange={(e) => setFieldVal(e.target.value)}
                        className={`w-full h-8 px-2 border ${borderCls} rounded bg-white dark:bg-neutral-950 text-xs`}
                      >
                        <option value="">-- Select --</option>
                        {(field.options ?? []).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    );
                  }
                  if (field.fieldType === 'yes_no') {
                    return (
                      <select
                        value={String(val ?? '')}
                        onChange={(e) => setFieldVal(e.target.value)}
                        className={`w-full h-8 px-2 border ${borderCls} rounded bg-white dark:bg-neutral-950 text-xs`}
                      >
                        <option value="">-- Select --</option>
                        <option value="Yes">Yes</option>
                        <option value="No">No</option>
                      </select>
                    );
                  }
                  if (field.fieldType === 'checkbox') {
                    return (
                      <label className="inline-flex items-center gap-2 text-xs pt-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          onChange={(e) => setFieldVal(e.target.checked)}
                        />
                        <span>Confirmed</span>
                      </label>
                    );
                  }
                  return (
                    <input
                      type={field.fieldType === 'date' ? 'date' : field.fieldType === 'number' ? 'number' : 'text'}
                      value={String(val ?? '')}
                      onChange={(e) => setFieldVal(e.target.value)}
                      className={`w-full h-8 px-2.5 border ${borderCls} rounded bg-white dark:bg-neutral-950 text-xs`}
                    />
                  );
                };

                return (
                  <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-semibold text-sm">
                        Submitted Form Data (Form v{app.serviceSnapshot.appliedFormVersion} Snapshot)
                      </div>
                      {canEditFormData && !editingForm && (
                        <Button
                          size="sm"
                          variant="outline"
                          icon={<Edit3 className="h-3 w-3" />}
                          onClick={startEditForm}
                        >
                          Edit Form
                        </Button>
                      )}
                    </div>

                    {editingForm ? (
                      <div className="space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                          {snapshotFields.map((field) => {
                            const span = resolveFieldColSpan(field);
                            const errMsg = editFormErrors[field.fieldKey];
                            return (
                              <div key={field.fieldKey} className={span === 2 ? 'sm:col-span-2' : ''}>
                                <label className="block font-medium mb-1">
                                  {field.label} {field.required && <span className="text-red-600">*</span>}
                                </label>
                                {renderEditFieldInput(field)}
                                {errMsg && (
                                  <p className="mt-1 text-[11px] font-medium text-red-600 dark:text-red-400">
                                    {errMsg}
                                  </p>
                                )}
                              </div>
                            );
                          })}
                        </div>

                        {historicalExtras.length > 0 && (
                          <div className="rounded border border-amber-200 dark:border-amber-800/50 bg-amber-50/60 dark:bg-amber-950/20 p-2.5 text-[11px] space-y-1">
                            <div className="font-semibold text-amber-800 dark:text-amber-300">
                              Preserved Historical Fields (Read-Only)
                            </div>
                            {historicalExtras.map((entry) => (
                              <div key={entry.fieldKey} className="flex justify-between gap-3">
                                <span className="text-neutral-600 dark:text-neutral-400">{entry.label}</span>
                                <span className="font-medium text-right">{entry.valueText}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="flex justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={savingFormEdit}
                            onClick={() => {
                              setEditingForm(false);
                              setEditFormErrors({});
                            }}
                          >
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            loading={savingFormEdit}
                            onClick={handleSaveFormEdit}
                          >
                            Save Form Changes
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <dl className="divide-y divide-neutral-100 dark:divide-neutral-800">
                        {displayEntries.map((entry) => (
                          <div key={entry.fieldKey} className="py-1.5 flex justify-between gap-4">
                            <dt className="text-neutral-500">
                              {entry.label}
                              {entry.isHistoricalExtra && (
                                <span className="ml-1.5 text-[10px] font-mono text-amber-700 dark:text-amber-400">
                                  (Historical)
                                </span>
                              )}
                            </dt>
                            <dd className="font-medium text-right whitespace-pre-wrap break-words">
                              {entry.valueText}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* Right: Timeline & Consent-Gated Notification Dispatch */}
            <div className="lg:col-span-6 space-y-4">
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                <div className="font-semibold text-sm">Consent-Gated Notification Dispatch</div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={notifChannel}
                    onChange={(e) => setNotifChannel(e.target.value as typeof notifChannel)}
                    className="h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                  >
                    <option value="DASHBOARD">Internal Dashboard Alert</option>
                    <option value="SMS">SMS Gateway (Consent + Config Gated)</option>
                    <option value="WHATSAPP">WhatsApp (Consent + Config Gated)</option>
                    <option value="EMAIL_SMTP">Email SMTP (Consent + Config Gated)</option>
                  </select>
                  <Button
                    size="sm"
                    variant="outline"
                    loading={busyAction === 'notify'}
                    disabled={Boolean(busyAction)}
                    icon={<Send className="h-3 w-3" />}
                    onClick={async () => {
                      setBusyAction('notify');
                      try {
                        const res = await erpApi.sendNotification({
                          customerId: app.customerId,
                          applicationNo: app.applicationNo,
                          channel: notifChannel,
                          eventKey: 'APPLICATION_STATUS_UPDATE',
                          consentCategory:
                            notifChannel === 'SMS'
                              ? 'SMS_CONSENT'
                              : notifChannel === 'WHATSAPP'
                                ? 'WHATSAPP_CONSENT'
                                : 'STATUS_UPDATE_CONSENT',
                          messagePreview: `Status update for ${app.applicationNo}: currently ${app.status}.`,
                        });
                        const savedNotif = await saveNotificationToFirestore(res.data);
                        await syncMutatedApp((prev) => ({
                          ...prev,
                          notifications: [savedNotif, ...prev.notifications],
                          updatedAt: new Date().toISOString(),
                        }));
                        onShowToast('info', `Channel Status: ${savedNotif.status}`, savedNotif.statusReason);
                      } catch (err) {
                        onShowToast('error', 'Notification Failed', extractFriendlyErrorMessage(err));
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  >
                    Send Status Alert
                  </Button>
                </div>
                <div className="max-h-32 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800">
                  {app.notifications.map((n) => (
                    <div key={n.id} className="py-1.5 flex justify-between gap-2">
                      <span>[{n.channel}] {n.messagePreview}</span>
                      <span className="font-mono font-semibold shrink-0">{n.status}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                <div className="font-semibold text-sm">Status &amp; Activity Audit Trail</div>
                <div className="max-h-60 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800">
                  {app.statusHistory.map((h) => (
                    <div key={h.id} className="py-1.5">
                      <div className="font-semibold">
                        {h.previousStatus || 'INIT'} → {h.newStatus}
                      </div>
                      <div className="text-neutral-500">
                        By {h.changedBy} ({h.changedByRole}) · {h.reason}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {tab === 'docs' && (
          <div className="space-y-4 text-xs">
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
              <div className="font-semibold text-sm">Service Document Checklist &amp; Private Vault Upload</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {app.serviceSnapshot.requiredDocsSnapshot.map((rd) => (
                  <div key={rd.docKey} className="border border-neutral-200 dark:border-neutral-800 rounded p-3 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold">{rd.label} {rd.required ? '*' : '(Optional)'}</div>
                      <div className="text-[11px] text-neutral-500">{rd.category} · Max {rd.maxSizeMb} MB</div>
                    </div>
                    <label className="px-2.5 py-1.5 border rounded cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800 inline-flex items-center gap-1">
                      <Upload className="h-3.5 w-3.5" />
                      <span>Upload</span>
                      <input
                        type="file"
                        accept=".pdf,.jpg,.jpeg,.png"
                        className="hidden"
                        onChange={(e) => handleUploadDoc(rd.docKey, rd.category, e.target.files?.[0] ?? null)}
                      />
                    </label>
                  </div>
                ))}
              </div>
            </div>

            <div className="border border-neutral-200 dark:border-neutral-800 rounded divide-y divide-neutral-100 dark:divide-neutral-800">
              {app.documents.length === 0 ? (
                <div className="p-4 text-neutral-500">No documents uploaded yet.</div>
              ) : (
                app.documents.map((doc) => (
                  <div key={doc.fileUuid} className="p-3 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold flex items-center gap-2">
                        <FileCheck2 className="h-4 w-4" />
                        <span>{doc.originalName}</span>
                        <span className="font-mono text-[11px] text-neutral-500">v{doc.versionNo} · {(doc.fileSizeBytes / 1024).toFixed(1)} KB</span>
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        Status: <span className="font-semibold">{doc.verificationStatus}</span>
                        {doc.rejectionReason ? ` · Rejection: ${doc.rejectionReason}` : ''}
                        {' · Uploaded by '}{doc.uploadedBy}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<Download className="h-3 w-3" />}
                        onClick={() => handleDownloadPrivateDoc(doc)}
                      >
                        Private Download
                      </Button>
                      <label className="px-2.5 h-8 inline-flex items-center border rounded cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800">
                        Replace
                        <input
                          type="file"
                          accept=".pdf,.jpg,.jpeg,.png"
                          className="hidden"
                          onChange={(e) =>
                            handleUploadDoc(doc.docKey, doc.category, e.target.files?.[0] ?? null, doc.fileUuid)
                          }
                        />
                      </label>
                      {canApproveDocs && doc.verificationStatus !== 'Verified' && (
                        <>
                          <Button
                            size="sm"
                            variant="primary"
                            loading={busyAction === `doc-verify:${doc.fileUuid}`}
                            disabled={Boolean(busyAction)}
                            icon={<CheckCircle2 className="h-3 w-3" />}
                            onClick={async () => {
                              setBusyAction(`doc-verify:${doc.fileUuid}`);
                              try {
                                try {
                                  await erpApi.verifyDocument(doc.fileUuid, 'Verified', 'Verified clear scan');
                                } catch (err) {
                                  const msg = err instanceof Error ? err.message.toLowerCase() : '';
                                  if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                                }
                                await syncMutatedApp((prev) => ({
                                  ...prev,
                                  documents: prev.documents.map((d) =>
                                    d.fileUuid === doc.fileUuid
                                      ? {
                                          ...d,
                                          verificationStatus: 'Verified',
                                          verifiedBy: currentUser.userId,
                                          verifiedAt: new Date().toISOString(),
                                        }
                                      : d
                                  ),
                                  updatedAt: new Date().toISOString(),
                                }));
                                onShowToast('success', 'Document Verified & Synced');
                                onUpdated();
                              } catch (err) {
                                onShowToast('error', 'Verification Failed', extractFriendlyErrorMessage(err));
                              } finally {
                                setBusyAction(null);
                              }
                            }}
                          >
                            Verify
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            loading={busyAction === `doc-reject:${doc.fileUuid}`}
                            disabled={Boolean(busyAction)}
                            icon={<XCircle className="h-3 w-3" />}
                            onClick={async () => {
                              setBusyAction(`doc-reject:${doc.fileUuid}`);
                              try {
                                try {
                                  await erpApi.verifyDocument(doc.fileUuid, 'Rejected', 'Unclear or incomplete document scan');
                                } catch (err) {
                                  const msg = err instanceof Error ? err.message.toLowerCase() : '';
                                  if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                                }
                                await syncMutatedApp((prev) => ({
                                  ...prev,
                                  documents: prev.documents.map((d) =>
                                    d.fileUuid === doc.fileUuid
                                      ? {
                                          ...d,
                                          verificationStatus: 'Rejected',
                                          rejectionReason: 'Unclear or incomplete document scan',
                                          verifiedBy: currentUser.userId,
                                          verifiedAt: new Date().toISOString(),
                                        }
                                      : d
                                  ),
                                  updatedAt: new Date().toISOString(),
                                }));
                                onShowToast('info', 'Document Rejected & Synced');
                                onUpdated();
                              } catch (err) {
                                onShowToast('error', 'Rejection Failed', extractFriendlyErrorMessage(err));
                              } finally {
                                setBusyAction(null);
                              }
                            }}
                          >
                            Reject
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'refs' && (
          <div className="space-y-4 text-xs">
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
              <div className="font-semibold text-sm">Add / Update Dynamic Reference Number</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <select
                  value={refKey}
                  onChange={(e) => setRefKey(e.target.value)}
                  className="h-9 px-2 border rounded bg-white dark:bg-neutral-950"
                >
                  {applicableRefDefs.map((rd) => (
                    <option key={rd.fieldKey} value={rd.fieldKey}>
                      {rd.label} ({rd.uniqueScope})
                    </option>
                  ))}
                </select>
                <input
                  value={refVal}
                  onChange={(e) => setRefVal(e.target.value)}
                  placeholder="Reference / Acknowledgement Number"
                  className="h-9 px-3 border rounded font-mono bg-white dark:bg-neutral-950"
                />
                <input
                  value={refReason}
                  onChange={(e) => setRefReason(e.target.value)}
                  placeholder="Update reason (optional)"
                  className="h-9 px-3 border rounded bg-white dark:bg-neutral-950"
                />
              </div>
              <Button
                size="sm"
                variant="primary"
                loading={busyAction === 'ref'}
                disabled={Boolean(busyAction)}
                onClick={async () => {
                  setBusyAction('ref');
                  try {
                    let updatedApp: ErpApplicationItem | null = null;
                    try {
                      const res = await erpApi.upsertReference(app.applicationNo, {
                        fieldKey: refKey,
                        value: refVal,
                        reason: refReason,
                      });
                      updatedApp = res.data;
                    } catch (err) {
                      const msg = err instanceof Error ? err.message.toLowerCase() : '';
                      if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                    }
                    const defLabel = refFields.find((r) => r.fieldKey === refKey)?.label || refKey;
                    const nowIso = new Date().toISOString();
                    if (updatedApp) {
                      const saved = await saveApplicationToFirestore(updatedApp);
                      setApp(saved);
                    } else {
                      await syncMutatedApp((prev) => ({
                        ...prev,
                        references: [
                          ...prev.references.filter((r) => r.fieldKey !== refKey),
                          {
                            id: Date.now(),
                            fieldKey: refKey,
                            label: defLabel,
                            value: refVal,
                            addedBy: currentUser.userId,
                            updatedBy: currentUser.userId,
                            updatedAt: nowIso,
                            history: [],
                          },
                        ],
                        updatedAt: nowIso,
                      }));
                    }
                    setRefVal('');
                    setRefReason('');
                    onShowToast('success', 'Reference Number Saved to Cloud');
                    onUpdated();
                  } catch (err) {
                    onShowToast('error', 'Reference Rejected', extractFriendlyErrorMessage(err));
                  } finally {
                    setBusyAction(null);
                  }
                }}
              >
                Save Reference Entry
              </Button>
            </div>

            <div className="border border-neutral-200 dark:border-neutral-800 rounded divide-y divide-neutral-100 dark:divide-neutral-800">
              {app.references.length === 0 ? (
                <div className="p-4 text-neutral-500">No external / acknowledgement reference numbers attached yet.</div>
              ) : (
                app.references.map((r) => (
                  <div key={r.fieldKey} className="p-3">
                    <div className="flex justify-between">
                      <span className="font-semibold">{r.label}</span>
                      <span className="font-mono font-bold">{r.value}</span>
                    </div>
                    <div className="text-[11px] text-neutral-500">
                      Updated by {r.updatedBy} · Modification history: {r.history.length} edit(s)
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'notes' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            {/* Separate Internal Notes vs Customer-Facing Remarks */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
              <div className="font-semibold text-sm">Internal Notes vs Customer Remarks</div>
              <p className="text-[11px] text-neutral-500">
                Internal Staff/Manager notes are strictly hidden from customer receipts and printouts.
              </p>
              <div className="flex gap-2">
                <select
                  value={noteType}
                  onChange={(e) => setNoteType(e.target.value as 'INTERNAL' | 'CUSTOMER_REMARK')}
                  className="h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                >
                  <option value="CUSTOMER_REMARK">Customer-Facing Remark</option>
                  <option value="INTERNAL">Internal Staff Note (Private)</option>
                </select>
                <input
                  value={noteContent}
                  onChange={(e) => setNoteContent(e.target.value)}
                  placeholder="Write note..."
                  className="flex-1 h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                />
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyAction === 'note'}
                  disabled={Boolean(busyAction)}
                  onClick={async () => {
                    if (!noteContent.trim()) return;
                    setBusyAction('note');
                    try {
                      try {
                        await erpApi.addNote(app.applicationNo, noteType, noteContent);
                      } catch (err) {
                        const msg = err instanceof Error ? err.message.toLowerCase() : '';
                        if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                      }
                      const nowIso = new Date().toISOString();
                      await syncMutatedApp((prev) => ({
                        ...prev,
                        notes: [
                          {
                            id: Date.now(),
                            applicationNo: prev.applicationNo,
                            noteType,
                            content: noteContent.trim(),
                            createdBy: currentUser.userId,
                            createdAt: nowIso,
                          },
                          ...prev.notes,
                        ],
                        updatedAt: nowIso,
                      }));
                      setNoteContent('');
                      onShowToast('success', 'Note Saved to Cloud');
                    } catch (err) {
                      onShowToast('error', 'Note Save Failed', extractFriendlyErrorMessage(err));
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                >
                  Add
                </Button>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {app.notes.map((n) => (
                  <div key={n.id} className="py-2">
                    <span className={`font-mono text-[10px] font-bold mr-2 ${n.noteType === 'INTERNAL' ? 'text-amber-700' : 'text-blue-700'}`}>
                      [{n.noteType}]
                    </span>
                    <span>{n.content}</span>
                    <span className="ml-2 text-neutral-400">({n.createdBy})</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Follow-up Scheduler */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
              <div className="font-semibold text-sm">Follow-up Schedule &amp; Reminders</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-start">
                <input
                  type="date"
                  value={fuDate}
                  onChange={(e) => setFuDate(e.target.value)}
                  className="h-9 px-2 border rounded bg-white dark:bg-neutral-950"
                />
                <AmPmTimePicker
                  value24={fuTime}
                  onChange24={(next) => setFuTime(next)}
                  showPreview={false}
                />
                <input
                  value={fuReason}
                  onChange={(e) => setFuReason(e.target.value)}
                  placeholder="Follow-up action reason"
                  className="h-9 px-2 border rounded bg-white dark:bg-neutral-950"
                />
              </div>
              <Button
                size="sm"
                variant="outline"
                loading={busyAction === 'followup'}
                disabled={Boolean(busyAction)}
                onClick={async () => {
                  if (!fuDate || !fuReason) return;
                  setBusyAction('followup');
                  try {
                    try {
                      await erpApi.addFollowUp(app.applicationNo, {
                        followUpDate: fuDate,
                        followUpTime: fuTime,
                        reason: fuReason,
                      });
                    } catch (err) {
                      const msg = err instanceof Error ? err.message.toLowerCase() : '';
                      if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                    }
                    const nowIso = new Date().toISOString();
                    await syncMutatedApp((prev) => ({
                      ...prev,
                      followUps: [
                        {
                          id: Date.now(),
                          applicationNo: prev.applicationNo,
                          followUpDate: fuDate,
                          followUpTime: fuTime || '11:00',
                          reason: fuReason,
                          assignedStaffId: prev.assignedStaffId || currentUser.userId,
                          status: 'Pending',
                          remarks: '',
                          createdAt: nowIso,
                        },
                        ...prev.followUps,
                      ],
                      updatedAt: nowIso,
                    }));
                    setFuDate('');
                    setFuTime('11:00');
                    setFuReason('');
                    onShowToast('success', 'Follow-up Scheduled & Saved');
                  } catch (err) {
                    onShowToast('error', 'Follow-up Failed', extractFriendlyErrorMessage(err));
                  } finally {
                    setBusyAction(null);
                  }
                }}
              >
                Schedule Follow-up
              </Button>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {app.followUps.map((f) => (
                  <div key={f.id} className="py-2 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold">{f.reason}</div>
                      <div className="text-neutral-500 font-mono">
                        Due: {formatDateIST(f.followUpDate)} · {formatTimeIST(f.followUpTime || '11:00')} · {f.status} ({f.assignedStaffId})
                      </div>
                    </div>
                    {f.status === 'Pending' && (
                      <Button
                        size="sm"
                        variant="outline"
                        loading={busyAction === `followup-done:${f.id}`}
                        disabled={Boolean(busyAction)}
                        onClick={async () => {
                          setBusyAction(`followup-done:${f.id}`);
                          try {
                            try {
                              await erpApi.updateFollowUp(f.id, { status: 'Completed' });
                            } catch (err) {
                              const msg = err instanceof Error ? err.message.toLowerCase() : '';
                              if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                            }
                            await syncMutatedApp((prev) => ({
                              ...prev,
                              followUps: prev.followUps.map((item) =>
                                item.id === f.id ? { ...item, status: 'Completed' } : item
                              ),
                              updatedAt: new Date().toISOString(),
                            }));
                            onShowToast('success', 'Follow-up Completed & Synced');
                          } catch (err) {
                            onShowToast('error', 'Update Failed', extractFriendlyErrorMessage(err));
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                      >
                        Done
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {tab === 'finance' && (
          <div className="space-y-4 text-xs">
            {/* Final Bill Discount Control & Summary */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3 bg-neutral-50/70 dark:bg-neutral-950/60">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-sm text-neutral-950 dark:text-white">
                  Final Bill / Invoice Summary &amp; Discount Control
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {acknowledgementFinancials.isZeroPayableSettled && (
                    <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 font-mono text-[11px] font-semibold">
                      Fully Paid - Zero Payable
                    </span>
                  )}
                  {maxDiscountPercent < 100 && (
                    <span className="text-[11px] font-mono text-neutral-500">
                      Max Allowed Cap: {maxDiscountPercent}% ({formatCurrency(draftBillingPreview.maxAllowedDiscountAmount)})
                    </span>
                  )}
                </div>
              </div>

              {currentUser.role === 'ADMIN' ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
                    <div className="sm:col-span-3">
                      <label className="block font-medium mb-1">Discount Mode</label>
                      <div className="inline-flex w-full border border-neutral-300 dark:border-neutral-700 rounded overflow-hidden">
                        <button
                          type="button"
                          onClick={() => setDiscountTypeDraft('FLAT')}
                          className={`flex-1 h-8 font-mono font-semibold cursor-pointer ${
                            discountTypeDraft === 'FLAT'
                              ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                              : 'bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300'
                          }`}
                        >
                          ₹ Flat
                        </button>
                        <button
                          type="button"
                          onClick={() => setDiscountTypeDraft('PERCENT')}
                          className={`flex-1 h-8 font-mono font-semibold cursor-pointer ${
                            discountTypeDraft === 'PERCENT'
                              ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                              : 'bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300'
                          }`}
                        >
                          % Percent
                        </button>
                      </div>
                    </div>

                    <div className="sm:col-span-2">
                      <label htmlFor="profile-discount-value" className="block font-medium mb-1">
                        {discountTypeDraft === 'PERCENT' ? 'Discount (%)' : 'Discount (₹)'}
                      </label>
                      <input
                        id="profile-discount-value"
                        type="number"
                        step="0.01"
                        value={discountValueInput}
                        onChange={(e) => setDiscountValueInput(e.target.value)}
                        className="w-full h-8 px-2.5 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-900"
                      />
                    </div>

                    <div className="sm:col-span-5">
                      <label htmlFor="profile-discount-reason" className="block font-medium mb-1">
                        {acknowledgementFinancials.discountAmount > 0 && app.status !== 'Draft'
                          ? 'Adjustment Reason (Required, >= 3 chars)'
                          : 'Discount Reason / Note'}
                      </label>
                      <input
                        id="profile-discount-reason"
                        type="text"
                        value={discountReasonDraft}
                        onChange={(e) => setDiscountReasonDraft(e.target.value)}
                        placeholder="e.g., Regular Customer, Festival Offer, Bundle Adjustment"
                        className="w-full h-8 px-2.5 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={savingDiscount}
                        disabled={
                          !draftBillingValidation.ok ||
                          draftBillingPreview.exceedsMaxCap ||
                          toPaise(draftBillingPreview.netPayable) < toPaise(acknowledgementFinancials.paidAmount)
                        }
                        className="w-full"
                        onClick={async () => {
                          if (!app) return;
                          if (!draftBillingValidation.ok) {
                            onShowToast('error', 'Invalid Discount', draftBillingValidation.error);
                            return;
                          }
                          if (draftBillingPreview.exceedsMaxCap) {
                            onShowToast(
                              'error',
                              'Discount Exceeds Limit',
                              `Discount exceeds allowed max cap (${maxDiscountPercent}%).`
                            );
                            return;
                          }
                          if (toPaise(draftBillingPreview.netPayable) < toPaise(acknowledgementFinancials.paidAmount)) {
                            onShowToast(
                              'error',
                              'Discount Too High',
                              `Net payable (${formatCurrency(draftBillingPreview.netPayable)}) cannot be lower than paid amount (${formatCurrency(acknowledgementFinancials.paidAmount)}).`
                            );
                            return;
                          }
                          const trimmedReason = discountReasonDraft.trim();
                          if (
                            acknowledgementFinancials.discountAmount > 0 &&
                            app.status !== 'Draft' &&
                            trimmedReason.length < 3
                          ) {
                            onShowToast(
                              'error',
                              'Adjustment Reason Required',
                              'Enter at least 3 characters in Reason when modifying an approved discount.'
                            );
                            return;
                          }
                          setSavingDiscount(true);
                          try {
                            let updatedFromApi: ErpApplicationItem | null = null;
                            try {
                              const res = await erpApi.updateApplicationDiscount(app.applicationNo, {
                                discountType: draftBillingPreview.discountType,
                                discountValue: draftBillingPreview.discountValue,
                                discountAmount: draftBillingPreview.discountAmount,
                                discountReason: trimmedReason,
                              });
                              updatedFromApi = res.data;
                            } catch (err) {
                              const msg = err instanceof Error ? err.message.toLowerCase() : '';
                              if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                            }

                            const nextBal = fromPaise(
                              Math.max(0, toPaise(draftBillingPreview.netPayable) - toPaise(acknowledgementFinancials.paidAmount))
                            );
                            const saved = updatedFromApi
                              ? await saveApplicationToFirestore(updatedFromApi)
                              : await syncMutatedApp((prev) => {
                                  const nextZero =
                                    toPaise(draftBillingPreview.netPayable) === 0 &&
                                    prev.financialSummary.totalRefunded <= 0;
                                  const nextStatusLabel =
                                    nextBal <= 0 ? 'Fully Paid' : acknowledgementFinancials.paidAmount > 0 ? 'Partially Paid' : 'Due';
                                  return {
                                    ...prev,
                                    subtotalAmount: draftBillingPreview.subtotal,
                                    discountType: draftBillingPreview.discountType,
                                    discountValue: draftBillingPreview.discountValue,
                                    discountAmount: draftBillingPreview.discountAmount,
                                    discountReason: trimmedReason,
                                    discountApprovedBy: currentUser.userId,
                                    discountApprovedAt: new Date().toISOString(),
                                    financialSummary: {
                                      ...prev.financialSummary,
                                      serviceCharge: draftBillingPreview.netPayable,
                                      subtotalAmount: draftBillingPreview.subtotal,
                                      discountType: draftBillingPreview.discountType,
                                      discountValue: draftBillingPreview.discountValue,
                                      discountAmount: draftBillingPreview.discountAmount,
                                      discountReason: trimmedReason,
                                      netPayable: draftBillingPreview.netPayable,
                                      balanceDue: nextBal,
                                      isZeroPayableSettled: nextZero,
                                      paymentStatus: nextStatusLabel,
                                      paymentStatusDisplay: nextZero ? 'Fully Paid - Zero Payable' : nextStatusLabel,
                                    },
                                    updatedAt: new Date().toISOString(),
                                  };
                                });
                            setApp(saved);
                            setPayAmountInput(String(nextBal));
                            onShowToast(
                              'success',
                              'Bill Discount Applied',
                              `Net Payable: ${formatCurrency(draftBillingPreview.netPayable)}`
                            );
                            onUpdated();
                          } catch (err) {
                            onShowToast('error', 'Discount Failed', extractFriendlyErrorMessage(err));
                          } finally {
                            setSavingDiscount(false);
                          }
                        }}
                      >
                        Apply Discount
                      </Button>
                    </div>
                  </div>

                  {!draftBillingValidation.ok && (
                    <div role="alert" className="text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 rounded px-2.5 py-1.5 text-[11px]">
                      {draftBillingValidation.error}
                    </div>
                  )}
                  {draftBillingValidation.ok && draftBillingPreview.exceedsMaxCap && (
                    <div role="alert" className="text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 rounded px-2.5 py-1.5 text-[11px]">
                      Discount ({draftBillingPreview.effectiveDiscountPercent}%) exceeds configured cap ({maxDiscountPercent}%).
                    </div>
                  )}
                  {draftBillingValidation.ok &&
                    toPaise(draftBillingPreview.netPayable) < toPaise(acknowledgementFinancials.paidAmount) && (
                      <div role="alert" className="text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 rounded px-2.5 py-1.5 text-[11px]">
                        Net Payable ({formatCurrency(draftBillingPreview.netPayable)}) cannot be less than already collected payments ({formatCurrency(acknowledgementFinancials.paidAmount)}).
                      </div>
                    )}
                </>
              ) : (
                <div className="rounded border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 py-2 text-[11px] text-neutral-600 dark:text-neutral-400">
                  Manual discounts are restricted to <strong>Admin</strong> only.
                  {acknowledgementFinancials.discountAmount > 0 && (
                    <span className="ml-2 text-emerald-700 dark:text-emerald-400 font-medium">
                      Applied discount: {formatCurrency(acknowledgementFinancials.discountAmount)}
                      {acknowledgementFinancials.discountReason ? ` (${acknowledgementFinancials.discountReason})` : ''}
                    </span>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800 font-mono tabular-nums text-[11px]">
                <div>
                  <div className="text-neutral-500">Subtotal</div>
                  <div className="font-bold">{formatCurrency(draftBillingPreview.subtotal)}</div>
                </div>
                <div>
                  <div className="text-neutral-500">
                    Discount {draftBillingPreview.discountType === 'PERCENT' && draftBillingPreview.discountValue > 0 ? `(${draftBillingPreview.discountValue}%)` : ''}
                  </div>
                  <div className="font-bold text-emerald-700 dark:text-emerald-400">
                    -{formatCurrency(draftBillingPreview.discountAmount)}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Net Payable</div>
                  <div className="font-bold text-neutral-950 dark:text-white">{formatCurrency(draftBillingPreview.netPayable)}</div>
                </div>
                <div>
                  <div className="text-neutral-500">Paid</div>
                  <div className="font-bold text-emerald-700 dark:text-emerald-400">
                    {formatCurrency(acknowledgementFinancials.paidAmount)}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500">Due Balance</div>
                  <div className="font-bold text-amber-700 dark:text-amber-400">
                    {formatCurrency(fromPaise(Math.max(0, toPaise(draftBillingPreview.netPayable) - toPaise(acknowledgementFinancials.paidAmount))))}
                  </div>
                </div>
              </div>

              {(app.discountApprovedBy || (app.discountAdjustments && app.discountAdjustments.length > 0)) && (
                <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 space-y-1 text-[11px] text-neutral-600 dark:text-neutral-400">
                  {app.discountApprovedBy && (
                    <div>
                      Discount approved by <span className="font-mono font-semibold">{app.discountApprovedBy}</span>
                      {app.discountApprovedAt ? ` on ${formatDateIST(app.discountApprovedAt)}` : ''}
                      {app.discountReason ? ` · "${app.discountReason}"` : ''}
                    </div>
                  )}
                  {app.discountAdjustments && app.discountAdjustments.length > 0 && (
                    <div className="space-y-0.5">
                      <div className="font-semibold text-neutral-700 dark:text-neutral-300">
                        Discount Adjustment History ({app.discountAdjustments.length})
                      </div>
                      {app.discountAdjustments.map((adj) => (
                        <div key={adj.adjustmentId} className="font-mono text-[10px]">
                          {formatDateIST(adj.adjustedAt)} · {adj.adjustedBy}: {formatCurrency(adj.previousAmount)} &rarr; {formatCurrency(adj.newAmount)} ({adj.reason})
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-sm flex items-center gap-2">
                    <CreditCard className="h-4 w-4" />
                    Collect Payment (Balance: {formatCurrency(acknowledgementFinancials.balanceDue)})
                  </div>
                  <StatusText status={acknowledgementFinancials.paymentStatusDisplay} />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    step="0.01"
                    value={payAmountInput}
                    onChange={(e) => {
                      setPayAmountInput(e.target.value);
                      paymentKeyRef.current = null;
                    }}
                    className="h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                  />
                  <select
                    value={payMethod}
                    onChange={(e) => {
                      setPayMethod(e.target.value as 'Cash' | 'UPI' | 'Card');
                      paymentKeyRef.current = null;
                    }}
                    className="h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                  >
                    <option value="Cash">Cash</option>
                    <option value="UPI">UPI</option>
                    <option value="Card">Card</option>
                  </select>
                </div>
                {acknowledgementFinancials.balanceDue > 0 && !payAmountValidation.ok && (
                  <div role="alert" className="text-[11px] text-red-700 dark:text-red-300">
                    {payAmountValidation.error}
                  </div>
                )}
                {payMethod === 'UPI' && (
                  <input
                    value={payUpiRef}
                    onChange={(e) => setPayUpiRef(e.target.value)}
                    placeholder="UPI Reference ID *"
                    className="w-full h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                  />
                )}
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyAction === 'payment'}
                  disabled={
                    acknowledgementFinancials.isCancelledOrRejected ||
                    acknowledgementFinancials.balanceDue <= 0 ||
                    !payAmountValidation.ok ||
                    Boolean(busyAction)
                  }
                  onClick={async () => {
                    if (!payAmountValidation.ok) {
                      onShowToast('error', 'Invalid Payment', payAmountValidation.error);
                      return;
                    }
                    if (!paymentKeyRef.current) {
                      paymentKeyRef.current = `pay-${app.applicationNo}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                    }
                    const idempotencyKey = paymentKeyRef.current;
                    setBusyAction('payment');
                    try {
                      let paymentItem: ErpPaymentItem | null = null;
                      try {
                        const res = await erpApi.recordPayment(
                          {
                            applicationNo: app.applicationNo,
                            amount: payAmountValidation.rupees,
                            paymentMethod: payMethod,
                            upiReference: payUpiRef,
                          },
                          { idempotencyKey }
                        );
                        paymentItem = res.data;
                      } catch (err) {
                        const msg = err instanceof Error ? err.message.toLowerCase() : '';
                        if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                        const nowIso = new Date().toISOString();
                        const txnId = `TXN${Date.now()}`;
                        paymentItem = {
                          id: Date.now(),
                          transactionId: txnId,
                          receiptNo: `MCR${Date.now().toString().slice(-6)}`,
                          applicationNo: app.applicationNo,
                          customerId: app.customerId,
                          customerName: app.customerSnapshot.fullName,
                          serviceId: app.serviceId,
                          serviceName: app.serviceSnapshot.name,
                          counterCode: app.assignedCounterCode || 'COUNTER-2',
                          collectedBy: currentUser.userId,
                          paymentType: payAmountValidation.paise >= toPaise(acknowledgementFinancials.balanceDue) ? 'Full' : 'Partial',
                          paymentMethod: payMethod,
                          upiReference: payMethod === 'UPI' ? payUpiRef : undefined,
                          amount: payAmountValidation.rupees,
                          verificationStatus: payMethod === 'UPI' ? 'Pending Verification' : 'Confirmed',
                          verifiedBy: payMethod === 'UPI' ? null : currentUser.userId,
                          recordedAt: nowIso,
                          notes: 'Counter collection',
                        };
                      }
                      const updatedApp = await syncMutatedApp((prev) => {
                        const paid = fromPaise(toPaise(prev.financialSummary.totalPaid) + toPaise(paymentItem!.amount));
                        const net = fromPaise(toPaise(paid) - toPaise(prev.financialSummary.totalRefunded));
                        const targetNetPayable = acknowledgementFinancials.netPayable;
                        const bal = fromPaise(Math.max(0, toPaise(targetNetPayable) - toPaise(net)));
                        const statusText = bal <= 0 ? 'Fully Paid' : 'Partially Paid';
                        return {
                          ...prev,
                          payments: [paymentItem!, ...prev.payments],
                          financialSummary: {
                            ...prev.financialSummary,
                            serviceCharge: targetNetPayable,
                            netPayable: targetNetPayable,
                            totalPaid: paid,
                            netCollected: net,
                            balanceDue: bal,
                            paymentStatus: statusText,
                            paymentStatusDisplay: statusText,
                          },
                          updatedAt: new Date().toISOString(),
                        };
                      });
                      await savePaymentToFirestore(paymentItem, updatedApp);
                      paymentKeyRef.current = null;
                      setPayAmountInput(String(updatedApp.financialSummary?.balanceDue || 0));
                      onShowToast('success', 'Receipt Issued & Saved', paymentItem.receiptNo);
                      onUpdated();
                    } catch (err) {
                      onShowToast('error', 'Payment Rejected', extractFriendlyErrorMessage(err));
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                >
                  Collect Payment &amp; Issue MCR Receipt
                </Button>

                <div className="divide-y divide-neutral-100 dark:divide-neutral-800 pt-2">
                  {app.payments.map((p) => (
                    <div key={p.transactionId} className="py-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className={`font-mono font-semibold ${p.isVoided ? 'line-through text-neutral-400' : ''}`}>
                          {p.receiptNo}
                        </span>
                        <span className="text-neutral-500">({p.paymentMethod})</span>
                        <StatusText status={p.isVoided ? 'VOIDED' : p.verificationStatus} />
                      </span>
                      <div className="flex items-center gap-2">
                        <span className={`font-mono font-bold ${p.isVoided ? 'line-through text-neutral-400' : ''}`}>
                          {formatCurrency(p.amount)}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          icon={<Printer className="h-3 w-3" />}
                          onClick={() => setTab('print')}
                        >
                          View / Print Bill
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

            {canApproveDocs && (
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
                <div className="font-semibold text-sm">Issue Refund (MCRF Sequence · Over-Refund Guarded)</div>
                <select
                  value={refundTxnId}
                  onChange={(e) => setRefundTxnId(e.target.value)}
                  className="w-full h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                >
                  {app.payments
                    .filter((p) => p.verificationStatus === 'Confirmed' && !p.isVoided)
                    .map((p) => (
                      <option key={p.transactionId} value={p.transactionId}>
                        {p.transactionId} · {p.receiptNo} ({formatCurrency(p.amount)})
                      </option>
                    ))}
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    value={refundAmount}
                    onChange={(e) => setRefundAmount(Number(e.target.value))}
                    className="h-8 px-2 border rounded font-mono bg-white dark:bg-neutral-950"
                  />
                  <input
                    value={refundReason}
                    onChange={(e) => setRefundReason(e.target.value)}
                    placeholder="Refund reason *"
                    className="h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  loading={busyAction === 'refund'}
                  disabled={!refundTxnId || Boolean(busyAction)}
                  onClick={async () => {
                    setBusyAction('refund');
                    try {
                      let refundItem: ErpRefundItem | null = null;
                      try {
                        const res = await erpApi.createRefund({
                          applicationNo: app.applicationNo,
                          originalTransactionId: refundTxnId,
                          refundAmount,
                          refundMethod: 'Cash',
                          refundReason,
                        });
                        refundItem = res.data;
                      } catch (err) {
                        const msg = err instanceof Error ? err.message.toLowerCase() : '';
                        if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                        refundItem = {
                          id: Date.now(),
                          refundId: `MCRF${Date.now().toString().slice(-6)}`,
                          applicationNo: app.applicationNo,
                          customerId: app.customerId,
                          originalTransactionId: refundTxnId,
                          refundType: refundAmount >= app.financialSummary.netCollected ? 'Full' : 'Partial',
                          refundAmount: Number(refundAmount),
                          refundMethod: 'Cash',
                          refundReason: refundReason || 'Refund requested',
                          status: 'Pending',
                          requestedBy: currentUser.userId,
                          approvedBy: null,
                          processedBy: null,
                          createdAt: new Date().toISOString(),
                          processedAt: null,
                        };
                      }
                      const updatedApp = await syncMutatedApp((prev) => ({
                        ...prev,
                        refunds: [refundItem!, ...prev.refunds],
                        updatedAt: new Date().toISOString(),
                      }));
                      await saveRefundToFirestore(refundItem, updatedApp);
                      onShowToast('success', 'Refund Logged & Saved', `${refundItem.refundId} (${refundItem.status})`);
                      onUpdated();
                    } catch (err) {
                      onShowToast('error', 'Refund Blocked', extractFriendlyErrorMessage(err));
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                >
                  Request / Process Refund
                </Button>
                {app.refunds.map((r) => (
                  <div key={r.refundId} className="text-[11px] font-mono">
                    {r.refundId}: {formatCurrency(r.refundAmount)} · {r.status} ({r.refundReason})
                  </div>
                ))}
                {(app.paymentCorrections?.length ?? 0) > 0 && (
                  <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 space-y-1">
                    <div className="text-[11px] font-semibold">Linked Payment Corrections ({app.paymentCorrections!.length})</div>
                    {app.paymentCorrections!.map((c) => (
                      <div key={c.correctionId} className="text-[11px] font-mono flex flex-wrap items-center justify-between gap-2">
                        <span>
                          {c.correctionId} · {c.correctionType}
                          {c.adjustmentDirection ? ` (${c.adjustmentDirection})` : ''} · {formatCurrency(c.amount)} · {c.reason}
                        </span>
                        <StatusText status={c.status} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            </div>
          </div>
        )}

        {tab === 'delivery' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2.5">
              <div className="font-semibold text-sm flex items-center gap-2">
                <Truck className="h-4 w-4" />
                Customer Delivery &amp; Handover Tracking (MCD)
              </div>
              <input
                value={deliverableType}
                onChange={(e) => setDeliverableType(e.target.value)}
                placeholder="Deliverable Type"
                className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
              />
              <select
                value={deliveryMethod}
                onChange={(e) => setDeliveryMethod(e.target.value)}
                className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
              >
                <option value="Physical Handover">Physical Handover</option>
                <option value="Customer Collection">Customer Collection</option>
                <option value="Authorized Representative">Authorized Representative</option>
                <option value="Digital Delivery">Digital Delivery</option>
              </select>
              <input
                value={receivedBy}
                onChange={(e) => setReceivedBy(e.target.value)}
                placeholder="Received By Name *"
                className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
              />
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={handoverConfirmed}
                  onChange={(e) => setHandoverConfirmed(e.target.checked)}
                />
                Customer Handover Acknowledgement Confirmed
              </label>
              <Button
                size="sm"
                variant="primary"
                loading={busyAction === 'delivery'}
                disabled={Boolean(busyAction)}
                onClick={async () => {
                  setBusyAction('delivery');
                  try {
                    let deliveryId = `MCD_${Date.now().toString().slice(-6)}`;
                    try {
                      const res = await erpApi.saveDelivery(app.applicationNo, {
                        deliverableType,
                        deliveryMethod,
                        receivedBy,
                        handoverConfirmed,
                        status: 'Delivered',
                      });
                      deliveryId = (res.data as { deliveryId: string }).deliveryId || deliveryId;
                    } catch (err) {
                      const msg = err instanceof Error ? err.message.toLowerCase() : '';
                      if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                    }
                    const nowIso = new Date().toISOString();
                    await syncMutatedApp((prev) => ({
                      ...prev,
                      delivery: {
                        deliveryId,
                        applicationNo: prev.applicationNo,
                        deliverableType,
                        deliverableDescription: deliverableType,
                        deliveryMethod,
                        deliveryDate: nowIso.slice(0, 10),
                        receivedBy,
                        handoverConfirmed,
                        acknowledgementRef: deliveryId,
                        status: 'Delivered',
                        remarks: '',
                      },
                      updatedAt: nowIso,
                    }));
                    const mappedDeliveryMode =
                      deliveryMethod === 'Digital Delivery'
                        ? 'Email Digital'
                        : 'In-Person Counter';
                    await saveDeliveryRecordToFirestore({
                      deliveryId,
                      applicationNo: app.applicationNo,
                      customerId: app.customerId,
                      customerName: app.customerSnapshot?.fullName || '',
                      recipientName: receivedBy || app.customerSnapshot?.fullName || 'Applicant',
                      recipientRelation:
                        deliveryMethod === 'Authorized Representative' ? 'Representative' : 'Self',
                      deliveryMode: mappedDeliveryMode,
                      deliveredBy: currentUser.userId,
                      deliveredAt: nowIso,
                      remarks: deliverableType,
                      status: 'Delivered',
                    });
                    onShowToast('success', 'Handover Recorded & Saved', deliveryId);
                    onUpdated();
                  } catch (err) {
                    onShowToast('error', 'Delivery Error', extractFriendlyErrorMessage(err));
                  } finally {
                    setBusyAction(null);
                  }
                }}
              >
                Confirm Delivery Handover
              </Button>
              {app.delivery && (
                <div className="p-2 bg-neutral-50 dark:bg-neutral-950 border rounded font-mono text-[11px]">
                  {app.delivery.deliveryId} · {app.delivery.status} · Received by {app.delivery.receivedBy}
                </div>
              )}
            </div>

            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2.5">
              <div className="font-semibold text-sm">Cancellation Request Workflow</div>
              <input
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Mandatory cancellation reason *"
                className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
              />
              <Button
                size="sm"
                variant="outline"
                loading={busyAction === 'cancel-req'}
                disabled={Boolean(busyAction)}
                onClick={async () => {
                  setBusyAction('cancel-req');
                  try {
                    try {
                      await erpApi.requestCancellation(app.applicationNo, cancelReason);
                    } catch (err) {
                      const msg = err instanceof Error ? err.message.toLowerCase() : '';
                      if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                    }
                    const nowIso = new Date().toISOString();
                    await syncMutatedApp((prev) => ({
                      ...prev,
                      cancellations: [
                        {
                          requestCode: `CAN_${Date.now().toString().slice(-6)}`,
                          reason: cancelReason,
                          requestedBy: currentUser.userId,
                          status: 'Pending',
                          reviewedBy: null,
                          createdAt: nowIso,
                        },
                        ...prev.cancellations,
                      ],
                      updatedAt: nowIso,
                    }));
                    setCancelReason('');
                    onShowToast('success', 'Cancellation Saved', 'Submitted for Manager/Admin review.');
                    onUpdated();
                  } catch (err) {
                    onShowToast('error', 'Cancellation Error', extractFriendlyErrorMessage(err));
                  } finally {
                    setBusyAction(null);
                  }
                }}
              >
                Submit Cancellation Request
              </Button>
              {app.cancellations.map((c) => (
                <div key={c.requestCode} className="p-2 border rounded flex items-center justify-between">
                  <span>{c.requestCode}: {c.reason} ({c.status})</span>
                  {canApproveDocs && c.status === 'Pending' && (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={busyAction === `cancel-approve:${c.requestCode}`}
                      disabled={Boolean(busyAction)}
                      onClick={async () => {
                        setBusyAction(`cancel-approve:${c.requestCode}`);
                        try {
                          try {
                            await erpApi.reviewCancellation(c.requestCode, 'Approved', 'Approved via Profile');
                          } catch (err) {
                            const msg = err instanceof Error ? err.message.toLowerCase() : '';
                            if (!(msg.includes('not found') || msg.includes('404'))) throw err;
                          }
                          await syncMutatedApp((prev) => ({
                            ...prev,
                            status: 'Cancelled',
                            cancellations: prev.cancellations.map((item) =>
                              item.requestCode === c.requestCode
                                ? { ...item, status: 'Approved', reviewedBy: currentUser.userId }
                                : item
                            ),
                            updatedAt: new Date().toISOString(),
                          }));
                          onShowToast('success', 'Cancellation Approved & Saved');
                          onUpdated();
                        } catch (err) {
                          onShowToast('error', 'Approval Failed', extractFriendlyErrorMessage(err));
                        } finally {
                          setBusyAction(null);
                        }
                      }}
                    >
                      Approve
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'print' && (() => {
          const linkedReceipts = (app.payments || []).filter(
            (p) => p.verificationStatus !== 'Rejected' && !p.isVoided
          );
          const receiptNumbersSummary = linkedReceipts.map((p) => p.receiptNo).filter(Boolean).join(', ');
          const paymentModesSummary =
            Array.from(new Set(linkedReceipts.map((p) => p.paymentMethod).filter(Boolean))).join(', ') || 'Unpaid';
          const formattedCustomerAddress = (() => {
            const baseAddr = (
              app.customerSnapshot.presentAddress ||
              app.customerSnapshot.village ||
              ''
            ).trim();
            if (!baseAddr) return 'India';
            return /\bindia\b/i.test(baseAddr) ? baseAddr : `${baseAddr}, India`;
          })();
          const customerRemarks = app.notes.filter((n) => n.noteType === 'CUSTOMER_REMARK');

          const renderAckCopy = (copyTitle: 'CUSTOMER COPY' | 'OFFICE COPY', compact: boolean) => (
            <div
              className={`bg-white text-neutral-950 ${
                compact
                  ? 'mun-dual-copy-panel border border-neutral-950 rounded p-3.5 space-y-2 text-[11px]'
                  : 'space-y-4 text-xs'
              }`}
            >
              {compact && (
                <div className="flex items-start justify-between gap-3 border-b border-neutral-900 pb-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    {printSettings.includeLogo && (
                      <ShopLogoContainer
                        logoUrl={companyProfile.logoUrl}
                        alt={`${companyProfile.companyName} Logo`}
                        sizeClass="h-12 w-16"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold tracking-tight uppercase">
                          {companyProfile.companyName}
                        </span>
                        <span className="px-2 py-0.5 border border-neutral-950 rounded text-[10px] font-mono font-bold uppercase tracking-wider">
                          {copyTitle}
                        </span>
                      </div>
                      <div className="text-[10px] text-neutral-700 leading-snug">
                        {[
                          companyProfile.addressLine,
                          companyProfile.district,
                          companyProfile.stateName,
                          companyProfile.pinCode ? `PIN ${companyProfile.pinCode}` : '',
                        ]
                          .filter(Boolean)
                          .join(', ')}
                        {companyProfile.mobile ? ` · Tel: ${companyProfile.mobile}` : ''}
                      </div>
                      {(paymentQrSettings.upiId || companyProfile.upiId) && (
                        <div className="text-[10px] font-mono text-neutral-700">
                          UPI ID: <strong className="text-neutral-950">{paymentQrSettings.upiId || companyProfile.upiId}</strong>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-neutral-950">
                      APPLICATION ACKNOWLEDGEMENT
                    </div>
                    <div className="font-mono font-bold text-xs text-neutral-950">{app.applicationNo}</div>
                    {receiptNumbersSummary && (
                      <div className="font-mono text-[10px] text-neutral-700">
                        Receipt: {receiptNumbersSummary}
                      </div>
                    )}
                    <div className="text-[10px] text-neutral-600 font-mono">
                      {formatDateIST(app.submissionDate || app.createdAt)} · {app.status}
                    </div>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 bg-neutral-50 border border-neutral-200 rounded p-2.5">
                <div className="space-y-0.5">
                  <div>
                    <span className="text-neutral-500">Customer: </span>
                    <strong className="text-neutral-950">{app.customerSnapshot.fullName}</strong>{' '}
                    <span className="font-mono text-[10px]">({app.customerId})</span>
                  </div>
                  <div>
                    <span className="text-neutral-500">Mobile: </span>
                    <span className="font-mono">
                      {app.customerSnapshot.mobile ? formatIndianMobile(app.customerSnapshot.mobile) : '—'}
                    </span>
                  </div>
                  <div>
                    <span className="text-neutral-500">Address: </span>
                    <span>{formattedCustomerAddress}</span>
                  </div>
                </div>
                <div className="space-y-0.5 sm:text-right">
                  <div>
                    <span className="text-neutral-500">Payment Mode: </span>
                    <strong>{paymentModesSummary}</strong> ({acknowledgementFinancials.paymentStatusDisplay})
                  </div>
                  <div>
                    <span className="text-neutral-500">Target Completion: </span>
                    <span className="font-mono tabular-nums">{formatDateIST(app.expectedCompletionDate)}</span>
                  </div>
                  <div>
                    <span className="text-neutral-500">Counter / Staff: </span>
                    <span className="font-mono">
                      {app.assignedCounterCode || 'COUNTER-2'} · {app.assignedStaffId || 'Desk'}
                    </span>
                  </div>
                  {app.promisedPaymentDate && acknowledgementFinancials.balanceDue > 0 && (
                    <div>
                      <span className="text-neutral-500">Promised Payment Date: </span>
                      <span className="font-mono font-semibold">
                        {formatDateIST(app.promisedPaymentDate)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="border border-neutral-300 rounded overflow-hidden">
                <table className="w-full border-collapse">
                  <thead>
                    <tr className="border-b border-neutral-200 bg-neutral-100 text-[10px] font-semibold text-neutral-700">
                      <th className="py-1 px-2 text-left w-7">#</th>
                      <th className="py-1 px-2 text-left">Service / Particular</th>
                      <th className="py-1 px-2 text-right">Rate</th>
                      <th className="py-1 px-2 text-right">Qty</th>
                      <th className="py-1 px-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-200">
                    {acknowledgementFinancials.items.map((si, idx) => (
                      <tr key={`${copyTitle}-${si.serviceId}-${idx}`}>
                        <td className="py-1 px-2 font-mono text-neutral-500 tabular-nums">{idx + 1}</td>
                        <td className="py-1 px-2 font-medium text-neutral-950">
                          {si.name}{' '}
                          <span className="font-mono text-[10px] text-neutral-500">
                            (v{si.appliedFormVersion})
                          </span>
                        </td>
                        <td className="py-1 px-2 text-right font-mono tabular-nums">
                          {formatCurrency(si.unitCharge)}
                        </td>
                        <td className="py-1 px-2 text-right font-mono tabular-nums">{si.quantity}</td>
                        <td className="py-1 px-2 text-right font-mono font-semibold tabular-nums">
                          {formatCurrency(si.lineTotal)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {(() => {
                const ackEntries = collectDisplayableFormEntries(
                  app.serviceSnapshot.formFieldsSnapshot,
                  app.formData
                ).filter((e) => e.valueText && e.valueText !== '-');
                if (ackEntries.length === 0) return null;
                return (
                  <div className="border border-neutral-200 rounded p-2 bg-neutral-50">
                    <div className="text-[9px] uppercase tracking-wider font-semibold text-neutral-500 mb-1">
                      Submitted Form &amp; Land Details
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-0.5 text-[10px]">
                      {ackEntries.map((entry) => (
                        <div
                          key={`${copyTitle}-${entry.fieldKey}`}
                          className={entry.colSpan === 2 && entry.valueText.length > 48 ? 'col-span-2 sm:col-span-3' : ''}
                        >
                          <span className="text-neutral-500">{entry.label}: </span>
                          <span className="font-medium text-neutral-950">{entry.valueText}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-stretch print-avoid-break">
                <div className="sm:col-span-7 border border-neutral-300 rounded p-2 bg-neutral-50 flex flex-col justify-between gap-1.5">
                  <div>
                    <div className="text-[9px] uppercase tracking-wider font-semibold text-neutral-500">
                      Amount in Words
                    </div>
                    <div className="font-semibold text-neutral-950">
                      {acknowledgementFinancials.amountInWords}
                    </div>
                    {customerRemarks.length > 0 && (
                      <div className="mt-1 text-[10px] text-neutral-700">
                        <strong>Remarks:</strong> {customerRemarks.map((n) => n.content).join(' · ')}
                      </div>
                    )}
                    {acknowledgementFinancials.pendingVerificationAmount > 0 && (
                      <div className="mt-1 text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">
                        Includes {formatCurrency(acknowledgementFinancials.pendingVerificationAmount)} UPI payment awaiting verification.
                      </div>
                    )}
                  </div>
                  <PaymentQrBox
                    settings={paymentQrSettings}
                    context="acknowledgement"
                    balanceDue={acknowledgementFinancials.balanceDue}
                    totalFee={acknowledgementFinancials.netPayable}
                    referenceNo={app.applicationNo}
                    customerName={app.customerSnapshot.fullName}
                    compact={compact}
                  />
                </div>

                <div className="sm:col-span-5 border border-neutral-300 rounded p-2 space-y-0.5 font-mono tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-neutral-600">Subtotal</span>
                    <span className="font-semibold text-neutral-950">
                      {formatCurrency(acknowledgementFinancials.subtotalAmount)}
                    </span>
                  </div>
                  {acknowledgementFinancials.discountAmount > 0 && (
                    <div className="flex justify-between text-emerald-700">
                      <span>
                        Discount
                        {acknowledgementFinancials.discountType === 'PERCENT' && acknowledgementFinancials.discountValue > 0
                          ? ` (${acknowledgementFinancials.discountValue}%)`
                          : ''}
                      </span>
                      <span className="font-semibold">
                        -{formatCurrency(acknowledgementFinancials.discountAmount)}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-neutral-200 pt-0.5">
                    <span className="font-semibold text-neutral-800">Net Payable</span>
                    <span className="font-bold text-neutral-950">
                      {formatCurrency(acknowledgementFinancials.netPayable)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-neutral-600">Paid</span>
                    <span className="font-bold text-emerald-700">
                      {formatCurrency(acknowledgementFinancials.paidAmount)}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-neutral-300 pt-0.5 font-bold">
                    <span className="text-neutral-900">Balance Due</span>
                    <span className={acknowledgementFinancials.balanceDue > 0 ? 'text-amber-700' : 'text-emerald-700'}>
                      {formatCurrency(acknowledgementFinancials.balanceDue)}
                    </span>
                  </div>
                </div>
              </div>

              {compact ? (
                <div className="pt-1.5 border-t border-neutral-200 flex items-center justify-between gap-2 text-[9px] text-neutral-600">
                  <span>
                    Generated by {currentUser.userId} · {companyProfile.companyName}
                  </span>
                  <span className="font-semibold uppercase text-neutral-900">
                    {copyTitle === 'CUSTOMER COPY'
                      ? 'Customer Copy · Authorised Signatory'
                      : 'Office Copy · Counter Signature'}
                  </span>
                </div>
              ) : (
                <PrintDocumentFooter
                  company={companyProfile}
                  printSettings={printSettings}
                  generatedBy={currentUser.userId}
                />
              )}
            </div>
          );

          return (
            <div className="space-y-4">
              <div className="no-print flex flex-wrap items-center justify-between gap-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded p-2.5 text-xs">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPrintCopyLayout('dual')}
                    className={`px-2.5 py-1 rounded border font-medium cursor-pointer ${
                      printCopyLayout === 'dual'
                        ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                        : 'border-neutral-300 dark:border-neutral-700'
                    }`}
                  >
                    2-Copy A4 (Customer + Office Copy)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrintCopyLayout('single')}
                    className={`px-2.5 py-1 rounded border font-medium cursor-pointer ${
                      printCopyLayout === 'single'
                        ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                        : 'border-neutral-300 dark:border-neutral-700'
                    }`}
                  >
                    Single Detailed Copy
                  </button>
                </div>
                <Button size="sm" variant="primary" onClick={() => window.print()} icon={<Printer className="h-3.5 w-3.5" />}>
                  Print A4 Acknowledgement
                </Button>
              </div>

              {printCopyLayout === 'dual' ? (
                <div className="mun-print-sheet mun-dual-copy-sheet p-4 sm:p-5 bg-white text-neutral-950 rounded border border-neutral-300 space-y-3">
                  {renderAckCopy('CUSTOMER COPY', true)}
                  <div className="mun-cut-divider flex items-center gap-2 text-[10px] font-mono text-neutral-500 select-none">
                    <span className="flex-1 border-t border-dashed border-neutral-400" />
                    <span>✂ CUT HERE · CUSTOMER COPY ABOVE / OFFICE COPY BELOW ✂</span>
                    <span className="flex-1 border-t border-dashed border-neutral-400" />
                  </div>
                  {renderAckCopy('OFFICE COPY', true)}
                </div>
              ) : (
                <div className="mun-print-sheet p-6 sm:p-8 border-2 border-neutral-950 rounded bg-white text-neutral-950 text-xs space-y-5">
                  <PrintDocumentHeader
                    company={companyProfile}
                    documentTitle="APPLICATION ACKNOWLEDGEMENT"
                    documentSubtitle="Official Customer Copy (Internal Staff Notes Excluded)"
                    referenceNo={app.applicationNo}
                    secondaryRefLabel={
                      receiptNumbersSummary
                        ? `Receipt: ${receiptNumbersSummary} · ${app.status}`
                        : `Status: ${app.status}`
                    }
                    dateValue={app.submissionDate || app.createdAt}
                    financialYear={app.financialYear}
                    includeLogo={printSettings.includeLogo}
                    rightBadgeText="CUSTOMER COPY"
                  />
                  {renderAckCopy('CUSTOMER COPY', false)}
                </div>
              )}

              <div className="flex justify-end no-print">
                <Button size="sm" variant="primary" onClick={() => window.print()} icon={<Printer className="h-3.5 w-3.5" />}>
                  Print A4 Acknowledgement
                </Button>
              </div>
            </div>
          );
        })()}
      </div>
      <CscReceiptPrintModal
        isOpen={Boolean(pvcInvoicePreview)}
        receiptPayload={pvcInvoicePreview}
        onClose={() => setPvcInvoicePreview(null)}
      />
    </Modal>
  );
};
