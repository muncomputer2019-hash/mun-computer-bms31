import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Calendar,
  CalendarClock,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  History,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Search,
  ShieldAlert,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react';
import {
  AdminAppointmentsListResponse,
  appointmentApi,
  AppointmentConfirmationSlip,
  AppointmentRecord,
  AppointmentServiceItem,
  AppointmentSettings,
  AppointmentSlotsResponse,
} from '../../services/appointmentApi';
import { erpApi } from '../../services/erpApi';
import { SecurityApiError } from '../../services/securityApi';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import {
  saveAppointmentToFirestore,
  subscribeAppointmentsFromFirestore,
} from '../../services/appointmentFirestore';
import { useCloudSync } from '../../services/cloudSync';
import {
  fetchCustomersFromFirestore,
  subscribeCustomersFromFirestore,
} from '../../services/customerFirestore';
import {
  loadCachedCustomers,
  upsertCachedCustomers,
} from '../../services/customerLocalCache';
import { mergeCustomerLists } from '../../services/customerCrmHelpers';
import {
  AppointmentStatus,
  CompanyProfileSettings,
  ErpCustomerItem,
  ErpServiceItem,
  ToastMessage,
  UserProfile,
} from '../../modules/types';
import {
  calculateCapacityUnits,
  resolveBaseSlotMinutes,
  resolveMaxServicesPerAppointment,
  resolveServiceDurationMinutes,
  synthesizeAppointmentServiceItems,
} from '../../../shared/appointmentHelpers';
import { clearFormDraft, loadFormDraft, saveFormDraft } from '../../utils/formDraftStorage';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { PrintDocumentHeader } from '../../components/PrintLayout';
import { AmPmTimePicker } from '../../components/annapurna/AmPmTimePicker';
import {
  formatAppointmentDateDDMMYYYY,
  formatDateTimeIST,
  formatINR,
  formatTimeIST,
  getTodayIsoIST,
} from '../../services/formatters';
import { useServicesStore } from '../../services/servicesStore';
import { API_SYNC_TOPICS, emitApiSyncTopic } from '../../services/realtimeApiSync';

function resolveCustomerMobile10(c: ErpCustomerItem): string {
  return String(c.mobile || c.phone || c.whatsapp || '')
    .replace(/\D/g, '')
    .slice(-10);
}

function resolveCustomerRefNo(c: ErpCustomerItem): string {
  return (
    c.referenceNo?.trim() ||
    (c.customerId ? `MCR-${c.customerId.replace(/^MCC-/, '')}` : '')
  );
}

function resolveCustomerFatherOrHusband(c: ErpCustomerItem): string {
  return String(
    c.fatherOrHusbandName || (c as unknown as { careOf?: string }).careOf || ''
  ).trim();
}

interface CustomerNameAutocompleteProps {
  value: string;
  linkedCustomerId?: string;
  customers: ErpCustomerItem[];
  loadingCustomers?: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
  onSelectCustomer: (customer: ErpCustomerItem) => void;
  onClearLink?: () => void;
}

