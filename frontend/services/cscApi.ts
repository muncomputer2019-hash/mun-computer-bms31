import {
  CscAdminDashboardKpis,
  CscApplicationStatus,
  CscCategory,
  CscCustomerExtended,
  CscDocumentRecord,
  CscOrderRecord,
  CscPaymentEntry,
  CscRateHistoryEntry,
  CscService,
  GrievanceRecord,
  GrievanceServiceType,
  GrievanceStatus,
  OperatorPermissionKey,
  PvcCardType,
  PvcOrder,
  PvcOrderItem,
  PvcRateHistoryEntry,
  PvcRateSlab,
  PvcReportKey,
  UnitType,
  WholesaleShop,
} from '../../shared/cscTypes';
import type { AppointmentRecord } from '../modules/types';
import { securityRequest as apiRequest } from './securityApi';
import { ReportCatalogItem, ReportDataset, ReportFilterInput } from './reportApi';

export interface CscPaymentMethodItem {
  id: string;
  name: string;
  active: boolean;
}

export interface CscOperatorSummary {
  userId: string;
  fullName: string;
  role: 'STAFF' | 'MANAGER';
  status: string;
  mobile: string;
  permissions: Record<string, boolean>;
}

export interface CscWorkspacePayload {
  categories: CscCategory[];
  servicesCount: number;
  pvcCardTypes: PvcCardType[];
  pvcSlabs: PvcRateSlab[];
  pvcRateHistory?: PvcRateHistoryEntry[];
  wholesaleShops: WholesaleShop[];
  customers: CscCustomerExtended[];
  orders: CscOrderRecord[];
  pvcOrders: PvcOrder[];
  grievances: GrievanceRecord[];
  paymentMethods: CscPaymentMethodItem[];
  effectivePermissions: Record<string, boolean>;
  kpis: CscAdminDashboardKpis | null;
}

export interface CscReceiptPayload {
  receipt: CscPaymentEntry;
  invoiceNo?: string;
  parentApplicationNo?: string;
  center: {
    name: string;
    address: string;
    mobile: string;
    email: string;
    website: string;
  };
  orderSummary: {
    orderId: string;
    invoiceNo?: string;
    parentApplicationNo?: string;
    customerName: string;
    mobile: string;
    address?: string;
    country?: string;
    pinCode?: string;
    gstNumber?: string;
    items: Array<{
      name: string;
      qty: number;
      serviceCharge: number;
      govtFee: number;
      total: number;
    }>;
    subtotalAmount?: number;
    discountType?: 'FLAT' | 'PERCENT';
    discountValue?: number;
    discountAmount?: number;
    discountReason?: string;
    totalAmount: number;
    paidAmount: number;
    remainingDue: number;
  };
}

export interface PvcLinesQuoteResult {
  hasPvcLines: boolean;
  mode: 'INDIVIDUAL' | 'WHOLESALE';
  totalCards: number;
  appliedRateType: PvcOrder['appliedRateType'] | null;
  appliedRatePerCard: number;
  appliedSlab: {
    id: string;
    mode: 'INDIVIDUAL' | 'WHOLESALE';
    minQty: number;
    maxQty: number;
    ratePerCard: number;
  } | null;
  appliedSlabRange: string | null;
  rateSource: 'SLAB' | 'SHOP_CUSTOM';
  wholesaleShop: {
    id: string;
    shopCode: string;
    shopName: string;
    customRatePerCard?: number | null;
  } | null;
  quotedAt: string;
  subtotalAmount: number;
  lines: Array<{
    serviceId: string;
    cardTypeId: string;
    cardTypeName: string;
    quantity: number;
    unitCharge: number;
    lineTotal: number;
    slabId: string;
    slabRange: string | null;
    pvcMode: 'INDIVIDUAL' | 'WHOLESALE';
    rateSource: 'SLAB' | 'SHOP_CUSTOM';
  }>;
}

export interface PvcCustomerProfileSummary {
  profileKey: string;
  orderMode: 'INDIVIDUAL' | 'WHOLESALE';
  customerId?: string;
  shopId?: string;
  shopCode?: string;
  displayName: string;
  ownerName?: string;
  mobile: string;
  whatsapp?: string;
  address: string;
  country: string;
  pinCode?: string;
  gstNumber?: string;
  customRatePerCard?: number | null;
  approvalStatus?: WholesaleShop['approvalStatus'];
  totalOrders: number;
  totalCards: number;
  totalDiscount: number;
  totalBilled: number;
  totalPaid: number;
  pendingDue: number;
  lastOrderDate: string;
  orders: PvcOrder[];
}

