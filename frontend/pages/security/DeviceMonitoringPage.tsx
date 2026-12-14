import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  History,
  Laptop,
  Mail,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Smartphone,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { UserProfile } from '../../modules/types';
import {
  DeviceQuotaSummary,
  OtpLogItem,
  phase08Api,
  RegisteredDeviceItem,
} from '../../services/phase08Api';
import { Button } from '../../components/Button';
import { DataTable, TableColumn } from '../../components/DataTable';
import { StatusText } from '../../components/StatusText';

interface DeviceMonitoringPageProps {
  currentUser: UserProfile;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const DeviceMonitoringPage: React.FC<DeviceMonitoringPageProps> = ({
  currentUser,
  onShowToast,
}) => {
  const [devices, setDevices] = useState<RegisteredDeviceItem[]>([]);
  const [quota, setQuota] = useState<DeviceQuotaSummary | null>(null);
  const [otpLogs, setOtpLogs] = useState<OtpLogItem[]>([]);
  const [tab, setTab] = useState<'devices' | 'otp'>('devices');
  const [loading, setLoading] = useState(true);

  const [approvalModalDevice, setApprovalModalDevice] = useState<{
    device: RegisteredDeviceItem;
    mode: 'approve' | 'recover';
  } | null>(null);
  const [replaceDeviceId, setReplaceDeviceId] = useState<string>('');
  const [reasonInput, setReasonInput] = useState<string>('');
  const [submittingAction, setSubmittingAction] = useState(false);

  const [historyModalDevice, setHistoryModalDevice] = useState<RegisteredDeviceItem | null>(null);

  const isMasterAdmin = Boolean(currentUser.isMasterAdmin) || currentUser.role === 'ADMIN';
  const canSeeOtpLogs =
    isMasterAdmin ||
    currentUser.role === 'AUDITOR' ||
    Boolean(currentUser.permissions?.['security_logs.VIEW']);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [devRes, quotaRes, otpRes] = await Promise.all([
        phase08Api.getDevices(),
        phase08Api.getDeviceQuota(),
        canSeeOtpLogs ? phase08Api.getOtpLogs() : Promise.resolve({ data: [] as OtpLogItem[] }),
      ]);
      setDevices(devRes.data);
      setQuota(quotaRes.data);
      setOtpLogs(otpRes.data);
    } catch (err) {
      onShowToast('error', 'Load failed', err instanceof Error ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [canSeeOtpLogs, onShowToast]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const trustedDeviceChoices = quota?.approvedDevices ?? [];
  const quotaIsFull = Boolean(quota && quota.approvedCount >= quota.maxApprovedDevices);

  const openApprovalModal = (device: RegisteredDeviceItem, mode: 'approve' | 'recover') => {
    setApprovalModalDevice({ device, mode });
    setReplaceDeviceId(
      quotaIsFull && trustedDeviceChoices.length > 0 ? trustedDeviceChoices[0].deviceId : ''
    );
    setReasonInput(
      mode === 'recover' ? 'Emergency device recovery authorized by Master Admin' : ''
    );
  };

  const handleConfirmModalAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approvalModalDevice) return;
    const { device, mode } = approvalModalDevice;

    const alreadyCountsAsTrusted = trustedDeviceChoices.some((d) => d.deviceId === device.deviceId);
    if (quotaIsFull && !alreadyCountsAsTrusted && !replaceDeviceId) {
      onShowToast(
        'error',
        'Replacement Device Required',
        `All ${quota?.maxApprovedDevices ?? 3} approved device slots are full. Select an active device to replace.`
      );
      return;
    }

    if (mode === 'recover' && reasonInput.trim().length < 5) {
      onShowToast('error', 'Reason Required', 'Enter at least 5 characters explaining emergency recovery.');
      return;
    }

    setSubmittingAction(true);
    try {
      if (mode === 'recover') {
        await phase08Api.recoverDevice(
          device.deviceId,
          reasonInput.trim(),
          device.userId,
          replaceDeviceId || undefined
        );
        onShowToast('success', 'Device Recovered', `${device.deviceName} restored to TRUSTED.`);
      } else {
        await phase08Api.approveDevice(
          device.deviceId,
          device.userId,
          replaceDeviceId || undefined,
          reasonInput.trim() || undefined
        );
        onShowToast('success', 'Device Approved', `${device.deviceName} approved for ERP access.`);
      }
      setApprovalModalDevice(null);
      await loadAll();
    } catch (err) {
      onShowToast('error', 'Action Failed', err instanceof Error ? err.message : undefined);
    } finally {
      setSubmittingAction(false);
    }
  };

