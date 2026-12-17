import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearFormDraft,
  loadFormDraft,
  saveFormDraft,
} from '../../utils/formDraftStorage';
import {
  AlertTriangle,
  Archive,
  CalendarPlus,
  CheckCircle2,
  Clock,
  Edit3,
  FileText,
  IndianRupee,
  Printer,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  UserCheck,
} from 'lucide-react';
import {
  ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES,
  AnnapurnaCaseRecord,
  AnnapurnaCaseReference,
  AnnapurnaFollowUpTask,
  AnnapurnaModuleSettings,
  AnnapurnaReferenceStatus,
  AnnapurnaRoleKey,
  CASE_MANAGEMENT_RATION_CATEGORIES,
  CASE_MANAGEMENT_RATION_CATEGORY_LABELS,
  CaseManagementRationCategory,
  RationCardCategory,
  filterSelectableAnnapurnaPortalDepartments,
  formatPortalScopeLabel,
} from '../../../shared/annapurnaTypes';
import { formatTime12h } from '../../../shared/appointmentHelpers';
import {
  annapurnaApi,
  AnnapurnaDayScheduleResponse,
  saveAnnapurnaCaseToFirestore,
  subscribeAnnapurnaFollowUpSlotsLive,
} from '../../services/annapurnaFirestore';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { formatDateIST, formatINR, getTodayIsoIST } from '../../services/formatters';
import { API_SYNC_TOPICS, subscribeApiResource } from '../../services/realtimeApiSync';
import { SecurityApiError } from '../../services/securityApi';
import { UserProfile } from '../../modules/types';
import {
  BlockAreaType,
  getBlockMunicipalityDropdownOptions,
  resolveBlockMunicipalityDisplay,
  useBlockMunicipalityMaster,
} from '../../services/blockMunicipalityApi';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { StatusText } from '../StatusText';

