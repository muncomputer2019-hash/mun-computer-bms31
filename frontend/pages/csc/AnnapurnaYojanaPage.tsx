import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  FilePlus2,
  IndianRupee,
  Printer,
  RefreshCw,
  Search,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import {
  ALL_ANNAPURNA_CASE_STATUSES,
  ALLOWED_ANNAPURNA_TRANSITIONS,
  ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES,
  AnnapurnaCaseRecord,
  AnnapurnaCaseStatus,
  DEFAULT_ANNAPURNA_CHECKLIST,
  RATION_CARD_CATEGORIES,
  RationCardCategory,
} from '../../../shared/annapurnaTypes';
import { Button } from '../../components/Button';
import { MobileNumberInput } from '../../components/MobileNumberInput';
import { Modal } from '../../components/Modal';
import { StatusText } from '../../components/StatusText';
import { UserProfile } from '../../modules/types';
import {
  annapurnaApi,
  saveAnnapurnaCaseToFirestore,
  subscribeAnnapurnaCasesFromFirestore,
} from '../../services/annapurnaFirestore';
import { useCloudSync } from '../../services/cloudSync';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { formatDateIST, formatINR } from '../../services/formatters';
import { STORAGE_NOT_ENABLED_MESSAGE } from '../../services/storageService';

