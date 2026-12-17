import React, { useCallback, useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  FileCheck2,
  Printer,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Ticket,
  User,
} from 'lucide-react';
import {
  appointmentApi,
  AppointmentSlotsResponse,
  PublicAppointmentConfig,
  PublicAppointmentServiceItem,
} from '../services/appointmentApi';
import { AppointmentConfirmationSlip } from '../modules/types';
import { Button } from '../components/Button';
import { ShopLogoContainer } from '../components/PrintLayout';
import {
  formatAppointmentDateDDMMYYYY,
  formatINR,
  formatTimeIST,
  getTodayIsoIST,
} from '../services/formatters';
import { useServicesStore } from '../services/servicesStore';
import { API_SYNC_TOPICS } from '../services/realtimeApiSync';

interface PublicAppointmentBookingPageProps {
  initialMode?: 'book' | 'track';
  initialTrackAppointmentId?: string | null;
  initialTrackToken?: string | null;
  onExitToPortal?: () => void;
}

function addIsoDays(isoDate: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}

function createBookingSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `pub_${crypto.randomUUID()}`;
  }
  return `pub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export const PublicAppointmentBookingPage: React.FC<PublicAppointmentBookingPageProps> = ({
  initialMode = 'book',
  initialTrackAppointmentId = null,
  initialTrackToken = null,
  onExitToPortal,
}) => {
  const [tab, setTab] = useState<'book' | 'track'>(
    initialTrackAppointmentId ? 'track' : initialMode
  );
  const [config, setConfig] = useState<PublicAppointmentConfig | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [configError, setConfigError] = useState<string | null>(null);

  // Booking wizard state
  const [bookingSessionId] = useState<string>(() => createBookingSessionId());
  const [serviceSearch, setServiceSearch] = useState('');
  const [selectedService, setSelectedService] = useState<PublicAppointmentServiceItem | null>(null);

  const [customerName, setCustomerName] = useState('');
  const [fatherOrHusbandName, setFatherOrHusbandName] = useState('');
  const [mobile, setMobile] = useState('');
  const [existingCustomerId, setExistingCustomerId] = useState('');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [remarks, setRemarks] = useState('');

  // Mandatory OTP state
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [maskedMobile, setMaskedMobile] = useState<string>('');
  const [otpInput, setOtpInput] = useState('');
  const [otpSending, setOtpSending] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpSuccessMsg, setOtpSuccessMsg] = useState<string | null>(null);
  const [resendCountdown, setResendCountdown] = useState(0);
  const [bookingToken, setBookingToken] = useState<string | null>(null);
  const [verifiedMobile, setVerifiedMobile] = useState<string | null>(null);

  // Date & slot state
  const [selectedDate, setSelectedDate] = useState('');
  const [slotsData, setSlotsData] = useState<AppointmentSlotsResponse | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [selectedSlotStart, setSelectedSlotStart] = useState<string>('');

  // Submission & Confirmed Slip
  const [bookingSubmitting, setBookingSubmitting] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [confirmedSlip, setConfirmedSlip] = useState<AppointmentConfirmationSlip | null>(null);
  const [confirmedTrackingToken, setConfirmedTrackingToken] = useState<string | null>(null);
  const [slipQrDataUrl, setSlipQrDataUrl] = useState<string>('');
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  // Track Appointment state
  const [trackAppId, setTrackAppId] = useState(initialTrackAppointmentId || '');
  const [trackMobile, setTrackMobile] = useState('');
  const [trackToken, setTrackToken] = useState(initialTrackToken || '');
  const [trackLoading, setTrackLoading] = useState(false);
  const [trackError, setTrackError] = useState<string | null>(null);

  const {
    services: unifiedServices,
    getServiceById: getUnifiedServiceById,
    refreshServices: refreshUnifiedServices,
  } = useServicesStore();

  const loadConfig = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoadingConfig(true);
    }
    setConfigError(null);
    try {
      const cfg = await appointmentApi.getPublicConfig();
      setConfig(cfg);
      setSelectedDate((prev) => prev || cfg.todayIst);
      void refreshUnifiedServices();
    } catch (err) {
      if (!opts?.silent) {
        setConfigError(err instanceof Error ? err.message : 'Unable to load booking portal.');
      }
    } finally {
      if (!opts?.silent) {
        setLoadingConfig(false);
      }
    }
  }, [refreshUnifiedServices]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  // Live catalog / service fee sync across tabs, focus, and periodic background refresh
  useEffect(() => {
    if (typeof window === 'undefined' || confirmedSlip) return;
    const syncEvents = [
      API_SYNC_TOPICS.services,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.serviceRates,
      API_SYNC_TOPICS.appointments,
    ];
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSilentRefresh = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        void loadConfig({ silent: true });
      }, 80);
    };
    const handleVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        scheduleSilentRefresh();
      }
    };
    for (const evt of syncEvents) window.addEventListener(evt, scheduleSilentRefresh);
    window.addEventListener('focus', handleVisibility);
    document.addEventListener('visibilitychange', handleVisibility);
    const poll = setInterval(() => {
      void loadConfig({ silent: true });
    }, 15_000);
    return () => {
      if (syncTimer) clearTimeout(syncTimer);
      clearInterval(poll);
      for (const evt of syncEvents) window.removeEventListener(evt, scheduleSilentRefresh);
      window.removeEventListener('focus', handleVisibility);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [loadConfig, confirmedSlip]);

  // Countdown timer for OTP resend
  useEffect(() => {
    if (resendCountdown <= 0) return;
    const t = setInterval(() => {
      setResendCountdown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [resendCountdown]);

  // Load slots whenever selected date or service changes (independent of OTP status)
  const canSelectSlots = Boolean(
    config && (!config.otpRequired || (bookingToken && verifiedMobile === mobile.replace(/\D/g, '').slice(-10)))
  );

  const loadSlotsForDate = useCallback(async (dateVal: string, serviceId?: string) => {
    if (!dateVal || !/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) return;
    setLoadingSlots(true);
    setSlotsError(null);
    try {
      const data = await appointmentApi.getPublicSlots(dateVal, serviceId);
      setSlotsData(data);
      setSelectedSlotStart((prevSlot) => {
        if (!prevSlot) return '';
        const stillOpen = data.slots.some(
          (s) => s.slotStartTime === prevSlot && s.status === 'AVAILABLE'
        );
        return stillOpen ? prevSlot : '';
      });
    } catch (err) {
      setSlotsError(err instanceof Error ? err.message : 'Unable to load available time slots.');
    } finally {
      setLoadingSlots(false);
    }
  }, []);

  useEffect(() => {
    if (config && selectedDate && /^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
      void loadSlotsForDate(selectedDate, selectedService?.serviceId);
    }
  }, [config, selectedDate, selectedService?.serviceId, loadSlotsForDate]);

  // Auto-track when opened via confirmation QR code
  useEffect(() => {
    if (initialTrackAppointmentId && initialTrackToken) {
      setTab('track');
      setTrackLoading(true);
      appointmentApi
        .trackPublicAppointment({
          appointmentId: initialTrackAppointmentId,
          trackingToken: initialTrackToken,
        })
        .then((res) => {
          setConfirmedSlip(res.slip);
          setConfirmedTrackingToken(initialTrackToken);
        })
        .catch((err) => {
          setTrackError(err instanceof Error ? err.message : 'Unable to verify appointment link.');
        })
        .finally(() => setTrackLoading(false));
    }
  }, [initialTrackAppointmentId, initialTrackToken]);

  // Generate QR preview for confirmation slip
  useEffect(() => {
    if (!confirmedSlip) {
      setSlipQrDataUrl('');
      return;
    }
    const baseUrl =
      typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : '';
    const qrTarget = confirmedSlip.qrPayload.startsWith('http')
      ? confirmedSlip.qrPayload
      : `${baseUrl}${confirmedSlip.qrPayload}`;
    void QRCode.toDataURL(qrTarget, { width: 180, margin: 1 })
      .then((url) => setSlipQrDataUrl(url))
      .catch(() => setSlipQrDataUrl(''));
  }, [confirmedSlip]);

  const mergedConfigServices = useMemo<PublicAppointmentServiceItem[]>(() => {
    const base = config?.services ?? [];
    if (base.length === 0 && unifiedServices.length === 0) return [];
    const mapped = base.map((svc) => {
      const live =
        getUnifiedServiceById(svc.serviceId) ?? getUnifiedServiceById(svc.serviceCode);
      const livePrice = Number(
        live?.price ??
          live?.totalCustomerCharge ??
          svc.price ??
          svc.totalCustomerCharge ??
          svc.customerCharge ??
          0
      );
      if (!live) {
        return {
          ...svc,
          price: livePrice,
          customerCharge: livePrice,
        };
      }
      return {
        ...svc,
        name: live.name || svc.name,
        categoryName: live.categoryName || svc.categoryName,
        price: livePrice,
        totalCustomerCharge: livePrice,
        customerCharge: livePrice,
      };
    });
    return mapped.filter((svc) => {
      const live =
        getUnifiedServiceById(svc.serviceId) ?? getUnifiedServiceById(svc.serviceCode);
      return live ? live.active && live.appointmentBookingEnabled !== false : true;
    });
  }, [config, unifiedServices, getUnifiedServiceById]);

  const resolvedSelectedService = useMemo<PublicAppointmentServiceItem | null>(() => {
    if (!selectedService) return null;
    const fromMerged = mergedConfigServices.find(
      (s) => s.serviceId === selectedService.serviceId
    );
    if (fromMerged) return fromMerged;
    const live =
      getUnifiedServiceById(selectedService.serviceId) ??
      getUnifiedServiceById(selectedService.serviceCode);
    const livePrice = Number(
      live?.price ??
        live?.totalCustomerCharge ??
        selectedService.price ??
        selectedService.totalCustomerCharge ??
        selectedService.customerCharge ??
        0
    );
    if (!live) {
      return {
        ...selectedService,
        price: livePrice,
        customerCharge: livePrice,
      };
    }
    return {
      ...selectedService,
      name: live.name || selectedService.name,
      categoryName: live.categoryName || selectedService.categoryName,
      price: livePrice,
      totalCustomerCharge: livePrice,
      customerCharge: livePrice,
    };
  }, [selectedService, mergedConfigServices, getUnifiedServiceById]);

  const filteredServices = useMemo(() => {
    const q = serviceSearch.trim().toLowerCase();
    if (!q) return mergedConfigServices.slice(0, 60);
    return mergedConfigServices
      .filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.serviceCode.toLowerCase().includes(q) ||
          s.categoryName.toLowerCase().includes(q)
      )
      .slice(0, 60);
  }, [mergedConfigServices, serviceSearch]);

  const cleanMobile10 = mobile.replace(/\D/g, '').slice(-10);
  const isOtpVerifiedForCurrentMobile = Boolean(
    bookingToken && verifiedMobile && verifiedMobile === cleanMobile10
  );

  const handleMobileChange = (val: string) => {
    const digits = val.replace(/\D/g, '').slice(0, 10);
    setMobile(digits);
    if (verifiedMobile && verifiedMobile !== digits) {
      setBookingToken(null);
      setVerifiedMobile(null);
      setChallengeId(null);
      setOtpInput('');
      setOtpSuccessMsg(null);
    }
  };

  const handleSendOtp = async () => {
    setOtpError(null);
    setOtpSuccessMsg(null);
    if (!selectedService) {
      setOtpError('Please select a service first.');
      return;
    }
    if (!/^[6-9]\d{9}$/.test(cleanMobile10)) {
      setOtpError('Enter a valid 10-digit Indian mobile number.');
      return;
    }
    setOtpSending(true);
    try {
      const res = await appointmentApi.sendPublicOtp({
        mobile: cleanMobile10,
        serviceId: selectedService.serviceId,
        bookingSessionId,
      });
      setChallengeId(res.challengeId);
      setMaskedMobile(res.maskedMobile);
      setResendCountdown(res.resendAfterSeconds || 45);
      setOtpSuccessMsg(`OTP sent via SMS to ${res.maskedMobile}. Valid for 5 minutes.`);
    } catch (err) {
      setOtpError(err instanceof Error ? err.message : 'Failed to send SMS OTP.');
    } finally {
      setOtpSending(false);
    }
  };

  const handleVerifyOtp = async () => {
    setOtpError(null);
    if (!challengeId) {
      setOtpError('Request an OTP first.');
      return;
    }
    if (!/^\d{6}$/.test(otpInput.trim())) {
      setOtpError('Enter the 6-digit OTP received via SMS.');
      return;
    }
    setOtpVerifying(true);
    try {
      const res = await appointmentApi.verifyPublicOtp({
        challengeId,
        mobile: cleanMobile10,
        otp: otpInput.trim(),
        bookingSessionId,
      });
      setBookingToken(res.bookingToken);
      setVerifiedMobile(res.mobile);
      setOtpSuccessMsg('Mobile number verified. Select your preferred date and 15-minute slot below.');
    } catch (err) {
      setOtpError(err instanceof Error ? err.message : 'OTP verification failed.');
    } finally {
      setOtpVerifying(false);
    }
  };

  const minDate = config?.todayIst || getTodayIsoIST();
  const effectiveAdvanceDays = Math.max(
    1,
    Number(
      selectedService?.appointmentSettings?.advanceBookingDays ??
        config?.advanceBookingDays ??
        7
    )
  );
  const maxDate = config ? addIsoDays(minDate, effectiveAdvanceDays) : '';

  const handleBookAppointment = async (e: React.FormEvent) => {
    e.preventDefault();
    setBookingError(null);

    if (!selectedService) {
      setBookingError('Please select a service.');
      return;
    }
    if (customerName.trim().length < 2) {
      setBookingError('Enter applicant full name.');
      return;
    }
    if (config?.otpRequired && (!bookingToken || !isOtpVerifiedForCurrentMobile)) {
      setBookingError('Complete mandatory mobile OTP verification first.');
      return;
    }
    if (!selectedDate || !/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
      setBookingError('Please select a valid appointment date (Asia/Kolkata IST).');
      return;
    }
    if (minDate && selectedDate < minDate) {
      setBookingError('Cannot book appointments for past dates. Select today or a future date.');
      return;
    }
    if (!selectedSlotStart) {
      setBookingError('Please select an available time slot.');
      return;
    }

    setBookingSubmitting(true);
    try {
      const res = await appointmentApi.bookPublicAppointment({
        serviceId: selectedService.serviceId,
        customerName: customerName.trim(),
        fatherOrHusbandName: fatherOrHusbandName.trim() || undefined,
        mobile: cleanMobile10,
        existingCustomerId: existingCustomerId.trim() || undefined,
        referenceNumber: referenceNumber.trim() || undefined,
        remarks: remarks.trim() || undefined,
        appointmentDate: selectedDate,
        slotStartTime: selectedSlotStart,
        bookingSessionId,
        bookingToken: bookingToken || '',
      });
      setConfirmedSlip(res.slip);
      setConfirmedTrackingToken(res.trackingToken);
    } catch (err) {
      setBookingError(err instanceof Error ? err.message : 'Appointment booking failed.');
      if (selectedDate) {
        void loadSlotsForDate(selectedDate, selectedService.serviceId);
      }
    } finally {
      setBookingSubmitting(false);
    }
  };

  const handleTrackLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    setTrackError(null);
    if (!trackAppId.trim()) {
      setTrackError('Enter your Appointment ID (e.g. MAP-2026-27-000001).');
      return;
    }
    if (!trackMobile.trim() && !trackToken.trim()) {
      setTrackError('Enter your registered 10-digit mobile number.');
      return;
    }
    setTrackLoading(true);
    try {
      const res = await appointmentApi.trackPublicAppointment({
        appointmentId: trackAppId.trim().toUpperCase(),
        mobile: trackMobile.trim() || undefined,
        trackingToken: trackToken.trim() || undefined,
      });
      setConfirmedSlip(res.slip);
      setConfirmedTrackingToken(trackToken.trim() || null);
    } catch (err) {
      setTrackError(err instanceof Error ? err.message : 'Unable to locate appointment.');
    } finally {
      setTrackLoading(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!confirmedSlip) return;
    setDownloadingPdf(true);
    try {
      await appointmentApi.downloadPublicSlipPdf({
        appointmentId: confirmedSlip.appointmentId,
        mobile: confirmedTrackingToken ? undefined : confirmedSlip.mobile,
        trackingToken: confirmedTrackingToken || undefined,
      });
    } catch (err) {
      setBookingError(err instanceof Error ? err.message : 'PDF download failed.');
    } finally {
      setDownloadingPdf(false);
    }
  };

  const resetForAnotherBooking = () => {
    setConfirmedSlip(null);
    setConfirmedTrackingToken(null);
    setSelectedSlotStart('');
    setBookingToken(null);
    setVerifiedMobile(null);
    setChallengeId(null);
    setOtpInput('');
    setOtpSuccessMsg(null);
    setOtpError(null);
    setBookingError(null);
    setTab('book');
    void refreshUnifiedServices();
  };

  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-950 flex flex-col">
      {/* Top Official Header */}
      <header className="bg-white border-b border-neutral-200 print:hidden">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <ShopLogoContainer
              logoUrl={config?.company.logoUrl}
              alt={config?.company.companyName || 'MUN COMPUTER'}
              sizeClass="h-12 w-16"
            />
            <div className="min-w-0">
              <div className="text-base sm:text-lg font-bold tracking-tight text-neutral-950 truncate">
                {config?.company.companyName || 'MUN COMPUTER'}
              </div>
              <div className="text-xs text-neutral-600 truncate">
                Online Service Appointment &amp; Queue Token Booking
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <button
              type="button"
              onClick={() => {
                setConfirmedSlip(null);
                setTab('book');
              }}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap ${
                tab === 'book'
                  ? 'bg-neutral-950 text-white border-neutral-950'
                  : 'bg-white text-neutral-700 border-neutral-300 hover:bg-neutral-50'
              }`}
            >
              Book Appointment
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmedSlip(null);
                setTab('track');
              }}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap ${
                tab === 'track'
                  ? 'bg-neutral-950 text-white border-neutral-950'
                  : 'bg-white text-neutral-700 border-neutral-300 hover:bg-neutral-50'
              }`}
            >
              Track &amp; Print Slip
            </button>
            {onExitToPortal && (
              <button
                type="button"
                onClick={onExitToPortal}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-neutral-600 hover:text-neutral-950 whitespace-nowrap"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Staff Login
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8">
        {loadingConfig ? (
          <div className="bg-white border border-neutral-200 rounded-xl p-8 text-center text-sm text-neutral-500">
            Loading MUN COMPUTER appointment desk configuration...
          </div>
        ) : configError ? (
          <div className="bg-white border border-red-200 rounded-xl p-6 text-center space-y-3">
            <AlertCircle className="h-8 w-8 text-red-600 mx-auto" />
            <div className="text-sm font-semibold text-neutral-900">{configError}</div>
            <Button variant="outline" size="sm" onClick={() => void loadConfig()} icon={<RefreshCw className="h-3.5 w-3.5" />}>
              Retry
            </Button>
          </div>
        ) : confirmedSlip ? (
          /* CONFIRMED PRINTABLE SLIP VIEW */
          <div className="space-y-4">
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="h-5 w-5 text-emerald-700 shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-bold text-emerald-950">
                    Appointment {confirmedSlip.status} ({confirmedSlip.appointmentId})
                  </div>
                  <div className="text-xs text-emerald-800">
                    Queue Token <span className="font-mono font-bold">{confirmedSlip.tokenNumber}</span> is ready for {formatAppointmentDateDDMMYYYY(confirmedSlip.appointmentDate)} · {formatTimeIST(confirmedSlip.slotStartTime)}.
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => window.print()}
                  icon={<Printer className="h-3.5 w-3.5" />}
                >
                  Print Slip
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={downloadingPdf}
                  onClick={handleDownloadPdf}
                  icon={<Download className="h-3.5 w-3.5" />}
                >
                  Download PDF
                </Button>
                <Button variant="outline" size="sm" onClick={resetForAnotherBooking}>
                  Book Another
                </Button>
              </div>
            </div>

            {/* Printable A4 Appointment Slip */}
            <section className="bg-white border border-neutral-300 rounded-xl p-6 sm:p-8 shadow-sm print:shadow-none print:border-neutral-900">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b-2 border-neutral-950 pb-4">
                <div className="flex items-start gap-3.5">
                  <ShopLogoContainer
                    logoUrl={confirmedSlip.company.logoUrl}
                    alt={confirmedSlip.company.companyName}
                  />
                  <div>
                    <h1 className="text-lg font-bold tracking-tight uppercase text-neutral-950">
                      {confirmedSlip.company.companyName}
                    </h1>
                    {confirmedSlip.company.fullAddress && (
                      <p className="text-xs text-neutral-700 mt-0.5">{confirmedSlip.company.fullAddress}</p>
                    )}
                    <p className="text-xs font-mono text-neutral-700 mt-0.5">
                      {confirmedSlip.company.mobile ? `Mob: ${confirmedSlip.company.mobile}` : ''}
                      {confirmedSlip.company.email ? ` · Email: ${confirmedSlip.company.email}` : ''}
                    </p>
                  </div>
                </div>
                <div className="sm:text-right">
                  <div className="text-xs font-bold uppercase tracking-wider text-neutral-700">
                    Appointment Confirmation Slip
                  </div>
                  <div className="text-base font-mono font-bold text-neutral-950 mt-0.5">
                    {confirmedSlip.appointmentId}
                  </div>
                  <div className="inline-block mt-1 px-2.5 py-0.5 text-[11px] font-bold uppercase rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                    {confirmedSlip.status}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 my-5 p-4 rounded-lg bg-neutral-50 border border-neutral-200">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
                    Daily Queue Token
                  </div>
                  <div className="text-2xl font-mono font-bold text-blue-900 mt-0.5 tabular-nums">
                    {confirmedSlip.tokenNumber}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
                    Appointment Date (IST)
                  </div>
                  <div className="text-base font-bold text-neutral-950 mt-0.5 tabular-nums">
                    {formatAppointmentDateDDMMYYYY(confirmedSlip.appointmentDate)}
                  </div>
                  <div className="text-xs text-neutral-600">{confirmedSlip.bookingSource}</div>
                </div>
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
                    Scheduled Time (IST)
                  </div>
                  <div className="text-base font-bold text-neutral-950 mt-0.5 tabular-nums">
                    {formatTimeIST(confirmedSlip.slotStartTime)} ({confirmedSlip.slotLabel})
                  </div>
                  <div className="text-xs text-neutral-600">
                    {confirmedSlip.slotDurationMinutes} mins ({confirmedSlip.confirmationMode} confirmation)
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-6 items-start">
                <div className="md:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-2.5 rounded border border-neutral-200">
                    <div className="text-neutral-500 font-medium">Applicant Name</div>
                    <div className="font-semibold text-neutral-950 mt-0.5">{confirmedSlip.customerName}</div>
                  </div>
                  <div className="p-2.5 rounded border border-neutral-200">
                    <div className="text-neutral-500 font-medium">Mobile Number</div>
                    <div className="font-mono font-semibold text-neutral-950 mt-0.5">{confirmedSlip.mobile}</div>
                  </div>
                  <div className="p-2.5 rounded border border-neutral-200 sm:col-span-2">
                    <div className="text-neutral-500 font-medium">Service Selected</div>
                    <div className="font-semibold text-neutral-950 mt-0.5">
                      {confirmedSlip.serviceName}{' '}
                      <span className="font-mono text-neutral-500">({confirmedSlip.serviceCode})</span>
                    </div>
                  </div>
                  {confirmedSlip.fatherOrHusbandName && (
                    <div className="p-2.5 rounded border border-neutral-200">
                      <div className="text-neutral-500 font-medium">Father / Husband Name</div>
                      <div className="font-semibold text-neutral-950 mt-0.5">
                        {confirmedSlip.fatherOrHusbandName}
                      </div>
                    </div>
                  )}
                  <div className="p-2.5 rounded border border-neutral-200">
                    <div className="text-neutral-500 font-medium">Estimated Fee</div>
                    <div className="font-mono font-semibold text-neutral-950 mt-0.5 tabular-nums">
                      {formatINR(confirmedSlip.estimatedCharge)}
                    </div>
                  </div>
                  {confirmedSlip.existingCustomerId && (
                    <div className="p-2.5 rounded border border-neutral-200">
                      <div className="text-neutral-500 font-medium">Customer ID</div>
                      <div className="font-mono font-semibold text-neutral-950 mt-0.5">
                        {confirmedSlip.existingCustomerId}
                      </div>
                    </div>
                  )}
                  {confirmedSlip.referenceNumber && (
                    <div className="p-2.5 rounded border border-neutral-200">
                      <div className="text-neutral-500 font-medium">Customer REF NO</div>
                      <div className="font-mono font-semibold text-neutral-950 mt-0.5">
                        {confirmedSlip.referenceNumber}
                      </div>
                    </div>
                  )}
                  <div className="p-2.5 rounded border border-neutral-200">
                    <div className="text-neutral-500 font-medium">Counter / Desk</div>
                    <div className="font-semibold text-neutral-950 mt-0.5">
                      {confirmedSlip.assignedCounterCode}
                    </div>
                  </div>
                </div>

                <div className="border border-neutral-200 rounded-lg p-4 text-center space-y-2 bg-white">
                  {slipQrDataUrl ? (
                    <img
                      src={slipQrDataUrl}
                      alt={`QR Code for ${confirmedSlip.appointmentId}`}
                      className="h-36 w-36 mx-auto"
                    />
                  ) : (
                    <div className="h-36 w-36 mx-auto bg-neutral-100 rounded flex items-center justify-center text-xs text-neutral-400">
                      QR Loading...
                    </div>
                  )}
                  <div className="text-[11px] font-bold uppercase tracking-wider text-neutral-800">
                    Scan to Verify Slip
                  </div>
                  <div className="text-[11px] font-mono text-neutral-500">{confirmedSlip.appointmentId}</div>
                </div>
              </div>

              <div className="mt-6 pt-4 border-t border-neutral-200">
                <div className="text-xs font-bold text-neutral-900 mb-2">Visitor Guidelines</div>
                <ul className="space-y-1 text-xs text-neutral-700 list-disc pl-5">
                  {confirmedSlip.instructions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            </section>
          </div>
        ) : tab === 'track' ? (
          /* PUBLIC TRACK & DOWNLOAD SLIP */
          <div className="max-w-lg mx-auto bg-white border border-neutral-200 rounded-xl p-6 shadow-sm space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-bold text-neutral-950">Track Appointment &amp; Download Slip</h2>
              <p className="text-xs text-neutral-600">
                Enter your Appointment ID and registered 10-digit mobile number to view your confirmed schedule and download the PDF slip.
              </p>
            </div>

            {trackError && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{trackError}</span>
              </div>
            )}

            <form onSubmit={handleTrackLookup} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-neutral-800 mb-1">
                  Appointment ID
                </label>
                <input
                  type="text"
                  required
                  value={trackAppId}
                  onChange={(e) => setTrackAppId(e.target.value.toUpperCase())}
                  placeholder="e.g. MAP-2026-27-000001"
                  className="w-full h-10 px-3 text-sm font-mono bg-white border border-neutral-300 rounded-lg focus:outline-none focus:border-blue-800"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-neutral-800 mb-1">
                  Registered Mobile Number (10 digits)
                </label>
                <input
                  type="tel"
                  inputMode="numeric"
                  value={trackMobile}
                  onChange={(e) => setTrackMobile(e.target.value.replace(/\D/g, '').slice(0, 10))}
                  placeholder="10-digit mobile number"
                  className="w-full h-10 px-3 text-sm font-mono bg-white border border-neutral-300 rounded-lg focus:outline-none focus:border-blue-800"
                />
              </div>
              <Button
                type="submit"
                variant="primary"
                className="w-full justify-center"
                loading={trackLoading}
                icon={<Ticket className="h-4 w-4" />}
              >
                View Appointment Slip
              </Button>
            </form>
          </div>
        ) : !config?.publicBookingEnabled ? (
          <div className="max-w-xl mx-auto bg-white border border-amber-200 rounded-xl p-6 text-center space-y-3">
            <AlertCircle className="h-9 w-9 text-amber-600 mx-auto" />
            <h2 className="text-base font-bold text-neutral-950">
              Online Appointment Booking Is Temporarily Paused
            </h2>
            <p className="text-xs text-neutral-600 leading-relaxed">
              The center administrator has temporarily disabled public self-service slot booking.
              Please contact {config?.company.companyName || 'MUN COMPUTER'} at{' '}
              <span className="font-mono font-semibold">{config?.company.mobile || 'the counter'}</span>{' '}
              or switch to &ldquo;Track &amp; Print Slip&rdquo; for existing bookings.
            </p>
          </div>
        ) : (
          /* PUBLIC APPOINTMENT BOOKING FORM */
          <form onSubmit={handleBookAppointment} className="space-y-6">
            {/* Step 1: Service Selection */}
            <section className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-neutral-950">
                    1. Select Required Service
                  </h2>
                </div>
                <div className="relative w-full sm:w-72">
                  <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={serviceSearch}
                    onChange={(e) => setServiceSearch(e.target.value)}
                    placeholder="Search service name or code..."
                    className="w-full h-9 pl-8 pr-3 text-xs bg-white border border-neutral-300 rounded-lg focus:outline-none focus:border-blue-800"
                  />
                </div>
              </div>

              {resolvedSelectedService ? (
                <div className="p-3.5 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-blue-950">{resolvedSelectedService.name}</div>
                    <div className="text-[11px] text-blue-800 font-mono mt-0.5">
                      {resolvedSelectedService.serviceCode} · {resolvedSelectedService.categoryName} · Est. Fee:{' '}
                      {formatINR(resolvedSelectedService.price ?? resolvedSelectedService.customerCharge)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedService(null)}
                    className="text-xs font-semibold text-blue-900 underline shrink-0"
                  >
                    Change Service
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-72 overflow-y-auto pr-1">
                  {filteredServices.map((svc) => (
                    <button
                      key={svc.serviceId}
                      type="button"
                      onClick={() => setSelectedService(svc)}
                      className="text-left p-3 rounded-lg border border-neutral-200 hover:border-blue-700 hover:bg-blue-50/40 transition-colors"
                    >
                      <div className="text-xs font-semibold text-neutral-950 line-clamp-2">
                        {svc.name}
                      </div>
                      <div className="mt-1.5 flex items-center justify-between text-[11px] text-neutral-600">
                        <span className="truncate font-mono">{svc.serviceCode} · {svc.categoryName}</span>
                        <span className="font-mono font-bold text-neutral-900 shrink-0 ml-2 tabular-nums">
                          {formatINR(svc.price ?? svc.customerCharge)}
                        </span>
                      </div>
                    </button>
                  ))}
                  {filteredServices.length === 0 && (
                    <div className="col-span-full text-center py-6 text-xs text-neutral-500">
                      No matching active services found.
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Step 2: Citizen Details + Mandatory Mobile OTP */}
            <section className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
              <div>
                <h2 className="text-sm font-bold text-neutral-950 flex items-center gap-2">
                  <User className="h-4 w-4 text-blue-800" />
                  2. Applicant Details &amp; Mobile OTP Verification
                </h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-neutral-800 mb-1">
                    Applicant Full Name <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Enter full name as per Aadhaar / ID"
                    className="w-full h-9 px-3 text-xs bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-neutral-800 mb-1">
                    Father / Husband Name (Optional)
                  </label>
                  <input
                    type="text"
                    value={fatherOrHusbandName}
                    onChange={(e) => setFatherOrHusbandName(e.target.value)}
                    placeholder="Father or spouse full name"
                    className="w-full h-9 px-3 text-xs bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-neutral-800 mb-1">
                    Existing Customer ID (Optional)
                  </label>
                  <input
                    type="text"
                    value={existingCustomerId}
                    onChange={(e) => setExistingCustomerId(e.target.value)}
                    placeholder="e.g. MCC-2026-27-000001"
                    className="w-full h-9 px-3 text-xs font-mono bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-neutral-800 mb-1">
                    Application / Claim Reference No (Optional)
                  </label>
                  <input
                    type="text"
                    value={referenceNumber}
                    onChange={(e) => setReferenceNumber(e.target.value)}
                    placeholder="Existing application or portal reference"
                    className="w-full h-9 px-3 text-xs font-mono bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-neutral-800 mb-1">
                    Remarks / Purpose Note (Optional)
                  </label>
                  <input
                    type="text"
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="Any brief note about required documents or work"
                    className="w-full h-9 px-3 text-xs bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                  />
                </div>
              </div>

              {/* Mandatory OTP Verification Card */}
              <div className="p-4 rounded-lg bg-neutral-50 border border-neutral-200 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                  <div className="flex-1">
                    <label className="block text-xs font-semibold text-neutral-800 mb-1">
                      Mobile Number (10 digits) <span className="text-red-600">*</span>
                    </label>
                    <div className="relative">
                      <Smartphone className="h-3.5 w-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="tel"
                        inputMode="numeric"
                        required
                        value={mobile}
                        onChange={(e) => handleMobileChange(e.target.value)}
                        placeholder="Enter 10-digit mobile number"
                        className="w-full h-9 pl-8 pr-3 text-xs font-mono bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                      />
                    </div>
                  </div>
                  {config.otpRequired && (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={otpSending}
                      disabled={resendCountdown > 0 || !selectedService || cleanMobile10.length !== 10}
                      onClick={handleSendOtp}
                    >
                      {resendCountdown > 0
                        ? `Resend OTP (${resendCountdown}s)`
                        : challengeId
                          ? 'Resend OTP'
                          : 'Send 6-Digit OTP'}
                    </Button>
                  )}
                </div>

                {config.otpRequired && challengeId && !isOtpVerifiedForCurrentMobile && (
                  <div className="flex flex-col sm:flex-row sm:items-end gap-3 pt-1">
                    <div className="flex-1 max-w-xs">
                      <label className="block text-xs font-semibold text-neutral-800 mb-1">
                        Enter 6-Digit SMS OTP {maskedMobile ? `(${maskedMobile})` : ''}
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={otpInput}
                        onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="6-digit code"
                        className="w-full h-9 px-3 text-sm font-mono tracking-widest bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                      />
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={otpVerifying}
                      disabled={otpInput.length !== 6}
                      onClick={handleVerifyOtp}
                    >
                      Verify OTP
                    </Button>
                  </div>
                )}

                {otpError && (
                  <div className="p-2.5 rounded bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{otpError}</span>
                  </div>
                )}
                {otpSuccessMsg && (
                  <div className="p-2.5 rounded bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{otpSuccessMsg}</span>
                  </div>
                )}
              </div>
            </section>

            {/* Step 3: Date & IST Slot Selection */}
            <section className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-neutral-950 flex items-center gap-2">
                    <Calendar className="h-4 w-4 text-blue-800" />
                    3. Select Date &amp; Time Slot (Asia/Kolkata IST)
                  </h2>
                  <p className="text-[11px] text-neutral-500 mt-0.5">
                    Choose today or an upcoming working date ({slotsData?.startTimeDisplay || config?.startTimeDisplay || '09:30 AM'} – {slotsData?.endTimeDisplay || config?.endTimeDisplay || '04:00 PM'} IST) to view live available slots.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    aria-label="Appointment Date (Asia/Kolkata IST)"
                    min={minDate}
                    max={maxDate || undefined}
                    value={selectedDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      setSelectedDate(nextDate);
                      setSelectedSlotStart('');
                      if (!nextDate) {
                        setSlotsData(null);
                        setSlotsError(null);
                      }
                    }}
                    className="h-9 px-3 text-xs font-mono bg-white border border-neutral-300 rounded-md focus:outline-none focus:border-blue-800"
                  />
                  {selectedDate && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      loading={loadingSlots}
                      onClick={() => void loadSlotsForDate(selectedDate, selectedService?.serviceId)}
                      icon={<RefreshCw className="h-3.5 w-3.5" />}
                    >
                      Refresh
                    </Button>
                  )}
                </div>
              </div>

              {loadingSlots && (
                <div className="p-6 text-center text-xs text-neutral-500">
                  Checking real-time slot availability for {formatAppointmentDateDDMMYYYY(selectedDate)}...
                </div>
              )}

              {!loadingSlots && slotsError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {slotsError}
                </div>
              )}

              {!loadingSlots && slotsData && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs px-3 py-2 rounded-md bg-neutral-50 border border-neutral-200">
                    <span>
                      Remaining Daily Capacity ({formatAppointmentDateDDMMYYYY(slotsData.date)}):{' '}
                      <strong className="font-mono tabular-nums text-neutral-950">
                        {slotsData.remainingCapacity} / {slotsData.dailyCapacity}
                      </strong>
                    </span>
                    <span className="text-neutral-600">
                      {slotsData.isPastDate
                        ? 'Past date — select today or a future date.'
                        : !slotsData.isWithinWindow
                          ? `Outside advance window (book within ${effectiveAdvanceDays} day${effectiveAdvanceDays === 1 ? '' : 's'}).`
                          : !slotsData.isWorkingDay || slotsData.isClosed
                            ? slotsData.closedReason || 'Center is closed on this date.'
                            : !slotsData.bookingEnabled
                              ? 'Online booking is paused for this service.'
                              : slotsData.remainingCapacity === 0
                                ? 'Daily limit full — please pick another date.'
                                : `${slotsData.slots.filter((s) => s.status === 'AVAILABLE').length} slots open`}
                    </span>
                  </div>

                  {(!slotsData.isWorkingDay ||
                    slotsData.isClosed ||
                    !slotsData.isWithinWindow ||
                    slotsData.isPastDate ||
                    slotsData.remainingCapacity === 0) &&
                    slotsData.nextAvailableWorkingDate && (
                      <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950">
                        <span>
                          Next available date:{' '}
                          <strong className="font-mono">
                            {formatAppointmentDateDDMMYYYY(slotsData.nextAvailableWorkingDate)}
                          </strong>
                          {slotsData.nextAvailableSlot ? ` (${slotsData.nextAvailableSlot})` : ''}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setSelectedDate(slotsData.nextAvailableWorkingDate!);
                            setSelectedSlotStart('');
                          }}
                        >
                          Switch to {formatAppointmentDateDDMMYYYY(slotsData.nextAvailableWorkingDate)}
                        </Button>
                      </div>
                    )}

                  {!slotsData.isPastDate &&
                    slotsData.isWithinWindow &&
                    slotsData.isWorkingDay &&
                    !slotsData.isClosed &&
                    slotsData.bookingEnabled !== false &&
                    slotsData.remainingCapacity > 0 && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2">
                        {slotsData.slots.map((slot) => {
                          const isSelected = selectedSlotStart === slot.slotStartTime;
                          const isAvailable = slot.status === 'AVAILABLE';
                          return (
                            <button
                              key={slot.slotStartTime}
                              type="button"
                              disabled={!isAvailable}
                              onClick={() => setSelectedSlotStart(slot.slotStartTime)}
                              className={`px-2.5 py-2 rounded-md border text-xs font-mono tabular-nums transition-colors ${
                                isSelected
                                  ? 'bg-blue-800 text-white border-blue-900 font-bold'
                                  : isAvailable
                                    ? 'bg-white text-neutral-900 border-neutral-300 hover:border-blue-700 hover:bg-blue-50'
                                    : 'bg-neutral-100 text-neutral-400 border-neutral-200 cursor-not-allowed line-through'
                              }`}
                              title={
                                slot.status === 'PAST'
                                  ? 'Past time in IST'
                                  : slot.status === 'BOOKED'
                                    ? 'Already booked'
                                    : `${formatTimeIST(slot.slotStartTime)} (${slot.label})`
                              }
                            >
                              {formatTimeIST(slot.slotStartTime)}
                            </button>
                          );
                        })}
                      </div>
                    )}
                </div>
              )}
            </section>

            {/* Step 4: Submit */}
            {bookingError && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{bookingError}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white border border-neutral-200 rounded-xl p-4">
              <div className="text-xs text-neutral-600">
                {config?.otpRequired && !canSelectSlots ? (
                  <span className="inline-flex items-center gap-1.5 text-amber-800 font-medium">
                    <ShieldCheck className="h-4 w-4 text-amber-600 shrink-0" />
                    Complete 6-digit mobile OTP verification in Step 2 to enable confirmation.
                  </span>
                ) : selectedDate && selectedSlotStart ? (
                  <span className="inline-flex items-center gap-1.5 text-emerald-800 font-medium">
                    <Clock className="h-4 w-4 text-emerald-600 shrink-0" />
                    Selected: {formatAppointmentDateDDMMYYYY(selectedDate)} · {formatTimeIST(selectedSlotStart)}
                  </span>
                ) : (
                  <span>Select a service, date, and available time slot to confirm.</span>
                )}
              </div>
              <Button
                type="submit"
                variant="primary"
                loading={bookingSubmitting}
                disabled={
                  !selectedService ||
                  !canSelectSlots ||
                  !selectedDate ||
                  !selectedSlotStart ||
                  customerName.trim().length < 2
                }
                icon={<CheckCircle2 className="h-4 w-4" />}
              >
                Confirm Appointment
              </Button>
            </div>
          </form>
        )}
      </main>
    </div>
  );
};