export interface PvcReportResult {
  reportKey: PvcReportKey;
  title: string;
  generatedAt: string;
  summary: {
    totalOrders: number;
    totalCards: number;
    totalRevenue: number;
    totalCollected: number;
    totalDue: number;
    totalDiscount: number;
  };
  columns: string[];
  rows: Array<Array<string | number>>;
}

export interface WholesaleShopProfilePayload {
  shop: WholesaleShop;
  metrics: {
    totalOrders: number;
    totalCardsPrinted: number;
    totalBilled: number;
    totalPaid: number;
    pendingDue: number;
  };
  orders: PvcOrder[];
}

export interface CustomerPortalPayload {
  customer: Partial<CscCustomerExtended> & { customerId: string; fullName: string; mobile: string };
  orders: CscOrderRecord[];
  pvcOrders: PvcOrder[];
  grievances: GrievanceRecord[];
  documents: CscDocumentRecord[];
  receipts: CscPaymentEntry[];
  appointments?: AppointmentRecord[];
}

export const cscApi = {
  getWorkspace() {
    return apiRequest<CscWorkspacePayload>('/api/csc/workspace');
  },

  getDashboardKpis(params?: { fromDate?: string; toDate?: string }) {
    const q = new URLSearchParams();
    if (params?.fromDate) q.set('fromDate', params.fromDate);
    if (params?.toDate) q.set('toDate', params.toDate);
    const qs = q.toString();
    return apiRequest<CscAdminDashboardKpis>(`/api/csc/dashboard-kpis${qs ? `?${qs}` : ''}`);
  },

  // Categories & Services & Rate Manager
  getCategories() {
    return apiRequest<CscCategory[]>('/api/csc/categories');
  },

  createCategory(payload: { name: string; code?: string; description?: string; noticeText?: string }) {
    return apiRequest<CscCategory>('/api/csc/categories', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateCategory(id: string, payload: Partial<CscCategory>) {
    return apiRequest<CscCategory>(`/api/csc/categories/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  getServices(params?: {
    categoryId?: string;
    moduleTag?: string;
    search?: string;
    rateStatus?: 'ALL' | 'CONFIGURED' | 'BLANK';
    activeOnly?: boolean;
  }) {
    const q = new URLSearchParams();
    if (params?.categoryId) q.set('categoryId', params.categoryId);
    if (params?.moduleTag) q.set('moduleTag', params.moduleTag);
    if (params?.search) q.set('search', params.search);
    if (params?.rateStatus) q.set('rateStatus', params.rateStatus);
    if (params?.activeOnly) q.set('activeOnly', 'true');
    const qs = q.toString();
    return apiRequest<CscService[]>(`/api/csc/services${qs ? `?${qs}` : ''}`);
  },

  createService(payload: {
    categoryId: string;
    name: string;
    subGroup?: string;
    description?: string;
    requiredDocuments?: string[];
  }) {
    return apiRequest<CscService>('/api/csc/services', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateService(id: string, payload: Partial<CscService>) {
    return apiRequest<CscService>(`/api/csc/services/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  duplicateService(id: string) {
    return apiRequest<CscService>(`/api/csc/services/${encodeURIComponent(id)}/duplicate`, {
      method: 'POST',
      body: '{}',
    });
  },

  cleanupDuplicateCscServices() {
    return apiRequest<{
      removedCount: number;
      keptCount: number;
      services: CscService[];
    }>('/api/csc/services/cleanup-duplicates', {
      method: 'POST',
      body: '{}',
    });
  },

  updateServiceRate(
    id: string,
    payload: {
      serviceCharge: number;
      govtFee: number;
      unitType: UnitType;
      effectiveDate?: string;
      changeReason?: string;
    }
  ) {
    return apiRequest<{ service: CscService; historyEntry: CscRateHistoryEntry }>(
      `/api/csc/services/${encodeURIComponent(id)}/rate`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  getRateHistory(serviceId?: string) {
    const qs = serviceId ? `?serviceId=${encodeURIComponent(serviceId)}` : '';
    return apiRequest<CscRateHistoryEntry[]>(`/api/csc/rate-history${qs}`);
  },

  // PVC Card Printing Module
  getPvcCardTypes() {
    return apiRequest<PvcCardType[]>('/api/csc/pvc/card-types');
  },

  createPvcCardType(payload: { name: string; description?: string }) {
    return apiRequest<PvcCardType>('/api/csc/pvc/card-types', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updatePvcCardType(id: string, payload: Partial<PvcCardType>) {
    return apiRequest<PvcCardType>(`/api/csc/pvc/card-types/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  getPvcSlabs(mode?: 'INDIVIDUAL' | 'WHOLESALE') {
    const qs = mode ? `?mode=${mode}` : '';
    return apiRequest<PvcRateSlab[]>(`/api/csc/pvc/slabs${qs}`);
  },

  savePvcSlab(payload: {
    id?: string;
    mode: 'INDIVIDUAL' | 'WHOLESALE';
    minQty: number;
    maxQty: number;
    ratePerCard: number;
    active?: boolean;
    reason?: string;
  }) {
    if (payload.id) {
      return apiRequest<PvcRateSlab>(`/api/csc/pvc/slabs/${encodeURIComponent(payload.id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    }
    return apiRequest<PvcRateSlab>('/api/csc/pvc/slabs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  deletePvcSlab(id: string) {
    return apiRequest<{ deleted: boolean }>(`/api/csc/pvc/slabs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getPvcRateHistory() {
    return apiRequest<PvcRateHistoryEntry[]>('/api/csc/pvc/rate-history');
  },

  quotePvc(
    mode: 'INDIVIDUAL' | 'WHOLESALE',
    items: Array<{ cardTypeId: string; quantity: number }>,
    shopId?: string,
    discountAmount?: number,
    discountType?: 'FLAT' | 'PERCENT',
    discountValue?: number
  ) {
    return apiRequest<{
      mode: 'INDIVIDUAL' | 'WHOLESALE';
      appliedRateType: PvcOrder['appliedRateType'];
      appliedRatePerCard?: number;
      appliedSlab?: {
        id: string;
        mode: 'INDIVIDUAL' | 'WHOLESALE';
        minQty: number;
        maxQty: number;
        ratePerCard: number;
      } | null;
      appliedSlabRange?: string | null;
      items: PvcOrderItem[];
      totalCards: number;
      subtotalAmount: number;
      discountType?: 'FLAT' | 'PERCENT';
      discountValue?: number;
      discountAmount: number;
      grandTotal: number;
    }>('/api/csc/pvc/quote', {
      method: 'POST',
      body: JSON.stringify({ mode, items, shopId, discountAmount, discountType, discountValue }),
    });
  },

  quotePvcLines(payload: {
    customerId?: string;
    lines: Array<{ serviceId: string; quantity: number }>;
    shopId?: string;
    discountType?: 'FLAT' | 'PERCENT';
    discountValue?: number;
    discountAmount?: number;
  }) {
    return apiRequest<PvcLinesQuoteResult>('/api/csc/pvc/quote-lines', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getApprovedWholesaleShops() {
    return apiRequest<WholesaleShop[]>('/api/csc/pvc/approved-shops');
  },

  getWholesaleShops() {
    return apiRequest<WholesaleShop[]>('/api/csc/pvc/shops');
  },

  createWholesaleShop(payload: {
    shopName: string;
    ownerName: string;
    mobile: string;
    altMobile?: string;
    whatsapp?: string;
    address: string;
    country?: string;
    pinCode?: string;
    gstNumber?: string;
    customRatePerCard?: number | null;
    approvalStatus?: WholesaleShop['approvalStatus'];
    registrationDate?: string;
    remarks?: string;
  }) {
    return apiRequest<WholesaleShop>('/api/csc/pvc/shops', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateWholesaleShop(id: string, payload: Partial<WholesaleShop> & { reason?: string }) {
    return apiRequest<WholesaleShop>(`/api/csc/pvc/shops/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  getWholesaleShopProfile(id: string) {
    return apiRequest<WholesaleShopProfilePayload>(`/api/csc/pvc/shops/${encodeURIComponent(id)}/profile`);
  },

  getPvcCustomerProfiles() {
    return apiRequest<PvcCustomerProfileSummary[]>('/api/csc/pvc/customers/profiles');
  },

  getPvcReport(reportKey: PvcReportKey, filter?: { fromDate?: string; toDate?: string; mode?: string }) {
    const q = new URLSearchParams({ reportKey });
    if (filter?.fromDate) q.set('fromDate', filter.fromDate);
    if (filter?.toDate) q.set('toDate', filter.toDate);
    if (filter?.mode) q.set('mode', filter.mode);
    return apiRequest<PvcReportResult>(`/api/csc/pvc/reports?${q.toString()}`);
  },

  getPvcOrders() {
    return apiRequest<PvcOrder[]>('/api/csc/pvc/orders');
  },

  createPvcOrder(payload: {
    orderMode: 'INDIVIDUAL' | 'WHOLESALE';
    customerId?: string;
    customerName?: string;
    mobile?: string;
    shopId?: string;
    address?: string;
    country?: string;
    pinCode?: string;
    items: Array<{ cardTypeId: string; quantity: number }>;
    discountType?: 'FLAT' | 'PERCENT';
    discountValue?: number;
    discountAmount?: number;
    discountReason?: string;
    advancePayment?: number;
    paymentMethod?: string;
    paymentReference?: string;
    remarks?: string;
  }) {
    return apiRequest<PvcOrder>('/api/csc/pvc/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getPvcOrderInvoice(orderId: string) {
    return apiRequest<CscReceiptPayload>(`/api/csc/pvc/orders/${encodeURIComponent(orderId)}/invoice`);
  },

  collectPvcPayment(
    orderId: string,
    payload: { amount: number; paymentMethod: string; paymentReference?: string; remarks?: string }
  ) {
    return apiRequest<{ order: PvcOrder; receipt: CscPaymentEntry }>(
      `/api/csc/pvc/orders/${encodeURIComponent(orderId)}/payments`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  updatePvcDelivery(orderId: string, deliveryStatus: PvcOrder['deliveryStatus']) {
    return apiRequest<PvcOrder>(`/api/csc/pvc/orders/${encodeURIComponent(orderId)}/delivery`, {
      method: 'PATCH',
      body: JSON.stringify({ deliveryStatus }),
    });
  },

  // Customers & CSC Service Orders
  getCscCustomers() {
    return apiRequest<CscCustomerExtended[]>('/api/csc/customers');
  },

  upsertCscCustomer(payload: Partial<CscCustomerExtended> & { aadhaarNumber?: string }) {
    return apiRequest<CscCustomerExtended>('/api/csc/customers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getCscOrders(params?: { moduleTag?: string; status?: string }) {
    const q = new URLSearchParams();
    if (params?.moduleTag) q.set('moduleTag', params.moduleTag);
    if (params?.status) q.set('status', params.status);
    const qs = q.toString();
    return apiRequest<CscOrderRecord[]>(`/api/csc/orders${qs ? `?${qs}` : ''}`);
  },

  createCscOrder(payload: {
    customerId?: string;
    customerName: string;
    mobile: string;
    address?: string;
    district?: string;
    areaType?: 'Rural' | 'Urban';
    blockMunicipalityId?: string;
    blockOrMunicipality?: string;
    items: Array<{ serviceId: string; quantity: number }>;
    discountType?: 'FLAT' | 'PERCENT';
    discountValue?: number;
    discountAmount?: number;
    discountReason?: string;
    applicationDetails?: Record<string, string>;
    advancePayment?: number;
    paymentMethod?: string;
    paymentReference?: string;
    adminRemarks?: string;
    ekycMethod?: CscOrderRecord['ekycMethod'];
    ekycStatus?: CscOrderRecord['ekycStatus'];
    externalAckNo?: string;
    pmjayDetails?: CscOrderRecord['pmjayDetails'];
    mmsbyDetails?: CscOrderRecord['mmsbyDetails'];
    npciDetails?: CscOrderRecord['npciDetails'];
    cyberCrimeDetails?: CscOrderRecord['cyberCrimeDetails'];
  }) {
    return apiRequest<CscOrderRecord>('/api/csc/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateCscOrderStatus(
    orderId: string,
    payload: {
      status: CscApplicationStatus;
      remarks?: string;
      ekycStatus?: CscOrderRecord['ekycStatus'];
      externalAckNo?: string;
    }
  ) {
    return apiRequest<CscOrderRecord>(`/api/csc/orders/${encodeURIComponent(orderId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  collectCscOrderPayment(
    orderId: string,
    payload: {
      amount: number;
      paymentMethod: string;
      paymentType?: CscPaymentEntry['paymentType'];
      paymentReference?: string;
      remarks?: string;
    }
  ) {
    return apiRequest<{ order: CscOrderRecord; receipt: CscPaymentEntry }>(
      `/api/csc/orders/${encodeURIComponent(orderId)}/payments`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  // Private Document Vault
  getCscDocuments(params?: { customerId?: string; orderId?: string }) {
    const q = new URLSearchParams();
    if (params?.customerId) q.set('customerId', params.customerId);
    if (params?.orderId) q.set('orderId', params.orderId);
    const qs = q.toString();
    return apiRequest<CscDocumentRecord[]>(`/api/csc/documents${qs ? `?${qs}` : ''}`);
  },

  uploadCscDocument(payload: {
    customerId: string;
    orderId?: string;
    grievanceId?: string;
    category: string;
    docName: string;
    mimeType?: string;
    fileSizeBytes?: number;
    contentBase64?: string;
    storageUrl?: string;
    storagePath?: string;
  }) {
    return apiRequest<CscDocumentRecord>('/api/csc/documents', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  verifyCscDocument(
    docId: string,
    status: 'Verified' | 'Rejected' | 'Re-upload Requested',
    reason?: string
  ) {
    return apiRequest<CscDocumentRecord>(`/api/csc/documents/${encodeURIComponent(docId)}/verify`, {
      method: 'PATCH',
      body: JSON.stringify({ status, reason }),
    });
  },

  // Grievance & RTI Module
  getGrievances() {
    return apiRequest<GrievanceRecord[]>('/api/csc/grievances');
  },

  createGrievance(payload: {
    customerId?: string;
    customerName: string;
    mobile: string;
    address?: string;
    district?: string;
    areaType?: 'Rural' | 'Urban';
    blockMunicipalityId?: string;
    blockOrMunicipality?: string;
    complaintCategory: string;
    serviceType: GrievanceServiceType;
    department: string;
    authority?: string;
    complaintSubject: string;
    complaintDetails: string;
    externalAckNo?: string;
    serviceCharge?: number;
    govtFee?: number;
    paidAmount?: number;
    followUpDate?: string;
    isRti?: boolean;
    rtiType?: GrievanceRecord['rtiType'];
    pioName?: string;
    faaName?: string;
    adminRemarks?: string;
  }) {
    return apiRequest<GrievanceRecord>('/api/csc/grievances', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateGrievanceStatus(
    trackingId: string,
    payload: {
      complaintStatus?: GrievanceStatus;
      externalAckNo?: string;
      replySummary?: string;
      followUpNote?: string;
      nextActionDate?: string;
      paymentAmount?: number;
      remarks?: string;
    }
  ) {
    return apiRequest<GrievanceRecord>(
      `/api/csc/grievances/${encodeURIComponent(trackingId)}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },

  // Payment Methods & Receipts & Operators & Portal
  getPaymentMethods() {
    return apiRequest<CscPaymentMethodItem[]>('/api/csc/payment-methods');
  },

  addPaymentMethod(name: string) {
    return apiRequest<CscPaymentMethodItem>('/api/csc/payment-methods', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },

  getReceipts() {
    return apiRequest<CscPaymentEntry[]>('/api/csc/receipts');
  },

  reprintReceipt(receiptNumber: string) {
    return apiRequest<CscReceiptPayload>(
      `/api/csc/receipts/${encodeURIComponent(receiptNumber)}/reprint`,
      {
        method: 'POST',
        body: '{}',
      }
    );
  },

  getOperators() {
    return apiRequest<CscOperatorSummary[]>('/api/csc/operators');
  },

  updateOperatorPermissions(userId: string, permissions: Partial<Record<OperatorPermissionKey | string, boolean>>) {
    return apiRequest<{ userId: string; permissions: Record<string, boolean> }>(
      `/api/users/${encodeURIComponent(userId)}/permissions`,
      {
        method: 'PUT',
        body: JSON.stringify({ permissions }),
      }
    );
  },

  getPortalMe() {
    return apiRequest<CustomerPortalPayload>('/api/csc/portal/me');
  },

  // CSC Reports (Part 14 - 25 reports)
  getCscReportsCatalog() {
    return apiRequest<ReportCatalogItem[]>('/api/csc/reports/catalog');
  },

  generateCscReport(reportKey: string, filters: ReportFilterInput = {}) {
    return apiRequest<ReportDataset>('/api/csc/reports/generate', {
      method: 'POST',
      body: JSON.stringify({ reportKey, filters }),
    });
  },
};
