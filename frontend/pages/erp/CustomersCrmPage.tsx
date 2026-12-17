import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  FilePlus2,
  GitMerge,
  IndianRupee,
  Lock,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  User,
  UserCheck,
  UserMinus,
  Users,
} from 'lucide-react';
import {
  CustomerSegment,
  ErpApplicationItem,
  ErpCustomerItem,
  ErpPaymentItem,
  ErpRefundItem,
  PaymentCorrectionItem,
  UserProfile,
} from '../../modules/types';
import {
  computeCustomerBalanceSummary,
  formatPaymentStatusLabel,
} from '../../../shared/paymentLedger';
import { erpApi } from '../../services/erpApi';
import {
  BlockAreaType,
  getBlockMunicipalityDropdownOptions,
  getWardDropdownOptions,
  parseWardNumberValue,
  resolveBlockMunicipalityDisplay,
  useBlockMunicipalityMaster,
  useWardMaster,
} from '../../services/blockMunicipalityApi';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { MobileNumberInput } from '../../components/MobileNumberInput';
import { CustomerAvatar } from '../../components/CustomerAvatar';
import { CustomerPhotoCapture, SelectedCustomerPhoto } from '../../components/CustomerPhotoCapture';
import {
  buildCustomerCardData,
  CustomerIdCardPreview,
} from '../../components/CustomerIdCard';
import { DataTable, TableColumn } from '../../components/DataTable';
import { formatCurrency, paginateArray } from '../../services/apiClient';
import { formatDateIST, formatIndianMobile } from '../../services/formatters';
import {
  auth,
  extractFriendlyErrorMessage,
  hasVerifiedFirebaseUser,
  waitForFirebaseAuthReady,
} from '../../services/firebase';

import {
  applyPermanentOtpConsentLock,
  CANONICAL_CONSENT_DEFINITIONS,
  computeCustomerSummaryMetrics,
  detectDuplicateCustomers,
  DuplicateCustomerGroup,
  filterCustomers,
  isCustomerArchived,
  isCustomerOtpConsentLocked,
  isVerifiedCustomerRecord,
  mergeCustomerLists,
  mergeTwoCustomerRecordsMonotonic,
  normalizeCustomerRecord,
} from '../../services/customerCrmHelpers';
import {
  findCachedCustomer,
  loadCachedCustomers,
  loadCachedCustomerTombstones,
  markCustomerTombstoned,
  reconcileTombstonesFromServer,
  untombstoneCustomerIds,
  upsertCachedCustomer,
  upsertCachedCustomers,
} from '../../services/customerLocalCache';
import {
  deleteCustomerFromFirestore,
  ensureFirestoreUniqueCustomerAllocation,
  fetchCustomerFromFirestoreServer,
  recoverAllCustomersFromCloud,
  relinkCustomerRecordsInFirestore,
  saveCustomerToFirestore,
  saveCustomersBatchToFirestore,
  saveNewCustomerToFirestore,
  subscribeCustomerByIdFromFirestore,
  subscribeCustomersFromFirestore,
} from '../../services/customerFirestore';
import {
  uploadCustomerPhotoToStorage,
} from '../../services/customerPhotoStorage';
import {
  classifyCustomerRegistrationError,
  recoverCustomerReservationAfterUncertainError,
} from '../../services/customerReservationRecovery';
import {
  isSafeRemotePhotoUrl,
  resolveCustomerPhotoCandidate,
  sanitizeAadhaarInput,
  sanitizeMobileInput,
  sanitizePanInput,
  sanitizePinCodeInput,
  validateAadhaarNumber,
  validateCustomerPhotoFile,
  validateFullName,
  validateMobileNumber,
  validatePanNumber,
  validatePinCode,
  validateVillage,
} from '../../utils/customerValidation';
import {
  useCloudSync,
} from '../../services/cloudSync';
import { subscribeApplicationsFromFirestore, subscribePaymentsFromFirestore } from '../../services/erpFirestore';
import { clearFormDraft, loadFormDraft, saveFormDraft } from '../../utils/formDraftStorage';

interface CustomersCrmPageProps {
  currentUser: UserProfile;
  initialCustomerId?: string | null;
  onConsumeInitialCustomer?: () => void;
  onStartApplicationForCustomer: (customerId: string) => void;
  onOpenApplicationBill?: (appNo: string) => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const CONSENT_LABELS: Array<{ key: string; label: string }> = CANONICAL_CONSENT_DEFINITIONS.map(
  (def) => ({ key: def.category, label: def.label })
);

const createDefaultConsentsState = (): Record<string, boolean> => ({
  SMS_CONSENT: true,
  WHATSAPP_CONSENT: true,
  STATUS_UPDATE_CONSENT: true,
  PAYMENT_REMINDER_CONSENT: true,
  SERVICE_NOTIFICATION_CONSENT: true,
  PROMOTIONAL_CONSENT: true,
  DATA_PRIVACY_CONSENT: true,
});

export const CustomersCrmPage: React.FC<CustomersCrmPageProps> = ({
  currentUser,
  initialCustomerId = null,
  onConsumeInitialCustomer,
  onStartApplicationForCustomer,
  onOpenApplicationBill,
  onShowToast,
}) => {
  const [apiCustomers, setApiCustomers] = useState<ErpCustomerItem[]>([]);
  const [firestoreCustomers, setFirestoreCustomers] = useState<ErpCustomerItem[]>([]);
  const [cachedCustomers, setCachedCustomers] = useState<ErpCustomerItem[]>(() =>
    loadCachedCustomers()
  );
  const [optimisticCustomers, setOptimisticCustomers] = useState<ErpCustomerItem[]>([]);
  const [firestoreApps, setFirestoreApps] = useState<ErpApplicationItem[]>([]);
  const [firestorePayments, setFirestorePayments] = useState<ErpPaymentItem[]>([]);
  const [deletedCustomerIds, setDeletedCustomerIds] = useState<string[]>(() =>
    loadCachedCustomerTombstones()
  );
  const { records: blockMasterRecords } = useBlockMunicipalityMaster();
  const { wards: wardMasterRecords } = useWardMaster();
  const cloudSync = useCloudSync();
  const activeFirebaseUid =
    cloudSync.sessionUserId ||
    currentUser.firebaseUid ||
    currentUser.userId ||
    (hasVerifiedFirebaseUser() ? auth?.currentUser?.uid ?? null : null);
  const [loading, setLoading] = useState(() => loadCachedCustomers().length === 0);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [segmentFilter, setSegmentFilter] = useState('All');
  const [showArchived, setShowArchived] = useState(false);
  const [page, setPage] = useState(1);
  const fetchSeqRef = useRef(0);
  const hasAnyLoadedRef = useRef(loadCachedCustomers().length > 0);
  const [permanentDeleteTarget, setPermanentDeleteTarget] = useState<ErpCustomerItem | null>(null);
  const [deletingPermanent, setDeletingPermanent] = useState(false);
  const [recoveringCloud, setRecoveringCloud] = useState(false);

  // Registration modal
  const [createOpen, setCreateOpen] = useState(false);
  const [savingCustomer, setSavingCustomer] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [dupOverridePrompt, setDupOverridePrompt] = useState<string | null>(null);
  const [selectedPhoto, setSelectedPhoto] = useState<SelectedCustomerPhoto | null>(null);
  const [photoUploadProgress, setPhotoUploadProgress] = useState<number | null>(null);
  const [photoUploadStatus, setPhotoUploadStatus] = useState<string | null>(null);
  const onShowToastRef = useRef(onShowToast);
  onShowToastRef.current = onShowToast;
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [fieldNotices, setFieldNotices] = useState<Record<string, string>>({});
  const [reservedRegIds, setReservedRegIds] = useState<{ customerId: string; referenceNo: string } | null>(null);

  const [retryingPhotoUpload, setRetryingPhotoUpload] = useState(false);
  const [verifyingReservation, setVerifyingReservation] = useState(false);
  const [reservationRecovery, setReservationRecovery] = useState<{
    status: 'RECOVERED_RESERVED' | 'SAFE_RETRY' | 'VERIFY_FAILED';
    customerId?: string;
    referenceNo?: string;
    message: string;
  } | null>(null);
  const createdCustomerIdRef = useRef<string | null>(null);
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());
  const createAttemptSeqRef = useRef<number>(0);
  const correlationIdRef = useRef<string>(crypto.randomUUID());
  const [registrationSuccess, setRegistrationSuccess] = useState<{
    customer: ErpCustomerItem;
    customerId: string;
    referenceNo: string;
    photoDownloadURL?: string;
    photoFallbackDataUrl?: string;
    photoUploadPending?: boolean;
    photoUploadError?: string | null;
    pendingRetryPhoto?: SelectedCustomerPhoto | null;
  } | null>(null);
  const crmDraftKey = `crm_customer_register_${currentUser.userId || 'anon'}`;
  const defaultRegForm = {
    fullName: '',
    fatherOrHusbandName: '',
    dob: '',
    gender: 'Male' as 'Male' | 'Female' | 'Other',
    mobile: '',
    whatsapp: '',
    email: '',
    aadhaarNumber: '',
    panNumber: '',
    voterId: '',
    village: '',
    areaType: '' as '' | BlockAreaType,
    blockMunicipalityId: '',
    blockMunicipality: '',
    wardId: '',
    wardNo: '',
    postOffice: '',
    policeStation: '',
    district: 'Murshidabad',
    country: 'India',
    pinCode: '',
    presentAddress: '',
    sameAsPresent: true,
    sameAsMobile: true,
    permanentAddress: '',
    segment: 'Regular' as CustomerSegment,
    overrideDuplicateReason: '',
  };
  const [form, setForm] = useState(() => {
    const saved = loadFormDraft<typeof defaultRegForm>(crmDraftKey);
    return saved ? { ...defaultRegForm, ...saved } : defaultRegForm;
  });
  const [newConsents, setNewConsents] = useState<Record<string, boolean>>(createDefaultConsentsState);

  useEffect(() => {
    if (!createOpen || registrationSuccess) return;
    const hasDraft = Boolean(
      form.fullName.trim() ||
        form.fatherOrHusbandName.trim() ||
        form.mobile.trim() ||
        form.village.trim() ||
        form.aadhaarNumber.trim() ||
        form.panNumber.trim() ||
        form.presentAddress.trim()
    );
    if (!hasDraft) return;
    saveFormDraft(crmDraftKey, form);
  }, [createOpen, registrationSuccess, crmDraftKey, form]);

