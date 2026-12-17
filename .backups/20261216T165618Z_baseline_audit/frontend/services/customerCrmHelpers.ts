import {
  ConsentCategoryKey,
  CustomerConsentState,
  CustomerSegment,
} from '../modules/types';
import { isPrivateCustomerPhotoEndpointUrl } from '../../shared/photoPolicy';
import { ErpCustomerItem } from './erpApi';
import { maskAadhaarValue, resolveCustomerPhotoCandidate } from '../utils/customerValidation';

export const CANONICAL_CONSENT_DEFINITIONS: Array<{
  category: ConsentCategoryKey;
  label: string;
}> = [
  { category: 'SMS_CONSENT', label: 'SMS Message Consent' },
  { category: 'WHATSAPP_CONSENT', label: 'WhatsApp Message Consent' },
  { category: 'STATUS_UPDATE_CONSENT', label: 'Application Status Update Consent' },
  { category: 'PAYMENT_REMINDER_CONSENT', label: 'Payment Reminder Consent' },
  { category: 'SERVICE_NOTIFICATION_CONSENT', label: 'Service-related Notification Consent' },
  { category: 'PROMOTIONAL_CONSENT', label: 'Promotional / Offer Message Consent' },
  { category: 'DATA_PRIVACY_CONSENT', label: 'Personal Data Processing & Privacy Consent' },
];

export function isCustomerOtpConsentLocked(customer?: Partial<ErpCustomerItem> | null): boolean {
  if (!customer) return false;
  if (
    typeof customer.mobileOtpVerifiedAt === 'string' &&
    customer.mobileOtpVerifiedAt.trim().length > 0
  ) {
    return true;
  }
  const vs = String(customer.verificationStatus || '').trim();
  if (vs === 'Fully Verified' || vs === 'OTP Verified') {
    return true;
  }
  if (Array.isArray(customer.consents) && customer.consents.some((c) => Boolean(c?.locked))) {
    return true;
  }
  return false;
}

export function isVerifiedCustomerRecord(customer?: Partial<ErpCustomerItem> | null): boolean {
  if (!customer) return false;
  if (isCustomerOtpConsentLocked(customer)) return true;
  const vs = String(customer.verificationStatus || '').trim();
  if (vs === 'Consent Verified' || vs === 'Mobile Verified') return true;
  if (customer.photoNicVerified === true) return true;
  if (
    Array.isArray(customer.consents) &&
    customer.consents.some((c) => c?.category === 'DATA_PRIVACY_CONSENT' && Boolean(c?.granted))
  ) {
    return true;
  }
  return false;
}

export function applyPermanentOtpConsentLock(
  customer: ErpCustomerItem,
  options?: { actorUserId?: string; verifiedAt?: string; recordHistory?: boolean }
): ErpCustomerItem {
  const verifiedAt =
    (typeof customer.mobileOtpVerifiedAt === 'string' &&
    customer.mobileOtpVerifiedAt.trim().length > 0
      ? customer.mobileOtpVerifiedAt
      : options?.verifiedAt) ||
    customer.updatedAt ||
    customer.createdAt ||
    new Date().toISOString();
  const actorUserId = options?.actorUserId || customer.createdBy || 'SYSTEM';
  const existingConsents = Array.isArray(customer.consents) ? customer.consents : [];
  const nextHistory = Array.isArray(customer.consentHistory)
    ? [...customer.consentHistory]
    : [];

  const lockedConsents: CustomerConsentState[] = CANONICAL_CONSENT_DEFINITIONS.map((def) => {
    const existing = existingConsents.find((c) => c?.category === def.category);
    if (options?.recordHistory && (!existing || !existing.granted || !existing.locked)) {
      nextHistory.unshift({
        id: nextHistory.length + 1,
        category: def.category,
        previousGranted: Boolean(existing?.granted),
        newGranted: true,
        actorUserId,
        method: 'OTP Verified + Digital Signature',
        notes: 'Auto-completed & permanently locked upon OTP verification',
        recordedAt: verifiedAt,
      });
    }
    return {
      category: def.category,
      label: def.label,
      granted: true,
      recordedAt:
        existing?.granted &&
        typeof existing?.recordedAt === 'string' &&
        existing.recordedAt.trim().length > 0
          ? existing.recordedAt
          : verifiedAt,
      recordedBy:
        existing?.granted &&
        typeof existing?.recordedBy === 'string' &&
        existing.recordedBy.trim().length > 0
          ? existing.recordedBy
          : actorUserId,
      verificationMethod: 'OTP Verified + Digital Signature',
      locked: true,
      lockedAt:
        typeof existing?.lockedAt === 'string' && existing.lockedAt.trim().length > 0
          ? existing.lockedAt
          : verifiedAt,
    };
  });

  return {
    ...customer,
    verificationStatus: 'Fully Verified',
    mobileOtpVerifiedAt: verifiedAt,
    consents: lockedConsents,
    consentHistory: nextHistory.slice(0, 100),
  };
}

