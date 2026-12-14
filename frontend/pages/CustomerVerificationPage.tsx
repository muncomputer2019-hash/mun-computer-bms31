import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  MapPin,
  Phone,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  User,
  Users,
} from 'lucide-react';
import { BRAND } from '../assets/brand';
import { BrandLogo } from '../components/BrandLogo';
import { Button } from '../components/Button';
import {
  buildCustomerAddressDisplay,
  IdVerificationBadgeLabel,
  resolveCustomerVerificationStatus,
} from '../components/CustomerIdCard';
import { getAuthToken, resolveApiUrl } from '../services/authTokenStorage';
import { formatDateIST } from '../services/formatters';
import { loadCachedCustomers } from '../services/customerLocalCache';
import { isSafeRemotePhotoUrl, resolveCustomerPhotoCandidate } from '../utils/customerValidation';

export interface PublicVerifiedCustomerPayload {
  customerId: string;
  referenceNo?: string | null;
  fullName?: string | null;
  fatherOrHusbandName?: string | null;
  maskedMobile?: string | null;
  village?: string | null;
  district?: string | null;
  pinCode?: string | null;
  addressDisplay?: string | null;
  issuedDate: string;
  accountStatus: string;
  verificationStatus: string;
  verificationBadge: IdVerificationBadgeLabel;
  mobileOtpVerifiedAt: string | null;
  photoNicVerified?: boolean;
  photoNicVerifiedAt?: string | null;
  photoUrl?: string | null;
  requiresVerification?: boolean;
}

interface CustomerVerificationPageProps {
  customerId: string;
  isAuthenticatedSession?: boolean;
  onExit: () => void;
}

function maskMobileClient(mobile?: string): string {
  const digits = String(mobile || '').replace(/[^\d]/g, '').slice(-10);
  if (digits.length < 4) return '—';
  return `+91 ••••••${digits.slice(-4)}`;
}

