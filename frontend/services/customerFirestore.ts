import { CustomerSegment } from '../modules/types';
import { erpApi, ErpCustomerItem } from './erpApi';
import {
  maskAadhaarValue,
  resolveCustomerPhotoCandidate,
} from '../utils/customerValidation';
import { timestampToIso } from './firebase';
import {
  recordCloudSyncError,
  recordCloudSyncSuccess,
  reportModuleSyncError,
  reportModuleSyncState,
} from './cloudSync';
import {
  ListenerAccessOptions,
  resolveFirestoreListenerScope,
} from './firestoreAccess';
import { normalizeCustomerRecord } from './customerCrmHelpers';
import { getIndianFyDashed } from './sequenceFirestore';
import {
  API_SYNC_TOPICS,
  assertAuthenticatedApiSession,
  emitApiSyncTopic,
  hasActiveApiSession,
  subscribeApiResource,
} from './realtimeApiSync';

export const CUSTOMERS_COLLECTION = 'customers';
const VALID_SEGMENTS: CustomerSegment[] = [
  'Regular',
  'General',
  'VIP',
  'Individual',
  'Corporate',
  'Government',
];

function normalizeSegment(value: unknown): CustomerSegment {
  const s = String(value ?? '').trim() as CustomerSegment;
  return VALID_SEGMENTS.includes(s) ? s : 'Regular';
}

function hashStringToPositiveInt(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.max(1, Math.abs(hash));
}

function sortCustomersNewestFirst(list: ErpCustomerItem[]): ErpCustomerItem[] {
  return [...list].sort((a, b) => {
    const aTime = Date.parse(a.createdAt || a.updatedAt || '') || 0;
    const bTime = Date.parse(b.createdAt || b.updatedAt || '') || 0;
    if (bTime !== aTime) return bTime - aTime;
    return (b.id || 0) - (a.id || 0);
  });
}