const VALID_SEGMENTS: CustomerSegment[] = [
  'Regular',
  'General',
  'VIP',
  'Individual',
  'Corporate',
  'Government',
];

export function normalizeCustomerSegment(value: unknown): CustomerSegment {
  const raw = String(value ?? '').trim();
  const matched = VALID_SEGMENTS.find((seg) => seg.toLowerCase() === raw.toLowerCase());
  return matched ?? 'Regular';
}

export function isCustomerArchived(customer: Partial<ErpCustomerItem>): boolean {
  if (customer.isArchived === true) return true;
  if (typeof customer.deletedAt === 'string' && customer.deletedAt.trim().length > 0) {
    return true;
  }
  return false;
}

export function normalizeCustomerRecord(c: ErpCustomerItem): ErpCustomerItem {
  const fullName = String(c.fullName || c.name || '').trim();
  const panNumber = c.panNumber || c.pan ? String(c.panNumber || c.pan).trim().toUpperCase() : undefined;
  const rawAadhaar = c.aadhaarMasked || c.aadhaar ? String(c.aadhaarMasked || c.aadhaar).trim() : '';
  const aadhaarMasked = rawAadhaar ? maskAadhaarValue(rawAadhaar) || undefined : undefined;
  const totalBusiness = Number(c.stats?.totalPaid ?? c.totalBusiness ?? 0) || 0;
  const archived = isCustomerArchived(c);
  const status =
    c.status === 'Inactive' || c.status === 'Blocked' || c.status === 'Active'
      ? c.status
      : 'Active';
  const safePhotoUrl = resolveCustomerPhotoCandidate(c) || undefined;
  const photoStoragePath =
    typeof c.photoStoragePath === 'string' && c.photoStoragePath.trim().length > 0
      ? c.photoStoragePath.trim()
      : undefined;
  const photoNicVerified =
    typeof c.photoNicVerified === 'boolean'
      ? c.photoNicVerified
      : Boolean(safePhotoUrl);
  const photoNicVerifiedAt =
    typeof c.photoNicVerifiedAt === 'string' && c.photoNicVerifiedAt.trim().length > 0
      ? c.photoNicVerifiedAt.trim()
      : photoNicVerified && safePhotoUrl
      ? c.updatedAt || c.createdAt || null
      : null;
  const photoNicVerifiedBy =
    typeof c.photoNicVerifiedBy === 'string' && c.photoNicVerifiedBy.trim().length > 0
      ? c.photoNicVerifiedBy.trim()
      : photoNicVerified && safePhotoUrl
      ? c.createdBy || 'SYSTEM'
      : null;

  const base: ErpCustomerItem = {
    ...c,
    referenceNo:
      c.referenceNo ||
      (c.customerId ? `MCR-${c.customerId.replace(/^MCC-/, '')}` : undefined),
    fullName,
    name: fullName,
    country: String(c.country || 'India').trim() || 'India',
    panNumber,
    pan: panNumber,
    aadhaarMasked,
    aadhaar: aadhaarMasked,
    photoStoragePath,
    photoDownloadURL: safePhotoUrl,
    photoUrl: safePhotoUrl,
    photoNicVerified,
    photoNicVerifiedAt,
    photoNicVerifiedBy,
    mergedIntoCustomerId: c.mergedIntoCustomerId || null,
    mergedAt: c.mergedAt || null,
    mergedFromCustomerIds: Array.isArray(c.mergedFromCustomerIds) ? c.mergedFromCustomerIds : [],
    totalBusiness,
    isArchived: archived,
    deletedAt: archived ? c.deletedAt ?? new Date().toISOString() : null,
    status,
    segment: normalizeCustomerSegment(c.segment),
    createdAt: c.createdAt || new Date().toISOString(),
  };

  return isCustomerOtpConsentLocked(base) ? applyPermanentOtpConsentLock(base) : base;
}

