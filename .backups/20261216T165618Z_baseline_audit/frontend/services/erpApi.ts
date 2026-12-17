import {
  CashDenominationBreakdown,
  DailyCashClosingRecord,
  DynamicFormFieldDef,
  ErpApplicationItem,
  ErpCustomerItem,
  ErpDashboardSummary,
  ErpExpenseItem,
  ErpNotificationDispatchItem,
  ErpPaymentItem,
  ErpRefundItem,
  ErpServiceItem,
  PaymentCorrectionItem,
  ReferenceFieldDefItem,
  ServiceCategoryItem,
  ServiceSubcategoryItem,
} from '../modules/types';
import { securityRequest } from './securityApi';
import type { FeedbackRecord } from './erpFirestore';
import type { IncomeVoucherDoc } from './erpLedgerFirestore';
import type {
  CampaignAuditLogEntry,
  CustomerRewardsOverview,
  DailyScratchPoolStats,
  InvoiceDiscountPreview,
  ReferralEarningRecord,
  RewardCampaignSettings,
  RewardLedgerEntry,
  RewardWalletType,
  ScratchCardRecord,
} from '../../shared/rewardsTypes';
import type { PvcOrder } from '../../shared/cscTypes';

export type { ErpCustomerItem };

export interface ErpTombstonesPayload {
  deletedServiceIds: string[];
  deletedServiceCodes: string[];
  deletedServiceNames?: string[];
  deletedCategoryCodes: string[];
  deletedSubcategoryCodes: string[];
  deletedCustomerIds: string[];
  deletedApplicationNos: string[];
}