const CustomerNameAutocomplete: React.FC<CustomerNameAutocompleteProps> = ({
  value,
  linkedCustomerId,
  customers,
  loadingCustomers = false,
  placeholder = 'Type name, mobile, MCC ID or MCR ref...',
  onChange,
  onSelectCustomer,
  onClearLink,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const matches = useMemo(() => {
    const active = customers.filter((c) => !c.deletedAt && !c.isArchived);
    const rawQuery = value.trim();
    if (!rawQuery) {
      return active.slice(0, 12);
    }

    const q = rawQuery.toLowerCase();
    const qDigits = rawQuery.replace(/\D/g, '');
    const scored: Array<{ customer: ErpCustomerItem; score: number }> = [];

    for (const c of active) {
      const fullName = String(c.fullName || c.name || '').trim();
      const nameLower = fullName.toLowerCase();
      const cidLower = String(c.customerId || '').trim().toLowerCase();
      const refLower = resolveCustomerRefNo(c).toLowerCase();
      const mob10 = resolveCustomerMobile10(c);
      const careOfLower = resolveCustomerFatherOrHusband(c).toLowerCase();

      let score = 0;
      if (
        nameLower === q ||
        cidLower === q ||
        refLower === q ||
        (qDigits.length === 10 && mob10 === qDigits)
      ) {
        score = 100;
      } else if (
        nameLower.startsWith(q) ||
        cidLower.startsWith(q) ||
        refLower.startsWith(q) ||
        (qDigits.length >= 3 && mob10.startsWith(qDigits))
      ) {
        score = 80;
      } else if (nameLower.split(/\s+/).some((part) => part.startsWith(q))) {
        score = 60;
      } else if (
        nameLower.includes(q) ||
        cidLower.includes(q) ||
        refLower.includes(q) ||
        (qDigits.length >= 3 && mob10.includes(qDigits)) ||
        careOfLower.includes(q)
      ) {
        score = 40;
      }

      if (score > 0) {
        scored.push({ customer: c, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aTime = Date.parse(a.customer.createdAt || '') || 0;
      const bTime = Date.parse(b.customer.createdAt || '') || 0;
      return bTime - aTime;
    });

    return scored.slice(0, 15).map((item) => item.customer);
  }, [customers, value]);

  useEffect(() => {
    setHighlightedIndex((prev) =>
      matches.length === 0 ? -1 : Math.min(prev, matches.length - 1)
    );
  }, [matches.length]);

  const handleSelect = (customer: ErpCustomerItem) => {
    onSelectCustomer(customer);
    setOpen(false);
    setHighlightedIndex(-1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setHighlightedIndex(matches.length > 0 ? 0 : -1);
      } else if (matches.length > 0) {
        setHighlightedIndex((prev) => (prev + 1) % matches.length);
      }
    } else if (e.key === 'ArrowUp') {
      if (open && matches.length > 0) {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev <= 0 ? matches.length - 1 : prev - 1));
      }
    } else if (e.key === 'Enter' && open && highlightedIndex >= 0 && matches[highlightedIndex]) {
      e.preventDefault();
      handleSelect(matches[highlightedIndex]);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.nativeEvent.stopImmediatePropagation();
      setOpen(false);
      setHighlightedIndex(-1);
    }
  };

  const trimmedLinked = String(linkedCustomerId || '').trim();

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          required
          autoComplete="off"
          value={value}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(true);
            setHighlightedIndex(-1);
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-autocomplete="list"
          aria-expanded={open}
          className="w-full h-9 pl-8 pr-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md focus:outline-none focus:border-blue-700"
        />
      </div>

      {trimmedLinked && (
        <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-emerald-700 dark:text-emerald-400 font-mono">
          <span className="truncate">Linked customer profile: {trimmedLinked}</span>
          {onClearLink && (
            <button
              type="button"
              onClick={onClearLink}
              className="inline-flex items-center gap-0.5 text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 underline shrink-0"
            >
              <X className="h-2.5 w-2.5" />
              Unlink
            </button>
          )}
        </div>
      )}

      {open && (
        <div
          role="listbox"
          className="absolute left-0 right-0 top-9 mt-1 z-30 bg-white dark:bg-neutral-900 border border-neutral-300 dark:border-neutral-700 rounded-md shadow-lg max-h-56 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800"
        >
          <div className="px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-neutral-500 bg-neutral-50 dark:bg-neutral-950 flex items-center justify-between">
            <span>
              {value.trim()
                ? `${matches.length} matching customer${matches.length === 1 ? '' : 's'}`
                : 'Recent Customers (select to auto-fill)'}
            </span>
            {loadingCustomers && <span className="font-normal">Syncing...</span>}
          </div>

          {matches.length === 0 ? (
            <div className="px-3 py-2.5 text-[11px] text-neutral-500">
              No existing profile matched — continue typing to book manually as a new walk-in customer.
            </div>
          ) : (
            matches.map((c, idx) => {
              const name = String(c.fullName || c.name || '').trim();
              const mob = resolveCustomerMobile10(c);
              const refNo = resolveCustomerRefNo(c);
              const careOf = resolveCustomerFatherOrHusband(c);
              const isHighlighted = idx === highlightedIndex;
              return (
                <button
                  key={c.customerId || `${name}-${mob}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelect(c);
                  }}
                  onMouseEnter={() => setHighlightedIndex(idx)}
                  className={`w-full text-left px-3 py-2 transition-colors ${
                    isHighlighted
                      ? 'bg-blue-50 dark:bg-blue-950/60'
                      : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/70'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-neutral-950 dark:text-white truncate">
                      {name}
                    </span>
                    <span className="font-mono text-[10px] font-semibold text-blue-800 dark:text-blue-300 shrink-0">
                      {c.customerId}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-neutral-600 dark:text-neutral-400 font-mono">
                    <span>{mob || 'No mobile'}</span>
                    {refNo && <span>· {refNo}</span>}
                    {careOf && <span className="font-sans">· C/O {careOf}</span>}
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};

interface AppointmentsWorkspacePageProps {
  currentUser: UserProfile;
  services?: ErpServiceItem[];
  customers?: ErpCustomerItem[];
  companyProfile?: CompanyProfileSettings;
  onShowToast: (type: ToastMessage['type'], title: string, description?: string) => void;
}

const STATUS_BADGE_MAP: Record<AppointmentStatus, string> = {
  Confirmed: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  'Checked In': 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800',
  Waiting: 'bg-yellow-50 text-yellow-800 border-yellow-200 dark:bg-yellow-950/40 dark:text-yellow-300 dark:border-yellow-800',
  Serving: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
  'In Progress': 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800',
  Completed: 'bg-neutral-100 text-neutral-800 border-neutral-300 dark:bg-neutral-800 dark:text-neutral-200 dark:border-neutral-700',
  Cancelled: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800',
  'No Show': 'bg-orange-50 text-orange-800 border-orange-200 dark:bg-orange-950/40 dark:text-orange-300 dark:border-orange-800',
  Rescheduled: 'bg-purple-50 text-purple-800 border-purple-200 dark:bg-purple-950/40 dark:text-purple-300 dark:border-purple-800',
};

const SOURCE_BADGE_MAP: Record<string, string> = {
  'Public Online Booking': 'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800',
  'Admin Created Booking': 'bg-neutral-100 text-neutral-800 border-neutral-300 dark:bg-neutral-800 dark:text-neutral-200 dark:border-neutral-700',
};

interface MultiServiceSelectorProps {
  selectedServiceIds: string[];
  onChange: (nextIds: string[]) => void;
  services: ErpServiceItem[];
  settings?: AppointmentSettings | null;
  slotsData?: AppointmentSlotsResponse | null;
  resolvePrice: (service: ErpServiceItem) => number;
}

const MultiServiceSelector: React.FC<MultiServiceSelectorProps> = ({
  selectedServiceIds,
  onChange,
  services,
  settings,
  slotsData,
  resolvePrice,
}) => {
  const [query, setQuery] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const maxServices = resolveMaxServicesPerAppointment(settings);
  const baseSlotMinutes = resolveBaseSlotMinutes(settings);

  const selectedServices = useMemo(() => {
    const map = new Map(services.map((s) => [s.serviceId, s]));
    return selectedServiceIds
      .map((id) => map.get(id))
      .filter((s): s is ErpServiceItem => Boolean(s));
  }, [services, selectedServiceIds]);

  const filteredServices = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? services.filter((s) => {
          const hay = `${s.name} ${s.serviceCode} ${s.categoryName || ''}`.toLowerCase();
          return hay.includes(q);
        })
      : services;
    return list.slice(0, 40);
  }, [services, query]);

  const totals = useMemo(() => {
    let totalFee = 0;
    let totalDurationMinutes = 0;
    let totalCapacityUnits = 0;
    for (const s of selectedServices) {
      const fee = resolvePrice(s);
      const dur = resolveServiceDurationMinutes(s.serviceId, settings);
      const units = calculateCapacityUnits(dur, baseSlotMinutes);
      totalFee += fee;
      totalDurationMinutes += dur;
      totalCapacityUnits += units;
    }
    return {
      count: selectedServices.length,
      totalFee,
      totalDurationMinutes,
      totalCapacityUnits,
    };
  }, [selectedServices, settings, baseSlotMinutes, resolvePrice]);

  const atLimit = selectedServiceIds.length >= maxServices;
  const remainingCap = slotsData?.remainingCapacity;
  const dailyCap = slotsData?.dailyCapacity;
  const capExceeded =
    typeof remainingCap === 'number' && totals.totalCapacityUnits > remainingCap;

  const handleAddService = (serviceId: string) => {
    if (selectedServiceIds.includes(serviceId)) return;
    if (selectedServiceIds.length >= maxServices) return;
    onChange([...selectedServiceIds, serviceId]);
    setQuery('');
  };

  const handleRemoveService = (serviceId: string) => {
    onChange(selectedServiceIds.filter((id) => id !== serviceId));
  };

  return (
    <div ref={containerRef} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="font-semibold">
          Services *{' '}
          <span className="font-mono font-normal text-[11px] text-blue-800 dark:text-blue-300">
            ({selectedServiceIds.length} of {maxServices} services)
          </span>
        </label>
        {typeof remainingCap === 'number' && typeof dailyCap === 'number' && (
          <span
            className={`font-mono text-[11px] font-semibold ${
              capExceeded
                ? 'text-red-700 dark:text-red-400'
                : 'text-emerald-700 dark:text-emerald-400'
            }`}
          >
            Remaining Capacity: {remainingCap}/{dailyCap} units
          </span>
        )}
      </div>

      <div className="relative">
        <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={query}
          onFocus={() => setDropdownOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setDropdownOpen(true);
          }}
          placeholder={
            atLimit
              ? `Maximum ${maxServices} services selected (remove one to change)`
              : 'Search service by name or code to add...'
          }
          className="w-full h-9 pl-8 pr-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md text-xs focus:outline-none focus:border-blue-700"
        />

        {dropdownOpen && (
          <div className="absolute left-0 right-0 top-9 mt-1 z-30 bg-white dark:bg-neutral-900 border border-neutral-300 dark:border-neutral-700 rounded-md shadow-lg max-h-52 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800">
            {filteredServices.length === 0 ? (
              <div className="px-3 py-2 text-[11px] text-neutral-500">
                No matching active services found.
              </div>
            ) : (
              filteredServices.map((s) => {
                const alreadySelected = selectedServiceIds.includes(s.serviceId);
                const fee = resolvePrice(s);
                const dur = resolveServiceDurationMinutes(s.serviceId, settings);
                const units = calculateCapacityUnits(dur, baseSlotMinutes);
                const disabled = alreadySelected || atLimit;
                return (
                  <button
                    key={s.serviceId}
                    type="button"
                    disabled={disabled}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      if (!disabled) {
                        handleAddService(s.serviceId);
                      }
                    }}
                    className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 text-xs transition-colors ${
                      alreadySelected
                        ? 'bg-emerald-50/70 dark:bg-emerald-950/30 text-neutral-500 cursor-default'
                        : atLimit
                          ? 'opacity-50 cursor-not-allowed'
                          : 'hover:bg-blue-50 dark:hover:bg-blue-950/40'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-neutral-950 dark:text-white truncate">
                        {s.name}{' '}
                        <span className="font-mono text-[10px] text-neutral-500">
                          ({s.serviceCode})
                        </span>
                      </div>
                      <div className="text-[10px] text-neutral-500 font-mono">
                        {s.categoryName} · {dur} min ({units} unit{units === 1 ? '' : 's'})
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono">
                      <div className="font-bold text-neutral-950 dark:text-white tabular-nums">
                        {formatINR(fee)}
                      </div>
                      <div className="text-[10px] text-blue-700 dark:text-blue-300">
                        {alreadySelected ? 'Selected' : atLimit ? 'Limit Reached' : '+ Add'}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>

      {selectedServices.length === 0 ? (
        <div className="px-3 py-2 rounded border border-dashed border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/20 text-[11px] text-amber-900 dark:text-amber-300">
          Select at least 1 service from the search box above.
        </div>
      ) : (
        <div className="space-y-1.5">
          {selectedServices.map((s, idx) => {
            const fee = resolvePrice(s);
            const dur = resolveServiceDurationMinutes(s.serviceId, settings);
            const units = calculateCapacityUnits(dur, baseSlotMinutes);
            return (
              <div
                key={s.serviceId}
                className="px-2.5 py-2 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 flex items-center justify-between gap-2 text-[11px]"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-neutral-950 dark:text-white truncate">
                    {idx + 1}. {s.name}{' '}
                    <span className="font-mono text-[10px] text-neutral-500">
                      ({s.serviceCode})
                    </span>
                  </div>
                  <div className="font-mono text-[10px] text-neutral-500">
                    {s.categoryName} · {dur} min · {units} unit{units === 1 ? '' : 's'}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono font-bold text-neutral-950 dark:text-white tabular-nums">
                    {formatINR(fee)}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveService(s.serviceId)}
                    title={`Remove ${s.name}`}
                    className="p-1 rounded text-neutral-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}

          <div className="px-3 py-2 rounded bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
            <span className="font-semibold text-blue-950 dark:text-blue-200">
              Totals: {totals.count} service{totals.count === 1 ? '' : 's'} ·{' '}
              {totals.totalDurationMinutes} min · {totals.totalCapacityUnits} unit
              {totals.totalCapacityUnits === 1 ? '' : 's'}
            </span>
            <span className="font-bold text-blue-950 dark:text-white tabular-nums">
              Total Fee: {formatINR(totals.totalFee)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};

export const AppointmentsWorkspacePage: React.FC<AppointmentsWorkspacePageProps> = ({
  currentUser,
  services: servicesProp,
  customers: customersProp,
  companyProfile,
  onShowToast,
}) => {
  const cloudSync = useCloudSync();
  const {
    services: unifiedServices,
    getServiceById: getUnifiedServiceById,
    refreshServices: refreshUnifiedServices,
  } = useServicesStore();
  const isAdmin = currentUser.role === 'ADMIN';
  const canInternalOverride = ['ADMIN', 'MANAGER', 'STAFF'].includes(currentUser.role);
  const apptPerms = currentUser.permissions?.appointments;
  const canAdd = isAdmin || (Array.isArray(apptPerms) ? apptPerms.includes('ADD') : Boolean(apptPerms));
  const canEdit = isAdmin || (Array.isArray(apptPerms) ? apptPerms.includes('EDIT') : Boolean(apptPerms));

  const getCustRefNo = useCallback((c: ErpCustomerItem): string => {
    return resolveCustomerRefNo(c);
  }, []);

  const [loadedServices, setLoadedServices] = useState<ErpServiceItem[]>(servicesProp ?? []);
  const [fsCustomers, setFsCustomers] = useState<ErpCustomerItem[]>([]);
  const [apiCustomers, setApiCustomers] = useState<ErpCustomerItem[]>([]);
  const [cachedCustomers, setCachedCustomers] = useState<ErpCustomerItem[]>(() =>
    currentUser.role === 'CUSTOMER' ? [] : loadCachedCustomers()
  );
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const services = servicesProp && servicesProp.length > 0 ? servicesProp : loadedServices;
  const customers = useMemo(() => {
    const merged = mergeCustomerLists({
      firestoreCustomers: fsCustomers,
      apiCustomers: customersProp && customersProp.length > 0 ? customersProp : apiCustomers,
      cachedCustomers,
    });
    return merged.filter((c) => !c.deletedAt && !c.isArchived);
  }, [fsCustomers, apiCustomers, cachedCustomers, customersProp]);
  const [activeTab, setActiveTab] = useState<'calendar' | 'queue' | 'register'>('calendar');

  const [selectedDate, setSelectedDate] = useState<string>(() => getTodayIsoIST());
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [sourceFilter, setSourceFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [listData, setListData] = useState<AdminAppointmentsListResponse | null>(null);
  const [fsAppointments, setFsAppointments] = useState<AppointmentRecord[]>([]);
  const [slotsData, setSlotsData] = useState<AppointmentSlotsResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // Admin New Booking Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createSlotsData, setCreateSlotsData] = useState<AppointmentSlotsResponse | null>(null);
  const [createForm, setCreateForm] = useState({
    serviceIds: [] as string[],
    customerName: '',
    fatherOrHusbandName: '',
    mobile: '',
    existingCustomerId: '',
    referenceNumber: '',
    remarks: '',
    appointmentDate: getTodayIsoIST(),
    slotStartTime: '',
    assignedStaffId: '',
    assignedCounterCode: '',
    capacityOverride: false,
    overrideReason: '',
  });
  const [creating, setCreating] = useState(false);

  // Edit Appointment Modal
  const [editTarget, setEditTarget] = useState<AppointmentRecord | null>(null);
  const [editSlotsData, setEditSlotsData] = useState<AppointmentSlotsResponse | null>(null);
  const [editForm, setEditForm] = useState({
    serviceIds: [] as string[],
    customerName: '',
    fatherOrHusbandName: '',
    mobile: '',
    existingCustomerId: '',
    referenceNumber: '',
    remarks: '',
    appointmentDate: getTodayIsoIST(),
    slotStartTime: '',
    assignedStaffId: '',
    assignedCounterCode: '',
    reason: '',
    capacityOverride: false,
  });
  const [savingEdit, setSavingEdit] = useState(false);

  // Share Public Booking Link & WhatsApp QR Poster Modal
  const [shareOpen, setShareOpen] = useState(false);
  const [publicQrUrl, setPublicQrUrl] = useState('');

  // Reschedule Modal
  const [rescheduleTarget, setRescheduleTarget] = useState<AppointmentRecord | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState('');
  const [rescheduleSlots, setRescheduleSlots] = useState<AppointmentSlotsResponse | null>(null);
  const [rescheduleSlot, setRescheduleSlot] = useState('');
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [rescheduleOverride, setRescheduleOverride] = useState(false);
  const [rescheduling, setRescheduling] = useState(false);

  // Assign Staff / Counter Modal
  const [assignTarget, setAssignTarget] = useState<AppointmentRecord | null>(null);
  const [assignStaffId, setAssignStaffId] = useState('');
  const [assignCounterCode, setAssignCounterCode] = useState('');
  const [assignNotes, setAssignNotes] = useState('');
  const [assigning, setAssigning] = useState(false);

  // Cancel Modal
  const [cancelTarget, setCancelTarget] = useState<AppointmentRecord | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);

  // Slip Preview / Audit Modal
  const [inspectTarget, setInspectTarget] = useState<AppointmentRecord | null>(null);
  const [inspectSlipQr, setInspectSlipQr] = useState('');

  // Customer Appointment History Modal
  const [historyModal, setHistoryModal] = useState<{
    mobile: string;
    customerName: string;
    appointments: AppointmentRecord[];
    matchedCustomerId?: string;
    matchedReferenceNo?: string;
  } | null>(null);

  const publicBookingUrl = useMemo(() => {
    if (typeof window === 'undefined') return '?bookAppointment=1';
    return `${window.location.origin}/?bookAppointment=1`;
  }, []);

  const onShowToastRef = useRef(onShowToast);
  onShowToastRef.current = onShowToast;
  const hasLoadedWorkspaceRef = useRef(false);
  const createDraftKey = `appointments_create_${currentUser.userId || 'anon'}`;

  const loadWorkspace = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent ?? hasLoadedWorkspaceRef.current;
    if (!silent) {
      setLoading(true);
    }
    try {
      const dateParam = activeTab === 'register' ? 'ALL' : selectedDate;
      const [listRes, slotRes] = await Promise.all([
        appointmentApi.listAppointments({
          date: dateParam,
          status: statusFilter,
          bookingSource: sourceFilter,
          q: searchQuery.trim() || undefined,
        }),
        appointmentApi.getAdminSlots(selectedDate),
      ]);
      setListData(listRes.data);
      setSlotsData(slotRes.data);
      hasLoadedWorkspaceRef.current = true;
    } catch (err) {
      onShowToastRef.current(
        'error',
        'Failed to Load Appointments',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      if (!silent) {
        setLoading(false);
      }
    }
  }, [activeTab, selectedDate, statusFilter, sourceFilter, searchQuery]);

  useEffect(() => {
    void loadWorkspace({ silent: hasLoadedWorkspaceRef.current });
  }, [loadWorkspace]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const topics = [
      API_SYNC_TOPICS.services,
      API_SYNC_TOPICS.csc,
      API_SYNC_TOPICS.serviceRates,
      API_SYNC_TOPICS.appointments,
    ];
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    const handleSync = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        void refreshUnifiedServices();
        void loadWorkspace({ silent: true });
      }, 80);
    };
    for (const evt of topics) window.addEventListener(evt, handleSync);
    return () => {
      if (syncTimer) clearTimeout(syncTimer);
      for (const evt of topics) window.removeEventListener(evt, handleSync);
    };
  }, [loadWorkspace, refreshUnifiedServices]);

  useEffect(() => {
    if (servicesProp && servicesProp.length > 0 && customersProp && customersProp.length > 0) return;
    let active = true;
    setLoadingCustomers(true);
    void Promise.allSettled([
      servicesProp && servicesProp.length > 0 ? Promise.resolve(null) : erpApi.listServices(),
      customersProp && customersProp.length > 0 ? Promise.resolve(null) : erpApi.listCustomers({ compact: true, includeDeleted: false }),
    ])
      .then(([srvRes, custRes]) => {
        if (!active) return;
        if (srvRes.status === 'fulfilled' && srvRes.value) {
          setLoadedServices(srvRes.value.data);
        }
        if (custRes.status === 'fulfilled' && custRes.value) {
          const activeList = custRes.value.data.filter((c) => !c.deletedAt && !c.isArchived);
          setApiCustomers(activeList);
          upsertCachedCustomers(activeList);
        }
        const lookupFailures: string[] = [];
        const failedPairs: Array<[string, PromiseSettledResult<unknown>]> = [
          ['Services', srvRes],
          ['Customers', custRes],
        ];
        for (const [label, res] of failedPairs) {
          if (res.status === 'rejected') {
            if (res.reason instanceof SecurityApiError && res.reason.status === 401) {
              continue;
            }
            lookupFailures.push(`${label}: ${extractFriendlyErrorMessage(res.reason)}`);
          }
        }
        if (lookupFailures.length > 0) {
          onShowToastRef.current(
            'error',
            'Appointments Lookup Load Issue',
            lookupFailures.join('; ')
          );
        }
      })
      .finally(() => {
        if (active) setLoadingCustomers(false);
      });
    return () => {
      active = false;
    };
  }, [servicesProp, customersProp]);

  const activeSessionUid =
    cloudSync.sessionUserId ||
    currentUser.firebaseUid ||
    currentUser.userId ||
    null;

  // Real-time Firestore customers subscription for operator autocomplete & lookup
  useEffect(() => {
    if (!activeSessionUid || cloudSync.isAnonymous || currentUser.role === 'CUSTOMER') {
      return;
    }
    const unsub = subscribeCustomersFromFirestore(
      (list) => {
        const activeList = list.filter((c) => !c.deletedAt && !c.isArchived);
        setFsCustomers(activeList);
        if (activeList.length > 0) {
          upsertCachedCustomers(activeList);
        }
      },
      () => {
        // Non-blocking: cached & API customers remain available
      },
      {
        role: currentUser.role,
        status: currentUser.status,
        uid: activeSessionUid,
      }
    );
    return () => unsub();
  }, [activeSessionUid, cloudSync.isAnonymous, currentUser.role, currentUser.status]);

  // Real-time Firestore appointments subscription so cold starts or server restarts never lose appointments
  useEffect(() => {
    if (
      !activeSessionUid ||
      cloudSync.isAnonymous ||
      currentUser.role === 'CUSTOMER'
    ) {
      return;
    }
    const unsub = subscribeAppointmentsFromFirestore(
      (list) => {
        setFsAppointments(list);
      },
      () => {
        // Non-blocking: Express API list remains primary
      },
      {
        role: currentUser.role,
        status: currentUser.status,
        uid: activeSessionUid,
      }
    );
    return () => unsub();
  }, [activeSessionUid, cloudSync.isAnonymous, currentUser.role, currentUser.status]);

  // Keep customer lookup list fresh when CRM dispatches updates or modals open
  useEffect(() => {
    const refreshFromCacheAndApi = () => {
      if (currentUser.role !== 'CUSTOMER') {
        setCachedCustomers(loadCachedCustomers());
      }
      void erpApi
        .listCustomers({ compact: true, includeDeleted: false })
        .then((res) => {
          const activeList = res.data.filter((c) => !c.deletedAt && !c.isArchived);
          setApiCustomers(activeList);
        })
        .catch(() => {});
    };

    window.addEventListener('mun:customers-changed', refreshFromCacheAndApi);
    return () => window.removeEventListener('mun:customers-changed', refreshFromCacheAndApi);
  }, [currentUser.role]);

  useEffect(() => {
    if (!createOpen && !editTarget) return;
    if (currentUser.role !== 'CUSTOMER') {
      setCachedCustomers(loadCachedCustomers());
    }
    if (activeSessionUid && !cloudSync.isAnonymous && fsCustomers.length === 0) {
      setLoadingCustomers(true);
      void fetchCustomersFromFirestore({ compact: true, includeDeleted: false })
        .then((list) => {
          const activeList = list.filter((c) => !c.deletedAt && !c.isArchived);
          setFsCustomers(activeList);
          if (activeList.length > 0) upsertCachedCustomers(activeList);
        })
        .catch(() => {})
        .finally(() => setLoadingCustomers(false));
    }
  }, [createOpen, editTarget, activeSessionUid, cloudSync.isAnonymous, currentUser.role, fsCustomers.length]);

  useEffect(() => {
    if (!shareOpen) return;
    void QRCode.toDataURL(publicBookingUrl, { width: 260, margin: 2 })
      .then((url) => setPublicQrUrl(url))
      .catch(() => setPublicQrUrl(''));
  }, [shareOpen, publicBookingUrl]);

  const createServiceIdsKey = createForm.serviceIds.join(',');
  useEffect(() => {
    if (!createOpen || !createForm.appointmentDate) return;
    let active = true;
    void appointmentApi
      .getAdminSlots(createForm.appointmentDate, createForm.serviceIds)
      .then((res) => {
        if (!active) return;
        setCreateSlotsData(res.data);
        setCreateForm((prev) => {
          if (!prev.slotStartTime || prev.capacityOverride) return prev;
          const match = res.data.slots.find((s) => s.slotStartTime === prev.slotStartTime);
          if (!match || match.status !== 'AVAILABLE') {
            return { ...prev, slotStartTime: '' };
          }
          return prev;
        });
      })
      .catch(() => {
        if (active) setCreateSlotsData(null);
      });
    return () => {
      active = false;
    };
  }, [createOpen, createForm.appointmentDate, createServiceIdsKey]);

  const editServiceIdsKey = editForm.serviceIds.join(',');
  useEffect(() => {
    if (!editTarget || !editForm.appointmentDate) return;
    let active = true;
    void appointmentApi
      .getAdminSlots(editForm.appointmentDate, editForm.serviceIds, editTarget.appointmentId)
      .then((res) => {
        if (!active) return;
        setEditSlotsData(res.data);
        setEditForm((prev) => {
          if (!prev.slotStartTime || prev.capacityOverride) return prev;
          const match = res.data.slots.find((s) => s.slotStartTime === prev.slotStartTime);
          if (!match || match.status !== 'AVAILABLE') {
            return { ...prev, slotStartTime: '' };
          }
          return prev;
        });
      })
      .catch(() => {
        if (active) setEditSlotsData(null);
      });
    return () => {
      active = false;
    };
  }, [editTarget, editForm.appointmentDate, editServiceIdsKey]);

  useEffect(() => {
    if (!rescheduleTarget || !rescheduleDate) return;
    const svcIds =
      rescheduleTarget.serviceItems && rescheduleTarget.serviceItems.length > 0
        ? rescheduleTarget.serviceItems.map((i) => i.serviceId)
        : [rescheduleTarget.serviceId];
    void appointmentApi
      .getAdminSlots(rescheduleDate, svcIds, rescheduleTarget.appointmentId)
      .then((res) => setRescheduleSlots(res.data))
      .catch(() => setRescheduleSlots(null));
  }, [rescheduleTarget, rescheduleDate]);

  useEffect(() => {
    if (!inspectTarget) {
      setInspectSlipQr('');
      return;
    }
    const base = typeof window !== 'undefined' ? window.location.origin : '';
    const target = inspectTarget.qrPayload
      ? `${base}${inspectTarget.qrPayload.startsWith('?') ? '/' + inspectTarget.qrPayload : inspectTarget.qrPayload}`
      : `${base}/?trackAppointment=${encodeURIComponent(inspectTarget.appointmentId)}`;
    void QRCode.toDataURL(target, { width: 160, margin: 1 })
      .then((url) => setInspectSlipQr(url))
      .catch(() => setInspectSlipQr(''));
  }, [inspectTarget]);

  const activeServices = useMemo(() => {
    const baseList: ErpServiceItem[] =
      services.length > 0
        ? services.map((s) => {
            const live = getUnifiedServiceById(s.serviceId) ?? getUnifiedServiceById(s.serviceCode);
            if (!live) return s;
            const livePrice = Number(live.price ?? live.totalCustomerCharge ?? s.totalCustomerCharge ?? s.customerCharge ?? 0);
            return {
              ...s,
              name: live.name || s.name,
              categoryName: live.categoryName || s.categoryName,
              customerCharge: livePrice,
              totalCustomerCharge: livePrice,
              serviceCharge: live.serviceCharge ?? s.serviceCharge,
              govtFee: live.govtFee ?? s.govtFee,
              status: live.status,
              availability: live.availability,
            };
          })
        : unifiedServices.map((u) => ({
            id: Number(u.displayOrder ?? 0),
            serviceId: u.serviceId,
            serviceCode: u.serviceCode,
            serialNumber: u.serialNumber,
            name: u.name,
            categoryId: u.categoryId,
            categoryName: u.categoryName,
            subcategoryId: u.subcategoryId,
            subcategoryName: u.subcategoryName,
            description: u.description,
            displayOrder: u.displayOrder,
            serviceCharge: u.serviceCharge,
            serviceCost: 0,
            govtFee: u.govtFee,
            additionalCharges: u.additionalCharges,
            totalCustomerCharge: u.price,
            customerCharge: u.price,
            profitAmount: 0,
            termsAndConditions: 'Standard citizen service instructions apply.',
            status: u.status,
            availability: u.availability,
            sla: {
              processingMode: 'FIXED',
              expectedDays: u.slaDays,
              minDays: u.slaDays,
              maxDays: u.slaDays,
              dayType: 'CALENDAR',
              excludeHolidays: false,
              startEvent: 'ON_SUBMIT',
              pauseOnStatuses: [],
              warningThresholdPct: 80,
              breachThresholdHours: 24,
            },
            requiredDocuments: [],
            currentFormVersion: 1,
            formVersions: [],
            automationRules: [],
            processingTimeHistory: [],
            deletedAt: null,
            createdBy: 'SYSTEM',
            updatedBy: 'SYSTEM',
            createdAt: u.updatedAt || '',
            updatedAt: u.updatedAt || '',
          }));
    return baseList
      .filter((s) => s.status === 'Active' && s.availability === 'Available' && !s.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [services, unifiedServices, getUnifiedServiceById]);

  const resolveServicePrice = useCallback(
    (s: ErpServiceItem): number => {
      const live = getUnifiedServiceById(s.serviceId) ?? getUnifiedServiceById(s.serviceCode);
      return Number(live?.price ?? s.totalCustomerCharge ?? s.customerCharge ?? 0);
    },
    [getUnifiedServiceById]
  );

  const allowedCounters = useMemo(
    () =>
      (listData?.counters || []).filter(
        (c) => c.counterCode === 'COUNTER-1' || c.counterCode === 'COUNTER-2'
      ),
    [listData?.counters]
  );

  const handleOpenCreateModal = (prefillSlot?: string) => {
    const draft = loadFormDraft<typeof createForm>(createDraftKey);
    const defaultForm = {
      serviceIds: activeServices[0]?.serviceId ? [activeServices[0].serviceId] : [],
      customerName: '',
      fatherOrHusbandName: '',
      mobile: '',
      existingCustomerId: '',
      referenceNumber: '',
      remarks: '',
      appointmentDate: selectedDate,
      slotStartTime: prefillSlot || '',
      assignedStaffId: '',
      assignedCounterCode: '',
      capacityOverride: false,
      overrideReason: '',
    };
    if (draft) {
      setCreateForm({
        ...defaultForm,
        ...draft,
        ...(prefillSlot ? { appointmentDate: selectedDate, slotStartTime: prefillSlot } : {}),
      });
    } else {
      setCreateForm(defaultForm);
    }
    setCreateOpen(true);
  };

  useEffect(() => {
    if (!createOpen) return;
    const hasDraftContent = Boolean(
      createForm.customerName.trim() ||
        createForm.mobile.trim() ||
        createForm.existingCustomerId.trim() ||
        createForm.referenceNumber.trim() ||
        createForm.remarks.trim()
    );
    if (!hasDraftContent) return;
    saveFormDraft(createDraftKey, createForm);
  }, [createOpen, createDraftKey, createForm]);

  const handleOpenEditModal = (apt: AppointmentRecord) => {
    const initialIds =
      Array.isArray(apt.serviceItems) && apt.serviceItems.length > 0
        ? apt.serviceItems.map((item) => item.serviceId).filter(Boolean)
        : apt.serviceId
          ? [apt.serviceId]
          : [];
    setEditTarget(apt);
    setEditForm({
      serviceIds: initialIds,
      customerName: apt.customerName,
      fatherOrHusbandName: apt.fatherOrHusbandName || '',
      mobile: apt.mobile,
      existingCustomerId: apt.existingCustomerId || '',
      referenceNumber: apt.referenceNumber || '',
      remarks: apt.remarks || '',
      appointmentDate: apt.appointmentDate,
      slotStartTime: apt.slotStartTime,
      assignedStaffId: apt.assignedStaffId || '',
      assignedCounterCode: apt.assignedCounterCode || '',
      reason: '',
      capacityOverride: false,
    });
  };

  const handleSaveEditAppointment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    if (editForm.serviceIds.length === 0) {
      onShowToast('error', 'Service Required', 'Select at least 1 service for this appointment.');
      return;
    }
    setSavingEdit(true);
    try {
      const res = await appointmentApi.updateAppointment(editTarget.appointmentId, {
        serviceIds: editForm.serviceIds,
        serviceId: editForm.serviceIds[0],
        customerName: editForm.customerName.trim(),
        fatherOrHusbandName: editForm.fatherOrHusbandName.trim(),
        mobile: editForm.mobile.trim(),
        existingCustomerId: editForm.existingCustomerId.trim(),
        referenceNumber: editForm.referenceNumber.trim(),
        remarks: editForm.remarks.trim(),
        appointmentDate: editForm.appointmentDate,
        slotStartTime: editForm.slotStartTime,
        assignedStaffId: editForm.assignedStaffId || null,
        assignedCounterCode: editForm.assignedCounterCode || null,
        reason: editForm.reason.trim() || undefined,
        capacityOverride: editForm.capacityOverride,
      });
      await saveAppointmentToFirestore(res.data.appointment);
      onShowToast(
        'success',
        'Appointment Updated',
        `${res.data.appointment.appointmentId} (${res.data.appointment.tokenNumber})`
      );
      setEditTarget(null);
      emitApiSyncTopic(API_SYNC_TOPICS.appointments);
      void refreshUnifiedServices();
      void loadWorkspace();
    } catch (err) {
      onShowToast('error', 'Update Failed', err instanceof Error ? err.message : undefined);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleCreateAdminAppointment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createForm.serviceIds.length === 0) {
      onShowToast('error', 'Service Required', 'Select at least 1 service before confirming.');
      return;
    }
    setCreating(true);
    try {
      const res = await appointmentApi.createAdminAppointment({
        serviceIds: createForm.serviceIds,
        serviceId: createForm.serviceIds[0],
        customerName: createForm.customerName.trim(),
        fatherOrHusbandName: createForm.fatherOrHusbandName.trim() || undefined,
        mobile: createForm.mobile.trim(),
        existingCustomerId: createForm.existingCustomerId.trim() || undefined,
        referenceNumber: createForm.referenceNumber.trim() || undefined,
        remarks: createForm.remarks.trim() || undefined,
        appointmentDate: createForm.appointmentDate,
        slotStartTime: createForm.slotStartTime,
        assignedStaffId: createForm.assignedStaffId || undefined,
        assignedCounterCode: createForm.assignedCounterCode || undefined,
        capacityOverride: createForm.capacityOverride,
        overrideReason: createForm.capacityOverride ? createForm.overrideReason.trim() : undefined,
      });
      await saveAppointmentToFirestore(res.data.appointment);
      onShowToast(
        'success',
        'Appointment Confirmed',
        `${res.data.appointment.appointmentId} · Token ${res.data.appointment.tokenNumber}`
      );
      clearFormDraft(createDraftKey);
      setCreateOpen(false);
      setSelectedDate(createForm.appointmentDate);
      emitApiSyncTopic(API_SYNC_TOPICS.appointments);
      void refreshUnifiedServices();
      void loadWorkspace({ silent: true });
    } catch (err) {
      onShowToast('error', 'Booking Failed', err instanceof Error ? err.message : undefined);
    } finally {
      setCreating(false);
    }
  };

  const handleStatusChange = async (record: AppointmentRecord, nextStatus: AppointmentStatus) => {
    if (nextStatus === 'Cancelled') {
      setCancelTarget(record);
      setCancelReason('');
      return;
    }
    try {
      const res = await appointmentApi.updateStatus(record.appointmentId, { status: nextStatus });
      if (res.data?.appointment) {
        await saveAppointmentToFirestore(res.data.appointment);
      }
      onShowToast('success', 'Status Updated', `${record.appointmentId} → ${nextStatus}`);
      void loadWorkspace();
    } catch (err) {
      onShowToast('error', 'Update Failed', err instanceof Error ? err.message : undefined);
    }
  };

  const handleConfirmCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget) return;
    setCancelling(true);
    try {
      const res = await appointmentApi.updateStatus(cancelTarget.appointmentId, {
        status: 'Cancelled',
        reason: cancelReason.trim(),
      });
      if (res.data?.appointment) {
        await saveAppointmentToFirestore(res.data.appointment);
      }
      onShowToast(
        'info',
        'Appointment Cancelled',
        `${cancelTarget.appointmentId} slot freed for reuse.`
      );
      setCancelTarget(null);
      void loadWorkspace();
    } catch (err) {
      onShowToast('error', 'Cancellation Failed', err instanceof Error ? err.message : undefined);
    } finally {
      setCancelling(false);
    }
  };

  const handleConfirmReschedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleTarget) return;
    setRescheduling(true);
    try {
      const res = await appointmentApi.rescheduleAppointment(rescheduleTarget.appointmentId, {
        appointmentDate: rescheduleDate,
        slotStartTime: rescheduleSlot,
        reason: rescheduleReason.trim(),
        capacityOverride: rescheduleOverride,
      });
      await saveAppointmentToFirestore(res.data.appointment);
      onShowToast(
        'success',
        'Appointment Rescheduled',
        `${res.data.appointment.appointmentId} moved to ${formatAppointmentDateDDMMYYYY(rescheduleDate)} · ${formatTimeIST(res.data.appointment.slotStartTime)} (${res.data.appointment.tokenNumber})`
      );
      setRescheduleTarget(null);
      void loadWorkspace();
    } catch (err) {
      onShowToast('error', 'Reschedule Failed', err instanceof Error ? err.message : undefined);
    } finally {
      setRescheduling(false);
    }
  };

  const handleConfirmAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignTarget) return;
    setAssigning(true);
    try {
      const res = await appointmentApi.assignAppointment(assignTarget.appointmentId, {
        assignedStaffId: assignStaffId || undefined,
        assignedCounterCode: assignCounterCode || undefined,
        notes: assignNotes.trim() || undefined,
      });
      if (res.data?.appointment) {
        await saveAppointmentToFirestore(res.data.appointment);
      }
      onShowToast('success', 'Assignment Saved', `Updated desk assignment for ${assignTarget.appointmentId}`);
      setAssignTarget(null);
      void loadWorkspace();
    } catch (err) {
      onShowToast('error', 'Assignment Failed', err instanceof Error ? err.message : undefined);
    } finally {
      setAssigning(false);
    }
  };

  const handleInspectCustomerHistory = async (record: AppointmentRecord) => {
    try {
      const lookupKey = record.mobile || record.existingCustomerId || record.referenceNumber || '';
      const res = await appointmentApi.getCustomerHistory(lookupKey);
      setHistoryModal({
        mobile: res.data.mobile,
        customerName: res.data.customer?.fullName || record.customerName,
        matchedCustomerId: res.data.customer?.customerId || record.existingCustomerId,
        matchedReferenceNo: res.data.customer?.referenceNo || record.referenceNumber,
        appointments: res.data.appointments,
      });
    } catch (err) {
      onShowToast('error', 'History Lookup Failed', err instanceof Error ? err.message : undefined);
    }
  };

  const handleDownloadSlip = async (appointmentId: string) => {
    try {
      await appointmentApi.downloadAdminSlipPdf(appointmentId);
    } catch (err) {
      onShowToast('error', 'PDF Download Failed', err instanceof Error ? err.message : undefined);
    }
  };

  const summary = listData?.summary;
  const appointments = useMemo(() => {
    const apiItems = listData?.appointments || [];
    if (fsAppointments.length === 0) return apiItems;
    const byId = new Map<string, AppointmentRecord>();
    for (const item of fsAppointments) {
      if (activeTab !== 'register' && item.appointmentDate !== selectedDate) continue;
      if (statusFilter !== 'ALL' && item.status !== statusFilter) continue;
      if (sourceFilter !== 'ALL' && item.bookingSource !== sourceFilter) continue;
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const itemHay = (item.serviceItems || [])
          .map((si) => `${si.serviceName} ${si.serviceCode}`)
          .join(' ');
        const hay = `${item.appointmentId} ${item.tokenNumber} ${item.customerName} ${item.mobile} ${item.serviceName} ${item.serviceCode} ${itemHay} ${item.existingCustomerId || ''} ${item.referenceNumber || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      byId.set(item.appointmentId, item);
    }
    for (const item of apiItems) {
      const existing = byId.get(item.appointmentId);
      if (!existing || String(item.updatedAt || '').localeCompare(String(existing.updatedAt || '')) >= 0) {
        byId.set(item.appointmentId, item);
      }
    }
    return Array.from(byId.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }, [listData?.appointments, fsAppointments, activeTab, selectedDate, statusFilter, sourceFilter, searchQuery]);
  const settings = listData?.settings;

  const queueAppointments = useMemo(
    () =>
      [...appointments]
        .filter((a) => a.appointmentDate === selectedDate && a.status !== 'Cancelled')
        .sort((a, b) => a.tokenSequence - b.tokenSequence),
    [appointments, selectedDate]
  );

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-white flex items-center gap-2">
            <CalendarClock className="h-5 w-5 text-blue-800 dark:text-blue-400" />
            Appointments &amp; Daily Queue Desk
          </h1>
          <p className="text-xs text-neutral-600 dark:text-neutral-400 mt-0.5">
            Automatic confirmation · Shared capacity {summary?.dailyCapacity ?? 30} units/day · Public online OTP bookings &amp; Admin multi-service bookings
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShareOpen(true)}
            icon={<QrCode className="h-3.5 w-3.5" />}
          >
            Public Link &amp; QR
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadWorkspace()}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            Refresh
          </Button>
          {canAdd && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => handleOpenCreateModal()}
              icon={<Plus className="h-3.5 w-3.5" />}
            >
              New Admin Booking
            </Button>
          )}
        </div>
      </div>

      {/* KPI Metrics Row */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5">
          <div className="text-[11px] font-medium text-neutral-500">Units / Daily Cap</div>
          <div className="text-xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white mt-1">
            {summary?.totalActiveForDate ?? 0} / {summary?.dailyCapacity ?? 30}
          </div>
          <div className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-0.5">
            {summary?.remainingForDate ?? 30} units remaining ({formatAppointmentDateDDMMYYYY(selectedDate)})
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5">
          <div className="text-[11px] font-medium text-neutral-500">Public Online Bookings</div>
          <div className="text-xl font-bold font-mono tabular-nums text-sky-800 dark:text-sky-300 mt-1">
            {summary?.publicCount ?? 0}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">OTP verified self-service</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5">
          <div className="text-[11px] font-medium text-neutral-500">Admin Created</div>
          <div className="text-xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white mt-1">
            {summary?.adminCount ?? 0}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">Walk-in / phone desk</div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5">
          <div className="text-[11px] font-medium text-neutral-500">Checked In / Serving</div>
          <div className="text-xl font-bold font-mono tabular-nums text-blue-800 dark:text-blue-300 mt-1">
            {(summary?.checkedInCount ?? 0) + (summary?.servingCount ?? 0)}
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">
            Serving now: {summary?.servingCount ?? 0}
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-3.5 col-span-2 lg:col-span-1">
          <div className="text-[11px] font-medium text-neutral-500">Completed / Cancelled</div>
          <div className="text-xl font-bold font-mono tabular-nums text-neutral-950 dark:text-white mt-1">
            {summary?.completedCount ?? 0}{' '}
            <span className="text-sm font-normal text-neutral-500">/ {summary?.cancelledCount ?? 0}</span>
          </div>
          <div className="text-[11px] text-neutral-500 mt-0.5">
            No-show: {summary?.noShowCount ?? 0}
          </div>
        </div>
      </div>

      {/* Navigation Tabs & Filters */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 pb-3">
          <div className="flex items-center gap-1.5 overflow-x-auto">
            {[
              { key: 'calendar', label: 'Booking & Calendar' },
              { key: 'queue', label: "Today's Queue & Tokens" },
              { key: 'register', label: 'Appointment Slips / Register' },
            ].map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setActiveTab(t.key as typeof activeTab)}
                className={`px-3.5 py-2 text-xs font-semibold rounded-md whitespace-nowrap shrink-0 transition-colors ${
                  activeTab === t.key
                    ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                    : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeTab !== 'register' && (
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                className="h-8 px-2.5 text-xs font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            )}
            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              className="h-8 px-2.5 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="ALL">All Sources</option>
              <option value="Public Online Booking">Public Online Booking</option>
              <option value="Admin Created Booking">Admin Created Booking</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-8 px-2.5 text-xs bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            >
              <option value="ALL">All Statuses</option>
              <option value="Confirmed">Confirmed</option>
              <option value="Checked In">Checked In</option>
              <option value="Serving">Serving</option>
              <option value="Completed">Completed</option>
              <option value="No Show">No Show</option>
              <option value="Cancelled">Cancelled</option>
            </select>
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="ID, Token, Mobile, Name..."
                className="h-8 pl-8 pr-3 text-xs w-48 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
          </div>
        </div>

        {/* Slot Availability Grid on Calendar Tab */}
        {activeTab === 'calendar' && slotsData && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                15-Minute IST Slot Grid ({formatAppointmentDateDDMMYYYY(selectedDate)}) — {canAdd ? 'Click an open slot to book' : 'View slot occupancy'}
              </span>
              <span className="text-neutral-500 font-mono">
                {slotsData.bookedCount}/{slotsData.dailyCapacity} Occupied
              </span>
            </div>
            <div className="grid grid-cols-4 sm:grid-cols-8 md:grid-cols-10 lg:grid-cols-12 gap-1.5">
              {slotsData.slots.map((s) => {
                const open = s.status === 'AVAILABLE';
                return (
                  <button
                    key={s.slotStartTime}
                    type="button"
                    disabled={(!open || !canAdd) && s.status !== 'BOOKED'}
                    onClick={() => {
                      if (open && canAdd) {
                        handleOpenCreateModal(s.slotStartTime);
                      } else if (s.appointmentId) {
                        const match = appointments.find((a) => a.appointmentId === s.appointmentId);
                        if (match) setInspectTarget(match);
                      }
                    }}
                    className={`px-2 py-1.5 rounded border text-[11px] font-mono tabular-nums text-center transition-colors ${
                      open && canAdd
                        ? 'bg-white dark:bg-neutral-950 border-neutral-300 dark:border-neutral-700 hover:border-blue-700 text-neutral-900 dark:text-neutral-100'
                        : s.status === 'BOOKED'
                          ? 'bg-blue-50 dark:bg-blue-950/50 border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200 font-semibold'
                          : 'bg-neutral-100 dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800 text-neutral-400 cursor-not-allowed'
                    }`}
                    title={s.appointmentId ? `Booked: ${s.appointmentId}` : `${formatTimeIST(s.slotStartTime)} (${s.status})`}
                  >
                    {formatTimeIST(s.slotStartTime)}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Tab 1 & Tab 3 Table OR Tab 2 Queue Board */}
        {loading ? (
          <div className="py-10 text-center text-xs text-neutral-500">Loading appointments...</div>
        ) : activeTab === 'queue' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {queueAppointments.length === 0 ? (
              <div className="col-span-full py-10 text-center text-xs text-neutral-500">
                No active queue tokens for {formatAppointmentDateDDMMYYYY(selectedDate)}.
              </div>
            ) : (
              queueAppointments.map((apt) => (
                <div
                  key={apt.appointmentId}
                  className="p-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-950 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-lg font-mono font-bold text-blue-900 dark:text-blue-300 tabular-nums">
                        {apt.tokenNumber}
                      </div>
                      <div className="text-[11px] font-mono text-neutral-500">{apt.appointmentId}</div>
                    </div>
                    <span
                      className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${STATUS_BADGE_MAP[apt.status]}`}
                    >
                      {apt.status}
                    </span>
                  </div>

                  <div className="space-y-1 text-xs">
                    <div className="font-semibold text-neutral-950 dark:text-white">{apt.customerName}</div>
                    {(() => {
                      const items = synthesizeAppointmentServiceItems(apt);
                      const totalFee = apt.totalFee ?? apt.estimatedCharge;
                      const totalDur = apt.totalDurationMinutes ?? apt.slotDurationMinutes;
                      return (
                        <div className="text-neutral-600 dark:text-neutral-400">
                          <div className="truncate">
                            {items.length > 1
                              ? `${items.length} Services: ${items.map((i) => i.serviceName).join(' + ')}`
                              : `${apt.serviceName} (${apt.serviceCode})`}
                          </div>
                          <div className="font-mono text-[10px] text-neutral-500">
                            {formatINR(totalFee)} · {totalDur}m
                          </div>
                        </div>
                      );
                    })()}
                    <div className="font-mono text-neutral-600 dark:text-neutral-400">
                      {formatTimeIST(apt.slotStartTime)} · {apt.mobile}
                    </div>
                    {(apt.existingCustomerId || apt.referenceNumber) && (
                      <div className="text-[11px] font-mono text-neutral-500">
                        {apt.existingCustomerId ? `CID: ${apt.existingCustomerId}` : ''}
                        {apt.existingCustomerId && apt.referenceNumber ? ' · ' : ''}
                        {apt.referenceNumber ? `REF: ${apt.referenceNumber}` : ''}
                      </div>
                    )}
                    <div className="text-[11px] text-neutral-500">
                      Counter: {apt.assignedCounterCode || 'Unassigned'} · Staff:{' '}
                      {apt.assignedStaffName || 'Unassigned'}
                    </div>
                  </div>

                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-neutral-200 dark:border-neutral-800">
                      {apt.status === 'Confirmed' && (
                        <Button size="sm" variant="outline" onClick={() => void handleStatusChange(apt, 'Checked In')}>
                          Check In
                        </Button>
                      )}
                      {(apt.status === 'Confirmed' || apt.status === 'Checked In') && (
                        <Button size="sm" variant="primary" onClick={() => void handleStatusChange(apt, 'Serving')}>
                          Start Serving
                        </Button>
                      )}
                      {apt.status === 'Serving' && (
                        <Button size="sm" variant="primary" onClick={() => void handleStatusChange(apt, 'Completed')}>
                          Complete
                        </Button>
                      )}
                      {apt.status !== 'Completed' && apt.status !== 'No Show' && (
                        <Button size="sm" variant="outline" onClick={() => void handleStatusChange(apt, 'No Show')}>
                          No Show
                        </Button>
                      )}
                      {apt.status !== 'Completed' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => handleOpenEditModal(apt)}
                          icon={<Edit3 className="h-3 w-3" />}
                        >
                          Edit
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setAssignTarget(apt);
                          setAssignStaffId(apt.assignedStaffId || '');
                          setAssignCounterCode(apt.assignedCounterCode || '');
                          setAssignNotes('');
                        }}
                      >
                        Assign
                      </Button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-neutral-200 dark:border-neutral-800 text-[11px] uppercase tracking-wider text-neutral-500">
                  <th className="py-2.5 pr-3 font-semibold">Appointment / Token</th>
                  <th className="py-2.5 pr-3 font-semibold">Schedule (IST)</th>
                  <th className="py-2.5 pr-3 font-semibold">Customer</th>
                  <th className="py-2.5 pr-3 font-semibold">Service</th>
                  <th className="py-2.5 pr-3 font-semibold">Source &amp; Status</th>
                  <th className="py-2.5 pr-3 font-semibold">Counter / Staff</th>
                  <th className="py-2.5 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {appointments.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-neutral-500">
                      No appointments match the current filter.
                    </td>
                  </tr>
                ) : (
                  appointments.map((apt) => (
                    <tr key={apt.appointmentId} className="hover:bg-neutral-50 dark:hover:bg-neutral-950/60">
                      <td className="py-2.5 pr-3 align-top">
                        <div className="font-mono font-bold text-neutral-950 dark:text-white">
                          {apt.appointmentId}
                        </div>
                        <div className="font-mono text-[11px] font-semibold text-blue-800 dark:text-blue-300">
                          Token {apt.tokenNumber}
                        </div>
                        {apt.capacityOverride && (
                          <div className="text-[10px] text-amber-700 dark:text-amber-400 font-semibold mt-0.5">
                            Admin Override
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 align-top font-mono tabular-nums">
                        <div className="font-semibold text-neutral-900 dark:text-neutral-100">
                          {formatAppointmentDateDDMMYYYY(apt.appointmentDate)}
                        </div>
                        <div className="text-neutral-600 dark:text-neutral-400">
                          {formatTimeIST(apt.slotStartTime)}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 align-top">
                        <div className="font-semibold text-neutral-950 dark:text-white">
                          {apt.customerName}
                        </div>
                        <div className="font-mono text-neutral-600 dark:text-neutral-400">
                          {apt.mobile}{' '}
                          {apt.otpVerified && (
                            <span className="text-emerald-700 dark:text-emerald-400">(OTP)</span>
                          )}
                        </div>
                        {(apt.existingCustomerId || apt.referenceNumber) && (
                          <div className="text-[10px] font-mono text-neutral-500">
                            {apt.existingCustomerId ? `${apt.existingCustomerId}` : ''}
                            {apt.existingCustomerId && apt.referenceNumber ? ' · ' : ''}
                            {apt.referenceNumber ? `${apt.referenceNumber}` : ''}
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleInspectCustomerHistory(apt)}
                          className="text-[11px] text-blue-800 dark:text-blue-300 hover:underline inline-flex items-center gap-1 mt-0.5"
                        >
                          <History className="h-3 w-3" /> History
                        </button>
                      </td>
                      <td className="py-2.5 pr-3 align-top max-w-[220px]">
                        {(() => {
                          const items = synthesizeAppointmentServiceItems(apt);
                          const totalFee = apt.totalFee ?? apt.estimatedCharge;
                          const totalDur = apt.totalDurationMinutes ?? apt.slotDurationMinutes;
                          return (
                            <>
                              <div className="font-medium text-neutral-900 dark:text-neutral-100 truncate">
                                {items.length > 1
                                  ? `${items.length} Services: ${items[0].serviceName} +${items.length - 1}`
                                  : apt.serviceName}
                              </div>
                              <div className="text-[11px] text-neutral-500 font-mono truncate">
                                {items.length > 1
                                  ? items.map((i) => i.serviceCode).join(', ')
                                  : apt.serviceCode}{' '}
                                · {formatINR(totalFee)} · {totalDur}m
                              </div>
                            </>
                          );
                        })()}
                      </td>
                      <td className="py-2.5 pr-3 align-top space-y-1">
                        <div>
                          <span
                            className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold ${
                              SOURCE_BADGE_MAP[apt.bookingSource] || ''
                            }`}
                          >
                            {apt.bookingSource}
                          </span>
                        </div>
                        <div>
                          <span
                            className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold ${
                              STATUS_BADGE_MAP[apt.status]
                            }`}
                          >
                            {apt.status}
                          </span>
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 align-top">
                        <div>{apt.assignedCounterCode || '—'}</div>
                        <div className="text-[11px] text-neutral-500">{apt.assignedStaffName || 'Unassigned'}</div>
                      </td>
                      <td className="py-2.5 align-top text-right">
                        <div className="inline-flex items-center gap-1 flex-wrap justify-end">
                          <Button size="sm" variant="outline" onClick={() => setInspectTarget(apt)}>
                            Slip / Audit
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void handleDownloadSlip(apt.appointmentId)}
                            icon={<Download className="h-3 w-3" />}
                          >
                            PDF
                          </Button>
                          {canEdit && apt.status !== 'Completed' && apt.status !== 'Cancelled' && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => handleOpenEditModal(apt)}
                                icon={<Edit3 className="h-3 w-3" />}
                              >
                                Edit
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setRescheduleTarget(apt);
                                  setRescheduleDate(apt.appointmentDate);
                                  setRescheduleSlot('');
                                  setRescheduleReason('');
                                  setRescheduleOverride(false);
                                }}
                              >
                                Reschedule
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => void handleStatusChange(apt, 'Cancelled')}
                              >
                                Cancel
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal 1: Admin Create Appointment */}
      <Modal
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create Appointment (Admin / Counter Desk)"
        size="lg"
      >
        <form onSubmit={handleCreateAdminAppointment} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="sm:col-span-2">
              <MultiServiceSelector
                selectedServiceIds={createForm.serviceIds}
                onChange={(nextIds) =>
                  setCreateForm((prev) => ({
                    ...prev,
                    serviceIds: nextIds,
                  }))
                }
                services={activeServices}
                settings={settings}
                slotsData={createSlotsData}
                resolvePrice={resolveServicePrice}
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Customer Full Name *</label>
              <CustomerNameAutocomplete
                value={createForm.customerName}
                linkedCustomerId={createForm.existingCustomerId}
                customers={customers}
                loadingCustomers={loadingCustomers}
                onChange={(val) =>
                  setCreateForm((prev) => ({
                    ...prev,
                    customerName: val,
                  }))
                }
                onSelectCustomer={(found) => {
                  const cleanMob = resolveCustomerMobile10(found);
                  const refNo = getCustRefNo(found);
                  const careOf = resolveCustomerFatherOrHusband(found);
                  setCreateForm((prev) => ({
                    ...prev,
                    customerName: String(found.fullName || found.name || '').trim(),
                    mobile: cleanMob || prev.mobile,
                    existingCustomerId: found.customerId || '',
                    referenceNumber: refNo || '',
                    fatherOrHusbandName:
                      careOf || (prev.existingCustomerId ? '' : prev.fatherOrHusbandName),
                  }));
                }}
                onClearLink={() =>
                  setCreateForm((prev) => ({
                    ...prev,
                    existingCustomerId: '',
                    referenceNumber: '',
                  }))
                }
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">10-Digit Mobile *</label>
              <input
                type="tel"
                required
                value={createForm.mobile}
                onChange={(e) =>
                  setCreateForm({
                    ...createForm,
                    mobile: e.target.value.replace(/\D/g, '').slice(0, 10),
                  })
                }
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Existing Customer ID (Optional)</label>
              <input
                type="text"
                list="erp-customer-ids"
                value={createForm.existingCustomerId}
                onChange={(e) => {
                  const cid = e.target.value;
                  const found = customers.find(
                    (c) => c.customerId.toUpperCase() === cid.trim().toUpperCase()
                  );
                  setCreateForm((prev) => ({
                    ...prev,
                    existingCustomerId: cid,
                    referenceNumber: found ? getCustRefNo(found) : prev.referenceNumber,
                    customerName:
                      found ? found.fullName || found.name || prev.customerName : prev.customerName,
                    fatherOrHusbandName: found
                      ? resolveCustomerFatherOrHusband(found) || prev.fatherOrHusbandName
                      : prev.fatherOrHusbandName,
                    mobile: found
                      ? resolveCustomerMobile10(found) || prev.mobile
                      : prev.mobile,
                  }));
                }}
                placeholder="MCC-2026-27-..."
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              />
              <datalist id="erp-customer-ids">
                {customers.slice(0, 100).map((c) => (
                  <option key={c.customerId} value={c.customerId}>
                    {c.fullName || c.name} ({resolveCustomerMobile10(c)}) · {getCustRefNo(c)}
                  </option>
                ))}
              </datalist>
            </div>
            <div>
              <label className="block font-semibold mb-1">Customer REF NO (Optional)</label>
              <input
                type="text"
                list="erp-customer-refs"
                value={createForm.referenceNumber}
                onChange={(e) => {
                  const ref = e.target.value;
                  const found = customers.find(
                    (c) => getCustRefNo(c).toUpperCase() === ref.trim().toUpperCase()
                  );
                  setCreateForm((prev) => ({
                    ...prev,
                    referenceNumber: ref,
                    existingCustomerId: found ? found.customerId : prev.existingCustomerId,
                    customerName:
                      found ? found.fullName || found.name || prev.customerName : prev.customerName,
                    fatherOrHusbandName: found
                      ? resolveCustomerFatherOrHusband(found) || prev.fatherOrHusbandName
                      : prev.fatherOrHusbandName,
                    mobile: found
                      ? resolveCustomerMobile10(found) || prev.mobile
                      : prev.mobile,
                  }));
                }}
                placeholder="MCR-2026-27-..."
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              />
              <datalist id="erp-customer-refs">
                {customers.slice(0, 100).map((c) => {
                  const refVal = getCustRefNo(c);
                  return (
                    <option key={refVal || c.customerId} value={refVal}>
                      {c.fullName || c.name} ({c.customerId})
                    </option>
                  );
                })}
              </datalist>
            </div>
            <div>
              <label className="block font-semibold mb-1">Father / Husband Name</label>
              <input
                type="text"
                value={createForm.fatherOrHusbandName}
                onChange={(e) =>
                  setCreateForm({ ...createForm, fatherOrHusbandName: e.target.value })
                }
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Appointment Date (IST) *</label>
              <input
                type="date"
                required
                value={createForm.appointmentDate}
                onChange={(e) =>
                  setCreateForm({ ...createForm, appointmentDate: e.target.value, slotStartTime: '' })
                }
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Slot Start Time (IST) *</label>
              {createForm.capacityOverride ? (
                <AmPmTimePicker
                  value24={createForm.slotStartTime || '09:30'}
                  onChange24={(next) => setCreateForm({ ...createForm, slotStartTime: next })}
                  showPreview={false}
                />
              ) : (
                <select
                  required
                  value={createForm.slotStartTime}
                  onChange={(e) => setCreateForm({ ...createForm, slotStartTime: e.target.value })}
                  className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                >
                  <option value="">Select open slot...</option>
                  {(createSlotsData?.slots || [])
                    .filter((s) => s.status === 'AVAILABLE')
                    .map((s) => (
                      <option key={s.slotStartTime} value={s.slotStartTime}>
                        {s.label}
                      </option>
                    ))}
                </select>
              )}
            </div>
            <div>
              <label className="block font-semibold mb-1">Assign Counter</label>
              <select
                value={createForm.assignedCounterCode}
                onChange={(e) =>
                  setCreateForm({ ...createForm, assignedCounterCode: e.target.value })
                }
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              >
                <option value="">Unassigned</option>
                {allowedCounters.map((c) => (
                  <option key={c.counterCode} value={c.counterCode}>
                    {c.counterCode} — {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold mb-1">Assign Staff</label>
              <select
                value={createForm.assignedStaffId}
                onChange={(e) => setCreateForm({ ...createForm, assignedStaffId: e.target.value })}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              >
                <option value="">Unassigned</option>
                {(listData?.staffDirectory || []).map((u) => (
                  <option key={u.userId} value={u.userId}>
                    {u.fullName} ({u.role})
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="block font-semibold mb-1">Reference / Remarks</label>
              <input
                type="text"
                value={createForm.remarks}
                onChange={(e) => setCreateForm({ ...createForm, remarks: e.target.value })}
                placeholder="Notes or application reference"
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              />
            </div>
          </div>

          {canInternalOverride && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 space-y-2">
              <label className="flex items-center gap-2 font-semibold text-amber-950 dark:text-amber-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={createForm.capacityOverride}
                  onChange={(e) =>
                    setCreateForm({
                      ...createForm,
                      capacityOverride: e.target.checked,
                      slotStartTime:
                        e.target.checked && !createForm.slotStartTime
                          ? '09:30'
                          : createForm.slotStartTime,
                    })
                  }
                />
                <ShieldAlert className="h-4 w-4" />
                Admin/Staff Time & Schedule Override (Audit Logged)
              </label>
              {createForm.capacityOverride && (
                <input
                  type="text"
                  required
                  value={createForm.overrideReason}
                  onChange={(e) => setCreateForm({ ...createForm, overrideReason: e.target.value })}
                  placeholder="Mandatory override justification reason (min 5 characters)..."
                  className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-amber-300 dark:border-amber-700 rounded-md"
                />
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                clearFormDraft(createDraftKey);
                setCreateOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={creating}>
              Confirm Booking
            </Button>
          </div>
        </form>
      </Modal>

      {/* Modal 1B: Edit Appointment */}
      <Modal
        isOpen={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={`Edit Appointment — ${editTarget?.appointmentId || ''} (${editTarget?.tokenNumber || ''})`}
        size="lg"
      >
        {editTarget && (
          <form onSubmit={handleSaveEditAppointment} className="space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <MultiServiceSelector
                  selectedServiceIds={editForm.serviceIds}
                  onChange={(nextIds) =>
                    setEditForm((prev) => ({
                      ...prev,
                      serviceIds: nextIds,
                    }))
                  }
                  services={activeServices}
                  settings={settings}
                  slotsData={editSlotsData}
                  resolvePrice={resolveServicePrice}
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Customer Full Name *</label>
                <CustomerNameAutocomplete
                  value={editForm.customerName}
                  linkedCustomerId={editForm.existingCustomerId}
                  customers={customers}
                  loadingCustomers={loadingCustomers}
                  onChange={(val) => setEditForm((prev) => ({ ...prev, customerName: val }))}
                  onSelectCustomer={(found) => {
                    const cleanMob = resolveCustomerMobile10(found);
                    const refNo = getCustRefNo(found);
                    const careOf = resolveCustomerFatherOrHusband(found);
                    setEditForm((prev) => ({
                      ...prev,
                      customerName: String(found.fullName || found.name || '').trim(),
                      mobile: cleanMob || prev.mobile,
                      existingCustomerId: found.customerId || '',
                      referenceNumber: refNo || '',
                      fatherOrHusbandName:
                        careOf || (prev.existingCustomerId ? '' : prev.fatherOrHusbandName),
                    }));
                  }}
                  onClearLink={() =>
                    setEditForm((prev) => ({
                      ...prev,
                      existingCustomerId: '',
                      referenceNumber: '',
                    }))
                  }
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">10-Digit Mobile *</label>
                <input
                  type="tel"
                  required
                  value={editForm.mobile}
                  onChange={(e) =>
                    setEditForm({
                      ...editForm,
                      mobile: e.target.value.replace(/\D/g, '').slice(0, 10),
                    })
                  }
                  className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Existing Customer ID</label>
                <input
                  type="text"
                  list="erp-customer-ids"
                  value={editForm.existingCustomerId}
                  onChange={(e) => {
                    const cid = e.target.value;
                    const found = customers.find(
                      (c) => c.customerId.toUpperCase() === cid.trim().toUpperCase()
                    );
                    setEditForm((prev) => ({
                      ...prev,
                      existingCustomerId: cid,
                      referenceNumber: found ? getCustRefNo(found) : prev.referenceNumber,
                      customerName: found
                        ? found.fullName || found.name || prev.customerName
                        : prev.customerName,
                      fatherOrHusbandName: found
                        ? resolveCustomerFatherOrHusband(found) || prev.fatherOrHusbandName
                        : prev.fatherOrHusbandName,
                      mobile: found
                        ? resolveCustomerMobile10(found) || prev.mobile
                        : prev.mobile,
                    }));
                  }}
                  placeholder="MCC-2026-27-..."
                  className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Customer REF NO</label>
                <input
                  type="text"
                  list="erp-customer-refs"
                  value={editForm.referenceNumber}
                  onChange={(e) => {
                    const ref = e.target.value;
                    const found = customers.find(
                      (c) => getCustRefNo(c).toUpperCase() === ref.trim().toUpperCase()
                    );
                    setEditForm((prev) => ({
                      ...prev,
                      referenceNumber: ref,
                      existingCustomerId: found ? found.customerId : prev.existingCustomerId,
                      customerName: found
                        ? found.fullName || found.name || prev.customerName
                        : prev.customerName,
                      fatherOrHusbandName: found
                        ? resolveCustomerFatherOrHusband(found) || prev.fatherOrHusbandName
                        : prev.fatherOrHusbandName,
                      mobile: found
                        ? resolveCustomerMobile10(found) || prev.mobile
                        : prev.mobile,
                    }));
                  }}
                  placeholder="MCR-2026-27-..."
                  className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Father / Husband Name</label>
                <input
                  type="text"
                  value={editForm.fatherOrHusbandName}
                  onChange={(e) =>
                    setEditForm({ ...editForm, fatherOrHusbandName: e.target.value })
                  }
                  className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Appointment Date (DD-MM-YYYY: {formatAppointmentDateDDMMYYYY(editForm.appointmentDate)}) *</label>
                <input
                  type="date"
                  required
                  value={editForm.appointmentDate}
                  onChange={(e) =>
                    setEditForm({ ...editForm, appointmentDate: e.target.value, slotStartTime: '' })
                  }
                  className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Appointment Time (IST) *</label>
                <select
                  required
                  value={editForm.slotStartTime}
                  onChange={(e) => setEditForm({ ...editForm, slotStartTime: e.target.value })}
                  className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                >
                  <option value="">Select slot...</option>
                  {editForm.appointmentDate === editTarget.appointmentDate &&
                    editTarget.slotStartTime &&
                    (!editSlotsData ||
                      editSlotsData.slots.some(
                        (s) =>
                          s.slotStartTime === editTarget.slotStartTime && s.status === 'AVAILABLE'
                      )) && (
                      <option value={editTarget.slotStartTime}>
                        {formatTimeIST(editTarget.slotStartTime)} (Current Slot)
                      </option>
                    )}
                  {(editSlotsData?.slots || [])
                    .filter((s) => s.status === 'AVAILABLE' && s.slotStartTime !== editTarget.slotStartTime)
                    .map((s) => (
                      <option key={s.slotStartTime} value={s.slotStartTime}>
                        {formatTimeIST(s.slotStartTime)} ({s.label})
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold mb-1">Counter Desk</label>
                <select
                  value={editForm.assignedCounterCode}
                  onChange={(e) =>
                    setEditForm({ ...editForm, assignedCounterCode: e.target.value })
                  }
                  className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                >
                  <option value="">Unassigned</option>
                  {allowedCounters.map((c) => (
                    <option key={c.counterCode} value={c.counterCode}>
                      {c.counterCode} — {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold mb-1">Staff Operator</label>
                <select
                  value={editForm.assignedStaffId}
                  onChange={(e) => setEditForm({ ...editForm, assignedStaffId: e.target.value })}
                  className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                >
                  <option value="">Unassigned</option>
                  {(listData?.staffDirectory || []).map((u) => (
                    <option key={u.userId} value={u.userId}>
                      {u.fullName} ({u.role})
                    </option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="block font-semibold mb-1">Remarks</label>
                <input
                  type="text"
                  value={editForm.remarks}
                  onChange={(e) => setEditForm({ ...editForm, remarks: e.target.value })}
                  className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block font-semibold mb-1">Edit Audit Reason (Optional)</label>
                <input
                  type="text"
                  value={editForm.reason}
                  onChange={(e) => setEditForm({ ...editForm, reason: e.target.value })}
                  placeholder="Why was this appointment updated?"
                  className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setEditTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={savingEdit}>
                Save Changes
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Modal 2: Share Public Booking Link & WhatsApp QR Poster */}
      <Modal
        isOpen={shareOpen}
        onClose={() => setShareOpen(false)}
        title="Public Online Booking URL & WhatsApp QR Code"
        size="md"
      >
        <div className="space-y-4 text-xs text-center">
          <p className="text-neutral-600 dark:text-neutral-300">
            Print this QR poster at the shop counter or share the direct link on WhatsApp so citizens can book verified appointments online.
          </p>
          <div className="p-5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 inline-block">
            {publicQrUrl ? (
              <img src={publicQrUrl} alt="Public Booking QR" className="h-52 w-52 mx-auto" />
            ) : (
              <div className="h-52 w-52 flex items-center justify-center text-neutral-400">
                Generating QR...
              </div>
            )}
            <div className="mt-2 font-bold text-sm text-neutral-950 dark:text-white">
              {companyProfile?.companyName || 'MUN COMPUTER'}
            </div>
            <div className="text-[11px] text-neutral-500">
              Scan to Book Appointment · Instant Queue Token
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={publicBookingUrl}
              className="flex-1 h-9 px-3 font-mono text-xs bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 rounded-md"
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void navigator.clipboard?.writeText(publicBookingUrl);
                onShowToast('success', 'Copied Link', publicBookingUrl);
              }}
              icon={<Copy className="h-3.5 w-3.5" />}
            >
              Copy
            </Button>
            <a
              href={publicBookingUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-neutral-950 text-white hover:bg-neutral-800 dark:bg-white dark:text-neutral-950 dark:hover:bg-neutral-200 transition-colors"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open
            </a>
          </div>
          {publicQrUrl && (
            <div className="flex justify-center gap-2">
              <a
                href={publicQrUrl}
                download="MUN_COMPUTER_Appointment_QR.png"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md border border-neutral-300 hover:bg-neutral-50"
              >
                <Download className="h-3.5 w-3.5" />
                Download QR Image (PNG)
              </a>
            </div>
          )}
        </div>
      </Modal>

      {/* Modal 3: Reschedule */}
      <Modal
        isOpen={Boolean(rescheduleTarget)}
        onClose={() => setRescheduleTarget(null)}
        title={`Reschedule ${rescheduleTarget?.appointmentId || ''}`}
        size="md"
      >
        <form onSubmit={handleConfirmReschedule} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold mb-1">New Appointment Date (IST) *</label>
            <input
              type="date"
              required
              value={rescheduleDate}
              onChange={(e) => {
                setRescheduleDate(e.target.value);
                setRescheduleSlot('');
              }}
              className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
            />
          </div>
          <div>
            <label className="block font-semibold mb-1">New Slot Start Time (IST) *</label>
            {rescheduleOverride ? (
              <AmPmTimePicker
                value24={rescheduleSlot || '09:30'}
                onChange24={(next) => setRescheduleSlot(next)}
                showPreview={false}
              />
            ) : (
              <select
                required
                value={rescheduleSlot}
                onChange={(e) => setRescheduleSlot(e.target.value)}
                className="w-full h-9 px-3 font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
              >
                <option value="">Select available slot...</option>
                {(rescheduleSlots?.slots || [])
                  .filter((s) => s.status === 'AVAILABLE')
                  .map((s) => (
                    <option key={s.slotStartTime} value={s.slotStartTime}>
                      {s.label}
                    </option>
                  ))}
              </select>
            )}
          </div>
          <div>
            <label className="block font-semibold mb-1">Reschedule Reason *</label>
            <input
              type="text"
              required
              value={rescheduleReason}
              onChange={(e) => setRescheduleReason(e.target.value)}
              placeholder="Customer requested reschedule / counter unavailability..."
              className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
            />
          </div>
          {isAdmin && (
            <label className="flex items-center gap-2 font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={rescheduleOverride}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setRescheduleOverride(checked);
                  if (checked && !rescheduleSlot) {
                    setRescheduleSlot(rescheduleTarget?.slotStartTime || '09:30');
                  }
                }}
              />
              Admin Capacity Override
            </label>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setRescheduleTarget(null)}>
              Close
            </Button>
            <Button type="submit" variant="primary" loading={rescheduling}>
              Confirm Reschedule
            </Button>
          </div>
        </form>
      </Modal>

      {/* Modal 4: Assign Staff / Counter */}
      <Modal
        isOpen={Boolean(assignTarget)}
        onClose={() => setAssignTarget(null)}
        title={`Assign Counter / Staff — ${assignTarget?.appointmentId || ''}`}
        size="sm"
      >
        <form onSubmit={handleConfirmAssign} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold mb-1">Counter Desk</label>
            <select
              value={assignCounterCode}
              onChange={(e) => setAssignCounterCode(e.target.value)}
              className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
            >
              <option value="">Unassigned</option>
              {allowedCounters.map((c) => (
                <option key={c.counterCode} value={c.counterCode}>
                  {c.counterCode} — {c.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block font-semibold mb-1">Operator / Staff</label>
            <select
              value={assignStaffId}
              onChange={(e) => setAssignStaffId(e.target.value)}
              className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
            >
              <option value="">Unassigned</option>
              {(listData?.staffDirectory || []).map((u) => (
                <option key={u.userId} value={u.userId}>
                  {u.fullName} ({u.role})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block font-semibold mb-1">Assignment Note</label>
            <input
              type="text"
              value={assignNotes}
              onChange={(e) => setAssignNotes(e.target.value)}
              className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setAssignTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={assigning}>
              Save Assignment
            </Button>
          </div>
        </form>
      </Modal>

      {/* Modal 5: Cancel Reason */}
      <Modal
        isOpen={Boolean(cancelTarget)}
        onClose={() => setCancelTarget(null)}
        title={`Cancel Appointment ${cancelTarget?.appointmentId || ''}`}
        size="sm"
      >
        <form onSubmit={handleConfirmCancel} className="space-y-4 text-xs">
          <div className="p-3 rounded bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>
              Cancelling frees the {formatTimeIST(cancelTarget?.slotStartTime)} slot and restores daily capacity while retaining full audit history.
            </span>
          </div>
          <div>
            <label className="block font-semibold mb-1">Cancellation Reason *</label>
            <input
              type="text"
              required
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Customer requested cancellation..."
              className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setCancelTarget(null)}>
              Keep Booking
            </Button>
            <Button type="submit" variant="danger" loading={cancelling}>
              Confirm Cancel
            </Button>
          </div>
        </form>
      </Modal>

      {/* Modal 6: Inspect Slip & Audit Trail */}
      <Modal
        isOpen={Boolean(inspectTarget)}
        onClose={() => setInspectTarget(null)}
        title={`Appointment Slip & Audit — ${inspectTarget?.appointmentId || ''}`}
        size="lg"
      >
        {inspectTarget && (
          <div className="space-y-5 text-xs">
            {companyProfile && (
              <PrintDocumentHeader
                company={companyProfile}
                documentTitle="Appointment Confirmation Slip"
                referenceNo={inspectTarget.appointmentId}
                secondaryRefLabel={`Token ${inspectTarget.tokenNumber}`}
                dateValue={inspectTarget.appointmentDate}
                rightBadgeText={inspectTarget.status.toUpperCase()}
              />
            )}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-center">
              <div className="md:col-span-2 grid grid-cols-2 gap-2.5">
                <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                  <div className="text-neutral-500">Customer</div>
                  <div className="font-semibold">{inspectTarget.customerName}</div>
                  <div className="font-mono text-neutral-500">{inspectTarget.mobile}</div>
                  {(inspectTarget.existingCustomerId || inspectTarget.referenceNumber) && (
                    <div className="text-[11px] font-mono text-neutral-500 mt-0.5">
                      {inspectTarget.existingCustomerId ? `CID: ${inspectTarget.existingCustomerId}` : ''}
                      {inspectTarget.existingCustomerId && inspectTarget.referenceNumber ? ' · ' : ''}
                      {inspectTarget.referenceNumber ? `REF: ${inspectTarget.referenceNumber}` : ''}
                    </div>
                  )}
                </div>
                <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800">
                  <div className="text-neutral-500">Schedule (IST)</div>
                  <div className="font-mono font-bold">
                    {formatAppointmentDateDDMMYYYY(inspectTarget.appointmentDate)} · {formatTimeIST(inspectTarget.slotStartTime)}
                  </div>
                  <div>{inspectTarget.bookingSource}</div>
                </div>
                <div className="col-span-2 p-2.5 rounded border border-neutral-200 dark:border-neutral-800 space-y-1">
                  {(() => {
                    const items: AppointmentServiceItem[] = synthesizeAppointmentServiceItems(inspectTarget);
                    const totalFee = inspectTarget.totalFee ?? inspectTarget.estimatedCharge;
                    const totalDur =
                      inspectTarget.totalDurationMinutes ?? inspectTarget.slotDurationMinutes;
                    const totalUnits = inspectTarget.totalCapacityUnits ?? 1;
                    return (
                      <>
                        <div className="flex items-center justify-between text-neutral-500">
                          <span>Services ({items.length})</span>
                          <span className="font-mono font-semibold text-neutral-900 dark:text-neutral-100">
                            {totalDur} min · {totalUnits} unit{totalUnits === 1 ? '' : 's'} ·{' '}
                            {formatINR(totalFee)}
                          </span>
                        </div>
                        <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
                          {items.map((item, idx) => (
                            <div
                              key={item.itemId || `${item.serviceId}-${idx}`}
                              className="py-1 flex items-center justify-between gap-2"
                            >
                              <span className="font-semibold">
                                {idx + 1}. {item.serviceName}{' '}
                                <span className="font-mono text-[10px] text-neutral-500">
                                  ({item.serviceCode})
                                </span>
                              </span>
                              <span className="font-mono text-[11px] text-neutral-600 dark:text-neutral-400 shrink-0">
                                {item.durationSnapshot}m · {formatINR(item.feeSnapshot)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>
              <div className="text-center p-3 border border-neutral-200 dark:border-neutral-800 rounded-lg">
                {inspectSlipQr && (
                  <img src={inspectSlipQr} alt="Slip QR" className="h-28 w-28 mx-auto" />
                )}
                <div className="text-[10px] font-mono text-neutral-500 mt-1">
                  {inspectTarget.appointmentId}
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="font-bold text-neutral-900 dark:text-white">Audit History</div>
              <div className="max-h-48 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-md">
                {inspectTarget.auditHistory.map((ev, idx) => (
                  <div key={idx} className="p-2.5 flex items-start justify-between gap-2">
                    <div>
                      <span className="font-mono font-bold">{ev.action}</span> by{' '}
                      <span className="font-mono">{ev.actorUserId}</span>
                      {ev.reason && <div className="text-neutral-600">Reason: {ev.reason}</div>}
                      {ev.notes && <div className="text-neutral-500">{ev.notes}</div>}
                    </div>
                    <div className="text-[11px] font-mono text-neutral-500 shrink-0">
                      {formatDateTimeIST(ev.at)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 print:hidden">
              <Button variant="outline" size="sm" onClick={() => window.print()} icon={<Printer className="h-3.5 w-3.5" />}>
                Print
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleDownloadSlip(inspectTarget.appointmentId)}
                icon={<Download className="h-3.5 w-3.5" />}
              >
                Download PDF Slip
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Modal 7: Customer Appointment History */}
      <Modal
        isOpen={Boolean(historyModal)}
        onClose={() => setHistoryModal(null)}
        title={`Customer Appointment History — ${historyModal?.customerName || ''}`}
        size="md"
      >
        {historyModal && (
          <div className="space-y-3 text-xs">
            <div className="p-3 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
              <div>
                <div className="font-semibold">{historyModal.customerName}</div>
                <div className="font-mono text-neutral-500">{historyModal.mobile}</div>
              </div>
              {(historyModal.matchedCustomerId || historyModal.matchedReferenceNo) && (
                <div className="font-mono font-bold text-blue-800 dark:text-blue-300 text-right">
                  {historyModal.matchedCustomerId ? <div>CID: {historyModal.matchedCustomerId}</div> : null}
                  {historyModal.matchedReferenceNo ? <div className="text-[11px]">REF: {historyModal.matchedReferenceNo}</div> : null}
                </div>
              )}
            </div>
            <div className="divide-y divide-neutral-200 dark:divide-neutral-800 max-h-72 overflow-y-auto">
              {historyModal.appointments.map((a) => {
                const items = synthesizeAppointmentServiceItems(a);
                return (
                  <div key={a.appointmentId} className="py-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-mono font-bold">{a.appointmentId} ({a.tokenNumber})</div>
                      <div className="text-neutral-600 dark:text-neutral-400">
                        {items.length > 1
                          ? `${items.length} Services: ${items.map((i) => i.serviceName).join(', ')}`
                          : `${a.serviceName} (${a.serviceCode})`}
                      </div>
                    </div>
                    <div className="text-right font-mono">
                      <div>{formatAppointmentDateDDMMYYYY(a.appointmentDate)} · {formatTimeIST(a.slotStartTime)}</div>
                      <span className="text-[11px] font-semibold">{a.status}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