export function mergeTwoCustomerRecordsMonotonic(
  existing: ErpCustomerItem,
  incoming: ErpCustomerItem,
  preferIncomingOnTie = true
): ErpCustomerItem {
  const existingNorm = normalizeCustomerRecord(existing);
  const incomingNorm = normalizeCustomerRecord(incoming);
  const existingUpdated = Date.parse(existingNorm.updatedAt || existingNorm.createdAt || '') || 0;
  const incomingUpdated = Date.parse(incomingNorm.updatedAt || incomingNorm.createdAt || '') || 0;
  const preferIncoming =
    (preferIncomingOnTie ? incomingUpdated >= existingUpdated : incomingUpdated > existingUpdated) ||
    Boolean(incomingNorm.deletedAt && !existingNorm.deletedAt && incomingUpdated >= existingUpdated);

  const primary = preferIncoming ? incomingNorm : existingNorm;
  const secondary = preferIncoming ? existingNorm : incomingNorm;

  const existingLocked = isCustomerOtpConsentLocked(existingNorm);
  const incomingLocked = isCustomerOtpConsentLocked(incomingNorm);
  const lockedSource = incomingLocked && !existingLocked
    ? incomingNorm
    : existingLocked && !incomingLocked
    ? existingNorm
    : primary;

  const primaryPhoto = resolveCustomerPhotoCandidate(primary);
  const secondaryPhoto = resolveCustomerPhotoCandidate(secondary);
  const resolvedPhoto =
    (primaryPhoto && !isPrivateCustomerPhotoEndpointUrl(primaryPhoto)
      ? primaryPhoto
      : secondaryPhoto && !isPrivateCustomerPhotoEndpointUrl(secondaryPhoto)
      ? secondaryPhoto
      : primaryPhoto || secondaryPhoto) || undefined;

  const mergedBase: ErpCustomerItem = {
    ...secondary,
    ...primary,
    referenceNo:
      primary.referenceNo ||
      secondary.referenceNo ||
      `MCR-${incomingNorm.customerId.replace(/^MCC-/, '')}`,
    photoStoragePath: primary.photoStoragePath || secondary.photoStoragePath,
    photoDownloadURL: resolvedPhoto,
    photoUrl: resolvedPhoto,
    photoNicVerified:
      typeof primary.photoNicVerified === 'boolean'
        ? primary.photoNicVerified || Boolean(secondary.photoNicVerified && resolvedPhoto)
        : Boolean(secondary.photoNicVerified ?? resolvedPhoto),
    photoNicVerifiedAt: primary.photoNicVerifiedAt || secondary.photoNicVerifiedAt || null,
    photoNicVerifiedBy: primary.photoNicVerifiedBy || secondary.photoNicVerifiedBy || null,
    mergedIntoCustomerId: primary.mergedIntoCustomerId || secondary.mergedIntoCustomerId || null,
    mergedAt: primary.mergedAt || secondary.mergedAt || null,
    mergedFromCustomerIds: Array.from(
      new Set([
        ...(Array.isArray(primary.mergedFromCustomerIds) ? primary.mergedFromCustomerIds : []),
        ...(Array.isArray(secondary.mergedFromCustomerIds) ? secondary.mergedFromCustomerIds : []),
      ])
    ),
    aadhaarMasked: primary.aadhaarMasked || secondary.aadhaarMasked,
    panNumber: primary.panNumber || secondary.panNumber,
    mobileOtpVerifiedAt:
      primary.mobileOtpVerifiedAt || secondary.mobileOtpVerifiedAt || null,
    verificationStatus:
      existingLocked || incomingLocked
        ? 'Fully Verified'
        : primary.verificationStatus || secondary.verificationStatus,
    consents:
      existingLocked || incomingLocked
        ? lockedSource.consents
        : Array.isArray(primary.consents) && primary.consents.length > 0
        ? primary.consents
        : secondary.consents,
    consentHistory:
      (primary.consentHistory?.length ?? 0) >= (secondary.consentHistory?.length ?? 0)
        ? primary.consentHistory ?? []
        : secondary.consentHistory ?? [],
    contactHistory:
      (primary.contactHistory?.length ?? 0) >= (secondary.contactHistory?.length ?? 0)
        ? primary.contactHistory ?? []
        : secondary.contactHistory ?? [],
    notesAndFollowUps:
      Array.isArray(primary.notesAndFollowUps) && primary.notesAndFollowUps.length > 0
        ? primary.notesAndFollowUps
        : secondary.notesAndFollowUps,
    stats: incomingNorm.stats ?? existingNorm.stats,
    totalBusiness:
      Number(
        incomingNorm.stats?.totalPaid ??
          existingNorm.stats?.totalPaid ??
          primary.totalBusiness ??
          secondary.totalBusiness ??
          0
      ) || 0,
  };

  return normalizeCustomerRecord(mergedBase);
}

