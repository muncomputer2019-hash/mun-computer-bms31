import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FilePlus2,
  Lock,
  Mail,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Trash2,
  UserCheck,
  Zap,
} from 'lucide-react';
import {
  AnnapurnaCaseAuditEntry,
  AnnapurnaCaseRecord,
  AnnapurnaFollowUpTask,
  AnnapurnaModuleSettings,
  AnnapurnaPortalReference,
  AnnapurnaRoleKey,
  AnnapurnaStatusConfig,
  CASE_MANAGEMENT_RATION_CATEGORIES,
  CASE_MANAGEMENT_RATION_CATEGORY_LABELS,
  CaseManagementRationCategory,
  DEFAULT_ANNAPURNA_CHECKLIST,
  MERGED_WCD_SWM_DEPT_CODE,
  MERGED_WCD_SWM_DEPT_NAME,
  createDefaultAnnapurnaSettings,
  filterSelectableAnnapurnaPortalDepartments,
  formatPortalScopeLabel,
  isWbsedclDepartment,
  isWcdSocialWelfareDepartment,
  normalizePortalDepartmentScope,
} from '../../../shared/annapurnaTypes';
import { Button } from '../../components/Button';
import { MobileNumberInput } from '../../components/MobileNumberInput';
import { Modal } from '../../components/Modal';
import { StatusText } from '../../components/StatusText';
import { AnnapurnaCalendarAdminTab } from '../../components/annapurna/AnnapurnaCalendarAdminTab';
import { AnnapurnaCaseDossierModal } from '../../components/annapurna/AnnapurnaCaseDossierModal';
import { AnnapurnaSettingsAdminTab } from '../../components/annapurna/AnnapurnaSettingsAdminTab';
import { UserProfile } from '../../modules/types';
import {
  annapurnaApi,
  AnnapurnaCustomerSearchItem,
  AnnapurnaDayScheduleResponse,
  AnnapurnaDaySlotInfo,
  AnnapurnaDuplicateCheckResult,
  AnnapurnaFollowUpsResponse,
  AnnapurnaSchedulerSnapshot,
  saveAnnapurnaCaseToFirestore,
  subscribeAnnapurnaCasesFromFirestore,
  subscribeAnnapurnaFollowUpSlotsLive,
  subscribeAnnapurnaSettingsLive,
} from '../../services/annapurnaFirestore';
import { useCloudSync } from '../../services/cloudSync';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { formatDateIST, formatINR, getCurrentFyLabelIST, getTodayIsoIST } from '../../services/formatters';
import { API_SYNC_TOPICS, subscribeApiResource } from '../../services/realtimeApiSync';
import { SecurityApiError } from '../../services/securityApi';
import {
  BlockAreaType,
  getBlockMunicipalityDropdownOptions,
  getWardDropdownOptions,
  parseWardNumberValue,
  resolveBlockMunicipalityDisplay,
  useBlockMunicipalityMaster,
  useWardMaster,
} from '../../services/blockMunicipalityApi';

interface AnnapurnaYojanaPageProps {
  currentUser: UserProfile;
  autoOpenCreate?: boolean;
  onConsumeAutoOpenCreate?: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

function diffCalendarDaysIST(fromIso?: string | null, toIso?: string | null): number {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(fromIso || '').trim());
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(toIso || '').trim());
  if (!m1 || !m2) return 0;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((t2 - t1) / 86_400_000);
}

function isAnnapurnaSlotSelectable(
  slot: AnnapurnaDaySlotInfo | undefined,
  dayData: AnnapurnaDayScheduleResponse | null | undefined,
  canOverrideAdvanceOverride?: boolean
): boolean {
  if (!slot || !dayData) return false;
  if (dayData.isClosed || !dayData.isWorkingDay || dayData.isPastDate) return false;
  if ((dayData.remainingCapacity ?? 0) <= 0) return false;
  if (
    dayData.isBeyondAdvanceWindow &&
    !(canOverrideAdvanceOverride ?? dayData.canOverrideAdvanceBooking)
  ) {
    return false;
  }
  const capacity = Math.max(1, Number(slot.capacity ?? slot.maxCustomersPerSlot ?? 1) || 1);
  const booked = Math.max(0, Number(slot.bookedCount ?? 0) || 0);
  if (slot.status !== 'AVAILABLE' || slot.isFull || slot.isLocked || booked >= capacity) {
    return false;
  }
  return true;
}

function resolveDefaultCreateStatus(statuses: AnnapurnaStatusConfig[]): string {
  const active = (statuses || []).filter((s) => s.active && !s.archivedAt);
  const underProcess = active.find(
    (s) =>
      s.label.replace(/\s+/g, ' ').trim().toLowerCase() === 'under process' ||
      String(s.code || '').trim().toUpperCase() === 'UNDER_PROCESS'
  );
  if (underProcess) return underProcess.label;
  const markedDefault = active.find((s) => s.isDefault);
  if (markedDefault) return markedDefault.label;
  return active[0]?.label || 'Under Process';
}

function formatTime12hIST(iso?: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const d = formatDateIST(dt);
  const t = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(dt);
  return `${d} ${t} IST`;
}

