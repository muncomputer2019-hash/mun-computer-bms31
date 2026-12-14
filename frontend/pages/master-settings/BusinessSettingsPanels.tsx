import React, { useEffect, useState } from 'react';
import { Calculator, History, Plus, Save, Upload } from 'lucide-react';
import {
  AppointmentConfirmationMode,
  AppointmentSettings,
  BranchItem,
  CompanyProfileSettings,
  CounterItem,
  DailyCashClosingRecord,
  DocumentCounterSnapshot,
  DocumentType,
  GlobalConfiguration,
  HistoricalTransactionSnapshot,
  LanguageCode,
  ServiceRateItem,
  SettingsProposalItem,
  UserProfile,
} from '../../modules/types';
import { Button } from '../../components/Button';
import { MobileNumberInput } from '../../components/MobileNumberInput';
import { StatusText } from '../../components/StatusText';
import { formatINR, formatDateIST, getTodayIsoIST } from '../../services/formatters';
import { securityRequest } from '../../services/securityApi';
import { appointmentApi } from '../../services/appointmentApi';
import { saveDailyCashToFirestore } from '../../services/erpFirestore';
import {
  saveBranchToFirestore,
  saveCounterToFirestore,
  saveServiceRateToFirestore,
  saveSettingsProposalToFirestore,
} from '../../services/masterSettingsFirestore';
import { uploadImageAssetToFirebaseStorage } from '../../services/storageService';
import { extractFriendlyErrorMessage } from '../../services/firebase';

const inputCls =
  'w-full h-9 px-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md text-neutral-950 dark:text-neutral-100 focus:outline-none focus:border-blue-800';
const labelCls = 'block text-xs font-medium text-neutral-800 dark:text-neutral-200 mb-1';
const cardCls =
  'bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-4';

