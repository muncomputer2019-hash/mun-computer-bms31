import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Building2,
  ListChecks,
  Plus,
  Shield,
  Sliders,
} from 'lucide-react';
import {
  AnnapurnaDepartmentConfig,
  AnnapurnaModuleSettings,
  AnnapurnaPermissionMatrix,
  AnnapurnaRoleKey,
  AnnapurnaStatusConfig,
  RationCardFieldMode,
  mergeWcdAndSocialWelfareDepartments,
} from '../../../shared/annapurnaTypes';
import { annapurnaApi } from '../../services/annapurnaFirestore';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { Button } from '../Button';

interface AnnapurnaSettingsAdminTabProps {
  settings: AnnapurnaModuleSettings;
  onSettingsUpdated: () => Promise<void>;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const ALL_ROLES: AnnapurnaRoleKey[] = ['ADMIN', 'MANAGER', 'STAFF', 'AUDITOR', 'EMPLOYEE', 'CUSTOMER'];

const PERMISSION_LABELS: Array<{ key: keyof AnnapurnaPermissionMatrix; label: string }> = [
  { key: 'manageSettings', label: 'Manage Module Settings (Admin Locked)' },
  { key: 'createCase', label: 'Create New Case' },
  { key: 'editCase', label: 'Edit Case / Fee / Remarks' },
  { key: 'archiveCase', label: 'Soft-Archive Case (No Delete)' },
  { key: 'createReference', label: 'Add / Update Case References & Re-appeal' },
  { key: 'createFollowUp', label: 'Manage Internal Follow-ups' },
  { key: 'approveStatus', label: 'Approve / Release Payment / Reject / Close' },
  { key: 'duplicateOverride', label: 'Override Duplicate Case Warning (With Reason)' },
  { key: 'viewFullRationCard', label: 'View Unmasked Ration Card Number' },
  { key: 'viewFamilyDetails', label: 'View Head of Family & Household Details' },
  { key: 'bookAppointment', label: 'Book Optional Customer Appointment' },
  { key: 'advanceBooking', label: 'Book Follow-up Slots Beyond 14 Days (Advance Booking)' },
  { key: 'viewAuditLogs', label: 'View Append-Only Audit Logs' },
];

export const AnnapurnaSettingsAdminTab: React.FC<AnnapurnaSettingsAdminTabProps> = ({
  settings,
  onSettingsUpdated,
  onShowToast,
}) => {
  // General Settings
  const [rationCardMode, setRationCardMode] = useState<RationCardFieldMode>(settings.rationCardMode);
  const [defaultServiceCharge, setDefaultServiceCharge] = useState<string>(
    settings.defaultServiceCharge === null || settings.defaultServiceCharge === undefined
      ? ''
      : String(settings.defaultServiceCharge)
  );
  const [defaultGovtFee, setDefaultGovtFee] = useState<string>(
    settings.defaultGovtFee === null || settings.defaultGovtFee === undefined
      ? ''
      : String(settings.defaultGovtFee)
  );
  const [savingGeneral, setSavingGeneral] = useState(false);

  // Departments
  const [departments, setDepartments] = useState<AnnapurnaDepartmentConfig[]>(
    () => mergeWcdAndSocialWelfareDepartments(settings.departments).departments
  );
  const [newDeptName, setNewDeptName] = useState('');
  const [newDeptMethods, setNewDeptMethods] = useState('Official Portal, Email');
  const [newDeptEmail, setNewDeptEmail] = useState('');
  const [newDeptInterval, setNewDeptInterval] = useState('7');
  const [savingDepts, setSavingDepts] = useState(false);

  // Statuses
  const [statuses, setStatuses] = useState<AnnapurnaStatusConfig[]>(settings.statuses);
  const [newStatusLabel, setNewStatusLabel] = useState('');
  const [newStatusRequiresApproval, setNewStatusRequiresApproval] = useState(false);
  const [newStatusRequiresConfirm, setNewStatusRequiresConfirm] = useState(false);
  const [savingStatuses, setSavingStatuses] = useState(false);

  // Permission Matrix
  const [matrix, setMatrix] = useState<AnnapurnaPermissionMatrix>(settings.permissionMatrix);
  const [savingMatrix, setSavingMatrix] = useState(false);

  useEffect(() => {
    setRationCardMode(settings.rationCardMode);
    setDefaultServiceCharge(
      settings.defaultServiceCharge === null || settings.defaultServiceCharge === undefined
        ? ''
        : String(settings.defaultServiceCharge)
    );
    setDefaultGovtFee(
      settings.defaultGovtFee === null || settings.defaultGovtFee === undefined
        ? ''
        : String(settings.defaultGovtFee)
    );
    setDepartments(mergeWcdAndSocialWelfareDepartments(settings.departments).departments);
    setStatuses([...settings.statuses].sort((a, b) => a.displayOrder - b.displayOrder));
    setMatrix(settings.permissionMatrix);
  }, [settings]);

  const handleSaveGeneral = async (e: React.FormEvent) => {
    e.preventDefault();
    const sc = defaultServiceCharge.trim() === '' ? null : Number(defaultServiceCharge);
    const gf = defaultGovtFee.trim() === '' ? null : Number(defaultGovtFee);
    if ((sc !== null && (!Number.isFinite(sc) || sc < 0)) || (gf !== null && (!Number.isFinite(gf) || gf < 0))) {
      onShowToast('error', 'Invalid Fee', 'Service Charge and Government Fee cannot be negative.');
      return;
    }
    setSavingGeneral(true);
    try {
      await annapurnaApi.updateGeneralSettings({
        rationCardMode,
        defaultServiceCharge: sc,
        defaultGovtFee: gf,
      });
      await onSettingsUpdated();
      onShowToast('success', 'General Settings Saved', `Ration Card Mode: ${rationCardMode}`);
    } catch (err) {
      onShowToast('error', 'Save Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingGeneral(false);
    }
  };

  const handleAddDepartment = () => {
    const clean = newDeptName.trim();
    if (!clean) return;
    const code = clean.toUpperCase().replace(/[^A-Z0-9_]+/g, '_');
    if (departments.some((d) => d.code === code)) {
      onShowToast('error', 'Duplicate Department', `Department ${code} already exists.`);
      return;
    }
    const methods = newDeptMethods
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const interval = newDeptInterval.trim() === '' ? null : Math.max(0, Math.trunc(Number(newDeptInterval) || 0));
    setDepartments((prev) => [
      ...prev,
      {
        code,
        name: clean,
        contactMethods: methods.length > 0 ? methods : ['Official Portal'],
        defaultFollowUpIntervalDays: interval,
        ...(newDeptEmail.trim() ? { defaultRecipientEmail: newDeptEmail.trim() } : {}),
        active: true,
        displayOrder: prev.length + 1,
      },
    ]);
    setNewDeptName('');
    setNewDeptEmail('');
  };

  const handleSaveDepartments = async () => {
    setSavingDepts(true);
    try {
      await annapurnaApi.updateDepartments(departments);
      await onSettingsUpdated();
      onShowToast('success', 'Departments Saved', 'Department list, contact methods & intervals updated.');
    } catch (err) {
      onShowToast('error', 'Department Save Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingDepts(false);
    }
  };

  const handleAddStatus = () => {
    const label = newStatusLabel.trim();
    if (!label) return;
    const code = label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (statuses.some((s) => s.label.toLowerCase() === label.toLowerCase() || s.code === code)) {
      onShowToast('error', 'Duplicate Status', `"${label}" already exists.`);
      return;
    }
    setStatuses((prev) => [
      ...prev,
      {
        code,
        label,
        displayOrder: prev.length + 1,
        requiresApprovalPermission: newStatusRequiresApproval,
        requiresConfirmation: newStatusRequiresConfirm,
        active: true,
      },
    ]);
    setNewStatusLabel('');
    setNewStatusRequiresApproval(false);
    setNewStatusRequiresConfirm(false);
  };

  const moveStatusOrder = (idx: number, dir: -1 | 1) => {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= statuses.length) return;
    const copy = [...statuses];
    const [moved] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, moved);
    setStatuses(copy.map((s, i) => ({ ...s, displayOrder: i + 1 })));
  };

  const handleSaveStatuses = async () => {
    setSavingStatuses(true);
    try {
      await annapurnaApi.updateStatuses(statuses.map((s, i) => ({ ...s, displayOrder: i + 1 })));
      await onSettingsUpdated();
      onShowToast('success', 'Statuses Saved', 'Application statuses & workflow order updated.');
    } catch (err) {
      onShowToast('error', 'Status Save Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingStatuses(false);
    }
  };

  const toggleRolePerm = (permKey: keyof AnnapurnaPermissionMatrix, role: AnnapurnaRoleKey) => {
    if (permKey === 'manageSettings') return;
    setMatrix((prev) => {
      const current = prev[permKey] || [];
      const next = current.includes(role)
        ? current.filter((r) => r !== role)
        : [...current, role];
      return { ...prev, [permKey]: next };
    });
  };

  const handleSaveMatrix = async () => {
    setSavingMatrix(true);
    try {
      await annapurnaApi.updatePermissions(matrix);
      await onSettingsUpdated();
      onShowToast('success', 'Permission Matrix Saved', 'Role-based permissions updated across ERP.');
    } catch (err) {
      onShowToast('error', 'Permission Save Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingMatrix(false);
    }
  };

  return (
    <div className="space-y-6 text-xs">
      {/* General Settings & Ration Card Conditional Rule */}
      <form
        onSubmit={handleSaveGeneral}
        className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
            <Sliders className="h-4 w-4 text-blue-700" />
            <span>Ration Card Rule &amp; Optional Fee Defaults</span>
          </h3>
          <Button type="submit" variant="primary" size="sm" loading={savingGeneral}>
            Save General Settings
          </Button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block font-medium mb-1">Ration Card Number Field Mode</label>
            <select
              value={rationCardMode}
              onChange={(e) => setRationCardMode(e.target.value as RationCardFieldMode)}
              className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="MANDATORY">Mandatory</option>
              <option value="OPTIONAL">Optional</option>
              <option value="HIDDEN">Hidden</option>
            </select>
          </div>
          <div>
            <label className="block font-medium mb-1">Optional CSC Service Charge Default (₹)</label>
            <input
              type="number"
              min="0"
              step="0.01"
              value={defaultServiceCharge}
              onChange={(e) => setDefaultServiceCharge(e.target.value)}
              placeholder="Leave blank (no hardcoded default)"
              className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            />
          </div>
          <div>
            <label className="block font-medium mb-1">Optional Govt Fee Default (₹)</label>
            <input
              type="number"
              min="0"
              step="0.01"
              value={defaultGovtFee}
              onChange={(e) => setDefaultGovtFee(e.target.value)}
              placeholder="Leave blank or 0"
              className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            />
          </div>
        </div>
      </form>

      {/* Department, Contact Method, Other Options & Default Follow-up Interval */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
              <Building2 className="h-4 w-4 text-blue-700" />
              <span>Departments, Contact Methods &amp; Follow-up Intervals</span>
            </h3>
            <p className="text-[11px] text-neutral-500">
              Defaults for Reference creation &ldquo;Starting Date + Interval (Calendar Days)&rdquo;. &ldquo;Other&rdquo; uses Admin-defined sub-options only (no free text).
            </p>
          </div>
          <Button variant="primary" size="sm" loading={savingDepts} onClick={() => void handleSaveDepartments()}>
            Save Departments
          </Button>
        </div>

        <div className="overflow-x-auto border border-neutral-200 dark:border-neutral-800 rounded-md">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
              <tr>
                <th className="px-3 py-2">Department</th>
                <th className="px-3 py-2">Contact Methods (comma-separated)</th>
                <th className="px-3 py-2">Default Recipient Email</th>
                <th className="px-3 py-2">Default Follow-up (Days)</th>
                <th className="px-3 py-2">&ldquo;Other&rdquo; Admin List</th>
                <th className="px-3 py-2 text-right">State</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {departments.map((d, idx) => (
                <tr key={d.code} className={!d.active ? 'opacity-60' : ''}>
                  <td className="px-3 py-2">
                    <input
                      value={d.name}
                      onChange={(e) =>
                        setDepartments((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item))
                        )
                      }
                      className="w-44 h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                    <div className="text-[10px] font-mono text-neutral-400 mt-0.5">{d.code}</div>
                  </td>
                  <td className="px-3 py-2">
                    <input
                      value={d.contactMethods.join(', ')}
                      onChange={(e) =>
                        setDepartments((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  contactMethods: e.target.value
                                    .split(',')
                                    .map((s) => s.trim())
                                    .filter(Boolean),
                                }
                              : item
                          )
                        )
                      }
                      className="w-full min-w-[200px] h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="email"
                      value={d.defaultRecipientEmail || ''}
                      onChange={(e) =>
                        setDepartments((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, defaultRecipientEmail: e.target.value } : item
                          )
                        )
                      }
                      placeholder="Optional dept email"
                      className="w-48 h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="number"
                      min="0"
                      value={d.defaultFollowUpIntervalDays ?? ''}
                      placeholder="Optional"
                      onChange={(e) =>
                        setDepartments((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  defaultFollowUpIntervalDays:
                                    e.target.value === '' ? null : Math.max(0, Math.trunc(Number(e.target.value) || 0)),
                                }
                              : item
                          )
                        )
                      }
                      className="w-24 h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                    />
                  </td>
                  <td className="px-3 py-2">
                    {d.isOtherType ? (
                      <input
                        value={(d.otherSubOptions || []).join(', ')}
                        onChange={(e) =>
                          setDepartments((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    otherSubOptions: e.target.value
                                      .split(',')
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  }
                                : item
                            )
                          )
                        }
                        placeholder="Sub-options (comma-separated)"
                        className="w-full min-w-[180px] h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                      />
                    ) : (
                      <span className="text-neutral-400">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setDepartments((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, active: !item.active } : item))
                        )
                      }
                    >
                      {d.active ? 'Archive' : 'Activate'}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <input
            value={newDeptName}
            onChange={(e) => setNewDeptName(e.target.value)}
            placeholder="New Department Name"
            className="h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <input
            value={newDeptMethods}
            onChange={(e) => setNewDeptMethods(e.target.value)}
            placeholder="Contact Methods (comma-separated)"
            className="h-8 px-2.5 flex-1 min-w-[180px] bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <input
            type="email"
            value={newDeptEmail}
            onChange={(e) => setNewDeptEmail(e.target.value)}
            placeholder="Default Dept Email (optional)"
            className="h-8 px-2.5 w-48 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <input
            type="number"
            min="0"
            value={newDeptInterval}
            onChange={(e) => setNewDeptInterval(e.target.value)}
            placeholder="Days"
            className="w-20 h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <Button variant="outline" size="sm" onClick={handleAddDepartment} icon={<Plus className="h-3.5 w-3.5" />}>
            Add Department
          </Button>
        </div>
      </div>

      {/* Application Statuses (Add / Edit / Archive / Activate / Reorder) */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
              <ListChecks className="h-4 w-4 text-blue-700" />
              <span>Application Workflow Statuses</span>
            </h3>
            <p className="text-[11px] text-neutral-500">
              Archived statuses are hidden from dropdowns on new transitions while staying preserved on historical cases.
            </p>
          </div>
          <Button variant="primary" size="sm" loading={savingStatuses} onClick={() => void handleSaveStatuses()}>
            Save Status List
          </Button>
        </div>

        <div className="divide-y divide-neutral-100 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-md">
          {statuses.map((st, idx) => (
            <div key={st.code} className={`px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${!st.active ? 'opacity-60' : ''}`}>
              <div className="flex items-center gap-2">
                <span className="font-mono text-neutral-400 w-6">#{idx + 1}</span>
                <input
                  value={st.label}
                  onChange={(e) =>
                    setStatuses((prev) =>
                      prev.map((item, i) => (i === idx ? { ...item, label: e.target.value } : item))
                    )
                  }
                  className="h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded font-medium"
                />
                {st.isDefault && <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 text-[10px]">Default</span>}
                {st.isTerminal && <span className="px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-700 text-[10px]">Terminal</span>}
                {st.isRejected && <span className="px-1.5 py-0.5 rounded bg-red-50 text-red-700 text-[10px]">Rejected (Re-appeal)</span>}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(st.requiresApprovalPermission)}
                    onChange={(e) =>
                      setStatuses((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, requiresApprovalPermission: e.target.checked } : item
                        )
                      )
                    }
                  />
                  <span>Approval Role</span>
                </label>
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(st.requiresConfirmation)}
                    onChange={(e) =>
                      setStatuses((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, requiresConfirmation: e.target.checked } : item
                        )
                      )
                    }
                  />
                  <span>Confirm Step</span>
                </label>
                <Button variant="ghost" size="sm" onClick={() => moveStatusOrder(idx, -1)} disabled={idx === 0}>
                  <ArrowUp className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="sm" onClick={() => moveStatusOrder(idx, 1)} disabled={idx === statuses.length - 1}>
                  <ArrowDown className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setStatuses((prev) =>
                      prev.map((item, i) => (i === idx ? { ...item, active: !item.active } : item))
                    )
                  }
                >
                  {st.active ? 'Archive' : 'Activate'}
                </Button>
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <input
            value={newStatusLabel}
            onChange={(e) => setNewStatusLabel(e.target.value)}
            placeholder="New Status Label"
            className="h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
          />
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={newStatusRequiresApproval}
              onChange={(e) => setNewStatusRequiresApproval(e.target.checked)}
            />
            <span>Requires Approval Role</span>
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={newStatusRequiresConfirm}
              onChange={(e) => setNewStatusRequiresConfirm(e.target.checked)}
            />
            <span>Requires Confirmation</span>
          </label>
          <Button variant="outline" size="sm" onClick={handleAddStatus} icon={<Plus className="h-3.5 w-3.5" />}>
            Add Status
          </Button>
        </div>
      </div>

      {/* Role Permission Matrix */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
            <Shield className="h-4 w-4 text-blue-700" />
            <span>ERP Role Permission Matrix (Annapurna Module)</span>
          </h3>
          <Button variant="primary" size="sm" loading={savingMatrix} onClick={() => void handleSaveMatrix()}>
            Save Permission Matrix
          </Button>
        </div>
        <div className="overflow-x-auto border border-neutral-200 dark:border-neutral-800 rounded-md">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
              <tr>
                <th className="px-3 py-2">Permission</th>
                {ALL_ROLES.map((r) => (
                  <th key={r} className="px-3 py-2 text-center font-mono">
                    {r}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {PERMISSION_LABELS.map((item) => (
                <tr key={item.key}>
                  <td className="px-3 py-2 font-medium">{item.label}</td>
                  {ALL_ROLES.map((role) => (
                    <td key={role} className="px-3 py-2 text-center">
                      <input
                        type="checkbox"
                        disabled={item.key === 'manageSettings'}
                        checked={(matrix[item.key] || []).includes(role)}
                        onChange={() => toggleRolePerm(item.key, role)}
                        className="h-3.5 w-3.5 accent-blue-700"
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
