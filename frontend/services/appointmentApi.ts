import {
  AppointmentConfirmationSlip as BaseAppointmentConfirmationSlip,
  AppointmentHolidayRecord,
  AppointmentRecord as BaseAppointmentRecord,
  AppointmentSettings as BaseAppointmentSettings,
  AppointmentSlotInfo as BaseAppointmentSlotInfo,
  AppointmentStatus,
  ServiceAppointmentSetting,
} from '../modules/types';
import type {
  AppointmentServiceItem,
  AppointmentServiceItemStatus,
} from '../../shared/appointmentHelpers';
import { apiRequest } from './apiClient';
import { getAuthToken } from './securityApi';

export type { AppointmentServiceItem, AppointmentServiceItemStatus };

export interface AppointmentSettings extends BaseAppointmentSettings {
  maxServicesPerAppointment?: number;
  publicSlotsRequireOtp?: boolean;
}

export interface AppointmentRecord extends BaseAppointmentRecord {
  serviceItems?: AppointmentServiceItem[];
  totalServices?: number;
  totalFee?: number;
  totalDurationMinutes?: number;
  totalCapacityUnits?: number;
}

export interface AppointmentSlotInfo extends BaseAppointmentSlotInfo {
  bookingEndTime?: string;
  bookingEndTimeDisplay?: string;
  requiredDurationMinutes?: number;
  requiredUnits?: number;
  contiguousFit?: boolean;
}

export interface AppointmentConfirmationSlip extends BaseAppointmentConfirmationSlip {
  serviceItems?: AppointmentServiceItem[];
  totalServices?: number;
  totalFee?: number;
  totalDurationMinutes?: number;
  totalCapacityUnits?: number;
}

export interface PublicAppointmentServiceItem {
  serviceId: string;
  serviceCode: string;
  name: string;
  categoryName: string;
  subcategoryName: string | null;
  description: string;
  price?: number;
  serviceCharge?: number;
  govtFee?: number;
  totalCustomerCharge?: number;
  customerCharge: number;
  estimatedTimeHours: number;
  durationMinutes?: number;
  capacityUnits?: number;
  appointmentBookingEnabled?: boolean;
  appointmentSettings?: ServiceAppointmentSetting | null;
}

export interface PublicAppointmentConfig {
  publicBookingEnabled: boolean;
  confirmationMode: 'AUTOMATIC' | 'MANUAL';
  otpRequired: boolean;
  publicSlotsRequireOtp?: boolean;
  dailyCapacity: number;
  slotDurationMinutes: number;
  timezone: 'Asia/Kolkata';
  workingDays: number[];
  startTime: string;
  endTime: string;
  startTimeDisplay?: string;
  endTimeDisplay?: string;
  lunchBreakEnabled?: boolean;
  lunchStartTime?: string;
  lunchEndTime?: string;
  lunchStartTimeDisplay?: string;
  lunchEndTimeDisplay?: string;
  advanceBookingDays: number;
  minAdvanceBookingMinutes?: number;
  cancelCutoffMinutes?: number;
  maxCustomersPerSlot?: number;
  maxServicesPerAppointment?: number;
  perServiceSettings?: Record<string, ServiceAppointmentSetting>;
  holidays?: AppointmentHolidayRecord[];
  appointmentPrefix: string;
  todayIst: string;
  company: {
    companyName: string;
    addressLine: string;
    postOffice: string;
    policeStation: string;
    district: string;
    stateName: string;
    countryName: string;
    pinCode: string;
    mobile: string;
    whatsapp: string;
    email: string;
    website: string;
    logoUrl: string;
  };
  services: PublicAppointmentServiceItem[];
}