/* ---------------- 1. Company Profile Panel ---------------- */
export const CompanyProfilePanel: React.FC<{
  initial: CompanyProfileSettings;
  isAdmin: boolean;
  onRequestSave: (draft: CompanyProfileSettings, reason: string) => void;
  onShowToast?: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}> = ({ initial, isAdmin, onRequestSave, onShowToast }) => {
  const [form, setForm] = useState<CompanyProfileSettings>(initial);
  const [reason, setReason] = useState('Official business profile verification');
  const [uploadingField, setUploadingField] = useState<'logoUrl' | 'signatureUrl' | 'stampUrl' | null>(null);

  useEffect(() => {
    setForm(initial);
  }, [initial]);

  const handleFileUpload = async (field: 'logoUrl' | 'signatureUrl' | 'stampUrl', file?: File) => {
    if (!file) return;
    setUploadingField(field);
    try {
      const uploaded = await uploadImageAssetToFirebaseStorage({
        file,
        folder: 'companyAssets',
        assetKey: field,
      });
      setForm((prev) => ({ ...prev, [field]: uploaded.downloadUrl }));
      onShowToast?.(
        'success',
        'Image Uploaded to Cloud Storage',
        'Click Save Company Profile to persist this image to Firestore.'
      );
    } catch (err) {
      onShowToast?.('error', 'Image Upload Failed', extractFriendlyErrorMessage(err));
    } finally {
      setUploadingField(null);
    }
  };

  return (
    <div className={cardCls}>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-neutral-100 dark:border-neutral-800 pb-3">
        <div>
          <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
            Company Profile (MUN COMPUTER)
          </h3>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            Default Murshidabad address, tax registration, UPI/bank details, logo, signature, and stamp.
          </p>
        </div>
        {isAdmin && (
          <Button
            variant="primary"
            size="sm"
            onClick={() => onRequestSave(form, reason)}
            icon={<Save className="h-3.5 w-3.5" />}
          >
            Save Company Profile
          </Button>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
        <div>
          <label className={labelCls}>Company Name *</label>
          <input
            disabled={!isAdmin}
            value={form.companyName}
            onChange={(e) => setForm({ ...form, companyName: e.target.value })}
            className={inputCls}
          />
        </div>
        <div className="md:col-span-2">
          <label className={labelCls}>Village / Street Address *</label>
          <input
            disabled={!isAdmin}
            value={form.addressLine}
            onChange={(e) => setForm({ ...form, addressLine: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>Post Office (P.O.)</label>
          <input
            disabled={!isAdmin}
            value={form.postOffice}
            onChange={(e) => setForm({ ...form, postOffice: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>Police Station (P.S.)</label>
          <input
            disabled={!isAdmin}
            value={form.policeStation}
            onChange={(e) => setForm({ ...form, policeStation: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>District</label>
          <input
            disabled={!isAdmin}
            value={form.district}
            onChange={(e) => setForm({ ...form, district: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>State</label>
          <input
            disabled={!isAdmin}
            value={form.stateName}
            onChange={(e) => setForm({ ...form, stateName: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>Country</label>
          <input
            disabled={!isAdmin}
            value={form.countryName}
            onChange={(e) => setForm({ ...form, countryName: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>PIN Code *</label>
          <input
            disabled={!isAdmin}
            value={form.pinCode}
            onChange={(e) => setForm({ ...form, pinCode: e.target.value })}
            className={`${inputCls} font-mono`}
          />
        </div>
        <div>
          <label className={labelCls}>Mobile *</label>
          <MobileNumberInput
            disabled={!isAdmin}
            required
            value={form.mobile}
            onChange={(val) => setForm((prev) => ({ ...prev, mobile: val }))}
            aria-label="Company mobile number"
          />
        </div>
        <div>
          <label className={labelCls}>WhatsApp</label>
          <MobileNumberInput
            disabled={!isAdmin}
            value={form.whatsapp}
            onChange={(val) => setForm((prev) => ({ ...prev, whatsapp: val }))}
            aria-label="Company WhatsApp number"
          />
        </div>
        <div>
          <label className={labelCls}>Official Email</label>
          <input
            disabled={!isAdmin}
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>Website (Optional)</label>
          <input
            disabled={!isAdmin}
            value={form.website}
            onChange={(e) => setForm({ ...form, website: e.target.value })}
            placeholder="https://..."
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>GST Number (Optional)</label>
          <input
            disabled={!isAdmin}
            value={form.gstNumber}
            onChange={(e) => setForm({ ...form, gstNumber: e.target.value })}
            placeholder="19XXXXX0000X1Z5"
            className={`${inputCls} font-mono`}
          />
        </div>
        <div>
          <label className={labelCls}>PAN Number (Optional)</label>
          <input
            disabled={!isAdmin}
            value={form.panNumber}
            onChange={(e) => setForm({ ...form, panNumber: e.target.value })}
            placeholder="ABCDE1234F"
            className={`${inputCls} font-mono`}
          />
        </div>
        <div>
          <label className={labelCls}>UPI ID</label>
          <input
            disabled={!isAdmin}
            value={form.upiId}
            onChange={(e) => setForm({ ...form, upiId: e.target.value })}
            placeholder="8101352105-10@ybl"
            className={`${inputCls} font-mono`}
          />
        </div>
        <div className="md:col-span-2">
          <label className={labelCls}>Bank Account Details</label>
          <input
            disabled={!isAdmin}
            value={form.bankDetails}
            onChange={(e) => setForm({ ...form, bankDetails: e.target.value })}
            placeholder="Bank Name · A/C No · IFSC"
            className={inputCls}
          />
        </div>
      </div>

      {/* Logo, Signature & Stamp Uploads + Previews */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-neutral-100 dark:border-neutral-800">
        {(
          [
            { key: 'logoUrl', label: 'Company Logo' },
            { key: 'signatureUrl', label: 'Digital Signature' },
            { key: 'stampUrl', label: 'Company Stamp' },
          ] as const
        ).map(({ key, label }) => (
          <div
            key={key}
            className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3 bg-neutral-50 dark:bg-neutral-950 space-y-2"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{label}</span>
              {isAdmin && (
                <label className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-800 dark:text-blue-400 cursor-pointer hover:underline">
                  <Upload className="h-3 w-3" />
                  <span>{uploadingField === key ? 'Uploading...' : 'Upload'}</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    disabled={uploadingField !== null}
                    onChange={(e) => void handleFileUpload(key, e.target.files?.[0])}
                  />
                </label>
              )}
            </div>
            <div className="h-16 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded flex items-center justify-center overflow-hidden">
              {form[key] ? (
                <img src={form[key]} alt={label} className="max-h-14 object-contain" />
              ) : (
                <span className="text-[11px] text-neutral-400">Not uploaded</span>
              )}
            </div>
          </div>
        ))}
      </div>

      {isAdmin && (
        <div>
          <label className={labelCls}>Audit Change Reason</label>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={inputCls}
          />
        </div>
      )}
    </div>
  );
};

/* ---------------- 2. Service Rate Management Panel ---------------- */
export const ServiceRatesPanel: React.FC<{
  rates: ServiceRateItem[];
  snapshots: HistoricalTransactionSnapshot[];
  isAdmin: boolean;
  onRefresh: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}> = ({ rates, snapshots, isAdmin, onRefresh, onShowToast }) => {
  const [serviceCode, setServiceCode] = useState('PAN-NEW');
  const [serviceName, setServiceName] = useState('PAN Card New Application');
  const [category, setCategory] = useState('Citizen Services');
  const [customerCharge, setCustomerCharge] = useState('250');
  const [serviceCost, setServiceCost] = useState('107');
  const [effectiveDate, setEffectiveDate] = useState(() => getTodayIsoIST());
  const [changeReason, setChangeReason] = useState('Portal fee revision');
  const [selectedHistoryRate, setSelectedHistoryRate] = useState<ServiceRateItem | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const chargeNum = Number(customerCharge) || 0;
  const costNum = Number(serviceCost) || 0;
  const computedProfit = chargeNum - costNum;

  const handleSelectExisting = (r: ServiceRateItem) => {
    setServiceCode(r.serviceCode);
    setServiceName(r.serviceName);
    setCategory(r.category);
    setCustomerCharge(String(r.customerCharge));
    setServiceCost(String(r.serviceCost));
    setEffectiveDate(r.effectiveDate);
    setSelectedHistoryRate(r);
  };

  const handleSaveOrPropose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changeReason.trim()) {
      onShowToast('error', 'Reason Required', 'Provide an effective change reason.');
      return;
    }
    setSubmitting(true);
    try {
      if (isAdmin) {
        const res = await securityRequest<ServiceRateItem>('/api/service-rates', {
          method: 'POST',
          body: JSON.stringify({
            serviceCode,
            serviceName,
            category,
            customerCharge: chargeNum,
            serviceCost: costNum,
            effectiveDate,
            changeReason,
          }),
        });
        await saveServiceRateToFirestore(res.data);
        const { saveRuntimeSnapshotNow } = await import('../../services/runtimeSync');
        await saveRuntimeSnapshotNow().catch(() => false);
        await onRefresh();
        onShowToast('success', 'Service Rate Saved', `${serviceCode} saved and synced with version snapshot.`);
      } else {
        const current = rates.find((r) => r.serviceCode === serviceCode);
        const res = await securityRequest<SettingsProposalItem>('/api/settings-proposals', {
          method: 'POST',
          body: JSON.stringify({
            settingModule: 'Service Rate Management',
            settingName: `${serviceCode} Charge Revision`,
            oldValue: current ? { customerCharge: current.customerCharge, serviceCost: current.serviceCost } : null,
            proposedValue: {
              serviceCode,
              customerCharge: chargeNum,
              serviceCost: costNum,
              effectiveDate,
            },
            changeReason,
          }),
        });
        await saveSettingsProposalToFirestore(res.data);
        const { saveRuntimeSnapshotNow } = await import('../../services/runtimeSync');
        await saveRuntimeSnapshotNow().catch(() => false);
        await onRefresh();
        onShowToast(
          'info',
          'Rate Proposal Submitted',
          'Proposal synced to cloud; live service rates remain unchanged until Admin approval.'
        );
      }
    } catch (err) {
      console.error('[ServiceRatesPanel] Failed saving rate or proposal:', err);
      onShowToast('error', 'Rate Action Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      <form onSubmit={handleSaveOrPropose} className={cardCls}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-neutral-100 dark:border-neutral-800 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
              {isAdmin ? 'Create / Revise Service Rate' : 'Propose Service Rate Change (Requires Admin Approval)'}
            </h3>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              Formula: <span className="font-mono font-semibold">Profit = Customer Charge − Service Cost</span>. Completed historical transactions retain their locked rate snapshot.
            </p>
          </div>
          <Button type="submit" variant="primary" size="sm" loading={submitting} icon={<Calculator className="h-3.5 w-3.5" />}>
            {isAdmin ? 'Save Versioned Rate' : 'Submit Rate Proposal'}
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className={labelCls}>Service Code *</label>
            <input value={serviceCode} onChange={(e) => setServiceCode(e.target.value.toUpperCase())} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Service Name *</label>
            <input value={serviceName} onChange={(e) => setServiceName(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Category</label>
            <input value={category} onChange={(e) => setCategory(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Effective Date</label>
            <input type="date" value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Customer Charge (INR ₹) *</label>
            <input type="number" min="0" value={customerCharge} onChange={(e) => setCustomerCharge(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Service Cost (INR ₹) *</label>
            <input type="number" min="0" value={serviceCost} onChange={(e) => setServiceCost(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Calculated Profit (INR ₹)</label>
            <div className={`h-9 px-3 flex items-center rounded-md border font-mono text-xs font-bold tabular-nums ${
              computedProfit >= 0
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-400'
                : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900 text-red-700 dark:text-red-400'
            }`}>
              {formatINR(computedProfit)}
            </div>
          </div>
          <div>
            <label className={labelCls}>Change Reason *</label>
            <input value={changeReason} onChange={(e) => setChangeReason(e.target.value)} className={inputCls} />
          </div>
        </div>
      </form>

      {/* Active Rate Catalog Table */}
      <div className={cardCls}>
        <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
          Active Service Rates ({rates.length})
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-neutral-50 dark:bg-neutral-950 border-y border-neutral-200 dark:border-neutral-800">
                <th className="py-2.5 px-3 font-semibold">Code</th>
                <th className="py-2.5 px-3 font-semibold">Service</th>
                <th className="py-2.5 px-3 font-semibold text-right">Charge</th>
                <th className="py-2.5 px-3 font-semibold text-right">Cost</th>
                <th className="py-2.5 px-3 font-semibold text-right">Profit</th>
                <th className="py-2.5 px-3 font-semibold">Version</th>
                <th className="py-2.5 px-3 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {rates.map((r) => (
                <tr key={r.serviceCode} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/40">
                  <td className="py-2.5 px-3 font-mono font-semibold">{r.serviceCode}</td>
                  <td className="py-2.5 px-3">
                    <div className="font-medium text-neutral-950 dark:text-white">{r.serviceName}</div>
                    <div className="text-[11px] text-neutral-500">{r.category}</div>
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.customerCharge)}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.serviceCost)}</td>
                  <td className="py-2.5 px-3 text-right font-mono font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                    {formatINR(r.profitAmount)}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums">v{r.currentVersion}</td>
                  <td className="py-2.5 px-3 text-right">
                    <Button variant="outline" size="sm" onClick={() => handleSelectExisting(r)} icon={<History className="h-3 w-3" />}>
                      Edit / Versions
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Selected Rate Version History */}
      {selectedHistoryRate && (
        <div className={cardCls}>
          <h4 className="text-xs font-semibold text-neutral-950 dark:text-white">
            Version History — {selectedHistoryRate.serviceCode} ({selectedHistoryRate.serviceName})
          </h4>
          <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
            {selectedHistoryRate.versions.map((v) => (
              <div key={v.versionNo} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-semibold">v{v.versionNo}</span> · Charge{' '}
                  <span className="font-mono">{formatINR(v.customerCharge)}</span> − Cost{' '}
                  <span className="font-mono">{formatINR(v.serviceCost)}</span> = Profit{' '}
                  <span className="font-mono font-semibold">{formatINR(v.profitAmount)}</span>
                  <span className="text-neutral-500 ml-2">({v.changeReason})</span>
                </div>
                <div className="flex items-center gap-3 font-mono text-[11px] text-neutral-500">
                  <span>Effective: {formatDateIST(v.effectiveDate)}</span>
                  <StatusText status={v.approvalStatus} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Immutable Completed Historical Rate Snapshots */}
      <div className={cardCls}>
        <h4 className="text-xs font-semibold text-neutral-950 dark:text-white">
          Immutable Completed Transaction Rate Snapshots (Unaffected by New Rate Changes)
        </h4>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-neutral-50 dark:bg-neutral-950 border-y border-neutral-200 dark:border-neutral-800">
                <th className="py-2 px-3 font-semibold">Receipt No</th>
                <th className="py-2 px-3 font-semibold">Service</th>
                <th className="py-2 px-3 font-semibold">Locked Version</th>
                <th className="py-2 px-3 font-semibold text-right">Locked Charge</th>
                <th className="py-2 px-3 font-semibold text-right">Locked Profit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {snapshots.map((s) => (
                <tr key={s.id}>
                  <td className="py-2 px-3 font-mono">{s.receiptNo}</td>
                  <td className="py-2 px-3">{s.serviceName} ({s.serviceCode})</td>
                  <td className="py-2 px-3 font-mono">v{s.appliedVersion}</td>
                  <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(s.customerChargeSnapshot)}</td>
                  <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(s.profitSnapshot)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

/* ---------------- 3. Language & Localization + Global Config Panel ---------------- */
export const GlobalLocalizationPanel: React.FC<{
  mode: 'localization' | 'global';
  globalConfig: GlobalConfiguration;
  userLanguage: LanguageCode;
  documentCounters: DocumentCounterSnapshot[];
  isAdmin: boolean;
  onChangeLanguage: (lang: LanguageCode) => void;
  onSaveGlobal: (cfg: GlobalConfiguration) => void;
  onRefresh: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}> = ({
  mode,
  globalConfig,
  userLanguage,
  documentCounters,
  isAdmin,
  onChangeLanguage,
  onSaveGlobal,
  onRefresh,
  onShowToast,
}) => {
  const [cfg, setCfg] = useState<GlobalConfiguration>(globalConfig);
  const [lastAllocated, setLastAllocated] = useState<string | null>(null);
  const [aptSettings, setAptSettings] = useState<AppointmentSettings | null>(null);
  const [aptLoading, setAptLoading] = useState(false);
  const [aptSaving, setAptSaving] = useState(false);

  useEffect(() => {
    setCfg(globalConfig);
  }, [globalConfig]);

  useEffect(() => {
    if (mode !== 'global') return;
    let active = true;
    setAptLoading(true);
    void appointmentApi
      .getSettings()
      .then((res) => {
        if (active) setAptSettings(res.data.settings);
      })
      .catch(() => {
        // Non-blocking if user lacks view permissions
      })
      .finally(() => {
        if (active) setAptLoading(false);
      });
    return () => {
      active = false;
    };
  }, [mode]);

  const handleSaveAppointmentSettings = async () => {
    if (!aptSettings || !isAdmin) return;
    setAptSaving(true);
    try {
      const res = await appointmentApi.saveSettings({
        publicBookingEnabled: aptSettings.publicBookingEnabled,
        confirmationMode: aptSettings.confirmationMode,
        otpRequired: aptSettings.otpRequired,
        dailyCapacity: aptSettings.dailyCapacity,
        slotDurationMinutes: aptSettings.slotDurationMinutes,
        startTime: aptSettings.startTime,
        endTime: aptSettings.endTime,
        advanceBookingDays: aptSettings.advanceBookingDays,
        workingDays: aptSettings.workingDays,
      });
      setAptSettings(res.data.settings);
      onShowToast(
        'success',
        'Appointment Settings Saved',
        `Capacity ${res.data.settings.dailyCapacity}/day · ${res.data.settings.slotDurationMinutes} min · ${res.data.settings.confirmationMode}`
      );
    } catch (err) {
      onShowToast(
        'error',
        'Failed to Save Appointment Settings',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setAptSaving(false);
    }
  };

  const handleAllocateTest = async (docType: DocumentType) => {
    try {
      const res = await securityRequest<{ generatedNumber: string }>('/api/document-sequences/next', {
        method: 'POST',
        body: JSON.stringify({ docType }),
      });
      setLastAllocated(res.data.generatedNumber);
      onShowToast('success', 'Atomic Serial Allocated', res.data.generatedNumber);
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Allocation Failed', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div className="space-y-5">
      {mode === 'localization' && (
        <div className={cardCls}>
          <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
            Language &amp; Indian Localization
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div>
              <label className={labelCls}>My Active Display Language</label>
              <select
                value={userLanguage}
                onChange={(e) => onChangeLanguage(e.target.value as LanguageCode)}
                className={inputCls}
              >
                <option value="en">English (Default)</option>
                <option value="bn">Bengali (বাংলা)</option>
                <option value="hi">Hindi (हिन्दी)</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Currency Format (Western Digits)</label>
              <div className="h-9 px-3 flex items-center bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md font-mono tabular-nums">
                INR (₹) · {formatINR(100000)}
              </div>
            </div>
            <div>
              <label className={labelCls}>Date &amp; Timezone Standard</label>
              <div className="h-9 px-3 flex items-center bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md font-mono tabular-nums">
                DD/MM/YYYY · {globalConfig.timezone} ({formatDateIST(new Date())})
              </div>
            </div>
          </div>
        </div>
      )}

      <div className={cardCls}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-neutral-100 dark:border-neutral-800 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
              Financial Year &amp; Sequential Document Numbering
            </h3>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              FY {cfg.financialYearLabel} (April 1 – March 31) · Atomic row-locked prefix counters
            </p>
          </div>
          {isAdmin && (
            <Button variant="primary" size="sm" onClick={() => onSaveGlobal(cfg)} icon={<Save className="h-3.5 w-3.5" />}>
              Save Global Config
            </Button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div>
            <label className={labelCls}>Default System Language</label>
            <select
              disabled={!isAdmin}
              value={cfg.defaultLanguage}
              onChange={(e) => setCfg({ ...cfg, defaultLanguage: e.target.value as LanguageCode })}
              className={inputCls}
            >
              <option value="en">English</option>
              <option value="bn">Bengali (বাংলা)</option>
              <option value="hi">Hindi (हिन्दी)</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>Receipt Prefix</label>
            <input
              disabled={!isAdmin}
              value={cfg.prefixes.RECEIPT}
              onChange={(e) => setCfg({ ...cfg, prefixes: { ...cfg.prefixes, RECEIPT: e.target.value.toUpperCase() } })}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className={labelCls}>Invoice Prefix</label>
            <input
              disabled={!isAdmin}
              value={cfg.prefixes.INVOICE}
              onChange={(e) => setCfg({ ...cfg, prefixes: { ...cfg.prefixes, INVOICE: e.target.value.toUpperCase() } })}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className={labelCls}>Application Prefix</label>
            <input
              disabled={!isAdmin}
              value={cfg.prefixes.APPLICATION}
              onChange={(e) => setCfg({ ...cfg, prefixes: { ...cfg.prefixes, APPLICATION: e.target.value.toUpperCase() } })}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className={labelCls}>Appointment Prefix</label>
            <input
              disabled={!isAdmin}
              value={cfg.prefixes.APPOINTMENT ?? 'MAP'}
              onChange={(e) =>
                setCfg({
                  ...cfg,
                  prefixes: { ...cfg.prefixes, APPOINTMENT: e.target.value.toUpperCase() },
                })
              }
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className={labelCls}>Max Discount Cap (%)</label>
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              disabled={!isAdmin}
              value={cfg.maxDiscountPercent ?? 100}
              onChange={(e) => {
                const val = Math.max(0, Math.min(100, Number(e.target.value) || 0));
                setCfg({ ...cfg, maxDiscountPercent: val });
              }}
              className={`${inputCls} font-mono tabular-nums`}
              title="Maximum discount percentage operators may apply on a Final Bill / Invoice"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 pt-2">
          {documentCounters.map((dc) => (
            <div
              key={dc.docType}
              className="p-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-neutral-500">{dc.docType}</div>
                <div className="font-mono text-xs font-bold text-neutral-950 dark:text-white truncate">
                  {dc.nextPreview}
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={() => handleAllocateTest(dc.docType)}>
                Issue Next
              </Button>
            </div>
          ))}
        </div>
        {lastAllocated && (
          <div className="text-xs font-mono text-emerald-700 dark:text-emerald-400">
            Last atomic document number generated: <span className="font-bold">{lastAllocated}</span>
          </div>
        )}
      </div>

      {mode === 'global' && (
        <div className={cardCls}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-neutral-100 dark:border-neutral-800 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
                Appointment Booking Settings
              </h3>
              <p className="text-xs text-neutral-500 dark:text-neutral-400">
                Shared online &amp; counter slot capacity, Fast2SMS OTP policy, and IST schedule ({aptSettings?.timezone || 'Asia/Kolkata'}).
              </p>
            </div>
            {isAdmin && aptSettings && (
              <Button
                variant="primary"
                size="sm"
                loading={aptSaving}
                onClick={handleSaveAppointmentSettings}
                icon={<Save className="h-3.5 w-3.5" />}
              >
                Save Appointment Settings
              </Button>
            )}
          </div>

          {aptLoading || !aptSettings ? (
            <div className="text-xs text-neutral-500 py-3">
              {aptLoading ? 'Loading appointment configuration...' : 'Appointment settings unavailable.'}
            </div>
          ) : (
            <div className="space-y-4">
              {!isAdmin && (
                <div className="text-xs px-3 py-2 rounded-md bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 text-neutral-600 dark:text-neutral-300">
                  Read-only view — only Admin accounts can modify Appointment Booking Settings.
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <label className="flex items-center justify-between p-3 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 cursor-pointer">
                  <div>
                    <div className="font-semibold text-neutral-900 dark:text-white">Public Online Booking</div>
                    <div className="text-[11px] text-neutral-500">Allow self-service QR/link access</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={aptSettings.publicBookingEnabled}
                    onChange={(e) =>
                      setAptSettings({ ...aptSettings, publicBookingEnabled: e.target.checked })
                    }
                    className="h-4 w-4 accent-blue-700"
                  />
                </label>

                <label className="flex items-center justify-between p-3 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 cursor-pointer">
                  <div>
                    <div className="font-semibold text-neutral-900 dark:text-white">Public Mobile OTP</div>
                    <div className="text-[11px] text-neutral-500">Mandatory Fast2SMS verification</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={aptSettings.otpRequired}
                    onChange={(e) =>
                      setAptSettings({ ...aptSettings, otpRequired: e.target.checked })
                    }
                    className="h-4 w-4 accent-blue-700"
                  />
                </label>

                <div>
                  <label className={labelCls}>Confirmation Mode</label>
                  <select
                    disabled={!isAdmin}
                    value={aptSettings.confirmationMode}
                    onChange={(e) =>
                      setAptSettings({
                        ...aptSettings,
                        confirmationMode: e.target.value as AppointmentConfirmationMode,
                      })
                    }
                    className={inputCls}
                  >
                    <option value="AUTOMATIC">AUTOMATIC (Instant Confirmed + Token)</option>
                    <option value="MANUAL">MANUAL</option>
                  </select>
                </div>

                <div>
                  <label className={labelCls}>Daily Capacity (Shared)</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    disabled={!isAdmin}
                    value={aptSettings.dailyCapacity}
                    onChange={(e) =>
                      setAptSettings({
                        ...aptSettings,
                        dailyCapacity: Math.max(1, Math.min(500, Number(e.target.value) || 30)),
                      })
                    }
                    className={`${inputCls} font-mono tabular-nums`}
                  />
                </div>

                <div>
                  <label className={labelCls}>Slot Duration (Minutes)</label>
                  <select
                    disabled={!isAdmin}
                    value={aptSettings.slotDurationMinutes}
                    onChange={(e) =>
                      setAptSettings({
                        ...aptSettings,
                        slotDurationMinutes: Number(e.target.value) || 15,
                      })
                    }
                    className={inputCls}
                  >
                    <option value={10}>10 Minutes</option>
                    <option value={15}>15 Minutes (Default)</option>
                    <option value={20}>20 Minutes</option>
                    <option value={30}>30 Minutes</option>
                    <option value={45}>45 Minutes</option>
                    <option value={60}>60 Minutes</option>
                  </select>
                </div>

                <div>
                  <label className={labelCls}>Desk Start Time (IST)</label>
                  <input
                    type="time"
                    disabled={!isAdmin}
                    value={aptSettings.startTime}
                    onChange={(e) => setAptSettings({ ...aptSettings, startTime: e.target.value })}
                    className={`${inputCls} font-mono`}
                  />
                </div>

                <div>
                  <label className={labelCls}>Desk End Time (IST)</label>
                  <input
                    type="time"
                    disabled={!isAdmin}
                    value={aptSettings.endTime}
                    onChange={(e) => setAptSettings({ ...aptSettings, endTime: e.target.value })}
                    className={`${inputCls} font-mono`}
                  />
                </div>

                <div>
                  <label className={labelCls}>Advance Booking Days</label>
                  <input
                    type="number"
                    min={0}
                    max={90}
                    disabled={!isAdmin}
                    value={aptSettings.advanceBookingDays}
                    onChange={(e) =>
                      setAptSettings({
                        ...aptSettings,
                        advanceBookingDays: Math.max(0, Math.min(90, Number(e.target.value) || 14)),
                      })
                    }
                    className={`${inputCls} font-mono tabular-nums`}
                  />
                </div>
              </div>

              <div>
                <label className={labelCls}>Working Days (IST)</label>
                <div className="flex flex-wrap gap-2">
                  {[
                    { day: 1, label: 'Mon' },
                    { day: 2, label: 'Tue' },
                    { day: 3, label: 'Wed' },
                    { day: 4, label: 'Thu' },
                    { day: 5, label: 'Fri' },
                    { day: 6, label: 'Sat' },
                    { day: 0, label: 'Sun' },
                  ].map((item) => {
                    const active = aptSettings.workingDays.includes(item.day);
                    return (
                      <button
                        key={item.day}
                        type="button"
                        disabled={!isAdmin}
                        onClick={() => {
                          const next = active
                            ? aptSettings.workingDays.filter((d) => d !== item.day)
                            : [...aptSettings.workingDays, item.day];
                          if (next.length > 0) {
                            setAptSettings({ ...aptSettings, workingDays: next });
                          }
                        }}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold border transition-colors ${
                          active
                            ? 'bg-blue-700 text-white border-blue-700'
                            : 'bg-white dark:bg-neutral-950 text-neutral-700 dark:text-neutral-300 border-neutral-200 dark:border-neutral-800'
                        } ${!isAdmin ? 'opacity-65 cursor-not-allowed' : ''}`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/* ---------------- 4. Branch & Counter Settings Panel ---------------- */
export const BranchCountersPanel: React.FC<{
  branches: BranchItem[];
  counters: CounterItem[];
  isAdmin: boolean;
  onRefresh: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}> = ({ branches, counters, isAdmin, onRefresh, onShowToast }) => {
  const [branchCode, setBranchCode] = useState('');
  const [branchName, setBranchName] = useState('');
  const [branchAddress, setBranchAddress] = useState('');
  const [branchPinCode, setBranchPinCode] = useState('');
  const [savingBranch, setSavingBranch] = useState(false);

  const [editingBranchCode, setEditingBranchCode] = useState<string | null>(null);
  const [editBranchName, setEditBranchName] = useState('');
  const [editBranchAddress, setEditBranchAddress] = useState('');
  const [editBranchPinCode, setEditBranchPinCode] = useState('');
  const [updatingBranchCode, setUpdatingBranchCode] = useState<string | null>(null);

  const [counterCode, setCounterCode] = useState('CTR-03');
  const [name, setName] = useState('CSC & Banking Desk');
  const [assignedUserId, setAssignedUserId] = useState('MC2627110002');

  const handleAddBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = branchCode.trim().toUpperCase();
    const cleanName = branchName.trim();
    if (!cleanCode || !cleanName) {
      onShowToast('error', 'Validation Error', 'Branch code and branch name are required.');
      return;
    }
    setSavingBranch(true);
    try {
      const res = await securityRequest<BranchItem>('/api/branches', {
        method: 'POST',
        body: JSON.stringify({
          branchCode: cleanCode,
          name: cleanName,
          address: branchAddress.trim(),
          pinCode: branchPinCode.trim(),
          status: 'active',
        }),
      });
      await saveBranchToFirestore(res.data);
      onShowToast('success', 'Branch Created & Synced', `${res.data.branchCode} (${res.data.name}) saved.`);
      setBranchCode('');
      setBranchName('');
      setBranchAddress('');
      setBranchPinCode('');
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Branch Create Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingBranch(false);
    }
  };

  const handleSaveBranchEdit = async (e: React.FormEvent, targetCode: string) => {
    e.preventDefault();
    if (!editBranchName.trim()) {
      onShowToast('error', 'Validation Error', 'Branch name cannot be empty.');
      return;
    }
    setUpdatingBranchCode(targetCode);
    try {
      const res = await securityRequest<BranchItem>(`/api/branches/${encodeURIComponent(targetCode)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: editBranchName.trim(),
          address: editBranchAddress.trim(),
          pinCode: editBranchPinCode.trim(),
        }),
      });
      await saveBranchToFirestore(res.data);
      onShowToast('success', 'Branch Updated', `${res.data.branchCode} updated and synced.`);
      setEditingBranchCode(null);
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Branch Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setUpdatingBranchCode(null);
    }
  };

  const handleToggleBranchStatus = async (branch: BranchItem) => {
    const nextStatus = branch.status === 'active' ? 'inactive' : 'active';
    setUpdatingBranchCode(branch.branchCode);
    try {
      const res = await securityRequest<BranchItem>(`/api/branches/${encodeURIComponent(branch.branchCode)}`, {
        method: 'PUT',
        body: JSON.stringify({ status: nextStatus }),
      });
      await saveBranchToFirestore(res.data);
      onShowToast(
        'success',
        'Branch Status Updated',
        `${branch.branchCode} is now ${nextStatus.toUpperCase()}.`
      );
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Status Update Failed', extractFriendlyErrorMessage(err));
    } finally {
      setUpdatingBranchCode(null);
    }
  };

  const handleAddCounter = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await securityRequest<CounterItem>('/api/counters', {
        method: 'POST',
        body: JSON.stringify({ counterCode, name, assignedUserId }),
      });
      await saveCounterToFirestore(res.data);
      onShowToast('success', 'Counter Added & Synced', `${counterCode} created.`);
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Failed', extractFriendlyErrorMessage(err));
    }
  };

  return (
    <div className="space-y-5">
      <div className={cardCls}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
              Branch Management ({branches.length})
            </h3>
            <p className="text-[11px] text-neutral-500 mt-0.5">
              Configure operational branches synced directly to Cloud Firestore.
            </p>
          </div>
          {!isAdmin && (
            <span className="text-[11px] text-amber-700 dark:text-amber-400 font-medium">
              Admin Only (Read-Only View)
            </span>
          )}
        </div>

        <div className="space-y-2.5">
          {branches.map((b) => {
            const isEditing = editingBranchCode === b.branchCode;
            const isBusy = updatingBranchCode === b.branchCode;
            return (
              <div
                key={b.branchCode}
                className="p-3 bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-neutral-950 dark:text-white flex items-center gap-2">
                      <span>{b.name}</span>
                      <span className="font-mono text-[11px] text-neutral-500">({b.branchCode})</span>
                      {b.isDefault && (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-400">
                          Default
                        </span>
                      )}
                    </div>
                    <div className="text-neutral-500 mt-0.5">
                      {b.address || 'Address not set'} {b.pinCode ? `· PIN ${b.pinCode}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusText status={b.status === 'active' ? 'ACTIVE' : 'INACTIVE'} />
                    {isAdmin && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => {
                            if (isEditing) {
                              setEditingBranchCode(null);
                            } else {
                              setEditingBranchCode(b.branchCode);
                              setEditBranchName(b.name);
                              setEditBranchAddress(b.address || '');
                              setEditBranchPinCode(b.pinCode || '');
                            }
                          }}
                        >
                          {isEditing ? 'Cancel' : 'Edit'}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          loading={isBusy}
                          onClick={() => handleToggleBranchStatus(b)}
                        >
                          {b.status === 'active' ? 'Deactivate' : 'Activate'}
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {isAdmin && isEditing && (
                  <form
                    onSubmit={(e) => handleSaveBranchEdit(e, b.branchCode)}
                    className="pt-2.5 border-t border-neutral-200 dark:border-neutral-800 grid grid-cols-1 sm:grid-cols-4 gap-2 items-end"
                  >
                    <div>
                      <label className={labelCls}>Branch Name</label>
                      <input
                        value={editBranchName}
                        onChange={(e) => setEditBranchName(e.target.value)}
                        required
                        className={inputCls}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className={labelCls}>Address</label>
                      <input
                        value={editBranchAddress}
                        onChange={(e) => setEditBranchAddress(e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div className="flex items-end gap-2">
                      <div className="flex-1">
                        <label className={labelCls}>PIN Code</label>
                        <input
                          value={editBranchPinCode}
                          onChange={(e) => setEditBranchPinCode(e.target.value)}
                          className={`${inputCls} font-mono`}
                        />
                      </div>
                      <Button type="submit" variant="primary" size="sm" loading={isBusy} icon={<Save className="h-3.5 w-3.5" />}>
                        Save
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>

        {isAdmin && (
          <form onSubmit={handleAddBranch} className="pt-3 border-t border-neutral-100 dark:border-neutral-800 grid grid-cols-1 sm:grid-cols-5 gap-2 items-end">
            <div>
              <label className={labelCls}>Branch Code</label>
              <input
                value={branchCode}
                onChange={(e) => setBranchCode(e.target.value.toUpperCase())}
                placeholder="BR-02"
                required
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label className={labelCls}>Branch Name</label>
              <input
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="Branch display name"
                required
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>Address</label>
              <input
                value={branchAddress}
                onChange={(e) => setBranchAddress(e.target.value)}
                placeholder="Full branch address"
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>PIN Code</label>
              <input
                value={branchPinCode}
                onChange={(e) => setBranchPinCode(e.target.value)}
                placeholder="742101"
                className={`${inputCls} font-mono`}
              />
            </div>
            <Button type="submit" variant="primary" size="sm" loading={savingBranch} icon={<Plus className="h-3.5 w-3.5" />}>
              Add Branch
            </Button>
          </form>
        )}
      </div>

      <div className={cardCls}>
        <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
          Service Counters &amp; User Separation ({counters.length})
        </h3>
        <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
          {counters.map((c) => (
            <div key={c.counterCode} className="py-2.5 flex items-center justify-between gap-3">
              <div>
                <span className="font-mono font-semibold text-neutral-950 dark:text-white">{c.counterCode}</span> —{' '}
                <span>{c.name}</span>
              </div>
              <span className="font-mono text-neutral-500">Assigned: {c.assignedUserId}</span>
            </div>
          ))}
        </div>

        {isAdmin && (
          <form onSubmit={handleAddCounter} className="pt-3 border-t border-neutral-100 dark:border-neutral-800 grid grid-cols-1 sm:grid-cols-4 gap-2 items-end">
            <div>
              <label className={labelCls}>Counter Code</label>
              <input value={counterCode} onChange={(e) => setCounterCode(e.target.value.toUpperCase())} className={`${inputCls} font-mono`} />
            </div>
            <div>
              <label className={labelCls}>Counter Name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>Assigned User ID</label>
              <input value={assignedUserId} onChange={(e) => setAssignedUserId(e.target.value)} className={`${inputCls} font-mono`} />
            </div>
            <Button type="submit" variant="primary" size="sm" icon={<Plus className="h-3.5 w-3.5" />}>
              Add Counter
            </Button>
          </form>
        )}
      </div>
    </div>
  );
};

/* ---------------- 5. Daily Cash Management Panel ---------------- */
export const DailyCashPanel: React.FC<{
  closings: DailyCashClosingRecord[];
  counters: CounterItem[];
  currentUser: UserProfile;
  onRefresh: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}> = ({ closings, counters, currentUser, onRefresh, onShowToast }) => {
  const [counterCode, setCounterCode] = useState(counters[0]?.counterCode ?? 'CTR-01');
  const [closingDate, setClosingDate] = useState(() => formatDateIST(new Date()));
  const [openingCash, setOpeningCash] = useState('2000');
  const [cashReceived, setCashReceived] = useState('3500');
  const [cashExpenses, setCashExpenses] = useState('300');
  const [actualCashCount, setActualCashCount] = useState('5200');
  const [differenceReason, setDifferenceReason] = useState('');

  const expectedCash = (Number(openingCash) || 0) + (Number(cashReceived) || 0) - (Number(cashExpenses) || 0);
  const variance = (Number(actualCashCount) || 0) - expectedCash;

  const handleSubmitClosing = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await securityRequest<DailyCashClosingRecord>('/api/daily-cash', {
        method: 'POST',
        body: JSON.stringify({
          counterCode,
          closingDate,
          openingCash: Number(openingCash),
          cashReceived: Number(cashReceived),
          cashExpenses: Number(cashExpenses),
          actualCashCount: Number(actualCashCount),
          differenceReason,
        }),
      });
      const saved = await saveDailyCashToFirestore(res.data);
      onShowToast('success', 'Daily Cash Submitted & Synced', `${saved.closingCode} · ${saved.approvalStatus}`);
      setDifferenceReason('');
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Closing Validation Error', extractFriendlyErrorMessage(err));
    }
  };

  const handleApproveVariance = async (code: string) => {
    try {
      const target = closings.find((c) => c.closingCode === code);
      let updated: DailyCashClosingRecord | null = null;
      try {
        const res = await securityRequest<DailyCashClosingRecord>(`/api/daily-cash/${code}/approve`, {
          method: 'POST',
          body: JSON.stringify({ note: 'Verified physical register count by Admin' }),
        });
        updated = res.data;
      } catch (apiErr) {
        const apiMsg = apiErr instanceof Error ? apiErr.message.toLowerCase() : '';
        if (!target || (!apiMsg.includes('not found') && !apiMsg.includes('404'))) {
          throw apiErr;
        }
        updated = {
          ...target,
          approvalStatus: 'Approved',
          approvedBy: currentUser.userId,
          correctionAudit: [
            ...(target.correctionAudit || []),
            {
              action: 'Approved',
              actor: currentUser.userId,
              at: new Date().toISOString(),
              note: 'Verified physical register count by Admin',
            },
          ],
        };
      }
      if (updated) {
        await saveDailyCashToFirestore(updated);
      }
      onShowToast('success', 'Variance Approved & Synced', `${code} marked Approved in cloud & audit trail.`);
      onRefresh();
    } catch (err) {
      onShowToast('error', 'Approval Failed', extractFriendlyErrorMessage(err));
    }
  };

  return (
    <div className="space-y-5">
      <form onSubmit={handleSubmitClosing} className={cardCls}>
        <div className="border-b border-neutral-100 dark:border-neutral-800 pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
              Daily Cash Register &amp; Closing Verification
            </h3>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              Formula: <span className="font-mono font-semibold">Expected = Opening + Cash Received − Cash Expenses</span>. Variance requires mandatory reason and Admin approval.
            </p>
          </div>
          <Button type="submit" variant="primary" size="sm">
            Record Closing
          </Button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label className={labelCls}>Counter</label>
            <select value={counterCode} onChange={(e) => setCounterCode(e.target.value)} className={inputCls}>
              {(counters.length ? counters : [{ counterCode: 'CTR-01', name: 'Counter 1' }]).map((c) => (
                <option key={c.counterCode} value={c.counterCode}>
                  {c.counterCode}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Date (DD/MM/YYYY)</label>
            <input value={closingDate} onChange={(e) => setClosingDate(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Opening Cash (₹)</label>
            <input type="number" min="0" value={openingCash} onChange={(e) => setOpeningCash(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Cash Received (₹)</label>
            <input type="number" min="0" value={cashReceived} onChange={(e) => setCashReceived(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Cash Expenses (₹)</label>
            <input type="number" min="0" value={cashExpenses} onChange={(e) => setCashExpenses(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Expected Cash (Auto)</label>
            <div className="h-9 px-3 flex items-center bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md font-mono text-xs font-bold tabular-nums">
              {formatINR(expectedCash)}
            </div>
          </div>
          <div>
            <label className={labelCls}>Actual Cash Count (₹)</label>
            <input type="number" min="0" value={actualCashCount} onChange={(e) => setActualCashCount(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className={labelCls}>Difference</label>
            <div className={`h-9 px-3 flex items-center rounded-md border font-mono text-xs font-bold tabular-nums ${
              variance === 0
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-400'
                : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900 text-amber-700 dark:text-amber-400'
            }`}>
              {formatINR(variance)}
            </div>
          </div>
        </div>

        {variance !== 0 && (
          <div>
            <label className={labelCls}>Mandatory Difference Reason *</label>
            <input
              value={differenceReason}
              onChange={(e) => setDifferenceReason(e.target.value)}
              placeholder="Explain shortage or excess cash..."
              className={inputCls}
            />
          </div>
        )}
      </form>

      <div className={cardCls}>
        <h4 className="text-xs font-semibold text-neutral-950 dark:text-white">
          Cash Closing Ledger &amp; Correction Audit History ({closings.length})
        </h4>
        <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
          {closings.map((c) => (
            <div key={c.closingCode} className="py-3 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-bold text-neutral-950 dark:text-white">{c.closingCode}</span> ·{' '}
                  <span className="font-mono">{c.counterCode}</span> · {c.closingDate} · Submitted by{' '}
                  <span className="font-mono">{c.submittedBy}</span>
                </div>
                <div className="flex items-center gap-2">
                  <StatusText status={c.approvalStatus} />
                  {currentUser.role === 'ADMIN' && c.approvalStatus === 'Pending Admin Approval' && (
                    <Button variant="secondary" size="sm" onClick={() => handleApproveVariance(c.closingCode)}>
                      Approve Variance
                    </Button>
                  )}
                </div>
              </div>
              <div className="font-mono text-[11px] text-neutral-600 dark:text-neutral-300 tabular-nums">
                Expected: {formatINR(c.expectedCash)} | Counted: {formatINR(c.actualCashCount)} | Diff: {formatINR(c.cashDifference)} ({c.differenceReason})
              </div>
              <div className="text-[11px] text-neutral-500">
                Audit trail: {c.correctionAudit.map((a) => `${a.action} (${a.actor})`).join(' -> ')}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
