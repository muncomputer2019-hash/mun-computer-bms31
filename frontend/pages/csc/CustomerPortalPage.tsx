import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  CreditCard,
  Download,
  FileText,
  Plus,
  Printer,
  RefreshCw,
  Search,
  ShieldCheck,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { Button } from '../../components/Button';
import { StatusText } from '../../components/StatusText';
import { UserProfile } from '../../modules/types';
import { CustomerPortalPayload, CscReceiptPayload, cscApi } from '../../services/cscApi';
import {
  appointmentApi,
  AppointmentRecord,
  AppointmentSettings,
  AppointmentSlotsResponse,
  PublicAppointmentServiceItem,
} from '../../services/appointmentApi';
import {
  DEFAULT_MAX_SERVICES_PER_APPOINTMENT,
  resolveMaxServicesPerAppointment,
  resolveServiceDurationMinutes,
  synthesizeAppointmentServiceItems,
} from '../../../shared/appointmentHelpers';
import { saveCscDocumentToFirestore } from '../../services/cscFirestore';
import {
  downloadCloudAttachment,
  uploadAttachmentToFirebaseStorage,
} from '../../services/storageService';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import {
  formatAppointmentDateDDMMYYYY,
  formatDateIST,
  formatINR,
  formatTimeIST,
  getTodayIsoIST,
} from '../../services/formatters';
import { CscReceiptPrintModal } from './CscReceiptPrintModal';

interface CustomerPortalPageProps {
  currentUser: UserProfile;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

function addIsoDays(isoDate: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}

const TERMINAL_APPT_STATUSES = new Set(['Cancelled', 'Completed', 'No Show', 'Rescheduled']);

export const CustomerPortalPage: React.FC<CustomerPortalPageProps> = ({
  currentUser,
  onShowToast,
}) => {
  const [portal, setPortal] = useState<CustomerPortalPayload | null>(null);
  const [myAppointments, setMyAppointments] = useState<AppointmentRecord[]>([]);
  const [mySettings, setMySettings] = useState<AppointmentSettings | null>(null);
  const [availableServices, setAvailableServices] = useState<PublicAppointmentServiceItem[]>([]);
  const [todayIst, setTodayIst] = useState<string>(() => getTodayIsoIST());
  const [loading, setLoading] = useState(true);
  const [receiptPreview, setReceiptPreview] = useState<CscReceiptPayload | null>(null);

  // Self-service Book Appointment Modal
  const [bookModalOpen, setBookModalOpen] = useState(false);
  const [bookServiceSearch, setBookServiceSearch] = useState('');
  const [bookServiceIds, setBookServiceIds] = useState<string[]>([]);
  const [bookDate, setBookDate] = useState('');
  const [bookSlots, setBookSlots] = useState<AppointmentSlotsResponse | null>(null);
  const [bookSlotsLoading, setBookSlotsLoading] = useState(false);
  const [bookSlotsError, setBookSlotsError] = useState<string | null>(null);
  const [bookSlotStart, setBookSlotStart] = useState('');
  const [bookRemarks, setBookRemarks] = useState('');
  const [bookSubmitting, setBookSubmitting] = useState(false);

  // Self-service Reschedule Modal
  const [reschedTarget, setReschedTarget] = useState<AppointmentRecord | null>(null);
  const [reschedDate, setReschedDate] = useState('');
  const [reschedSlots, setReschedSlots] = useState<AppointmentSlotsResponse | null>(null);
  const [reschedSlotsLoading, setReschedSlotsLoading] = useState(false);
  const [reschedSlotsError, setReschedSlotsError] = useState<string | null>(null);
  const [reschedSlotStart, setReschedSlotStart] = useState('');
  const [reschedReason, setReschedReason] = useState('');
  const [reschedSubmitting, setReschedSubmitting] = useState(false);

  // Self-service Cancel Modal
  const [cancelTarget, setCancelTarget] = useState<AppointmentRecord | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelSubmitting, setCancelSubmitting] = useState(false);

  // Self-service Document Re-upload
  const [docName, setDocName] = useState('');
  const [docOrderId, setDocOrderId] = useState('');
  const [docFile, setDocFile] = useState<File | null>(null);
  const [docUploading, setDocUploading] = useState(false);

  // Self-service Grievance / Inquiry
  const [grvSubject, setGrvSubject] = useState('');
  const [grvDetails, setGrvDetails] = useState('');
  const [grvDept, setGrvDept] = useState('Citizen Support');

  const onShowToastRef = useRef(onShowToast);
  onShowToastRef.current = onShowToast;
  const hasLoadedRef = useRef(false);