export function mergeCustomerLists(params: {
  firestoreCustomers: ErpCustomerItem[];
  apiCustomers: ErpCustomerItem[];
  cachedCustomers?: ErpCustomerItem[];
  optimisticCustomers?: ErpCustomerItem[];
  deletedCustomerIds?: string[];
}): ErpCustomerItem[] {
  const deletedSet = new Set(params.deletedCustomerIds ?? []);
  const byId = new Map<string, ErpCustomerItem>();

  const upsertRichRecord = (raw: ErpCustomerItem, preferIncomingOnTie: boolean) => {
    if (!raw?.customerId || deletedSet.has(raw.customerId)) return;
    const incoming = normalizeCustomerRecord(raw);
    const existing = byId.get(incoming.customerId);
    if (!existing) {
      byId.set(incoming.customerId, incoming);
      return;
    }

    byId.set(
      incoming.customerId,
      mergeTwoCustomerRecordsMonotonic(existing, incoming, preferIncomingOnTie)
    );
  };

  for (const raw of params.cachedCustomers ?? []) {
    upsertRichRecord(raw, false);
  }

  for (const raw of params.firestoreCustomers) {
    upsertRichRecord(raw, true);
  }

  for (const raw of params.apiCustomers) {
    upsertRichRecord(raw, false);
  }

  for (const raw of params.optimisticCustomers ?? []) {
    upsertRichRecord(raw, true);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const aTime = Date.parse(a.createdAt || '') || 0;
    const bTime = Date.parse(b.createdAt || '') || 0;
    if (bTime !== aTime) return bTime - aTime;
    return (b.id || 0) - (a.id || 0);
  });
}

export interface DuplicateCustomerGroup {
  groupId: string;
  matchReasons: string[];
  customers: ErpCustomerItem[];
  suggestedPrimaryId: string;
}

export interface DuplicateDetectionResult {
  groups: DuplicateCustomerGroup[];
  duplicateCustomerIds: Set<string>;
  duplicateGroupCount: number;
  duplicateExtraCount: number;
}

