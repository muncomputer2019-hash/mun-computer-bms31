import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  History,
  MapPin,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { Button } from '../../components/Button';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Modal } from '../../components/Modal';
import {
  BLOCK_MUNICIPALITY_NAME_MAX_LENGTH,
  BlockAreaType,
  BlockMunicipalityAuditEntry,
  BlockMunicipalityStatus,
  BlockMunicipalityWithUsage,
  blockMunicipalityApi,
  extractBlockMasterApiError,
  validateBlockMunicipalityInput,
} from '../../services/blockMunicipalityApi';

interface BlockMunicipalityMasterPanelProps {
  isAdmin: boolean;
  onManageWards?: (municipalityId: string) => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

interface FormModalState {
  mode: 'add' | 'edit';
  editingRecord: BlockMunicipalityWithUsage | null;
  name: string;
  areaType: BlockAreaType;
  fieldErrors: { name?: string; areaType?: string };
  submitError: string | null;
}

interface DeleteBlockedState {
  record: BlockMunicipalityWithUsage;
  message: string;
}

export const BlockMunicipalityMasterPanel: React.FC<BlockMunicipalityMasterPanelProps> = ({
  isAdmin,
  onManageWards,
  onShowToast,
}) => {
  const [records, setRecords] = useState<BlockMunicipalityWithUsage[]>([]);
  const [auditLogs, setAuditLogs] = useState<BlockMunicipalityAuditEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [areaFilter, setAreaFilter] = useState<'All' | BlockAreaType>('All');
  const [statusFilter, setStatusFilter] = useState<'All' | BlockMunicipalityStatus>('All');

  const [formModal, setFormModal] = useState<FormModalState | null>(null);
  const [savingForm, setSavingForm] = useState<boolean>(false);

  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [confirmDeleteRecord, setConfirmDeleteRecord] = useState<BlockMunicipalityWithUsage | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteBlockedState, setDeleteBlockedState] = useState<DeleteBlockedState | null>(null);
  const [deactivatingFromBlockModal, setDeactivatingFromBlockModal] = useState<boolean>(false);
  const [blockedModalError, setBlockedModalError] = useState<string | null>(null);
  const [actionBannerError, setActionBannerError] = useState<string | null>(null);