export function mapFirestoreCustomerDoc(
  docId: string,
  data: Record<string, unknown>
): ErpCustomerItem {
  const deletedAt = typeof data.deletedAt === 'string' && data.deletedAt.length > 0 ? data.deletedAt : null;
  const isArchived = typeof data.isArchived === 'boolean' ? data.isArchived : Boolean(deletedAt);
  const fullName = String(data.fullName || data.name || '');
  const panNumber = data.panNumber
    ? String(data.panNumber)
    : data.pan
    ? String(data.pan)
    : undefined;
  const aadhaarMaskedRaw = data.aadhaarMasked
    ? String(data.aadhaarMasked)
    : data.aadhaar
    ? String(data.aadhaar)
    : '';
  const aadhaarMasked = aadhaarMaskedRaw ? maskAadhaarValue(aadhaarMaskedRaw) || undefined : undefined;
  const totalBusiness = typeof data.totalBusiness === 'number' ? data.totalBusiness : 0;
  const resolvedId = String(data.customerId || docId);
  const safePhotoUrl = resolveCustomerPhotoCandidate(data) || undefined;
  const photoStoragePath =
    typeof data.photoStoragePath === 'string' && data.photoStoragePath.trim().length > 0
      ? data.photoStoragePath.trim()
      : undefined;

  return normalizeCustomerRecord({
    id: typeof data.id === 'number' ? data.id : Math.abs(hashStringToPositiveInt(docId)),
    customerId: resolvedId,
    referenceNo:
      typeof data.referenceNo === 'string' && data.referenceNo.trim().length > 0
        ? data.referenceNo.trim()
        : `MCR-${resolvedId.replace(/^MCC-/, '')}`,
    fullName,
    name: fullName,
    fatherOrHusbandName: String(data.fatherOrHusbandName || data.careOf || ''),
    dob: String(data.dob || ''),
    gender: (data.gender as 'Male' | 'Female' | 'Other') || 'Male',
    mobile: String(data.mobile || ''),
    whatsapp: String(data.whatsapp || data.mobile || ''),
    email: String(data.email || ''),
    aadhaarMasked,
    aadhaar: aadhaarMasked,
    panNumber,
    pan: panNumber,
    voterId: data.voterId ? String(data.voterId) : undefined,
    village: String(data.village || ''),
    areaType:
      data.areaType === 'Rural' || data.areaType === 'Urban'
        ? data.areaType
        : undefined,
    blockMunicipalityId:
      typeof data.blockMunicipalityId === 'string' && data.blockMunicipalityId.trim()
        ? data.blockMunicipalityId.trim()
        : undefined,
    blockMunicipality:
      typeof data.blockMunicipality === 'string' && data.blockMunicipality.trim()
        ? data.blockMunicipality.trim()
        : undefined,
    wardId:
      typeof data.wardId === 'string' && data.wardId.trim()
        ? data.wardId.trim()
        : undefined,
    wardNo:
      typeof data.wardNo === 'string' || typeof data.wardNo === 'number'
        ? String(data.wardNo).trim() || undefined
        : undefined,
    postOffice: String(data.postOffice || ''),
    policeStation: String(data.policeStation || ''),
    district: String(data.district || ''),
    country: String(data.country || 'India').trim() || 'India',
    pinCode: String(data.pinCode || ''),
    presentAddress: String(data.presentAddress || ''),
    permanentAddress: String(data.permanentAddress || ''),
    sameAsPresent: data.sameAsPresent !== false,
    photoStoragePath,
    photoDownloadURL: safePhotoUrl,
    photoUrl: safePhotoUrl,
    photoNicVerified:
      typeof data.photoNicVerified === 'boolean'
        ? data.photoNicVerified
        : Boolean(safePhotoUrl),
    photoNicVerifiedAt:
      typeof data.photoNicVerifiedAt === 'string' && data.photoNicVerifiedAt
        ? data.photoNicVerifiedAt
        : null,
    photoNicVerifiedBy:
      typeof data.photoNicVerifiedBy === 'string' && data.photoNicVerifiedBy
        ? data.photoNicVerifiedBy
        : null,
    mergedIntoCustomerId:
      typeof data.mergedIntoCustomerId === 'string' && data.mergedIntoCustomerId
        ? data.mergedIntoCustomerId
        : null,
    mergedAt:
      typeof data.mergedAt === 'string' && data.mergedAt ? data.mergedAt : null,
    mergedFromCustomerIds: Array.isArray(data.mergedFromCustomerIds)
      ? data.mergedFromCustomerIds.map((x) => String(x))
      : [],
    deletedBy: typeof data.deletedBy === 'string' ? data.deletedBy : null,
    segment: normalizeSegment(data.segment),
    crmTag: String(data.crmTag || 'New'),
    status: (data.status as 'Active' | 'Inactive' | 'Blocked') || 'Active',
    verificationStatus: String(data.verificationStatus || 'Unverified'),
    mobileOtpVerifiedAt:
      typeof data.mobileOtpVerifiedAt === 'string' ? data.mobileOtpVerifiedAt : null,
    totalBusiness,
    consents: Array.isArray(data.consents) ? (data.consents as ErpCustomerItem['consents']) : [],
    consentHistory: Array.isArray(data.consentHistory)
      ? (data.consentHistory as ErpCustomerItem['consentHistory'])
      : [],
    contactHistory: Array.isArray(data.contactHistory) ? data.contactHistory : [],
    notesAndFollowUps: Array.isArray(data.notesAndFollowUps)
      ? (data.notesAndFollowUps as ErpCustomerItem['notesAndFollowUps'])
      : [],
    deletedAt,
    isArchived,
    createdBy: String(data.createdBy || ''),
    createdAt: timestampToIso(data.createdAt),
    updatedAt: timestampToIso(data.updatedAt),
  });
}

