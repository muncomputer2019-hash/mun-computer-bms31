import { ErpCustomerItem } from '../modules/types';
import {
  mergeTwoCustomerRecordsMonotonic,
  normalizeCustomerRecord,
} from './customerCrmHelpers';

// Session-only in-memory working buffer (cleared on logout/refresh).
// Cloud Firestore is the ONLY permanent customer database.
let memoryCustomers: ErpCustomerItem[] = [];
const memoryTombstones = new Set<string>();

interface CustomerCacheSessionPolicy {
  enforced: boolean;
  authenticated: boolean;
  userId: string | null;
  role: string | null;
}

let memoryPolicy: CustomerCacheSessionPolicy = {
  enforced: false,
  authenticated: false,
  userId: null,
  role: null,
};

function isCacheReadWriteBlocked(): boolean {
  if (!memoryPolicy.enforced) return false;
  if (!memoryPolicy.authenticated) return true;
  return memoryPolicy.role === 'CUSTOMER';
}

export function clearCustomerLocalCache(): void {
  memoryCustomers = [];
  memoryTombstones.clear();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.removeItem('mun_erp_customers_cache_v1');
      window.localStorage?.removeItem('mun_erp_customer_tombstones_v1');
      window.localStorage?.removeItem('mun_erp_customers_cache_owner_v1');
    } catch {
      // Ignore restricted storage contexts
    }
  }
}

export function setCustomerCacheSession(
  session: { authenticated: boolean; userId?: string | null; role?: string | null } | null
): void {
  if (!session || !session.authenticated || session.role === 'CUSTOMER') {
    memoryPolicy = {
      enforced: true,
      authenticated: false,
      userId: null,
      role: session?.role ?? null,
    };
    clearCustomerLocalCache();
    return;
  }
  const cleanUserId = String(session.userId || '').trim() || 'ACTIVE_STAFF';
  if (memoryPolicy.userId && memoryPolicy.userId !== cleanUserId) {
    clearCustomerLocalCache();
  }
  memoryPolicy = {
    enforced: true,
    authenticated: true,
    userId: cleanUserId,
    role: session.role ?? null,
  };
}

function getCurrentFinancialYearString(date = new Date()): string {
  const istOffsetMs = 330 * 60_000;
  const ist = new Date(date.getTime() + istOffsetMs);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const startYear = month >= 4 ? year : year - 1;
  const endShort = String(startYear + 1).slice(-2);
  return `${startYear}-${endShort}`;
}

export function loadCachedCustomerTombstones(): string[] {
  if (isCacheReadWriteBlocked()) return [];
  return Array.from(memoryTombstones);
}

function mergeTwoCustomerRecords(
  existing: ErpCustomerItem,
  incoming: ErpCustomerItem
): ErpCustomerItem {
  return mergeTwoCustomerRecordsMonotonic(existing, incoming, true);
}

export function loadCachedCustomers(): ErpCustomerItem[] {
  if (isCacheReadWriteBlocked()) return [];
  return memoryCustomers.filter((c) => !memoryTombstones.has(c.customerId));
}

export function findCachedCustomer(customerId: string): ErpCustomerItem | null {
  const target = String(customerId || '').trim();
  if (!target) return null;
  return loadCachedCustomers().find((c) => c.customerId === target) ?? null;
}

export function getMaxCachedCustomerSequence(fy = getCurrentFinancialYearString()): number {
  const prefix = `MCC-${fy}-`;
  let maxSeq = 0;
  for (const c of loadCachedCustomers()) {
    const cid = String(c.customerId || '').trim();
    if (cid.startsWith(prefix)) {
      const suffix = cid.slice(prefix.length);
      if (/^\d+$/.test(suffix)) {
        maxSeq = Math.max(maxSeq, Number(suffix));
      }
    }
  }
  return maxSeq;
}

export function upsertCachedCustomer(
  customer: ErpCustomerItem,
  options?: { allowUntombstone?: boolean }
): ErpCustomerItem {
  const normalized = normalizeCustomerRecord(customer);
  if (!normalized.customerId || isCacheReadWriteBlocked()) return normalized;

  if (options?.allowUntombstone) {
    memoryTombstones.delete(normalized.customerId);
  } else if (memoryTombstones.has(normalized.customerId)) {
    return normalized;
  }

  const byId = new Map<string, ErpCustomerItem>();
  for (const item of memoryCustomers) {
    byId.set(item.customerId, item);
  }
  const existing = byId.get(normalized.customerId);
  const merged = existing ? mergeTwoCustomerRecords(existing, normalized) : normalized;
  byId.set(merged.customerId, merged);

  memoryCustomers = Array.from(byId.values()).sort((a, b) => {
    const aTime = Date.parse(a.createdAt || '') || 0;
    const bTime = Date.parse(b.createdAt || '') || 0;
    if (bTime !== aTime) return bTime - aTime;
    return (b.id || 0) - (a.id || 0);
  });
  return merged;
}

export function untombstoneCustomerIds(ids: string[]): string[] {
  for (const id of ids) {
    if (typeof id === 'string' && id.trim()) {
      memoryTombstones.delete(id.trim());
    }
  }
  return Array.from(memoryTombstones);
}