export interface AppointmentSlotsResponse {
  date: string;
  isWorkingDay: boolean;
  isClosed?: boolean;
  isHoliday?: boolean;
  isSpecialWorkingDay?: boolean;
  closedReason?: string | null;
  holidayInfo?: AppointmentHolidayRecord | null;
  bookingEnabled?: boolean;
  isPastDate: boolean;
  isWithinWindow: boolean;
  dailyCapacity: number;
  bookedCount: number;
  remainingCapacity: number;
  publicBookingEnabled?: boolean;
  timezone?: string;
  startTime?: string;
  endTime?: string;
  startTimeDisplay?: string;
  endTimeDisplay?: string;
  lunchBreakEnabled?: boolean;
  lunchStartTime?: string;
  lunchEndTime?: string;
  lunchStartTimeDisplay?: string;
  lunchEndTimeDisplay?: string;
  slotDurationMinutes?: number;
  requiredDurationMinutes?: number;
  requiredUnits?: number;
  maxCustomersPerSlot?: number;
  minAdvanceBookingMinutes?: number;
  nextAvailableWorkingDate?: string | null;
  nextAvailableSlot?: string | null;
  slots: AppointmentSlotInfo[];
}

export interface AdminAppointmentsListResponse {
  appointments: AppointmentRecord[];
  todayIst: string;
  summaryDate: string;
  summary: {
    totalActiveForDate: number;
    dailyCapacity: number;
    remainingForDate: number;
    confirmedCount: number;
    checkedInCount: number;
    waitingCount?: number;
    servingCount: number;
    inProgressCount?: number;
    completedCount: number;
    cancelledCount: number;
    noShowCount: number;
    publicCount: number;
    portalCount?: number;
    adminCount: number;
  };
  settings: AppointmentSettings;
  staffDirectory: Array<{ userId: string; fullName: string; role: string }>;
  counters: Array<{ id: number; counterCode: string; name: string; assignedUserId: string }>;
}

export interface AppointmentReportsResponse {
  todayIst: string;
  filters: {
    dateFrom: string | null;
    dateTo: string | null;
    serviceId: string | null;
    status: string | null;
  };
  counts: {
    total: number;
    today: number;
    upcoming: number;
    confirmed: number;
    checkedIn: number;
    waiting: number;
    serving: number;
    inProgress: number;
    completed: number;
    cancelled: number;
    noShow: number;
  };
  sourceBreakdown: {
    publicOnline: number;
    customerPortal: number;
    adminDesk: number;
  };
  serviceBreakdown: Array<{
    serviceId: string;
    serviceName: string;
    total: number;
    completed: number;
    cancelled: number;
    noShow: number;
    upcoming: number;
    estimatedRevenue: number;
  }>;
  dailyQueueSummary: Array<{
    date: string;
    dateDisplay: string;
    totalBooked: number;
    activeCount: number;
    dailyCapacity: number;
    remainingCapacity: number;
    completed: number;
    cancelled: number;
    noShow: number;
    waitingOrQueue: number;
  }>;
  slotCapacitySummary: {
    date: string;
    dailyCapacity: number;
    bookedCount: number;
    remainingCapacity: number;
    totalSlotCount: number;
    availableSlotsCount: number;
    startTimeDisplay: string;
    endTimeDisplay: string;
    lunchStartTimeDisplay: string;
    lunchEndTimeDisplay: string;
  };
}

async function parsePublicJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    cache: 'no-store',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) {
    const err = new Error(json?.message || `Request failed (${res.status})`) as Error & {
      status?: number;
      data?: unknown;
    };
    err.status = res.status;
    err.data = json?.data;
    throw err;
  }
  return json.data as T;
}