  const handleFlagSuspicious = async (device: RegisteredDeviceItem) => {
    try {
      await phase08Api.markDeviceSuspicious(
        device.deviceId,
        'Flagged suspicious by Master Admin',
        device.userId
      );
      onShowToast('info', 'Flagged Suspicious', `Sessions linked to ${device.deviceId} terminated.`);
      await loadAll();
    } catch (err) {
      onShowToast('error', 'Action failed', err instanceof Error ? err.message : undefined);
    }
  };

  const handleRejectDevice = async (device: RegisteredDeviceItem) => {
    try {
      await phase08Api.rejectDevice(
        device.deviceId,
        'Rejected by Master Admin via Device Monitoring',
        device.userId
      );
      onShowToast('info', 'Device Rejected', `${device.deviceId} login request rejected.`);
      await loadAll();
    } catch (err) {
      onShowToast('error', 'Reject failed', err instanceof Error ? err.message : undefined);
    }
  };

  const handleRevokeDevice = async (device: RegisteredDeviceItem) => {
    try {
      await phase08Api.revokeDevice(
        device.deviceId,
        'Revoked via Device Monitoring',
        device.userId
      );
      onShowToast('info', 'Device Revoked', `${device.deviceId} access terminated.`);
      await loadAll();
    } catch (err) {
      onShowToast('error', 'Revoke failed', err instanceof Error ? err.message : undefined);
    }
  };