  // Customer 360 Profile modal
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileData, setProfileData] = useState<{
    customer: ErpCustomerItem;
    applications: ErpApplicationItem[];
    payments: ErpPaymentItem[];
    refunds?: ErpRefundItem[];
    paymentCorrections?: PaymentCorrectionItem[];
  } | null>(null);
  const [profileTab, setProfileTab] = useState<'overview' | 'timeline' | 'consents' | 'apps' | 'bills' | 'notes' | 'idcard'>('overview');
  const [billSearch, setBillSearch] = useState('');
  const [photoFallbackMap, setPhotoFallbackMap] = useState<Record<string, string>>({});
  const [profilePhotoDraft, setProfilePhotoDraft] = useState<SelectedCustomerPhoto | null>(null);
  const [savingProfilePhoto, setSavingProfilePhoto] = useState(false);
  const [profilePhotoUploadProgress, setProfilePhotoUploadProgress] = useState<number | null>(null);
  const [noteInput, setNoteInput] = useState('');
  const [noteType, setNoteType] = useState<'INTERNAL_NOTE' | 'FOLLOW_UP'>('INTERNAL_NOTE');
  const [followUpDate, setFollowUpDate] = useState('');
  const [otpChallenge, setOtpChallenge] = useState<{
    challengeId: string;
    sandboxOtpPreview?: string;
    newMobile: string;
    otpInput: string;
  } | null>(null);
  const [decryptedAadhaar, setDecryptedAadhaar] = useState<string | null>(null);

  // Bulk import & Admin merge
  const [bulkOpen, setBulkOpen] = useState(false);
  const [csvInput, setCsvInput] = useState('fullName,mobile,village,district,country\n');
  const [bulkPreview, setBulkPreview] = useState<Array<{
    rowNumber: number;
    fullName: string;
    mobile: string;
    village: string;
    valid: boolean;
    errors: string[];
  }> | null>(null);

  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergePrimary, setMergePrimary] = useState('');
  const [mergeDuplicate, setMergeDuplicate] = useState('');
  const [mergeDuplicates, setMergeDuplicates] = useState<string[]>([]);
  const [mergeFieldSelection, setMergeFieldSelection] = useState<{
    fullName: string;
    mobile: string;
    village: string;
    presentAddress: string;
    pinCode: string;
    district: string;
    segment: string;
    photoCustomerId: string;
  }>({
    fullName: '',
    mobile: '',
    village: '',
    presentAddress: '',
    pinCode: '',
    district: '',
    segment: '',
    photoCustomerId: '',
  });
  const [mergeReason, setMergeReason] = useState('');
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [togglingStatusId, setTogglingStatusId] = useState<string | null>(null);

  const [editOpen, setEditOpen] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editPhoto, setEditPhoto] = useState<SelectedCustomerPhoto | null>(null);
  const [editPhotoUploadProgress, setEditPhotoUploadProgress] = useState<number | null>(null);
  const [editPinError, setEditPinError] = useState<string | null>(null);
  const [editPinNotice, setEditPinNotice] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    customerId: '',
    fullName: '',
    fatherOrHusbandName: '',
    mobile: '',
    whatsapp: '',
    email: '',
    village: '',
    areaType: '' as '' | BlockAreaType,
    blockMunicipalityId: '',
    blockMunicipality: '',
    wardId: '',
    wardNo: '',
    district: 'Murshidabad',
    country: 'India',
    pinCode: '',
    presentAddress: '',
    segment: 'Regular' as CustomerSegment,
    status: 'Active' as 'Active' | 'Inactive' | 'Blocked',
  });

  const loadCustomers = useCallback(
    async (options?: { silent?: boolean }) => {
      const seq = ++fetchSeqRef.current;
      const silent = Boolean(options?.silent) || hasAnyLoadedRef.current;
      if (!silent) {
        setLoading(true);
      }
      try {
        const [res, tombRes] = await Promise.all([
          erpApi.listCustomers({ compact: true, includeDeleted: showArchived }),
          erpApi.getTombstones().catch(() => null),
        ]);
        if (seq !== fetchSeqRef.current) return;

        hasAnyLoadedRef.current = true;
        const serverTombstones = tombRes?.data?.deletedCustomerIds ?? [];
        const mergedTombstones = reconcileTombstonesFromServer(serverTombstones);
        setDeletedCustomerIds((prev) =>
          Array.from(new Set([...prev, ...mergedTombstones]))
        );
        const tombSet = new Set(mergedTombstones);

        const normalizedApi = res.data
          .map(normalizeCustomerRecord)
          .filter((c) => !tombSet.has(c.customerId));

        const nextCached = upsertCachedCustomers(normalizedApi, {
          deletedIds: mergedTombstones,
        });

        setApiCustomers(normalizedApi);
        setCachedCustomers(nextCached);
      } catch (err) {
        const fallbackCached = loadCachedCustomers();
        if (fallbackCached.length > 0) {
          setCachedCustomers(fallbackCached);
          hasAnyLoadedRef.current = true;
        } else if (!activeFirebaseUid) {
          onShowToastRef.current('error', 'Failed to load Customers', extractFriendlyErrorMessage(err));
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [activeFirebaseUid, showArchived]
  );

  useEffect(() => {
    void loadCustomers({ silent: false });
  }, [loadCustomers]);

  useEffect(() => {
    if (!activeFirebaseUid) {
      setFirestoreCustomers([]);
      setFirestoreApps([]);
      setFirestorePayments([]);
      return;
    }
    const accessOpts = {
      role: currentUser.role,
      status: currentUser.status,
      uid: activeFirebaseUid,
    };
    const unsubCust = subscribeCustomersFromFirestore(
      (docs) => {
        hasAnyLoadedRef.current = true;
        const normalizedDocs = docs.map(normalizeCustomerRecord);
        const verifiedActiveIds = normalizedDocs
          .filter((c) => !c.deletedAt && !c.isArchived && isVerifiedCustomerRecord(c))
          .map((c) => c.customerId);
        if (verifiedActiveIds.length > 0) {
          const updatedTombs = untombstoneCustomerIds(verifiedActiveIds);
          setDeletedCustomerIds(updatedTombs);
        }
        const nextCached = upsertCachedCustomers(normalizedDocs, {
          allowUntombstoneIds: verifiedActiveIds,
        });
        setCachedCustomers(nextCached);
        setFirestoreCustomers(normalizedDocs);
        setOptimisticCustomers((prev) =>
          prev.filter(
            (opt) => !normalizedDocs.some((fsDoc) => fsDoc.customerId === opt.customerId)
          )
        );
        setLoading(false);
      },
      (err) => {
        setLoading(false);
        onShowToastRef.current('error', 'Cloud Customer Sync Error', extractFriendlyErrorMessage(err));
      },
      {
        ...accessOpts,
        compact: true,
        includeDeleted: false,
      }
    );
    const unsubApps = subscribeApplicationsFromFirestore(
      (docs) => setFirestoreApps(docs),
      undefined,
      accessOpts
    );
    const unsubPays = subscribePaymentsFromFirestore(
      (docs) => setFirestorePayments(docs),
      undefined,
      accessOpts
    );
    return () => {
      unsubCust();
      unsubApps();
      unsubPays();
    };
  }, [activeFirebaseUid, currentUser.role, currentUser.status]);


  useEffect(() => {
    const handleCustomerCreated = (event: Event) => {
      const custom = event as CustomEvent<ErpCustomerItem>;
      const created = custom.detail;
      if (!created?.customerId) return;
      const normalized = upsertCachedCustomer(created, { allowUntombstone: true });
      hasAnyLoadedRef.current = true;
      setLoading(false);
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => [
        normalized,
        ...prev.filter((c) => c.customerId !== normalized.customerId),
      ]);
      setApiCustomers((prev) => [
        normalized,
        ...prev.filter((c) => c.customerId !== normalized.customerId),
      ]);
      if (activeFirebaseUid) {
        setFirestoreCustomers((prev) => [
          normalized,
          ...prev.filter((c) => c.customerId !== normalized.customerId),
        ]);
      }
    };
    const handleCustomersChanged = () => {
      setCachedCustomers(loadCachedCustomers());
      void loadCustomers({ silent: true });
    };
    window.addEventListener('mun:customer-created', handleCustomerCreated);
    window.addEventListener('mun:customers-changed', handleCustomersChanged);
    window.addEventListener('mun:applications-changed', handleCustomersChanged);
    window.addEventListener('mun:payments-changed', handleCustomersChanged);
    return () => {
      window.removeEventListener('mun:customer-created', handleCustomerCreated);
      window.removeEventListener('mun:customers-changed', handleCustomersChanged);
      window.removeEventListener('mun:applications-changed', handleCustomersChanged);
      window.removeEventListener('mun:payments-changed', handleCustomersChanged);
    };
  }, [activeFirebaseUid, loadCustomers]);

  const mergedCustomers = useMemo(
    () =>
      mergeCustomerLists({
        firestoreCustomers,
        apiCustomers,
        cachedCustomers,
        optimisticCustomers,
        deletedCustomerIds,
      }),
    [firestoreCustomers, apiCustomers, cachedCustomers, optimisticCustomers, deletedCustomerIds]
  );

  useEffect(() => {
    setProfileData((prev) => {
      if (!prev) return prev;
      const latest = mergedCustomers.find((c) => c.customerId === prev.customer.customerId);
      if (!latest) return prev;
      const monotonicCustomer = mergeTwoCustomerRecordsMonotonic(prev.customer, latest, true);
      return {
        ...prev,
        customer: monotonicCustomer,
      };
    });
    setRegistrationSuccess((prev) => {
      if (!prev) return prev;
      const latest = mergedCustomers.find((c) => c.customerId === prev.customerId);
      if (!latest) return prev;
      const monotonicCustomer = mergeTwoCustomerRecordsMonotonic(prev.customer, latest, true);
      return {
        ...prev,
        customer: monotonicCustomer,
        referenceNo: monotonicCustomer.referenceNo || prev.referenceNo,
        photoDownloadURL: resolveCustomerPhotoCandidate(monotonicCustomer) || prev.photoDownloadURL,
      };
    });
  }, [mergedCustomers]);

  const activeLiveCustomerId =
    profileData?.customer.customerId || registrationSuccess?.customerId || '';

  useEffect(() => {
    if (!activeFirebaseUid || !activeLiveCustomerId) return;
    return subscribeCustomerByIdFromFirestore(
      activeLiveCustomerId,
      (liveCustomer) => {
        if (!liveCustomer) return;
        const normalizedLive = normalizeCustomerRecord(liveCustomer);
        upsertCachedCustomer(normalizedLive);
        setFirestoreCustomers((prev) => {
          const exists = prev.some((c) => c.customerId === normalizedLive.customerId);
          return exists
            ? prev.map((c) =>
                c.customerId === normalizedLive.customerId
                  ? mergeTwoCustomerRecordsMonotonic(c, normalizedLive, true)
                  : c
              )
            : [normalizedLive, ...prev];
        });
        setProfileData((prev) =>
          prev && prev.customer.customerId === normalizedLive.customerId
            ? {
                ...prev,
                customer: mergeTwoCustomerRecordsMonotonic(prev.customer, normalizedLive, true),
              }
            : prev
        );
        setRegistrationSuccess((prev) => {
          if (!prev || prev.customerId !== normalizedLive.customerId) return prev;
          const mergedReg = mergeTwoCustomerRecordsMonotonic(prev.customer, normalizedLive, true);
          return {
            ...prev,
            customer: mergedReg,
            referenceNo: mergedReg.referenceNo || prev.referenceNo,
            photoDownloadURL: resolveCustomerPhotoCandidate(mergedReg) || prev.photoDownloadURL,
          };
        });
      },
      undefined,
      {
        role: currentUser.role,
        status: currentUser.status,
        uid: activeFirebaseUid,
      }
    );
  }, [activeFirebaseUid, activeLiveCustomerId, currentUser.role, currentUser.status]);

  const duplicateAnalysis = useMemo(
    () => detectDuplicateCustomers(mergedCustomers),
    [mergedCustomers]
  );

  const summaryMetrics = useMemo(
    () => computeCustomerSummaryMetrics(mergedCustomers, duplicateAnalysis),
    [mergedCustomers, duplicateAnalysis]
  );

  const customers = useMemo(
    () =>
      filterCustomers(mergedCustomers, {
        query,
        segment: segmentFilter,
        status: statusFilter,
        showArchived,
        duplicateIds: duplicateAnalysis.duplicateCustomerIds,
      }),
    [mergedCustomers, showArchived, statusFilter, segmentFilter, query, duplicateAnalysis.duplicateCustomerIds]
  );

  const nonArchivedMergePool = useMemo(
    () => mergedCustomers.filter((c) => !isCustomerArchived(c)),
    [mergedCustomers]
  );

  const initFieldSelectionFromPrimary = useCallback((primaryId: string) => {
    setMergeFieldSelection({
      fullName: primaryId,
      mobile: primaryId,
      village: primaryId,
      presentAddress: primaryId,
      pinCode: primaryId,
      district: primaryId,
      segment: primaryId,
      photoCustomerId: primaryId,
    });
  }, []);

  const loadDuplicateGroupIntoMerge = useCallback(
    (group: DuplicateCustomerGroup) => {
      const primaryId = group.suggestedPrimaryId || group.customers[0]?.customerId || '';
      const dups = group.customers
        .map((c) => c.customerId)
        .filter((id) => id && id !== primaryId);
      setMergePrimary(primaryId);
      setMergeDuplicates(dups);
      setMergeDuplicate('');
      setMergeReason(
        `Duplicate detected (${group.matchReasons.join(', ')})`
      );
      setMergeError(null);
      initFieldSelectionFromPrimary(primaryId);
      setMergeOpen(true);
    },
    [initFieldSelectionFromPrimary]
  );

  const handleRecoverVerifiedCustomers = async () => {
    setRecoveringCloud(true);
    try {
      const canManageRecovery =
        currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER';

      let recoveredCloudList: ErpCustomerItem[] = [];
      let recoveredFromAppsCount = 0;
      if (activeFirebaseUid) {
        const cloudRes = await recoverAllCustomersFromCloud({
          persistMissingToFirestore: canManageRecovery,
        });
        recoveredCloudList = cloudRes.customers.map(normalizeCustomerRecord);
        recoveredFromAppsCount = cloudRes.recoveredFromAppsCount;
      }

      const cachedNow = loadCachedCustomers();
      const combinedMap = new Map<string, ErpCustomerItem>();
      for (const c of [...cachedNow, ...apiCustomers, ...firestoreCustomers, ...recoveredCloudList]) {
        if (!c?.customerId) continue;
        const norm = normalizeCustomerRecord(c);
        const existing = combinedMap.get(norm.customerId);
        combinedMap.set(
          norm.customerId,
          existing ? mergeTwoCustomerRecordsMonotonic(existing, norm, true) : norm
        );
      }

      const allCombined = Array.from(combinedMap.values());
      const verifiedOrActiveIds = allCombined
        .filter((c) => !c.deletedAt && !c.isArchived && (isVerifiedCustomerRecord(c) || recoveredCloudList.some((r) => r.customerId === c.customerId)))
        .map((c) => c.customerId);

      const updatedTombstones = untombstoneCustomerIds(verifiedOrActiveIds);
      setDeletedCustomerIds(updatedTombstones);

      const nextCached = upsertCachedCustomers(allCombined, {
        allowUntombstoneIds: verifiedOrActiveIds,
      });
      setCachedCustomers(nextCached);
      if (recoveredCloudList.length > 0) {
        setFirestoreCustomers(recoveredCloudList);
      }

      const recoveryWarnings: string[] = [];
      if (canManageRecovery) {
        await erpApi.recoverVerifiedCustomers(verifiedOrActiveIds).catch((err) => {
          console.warn('[CustomersCRM] Server verified customer recovery warning:', err);
          recoveryWarnings.push(extractFriendlyErrorMessage(err, 'Verified recovery sync failed.'));
        });
      }

      const syncTargets = allCombined.filter((c) => !c.deletedAt && !c.isArchived);
      for (let i = 0; i < syncTargets.length; i += 200) {
        const batch = syncTargets.slice(i, i + 200).map((c) => ({
          ...c,
          ...(canManageRecovery ? { allowUntombstone: true } : {}),
        }));
        await erpApi.syncCustomers(batch).catch((err) => {
          console.warn('[CustomersCRM] Customer batch sync warning:', err);
          recoveryWarnings.push(extractFriendlyErrorMessage(err, 'Batch sync failed.'));
        });
      }

      await loadCustomers({ silent: true });
      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
      if (recoveryWarnings.length > 0) {
        onShowToast(
          'info',
          'Recovery Partial Sync Warning',
          recoveryWarnings[0]
        );
      }

      const verifiedCount = syncTargets.filter((c) => isVerifiedCustomerRecord(c)).length;
      if (!activeFirebaseUid && syncTargets.length === 0 && (cloudSync.status === 'error' || cloudSync.status === 'disabled')) {
        onShowToast(
          'error',
          'Cloud Auth Not Connected',
          cloudSync.errorMessage || 'Unable to verify cloud authentication or database connection. Check your credentials and retry.'
        );
      } else {
        onShowToast(
          'success',
          'Verified Customers Restored & Synced',
          `${verifiedCount} verified customer(s) (${syncTargets.length} total active${
            recoveredFromAppsCount > 0 ? `, ${recoveredFromAppsCount} recovered from applications` : ''
          }) synced from Cloud.`
        );
      }
    } catch (err) {
      onShowToast('error', 'Customer Recovery Failed', extractFriendlyErrorMessage(err));
    } finally {
      setRecoveringCloud(false);
    }
  };

  const handlePermanentDeleteCustomer = async () => {
    if (!permanentDeleteTarget) return;
    setDeletingPermanent(true);
    const target = permanentDeleteTarget;
    try {
      await erpApi.deleteCustomer(target.customerId).catch((apiErr) => {
        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
      });
      await deleteCustomerFromFirestore(target.customerId);
      markCustomerTombstoned(target.customerId);
      setDeletedCustomerIds((prev) => Array.from(new Set([...prev, target.customerId])));
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => prev.filter((c) => c.customerId !== target.customerId));
      setApiCustomers((prev) => prev.filter((c) => c.customerId !== target.customerId));
      setFirestoreCustomers((prev) => prev.filter((c) => c.customerId !== target.customerId));
      if (profileData?.customer.customerId === target.customerId) {
        setProfileData(null);
      }
      setPermanentDeleteTarget(null);
      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
      onShowToast('success', 'Customer Permanently Deleted', `${target.fullName} (${target.customerId}) removed permanently.`);
      await loadCustomers({ silent: true });
    } catch (err) {
      onShowToast('error', 'Permanent Delete Blocked', extractFriendlyErrorMessage(err));
    } finally {
      setDeletingPermanent(false);
    }
  };

  const openProfile = async (customerId: string) => {
    setProfileLoading(true);
    setDecryptedAadhaar(null);
    setProfileTab('overview');
    setBillSearch('');
    setProfilePhotoDraft(null);
    setProfilePhotoUploadProgress(null);
    try {
      const [apiRes, serverFsCustomer] = await Promise.all([
        erpApi.getCustomerProfile(customerId).catch(() => null),
        activeFirebaseUid ? fetchCustomerFromFirestoreServer(customerId).catch(() => null) : Promise.resolve(null),
      ]);
      const localFsCustomer =
        serverFsCustomer ||
        firestoreCustomers.find((c) => c.customerId === customerId) ||
        mergedCustomers.find((c) => c.customerId === customerId) ||
        customers.find((c) => c.customerId === customerId) ||
        findCachedCustomer(customerId) ||
        null;
      const resolvedCustomer =
        apiRes?.data.customer && localFsCustomer
          ? mergeTwoCustomerRecordsMonotonic(apiRes.data.customer, localFsCustomer, true)
          : localFsCustomer
            ? normalizeCustomerRecord(localFsCustomer)
            : apiRes?.data.customer
              ? normalizeCustomerRecord(apiRes.data.customer)
              : null;

      if (!resolvedCustomer) {
        throw new Error(`Customer ${customerId} not found in Firestore, local cache, or server memory.`);
      }

      if (!apiRes && !deletedCustomerIds.includes(resolvedCustomer.customerId)) {
        void erpApi.syncCustomers([resolvedCustomer]).catch((syncErr) => {
          console.warn('[CustomersCRM] Profile backfill sync warning:', syncErr);
          onShowToast(
            'info',
            'Profile Loaded From Cache',
            extractFriendlyErrorMessage(syncErr, 'Server sync could not be refreshed automatically.')
          );
        });
      }

      // Merge API + Firestore apps/payments for this customer so repeat visits always appear immediately
      const appMap = new Map<string, ErpApplicationItem>();
      for (const a of firestoreApps.filter((x) => x.customerId === customerId && !x.archivedAt)) {
        appMap.set(a.applicationNo, a);
      }
      for (const a of (apiRes?.data.applications ?? []).filter((x) => !x.archivedAt)) {
        const fsMatch = appMap.get(a.applicationNo);
        const fsTs = fsMatch ? Date.parse(fsMatch.updatedAt || fsMatch.createdAt || '') || 0 : 0;
        const apiTs = Date.parse(a.updatedAt || a.createdAt || '') || 0;
        if (!fsMatch || apiTs >= fsTs) appMap.set(a.applicationNo, a);
      }

      const payMap = new Map<string, ErpPaymentItem>();
      for (const p of firestorePayments.filter((x) => x.customerId === customerId)) {
        payMap.set(p.transactionId, p);
      }
      for (const p of apiRes?.data.payments ?? []) {
        payMap.set(p.transactionId, p);
      }

      setProfileData({
        customer: resolvedCustomer,
        applications: Array.from(appMap.values()).sort((a, b) =>
          (b.submissionDate || b.createdAt || '').localeCompare(a.submissionDate || a.createdAt || '')
        ),
        payments: Array.from(payMap.values()).sort((a, b) =>
          (b.recordedAt || '').localeCompare(a.recordedAt || '')
        ),
        refunds: apiRes?.data.refunds ?? [],
        paymentCorrections: apiRes?.data.paymentCorrections ?? [],
      });
    } catch (err) {
      onShowToast('error', 'Failed to inspect Customer', extractFriendlyErrorMessage(err));
    } finally {
      setProfileLoading(false);
    }
  };

  const openProfileRef = useRef(openProfile);
  openProfileRef.current = openProfile;
  const onConsumeInitialCustomerRef = useRef(onConsumeInitialCustomer);
  onConsumeInitialCustomerRef.current = onConsumeInitialCustomer;

  useEffect(() => {
    if (initialCustomerId) {
      void openProfileRef.current(initialCustomerId);
      onConsumeInitialCustomerRef.current?.();
    }
  }, [initialCustomerId]);

  const resetRegistrationForm = useCallback(() => {
    clearFormDraft(crmDraftKey);
    setForm({
      fullName: '',
      fatherOrHusbandName: '',
      dob: '',
      gender: 'Male',
      mobile: '',
      whatsapp: '',
      email: '',
      aadhaarNumber: '',
      panNumber: '',
      voterId: '',
      village: '',
      areaType: '',
      blockMunicipalityId: '',
      blockMunicipality: '',
      wardId: '',
      wardNo: '',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      country: 'India',
      pinCode: '',
      presentAddress: '',
      sameAsPresent: true,
      sameAsMobile: true,
      permanentAddress: '',
      segment: 'Regular',
      overrideDuplicateReason: '',
    });
    setSelectedPhoto(null);
    setPhotoUploadProgress(null);
    setPhotoUploadStatus(null);
    setFieldErrors({});
    setFieldNotices({});
    setCreateError(null);
    setDupOverridePrompt(null);
    setReservedRegIds(null);
    setReservationRecovery(null);
    createdCustomerIdRef.current = null;
    idempotencyKeyRef.current = crypto.randomUUID();
    createAttemptSeqRef.current = 0;
    correlationIdRef.current = crypto.randomUUID();
    setNewConsents(createDefaultConsentsState());
  }, [crmDraftKey]);


  const validateRegistrationForm = useCallback((): Record<string, string> => {
    const nextErrors: Record<string, string> = {};
    const nameErr = validateFullName(form.fullName);
    if (nameErr) nextErrors.fullName = nameErr;

    const mobileErr = validateMobileNumber(form.mobile, true);
    if (mobileErr) nextErrors.mobile = mobileErr;

    if (!form.sameAsMobile && form.whatsapp.trim().length > 0) {
      const waErr = validateMobileNumber(form.whatsapp, true);
      if (waErr) nextErrors.whatsapp = waErr;
    }

    const villageErr = validateVillage(form.village);
    if (villageErr) nextErrors.village = villageErr;

    const aadhaarErr = validateAadhaarNumber(form.aadhaarNumber, false);
    if (aadhaarErr) nextErrors.aadhaarNumber = aadhaarErr;

    const pinErr = validatePinCode(form.pinCode, false);
    if (pinErr) nextErrors.pinCode = pinErr;

    const panErr = validatePanNumber(form.panNumber, false);
    if (panErr) nextErrors.panNumber = panErr;

    if (selectedPhoto) {
      const photoErr = validateCustomerPhotoFile(selectedPhoto.file);
      if (photoErr) nextErrors.photo = photoErr;
    }

    return nextErrors;
  }, [form, selectedPhoto]);

  const hasFormValidationErrors = useMemo(() => {
    return Object.keys(validateRegistrationForm()).length > 0;
  }, [validateRegistrationForm]);

  const bindUploadedPhotoToCustomer = async (
    baseCustomer: ErpCustomerItem,
    photo: SelectedCustomerPhoto
  ): Promise<ErpCustomerItem> => {
    setPhotoUploadProgress(0);
    setPhotoUploadStatus('Uploading photograph via authenticated backend storage (0%)...');

    const uploadResult = await uploadCustomerPhotoToStorage({
      customerId: baseCustomer.customerId,
      file: photo.file,
      fileName: photo.fileName,
      onProgress: (pct) => {
        setPhotoUploadProgress(pct);
        setPhotoUploadStatus(
          pct >= 100
            ? 'Confirming uploaded photograph with server...'
            : `Uploading photograph via authenticated backend storage (${pct}%)...`
        );
      },
    });

    const verifiedAt = new Date().toISOString();
    const photoPatch: Partial<ErpCustomerItem> = {
      photoStoragePath: uploadResult.photoStoragePath,
      photoDownloadURL: uploadResult.photoDownloadURL,
      photoUrl: uploadResult.photoDownloadURL,
      photoNicVerified: true,
      photoNicVerifiedAt: verifiedAt,
      photoNicVerifiedBy: currentUser.userId,
    };

    const updatedRes = await erpApi.updateCustomer(baseCustomer.customerId, photoPatch);
    const mergedUpdated: ErpCustomerItem = {
      ...baseCustomer,
      ...updatedRes.data,
      ...photoPatch,
    };
    await saveCustomerToFirestore(mergedUpdated);
    const updatedCustomer = upsertCachedCustomer(
      normalizeCustomerRecord(mergedUpdated),
      { allowUntombstone: true }
    );
    setCachedCustomers(loadCachedCustomers());
    setOptimisticCustomers((prev) => [
      updatedCustomer,
      ...prev.filter((c) => c.customerId !== updatedCustomer.customerId),
    ]);
    setApiCustomers((prev) => [
      updatedCustomer,
      ...prev.filter((c) => c.customerId !== updatedCustomer.customerId),
    ]);
    if (activeFirebaseUid) {
      setFirestoreCustomers((prev) => [
        updatedCustomer,
        ...prev.filter((c) => c.customerId !== updatedCustomer.customerId),
      ]);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
    }
    setPhotoUploadStatus('Photograph uploaded & verified in Firebase Storage.');
    return updatedCustomer;
  };

  const handleRetryRegisteredCustomerPhoto = async () => {
    if (!registrationSuccess?.pendingRetryPhoto || retryingPhotoUpload) return;
    setRetryingPhotoUpload(true);
    setPhotoUploadProgress(0);
    try {
      const updatedCustomer = await bindUploadedPhotoToCustomer(
        registrationSuccess.customer,
        registrationSuccess.pendingRetryPhoto
      );
      setRegistrationSuccess({
        customer: updatedCustomer,
        customerId: updatedCustomer.customerId,
        referenceNo: registrationSuccess.referenceNo,
        photoDownloadURL: resolveCustomerPhotoCandidate(updatedCustomer) || undefined,
        photoUploadPending: false,
        photoUploadError: null,
        pendingRetryPhoto: null,
      });
      onShowToastRef.current(
        'success',
        'Photograph Upload Confirmed',
        `${updatedCustomer.customerId} photograph bound without duplicating customer record.`
      );
    } catch (retryErr) {
      const retryMsg = extractFriendlyErrorMessage(
        retryErr,
        'Photograph upload failed. Customer record remains saved; you can retry when storage is available.'
      );
      setRegistrationSuccess((prev) =>
        prev
          ? {
              ...prev,
              photoUploadPending: true,
              photoUploadError: retryMsg,
            }
          : prev
      );
      onShowToastRef.current('error', 'Photograph Upload Pending', retryMsg);
    } finally {
      setRetryingPhotoUpload(false);
      setPhotoUploadProgress(null);
      setPhotoUploadStatus(null);
    }
  };

  const finalizeRegisteredCustomer = async (
    baseCustomer: ErpCustomerItem,
    pendingPhoto: SelectedCustomerPhoto | null,
    fallbackRefNo?: string,
    recoveredNotice?: boolean
  ) => {
    const savedCustomer = upsertCachedCustomer(
      normalizeCustomerRecord(await saveNewCustomerToFirestore(baseCustomer)),
      { allowUntombstone: true }
    );
    hasAnyLoadedRef.current = true;
    setLoading(false);
    setCachedCustomers(loadCachedCustomers());

    setOptimisticCustomers((prev) => [
      savedCustomer,
      ...prev.filter((c) => c.customerId !== savedCustomer.customerId),
    ]);
    setApiCustomers((prev) => [
      savedCustomer,
      ...prev.filter((c) => c.customerId !== savedCustomer.customerId),
    ]);
    setFirestoreCustomers((prev) => [
      savedCustomer,
      ...prev.filter((c) => c.customerId !== savedCustomer.customerId),
    ]);
    setQuery('');
    setStatusFilter('All');
    setSegmentFilter('All');
    setShowArchived(false);
    setPage(1);

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mun:customer-created', { detail: savedCustomer }));
    }

    const finalRefNo =
      savedCustomer.referenceNo ||
      fallbackRefNo ||
      `MCR-${savedCustomer.customerId.replace(/^MCC-/, '')}`;

    if (pendingPhoto) {
      try {
        const withPhoto = await bindUploadedPhotoToCustomer(savedCustomer, pendingPhoto);
        onShowToastRef.current(
          'success',
          recoveredNotice
            ? 'Customer Registration Recovered & Saved'
            : activeFirebaseUid
            ? 'Customer Registered & Saved to Firestore'
            : 'Customer Registered & Saved',
          `${withPhoto.customerId} · Ref: ${finalRefNo}`
        );
        resetRegistrationForm();
        setRegistrationSuccess({
          customer: withPhoto,
          customerId: withPhoto.customerId,
          referenceNo: finalRefNo,
          photoDownloadURL: resolveCustomerPhotoCandidate(withPhoto) || undefined,
          photoUploadPending: false,
          photoUploadError: null,
          pendingRetryPhoto: null,
        });
      } catch (photoErr) {
        const photoErrMsg = extractFriendlyErrorMessage(
          photoErr,
          'Photograph upload failed or storage is currently unavailable. Retry photo upload below without duplicating the customer.'
        );
        onShowToastRef.current(
          'error',
          'Customer Saved — Photograph Upload Pending',
          `${savedCustomer.customerId}: ${photoErrMsg}`
        );
        resetRegistrationForm();
        setRegistrationSuccess({
          customer: savedCustomer,
          customerId: savedCustomer.customerId,
          referenceNo: finalRefNo,
          photoDownloadURL: undefined,
          photoUploadPending: true,
          photoUploadError: photoErrMsg,
          pendingRetryPhoto: pendingPhoto,
        });
      }
      return;
    }

    onShowToastRef.current(
      'success',
      recoveredNotice
        ? 'Customer Registration Recovered & Saved'
        : activeFirebaseUid
        ? 'Customer Registered & Saved to Firestore'
        : 'Customer Registered & Saved',
      `${savedCustomer.customerId} · Ref: ${finalRefNo}`
    );
    resetRegistrationForm();
    setRegistrationSuccess({
      customer: savedCustomer,
      customerId: savedCustomer.customerId,
      referenceNo: finalRefNo,
      photoDownloadURL: resolveCustomerPhotoCandidate(savedCustomer) || undefined,
      photoUploadPending: false,
      photoUploadError: null,
      pendingRetryPhoto: null,
    });
  };

  const handleVerifyPendingReservation = async () => {
    if (verifyingReservation || savingCustomer) return;
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = crypto.randomUUID();
    setVerifyingReservation(true);
    setCreateError(null);
    try {
      const recovery = await recoverCustomerReservationAfterUncertainError({
        idempotencyKey: idempotencyKeyRef.current,
        verifyFn: (key) =>
          erpApi.verifyCustomerReservation(
            { idempotencyKey: key },
            { correlationId: correlationIdRef.current }
          ),
      });
      if (recovery.outcome === 'COMMITTED_RECOVERED') {
        const recoveredCustomer: ErpCustomerItem = {
          ...(recovery.customer ?? {}),
          customerId: recovery.customer?.customerId || recovery.customerId,
          referenceNo: recovery.customer?.referenceNo || recovery.referenceNo,
          fullName: recovery.customer?.fullName || form.fullName.trim() || recovery.customerId,
          name: recovery.customer?.fullName || form.fullName.trim() || recovery.customerId,
          mobile: recovery.customer?.mobile || form.mobile.trim(),
          village: recovery.customer?.village || form.village.trim(),
          segment: recovery.customer?.segment || form.segment || 'Regular',
          status: recovery.customer?.status || 'Active',
          createdAt: recovery.customer?.createdAt || new Date().toISOString(),
        } as ErpCustomerItem;
        await finalizeRegisteredCustomer(recoveredCustomer, selectedPhoto, recovery.referenceNo, true);
        return;
      }
      if (recovery.outcome === 'RESERVED_RECOVERED') {
        setReservedRegIds({ customerId: recovery.customerId, referenceNo: recovery.referenceNo });
        setReservationRecovery({
          status: 'RECOVERED_RESERVED',
          customerId: recovery.customerId,
          referenceNo: recovery.referenceNo,
          message: recovery.message,
        });
        onShowToastRef.current('info', 'Reservation Verified', `${recovery.customerId} recovered from server.`);
      } else if (recovery.outcome === 'NOT_FOUND_SAFE_TO_RETRY') {
        setReservationRecovery({ status: 'SAFE_RETRY', message: recovery.message });
        onShowToastRef.current('info', 'Safe to Retry', recovery.message);
      } else {
        setReservationRecovery({ status: 'VERIFY_FAILED', message: recovery.message });
        setCreateError(recovery.message);
      }
    } finally {
      setVerifyingReservation(false);
    }
  };

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingCustomer) return;
    setCreateError(null);
    setDupOverridePrompt(null);
    setReservationRecovery(null);
    const nextErrors = validateRegistrationForm();
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setCreateError('Please fix the highlighted validation errors before submitting.');
      return;
    }
    setFieldErrors({});

    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = crypto.randomUUID();
    if (!correlationIdRef.current) correlationIdRef.current = crypto.randomUUID();
    const attemptKey = idempotencyKeyRef.current;
    const attemptCorrelationId = correlationIdRef.current;
    const createIdemKey = `${attemptKey}:c${createAttemptSeqRef.current}`;

    const cleanName = form.fullName.trim();
    const cleanMobile = form.mobile.trim();
    const cleanWhatsapp = form.sameAsMobile ? cleanMobile : form.whatsapp.trim() || cleanMobile;
    const cleanVillage = form.village.trim();
    const cleanAadhaar = form.aadhaarNumber.trim();
    const cleanPin = form.pinCode.trim();
    const cleanPan = form.panNumber.trim().toUpperCase();
    const pendingPhoto = selectedPhoto;

    setSavingCustomer(true);
    setPhotoUploadProgress(null);
    setPhotoUploadStatus(null);

    let activeReserved = reservedRegIds;

    try {
      await waitForFirebaseAuthReady();

      const existingCreated: ErpCustomerItem | null = createdCustomerIdRef.current
        ? mergedCustomers.find((c) => c.customerId === createdCustomerIdRef.current) ||
          customers.find((c) => c.customerId === createdCustomerIdRef.current) ||
          null
        : null;

      if (existingCreated) {
        await finalizeRegisteredCustomer(existingCreated, pendingPhoto, reservedRegIds?.referenceNo);
        return;
      }

      // Step 1: Reserve sequential Customer ID & Reference Number on authoritative server
      if (!activeReserved) {
        const backendAlloc = (
          await erpApi.reserveCustomerId(
            {
              fullName: cleanName,
              mobile: cleanMobile,
              village: cleanVillage,
              aadhaarNumber: cleanAadhaar,
              pinCode: cleanPin,
              panNumber: cleanPan,
              overrideDuplicateReason: form.overrideDuplicateReason.trim() || undefined,
              idempotencyKey: attemptKey,
            },
            {
              idempotencyKey: attemptKey,
              correlationId: attemptCorrelationId,
            }
          )
        ).data;

        const allocated = await ensureFirestoreUniqueCustomerAllocation({
          candidateId: backendAlloc.customerId,
          referenceNo: backendAlloc.referenceNo,
          mobile: cleanMobile,
          aadhaarNumber: cleanAadhaar,
          overrideDuplicateReason: form.overrideDuplicateReason.trim() || undefined,
          idempotencyKey: attemptKey,
          correlationId: attemptCorrelationId,
        });
        activeReserved = { customerId: allocated.customerId, referenceNo: allocated.referenceNo };
        setReservedRegIds(activeReserved);
      }

      // Step 2: Save Customer record FIRST so storage unavailability never blocks or duplicates customer creation
      setPhotoUploadStatus('Saving customer registration record...');
      const payload = {
        ...form,
        reservedCustomerId: activeReserved.customerId,
        referenceNo: activeReserved.referenceNo,
        reservationIdempotencyKey: attemptKey,
        fullName: cleanName,
        mobile: cleanMobile,
        whatsapp: cleanWhatsapp,
        village: cleanVillage,
        areaType: form.areaType || undefined,
        blockMunicipalityId: form.blockMunicipalityId || undefined,
        blockMunicipality: form.blockMunicipality || undefined,
        wardId: form.wardId || undefined,
        wardNo: form.wardNo || undefined,
        district: form.district.trim() || 'Murshidabad',
        country: form.country.trim() || 'India',
        pinCode: cleanPin,
        aadhaarNumber: cleanAadhaar,
        panNumber: cleanPan,
        photoStoragePath: '',
        photoDownloadURL: '',
        photoUrl: '',
        photoNicVerified: false,
        photoNicVerifiedAt: null,
        photoNicVerifiedBy: null,
        segment: form.segment || 'Regular',
        consents: CONSENT_LABELS.map((c) => ({
          category: c.key,
          granted: Boolean(newConsents[c.key]),
          verificationMethod: 'Digital Signature',
        })),
      };
      const res = await erpApi.createCustomer(payload, {
        idempotencyKey: createIdemKey,
        correlationId: attemptCorrelationId,
      });
      createdCustomerIdRef.current = res.data.customerId || activeReserved.customerId;

      const baseCustomer: ErpCustomerItem = {
        ...res.data,
        customerId: res.data.customerId || activeReserved.customerId,
        referenceNo: res.data.referenceNo || activeReserved.referenceNo,
        fullName: res.data.fullName || cleanName,
        name: res.data.fullName || cleanName,
        country: res.data.country || form.country.trim() || 'India',
        panNumber: res.data.panNumber || cleanPan || undefined,
        pan: res.data.panNumber || cleanPan || undefined,
        aadhaar: res.data.aadhaarMasked || undefined,
        totalBusiness: 0,
        isArchived: false,
        deletedAt: res.data.deletedAt ?? null,
        status: res.data.status || 'Active',
        segment: res.data.segment || form.segment || 'Regular',
        createdAt: res.data.createdAt || new Date().toISOString(),
      };

      await finalizeRegisteredCustomer(baseCustomer, pendingPhoto, activeReserved.referenceNo);
    } catch (err) {
      const classified = classifyCustomerRegistrationError(
        err,
        'Unable to save customer to Cloud Firestore.'
      );

      if (classified.kind === 'DUPLICATE_CONFLICT') {
        setDupOverridePrompt(classified.message);
        if (activeReserved) {
          createAttemptSeqRef.current += 1;
        }
        onShowToastRef.current('error', 'Duplicate Customer Detected', classified.message);
      } else if (classified.kind === 'UNCERTAIN_NEEDS_VERIFY') {
        // Automatic reservation verification on timeout / network interruption (never show duplicate override)
        setPhotoUploadStatus('Connection interrupted — verifying reservation status with server...');
        const recovery = await recoverCustomerReservationAfterUncertainError({
          idempotencyKey: attemptKey,
          verifyFn: (key) =>
            erpApi.verifyCustomerReservation(
              { idempotencyKey: key },
              { correlationId: attemptCorrelationId }
            ),
        });

        if (recovery.outcome === 'COMMITTED_RECOVERED') {
          const recoveredCustomer: ErpCustomerItem = {
            ...(recovery.customer ?? {}),
            customerId: recovery.customer?.customerId || recovery.customerId,
            referenceNo: recovery.customer?.referenceNo || recovery.referenceNo,
            fullName: recovery.customer?.fullName || cleanName || recovery.customerId,
            name: recovery.customer?.fullName || cleanName || recovery.customerId,
            mobile: recovery.customer?.mobile || cleanMobile,
            village: recovery.customer?.village || cleanVillage,
            segment: recovery.customer?.segment || form.segment || 'Regular',
            status: recovery.customer?.status || 'Active',
            createdAt: recovery.customer?.createdAt || new Date().toISOString(),
          } as ErpCustomerItem;
          try {
            await finalizeRegisteredCustomer(recoveredCustomer, pendingPhoto, recovery.referenceNo, true);
            return;
          } catch {
            // Fall through cleanly if post-recovery UI binding errored
          }
        } else if (recovery.outcome === 'RESERVED_RECOVERED') {
          setReservedRegIds({ customerId: recovery.customerId, referenceNo: recovery.referenceNo });
          setReservationRecovery({
            status: 'RECOVERED_RESERVED',
            customerId: recovery.customerId,
            referenceNo: recovery.referenceNo,
            message: recovery.message,
          });
          setCreateError(null);
          onShowToastRef.current('info', 'Reservation Verified', `${recovery.customerId} recovered safely.`);
        } else if (recovery.outcome === 'NOT_FOUND_SAFE_TO_RETRY') {
          setReservationRecovery({
            status: 'SAFE_RETRY',
            message: recovery.message,
          });
          setCreateError(null);
          onShowToastRef.current('info', 'Safe to Retry Registration', recovery.message);
        } else {
          setReservationRecovery({
            status: 'VERIFY_FAILED',
            message: recovery.message,
          });
          setCreateError(classified.message);
          onShowToastRef.current('error', 'Connection Interrupted', recovery.message);
        }
      } else {
        setCreateError(classified.message);
        if (classified.kind === 'VALIDATION_ERROR' && activeReserved) {
          createAttemptSeqRef.current += 1;
        }
        onShowToastRef.current('error', 'Customer Registration Failed', classified.message);
      }
    } finally {
      setSavingCustomer(false);
      setPhotoUploadProgress(null);
      setPhotoUploadStatus(null);
    }
  };

  const persistUpdatedCustomerPhoto = async (
    customer: ErpCustomerItem,
    photo: SelectedCustomerPhoto,
    onProgress?: (pct: number) => void
  ): Promise<ErpCustomerItem> => {
    const uploadResult = await uploadCustomerPhotoToStorage({
      customerId: customer.customerId,
      file: photo.file,
      fileName: photo.fileName,
      onProgress,
    });

    const verifiedAt = new Date().toISOString();
    const patch: Partial<ErpCustomerItem> = {
      photoStoragePath: uploadResult.photoStoragePath,
      photoDownloadURL: uploadResult.photoDownloadURL,
      photoUrl: uploadResult.photoDownloadURL,
      photoNicVerified: true,
      photoNicVerifiedAt: verifiedAt,
      photoNicVerifiedBy: currentUser.userId,
    };

    const res = await erpApi.updateCustomer(customer.customerId, patch);
    const updatedCustomer: ErpCustomerItem = {
      ...res.data,
      ...patch,
    };

    await saveCustomerToFirestore(updatedCustomer);
    const normalizedUpdated = upsertCachedCustomer(normalizeCustomerRecord(updatedCustomer));
    setCachedCustomers(loadCachedCustomers());
    setOptimisticCustomers((prev) => [
      normalizedUpdated,
      ...prev.filter((c) => c.customerId !== normalizedUpdated.customerId),
    ]);
    setApiCustomers((prev) =>
      prev.map((c) => (c.customerId === normalizedUpdated.customerId ? { ...c, ...normalizedUpdated } : c))
    );
    if (activeFirebaseUid) {
      setFirestoreCustomers((prev) =>
        prev.map((c) => (c.customerId === normalizedUpdated.customerId ? { ...c, ...normalizedUpdated } : c))
      );
    }
    setProfileData((prev) =>
      prev && prev.customer.customerId === normalizedUpdated.customerId
        ? { ...prev, customer: normalizedUpdated }
        : prev
    );
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
    }
    return normalizedUpdated;
  };

  const handleSaveProfilePhoto = async () => {
    if (!profileData || !profilePhotoDraft) return;
    setSavingProfilePhoto(true);
    setProfilePhotoUploadProgress(0);
    try {
      await persistUpdatedCustomerPhoto(profileData.customer, profilePhotoDraft, (pct) =>
        setProfilePhotoUploadProgress(pct)
      );
      setProfilePhotoDraft(null);
      onShowToast(
        'success',
        'Customer Photo Updated & Synced',
        'Updated photo is now bound to Customer Profile and CR80 PVC ID Card.'
      );
    } catch (err) {
      onShowToast('error', 'Photo Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingProfilePhoto(false);
      setProfilePhotoUploadProgress(null);
    }
  };

  const openEditProfile = (c: ErpCustomerItem) => {
    setEditPinError(null);
    setEditPinNotice(null);
    setEditPhoto(null);
    setEditPhotoUploadProgress(null);
    const resolvedBlock = resolveBlockMunicipalityDisplay(blockMasterRecords, c);
    setEditForm({
      customerId: c.customerId,
      fullName: c.fullName || c.name || '',
      fatherOrHusbandName: c.fatherOrHusbandName || '',
      mobile: c.mobile || '',
      whatsapp: c.whatsapp || c.mobile || '',
      email: c.email || '',
      village: c.village || '',
      areaType: resolvedBlock.areaType || '',
      blockMunicipalityId: resolvedBlock.blockMunicipalityId || '',
      blockMunicipality: resolvedBlock.blockMunicipality || '',
      wardId: c.wardId || '',
      wardNo: c.wardNo || '',
      district: c.district || 'Murshidabad',
      country: c.country || 'India',
      pinCode: c.pinCode || '',
      presentAddress: c.presentAddress || '',
      segment: c.segment || 'Regular',
      status: c.status || 'Active',
    });
    setEditOpen(true);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editForm.fullName.trim() || editForm.fullName.trim().length < 2) {
      onShowToast('error', 'Invalid Name', 'Full name must be at least 2 characters.');
      return;
    }
    if (!editForm.mobile.trim() || !/^\d{10}$/.test(editForm.mobile.trim())) {
      onShowToast('error', 'Invalid Mobile Number', 'Mobile number must be exactly 10 digits.');
      return;
    }
    const pinErr = validatePinCode(editForm.pinCode, false);
    if (pinErr) {
      setEditPinError(pinErr);
      onShowToast('error', 'Invalid PIN Code', pinErr);
      return;
    }
    setSavingEdit(true);
    try {
      const existingForPhoto =
        mergedCustomers.find((c) => c.customerId === editForm.customerId) ||
        customers.find((c) => c.customerId === editForm.customerId);
      const existingPhotoUrl = resolveCustomerPhotoCandidate(existingForPhoto || {});
      const existingHasPhoto = Boolean(existingPhotoUrl);
      const preservedExistingPhotoPatch: Partial<ErpCustomerItem> =
        existingHasPhoto
          ? {
              ...(existingForPhoto?.photoStoragePath
                ? { photoStoragePath: existingForPhoto.photoStoragePath }
                : {}),
              photoDownloadURL: existingForPhoto?.photoDownloadURL || existingPhotoUrl,
              photoUrl: existingForPhoto?.photoUrl || existingPhotoUrl,
              photoNicVerified: existingForPhoto?.photoNicVerified ?? true,
              photoNicVerifiedAt:
                existingForPhoto?.photoNicVerifiedAt || existingForPhoto?.updatedAt || new Date().toISOString(),
              photoNicVerifiedBy: existingForPhoto?.photoNicVerifiedBy || currentUser.userId,
            }
          : {};

      let photoPatch: Partial<ErpCustomerItem> = {};
      let editPhotoUploadError: string | null = null;
      if (editPhoto) {
        try {
          setEditPhotoUploadProgress(0);
          const uploadRes = await uploadCustomerPhotoToStorage({
            customerId: editForm.customerId,
            file: editPhoto.file,
            fileName: editPhoto.fileName,
            onProgress: (pct) => setEditPhotoUploadProgress(pct),
          });
          const uploadNow = new Date().toISOString();
          photoPatch = {
            photoStoragePath: uploadRes.photoStoragePath,
            photoDownloadURL: uploadRes.photoDownloadURL,
            photoUrl: uploadRes.photoDownloadURL,
            photoNicVerified: true,
            photoNicVerifiedAt: uploadNow,
            photoNicVerifiedBy: currentUser.userId,
          };
          const photoDataUrl = await new Promise<string | undefined>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
            reader.onerror = () => resolve(undefined);
            reader.readAsDataURL(editPhoto.file);
          });
          if (photoDataUrl) {
            setPhotoFallbackMap((prev) => ({
              ...prev,
              [editForm.customerId]: photoDataUrl,
            }));
          }
        } catch (photoErr) {
          editPhotoUploadError = extractFriendlyErrorMessage(
            photoErr,
            'New photograph upload failed; existing photograph and profile data preserved.'
          );
        }
      }

      const updatePatch = {
        fullName: editForm.fullName.trim(),
        fatherOrHusbandName: editForm.fatherOrHusbandName.trim(),
        email: editForm.email.trim(),
        mobile: editForm.mobile.trim(),
        whatsapp: editForm.whatsapp.trim() || editForm.mobile.trim(),
        village: editForm.village.trim(),
        areaType:
          editForm.areaType === 'Rural' || editForm.areaType === 'Urban'
            ? editForm.areaType
            : undefined,
        blockMunicipalityId: editForm.blockMunicipalityId || '',
        blockMunicipality: editForm.blockMunicipality || '',
        wardId:
          editForm.wardId && !editForm.wardId.startsWith('__legacy__:')
            ? editForm.wardId
            : '',
        wardNo: editForm.wardNo || '',
        district: editForm.district.trim(),
        country: editForm.country.trim() || 'India',
        pinCode: editForm.pinCode.trim(),
        presentAddress: editForm.presentAddress.trim(),
        segment: editForm.segment,
        status: editForm.status,
        ...preservedExistingPhotoPatch,
        ...photoPatch,
      };
      let updatedCustomer: ErpCustomerItem;
      try {
        const res = await erpApi.updateCustomer(editForm.customerId, updatePatch);
        updatedCustomer = { ...res.data, ...preservedExistingPhotoPatch, ...photoPatch };
      } catch (apiErr) {
        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
        const existingLocal =
          firestoreCustomers.find((c) => c.customerId === editForm.customerId) ||
          customers.find((c) => c.customerId === editForm.customerId);
        if ((msg.includes('not found') || msg.includes('404')) && existingLocal) {
          updatedCustomer = {
            ...existingLocal,
            ...updatePatch,
            updatedAt: new Date().toISOString(),
          };
        } else {
          throw apiErr;
        }
      }

      await saveCustomerToFirestore(updatedCustomer);
      const normalizedUpdated = upsertCachedCustomer(normalizeCustomerRecord(updatedCustomer));
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => [
        normalizedUpdated,
        ...prev.filter((c) => c.customerId !== normalizedUpdated.customerId),
      ]);
      setApiCustomers((prev) =>
        prev.map((c) => (c.customerId === normalizedUpdated.customerId ? { ...c, ...normalizedUpdated } : c))
      );
      if (activeFirebaseUid) {
        setFirestoreCustomers((prev) =>
          prev.map((c) => (c.customerId === normalizedUpdated.customerId ? { ...c, ...normalizedUpdated } : c))
        );
      }
      setProfileData((prev) =>
        prev && prev.customer.customerId === normalizedUpdated.customerId
          ? { ...prev, customer: normalizedUpdated }
          : prev
      );
      setRegistrationSuccess((prev) =>
        prev && prev.customerId === normalizedUpdated.customerId
          ? {
              ...prev,
              customer: normalizedUpdated,
              referenceNo: normalizedUpdated.referenceNo || prev.referenceNo,
              photoDownloadURL: resolveCustomerPhotoCandidate(normalizedUpdated) || prev.photoDownloadURL,
            }
          : prev
      );
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mun:customers-changed'));
      }
      setEditPhotoUploadProgress(null);
      if (editPhotoUploadError) {
        onShowToast(
          'error',
          'Profile Saved — Photo Upload Pending/Failed',
          `${normalizedUpdated.customerId}: ${editPhotoUploadError}`
        );
      } else {
        setEditPhoto(null);
        setEditOpen(false);
        onShowToast('success', 'Customer Updated', `${normalizedUpdated.customerId} saved permanently.`);
      }
    } catch (err) {
      onShowToast('error', 'Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleBulkPreviewOrCommit = async (commit: boolean) => {
    try {
      const lines = csvInput
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const start = lines[0]?.toLowerCase().includes('fullname') ? 1 : 0;
      const rows = lines.slice(start).map((line) => {
        const [fullName = '', mobile = '', village = '', district = 'Murshidabad', country = 'India'] = line
          .split(',')
          .map((s) => s.trim());
        return { fullName, mobile, village, district, country: country || 'India' };
      });
      const res = await erpApi.bulkImportCustomers(rows, commit);
      setBulkPreview(res.data.preview);
      if (commit) {
        if (res.data.createdIds.length > 0) {
          const allCustRes = await erpApi.listCustomers({ compact: true, includeDeleted: false });
          const idSet = new Set(res.data.createdIds);
          const createdRecords = allCustRes.data.filter((c) => idSet.has(c.customerId));
          if (createdRecords.length > 0) {
            const savedBatch = (await saveCustomersBatchToFirestore(createdRecords)).map(
              (c) => upsertCachedCustomer(normalizeCustomerRecord(c), { allowUntombstone: true })
            );
            setCachedCustomers(loadCachedCustomers());
            const savedIds = new Set(savedBatch.map((c) => c.customerId));
            setOptimisticCustomers((prev) => [
              ...savedBatch,
              ...prev.filter((c) => !savedIds.has(c.customerId)),
            ]);
            setApiCustomers((prev) => [
              ...savedBatch,
              ...prev.filter((c) => !savedIds.has(c.customerId)),
            ]);
            if (activeFirebaseUid) {
              setFirestoreCustomers((prev) => [
                ...savedBatch,
                ...prev.filter((c) => !savedIds.has(c.customerId)),
              ]);
            }
          }
        }
        onShowToast('success', 'Bulk Import Saved', res.message);
        setBulkOpen(false);
        setBulkPreview(null);
        await loadCustomers({ silent: true });
      }
    } catch (err) {
      onShowToast('error', 'Import Error', extractFriendlyErrorMessage(err));
    }
  };

  const handleToggleConsent = async (category: string, nextGranted: boolean) => {
    if (!profileData) return;
    if (isCustomerOtpConsentLocked(profileData.customer)) {
      onShowToast(
        'info',
        'Consents Permanently Locked',
        'OTP verification is completed; all 7 consents are Done and permanently locked.'
      );
      return;
    }
    const existingConsent = profileData.customer.consents?.find((c) => c.category === category);
    if (existingConsent?.locked) {
      onShowToast(
        'info',
        'Consent Locked',
        `${existingConsent.label} is permanently locked and cannot be changed.`
      );
      return;
    }
    try {
      let updatedCustomer: ErpCustomerItem;
      try {
        const res = await erpApi.updateCustomerConsents(profileData.customer.customerId, {
          updates: [{ category, granted: nextGranted }],
          verificationMethod: 'Digital Signature',
          notes: 'Updated via Customer 360° Profile',
        });
        updatedCustomer = res.data;
      } catch (apiErr) {
        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
        const now = new Date().toISOString();
        updatedCustomer = {
          ...profileData.customer,
          consents: CANONICAL_CONSENT_DEFINITIONS.map((def) => {
            const prev = profileData.customer.consents?.find((c) => c.category === def.category);
            if (def.category === category) {
              return {
                category: def.category,
                label: def.label,
                granted: nextGranted,
                recordedAt: now,
                recordedBy: currentUser.userId,
                verificationMethod: 'Digital Signature' as const,
              };
            }
            return (
              prev ?? {
                category: def.category,
                label: def.label,
                granted: false,
                recordedAt: null,
                recordedBy: currentUser.userId,
                verificationMethod: 'Not Set' as const,
              }
            );
          }),
          updatedAt: now,
        };
      }
      const normalizedUpdated = normalizeCustomerRecord(updatedCustomer);
      await saveCustomerToFirestore(normalizedUpdated);
      const cachedUpdated = upsertCachedCustomer(normalizedUpdated);
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => [
        cachedUpdated,
        ...prev.filter((c) => c.customerId !== cachedUpdated.customerId),
      ]);
      setApiCustomers((prev) => [
        cachedUpdated,
        ...prev.filter((c) => c.customerId !== cachedUpdated.customerId),
      ]);
      if (activeFirebaseUid) {
        setFirestoreCustomers((prev) => [
          cachedUpdated,
          ...prev.filter((c) => c.customerId !== cachedUpdated.customerId),
        ]);
      }
      setProfileData((prev) => (prev ? { ...prev, customer: cachedUpdated } : prev));
      onShowToast('success', 'Consent Saved', `${category} set to ${nextGranted ? 'Granted' : 'Revoked'}`);
    } catch (err) {
      onShowToast('error', 'Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleSendCustomerOtp = async () => {
    if (!profileData) return;
    if (isCustomerOtpConsentLocked(profileData.customer)) {
      onShowToast(
        'info',
        'Already Verified & Locked',
        `${profileData.customer.customerId} is already OTP verified with all 7 consents permanently locked.`
      );
      return;
    }
    const targetMob = otpChallenge?.newMobile || profileData.customer.mobile;
    try {
      const res = await erpApi.sendMobileOtp(targetMob);
      setOtpChallenge({
        challengeId: res.data.challengeId,
        sandboxOtpPreview: res.data.sandboxOtpPreview,
        newMobile: targetMob,
        otpInput: res.data.sandboxOtpPreview || '',
      });
      onShowToast(
        'info',
        'OTP Verification Challenge Issued',
        res.data.providerConfigured ? 'Dispatched via SMS gateway.' : `Sandbox preview OTP: ${res.data.sandboxOtpPreview}`
      );
    } catch (err) {
      onShowToast('error', 'OTP Error', extractFriendlyErrorMessage(err));
    }
  };

  const handleVerifyCustomerOtp = async () => {
    if (!profileData || !otpChallenge) return;
    if (isCustomerOtpConsentLocked(profileData.customer)) {
      setOtpChallenge(null);
      onShowToast(
        'info',
        'Already Verified & Locked',
        `${profileData.customer.customerId} OTP verification and all 7 consents are permanently locked.`
      );
      return;
    }
    try {
      const v = await erpApi.verifyMobileOtp(otpChallenge.challengeId, otpChallenge.otpInput);
      const now = new Date().toISOString();
      let updatedCustomer: ErpCustomerItem;
      try {
        const updated = await erpApi.verifyCustomerContact(profileData.customer.customerId, {
          newMobile: otpChallenge.newMobile,
          verificationToken: v.data.verificationToken,
        });
        updatedCustomer = updated.data;
      } catch (apiErr) {
        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;

        // Cold-started server missing customer in RAM: rehydrate first and verify cleanly
        let retriedCustomer: ErpCustomerItem | null = null;
        try {
          await erpApi.syncCustomers([profileData.customer]);
          const retried = await erpApi.verifyCustomerContact(profileData.customer.customerId, {
            newMobile: otpChallenge.newMobile,
            verificationToken: v.data.verificationToken,
          });
          retriedCustomer = retried.data;
        } catch {
          retriedCustomer = null;
        }

        if (retriedCustomer) {
          updatedCustomer = retriedCustomer;
        } else {
          const mobileChanged = otpChallenge.newMobile !== profileData.customer.mobile;
          const nextContactHistory = mobileChanged
            ? [
                {
                  id: (profileData.customer.contactHistory?.length ?? 0) + 1,
                  field: 'mobile' as const,
                  oldValue: profileData.customer.mobile,
                  newValue: otpChallenge.newMobile,
                  verifiedByOtp: true,
                  changedBy: currentUser.userId,
                  changedAt: now,
                },
                ...(profileData.customer.contactHistory ?? []),
              ]
            : profileData.customer.contactHistory ?? [];
          updatedCustomer = {
            ...profileData.customer,
            mobile: otpChallenge.newMobile,
            contactHistory: nextContactHistory,
            verificationStatus: 'Fully Verified',
            mobileOtpVerifiedAt: now,
            updatedAt: now,
          };
        }
      }

      const lockedCustomer = applyPermanentOtpConsentLock(
        {
          ...updatedCustomer,
          mobileOtpVerifiedAt: updatedCustomer.mobileOtpVerifiedAt || now,
          updatedAt: updatedCustomer.updatedAt || now,
        },
        {
          actorUserId: currentUser.userId,
          verifiedAt: updatedCustomer.mobileOtpVerifiedAt || now,
          recordHistory: true,
        }
      );

      await erpApi.syncCustomers([lockedCustomer]).catch((syncErr) => {
        console.warn('[CustomersCRM] OTP lock server sync warning:', syncErr);
        onShowToast(
          'info',
          'Consent Lock Saved Locally',
          extractFriendlyErrorMessage(syncErr, 'Server sync will retry shortly.')
        );
      });
      await saveCustomerToFirestore(lockedCustomer);
      const cachedVerified = upsertCachedCustomer(lockedCustomer, { allowUntombstone: true });
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => [
        cachedVerified,
        ...prev.filter((c) => c.customerId !== cachedVerified.customerId),
      ]);
      setApiCustomers((prev) => [
        cachedVerified,
        ...prev.filter((c) => c.customerId !== cachedVerified.customerId),
      ]);
      if (activeFirebaseUid) {
        setFirestoreCustomers((prev) => [
          cachedVerified,
          ...prev.filter((c) => c.customerId !== cachedVerified.customerId),
        ]);
      }
      setProfileData((prev) => (prev ? { ...prev, customer: cachedVerified } : prev));
      setOtpChallenge(null);
      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
      onShowToast(
        'success',
        'OTP Verified & All 7 Consents Permanently Locked',
        `${cachedVerified.customerId} marked Fully Verified · Done (Permanent)`
      );
      await loadCustomers({ silent: true });
    } catch (err) {
      onShowToast('error', 'Verification Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profileData || !noteInput.trim()) return;
    try {
      let updatedCustomer: ErpCustomerItem;
      try {
        const res = await erpApi.addCustomerNote(profileData.customer.customerId, {
          type: noteType,
          text: noteInput,
          followUpDate: noteType === 'FOLLOW_UP' ? followUpDate : undefined,
        });
        updatedCustomer = res.data;
      } catch (apiErr) {
        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
        const now = new Date().toISOString();
        updatedCustomer = {
          ...profileData.customer,
          notesAndFollowUps: [
            {
              id: Date.now(),
              type: noteType,
              text: noteInput.trim(),
              followUpDate: noteType === 'FOLLOW_UP' ? followUpDate : undefined,
              authorUserId: currentUser.userId,
              createdAt: now,
            },
            ...profileData.customer.notesAndFollowUps,
          ],
          updatedAt: now,
        };
      }
      await saveCustomerToFirestore(updatedCustomer);
      const cachedWithNote = upsertCachedCustomer(updatedCustomer);
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => [
        cachedWithNote,
        ...prev.filter((c) => c.customerId !== cachedWithNote.customerId),
      ]);
      setProfileData((prev) => (prev ? { ...prev, customer: cachedWithNote } : prev));
      setNoteInput('');
      onShowToast('success', 'CRM Note Saved');
    } catch (err) {
      onShowToast('error', 'Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleQuickToggleStatus = async (customer: ErpCustomerItem) => {
    const nextStatus: 'Active' | 'Inactive' =
      customer.status === 'Active' ? 'Inactive' : 'Active';
    setTogglingStatusId(customer.customerId);
    const now = new Date().toISOString();
    try {
      let updatedCustomer: ErpCustomerItem;
      try {
        const res = await erpApi.updateCustomer(customer.customerId, {
          status: nextStatus,
        });
        updatedCustomer = {
          ...customer,
          ...res.data,
          status: nextStatus,
          updatedAt: res.data.updatedAt || now,
        };
      } catch (apiErr) {
        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
        updatedCustomer = {
          ...customer,
          status: nextStatus,
          updatedAt: now,
        };
      }

      const normalized = normalizeCustomerRecord(updatedCustomer);
      await saveCustomerToFirestore(normalized);
      const cached = upsertCachedCustomer(normalized, { allowUntombstone: true });
      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => [
        cached,
        ...prev.filter((c) => c.customerId !== cached.customerId),
      ]);
      setApiCustomers((prev) =>
        prev.map((c) => (c.customerId === cached.customerId ? { ...c, ...cached } : c))
      );
      if (activeFirebaseUid) {
        setFirestoreCustomers((prev) =>
          prev.map((c) => (c.customerId === cached.customerId ? { ...c, ...cached } : c))
        );
      }
      setProfileData((prev) =>
        prev && prev.customer.customerId === cached.customerId
          ? { ...prev, customer: cached }
          : prev
      );
      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
      onShowToast(
        'success',
        `Customer Marked ${nextStatus}`,
        `${cached.fullName || cached.customerId} is now ${nextStatus}.`
      );
    } catch (err) {
      onShowToast('error', 'Status Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setTogglingStatusId(null);
    }
  };

  const handleMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    setMergeError(null);
    const primaryId = mergePrimary.trim();
    const dupSet = new Set(
      [...mergeDuplicates, mergeDuplicate]
        .map((id) => id.trim())
        .filter((id) => Boolean(id) && id !== primaryId)
    );
    const dupIds = Array.from(dupSet);

    if (!primaryId) {
      setMergeError('Please select a Primary surviving Customer ID.');
      return;
    }
    if (dupIds.length === 0) {
      setMergeError('Select at least one duplicate customer record to merge into the primary profile.');
      return;
    }
    if (mergeReason.trim().length < 3) {
      setMergeError('Please provide an audit reason (minimum 3 characters).');
      return;
    }

    setMerging(true);
    try {
      const involvedCustomers = [primaryId, ...dupIds]
        .map((id) => mergedCustomers.find((c) => c.customerId === id))
        .filter((c): c is ErpCustomerItem => Boolean(c));

      const findSelectedVal = (fieldKey: keyof typeof mergeFieldSelection): ErpCustomerItem | undefined => {
        const chosenId = mergeFieldSelection[fieldKey] || primaryId;
        return (
          mergedCustomers.find((c) => c.customerId === chosenId) ||
          mergedCustomers.find((c) => c.customerId === primaryId)
        );
      };

      const photoSource = findSelectedVal('photoCustomerId');
      const resolvedFields = {
        fullName: findSelectedVal('fullName')?.fullName || undefined,
        mobile: findSelectedVal('mobile')?.mobile || undefined,
        village: findSelectedVal('village')?.village || undefined,
        presentAddress: findSelectedVal('presentAddress')?.presentAddress || undefined,
        pinCode: findSelectedVal('pinCode')?.pinCode || undefined,
        district: findSelectedVal('district')?.district || undefined,
        segment: findSelectedVal('segment')?.segment || undefined,
        photoDownloadURL: photoSource ? resolveCustomerPhotoCandidate(photoSource) || undefined : undefined,
        photoStoragePath: photoSource?.photoStoragePath || undefined,
      };

      // Ensure backend knows all involved customers in case of server cold start
      if (involvedCustomers.length > 0) {
        await erpApi.syncCustomers(involvedCustomers).catch((syncErr) => {
          console.warn('[CustomersCRM] Pre-merge customer sync warning:', syncErr);
          onShowToast(
            'info',
            'Pre-Merge Sync Warning',
            extractFriendlyErrorMessage(syncErr, 'Proceeding with available customer records.')
          );
        });
      }

      const res = await erpApi.mergeCustomers({
        primaryCustomerId: primaryId,
        duplicateCustomerIds: dupIds,
        resolvedFields,
        reason: mergeReason.trim(),
      });

      const now = new Date().toISOString();
      const updatedPrimary = normalizeCustomerRecord({
        ...res.data.primaryCustomer,
        updatedAt: res.data.primaryCustomer.updatedAt || now,
      });

      await saveCustomerToFirestore(updatedPrimary);
      upsertCachedCustomer(updatedPrimary, { allowUntombstone: true });

      const updatedDuplicates: ErpCustomerItem[] = [];
      for (const dupId of dupIds) {
        const serverDup = res.data.mergedDuplicates?.find((d) => d.customerId === dupId);
        const existingDup = mergedCustomers.find((c) => c.customerId === dupId);
        const baseDup = serverDup || existingDup;
        if (!baseDup) continue;
        const inactiveMergedDup: ErpCustomerItem = normalizeCustomerRecord({
          ...baseDup,
          status: 'Inactive',
          isArchived: false,
          deletedAt: null,
          mergedIntoCustomerId: updatedPrimary.customerId,
          mergedAt: serverDup?.mergedAt || now,
          updatedAt: now,
        });
        await saveCustomerToFirestore(inactiveMergedDup);
        upsertCachedCustomer(inactiveMergedDup, { allowUntombstone: true });
        updatedDuplicates.push(inactiveMergedDup);
      }

      // Re-link Firestore collections (ERP + CSC) from duplicate IDs to primaryCustomerId
      const fsRelink = await relinkCustomerRecordsInFirestore({
        primaryCustomer: updatedPrimary,
        duplicateCustomerIds: dupIds,
      }).catch(() => ({ updatedCount: 0 }));

      const updatedById = new Map<string, ErpCustomerItem>([
        [updatedPrimary.customerId, updatedPrimary],
        ...updatedDuplicates.map((d) => [d.customerId, d] as const),
      ]);

      setCachedCustomers(loadCachedCustomers());
      setOptimisticCustomers((prev) => {
        const rest = prev.filter((c) => !updatedById.has(c.customerId));
        return [updatedPrimary, ...updatedDuplicates, ...rest];
      });
      setApiCustomers((prev) =>
        prev.map((c) => updatedById.get(c.customerId) || c)
      );
      if (activeFirebaseUid) {
        setFirestoreCustomers((prev) =>
          prev.map((c) => updatedById.get(c.customerId) || c)
        );
      }

      const counts = res.data.relinkedCounts;
      const summaryParts = [
        `${dupIds.length} duplicate(s) merged into ${updatedPrimary.customerId}`,
        counts
          ? `${counts.applications} app(s), ${counts.payments} payment(s), ${counts.pvcOrders} PVC order(s), ${counts.cscOrders} CSC order(s)`
          : `${res.data.relinkedApplicationsCount} application(s) moved`,
      ];
      if (fsRelink.updatedCount > 0) {
        summaryParts.push(`${fsRelink.updatedCount} cloud doc(s) re-linked`);
      }

      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
      onShowToast('success', 'Customers Merged & Linked', summaryParts.join(' · '));
      setMergeOpen(false);
      setMergeDuplicates([]);
      setMergeDuplicate('');
      setMergeReason('');
      await loadCustomers({ silent: true });
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err, 'Unable to merge customers.');
      setMergeError(msg);
      onShowToast('error', 'Merge Failed', msg);
    } finally {
      setMerging(false);
    }
  };

  const paginated = useMemo(() => paginateArray(customers, page, 8), [customers, page]);

  const columns: TableColumn<ErpCustomerItem>[] = [
    {
      key: 'customerId',
      header: 'Customer ID & Status',
      render: (r) => {
        const status = r.status || 'Active';
        const statusTone =
          status === 'Active'
            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
            : status === 'Inactive'
              ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-800'
              : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-300 dark:border-red-800';
        const isDuplicate = duplicateAnalysis.duplicateCustomerIds.has(r.customerId);
        return (
          <div className="space-y-1">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void openProfile(r.customerId);
              }}
              className="font-mono text-xs font-semibold text-blue-800 dark:text-blue-400 hover:underline cursor-pointer text-left"
              title="Open Customer 360° Profile"
            >
              {r.customerId}
            </button>
            <div className="flex flex-wrap items-center gap-1">
              <span
                className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-semibold ${statusTone}`}
              >
                {status}
              </span>
              {isDuplicate && (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 text-[10px] font-semibold">
                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                  Possible Dup
                </span>
              )}
              {r.mergedIntoCustomerId && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 text-[10px] font-mono">
                  Merged → {r.mergedIntoCustomerId}
                </span>
              )}
              {(r.deletedAt || r.isArchived) && (
                <span className="text-[10px] font-mono uppercase text-red-600 font-semibold">
                  Archived
                </span>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: 'fullName',
      header: 'Customer & Address',
      render: (r) => {
        const photoUrl = resolveCustomerPhotoCandidate(r);
        const isPhotoNicVerified =
          Boolean(r.photoNicVerified) ||
          (Boolean(photoUrl) && r.photoNicVerified !== false);
        return (
          <div className="flex items-center gap-2.5">
            <CustomerAvatar
              name={r.fullName || r.name || 'Customer'}
              src={photoUrl}
              fallbackSrc={photoFallbackMap[r.customerId]}
              sizeClassName="w-9 h-9"
              title={r.fullName || r.name || 'Customer'}
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void openProfile(r.customerId);
                  }}
                  className="font-medium text-neutral-950 dark:text-white hover:text-blue-800 dark:hover:text-blue-400 hover:underline cursor-pointer text-left"
                >
                  {r.fullName || r.name || 'Unnamed Customer'}
                </button>
                {isPhotoNicVerified && (
                  <span
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold"
                    title="Photo & NIC Verified"
                  >
                    <BadgeCheck className="h-3 w-3 shrink-0" />
                    Photo NIC Verified
                  </span>
                )}
              </div>
              <div className="text-xs text-neutral-500 dark:text-neutral-400">
                {(() => {
                  const resolvedBlock = resolveBlockMunicipalityDisplay(blockMasterRecords, r);
                  return [r.village || '—', resolvedBlock.blockMunicipality, r.district || 'Murshidabad']
                    .filter(Boolean)
                    .join(' · ');
                })()}
                {r.pinCode ? ` - ${r.pinCode}` : ''} ({r.segment || 'Regular'})
              </div>
            </div>
          </div>
        );
      },
    },
    {
      key: 'mobile',
      header: 'Mobile / Verification',
      render: (r) => {
        const isLocked = isCustomerOtpConsentLocked(r);
        return (
          <div>
            <div className="font-mono text-xs text-neutral-900 dark:text-neutral-200">{formatIndianMobile(r.mobile)}</div>
            <div
              className={`text-[11px] flex items-center gap-1 ${
                isLocked
                  ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                  : 'text-neutral-500 dark:text-neutral-400'
              }`}
            >
              {isLocked && <Lock className="h-3 w-3 shrink-0" />}
              <span>{isLocked ? 'Fully Verified · Locked (Permanent)' : r.verificationStatus || 'Consent Verified'}</span>
            </div>
          </div>
        );
      },
    },
    {
      key: 'apps',
      header: 'Applications',
      render: (r) => (
        <span className="font-mono text-xs tabular-nums">
          {r.stats?.activeApplications ?? 0} active / {r.stats?.applicationCount ?? 0} total
        </span>
      ),
    },
    {
      key: 'balance',
      header: 'Paid / Due',
      align: 'right',
      render: (r) => (
        <div className="text-right font-mono text-xs tabular-nums">
          <div className="text-neutral-950 dark:text-white">
            {formatCurrency(r.stats?.totalPaid ?? r.totalBusiness ?? 0)}
          </div>
          {(r.stats?.pendingBalance ?? 0) > 0 && (
            <div className="text-amber-600 dark:text-amber-400">Due {formatCurrency(r.stats!.pendingBalance)}</div>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Action',
      align: 'right',
      render: (r) => (
        <div className="flex flex-wrap items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
          <Button size="sm" variant="outline" onClick={() => openProfile(r.customerId)}>
            360° Profile
          </Button>
          {!(r.deletedAt || r.isArchived) ? (
            <>
              {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && r.status !== 'Blocked' && (
                <Button
                  size="sm"
                  variant="outline"
                  loading={togglingStatusId === r.customerId}
                  onClick={() => handleQuickToggleStatus(r)}
                  title={r.status === 'Active' ? 'Mark customer Inactive' : 'Mark customer Active'}
                >
                  {r.status === 'Active' ? 'Set Inactive' : 'Activate'}
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onStartApplicationForCustomer(r.customerId)}
                icon={<FilePlus2 className="h-3 w-3" />}
              >
                New App
              </Button>
            </>
          ) : (
            currentUser.role === 'ADMIN' && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    try {
                      let restoredData: ErpCustomerItem;
                      try {
                        const restored = await erpApi.restoreCustomer(r.customerId);
                        restoredData = restored.data;
                      } catch (apiErr) {
                        const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
                        if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
                        restoredData = {
                          ...r,
                          deletedAt: null,
                          isArchived: false,
                          status: 'Active',
                          updatedAt: new Date().toISOString(),
                        };
                      }
                      await saveCustomerToFirestore(restoredData);
                      const cachedRestored = upsertCachedCustomer(restoredData, {
                        allowUntombstone: true,
                      });
                      setCachedCustomers(loadCachedCustomers());
                      setOptimisticCustomers((prev) => [
                        cachedRestored,
                        ...prev.filter((c) => c.customerId !== r.customerId),
                      ]);
                      setApiCustomers((prev) =>
                        prev.map((c) => (c.customerId === r.customerId ? cachedRestored : c))
                      );
                      window.dispatchEvent(new CustomEvent('mun:customers-changed'));
                      onShowToast('success', 'Customer Restored', r.customerId);
                      loadCustomers();
                    } catch (err) {
                      onShowToast('error', 'Restore Failed', extractFriendlyErrorMessage(err));
                    }
                  }}
                  icon={<RotateCcw className="h-3 w-3" />}
                >
                  Restore
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => setPermanentDeleteTarget(r)}
                  icon={<Trash2 className="h-3 w-3" />}
                >
                  Delete
                </Button>
              </>
            )
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-neutral-950 dark:text-white">
            Customer Management &amp; CRM
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={recoveringCloud}
            onClick={() => void handleRecoverVerifiedCustomers()}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
            title="Restore & sync all verified and active customer records from Firestore and local cache"
          >
            Sync / Recover Verified
          </Button>
          {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && (
            <Button
              variant={duplicateAnalysis.duplicateGroupCount > 0 ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => {
                setMergeError(null);
                if (duplicateAnalysis.groups.length > 0) {
                  loadDuplicateGroupIntoMerge(duplicateAnalysis.groups[0]);
                } else {
                  setMergeOpen(true);
                }
              }}
              icon={<GitMerge className="h-3.5 w-3.5" />}
            >
              Merge Duplicates{duplicateAnalysis.duplicateGroupCount > 0 ? ` (${duplicateAnalysis.duplicateGroupCount})` : ''}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setBulkOpen(true)}
            icon={<Upload className="h-3.5 w-3.5" />}
          >
            Bulk CSV Import
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => {
              setRegistrationSuccess(null);
              setCreateError(null);
              setFieldErrors({});
              setFieldNotices({});
              setDupOverridePrompt(null);
              if (!reservedRegIds && !reservationRecovery) {
                idempotencyKeyRef.current = crypto.randomUUID();
                createAttemptSeqRef.current = 0;
                correlationIdRef.current = crypto.randomUUID();
              }
              setNewConsents(createDefaultConsentsState());
              setCreateOpen(true);
            }}
            icon={<Plus className="h-3.5 w-3.5" />}
          >
            Register Customer
          </Button>
        </div>
      </div>

      {!activeFirebaseUid && (cloudSync.status === 'error' || cloudSync.status === 'offline') && (
        <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-lg px-4 py-3 text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            {cloudSync.errorMessage || 'Cloud database connection interrupted. Authenticated ERP server records remain protected.'}
          </span>
        </div>
      )}

      {/* Live Summary Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
            <span>Total Registered</span>
            <Users className="h-4 w-4 text-blue-600 dark:text-blue-400" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
            {summaryMetrics.totalCustomers}
          </div>
          <div className="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
            Active &amp; Inactive combined
          </div>
        </div>

        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
            <span>Active Customers</span>
            <UserCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {summaryMetrics.activeCustomers}
          </div>
          <div className="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
            Eligible for service intake
          </div>
        </div>

        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
            <span>Inactive Customers</span>
            <UserMinus className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
            {summaryMetrics.inactiveCustomers}
          </div>
          <div className="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
            Visible in registry · audit kept
          </div>
        </div>

        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
            <span>Duplicates Found</span>
            <AlertTriangle className="h-4 w-4 text-amber-500 dark:text-amber-400" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
            {summaryMetrics.duplicateGroupCount}
          </div>
          <div className="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
            {summaryMetrics.duplicateCustomerCount} matching profile(s)
          </div>
        </div>

        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
            <span>Total Business</span>
            <IndianRupee className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
            {formatCurrency(summaryMetrics.totalBusiness)}
          </div>
          <div className="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
            VIP count: {summaryMetrics.vipCustomers}
          </div>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Customer status filters">
            {(
              [
                { key: 'All', label: `All (${summaryMetrics.totalCustomers})` },
                { key: 'verified', label: `Verified (${summaryMetrics.verifiedCustomers})` },
                { key: 'Active', label: `Active (${summaryMetrics.activeCustomers})` },
                { key: 'Inactive', label: `Inactive (${summaryMetrics.inactiveCustomers})` },
                { key: 'Blocked', label: 'Blocked' },
                {
                  key: 'duplicates',
                  label: `Duplicates Found (${duplicateAnalysis.duplicateGroupCount})`,
                  highlight: duplicateAnalysis.duplicateGroupCount > 0,
                },
              ] as const
            ).map((tab) => {
              const selected = statusFilter.toLowerCase() === tab.key.toLowerCase();
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    setStatusFilter(tab.key);
                    setPage(1);
                  }}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                    selected
                      ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950 dark:border-white'
                      : 'highlight' in tab && tab.highlight
                        ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/50'
                        : 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {duplicateAnalysis.duplicateGroupCount > 0 && (currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => loadDuplicateGroupIntoMerge(duplicateAnalysis.groups[0])}
              icon={<GitMerge className="h-3.5 w-3.5 text-amber-600" />}
            >
              Review &amp; Merge Duplicates ({duplicateAnalysis.duplicateGroupCount})
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-neutral-100 dark:border-neutral-800">
          <div className="relative flex-1 min-w-[220px] max-w-sm">
            <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Search ID, name, mobile, village, PIN, PAN..."
              className="w-full h-9 pl-8 pr-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by segment"
              value={segmentFilter}
              onChange={(e) => {
                setSegmentFilter(e.target.value);
                setPage(1);
              }}
              className="h-9 px-2.5 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="All">All Segments</option>
              <option value="Regular">Regular</option>
              <option value="VIP">VIP</option>
              <option value="Individual">Individual</option>
              <option value="Corporate">Corporate</option>
              <option value="Government">Government</option>
              <option value="General">General</option>
            </select>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="h-9 px-2.5 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="All">All Status</option>
              <option value="verified">Verified ({summaryMetrics.verifiedCustomers})</option>
              <option value="Active">Active</option>
              <option value="Inactive">Inactive</option>
              <option value="Blocked">Blocked</option>
              <option value="duplicates">Duplicates Found ({duplicateAnalysis.duplicateGroupCount})</option>
            </select>
            <label className="inline-flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300 px-2">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(e) => {
                  setShowArchived(e.target.checked);
                  setPage(1);
                }}
              />
              Show Archived
            </label>
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
        <DataTable
          columns={columns}
          data={paginated.items}
          rowKey={(r) => r.customerId}
          loading={loading}
          pagination={paginated.pagination}
          onPageChange={setPage}
          onRowClick={(r) => openProfile(r.customerId)}
          emptyActionLabel={
            query || segmentFilter !== 'All' || statusFilter !== 'All' || showArchived
              ? 'Reset Filters'
              : undefined
          }
          onEmptyAction={() => {
            setQuery('');
            setSegmentFilter('All');
            setStatusFilter('All');
            setShowArchived(false);
            setPage(1);
          }}
        />
      </div>

      {/* Register Customer Modal */}
      <Modal
        isOpen={createOpen}
        onClose={() => {
          if (savingCustomer || retryingPhotoUpload) return;
          setCreateError(null);
          setRegistrationSuccess(null);
          setCreateOpen(false);
        }}
        title="Register New Customer (CRM)"
        description="Generates sequential Customer ID & Reference Number, persists customer data safely, and uploads verified photograph via authenticated backend storage."
        maxWidthClass="max-w-3xl"
      >
        {registrationSuccess ? (
          <div className="space-y-4 text-xs">
            <div
              className={`p-4 rounded-lg border flex flex-col sm:flex-row items-start sm:items-center gap-4 ${
                registrationSuccess.photoUploadPending
                  ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30'
                  : 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30'
              }`}
            >
              {isSafeRemotePhotoUrl(
                registrationSuccess.photoFallbackDataUrl || registrationSuccess.photoDownloadURL
              ) ? (
                <CustomerAvatar
                  name={registrationSuccess.customer.fullName}
                  src={
                    registrationSuccess.photoFallbackDataUrl ||
                    registrationSuccess.photoDownloadURL
                  }
                  sizeClassName="w-16 h-20"
                  roundedClassName="rounded-md"
                />
              ) : (
                <div
                  className={`w-16 h-20 rounded-md border bg-white dark:bg-neutral-900 flex items-center justify-center shrink-0 ${
                    registrationSuccess.photoUploadPending
                      ? 'border-amber-300 dark:border-amber-800 text-amber-600'
                      : 'border-emerald-200 dark:border-emerald-800 text-emerald-600'
                  }`}
                >
                  <User className="h-7 w-7" />
                </div>
              )}
              <div className="space-y-1.5 flex-1">
                <div
                  className={`flex items-center gap-1.5 text-sm font-bold ${
                    registrationSuccess.photoUploadPending
                      ? 'text-amber-800 dark:text-amber-300'
                      : 'text-emerald-800 dark:text-emerald-300'
                  }`}
                >
                  {registrationSuccess.photoUploadPending ? (
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                  )}
                  {registrationSuccess.photoUploadPending
                    ? 'Customer Registered — Photograph Upload Pending'
                    : 'Registration Successful & Saved'}
                </div>
                <div className="text-neutral-800 dark:text-neutral-200 font-medium text-sm">
                  {registrationSuccess.customer.fullName}
                </div>
                <div className="flex flex-wrap gap-3 font-mono text-xs pt-1">
                  <span className="px-2 py-1 rounded bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
                    Customer ID: <strong>{registrationSuccess.customerId}</strong>
                  </span>
                  <span className="px-2 py-1 rounded bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
                    Reference No: <strong>{registrationSuccess.referenceNo}</strong>
                  </span>
                </div>
                {registrationSuccess.photoUploadPending && (
                  <div className="mt-2 p-2.5 rounded border border-amber-300 dark:border-amber-800 bg-white/90 dark:bg-neutral-900/90 space-y-2">
                    <div className="text-[11px] font-medium text-amber-900 dark:text-amber-200">
                      {registrationSuccess.photoUploadError ||
                        'Photograph upload is pending backend storage availability. Customer record is saved and can be safely retried without creating a duplicate.'}
                    </div>
                    {registrationSuccess.pendingRetryPhoto && (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          loading={retryingPhotoUpload}
                          onClick={() => void handleRetryRegisteredCustomerPhoto()}
                        >
                          {retryingPhotoUpload
                            ? `Retrying Photo Upload (${photoUploadProgress ?? 0}%)...`
                            : 'Retry Photo Upload'}
                        </Button>
                        <span className="text-[11px] text-neutral-500">
                          Re-binds photo to {registrationSuccess.customerId} without duplicate record creation.
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="p-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-950/50">
              <CustomerIdCardPreview
                card={buildCustomerCardData(
                  {
                    ...registrationSuccess.customer,
                    blockMunicipality:
                      resolveBlockMunicipalityDisplay(
                        blockMasterRecords,
                        registrationSuccess.customer
                      ).blockMunicipality || undefined,
                  },
                  {
                    customerId: registrationSuccess.customerId,
                    referenceNo: registrationSuccess.referenceNo,
                    photoUrl: registrationSuccess.photoDownloadURL,
                    photoFallbackDataUrl: registrationSuccess.photoFallbackDataUrl,
                  }
                )}
                onShowToast={onShowToast}
              />
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const cid = registrationSuccess.customerId;
                  setRegistrationSuccess(null);
                  setCreateOpen(false);
                  void openProfile(cid);
                }}
              >
                Open 360° Profile
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setRegistrationSuccess(null);
                  resetRegistrationForm();
                }}
              >
                Register Another Customer
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => {
                  setRegistrationSuccess(null);
                  setCreateOpen(false);
                }}
              >
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCreateCustomer} className="space-y-4" noValidate>
            {photoUploadStatus && savingCustomer && (
              <div className="px-3 py-2 text-xs rounded border border-blue-200 dark:border-blue-900 bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-200">
                {photoUploadStatus}
              </div>
            )}
            {reservationRecovery && (
              <div
                role="status"
                className="p-3 border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30 rounded text-xs space-y-2"
              >
                <div className="font-semibold text-blue-900 dark:text-blue-200">
                  {reservationRecovery.status === 'RECOVERED_RESERVED'
                    ? `Reservation Verified: ${reservationRecovery.customerId}`
                    : reservationRecovery.status === 'SAFE_RETRY'
                    ? 'Ready to Retry Registration Safely'
                    : 'Verification Required Before Retrying'}
                </div>
                <p className="text-blue-800 dark:text-blue-300">{reservationRecovery.message}</p>
                <div className="flex flex-wrap gap-2">
                  {reservationRecovery.status === 'RECOVERED_RESERVED' ? (
                    <Button
                      type="submit"
                      size="sm"
                      variant="primary"
                      disabled={savingCustomer || verifyingReservation}
                    >
                      Complete Registration ({reservationRecovery.customerId})
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={verifyingReservation}
                      disabled={savingCustomer}
                      onClick={() => void handleVerifyPendingReservation()}
                    >
                      Verify Reservation
                    </Button>
                  )}
                  {reservationRecovery.status === 'SAFE_RETRY' && (
                    <Button
                      type="submit"
                      size="sm"
                      variant="primary"
                      disabled={savingCustomer || verifyingReservation}
                    >
                      Retry Registration
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={savingCustomer || verifyingReservation}
                    onClick={() => resetRegistrationForm()}
                  >
                    Start Fresh Attempt
                  </Button>
                </div>
              </div>
            )}
            {createError && (
              <div
                role="alert"
                className="px-3 py-2 text-xs rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 flex flex-wrap items-center justify-between gap-2"
              >
                <span>{createError}</span>
                {reservedRegIds && !reservationRecovery && (
                  <Button
                    type="submit"
                    size="sm"
                    variant="outline"
                    disabled={savingCustomer}
                  >
                    Retry Save
                  </Button>
                )}
              </div>
            )}
            {dupOverridePrompt && (
              <div className="p-3 border border-amber-400 bg-amber-50 dark:bg-amber-950/30 rounded text-xs space-y-2">
                <div className="font-semibold text-amber-800 dark:text-amber-300">{dupOverridePrompt}</div>
                {currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER' ? (
                  <div>
                    <label className="block font-medium mb-1">Authorized Override Reason (Manager/Admin Only)</label>
                    <input
                      type="text"
                      value={form.overrideDuplicateReason}
                      onChange={(e) => setForm({ ...form, overrideDuplicateReason: e.target.value })}
                      placeholder="e.g., Family member sharing phone with valid consent"
                      className="w-full h-9 px-3 border border-amber-300 rounded bg-white dark:bg-neutral-950 text-xs"
                    />
                  </div>
                ) : (
                  <div className="text-[11px] text-amber-900 dark:text-amber-200">
                    Only a Manager or Admin can authorize creation of a duplicate customer record.
                  </div>
                )}
              </div>
            )}

            <CustomerPhotoCapture
              value={selectedPhoto}
              onChange={(photo) => {
                setSelectedPhoto(photo);
                setFieldErrors((prev) => ({ ...prev, photo: '' }));
              }}
              disabled={savingCustomer}
              isModalOpen={createOpen}
              uploadProgress={photoUploadProgress}
            />
            {fieldErrors.photo && (
              <p className="text-xs text-red-600">{fieldErrors.photo}</p>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-medium mb-1">Full Name *</label>
                <input
                  required
                  value={form.fullName}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setForm({ ...form, fullName: nextVal });
                    setFieldErrors((prev) => ({
                      ...prev,
                      fullName: nextVal.trim() ? validateFullName(nextVal) || '' : '',
                    }));
                  }}
                  onBlur={() =>
                    setFieldErrors((prev) => ({
                      ...prev,
                      fullName: validateFullName(form.fullName) || '',
                    }))
                  }
                  className={`w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950 ${
                    fieldErrors.fullName
                      ? 'border-red-500 focus:outline-none'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                />
                {fieldErrors.fullName && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.fullName}</p>
                )}
              </div>

              <div>
                <label className="block font-medium mb-1">Father / Husband Name</label>
                <input
                  value={form.fatherOrHusbandName}
                  onChange={(e) => setForm({ ...form, fatherOrHusbandName: e.target.value })}
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium">Mobile Number *</label>
                  <span
                    className={`font-mono text-[11px] ${
                      form.mobile.length === 10
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-neutral-500'
                    }`}
                  >
                    {form.mobile.length}/10
                  </span>
                </div>
                <div
                  className={`flex rounded-md border overflow-hidden bg-white dark:bg-neutral-950 ${
                    fieldErrors.mobile
                      ? 'border-red-500'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                >
                  <span className="inline-flex items-center px-3 bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 text-xs font-mono font-medium border-r border-neutral-300 dark:border-neutral-700">
                    +91
                  </span>
                  <input
                    required
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    value={form.mobile}
                    onChange={(e) => {
                      const res = sanitizeMobileInput(e.target.value);
                      setForm({
                        ...form,
                        mobile: res.value,
                        whatsapp: form.sameAsMobile ? res.value : form.whatsapp,
                      });
                      setFieldNotices((prev) => ({ ...prev, mobile: res.notice || '' }));
                      setFieldErrors((prev) => ({
                        ...prev,
                        mobile:
                          res.value.length === 10
                            ? ''
                            : res.value.length > 0
                            ? `Mobile number must be exactly 10 digits (${res.value.length}/10).`
                            : '',
                      }));
                    }}
                    onBlur={() =>
                      setFieldErrors((prev) => ({
                        ...prev,
                        mobile: validateMobileNumber(form.mobile, true) || '',
                      }))
                    }
                    placeholder="9830000000"
                    className="w-full h-9 px-3 border-0 bg-transparent font-mono text-xs focus:outline-none"
                  />
                </div>
                {fieldErrors.mobile && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.mobile}</p>
                )}
                {!fieldErrors.mobile && fieldNotices.mobile && (
                  <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{fieldNotices.mobile}</p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <label className="block font-medium">WhatsApp</label>
                    <label className="inline-flex items-center gap-1 text-[11px] text-neutral-600 dark:text-neutral-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.sameAsMobile}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setForm({
                            ...form,
                            sameAsMobile: checked,
                            whatsapp: checked ? form.mobile : form.whatsapp,
                          });
                          if (checked) {
                            setFieldErrors((prev) => ({ ...prev, whatsapp: '' }));
                            setFieldNotices((prev) => ({ ...prev, whatsapp: '' }));
                          }
                        }}
                        className="rounded border-neutral-300"
                      />
                      <span>Same as Mobile</span>
                    </label>
                  </div>
                  <span className="font-mono text-[11px] text-neutral-500">
                    {(form.sameAsMobile ? form.mobile : form.whatsapp).length}/10
                  </span>
                </div>
                <div
                  className={`flex rounded-md border overflow-hidden bg-white dark:bg-neutral-950 ${
                    fieldErrors.whatsapp
                      ? 'border-red-500'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                >
                  <span className="inline-flex items-center px-3 bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 text-xs font-mono font-medium border-r border-neutral-300 dark:border-neutral-700">
                    +91
                  </span>
                  <input
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    value={form.sameAsMobile ? form.mobile : form.whatsapp}
                    disabled={form.sameAsMobile}
                    onChange={(e) => {
                      const res = sanitizeMobileInput(e.target.value);
                      setForm({ ...form, whatsapp: res.value });
                      setFieldNotices((prev) => ({ ...prev, whatsapp: res.notice || '' }));
                      setFieldErrors((prev) => ({
                        ...prev,
                        whatsapp: res.value
                          ? validateMobileNumber(res.value, false) || ''
                          : '',
                      }));
                    }}
                    placeholder="9830000000"
                    className="w-full h-9 px-3 border-0 bg-transparent font-mono text-xs focus:outline-none disabled:opacity-75"
                  />
                </div>
                {fieldErrors.whatsapp && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.whatsapp}</p>
                )}
                {!fieldErrors.whatsapp && fieldNotices.whatsapp && (
                  <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{fieldNotices.whatsapp}</p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium">Aadhaar (12 digits, Encrypted &amp; Masked)</label>
                  <span
                    className={`font-mono text-[11px] ${
                      form.aadhaarNumber.length === 12
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-neutral-500'
                    }`}
                  >
                    {form.aadhaarNumber.length}/12
                  </span>
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={12}
                  value={form.aadhaarNumber}
                  onChange={(e) => {
                    const res = sanitizeAadhaarInput(e.target.value);
                    setForm({ ...form, aadhaarNumber: res.value });
                    setFieldNotices((prev) => ({ ...prev, aadhaarNumber: res.notice || '' }));
                    setFieldErrors((prev) => ({
                      ...prev,
                      aadhaarNumber:
                        res.value.length === 0 || res.value.length === 12
                          ? ''
                          : `Aadhaar number must be exactly 12 digits (${res.value.length}/12).`,
                    }));
                  }}
                  onBlur={() =>
                    setFieldErrors((prev) => ({
                      ...prev,
                      aadhaarNumber: validateAadhaarNumber(form.aadhaarNumber, false) || '',
                    }))
                  }
                  placeholder="Optional 12-digit number"
                  className={`w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950 font-mono ${
                    fieldErrors.aadhaarNumber
                      ? 'border-red-500 focus:outline-none'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                />
                {fieldErrors.aadhaarNumber && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.aadhaarNumber}</p>
                )}
                {!fieldErrors.aadhaarNumber && fieldNotices.aadhaarNumber && (
                  <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{fieldNotices.aadhaarNumber}</p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium">PAN Number (AAAAA9999A)</label>
                  <span
                    className={`font-mono text-[11px] ${
                      /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(form.panNumber)
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-neutral-500'
                    }`}
                  >
                    {form.panNumber.length}/10
                  </span>
                </div>
                <input
                  type="text"
                  maxLength={10}
                  value={form.panNumber}
                  onChange={(e) => {
                    const res = sanitizePanInput(e.target.value);
                    setForm({ ...form, panNumber: res.value });
                    setFieldNotices((prev) => ({ ...prev, panNumber: res.notice || '' }));
                    setFieldErrors((prev) => ({
                      ...prev,
                      panNumber:
                        res.value.length === 0 || /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(res.value)
                          ? ''
                          : 'PAN must follow AAAAA9999A (5 letters, 4 digits, 1 letter).',
                    }));
                  }}
                  onBlur={() =>
                    setFieldErrors((prev) => ({
                      ...prev,
                      panNumber: validatePanNumber(form.panNumber, false) || '',
                    }))
                  }
                  placeholder="ABCDE1234F"
                  className={`w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950 font-mono uppercase ${
                    fieldErrors.panNumber
                      ? 'border-red-500 focus:outline-none'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                />
                {fieldErrors.panNumber && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.panNumber}</p>
                )}
                {!fieldErrors.panNumber && fieldNotices.panNumber && (
                  <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{fieldNotices.panNumber}</p>
                )}
              </div>

              <div>
                <label className="block font-medium mb-1">Village / Locality *</label>
                <input
                  required
                  value={form.village}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setForm({ ...form, village: nextVal });
                    setFieldErrors((prev) => ({
                      ...prev,
                      village: nextVal.trim() ? validateVillage(nextVal) || '' : '',
                    }));
                  }}
                  onBlur={() =>
                    setFieldErrors((prev) => ({
                      ...prev,
                      village: validateVillage(form.village) || '',
                    }))
                  }
                  className={`w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950 ${
                    fieldErrors.village
                      ? 'border-red-500 focus:outline-none'
                      : 'border-neutral-300 dark:border-neutral-700'
                  }`}
                />
                {fieldErrors.village && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.village}</p>
                )}
              </div>

              <div>
                <label className="block font-medium mb-1">Area Type</label>
                <select
                  aria-label="Registration Area Type"
                  value={form.areaType}
                  onChange={(e) => {
                    const nextArea = e.target.value as '' | BlockAreaType;
                    setForm((prev) => ({
                      ...prev,
                      areaType: nextArea,
                      blockMunicipalityId: '',
                      blockMunicipality: '',
                      wardId: '',
                      wardNo: '',
                    }));
                  }}
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                >
                  <option value="">Select Area Type</option>
                  <option value="Rural">Rural (Block)</option>
                  <option value="Urban">Urban (Municipality)</option>
                </select>
              </div>

              <div>
                <label className="block font-medium mb-1">Block / Municipality</label>
                {(() => {
                  const blockOptions = getBlockMunicipalityDropdownOptions(
                    blockMasterRecords,
                    form.areaType,
                    null
                  );
                  return (
                    <select
                      aria-label="Registration Block / Municipality"
                      disabled={!form.areaType}
                      value={form.blockMunicipalityId}
                      onChange={(e) => {
                        const chosen = blockOptions.find((opt) => opt.id === e.target.value);
                        setForm((prev) => ({
                          ...prev,
                          blockMunicipalityId: chosen?.id || '',
                          blockMunicipality: chosen?.name || '',
                          wardId: '',
                          wardNo: '',
                        }));
                      }}
                      className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                    >
                      <option value="">
                        {form.areaType ? 'Select Block / Municipality' : 'Select Area Type first'}
                      </option>
                      {blockOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  );
                })()}
              </div>

              <div>
                <label className="block font-medium mb-1">Ward</label>
                {(() => {
                  const wardOptions = getWardDropdownOptions(
                    wardMasterRecords,
                    form.blockMunicipalityId,
                    null
                  );
                  return (
                    <select
                      aria-label="Registration Ward"
                      disabled={!form.blockMunicipalityId || wardOptions.length === 0}
                      value={form.wardId}
                      onChange={(e) => {
                        const chosen = wardOptions.find((opt) => opt.wardId === e.target.value);
                        setForm((prev) => ({
                          ...prev,
                          wardId: chosen?.wardId || '',
                          wardNo: chosen?.storedValue || '',
                        }));
                      }}
                      className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                    >
                      <option value="">
                        {!form.blockMunicipalityId
                          ? 'Select Block / Municipality first'
                          : wardOptions.length === 0
                            ? 'No wards available for selected municipality'
                            : 'Select Ward (Optional)'}
                      </option>
                      {wardOptions.map((opt) => (
                        <option key={opt.wardId} value={opt.wardId}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  );
                })()}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium">District &amp; PIN Code</label>
                  <span
                    className={`font-mono text-[11px] ${
                      form.pinCode.length === 6
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-neutral-500'
                    }`}
                  >
                    PIN {form.pinCode.length}/6
                  </span>
                </div>
                <div className="flex gap-2">
                  <input
                    value={form.district}
                    onChange={(e) => setForm({ ...form, district: e.target.value })}
                    className="flex-1 h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  />
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={form.pinCode}
                    onChange={(e) => {
                      const res = sanitizePinCodeInput(e.target.value);
                      setForm({ ...form, pinCode: res.value });
                      setFieldNotices((prev) => ({ ...prev, pinCode: res.notice || '' }));
                      setFieldErrors((prev) => ({
                        ...prev,
                        pinCode:
                          res.value.length === 0 || res.value.length === 6
                            ? ''
                            : `PIN Code must be exactly 6 digits (${res.value.length}/6).`,
                      }));
                    }}
                    onBlur={() =>
                      setFieldErrors((prev) => ({
                        ...prev,
                        pinCode: validatePinCode(form.pinCode, false) || '',
                      }))
                    }
                    placeholder="6-digit PIN"
                    className={`w-28 h-9 px-3 border rounded bg-white dark:bg-neutral-950 font-mono ${
                      fieldErrors.pinCode
                        ? 'border-red-500 focus:outline-none'
                        : 'border-neutral-300 dark:border-neutral-700'
                    }`}
                  />
                </div>
                {fieldErrors.pinCode && (
                  <p className="mt-1 text-[11px] text-red-600">{fieldErrors.pinCode}</p>
                )}
                {!fieldErrors.pinCode && fieldNotices.pinCode && (
                  <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{fieldNotices.pinCode}</p>
                )}
              </div>

              <div>
                <label className="block font-medium mb-1">Country / Region</label>
                <input
                  value={form.country}
                  onChange={(e) => setForm({ ...form, country: e.target.value })}
                  placeholder="India"
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                />
              </div>

              <div>
                <label className="block font-medium mb-1">Customer Segment</label>
                <select
                  value={form.segment}
                  onChange={(e) => setForm({ ...form, segment: e.target.value as CustomerSegment })}
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                >
                  <option value="Regular">Regular</option>
                  <option value="VIP">VIP</option>
                  <option value="Individual">Individual</option>
                  <option value="Corporate">Corporate</option>
                  <option value="Government">Government</option>
                  <option value="General">General</option>
                </select>
              </div>
            </div>

            <div className="border-t border-neutral-200 dark:border-neutral-800 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div className="text-xs font-semibold">7-Category Customer Consents</div>
                <span className="text-[11px] text-emerald-700 dark:text-emerald-400">
                  All 7 consents auto-checked (No OTP needed · uncheck if customer opts out)
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                {CONSENT_LABELS.map((c) => (
                  <label key={c.key} className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(newConsents[c.key])}
                      onChange={(e) =>
                        setNewConsents((prev) => ({ ...prev, [c.key]: e.target.checked }))
                      }
                    />
                    <span>{c.label}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={savingCustomer}
                onClick={() => {
                  resetRegistrationForm();
                  setCreateOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={savingCustomer}
                disabled={savingCustomer || (Boolean(createError || Object.values(fieldErrors).some(Boolean)) && hasFormValidationErrors)}
              >
                Register Customer
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Customer 360 Profile Drawer/Modal */}
      <Modal
        isOpen={Boolean(profileData) || profileLoading}
        onClose={() => setProfileData(null)}
        title={profileData ? `${profileData.customer.fullName} · ${profileData.customer.customerId}` : 'Loading Customer...'}
        description="Complete 12-section Customer CRM Profile, OTP Verification, Consent Proof, Applications & ID Card"
        maxWidthClass="max-w-5xl"
      >
        {profileData && (() => {
          const visitDates = new Set<string>(
            [
              ...profileData.applications.map((a) => (a.submissionDate || a.createdAt || '').slice(0, 10)),
              ...profileData.payments.map((p) => (p.recordedAt || '').slice(0, 10)),
            ].filter(Boolean)
          );
          const custBalSummary = computeCustomerBalanceSummary({
            applications: profileData.applications,
            payments: profileData.payments,
            refunds: profileData.refunds ?? [],
            corrections: profileData.paymentCorrections ?? [],
          });
          const totalBilled = custBalSummary.totalBilled;
          const totalPaid = custBalSummary.netCollected;
          const totalBalanceDue = custBalSummary.balanceDue;
          return (
          <div className="space-y-4">
            {/* Persistent Customer 360 Cumulative Totals Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3 text-xs">
              <div>
                <div className="text-[11px] text-neutral-500">Customer ID</div>
                <div className="font-mono font-bold text-neutral-950 dark:text-white">
                  {profileData.customer.customerId}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-neutral-500">Total Visits</div>
                <div className="font-mono font-bold text-neutral-950 dark:text-white tabular-nums">
                  {Math.max(1, visitDates.size)} visit(s)
                </div>
              </div>
              <div>
                <div className="text-[11px] text-neutral-500">Total Services / Apps</div>
                <div className="font-mono font-bold text-neutral-950 dark:text-white tabular-nums">
                  {profileData.applications.length}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-neutral-500">Cumulative Paid</div>
                <div className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {formatCurrency(totalPaid)} <span className="text-neutral-400 font-normal">/ {formatCurrency(totalBilled)}</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-neutral-500">Total Balance Due</div>
                <div className={`font-mono font-bold tabular-nums ${totalBalanceDue > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                  {formatCurrency(totalBalanceDue)}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 pb-3">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['overview', 'Personal & Addresses'],
                    ['timeline', `Visit & Service Timeline (${Math.max(visitDates.size, profileData.applications.length > 0 ? 1 : 0)})`],
                    ['consents', '7 Consents & OTP'],
                    ['apps', `Applications (${profileData.applications.length})`],
                    ['bills', `Bills / Receipts (${profileData.applications.length + profileData.payments.length})`],
                    ['notes', 'Notes & Follow-ups'],
                    ['idcard', 'ID Card Print'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setProfileTab(id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded border cursor-pointer ${
                      profileTab === id
                        ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950'
                        : 'border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setProfileTab('idcard')}
                  icon={<Printer className="h-3.5 w-3.5" />}
                >
                  PVC ID Card
                </Button>
                {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openEditProfile(profileData.customer)}
                    icon={<Pencil className="h-3.5 w-3.5" />}
                  >
                    Edit Profile
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    const id = profileData.customer.customerId;
                    setProfileData(null);
                    onStartApplicationForCustomer(id);
                  }}
                  icon={<FilePlus2 className="h-3.5 w-3.5" />}
                >
                  + Add New Service
                </Button>
                {currentUser.role === 'ADMIN' && !(profileData.customer.deletedAt || profileData.customer.isArchived) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      try {
                        await erpApi.softDeleteCustomer(profileData.customer.customerId, 'Archived via CRM').catch((apiErr) => {
                          const msg = extractFriendlyErrorMessage(apiErr).toLowerCase();
                          if (!msg.includes('not found') && !msg.includes('404')) throw apiErr;
                        });
                        const archivedAt = new Date().toISOString();
                        const archivedRecord: ErpCustomerItem = {
                          ...profileData.customer,
                          deletedAt: archivedAt,
                          isArchived: true,
                          updatedAt: archivedAt,
                        };
                        await saveCustomerToFirestore(archivedRecord);
                        const cachedArchived = upsertCachedCustomer(archivedRecord);
                        setCachedCustomers(loadCachedCustomers());
                        setOptimisticCustomers((prev) => [
                          cachedArchived,
                          ...prev.filter((c) => c.customerId !== cachedArchived.customerId),
                        ]);
                        setApiCustomers((prev) =>
                          prev.map((c) =>
                            c.customerId === cachedArchived.customerId ? cachedArchived : c
                          )
                        );
                        setProfileData(null);
                        window.dispatchEvent(new CustomEvent('mun:customers-changed'));
                        loadCustomers();
                        onShowToast('info', 'Customer Archived');
                      } catch (err) {
                        onShowToast('error', 'Archive Failed', extractFriendlyErrorMessage(err));
                      }
                    }}
                    icon={<Trash2 className="h-3.5 w-3.5" />}
                  >
                    Archive
                  </Button>
                )}
                {currentUser.role === 'ADMIN' && (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => setPermanentDeleteTarget(profileData.customer)}
                    icon={<Trash2 className="h-3.5 w-3.5" />}
                  >
                    Delete Permanently
                  </Button>
                )}
              </div>
            </div>

            {profileTab === 'overview' && (() => {
              const savedProfilePhotoSrc = resolveCustomerPhotoCandidate(profileData.customer);
              const profilePhotoSrc =
                savedProfilePhotoSrc || photoFallbackMap[profileData.customer.customerId];
              const isPhotoNicVerified =
                Boolean(profileData.customer.photoNicVerified) ||
                (Boolean(profilePhotoSrc) && profileData.customer.photoNicVerified !== false);
              return (
              <div className="space-y-4 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                  <div className="flex items-start gap-3 pb-2 border-b border-neutral-100 dark:border-neutral-800">
                    <CustomerAvatar
                      name={profileData.customer.fullName || profileData.customer.name}
                      src={savedProfilePhotoSrc || undefined}
                      fallbackSrc={photoFallbackMap[profileData.customer.customerId]}
                      sizeClassName="w-16 h-20"
                      roundedClassName="rounded-md"
                    />
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="font-semibold text-sm">Identity &amp; Contact</div>
                        {isPhotoNicVerified && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                            <BadgeCheck className="h-3 w-3 shrink-0" />
                            Photo NIC Verified
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-neutral-500">
                        ID: {profileData.customer.customerId} · Ref:{' '}
                        {profileData.customer.referenceNo ||
                          `MCR-${profileData.customer.customerId.replace(/^MCC-/, '')}`}
                      </div>
                      {profileData.customer.photoNicVerifiedAt && (
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                          Photo Verified: {formatDateIST(profileData.customer.photoNicVerifiedAt.slice(0, 10))}
                        </div>
                      )}
                      {profileData.customer.panNumber && (
                        <div>
                          PAN: <span className="font-mono font-medium">{profileData.customer.panNumber}</span>
                        </div>
                      )}
                    </div>
                  </div>
                  <div>Father / Husband: <span className="font-medium">{profileData.customer.fatherOrHusbandName || '-'}</span></div>
                  <div>DOB / Gender: <span className="font-medium">{profileData.customer.dob || '-'} · {profileData.customer.gender}</span></div>
                  <div>
                    Mobile: <span className="font-mono font-medium">{formatIndianMobile(profileData.customer.mobile)}</span>{' '}
                    <span className={isCustomerOtpConsentLocked(profileData.customer) ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : ''}>
                      ({isCustomerOtpConsentLocked(profileData.customer) ? 'Fully Verified · Locked (Permanent)' : profileData.customer.verificationStatus})
                    </span>
                  </div>
                  <div>WhatsApp: <span className="font-mono font-medium">{formatIndianMobile(profileData.customer.whatsapp || profileData.customer.mobile)}</span></div>
                  <div>Email: <span className="font-medium">{profileData.customer.email || '-'}</span></div>
                  <div className="flex items-center justify-between pt-1">
                    <span>
                      Aadhaar: <span className="font-mono font-semibold">{decryptedAadhaar || profileData.customer.aadhaarMasked || 'Not Stored'}</span>
                    </span>
                    {currentUser.role === 'ADMIN' && profileData.customer.aadhaarMasked && !decryptedAadhaar && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={async () => {
                          try {
                            const res = await erpApi.decryptCustomerAadhaar(profileData.customer.customerId);
                            setDecryptedAadhaar(res.data.aadhaarFormatted);
                          } catch (err) {
                            onShowToast('error', 'Decrypt Failed', extractFriendlyErrorMessage(err));
                          }
                        }}
                      >
                        Decrypt (Audit Logged)
                      </Button>
                    )}
                  </div>
                </div>

                <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                  <div className="font-semibold text-sm">Addresses &amp; Summary</div>
                  <div>Present Address: <span className="font-medium">{profileData.customer.presentAddress}</span></div>
                  <div>Permanent Address: <span className="font-medium">{profileData.customer.permanentAddress}</span></div>
                  <div>
                    Area / Block / Municipality:{' '}
                    <span className="font-medium">
                      {(() => {
                        const resolvedBlock = resolveBlockMunicipalityDisplay(
                          blockMasterRecords,
                          profileData.customer
                        );
                        if (!resolvedBlock.blockMunicipality && !resolvedBlock.areaType) {
                          return '—';
                        }
                        return resolvedBlock.areaType
                          ? `${resolvedBlock.blockMunicipality || '—'} (${resolvedBlock.areaType})`
                          : resolvedBlock.blockMunicipality;
                      })()}
                    </span>
                  </div>
                  <div>
                    Ward:{' '}
                    <span className="font-medium">
                      {profileData.customer.wardNo || '—'}
                    </span>
                  </div>
                  <div>
                    Village / PS / District / Country:{' '}
                    <span className="font-medium">
                      {[
                        profileData.customer.village,
                        resolveBlockMunicipalityDisplay(blockMasterRecords, profileData.customer).blockMunicipality,
                        profileData.customer.policeStation,
                        profileData.customer.district,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                      {profileData.customer.pinCode ? ` - ${profileData.customer.pinCode}` : ''}, {profileData.customer.country || 'India'}
                    </span>
                  </div>
                  <div className="pt-2 border-t border-neutral-100 dark:border-neutral-800">
                    Payments Settled: <span className="font-mono font-bold">{formatCurrency(profileData.payments.filter((p) => p.verificationStatus === 'Confirmed' && !p.isVoided).reduce((s, p) => s + p.amount, 0))}</span>
                  </div>
                </div>
              </div>

              {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER' || currentUser.role === 'STAFF') && (
                <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-sm">Update Customer Photograph (Syncs Directly to PVC ID Card)</div>
                      <div className="text-[11px] text-neutral-500">
                        Upload, capture via webcam, or auto-resize a photo — saving immediately updates both Customer Profile and CR80 PVC ID Card.
                      </div>
                    </div>
                    {profilePhotoDraft && (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={savingProfilePhoto}
                        onClick={handleSaveProfilePhoto}
                      >
                        Save Photo to Profile &amp; ID Card
                      </Button>
                    )}
                  </div>
                  <CustomerPhotoCapture
                    value={profilePhotoDraft}
                    onChange={(photo) => setProfilePhotoDraft(photo)}
                    existingPhotoUrl={profilePhotoSrc || undefined}
                    disabled={savingProfilePhoto}
                    isModalOpen={Boolean(profileData)}
                    uploadProgress={profilePhotoUploadProgress}
                  />
                </div>
              )}
              </div>
              );
            })()}

            {profileTab === 'timeline' && (() => {
              const visitGroups = new Map<
                string,
                { date: string; apps: ErpApplicationItem[]; orphanPayments: ErpPaymentItem[] }
              >();
              const appNosWithApp = new Set(profileData.applications.map((a) => a.applicationNo));
              for (const app of profileData.applications) {
                const dateKey = (app.submissionDate || app.createdAt || '').slice(0, 10) || 'Unknown';
                const existing = visitGroups.get(dateKey) ?? { date: dateKey, apps: [], orphanPayments: [] };
                existing.apps.push(app);
                visitGroups.set(dateKey, existing);
              }
              for (const p of profileData.payments) {
                if (p.applicationNo && appNosWithApp.has(p.applicationNo)) continue;
                const dateKey = (p.recordedAt || '').slice(0, 10) || 'Unknown';
                const existing = visitGroups.get(dateKey) ?? { date: dateKey, apps: [], orphanPayments: [] };
                existing.orphanPayments.push(p);
                visitGroups.set(dateKey, existing);
              }
              const sortedDays = Array.from(visitGroups.values()).sort((a, b) => b.date.localeCompare(a.date));

              return (
                <div className="space-y-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded p-3">
                    <div>
                      <div className="font-semibold text-neutral-950 dark:text-white">
                        Chronological Visit &amp; Service History · {profileData.customer.customerId}
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        Every repeat visit adds applications &amp; receipts under this single permanent Customer ID.
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<FilePlus2 className="h-3.5 w-3.5" />}
                      onClick={() => {
                        const id = profileData.customer.customerId;
                        setProfileData(null);
                        onStartApplicationForCustomer(id);
                      }}
                    >
                      + Add New Service
                    </Button>
                  </div>

                  {sortedDays.length === 0 ? (
                    <div className="border border-dashed border-neutral-300 dark:border-neutral-700 rounded p-6 text-center text-neutral-500">
                      No service visits recorded for {profileData.customer.fullName} yet. Click &ldquo;+ Add New Service&rdquo; above to log the first visit.
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {sortedDays.map((group, idx) => {
                        const visitOrdinal = sortedDays.length - idx;
                        const dayPaid =
                          group.apps.reduce((s, a) => s + Number(a.financialSummary.netCollected ?? a.financialSummary.totalPaid ?? 0), 0) +
                          group.orphanPayments.filter((p) => p.verificationStatus === 'Confirmed' && !p.isVoided).reduce((s, p) => s + p.amount, 0);
                        const dayBilled = group.apps
                          .filter((a) => a.status !== 'Cancelled' && a.status !== 'Rejected')
                          .reduce(
                            (s, a) => s + Number(a.financialSummary.netPayable ?? a.financialSummary.serviceCharge ?? 0),
                            0
                          );
                        return (
                          <div key={group.date} className="border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
                            <div className="px-4 py-2.5 bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="font-mono font-bold text-neutral-950 dark:text-white">
                                  Visit #{visitOrdinal} · {group.date === 'Unknown' ? 'Date N/A' : formatDateIST(group.date)}
                                </span>
                                <span className="text-[11px] text-neutral-500">
                                  ({group.apps.length} service order{group.apps.length === 1 ? '' : 's'})
                                </span>
                              </div>
                              <div className="font-mono text-[11px] tabular-nums">
                                Billed <span className="font-semibold">{formatCurrency(dayBilled)}</span> · Paid{' '}
                                <span className="font-semibold text-emerald-700 dark:text-emerald-400">{formatCurrency(dayPaid)}</span>
                              </div>
                            </div>

                            <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                              {group.apps.map((app) => {
                                const linkedPays = profileData.payments.filter(
                                  (p) => p.applicationNo === app.applicationNo
                                );
                                const invNo = linkedPays.find((p) => p.invoiceNo)?.invoiceNo;
                                return (
                                  <div key={app.applicationNo} className="p-3 sm:p-4 flex flex-wrap items-start justify-between gap-3">
                                    <div className="space-y-1 min-w-0">
                                      <div className="font-mono font-bold text-neutral-950 dark:text-white">
                                        {app.applicationNo} · {app.serviceSnapshot.name}
                                      </div>
                                      <div className="text-neutral-600 dark:text-neutral-300">
                                        Status: <span className="font-semibold">{app.status}</span> · Payment:{' '}
                                        <span className="font-semibold">{app.financialSummary.paymentStatusDisplay || formatPaymentStatusLabel(app.financialSummary.paymentStatus)}</span>
                                        {invNo ? ` · Invoice ${invNo}` : ''}
                                      </div>
                                      {linkedPays.length > 0 && (
                                        <div className="flex flex-wrap gap-1.5 pt-1">
                                          {linkedPays.map((p) => (
                                            <span
                                              key={p.transactionId}
                                              className={`font-mono text-[11px] px-2 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 ${p.isVoided ? 'line-through text-neutral-400' : ''}`}
                                            >
                                              {p.receiptNo}: {formatCurrency(p.amount)} ({p.paymentMethod} · {p.isVoided ? 'VOIDED' : p.verificationStatus})
                                            </span>
                                          ))}
                                        </div>
                                      )}
                                    </div>

                                    <div className="flex items-center gap-3 shrink-0">
                                      <div className="text-right font-mono tabular-nums">
                                        <div className="font-semibold text-neutral-950 dark:text-white">
                                          Net {formatCurrency(app.financialSummary.netPayable ?? app.financialSummary.serviceCharge)}
                                        </div>
                                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                                          Paid {formatCurrency(app.financialSummary.netCollected)}
                                          {app.financialSummary.balanceDue > 0 && (
                                            <span className="text-amber-600 dark:text-amber-400">
                                              {' '}· Due {formatCurrency(app.financialSummary.balanceDue)}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                      {onOpenApplicationBill && (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          icon={<Printer className="h-3 w-3" />}
                                          onClick={() => {
                                            setProfileData(null);
                                            onOpenApplicationBill(app.applicationNo);
                                          }}
                                        >
                                          View / Print Bill
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}

                              {group.orphanPayments.map((p) => (
                                <div key={p.transactionId} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
                                  <div>
                                    <div className="font-mono font-bold">{p.receiptNo} · {p.serviceName}</div>
                                    <div className="text-neutral-500">
                                      {p.paymentMethod} · {p.verificationStatus}
                                    </div>
                                  </div>
                                  <div className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                                    {formatCurrency(p.amount)}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}

            {profileTab === 'consents' && (() => {
              const isOtpConsentLocked = isCustomerOtpConsentLocked(profileData.customer);
              const canonicalConsents = CANONICAL_CONSENT_DEFINITIONS.map((def) => {
                const matched = profileData.customer.consents?.find((c) => c.category === def.category);
                if (isOtpConsentLocked) {
                  return {
                    category: def.category,
                    label: def.label,
                    granted: true,
                    recordedAt:
                      matched?.recordedAt ||
                      profileData.customer.mobileOtpVerifiedAt ||
                      profileData.customer.updatedAt ||
                      profileData.customer.createdAt,
                    recordedBy: matched?.recordedBy || profileData.customer.createdBy || 'SYSTEM',
                    verificationMethod: 'OTP Verified + Digital Signature' as const,
                    locked: true,
                    lockedAt:
                      matched?.lockedAt ||
                      profileData.customer.mobileOtpVerifiedAt ||
                      matched?.recordedAt ||
                      profileData.customer.updatedAt ||
                      profileData.customer.createdAt,
                  };
                }
                return (
                  matched ?? {
                    category: def.category,
                    label: def.label,
                    granted: false,
                    recordedAt: null,
                    recordedBy: profileData.customer.createdBy || 'SYSTEM',
                    verificationMethod: 'Not Set' as const,
                    locked: false,
                    lockedAt: null,
                  }
                );
              });

              return (
                <div className="space-y-4 text-xs">
                  <div
                    className={`border rounded p-4 space-y-3 ${
                      isOtpConsentLocked
                        ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/25'
                        : 'border-neutral-200 dark:border-neutral-800'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-sm flex items-center gap-2">
                          <ShieldCheck className="h-4 w-4 text-emerald-600" />
                          OTP Mobile / WhatsApp Verification
                        </div>
                        {isOtpConsentLocked ? (
                          <div className="mt-1 text-[11px] text-emerald-800 dark:text-emerald-300">
                            Verified Mobile: <span className="font-mono font-semibold">{formatIndianMobile(profileData.customer.mobile)}</span> · Method: OTP Verified + Digital Signature · Verified{' '}
                            {profileData.customer.mobileOtpVerifiedAt
                              ? formatDateIST(profileData.customer.mobileOtpVerifiedAt.slice(0, 10))
                              : 'Confirmed'}
                          </div>
                        ) : (
                          <div className="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
                            Completing one-time OTP verification automatically marks all 7 privacy &amp; notification consents Done and permanently locks them.
                          </div>
                        )}
                      </div>

                      {isOtpConsentLocked ? (
                        <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-emerald-400 dark:border-emerald-700 bg-white dark:bg-neutral-900 text-emerald-700 dark:text-emerald-300 font-semibold text-xs">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          <Lock className="h-3 w-3 shrink-0" />
                          <span>Done · Verified &amp; Locked (Permanent)</span>
                        </div>
                      ) : (
                        <Button size="sm" variant="outline" onClick={handleSendCustomerOtp}>
                          Send Verification OTP
                        </Button>
                      )}
                    </div>

                    {!isOtpConsentLocked && otpChallenge && (
                      <div className="p-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded flex flex-wrap items-end gap-2">
                        <div>
                          <label className="block mb-1">Target Mobile</label>
                          <MobileNumberInput
                            value={otpChallenge.newMobile}
                            onChange={(val) => setOtpChallenge((prev) => (prev ? { ...prev, newMobile: val } : prev))}
                            heightClassName="h-8"
                            aria-label="Target OTP mobile number"
                          />
                        </div>
                        <div>
                          <label className="block mb-1">OTP Code {otpChallenge.sandboxOtpPreview ? `(Sandbox: ${otpChallenge.sandboxOtpPreview})` : ''}</label>
                          <input
                            value={otpChallenge.otpInput}
                            onChange={(e) => setOtpChallenge({ ...otpChallenge, otpInput: e.target.value })}
                            className="h-8 px-2 border rounded font-mono w-32"
                          />
                        </div>
                        <Button size="sm" variant="primary" onClick={handleVerifyCustomerOtp} icon={<UserCheck className="h-3.5 w-3.5" />}>
                          Confirm OTP
                        </Button>
                      </div>
                    )}
                  </div>

                  <div className="border border-neutral-200 dark:border-neutral-800 rounded p-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                      <div className="font-semibold text-sm">
                        7 Separate Consent Categories (Privacy &amp; Notification Gate)
                      </div>
                      {isOtpConsentLocked && (
                        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold">
                          <Lock className="h-3 w-3 shrink-0" />
                          <span>All 7 Consents Done · Verified &amp; Locked (Permanent)</span>
                        </div>
                      )}
                    </div>
                    <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                      {canonicalConsents.map((c) => {
                        const rowLocked = isOtpConsentLocked || Boolean(c.locked);
                        return (
                          <div key={c.category} className="py-2.5 flex flex-wrap items-center justify-between gap-4">
                            <div>
                              <div className="font-medium text-neutral-900 dark:text-neutral-100">{c.label}</div>
                              <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                                Method: {c.verificationMethod} · {c.recordedAt ? formatDateIST(c.recordedAt.slice(0, 10)) : 'Pending'}
                                {rowLocked ? ' · Permanent Lock Active' : ''}
                              </div>
                            </div>
                            {rowLocked ? (
                              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 font-semibold text-[11px] select-none">
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                                <Lock className="h-3 w-3 shrink-0" />
                                <span>Done · Verified &amp; Locked (Permanent)</span>
                              </span>
                            ) : (
                              <Button
                                size="sm"
                                variant={c.granted ? 'primary' : 'outline'}
                                onClick={() => handleToggleConsent(c.category, !c.granted)}
                              >
                                {c.granted ? 'Granted (Click to Revoke)' : 'Not Granted (Grant)'}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })()}

            {profileTab === 'apps' && (
              <div className="space-y-2 text-xs">
                {profileData.applications.length === 0 ? (
                  <p className="text-neutral-500">No applications linked to this customer yet.</p>
                ) : (
                  profileData.applications.map((a) => {
                    const discAmt = Number(a.discountAmount ?? a.financialSummary?.discountAmount ?? 0);
                    const subAmt = Number(a.subtotalAmount ?? a.financialSummary?.subtotalAmount ?? a.financialSummary.serviceCharge);
                    const statusDisp =
                      a.financialSummary.paymentStatusDisplay ||
                      (a.financialSummary.netPayable === 0 || a.financialSummary.isZeroPayableSettled
                        ? 'Fully Paid - Zero Payable'
                        : formatPaymentStatusLabel(a.financialSummary.paymentStatus));
                    return (
                      <div key={a.applicationNo} className="border border-neutral-200 dark:border-neutral-800 rounded p-3 flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="font-mono font-semibold">{a.applicationNo} · {a.serviceSnapshot.name}</div>
                          <div className="text-neutral-500">
                            Status: {a.status} · Target: {formatDateIST(a.expectedCompletionDate)} · Payment: {statusDisp}
                            {a.promisedPaymentDate && a.financialSummary.balanceDue > 0 ? (
                              <span className="ml-2 text-indigo-700 dark:text-indigo-400 font-medium">
                                · Promised: {formatDateIST(a.promisedPaymentDate)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex items-center gap-3">
                          <div className="font-mono text-right">
                            <div>{formatCurrency(a.financialSummary.netCollected)} paid</div>
                            <div className="text-neutral-500">
                              Net {formatCurrency(a.financialSummary.serviceCharge)}
                              {discAmt > 0 ? ` (Sub ${formatCurrency(subAmt)} - Disc ${formatCurrency(discAmt)})` : ''}
                            </div>
                          </div>
                          {onOpenApplicationBill && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setProfileData(null);
                                onOpenApplicationBill(a.applicationNo);
                              }}
                              icon={<Printer className="h-3 w-3" />}
                            >
                              View / Print Bill
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {profileTab === 'bills' && (() => {
              const bq = billSearch.trim().toLowerCase();
              const filteredApps = profileData.applications.filter(
                (a) =>
                  !bq ||
                  a.applicationNo.toLowerCase().includes(bq) ||
                  a.serviceSnapshot.name.toLowerCase().includes(bq)
              );
              const filteredPays = profileData.payments.filter(
                (p) =>
                  !bq ||
                  p.receiptNo.toLowerCase().includes(bq) ||
                  p.applicationNo.toLowerCase().includes(bq) ||
                  p.serviceName.toLowerCase().includes(bq)
              );
              return (
                <div className="space-y-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-neutral-600 dark:text-neutral-300">
                      All Service Acknowledgements &amp; Payment Receipts for <span className="font-semibold">{profileData.customer.fullName}</span>
                    </div>
                    <input
                      type="search"
                      value={billSearch}
                      onChange={(e) => setBillSearch(e.target.value)}
                      placeholder="Filter by Bill / Receipt / MCA No..."
                      className="h-8 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 w-64"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="font-semibold text-neutral-900 dark:text-white">
                      Service Bills / Acknowledgements ({filteredApps.length})
                    </div>
                    {filteredApps.length === 0 ? (
                      <p className="text-neutral-500">No service bills matched.</p>
                    ) : (
                      filteredApps.map((a) => {
                        const discAmt = Number(a.discountAmount ?? a.financialSummary?.discountAmount ?? 0);
                        const discReason = a.discountReason || a.financialSummary?.discountReason || '';
                        const statusDisp =
                          a.financialSummary.paymentStatusDisplay ||
                          (a.financialSummary.netPayable === 0 || a.financialSummary.isZeroPayableSettled
                            ? 'Fully Paid - Zero Payable'
                            : formatPaymentStatusLabel(a.financialSummary.paymentStatus));
                        return (
                          <div key={a.applicationNo} className="border border-neutral-200 dark:border-neutral-800 rounded p-3 flex flex-wrap items-center justify-between gap-3">
                            <div>
                              <div className="font-mono font-bold">{a.applicationNo} · {a.serviceSnapshot.name}</div>
                              <div className="text-neutral-500">
                                Issued: {formatDateIST((a.submissionDate || a.createdAt).slice(0, 10))} · Status: {a.status} · Payment: {statusDisp}
                                {a.promisedPaymentDate && a.financialSummary.balanceDue > 0 ? (
                                  <span className="ml-2 text-indigo-700 dark:text-indigo-400">
                                    · Promised: {formatDateIST(a.promisedPaymentDate)}
                                  </span>
                                ) : null}
                              </div>
                              {discAmt > 0 && (
                                <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                                  Discount Applied: -{formatCurrency(discAmt)}{discReason ? ` (${discReason})` : ''}
                                </div>
                              )}
                            </div>
                            <div className="flex items-center gap-3">
                              <div className="font-mono text-right tabular-nums">
                                <div className="font-semibold">{formatCurrency(a.financialSummary.serviceCharge)}</div>
                                <div className="text-emerald-700 dark:text-emerald-400">
                                  Paid {formatCurrency(a.financialSummary.netCollected)} · Due {formatCurrency(a.financialSummary.balanceDue)}
                                </div>
                              </div>
                              {onOpenApplicationBill && (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  onClick={() => {
                                    setProfileData(null);
                                    onOpenApplicationBill(a.applicationNo);
                                  }}
                                  icon={<Printer className="h-3 w-3" />}
                                >
                                  View / Print Bill
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="space-y-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                    <div className="font-semibold text-neutral-900 dark:text-white">
                      Payment Receipts ({filteredPays.length})
                    </div>
                    {filteredPays.length === 0 ? (
                      <p className="text-neutral-500">No payment receipts matched.</p>
                    ) : (
                      filteredPays.map((p) => (
                        <div key={p.transactionId} className="border border-neutral-200 dark:border-neutral-800 rounded p-3 flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <div className={`font-mono font-bold ${p.isVoided ? 'line-through text-neutral-400' : ''}`}>
                              {p.receiptNo} {p.invoiceNo ? `· ${p.invoiceNo}` : ''} · {p.applicationNo}
                            </div>
                            <div className="text-neutral-500">
                              {p.serviceName} · {p.paymentMethod} · {formatDateIST(p.recordedAt.slice(0, 10))} · {p.isVoided ? 'VOIDED' : p.verificationStatus}
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            <span className={`font-mono font-bold text-sm ${p.isVoided ? 'line-through text-neutral-400' : ''}`}>
                              {formatCurrency(p.amount)}
                            </span>
                            {onOpenApplicationBill && p.applicationNo && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setProfileData(null);
                                  onOpenApplicationBill(p.applicationNo);
                                }}
                                icon={<Printer className="h-3 w-3" />}
                              >
                                View / Print Bill
                              </Button>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              );
            })()}

            {profileTab === 'notes' && (
              <div className="space-y-3 text-xs">
                <form onSubmit={handleAddNote} className="flex flex-wrap gap-2">
                  <select
                    value={noteType}
                    onChange={(e) => setNoteType(e.target.value as 'INTERNAL_NOTE' | 'FOLLOW_UP')}
                    className="h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  >
                    <option value="INTERNAL_NOTE">Internal Note</option>
                    <option value="FOLLOW_UP">CRM Follow-up</option>
                  </select>
                  {noteType === 'FOLLOW_UP' && (
                    <input
                      type="date"
                      value={followUpDate}
                      onChange={(e) => setFollowUpDate(e.target.value)}
                      className="h-9 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                    />
                  )}
                  <input
                    value={noteInput}
                    onChange={(e) => setNoteInput(e.target.value)}
                    placeholder="Add CRM interaction note..."
                    className="flex-1 h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                  />
                  <Button type="submit" size="sm" variant="primary">Save</Button>
                </form>
                <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {profileData.customer.notesAndFollowUps.map((n) => (
                    <div key={n.id} className="py-2">
                      <span className="font-mono font-semibold mr-2">[{n.type}]</span>
                      <span>{n.text}</span>
                      <span className="ml-2 text-neutral-400">by {n.authorUserId}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {profileTab === 'idcard' && (
              <div className="space-y-4">
                <div className="p-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-950/50">
                  <CustomerIdCardPreview
                    card={buildCustomerCardData(
                      {
                        ...profileData.customer,
                        blockMunicipality:
                          resolveBlockMunicipalityDisplay(
                            blockMasterRecords,
                            profileData.customer
                          ).blockMunicipality || undefined,
                      },
                      {
                        photoFallbackDataUrl: photoFallbackMap[profileData.customer.customerId],
                      }
                    )}
                    onShowToast={onShowToast}
                  />
                </div>
                {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER' || currentUser.role === 'STAFF') && (
                  <div className="p-4 rounded-lg border border-neutral-200 dark:border-neutral-800 space-y-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">Change / Re-capture Photo on PVC ID Card</span>
                      {profilePhotoDraft && (
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          loading={savingProfilePhoto}
                          onClick={handleSaveProfilePhoto}
                        >
                          Save &amp; Sync Photo
                        </Button>
                      )}
                    </div>
                    <CustomerPhotoCapture
                      value={profilePhotoDraft}
                      onChange={(photo) => setProfilePhotoDraft(photo)}
                      existingPhotoUrl={
                        photoFallbackMap[profileData.customer.customerId] ||
                        resolveCustomerPhotoCandidate(profileData.customer) ||
                        undefined
                      }
                      disabled={savingProfilePhoto}
                      isModalOpen={Boolean(profileData)}
                      uploadProgress={profilePhotoUploadProgress}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
          );
        })()}
      </Modal>

      {/* Bulk CSV Import Modal */}
      <Modal
        isOpen={bulkOpen}
        onClose={() => setBulkOpen(false)}
        title="Bulk Customer CSV Import"
        description="Validate rows before committing sequential MCC Customer IDs."
        maxWidthClass="max-w-2xl"
      >
        <div className="space-y-3 text-xs">
          <textarea
            rows={6}
            value={csvInput}
            onChange={(e) => setCsvInput(e.target.value)}
            className="w-full p-3 font-mono border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
          />
          {bulkPreview && (
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 max-h-48 overflow-y-auto space-y-1">
              {bulkPreview.map((r) => (
                <div key={r.rowNumber} className="flex justify-between">
                  <span>Row {r.rowNumber}: {r.fullName} ({r.mobile})</span>
                  <span className={r.valid ? 'text-emerald-600 font-semibold' : 'text-red-600'}>
                    {r.valid ? 'Valid' : r.errors.join(', ')}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => handleBulkPreviewOrCommit(false)}>
              Validate Preview
            </Button>
            <Button size="sm" variant="primary" onClick={() => handleBulkPreviewOrCommit(true)}>
              Commit Valid Customers
            </Button>
          </div>
        </div>
      </Modal>

      {/* Admin / Manager Customer Merge Modal */}
      <Modal
        isOpen={mergeOpen}
        onClose={() => {
          setMergeError(null);
          setMergeOpen(false);
        }}
        title="Merge Duplicate Customers"
        description="Pick a surviving Primary record, select one or more Duplicate records, choose field values to keep, and re-link all applications, PVC orders, CSC orders, receipts, and ledger records."
        maxWidthClass="max-w-3xl"
      >
        {(() => {
          const allSelectedIds = Array.from(
            new Set([mergePrimary.trim(), ...mergeDuplicates].filter(Boolean))
          );
          const candidateRecords = allSelectedIds
            .map((id) => nonArchivedMergePool.find((c) => c.customerId === id))
            .filter((c): c is ErpCustomerItem => Boolean(c));

          const addDupId = (id: string) => {
            const clean = id.trim();
            if (!clean || clean === mergePrimary.trim()) return;
            setMergeDuplicates((prev) => Array.from(new Set([...prev, clean])));
          };
          const removeDupId = (id: string) => {
            setMergeDuplicates((prev) => prev.filter((item) => item !== id));
          };

          const fieldChoices: Array<{
            key: keyof typeof mergeFieldSelection;
            label: string;
            getVal: (c: ErpCustomerItem) => string;
          }> = [
            { key: 'fullName', label: 'Customer Name', getVal: (c) => c.fullName || c.name || '—' },
            { key: 'mobile', label: 'Mobile (+91)', getVal: (c) => formatIndianMobile(c.mobile) },
            { key: 'village', label: 'Village / Locality', getVal: (c) => c.village || '—' },
            { key: 'presentAddress', label: 'Present Address', getVal: (c) => c.presentAddress || c.village || '—' },
            { key: 'pinCode', label: 'PIN Code', getVal: (c) => c.pinCode || '—' },
            { key: 'district', label: 'District', getVal: (c) => c.district || '—' },
            { key: 'segment', label: 'Segment', getVal: (c) => c.segment || 'Regular' },
          ];

          return (
            <form onSubmit={handleMerge} className="space-y-4 text-xs" noValidate>
              {mergeError && (
                <div role="alert" className="px-3 py-2 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
                  {mergeError}
                </div>
              )}

              {/* Detected Duplicate Groups Quick Picker */}
              {duplicateAnalysis.groups.length > 0 && (
                <div className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/20 space-y-2">
                  <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center justify-between">
                    <span>Detected Duplicate Groups ({duplicateAnalysis.groups.length})</span>
                    <span className="text-[11px] font-normal">Click a group to load records below</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-36 overflow-y-auto">
                    {duplicateAnalysis.groups.map((grp) => (
                      <button
                        key={grp.groupId}
                        type="button"
                        onClick={() => loadDuplicateGroupIntoMerge(grp)}
                        className="text-left p-2 rounded border border-amber-200 dark:border-amber-800 bg-white dark:bg-neutral-900 hover:border-amber-500 transition-colors cursor-pointer"
                      >
                        <div className="font-semibold text-neutral-900 dark:text-white truncate">
                          {grp.customers[0]?.fullName} ({grp.customers.length} records)
                        </div>
                        <div className="text-[11px] text-amber-700 dark:text-amber-300 truncate">
                          {grp.matchReasons.join(' · ')}
                        </div>
                        <div className="text-[10px] font-mono text-neutral-500 truncate mt-0.5">
                          {grp.customers.map((c) => c.customerId).join(', ')}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Primary + Duplicate Selection */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">Primary Customer (Surviving Profile) *</label>
                  <select
                    value={mergePrimary}
                    onChange={(e) => {
                      const nextPrimary = e.target.value;
                      setMergePrimary(nextPrimary);
                      setMergeDuplicates((prev) => prev.filter((id) => id !== nextPrimary));
                      initFieldSelectionFromPrimary(nextPrimary);
                    }}
                    className="w-full h-9 px-2.5 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 font-mono text-xs"
                  >
                    <option value="">-- Select Primary Customer --</option>
                    {nonArchivedMergePool.map((c) => (
                      <option key={c.customerId} value={c.customerId}>
                        {c.customerId} · {c.fullName} ({formatIndianMobile(c.mobile)}) [{c.status}]
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-medium mb-1">Add Duplicate Customer to Merge *</label>
                  <div className="flex gap-1.5">
                    <select
                      value={mergeDuplicate}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val) {
                          addDupId(val);
                          setMergeDuplicate('');
                        }
                      }}
                      className="flex-1 h-9 px-2.5 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 font-mono text-xs"
                    >
                      <option value="">-- Pick Duplicate Record --</option>
                      {nonArchivedMergePool
                        .filter(
                          (c) =>
                            c.customerId !== mergePrimary &&
                            !mergeDuplicates.includes(c.customerId)
                        )
                        .map((c) => (
                          <option key={c.customerId} value={c.customerId}>
                            {c.customerId} · {c.fullName} ({formatIndianMobile(c.mobile)}) [{c.status}]
                          </option>
                        ))}
                    </select>
                  </div>
                </div>
              </div>

              {mergeDuplicates.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-medium text-neutral-700 dark:text-neutral-300">
                    Selected Duplicates to Merge into <span className="font-mono font-bold">{mergePrimary || '—'}</span> ({mergeDuplicates.length}):
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {mergeDuplicates.map((dupId) => {
                      const rec = nonArchivedMergePool.find((c) => c.customerId === dupId);
                      return (
                        <span
                          key={dupId}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-800 text-xs"
                        >
                          <span className="font-mono font-semibold">{dupId}</span>
                          {rec && <span className="text-neutral-500">({rec.fullName})</span>}
                          <button
                            type="button"
                            onClick={() => removeDupId(dupId)}
                            className="text-red-600 hover:text-red-700 font-bold ml-1 cursor-pointer"
                            aria-label={`Remove ${dupId}`}
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Field-by-Field Survival Selector */}
              {candidateRecords.length >= 2 && (
                <div className="border border-neutral-200 dark:border-neutral-800 rounded-lg p-3 space-y-2.5 bg-neutral-50/50 dark:bg-neutral-950/40">
                  <div className="font-semibold text-neutral-900 dark:text-white">
                    Choose Field Values to Keep on Primary Profile
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {fieldChoices.map((fc) => (
                      <div key={fc.key}>
                        <label className="block text-[11px] font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                          {fc.label}
                        </label>
                        <select
                          value={mergeFieldSelection[fc.key] || mergePrimary}
                          onChange={(e) =>
                            setMergeFieldSelection((prev) => ({ ...prev, [fc.key]: e.target.value }))
                          }
                          className="w-full h-8 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900 text-xs"
                        >
                          {candidateRecords.map((cand) => (
                            <option key={`${fc.key}-${cand.customerId}`} value={cand.customerId}>
                              {fc.getVal(cand)} ({cand.customerId})
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                    <div>
                      <label className="block text-[11px] font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                        Surviving Photo
                      </label>
                      <select
                        value={mergeFieldSelection.photoCustomerId || mergePrimary}
                        onChange={(e) =>
                          setMergeFieldSelection((prev) => ({
                            ...prev,
                            photoCustomerId: e.target.value,
                          }))
                        }
                        className="w-full h-8 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900 text-xs"
                      >
                        {candidateRecords.map((cand) => (
                          <option key={`photo-${cand.customerId}`} value={cand.customerId}>
                            {resolveCustomerPhotoCandidate(cand) ? 'Has Verified Photo' : 'No Photo'} ({cand.customerId})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block font-medium mb-1">Merge Audit Reason *</label>
                <input
                  required
                  value={mergeReason}
                  onChange={(e) => setMergeReason(e.target.value)}
                  placeholder="Same citizen registered twice under alternate mobile / walk-in entry"
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setMergeError(null);
                    setMergeOpen(false);
                  }}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" variant="primary" loading={merging}>
                  Merge &amp; Re-link Records
                </Button>
              </div>
            </form>
          );
        })()}
      </Modal>
      {/* Edit Customer Profile Modal */}
      <Modal
        isOpen={editOpen}
        onClose={() => setEditOpen(false)}
        title={`Edit Customer · ${editForm.customerId}`}
        description="Updates profile fields and photograph across backend, Cloud Firestore, and CR80 PVC ID Card."
        maxWidthClass="max-w-2xl"
      >
        <form onSubmit={handleSaveEdit} className="space-y-3 text-xs">
          <CustomerPhotoCapture
            value={editPhoto}
            onChange={(photo) => setEditPhoto(photo)}
            existingPhotoUrl={
              photoFallbackMap[editForm.customerId] ||
              resolveCustomerPhotoCandidate(
                customers.find((c) => c.customerId === editForm.customerId) || {}
              ) ||
              undefined
            }
            disabled={savingEdit}
            isModalOpen={editOpen}
            uploadProgress={editPhotoUploadProgress}
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium mb-1">Full Name *</label>
              <input
                required
                value={editForm.fullName}
                onChange={(e) => setEditForm((prev) => ({ ...prev, fullName: e.target.value }))}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Mobile Number * (10-Digit)</label>
              <input
                required
                type="text"
                inputMode="numeric"
                maxLength={10}
                value={editForm.mobile}
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                  setEditForm((prev) => ({ ...prev, mobile: val }));
                }}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">WhatsApp Number</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={10}
                value={editForm.whatsapp}
                onChange={(e) => {
                  const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                  setEditForm((prev) => ({ ...prev, whatsapp: val }));
                }}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 font-mono"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Father / Husband Name</label>
              <input
                value={editForm.fatherOrHusbandName}
                onChange={(e) => setEditForm((prev) => ({ ...prev, fatherOrHusbandName: e.target.value }))}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Email</label>
              <input
                type="email"
                value={editForm.email}
                onChange={(e) => setEditForm((prev) => ({ ...prev, email: e.target.value }))}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Village / Locality</label>
              <input
                value={editForm.village}
                onChange={(e) => setEditForm((prev) => ({ ...prev, village: e.target.value }))}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Area Type</label>
              <select
                aria-label="Edit Area Type"
                value={editForm.areaType}
                onChange={(e) => {
                  const nextArea = e.target.value as '' | BlockAreaType;
                  setEditForm((prev) => ({
                    ...prev,
                    areaType: nextArea,
                    blockMunicipalityId: '',
                    blockMunicipality: '',
                    wardId: '',
                    wardNo: '',
                  }));
                }}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              >
                <option value="">Select Area Type</option>
                <option value="Rural">Rural (Block)</option>
                <option value="Urban">Urban (Municipality)</option>
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1">Block / Municipality</label>
              {(() => {
                const editBlockOptions = getBlockMunicipalityDropdownOptions(
                  blockMasterRecords,
                  editForm.areaType,
                  {
                    id: editForm.blockMunicipalityId,
                    name: editForm.blockMunicipality,
                  }
                );
                const selectedValue =
                  editBlockOptions.find((opt) => opt.id === editForm.blockMunicipalityId)?.id ||
                  editBlockOptions.find(
                    (opt) =>
                      editForm.blockMunicipality &&
                      opt.name.toLowerCase() === editForm.blockMunicipality.trim().toLowerCase()
                  )?.id ||
                  '';
                return (
                  <select
                    aria-label="Edit Block / Municipality"
                    disabled={!editForm.areaType && editBlockOptions.length === 0}
                    value={selectedValue}
                    onChange={(e) => {
                      const chosen = editBlockOptions.find((opt) => opt.id === e.target.value);
                      setEditForm((prev) => ({
                        ...prev,
                        areaType: chosen?.areaType || prev.areaType,
                        blockMunicipalityId: chosen && !chosen.isLegacyUnmatched ? chosen.id : '',
                        blockMunicipality: chosen?.name || '',
                        wardId: '',
                        wardNo: '',
                      }));
                    }}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                  >
                    <option value="">
                      {editForm.areaType ? 'Select Block / Municipality' : 'Select Area Type first'}
                    </option>
                    {editBlockOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                );
              })()}
            </div>
            <div>
              <label className="block font-medium mb-1">Ward</label>
              {(() => {
                const editWardOptions = getWardDropdownOptions(
                  wardMasterRecords,
                  editForm.blockMunicipalityId,
                  {
                    wardId: editForm.wardId,
                    wardNo: editForm.wardNo,
                  }
                );
                const editWardNum = parseWardNumberValue(editForm.wardNo);
                const selectedWardValue =
                  editWardOptions.find((opt) => opt.wardId === editForm.wardId)?.wardId ||
                  editWardOptions.find(
                    (opt) =>
                      editForm.wardNo &&
                      (opt.storedValue.toLowerCase() === editForm.wardNo.trim().toLowerCase() ||
                        opt.wardNo === editForm.wardNo.trim() ||
                        (editWardNum !== null &&
                          parseWardNumberValue(opt.wardNo) === editWardNum))
                  )?.wardId ||
                  '';
                return (
                  <select
                    aria-label="Edit Ward"
                    disabled={!editForm.blockMunicipalityId || editWardOptions.length === 0}
                    value={selectedWardValue}
                    onChange={(e) => {
                      const chosen = editWardOptions.find((opt) => opt.wardId === e.target.value);
                      setEditForm((prev) => ({
                        ...prev,
                        wardId: chosen && !chosen.isLegacyUnmatched ? chosen.wardId : '',
                        wardNo: chosen?.storedValue || '',
                      }));
                    }}
                    className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                  >
                    <option value="">
                      {!editForm.blockMunicipalityId
                        ? 'Select Block / Municipality first'
                        : editWardOptions.length === 0
                          ? 'No wards available for selected municipality'
                          : 'Select Ward (Optional)'}
                    </option>
                    {editWardOptions.map((opt) => (
                      <option key={opt.wardId} value={opt.wardId}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                );
              })()}
            </div>
            <div>
              <label className="block font-medium mb-1">District</label>
              <input
                value={editForm.district}
                onChange={(e) => setEditForm((prev) => ({ ...prev, district: e.target.value }))}
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Country / Region</label>
              <input
                value={editForm.country}
                onChange={(e) => setEditForm((prev) => ({ ...prev, country: e.target.value }))}
                placeholder="India"
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block font-medium">PIN Code</label>
                <span className="font-mono text-[11px] text-neutral-500">{editForm.pinCode.length}/6</span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={editForm.pinCode}
                onChange={(e) => {
                  const res = sanitizePinCodeInput(e.target.value);
                  setEditForm((prev) => ({ ...prev, pinCode: res.value }));
                  setEditPinNotice(res.notice || null);
                  setEditPinError(
                    res.value.length === 0 || res.value.length === 6
                      ? null
                      : `PIN Code must be exactly 6 digits (${res.value.length}/6).`
                  );
                }}
                className={`w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950 font-mono ${
                  editPinError
                    ? 'border-red-500 focus:outline-none'
                    : 'border-neutral-300 dark:border-neutral-700'
                }`}
              />
              {editPinError && <p className="mt-1 text-[11px] text-red-600">{editPinError}</p>}
              {!editPinError && editPinNotice && (
                <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{editPinNotice}</p>
              )}
            </div>
            <div>
              <label className="block font-medium mb-1">Segment</label>
              <select
                value={editForm.segment}
                onChange={(e) =>
                  setEditForm((prev) => ({
                    ...prev,
                    segment: e.target.value as CustomerSegment,
                  }))
                }
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              >
                <option value="Regular">Regular</option>
                <option value="VIP">VIP</option>
                <option value="Individual">Individual</option>
                <option value="Corporate">Corporate</option>
                <option value="Government">Government</option>
                <option value="General">General</option>
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1">Status</label>
              <select
                value={editForm.status}
                onChange={(e) =>
                  setEditForm((prev) => ({
                    ...prev,
                    status: e.target.value as 'Active' | 'Inactive' | 'Blocked',
                  }))
                }
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
              >
                <option value="Active">Active</option>
                <option value="Inactive">Inactive</option>
                <option value="Blocked">Blocked</option>
              </select>
            </div>
          </div>
          <div>
            <label className="block font-medium mb-1">Present Address</label>
            <input
              value={editForm.presentAddress}
              onChange={(e) => setEditForm((prev) => ({ ...prev, presentAddress: e.target.value }))}
              className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setEditOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" variant="primary" loading={savingEdit}>
              Save Changes
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={Boolean(permanentDeleteTarget)}
        onClose={() => !deletingPermanent && setPermanentDeleteTarget(null)}
        title="Permanently Delete Customer?"
        description="This permanently removes the customer record from both backend storage and Firestore so it will never return."
        maxWidthClass="max-w-md"
      >
        {permanentDeleteTarget && (
          <div className="space-y-4 text-xs">
            <div className="p-3 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200">
              <div className="font-semibold">{permanentDeleteTarget.fullName}</div>
              <div className="font-mono mt-0.5">
                {permanentDeleteTarget.customerId} · {formatIndianMobile(permanentDeleteTarget.mobile)}
              </div>
            </div>
            <p className="text-neutral-600 dark:text-neutral-400">
              Customers with active applications or confirmed financial payments are protected and must have those records archived/deleted first.
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={deletingPermanent}
                onClick={() => setPermanentDeleteTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="danger"
                loading={deletingPermanent}
                onClick={handlePermanentDeleteCustomer}
                icon={<Trash2 className="h-3.5 w-3.5" />}
              >
                Permanently Delete
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