export function upsertCachedCustomers(
  customers: ErpCustomerItem[],
  options?: { deletedIds?: string[]; allowUntombstoneIds?: string[] }
): ErpCustomerItem[] {
  if (isCacheReadWriteBlocked()) return [];
  for (const keepId of options?.allowUntombstoneIds ?? []) {
    if (typeof keepId === 'string' && keepId.trim()) {
      memoryTombstones.delete(keepId.trim());
    }
  }
  for (const delId of options?.deletedIds ?? []) {
    if (typeof delId === 'string' && delId.trim()) {
      memoryTombstones.add(delId.trim());
    }
  }

  const byId = new Map<string, ErpCustomerItem>();
  for (const existing of memoryCustomers) {
    if (!memoryTombstones.has(existing.customerId)) {
      byId.set(existing.customerId, existing);
    }
  }

  for (const raw of customers) {
    if (!raw?.customerId || memoryTombstones.has(raw.customerId)) continue;
    const norm = normalizeCustomerRecord(raw);
    const prev = byId.get(norm.customerId);
    byId.set(norm.customerId, prev ? mergeTwoCustomerRecords(prev, norm) : norm);
  }

  memoryCustomers = Array.from(byId.values()).sort((a, b) => {
    const aTime = Date.parse(a.createdAt || '') || 0;
    const bTime = Date.parse(b.createdAt || '') || 0;
    if (bTime !== aTime) return bTime - aTime;
    return (b.id || 0) - (a.id || 0);
  });
  return memoryCustomers;
}

export function markCustomerTombstoned(customerId: string): void {
  const cleanId = String(customerId || '').trim();
  if (!cleanId) return;
  memoryTombstones.add(cleanId);
  memoryCustomers = memoryCustomers.filter((c) => c.customerId !== cleanId);
}

export function reconcileTombstonesFromServer(serverDeletedIds: string[]): string[] {
  for (const id of serverDeletedIds) {
    const clean = String(id || '').trim();
    if (clean) memoryTombstones.add(clean);
  }
  memoryCustomers = memoryCustomers.filter((c) => !memoryTombstones.has(c.customerId));
  return Array.from(memoryTombstones);
}

const DEMO_SAMPLE_NAMES = new Set([
  'rabiul sk',
  'sultana khatun',
  'sample customer',
  'demo customer',
  'test customer',
  'john doe',
  'jane doe',
]);

const DEMO_SAMPLE_PHONES = new Set([
  '9830100991',
  '9830100992',
  '0000000000',
  '1234567890',
  '9999999999',
]);

export function isDemoCustomerRecord(c: Partial<ErpCustomerItem> | Record<string, unknown>): boolean {
  const rec = c as Partial<ErpCustomerItem>;
  const verStatus = String(rec.verificationStatus || '').trim();
  const hasLockedConsent = Array.isArray(rec.consents) && rec.consents.some((x) => Boolean(x?.locked));
  const hasOtpVerified = typeof rec.mobileOtpVerifiedAt === 'string' && rec.mobileOtpVerifiedAt.trim().length > 0;
  const hasApps = (rec.stats?.applicationCount ?? 0) > 0 || (rec.totalBusiness ?? 0) > 0;
  if (
    hasOtpVerified ||
    hasLockedConsent ||
    verStatus === 'Fully Verified' ||
    verStatus === 'OTP Verified' ||
    verStatus === 'Consent Verified' ||
    rec.photoNicVerified === true ||
    hasApps
  ) {
    return false;
  }

  const fullName = String(rec.fullName || rec.name || '')
    .trim()
    .toLowerCase();
  const rawMobile = String(rec.mobile || rec.phone || '').trim();
  const digits = rawMobile.replace(/\D/g, '').slice(-10);
  const village = String(rec.village || '').trim().toLowerCase();
  const country = String(rec.country || '').trim().toLowerCase();
  const cid = String(rec.customerId || '').trim().toLowerCase();

  if (rawMobile.startsWith('+880')) return true;
  if (DEMO_SAMPLE_NAMES.has(fullName)) return true;
  if (DEMO_SAMPLE_PHONES.has(digits)) return true;
  if (/\b(demo|sample|dummy|fixture|test user)\b/i.test(fullName)) return true;
  if (/\b(demo|sample|dummy)\b/i.test(village)) return true;
  if (country === 'bangladesh') return true;
  if (/^(demo|sample|dummy|test)[_-]/i.test(cid)) return true;
  return false;
}

export function removeDemoCustomersFromCache(): { removedIds: string[]; remainingCount: number } {
  const removedIds: string[] = [];
  const kept: ErpCustomerItem[] = [];
  for (const c of memoryCustomers) {
    if (isDemoCustomerRecord(c)) {
      if (c.customerId) {
        removedIds.push(c.customerId);
        memoryTombstones.add(c.customerId);
      }
    } else {
      kept.push(c);
    }
  }
  memoryCustomers = kept;
  return { removedIds, remainingCount: kept.length };
}