export const CustomerVerificationPage: React.FC<CustomerVerificationPageProps> = ({
  customerId,
  isAuthenticatedSession = false,
  onExit,
}) => {
  const [queryId, setQueryId] = useState(customerId);
  const [activeId, setActiveId] = useState(customerId);
  const [loading, setLoading] = useState(true);
  const [record, setRecord] = useState<PublicVerifiedCustomerPayload | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [photoFailed, setPhotoFailed] = useState(false);
  const [mobileChallenge, setMobileChallenge] = useState('');
  const [revealingMobile, setRevealingMobile] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);

  useEffect(() => {
    setQueryId(customerId);
    setActiveId(customerId);
    setMobileChallenge('');
    setRevealError(null);
  }, [customerId]);

  const fetchVerification = useCallback(
    async (targetId: string, opts?: { silent?: boolean; mobile?: string }) => {
      const cleanId = String(targetId || '').trim();
      if (!cleanId) {
        setRecord(null);
        setErrorMsg('Enter a valid Customer ID (e.g., MCC-2026-27-000105).');
        setLoading(false);
        return;
      }

      if (!opts?.silent) {
        setLoading(true);
        setErrorMsg(null);
        setPhotoFailed(false);
      }

      try {
        const searchParams =
          typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
        const sigParam = searchParams?.get('sig')?.trim() || '';
        const queryMobile = String(opts?.mobile || searchParams?.get('mobile') || '').replace(/[^\d]/g, '').slice(-10);

        const q = new URLSearchParams();
        if (sigParam) q.set('sig', sigParam);
        if (queryMobile.length === 10) q.set('mobile', queryMobile);
        const qs = q.toString();

        const authToken = getAuthToken();
        const res = await fetch(
          resolveApiUrl(`/api/public/customers/verify/${encodeURIComponent(cleanId)}${qs ? `?${qs}` : ''}`),
          {
            method: 'GET',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            },
            cache: 'no-store',
          }
        );
        const body = (await res.json().catch(() => null)) as {
          success?: boolean;
          message?: string;
          data?: PublicVerifiedCustomerPayload | null;
        } | null;

        if (res.ok && body?.success && body.data) {
          const verifiedBadge = resolveCustomerVerificationStatus(
            body.data.verificationStatus,
            body.data.mobileOtpVerifiedAt
          );
          setPhotoFailed(false);
          setErrorMsg(null);
          setRecord({
            ...body.data,
            verificationBadge: verifiedBadge,
          });
          setLoading(false);
          return;
        }

        // Optional local cache lookup ONLY when already an authenticated non-customer operator session
        if (isAuthenticatedSession) {
          const cached = loadCachedCustomers().find(
            (c) => c.customerId.toLowerCase() === cleanId.toLowerCase() && !c.deletedAt && !c.isArchived
          );
          if (cached) {
            const resolvedPhoto = resolveCustomerPhotoCandidate(cached);
            const badge = resolveCustomerVerificationStatus(
              cached.verificationStatus,
              cached.mobileOtpVerifiedAt
            );
            setPhotoFailed(false);
            setErrorMsg(null);
            setRecord({
              customerId: cached.customerId,
              referenceNo:
                cached.referenceNo || `MCR-${cached.customerId.replace(/^MCC-/, '')}`,
              fullName: cached.fullName || cached.name || 'Customer',
              fatherOrHusbandName: cached.fatherOrHusbandName || '',
              maskedMobile: maskMobileClient(cached.mobile),
              village: cached.village || '',
              district: cached.district || '',
              pinCode: cached.pinCode || '',
              addressDisplay: buildCustomerAddressDisplay(cached),
              issuedDate: cached.createdAt || '',
              accountStatus: cached.status || 'Active',
              verificationStatus: cached.verificationStatus || 'Unverified',
              verificationBadge: badge,
              mobileOtpVerifiedAt: cached.mobileOtpVerifiedAt ?? null,
              photoNicVerified: Boolean(
                cached.photoNicVerified ?? (resolvedPhoto && isSafeRemotePhotoUrl(resolvedPhoto))
              ),
              photoNicVerifiedAt: cached.photoNicVerifiedAt ?? null,
              photoUrl: resolvedPhoto && isSafeRemotePhotoUrl(resolvedPhoto) ? resolvedPhoto : null,
              requiresVerification: false,
            });
            setLoading(false);
            return;
          }
        }

        setRecord(null);
        setErrorMsg(body?.message || 'Customer ID record not found or archived.');
      } catch {
        if (!opts?.silent) {
          setRecord(null);
          setErrorMsg('Unable to reach MUN COMPUTER verification service. Please retry.');
        }
      } finally {
        setLoading(false);
      }
    },
    [isAuthenticatedSession]
  );

  const handleRevealWithMobile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanDigits = mobileChallenge.replace(/[^\d]/g, '').slice(-10);
    if (cleanDigits.length !== 10) {
      setRevealError('Enter the valid 10-digit registered mobile number.');
      return;
    }
    setRevealingMobile(true);
    setRevealError(null);
    try {
      const res = await fetch(
        resolveApiUrl(`/api/public/customers/verify/${encodeURIComponent(activeId)}/reveal`),
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mobile: cleanDigits }),
        }
      );
      const body = (await res.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
        data?: PublicVerifiedCustomerPayload | null;
      } | null;
      if (!res.ok || !body?.success || !body.data) {
        setRevealError(body?.message || 'Entered mobile number does not match this Customer ID.');
        return;
      }
      const verifiedBadge = resolveCustomerVerificationStatus(
        body.data.verificationStatus,
        body.data.mobileOtpVerifiedAt
      );
      setRecord({
        ...body.data,
        verificationBadge: verifiedBadge,
        requiresVerification: false,
      });
      setPhotoFailed(false);
    } catch {
      setRevealError('Unable to verify mobile number right now. Please try again.');
    } finally {
      setRevealingMobile(false);
    }
  };

  useEffect(() => {
    void fetchVerification(activeId);
  }, [activeId, fetchVerification]);

  useEffect(() => {
    const cleanId = String(activeId || '').trim();
    if (!cleanId) return;

    const handleLiveRefresh = () => {
      void fetchVerification(cleanId, { silent: true });
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleLiveRefresh();
      }
    };

    window.addEventListener('mun:customers-changed', handleLiveRefresh);
    window.addEventListener('focus', handleLiveRefresh);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const pollTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      handleLiveRefresh();
    }, 20000);

    return () => {
      window.removeEventListener('mun:customers-changed', handleLiveRefresh);
      window.removeEventListener('focus', handleLiveRefresh);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(pollTimer);
    };
  }, [activeId, fetchVerification]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = queryId.trim();
    if (!clean) return;
    if (typeof window !== 'undefined') {
      const nextUrl = `${window.location.pathname}?verifyCustomer=${encodeURIComponent(clean)}`;
      window.history.replaceState({}, '', nextUrl);
    }
    setActiveId(clean);
  };

  const badge = record
    ? resolveCustomerVerificationStatus(record.verificationStatus, record.mobileOtpVerifiedAt)
    : 'Unverified';

  const statusTone =
    badge === 'Verified'
      ? {
          wrap: 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200',
          badge: 'bg-emerald-600 text-white',
          icon: <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400 shrink-0" />,
          headline: 'Verified Customer Identity',
          desc: 'Official MUN COMPUTER database confirmation: OTP and customer identity status are verified.',
        }
      : badge === 'Pending Verification'
        ? {
            wrap: 'bg-amber-50 dark:bg-amber-950/35 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200',
            badge: 'bg-amber-600 text-white',
            icon: <Clock className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0" />,
            headline: 'Pending Verification',
            desc: 'This customer record is registered, but identity / OTP verification is still pending completion.',
          }
        : {
            wrap: 'bg-red-50 dark:bg-red-950/35 border-red-300 dark:border-red-800 text-red-900 dark:text-red-200',
            badge: 'bg-red-600 text-white',
            icon: <ShieldAlert className="h-5 w-5 text-red-600 dark:text-red-400 shrink-0" />,
            headline: 'Unverified Customer Record',
            desc: 'This customer card has not completed OTP verification or verification is expired/rejected.',
          };

  const rawSafePhoto =
    record?.photoUrl && isSafeRemotePhotoUrl(record.photoUrl) ? record.photoUrl : '';
  const safePhoto = rawSafePhoto.startsWith('/api/') ? resolveApiUrl(rawSafePhoto) : rawSafePhoto;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-neutral-950 flex flex-col">
      {/* Official Dark-Navy Top Bar */}
      <header
        className="w-full px-4 sm:px-6 py-3.5 text-white border-b-2 border-cyan-400"
        style={{
          background: 'linear-gradient(100deg, #031542 0%, #072973 52%, #0c3b9e 100%)',
        }}
      >
        <div className="max-w-3xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <BrandLogo size="sm" showWordmark={false} />
            <div>
              <div className="text-base font-extrabold tracking-tight leading-none">
                {BRAND.name}
              </div>
              <div className="text-[11px] font-semibold uppercase tracking-wider text-sky-200 mt-1">
                Official Customer Identity Card Verification
              </div>
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onExit}
            icon={<ArrowLeft className="h-3.5 w-3.5" />}
            className="bg-white/10 text-white border-cyan-300/60 hover:bg-white/20"
          >
            {isAuthenticatedSession ? 'Back to Workspace' : 'Staff / Citizen Sign In'}
          </Button>
        </div>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-6 sm:py-8 space-y-5">
        {/* Manual ID Lookup Bar */}
        <form
          onSubmit={handleSearchSubmit}
          className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4 shadow-sm flex flex-col sm:flex-row gap-2.5"
        >
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={queryId}
              onChange={(e) => setQueryId(e.target.value)}
              placeholder="Enter Customer ID (e.g. MCC-2026-27-000105)"
              className="w-full h-10 pl-9 pr-3 text-sm font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-sky-600"
            />
          </div>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="md" loading={loading}>
              Verify ID
            </Button>
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={() => void fetchVerification(activeId)}
              loading={loading}
              icon={<RefreshCw className="h-3.5 w-3.5" />}
            >
              Refresh
            </Button>
          </div>
        </form>

        {/* Loading State */}
        {loading && (
          <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-6 space-y-4 animate-pulse">
            <div className="h-14 rounded-lg bg-neutral-200 dark:bg-neutral-800" />
            <div className="flex gap-4">
              <div className="h-32 w-24 rounded-lg bg-neutral-200 dark:bg-neutral-800 shrink-0" />
              <div className="flex-1 space-y-3">
                <div className="h-5 w-2/3 rounded bg-neutral-200 dark:bg-neutral-800" />
                <div className="h-4 w-1/2 rounded bg-neutral-200 dark:bg-neutral-800" />
                <div className="h-4 w-5/6 rounded bg-neutral-200 dark:bg-neutral-800" />
              </div>
            </div>
          </div>
        )}

        {/* Error / Not Found State */}
        {!loading && errorMsg && (
          <div
            role="alert"
            className="bg-white dark:bg-neutral-900 border border-red-300 dark:border-red-900 rounded-xl p-6 shadow-sm space-y-3"
          >
            <div className="flex items-start gap-3">
              <ShieldAlert className="h-6 w-6 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              <div>
                <h1 className="text-base font-bold text-neutral-950 dark:text-white">
                  Unverified — Record Unavailable
                </h1>
                <p className="text-sm text-red-700 dark:text-red-300 mt-1">{errorMsg}</p>
                <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-2">
                  Queried Customer ID: <span className="font-mono font-semibold">{activeId || '—'}</span>
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Verified / Pending / Unverified Customer Profile Card */}
        {!loading && record && (
          <div className="bg-white dark:bg-neutral-900 border border-sky-200 dark:border-neutral-800 rounded-xl shadow-sm overflow-hidden">
            {/* Verification Status Banner */}
            <div className={`p-4 border-b ${statusTone.wrap}`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  {statusTone.icon}
                  <div>
                    <div className="text-sm font-bold">{statusTone.headline}</div>
                    <div className="text-xs opacity-90 mt-0.5">{statusTone.desc}</div>
                  </div>
                </div>
                <span className={`px-3 py-1 rounded-md text-xs font-extrabold uppercase tracking-wide ${statusTone.badge}`}>
                  {badge}
                </span>
              </div>
            </div>

            {/* Customer Verification Details */}
            {record.requiresVerification ? (
              <div className="p-5 sm:p-6 space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 p-4 rounded-lg bg-slate-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 text-xs">
                  <div>
                    <div className="font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                      Customer ID
                    </div>
                    <div className="font-mono font-bold text-sm text-neutral-950 dark:text-white mt-0.5">
                      {record.customerId}
                    </div>
                  </div>
                  <div>
                    <div className="font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                      Account Status
                    </div>
                    <div className="font-semibold text-sm text-neutral-900 dark:text-neutral-100 mt-0.5">
                      {record.accountStatus || 'Active'}
                    </div>
                  </div>
                  <div>
                    <div className="font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                      Issued Date
                    </div>
                    <div className="font-mono font-semibold text-sm text-neutral-900 dark:text-neutral-100 mt-0.5">
                      {record.issuedDate ? formatDateIST(record.issuedDate.slice(0, 10)) : '—'}
                    </div>
                  </div>
                </div>

                <form
                  onSubmit={handleRevealWithMobile}
                  className="p-4 rounded-lg border border-sky-200 dark:border-sky-900 bg-sky-50/70 dark:bg-sky-950/30 space-y-3"
                >
                  <div className="flex items-start gap-2.5 text-xs text-sky-950 dark:text-sky-100">
                    <ShieldCheck className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-bold">Privacy Protection Active</div>
                      <p className="mt-0.5 text-sky-900/90 dark:text-sky-200/90">
                        Customer identity records are private. Scan the official QR code on the ID card or enter the registered 10-digit mobile number to view full card details.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="tel"
                      maxLength={10}
                      value={mobileChallenge}
                      onChange={(e) => setMobileChallenge(e.target.value.replace(/[^\d]/g, '').slice(0, 10))}
                      placeholder="Enter registered 10-digit mobile number"
                      className="flex-1 h-9 px-3 text-sm font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-sky-600"
                    />
                    <Button type="submit" variant="primary" size="sm" loading={revealingMobile}>
                      Verify &amp; View Details
                    </Button>
                  </div>
                  {revealError && (
                    <div className="text-xs font-medium text-red-700 dark:text-red-300">
                      {revealError}
                    </div>
                  )}
                </form>
              </div>
            ) : (
            <div className="p-5 sm:p-6">
              <div className="flex flex-col sm:flex-row gap-5 items-start">
                {/* Left: Portrait Photo */}
                <div className="flex flex-col items-center gap-2 mx-auto sm:mx-0">
                  <div className="w-28 h-36 rounded-lg border-2 border-sky-600 bg-cyan-50 overflow-hidden flex items-center justify-center shrink-0">
                    {safePhoto && !photoFailed ? (
                      <img
                        src={safePhoto}
                        alt={record.fullName || 'Customer'}
                        referrerPolicy="no-referrer"
                        onError={() => setPhotoFailed(true)}
                        className="w-full h-full object-cover object-center"
                      />
                    ) : (
                      <div className="flex flex-col items-center justify-center text-sky-700">
                        <User className="h-8 w-8 opacity-75" />
                        <span className="text-xs font-bold mt-1">
                          {(record.fullName || '')
                            .split(/\s+/)
                            .filter(Boolean)
                            .slice(0, 2)
                            .map((p) => p[0])
                            .join('')
                            .toUpperCase() || 'MC'}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="text-center font-mono text-xs font-bold text-sky-900 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border border-sky-200 dark:border-sky-800 px-2.5 py-1 rounded">
                    {record.customerId}
                  </div>
                  {(record.photoNicVerified || (safePhoto && !photoFailed && record.photoNicVerified !== false)) && (
                    <div
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold"
                      title={
                        record.photoNicVerifiedAt
                          ? `Verified on ${formatDateIST(record.photoNicVerifiedAt.slice(0, 10))}`
                          : 'Photograph & NIC verified'
                      }
                    >
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                      <span>Photo NIC Verified</span>
                    </div>
                  )}
                </div>

                {/* Right: Ordered DB Details */}
                <div className="flex-1 min-w-0 w-full divide-y divide-neutral-100 dark:divide-neutral-800 text-sm">
                  <div className="pb-2.5 flex items-start gap-2.5">
                    <User className="h-4 w-4 text-sky-600 shrink-0 mt-1" />
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                        Customer Name
                      </div>
                      <div className="font-bold text-neutral-950 dark:text-white break-words">
                        {record.fullName || '—'}
                      </div>
                    </div>
                  </div>

                  <div className="py-2.5 flex items-start gap-2.5">
                    <Users className="h-4 w-4 text-sky-600 shrink-0 mt-1" />
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                        Father Name
                      </div>
                      <div className="font-semibold text-neutral-900 dark:text-neutral-100 break-words">
                        {record.fatherOrHusbandName || '—'}
                      </div>
                    </div>
                  </div>

                  <div className="py-2.5 flex items-start gap-2.5">
                    <Phone className="h-4 w-4 text-sky-600 shrink-0 mt-1" />
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                        Registered Mobile (Masked)
                      </div>
                      <div className="font-mono font-semibold text-neutral-900 dark:text-neutral-100">
                        {record.maskedMobile || '—'}
                      </div>
                    </div>
                  </div>

                  <div className="py-2.5 flex items-start gap-2.5">
                    <MapPin className="h-4 w-4 text-sky-600 shrink-0 mt-1" />
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                        Village and Address
                      </div>
                      <div className="font-medium text-neutral-900 dark:text-neutral-100 break-words">
                        {record.addressDisplay || '—'}
                      </div>
                    </div>
                  </div>

                  <div className="pt-2.5 grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="flex items-start gap-2">
                      <Calendar className="h-4 w-4 text-sky-600 shrink-0 mt-0.5" />
                      <div>
                        <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                          Issued Date
                        </div>
                        <div className="font-mono font-semibold text-neutral-900 dark:text-neutral-100">
                          {record.issuedDate ? formatDateIST(record.issuedDate.slice(0, 10)) : '—'}
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                        Account Status
                      </div>
                      <div className="font-semibold text-neutral-900 dark:text-neutral-100">
                        {record.accountStatus || 'Active'}
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
                        Reference No
                      </div>
                      <div className="font-mono font-semibold text-neutral-900 dark:text-neutral-100">
                        {record.referenceNo || '—'}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {record.mobileOtpVerifiedAt && (
                <div className="mt-4 pt-3 border-t border-neutral-100 dark:border-neutral-800 flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-400 font-medium">
                  <ShieldCheck className="h-4 w-4 shrink-0" />
                  <span>
                    OTP Verification Confirmed on {formatDateIST(record.mobileOtpVerifiedAt.slice(0, 10))}
                  </span>
                </div>
              )}
            </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
};