export const appointmentApi = {
  // Public routes
  getPublicConfig: () => parsePublicJson<PublicAppointmentConfig>('/api/public/appointments/config'),

  sendPublicOtp: (payload: {
    mobile: string;
    serviceId?: string;
    serviceIds?: string[];
    bookingSessionId: string;
  }) =>
    parsePublicJson<{
      challengeId: string;
      maskedMobile: string;
      expiresInSeconds: number;
      resendAfterSeconds: number;
      provider: string;
    }>('/api/public/appointments/otp/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyPublicOtp: (payload: {
    challengeId: string;
    mobile: string;
    otp: string;
    bookingSessionId: string;
  }) =>
    parsePublicJson<{
      verified: boolean;
      bookingToken: string;
      slotSessionToken?: string;
      slotSessionExpiresInSeconds?: number;
      expiresInSeconds: number;
      mobile: string;
    }>('/api/public/appointments/otp/verify', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getPublicSlots: (
    date: string,
    serviceIdOrIds?: string | string[],
    opts?: { mobile?: string; slotSessionToken?: string }
  ) => {
    const q = new URLSearchParams({ date });
    if (Array.isArray(serviceIdOrIds)) {
      const cleanIds = serviceIdOrIds.map((s) => s.trim()).filter(Boolean);
      if (cleanIds.length > 0) q.set('serviceIds', cleanIds.join(','));
    } else if (serviceIdOrIds && serviceIdOrIds.trim()) {
      q.set('serviceId', serviceIdOrIds.trim());
    }
    if (opts?.mobile && opts.mobile.trim()) {
      q.set('mobile', opts.mobile.trim());
    }
    const headers: Record<string, string> = {};
    if (opts?.slotSessionToken && opts.slotSessionToken.trim()) {
      headers['X-Slot-Session-Token'] = opts.slotSessionToken.trim();
    }
    return parsePublicJson<AppointmentSlotsResponse>(
      `/api/public/appointments/slots?${q.toString()}`,
      { headers }
    );
  },

  bookPublicAppointment: (payload: {
    serviceId?: string;
    serviceIds?: string[];
    customerName: string;
    fatherOrHusbandName?: string;
    mobile: string;
    existingCustomerId?: string;
    referenceNumber?: string;
    remarks?: string;
    appointmentDate: string;
    slotStartTime: string;
    bookingSessionId: string;
    bookingToken: string;
  }) =>
    parsePublicJson<{
      appointment: AppointmentRecord;
      trackingToken: string;
      slip: AppointmentConfirmationSlip;
    }>('/api/public/appointments/book', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  trackPublicAppointment: (params: {
    appointmentId: string;
    mobile?: string;
    trackingToken?: string;
  }) => {
    const q = new URLSearchParams({ appointmentId: params.appointmentId });
    if (params.mobile) q.set('mobile', params.mobile);
    if (params.trackingToken) q.set('trackingToken', params.trackingToken);
    return parsePublicJson<{
      appointment: AppointmentRecord;
      slip: AppointmentConfirmationSlip;
    }>(`/api/public/appointments/track?${q.toString()}`);
  },

  downloadPublicSlipPdf: async (params: {
    appointmentId: string;
    mobile?: string;
    trackingToken?: string;
  }) => {
    const q = new URLSearchParams();
    if (params.mobile) q.set('mobile', params.mobile);
    if (params.trackingToken) q.set('trackingToken', params.trackingToken);
    const res = await fetch(
      `/api/public/appointments/${encodeURIComponent(params.appointmentId)}/slip.pdf?${q.toString()}`
    );
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json?.message || 'Unable to download PDF slip.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `MUN_Appointment_${params.appointmentId}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  // Logged-in Customer Portal Routes
  getMyAppointments: () =>
    apiRequest<{
      appointments: AppointmentRecord[];
      customerProfile: {
        fullName: string;
        mobile: string;
        existingCustomerId: string;
        referenceNumber: string;
        fatherOrHusbandName: string;
      };
      settings: AppointmentSettings;
      services?: PublicAppointmentServiceItem[];
      todayIst: string;
    }>('/api/appointments/my'),

  bookMyAppointment: (payload: {
    serviceId?: string;
    serviceIds?: string[];
    appointmentDate: string;
    slotStartTime: string;
    customerName?: string;
    fatherOrHusbandName?: string;
    mobile?: string;
    remarks?: string;
  }) =>
    apiRequest<{
      appointment: AppointmentRecord;
      trackingToken: string;
      slip: AppointmentConfirmationSlip;
    }>('/api/appointments/my/book', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  cancelMyAppointment: (appointmentId: string, reason?: string) =>
    apiRequest<{ appointment: AppointmentRecord }>(
      `/api/appointments/my/${encodeURIComponent(appointmentId)}/cancel`,
      {
        method: 'PATCH',
        body: JSON.stringify({ reason }),
      }
    ),

  rescheduleMyAppointment: (
    appointmentId: string,
    payload: { appointmentDate: string; slotStartTime: string; reason?: string }
  ) =>
    apiRequest<{
      appointment: AppointmentRecord;
      slip: AppointmentConfirmationSlip;
    }>(`/api/appointments/my/${encodeURIComponent(appointmentId)}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  // Admin / Staff Protected Routes
  listAppointments: (params?: {
    date?: string;
    status?: string;
    bookingSource?: string;
    serviceId?: string;
    q?: string;
  }) => {
    const q = new URLSearchParams();
    if (params?.date) q.set('date', params.date);
    if (params?.status) q.set('status', params.status);
    if (params?.bookingSource) q.set('bookingSource', params.bookingSource);
    if (params?.serviceId) q.set('serviceId', params.serviceId);
    if (params?.q) q.set('q', params.q);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<AdminAppointmentsListResponse>(`/api/appointments${suffix}`);
  },

  getAdminSlots: (
    date: string,
    serviceIdOrIds?: string | string[],
    excludeAppointmentId?: string
  ) => {
    const q = new URLSearchParams({ date });
    if (Array.isArray(serviceIdOrIds)) {
      const cleanIds = serviceIdOrIds.map((s) => s.trim()).filter(Boolean);
      if (cleanIds.length > 0) q.set('serviceIds', cleanIds.join(','));
    } else if (serviceIdOrIds && serviceIdOrIds.trim()) {
      q.set('serviceId', serviceIdOrIds.trim());
    }
    if (excludeAppointmentId && excludeAppointmentId.trim()) {
      q.set('excludeAppointmentId', excludeAppointmentId.trim());
    }
    return apiRequest<AppointmentSlotsResponse & { settings: AppointmentSettings }>(
      `/api/appointments/slots?${q.toString()}`
    );
  },

  createAdminAppointment: (payload: {
    serviceId?: string;
    serviceIds?: string[];
    customerName: string;
    fatherOrHusbandName?: string;
    mobile: string;
    existingCustomerId?: string;
    referenceNumber?: string;
    remarks?: string;
    appointmentDate: string;
    slotStartTime: string;
    assignedStaffId?: string;
    assignedCounterCode?: string;
    capacityOverride?: boolean;
    overrideReason?: string;
  }) =>
    apiRequest<{
      appointment: AppointmentRecord;
      trackingToken: string;
      slip: AppointmentConfirmationSlip;
    }>('/api/appointments', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAppointment: (
    appointmentId: string,
    payload: {
      serviceId?: string;
      serviceIds?: string[];
      customerName?: string;
      fatherOrHusbandName?: string;
      mobile?: string;
      existingCustomerId?: string;
      referenceNumber?: string;
      remarks?: string;
      appointmentDate?: string;
      slotStartTime?: string;
      assignedStaffId?: string | null;
      assignedCounterCode?: string | null;
      reason?: string;
      capacityOverride?: boolean;
    }
  ) =>
    apiRequest<{
      appointment: AppointmentRecord;
      slip: AppointmentConfirmationSlip;
    }>(`/api/appointments/${encodeURIComponent(appointmentId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  rescheduleAppointment: (
    appointmentId: string,
    payload: {
      appointmentDate: string;
      slotStartTime: string;
      reason: string;
      capacityOverride?: boolean;
    }
  ) =>
    apiRequest<{
      appointment: AppointmentRecord;
      slip: AppointmentConfirmationSlip;
    }>(`/api/appointments/${encodeURIComponent(appointmentId)}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  updateStatus: (
    appointmentId: string,
    payload: { status: AppointmentStatus; reason?: string; notes?: string }
  ) =>
    apiRequest<{ appointment: AppointmentRecord }>(
      `/api/appointments/${encodeURIComponent(appointmentId)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  assignAppointment: (
    appointmentId: string,
    payload: { assignedStaffId?: string; assignedCounterCode?: string; notes?: string }
  ) =>
    apiRequest<{ appointment: AppointmentRecord }>(
      `/api/appointments/${encodeURIComponent(appointmentId)}/assign`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    ),

  getCustomerHistory: (lookupKey: string) =>
    apiRequest<{
      mobile: string;
      lookupKey?: string;
      customer: {
        customerId: string;
        referenceNo?: string;
        fullName: string;
        fatherOrHusbandName?: string;
        village?: string;
        mobile: string;
        verificationStatus?: string;
      } | null;
      appointments: AppointmentRecord[];
    }>(`/api/appointments/customers/${encodeURIComponent(lookupKey)}/history`),

  getSettings: () =>
    apiRequest<{
      settings: AppointmentSettings;
      appointmentPrefix: string;
      publicBookingPath: string;
    }>('/api/appointments/settings'),

  saveSettings: (payload: Partial<AppointmentSettings> & { reason?: string }) =>
    apiRequest<{ settings: AppointmentSettings }>('/api/appointments/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  saveServiceAppointmentSettings: (
    serviceId: string,
    payload: Partial<ServiceAppointmentSetting> & { clearOverride?: boolean }
  ) =>
    apiRequest<{
      serviceSetting: ServiceAppointmentSetting | null;
      perServiceSettings: Record<string, ServiceAppointmentSetting>;
    }>(`/api/appointments/services/${encodeURIComponent(serviceId)}/settings`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  listHolidays: (params?: { year?: string; type?: string }) => {
    const q = new URLSearchParams();
    if (params?.year) q.set('year', params.year);
    if (params?.type) q.set('type', params.type);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<{ holidays: AppointmentHolidayRecord[] }>(
      `/api/appointments/holidays${suffix}`
    );
  },

  createHoliday: (payload: {
    date: string;
    name: string;
    type: 'OFFICIAL_WB' | 'OFFICE_HOLIDAY' | 'SPECIAL_WORKING_DAY';
    customStartTime?: string;
    customEndTime?: string;
    customLunchStartTime?: string;
    customLunchEndTime?: string;
    notes?: string;
  }) =>
    apiRequest<{
      holiday: AppointmentHolidayRecord;
      holidays: AppointmentHolidayRecord[];
      affectedAppointmentsCount: number;
      affectedAppointments: Array<{
        appointmentId: string;
        tokenNumber: string;
        customerName: string;
        mobile: string;
        slotStartTime: string;
        serviceName: string;
      }>;
    }>('/api/appointments/holidays', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateHoliday: (
    holidayId: string,
    payload: Partial<AppointmentHolidayRecord>
  ) =>
    apiRequest<{
      holiday: AppointmentHolidayRecord;
      holidays: AppointmentHolidayRecord[];
    }>(`/api/appointments/holidays/${encodeURIComponent(holidayId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteHoliday: (holidayId: string) =>
    apiRequest<{
      removed: AppointmentHolidayRecord;
      holidays: AppointmentHolidayRecord[];
    }>(`/api/appointments/holidays/${encodeURIComponent(holidayId)}`, {
      method: 'DELETE',
    }),

  getReports: (params?: {
    dateFrom?: string;
    dateTo?: string;
    serviceId?: string;
    status?: string;
  }) => {
    const q = new URLSearchParams();
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom);
    if (params?.dateTo) q.set('dateTo', params.dateTo);
    if (params?.serviceId) q.set('serviceId', params.serviceId);
    if (params?.status) q.set('status', params.status);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<AppointmentReportsResponse>(`/api/appointments/reports${suffix}`);
  },

  downloadAdminSlipPdf: async (appointmentId: string) => {
    const token = getAuthToken();
    const res = await fetch(
      `/api/appointments/${encodeURIComponent(appointmentId)}/slip.pdf`,
      {
        credentials: 'include',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }
    );
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json?.message || 'Unable to download confirmation slip PDF.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `MUN_Appointment_${appointmentId}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  downloadMySlipPdf: async (appointmentId: string) => {
    const token = getAuthToken();
    const res = await fetch(
      `/api/appointments/my/${encodeURIComponent(appointmentId)}/slip.pdf`,
      {
        credentials: 'include',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }
    );
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json?.message || 'Unable to download confirmation slip PDF.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `MUN_Appointment_${appointmentId}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};

