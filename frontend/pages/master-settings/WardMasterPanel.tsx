import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  History,
  MapPin,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
} from 'lucide-react';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import {
  BlockMunicipalityAuditEntry,
  BlockMunicipalityWithUsage,
  WardRecord,
  WardStatus,
  blockMunicipalityApi,
  extractBlockMasterApiError,
  parseWardNumberValue,
  wardMasterApi,
} from '../../services/blockMunicipalityApi';

interface WardMasterPanelProps {
  isAdmin: boolean;
  initialMunicipalityId?: string;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

interface WardFormModalState {
  mode: 'add' | 'edit';
  editingWard: WardRecord | null;
  municipalityId: string;
  wardNo: string;
  wardName: string;
  status: WardStatus;
  fieldErrors: {
    municipalityId?: string;
    wardNo?: string;
    wardName?: string;
    status?: string;
  };
  submitError: string | null;
}

export const WardMasterPanel: React.FC<WardMasterPanelProps> = ({
  isAdmin,
  initialMunicipalityId = '',
  onShowToast,
}) => {
  const [wards, setWards] = useState<WardRecord[]>([]);
  const [municipalities, setMunicipalities] = useState<BlockMunicipalityWithUsage[]>([]);
  const [auditLogs, setAuditLogs] = useState<BlockMunicipalityAuditEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [municipalityFilter, setMunicipalityFilter] = useState<string>(initialMunicipalityId);
  const [statusFilter, setStatusFilter] = useState<'All' | WardStatus>('All');

  const [formModal, setFormModal] = useState<WardFormModalState | null>(null);
  const [savingForm, setSavingForm] = useState<boolean>(false);
  const [togglingWardId, setTogglingWardId] = useState<string | null>(null);
  const [actionBannerError, setActionBannerError] = useState<string | null>(null);

  useEffect(() => {
    if (initialMunicipalityId) {
      setMunicipalityFilter(initialMunicipalityId);
    }
  }, [initialMunicipalityId]);

  const loadData = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setLoadError(null);
    setAuditError(null);
    try {
      const [wardRes, munRes, auditRes] = await Promise.allSettled([
        wardMasterApi.list(),
        blockMunicipalityApi.list(),
        wardMasterApi.getAuditLogs(),
      ]);
      if (wardRes.status === 'fulfilled') {
        setWards(wardRes.value);
      } else {
        setLoadError(
          extractBlockMasterApiError(wardRes.reason, 'Failed to load Ward Master records.').message
        );
      }
      if (munRes.status === 'fulfilled') {
        setMunicipalities(munRes.value.items);
      }
      if (auditRes.status === 'fulfilled') {
        setAuditLogs(Array.isArray(auditRes.value.data) ? auditRes.value.data : []);
      } else {
        setAuditError(
          extractBlockMasterApiError(auditRes.reason, 'Unable to load ward audit history.').message
        );
      }
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const municipalityMap = useMemo(() => {
    const map = new Map<string, BlockMunicipalityWithUsage>();
    for (const m of municipalities) {
      map.set(m.id, m);
    }
    return map;
  }, [municipalities]);

  const urbanMunicipalities = useMemo(
    () => municipalities.filter((m) => m.areaType === 'Urban'),
    [municipalities]
  );
  const ruralBlocks = useMemo(
    () => municipalities.filter((m) => m.areaType !== 'Urban'),
    [municipalities]
  );

  const filteredWards = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return wards.filter((w) => {
      if (municipalityFilter && w.municipalityId !== municipalityFilter) return false;
      if (statusFilter !== 'All' && w.status !== statusFilter) return false;
      if (q) {
        const mName = municipalityMap.get(w.municipalityId)?.name ?? '';
        const haystack = [
          w.wardId,
          String(w.wardNo),
          `ward ${w.wardNo}`,
          w.wardName,
          w.municipalityId,
          mName,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [wards, municipalityFilter, statusFilter, searchQuery, municipalityMap]);

  const counts = useMemo(() => {
    let active = 0;
    let inactive = 0;
    const coveredMunicipalities = new Set<string>();
    for (const w of wards) {
      if (w.status === 'Active') active++;
      else inactive++;
      coveredMunicipalities.add(w.municipalityId);
    }
    return {
      total: wards.length,
      active,
      inactive,
      municipalitiesCount: coveredMunicipalities.size,
    };
  }, [wards]);

  if (!isAdmin) {
    return (
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-6 text-xs">
        <h2 className="text-base font-semibold text-neutral-950 dark:text-white">
          Admin Access Required
        </h2>
        <p className="mt-1.5 text-neutral-600 dark:text-neutral-300">
          Only Admin users can view or modify Ward Master records.
        </p>
      </div>
    );
  }

  const validateModalDraft = (draft: WardFormModalState) => {
    const fieldErrors: WardFormModalState['fieldErrors'] = {};
    const cleanMId = draft.municipalityId.trim();
    if (!cleanMId) {
      fieldErrors.municipalityId = 'Municipality selection is required.';
    }
    const parsedNum = parseWardNumberValue(draft.wardNo);
    if (!parsedNum || parsedNum <= 0) {
      fieldErrors.wardNo = 'Enter a valid positive ward number (e.g. 1, 2, 15).';
    } else if (cleanMId) {
      const dup = wards.find(
        (w) =>
          w.wardId !== draft.editingWard?.wardId &&
          w.municipalityId === cleanMId &&
          parseWardNumberValue(w.wardNo) === parsedNum
      );
      if (dup) {
        fieldErrors.wardNo = `Ward ${parsedNum} already exists in ${
          municipalityMap.get(cleanMId)?.name ?? cleanMId
        }.`;
      }
    }
    if (!draft.wardName.trim()) {
      fieldErrors.wardName = 'Ward name is required.';
    } else if (draft.wardName.trim().length > 80) {
      fieldErrors.wardName = 'Ward name must be 80 characters or fewer.';
    }
    if (draft.status !== 'Active' && draft.status !== 'Inactive') {
      fieldErrors.status = 'Status must be Active or Inactive.';
    }
    return { fieldErrors, parsedNum };
  };

  const openAddModal = () => {
    setActionBannerError(null);
    const defaultMId =
      municipalityFilter ||
      urbanMunicipalities[0]?.id ||
      municipalities[0]?.id ||
      '';
    setFormModal({
      mode: 'add',
      editingWard: null,
      municipalityId: defaultMId,
      wardNo: '',
      wardName: '',
      status: 'Active',
      fieldErrors: {},
      submitError: null,
    });
  };

  const openEditModal = (ward: WardRecord) => {
    setActionBannerError(null);
    setFormModal({
      mode: 'edit',
      editingWard: ward,
      municipalityId: ward.municipalityId,
      wardNo: String(parseWardNumberValue(ward.wardNo) ?? ward.wardNo),
      wardName: ward.wardName,
      status: ward.status,
      fieldErrors: {},
      submitError: null,
    });
  };

  const handleFieldChange = (patch: Partial<WardFormModalState>) => {
    setFormModal((prev) => {
      if (!prev) return prev;
      const updated = { ...prev, ...patch, submitError: null };
      const { fieldErrors } = validateModalDraft(updated);
      return { ...updated, fieldErrors };
    });
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formModal) return;
    const { fieldErrors, parsedNum } = validateModalDraft(formModal);
    if (Object.keys(fieldErrors).length > 0 || !parsedNum) {
      setFormModal((prev) => (prev ? { ...prev, fieldErrors } : prev));
      return;
    }

    setSavingForm(true);
    setFormModal((prev) => (prev ? { ...prev, submitError: null } : prev));
    try {
      const payload = {
        municipalityId: formModal.municipalityId.trim(),
        wardNo: parsedNum,
        wardName: formModal.wardName.trim(),
        status: formModal.status,
      };
      if (formModal.mode === 'add') {
        await wardMasterApi.create(payload);
        onShowToast(
          'success',
          'Ward Added',
          `Ward ${parsedNum} (${payload.wardName}) added to ${
            municipalityMap.get(payload.municipalityId)?.name ?? payload.municipalityId
          }.`
        );
      } else if (formModal.editingWard) {
        await wardMasterApi.update(formModal.editingWard.wardId, payload);
        onShowToast(
          'success',
          'Ward Updated',
          `Ward ${parsedNum} (${payload.wardName}) updated successfully.`
        );
      }
      setFormModal(null);
      await loadData();
    } catch (err) {
      const parsed = extractBlockMasterApiError(err, 'Failed to save Ward.');
      setFormModal((prev) =>
        prev
          ? {
              ...prev,
              submitError: parsed.message,
              fieldErrors: {
                ...prev.fieldErrors,
                ...(parsed.fieldErrors?.municipalityId?.[0]
                  ? { municipalityId: parsed.fieldErrors.municipalityId[0] }
                  : {}),
                ...(parsed.fieldErrors?.wardNo?.[0]
                  ? { wardNo: parsed.fieldErrors.wardNo[0] }
                  : {}),
                ...(parsed.fieldErrors?.wardName?.[0]
                  ? { wardName: parsed.fieldErrors.wardName[0] }
                  : {}),
                ...(parsed.fieldErrors?.status?.[0]
                  ? { status: parsed.fieldErrors.status[0] }
                  : {}),
              },
            }
          : prev
      );
    } finally {
      setSavingForm(false);
    }
  };

  const handleToggleStatus = async (ward: WardRecord) => {
    const nextStatus: WardStatus = ward.status === 'Active' ? 'Inactive' : 'Active';
    setTogglingWardId(ward.wardId);
    setActionBannerError(null);
    try {
      await wardMasterApi.toggleStatus(ward.wardId, nextStatus);
      onShowToast(
        'success',
        `Ward ${nextStatus}`,
        `Ward ${ward.wardNo} (${ward.wardName}) is now ${nextStatus}.`
      );
      await loadData();
    } catch (err) {
      const parsed = extractBlockMasterApiError(err, 'Unable to change Ward status.');
      setActionBannerError(parsed.message);
      onShowToast('error', 'Status Update Failed', parsed.message);
    } finally {
      setTogglingWardId(null);
    }
  };

  const renderMunicipalityOptions = () => (
    <>
      {urbanMunicipalities.length > 0 && (
        <optgroup label="Urban Municipalities">
          {urbanMunicipalities.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name} ({m.id}){m.status === 'Inactive' ? ' [Inactive]' : ''}
            </option>
          ))}
        </optgroup>
      )}
      {ruralBlocks.length > 0 && (
        <optgroup label="Rural Blocks">
          {ruralBlocks.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name} ({m.id}){m.status === 'Inactive' ? ' [Inactive]' : ''}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );

  return (
    <div className="space-y-4 text-xs">
      {/* Main Card */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-neutral-950 dark:text-white flex items-center gap-2">
              <MapPin className="h-4 w-4 text-blue-700 dark:text-blue-400" aria-hidden="true" />
              Ward Master
            </h2>
            <p className="mt-1 text-neutral-500 dark:text-neutral-400">
              Manage municipal wards per municipality. Admin enters ward numbers, names, and
              activation status — active wards populate the Customer Registration &amp; Edit Ward
              dropdown filtered by municipality.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void loadData()}
              disabled={loading}
              icon={<RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />}
            >
              Refresh
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={openAddModal}
              icon={<Plus className="h-3.5 w-3.5" />}
            >
              Add Ward
            </Button>
          </div>
        </div>

        {/* Summary KPI Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="px-3 py-2.5 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-950">
            <div className="text-[11px] text-neutral-500">Total Wards</div>
            <div className="text-base font-semibold font-mono tabular-nums text-neutral-950 dark:text-white">
              {counts.total}
            </div>
          </div>
          <div className="px-3 py-2.5 rounded-md border border-emerald-200/80 dark:border-emerald-900 bg-emerald-50/50 dark:bg-emerald-950/20">
            <div className="text-[11px] text-emerald-700 dark:text-emerald-400">Active Wards</div>
            <div className="text-base font-semibold font-mono tabular-nums text-emerald-800 dark:text-emerald-300">
              {counts.active}
            </div>
          </div>
          <div className="px-3 py-2.5 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-950">
            <div className="text-[11px] text-neutral-500">Inactive Wards</div>
            <div className="text-base font-semibold font-mono tabular-nums text-neutral-800 dark:text-neutral-200">
              {counts.inactive}
            </div>
          </div>
          <div className="px-3 py-2.5 rounded-md border border-blue-200/80 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/20">
            <div className="text-[11px] text-blue-700 dark:text-blue-400">Municipalities</div>
            <div className="text-base font-semibold font-mono tabular-nums text-blue-800 dark:text-blue-300">
              {counts.municipalitiesCount}
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by ward no, ward name, municipality, or ID..."
              aria-label="Search Ward Master"
              className="w-full h-9 pl-8 pr-3 rounded-md bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 focus:outline-none focus:border-blue-800"
            />
          </div>
          <select
            aria-label="Filter by Municipality"
            value={municipalityFilter}
            onChange={(e) => setMunicipalityFilter(e.target.value)}
            className="h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 focus:outline-none focus:border-blue-800 min-w-[200px]"
          >
            <option value="">All Municipalities / Blocks</option>
            {renderMunicipalityOptions()}
          </select>
          <select
            aria-label="Filter by Status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'All' | WardStatus)}
            className="h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 focus:outline-none focus:border-blue-800"
          >
            <option value="All">All Statuses</option>
            <option value="Active">Active</option>
            <option value="Inactive">Inactive</option>
          </select>
        </div>

        {actionBannerError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300"
          >
            {actionBannerError}
          </div>
        )}

        {loadError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300"
          >
            {loadError}
          </div>
        )}

        {/* Table */}
        <div className="overflow-x-auto border border-neutral-200 dark:border-neutral-800 rounded-md">
          <table className="w-full text-left border-collapse">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-[11px] font-semibold text-neutral-500">
              <tr>
                <th className="py-2.5 px-3">Ward ID</th>
                <th className="py-2.5 px-3">Ward No</th>
                <th className="py-2.5 px-3">Ward Name</th>
                <th className="py-2.5 px-3">Municipality</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3">Updated</th>
                <th className="py-2.5 px-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-neutral-500">
                    Loading Ward Master records...
                  </td>
                </tr>
              ) : filteredWards.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-neutral-500">
                    No wards match the selected filters. Click &ldquo;Add Ward&rdquo; to enter a new ward for a municipality.
                  </td>
                </tr>
              ) : (
                filteredWards.map((ward) => {
                  const mRecord = municipalityMap.get(ward.municipalityId);
                  const isBusy = togglingWardId === ward.wardId;
                  return (
                    <tr
                      key={ward.wardId}
                      className="hover:bg-neutral-50/70 dark:hover:bg-neutral-800/30"
                    >
                      <td className="py-2.5 px-3 font-mono text-[11px] text-neutral-600 dark:text-neutral-300 whitespace-nowrap">
                        {ward.wardId}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-neutral-950 dark:text-white whitespace-nowrap">
                        Ward {ward.wardNo}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-neutral-900 dark:text-neutral-100">
                        {ward.wardName}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-neutral-900 dark:text-neutral-100">
                          {mRecord?.name ?? ward.municipalityId}
                        </div>
                        <div className="text-[11px] text-neutral-500 font-mono">
                          {ward.municipalityId}
                          {mRecord ? ` · ${mRecord.areaType}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium ${
                            ward.status === 'Active'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900'
                              : 'bg-neutral-100 text-neutral-600 border border-neutral-200 dark:bg-neutral-800 dark:text-neutral-400 dark:border-neutral-700'
                          }`}
                        >
                          {ward.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap text-[11px] text-neutral-500">
                        <div>{ward.updatedBy || 'SYSTEM'}</div>
                        <div className="font-mono">{ward.updatedAt?.slice(0, 10)}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => openEditModal(ward)}
                            disabled={isBusy}
                            icon={<Pencil className="h-3 w-3" />}
                          >
                            Edit
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            loading={isBusy}
                            onClick={() => void handleToggleStatus(ward)}
                            icon={<Power className="h-3 w-3" />}
                          >
                            {ward.status === 'Active' ? 'Deactivate' : 'Activate'}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Ward Audit Log Card */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-neutral-950 dark:text-white flex items-center gap-2">
            <History className="h-4 w-4 text-neutral-500" aria-hidden="true" />
            Ward Change Audit Log
          </h3>
          <span className="text-[11px] text-neutral-500">
            Showing latest {auditLogs.length} ward audit entries
          </span>
        </div>

        {auditError && (
          <div className="px-3 py-2 rounded-md border border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
            {auditError}
          </div>
        )}

        <div className="overflow-x-auto border border-neutral-200 dark:border-neutral-800 rounded-md">
          <table className="w-full text-left border-collapse">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-[11px] font-semibold text-neutral-500">
              <tr>
                <th className="py-2 px-3">Date &amp; Time (IST)</th>
                <th className="py-2 px-3">Admin</th>
                <th className="py-2 px-3">Action / Record</th>
                <th className="py-2 px-3">Old Value / Details</th>
                <th className="py-2 px-3">New Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-neutral-500">
                    No ward audit entries recorded yet.
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-neutral-50/70 dark:hover:bg-neutral-800/30">
                    <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px] text-neutral-600 dark:text-neutral-300">
                      {log.timestampIst || log.timestamp || '—'}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <div className="font-medium text-neutral-900 dark:text-neutral-100">
                        {log.actorName || log.actorUserId || log.actorId || 'ADMIN'}
                      </div>
                      <div className="text-[11px] font-mono text-neutral-400">
                        {log.actorUserId || log.actorId || ''}
                      </div>
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className="inline-flex px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 font-mono text-[11px] font-semibold">
                        {log.action}
                      </span>
                      <span className="ml-1.5 text-neutral-700 dark:text-neutral-300 font-mono text-[11px]">
                        {log.recordId}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-neutral-600 dark:text-neutral-400">
                      {log.oldValue || log.details || '—'}
                    </td>
                    <td className="py-2 px-3 font-medium text-neutral-950 dark:text-white">
                      {log.newValue || log.details || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add / Edit Ward Modal */}
      <Modal
        isOpen={Boolean(formModal)}
        onClose={() => {
          if (!savingForm) setFormModal(null);
        }}
        title={
          formModal?.mode === 'edit'
            ? `Edit Ward (${formModal.editingWard?.wardId ?? ''})`
            : 'Add Ward'
        }
        size="md"
      >
        {formModal && (
          <form onSubmit={(e) => void handleSubmitForm(e)} className="space-y-4 text-xs" noValidate>
            {formModal.submitError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300"
              >
                {formModal.submitError}
              </div>
            )}

            <div>
              <label
                htmlFor="ward-master-municipality"
                className="block font-medium text-neutral-800 dark:text-neutral-200 mb-1"
              >
                Municipality *
              </label>
              <select
                id="ward-master-municipality"
                disabled={savingForm}
                value={formModal.municipalityId}
                onChange={(e) => handleFieldChange({ municipalityId: e.target.value })}
                className={`w-full h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border ${
                  formModal.fieldErrors.municipalityId
                    ? 'border-red-500 focus:border-red-600'
                    : 'border-neutral-200 dark:border-neutral-700 focus:border-blue-800'
                } focus:outline-none`}
              >
                <option value="">Select Municipality / Block</option>
                {renderMunicipalityOptions()}
              </select>
              {formModal.fieldErrors.municipalityId && (
                <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                  {formModal.fieldErrors.municipalityId}
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="ward-master-wardno"
                  className="block font-medium text-neutral-800 dark:text-neutral-200 mb-1"
                >
                  Ward No *
                </label>
                <input
                  id="ward-master-wardno"
                  type="number"
                  min={1}
                  step={1}
                  required
                  disabled={savingForm}
                  value={formModal.wardNo}
                  onChange={(e) => handleFieldChange({ wardNo: e.target.value })}
                  placeholder="e.g. 1"
                  className={`w-full h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border ${
                    formModal.fieldErrors.wardNo
                      ? 'border-red-500 focus:border-red-600'
                      : 'border-neutral-200 dark:border-neutral-700 focus:border-blue-800'
                  } focus:outline-none`}
                />
                {formModal.fieldErrors.wardNo && (
                  <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                    {formModal.fieldErrors.wardNo}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="ward-master-status"
                  className="block font-medium text-neutral-800 dark:text-neutral-200 mb-1"
                >
                  Status *
                </label>
                <select
                  id="ward-master-status"
                  disabled={savingForm}
                  value={formModal.status}
                  onChange={(e) => handleFieldChange({ status: e.target.value as WardStatus })}
                  className="w-full h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 focus:border-blue-800 focus:outline-none"
                >
                  <option value="Active">Active</option>
                  <option value="Inactive">Inactive</option>
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor="ward-master-wardname"
                className="block font-medium text-neutral-800 dark:text-neutral-200 mb-1"
              >
                Ward Name *
              </label>
              <input
                id="ward-master-wardname"
                type="text"
                required
                maxLength={80}
                disabled={savingForm}
                value={formModal.wardName}
                onChange={(e) => handleFieldChange({ wardName: e.target.value })}
                placeholder="e.g. Station Para or Ward 1"
                className={`w-full h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border ${
                  formModal.fieldErrors.wardName
                    ? 'border-red-500 focus:border-red-600'
                    : 'border-neutral-200 dark:border-neutral-700 focus:border-blue-800'
                } focus:outline-none`}
              />
              {formModal.fieldErrors.wardName && (
                <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                  {formModal.fieldErrors.wardName}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setFormModal(null)}
                disabled={savingForm}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm" loading={savingForm}>
                {formModal.mode === 'add' ? 'Add Ward' : 'Save Changes'}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};