  const deviceCols: TableColumn<RegisteredDeviceItem>[] = [
    {
      key: 'deviceId',
      header: 'Device ID & Label',
      render: (r) => (
        <div>
          <div className="font-mono text-xs font-semibold text-neutral-950 dark:text-white">{r.deviceId}</div>
          <div className="text-xs text-neutral-600 dark:text-neutral-300">{r.deviceName}</div>
        </div>
      ),
    },
    {
      key: 'userId',
      header: 'User ID & Role',
      render: (r) => (
        <div className="text-xs">
          <span className="font-mono font-medium">{r.userId}</span>
          {r.userRole && <span className="ml-1.5 text-neutral-500">({r.userRole})</span>}
        </div>
      ),
    },
    {
      key: 'env',
      header: 'Browser / OS / IP',
      render: (r) => (
        <div className="text-xs">
          <div>{r.browserInfo} · {r.osInfo}</div>
          <div className="font-mono text-neutral-500">{r.lastIp}</div>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Trust Status',
      render: (r) => <StatusText status={r.verificationStatus} />,
    },
    {
      key: 'lastActive',
      header: 'Last Active (UTC)',
      render: (r) => (
        <span className="font-mono text-xs text-neutral-500">
          {r.lastActiveAt.slice(0, 19).replace('T', ' ')}
        </span>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="flex justify-end gap-1.5">
          {isMasterAdmin && r.verificationStatus === 'PENDING_VERIFICATION' && (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => openApprovalModal(r, 'approve')}
                icon={<CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />}
              >
                Approve
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleRejectDevice(r)}
                icon={<XCircle className="h-3.5 w-3.5 text-red-600" />}
              >
                Reject
              </Button>
            </>
          )}
          {isMasterAdmin && (r.verificationStatus === 'REVOKED' || r.verificationStatus === 'SUSPICIOUS') && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => openApprovalModal(r, 'recover')}
              icon={<RotateCcw className="h-3.5 w-3.5 text-blue-600" />}
            >
              Recover
            </Button>
          )}
          {isMasterAdmin && r.verificationStatus === 'TRUSTED' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleFlagSuspicious(r)}
              icon={<ShieldAlert className="h-3.5 w-3.5 text-amber-600" />}
            >
              Flag
            </Button>
          )}
          {isMasterAdmin && r.verificationStatus !== 'REVOKED' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleRevokeDevice(r)}
              icon={<Trash2 className="h-3.5 w-3.5 text-red-600" />}
            >
              Revoke
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setHistoryModalDevice(r)}
            icon={<History className="h-3.5 w-3.5 text-neutral-500" />}
          >
            History
          </Button>
        </div>
      ),
    },
  ];

  const otpCols: TableColumn<OtpLogItem>[] = [
    {
      key: 'createdAt',
      header: 'Timestamp',
      render: (r) => <span className="font-mono text-xs text-neutral-500">{r.createdAt.slice(0, 19).replace('T', ' ')}</span>,
    },
    {
      key: 'userId',
      header: 'User / Target',
      render: (r) => (
        <div className="text-xs font-mono">
          <div className="font-semibold text-neutral-950 dark:text-white">{r.userId || 'Guest'}</div>
          <div className="text-neutral-500">{r.maskedTarget}</div>
        </div>
      ),
    },
    {
      key: 'channel',
      header: '2FA Channel',
      render: (r) => (
        <span className="inline-flex items-center gap-1.5 font-mono text-xs">
          {r.channel === 'EMAIL' && <Mail className="h-3.5 w-3.5" />}
          {r.channel === 'SMS' && <Smartphone className="h-3.5 w-3.5" />}
          {r.channel === 'WHATSAPP' && <MessageSquare className="h-3.5 w-3.5" />}
          {r.channel}
        </span>
      ),
    },
    {
      key: 'delivery',
      header: 'Provider Delivery Status',
      render: (r) => (
        <div className="text-xs">
          <StatusText status={r.deliveryStatus} />
          <div className="text-[11px] text-neutral-500 max-w-[240px] truncate">{r.deliveryDetail}</div>
        </div>
      ),
    },
    {
      key: 'outcome',
      header: 'OTP Outcome',
      render: (r) => <StatusText status={r.outcome} />,
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-neutral-950 dark:text-white">
            Device Monitoring &amp; Global 3-Device Policy
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
            Maximum 3 approved physical devices across Admin, Manager &amp; Staff · Master Admin approval, revocation &amp; recovery trail
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={loadAll} icon={<RefreshCw className="h-3.5 w-3.5" />}>
          Refresh
        </Button>
      </div>

      {quota && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-lg bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
            <div className="text-[11px] text-neutral-500">Global Approved Quota</div>
            <div className="mt-1 text-lg font-bold font-mono text-neutral-950 dark:text-white">
              {quota.approvedCount} / {quota.maxApprovedDevices}
            </div>
          </div>
          <div className="p-3.5 rounded-lg bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
            <div className="text-[11px] text-neutral-500">Pending Approval</div>
            <div className="mt-1 text-lg font-bold font-mono text-amber-600">{quota.pendingCount}</div>
          </div>
          <div className="p-3.5 rounded-lg bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
            <div className="text-[11px] text-neutral-500">Suspicious</div>
            <div className="mt-1 text-lg font-bold font-mono text-red-600">{quota.suspiciousCount}</div>
          </div>
          <div className="p-3.5 rounded-lg bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
            <div className="text-[11px] text-neutral-500">Revoked</div>
            <div className="mt-1 text-lg font-bold font-mono text-neutral-600 dark:text-neutral-300">
              {quota.revokedCount}
            </div>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 border-b border-neutral-200 dark:border-neutral-800 pb-2">
        <button
          type="button"
          onClick={() => setTab('devices')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
            tab === 'devices'
              ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
              : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
          }`}
        >
          <Laptop className="h-3.5 w-3.5" />
          Registered Devices ({devices.length})
        </button>
        {canSeeOtpLogs && (
          <button
            type="button"
            onClick={() => setTab('otp')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
              tab === 'otp'
                ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
            }`}
          >
            <Smartphone className="h-3.5 w-3.5" />
            2FA OTP Verification Logs ({otpLogs.length})
          </button>
        )}
      </div>

      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
        {tab === 'devices' ? (
          <DataTable columns={deviceCols} data={devices} rowKey={(d) => `${d.userId}:${d.deviceId}`} loading={loading} />
        ) : (
          <DataTable columns={otpCols} data={otpLogs} rowKey={(l) => l.id} loading={loading} />
        )}
      </div>

      {approvalModalDevice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-neutral-950 dark:text-white">
                {approvalModalDevice.mode === 'recover'
                  ? 'Emergency Device Recovery'
                  : 'Approve Device Access'}
              </h3>
              <button
                type="button"
                onClick={() => setApprovalModalDevice(null)}
                className="p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="text-xs text-neutral-600 dark:text-neutral-300 space-y-1">
              <div>
                Target: <span className="font-mono font-semibold">{approvalModalDevice.device.deviceName}</span>{' '}
                (<span className="font-mono">{approvalModalDevice.device.deviceId}</span>)
              </div>
              <div>User: <span className="font-mono">{approvalModalDevice.device.userId}</span></div>
            </div>
            <form onSubmit={handleConfirmModalAction} className="space-y-3">
              {quotaIsFull &&
                !trustedDeviceChoices.some((d) => d.deviceId === approvalModalDevice.device.deviceId) && (
                  <div>
                    <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                      Global Limit Full ({quota?.approvedCount}/{quota?.maxApprovedDevices}) — Replace Device
                    </label>
                    <select
                      required
                      value={replaceDeviceId}
                      onChange={(e) => setReplaceDeviceId(e.target.value)}
                      className="w-full h-9 px-2.5 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-lg"
                    >
                      {trustedDeviceChoices.map((td) => (
                        <option key={td.deviceId} value={td.deviceId}>
                          {td.deviceName} ({td.deviceId}) — {td.users.map((u) => u.userId).join(', ')}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                  {approvalModalDevice.mode === 'recover' ? 'Recovery Reason (Required)' : 'Approval Note (Optional)'}
                </label>
                <input
                  type="text"
                  required={approvalModalDevice.mode === 'recover'}
                  value={reasonInput}
                  onChange={(e) => setReasonInput(e.target.value)}
                  placeholder="Enter authorization reason"
                  className="w-full h-9 px-3 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-lg"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setApprovalModalDevice(null)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm" loading={submittingAction}>
                  {approvalModalDevice.mode === 'recover' ? 'Confirm Recovery' : 'Confirm Approval'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {historyModalDevice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-neutral-950 dark:text-white">
                Device Lifecycle History ({historyModalDevice.deviceId})
              </h3>
              <button
                type="button"
                onClick={() => setHistoryModalDevice(null)}
                className="p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="max-h-72 overflow-y-auto space-y-2">
              {(historyModalDevice.history && historyModalDevice.history.length > 0
                ? [...historyModalDevice.history].reverse()
                : []
              ).map((entry, idx) => (
                <div
                  key={`${entry.timestamp}-${idx}`}
                  className="p-2.5 rounded-lg bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 text-xs space-y-0.5"
                >
                  <div className="flex items-center justify-between font-semibold">
                    <span>{entry.action}</span>
                    <span className="font-mono text-[11px] text-neutral-500">
                      {entry.timestamp.slice(0, 19).replace('T', ' ')}
                    </span>
                  </div>
                  <div className="text-neutral-600 dark:text-neutral-300">
                    Actor: <span className="font-mono">{entry.actorUserId}</span>
                    {entry.replacedDeviceId && (
                      <span className="ml-2">Replaced: <span className="font-mono">{entry.replacedDeviceId}</span></span>
                    )}
                  </div>
                  {entry.reason && <div className="text-neutral-500">{entry.reason}</div>}
                </div>
              ))}
              {(!historyModalDevice.history || historyModalDevice.history.length === 0) && (
                <p className="text-xs text-neutral-500">No recorded history events for this device yet.</p>
              )}
            </div>
            <div className="flex justify-end">
              <Button type="button" variant="outline" size="sm" onClick={() => setHistoryModalDevice(null)}>
                Close
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