export const AnnapurnaYojanaPage: React.FC<AnnapurnaYojanaPageProps> = ({
  currentUser,
  autoOpenCreate = false,
  onConsumeAutoOpenCreate,
  onShowToast,
}) => {
  const cloudSync = useCloudSync();
  const [activeTab, setActiveTab] = useState<'cases' | 'calendar' | 'settings' | 'audit'>('cases');
  const [followUpBucket, setFollowUpBucket] = useState<'overdue' | 'today' | 'upcoming' | 'completed'>('today');

  const [baseCases, setBaseCases] = useState<AnnapurnaCaseRecord[]>([]);
  const [cloudCases, setCloudCases] = useState<AnnapurnaCaseRecord[]>([]);
  const [settings, setSettings] = useState<AnnapurnaModuleSettings>(() => createDefaultAnnapurnaSettings());
  const [schedulerSnapshot, setSchedulerSnapshot] = useState<AnnapurnaSchedulerSnapshot | null>(null);
  const [followUpsData, setFollowUpsData] = useState<AnnapurnaFollowUpsResponse>({
    todayIst: '',
    overdue: [],
    today: [],
    upcoming: [],
    completed: [],
    all: [],
  });
  const [auditLogs, setAuditLogs] = useState<AnnapurnaCaseAuditEntry[]>([]);

  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [showArchived, setShowArchived] = useState(false);

  // Selected Case Dossier
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);

  // New Case Modal State
  const [createOpen, setCreateOpen] = useState(false);
  const [savingCreate, setSavingCreate] = useState(false);

  // Customer Search (Existing Customer Integration)
  const [customerQuery, setCustomerQuery] = useState('');
  const [customerResults, setCustomerResults] = useState<AnnapurnaCustomerSearchItem[]>([]);
  const [searchingCustomers, setSearchingCustomers] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<AnnapurnaCustomerSearchItem | null>(null);

  // Case Form Fields
  const { records: blockMasterRecords } = useBlockMunicipalityMaster();
  const { wards: wardMasterRecords } = useWardMaster();
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [guardianName, setGuardianName] = useState('');
  const [mobile, setMobile] = useState('');
  const [whatsapp, setWhatsapp] = useState('');
  const [whatsappSameAsMobile, setWhatsappSameAsMobile] = useState(false);
  const [aadhaarMaskedView, setAadhaarMaskedView] = useState('');
  const [panMaskedView, setPanMaskedView] = useState('');
  const [village, setVillage] = useState('');
  const [areaType, setAreaType] = useState<'' | BlockAreaType>('');
  const [blockMunicipalityId, setBlockMunicipalityId] = useState('');
  const [blockMunicipality, setBlockMunicipality] = useState('');
  const [wardId, setWardId] = useState('');
  const [wardNo, setWardNo] = useState('');
  const [district, setDistrict] = useState('');
  const [pinCode, setPinCode] = useState('');
  const [country, setCountry] = useState('');
  const [headOfFamilyName, setHeadOfFamilyName] = useState('');
  const [rationCardNumber, setRationCardNumber] = useState('');
  const [rationCardCategory, setRationCardCategory] = useState<CaseManagementRationCategory>('PHH');
  const [aadhaarLast4, setAadhaarLast4] = useState('');
  const [serviceCharge, setServiceCharge] = useState('');
  const [govtFee, setGovtFee] = useState('');
  const [portalClaimRefNo, setPortalClaimRefNo] = useState('');
  const [portalClaimDepartmentCode, setPortalClaimDepartmentCode] = useState('CITIZEN_PORTAL');
  const [portalReferences, setPortalReferences] = useState<AnnapurnaPortalReference[]>([
    { scope: 'CITIZEN_PORTAL', refNo: '' },
  ]);
  const [initialStatus, setInitialStatus] = useState('Under Process');
  const [addStatusOpen, setAddStatusOpen] = useState(false);
  const [newCustomStatusInput, setNewCustomStatusInput] = useState('');
  const [savingCustomStatus, setSavingCustomStatus] = useState(false);
  const [customStatusError, setCustomStatusError] = useState<string | null>(null);
  const createOpenRef = React.useRef(createOpen);
  createOpenRef.current = createOpen;
  const [followUpIntervalDays, setFollowUpIntervalDays] = useState<number | null>(null);
  const [followUpCustomDaysInput, setFollowUpCustomDaysInput] = useState('');
  const [followUpManualDateInput, setFollowUpManualDateInput] = useState('');
  const [nextFollowUpDate, setNextFollowUpDate] = useState('');
  const [followUpShiftReason, setFollowUpShiftReason] = useState<string | null>(null);
  const [followUpPreviewError, setFollowUpPreviewError] = useState<string | null>(null);
  const [loadingFollowUpPreview, setLoadingFollowUpPreview] = useState(false);
  const [followUpRequestedDate, setFollowUpRequestedDate] = useState('');
  const [followUpSlotsData, setFollowUpSlotsData] = useState<AnnapurnaDayScheduleResponse | null>(null);
  const [loadingFollowUpSlots, setLoadingFollowUpSlots] = useState(false);
  const [followUpSlotSelection, setFollowUpSlotSelection] = useState<string>('__AUTO__');
  const [followUpSlotSyncedAt, setFollowUpSlotSyncedAt] = useState<string | null>(null);
  const [followUpSlotAutoSyncNotice, setFollowUpSlotAutoSyncNotice] = useState<string | null>(null);
  const [followUpSlotManualAlert, setFollowUpSlotManualAlert] = useState<string | null>(null);
  const [advanceBookingReason, setAdvanceBookingReason] = useState('');
  const [remarks, setRemarks] = useState('');
  const [smsConsentGranted, setSmsConsentGranted] = useState(false);
  const [whatsappConsentGranted, setWhatsappConsentGranted] = useState(false);

  // Duplicate Warning & Override State
  const [dupCheck, setDupCheck] = useState<AnnapurnaDuplicateCheckResult | null>(null);
  const [duplicateOverride, setDuplicateOverride] = useState(false);
  const [duplicateOverrideReason, setDuplicateOverrideReason] = useState('');

  const roleKey = currentUser.role as AnnapurnaRoleKey;
  const hasPerm = useCallback(
    (k: keyof AnnapurnaModuleSettings['permissionMatrix']) =>
      (settings.permissionMatrix[k] || []).includes(roleKey),
    [roleKey, settings.permissionMatrix]
  );

  const isAdmin = currentUser.role === 'ADMIN';
  const canCreateCase = hasPerm('createCase');
  const canEditCases = hasPerm('editCase');
  const canFollowUp = hasPerm('createFollowUp');
  const canViewAuditLogs = hasPerm('viewAuditLogs');
  const hasLocalAdvanceBookingRole = useMemo(() => {
    if (currentUser.status !== 'ACTIVE') return false;
    if (!['ADMIN', 'MANAGER', 'STAFF'].includes(currentUser.role)) return false;
    if (!hasPerm('bookAppointment')) return false;
    if (currentUser.permissions?.['appointments.ADD'] === false) return false;
    const matrixList = settings.permissionMatrix?.advanceBooking;
    if (Array.isArray(matrixList)) {
      return matrixList.includes(roleKey);
    }
    return true;
  }, [currentUser.permissions, currentUser.role, currentUser.status, hasPerm, roleKey, settings.permissionMatrix?.advanceBooking]);

  const cases = useMemo(() => {
    const map = new Map<string, AnnapurnaCaseRecord>();
    for (const c of baseCases) map.set(c.caseId, c);
    for (const c of cloudCases) map.set(c.caseId, c);
    return Array.from(map.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }, [baseCases, cloudCases]);

  const selectedCase = useMemo(
    () => (selectedCaseId ? cases.find((c) => c.caseId === selectedCaseId) ?? null : null),
    [cases, selectedCaseId]
  );

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  const loadAllData = useCallback(async () => {
    setLoading(true);
    try {
      const [casesRes, settingsRes, fupsRes] = await Promise.all([
        annapurnaApi.listCases({ includeArchived: showArchived }),
        annapurnaApi.getSettings(),
        annapurnaApi.listFollowUps().catch(() => null),
      ]);
      setBaseCases(casesRes.data || []);
      if (settingsRes.data?.settings) {
        setSettings(settingsRes.data.settings);
        if (!createOpenRef.current) {
          setInitialStatus(resolveDefaultCreateStatus(settingsRes.data.settings.statuses));
        }
      }
      setSchedulerSnapshot(settingsRes.data?.schedulerSnapshot || null);
      if (fupsRes?.data) {
        setFollowUpsData(fupsRes.data);
      }
    } catch (err) {
      onShowToast('error', 'Failed to load Annapurna module', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onShowToast, showArchived]);

  useEffect(() => {
    void loadAllData();
  }, [loadAllData]);

  useEffect(() => {
    if (!activeSessionUid) return;
    const unsub = subscribeAnnapurnaCasesFromFirestore(
      (items) => setCloudCases(items),
      () => {},
      { uid: activeSessionUid, role: currentUser.role, status: currentUser.status }
    );
    return () => unsub();
  }, [activeSessionUid, currentUser.role, currentUser.status]);

  useEffect(() => {
    if (!activeSessionUid) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshSettingsLive = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        annapurnaApi
          .getSettings()
          .then((res) => {
            if (res.data?.settings) {
              setSettings(res.data.settings);
            }
            if (res.data?.schedulerSnapshot !== undefined) {
              setSchedulerSnapshot(res.data.schedulerSnapshot || null);
            }
          })
          .catch(() => {});
      }, 150);
    };
    const unsubApi = subscribeApiResource<number>(
      [API_SYNC_TOPICS.annapurna, API_SYNC_TOPICS.masterSettings],
      async () => Date.now(),
      refreshSettingsLive,
      () => {},
      { immediate: false, pollIntervalMs: 15_000 }
    );
    const unsubFs = subscribeAnnapurnaSettingsLive(refreshSettingsLive);
    return () => {
      if (timer) clearTimeout(timer);
      unsubApi();
      unsubFs();
    };
  }, [activeSessionUid]);

  useEffect(() => {
    if (activeTab !== 'audit' || !canViewAuditLogs) return;
    annapurnaApi
      .getAuditLogs()
      .then((res) => setAuditLogs(res.data || []))
      .catch(() => {});
  }, [activeTab, canViewAuditLogs]);

  // Customer Search Handler
  const handleCustomerSearch = useCallback(async (q: string) => {
    setSearchingCustomers(true);
    try {
      const res = await annapurnaApi.searchCustomers(q);
      setCustomerResults(res.data || []);
    } catch {
      setCustomerResults([]);
    } finally {
      setSearchingCustomers(false);
    }
  }, []);

  useEffect(() => {
    if (!createOpen) return;
    const t = setTimeout(() => {
      void handleCustomerSearch(customerQuery);
    }, 200);
    return () => clearTimeout(t);
  }, [createOpen, customerQuery, handleCustomerSearch]);

  // Duplicate check trigger on Customer / Ration Card / Mobile changes
  useEffect(() => {
    if (!createOpen) return;
    if (!selectedCustomer && !rationCardNumber && mobile.length < 10) {
      setDupCheck(null);
      return;
    }
    const t = setTimeout(() => {
      annapurnaApi
        .checkDuplicate({
          customerId: selectedCustomer?.customerId,
          rationCardNumber: rationCardNumber || undefined,
          mobile: mobile || undefined,
        })
        .then((res) => setDupCheck(res.data))
        .catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [createOpen, selectedCustomer, rationCardNumber, mobile]);

  const handleSelectCustomer = (c: AnnapurnaCustomerSearchItem) => {
    setSelectedCustomer(c);
    setBeneficiaryName(c.fullName || '');
    setGuardianName(c.guardianName || '');
    const mob10 = String(c.mobile || '').replace(/\D/g, '').slice(-10);
    setMobile(mob10);
    const wa10 = String(c.whatsapp || '').replace(/\D/g, '').slice(-10);
    setWhatsapp(wa10);
    setWhatsappSameAsMobile(Boolean(wa10 && mob10 && wa10 === mob10));
    const last4 = String(c.aadhaarLast4 || '').replace(/\D/g, '').slice(-4);
    setAadhaarLast4(last4);
    setAadhaarMaskedView(c.aadhaarMasked || (last4 ? `XXXX XXXX ${last4}` : ''));
    setPanMaskedView(c.panMasked || '');
    setVillage(c.village || '');
    const resolvedBlock = resolveBlockMunicipalityDisplay(blockMasterRecords, c);
    setAreaType(resolvedBlock.areaType || '');
    if (resolvedBlock.masterStatus === 'Inactive') {
      setBlockMunicipalityId('');
      setBlockMunicipality('');
      setWardId('');
      setWardNo(c.wardNo || '');
    } else {
      const mId = resolvedBlock.blockMunicipalityId || '';
      setBlockMunicipalityId(mId);
      setBlockMunicipality(resolvedBlock.blockMunicipality || c.blockMunicipality || '');
      if (resolvedBlock.areaType === 'Urban' && mId) {
        const wardOpts = getWardDropdownOptions(wardMasterRecords, mId, {
          wardId: c.wardId,
          wardNo: c.wardNo,
        });
        const cNum = parseWardNumberValue(c.wardNo);
        const matchedWard =
          wardOpts.find((opt) => c.wardId && opt.wardId === c.wardId) ||
          wardOpts.find(
            (opt) =>
              c.wardNo &&
              (opt.storedValue.toLowerCase() === c.wardNo.trim().toLowerCase() ||
                opt.wardNo === c.wardNo.trim() ||
                (cNum !== null && parseWardNumberValue(opt.wardNo) === cNum))
          );
        setWardId(matchedWard?.wardId || c.wardId || '');
        setWardNo(matchedWard?.storedValue || c.wardNo || '');
      } else {
        setWardId(c.wardId || '');
        setWardNo(c.wardNo || '');
      }
    }
    setDistrict(c.district || '');
    setPinCode(c.pinCode || '');
    setCountry(c.country || '');
    setSmsConsentGranted(Boolean(c.smsConsent));
    setWhatsappConsentGranted(Boolean(c.whatsappConsent));
    setDuplicateOverride(false);
    setDuplicateOverrideReason('');
  };

  const resetCreateForm = useCallback(() => {
    setSelectedCustomer(null);
    setCustomerQuery('');
    setBeneficiaryName('');
    setGuardianName('');
    setMobile('');
    setWhatsapp('');
    setWhatsappSameAsMobile(false);
    setAadhaarMaskedView('');
    setPanMaskedView('');
    setVillage('');
    setAreaType('');
    setBlockMunicipalityId('');
    setBlockMunicipality('');
    setWardId('');
    setWardNo('');
    setDistrict('');
    setPinCode('');
    setCountry('');
    setHeadOfFamilyName('');
    setRationCardNumber('');
    setRationCardCategory('PHH');
    setAadhaarLast4('');
    setServiceCharge(
      settings.defaultServiceCharge !== null && settings.defaultServiceCharge !== undefined
        ? String(settings.defaultServiceCharge)
        : ''
    );
    setGovtFee(
      settings.defaultGovtFee !== null && settings.defaultGovtFee !== undefined
        ? String(settings.defaultGovtFee)
        : ''
    );
    setPortalClaimRefNo('');
    setPortalClaimDepartmentCode('CITIZEN_PORTAL');
    setPortalReferences([{ scope: 'CITIZEN_PORTAL', refNo: '' }]);
    setFollowUpIntervalDays(null);
    setFollowUpCustomDaysInput('');
    setFollowUpManualDateInput('');
    setNextFollowUpDate('');
    setFollowUpShiftReason(null);
    setFollowUpPreviewError(null);
    setLoadingFollowUpPreview(false);
    setFollowUpRequestedDate('');
    setFollowUpSlotsData(null);
    setLoadingFollowUpSlots(false);
    setFollowUpSlotSelection('__AUTO__');
    setFollowUpSlotSyncedAt(null);
    setFollowUpSlotAutoSyncNotice(null);
    setFollowUpSlotManualAlert(null);
    setAdvanceBookingReason('');
    setInitialStatus(resolveDefaultCreateStatus(settings.statuses));
    setAddStatusOpen(false);
    setNewCustomStatusInput('');
    setCustomStatusError(null);
    setSavingCustomStatus(false);
    setRemarks('');
    setSmsConsentGranted(false);
    setWhatsappConsentGranted(false);
    setDupCheck(null);
    setDuplicateOverride(false);
    setDuplicateOverrideReason('');
  }, [settings.defaultGovtFee, settings.defaultServiceCharge, settings.statuses]);

  const handleSaveCustomStatus = useCallback(async () => {
    const trimmed = newCustomStatusInput.replace(/\s+/g, ' ').trim();
    if (trimmed.length < 2) {
      setCustomStatusError('Please enter at least 2 characters for the status label.');
      return;
    }
    const codeCandidate = trimmed
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
    const duplicate = (settings.statuses || []).find(
      (s) =>
        s.active &&
        !s.archivedAt &&
        (s.label.replace(/\s+/g, ' ').trim().toLowerCase() === trimmed.toLowerCase() ||
          (Boolean(codeCandidate) && String(s.code || '').trim().toUpperCase() === codeCandidate))
    );
    if (duplicate) {
      setInitialStatus(duplicate.label);
      setNewCustomStatusInput('');
      setCustomStatusError(null);
      setAddStatusOpen(false);
      onShowToast(
        'info',
        'Status Already Exists',
        `"${duplicate.label}" is already configured and has been selected.`
      );
      return;
    }
    setSavingCustomStatus(true);
    setCustomStatusError(null);
    try {
      const res = await annapurnaApi.addCustomStatus(trimmed);
      const savedLabel = res.data?.status?.label || trimmed;
      const updatedStatuses = res.data?.statuses;
      if (Array.isArray(updatedStatuses)) {
        setSettings((prev) => ({
          ...prev,
          statuses: updatedStatuses,
          updatedAt: new Date().toISOString(),
        }));
      }
      setInitialStatus(savedLabel);
      setNewCustomStatusInput('');
      setAddStatusOpen(false);
      onShowToast(
        'success',
        'Custom Status Saved',
        `"${savedLabel}" persisted to settings and selected for this case.`
      );
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err);
      setCustomStatusError(msg);
      onShowToast('error', 'Failed to Save Status', msg);
    } finally {
      setSavingCustomStatus(false);
    }
  }, [newCustomStatusInput, onShowToast, settings.statuses]);

  const handleOpenCreate = useCallback(() => {
    resetCreateForm();
    setCreateOpen(true);
  }, [resetCreateForm]);

  const syncPortalReferencesState = useCallback((nextRows: AnnapurnaPortalReference[]) => {
    setPortalReferences(nextRows);
    const latestValid = [...nextRows].reverse().find((r) => r.refNo.trim() !== '');
    setPortalClaimRefNo(latestValid ? latestValid.refNo.trim() : '');
    setPortalClaimDepartmentCode(
      latestValid
        ? normalizePortalDepartmentScope(latestValid.scope || 'CITIZEN_PORTAL')
        : 'CITIZEN_PORTAL'
    );
  }, []);

  const [loggingMailRowIdx, setLoggingMailRowIdx] = useState<number | null>(null);

  const wcdDefaultRecipientEmail = useMemo(() => {
    const dept = (settings.departments || []).find(
      (d) => normalizePortalDepartmentScope(d.code) === MERGED_WCD_SWM_DEPT_CODE
    );
    return String(dept?.defaultRecipientEmail || '').trim();
  }, [settings.departments]);

  const handlePortalRowMailAction = useCallback(
    async (idx: number, action: 'SEND' | 'LOG') => {
      const row = portalReferences[idx];
      if (!row || !isWcdSocialWelfareDepartment(row.scope)) return;
      const recipientEmail = String(row.recipientEmail || '').trim();
      if (recipientEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
        onShowToast(
          'error',
          'Invalid Recipient Email',
          `Enter a valid Recipient Department Email before ${action === 'SEND' ? 'sending' : 'logging'}.`
        );
        return;
      }
      const mailSubject = String(row.mailSubject || '').trim();
      const refNo = String(row.refNo || '').trim();
      const nowIso = new Date().toISOString();
      const optimisticStatus: 'SENT' | 'LOGGED' = action === 'SEND' ? 'SENT' : 'LOGGED';
      const optimisticMethod: 'MAILTO' | 'MANUAL_LOG' =
        action === 'SEND' ? 'MAILTO' : 'MANUAL_LOG';

      if (action === 'SEND') {
        const subjectLine =
          mailSubject ||
          `Annapurna Yojana Case Reference${refNo ? ` (${refNo})` : ''} — ${beneficiaryName || 'Beneficiary'}`;
        const bodyLines = [
          `Department: ${MERGED_WCD_SWM_DEPT_NAME}`,
          beneficiaryName ? `Beneficiary Name: ${beneficiaryName}` : '',
          selectedCustomer?.customerId ? `Customer ID: ${selectedCustomer.customerId}` : '',
          mobile ? `Mobile: ${mobile}` : '',
          refNo ? `Reference / Mail Ref ID: ${refNo}` : '',
          mailSubject ? `Summary: ${mailSubject}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        const mailtoHref = `mailto:${encodeURIComponent(recipientEmail)}?subject=${encodeURIComponent(subjectLine)}&body=${encodeURIComponent(bodyLines)}`;
        if (typeof document !== 'undefined') {
          const anchor = document.createElement('a');
          anchor.href = mailtoHref;
          anchor.style.display = 'none';
          document.body.appendChild(anchor);
          anchor.click();
          document.body.removeChild(anchor);
        }
      }

      setPortalReferences((prev) =>
        prev.map((item, i) =>
          i === idx
            ? {
                ...item,
                scope: MERGED_WCD_SWM_DEPT_CODE,
                recipientEmail,
                mailSubject,
                mailStatus: optimisticStatus,
                mailSentAt: nowIso,
                mailLoggedBy: currentUser.userId,
                mailDeliveryMethod: optimisticMethod,
              }
            : item
        )
      );

      setLoggingMailRowIdx(idx);
      try {
        const res = await annapurnaApi.logPortalMail({
          scope: MERGED_WCD_SWM_DEPT_CODE,
          refNo: refNo || undefined,
          recipientEmail: recipientEmail || undefined,
          mailSubject: mailSubject || undefined,
          beneficiaryName: beneficiaryName || undefined,
          action,
        });
        const logged = res.data;
        if (logged) {
          setPortalReferences((prev) =>
            prev.map((item, i) =>
              i === idx
                ? {
                    ...item,
                    scope: MERGED_WCD_SWM_DEPT_CODE,
                    mailStatus: logged.mailStatus,
                    mailSentAt: logged.mailSentAt,
                    mailLoggedBy: logged.mailLoggedBy,
                    mailDeliveryMethod: logged.mailDeliveryMethod,
                  }
                : item
            )
          );
        }
        onShowToast(
          'success',
          action === 'SEND' ? 'Mail Client Opened & Logged' : 'Mail Action Logged',
          `Status & timestamp recorded (${MERGED_WCD_SWM_DEPT_NAME}).`
        );
      } catch (err) {
        onShowToast(
          'info',
          action === 'SEND' ? 'Mail Client Opened (Local Log Recorded)' : 'Mail Logged Locally',
          `${extractFriendlyErrorMessage(err)} — timestamp will be saved with the case.`
        );
      } finally {
        setLoggingMailRowIdx((curr) => (curr === idx ? null : curr));
      }
    },
    [beneficiaryName, currentUser.userId, mobile, onShowToast, portalReferences, selectedCustomer?.customerId]
  );

  const previewFollowUpReqIdRef = React.useRef(0);
  const followUpSlotsReqIdRef = React.useRef(0);
  const followUpSlotSelectionRef = React.useRef(followUpSlotSelection);
  followUpSlotSelectionRef.current = followUpSlotSelection;
  const prevFollowUpSlotSnapshotRef = React.useRef<{
    date: string;
    resolvedAutoStartTime: string;
    resolvedAutoLabel: string;
    resolvedAutoMaxCap: number;
    manualStartTime: string;
    manualLabel: string;
    manualMaxCap: number;
  } | null>(null);

  const fetchSlotsForResolvedDate = useCallback(
    async (resolvedDate: string, opts?: { isLiveSync?: boolean }) => {
      if (!resolvedDate) {
        setFollowUpSlotsData(null);
        setLoadingFollowUpSlots(false);
        return;
      }
      const slotReqId = ++followUpSlotsReqIdRef.current;
      setLoadingFollowUpSlots(true);
      try {
        const res = await annapurnaApi.getSlots(resolvedDate, { context: 'followup' });
        if (followUpSlotsReqIdRef.current !== slotReqId) return;
        const nextData = res.data;
        const syncedIso = new Date().toISOString();
        setFollowUpSlotsData(nextData);
        setFollowUpSlotSyncedAt(syncedIso);

        const dayHasBookableWindow =
          !nextData.isClosed &&
          nextData.isWorkingDay &&
          !nextData.isPastDate &&
          (nextData.remainingCapacity ?? 0) > 0 &&
          (!nextData.isBeyondAdvanceWindow || Boolean(nextData.canOverrideAdvanceBooking));
        const availSlots = dayHasBookableWindow
          ? (nextData.slots || []).filter((s) => isAnnapurnaSlotSelectable(s, nextData))
          : [];
        const nextBestAuto = availSlots[0] || null;
        const currentSel = followUpSlotSelectionRef.current;
        const prevSnap = prevFollowUpSlotSnapshotRef.current;

        if (nextData.isBeyondAdvanceWindow && !nextData.canOverrideAdvanceBooking) {
          setFollowUpSlotSelection('__NONE__');
          setFollowUpSlotAutoSyncNotice(null);
          setFollowUpSlotManualAlert(null);
        } else if (opts?.isLiveSync && prevSnap) {
          if (currentSel === '__NONE__') {
            setFollowUpSlotManualAlert(null);
          } else if (currentSel === '__AUTO__') {
            if (nextBestAuto) {
              const autoMoved =
                Boolean(prevSnap.resolvedAutoStartTime) &&
                (prevSnap.resolvedAutoStartTime !== nextBestAuto.slotStartTime ||
                  prevSnap.resolvedAutoLabel !== nextBestAuto.label ||
                  prevSnap.resolvedAutoMaxCap !== (nextBestAuto.capacity ?? nextBestAuto.maxCustomersPerSlot) ||
                  prevSnap.date !== nextData.date);
              if (autoMoved) {
                const autoMsg = `Slot updated automatically to ${nextBestAuto.label} (previous slot became unavailable).`;
                setFollowUpSlotAutoSyncNotice(autoMsg);
                onShowToast('info', 'Slot Updated Automatically', autoMsg);
              }
            } else if (prevSnap.resolvedAutoStartTime) {
              const exhaustedMsg =
                'All slots for this date just got full; case can still be saved as Pending Slot Allocation.';
              setFollowUpSlotAutoSyncNotice(exhaustedMsg);
              onShowToast('info', 'All Slots Full', exhaustedMsg);
            }
          } else if (currentSel) {
            const matchedManual = (nextData.slots || []).find(
              (s) => s.slotStartTime === currentSel
            );
            const stillAvailable = isAnnapurnaSlotSelectable(matchedManual, nextData);
            if (stillAvailable && matchedManual) {
              const matchedCapacity = matchedManual.capacity ?? matchedManual.maxCustomersPerSlot;
              const changedDetails =
                prevSnap.date === nextData.date &&
                (prevSnap.manualLabel !== matchedManual.label ||
                  prevSnap.manualMaxCap !== matchedCapacity);
              if (changedDetails) {
                const detailMsg = `Slot timing/capacity updated automatically (${matchedManual.label})`;
                setFollowUpSlotAutoSyncNotice(detailMsg);
                onShowToast('info', 'Slot Timing Updated', detailMsg);
              }
              setFollowUpSlotManualAlert(null);
            } else {
              // Never silently submit a saturated or closed slot; clear selection and notify immediately.
              const oldLabel = prevSnap.manualLabel || currentSel;
              const reasonDetail =
                prevSnap.date !== nextData.date
                  ? `date shifted to ${formatDateIST(nextData.date)}`
                  : matchedManual &&
                      (matchedManual.status === 'BOOKED' ||
                        matchedManual.isFull ||
                        matchedManual.bookedCount >= (matchedManual.capacity ?? matchedManual.maxCustomersPerSlot))
                    ? 'Booked / Locked'
                    : matchedManual?.status === 'CLOSED'
                      ? 'Closed'
                      : matchedManual?.status === 'PAST'
                        ? 'Past'
                        : 'Removed / Schedule changed';
              const alertMsg = `Selected slot (${oldLabel}) is now ${reasonDetail}. Selection cleared — please pick another available slot${nextBestAuto ? ` or click "Use next available slot" (${nextBestAuto.label})` : ''}.`;
              setFollowUpSlotSelection('');
              setFollowUpSlotAutoSyncNotice(null);
              setFollowUpSlotManualAlert(alertMsg);
              onShowToast('info', 'Selected Slot Just Got Booked', alertMsg);
            }
          }
        } else if (!opts?.isLiveSync) {
          setFollowUpSlotAutoSyncNotice(null);
          setFollowUpSlotManualAlert(null);
          if (currentSel === '__NONE__') {
            // Preserve explicit Pending Slot Allocation selection
          } else if (currentSel && currentSel !== '__AUTO__') {
            const matchedManual = (nextData.slots || []).find(
              (s) => s.slotStartTime === currentSel
            );
            if (!isAnnapurnaSlotSelectable(matchedManual, nextData)) {
              setFollowUpSlotSelection('__AUTO__');
            }
          } else if (currentSel === '') {
            setFollowUpSlotSelection('__AUTO__');
          }
        }

        const effectiveSelAfterCheck =
          followUpSlotSelectionRef.current === '' || followUpSlotSelectionRef.current === '__NONE__'
            ? followUpSlotSelectionRef.current
            : !opts?.isLiveSync &&
                currentSel &&
                currentSel !== '__AUTO__' &&
                !(nextData.slots || []).some(
                  (s) => s.slotStartTime === currentSel && isAnnapurnaSlotSelectable(s, nextData)
                )
              ? '__AUTO__'
              : followUpSlotSelectionRef.current;

        const chosenManualSlot =
          effectiveSelAfterCheck && effectiveSelAfterCheck !== '__AUTO__' && effectiveSelAfterCheck !== '__NONE__'
            ? (nextData.slots || []).find((s) => s.slotStartTime === effectiveSelAfterCheck)
            : undefined;

        prevFollowUpSlotSnapshotRef.current = {
          date: nextData.date,
          resolvedAutoStartTime: nextBestAuto?.slotStartTime || '',
          resolvedAutoLabel: nextBestAuto?.label || '',
          resolvedAutoMaxCap: nextBestAuto?.capacity ?? nextBestAuto?.maxCustomersPerSlot ?? 0,
          manualStartTime: chosenManualSlot?.slotStartTime || '',
          manualLabel: chosenManualSlot?.label || '',
          manualMaxCap: chosenManualSlot?.capacity ?? chosenManualSlot?.maxCustomersPerSlot ?? 0,
        };
      } catch {
        if (followUpSlotsReqIdRef.current !== slotReqId) return;
        setFollowUpSlotsData(null);
      } finally {
        if (followUpSlotsReqIdRef.current === slotReqId) {
          setLoadingFollowUpSlots(false);
        }
      }
    },
    [onShowToast]
  );

  const runFollowUpPreview = useCallback(
    async (opts: { intervalDays?: number; manualDate?: string; isLiveSync?: boolean }) => {
      const reqId = ++previewFollowUpReqIdRef.current;
      if (!opts.isLiveSync) {
        setLoadingFollowUpPreview(true);
      }
      setFollowUpPreviewError(null);
      try {
        const res = await annapurnaApi.previewFollowUpDate({
          intervalDays: opts.intervalDays,
          manualDate: opts.manualDate,
        });
        if (previewFollowUpReqIdRef.current !== reqId) return;
        setFollowUpRequestedDate(res.data.originalComputedDate || res.data.scheduledDate);
        setNextFollowUpDate(res.data.scheduledDate);
        setFollowUpShiftReason(res.data.shiftReason || null);
        await fetchSlotsForResolvedDate(res.data.scheduledDate, { isLiveSync: opts.isLiveSync });
      } catch (err) {
        if (previewFollowUpReqIdRef.current !== reqId) return;
        setFollowUpRequestedDate('');
        setNextFollowUpDate('');
        setFollowUpShiftReason(null);
        setFollowUpSlotsData(null);
        setFollowUpPreviewError(extractFriendlyErrorMessage(err));
      } finally {
        if (previewFollowUpReqIdRef.current === reqId) {
          setLoadingFollowUpPreview(false);
        }
      }
    },
    [fetchSlotsForResolvedDate]
  );

  // Live sync follow-up date + slot availability via real-time Firestore onSnapshot + SSE + fast polling
  useEffect(() => {
    if (!createOpen) return;
    if (followUpIntervalDays === null && !followUpManualDateInput) return;
    if (followUpPreviewError) return;

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const triggerLiveRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void runFollowUpPreview({
          ...(followUpIntervalDays !== null
            ? { intervalDays: followUpIntervalDays }
            : { manualDate: followUpManualDateInput }),
          isLiveSync: true,
        });
      }, 150);
    };

    const unsubApiSync = subscribeApiResource<number>(
      [API_SYNC_TOPICS.appointments, API_SYNC_TOPICS.annapurna, API_SYNC_TOPICS.masterSettings],
      async () => Date.now(),
      () => {
        triggerLiveRefresh();
      },
      () => {},
      { immediate: false, pollIntervalMs: 5_000 }
    );

    const unsubFirestoreLive = nextFollowUpDate
      ? subscribeAnnapurnaFollowUpSlotsLive(nextFollowUpDate, triggerLiveRefresh)
      : () => {};

    const handleWindowFocus = () => triggerLiveRefresh();
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
    }

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubApiSync();
      unsubFirestoreLive();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus);
      }
    };
  }, [
    createOpen,
    followUpIntervalDays,
    followUpManualDateInput,
    followUpPreviewError,
    nextFollowUpDate,
    runFollowUpPreview,
  ]);

  const handleSelectQuickFollowUpDays = useCallback(
    (days: number) => {
      setFollowUpManualDateInput('');
      setFollowUpCustomDaysInput('');
      setFollowUpIntervalDays(days);
      setFollowUpSlotSelection('__AUTO__');
      setFollowUpSlotAutoSyncNotice(null);
      setFollowUpSlotManualAlert(null);
      void runFollowUpPreview({ intervalDays: days });
    },
    [runFollowUpPreview]
  );

  const handleCustomFollowUpDaysChange = useCallback(
    (raw: string) => {
      const cleaned = raw.replace(/\D/g, '');
      setFollowUpCustomDaysInput(cleaned);
      setFollowUpManualDateInput('');
      if (!cleaned) {
        previewFollowUpReqIdRef.current += 1;
        followUpSlotsReqIdRef.current += 1;
        setFollowUpIntervalDays(null);
        setFollowUpRequestedDate('');
        setNextFollowUpDate('');
        setFollowUpShiftReason(null);
        setFollowUpPreviewError(null);
        setFollowUpSlotsData(null);
        setFollowUpSlotSelection('__AUTO__');
        setFollowUpSlotSyncedAt(null);
        setFollowUpSlotAutoSyncNotice(null);
        setFollowUpSlotManualAlert(null);
        setLoadingFollowUpPreview(false);
        setLoadingFollowUpSlots(false);
        return;
      }
      const parsed = Math.min(3650, Math.max(0, Number(cleaned)));
      setFollowUpIntervalDays(parsed);
      setFollowUpSlotSelection('__AUTO__');
      setFollowUpSlotAutoSyncNotice(null);
      setFollowUpSlotManualAlert(null);
      void runFollowUpPreview({ intervalDays: parsed });
    },
    [runFollowUpPreview]
  );

  const handleManualFollowUpDateChange = useCallback(
    (val: string) => {
      setFollowUpIntervalDays(null);
      setFollowUpCustomDaysInput('');
      setFollowUpManualDateInput(val);
      if (!val) {
        previewFollowUpReqIdRef.current += 1;
        followUpSlotsReqIdRef.current += 1;
        setFollowUpRequestedDate('');
        setNextFollowUpDate('');
        setFollowUpShiftReason(null);
        setFollowUpPreviewError(null);
        setFollowUpSlotsData(null);
        setFollowUpSlotSelection('__AUTO__');
        setFollowUpSlotSyncedAt(null);
        setFollowUpSlotAutoSyncNotice(null);
        setFollowUpSlotManualAlert(null);
        setLoadingFollowUpPreview(false);
        setLoadingFollowUpSlots(false);
        return;
      }
      const todayIst = getTodayIsoIST();
      if (val < todayIst) {
        previewFollowUpReqIdRef.current += 1;
        followUpSlotsReqIdRef.current += 1;
        setFollowUpRequestedDate('');
        setNextFollowUpDate('');
        setFollowUpShiftReason(null);
        setFollowUpSlotsData(null);
        setFollowUpPreviewError('Past dates are not allowed. Choose today or a future date.');
        setLoadingFollowUpPreview(false);
        setLoadingFollowUpSlots(false);
        return;
      }
      setFollowUpSlotSelection('__AUTO__');
      setFollowUpSlotAutoSyncNotice(null);
      setFollowUpSlotManualAlert(null);
      void runFollowUpPreview({ manualDate: val });
    },
    [runFollowUpPreview]
  );

  const handleClearFollowUpSelection = useCallback(() => {
    previewFollowUpReqIdRef.current += 1;
    followUpSlotsReqIdRef.current += 1;
    prevFollowUpSlotSnapshotRef.current = null;
    setFollowUpIntervalDays(null);
    setFollowUpCustomDaysInput('');
    setFollowUpManualDateInput('');
    setFollowUpRequestedDate('');
    setNextFollowUpDate('');
    setFollowUpShiftReason(null);
    setFollowUpPreviewError(null);
    setFollowUpSlotsData(null);
    setFollowUpSlotSelection('__AUTO__');
    setFollowUpSlotSyncedAt(null);
    setFollowUpSlotAutoSyncNotice(null);
    setFollowUpSlotManualAlert(null);
    setAdvanceBookingReason('');
    setLoadingFollowUpPreview(false);
    setLoadingFollowUpSlots(false);
  }, []);

  useEffect(() => {
    if (!autoOpenCreate || loading) return;
    if (canCreateCase) {
      handleOpenCreate();
    }
    onConsumeAutoOpenCreate?.();
  }, [autoOpenCreate, canCreateCase, handleOpenCreate, loading, onConsumeAutoOpenCreate]);

  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer) {
      onShowToast('error', 'Select Existing Customer', 'Search and select an existing Customer first (no duplicate customer creation).');
      return;
    }
    if (mobile.replace(/\D/g, '').length !== 10) {
      onShowToast('error', 'Invalid Mobile', 'Mobile number must be exactly 10 digits.');
      return;
    }
    if (pinCode && !/^\d{6}$/.test(pinCode)) {
      onShowToast('error', 'Invalid PIN Code', 'PIN Code must be 6 digits.');
      return;
    }
    const scNum = serviceCharge.trim() === '' ? null : Number(serviceCharge);
    const gfNum = govtFee.trim() === '' ? null : Number(govtFee);
    if ((scNum !== null && scNum < 0) || (gfNum !== null && gfNum < 0)) {
      onShowToast('error', 'Invalid Fee', 'CSC Service Charge and Government Fee cannot be negative.');
      return;
    }

    const cleanedPortalRefs: AnnapurnaPortalReference[] = [];
    const seenPairs = new Set<string>();
    for (const row of portalReferences) {
      const rawScope = String(row.scope || '').trim().toUpperCase();
      const scope = normalizePortalDepartmentScope(rawScope);
      const refNo = String(row.refNo || '').trim();
      const isWcdMailRow = isWcdSocialWelfareDepartment(scope);
      const recipientEmail = isWcdMailRow ? String(row.recipientEmail || '').trim() : '';
      const mailSubject = isWcdMailRow ? String(row.mailSubject || '').trim() : '';
      const hasLoggedMailPayload =
        isWcdMailRow &&
        Boolean(
          mailSubject ||
            row.mailSentAt ||
            row.mailStatus === 'SENT' ||
            row.mailStatus === 'LOGGED'
        );

      if (!rawScope && !refNo && !hasLoggedMailPayload) continue;
      if (refNo && !rawScope) {
        onShowToast('error', 'Portal Scope Required', `Select a Portal / Dept Scope for Reference "${refNo}".`);
        return;
      }
      if (!refNo && !hasLoggedMailPayload) continue;
      if (isWcdMailRow && recipientEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
        onShowToast('error', 'Invalid Recipient Email', `Invalid Recipient Department Email "${recipientEmail}".`);
        return;
      }
      if (refNo) {
        const pairKey = `${scope}::${refNo.toUpperCase()}`;
        if (seenPairs.has(pairKey)) {
          onShowToast('error', 'Duplicate Reference', `Same scope + ref no (${scope}: ${refNo}) cannot repeat.`);
          return;
        }
        seenPairs.add(pairKey);
      }

      const mailStatus = isWcdMailRow
        ? row.mailStatus || (row.mailSentAt ? 'LOGGED' : mailSubject || recipientEmail ? 'DRAFT' : undefined)
        : undefined;

      cleanedPortalRefs.push({
        scope,
        refNo,
        ...(isWcdMailRow && recipientEmail ? { recipientEmail } : {}),
        ...(isWcdMailRow && mailSubject ? { mailSubject } : {}),
        ...(isWcdMailRow && mailStatus ? { mailStatus } : {}),
        ...(isWcdMailRow && row.mailSentAt ? { mailSentAt: row.mailSentAt } : {}),
        ...(isWcdMailRow && row.mailLoggedBy ? { mailLoggedBy: row.mailLoggedBy } : {}),
        ...(isWcdMailRow && row.mailDeliveryMethod ? { mailDeliveryMethod: row.mailDeliveryMethod } : {}),
      });
    }

    const todayIst = getTodayIsoIST();
    if (followUpManualDateInput && followUpManualDateInput < todayIst) {
      onShowToast('error', 'Invalid Follow-up Date', 'Next Follow-up Date cannot be in the past.');
      return;
    }
    if (followUpPreviewError) {
      onShowToast('error', 'Invalid Follow-up Date', followUpPreviewError);
      return;
    }

    const effectiveDaysAhead =
      typeof followUpSlotsData?.daysFromToday === 'number'
        ? followUpSlotsData.daysFromToday
        : nextFollowUpDate
          ? diffCalendarDaysIST(todayIst, nextFollowUpDate)
          : 0;
    const advanceWindowLimit = followUpSlotsData?.advanceBookingDays ?? 14;
    const isBeyondWindow = Boolean(
      nextFollowUpDate &&
        (effectiveDaysAhead > advanceWindowLimit || followUpSlotsData?.isBeyondAdvanceWindow)
    );
    const canOverrideAdvance =
      followUpSlotsData?.canOverrideAdvanceBooking ?? hasLocalAdvanceBookingRole;
    const followUpHasAvailableSlot = Boolean(
      followUpSlotsData &&
        (followUpSlotsData.slots || []).some((s) =>
          isAnnapurnaSlotSelectable(s, followUpSlotsData, canOverrideAdvance)
        )
    );
    const effectiveSlotSelection =
      isBeyondWindow && !canOverrideAdvance
        ? '__NONE__'
        : followUpSlotSelection === '__AUTO__' && followUpSlotsData && !followUpHasAvailableSlot
          ? '__NONE__'
          : followUpSlotSelection;

    if (nextFollowUpDate && effectiveSlotSelection === '') {
      onShowToast(
        'error',
        'Follow-up Slot Unavailable',
        'Your manually selected slot is no longer available. Choose another open slot box, Auto-Assign, or Pending Slot Allocation.'
      );
      return;
    }

    if (
      nextFollowUpDate &&
      effectiveSlotSelection &&
      effectiveSlotSelection !== '__AUTO__' &&
      effectiveSlotSelection !== '__NONE__' &&
      followUpSlotsData
    ) {
      const selectedSlotInfo = (followUpSlotsData.slots || []).find(
        (s) => s.slotStartTime === effectiveSlotSelection
      );
      if (!isAnnapurnaSlotSelectable(selectedSlotInfo, followUpSlotsData, canOverrideAdvance)) {
        const fullMsg = 'This slot is already booked or unavailable! Please pick another open slot box.';
        setFollowUpSlotSelection('');
        setFollowUpSlotManualAlert(fullMsg);
        onShowToast('error', 'Slot Booked / Locked', fullMsg);
        return;
      }
    }

    if (
      nextFollowUpDate &&
      effectiveSlotSelection !== '__NONE__' &&
      isBeyondWindow &&
      canOverrideAdvance &&
      followUpHasAvailableSlot &&
      advanceBookingReason.trim().length < 3
    ) {
      onShowToast(
        'error',
        'Advance Booking Reason Required',
        `Enter a reason (minimum 3 characters) to book a follow-up slot beyond ${advanceWindowLimit} days, or choose "Pending Slot Allocation".`
      );
      return;
    }

    const latestPortalRow =
      [...cleanedPortalRefs].reverse().find((r) => Boolean(r.refNo)) || undefined;
    const effectiveWhatsapp = (whatsappSameAsMobile ? mobile : whatsapp).replace(/\D/g, '').slice(-10);

    setSavingCreate(true);
    try {
      const res = await annapurnaApi.createCase({
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: selectedCustomer.customerId,
        customerDocId: selectedCustomer.customerDocId,
        beneficiaryName,
        guardianName,
        mobile,
        whatsapp: effectiveWhatsapp || undefined,
        whatsappSameAsMobile,
        village,
        areaType: areaType || undefined,
        blockMunicipalityId: blockMunicipalityId || undefined,
        blockMunicipality: blockMunicipality || undefined,
        wardId: wardId || undefined,
        wardNo: wardNo || undefined,
        district,
        pinCode,
        country: country || undefined,
        headOfFamilyName,
        rationCardNumber: settings.rationCardMode === 'HIDDEN' ? '' : rationCardNumber,
        rationCardCategory,
        aadhaarLast4: aadhaarLast4 || undefined,
        serviceCharge: scNum,
        govtFee: gfNum,
        portalClaimRefNo: latestPortalRow?.refNo || portalClaimRefNo || undefined,
        portalClaimDepartmentCode: latestPortalRow
          ? latestPortalRow.scope
          : portalClaimRefNo
            ? portalClaimDepartmentCode
            : undefined,
        ...(cleanedPortalRefs.length > 0 ? { portalReferences: cleanedPortalRefs } : {}),
        ...(followUpIntervalDays !== null ? { followUpIntervalDays } : {}),
        ...(nextFollowUpDate
          ? {
              nextFollowUpDate,
              followUpSlotMode:
                effectiveSlotSelection === '__NONE__'
                  ? 'NONE'
                  : effectiveSlotSelection === '__AUTO__'
                    ? 'AUTO'
                    : 'MANUAL',
              ...(effectiveSlotSelection !== '__AUTO__' &&
              effectiveSlotSelection !== '__NONE__' &&
              effectiveSlotSelection
                ? {
                    followUpSlotStartTime: effectiveSlotSelection,
                    followUpSlotId: `${nextFollowUpDate}_${effectiveSlotSelection}`,
                  }
                : {}),
              slotAutoSyncedAt: followUpSlotSyncedAt || new Date().toISOString(),
              ...(isBeyondWindow && advanceBookingReason.trim() && effectiveSlotSelection !== '__NONE__'
                ? { advanceBookingReason: advanceBookingReason.trim() }
                : {}),
            }
          : {}),
        status: initialStatus,
        remarks,
        smsConsentGranted,
        whatsappConsentGranted,
        duplicateOverride,
        duplicateOverrideReason: duplicateOverride ? duplicateOverrideReason : undefined,
        documentsChecklist: DEFAULT_ANNAPURNA_CHECKLIST,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      setBaseCases((prev) => [res.data, ...prev]);
      if (followUpIntervalDays !== null || nextFollowUpDate) {
        annapurnaApi
          .listFollowUps()
          .then((fRes) => {
            if (fRes?.data) setFollowUpsData(fRes.data);
          })
          .catch(() => {});
      }
      setCreateOpen(false);
      resetCreateForm();
      const slotToastSuffix = res.data.followUpSlotStatus === 'CONFIRMED' && res.data.followUpAppointmentId
        ? ` · Appointment ${res.data.followUpAppointmentId} confirmed (${res.data.followUpSlotLabel}).`
        : res.data.followUpSlotStatus === 'PENDING_SLOT_ALLOCATION'
          ? ' · Follow-up saved as Pending Slot Allocation.'
          : '';
      onShowToast(
        'success',
        'Annapurna Case Created',
        `${res.data.caseId} linked to ${selectedCustomer.customerId} and saved atomically.${slotToastSuffix}`
      );
    } catch (err) {
      const isSlotConflict =
        err instanceof SecurityApiError &&
        (err.status === 409 ||
          err.code === 'SLOT_UNAVAILABLE' ||
          err.code === 'DAILY_CAPACITY_FULL');
      const slotConflictData =
        isSlotConflict &&
        err.data &&
        typeof err.data === 'object'
          ? (err.data as { slotsData?: AnnapurnaDayScheduleResponse })
          : null;

      if (isSlotConflict) {
        if (slotConflictData?.slotsData) {
          setFollowUpSlotsData(slotConflictData.slotsData);
          setFollowUpSlotSyncedAt(new Date().toISOString());
        }
        const conflictMsg =
          extractFriendlyErrorMessage(err) ||
          'This slot was just booked by another user! Please pick another open slot box.';
        if (followUpSlotSelection && followUpSlotSelection !== '__AUTO__' && followUpSlotSelection !== '__NONE__') {
          setFollowUpSlotSelection('');
        }
        setFollowUpSlotAutoSyncNotice(null);
        setFollowUpSlotManualAlert(conflictMsg);
        onShowToast('error', 'Slot Already Booked / Locked', conflictMsg);
      } else {
        onShowToast('error', 'Case Creation Failed', extractFriendlyErrorMessage(err));
      }

      if (nextFollowUpDate) {
        void runFollowUpPreview({
          ...(followUpIntervalDays !== null
            ? { intervalDays: followUpIntervalDays }
            : { manualDate: followUpManualDateInput || nextFollowUpDate }),
          isLiveSync: true,
        });
      }
    } finally {
      setSavingCreate(false);
    }
  };

  const handleCompleteFollowUpQuick = async (f: AnnapurnaFollowUpTask) => {
    try {
      await annapurnaApi.completeFollowUp(f.followUpId, 'Marked done from Follow-ups queue');
      await loadAllData();
      onShowToast('success', 'Follow-up Completed', `${f.caseId} task closed.`);
    } catch (err) {
      onShowToast('error', 'Action Failed', extractFriendlyErrorMessage(err));
    }
  };

  const filteredCases = useMemo(() => {
    const q = search.trim().toLowerCase();
    return cases.filter((c) => {
      if (!showArchived && c.isArchived) return false;
      if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
      if (categoryFilter !== 'ALL' && c.rationCardCategory !== categoryFilter) return false;
      if (!q) return true;
      return (
        c.caseId.toLowerCase().includes(q) ||
        (c.customerId || '').toLowerCase().includes(q) ||
        c.beneficiaryName.toLowerCase().includes(q) ||
        c.rationCardNumber.toLowerCase().includes(q) ||
        c.mobile.toLowerCase().includes(q) ||
        c.village.toLowerCase().includes(q) ||
        (c.portalClaimRefNo || '').toLowerCase().includes(q) ||
        (c.portalClaimDepartmentCode || '').toLowerCase().includes(q) ||
        (isWcdSocialWelfareDepartment(c.portalClaimDepartmentCode) &&
          (MERGED_WCD_SWM_DEPT_NAME.toLowerCase().includes(q) ||
            'women & child development'.includes(q) ||
            'social welfare mail'.includes(q))) ||
        (Array.isArray(c.portalReferences) &&
          c.portalReferences.some(
            (pr) =>
              String(pr.refNo || '').toLowerCase().includes(q) ||
              String(pr.scope || '').toLowerCase().includes(q) ||
              String(pr.recipientEmail || '').toLowerCase().includes(q) ||
              String(pr.mailSubject || '').toLowerCase().includes(q) ||
              (isWcdSocialWelfareDepartment(pr.scope) &&
                (MERGED_WCD_SWM_DEPT_NAME.toLowerCase().includes(q) ||
                  'women & child development'.includes(q) ||
                  'social welfare mail'.includes(q)))
          ))
      );
    });
  }, [cases, showArchived, statusFilter, categoryFilter, search]);

  const kpis = useMemo(() => {
    const active = cases.filter((c) => !c.isArchived);
    const inProgress = active.filter((c) =>
      [
        'New Application',
        'Under Process',
        'Under Further Verification',
        'Document Verification Pending',
        'Sent to Higher Authority',
        'Draft',
        'Submitted',
        'Document Verification',
        'On Hold',
      ].includes(c.status)
    ).length;
    const approvedOrPaid = active.filter((c) =>
      ['Approved', 'Payment Pending', 'Payment Released', 'Disposed / Closed', 'Verified', 'Disbursed', 'Completed'].includes(
        c.status
      )
    ).length;
    const openFollowUps = followUpsData.overdue.length + followUpsData.today.length + followUpsData.upcoming.length;
    return {
      totalActive: active.length,
      inProgress,
      approvedOrPaid,
      openFollowUps,
    };
  }, [cases, followUpsData]);

  const activeFollowUpList =
    followUpBucket === 'overdue'
      ? followUpsData.overdue
      : followUpBucket === 'today'
        ? followUpsData.today
        : followUpBucket === 'upcoming'
          ? followUpsData.upcoming
          : followUpsData.completed;

  const activeStatuses = useMemo(
    () => settings.statuses.filter((s) => s.active && !s.archivedAt),
    [settings.statuses]
  );

  const activeDepartmentsForDropdown = useMemo(
    () => filterSelectableAnnapurnaPortalDepartments(settings.departments),
    [settings.departments]
  );

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-white">
            Annapurna Yojana Case Management
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
            Integrated ERP Case Lifecycle ({getCurrentFyLabelIST()}) · Linked Existing Customers · Department References &amp; Re-appeals · IST Working Calendar &amp; Internal Follow-ups.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadAllData()}
            loading={loading}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            Refresh
          </Button>
          {canCreateCase && (
            <Button
              variant="primary"
              size="sm"
              onClick={handleOpenCreate}
              icon={<FilePlus2 className="h-3.5 w-3.5" />}
            >
              New Annapurna Case
            </Button>
          )}
        </div>
      </div>

      {/* Top Module Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-neutral-200 dark:border-neutral-800 pb-2 text-xs">
        <button
          type="button"
          onClick={() => setActiveTab('cases')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium cursor-pointer ${
            activeTab === 'cases'
              ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
              : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
          }`}
        >
          <ClipboardCheck className="h-3.5 w-3.5" />
          <span>Cases &amp; Follow-ups</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('calendar')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium cursor-pointer ${
            activeTab === 'calendar'
              ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
              : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
          }`}
        >
          <Calendar className="h-3.5 w-3.5" />
          <span>Calendar &amp; Working Days</span>
        </button>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium cursor-pointer ${
              activeTab === 'settings'
                ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
            }`}
          >
            <Settings className="h-3.5 w-3.5" />
            <span>Admin Settings</span>
          </button>
        )}
        {canViewAuditLogs && (
          <button
            type="button"
            onClick={() => setActiveTab('audit')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium cursor-pointer ${
              activeTab === 'audit'
                ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>Append-Only Audit Log</span>
          </button>
        )}
      </div>

      {/* TAB 1: CASES & FOLLOW-UPS */}
      {activeTab === 'cases' && (
        <div className="space-y-5">
          {/* KPI Row */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
              <div className="text-xs text-neutral-500">Active Cases</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
                {kpis.totalActive}
              </div>
              <div className="text-[11px] text-neutral-500 mt-0.5">Soft-archived excluded</div>
            </div>
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
              <div className="text-xs text-neutral-500">Under Process / Verification</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
                {kpis.inProgress}
              </div>
              <div className="text-[11px] text-neutral-500 mt-0.5">Active workflow queue</div>
            </div>
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
              <div className="text-xs text-neutral-500">Approved / Payment / Closed</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                {kpis.approvedOrPaid}
              </div>
              <div className="text-[11px] text-neutral-500 mt-0.5">Verified outcomes</div>
            </div>
            <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
              <div className="text-xs text-neutral-500">Internal Follow-ups</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-blue-800 dark:text-blue-400">
                {kpis.openFollowUps}
              </div>
              <div className="text-[11px] text-neutral-500 mt-0.5 font-mono">
                Overdue {followUpsData.overdue.length} · Today {followUpsData.today.length} · Upcoming {followUpsData.upcoming.length}
              </div>
            </div>
          </div>

          {/* Separate Overdue / Today / Upcoming Follow-up Queue */}
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
                <Clock className="h-4 w-4 text-blue-700" />
                <span>Follow-up Task Queue (Internal Staff Tasks — Does Not Auto-Book Appointments)</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { id: 'overdue', label: `Overdue (${followUpsData.overdue.length})`, danger: followUpsData.overdue.length > 0 },
                  { id: 'today', label: `Today (${followUpsData.today.length})` },
                  { id: 'upcoming', label: `Upcoming (${followUpsData.upcoming.length})` },
                  { id: 'completed', label: `Completed / Auto-Closed (${followUpsData.completed.length})` },
                ].map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => setFollowUpBucket(b.id as typeof followUpBucket)}
                    className={`px-2.5 py-1 rounded border font-medium cursor-pointer ${
                      followUpBucket === b.id
                        ? 'bg-blue-900 text-white border-blue-900'
                        : b.danger
                          ? 'border-red-300 bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-300'
                          : 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300'
                    }`}
                  >
                    {b.label}
                  </button>
                ))}
              </div>
            </div>

            {activeFollowUpList.length === 0 ? (
              <div className="text-neutral-500 py-2">No follow-ups in this bucket.</div>
            ) : (
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800 max-h-48 overflow-y-auto">
                {activeFollowUpList.map((f) => (
                  <div key={f.followUpId} className="py-2 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-mono font-semibold">{f.caseId}</span> · {f.beneficiaryName} ({f.mobile}) ·{' '}
                      <span className="font-mono text-blue-700 dark:text-blue-400">
                        Due {formatDateIST(f.scheduledDate)}
                      </span>
                      {f.departmentName ? ` · ${f.departmentName} (${f.referenceNumber})` : ''}
                      <div className="text-[11px] text-neutral-500">
                        {f.notes}
                        {f.shiftReason ? ` · Shifted from off/holiday: ${f.shiftReason}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button variant="outline" size="sm" onClick={() => setSelectedCaseId(f.caseId)}>
                        Open Case
                      </Button>
                      {f.status === 'Open' && canFollowUp && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => void handleCompleteFollowUpQuick(f)}
                        >
                          Done
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Filters */}
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5 flex flex-wrap items-center gap-3 text-xs">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search Case ID, Customer ID, Beneficiary, Ration Card, Mobile, Portal Ref..."
                className="w-full h-9 pl-9 pr-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-9 px-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="ALL">All Statuses</option>
              {settings.statuses.map((s) => (
                <option key={s.code} value={s.label}>
                  {s.label}{!s.active ? ' (Archived)' : ''}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by Ration Card Category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="h-9 px-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="ALL">All Categories</option>
              {CASE_MANAGEMENT_RATION_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {CASE_MANAGEMENT_RATION_CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(e) => setShowArchived(e.target.checked)}
              />
              <span>Show Archived</span>
            </label>
          </div>

          {/* Cases Table */}
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                  <tr>
                    <th className="px-4 py-2.5">Temp App ID &amp; Customer</th>
                    <th className="px-4 py-2.5">Beneficiary &amp; Address</th>
                    <th className="px-4 py-2.5">Ration Card</th>
                    <th className="px-4 py-2.5">Portal Ref</th>
                    <th className="px-4 py-2.5">CSC / Govt Fee</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Manage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {filteredCases.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-neutral-500">
                        No Annapurna Yojana cases found. Click &ldquo;New Annapurna Case&rdquo; to link an existing Customer and create a case.
                      </td>
                    </tr>
                  ) : (
                    filteredCases.map((c) => (
                      <tr key={c.caseId} className={`hover:bg-neutral-50 dark:hover:bg-neutral-800/40 ${c.isArchived ? 'opacity-60' : ''}`}>
                        <td className="px-4 py-3 font-mono">
                          <div className="font-semibold text-neutral-950 dark:text-white">{c.caseId}</div>
                          <div className="text-[11px] text-neutral-500">
                            {c.customerId || 'Legacy'} · {formatDateIST(c.createdAt)}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-semibold text-neutral-950 dark:text-white flex items-center gap-1.5">
                            <span>{c.beneficiaryName}</span>
                            {c.profileSyncAvailable && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px]">
                                Profile Sync
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-neutral-500">
                            {c.mobile} ·{' '}
                            {[
                              c.village,
                              resolveBlockMunicipalityDisplay(blockMasterRecords, c).blockMunicipality,
                            ]
                              .filter(Boolean)
                              .join(', ')}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono">
                          <div className="font-semibold">
                            {c.rationCardNumber || '—'}
                          </div>
                          <div className="text-[11px] text-neutral-500">
                            {c.rationCardCategory}{c.rationCardRedacted ? ' (Masked)' : ''}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono">
                          {Array.isArray(c.portalReferences) && c.portalReferences.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {c.portalReferences.map((pr, idx) => (
                                <span
                                  key={`${pr.scope}-${pr.refNo}-${idx}`}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 text-[11px] font-semibold text-neutral-900 dark:text-neutral-100"
                                  title={
                                    pr.recipientEmail || pr.mailSubject
                                      ? [pr.recipientEmail, pr.mailSubject, pr.mailStatus]
                                          .filter(Boolean)
                                          .join(' · ')
                                      : undefined
                                  }
                                >
                                  <span>
                                    {formatPortalScopeLabel(pr.scope, settings.departments)}
                                    {pr.refNo ? `: ${pr.refNo}` : ''}
                                  </span>
                                  {pr.mailStatus && pr.mailStatus !== 'DRAFT' && (
                                    <span className="px-1 py-0.2 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 text-[10px]">
                                      {pr.mailStatus}
                                    </span>
                                  )}
                                </span>
                              ))}
                            </div>
                          ) : c.portalClaimRefNo ? (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 text-[11px] font-semibold">
                              {formatPortalScopeLabel(
                                c.portalClaimDepartmentCode || 'CITIZEN_PORTAL',
                                settings.departments
                              )}
                              : {c.portalClaimRefNo}
                            </span>
                          ) : (
                            <div>—</div>
                          )}
                          {c.references && c.references.length > 0 && (
                            <div className="text-[11px] text-blue-700 dark:text-blue-400 mt-0.5">
                              +{c.references.length} Ref(s)
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums">
                          <div>{formatINR((c.serviceCharge ?? 0) + (c.govtFee ?? 0))}</div>
                          <div className="text-[11px] text-neutral-500">
                            SC {c.serviceCharge !== null ? c.serviceCharge : '—'} / Gov {c.govtFee !== null ? c.govtFee : '—'}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <StatusText status={c.status} />
                          {c.isArchived && <div className="text-[10px] text-amber-600 mt-0.5">Archived</div>}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setSelectedCaseId(c.caseId)}
                            icon={<ClipboardCheck className="h-3.5 w-3.5" />}
                          >
                            Open Case
                          </Button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: CALENDAR & WORKING DAYS */}
      {activeTab === 'calendar' && (
        <AnnapurnaCalendarAdminTab
          calendar={settings.calendar}
          schedulerSnapshot={schedulerSnapshot}
          isAdmin={isAdmin}
          canEditCases={canEditCases}
          onCalendarUpdated={loadAllData}
          onShowToast={onShowToast}
        />
      )}

      {/* TAB 3: ADMIN SETTINGS */}
      {activeTab === 'settings' && isAdmin && (
        <AnnapurnaSettingsAdminTab
          settings={settings}
          onSettingsUpdated={loadAllData}
          onShowToast={onShowToast}
        />
      )}

      {/* TAB 4: APPEND-ONLY AUDIT LOG */}
      {activeTab === 'audit' && canViewAuditLogs && (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden text-xs">
          <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
            <h3 className="font-semibold text-sm text-neutral-950 dark:text-white">
              Annapurna Module Append-Only Audit Log ({auditLogs.length})
            </h3>
            <span className="text-[11px] text-neutral-500">Immutable · Read-Only</span>
          </div>
          <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
                <tr>
                  <th className="px-3 py-2">Time (IST 12h)</th>
                  <th className="px-3 py-2">Actor</th>
                  <th className="px-3 py-2">Action</th>
                  <th className="px-3 py-2">Case ID</th>
                  <th className="px-3 py-2">Details / Before → After</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {auditLogs.map((log, i) => (
                  <tr key={log.auditId || `${log.timestamp}-${i}`}>
                    <td className="px-3 py-2 font-mono whitespace-nowrap">{formatTime12hIST(log.timestamp)}</td>
                    <td className="px-3 py-2 font-mono">
                      {log.actorUserId} ({log.actorRole})
                    </td>
                    <td className="px-3 py-2 font-mono font-semibold">{log.action}</td>
                    <td className="px-3 py-2 font-mono">{log.caseId || 'SYSTEM'}</td>
                    <td className="px-3 py-2">
                      <div>{log.note || log.reason || '—'}</div>
                      {(log.beforeValues || log.afterValues) && (
                        <div className="text-[10px] font-mono text-neutral-500 mt-0.5">
                          {log.beforeValues ? `Before: ${JSON.stringify(log.beforeValues)}` : ''}{' '}
                          {log.afterValues ? `→ After: ${JSON.stringify(log.afterValues)}` : ''}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* NEW CASE MODAL (EXISTING CUSTOMER SEARCH + 17 FIELDS + DUPLICATE WARNING) */}
      <Modal
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        title="New Annapurna Yojana Case"
        description="Search & link an existing Customer first (never creates duplicate Customers). Temporary Application ID is generated atomically by Financial Year."
        size="lg"
      >
        <form onSubmit={handleCreateCase} className="space-y-4 text-xs">
          {/* Step 1: Existing Customer Search */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-semibold text-neutral-950 dark:text-white flex items-center gap-1.5">
                <UserCheck className="h-4 w-4 text-blue-700" />
                <span>1. Select Existing Customer from Register (Auto-Fills Beneficiary Details) *</span>
              </label>
              {selectedCustomer && (
                <div className="flex items-center gap-2">
                  <span className="font-mono text-emerald-700 dark:text-emerald-400 font-semibold flex items-center gap-1">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Linked: {selectedCustomer.customerId}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCustomer(null);
                      setAadhaarMaskedView('');
                      setPanMaskedView('');
                    }}
                    className="text-[11px] px-2 py-0.5 rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>
            {selectedCustomer && (
              <div className="px-2.5 py-1.5 rounded bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-[11px] text-emerald-900 dark:text-emerald-200">
                <span className="font-mono font-semibold">{selectedCustomer.customerId}</span> ·{' '}
                <span className="font-semibold">{selectedCustomer.fullName}</span>
                {selectedCustomer.guardianName ? ` (C/O ${selectedCustomer.guardianName})` : ''} ·{' '}
                <span className="font-mono">{selectedCustomer.mobile}</span>
                {(() => {
                  const resolvedSelBlock = resolveBlockMunicipalityDisplay(
                    blockMasterRecords,
                    selectedCustomer
                  );
                  const addr = [
                    selectedCustomer.village,
                    resolvedSelBlock.blockMunicipality,
                    selectedCustomer.district,
                    selectedCustomer.pinCode,
                  ]
                    .filter(Boolean)
                    .join(', ');
                  return addr ? ` · ${addr}` : '';
                })()}
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  value={customerQuery}
                  onChange={(e) => setCustomerQuery(e.target.value)}
                  placeholder="Search by Customer ID / Name / Mobile Number / Village..."
                  className="w-full h-9 pl-9 pr-3 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <select
                aria-label="Select Customer from Register"
                value={selectedCustomer?.customerId || ''}
                onChange={(e) => {
                  const found = customerResults.find((c) => c.customerId === e.target.value);
                  if (found) handleSelectCustomer(found);
                }}
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
              >
                <option value="">
                  {searchingCustomers
                    ? 'Loading Customers register...'
                    : `Select Customer (${customerResults.length} loaded)...`}
                </option>
                {customerResults.map((cust) => (
                  <option key={cust.customerId} value={cust.customerId}>
                    {cust.customerId} · {cust.fullName} ({cust.mobile})
                    {cust.village ? ` · ${cust.village}` : ''}
                  </option>
                ))}
              </select>
            </div>
            {searchingCustomers ? (
              <div className="text-neutral-500">Searching ERP customers...</div>
            ) : customerResults.length > 0 ? (
              <div className="max-h-32 overflow-y-auto divide-y divide-neutral-200 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900">
                {customerResults.map((cust) => {
                  const chosen = selectedCustomer?.customerId === cust.customerId;
                  const addressLine = [
                    cust.village,
                    resolveBlockMunicipalityDisplay(blockMasterRecords, cust).blockMunicipality,
                    cust.district,
                    cust.pinCode,
                  ]
                    .filter(Boolean)
                    .join(', ');
                  return (
                    <button
                      key={cust.customerId}
                      type="button"
                      onClick={() => handleSelectCustomer(cust)}
                      className={`w-full px-3 py-2 text-left flex flex-wrap items-center justify-between gap-2 cursor-pointer ${
                        chosen
                          ? 'bg-blue-50 dark:bg-blue-950/40'
                          : 'hover:bg-neutral-50 dark:hover:bg-neutral-800'
                      }`}
                    >
                      <span>
                        <span className="font-mono font-semibold">{cust.customerId}</span> ·{' '}
                        <span className="font-semibold">{cust.fullName}</span>
                        {cust.guardianName ? ` (C/O ${cust.guardianName})` : ''} ({cust.mobile})
                      </span>
                      <span className="text-[11px] text-neutral-500">
                        {addressLine || 'Address not set'}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="text-[11px] text-neutral-500">
                No matching Customer found. Register the Customer in the Customers directory first if needed.
              </div>
            )}
          </div>

          {/* Duplicate Case Warning */}
          {dupCheck?.hasDuplicates && (
            <div className="p-3 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 space-y-2 text-amber-950 dark:text-amber-100">
              <div className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0" />
                <span>Duplicate Open Case Warning ({dupCheck.matches.length} match)</span>
              </div>
              <div className="space-y-1 text-[11px]">
                {dupCheck.matches.map((m) => {
                  const reasons =
                    m.matchedBy ||
                    (m as unknown as { matchReasons?: string[] }).matchReasons ||
                    [];
                  return (
                    <div key={m.caseId} className="font-mono">
                      {m.caseId} — {m.beneficiaryName} [{m.status}] · Matched: {reasons.join(', ')}
                    </div>
                  );
                })}
              </div>
              {dupCheck.canOverride ? (
                <div className="pt-1 space-y-1.5">
                  <label className="inline-flex items-center gap-1.5 font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={duplicateOverride}
                      onChange={(e) => setDuplicateOverride(e.target.checked)}
                    />
                    <span>Override Duplicate Warning (Authorized Role Only — Logged in Audit)</span>
                  </label>
                  {duplicateOverride && (
                    <input
                      required
                      value={duplicateOverrideReason}
                      onChange={(e) => setDuplicateOverrideReason(e.target.value)}
                      placeholder="Mandatory reason for overriding duplicate case warning..."
                      className="w-full h-8 px-2.5 bg-white dark:bg-neutral-900 border border-amber-400 rounded"
                    />
                  )}
                </div>
              ) : (
                <div className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                  Your role cannot override duplicate cases. Please request a Manager or Admin.
                </div>
              )}
            </div>
          )}

          {/* A. Beneficiary Information (CRM Auto-fill) */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-3">
            <div className="font-semibold text-neutral-950 dark:text-white">
              A. Beneficiary Information
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <div>
                <label className="block font-medium mb-1">Temporary Application ID</label>
                <input
                  readOnly
                  value="Auto-generated FY Atomic ID (ANN-YYYY-YY-######)"
                  className="w-full h-9 px-2.5 font-mono text-[11px] bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 rounded-md text-neutral-500"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Linked Customer ID *</label>
                <input
                  readOnly
                  value={selectedCustomer?.customerId || 'Select Customer above'}
                  className="w-full h-9 px-2.5 font-mono bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Full Name *</label>
                <input
                  required
                  value={beneficiaryName}
                  onChange={(e) => setBeneficiaryName(e.target.value)}
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Father / Husband Name</label>
                <input
                  value={guardianName}
                  onChange={(e) => setGuardianName(e.target.value)}
                  placeholder="Editable if missing on Customer"
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Mobile *</label>
                <MobileNumberInput
                  required
                  value={mobile}
                  onChange={(val) => {
                    setMobile(val);
                    if (whatsappSameAsMobile) {
                      setWhatsapp(val);
                    }
                  }}
                  aria-label="Beneficiary Mobile Number"
                />
              </div>
              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block font-medium">WhatsApp Number</label>
                  <label className="inline-flex items-center gap-1 text-[11px] font-normal cursor-pointer">
                    <input
                      type="checkbox"
                      checked={whatsappSameAsMobile}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setWhatsappSameAsMobile(checked);
                        if (checked) {
                          setWhatsapp(mobile);
                        }
                      }}
                    />
                    <span>Same as Mobile Number</span>
                  </label>
                </div>
                <MobileNumberInput
                  value={whatsappSameAsMobile ? mobile : whatsapp}
                  onChange={(val) => setWhatsapp(val)}
                  disabled={whatsappSameAsMobile}
                  aria-label="Beneficiary WhatsApp Number"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Aadhaar (Masked)</label>
                <input
                  readOnly
                  aria-label="Aadhaar Masked"
                  value={aadhaarMaskedView}
                  placeholder="Not stored on CRM"
                  className="w-full h-9 px-2.5 font-mono bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 rounded-md text-neutral-700 dark:text-neutral-200"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">PAN (Masked)</label>
                <input
                  readOnly
                  aria-label="PAN Masked"
                  value={panMaskedView}
                  placeholder="Not stored on CRM"
                  className="w-full h-9 px-2.5 font-mono bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 rounded-md text-neutral-700 dark:text-neutral-200"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Village / Locality</label>
                <input
                  value={village}
                  onChange={(e) => setVillage(e.target.value)}
                  placeholder="Editable for this case"
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Area Type</label>
                <select
                  aria-label="Annapurna Area Type"
                  value={areaType}
                  onChange={(e) => {
                    const nextArea = e.target.value as '' | BlockAreaType;
                    setAreaType(nextArea);
                    setBlockMunicipalityId('');
                    setBlockMunicipality('');
                    setWardId('');
                    setWardNo('');
                  }}
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                >
                  <option value="">Select Area Type</option>
                  <option value="Rural">Rural Block</option>
                  <option value="Urban">Urban Municipality</option>
                </select>
              </div>
              <div>
                <label className="block font-medium mb-1">Block / Municipality</label>
                {(() => {
                  const blockOptions = getBlockMunicipalityDropdownOptions(
                    blockMasterRecords,
                    areaType,
                    null
                  );
                  const selectedOptId =
                    blockOptions.find((opt) => opt.id === blockMunicipalityId)?.id ||
                    blockOptions.find(
                      (opt) =>
                        blockMunicipality &&
                        opt.name.toLowerCase() === blockMunicipality.trim().toLowerCase()
                    )?.id ||
                    '';
                  const selectedCustResolved = selectedCustomer
                    ? resolveBlockMunicipalityDisplay(blockMasterRecords, selectedCustomer)
                    : null;
                  return (
                    <>
                      <select
                        aria-label="Annapurna Block / Municipality"
                        disabled={!areaType}
                        value={selectedOptId}
                        onChange={(e) => {
                          const chosen = blockOptions.find((opt) => opt.id === e.target.value);
                          setBlockMunicipalityId(chosen?.id || '');
                          setBlockMunicipality(chosen?.name || '');
                          setWardId('');
                          setWardNo('');
                        }}
                        className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md disabled:opacity-60"
                      >
                        <option value="">
                          {areaType ? 'Select Block / Municipality' : 'Select Area Type first'}
                        </option>
                        {blockOptions.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      {selectedCustResolved?.masterStatus === 'Inactive' && !blockMunicipalityId && (
                        <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">
                          Customer&apos;s linked block ({selectedCustResolved.blockMunicipality}) is inactive — select an Active block above.
                        </p>
                      )}
                    </>
                  );
                })()}
              </div>
              <div>
                <label className="block font-medium mb-1">Ward</label>
                {(() => {
                  const hasActiveUrbanWards =
                    areaType === 'Urban' &&
                    Boolean(blockMunicipalityId) &&
                    wardMasterRecords.some(
                      (w) => w.municipalityId === blockMunicipalityId && w.status === 'Active'
                    );
                  if (hasActiveUrbanWards) {
                    const wardOptions = getWardDropdownOptions(
                      wardMasterRecords,
                      blockMunicipalityId,
                      { wardId, wardNo }
                    );
                    const wardNum = parseWardNumberValue(wardNo);
                    const selectedWardVal =
                      wardOptions.find((opt) => wardId && opt.wardId === wardId)?.wardId ||
                      wardOptions.find(
                        (opt) =>
                          wardNo &&
                          (opt.storedValue.toLowerCase() === wardNo.trim().toLowerCase() ||
                            opt.wardNo === wardNo.trim() ||
                            (wardNum !== null && parseWardNumberValue(opt.wardNo) === wardNum))
                      )?.wardId ||
                      '';
                    return (
                      <select
                        aria-label="Annapurna Ward"
                        value={selectedWardVal}
                        onChange={(e) => {
                          const chosen = wardOptions.find((opt) => opt.wardId === e.target.value);
                          setWardId(chosen && !chosen.isLegacyUnmatched ? chosen.wardId : '');
                          setWardNo(chosen?.storedValue || '');
                        }}
                        className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                      >
                        <option value="">Select Ward</option>
                        {wardOptions.map((opt) => (
                          <option key={opt.wardId} value={opt.wardId}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    );
                  }
                  return (
                    <input
                      aria-label="Annapurna Ward"
                      value={wardNo}
                      onChange={(e) => {
                        setWardNo(e.target.value);
                        setWardId('');
                      }}
                      placeholder="Ward (editable for this case)"
                      className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  );
                })()}
              </div>
              <div>
                <label className="block font-medium mb-1">District</label>
                <input
                  value={district}
                  onChange={(e) => setDistrict(e.target.value)}
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">PIN Code (6 digits)</label>
                <input
                  maxLength={6}
                  value={pinCode}
                  onChange={(e) => setPinCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="6-digit PIN"
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Country / Region</label>
                <input
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  placeholder="Country / Region"
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
            </div>
          </div>

          {/* B. Service Charges */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-3">
            <div className="font-semibold text-neutral-950 dark:text-white">
              B. Service Charges
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium mb-1">CSC Service Charge (₹ Optional)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={serviceCharge}
                  onChange={(e) => setServiceCharge(e.target.value)}
                  placeholder="Blank (no default)"
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Government Fee (₹ Optional)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={govtFee}
                  onChange={(e) => setGovtFee(e.target.value)}
                  placeholder="Blank or 0"
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
            </div>
          </div>

          {/* C. Ration Card */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-3">
            <div className="font-semibold text-neutral-950 dark:text-white">
              C. Ration Card
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block font-medium mb-1">Ration Card Category *</label>
                <select
                  aria-label="Ration Card Category"
                  value={rationCardCategory}
                  onChange={(e) => setRationCardCategory(e.target.value as CaseManagementRationCategory)}
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                >
                  {CASE_MANAGEMENT_RATION_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {CASE_MANAGEMENT_RATION_CATEGORY_LABELS[cat]}
                    </option>
                  ))}
                </select>
              </div>
              {settings.rationCardMode !== 'HIDDEN' && (
                <div>
                  <label className="block font-medium mb-1">
                    Ration Card Number {settings.rationCardMode === 'MANDATORY' ? '*' : '(Optional)'}
                  </label>
                  <input
                    required={settings.rationCardMode === 'MANDATORY'}
                    value={rationCardNumber}
                    onChange={(e) => setRationCardNumber(e.target.value.toUpperCase())}
                    placeholder="Ration Card Number"
                    className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                  />
                </div>
              )}
              <div>
                <label className="block font-medium mb-1">Head of Family Name</label>
                <input
                  value={headOfFamilyName}
                  onChange={(e) => setHeadOfFamilyName(e.target.value)}
                  placeholder="Case-specific Head of Family"
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
            </div>
          </div>

          {/* SECTION 4: Portal / Department References */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-2.5">
            <div className="font-semibold text-neutral-950 dark:text-white">
              Portal / Department References
            </div>
            <div className="space-y-2.5">
              {portalReferences.map((row, idx) => {
                const isWcdMailRow = isWcdSocialWelfareDepartment(row.scope);
                return (
                  <div
                    key={idx}
                    className="p-2.5 rounded bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 space-y-2.5"
                  >
                    {idx === 0 && (
                      <div className="text-[11px] font-semibold text-blue-700 dark:text-blue-400 uppercase tracking-wide">
                        Primary
                      </div>
                    )}
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <div className={isWcdMailRow ? 'flex-1' : 'sm:w-64 shrink-0'}>
                        <select
                          aria-label={`Portal / Dept Scope ${idx === 0 ? 'Primary' : idx + 1}`}
                          value={
                            isWcdMailRow
                              ? normalizePortalDepartmentScope(row.scope)
                              : isWbsedclDepartment(row.scope)
                                ? 'CITIZEN_PORTAL'
                                : row.scope
                          }
                          onChange={(e) => {
                            const nextScope = e.target.value;
                            const nextIsWcdMail = isWcdSocialWelfareDepartment(nextScope);
                            const nextRows = portalReferences.map((item, i) => {
                              if (i !== idx) return item;
                              if (nextIsWcdMail) {
                                return {
                                  ...item,
                                  scope: MERGED_WCD_SWM_DEPT_CODE,
                                  recipientEmail:
                                    item.recipientEmail !== undefined
                                      ? item.recipientEmail
                                      : wcdDefaultRecipientEmail,
                                };
                              }
                              return {
                                scope: nextScope,
                                refNo: item.refNo,
                              };
                            });
                            syncPortalReferencesState(nextRows);
                          }}
                          className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                        >
                          <option value="CITIZEN_PORTAL">Citizen Portal</option>
                          {activeDepartmentsForDropdown.map((d) => (
                            <option key={d.code} value={d.code}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      {!isWcdMailRow && (
                        <div className="flex-1">
                          <input
                            aria-label={`Reference No ${idx === 0 ? 'Primary' : idx + 1}`}
                            value={row.refNo}
                            onChange={(e) => {
                              const nextRefNo = e.target.value;
                              const nextRows = portalReferences.map((item, i) =>
                                i === idx ? { ...item, refNo: nextRefNo } : item
                              );
                              syncPortalReferencesState(nextRows);
                            }}
                            placeholder="Reference No (unique per scope)"
                            className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                          />
                        </div>
                      )}
                      <button
                        type="button"
                        aria-label={`Remove Reference Row ${idx + 1}`}
                        onClick={() => {
                          if (portalReferences.length === 1) {
                            syncPortalReferencesState([{ scope: 'CITIZEN_PORTAL', refNo: '' }]);
                          } else {
                            syncPortalReferencesState(portalReferences.filter((_, i) => i !== idx));
                          }
                        }}
                        className="h-9 px-2.5 inline-flex items-center justify-center rounded-md border border-neutral-200 dark:border-neutral-700 text-neutral-500 hover:text-red-600 hover:border-red-300 dark:hover:border-red-800 cursor-pointer shrink-0"
                        title={portalReferences.length === 1 ? 'Clear row' : 'Remove row'}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {isWcdMailRow && (
                      <div className="p-3 rounded-md bg-blue-50/70 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-800 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-semibold text-blue-900 dark:text-blue-200 flex items-center gap-1.5">
                            <Mail className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />
                            <span>
                              Inline Mail Sending Service ({MERGED_WCD_SWM_DEPT_NAME})
                            </span>
                          </div>
                          {row.mailStatus && row.mailStatus !== 'DRAFT' && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 font-mono text-[11px] font-semibold">
                              <CheckCircle2 className="h-3 w-3" />
                              <span>
                                {row.mailStatus}
                                {row.mailSentAt ? ` · ${formatTime12hIST(row.mailSentAt)}` : ''}
                              </span>
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                          <div>
                            <label className="block font-medium mb-1">
                              Recipient Department Email
                            </label>
                            <input
                              type="email"
                              aria-label={`Recipient Department Email ${idx === 0 ? 'Primary' : idx + 1}`}
                              value={row.recipientEmail ?? ''}
                              onChange={(e) => {
                                const val = e.target.value;
                                syncPortalReferencesState(
                                  portalReferences.map((item, i) =>
                                    i === idx ? { ...item, recipientEmail: val } : item
                                  )
                                );
                              }}
                              placeholder={
                                wcdDefaultRecipientEmail || 'dept-mail@example.gov.in (optional)'
                              }
                              className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                            />
                          </div>
                          <div>
                            <label className="block font-medium mb-1">
                              Mail Subject / Brief Summary
                            </label>
                            <input
                              aria-label={`Mail Subject / Brief Summary ${idx === 0 ? 'Primary' : idx + 1}`}
                              value={row.mailSubject ?? ''}
                              onChange={(e) => {
                                const val = e.target.value;
                                syncPortalReferencesState(
                                  portalReferences.map((item, i) =>
                                    i === idx ? { ...item, mailSubject: val } : item
                                  )
                                );
                              }}
                              placeholder="Subject or brief summary of mail..."
                              className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                            />
                          </div>
                          <div>
                            <label className="block font-medium mb-1">
                              Reference No / Mail Ref ID
                            </label>
                            <input
                              aria-label={`Reference No ${idx === 0 ? 'Primary' : idx + 1}`}
                              value={row.refNo}
                              onChange={(e) => {
                                const nextRefNo = e.target.value;
                                syncPortalReferencesState(
                                  portalReferences.map((item, i) =>
                                    i === idx ? { ...item, refNo: nextRefNo } : item
                                  )
                                );
                              }}
                              placeholder="Mail Ref ID (unique per scope)"
                              className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                            />
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={loggingMailRowIdx === idx}
                            onClick={() => void handlePortalRowMailAction(idx, 'SEND')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-blue-800 hover:bg-blue-900 text-white font-medium cursor-pointer disabled:opacity-60"
                          >
                            <Send className="h-3.5 w-3.5" />
                            <span>Send Mail</span>
                          </button>
                          <button
                            type="button"
                            disabled={loggingMailRowIdx === idx}
                            onClick={() => void handlePortalRowMailAction(idx, 'LOG')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-blue-300 dark:border-blue-700 bg-white dark:bg-neutral-900 text-blue-900 dark:text-blue-200 hover:bg-blue-50 dark:hover:bg-blue-950/40 font-medium cursor-pointer disabled:opacity-60"
                          >
                            <Mail className="h-3.5 w-3.5" />
                            <span>Log Mail</span>
                          </button>
                          <span className="text-[11px] text-neutral-600 dark:text-neutral-400">
                            Send opens mail client (mailto:) and logs timestamp; saved cleanly to Firestore on case creation.
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() =>
                  syncPortalReferencesState([
                    ...portalReferences,
                    { scope: 'CITIZEN_PORTAL', refNo: '' },
                  ])
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 font-medium text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>+ Add Another Portal / Reference</span>
              </button>
            </div>
            <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
              Dropdown list comes from Admin Settings departments. Same scope + ref no cannot repeat.
            </p>
          </div>

          {/* SECTION 5: Application Status and Follow-up */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-4">
            <div className="font-semibold text-neutral-950 dark:text-white">
              Application Status and Follow-up
            </div>
            <div className="space-y-4">
              {/* Field 19: Full-width Initial Application Status + Inline Custom Status Bar */}
              <div className="w-full space-y-2">
                <label
                  htmlFor="annapurna-initial-status-select"
                  className="block font-medium text-neutral-900 dark:text-neutral-100"
                >
                  19. Initial Application Status *
                </label>
                <select
                  id="annapurna-initial-status-select"
                  value={initialStatus}
                  onChange={(e) => setInitialStatus(e.target.value)}
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                >
                  {activeStatuses.map((s) => (
                    <option key={s.code} value={s.label}>
                      {s.label}
                    </option>
                  ))}
                  {initialStatus &&
                    !activeStatuses.some((s) => s.label === initialStatus) && (
                      <option value={initialStatus}>{initialStatus}</option>
                    )}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    setAddStatusOpen((prev) => !prev);
                    setCustomStatusError(null);
                  }}
                  className="w-full min-h-9 px-3 py-2 rounded-md border border-dashed border-blue-400 dark:border-blue-700 bg-white dark:bg-neutral-900 hover:bg-blue-50 dark:hover:bg-blue-950/30 text-blue-900 dark:text-blue-300 font-medium text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <span>+ Add Application Status</span>
                </button>
                {addStatusOpen && (
                  <div className="w-full p-2.5 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-950/20 space-y-2">
                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                      <input
                        type="text"
                        autoFocus
                        maxLength={60}
                        aria-label="New custom application status"
                        value={newCustomStatusInput}
                        onChange={(e) => {
                          setNewCustomStatusInput(e.target.value);
                          if (customStatusError) setCustomStatusError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            e.stopPropagation();
                            void handleSaveCustomStatus();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setAddStatusOpen(false);
                            setCustomStatusError(null);
                          }
                        }}
                        placeholder="Type custom status (e.g., Document Verification, Field Inquiry Pending, Approved / Forwarded)"
                        className="w-full sm:flex-1 min-w-0 h-9 px-2.5 bg-white dark:bg-neutral-900 border border-neutral-300 dark:border-neutral-700 rounded-md text-xs"
                      />
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={savingCustomStatus || newCustomStatusInput.trim().length < 2}
                          onClick={() => void handleSaveCustomStatus()}
                          className="flex-1 sm:flex-initial h-9 px-3 rounded-md bg-blue-900 hover:bg-blue-800 disabled:opacity-50 text-white font-medium text-xs cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
                        >
                          {savingCustomStatus ? 'Saving...' : 'Save Status'}
                        </button>
                        <button
                          type="button"
                          disabled={savingCustomStatus}
                          onClick={() => {
                            setAddStatusOpen(false);
                            setNewCustomStatusInput('');
                            setCustomStatusError(null);
                          }}
                          className="h-9 px-3 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-700 dark:text-neutral-200 font-medium text-xs cursor-pointer whitespace-nowrap"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                    {customStatusError && (
                      <div className="text-[11px] font-medium text-red-700 dark:text-red-400">
                        {customStatusError}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Field 20: Full-width Next Follow-up Date + Slot Booking */}
              <div className="w-full space-y-2.5 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                <div className="flex items-center justify-between gap-2">
                  <label className="block font-medium text-neutral-900 dark:text-neutral-100">
                    20. Next Follow-up Date
                  </label>
                  {(followUpIntervalDays !== null || nextFollowUpDate || followUpManualDateInput) && (
                    <button
                      type="button"
                      onClick={handleClearFollowUpSelection}
                      className="text-[11px] text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 underline cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[7, 14, 16, 30, 35, 45].map((days) => {
                    const isActiveQuick =
                      followUpIntervalDays === days &&
                      followUpCustomDaysInput === '' &&
                      !followUpManualDateInput;
                    return (
                      <button
                        key={days}
                        type="button"
                        onClick={() => handleSelectQuickFollowUpDays(days)}
                        className={`px-2.5 py-1 rounded border font-mono text-[11px] cursor-pointer ${
                          isActiveQuick
                            ? 'bg-blue-900 text-white border-blue-900'
                            : 'bg-white dark:bg-neutral-900 border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                        }`}
                      >
                        {days} days
                      </button>
                    );
                  })}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] text-neutral-500 mb-1">Custom days</label>
                    <input
                      type="number"
                      min="0"
                      max="3650"
                      aria-label="Custom days"
                      value={followUpCustomDaysInput}
                      onChange={(e) => handleCustomFollowUpDaysChange(e.target.value)}
                      placeholder="Custom days"
                      className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-neutral-500 mb-1">Or pick date manually</label>
                    <input
                      type="date"
                      aria-label="Or pick date manually"
                      min={getTodayIsoIST()}
                      value={followUpManualDateInput}
                      onChange={(e) => handleManualFollowUpDateChange(e.target.value)}
                      className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  </div>
                </div>
                {loadingFollowUpPreview && (
                  <div className="text-[11px] text-neutral-500">Calculating working follow-up date...</div>
                )}
                {followUpPreviewError && (
                  <div className="text-[11px] text-red-700 dark:text-red-400 font-medium">
                    {followUpPreviewError}
                  </div>
                )}
                {nextFollowUpDate && !followUpPreviewError && (
                  <div className="px-2.5 py-1.5 rounded bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 text-[11px] text-blue-900 dark:text-blue-200 space-y-0.5">
                    <div>
                      Scheduled Date:{' '}
                      <span className="font-mono font-semibold">
                        {formatDateIST(nextFollowUpDate)} ({nextFollowUpDate})
                      </span>
                      {followUpIntervalDays !== null ? ` · ${followUpIntervalDays}d interval` : ' · Manual date'}
                    </div>
                    {followUpShiftReason && (
                      <div className="text-amber-800 dark:text-amber-300">
                        Shifted to next working day: {followUpShiftReason}
                      </div>
                    )}
                  </div>
                )}
                <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                  Date follows calendar rules: Sunday or holiday moves to the next working day, with the reason shown.
                </p>

                {nextFollowUpDate && !followUpPreviewError && (
                  <div className="w-full p-3 rounded-md bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 space-y-3">
                    <div className="text-[11px] space-y-0.5 border-b border-neutral-100 dark:border-neutral-800 pb-2">
                      <div>
                        <span className="text-neutral-500">Requested Date:</span>{' '}
                        <span className="font-mono font-medium">
                          {formatDateIST(followUpRequestedDate || nextFollowUpDate)}
                        </span>
                        {' · '}
                        <span className="text-neutral-500">Adjusted Date:</span>{' '}
                        <span className="font-mono font-semibold text-blue-800 dark:text-blue-300">
                          {formatDateIST(nextFollowUpDate)}
                        </span>
                      </div>
                      <div className="text-neutral-600 dark:text-neutral-400">
                        Reason:{' '}
                        <span className={followUpShiftReason ? 'text-amber-700 dark:text-amber-300 font-medium' : ''}>
                          {followUpShiftReason || 'Working day — no adjustment needed'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="block font-medium text-neutral-900 dark:text-neutral-100">
                        Follow-up Slot Booking
                      </span>
                      <div className="flex items-center gap-2 text-[10px] font-mono text-neutral-500">
                        {loadingFollowUpSlots && (
                          <span className="text-blue-700 dark:text-blue-300">Syncing live slots...</span>
                        )}
                        {!loadingFollowUpSlots && followUpSlotSyncedAt && (
                          <span title={formatTime12hIST(followUpSlotSyncedAt)}>live synced</span>
                        )}
                      </div>
                    </div>

                    {(() => {
                      const todayIstNow = getTodayIsoIST();
                      const daysFromToday =
                        typeof followUpSlotsData?.daysFromToday === 'number'
                          ? followUpSlotsData.daysFromToday
                          : diffCalendarDaysIST(todayIstNow, nextFollowUpDate);
                      const advanceDaysLimit = followUpSlotsData?.advanceBookingDays ?? 14;
                      const isBeyondAdvanceLimit = Boolean(
                        daysFromToday > advanceDaysLimit || followUpSlotsData?.isBeyondAdvanceWindow
                      );
                      const canBookAdvance =
                        followUpSlotsData?.canOverrideAdvanceBooking ?? hasLocalAdvanceBookingRole;
                      const isAdvanceLockedForUser = isBeyondAdvanceLimit && !canBookAdvance;
                      const allSlots = followUpSlotsData?.slots || [];
                      const availList = allSlots.filter((s) =>
                        isAnnapurnaSlotSelectable(s, followUpSlotsData, canBookAdvance)
                      );
                      const firstAvail = availList[0] || null;
                      const canSelectAnySlot =
                        !isAdvanceLockedForUser &&
                        Boolean(followUpSlotsData) &&
                        !followUpSlotsData?.isClosed &&
                        Boolean(followUpSlotsData?.isWorkingDay) &&
                        !followUpSlotsData?.isPastDate &&
                        (followUpSlotsData?.remainingCapacity ?? 0) > 0;
                      const allSlotsUnavailable = isAdvanceLockedForUser || !canSelectAnySlot || !firstAvail;
                      const isDayCapacityExhausted = Boolean(
                        followUpSlotsData &&
                          (followUpSlotsData.remainingCapacity ?? 1) <= 0 &&
                          !followUpSlotsData.isClosed &&
                          followUpSlotsData.isWorkingDay &&
                          !followUpSlotsData.isPastDate
                      );

                      const selectSlotOption = (val: string) => {
                        setFollowUpSlotSelection(val);
                        setFollowUpSlotManualAlert(null);
                        setFollowUpSlotAutoSyncNotice(null);
                        const chosenSlot = allSlots.find((s) => s.slotStartTime === val);
                        prevFollowUpSlotSnapshotRef.current = {
                          date: followUpSlotsData?.date || nextFollowUpDate,
                          resolvedAutoStartTime: firstAvail?.slotStartTime || '',
                          resolvedAutoLabel: firstAvail?.label || '',
                          resolvedAutoMaxCap: firstAvail?.capacity ?? firstAvail?.maxCustomersPerSlot ?? 0,
                          manualStartTime: chosenSlot?.slotStartTime || '',
                          manualLabel: chosenSlot?.label || '',
                          manualMaxCap: chosenSlot?.capacity ?? chosenSlot?.maxCustomersPerSlot ?? 0,
                        };
                      };

                      const morningSlots = allSlots.filter((s) => {
                        const sess = String(s.session || '').toUpperCase();
                        return sess === 'MORNING' || (!sess && s.slotStartTime < '13:30');
                      });
                      const afternoonSlots = allSlots.filter((s) => {
                        const sess = String(s.session || '').toUpperCase();
                        return sess === 'AFTERNOON' || (!sess && s.slotStartTime >= '13:30');
                      });
                      const otherSlots = allSlots.filter(
                        (s) => !morningSlots.includes(s) && !afternoonSlots.includes(s)
                      );

                      const slotSections = [
                        ...(morningSlots.length > 0
                          ? [{ key: 'MORNING', title: 'Morning Slots', subtitle: '09:30 AM – 01:00 PM', items: morningSlots }]
                          : []),
                        ...(afternoonSlots.length > 0
                          ? [{ key: 'AFTERNOON', title: 'Afternoon Slots', subtitle: '02:00 PM – 04:00 PM', items: afternoonSlots }]
                          : []),
                        ...(otherSlots.length > 0
                          ? [{ key: 'OTHER', title: 'Additional Slots', subtitle: 'Extended Schedule', items: otherSlots }]
                          : []),
                      ];

                      const renderSlotBox = (slot: AnnapurnaDaySlotInfo) => {
                        const slotCapacity = Math.max(
                          1,
                          Number(slot.capacity ?? slot.maxCustomersPerSlot ?? 1) || 1
                        );
                        const slotBookedCount = Math.max(0, Number(slot.bookedCount ?? 0) || 0);
                        const isBookedOrFull =
                          slot.status === 'BOOKED' ||
                          Boolean(slot.isFull) ||
                          slotBookedCount >= slotCapacity ||
                          isDayCapacityExhausted;
                        const displayBooked = isBookedOrFull
                          ? Math.max(slotBookedCount, slotCapacity)
                          : slotBookedCount;
                        const isPastSlot = slot.status === 'PAST';
                        const slotSelectable = isAnnapurnaSlotSelectable(
                          slot,
                          followUpSlotsData,
                          canBookAdvance
                        );
                        const isSelected =
                          slotSelectable && followUpSlotSelection === slot.slotStartTime;
                        const timeRangeLabel =
                          slot.label ||
                          (slot.slotStartTimeDisplay && slot.slotEndTimeDisplay
                            ? `${slot.slotStartTimeDisplay} - ${slot.slotEndTimeDisplay}`
                            : slot.slotStartTime);

                        let badgeText = `${slotBookedCount}/${slotCapacity} Open`;
                        let badgeCls = isSelected
                          ? 'bg-white/20 text-white'
                          : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300';

                        if (isBookedOrFull) {
                          badgeText = `${displayBooked}/${slotCapacity} Full`;
                          badgeCls =
                            'bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-300';
                        } else if (isPastSlot) {
                          badgeText = 'Past';
                          badgeCls =
                            'bg-neutral-200 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400';
                        } else if (isAdvanceLockedForUser) {
                          badgeText = `Locked (>${advanceDaysLimit}d)`;
                          badgeCls =
                            'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300';
                        } else if (!slotSelectable || slot.status === 'CLOSED') {
                          badgeText = 'Closed';
                          badgeCls =
                            'bg-neutral-200 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400';
                        }

                        return (
                          <button
                            key={slot.slotStartTime}
                            type="button"
                            role="radio"
                            aria-checked={isSelected}
                            disabled={!slotSelectable}
                            onClick={() => selectSlotOption(slot.slotStartTime)}
                            className={`w-full p-2.5 rounded-md border text-left transition-all flex flex-col justify-between gap-1.5 ${
                              isSelected
                                ? 'bg-blue-900 text-white border-blue-900 ring-2 ring-blue-500/35 shadow-sm cursor-pointer'
                                : slotSelectable
                                  ? 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-700 hover:border-blue-600 hover:bg-blue-50/40 dark:hover:bg-blue-950/25 cursor-pointer'
                                  : isBookedOrFull
                                    ? 'bg-red-50/80 dark:bg-red-950/25 border-red-200 dark:border-red-900/60 text-neutral-600 dark:text-neutral-400 cursor-not-allowed'
                                    : 'bg-neutral-100 dark:bg-neutral-900/60 border-neutral-200 dark:border-neutral-800 text-neutral-500 dark:text-neutral-400 cursor-not-allowed'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-1.5">
                              <span className="font-mono font-semibold text-[11px] leading-snug">
                                {timeRangeLabel}
                              </span>
                              {isSelected ? (
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-white" />
                              ) : !slotSelectable ? (
                                <Lock className="h-3 w-3 shrink-0 opacity-75" />
                              ) : null}
                            </div>
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="text-[10px] uppercase tracking-wide opacity-75">
                                {String(slot.session || 'SLOT')}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold whitespace-nowrap ${badgeCls}`}
                              >
                                {badgeText}
                              </span>
                            </div>
                          </button>
                        );
                      };

                      return (
                        <div
                          id="annapurna-followup-slot-grid"
                          role="radiogroup"
                          aria-label="Follow-up Slot Booking"
                          className="space-y-3"
                        >
                          {isAdvanceLockedForUser && (
                            <div className="p-2.5 rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px] flex items-start gap-2">
                              <Lock className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-700 dark:text-amber-300" />
                              <div>
                                <div className="font-semibold">
                                  Advance Booking Locked ({daysFromToday} days ahead &gt; {advanceDaysLimit}d limit)
                                </div>
                                <div>
                                  Slots beyond {advanceDaysLimit} days need advance booking permission (Admin / Manager / Staff). Use &ldquo;Pending Slot Allocation&rdquo; below or select another date.
                                </div>
                              </div>
                            </div>
                          )}

                          {isBeyondAdvanceLimit && canBookAdvance && (
                            <div className="p-2.5 rounded-md bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200 text-[11px] flex items-start gap-2">
                              <ShieldCheck className="h-3.5 w-3.5 mt-0.5 shrink-0 text-blue-700 dark:text-blue-300" />
                              <div>
                                <span className="font-semibold">
                                  Advance Booking Authorized ({currentUser.role} · {daysFromToday} days ahead):
                                </span>{' '}
                                {firstAvail
                                  ? 'You may book an open slot directly with advance-booking audit metadata, or save as Pending Slot Allocation.'
                                  : 'All slots on this date are currently full — use "Pending Slot Allocation" or select another date.'}
                              </div>
                            </div>
                          )}

                          {/* Quick Box Options: Auto-Assign & Pending Slot Allocation */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <button
                              type="button"
                              role="radio"
                              aria-checked={!isAdvanceLockedForUser && followUpSlotSelection === '__AUTO__' && Boolean(firstAvail)}
                              disabled={
                                isAdvanceLockedForUser ||
                                (loadingFollowUpSlots && !followUpSlotsData) ||
                                !canSelectAnySlot ||
                                !firstAvail
                              }
                              onClick={() => selectSlotOption('__AUTO__')}
                              className={`p-2.5 rounded-md border text-left transition-all flex items-start justify-between gap-2 ${
                                !isAdvanceLockedForUser && followUpSlotSelection === '__AUTO__' && firstAvail
                                  ? 'bg-blue-900 text-white border-blue-900 ring-2 ring-blue-500/30 shadow-sm cursor-pointer'
                                  : allSlotsUnavailable
                                    ? 'bg-red-50/70 dark:bg-red-950/20 border-red-200 dark:border-red-900/50 text-neutral-600 dark:text-neutral-400 cursor-not-allowed'
                                    : 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-700 hover:border-blue-600 hover:bg-blue-50/40 dark:hover:bg-blue-950/20 cursor-pointer'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 font-semibold text-[11px]">
                                  <Zap className="h-3.5 w-3.5 shrink-0" />
                                  <span>Auto-Assign Next Available</span>
                                </div>
                                <div className="font-mono text-[10px] mt-0.5 opacity-90">
                                  {isAdvanceLockedForUser
                                    ? `0 Slots Open (>${advanceDaysLimit}d rule) · Use Pending Slot Allocation or select another date`
                                    : firstAvail
                                      ? `Next: ${firstAvail.label}`
                                      : 'All Slots Full · Use "Pending Slot Allocation" or select another date'}
                                </div>
                              </div>
                              <div className="flex flex-col items-end gap-1 shrink-0">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold whitespace-nowrap ${
                                    !isAdvanceLockedForUser && followUpSlotSelection === '__AUTO__' && firstAvail
                                      ? 'bg-white/20 text-white'
                                      : firstAvail && !isAdvanceLockedForUser
                                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                                        : 'bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-300'
                                  }`}
                                >
                                  {isAdvanceLockedForUser
                                    ? '0 Slots Open'
                                    : firstAvail
                                      ? `${availList.length} Open`
                                      : '0 Slots Open'}
                                </span>
                                {allSlotsUnavailable && (
                                  <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold whitespace-nowrap bg-neutral-200 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                                    {isAdvanceLockedForUser ? 'Locked' : 'All Slots Full'}
                                  </span>
                                )}
                              </div>
                            </button>

                            <button
                              type="button"
                              role="radio"
                              aria-checked={isAdvanceLockedForUser || followUpSlotSelection === '__NONE__' || allSlotsUnavailable}
                              onClick={() => selectSlotOption('__NONE__')}
                              className={`p-2.5 rounded-md border text-left transition-all flex items-start justify-between gap-2 cursor-pointer ${
                                isAdvanceLockedForUser ||
                                followUpSlotSelection === '__NONE__' ||
                                (followUpSlotSelection === '__AUTO__' && allSlotsUnavailable)
                                  ? 'bg-amber-900 text-white border-amber-900 ring-2 ring-amber-500/30 shadow-sm'
                                  : 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-700 hover:border-amber-500 hover:bg-amber-50/40 dark:hover:bg-amber-950/20'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 font-semibold text-[11px]">
                                  <Clock className="h-3.5 w-3.5 shrink-0" />
                                  <span>Pending Slot Allocation</span>
                                </div>
                                <div className="text-[10px] mt-0.5 opacity-90">
                                  {allSlotsUnavailable
                                    ? 'Recommended: Save follow-up date now & allocate slot later'
                                    : 'Save date only; allocate slot later'}
                                </div>
                              </div>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold shrink-0 whitespace-nowrap ${
                                  isAdvanceLockedForUser ||
                                  followUpSlotSelection === '__NONE__' ||
                                  (followUpSlotSelection === '__AUTO__' && allSlotsUnavailable)
                                    ? 'bg-white/20 text-white'
                                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                                }`}
                              >
                                {allSlotsUnavailable ? 'Recommended' : 'No Slot'}
                              </span>
                            </button>
                          </div>

                          {/* Full-Width Morning & Afternoon Time Slot Grids */}
                          {slotSections.length > 0 && (
                            <div className="space-y-3 pt-1">
                              {slotSections.map((section) => {
                                const openInSection = section.items.filter((s) =>
                                  isAnnapurnaSlotSelectable(s, followUpSlotsData, canBookAdvance)
                                ).length;
                                return (
                                  <div key={section.key} className="space-y-1.5">
                                    <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                                      <div className="flex items-center gap-2">
                                        <span className="text-[11px] font-semibold uppercase tracking-wide text-neutral-700 dark:text-neutral-300">
                                          {section.title}
                                        </span>
                                        <span className="text-[10px] font-mono text-neutral-500">
                                          ({section.subtitle})
                                        </span>
                                      </div>
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold ${
                                          openInSection > 0
                                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                                            : 'bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-300'
                                        }`}
                                      >
                                        {openInSection > 0
                                          ? `${openInSection}/${section.items.length} Open`
                                          : isAdvanceLockedForUser
                                            ? 'Locked (>14d)'
                                            : 'All Slots Full'}
                                      </span>
                                    </div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
                                      {section.items.map(renderSlotBox)}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {isBeyondAdvanceLimit &&
                            canBookAdvance &&
                            firstAvail &&
                            followUpSlotSelection !== '__NONE__' && (
                              <div className="space-y-1 pt-0.5">
                                <label
                                  htmlFor="annapurna-advance-booking-reason"
                                  className="block font-medium text-[11px] text-neutral-700 dark:text-neutral-300"
                                >
                                  Advance Booking Reason * (beyond {advanceDaysLimit}d limit · saved with audit metadata)
                                </label>
                                <input
                                  id="annapurna-advance-booking-reason"
                                  value={advanceBookingReason}
                                  onChange={(e) => setAdvanceBookingReason(e.target.value)}
                                  placeholder="Explain why advance slot booking beyond 14 days is required..."
                                  className="w-full h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded text-[11px]"
                                />
                              </div>
                            )}

                          {followUpSlotsData &&
                            !loadingFollowUpSlots &&
                            !firstAvail &&
                            !isAdvanceLockedForUser && (
                              <div className="p-2.5 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px]">
                                All slots for {formatDateIST(nextFollowUpDate)} are full (0 Slots Open). Please use <span className="font-semibold">Pending Slot Allocation</span>, select another working date, or use an authorized capacity/advance override.
                              </div>
                            )}

                          {!isAdvanceLockedForUser &&
                            followUpSlotSelection === '__AUTO__' &&
                            firstAvail && (
                              <div className="text-[11px] text-emerald-800 dark:text-emerald-300">
                                Auto-Assign will book: <span className="font-mono font-semibold">{firstAvail.label}</span> ({firstAvail.bookedCount}/{firstAvail.capacity ?? firstAvail.maxCustomersPerSlot})
                              </div>
                            )}

                          {followUpSlotAutoSyncNotice && (
                            <div className="p-2 rounded bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200 text-[11px]">
                              {followUpSlotAutoSyncNotice}
                            </div>
                          )}

                          {followUpSlotManualAlert && (
                            <div className="p-2 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 text-red-900 dark:text-red-200 text-[11px] flex flex-wrap items-center justify-between gap-2">
                              <span>{followUpSlotManualAlert}</span>
                              {firstAvail && !isAdvanceLockedForUser && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setFollowUpSlotSelection('__AUTO__');
                                    setFollowUpSlotManualAlert(null);
                                    setFollowUpSlotSyncedAt(new Date().toISOString());
                                    setFollowUpSlotAutoSyncNotice(
                                      `Switched to Auto-Assign (${firstAvail.label})`
                                    );
                                  }}
                                  className="px-2 py-1 rounded bg-red-700 hover:bg-red-800 text-white font-medium text-[10px] cursor-pointer shrink-0"
                                >
                                  Use next available slot
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* SECTION 6: Aadhaar and Remarks */}
          <div className="p-3.5 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 space-y-3">
            <div className="font-semibold text-neutral-950 dark:text-white">
              Aadhaar and Remarks
            </div>
            <div>
              <label className="block font-medium mb-1">
                21. Aadhaar Last 4 Digits (Optional, Masked Only)
                {aadhaarLast4.length === 4 && (
                  <span className="ml-1.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                    XXXX-XXXX-{aadhaarLast4}
                  </span>
                )}
              </label>
              <input
                maxLength={4}
                value={aadhaarLast4}
                onChange={(e) => setAadhaarLast4(e.target.value.replace(/\D/g, '').slice(0, 4))}
                placeholder="Last 4 digits only"
                className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>

            <div>
              <label className="block font-medium mb-1">22. Case Remarks / Intake Notes</label>
              <textarea
                rows={2}
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                placeholder="Document remarks, citizen portal notes, or special instructions..."
                className="w-full p-2.5 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-4 p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={smsConsentGranted}
                onChange={(e) => setSmsConsentGranted(e.target.checked)}
              />
              <span>SMS Notification Consent Granted</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={whatsappConsentGranted}
                onChange={(e) => setWhatsappConsentGranted(e.target.checked)}
              />
              <span>WhatsApp Notification Consent Granted</span>
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={savingCreate}>
              Create Case &amp; Sync Snapshot
            </Button>
          </div>
        </form>
      </Modal>

      {/* Case Dossier Modal */}
      {selectedCase && (
        <AnnapurnaCaseDossierModal
          caseItem={selectedCase}
          settings={settings}
          currentUser={currentUser}
          onClose={() => setSelectedCaseId(null)}
          onCaseUpdated={(updated) => {
            setBaseCases((prev) => {
              const exists = prev.some((c) => c.caseId === updated.caseId);
              return exists
                ? prev.map((c) => (c.caseId === updated.caseId ? updated : c))
                : [updated, ...prev];
            });
          }}
          onGlobalRefresh={loadAllData}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