  const loadMasterData = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setLoadError(null);
    setAuditError(null);
    try {
      const [listRes, auditRes] = await Promise.allSettled([
        blockMunicipalityApi.list(),
        blockMunicipalityApi.getAuditLogs(),
      ]);
      if (listRes.status === 'fulfilled') {
        setRecords(listRes.value.items);
      } else {
        setLoadError(
          extractBlockMasterApiError(listRes.reason, 'Failed to load Block / Municipality records.')
            .message
        );
      }
      if (auditRes.status === 'fulfilled') {
        setAuditLogs(Array.isArray(auditRes.value.data) ? auditRes.value.data : []);
      } else {
        setAuditError(
          extractBlockMasterApiError(auditRes.reason, 'Unable to load audit log history.').message
        );
      }
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadMasterData();
  }, [loadMasterData]);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((rec) => {
      if (areaFilter !== 'All' && rec.areaType !== areaFilter) return false;
      if (statusFilter !== 'All' && rec.status !== statusFilter) return false;
      if (q && !rec.name.toLowerCase().includes(q) && !rec.id.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [records, searchQuery, areaFilter, statusFilter]);

  const counts = useMemo(() => {
    let active = 0;
    let inactive = 0;
    let rural = 0;
    let urban = 0;
    for (const r of records) {
      if (r.status === 'Active') active += 1;
      else inactive += 1;
      if (r.areaType === 'Rural') rural += 1;
      else urban += 1;
    }
    return { total: records.length, active, inactive, rural, urban };
  }, [records]);

  if (!isAdmin) {
    return (
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-6">
        <h3 className="text-base font-semibold text-neutral-950 dark:text-white">
          Admin Access Required
        </h3>
        <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-300">
          Block / Municipality Master is strictly restricted to Admin users. Other roles cannot open or modify master location records.
        </p>
      </div>
    );
  }

  const openAddModal = () => {
    setFormModal({
      mode: 'add',
      editingRecord: null,
      name: '',
      areaType: 'Rural',
      fieldErrors: {},
      submitError: null,
    });
  };

  const openEditModal = (rec: BlockMunicipalityWithUsage) => {
    setFormModal({
      mode: 'edit',
      editingRecord: rec,
      name: rec.name,
      areaType: rec.areaType,
      fieldErrors: {},
      submitError: null,
    });
  };

  const handleFormFieldChange = (patch: Partial<Pick<FormModalState, 'name' | 'areaType'>>) => {
    setFormModal((prev) => {
      if (!prev) return prev;
      const nextName = patch.name !== undefined ? patch.name : prev.name;
      const nextArea = patch.areaType !== undefined ? patch.areaType : prev.areaType;
      const nextErrors: { name?: string; areaType?: string } = {};

      if (
        prev.mode === 'edit' &&
        prev.editingRecord &&
        prev.editingRecord.totalUsageCount > 0 &&
        nextArea !== prev.editingRecord.areaType
      ) {
        nextErrors.areaType =
          'This block is already used. Create a new one or deactivate this one instead.';
      }

      return {
        ...prev,
        name: nextName,
        areaType: nextArea,
        fieldErrors: nextErrors,
        submitError: null,
      };
    });
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formModal || savingForm) return;

    const editingId = formModal.editingRecord?.id;
    const validation = validateBlockMunicipalityInput(records, {
      name: formModal.name,
      areaType: formModal.areaType,
      excludeId: editingId,
    });

    const nextFieldErrors: { name?: string; areaType?: string } = {};
    if (!validation.ok) {
      nextFieldErrors[validation.field] = validation.error;
    }

    if (
      formModal.mode === 'edit' &&
      formModal.editingRecord &&
      formModal.editingRecord.totalUsageCount > 0 &&
      formModal.areaType !== formModal.editingRecord.areaType
    ) {
      nextFieldErrors.areaType =
        'This block is already used. Create a new one or deactivate this one instead.';
    }

    if (nextFieldErrors.name || nextFieldErrors.areaType || !validation.ok) {
      setFormModal((prev) =>
        prev
          ? {
              ...prev,
              fieldErrors: nextFieldErrors,
              submitError:
                nextFieldErrors.areaType ||
                nextFieldErrors.name ||
                (!validation.ok ? validation.error : null),
            }
          : prev
      );
      return;
    }

    setSavingForm(true);
    setFormModal((prev) => (prev ? { ...prev, submitError: null, fieldErrors: {} } : prev));
    try {
      if (formModal.mode === 'add') {
        const res = await blockMunicipalityApi.create({
          name: validation.name,
          areaType: validation.areaType,
        });
        onShowToast(
          'success',
          'Block / Municipality Added',
          `${res.data.name} (${res.data.areaType}) is now Active.`
        );
      } else if (formModal.editingRecord) {
        const res = await blockMunicipalityApi.update(formModal.editingRecord.id, {
          name: validation.name,
          areaType: validation.areaType,
        });
        onShowToast(
          'success',
          'Block / Municipality Updated',
          `${res.data.name} (${res.data.areaType}) saved and synced across customers, cases, cards, and reports.`
        );
      }
      setFormModal(null);
      await loadMasterData();
    } catch (err) {
      const parsed = extractBlockMasterApiError(err, 'Unable to save Block / Municipality.');
      const nextErrors: { name?: string; areaType?: string } = {};
      if (parsed.fieldErrors?.name?.[0]) nextErrors.name = parsed.fieldErrors.name[0];
      if (parsed.fieldErrors?.areaType?.[0]) nextErrors.areaType = parsed.fieldErrors.areaType[0];
      setFormModal((prev) =>
        prev
          ? {
              ...prev,
              fieldErrors: nextErrors,
              submitError: parsed.message,
            }
          : prev
      );
      onShowToast('error', 'Save Failed', parsed.message);
    } finally {
      setSavingForm(false);
    }
  };

  const handleToggleStatus = async (rec: BlockMunicipalityWithUsage) => {
    const targetStatus: BlockMunicipalityStatus = rec.status === 'Active' ? 'Inactive' : 'Active';
    setTogglingId(rec.id);
    setActionBannerError(null);
    try {
      await blockMunicipalityApi.toggleStatus(rec.id, targetStatus);
      onShowToast(
        'success',
        targetStatus === 'Active' ? 'Record Activated' : 'Record Deactivated',
        targetStatus === 'Active'
          ? `${rec.name} is now available in new-entry dropdowns.`
          : `${rec.name} hidden from new-entry dropdowns; existing customer & case records remain intact.`
      );
      await loadMasterData();
    } catch (err) {
      const msg = extractBlockMasterApiError(err, 'Failed to update status.').message;
      setActionBannerError(msg);
      onShowToast('error', 'Status Update Failed', msg);
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteClick = (rec: BlockMunicipalityWithUsage) => {
    setActionBannerError(null);
    setBlockedModalError(null);
    if (rec.totalUsageCount > 0) {
      setDeleteBlockedState({
        record: rec,
        message: `Used by ${rec.totalUsageCount} customers / cases. You can deactivate it instead.`,
      });
      return;
    }
    setConfirmDeleteRecord(rec);
  };

  const handleConfirmPermanentDelete = async () => {
    if (!confirmDeleteRecord) return;
    const target = confirmDeleteRecord;
    setDeletingId(target.id);
    setActionBannerError(null);
    try {
      await blockMunicipalityApi.remove(target.id);
      onShowToast(
        'success',
        'Deleted Permanently',
        `${target.name} (${target.id}) has been removed.`
      );
      setConfirmDeleteRecord(null);
      await loadMasterData();
    } catch (err) {
      const parsed = extractBlockMasterApiError(err, 'Failed to delete Block / Municipality.');
      if (parsed.inUseData) {
        setConfirmDeleteRecord(null);
        setBlockedModalError(null);
        setDeleteBlockedState({
          record: {
            ...target,
            customerCount: parsed.inUseData.customerCount,
            caseCount: parsed.inUseData.caseCount,
            totalUsageCount: parsed.inUseData.totalUsageCount,
          },
          message: parsed.message,
        });
      } else {
        setActionBannerError(parsed.message);
        setConfirmDeleteRecord(null);
        onShowToast('error', 'Delete Failed', parsed.message);
      }
    } finally {
      setDeletingId(null);
    }
  };

  const handleDeactivateFromBlockedModal = async () => {
    if (!deleteBlockedState) return;
    const target = deleteBlockedState.record;
    setDeactivatingFromBlockModal(true);
    setBlockedModalError(null);
    try {
      await blockMunicipalityApi.toggleStatus(target.id, 'Inactive');
      onShowToast(
        'success',
        'Block / Municipality Deactivated',
        `${target.name} is hidden from new-entry dropdowns while existing records preserve it.`
      );
      setDeleteBlockedState(null);
      await loadMasterData();
    } catch (err) {
      const msg = extractBlockMasterApiError(err, 'Failed to deactivate record.').message;
      setBlockedModalError(msg);
      onShowToast('error', 'Deactivate Failed', msg);
    } finally {
      setDeactivatingFromBlockModal(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Main Master Card */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <MapPin className="h-4 w-4 text-neutral-700 dark:text-neutral-300" />
              <h3 className="text-base font-semibold text-neutral-950 dark:text-white">
                Block / Municipality Master
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-neutral-500 dark:text-neutral-400">
              Admin-only ID-linked location master for Rural Blocks and Urban Municipalities. Renaming automatically updates all linked customers, cases, ID cards, verification pages, and reports.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadMasterData()}
              loading={loading}
              icon={<RefreshCw className="h-3.5 w-3.5" />}
            >
              Refresh
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={openAddModal}
              icon={<Plus className="h-3.5 w-3.5" />}
            >
              Add Block / Municipality
            </Button>
          </div>
        </div>

        {/* Summary Counters */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
          <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
            <div className="text-neutral-500 dark:text-neutral-400">Total Records</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-neutral-950 dark:text-white tabular-nums">
              {counts.total}
            </div>
          </div>
          <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
            <div className="text-neutral-500 dark:text-neutral-400">Active</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
              {counts.active}
            </div>
          </div>
          <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
            <div className="text-neutral-500 dark:text-neutral-400">Inactive</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
              {counts.inactive}
            </div>
          </div>
          <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
            <div className="text-neutral-500 dark:text-neutral-400">Rural Blocks</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-neutral-950 dark:text-white tabular-nums">
              {counts.rural}
            </div>
          </div>
          <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
            <div className="text-neutral-500 dark:text-neutral-400">Urban Municipalities</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-neutral-950 dark:text-white tabular-nums">
              {counts.urban}
            </div>
          </div>
        </div>

        {/* Filter & Search Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <div className="relative flex-1">
            <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search Block or Municipality name..."
              aria-label="Search Block / Municipality"
              className="w-full h-9 pl-8 pr-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md focus:outline-none focus:border-blue-800"
            />
          </div>
          <select
            value={areaFilter}
            onChange={(e) => setAreaFilter(e.target.value as 'All' | BlockAreaType)}
            aria-label="Filter by Area Type"
            className="h-9 px-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
          >
            <option value="All">All Area Types</option>
            <option value="Rural">Rural</option>
            <option value="Urban">Urban</option>
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'All' | BlockMunicipalityStatus)}
            aria-label="Filter by Status"
            className="h-9 px-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
          >
            <option value="All">All Statuses</option>
            <option value="Active">Active</option>
            <option value="Inactive">Inactive</option>
          </select>
        </div>

        {(loadError || actionBannerError) && (
          <div
            role="alert"
            className="px-3 py-2.5 rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2"
          >
            <span>{actionBannerError || loadError}</span>
            <button
              type="button"
              onClick={() => {
                setActionBannerError(null);
                if (loadError) void loadMasterData();
              }}
              className="underline font-medium shrink-0 cursor-pointer"
            >
              {loadError ? 'Retry' : 'Dismiss'}
            </button>
          </div>
        )}

        {/* Table */}
        <div className="overflow-x-auto border border-neutral-200 dark:border-neutral-800 rounded-md">
          <table className="w-full text-left text-xs">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-600 dark:text-neutral-400">
              <tr>
                <th className="py-2.5 px-3 font-medium">Name</th>
                <th className="py-2.5 px-3 font-medium">Area Type</th>
                <th className="py-2.5 px-3 font-medium">Status</th>
                <th className="py-2.5 px-3 font-medium">Customers Using It</th>
                <th className="py-2.5 px-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {loading && records.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-neutral-500">
                    Loading Block / Municipality Master records...
                  </td>
                </tr>
              ) : filteredRecords.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-neutral-500">
                    No matching Block / Municipality records found.
                  </td>
                </tr>
              ) : (
                filteredRecords.map((rec) => {
                  const isBusy = togglingId === rec.id || deletingId === rec.id;
                  return (
                    <tr
                      key={rec.id}
                      className="hover:bg-neutral-50/70 dark:hover:bg-neutral-800/30 transition-colors"
                    >
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-neutral-950 dark:text-white">{rec.name}</div>
                        <div className="text-[11px] font-mono text-neutral-400">{rec.id}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium border ${
                            rec.areaType === 'Rural'
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900'
                              : 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900'
                          }`}
                        >
                          {rec.areaType}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium border ${
                            rec.status === 'Active'
                              ? 'bg-neutral-950 text-white border-neutral-950 dark:bg-white dark:text-neutral-950 dark:border-white'
                              : 'bg-neutral-100 text-neutral-600 border-neutral-300 dark:bg-neutral-800 dark:text-neutral-400 dark:border-neutral-700'
                          }`}
                        >
                          {rec.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="font-mono font-semibold text-neutral-900 dark:text-neutral-100 tabular-nums">
                          {rec.totalUsageCount}
                        </span>
                        {rec.totalUsageCount > 0 && (
                          <span className="ml-1.5 text-[11px] text-neutral-500 dark:text-neutral-400">
                            ({rec.customerCount} cust · {rec.caseCount} cases)
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {onManageWards && rec.areaType === 'Urban' && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => onManageWards(rec.id)}
                              disabled={isBusy}
                              icon={<MapPin className="h-3 w-3" />}
                            >
                              Wards
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => openEditModal(rec)}
                            disabled={isBusy}
                            icon={<Pencil className="h-3 w-3" />}
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void handleToggleStatus(rec)}
                            loading={togglingId === rec.id}
                            disabled={deletingId === rec.id}
                            icon={<Power className="h-3 w-3" />}
                          >
                            {rec.status === 'Active' ? 'Deactivate' : 'Activate'}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => handleDeleteClick(rec)}
                            loading={deletingId === rec.id}
                            disabled={togglingId === rec.id}
                            icon={<Trash2 className="h-3 w-3" />}
                          >
                            Delete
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

      {/* Audit Log Panel */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-neutral-700 dark:text-neutral-300" />
            <h4 className="text-sm font-semibold text-neutral-950 dark:text-white">
              Block / Municipality Audit Log (IST)
            </h4>
          </div>
          <span className="text-[11px] text-neutral-500 font-mono tabular-nums">
            {auditLogs.length} entries
          </span>
        </div>

        {auditError && (
          <div className="px-3 py-2 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-xs text-red-700 dark:text-red-300">
            {auditError}
          </div>
        )}

        <div className="overflow-x-auto border border-neutral-200 dark:border-neutral-800 rounded-md max-h-72 overflow-y-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-600 dark:text-neutral-400 sticky top-0">
              <tr>
                <th className="py-2 px-3 font-medium">Date &amp; Time (IST)</th>
                <th className="py-2 px-3 font-medium">Who</th>
                <th className="py-2 px-3 font-medium">What</th>
                <th className="py-2 px-3 font-medium">Old Value</th>
                <th className="py-2 px-3 font-medium">New Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-neutral-500">
                    No master changes recorded yet.
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-neutral-50/70 dark:hover:bg-neutral-800/30">
                    <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px] text-neutral-600 dark:text-neutral-300">
                      {log.timestampIst}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <div className="font-medium text-neutral-900 dark:text-neutral-100">
                        {log.actorName || log.actorUserId}
                      </div>
                      <div className="text-[11px] font-mono text-neutral-400">{log.actorUserId}</div>
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className="inline-flex px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 font-mono text-[11px] font-semibold">
                        {log.action}
                      </span>
                      <span className="ml-1.5 text-neutral-700 dark:text-neutral-300 font-mono text-[11px]">
                        {log.recordId}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-neutral-600 dark:text-neutral-400">{log.oldValue}</td>
                    <td className="py-2 px-3 font-medium text-neutral-950 dark:text-white">{log.newValue}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add / Edit Modal */}
      <Modal
        isOpen={Boolean(formModal)}
        onClose={() => {
          if (!savingForm) setFormModal(null);
        }}
        title={
          formModal?.mode === 'edit'
            ? `Edit Block / Municipality (${formModal.editingRecord?.id ?? ''})`
            : 'Add Block / Municipality'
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
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="bm-master-name"
                  className="font-medium text-neutral-800 dark:text-neutral-200"
                >
                  Name *
                </label>
                <span className="text-[11px] font-mono text-neutral-400 tabular-nums">
                  {formModal.name.trim().length}/{BLOCK_MUNICIPALITY_NAME_MAX_LENGTH}
                </span>
              </div>
              <input
                id="bm-master-name"
                type="text"
                required
                disabled={savingForm}
                value={formModal.name}
                onChange={(e) => handleFormFieldChange({ name: e.target.value })}
                placeholder="e.g. Raninagar III or Domkal Municipality"
                className={`w-full h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border ${
                  formModal.fieldErrors.name
                    ? 'border-red-500 focus:border-red-600'
                    : 'border-neutral-200 dark:border-neutral-700 focus:border-blue-800'
                } focus:outline-none`}
              />
              {formModal.fieldErrors.name && (
                <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                  {formModal.fieldErrors.name}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="bm-master-area-type"
                className="block font-medium text-neutral-800 dark:text-neutral-200 mb-1"
              >
                Area Type *
              </label>
              <select
                id="bm-master-area-type"
                disabled={savingForm}
                value={formModal.areaType}
                onChange={(e) =>
                  handleFormFieldChange({ areaType: e.target.value as BlockAreaType })
                }
                className={`w-full h-9 px-3 rounded-md bg-white dark:bg-neutral-950 border ${
                  formModal.fieldErrors.areaType
                    ? 'border-red-500 focus:border-red-600'
                    : 'border-neutral-200 dark:border-neutral-700 focus:border-blue-800'
                } focus:outline-none`}
              >
                <option value="Rural">Rural (Block)</option>
                <option value="Urban">Urban (Municipality)</option>
              </select>
              {formModal.fieldErrors.areaType && (
                <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                  {formModal.fieldErrors.areaType}
                </p>
              )}
            </div>

            {formModal.mode === 'add' ? (
              <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 text-neutral-600 dark:text-neutral-300">
                Status defaults to <strong className="text-neutral-950 dark:text-white">Active</strong> upon creation.
              </div>
            ) : (
              <div className="px-3 py-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 text-neutral-600 dark:text-neutral-300 space-y-1">
                <div>
                  Record ID: <span className="font-mono font-semibold">{formModal.editingRecord?.id}</span>{' '}
                  (immutable) · Used by{' '}
                  <span className="font-mono font-semibold">
                    {formModal.editingRecord?.totalUsageCount ?? 0}
                  </span>{' '}
                  customers / cases
                </div>
                <div className="text-[11px] text-neutral-500">
                  Renaming updates customer lists, profiles, case forms, ID cards, verification pages, reports, and exports automatically.
                </div>
              </div>
            )}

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
                {formModal.mode === 'add' ? 'Add Record' : 'Save Changes'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Safe Delete Confirmation Dialog (only when unused) */}
      <ConfirmDialog
        isOpen={Boolean(confirmDeleteRecord)}
        onClose={() => {
          if (!deletingId) setConfirmDeleteRecord(null);
        }}
        onConfirm={() => void handleConfirmPermanentDelete()}
        title="Permanently Delete Block / Municipality?"
        description={
          confirmDeleteRecord
            ? `Are you sure you want to permanently delete "${confirmDeleteRecord.name}" (${confirmDeleteRecord.areaType}, ID: ${confirmDeleteRecord.id})? This cannot be undone and its ID will never be reused.`
            : ''
        }
        confirmLabel="Delete Permanently"
        variant="danger"
        loading={Boolean(deletingId)}
      />

      {/* Safe Delete Blocked Modal (when in use -> offer Deactivate) */}
      <Modal
        isOpen={Boolean(deleteBlockedState)}
        onClose={() => {
          if (!deactivatingFromBlockModal) {
            setDeleteBlockedState(null);
            setBlockedModalError(null);
          }
        }}
        title="Cannot Delete — Record In Use"
        size="sm"
      >
        {deleteBlockedState && (
          <div className="space-y-4 text-xs">
            <div className="flex items-start gap-3">
              <div className="h-9 w-9 rounded-md flex items-center justify-center shrink-0 bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-900">
                <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
                  {deleteBlockedState.message}
                </p>
                <p className="text-neutral-600 dark:text-neutral-400">
                  Deactivating &ldquo;{deleteBlockedState.record.name}&rdquo; hides it from all new-entry dropdowns while preserving its name on existing customer and case records.
                </p>
              </div>
            </div>

            {blockedModalError && (
              <div
                role="alert"
                className="px-3 py-2 rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300"
              >
                {blockedModalError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setDeleteBlockedState(null);
                  setBlockedModalError(null);
                }}
                disabled={deactivatingFromBlockModal}
              >
                Cancel
              </Button>
              {deleteBlockedState.record.status === 'Active' && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={deactivatingFromBlockModal}
                  onClick={() => void handleDeactivateFromBlockedModal()}
                >
                  Deactivate
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