interface AnnapurnaYojanaPageProps {
  currentUser: UserProfile;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const AnnapurnaYojanaPage: React.FC<AnnapurnaYojanaPageProps> = ({
  currentUser,
  onShowToast,
}) => {
  const cloudSync = useCloudSync();
  const [baseCases, setBaseCases] = useState<AnnapurnaCaseRecord[]>([]);
  const [cloudCases, setCloudCases] = useState<AnnapurnaCaseRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');

  // Create Case Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [savingCreate, setSavingCreate] = useState(false);
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [guardianName, setGuardianName] = useState('');
  const [mobile, setMobile] = useState('');
  const [rationCardNumber, setRationCardNumber] = useState('');
  const [rationCardCategory, setRationCardCategory] = useState<RationCardCategory>('Annapurna');
  const [aadhaarLast4, setAadhaarLast4] = useState('');
  const [familyMembersCount, setFamilyMembersCount] = useState('2');
  const [headOfFamilyAge, setHeadOfFamilyAge] = useState('66');
  const [village, setVillage] = useState('Mamudpur');
  const [blockMunicipality, setBlockMunicipality] = useState('Domkal');
  const [district, setDistrict] = useState('Murshidabad');
  const [pinCode, setPinCode] = useState('742406');
  const [schemeSubType, setSchemeSubType] = useState<AnnapurnaCaseRecord['schemeSubType']>('Annapurna Anna Yojana');
  const [entitlementKgPerMonth, setEntitlementKgPerMonth] = useState('10');
  const [monthlySubsidyAmount, setMonthlySubsidyAmount] = useState('1000');
  const [serviceCharge, setServiceCharge] = useState('100');
  const [govtFee, setGovtFee] = useState('0');
  const [remarks, setRemarks] = useState('');

  // Case Detail Drawer / Modal
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [nextStatus, setNextStatus] = useState<AnnapurnaCaseStatus>('Document Verification');
  const [statusRemarks, setStatusRemarks] = useState('');
  const [savingStatus, setSavingStatus] = useState(false);

  // Disbursement Tranche Form
  const [trancheMonth, setTrancheMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [trancheAmount, setTrancheAmount] = useState('1000');
  const [trancheKg, setTrancheKg] = useState('10');
  const [trancheMode, setTrancheMode] = useState<'DBT' | 'Bank Transfer' | 'Cash' | 'Food Grain Voucher'>('DBT');
  const [trancheRefNo, setTrancheRefNo] = useState('');
  const [trancheRemarks, setTrancheRemarks] = useState('');
  const [savingTranche, setSavingTranche] = useState(false);

  const isAdminOrManager = currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER';
  const canCreateCase =
    isAdminOrManager ||
    (currentUser.role === 'STAFF' && Boolean(currentUser.permissions?.['applications.ADD']));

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

  useEffect(() => {
    if (!selectedCase) return;
    const allowed = ALLOWED_ANNAPURNA_TRANSITIONS[selectedCase.status] || [];
    if (allowed.length > 0) {
      setNextStatus(allowed[0]);
    }
    setTrancheAmount(String(selectedCase.monthlySubsidyAmount || 1000));
    setTrancheKg(String(selectedCase.entitlementKgPerMonth || 10));
  }, [selectedCase]);

  const activeSessionUid =
    cloudSync.sessionUserId || currentUser.firebaseUid || currentUser.userId || null;

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await annapurnaApi.listCases();
      setBaseCases(res.data);
    } catch (err) {
      onShowToast('error', 'Failed to load Annapurna cases', extractFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onShowToast]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!activeSessionUid) return;
    const unsub = subscribeAnnapurnaCasesFromFirestore(
      (items) => setCloudCases(items),
      () => {},
      { uid: activeSessionUid, role: currentUser.role, status: currentUser.status }
    );
    return () => unsub();
  }, [activeSessionUid, currentUser.role, currentUser.status]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return cases.filter((c) => {
      if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
      if (categoryFilter !== 'ALL' && c.rationCardCategory !== categoryFilter) return false;
      if (!q) return true;
      return (
        c.caseId.toLowerCase().includes(q) ||
        c.beneficiaryName.toLowerCase().includes(q) ||
        c.rationCardNumber.toLowerCase().includes(q) ||
        c.mobile.toLowerCase().includes(q) ||
        c.village.toLowerCase().includes(q)
      );
    });
  }, [cases, statusFilter, categoryFilter, search]);

  const summary = useMemo(() => {
    let disbursedTotal = 0;
    let beneficiaries = 0;
    let pending = 0;
    let approvedOrActive = 0;
    for (const c of cases) {
      if (c.status !== 'Rejected') beneficiaries += Number(c.familyMembersCount || 1);
      if (['Draft', 'Submitted', 'Document Verification', 'On Hold'].includes(c.status)) pending += 1;
      if (['Verified', 'Approved', 'Disbursed', 'Completed'].includes(c.status)) approvedOrActive += 1;
      for (const tr of c.trancheHistory || []) disbursedTotal += Number(tr.amount || 0);
    }
    return {
      total: cases.length,
      pending,
      approvedOrActive,
      beneficiaries,
      disbursedTotal,
    };
  }, [cases]);

  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCreate(true);
    try {
      const res = await annapurnaApi.createCase({
        beneficiaryName,
        guardianName,
        mobile,
        rationCardNumber,
        rationCardCategory,
        aadhaarLast4,
        familyMembersCount: Number(familyMembersCount) || 1,
        headOfFamilyAge: Number(headOfFamilyAge) || 65,
        village,
        blockMunicipality,
        district,
        pinCode,
        schemeSubType,
        entitlementKgPerMonth: Number(entitlementKgPerMonth) || 0,
        monthlySubsidyAmount: Number(monthlySubsidyAmount) || 0,
        serviceCharge: Number(serviceCharge) || 0,
        govtFee: Number(govtFee) || 0,
        remarks,
        documentsChecklist: DEFAULT_ANNAPURNA_CHECKLIST,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      setBaseCases((prev) => [res.data, ...prev]);
      setCreateOpen(false);
      setBeneficiaryName('');
      setGuardianName('');
      setMobile('');
      setRationCardNumber('');
      setAadhaarLast4('');
      setRemarks('');
      onShowToast('success', 'Annapurna Case Registered', `${res.data.caseId} synced to Cloud Firestore.`);
    } catch (err) {
      onShowToast('error', 'Registration Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingCreate(false);
    }
  };

  const handleToggleChecklistItem = async (target: AnnapurnaCaseRecord, key: string) => {
    const updatedChecklist = target.documentsChecklist.map((item) =>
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
      const res = await annapurnaApi.updateCase(target.caseId, {
        documentsChecklist: updatedChecklist,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      setBaseCases((prev) => prev.map((c) => (c.caseId === res.data.caseId ? res.data : c)));
      onShowToast('success', 'Document Verification Updated', `${target.caseId} checklist saved.`);
    } catch (err) {
      onShowToast('error', 'Checklist Update Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleTransitionStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCase) return;
    setSavingStatus(true);
    try {
      const res = await annapurnaApi.transitionStatus(selectedCase.caseId, {
        nextStatus,
        remarks: statusRemarks,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      setBaseCases((prev) => prev.map((c) => (c.caseId === res.data.caseId ? res.data : c)));
      setStatusRemarks('');
      onShowToast('success', 'Case Status Updated', `${res.data.caseId} -> ${res.data.status}`);
    } catch (err) {
      onShowToast('error', 'Status Transition Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingStatus(false);
    }
  };

  const handleDisburseTranche = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCase) return;
    setSavingTranche(true);
    try {
      const res = await annapurnaApi.disburseTranche(selectedCase.caseId, {
        amount: Number(trancheAmount) || 0,
        entitlementKg: Number(trancheKg) || 0,
        installmentMonth: trancheMonth,
        paymentMode: trancheMode,
        referenceNo: trancheRefNo,
        remarks: trancheRemarks,
      });
      await saveAnnapurnaCaseToFirestore(res.data);
      setBaseCases((prev) => prev.map((c) => (c.caseId === res.data.caseId ? res.data : c)));
      setTrancheRefNo('');
      setTrancheRemarks('');
      onShowToast('success', 'Disbursement Recorded', `Tranche logged for ${res.data.caseId}.`);
    } catch (err) {
      onShowToast('error', 'Disbursement Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingTranche(false);
    }
  };

  const handlePrintCaseDossier = (c: AnnapurnaCaseRecord) => {
    window.print();
    onShowToast('info', 'Print Prepared', `Case summary prepared for ${c.caseId}.`);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-white">
            Annapurna Yojana Case Management
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
            Food security &amp; senior beneficiary case lifecycle · Ration Card KYC (masked Aadhaar only), checklist verification, Admin/Manager approval &amp; DBT/grain tranche ledger.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={loadData}
            loading={loading}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            Refresh
          </Button>
          {canCreateCase && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => setCreateOpen(true)}
              icon={<FilePlus2 className="h-3.5 w-3.5" />}
            >
              New Annapurna Case
            </Button>
          )}
        </div>
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-xs text-neutral-500">Total Registered Cases</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
            {summary.total}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">
            {summary.beneficiaries} covered family members
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-xs text-neutral-500">Pending Verification / Hold</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
            {summary.pending}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">Requires KYC / Ration review</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-xs text-neutral-500">Verified / Approved Cases</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {summary.approvedOrActive}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">Active scheme beneficiaries</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-xs text-neutral-500">Total DBT / Subsidy Disbursed</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-blue-800 dark:text-blue-400">
            {formatINR(summary.disbursedTotal)}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">Audit-verified tranches</div>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5 flex flex-wrap items-center gap-3 text-xs">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by Case ID, Beneficiary Name, Ration Card No, Mobile, Village..."
            className="w-full h-9 pl-9 pr-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-9 px-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
        >
          <option value="ALL">All Statuses</option>
          {ALL_ANNAPURNA_CASE_STATUSES.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="h-9 px-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
        >
          <option value="ALL">All Ration Categories</option>
          {RATION_CARD_CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>{cat}</option>
          ))}
        </select>
      </div>

      {/* Cases Table */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
              <tr>
                <th className="px-4 py-2.5">Case ID</th>
                <th className="px-4 py-2.5">Beneficiary &amp; Address</th>
                <th className="px-4 py-2.5">Ration Card</th>
                <th className="px-4 py-2.5">Entitlement</th>
                <th className="px-4 py-2.5">Tranches</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Manage</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-neutral-500">
                    No Annapurna Yojana cases found. Click &ldquo;New Annapurna Case&rdquo; to register a beneficiary dossier.
                  </td>
                </tr>
              ) : (
                filtered.map((c) => {
                  const totalDisbursed = c.trancheHistory.reduce((s, t) => s + Number(t.amount || 0), 0);
                  return (
                    <tr key={c.caseId} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/40">
                      <td className="px-4 py-3 font-mono font-semibold text-neutral-950 dark:text-white">
                        <div>{c.caseId}</div>
                        <div className="text-[11px] font-normal text-neutral-500">{formatDateIST(c.createdAt)}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-neutral-950 dark:text-white">{c.beneficiaryName}</div>
                        <div className="text-[11px] text-neutral-500">
                          {c.mobile} · {c.village}, {c.blockMunicipality}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono">
                        <div className="font-semibold">{c.rationCardNumber}</div>
                        <div className="text-[11px] text-neutral-500">
                          {c.rationCardCategory} · Family: {c.familyMembersCount}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums">
                        <div>{c.entitlementKgPerMonth} kg/mo</div>
                        <div className="text-[11px] text-neutral-500">{formatINR(c.monthlySubsidyAmount)}/mo</div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums">
                        <div>{c.trancheHistory.length} tranche(s)</div>
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                          {formatINR(totalDisbursed)}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <StatusText status={c.status} />
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setSelectedCaseId(c.caseId)}
                          icon={<ClipboardCheck className="h-3.5 w-3.5" />}
                        >
                          Open Dossier
                        </Button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create Case Modal */}
      <Modal
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Register Annapurna Yojana Beneficiary Case"
        description="Permanent structured case records are stored in Cloud Firestore (appmuncomputerorg). Sensitive Aadhaar numbers are stored strictly masked."
        size="lg"
      >
        <form onSubmit={handleCreateCase} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className="block font-medium mb-1">Beneficiary Full Name *</label>
              <input
                required
                value={beneficiaryName}
                onChange={(e) => setBeneficiaryName(e.target.value)}
                placeholder="Full beneficiary name"
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Father / Spouse / Guardian Name</label>
              <input
                value={guardianName}
                onChange={(e) => setGuardianName(e.target.value)}
                placeholder="Guardian name"
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Mobile Number *</label>
              <MobileNumberInput
                required
                value={mobile}
                onChange={(val) => setMobile(val)}
                aria-label="Beneficiary mobile number"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Ration Card Number *</label>
              <input
                required
                value={rationCardNumber}
                onChange={(e) => setRationCardNumber(e.target.value.toUpperCase())}
                placeholder="e.g. AAY-WB-742406-001"
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Ration Card Category *</label>
              <select
                value={rationCardCategory}
                onChange={(e) => setRationCardCategory(e.target.value as RationCardCategory)}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              >
                {RATION_CARD_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1">Aadhaar Last 4 Digits (Masked Only)</label>
              <input
                maxLength={4}
                value={aadhaarLast4}
                onChange={(e) => setAadhaarLast4(e.target.value.replace(/\D/g, '').slice(0, 4))}
                placeholder="e.g. 9012"
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Scheme Variant</label>
              <select
                value={schemeSubType}
                onChange={(e) => setSchemeSubType(e.target.value as AnnapurnaCaseRecord['schemeSubType'])}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              >
                <option value="Annapurna Anna Yojana">Annapurna Anna Yojana</option>
                <option value="Antyodaya Senior Support">Antyodaya Senior Support</option>
                <option value="State Food Subsidy Assistance">State Food Subsidy Assistance</option>
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1">Family Members Count</label>
              <input
                type="number"
                min="1"
                max="30"
                value={familyMembersCount}
                onChange={(e) => setFamilyMembersCount(e.target.value)}
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Head of Family Age (Years)</label>
              <input
                type="number"
                min="18"
                max="120"
                value={headOfFamilyAge}
                onChange={(e) => setHeadOfFamilyAge(e.target.value)}
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Village / Ward</label>
              <input
                value={village}
                onChange={(e) => setVillage(e.target.value)}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Block / Municipality</label>
              <input
                value={blockMunicipality}
                onChange={(e) => setBlockMunicipality(e.target.value)}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">District &amp; PIN</label>
              <div className="flex gap-2">
                <input
                  value={district}
                  onChange={(e) => setDistrict(e.target.value)}
                  className="flex-1 h-9 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
                <input
                  value={pinCode}
                  onChange={(e) => setPinCode(e.target.value)}
                  className="w-24 h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
            </div>
            <div>
              <label className="block font-medium mb-1">Grain Entitlement (kg/mo)</label>
              <input
                type="number"
                min="0"
                value={entitlementKgPerMonth}
                onChange={(e) => setEntitlementKgPerMonth(e.target.value)}
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Monthly Subsidy Value (INR ₹)</label>
              <input
                type="number"
                min="0"
                value={monthlySubsidyAmount}
                onChange={(e) => setMonthlySubsidyAmount(e.target.value)}
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">CSC Service Charge + Govt Fee (₹)</label>
              <div className="flex gap-2">
                <input
                  type="number"
                  min="0"
                  value={serviceCharge}
                  onChange={(e) => setServiceCharge(e.target.value)}
                  placeholder="Service"
                  className="flex-1 h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
                <input
                  type="number"
                  min="0"
                  value={govtFee}
                  onChange={(e) => setGovtFee(e.target.value)}
                  placeholder="Govt"
                  className="flex-1 h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                />
              </div>
            </div>
          </div>

          <div>
            <label className="block font-medium mb-1">Intake Notes / Remarks</label>
            <textarea
              rows={2}
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Eligibility notes, ration dealer FPS code, or physical verification remarks..."
              className="w-full p-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            />
          </div>

          <div className="p-3 rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 flex items-start gap-2 text-amber-900 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>
              Document scans cannot be uploaded while Firebase Storage is unprovisioned ({STORAGE_NOT_ENABLED_MESSAGE}). Record physical document verification statuses inside the dossier checklist.
            </span>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={savingCreate}>
              Save &amp; Sync Case
            </Button>
          </div>
        </form>
      </Modal>

      {/* Case Dossier Modal */}
      {selectedCase && (
        <Modal
          isOpen={Boolean(selectedCase)}
          onClose={() => setSelectedCaseId(null)}
          title={`Annapurna Case Dossier — ${selectedCase.caseId}`}
          description={`${selectedCase.beneficiaryName} · Ration Card ${selectedCase.rationCardNumber} (${selectedCase.rationCardCategory})`}
          size="lg"
        >
          <div className="space-y-5 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
              <div>
                <div className="text-neutral-500">Current Status</div>
                <div className="mt-0.5"><StatusText status={selectedCase.status} /></div>
              </div>
              <div>
                <div className="text-neutral-500">Beneficiary Mobile</div>
                <div className="font-mono font-semibold mt-0.5">{selectedCase.mobile}</div>
              </div>
              <div>
                <div className="text-neutral-500">Aadhaar Masked</div>
                <div className="font-mono font-semibold mt-0.5">{selectedCase.aadhaarMasked || 'Not recorded'}</div>
              </div>
              <div>
                <div className="text-neutral-500">Monthly Entitlement</div>
                <div className="font-mono font-semibold mt-0.5">
                  {selectedCase.entitlementKgPerMonth} kg / {formatINR(selectedCase.monthlySubsidyAmount)}
                </div>
              </div>
            </div>

            {/* Verification Checklist + Storage Disabled Notice */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded-md p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold text-neutral-950 dark:text-white flex items-center gap-1.5">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  <span>Document Readiness &amp; KYC Checklist</span>
                </h4>
                <button
                  type="button"
                  onClick={() =>
                    onShowToast('error', 'STORAGE_NOT_ENABLED', STORAGE_NOT_ENABLED_MESSAGE)
                  }
                  className="inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded border border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 cursor-pointer"
                >
                  <Upload className="h-3 w-3" />
                  <span>Upload Scan (Storage Disabled)</span>
                </button>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {selectedCase.documentsChecklist.map((docItem) => (
                  <label
                    key={docItem.key}
                    className="py-2 flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={docItem.verified}
                        onChange={() => void handleToggleChecklistItem(selectedCase, docItem.key)}
                        className="h-4 w-4 accent-blue-700"
                      />
                      <span className="font-medium text-neutral-900 dark:text-neutral-100">
                        {docItem.label}
                        {docItem.required && <span className="text-red-600 ml-1">*</span>}
                      </span>
                    </span>
                    <span className="font-mono text-[11px] text-neutral-500">
                      {docItem.verified ? `Verified (${docItem.verifiedBy || 'Operator'})` : 'Pending'}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {/* Workflow Status Transition */}
            {(ALLOWED_ANNAPURNA_TRANSITIONS[selectedCase.status] || []).length > 0 && (
              <form
                onSubmit={handleTransitionStatus}
                className="border border-neutral-200 dark:border-neutral-800 rounded-md p-4 space-y-3"
              >
                <div className="font-semibold text-neutral-950 dark:text-white flex items-center gap-1.5">
                  <ShieldAlert className="h-4 w-4 text-blue-700" />
                  <span>Workflow Transition (RBAC Enforced)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="block font-medium mb-1">Next Status</label>
                    <select
                      value={nextStatus}
                      onChange={(e) => setNextStatus(e.target.value as AnnapurnaCaseStatus)}
                      className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    >
                      {(ALLOWED_ANNAPURNA_TRANSITIONS[selectedCase.status] || []).map((st) => {
                        const blockedForStaff =
                          !isAdminOrManager && ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES.has(st);
                        return (
                          <option key={st} value={st} disabled={blockedForStaff}>
                            {st}{blockedForStaff ? ' (Admin/Manager Only)' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium mb-1">
                      Verification / Decision Remarks {(nextStatus === 'Rejected' || nextStatus === 'On Hold') ? '*' : ''}
                    </label>
                    <input
                      value={statusRemarks}
                      onChange={(e) => setStatusRemarks(e.target.value)}
                      placeholder="Notes for status change..."
                      className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  </div>
                  <Button type="submit" variant="primary" size="sm" loading={savingStatus}>
                    Apply Transition
                  </Button>
                </div>
              </form>
            )}

            {/* Disbursement Tranche Tracking (Admin/Manager Only) */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded-md p-4 space-y-3">
              <div className="font-semibold text-neutral-950 dark:text-white flex items-center gap-1.5">
                <IndianRupee className="h-4 w-4 text-emerald-700" />
                <span>Subsidy &amp; Grain Disbursement Ledger ({selectedCase.trancheHistory.length})</span>
              </div>
              {selectedCase.trancheHistory.length > 0 ? (
                <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                  {selectedCase.trancheHistory.map((t) => (
                    <div key={t.trancheId} className="py-2 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-mono font-semibold">{t.trancheId}</span> · Month{' '}
                        <span className="font-mono">{t.installmentMonth}</span> · {t.paymentMode} ({t.referenceNo})
                      </div>
                      <div className="font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                        {formatINR(t.amount)} · {t.entitlementKg || 0} kg
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-neutral-500">No disbursement tranches recorded yet.</div>
              )}

              {isAdminOrManager && ['Approved', 'Disbursed'].includes(selectedCase.status) && (
                <form
                  onSubmit={handleDisburseTranche}
                  className="pt-3 border-t border-neutral-100 dark:border-neutral-800 grid grid-cols-1 sm:grid-cols-5 gap-2 items-end"
                >
                  <div>
                    <label className="block font-medium mb-1">Month</label>
                    <input
                      type="month"
                      value={trancheMonth}
                      onChange={(e) => setTrancheMonth(e.target.value)}
                      className="w-full h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Amount (₹)</label>
                    <input
                      type="number"
                      min="0"
                      value={trancheAmount}
                      onChange={(e) => setTrancheAmount(e.target.value)}
                      className="w-full h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Grain (kg)</label>
                    <input
                      type="number"
                      min="0"
                      value={trancheKg}
                      onChange={(e) => setTrancheKg(e.target.value)}
                      className="w-full h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">Mode &amp; Ref</label>
                    <select
                      value={trancheMode}
                      onChange={(e) => setTrancheMode(e.target.value as typeof trancheMode)}
                      className="w-full h-9 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
                    >
                      <option value="DBT">DBT</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                      <option value="Food Grain Voucher">Food Grain Voucher</option>
                      <option value="Cash">Cash</option>
                    </select>
                  </div>
                  <Button type="submit" variant="primary" size="sm" loading={savingTranche}>
                    Disburse Tranche
                  </Button>
                </form>
              )}
            </div>

            {/* Audit Trail */}
            <div className="border border-neutral-200 dark:border-neutral-800 rounded-md p-4 space-y-2">
              <div className="font-semibold text-neutral-950 dark:text-white">Case Audit Trail</div>
              <div className="max-h-36 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800">
                {selectedCase.auditTrail.map((a, idx) => (
                  <div key={`${a.timestamp}-${idx}`} className="py-1.5 flex items-center justify-between gap-2">
                    <span>
                      <span className="font-mono font-semibold">{a.action}</span> — {a.note || ''}
                    </span>
                    <span className="font-mono text-[11px] text-neutral-500">
                      {a.actorUserId} · {formatDateIST(a.timestamp)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => handlePrintCaseDossier(selectedCase)}
                icon={<Printer className="h-3.5 w-3.5" />}
              >
                Print Summary
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setSelectedCaseId(null)}>
                Close
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