export async function ensureFirestoreUniqueCustomerAllocation(params: {
  candidateId: string;
  referenceNo?: string;
  mobile: string;
  aadhaarNumber?: string;
  overrideDuplicateReason?: string;
  idempotencyKey?: string;
  correlationId?: string;
}): Promise<{ customerId: string; referenceNo: string; maxExistingSequence: number }> {
  const cleanId = String(params.candidateId || '').trim();
  if (cleanId) {
    return {
      customerId: cleanId,
      referenceNo: params.referenceNo || `MCR-${cleanId.replace(/^MCC-/, '')}`,
      maxExistingSequence: 0,
    };
  }
  if (!hasActiveApiSession()) {
    return { customerId: '', referenceNo: params.referenceNo || '', maxExistingSequence: 0 };
  }
  const res = await erpApi.reserveCustomerId(
    {
      mobile: params.mobile,
      aadhaarNumber: params.aadhaarNumber,
      overrideDuplicateReason: params.overrideDuplicateReason,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
    {
      idempotencyKey: params.idempotencyKey,
      correlationId: params.correlationId,
    }
  );
  return {
    customerId: res.data.customerId,
    referenceNo: res.data.referenceNo,
    maxExistingSequence: 0,
  };
}

export async function getMaxFirestoreCustomerSequence(): Promise<number> {
  if (!hasActiveApiSession()) return 0;
  try {
    const res = await erpApi.listCustomers({ includeDeleted: true, compact: true });
    const fyPrefix = `MCC-${getIndianFyDashed()}-`;
    let maxSeq = 0;
    for (const c of res.data || []) {
      const id = String(c.customerId || '').trim();
      if (id.startsWith(fyPrefix)) {
        const suffix = id.slice(fyPrefix.length);
        if (/^\d+$/.test(suffix)) {
          maxSeq = Math.max(maxSeq, Number(suffix));
        }
      }
    }
    return maxSeq;
  } catch {
    return 0;
  }
}

export async function saveNewCustomerToFirestore(
  customer: ErpCustomerItem
): Promise<ErpCustomerItem> {
  assertAuthenticatedApiSession('create customer');
  const nowIso = new Date().toISOString();
  const normalized = normalizeCustomerRecord({
    ...customer,
    name: customer.fullName || customer.name || '',
    segment: normalizeSegment(customer.segment),
    status: customer.status || 'Active',
    isArchived: Boolean(customer.isArchived || customer.deletedAt),
    totalBusiness: Number(customer.totalBusiness ?? customer.stats?.totalPaid ?? 0) || 0,
    createdAt: customer.createdAt || nowIso,
    updatedAt: customer.updatedAt || nowIso,
  });
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.customers, { customerId: normalized.customerId });
  return normalized;
}

export async function saveCustomerToFirestore(customer: ErpCustomerItem): Promise<boolean> {
  assertAuthenticatedApiSession('save customer');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.customers, { customerId: customer.customerId });
  return true;
}

export async function saveCustomersBatchToFirestore(
  customers: ErpCustomerItem[]
): Promise<ErpCustomerItem[]> {
  assertAuthenticatedApiSession('save customers batch');
  if (customers.length === 0) return [];
  const res = await erpApi.syncCustomers(customers);
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.customers);
  return Array.isArray(res.data?.customers) && res.data.customers.length > 0
    ? res.data.customers
    : customers;
}

export async function deleteCustomerFromFirestore(customerId: string): Promise<boolean> {
  assertAuthenticatedApiSession('delete customer');
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.customers, { customerId, deleted: true });
  return true;
}

export async function fetchCustomerFromFirestoreServer(
  customerId: string
): Promise<ErpCustomerItem | null> {
  if (!hasActiveApiSession() || !customerId) return null;
  try {
    const res = await erpApi.getCustomerProfile(customerId);
    recordCloudSyncSuccess();
    return res.data?.customer ? normalizeCustomerRecord(res.data.customer) : null;
  } catch (err) {
    recordCloudSyncError(err instanceof Error ? err.message : 'Failed to fetch customer.');
    return null;
  }
}

export async function fetchCustomersFromFirestore(options?: {
  includeDeleted?: boolean;
  compact?: boolean;
}): Promise<ErpCustomerItem[]> {
  if (!hasActiveApiSession()) return [];
  try {
    const res = await erpApi.listCustomers({
      includeDeleted: options?.includeDeleted ?? false,
      compact: options?.compact ?? true,
    });
    recordCloudSyncSuccess();
    return sortCustomersNewestFirst((res.data || []).map((c) => normalizeCustomerRecord(c)));
  } catch (err) {
    recordCloudSyncError(err instanceof Error ? err.message : 'Failed to fetch customers.');
    throw err;
  }
}