  const loadPortal = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent ?? hasLoadedRef.current;
    if (!silent) {
      setLoading(true);
    }
    try {
      const [portalRes, myApptsRes] = await Promise.all([
        cscApi.getPortalMe(),
        appointmentApi.getMyAppointments().catch(() => null),
      ]);
      setPortal(portalRes.data);
      if (myApptsRes?.data) {
        setMyAppointments(myApptsRes.data.appointments || []);
        setMySettings(myApptsRes.data.settings || null);
        setAvailableServices(myApptsRes.data.services || []);
        if (myApptsRes.data.todayIst) {
          setTodayIst(myApptsRes.data.todayIst);
        }
      } else {
        setMyAppointments((portalRes.data?.appointments as AppointmentRecord[]) || []);
      }
      hasLoadedRef.current = true;
    } catch (err) {
      onShowToastRef.current(
        'error',
        'Failed to load Customer Portal',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      if (!silent) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadPortal({ silent: hasLoadedRef.current });
  }, [loadPortal]);

  const maxServicesAllowed = useMemo(() => {
    if (!mySettings) return DEFAULT_MAX_SERVICES_PER_APPOINTMENT;
    return resolveMaxServicesPerAppointment({
      maxServicesPerAppointment: mySettings.maxServicesPerAppointment,
    });
  }, [mySettings]);

  const advanceBookingDays = Math.max(1, Number(mySettings?.advanceBookingDays ?? 14));
  const maxBookableDate = addIsoDays(todayIst, advanceBookingDays);

  const selectedBookServices = useMemo(() => {
    return bookServiceIds
      .map((id) => availableServices.find((s) => s.serviceId === id))
      .filter((s): s is PublicAppointmentServiceItem => Boolean(s))
      .map((svc) => ({
        ...svc,
        fee: Number(svc.totalCustomerCharge ?? svc.customerCharge ?? svc.price ?? 0),
        durationMinutes: resolveServiceDurationMinutes(svc.serviceId, mySettings),
      }));
  }, [bookServiceIds, availableServices, mySettings]);

  const bookTotals = useMemo(() => {
    return {
      count: selectedBookServices.length,
      fee: selectedBookServices.reduce((sum, s) => sum + s.fee, 0),
      durationMinutes: selectedBookServices.reduce((sum, s) => sum + s.durationMinutes, 0),
    };
  }, [selectedBookServices]);