function normalizePhone10(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function normalizeNameForDup(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLocationForDup(c: ErpCustomerItem): string {
  return String(c.village || c.presentAddress || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ensureNormalizedCustomerFast(c: ErpCustomerItem): ErpCustomerItem {
  if (
    c &&
    typeof c.customerId === 'string' &&
    typeof c.fullName === 'string' &&
    c.name === c.fullName &&
    typeof c.referenceNo === 'string' &&
    c.referenceNo.length > 0 &&
    typeof c.isArchived === 'boolean'
  ) {
    return c;
  }
  return normalizeCustomerRecord(c);
}

export function detectDuplicateCustomers(customers: ErpCustomerItem[]): DuplicateDetectionResult {
  const candidates = customers
    .map(ensureNormalizedCustomerFast)
    .filter((c) => !isCustomerArchived(c) && !c.mergedIntoCustomerId);

  const n = candidates.length;
  if (n < 2) {
    return {
      groups: [],
      duplicateCustomerIds: new Set(),
      duplicateGroupCount: 0,
      duplicateExtraCount: 0,
    };
  }

  const parent = Array.from({ length: n }, (_, i) => i);
  const reasonsByPair = new Map<number, Set<string>>();

  const find = (x: number): number => {
    let curr = x;
    while (parent[curr] !== curr) {
      parent[curr] = parent[parent[curr]];
      curr = parent[curr];
    }
    return curr;
  };
  const union = (a: number, b: number, reason: string) => {
    const ra = find(a);
    const rb = find(b);
    const mergedReasons = new Set<string>([
      ...(reasonsByPair.get(ra) ?? []),
      ...(reasonsByPair.get(rb) ?? []),
      reason,
    ]);
    if (ra !== rb) {
      parent[rb] = ra;
    }
    reasonsByPair.set(ra, mergedReasons);
  };

  const mobileBuckets = new Map<string, number[]>();
  const nameAddressBuckets = new Map<string, number[]>();
  const namePinBuckets = new Map<string, number[]>();

  candidates.forEach((c, idx) => {
    const m = normalizePhone10(c.mobile);
    if (m) {
      const list = mobileBuckets.get(m) ?? [];
      list.push(idx);
      mobileBuckets.set(m, list);
    }

    const nm = normalizeNameForDup(c.fullName || c.name);
    if (nm.length >= 3) {
      const loc = normalizeLocationForDup(c);
      if (loc.length >= 3) {
        const key = `${nm}|${loc}`;
        const list = nameAddressBuckets.get(key) ?? [];
        list.push(idx);
        nameAddressBuckets.set(key, list);
      }
      const pin = String(c.pinCode || '').replace(/\D/g, '');
      if (pin.length === 6) {
        const key = `${nm}|${pin}`;
        const list = namePinBuckets.get(key) ?? [];
        list.push(idx);
        namePinBuckets.set(key, list);
      }
    }
  });

  for (const [mob, indices] of mobileBuckets.entries()) {
    if (indices.length > 1) {
      for (let i = 1; i < indices.length; i += 1) {
        union(indices[0], indices[i], `Same Mobile (${mob})`);
      }
    }
  }
  for (const [, indices] of nameAddressBuckets.entries()) {
    if (indices.length > 1) {
      for (let i = 1; i < indices.length; i += 1) {
        union(indices[0], indices[i], 'Same Name & Address');
      }
    }
  }
  for (const [, indices] of namePinBuckets.entries()) {
    if (indices.length > 1) {
      for (let i = 1; i < indices.length; i += 1) {
        union(indices[0], indices[i], 'Same Name & PIN');
      }
    }
  }

  const componentMembers = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const r = find(i);
    const list = componentMembers.get(r) ?? [];
    list.push(i);
    componentMembers.set(r, list);
  }

  const groups: DuplicateCustomerGroup[] = [];
  const duplicateCustomerIds = new Set<string>();
  let duplicateExtraCount = 0;

  for (const [root, indices] of componentMembers.entries()) {
    if (indices.length < 2) continue;
    const members = indices
      .map((i) => candidates[i])
      .sort((a, b) => {
        // Prefer Active record, then richer business/applications, then earliest created
        const aActive = a.status === 'Active' ? 1 : 0;
        const bActive = b.status === 'Active' ? 1 : 0;
        if (bActive !== aActive) return bActive - aActive;
        const aScore = (a.stats?.applicationCount ?? 0) * 100 + (a.stats?.totalPaid ?? a.totalBusiness ?? 0);
        const bScore = (b.stats?.applicationCount ?? 0) * 100 + (b.stats?.totalPaid ?? b.totalBusiness ?? 0);
        if (bScore !== aScore) return bScore - aScore;
        return (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0);
      });
    for (const m of members) {
      duplicateCustomerIds.add(m.customerId);
    }
    duplicateExtraCount += members.length - 1;
    groups.push({
      groupId: members.map((m) => m.customerId).join('+'),
      matchReasons: Array.from(reasonsByPair.get(root) ?? ['Potential Duplicate']),
      customers: members,
      suggestedPrimaryId: members[0].customerId,
    });
  }

  return {
    groups,
    duplicateCustomerIds,
    duplicateGroupCount: groups.length,
    duplicateExtraCount,
  };
}

export interface CustomerFilterCriteria {
  query: string;
  segment: string;
  status: string;
  showArchived: boolean;
  duplicateIds?: Set<string>;
}

export function filterCustomers(
  customers: ErpCustomerItem[],
  filters: CustomerFilterCriteria
): ErpCustomerItem[] {
  const q = filters.query.trim().toLowerCase();
  const seg = filters.segment.trim();
  const stat = filters.status.trim();
  const dupSet =
    filters.duplicateIds ??
    (stat.toLowerCase() === 'duplicates'
      ? detectDuplicateCustomers(customers).duplicateCustomerIds
      : undefined);

  return customers.filter((raw) => {
    const c = ensureNormalizedCustomerFast(raw);
    if (!filters.showArchived && isCustomerArchived(c)) return false;

    if (stat && stat.toLowerCase() === 'duplicates') {
      if (!dupSet?.has(c.customerId)) return false;
    } else if (stat && stat.toLowerCase() === 'verified') {
      if (!isVerifiedCustomerRecord(c)) return false;
    } else if (stat && stat !== 'All' && (c.status || 'Active').toLowerCase() !== stat.toLowerCase()) {
      return false;
    }

    if (seg && seg !== 'All' && (c.segment || 'Regular').toLowerCase() !== seg.toLowerCase()) {
      return false;
    }

    if (q) {
      const searchableFields = [
        c.name,
        c.fullName,
        c.mobile,
        c.whatsapp,
        c.customerId,
        c.village,
        c.blockMunicipality,
        c.areaType,
        c.presentAddress,
        c.pinCode,
        c.district,
        c.pan,
        c.panNumber,
      ];
      const matched = searchableFields.some((val) =>
        String(val ?? '').toLowerCase().includes(q)
      );
      if (!matched) return false;
    }

    return true;
  });
}

export interface CustomerSummaryMetrics {
  totalCustomers: number;
  activeCustomers: number;
  inactiveCustomers: number;
  verifiedCustomers: number;
  vipCustomers: number;
  totalBusiness: number;
  duplicateGroupCount: number;
  duplicateCustomerCount: number;
}

export function computeCustomerSummaryMetrics(
  customers: ErpCustomerItem[],
  precomputedDuplicateAnalysis?: DuplicateDetectionResult
): CustomerSummaryMetrics {
  const nonArchived = customers.filter((c) => !isCustomerArchived(c));
  const totalCustomers = nonArchived.length;
  const activeCustomers = nonArchived.filter(
    (c) => String(c.status || 'Active').trim().toLowerCase() === 'active'
  ).length;
  const inactiveCustomers = nonArchived.filter(
    (c) => String(c.status || 'Active').trim().toLowerCase() === 'inactive'
  ).length;
  const verifiedCustomers = nonArchived.filter((c) => isVerifiedCustomerRecord(c)).length;
  const vipCustomers = nonArchived.filter(
    (c) =>
      String(c.segment || '').trim().toLowerCase() === 'vip' ||
      String(c.crmTag || '').trim().toLowerCase() === 'vip'
  ).length;
  const totalBusiness = nonArchived.reduce(
    (sum, c) => sum + (Number(c.stats?.totalPaid ?? c.totalBusiness ?? 0) || 0),
    0
  );
  const dupResult = precomputedDuplicateAnalysis ?? detectDuplicateCustomers(nonArchived);

  return {
    totalCustomers,
    activeCustomers,
    inactiveCustomers,
    verifiedCustomers,
    vipCustomers,
    totalBusiness,
    duplicateGroupCount: dupResult.duplicateGroupCount,
    duplicateCustomerCount: dupResult.duplicateCustomerIds.size,
  };
}