interface AnnapurnaCaseDossierModalProps {
  caseItem: AnnapurnaCaseRecord;
  settings: AnnapurnaModuleSettings;
  currentUser: UserProfile;
  onClose: () => void;
  onCaseUpdated: (updated: AnnapurnaCaseRecord) => void;
  onGlobalRefresh: () => Promise<void>;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

function formatDateTime12hIST(iso?: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const datePart = formatDateIST(dt);
  const timePart = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(dt);
  return `${datePart} ${timePart} IST`;
}

export const AnnapurnaCaseDossierModal: React.FC<AnnapurnaCaseDossierModalProps> = ({
  caseItem,
  settings,
  currentUser,
  onClose,
  onCaseUpdated,
  onGlobalRefresh,
  onShowToast,
}) => {
  const roleKey = currentUser.role as AnnapurnaRoleKey;
  const hasPerm = useCallback(
    (k: keyof AnnapurnaModuleSettings['permissionMatrix']) =>
      (settings.permissionMatrix[k] || []).includes(roleKey),
    [roleKey, settings.permissionMatrix]
  );

  const canEdit = hasPerm('editCase') && !caseItem.isArchived;
  const canApprove = hasPerm('approveStatus');
  const canCreateRef = hasPerm('createReference') && !caseItem.isArchived;
  const canFollowUp = hasPerm('createFollowUp') && !caseItem.isArchived;
  const canArchive = hasPerm('archiveCase') && !caseItem.isArchived;
  const canBookAppt = hasPerm('bookAppointment') && !caseItem.isArchived;
  const canViewFamily = hasPerm('viewFamilyDetails');

  const [subTab, setSubTab] = useState<'overview' | 'references' | 'followups' | 'audit'>('overview');

  // Sync Customer Snapshot
  const [syncingProfile, setSyncingProfile] = useState(false);

  const { records: blockMasterRecords } = useBlockMunicipalityMaster();
  const resolvedCaseBlock = useMemo(
    () => resolveBlockMunicipalityDisplay(blockMasterRecords, caseItem),
    [blockMasterRecords, caseItem]
  );

  // Edit Fees & Case Details
  const [editServiceCharge, setEditServiceCharge] = useState(
    caseItem.serviceCharge !== null && caseItem.serviceCharge !== undefined
      ? String(caseItem.serviceCharge)
      : ''
  );
  const [editGovtFee, setEditGovtFee] = useState(
    caseItem.govtFee !== null && caseItem.govtFee !== undefined
      ? String(caseItem.govtFee)
      : ''
  );
  const [feeChangeReason, setFeeChangeReason] = useState('');
  const [editGuardianName, setEditGuardianName] = useState(caseItem.guardianName || '');
  const [editHeadOfFamily, setEditHeadOfFamily] = useState(caseItem.headOfFamilyName || '');
  const [editRationCardCategory, setEditRationCardCategory] = useState<RationCardCategory>(
    caseItem.rationCardCategory || 'PHH'
  );
  const [editPortalRefNo, setEditPortalRefNo] = useState(caseItem.portalClaimRefNo || '');
  const [editAreaType, setEditAreaType] = useState<'' | BlockAreaType>(
    resolvedCaseBlock.areaType || ''
  );
  const [editBlockId, setEditBlockId] = useState<string>(resolvedCaseBlock.blockMunicipalityId || '');
  const [editBlockName, setEditBlockName] = useState<string>(
    resolvedCaseBlock.blockMunicipality || ''
  );
  const [editRemarks, setEditRemarks] = useState(caseItem.remarks || '');
  const [savingEdit, setSavingEdit] = useState(false);

  // Status Transition & Confirmation Guard
  const activeStatuses = useMemo(
    () => settings.statuses.filter((s) => s.active && !s.archivedAt),
    [settings.statuses]
  );
  const isTerminal = caseItem.status === 'Disposed / Closed' || caseItem.status === 'Completed';
  const isRejected = caseItem.status === 'Rejected';
  const [nextStatus, setNextStatus] = useState<string>(
    activeStatuses[0]?.label || caseItem.status
  );
  const [statusReason, setStatusReason] = useState('');
  const [savingStatus, setSavingStatus] = useState(false);
  const [confirmTargetStatus, setConfirmTargetStatus] = useState<string | null>(null);

  // Re-appeal Form (only when Rejected)
  const activeDepts = useMemo(
    () => filterSelectableAnnapurnaPortalDepartments(settings.departments),
    [settings.departments]
  );
  const [reappealDept, setReappealDept] = useState(activeDepts[0]?.code || 'CMO');
  const [reappealMethod, setReappealMethod] = useState(activeDepts[0]?.contactMethods[0] || '');
  const [reappealOtherOpt, setReappealOtherOpt] = useState(activeDepts[0]?.otherSubOptions?.[0] || '');
  const [reappealRefNo, setReappealRefNo] = useState('');
  const [reappealFilingDate, setReappealFilingDate] = useState(() => getTodayIsoIST());
  const [reappealInterval, setReappealInterval] = useState(
    activeDepts[0]?.defaultFollowUpIntervalDays !== null && activeDepts[0]?.defaultFollowUpIntervalDays !== undefined
      ? String(activeDepts[0].defaultFollowUpIntervalDays)
      : ''
  );
  const [reappealRemarks, setReappealRemarks] = useState('');
  const [savingReappeal, setSavingReappeal] = useState(false);

  // References
  const [references, setReferences] = useState<AnnapurnaCaseReference[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(false);
  const [refDeptCode, setRefDeptCode] = useState(activeDepts[0]?.code || 'CMO');
  const [refMethod, setRefMethod] = useState(activeDepts[0]?.contactMethods[0] || '');
  const [refOtherOpt, setRefOtherOpt] = useState(activeDepts[0]?.otherSubOptions?.[0] || '');
  const [refNumber, setRefNumber] = useState('');
  const [refFilingDate, setRefFilingDate] = useState(() => getTodayIsoIST());
  const [refInterval, setRefInterval] = useState(
    activeDepts[0]?.defaultFollowUpIntervalDays !== null && activeDepts[0]?.defaultFollowUpIntervalDays !== undefined
      ? String(activeDepts[0].defaultFollowUpIntervalDays)
      : ''
  );
  const [refRemarks, setRefRemarks] = useState('');
  const [savingRef, setSavingRef] = useState(false);

  // Follow-ups & Optional Appointment Booking
  const [caseFollowUps, setCaseFollowUps] = useState<AnnapurnaFollowUpTask[]>([]);
  const [fupStartDate, setFupStartDate] = useState(() => getTodayIsoIST());
  const [fupInterval, setFupInterval] = useState('7');
  const [fupRefId, setFupRefId] = useState('');
  const [fupNotes, setFupNotes] = useState('');
  const [savingFup, setSavingFup] = useState(false);

  // Optional Appointment Slot Picker (12h AM/PM)
  const [apptOpen, setApptOpen] = useState(false);
  const [apptDate, setApptDate] = useState(() => getTodayIsoIST());
  const [slotsData, setSlotsData] = useState<AnnapurnaDayScheduleResponse | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [selectedSlotTime, setSelectedSlotTime] = useState('');
  const [apptFollowUpId, setApptFollowUpId] = useState('');
  const [apptRemarks, setApptRemarks] = useState('');
  const [apptAdvanceBookingReason, setApptAdvanceBookingReason] = useState('');
  const [apptAllocatePending, setApptAllocatePending] = useState(false);
  const [apptNotifyCustomer, setApptNotifyCustomer] = useState(false);
  const [apptSmsConsent, setApptSmsConsent] = useState(Boolean(caseItem.smsConsentGranted));
  const [apptWaConsent, setApptWaConsent] = useState(Boolean(caseItem.whatsappConsentGranted));
  const [bookingAppt, setBookingAppt] = useState(false);

  // Soft-Archive Modal
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveReason, setArchiveReason] = useState('');
  const [archiving, setArchiving] = useState(false);

  const onShowToastRef = useRef(onShowToast);
  useEffect(() => {
    onShowToastRef.current = onShowToast;
  }, [onShowToast]);

  const syncedCaseIdRef = useRef<string | null>(null);
  const dirtyEditRef = useRef(false);
  const lastApptKeyRef = useRef<string>('');
  const caseDraftKey = `annapurna_dossier_${caseItem.caseId}`;

  useEffect(() => {
    const isNewCase = syncedCaseIdRef.current !== caseItem.caseId;
    if (isNewCase) {
      syncedCaseIdRef.current = caseItem.caseId;
      dirtyEditRef.current = false;
      const draft = loadFormDraft<{
        editServiceCharge?: string;
        editGovtFee?: string;
        feeChangeReason?: string;
        editGuardianName?: string;
        editHeadOfFamily?: string;
        editRationCardCategory?: RationCardCategory;
        editPortalRefNo?: string;
        editRemarks?: string;
      }>(caseDraftKey);
      if (draft) {
        dirtyEditRef.current = true;
        setEditServiceCharge(
          draft.editServiceCharge ??
            (caseItem.serviceCharge !== null && caseItem.serviceCharge !== undefined
              ? String(caseItem.serviceCharge)
              : '')
        );
        setEditGovtFee(
          draft.editGovtFee ??
            (caseItem.govtFee !== null && caseItem.govtFee !== undefined
              ? String(caseItem.govtFee)
              : '')
        );
        setFeeChangeReason(draft.feeChangeReason ?? '');
        setEditGuardianName(draft.editGuardianName ?? (caseItem.guardianName || ''));
        setEditHeadOfFamily(draft.editHeadOfFamily ?? (caseItem.headOfFamilyName || ''));
        setEditRationCardCategory(draft.editRationCardCategory ?? (caseItem.rationCardCategory || 'PHH'));
        setEditPortalRefNo(draft.editPortalRefNo ?? (caseItem.portalClaimRefNo || ''));
        setEditRemarks(draft.editRemarks ?? (caseItem.remarks || ''));
        setApptSmsConsent(Boolean(caseItem.smsConsentGranted));
        setApptWaConsent(Boolean(caseItem.whatsappConsentGranted));
        return;
      }
    } else if (dirtyEditRef.current) {
      // Preserve in-progress user edits while background Firestore snapshots update case metadata
      setApptSmsConsent(Boolean(caseItem.smsConsentGranted));
      setApptWaConsent(Boolean(caseItem.whatsappConsentGranted));
      return;
    }

    setEditServiceCharge(
      caseItem.serviceCharge !== null && caseItem.serviceCharge !== undefined
        ? String(caseItem.serviceCharge)
        : ''
    );
    setEditGovtFee(
      caseItem.govtFee !== null && caseItem.govtFee !== undefined
        ? String(caseItem.govtFee)
        : ''
    );
    setEditGuardianName(caseItem.guardianName || '');
    setEditHeadOfFamily(caseItem.headOfFamilyName || '');
    setEditRationCardCategory(caseItem.rationCardCategory || 'PHH');
    setEditPortalRefNo(caseItem.portalClaimRefNo || '');
    setEditRemarks(caseItem.remarks || '');
    setApptSmsConsent(Boolean(caseItem.smsConsentGranted));
    setApptWaConsent(Boolean(caseItem.whatsappConsentGranted));
  }, [caseItem, caseDraftKey]);

  const persistDossierDraft = useCallback(
    (overrides?: Partial<{
      editServiceCharge: string;
      editGovtFee: string;
      feeChangeReason: string;
      editGuardianName: string;
      editHeadOfFamily: string;
      editRationCardCategory: RationCardCategory;
      editPortalRefNo: string;
      editRemarks: string;
    }>) => {
      dirtyEditRef.current = true;
      saveFormDraft(caseDraftKey, {
        editServiceCharge,
        editGovtFee,
        feeChangeReason,
        editGuardianName,
        editHeadOfFamily,
        editRationCardCategory,
        editPortalRefNo,
        editRemarks,
        ...overrides,
      });
    },
    [
      caseDraftKey,
      editServiceCharge,
      editGovtFee,
      feeChangeReason,
      editGuardianName,
      editHeadOfFamily,
      editRationCardCategory,
      editPortalRefNo,
      editRemarks,
    ]
  );

  const loadAuxData = useCallback(async () => {
    setLoadingRefs(true);
    try {
      const [refsRes, fupsRes] = await Promise.all([
        annapurnaApi.listReferences(caseItem.caseId),
        annapurnaApi.listFollowUps(caseItem.caseId),
      ]);
      setReferences(refsRes.data || []);
      setCaseFollowUps(fupsRes.data?.all || []);
    } catch {
      // Non-fatal
    } finally {
      setLoadingRefs(false);
    }
  }, [caseItem.caseId]);

  useEffect(() => {
    void loadAuxData();
  }, [loadAuxData]);

  useEffect(() => {
    if (!apptOpen) return;
    let active = true;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const refreshSlots = (isInitial: boolean) => {
      if (isInitial) setLoadingSlots(true);
      annapurnaApi
        .getSlots(apptDate)
        .then((res) => {
          if (!active) return;
          setSlotsData(res.data);
          setSelectedSlotTime((prev) => {
            if (!prev) return '';
            const matched = (res.data.slots || []).find((s) => s.slotStartTime === prev);
            const capacity = Math.max(
              1,
              Number(matched?.capacity ?? matched?.maxCustomersPerSlot ?? 1) || 1
            );
            const isAvail =
              matched &&
              !res.data.isClosed &&
              res.data.isWorkingDay &&
              !res.data.isPastDate &&
              (res.data.remainingCapacity ?? 0) > 0 &&
              matched.status === 'AVAILABLE' &&
              !matched.isFull &&
              !matched.isLocked &&
              (matched.bookedCount ?? 0) < capacity;
            if (!isAvail) {
              onShowToastRef.current(
                'info',
                'Selected Slot Just Got Full',
                'The slot you selected just reached capacity. Please choose another available slot.'
              );
              return '';
            }
            return prev;
          });
        })
        .catch((err) => {
          if (active && isInitial) {
            onShowToastRef.current('error', 'Failed to load slots', extractFriendlyErrorMessage(err));
          }
        })
        .finally(() => {
          if (active && isInitial) setLoadingSlots(false);
        });
    };

    const nextApptKey = `${apptOpen}:${apptDate}`;
    if (lastApptKeyRef.current !== nextApptKey) {
      lastApptKeyRef.current = nextApptKey;
      setSelectedSlotTime('');
    }
    refreshSlots(true);

    const triggerLive = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => refreshSlots(false), 150);
    };

    const unsubApi = subscribeApiResource<number>(
      [API_SYNC_TOPICS.appointments, API_SYNC_TOPICS.annapurna, API_SYNC_TOPICS.masterSettings],
      async () => Date.now(),
      () => triggerLive(),
      () => {},
      { immediate: false, pollIntervalMs: 5_000 }
    );
    const unsubLive = subscribeAnnapurnaFollowUpSlotsLive(apptDate, triggerLive);

    return () => {
      active = false;
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubApi();
      unsubLive();
    };
  }, [apptOpen, apptDate]);

  const selectedRefDept = useMemo(
    () => activeDepts.find((d) => d.code === refDeptCode) || activeDepts[0],
    [activeDepts, refDeptCode]
  );
  const selectedReappealDept = useMemo(
    () => activeDepts.find((d) => d.code === reappealDept) || activeDepts[0],
    [activeDepts, reappealDept]
  );

  const handleDeptChange = (code: string, mode: 'ref' | 'reappeal') => {
    const dept = activeDepts.find((d) => d.code === code);
    if (!dept) return;
    if (mode === 'ref') {
      setRefDeptCode(dept.code);
      setRefMethod(dept.contactMethods[0] || '');
      setRefOtherOpt(dept.otherSubOptions?.[0] || '');
      setRefInterval(
        dept.defaultFollowUpIntervalDays !== null && dept.defaultFollowUpIntervalDays !== undefined
          ? String(dept.defaultFollowUpIntervalDays)
          : ''
      );
    } else {
      setReappealDept(dept.code);
      setReappealMethod(dept.contactMethods[0] || '');
      setReappealOtherOpt(dept.otherSubOptions?.[0] || '');
      setReappealInterval(
        dept.defaultFollowUpIntervalDays !== null && dept.defaultFollowUpIntervalDays !== undefined
          ? String(dept.defaultFollowUpIntervalDays)
          : ''
      );
    }
  };

  const handleSyncCustomer = async () => {
    setSyncingProfile(true);
    try {
      const res = await annapurnaApi.syncCustomerSnapshot(caseItem.caseId);
      await saveAnnapurnaCaseToFirestore(res.data);
      onCaseUpdated(res.data);
      onShowToast('success', 'Customer Snapshot Synced', `Latest profile details synced to ${caseItem.caseId}.`);
    } catch (err) {
      onShowToast('error', 'Profile Sync Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSyncingProfile(false);
    }
  };

  const handleSaveDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    const sc = editServiceCharge.trim() === '' ? null : Number(editServiceCharge);
    const gf = editGovtFee.trim() === '' ? null : Number(editGovtFee);
    if ((sc !== null && (!Number.isFinite(sc) || sc < 0)) || (gf !== null && (!Number.isFinite(gf) || gf < 0))) {
      onShowToast('error', 'Invalid Fee Amount', 'Fees cannot be negative.');
      return;
    }
    setSavingEdit(true);
    try {
      const res = await annapurnaApi.updateCase(caseItem.caseId, {
        serviceCharge: sc,
        govtFee: gf,
        feeChangeReason: feeChangeReason || undefined,
        guardianName: editGuardianName,
        headOfFamilyName: editHeadOfFamily,
        rationCardCategory: editRationCardCategory,
        portalClaimRefNo: editPortalRefNo,
        areaType: editAreaType || undefined,
        blockMunicipalityId: editBlockId || undefined,
        blockMunicipality: editBlockName || undefined,
        remarks: editRemarks,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      dirtyEditRef.current = false;
      clearFormDraft(caseDraftKey);
      onCaseUpdated(res.data);
      setFeeChangeReason('');
      onShowToast('success', 'Case Details Updated', `${caseItem.caseId} saved with audit log.`);
    } catch (err) {
      onShowToast('error', 'Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleToggleChecklist = async (key: string) => {
    if (!canEdit) return;
    const updatedChecklist = caseItem.documentsChecklist.map((item) =>
      item.key === key
        ? {
            ...item,
            verified: !item.verified,
            verifiedBy: !item.verified ? currentUser.userId : undefined,
            verifiedAt: !item.verified ? new Date().toISOString() : undefined,
          }
        : item
    );
    try {
      const res = await annapurnaApi.updateCase(caseItem.caseId, {
        documentsChecklist: updatedChecklist,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      onCaseUpdated(res.data);
    } catch (err) {
      onShowToast('error', 'Checklist Update Failed', extractFriendlyErrorMessage(err));
    }
  };

  const executeStatusTransition = async (targetLabel: string, confirmed: boolean) => {
    setSavingStatus(true);
    try {
      const res = await annapurnaApi.transitionStatus(caseItem.caseId, {
        nextStatus: targetLabel,
        remarks: statusReason,
        reason: statusReason,
        confirmed,
        requireConfirmStep: true,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      onCaseUpdated(res.data);
      setStatusReason('');
      setConfirmTargetStatus(null);
      onShowToast('success', 'Status Updated', `${caseItem.caseId} → ${res.data.status}`);
    } catch (err) {
      onShowToast('error', 'Status Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingStatus(false);
    }
  };

  const handleStatusSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cfg = activeStatuses.find((s) => s.label === nextStatus);
    const needsConfirm =
      nextStatus === 'Approved' ||
      nextStatus === 'Payment Released' ||
      Boolean(cfg?.requiresConfirmation);
    if (needsConfirm) {
      setConfirmTargetStatus(nextStatus);
      return;
    }
    void executeStatusTransition(nextStatus, true);
  };

  const handleReappeal = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingReappeal(true);
    try {
      const res = await annapurnaApi.reappealCase(caseItem.caseId, {
        departmentCode: reappealDept,
        contactMethod: reappealMethod,
        referenceNumber: reappealRefNo,
        otherOptionName: selectedReappealDept?.isOtherType ? reappealOtherOpt : undefined,
        filingDate: reappealFilingDate,
        followUpIntervalDays: reappealInterval.trim() === '' ? null : Number(reappealInterval),
        remarks: reappealRemarks,
      });
      await saveAnnapurnaCaseToFirestore(res.data.case);
      onCaseUpdated(res.data.case);
      await loadAuxData();
      await onGlobalRefresh();
      setReappealRefNo('');
      setReappealRemarks('');
      onShowToast('success', 'Re-appeal Submitted', `New Reference ${res.data.reference.referenceNumber} logged.`);
    } catch (err) {
      onShowToast('error', 'Re-appeal Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingReappeal(false);
    }
  };

  const handleAddReference = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRef(true);
    try {
      const res = await annapurnaApi.addReference(caseItem.caseId, {
        departmentCode: refDeptCode,
        contactMethod: refMethod,
        referenceNumber: refNumber,
        otherOptionName: selectedRefDept?.isOtherType ? refOtherOpt : undefined,
        filingDate: refFilingDate,
        followUpIntervalDays: refInterval.trim() === '' ? null : Number(refInterval),
        remarks: refRemarks,
      });
      setRefNumber('');
      setRefRemarks('');
      await loadAuxData();
      await onGlobalRefresh();
      onShowToast(
        'success',
        'Reference Added',
        `${res.data.reference.referenceNumber}${res.data.followUp ? ` · Next follow-up: ${formatDateIST(res.data.followUp.scheduledDate)}` : ''}`
      );
    } catch (err) {
      onShowToast('error', 'Failed to Add Reference', extractFriendlyErrorMessage(err));
    } finally {
      setSavingRef(false);
    }
  };

  const handleUpdateRefStatus = async (ref: AnnapurnaCaseReference, nextRefStatus: AnnapurnaReferenceStatus) => {
    try {
      await annapurnaApi.updateReference(caseItem.caseId, ref.referenceId, {
        status: nextRefStatus,
        note: `Marked ${nextRefStatus}`,
      });
      await loadAuxData();
      await onGlobalRefresh();
      onShowToast(
        'success',
        'Reference Updated',
        nextRefStatus === 'Closed'
          ? 'Reference closed & linked open follow-ups auto-closed.'
          : `Status changed to ${nextRefStatus}.`
      );
    } catch (err) {
      onShowToast('error', 'Reference Update Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleCreateFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingFup(true);
    try {
      const created = await annapurnaApi.createFollowUp({
        caseId: caseItem.caseId,
        referenceId: fupRefId || null,
        startingDate: fupStartDate,
        intervalDays: Math.max(0, Math.trunc(Number(fupInterval) || 0)),
        notes: fupNotes || 'Internal follow-up review',
      });
      setFupNotes('');
      await loadAuxData();
      await onGlobalRefresh();
      onShowToast(
        'success',
        'Follow-up Scheduled',
        `Scheduled on ${formatDateIST(created.data.scheduledDate)}${created.data.shiftReason ? ` (shifted from off/holiday)` : ''}`
      );
    } catch (err) {
      onShowToast('error', 'Follow-up Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingFup(false);
    }
  };

  const handleCompleteFollowUp = async (followUpId: string) => {
    try {
      await annapurnaApi.completeFollowUp(followUpId, 'Completed by staff');
      await loadAuxData();
      await onGlobalRefresh();
      onShowToast('success', 'Follow-up Completed', 'Task marked completed.');
    } catch (err) {
      onShowToast('error', 'Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleBookAppointment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSlotTime) {
      onShowToast('error', 'Select Slot', 'Please choose an available 12h AM/PM slot.');
      return;
    }
    if (
      slotsData?.isBeyondAdvanceWindow &&
      slotsData.canOverrideAdvanceBooking &&
      apptAdvanceBookingReason.trim().length < 3
    ) {
      onShowToast(
        'error',
        'Advance Booking Reason Required',
        `Enter a reason (minimum 3 characters) for bookings beyond ${slotsData.advanceBookingDays ?? 14} days.`
      );
      return;
    }
    setBookingAppt(true);
    try {
      const res = await annapurnaApi.bookAppointmentForCase(caseItem.caseId, {
        appointmentDate: apptDate,
        slotStartTime: selectedSlotTime,
        followUpId: apptFollowUpId || undefined,
        remarks: apptRemarks || undefined,
        smsConsent: apptSmsConsent,
        whatsappConsent: apptWaConsent,
        notifyCustomer: apptNotifyCustomer,
        ...(slotsData?.isBeyondAdvanceWindow && apptAdvanceBookingReason.trim()
          ? { advanceBookingReason: apptAdvanceBookingReason.trim() }
          : {}),
        ...(apptAllocatePending ? { allocatePendingFollowUp: true } : {}),
      });
      setApptOpen(false);
      setApptAllocatePending(false);
      setApptAdvanceBookingReason('');
      await loadAuxData();
      await onGlobalRefresh();
      onShowToast(
        'success',
        'Appointment Confirmed',
        `${res.data.appointmentId} (Token ${res.data.tokenNumber}) · ${res.data.slotLabelDisplay}`
      );
    } catch (err) {
      const slotConflictPayload =
        err instanceof SecurityApiError &&
        (err.status === 409 || err.code === 'SLOT_UNAVAILABLE') &&
        err.data &&
        typeof err.data === 'object'
          ? (err.data as { slotsData?: AnnapurnaDayScheduleResponse })
          : null;
      if (slotConflictPayload?.slotsData) {
        setSlotsData(slotConflictPayload.slotsData);
        setSelectedSlotTime('');
      }
      onShowToast(
        'error',
        slotConflictPayload ? 'This Slot Just Got Full!' : 'Booking Failed',
        extractFriendlyErrorMessage(err)
      );
    } finally {
      setBookingAppt(false);
    }
  };

  const handleArchiveCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (archiveReason.trim().length < 3) {
      onShowToast('error', 'Reason Required', 'Please provide an archive reason.');
      return;
    }
    setArchiving(true);
    try {
      const res = await annapurnaApi.archiveCase(caseItem.caseId, archiveReason.trim());
      await saveAnnapurnaCaseToFirestore(res.data);
      onCaseUpdated(res.data);
      setArchiveOpen(false);
      onClose();
      onShowToast('success', 'Case Soft-Archived', `${caseItem.caseId} archived (audit history preserved).`);
    } catch (err) {
      onShowToast('error', 'Archive Failed', extractFriendlyErrorMessage(err));
    } finally {
      setArchiving(false);
    }
  };

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={`Annapurna Case Dossier — ${caseItem.caseId}`}
      description={`Linked Customer: ${caseItem.customerId || 'Legacy Record'} · Created ${formatDateTime12hIST(caseItem.createdAt)}`}
      size="lg"
    >
      <div className="space-y-4 text-xs">
        {/* Manual Customer Profile Drift Prompt */}
        {caseItem.profileSyncAvailable && (
          <div className="p-3 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-amber-950 dark:text-amber-100">
            <div className="flex items-start gap-2">
              <UserCheck className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" />
              <div>
                <div className="font-semibold">
                  Profile আপডেট হয়েছে, Sync করবেন?
                </div>
                <div className="text-[11px] text-amber-800 dark:text-amber-300">
                  Changed Customer fields: {(caseItem.profileDiffFields || []).join(', ')}. Case snapshot is never auto-overwritten.
                </div>
              </div>
            </div>
            {canEdit && (
              <Button
                variant="primary"
                size="sm"
                loading={syncingProfile}
                onClick={() => void handleSyncCustomer()}
                icon={<RefreshCw className="h-3.5 w-3.5" />}
              >
                Sync Customer Snapshot
              </Button>
            )}
          </div>
        )}

        {/* Header Snapshot Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
          <div>
            <div className="text-neutral-500">Status</div>
            <div className="mt-0.5">
              <StatusText status={caseItem.status} />
            </div>
          </div>
          <div>
            <div className="text-neutral-500">Beneficiary &amp; Mobile</div>
            <div className="font-semibold mt-0.5">{caseItem.beneficiaryName}</div>
            <div className="font-mono text-[11px] text-neutral-500">{caseItem.mobile}</div>
          </div>
          <div>
            <div className="text-neutral-500">
              Ration Card {caseItem.rationCardRedacted ? '(Masked)' : ''}
            </div>
            <div className="font-mono font-semibold mt-0.5">
              {caseItem.rationCardNumber || 'Not Provided'} ({caseItem.rationCardCategory})
            </div>
            <div className="text-[11px] text-neutral-500 font-mono">
              Aadhaar: {caseItem.aadhaarMasked || 'Not recorded'}
            </div>
          </div>
          <div>
            <div className="text-neutral-500">CSC Charge + Govt Fee</div>
            <div className="font-mono font-semibold mt-0.5">
              {formatINR((caseItem.serviceCharge ?? 0) + (caseItem.govtFee ?? 0))}
            </div>
            <div className="text-[11px] text-neutral-500 font-mono">
              SC {caseItem.serviceCharge !== null ? formatINR(caseItem.serviceCharge) : 'Blank'} + Govt {caseItem.govtFee !== null ? formatINR(caseItem.govtFee) : 'Blank'}
            </div>
          </div>
        </div>

        {/* Sub-navigation Tabs */}
        <div className="flex flex-wrap gap-1 border-b border-neutral-200 dark:border-neutral-800 pb-2">
          {[
            { id: 'overview', label: 'Overview, Fees & Status' },
            { id: 'references', label: `References (${references.length})` },
            { id: 'followups', label: `Follow-ups & Appointments (${caseFollowUps.length})` },
            { id: 'audit', label: `Audit Trail (${caseItem.auditTrail.length})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as typeof subTab)}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                subTab === t.id
                  ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                  : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* SUB-TAB 1: OVERVIEW, EDIT, CHECKLIST, STATUS */}
        {subTab === 'overview' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-md border border-neutral-200 dark:border-neutral-800">
              <div>
                <span className="text-neutral-500">Address Snapshot:</span>{' '}
                <span className="font-medium">
                  {[
                    caseItem.village,
                    caseItem.wardNo,
                    resolvedCaseBlock.blockMunicipality,
                    caseItem.district,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  {caseItem.pinCode ? ` — ${caseItem.pinCode}` : ''}
                  {caseItem.country ? `, ${caseItem.country}` : ''}
                </span>
              </div>
              {canViewFamily && (
                <div>
                  <span className="text-neutral-500">Guardian / Head of Family:</span>{' '}
                  <span className="font-medium">
                    {caseItem.guardianName || '—'} / HOF: {caseItem.headOfFamilyName || '—'}
                  </span>
                </div>
              )}
              {(caseItem.whatsapp || caseItem.panMasked) && (
                <div>
                  <span className="text-neutral-500">WhatsApp / PAN (Masked):</span>{' '}
                  <span className="font-mono font-medium">
                    {caseItem.whatsapp || '—'}
                    {caseItem.panMasked ? ` · PAN: ${caseItem.panMasked}` : ''}
                  </span>
                </div>
              )}
              <div>
                <span className="text-neutral-500">Portal / Dept References:</span>{' '}
                {Array.isArray(caseItem.portalReferences) && caseItem.portalReferences.length > 0 ? (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {caseItem.portalReferences.map((pr, idx) => (
                      <div
                        key={`${pr.scope}-${pr.refNo}-${idx}`}
                        className="inline-flex flex-col gap-0.5 px-2 py-1 rounded bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 text-[11px]"
                      >
                        <div className="font-mono font-semibold flex items-center gap-1.5">
                          <span>
                            {formatPortalScopeLabel(pr.scope, settings.departments)}
                            {pr.refNo ? `: ${pr.refNo}` : ''}
                          </span>
                          {pr.mailStatus && (
                            <span className="px-1 py-0.2 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 text-[10px]">
                              {pr.mailStatus}
                            </span>
                          )}
                        </div>
                        {(pr.recipientEmail || pr.mailSubject || pr.mailSentAt) && (
                          <div className="text-[10px] text-neutral-600 dark:text-neutral-400">
                            {[
                              pr.recipientEmail ? `To: ${pr.recipientEmail}` : '',
                              pr.mailSubject ? `Subject: ${pr.mailSubject}` : '',
                              pr.mailSentAt ? `Logged: ${formatDateTime12hIST(pr.mailSentAt)}` : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <span className="font-mono font-semibold">
                    {caseItem.portalClaimRefNo
                      ? `${formatPortalScopeLabel(
                          caseItem.portalClaimDepartmentCode || 'CITIZEN_PORTAL',
                          settings.departments
                        )}: ${caseItem.portalClaimRefNo}`
                      : '—'}
                  </span>
                )}
              </div>
              <div>
                <span className="text-neutral-500">Next Follow-up Date (Reminder):</span>{' '}
                <span className="font-mono font-semibold">
                  {caseItem.followUpDate || caseItem.nextFollowUpDate
                    ? formatDateIST(caseItem.followUpDate || caseItem.nextFollowUpDate)
                    : '—'}
                  {caseItem.followUpIntervalDays !== null && caseItem.followUpIntervalDays !== undefined
                    ? ` (${caseItem.followUpIntervalDays}d)`
                    : ''}
                </span>
              </div>
              <div>
                <span className="text-neutral-500">Follow-up Appointment / Slot Booking:</span>{' '}
                {caseItem.followUpSlotStatus === 'CONFIRMED' && caseItem.followUpAppointmentId ? (
                  <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                    Confirmed ·{' '}
                    {formatDateIST(
                      caseItem.scheduledDate || caseItem.followUpDate || caseItem.nextFollowUpDate
                    )}{' '}
                    · {caseItem.followUpSlotLabel || 'Scheduled'} IST ({caseItem.followUpAppointmentId})
                  </span>
                ) : caseItem.followUpSlotStatus === 'PENDING_SLOT_ALLOCATION' ? (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-amber-700 dark:text-amber-300">
                      Pending Slot Allocation (No appointment booked)
                    </span>
                    {canBookAppt && (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          setApptFollowUpId(caseFollowUps.find((f) => f.status === 'Open')?.followUpId || '');
                          setApptDate(
                            caseItem.scheduledDate ||
                              caseItem.followUpDate ||
                              caseItem.nextFollowUpDate ||
                              getTodayIsoIST()
                          );
                          setApptAllocatePending(true);
                          setApptAdvanceBookingReason('');
                          setApptOpen(true);
                        }}
                      >
                        Allocate slot
                      </Button>
                    )}
                  </span>
                ) : (caseItem.linkedAppointmentIds || []).length > 0 ? (
                  <span className="font-mono font-semibold">
                    Linked Appointment: {(caseItem.linkedAppointmentIds || []).join(', ')}
                  </span>
                ) : (
                  <span className="text-neutral-500">No appointment booked</span>
                )}
              </div>
              <div>
                <span className="text-neutral-500">Communication Consent:</span>{' '}
                <span className="font-mono">
                  SMS: {caseItem.smsConsentGranted ? 'Granted' : 'No'} · WhatsApp:{' '}
                  {caseItem.whatsappConsentGranted ? 'Granted' : 'No'}
                </span>
              </div>
            </div>

            {/* Edit Case Fees / Guardian / Remarks */}
            {canEdit && (
              <form
                onSubmit={handleSaveDetails}
                className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 space-y-3"
              >
                <div className="font-semibold flex items-center gap-1.5">
                  <Edit3 className="h-3.5 w-3.5 text-blue-700" />
                  <span>Edit Case Details, CSC/Govt Fees &amp; Remarks (Audited)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium mb-1">Father / Spouse / Guardian</label>
                    <input
                      value={editGuardianName}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditGuardianName(val);
                        persistDossierDraft({ editGuardianName: val });
                      }}
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Head of Family Name</label>
                    <input
                      value={editHeadOfFamily}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditHeadOfFamily(val);
                        persistDossierDraft({ editHeadOfFamily: val });
                      }}
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Ration Card Category</label>
                    <select
                      aria-label="Edit Ration Card Category"
                      value={editRationCardCategory}
                      onChange={(e) => {
                        const val = e.target.value as RationCardCategory;
                        setEditRationCardCategory(val);
                        persistDossierDraft({ editRationCardCategory: val });
                      }}
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      {!CASE_MANAGEMENT_RATION_CATEGORIES.includes(
                        caseItem.rationCardCategory as CaseManagementRationCategory
                      ) && (
                        <option value={caseItem.rationCardCategory}>
                          {caseItem.rationCardCategory} (Legacy)
                        </option>
                      )}
                      {CASE_MANAGEMENT_RATION_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {CASE_MANAGEMENT_RATION_CATEGORY_LABELS[cat]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Citizen Portal Claim / Ref No</label>
                    <input
                      value={editPortalRefNo}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditPortalRefNo(val);
                        persistDossierDraft({ editPortalRefNo: val });
                      }}
                      className="w-full h-8 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">CSC Service Charge (₹)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={editServiceCharge}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditServiceCharge(val);
                        persistDossierDraft({ editServiceCharge: val });
                      }}
                      placeholder="Optional"
                      className="w-full h-8 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Government Fee (₹)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={editGovtFee}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditGovtFee(val);
                        persistDossierDraft({ editGovtFee: val });
                      }}
                      placeholder="Optional / 0"
                      className="w-full h-8 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Fee Edit Reason (if changed)</label>
                    <input
                      value={feeChangeReason}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFeeChangeReason(val);
                        persistDossierDraft({ feeChangeReason: val });
                      }}
                      placeholder="Audit note for fee change"
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Area Type</label>
                    <select
                      aria-label="Edit Case Area Type"
                      value={editAreaType}
                      onChange={(e) => {
                        const nextArea = e.target.value as '' | BlockAreaType;
                        dirtyEditRef.current = true;
                        setEditAreaType(nextArea);
                        setEditBlockId('');
                        setEditBlockName('');
                      }}
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      <option value="">Select Area Type</option>
                      <option value="Rural">Rural (Block)</option>
                      <option value="Urban">Urban (Municipality)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Block / Municipality</label>
                    {(() => {
                      const caseBlockOptions = getBlockMunicipalityDropdownOptions(
                        blockMasterRecords,
                        editAreaType,
                        { id: editBlockId, name: editBlockName }
                      );
                      const selectedValue =
                        caseBlockOptions.find((opt) => opt.id === editBlockId)?.id ||
                        caseBlockOptions.find(
                          (opt) =>
                            editBlockName &&
                            opt.name.toLowerCase() === editBlockName.trim().toLowerCase()
                        )?.id ||
                        '';
                      return (
                        <select
                          aria-label="Edit Case Block / Municipality"
                          disabled={!editAreaType && caseBlockOptions.length === 0}
                          value={selectedValue}
                          onChange={(e) => {
                            const chosen = caseBlockOptions.find((opt) => opt.id === e.target.value);
                            dirtyEditRef.current = true;
                            if (chosen?.areaType) setEditAreaType(chosen.areaType);
                            setEditBlockId(chosen && !chosen.isLegacyUnmatched ? chosen.id : '');
                            setEditBlockName(chosen?.name || '');
                          }}
                          className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded disabled:opacity-60"
                        >
                          <option value="">
                            {editAreaType ? 'Select Block / Municipality' : 'Select Area Type first'}
                          </option>
                          {caseBlockOptions.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      );
                    })()}
                  </div>
                </div>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <label className="block font-medium mb-1">Remarks (History Tracked)</label>
                    <input
                      value={editRemarks}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditRemarks(val);
                        persistDossierDraft({ editRemarks: val });
                      }}
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <Button type="submit" variant="outline" size="sm" loading={savingEdit} icon={<IndianRupee className="h-3.5 w-3.5" />}>
                    Save Case Updates
                  </Button>
                </div>
              </form>
            )}

            {/* Verification Checklist */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 space-y-2">
              <div className="font-semibold flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                <span>Document Verification Checklist</span>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {caseItem.documentsChecklist.map((doc) => (
                  <label key={doc.key} className="py-1.5 flex items-center justify-between gap-2 cursor-pointer">
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={doc.verified}
                        onChange={() => void handleToggleChecklist(doc.key)}
                        className="h-3.5 w-3.5 accent-blue-700"
                      />
                      <span>
                        {doc.label}
                        {doc.required && <span className="text-red-600 ml-0.5">*</span>}
                      </span>
                    </span>
                    <span className="font-mono text-[11px] text-neutral-500">
                      {doc.verified ? `Verified (${doc.verifiedBy || 'Staff'})` : 'Pending'}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {/* Workflow Status Transition OR Terminal Lock OR Re-appeal */}
            {isTerminal ? (
              <div className="p-3 rounded-md bg-neutral-100 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200">
                <strong>Terminal Status ({caseItem.status}):</strong> Once Disposed / Closed, status cannot be reverted.
              </div>
            ) : isRejected ? (
              <form
                onSubmit={handleReappeal}
                className="border border-red-200 dark:border-red-900 bg-red-50/50 dark:bg-red-950/20 rounded-md p-3.5 space-y-3"
              >
                <div className="font-semibold text-red-700 dark:text-red-300 flex items-center gap-1.5">
                  <RotateCcw className="h-4 w-4" />
                  <span>Case Rejected — Re-appeal Only (Creates New Reference Record)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block font-medium mb-1">Department *</label>
                    <select
                      value={reappealDept}
                      onChange={(e) => handleDeptChange(e.target.value, 'reappeal')}
                      className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      {activeDepts.map((d) => (
                        <option key={d.code} value={d.code}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Contact Method *</label>
                    <select
                      value={reappealMethod}
                      onChange={(e) => setReappealMethod(e.target.value)}
                      className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      {(selectedReappealDept?.contactMethods || []).map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>
                  {selectedReappealDept?.isOtherType && (
                    <div>
                      <label className="block font-medium mb-1">&ldquo;Other&rdquo; Option *</label>
                      <select
                        value={reappealOtherOpt}
                        onChange={(e) => setReappealOtherOpt(e.target.value)}
                        className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                      >
                        {(selectedReappealDept.otherSubOptions || []).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div>
                    <label className="block font-medium mb-1">Re-appeal Reference No *</label>
                    <input
                      required
                      value={reappealRefNo}
                      onChange={(e) => setReappealRefNo(e.target.value)}
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Filing Date *</label>
                    <input
                      type="date"
                      required
                      value={reappealFilingDate}
                      onChange={(e) => setReappealFilingDate(e.target.value)}
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Follow-up Interval (Days)</label>
                    <input
                      type="number"
                      min="0"
                      value={reappealInterval}
                      onChange={(e) => setReappealInterval(e.target.value)}
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <input
                    required
                    value={reappealRemarks}
                    onChange={(e) => setReappealRemarks(e.target.value)}
                    placeholder="Re-appeal grounds & remarks..."
                    className="flex-1 min-w-[200px] h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                  <Button type="submit" variant="primary" size="sm" loading={savingReappeal}>
                    Submit Re-appeal Reference
                  </Button>
                </div>
              </form>
            ) : (
              canEdit && (
                <form
                  onSubmit={handleStatusSubmit}
                  className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 space-y-2.5"
                >
                  <div className="font-semibold flex items-center gap-1.5">
                    <ShieldAlert className="h-4 w-4 text-blue-700" />
                    <span>Application Workflow Status</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
                    <div>
                      <label className="block font-medium mb-1">Next Status</label>
                      <select
                        value={nextStatus}
                        onChange={(e) => setNextStatus(e.target.value)}
                        className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                      >
                        {activeStatuses.map((st) => {
                          const needsApproval =
                            ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES.has(st.label as never) ||
                            Boolean(st.requiresApprovalPermission);
                          const disabled = needsApproval && !canApprove;
                          return (
                            <option key={st.code} value={st.label} disabled={disabled}>
                              {st.label}
                              {disabled ? ' (Approval Permission Required)' : ''}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium mb-1">
                        Remarks / Reason {nextStatus === 'Rejected' ? '*' : ''}
                      </label>
                      <input
                        value={statusReason}
                        onChange={(e) => setStatusReason(e.target.value)}
                        placeholder="Decision note..."
                        className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                      />
                    </div>
                    <Button type="submit" variant="primary" size="sm" loading={savingStatus}>
                      Update Status
                    </Button>
                  </div>
                </form>
              )
            )}
          </div>
        )}

        {/* SUB-TAB 2: MULTIPLE INDEPENDENT REFERENCES */}
        {subTab === 'references' && (
          <div className="space-y-4">
            {canCreateRef && (
              <form
                onSubmit={handleAddReference}
                className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 space-y-3"
              >
                <div className="font-semibold flex items-center gap-1.5">
                  <FileText className="h-4 w-4 text-blue-700" />
                  <span>Add Independent Reference Record (Never Overwrites Existing References)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block font-medium mb-1">Department *</label>
                    <select
                      value={refDeptCode}
                      onChange={(e) => handleDeptChange(e.target.value, 'ref')}
                      className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      {activeDepts.map((d) => (
                        <option key={d.code} value={d.code}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Contact Method *</label>
                    <select
                      value={refMethod}
                      onChange={(e) => setRefMethod(e.target.value)}
                      className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      {(selectedRefDept?.contactMethods || []).map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>
                  {selectedRefDept?.isOtherType && (
                    <div>
                      <label className="block font-medium mb-1">&ldquo;Other&rdquo; Sub-option *</label>
                      <select
                        value={refOtherOpt}
                        onChange={(e) => setRefOtherOpt(e.target.value)}
                        className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                      >
                        {(selectedRefDept.otherSubOptions || []).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div>
                    <label className="block font-medium mb-1">Unique Reference Number *</label>
                    <input
                      required
                      value={refNumber}
                      onChange={(e) => setRefNumber(e.target.value)}
                      placeholder="Unique per department"
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Filing Date (IST) *</label>
                    <input
                      type="date"
                      required
                      value={refFilingDate}
                      onChange={(e) => setRefFilingDate(e.target.value)}
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Follow-up Interval (Days)</label>
                    <input
                      type="number"
                      min="0"
                      value={refInterval}
                      onChange={(e) => setRefInterval(e.target.value)}
                      placeholder="Auto from Dept"
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <input
                    value={refRemarks}
                    onChange={(e) => setRefRemarks(e.target.value)}
                    placeholder="Department submission remarks..."
                    className="flex-1 min-w-[200px] h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                  />
                  <Button type="submit" variant="primary" size="sm" loading={savingRef}>
                    Add Reference &amp; Schedule Follow-up
                  </Button>
                </div>
              </form>
            )}

            {loadingRefs ? (
              <div className="text-neutral-500">Loading references...</div>
            ) : references.length === 0 ? (
              <div className="p-4 text-center text-neutral-500 border border-dashed border-neutral-200 dark:border-neutral-800 rounded">
                No Department References logged yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {references.map((r) => (
                  <div
                    key={r.referenceId}
                    className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-mono font-bold text-neutral-950 dark:text-white">
                          {r.referenceNumber}
                        </span>{' '}
                        · <span className="font-semibold">{r.departmentName}</span>
                        {r.otherOptionName ? ` (${r.otherOptionName})` : ''} · {r.contactMethod}
                        {r.isReappeal && (
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px]">
                            Re-appeal
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusText status={r.status} />
                        {canEdit && r.status !== 'Closed' && (
                          <select
                            value={r.status}
                            onChange={(e) =>
                              void handleUpdateRefStatus(r, e.target.value as AnnapurnaReferenceStatus)
                            }
                            className="h-7 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded text-[11px]"
                          >
                            <option value="Open">Open</option>
                            <option value="In Progress">In Progress</option>
                            <option value="Pending Response">Pending Response</option>
                            <option value="Closed">Close (Auto-closes Follow-ups)</option>
                          </select>
                        )}
                      </div>
                    </div>
                    <div className="text-[11px] text-neutral-500 flex flex-wrap gap-3">
                      <span>Filed: {formatDateIST(r.filingDate)}</span>
                      <span>
                        Next Follow-up: {r.nextFollowUpDate ? formatDateIST(r.nextFollowUpDate) : '—'}
                      </span>
                      {r.remarks && <span>Remarks: {r.remarks}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* SUB-TAB 3: INTERNAL FOLLOW-UPS & OPTIONAL APPOINTMENT */}
        {subTab === 'followups' && (
          <div className="space-y-4">
            {canFollowUp && (
              <form
                onSubmit={handleCreateFollowUp}
                className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 space-y-2.5"
              >
                <div className="font-semibold flex items-center gap-1.5">
                  <Clock className="h-4 w-4 text-blue-700" />
                  <span>Add Internal Follow-up Task (Auto-shifts from Weekly Off / Holiday / Closure)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end">
                  <div>
                    <label className="block font-medium mb-1">Starting Date *</label>
                    <input
                      type="date"
                      required
                      value={fupStartDate}
                      onChange={(e) => setFupStartDate(e.target.value)}
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Interval (Calendar Days)</label>
                    <input
                      type="number"
                      min="0"
                      required
                      value={fupInterval}
                      onChange={(e) => setFupInterval(e.target.value)}
                      className="w-full h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Link Reference (Optional)</label>
                    <select
                      value={fupRefId}
                      onChange={(e) => setFupRefId(e.target.value)}
                      className="w-full h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    >
                      <option value="">General Case Follow-up</option>
                      {references
                        .filter((r) => r.status !== 'Closed')
                        .map((r) => (
                          <option key={r.referenceId} value={r.referenceId}>
                            {r.departmentName} — {r.referenceNumber}
                          </option>
                        ))}
                    </select>
                  </div>
                  <Button type="submit" variant="primary" size="sm" loading={savingFup}>
                    Schedule Follow-up
                  </Button>
                </div>
                <input
                  value={fupNotes}
                  onChange={(e) => setFupNotes(e.target.value)}
                  placeholder="Internal staff action note (does NOT book customer appointment automatically)..."
                  className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
              </form>
            )}

            <div className="divide-y divide-neutral-100 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-md">
              {caseFollowUps.length === 0 ? (
                <div className="p-4 text-center text-neutral-500">No follow-ups recorded for this case.</div>
              ) : (
                caseFollowUps.map((f) => (
                  <div key={f.followUpId} className="p-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold">
                        Due {formatDateIST(f.scheduledDate)} · <StatusText status={f.status} />
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        {f.notes}
                        {f.shiftReason ? ` · Shifted (${f.shiftReason})` : ''}
                        {f.linkedAppointmentId ? ` · Appointment: ${f.linkedAppointmentId}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {f.status === 'Open' && canFollowUp && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void handleCompleteFollowUp(f.followUpId)}
                          >
                            Mark Done
                          </Button>
                          {canBookAppt && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                setApptFollowUpId(f.followUpId);
                                setApptDate(f.scheduledDate);
                                setApptOpen(true);
                              }}
                              icon={<CalendarPlus className="h-3.5 w-3.5" />}
                            >
                              Book Visit Slot
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {canBookAppt && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-md bg-blue-50/60 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-900">
                <div>
                  <div className="font-semibold text-blue-950 dark:text-blue-200">
                    {caseItem.followUpSlotStatus === 'PENDING_SLOT_ALLOCATION'
                      ? 'Pending Follow-up Slot Allocation'
                      : 'Optional Customer Visit Appointment'}
                  </div>
                  <div className="text-[11px] text-blue-800 dark:text-blue-300">
                    {caseItem.followUpSlotStatus === 'PENDING_SLOT_ALLOCATION'
                      ? `Follow-up date ${formatDateIST(caseItem.scheduledDate || caseItem.followUpDate || caseItem.nextFollowUpDate)} has no confirmed appointment yet. Allocate a slot now.`
                      : 'Follow-ups stay internal unless staff manually books a 15-min slot using the ERP Scheduler.'}
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    if (caseItem.followUpSlotStatus === 'PENDING_SLOT_ALLOCATION') {
                      setApptFollowUpId(caseFollowUps.find((f) => f.status === 'Open')?.followUpId || '');
                      setApptDate(
                        caseItem.scheduledDate ||
                          caseItem.followUpDate ||
                          caseItem.nextFollowUpDate ||
                          getTodayIsoIST()
                      );
                      setApptAllocatePending(true);
                    } else {
                      setApptFollowUpId('');
                      setApptAllocatePending(false);
                    }
                    setApptAdvanceBookingReason('');
                    setApptOpen(true);
                  }}
                  icon={<CalendarPlus className="h-3.5 w-3.5" />}
                >
                  {caseItem.followUpSlotStatus === 'PENDING_SLOT_ALLOCATION'
                    ? 'Allocate slot'
                    : 'Book Optional Appointment'}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* SUB-TAB 4: CASE AUDIT TRAIL */}
        {subTab === 'audit' && (
          <div className="border border-neutral-200 dark:border-neutral-800 rounded-md divide-y divide-neutral-100 dark:divide-neutral-800 max-h-72 overflow-y-auto">
            {caseItem.auditTrail.map((a, idx) => (
              <div key={`${a.timestamp}-${idx}`} className="p-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-semibold">{a.action}</span>
                  {a.fromStatus || a.toStatus ? ` (${a.fromStatus || '—'} → ${a.toStatus || '—'})` : ''} —{' '}
                  <span>{a.note || a.reason || ''}</span>
                </div>
                <div className="font-mono text-[11px] text-neutral-500">
                  {a.actorUserId} ({a.actorRole}) · {formatDateTime12hIST(a.timestamp)}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Footer Actions (NO DELETE — SOFT ARCHIVE ONLY) */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
          <div className="flex items-center gap-2">
            {canArchive && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setArchiveOpen(true)}
                icon={<Archive className="h-3.5 w-3.5 text-amber-600" />}
              >
                Soft-Archive Case
              </Button>
            )}
            {caseItem.isArchived && (
              <span className="text-amber-700 font-semibold">
                Archived on {formatDateTime12hIST(caseItem.archivedAt)} ({caseItem.archiveReason})
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                window.print();
                onShowToast('info', 'Print Ready', `Prepared dossier summary for ${caseItem.caseId}.`);
              }}
              icon={<Printer className="h-3.5 w-3.5" />}
            >
              Print Dossier
            </Button>
            <Button variant="secondary" size="sm" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      </div>

      {/* Confirmation Guard Modal (NO window.confirm) */}
      {confirmTargetStatus && (
        <Modal
          isOpen={true}
          onClose={() => setConfirmTargetStatus(null)}
          title={`Confirm Status Change → ${confirmTargetStatus}`}
          description={`Please verify all eligibility & portal documents before moving ${caseItem.caseId} to ${confirmTargetStatus}.`}
          size="sm"
        >
          <div className="space-y-4 text-xs">
            <div className="p-3 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
              <span>
                You are about to mark <strong>{caseItem.caseId}</strong> ({caseItem.beneficiaryName}) as{' '}
                <strong>{confirmTargetStatus}</strong>. This action will be permanently recorded in the Audit Log.
              </span>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirmTargetStatus(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={savingStatus}
                onClick={() => void executeStatusTransition(confirmTargetStatus, true)}
              >
                Confirm {confirmTargetStatus}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Optional Appointment Slot Picker Modal (12h AM/PM) */}
      {apptOpen && (
        <Modal
          isOpen={true}
          onClose={() => setApptOpen(false)}
          title={`Book Appointment — ${caseItem.caseId}`}
          description={`Reads live ERP Scheduler Settings & Annapurna Holiday Rules (12-hour AM/PM IST slots).`}
          size="md"
        >
          <form onSubmit={handleBookAppointment} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium mb-1">Appointment Date (IST) *</label>
                <input
                  type="date"
                  required
                  value={apptDate}
                  onChange={(e) => setApptDate(e.target.value)}
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              {slotsData && (
                <div className="p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
                  <div className="text-neutral-500">Day Summary</div>
                  <div className="font-mono font-semibold">
                    {slotsData.isClosed
                      ? `Closed (${slotsData.closedReason})`
                      : `${slotsData.startTimeDisplay} – ${slotsData.endTimeDisplay}`}
                  </div>
                  <div className="text-[11px] font-mono text-neutral-500">
                    Slots: {slotsData.totalGeneratedSlots} · Remaining Cap: {slotsData.remainingCapacity ?? 0}/{slotsData.dailyCapacity}
                  </div>
                </div>
              )}
            </div>

            {slotsData?.capacityMismatchWarning && (
              <div className="p-2.5 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{slotsData.capacityMismatchWarning}</span>
              </div>
            )}

            <div>
              <label className="block font-medium mb-1">Select Available Slot (Tiffin Break Excluded) *</label>
              {loadingSlots ? (
                <div className="text-neutral-500">Loading slots...</div>
              ) : !slotsData || slotsData.isClosed || !(slotsData.slots || []).length ? (
                <div className="p-3 rounded border border-red-200 bg-red-50 text-red-700">
                  No bookable slots on {formatDateIST(apptDate)} ({slotsData?.closedReason || 'Closed'}).
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-44 overflow-y-auto p-1">
                  {(slotsData.slots || []).map((sl) => {
                    const capacity = Math.max(
                      1,
                      Number(sl.capacity ?? sl.maxCustomersPerSlot ?? 1) || 1
                    );
                    const available =
                      !slotsData.isClosed &&
                      slotsData.isWorkingDay &&
                      !slotsData.isPastDate &&
                      (slotsData.remainingCapacity ?? 0) > 0 &&
                      sl.status === 'AVAILABLE' &&
                      !sl.isFull &&
                      !sl.isLocked &&
                      (sl.bookedCount ?? 0) < capacity;
                    const chosen = selectedSlotTime === sl.slotStartTime;
                    const statusLabel = available
                      ? 'AVAILABLE'
                      : sl.status === 'CLOSED'
                        ? 'CLOSED'
                        : sl.status === 'PAST'
                          ? 'PAST'
                          : 'FULL / BOOKED';
                    return (
                      <button
                        key={sl.slotStartTime}
                        type="button"
                        disabled={!available}
                        onClick={() => setSelectedSlotTime(sl.slotStartTime)}
                        className={`p-2 rounded border text-left font-mono transition-colors ${
                          chosen
                            ? 'bg-blue-900 text-white border-blue-900'
                            : available
                              ? 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-700 hover:border-blue-600 cursor-pointer'
                              : 'bg-neutral-100 dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800 text-neutral-400 cursor-not-allowed'
                        }`}
                      >
                        <div className="font-semibold text-[11px]">
                          {formatTime12h(sl.slotStartTime)}
                        </div>
                        <div className="text-[10px] opacity-80">
                          {statusLabel} ({sl.bookedCount}/{capacity})
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-4 p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={apptSmsConsent}
                  onChange={(e) => setApptSmsConsent(e.target.checked)}
                />
                <span>SMS Consent</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={apptWaConsent}
                  onChange={(e) => setApptWaConsent(e.target.checked)}
                />
                <span>WhatsApp Consent</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={apptNotifyCustomer}
                  onChange={(e) => setApptNotifyCustomer(e.target.checked)}
                />
                <span>Queue Confirmation Notification (requires consent)</span>
              </label>
            </div>

            {slotsData?.isBeyondAdvanceWindow && !slotsData.canOverrideAdvanceBooking && (
              <div className="p-2.5 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200">
                Slots beyond {slotsData.advanceBookingDays ?? 14} days need advance booking permission.
              </div>
            )}

            {slotsData?.isBeyondAdvanceWindow && slotsData.canOverrideAdvanceBooking && (
              <div>
                <label className="block font-medium mb-1">
                  Advance Booking Reason * (beyond {slotsData.advanceBookingDays ?? 14}d limit)
                </label>
                <input
                  required
                  value={apptAdvanceBookingReason}
                  onChange={(e) => setApptAdvanceBookingReason(e.target.value)}
                  placeholder="Provide reason for booking beyond advance limit..."
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
            )}

            <input
              value={apptRemarks}
              onChange={(e) => setApptRemarks(e.target.value)}
              placeholder="Appointment visit remarks (optional)..."
              className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            />

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setApptOpen(false);
                  setApptAllocatePending(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm" loading={bookingAppt} disabled={!selectedSlotTime}>
                Confirm Appointment
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Soft-Archive Modal (No Hard Delete) */}
      {archiveOpen && (
        <Modal
          isOpen={true}
          onClose={() => setArchiveOpen(false)}
          title={`Soft-Archive Case ${caseItem.caseId}`}
          description="Records are never permanently deleted; soft-archiving preserves all Audit Logs and Financial History."
          size="sm"
        >
          <form onSubmit={handleArchiveCase} className="space-y-3 text-xs">
            <div>
              <label className="block font-medium mb-1">Archive Reason *</label>
              <textarea
                required
                rows={3}
                value={archiveReason}
                onChange={(e) => setArchiveReason(e.target.value)}
                placeholder="Explain why this case record is being archived..."
                className="w-full p-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setArchiveOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" size="sm" loading={archiving}>
                Archive Case
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </Modal>
  );
};