  const filteredBookServices = useMemo(() => {
    const q = bookServiceSearch.trim().toLowerCase();
    if (!q) return availableServices.slice(0, 60);
    return availableServices
      .filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.serviceCode.toLowerCase().includes(q) ||
          s.categoryName.toLowerCase().includes(q)
      )
      .slice(0, 60);
  }, [availableServices, bookServiceSearch]);

  const loadBookSlots = useCallback(async (dateVal: string, svcIds: string[]) => {
    if (!dateVal || svcIds.length === 0) {
      setBookSlots(null);
      return;
    }
    setBookSlotsLoading(true);
    setBookSlotsError(null);
    try {
      const res = await appointmentApi.getAdminSlots(dateVal, svcIds);
      setBookSlots(res.data);
      setBookSlotStart((prev) =>
        prev && res.data.slots.some((s) => s.slotStartTime === prev && s.status === 'AVAILABLE')
          ? prev
          : ''
      );
    } catch (err) {
      setBookSlots(null);
      setBookSlotsError(err instanceof Error ? err.message : 'Unable to load available slots.');
    } finally {
      setBookSlotsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (bookModalOpen && bookDate && bookServiceIds.length > 0) {
      void loadBookSlots(bookDate, bookServiceIds);
    } else if (bookServiceIds.length === 0) {
      setBookSlots(null);
      setBookSlotStart('');
    }
  }, [bookModalOpen, bookDate, bookServiceIds, loadBookSlots]);

  const loadRescheduleSlots = useCallback(
    async (dateVal: string, svcIds: string[], excludeAppointmentId: string) => {
      if (!dateVal || svcIds.length === 0) {
        setReschedSlots(null);
        return;
      }
      setReschedSlotsLoading(true);
      setReschedSlotsError(null);
      try {
        const res = await appointmentApi.getAdminSlots(dateVal, svcIds, excludeAppointmentId);
        setReschedSlots(res.data);
        setReschedSlotStart((prev) =>
          prev && res.data.slots.some((s) => s.slotStartTime === prev && s.status === 'AVAILABLE')
            ? prev
            : ''
        );
      } catch (err) {
        setReschedSlots(null);
        setReschedSlotsError(
          err instanceof Error ? err.message : 'Unable to load reschedule slots.'
        );
      } finally {
        setReschedSlotsLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (reschedTarget && reschedDate) {
      const items = synthesizeAppointmentServiceItems(reschedTarget, mySettings);
      const svcIds = items.map((i) => i.serviceId).filter(Boolean);
      const queryIds = svcIds.length > 0 ? svcIds : [reschedTarget.serviceId];
      void loadRescheduleSlots(reschedDate, queryIds, reschedTarget.appointmentId);
    }
  }, [reschedTarget, reschedDate, mySettings, loadRescheduleSlots]);

  const handleOpenBookModal = () => {
    setBookServiceSearch('');
    setBookServiceIds([]);
    setBookDate(todayIst);
    setBookSlotStart('');
    setBookRemarks('');
    setBookSlots(null);
    setBookSlotsError(null);
    setBookModalOpen(true);
  };

  const handleToggleBookService = (svcId: string) => {
    if (bookServiceIds.includes(svcId)) {
      setBookServiceIds((prev) => prev.filter((id) => id !== svcId));
      setBookSlotStart('');
      return;
    }
    if (bookServiceIds.length >= maxServicesAllowed) {
      onShowToast(
        'error',
        'Service Limit Reached',
        `Maximum ${maxServicesAllowed} services allowed per appointment.`
      );
      return;
    }
    setBookServiceIds((prev) => [...prev, svcId]);
    setBookSlotStart('');
  };

  const handleSubmitPortalBook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (bookServiceIds.length === 0 || !bookDate || !bookSlotStart) return;
    setBookSubmitting(true);
    try {
      const res = await appointmentApi.bookMyAppointment({
        serviceIds: bookServiceIds,
        serviceId: bookServiceIds[0],
        appointmentDate: bookDate,
        slotStartTime: bookSlotStart,
        remarks: bookRemarks.trim() || undefined,
      });
      onShowToast(
        'success',
        'Appointment Booked',
        `${res.data.appointment.appointmentId} (${res.data.appointment.tokenNumber})`
      );
      setBookModalOpen(false);
      await loadPortal();
    } catch (err) {
      onShowToast(
        'error',
        'Booking Failed',
        err instanceof Error ? err.message : 'Unable to complete booking.'
      );
      if (bookDate && bookServiceIds.length > 0) {
        void loadBookSlots(bookDate, bookServiceIds);
      }
    } finally {
      setBookSubmitting(false);
    }
  };

  const handleOpenReschedule = (apt: AppointmentRecord) => {
    setReschedTarget(apt);
    setReschedDate(apt.appointmentDate >= todayIst ? apt.appointmentDate : todayIst);
    setReschedSlotStart('');
    setReschedReason('');
    setReschedSlots(null);
    setReschedSlotsError(null);
  };

  const handleSubmitReschedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reschedTarget || !reschedDate || !reschedSlotStart) return;
    setReschedSubmitting(true);
    try {
      const res = await appointmentApi.rescheduleMyAppointment(reschedTarget.appointmentId, {
        appointmentDate: reschedDate,
        slotStartTime: reschedSlotStart,
        reason: reschedReason.trim() || undefined,
      });
      onShowToast(
        'success',
        'Appointment Rescheduled',
        `${res.data.appointment.appointmentId} moved to ${formatAppointmentDateDDMMYYYY(
          res.data.appointment.appointmentDate
        )} · ${formatTimeIST(res.data.appointment.slotStartTime)}`
      );
      setReschedTarget(null);
      await loadPortal();
    } catch (err) {
      onShowToast(
        'error',
        'Reschedule Failed',
        err instanceof Error ? err.message : 'Unable to reschedule appointment.'
      );
    } finally {
      setReschedSubmitting(false);
    }
  };

  const handleConfirmCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget) return;
    setCancelSubmitting(true);
    try {
      await appointmentApi.cancelMyAppointment(
        cancelTarget.appointmentId,
        cancelReason.trim() || undefined
      );
      onShowToast(
        'success',
        'Appointment Cancelled',
        `${cancelTarget.appointmentId} was cancelled and slot capacity released.`
      );
      setCancelTarget(null);
      setCancelReason('');
      await loadPortal();
    } catch (err) {
      onShowToast(
        'error',
        'Cancellation Rejected',
        err instanceof Error ? err.message : 'Unable to cancel appointment.'
      );
    } finally {
      setCancelSubmitting(false);
    }
  };

  const handlePrint = async (receiptNumber: string) => {
    try {
      const res = await cscApi.reprintReceipt(receiptNumber);
      setReceiptPreview(res.data);
    } catch (err) {
      onShowToast('error', 'Receipt Unavailable', err instanceof Error ? err.message : undefined);
    }
  };

  const totalBilled =
    (portal?.orders.reduce((s, o) => s + o.totalAmount, 0) || 0) +
    (portal?.pvcOrders.reduce((s, o) => s + o.grandTotal, 0) || 0);
  const totalPaid =
    (portal?.orders.reduce((s, o) => s + o.totalPaid, 0) || 0) +
    (portal?.pvcOrders.reduce((s, o) => s + o.totalPaid, 0) || 0);
  const totalDue =
    (portal?.orders.reduce((s, o) => s + o.remainingDue, 0) || 0) +
    (portal?.pvcOrders.reduce((s, o) => s + o.remainingDue, 0) || 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-white">
            Citizen Self-Service Portal — {currentUser.fullName}
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1 font-mono">
            Portal ID: {currentUser.userId} · Customer Ref: {portal?.customer.customerId || '—'} ·
            Strictly Private Session
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadPortal({ silent: false })}
          loading={loading}
          icon={<RefreshCw className="h-3.5 w-3.5" />}
        >
          Refresh My Records
        </Button>
      </div>

      {/* Security & Privacy Assurance Banner */}
      <div className="p-3.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs flex items-start gap-2.5">
        <ShieldCheck className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
        <div className="text-emerald-900 dark:text-emerald-200">
          Your portal displays only your own applications, appointments, PVC print orders, uploaded
          documents, grievances, and payment receipts. MUN COMPUTER never stores OTPs, UPI PINs,
          ATM PINs, CVVs, or banking passwords.
        </div>
      </div>

      {/* Payment Summary KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">My Service Orders</div>
          <div className="text-xl font-bold font-mono mt-1">{portal?.orders.length ?? 0}</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Total Billed</div>
          <div className="text-xl font-bold font-mono mt-1">{formatINR(totalBilled)}</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Total Paid</div>
          <div className="text-xl font-bold font-mono text-emerald-700 dark:text-emerald-400 mt-1">
            {formatINR(totalPaid)}
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4">
          <div className="text-neutral-500">Remaining Due</div>
          <div className="text-xl font-bold font-mono text-amber-700 dark:text-amber-400 mt-1">
            {formatINR(totalDue)}
          </div>
        </div>
      </div>

      {/* My Service Orders */}
      <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden text-xs">
        <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold flex items-center gap-2">
          <FileText className="h-4 w-4 text-blue-800 dark:text-blue-400" />
          My Service Applications &amp; Statuses
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
              <tr>
                <th className="px-4 py-2.5">Order ID</th>
                <th className="px-4 py-2.5">Service</th>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Total / Paid / Due</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {(portal?.orders || []).map((o) => (
                <tr key={o.orderId}>
                  <td className="px-4 py-2.5 font-mono font-semibold">{o.orderId}</td>
                  <td className="px-4 py-2.5">
                    <div>{o.selectedServiceName}</div>
                    {o.externalAckNo && (
                      <div className="font-mono text-[11px] text-neutral-500">
                        Ack: {o.externalAckNo}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2.5 font-mono">{formatDateIST(o.orderDate)}</td>
                  <td className="px-4 py-2.5">
                    <StatusText status={o.applicationStatus} />
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {formatINR(o.totalAmount)} · Paid {formatINR(o.totalPaid)} · Due{' '}
                    {formatINR(o.remainingDue)}
                  </td>
                </tr>
              ))}
              {(!portal?.orders || portal.orders.length === 0) && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-neutral-500">
                    No service applications on your profile yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* My Appointments (Multi-Service Book, View, Reschedule, Cancel, Slip PDF) */}
      <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden text-xs">
        <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-sky-700 dark:text-sky-400" />
            My Appointments ({myAppointments.length})
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={handleOpenBookModal}
            icon={<Plus className="h-3.5 w-3.5" />}
          >
            Book New Appointment
          </Button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
              <tr>
                <th className="px-4 py-2.5">Appointment &amp; Token</th>
                <th className="px-4 py-2.5">Selected Services</th>
                <th className="px-4 py-2.5">Date &amp; Slot (IST)</th>
                <th className="px-4 py-2.5">Total Fee &amp; Duration</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {myAppointments.map((apt) => {
                const items = synthesizeAppointmentServiceItems(apt, mySettings);
                const totalFee = Number(apt.totalFee ?? apt.estimatedCharge ?? 0);
                const totalDuration = Number(
                  apt.totalDurationMinutes ?? apt.slotDurationMinutes ?? 15
                );
                const canModify = !TERMINAL_APPT_STATUSES.has(apt.status);
                return (
                  <tr key={apt.appointmentId}>
                    <td className="px-4 py-2.5 align-top">
                      <div className="font-mono font-semibold text-neutral-950 dark:text-white">
                        {apt.appointmentId}
                      </div>
                      <div className="font-mono text-[11px] text-blue-800 dark:text-blue-400 font-semibold">
                        Token: {apt.tokenNumber}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 align-top space-y-1">
                      {items.map((item, idx) => (
                        <div key={item.itemId || `${apt.appointmentId}-${idx}`}>
                          <span className="font-medium text-neutral-900 dark:text-neutral-100">
                            {items.length > 1 ? `${idx + 1}. ` : ''}
                            {item.serviceName}
                          </span>{' '}
                          <span className="font-mono text-[11px] text-neutral-500">
                            ({item.serviceCode || 'SVC'}) · {formatINR(item.feeSnapshot)} ·{' '}
                            {item.durationSnapshot}m
                          </span>
                        </div>
                      ))}
                    </td>
                    <td className="px-4 py-2.5 font-mono align-top whitespace-nowrap">
                      <div>{formatDateIST(apt.appointmentDate)}</div>
                      <div className="text-[11px] text-neutral-600 dark:text-neutral-400">
                        {formatTimeIST(apt.slotStartTime)}
                        {apt.slotEndTime ? ` – ${formatTimeIST(apt.slotEndTime)}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono tabular-nums align-top whitespace-nowrap">
                      <div className="font-semibold">{formatINR(totalFee)}</div>
                      <div className="text-[11px] text-neutral-500">{totalDuration} mins</div>
                    </td>
                    <td className="px-4 py-2.5 align-top">
                      <StatusText status={apt.status} />
                    </td>
                    <td className="px-4 py-2.5 text-right align-top">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        {canModify && (
                          <>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleOpenReschedule(apt)}
                            >
                              Reschedule
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setCancelTarget(apt);
                                setCancelReason('');
                              }}
                            >
                              Cancel
                            </Button>
                          </>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          icon={<Download className="h-3 w-3" />}
                          onClick={() =>
                            appointmentApi.downloadMySlipPdf(apt.appointmentId).catch((err) => {
                              onShowToast(
                                'error',
                                'Slip Download Failed',
                                err instanceof Error ? err.message : undefined
                              );
                            })
                          }
                        >
                          Slip PDF
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {myAppointments.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-neutral-500">
                    No booked appointments linked to your registered mobile yet. Click &ldquo;Book
                    New Appointment&rdquo; above to schedule a visit.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Printable Receipts & PVC Orders */}
        <section className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3 text-xs">
          <div className="font-semibold flex items-center gap-2">
            <CreditCard className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
            My Payment Receipts &amp; PVC Card Orders
          </div>
          <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {(portal?.receipts || []).map((r) => (
              <div key={r.receiptNumber} className="py-2 flex items-center justify-between gap-2">
                <div>
                  <div className="font-mono font-semibold">{r.receiptNumber}</div>
                  <div className="text-neutral-500">
                    {r.orderId} · {formatDateIST(r.paymentDate)} · {r.paymentMethod}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-mono font-bold">{formatINR(r.amount)}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    icon={<Printer className="h-3 w-3" />}
                    onClick={() => handlePrint(r.receiptNumber)}
                  >
                    A4 Print
                  </Button>
                </div>
              </div>
            ))}
            {(!portal?.receipts || portal.receipts.length === 0) && (
              <div className="py-4 text-neutral-500">No payment receipts issued yet.</div>
            )}
          </div>
        </section>

        {/* Self-Service Document Upload & Grievance Request */}
        <div className="space-y-4 text-xs">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!portal?.customer.customerId) return;
              if (!docFile) {
                onShowToast(
                  'error',
                  'Attachment Required',
                  'Select a PDF, JPG, or PNG file to upload.'
                );
                return;
              }
              setDocUploading(true);
              try {
                const cloudFile = await uploadAttachmentToFirebaseStorage({
                  file: docFile,
                  folder: `csc-documents/${portal.customer.customerId}/${docOrderId || 'general'}`,
                  fileName: docName || docFile.name,
                  contentType: docFile.type,
                });
                const res = await cscApi.uploadCscDocument({
                  customerId: portal.customer.customerId,
                  orderId: docOrderId || undefined,
                  category: 'Customer Self Upload',
                  docName: docName || docFile.name || 'Supporting Document',
                  mimeType: cloudFile.mimeType || docFile.type || 'application/pdf',
                  fileSizeBytes: cloudFile.fileSizeBytes || docFile.size,
                  storageUrl: cloudFile.downloadUrl || undefined,
                  storagePath: cloudFile.storagePath || undefined,
                });
                await saveCscDocumentToFirestore({
                  ...res.data,
                  storageUrl: cloudFile.downloadUrl || undefined,
                  storagePath: cloudFile.storagePath || undefined,
                });
                onShowToast('success', 'Document Uploaded & Saved', docFile.name);
                setDocName('');
                setDocOrderId('');
                setDocFile(null);
                await loadPortal();
              } catch (err) {
                onShowToast('error', 'Upload Failed', extractFriendlyErrorMessage(err));
              } finally {
                setDocUploading(false);
              }
            }}
            className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-2.5"
          >
            <div className="font-semibold flex items-center gap-1.5">
              <Upload className="h-4 w-4" /> Upload / Re-upload Private Document
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                required
                value={docName}
                onChange={(e) => setDocName(e.target.value)}
                placeholder="Document Name *"
                className="h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <input
                type="text"
                value={docOrderId}
                onChange={(e) => setDocOrderId(e.target.value)}
                placeholder="Order ID (optional)"
                className="h-8 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="file"
                accept=".pdf,.jpg,.jpeg,.png"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  setDocFile(file);
                  if (file && !docName.trim()) {
                    setDocName(file.name);
                  }
                }}
                className="flex-1 text-[11px]"
              />
              <Button type="submit" variant="outline" size="sm" loading={docUploading}>
                Upload Private Document
              </Button>
            </div>
            {portal?.documents && portal.documents.length > 0 && (
              <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 space-y-1.5">
                {portal.documents.map((d) => (
                  <div
                    key={d.docId}
                    className="flex items-center justify-between gap-2 text-[11px] text-neutral-600 dark:text-neutral-300"
                  >
                    <span className="truncate">
                      {d.docName} · <span className="font-mono">{d.verificationStatus}</span>
                    </span>
                    {(d.storageUrl || d.storagePath) && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await downloadCloudAttachment({
                              storageUrl: d.storageUrl,
                              storagePath: d.storagePath,
                              fileName: d.docName,
                              fallbackMimeType: d.mimeType,
                            });
                          } catch (err) {
                            onShowToast(
                              'error',
                              'Download Unavailable',
                              extractFriendlyErrorMessage(err)
                            );
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 border border-neutral-300 dark:border-neutral-700 rounded cursor-pointer"
                      >
                        <Download className="h-3 w-3" /> Download
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </form>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await cscApi.createGrievance({
                  customerId: portal?.customer.customerId,
                  customerName: portal?.customer.fullName || currentUser.fullName,
                  mobile: portal?.customer.mobile || currentUser.mobile,
                  complaintCategory: 'Portal Citizen Support',
                  serviceType: 'Complaint Status Tracking',
                  department: grvDept,
                  complaintSubject: grvSubject,
                  complaintDetails: grvDetails,
                });
                onShowToast('success', 'Grievance / Support Ticket Submitted');
                setGrvSubject('');
                setGrvDetails('');
                await loadPortal();
              } catch (err) {
                onShowToast(
                  'error',
                  'Submission Failed',
                  err instanceof Error ? err.message : undefined
                );
              }
            }}
            className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-2.5"
          >
            <div className="font-semibold flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4 text-blue-800 dark:text-blue-400" />
              Raise Support Inquiry / Grievance Tracker ({portal?.grievances.length ?? 0})
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                required
                value={grvSubject}
                onChange={(e) => setGrvSubject(e.target.value)}
                placeholder="Subject *"
                className="h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
              <input
                type="text"
                value={grvDept}
                onChange={(e) => setGrvDept(e.target.value)}
                placeholder="Department"
                className="h-8 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
              />
            </div>
            <textarea
              rows={2}
              required
              value={grvDetails}
              onChange={(e) => setGrvDetails(e.target.value)}
              placeholder="Describe your inquiry (never share OTP/PIN)..."
              className="w-full p-2 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
            />
            <Button type="submit" variant="primary" size="sm">
              Submit Grievance
            </Button>
          </form>
        </div>
      </div>

      {/* Book New Multi-Service Appointment Modal */}
      {bookModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitPortalBook}
            className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-5 space-y-4 text-xs shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-neutral-950 dark:text-white">
                  Book New Appointment (Up to {maxServicesAllowed} Services)
                </h3>
                <p className="text-[11px] text-neutral-500">
                  Booking window: today through {formatAppointmentDateDDMMYYYY(maxBookableDate)} (
                  {advanceBookingDays} days)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBookModalOpen(false)}
                className="p-1 text-neutral-500 hover:text-neutral-900"
                aria-label="Close booking modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="font-semibold text-neutral-800 dark:text-neutral-200">
                  Select Services ({bookTotals.count}/{maxServicesAllowed})
                </label>
                <span className="font-mono font-bold text-neutral-950 dark:text-white">
                  Total: {formatINR(bookTotals.fee)} · {bookTotals.durationMinutes} mins
                </span>
              </div>

              {selectedBookServices.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {selectedBookServices.map((svc) => (
                    <span
                      key={svc.serviceId}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-blue-50 text-blue-950 border border-blue-200 font-medium"
                    >
                      <span>{svc.name}</span>
                      <span className="font-mono text-[11px]">
                        ({formatINR(svc.fee)} · {svc.durationMinutes}m)
                      </span>
                      <button
                        type="button"
                        onClick={() => handleToggleBookService(svc.serviceId)}
                        aria-label={`Remove ${svc.name}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="relative">
                <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={bookServiceSearch}
                  onChange={(e) => setBookServiceSearch(e.target.value)}
                  placeholder="Search available services..."
                  className="w-full h-8 pl-8 pr-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-1">
                {filteredBookServices.map((svc) => {
                  const selected = bookServiceIds.includes(svc.serviceId);
                  const dur = resolveServiceDurationMinutes(svc.serviceId, mySettings);
                  const fee = Number(
                    svc.totalCustomerCharge ?? svc.customerCharge ?? svc.price ?? 0
                  );
                  return (
                    <button
                      key={svc.serviceId}
                      type="button"
                      onClick={() => handleToggleBookService(svc.serviceId)}
                      className={`text-left p-2 rounded border transition-colors flex items-center justify-between gap-2 ${
                        selected
                          ? 'bg-blue-50 border-blue-700 text-blue-950'
                          : 'bg-white dark:bg-neutral-950 border-neutral-200 dark:border-neutral-800 hover:border-blue-600'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{svc.name}</div>
                        <div className="font-mono text-[10px] text-neutral-500">
                          {svc.serviceCode} · {dur}m · {formatINR(fee)}
                        </div>
                      </div>
                      {selected ? (
                        <Check className="h-3.5 w-3.5 text-blue-700 shrink-0" />
                      ) : (
                        <Plus className="h-3.5 w-3.5 text-neutral-400 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold mb-1">Appointment Date (IST)</label>
                <input
                  type="date"
                  min={todayIst}
                  max={maxBookableDate}
                  value={bookDate}
                  onChange={(e) => {
                    setBookDate(e.target.value);
                    setBookSlotStart('');
                  }}
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Remarks (Optional)</label>
                <input
                  type="text"
                  value={bookRemarks}
                  onChange={(e) => setBookRemarks(e.target.value)}
                  placeholder="Optional visit note"
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded"
                />
              </div>
            </div>

            {bookServiceIds.length > 0 && bookDate && (
              <div className="space-y-2">
                <div className="font-semibold flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-blue-700" />
                  Available Time Slots
                  {bookSlots && (
                    <span className="font-mono font-normal text-neutral-500">
                      ({bookSlots.remainingCapacity}/{bookSlots.dailyCapacity} units free)
                    </span>
                  )}
                </div>
                {bookSlotsLoading && (
                  <div className="text-neutral-500 py-2">Loading available slots...</div>
                )}
                {!bookSlotsLoading && bookSlotsError && (
                  <div className="text-red-600 py-1">{bookSlotsError}</div>
                )}
                {!bookSlotsLoading && bookSlots && (
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 max-h-40 overflow-y-auto">
                    {bookSlots.slots.map((slot) => {
                      const avail = slot.status === 'AVAILABLE';
                      const active = bookSlotStart === slot.slotStartTime;
                      return (
                        <button
                          key={slot.slotStartTime}
                          type="button"
                          disabled={!avail}
                          onClick={() => setBookSlotStart(slot.slotStartTime)}
                          className={`px-2 py-1.5 rounded border font-mono text-[11px] ${
                            active
                              ? 'bg-blue-800 text-white border-blue-900 font-bold'
                              : avail
                                ? 'bg-white dark:bg-neutral-950 border-neutral-300 dark:border-neutral-700 hover:border-blue-600'
                                : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-400 border-neutral-200 line-through cursor-not-allowed'
                          }`}
                        >
                          {formatTimeIST(slot.slotStartTime)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <Button type="button" variant="outline" onClick={() => setBookModalOpen(false)}>
                Close
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={bookSubmitting}
                disabled={bookServiceIds.length === 0 || !bookDate || !bookSlotStart}
              >
                Confirm Appointment
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Reschedule Appointment Modal */}
      {reschedTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitReschedule}
            className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-5 space-y-4 text-xs shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-neutral-950 dark:text-white">
                  Reschedule Appointment — {reschedTarget.appointmentId}
                </h3>
                <p className="text-[11px] text-neutral-500">
                  Window: {formatAppointmentDateDDMMYYYY(todayIst)} to{' '}
                  {formatAppointmentDateDDMMYYYY(maxBookableDate)} ·{' '}
                  {reschedTarget.totalServices ?? 1} service(s) ·{' '}
                  {reschedTarget.totalDurationMinutes ?? reschedTarget.slotDurationMinutes ?? 15}{' '}
                  mins
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReschedTarget(null)}
                className="p-1 text-neutral-500 hover:text-neutral-900"
                aria-label="Close reschedule modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold mb-1">New Date (IST)</label>
                <input
                  type="date"
                  min={todayIst}
                  max={maxBookableDate}
                  value={reschedDate}
                  onChange={(e) => {
                    setReschedDate(e.target.value);
                    setReschedSlotStart('');
                  }}
                  className="w-full h-9 px-2.5 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Reason (Optional)</label>
                <input
                  type="text"
                  value={reschedReason}
                  onChange={(e) => setReschedReason(e.target.value)}
                  placeholder="Optional reschedule reason"
                  className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="font-semibold">Select New Time Slot</div>
              {reschedSlotsLoading && (
                <div className="text-neutral-500 py-2">Checking available slots...</div>
              )}
              {!reschedSlotsLoading && reschedSlotsError && (
                <div className="text-red-600">{reschedSlotsError}</div>
              )}
              {!reschedSlotsLoading && reschedSlots && (
                <div className="grid grid-cols-3 sm:grid-cols-4 gap-1.5 max-h-44 overflow-y-auto">
                  {reschedSlots.slots.map((slot) => {
                    const avail = slot.status === 'AVAILABLE';
                    const active = reschedSlotStart === slot.slotStartTime;
                    return (
                      <button
                        key={slot.slotStartTime}
                        type="button"
                        disabled={!avail}
                        onClick={() => setReschedSlotStart(slot.slotStartTime)}
                        className={`px-2 py-1.5 rounded border font-mono text-[11px] ${
                          active
                            ? 'bg-blue-800 text-white border-blue-900 font-bold'
                            : avail
                              ? 'bg-white dark:bg-neutral-950 border-neutral-300 dark:border-neutral-700 hover:border-blue-600'
                              : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-400 border-neutral-200 line-through cursor-not-allowed'
                        }`}
                      >
                        {formatTimeIST(slot.slotStartTime)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <Button type="button" variant="outline" onClick={() => setReschedTarget(null)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={reschedSubmitting}
                disabled={!reschedDate || !reschedSlotStart}
              >
                Save New Slot
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Cancel Appointment Modal */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmCancel}
            className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl w-full max-w-md p-5 space-y-4 text-xs shadow-xl"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-red-700 dark:text-red-400 font-bold text-sm">
                <XCircle className="h-4 w-4 shrink-0" />
                Cancel Appointment {cancelTarget.appointmentId}?
              </div>
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                className="p-1 text-neutral-500 hover:text-neutral-900"
                aria-label="Close cancel modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-neutral-600 dark:text-neutral-300">
              Cancelling this appointment cancels all{' '}
              {cancelTarget.totalServices ?? cancelTarget.serviceItems?.length ?? 1} selected
              service(s) and releases the reserved capacity units (subject to the center&apos;s
              cancellation cutoff policy).
            </p>
            <div>
              <label className="block font-semibold mb-1">Reason for Cancellation (Optional)</label>
              <input
                type="text"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Optional reason"
                className="w-full h-9 px-2.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setCancelTarget(null)}>
                Keep Appointment
              </Button>
              <Button type="submit" variant="primary" loading={cancelSubmitting}>
                Confirm Cancellation
              </Button>
            </div>
          </form>
        </div>
      )}

      <CscReceiptPrintModal
        isOpen={Boolean(receiptPreview)}
        receiptPayload={receiptPreview}
        onClose={() => setReceiptPreview(null)}
      />
    </div>
  );
};