export const erpApi = {
  getDashboardSummary: () =>
    securityRequest<ErpDashboardSummary>('/api/erp/dashboard-summary'),

  // Customers CRM
  listCustomers: (params?: {
    q?: string;
    status?: string;
    segment?: string;
    includeDeleted?: boolean;
    compact?: boolean;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.status) qs.set('status', params.status);
    if (params?.segment) qs.set('segment', params.segment);
    if (params?.includeDeleted) qs.set('includeDeleted', 'true');
    if (params?.compact) qs.set('compact', 'true');
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return securityRequest<ErpCustomerItem[]>(`/api/erp/customers${q ? `?${q}` : ''}`);
  },

  getCustomerPhotosBatch: (customerIds: string[]) =>
    securityRequest<{ photos: Record<string, string | null> }>('/api/erp/customers/photos-batch', {
      method: 'POST',
      body: JSON.stringify({ customerIds }),
    }),

  getCustomerProfile: (customerId: string) =>
    securityRequest<{
      customer: ErpCustomerItem;
      applications: ErpApplicationItem[];
      documents: ErpApplicationItem['documents'];
      payments: ErpPaymentItem[];
      refunds: ErpRefundItem[];
      paymentCorrections?: PaymentCorrectionItem[];
      deliveries: NonNullable<ErpApplicationItem['delivery']>[];
      followUps: ErpApplicationItem['followUps'];
      notifications: ErpNotificationDispatchItem[];
      summary?: {
        totalVisits: number;
        totalApplications: number;
        activeApplications?: number;
        applicationsWithDue?: number;
        totalBilled: number;
        totalPaid: number;
        totalVoided?: number;
        totalRefunded?: number;
        netCollected?: number;
        balanceDue: number;
      };
    }>(`/api/erp/customers/${encodeURIComponent(customerId)}`),

  reserveCustomerId: (
    payload?: Record<string, unknown>,
    options?: { idempotencyKey?: string; correlationId?: string; timeoutMs?: number }
  ) =>
    securityRequest<{
      customerId: string;
      referenceNo: string;
      status?: 'RESERVED' | 'COMMITTED';
      replayed?: boolean;
      correlationId?: string;
    }>('/api/erp/customers/reserve-id', {
      method: 'POST',
      timeoutMs: options?.timeoutMs ?? 35_000,
      headers: {
        ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        ...(options?.correlationId ? { 'X-Correlation-Id': options.correlationId } : {}),
      },
      body: JSON.stringify(payload ?? {}),
    }),

  verifyCustomerReservation: (
    payload: { idempotencyKey: string },
    options?: { correlationId?: string; timeoutMs?: number }
  ) =>
    securityRequest<{
      found: boolean;
      recovered: boolean;
      status: 'RESERVED' | 'COMMITTED';
      customerId: string;
      referenceNo: string;
      committedCustomer?: ErpCustomerItem | null;
      correlationId?: string;
    }>('/api/erp/customers/verify-reservation', {
      method: 'POST',
      timeoutMs: options?.timeoutMs ?? 15_000,
      headers: {
        'Idempotency-Key': payload.idempotencyKey,
        ...(options?.correlationId ? { 'X-Correlation-Id': options.correlationId } : {}),
      },
      body: JSON.stringify(payload),
    }),

  createCustomer: (
    payload: Record<string, unknown>,
    options?: { idempotencyKey?: string; correlationId?: string; timeoutMs?: number }
  ) =>
    securityRequest<ErpCustomerItem>('/api/erp/customers', {
      method: 'POST',
      timeoutMs: options?.timeoutMs ?? 35_000,
      headers: {
        ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        ...(options?.correlationId ? { 'X-Correlation-Id': options.correlationId } : {}),
      },
      body: JSON.stringify(payload),
    }),

  updateCustomer: (customerId: string, payload: Record<string, unknown>) =>
    securityRequest<ErpCustomerItem>(`/api/erp/customers/${encodeURIComponent(customerId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  sendMobileOtp: (mobile: string) =>
    securityRequest<{
      challengeId: string;
      expiresInSeconds: number;
      providerConfigured: boolean;
      sandboxOtpPreview?: string;
    }>('/api/auth/mobile-otp/send', {
      method: 'POST',
      body: JSON.stringify({ mobile }),
    }),

  verifyMobileOtp: (challengeId: string, otp: string) =>
    securityRequest<{ mobileVerified: boolean; verificationToken: string }>(
      '/api/auth/verify-otp',
      {
        method: 'POST',
        body: JSON.stringify({ challengeId, otp }),
      }
    ),

  verifyCustomerContact: (customerId: string, payload: Record<string, unknown>) =>
    securityRequest<ErpCustomerItem>(
      `/api/erp/customers/${encodeURIComponent(customerId)}/verify-mobile`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  updateCustomerConsents: (
    customerId: string,
    payload: {
      updates: Array<{ category: string; granted: boolean }>;
      verificationMethod: string;
      notes?: string;
    }
  ) =>
    securityRequest<ErpCustomerItem>(
      `/api/erp/customers/${encodeURIComponent(customerId)}/consents`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  addCustomerNote: (customerId: string, payload: Record<string, unknown>) =>
    securityRequest<ErpCustomerItem>(
      `/api/erp/customers/${encodeURIComponent(customerId)}/notes`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  decryptCustomerAadhaar: (customerId: string) =>
    securityRequest<{ customerId: string; aadhaarFormatted: string }>(
      `/api/erp/customers/${encodeURIComponent(customerId)}/aadhaar`
    ),

  softDeleteCustomer: (customerId: string, reason: string) =>
    securityRequest<{ archived: boolean }>(
      `/api/erp/customers/${encodeURIComponent(customerId)}/soft-delete`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    ),

  restoreCustomer: (customerId: string) =>
    securityRequest<ErpCustomerItem>(
      `/api/erp/customers/${encodeURIComponent(customerId)}/restore`,
      { method: 'POST', body: '{}' }
    ),

  deleteCustomer: (customerId: string, reason?: string) =>
    securityRequest<{ deleted: boolean; customerId: string }>(
      `/api/erp/customers/${encodeURIComponent(customerId)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ reason: reason || 'Permanently deleted by Admin' }),
      }
    ),

  getTombstones: () => securityRequest<ErpTombstonesPayload>('/api/erp/tombstones'),

  syncCustomers: (customers: Array<ErpCustomerItem & { allowUntombstone?: boolean }>) =>
    securityRequest<{
      syncedCount: number;
      skippedTombstonedIds: string[];
      customers: ErpCustomerItem[];
    }>('/api/erp/customers/sync', {
      method: 'POST',
      body: JSON.stringify({ customers }),
    }),

  recoverVerifiedCustomers: (customerIds?: string[]) =>
    securityRequest<{
      untombstonedCount: number;
      unarchivedCount: number;
      reconstructedFromAppsCount: number;
      totalCustomers: number;
      customers: ErpCustomerItem[];
    }>('/api/erp/customers/recover-verified', {
      method: 'POST',
      body: JSON.stringify({ customerIds: customerIds ?? [] }),
    }),

  mergeCustomers: (payload: {
    primaryCustomerId: string;
    duplicateCustomerId?: string;
    duplicateCustomerIds?: string[];
    resolvedFields?: Partial<{
      fullName: string;
      mobile: string;
      whatsapp: string;
      village: string;
      presentAddress: string;
      pinCode: string;
      district: string;
      segment: string;
      photoDownloadURL: string;
      photoStoragePath: string;
    }>;
    reason: string;
  }) =>
    securityRequest<{
      primaryCustomer: ErpCustomerItem;
      mergedDuplicates?: ErpCustomerItem[];
      mergedDuplicateId?: string;
      mergedDuplicateIds?: string[];
      relinkedApplicationsCount: number;
      relinkedCounts?: {
        applications: number;
        payments: number;
        pvcOrders: number;
        cscOrders: number;
        grievances: number;
      };
    }>('/api/erp/customers/merge', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulkImportCustomers: (rows: Array<Record<string, unknown>>, commit: boolean) =>
    securityRequest<{
      mode: 'PREVIEW' | 'COMMITTED';
      totalRows: number;
      validCount: number;
      invalidCount: number;
      createdIds: string[];
      preview: Array<{
        rowNumber: number;
        fullName: string;
        mobile: string;
        village: string;
        valid: boolean;
        errors: string[];
      }>;
    }>('/api/erp/customers/bulk-import', {
      method: 'POST',
      body: JSON.stringify({ rows, commit }),
    }),

  // Services, Categories, Subcategories, Dynamic Form Builder
  listServiceCategories: () =>
    securityRequest<ServiceCategoryItem[]>('/api/erp/service-categories'),

  createServiceCategory: (payload: { name: string; description: string; displayOrder?: number }) =>
    securityRequest<ServiceCategoryItem>('/api/erp/service-categories', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateServiceCategory: (
    id: number,
    payload: { name?: string; description?: string; displayOrder?: number; status?: string }
  ) =>
    securityRequest<ServiceCategoryItem>(`/api/erp/service-categories/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteServiceCategory: (id: number) =>
    securityRequest<{ deleted: boolean; id: number }>(`/api/erp/service-categories/${id}`, {
      method: 'DELETE',
    }),

  approveServiceCategory: (id: number, action: 'APPROVE' | 'ARCHIVE' = 'APPROVE') =>
    securityRequest<ServiceCategoryItem>(`/api/erp/service-categories/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  listServiceSubcategories: (categoryId?: number) =>
    securityRequest<ServiceSubcategoryItem[]>(
      `/api/erp/service-subcategories${categoryId ? `?categoryId=${categoryId}` : ''}`
    ),

  createServiceSubcategory: (payload: {
    categoryId: number;
    name: string;
    description?: string;
    displayOrder?: number;
  }) =>
    securityRequest<ServiceSubcategoryItem>('/api/erp/service-subcategories', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateServiceSubcategory: (
    id: number,
    payload: {
      categoryId?: number;
      name?: string;
      description?: string;
      displayOrder?: number;
      status?: string;
    }
  ) =>
    securityRequest<ServiceSubcategoryItem>(`/api/erp/service-subcategories/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteServiceSubcategory: (id: number) =>
    securityRequest<{ deleted: boolean; id: number }>(`/api/erp/service-subcategories/${id}`, {
      method: 'DELETE',
    }),

  listServices: (includeDeleted = false) =>
    securityRequest<ErpServiceItem[]>(
      `/api/erp/services${includeDeleted ? '?includeDeleted=true' : ''}`
    ),

  createService: (payload: Record<string, unknown>) =>
    securityRequest<ErpServiceItem>('/api/erp/services', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateService: (serviceId: string, payload: Record<string, unknown>) =>
    securityRequest<ErpServiceItem>(`/api/erp/services/${encodeURIComponent(serviceId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  toggleServiceStatus: (
    serviceId: string,
    status: 'Active' | 'Inactive' | 'Temporarily Suspended' | 'Archived'
  ) =>
    securityRequest<ErpServiceItem>(`/api/erp/services/${encodeURIComponent(serviceId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  deleteService: (serviceId: string) =>
    securityRequest<{ deleted: true; serviceId: string; serviceCode?: string }>(
      `/api/erp/services/${encodeURIComponent(serviceId)}`,
      { method: 'DELETE' }
    ),

  syncCatalog675: (restoreDeleted = false) =>
    securityRequest<{
      categoriesCount: number;
      subcategoriesCount: number;
      servicesCount: number;
      codeRange: string;
      legacyRemovedCount?: number;
    }>('/api/erp/services/sync-catalog', {
      method: 'POST',
      body: JSON.stringify({ restoreDeleted }),
    }),

  cleanupDuplicateServices: () =>
    securityRequest<{
      removedCount: number;
      keptCount: number;
      removedIds: string[];
      removedCodes: string[];
      mergedGroups: Array<{ normalizedName: string; keptId: string; keptCode: string; removedIds: string[] }>;
      services: ErpServiceItem[];
    }>('/api/erp/services/cleanup-duplicates', {
      method: 'POST',
      body: '{}',
    }),

  publishFormVersion: (serviceId: string, fields: DynamicFormFieldDef[]) =>
    securityRequest<ErpServiceItem>(
      `/api/erp/services/${encodeURIComponent(serviceId)}/form-versions`,
      {
        method: 'POST',
        body: JSON.stringify({ fields }),
      }
    ),

  // Reference Fields
  listReferenceFields: () =>
    securityRequest<ReferenceFieldDefItem[]>('/api/erp/reference-fields'),

  createReferenceField: (payload: Record<string, unknown>) =>
    securityRequest<ReferenceFieldDefItem>('/api/erp/reference-fields', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateReferenceField: (id: number, payload: Record<string, unknown>) =>
    securityRequest<ReferenceFieldDefItem>(`/api/erp/reference-fields/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  // Applications Workflow
  listApplications: (params?: {
    q?: string;
    status?: string;
    serviceId?: string;
    customerId?: string;
    scope?: string;
    includeArchived?: boolean;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.status) qs.set('status', params.status);
    if (params?.serviceId) qs.set('serviceId', params.serviceId);
    if (params?.customerId) qs.set('customerId', params.customerId);
    if (params?.scope) qs.set('scope', params.scope);
    if (params?.includeArchived) qs.set('includeArchived', 'true');
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return securityRequest<ErpApplicationItem[]>(`/api/erp/applications${q ? `?${q}` : ''}`);
  },

  getApplicationDetail: (appNo: string) =>
    securityRequest<{
      application: ErpApplicationItem;
      customer: ErpCustomerItem | null;
      linkedPvcOrders?: PvcOrder[];
    }>(`/api/erp/applications/${encodeURIComponent(appNo)}`),

  checkDuplicateApplication: (customerId: string, serviceIds: string | string[]) => {
    const ids = Array.isArray(serviceIds) ? serviceIds : [serviceIds];
    return securityRequest<{
      hasDuplicate: boolean;
      matches: Array<{ applicationNo: string; status: string; createdAt: string }>;
    }>('/api/erp/applications/check-duplicate', {
      method: 'POST',
      body: JSON.stringify({ customerId, serviceId: ids[0] || '', serviceIds: ids }),
    });
  },

  createApplication: (
    payload: Record<string, unknown>,
    options?: { idempotencyKey?: string }
  ) =>
    securityRequest<ErpApplicationItem>('/api/erp/applications', {
      method: 'POST',
      headers: options?.idempotencyKey
        ? { 'Idempotency-Key': options.idempotencyKey }
        : undefined,
      body: JSON.stringify(payload),
    }),

  transitionStatus: (
    appNo: string,
    payload: {
      nextStatus: string;
      reason?: string;
      remarks?: string;
      initialPayment?: {
        amount: number;
        paymentMethod: 'Cash' | 'UPI' | 'Card';
        upiReference?: string;
      };
      discountType?: 'FLAT' | 'PERCENT';
      discountValue?: number;
      discountReason?: string;
      promisedPaymentDate?: string;
      promiseQuickDays?: number;
      nextFollowUpDate?: string;
      syncNextFollowUp?: boolean;
    },
    options?: { idempotencyKey?: string }
  ) =>
    securityRequest<ErpApplicationItem>(
      `/api/erp/applications/${encodeURIComponent(appNo)}/status`,
      {
        method: 'POST',
        headers: options?.idempotencyKey
          ? { 'Idempotency-Key': options.idempotencyKey }
          : undefined,
        body: JSON.stringify(payload),
      }
    ),

  updateFormData: (appNo: string, formData: Record<string, unknown>) =>
    securityRequest<ErpApplicationItem>(
      `/api/erp/applications/${encodeURIComponent(appNo)}/form-data`,
      { method: 'PUT', body: JSON.stringify({ formData }) }
    ),

  updateApplicationDiscount: (
    appNo: string,
    payload: {
      discountType: 'FLAT' | 'PERCENT';
      discountValue: number;
      discountAmount?: number;
      discountReason?: string;
    }
  ) =>
    securityRequest<ErpApplicationItem>(
      `/api/erp/applications/${encodeURIComponent(appNo)}/discount`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),

  assignApplication: (appNo: string, payload: Record<string, unknown>) =>
    securityRequest<ErpApplicationItem>(
      `/api/erp/applications/${encodeURIComponent(appNo)}/assign`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  listReassignmentRequests: () =>
    securityRequest<ErpApplicationItem['reassignments']>('/api/erp/reassignment-requests'),

  requestReassignment: (appNo: string, payload: Record<string, unknown>) =>
    securityRequest<ErpApplicationItem['reassignments'][0]>(
      `/api/erp/applications/${encodeURIComponent(appNo)}/reassignment-requests`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  reviewReassignment: (requestCode: string, decision: 'Approved' | 'Rejected', reviewNotes: string) =>
    securityRequest(`/api/erp/reassignment-requests/${encodeURIComponent(requestCode)}/review`, {
      method: 'POST',
      body: JSON.stringify({ decision, reviewNotes }),
    }),

  upsertReference: (appNo: string, payload: { fieldKey: string; value: string; reason?: string }) =>
    securityRequest<ErpApplicationItem>(
      `/api/erp/applications/${encodeURIComponent(appNo)}/references`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  uploadDocument: (appNo: string, payload: Record<string, unknown>) =>
    securityRequest<{
      document: ErpApplicationItem['documents'][0];
      checklistSummary: ErpApplicationItem['checklistSummary'];
    }>(`/api/erp/applications/${encodeURIComponent(appNo)}/documents`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  downloadDocument: (fileUuid: string) =>
    securityRequest<{
      fileUuid: string;
      originalName: string;
      mimeType: string;
      fileSizeBytes: number;
      contentBase64: string;
    }>(`/api/erp/documents/${encodeURIComponent(fileUuid)}/download`),

  verifyDocument: (fileUuid: string, status: 'Verified' | 'Rejected', reason: string) =>
    securityRequest<ErpApplicationItem['documents'][0]>(
      `/api/erp/documents/${encodeURIComponent(fileUuid)}/verify`,
      { method: 'POST', body: JSON.stringify({ status, reason }) }
    ),

  addFollowUp: (appNo: string, payload: Record<string, unknown>) =>
    securityRequest(`/api/erp/applications/${encodeURIComponent(appNo)}/follow-ups`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateFollowUp: (id: number, payload: Record<string, unknown>) =>
    securityRequest(`/api/erp/follow-ups/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  addNote: (appNo: string, noteType: 'INTERNAL' | 'CUSTOMER_REMARK', content: string) =>
    securityRequest(`/api/erp/applications/${encodeURIComponent(appNo)}/notes`, {
      method: 'POST',
      body: JSON.stringify({ noteType, content }),
    }),

  saveDelivery: (appNo: string, payload: Record<string, unknown>) =>
    securityRequest(`/api/erp/applications/${encodeURIComponent(appNo)}/delivery`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  requestCancellation: (appNo: string, reason: string) =>
    securityRequest(
      `/api/erp/applications/${encodeURIComponent(appNo)}/cancellation-requests`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    ),

  reviewCancellation: (requestCode: string, decision: 'Approved' | 'Rejected', reviewRemarks: string) =>
    securityRequest(`/api/erp/cancellation-requests/${encodeURIComponent(requestCode)}/review`, {
      method: 'POST',
      body: JSON.stringify({ decision, reviewRemarks }),
    }),

  archiveApplication: (appNo: string, reason: string) =>
    securityRequest(`/api/erp/applications/${encodeURIComponent(appNo)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  deleteApplication: (appNo: string, reason?: string) =>
    securityRequest<{
      deleted: boolean;
      applicationNo: string;
      previousStatus?: string;
      customerId?: string;
      cleaned?: Record<string, number>;
      customerSummary?: {
        totalBilled: number;
        totalPaid: number;
        netCollected: number;
        balanceDue: number;
        activeApplications: number;
        applicationsWithDue: number;
      };
    }>(`/api/erp/applications/${encodeURIComponent(appNo)}`, {
      method: 'DELETE',
      ...(reason && reason.trim() ? { body: JSON.stringify({ reason: reason.trim() }) } : {}),
    }),

  // Finance
  getFinanceLedger: () =>
    securityRequest<{
      payments: ErpPaymentItem[];
      refunds: ErpRefundItem[];
      corrections?: PaymentCorrectionItem[];
      expenses: ErpExpenseItem[];
    }>('/api/erp/payments'),

  listPaymentCorrections: (params?: { applicationNo?: string; status?: string }) => {
    const qs = new URLSearchParams();
    if (params?.applicationNo) qs.set('applicationNo', params.applicationNo);
    if (params?.status) qs.set('status', params.status);
    const qStr = qs.toString();
    return securityRequest<PaymentCorrectionItem[]>(
      `/api/erp/payments/corrections${qStr ? `?${qStr}` : ''}`
    );
  },

  createPaymentCorrection: (payload: {
    linkedTransactionId: string;
    correctionType: 'VOID' | 'REFUND' | 'ADJUSTMENT';
    adjustmentDirection?: 'DECREASE' | 'INCREASE';
    amount?: number;
    refundMethod?: 'Cash' | 'UPI' | 'Bank Transfer' | 'Original Mode';
    reason: string;
    clientTxnRef?: string;
  }) =>
    securityRequest<{
      correction: PaymentCorrectionItem;
      payment: ErpPaymentItem;
      application: ErpApplicationItem | null;
    }>('/api/erp/payments/corrections', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  reviewPaymentCorrection: (
    correctionId: string,
    decision: 'Approved' | 'Rejected',
    reason?: string
  ) =>
    securityRequest<{
      correction: PaymentCorrectionItem;
      payment: ErpPaymentItem;
      application: ErpApplicationItem | null;
    }>(`/api/erp/payments/corrections/${encodeURIComponent(correctionId)}/review`, {
      method: 'POST',
      body: JSON.stringify({ decision, reason }),
    }),

  recordPayment: (
    payload: Record<string, unknown>,
    options?: { idempotencyKey?: string }
  ) =>
    securityRequest<ErpPaymentItem>('/api/erp/payments', {
      method: 'POST',
      headers: options?.idempotencyKey
        ? { 'Idempotency-Key': options.idempotencyKey }
        : undefined,
      body: JSON.stringify(payload),
    }),

  verifyPayment: (transactionId: string, decision: 'Confirmed' | 'Rejected') =>
    securityRequest<ErpPaymentItem>(
      `/api/erp/payments/${encodeURIComponent(transactionId)}/verify`,
      { method: 'POST', body: JSON.stringify({ decision }) }
    ),

  updatePayment: (transactionId: string, payload: Record<string, unknown>) =>
    securityRequest<{
      payment: ErpPaymentItem;
      application: ErpApplicationItem | null;
    }>(`/api/erp/payments/${encodeURIComponent(transactionId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  createRefund: (payload: Record<string, unknown>) =>
    securityRequest<ErpRefundItem>('/api/erp/refunds', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  processRefund: (refundId: string, decision: 'Processed' | 'Rejected', remarks?: string) =>
    securityRequest<ErpRefundItem>(`/api/erp/refunds/${encodeURIComponent(refundId)}/process`, {
      method: 'POST',
      body: JSON.stringify({ decision, remarks }),
    }),

  createExpense: (payload: Record<string, unknown>) =>
    securityRequest<ErpExpenseItem>('/api/erp/expenses', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  approveExpense: (voucherNo: string) =>
    securityRequest<ErpExpenseItem>(`/api/erp/expenses/${encodeURIComponent(voucherNo)}/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  rejectExpense: (voucherNo: string, reason: string) =>
    securityRequest<ErpExpenseItem>(`/api/erp/expenses/${encodeURIComponent(voucherNo)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  updateExpense: (voucherNo: string, payload: Record<string, unknown>) =>
    securityRequest<ErpExpenseItem>(`/api/erp/expenses/${encodeURIComponent(voucherNo)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteExpense: (voucherNo: string) =>
    securityRequest<{ voucherNo: string; deleted: boolean }>(`/api/erp/expenses/${encodeURIComponent(voucherNo)}`, {
      method: 'DELETE',
    }),

  reverseExpense: (voucherNo: string, reason: string) =>
    securityRequest<ErpExpenseItem>(`/api/erp/expenses/${encodeURIComponent(voucherNo)}/reverse`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  listIncome: () => securityRequest<IncomeVoucherDoc[]>('/api/erp/income'),

  createIncome: (payload: Record<string, unknown>) =>
    securityRequest<IncomeVoucherDoc>('/api/erp/income', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getDailyCashStatus: (date?: string) =>
    securityRequest<{
      date: string;
      counters: {
        'COUNTER-2': {
          counterCode: 'COUNTER-2';
          date: string;
          previousApprovedClosing: number | null;
          previousApprovedAccountBalance?: number | null;
          previousApprovedCashInHand?: number | null;
          previousApprovedDenomination?: CashDenominationBreakdown | null;
          openingRecord: DailyCashClosingRecord | null;
          closingRecord: DailyCashClosingRecord | null;
          openingSaved: boolean;
          closingSaved: boolean;
          openingCash: number;
          expectedClosing: number;
          breakdown: {
            cashPayments: number;
            cashIncome: number;
            cashExpenses: number;
            salaryExpenses?: number;
            cashRefunds: number;
            cashTransfersNet: number;
            cashIn: number;
            cashOut: number;
          };
        };
        'COUNTER-1': {
          counterCode: 'COUNTER-1';
          date: string;
          previousApprovedClosing: number | null;
          previousApprovedAccountBalance?: number | null;
          previousApprovedCashInHand?: number | null;
          previousApprovedDenomination?: CashDenominationBreakdown | null;
          openingRecord: DailyCashClosingRecord | null;
          closingRecord: DailyCashClosingRecord | null;
          openingSaved: boolean;
          closingSaved: boolean;
          openingCash: number;
          openingAccountBalance?: number;
          openingCashInHand?: number;
          kioskCommissionRef?: number;
          expectedClosing: number;
          breakdown: {
            kioskCommission: number;
            cashIn: number;
            cashOut: number;
          };
        };
      };
      grandSummary: {
        shopOpening: number;
        shopClosing: number;
        kioskOpening: number;
        kioskClosing: number;
        kioskOpeningAccountBalance?: number;
        kioskOpeningCashInHand?: number;
        kioskClosingAccountBalance?: number;
        kioskClosingCashInHand?: number;
        grandOpeningTotal: number;
        grandClosingTotal: number;
        grandTotal: number;
      };
    }>(`/api/daily-cash/status${date ? `?date=${encodeURIComponent(date)}` : ''}`),

  saveDailyCashCount: (payload: {
    entryType: 'OPENING' | 'CLOSING';
    counterCode: 'COUNTER-1' | 'COUNTER-2';
    closingDate: string;
    accountBalance?: number;
    cashInHand?: number;
    denominationBreakdown: {
      n500: number;
      n200: number;
      n100: number;
      n50: number;
      n20: number;
      n10: number;
      coins: number;
    };
    differenceReason?: string;
  }) =>
    securityRequest<DailyCashClosingRecord>('/api/daily-cash', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  editDailyCashCount: (
    closingCode: string,
    payload: {
      accountBalance?: number;
      cashInHand?: number;
      denominationBreakdown: {
        n500: number;
        n200: number;
        n100: number;
        n50: number;
        n20: number;
        n10: number;
        coins: number;
      };
      editReason: string;
      differenceReason?: string;
    }
  ) =>
    securityRequest<DailyCashClosingRecord>(`/api/daily-cash/${encodeURIComponent(closingCode)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  approveDailyCashCount: (closingCode: string, note?: string) =>
    securityRequest<DailyCashClosingRecord>(
      `/api/daily-cash/${encodeURIComponent(closingCode)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ note: note || 'Approved by Admin' }),
      }
    ),

  listFeedback: (params?: {
    dateFrom?: string;
    dateTo?: string;
    serviceName?: string;
    minRating?: number;
    maxRating?: number;
    status?: string;
    q?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params?.dateTo) qs.set('dateTo', params.dateTo);
    if (params?.serviceName) qs.set('serviceName', params.serviceName);
    if (params?.minRating !== undefined) qs.set('minRating', String(params.minRating));
    if (params?.maxRating !== undefined) qs.set('maxRating', String(params.maxRating));
    if (params?.status) qs.set('status', params.status);
    if (params?.q) qs.set('q', params.q);
    const qStr = qs.toString();
    return securityRequest<FeedbackRecord[]>(`/api/erp/feedback${qStr ? `?${qStr}` : ''}`);
  },

  getFeedbackAnalytics: (params?: {
    dateFrom?: string;
    dateTo?: string;
    serviceName?: string;
    minRating?: number;
    maxRating?: number;
    status?: string;
    q?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params?.dateTo) qs.set('dateTo', params.dateTo);
    if (params?.serviceName) qs.set('serviceName', params.serviceName);
    if (params?.minRating !== undefined) qs.set('minRating', String(params.minRating));
    if (params?.maxRating !== undefined) qs.set('maxRating', String(params.maxRating));
    if (params?.status) qs.set('status', params.status);
    if (params?.q) qs.set('q', params.q);
    const qStr = qs.toString();
    return securityRequest<{
      feedbacks: FeedbackRecord[];
      analytics: {
        totalCount: number;
        averageRating: number;
        reviewedCount: number;
        pendingCount: number;
        serviceBreakdown: Array<{ serviceName: string; count: number; avgRating: number }>;
      };
    }>(`/api/erp/feedback/analytics${qStr ? `?${qStr}` : ''}`);
  },

  createFeedback: (payload: Record<string, unknown>) =>
    securityRequest<FeedbackRecord>('/api/erp/feedback', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateFeedback: (id: string, payload: Record<string, unknown>) =>
    securityRequest<FeedbackRecord>(`/api/erp/feedback/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  toggleFeedbackReviewed: (id: string, reviewed?: boolean) =>
    securityRequest<FeedbackRecord>(`/api/erp/feedback/${encodeURIComponent(id)}/reviewed`, {
      method: 'PATCH',
      body: JSON.stringify({ reviewed }),
    }),

  // Rewards, Scratch Card & Referral Engine
  getRewardsSummary: (date?: string) =>
    securityRequest<{
      roleMode: 'CUSTOMER' | 'STAFF';
      customerOverview?: CustomerRewardsOverview | null;
      campaignConfig?: Partial<RewardCampaignSettings>;
      settings?: RewardCampaignSettings;
      dailyPoolStats?: DailyScratchPoolStats;
      campaignAuditLogs?: CampaignAuditLogEntry[];
      recentScratchCards?: ScratchCardRecord[];
      recentReferralEarnings?: ReferralEarningRecord[];
      recentLedger?: RewardLedgerEntry[];
      kpis?: {
        totalScratchPoolToday: number;
        totalScratchAllocatedToday: number;
        remainingScratchBudgetToday: number;
        totalScratchIssuedCount: number;
        totalScratchWonAmount: number;
        totalScratchRedeemedAmount: number;
        totalScratchExpiredAmount: number;
        totalReferralEarnedAmount: number;
        totalReferralRedeemedAmount: number;
        totalReferredCustomers: number;
        totalFeedbacks: number;
        avgRating: number;
      };
    }>(`/api/erp/rewards/summary${date ? `?date=${encodeURIComponent(date)}` : ''}`),

  getCustomerRewards: (customerId: string) =>
    securityRequest<CustomerRewardsOverview>(
      `/api/erp/rewards/customer/${encodeURIComponent(customerId)}`
    ),

  previewInvoiceRewards: (payload: {
    customerId?: string;
    serviceIds?: string[];
    serviceChargeAmount?: number;
    subtotalAmount?: number;
    govtFeeAmount?: number;
    otherChargesAmount?: number;
    manualDiscountType?: 'FLAT' | 'PERCENT';
    manualDiscountValue?: number;
    useScratchReward?: boolean;
    useReferralReward?: boolean;
    applyRewards?: boolean;
  }) =>
    securityRequest<InvoiceDiscountPreview>('/api/erp/rewards/preview-invoice', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  revealScratchCard: (cardId: string) =>
    securityRequest<{
      card: ScratchCardRecord;
      alreadyScratched: boolean;
      overview: CustomerRewardsOverview | null;
    }>(`/api/erp/rewards/scratch/${encodeURIComponent(cardId)}/reveal`, {
      method: 'POST',
      body: '{}',
    }),

  updateRewardSettings: (
    payload: Partial<RewardCampaignSettings> & {
      ratePolicy?: 'FUTURE_ONLY' | 'LIFETIME_RECALCULATION';
      reason: string;
    }
  ) =>
    securityRequest<{
      settings: RewardCampaignSettings;
      auditRecord: CampaignAuditLogEntry;
      lifetimeRecalc?: {
        affectedRecords: number;
        adjustmentEntries: number;
        netAdjustmentAmount: number;
      } | null;
    }>('/api/erp/rewards/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  adjustRewardWallet: (payload: {
    customerId: string;
    walletType: RewardWalletType;
    direction: 'CREDIT' | 'DEBIT';
    amount: number;
    reason: string;
  }) =>
    securityRequest<{
      entry: RewardLedgerEntry;
      overview: CustomerRewardsOverview | null;
    }>('/api/erp/rewards/adjust', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getRewardsReports: (params?: { dateFrom?: string; dateTo?: string; serviceName?: string }) => {
    const qs = new URLSearchParams();
    if (params?.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params?.dateTo) qs.set('dateTo', params.dateTo);
    if (params?.serviceName) qs.set('serviceName', params.serviceName);
    const qStr = qs.toString();
    return securityRequest<{
      filters: { dateFrom: string; dateTo: string; serviceName: string };
      dailyPoolToday: DailyScratchPoolStats;
      scratchSummary: {
        totalIssued: number;
        winnersCount: number;
        consolationCount: number;
        unscratchedCount: number;
        expiredCount: number;
        reversedCount: number;
        totalWonAmount: number;
        totalRedeemedAmount: number;
        totalRemainingAmount: number;
      };
      referralSummary: {
        totalEarningEvents: number;
        totalCreditedAmount: number;
        totalReversedAmount: number;
        referrers: Array<{
          referrerCustomerId: string;
          referrerName: string;
          referredCount: number;
          totalCredited: number;
          totalReversed: number;
          earningEvents: number;
        }>;
      };
      discountSummary: {
        discountedInvoicesCount: number;
        totalRewardDiscountGranted: number;
        totalScratchDiscountGranted: number;
        totalReferralDiscountGranted: number;
      };
      feedbackAnalytics: {
        totalCount: number;
        averageRating: number;
        reviewedCount: number;
        pendingCount: number;
        serviceBreakdown: Array<{ serviceName: string; count: number; avgRating: number }>;
      };
      anomaliesAndReversals: RewardLedgerEntry[];
      campaignAuditLogs: CampaignAuditLogEntry[];
      cards: ScratchCardRecord[];
      referrals: ReferralEarningRecord[];
    }>(`/api/erp/rewards/reports${qStr ? `?${qStr}` : ''}`);
  },

  // Notifications & MIS Reports
  listNotifications: () =>
    securityRequest<ErpNotificationDispatchItem[]>('/api/erp/notifications'),

  sendNotification: (payload: Record<string, unknown>) =>
    securityRequest<ErpNotificationDispatchItem>('/api/erp/notifications/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  markNotificationRead: (id: string | number) =>
    securityRequest<{ id: string; isRead: boolean; readAt: string }>(
      `/api/erp/notifications/${encodeURIComponent(String(id))}/read`,
      { method: 'PATCH', body: '{}' }
    ),

  markAllNotificationsRead: () =>
    securityRequest<{ updatedCount: number; readAt: string }>(
      '/api/erp/notifications/mark-all-read',
      { method: 'POST', body: '{}' }
    ),

  getReportsSummary: () =>
    securityRequest<{
      totalApplications: number;
      statusSummary: Record<string, number>;
      staffWorkload: Array<{
        staffId: string;
        total: number;
        completed: number;
        pending: number;
        overdue: number;
      }>;
      serviceSummary: Array<{
        serviceId: string;
        serviceName: string;
        count: number;
        revenue: number;
        profit: number;
      }>;
      pendingDocumentsApps: ErpApplicationItem[];
      overdueSlaApps: ErpApplicationItem[];
      followUps: ErpApplicationItem['followUps'];
      deliveries: NonNullable<ErpApplicationItem['delivery']>[];
      cancellations: ErpApplicationItem['cancellations'];
      refunds: ErpRefundItem[];
      exportLogs: Array<{
        id: number;
        reportName: string;
        format: string;
        rowCount: number;
        exportedBy: string;
        exportedRole: string;
        exportedAt: string;
      }>;
      activities: ErpApplicationItem['activities'];
    }>('/api/erp/reports/summary'),

  logReportExport: (reportName: string, format: 'PDF' | 'Excel' | 'CSV', rowCount: number) =>
    securityRequest('/api/erp/reports/export-log', {
      method: 'POST',
      body: JSON.stringify({ reportName, format, rowCount }),
    }),
};

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? '');
      resolve(res.includes(',') ? res.split(',')[1] : res);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });
}