export async function recoverAllCustomersFromCloud(_options?: {
  persistMissingToFirestore?: boolean;
}): Promise<{
  customers: ErpCustomerItem[];
  directCount: number;
  recoveredFromAppsCount: number;
}> {
  if (!hasActiveApiSession()) {
    return { customers: [], directCount: 0, recoveredFromAppsCount: 0 };
  }
  const res = await erpApi.recoverVerifiedCustomers();
  const customers = sortCustomersNewestFirst(
    (res.data?.customers || []).map((c) => normalizeCustomerRecord(c))
  );
  recordCloudSyncSuccess();
  emitApiSyncTopic(API_SYNC_TOPICS.customers);
  return {
    customers,
    directCount: customers.length,
    recoveredFromAppsCount: Number(res.data?.reconstructedFromAppsCount ?? 0),
  };
}

export async function relinkCustomerRecordsInFirestore(params: {
  primaryCustomer: ErpCustomerItem;
  duplicateCustomerIds: string[];
}): Promise<{ updatedCount: number }> {
  if (!hasActiveApiSession() || params.duplicateCustomerIds.length === 0) {
    return { updatedCount: 0 };
  }
  // Backend /api/erp/customers/merge performs transactional relinking across ERP + CSC collections.
  emitApiSyncTopic([
    API_SYNC_TOPICS.customers,
    API_SYNC_TOPICS.applications,
    API_SYNC_TOPICS.payments,
    API_SYNC_TOPICS.csc,
  ]);
  return { updatedCount: 0 };
}

export function subscribeCustomersFromFirestore(
  onData: (customers: ErpCustomerItem[]) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions & { includeDeleted?: boolean; compact?: boolean }
): () => void {
  if (!hasActiveApiSession()) return () => {};
  const scope = resolveFirestoreListenerScope('customers', options);
  if (!scope.allowed) {
    reportModuleSyncState('customers', { phase: 'empty', count: 0 });
    return () => {};
  }
  reportModuleSyncState('customers', { phase: 'loading' });
  return subscribeApiResource<ErpCustomerItem[]>(
    API_SYNC_TOPICS.customers,
    async () => {
      const res = await erpApi.listCustomers({
        includeDeleted: Boolean(options?.includeDeleted),
        compact: options?.compact ?? true,
      });
      return sortCustomersNewestFirst((res.data || []).map((c) => normalizeCustomerRecord(c)));
    },
    (combined) => {
      recordCloudSyncSuccess();
      reportModuleSyncState('customers', {
        phase: combined.length > 0 ? 'ready' : 'empty',
        count: combined.length,
      });
      onData(combined);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync customers.');
      reportModuleSyncError('customers', error);
      if (onError) onError(error);
    },
    {
      resourceKey: `erp:customers:${Boolean(options?.includeDeleted)}:${options?.compact ?? true}`,
    }
  );
}

export function subscribeCustomerByIdFromFirestore(
  customerId: string,
  onData: (customer: ErpCustomerItem | null) => void,
  onError?: (err: unknown) => void,
  options?: ListenerAccessOptions
): () => void {
  const cleanId = String(customerId || '').trim();
  if (!hasActiveApiSession() || !cleanId) return () => {};
  const scope = resolveFirestoreListenerScope('customers', options);
  if (!scope.allowed) return () => {};
  return subscribeApiResource<ErpCustomerItem | null>(
    API_SYNC_TOPICS.customers,
    async () => {
      const res = await erpApi.getCustomerProfile(cleanId);
      return res.data?.customer ? normalizeCustomerRecord(res.data.customer) : null;
    },
    (cust) => {
      recordCloudSyncSuccess();
      onData(cust);
    },
    (error) => {
      recordCloudSyncError(error instanceof Error ? error.message : 'Failed to sync customer.');
      if (onError) onError(error);
    },
    { resourceKey: `erp:customer:${cleanId}` }
  );
}
