export type CustomerCollectionSource = 'erp_customers' | 'customers';

export interface CustomerTimestampMeta {
  updatedAtMs: number | null;
  createdAtMs: number | null;
  rev: number;
}

export interface TimestampedRecordLike {
  customerId?: unknown;
  updatedAt?: unknown;
  createdAt?: unknown;
  _rev?: unknown;
}

/**
 * Parses timestamps stored as ISO-8601 strings, epoch milliseconds, or Firestore Timestamp objects.
 * Returns null for missing, empty, non-finite, or invalid values.
 */
export function parseValidTimestampMs(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === 'boolean') return null;

  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const asNum = Number(trimmed);
      return Number.isFinite(asNum) && asNum > 0 ? asNum : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }

  if (typeof val === 'object') {
    const obj = val as {
      toMillis?: () => number;
      toDate?: () => Date;
      seconds?: unknown;
      _seconds?: unknown;
      nanoseconds?: unknown;
      _nanoseconds?: unknown;
    };
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    if (typeof obj.toDate === 'function') {
      const d = obj.toDate();
      const ms = d instanceof Date ? d.getTime() : NaN;
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    const secsRaw = obj.seconds ?? obj._seconds;
    if (typeof secsRaw === 'number' && Number.isFinite(secsRaw) && secsRaw > 0) {
      const nanosRaw = obj.nanoseconds ?? obj._nanoseconds;
      const nanos = typeof nanosRaw === 'number' && Number.isFinite(nanosRaw) ? nanosRaw : 0;
      const ms = secsRaw * 1000 + Math.floor(nanos / 1_000_000);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
  }

  return null;
}

export function extractCustomerTimestampMeta(rec: unknown): CustomerTimestampMeta {
  if (!rec || typeof rec !== 'object') {
    return { updatedAtMs: null, createdAtMs: null, rev: 0 };
  }
  const obj = rec as TimestampedRecordLike;
  const revNum = typeof obj._rev === 'number' && Number.isFinite(obj._rev) ? obj._rev : 0;
  return {
    updatedAtMs: parseValidTimestampMs(obj.updatedAt),
    createdAtMs: parseValidTimestampMs(obj.createdAt),
    rev: revNum,
  };
}

/**
 * Deterministic freshness comparison between two customer records.
 * Returns > 0 if `candidate` should win, < 0 if `existing` should win, 0 if indistinguishable.
 *
 * Rules:
 * 1. Valid `updatedAt` beats missing/invalid `updatedAt`.
 * 2. When both have valid `updatedAt`, strictly newer `updatedAt` wins.
 * 3. When neither has valid `updatedAt` (or `updatedAt` ties), valid `createdAt` beats missing/invalid
 *    `createdAt`, and strictly newer `createdAt` wins.
 * 4. When timestamps tie or are both missing/invalid, higher `_rev` wins.
 * 5. On complete tie, higher `sourceRank` wins (e.g., canonical `erp_customers` = 2 over legacy `customers` = 1;
 *    live memory = 2 over non-exact snapshot = 1).
 */
export function compareCustomerFreshness(
  candidate: unknown,
  existing: unknown,
  candidateSourceRank = 1,
  existingSourceRank = 1
): number {
  const cMeta = extractCustomerTimestampMeta(candidate);
  const eMeta = extractCustomerTimestampMeta(existing);

  if (cMeta.updatedAtMs !== null && eMeta.updatedAtMs === null) return 1;
  if (cMeta.updatedAtMs === null && eMeta.updatedAtMs !== null) return -1;
  if (cMeta.updatedAtMs !== null && eMeta.updatedAtMs !== null) {
    if (cMeta.updatedAtMs > eMeta.updatedAtMs) return 1;
    if (cMeta.updatedAtMs < eMeta.updatedAtMs) return -1;
  }

  if (cMeta.createdAtMs !== null && eMeta.createdAtMs === null) return 1;
  if (cMeta.createdAtMs === null && eMeta.createdAtMs !== null) return -1;
  if (cMeta.createdAtMs !== null && eMeta.createdAtMs !== null) {
    if (cMeta.createdAtMs > eMeta.createdAtMs) return 1;
    if (cMeta.createdAtMs < eMeta.createdAtMs) return -1;
  }

  if (cMeta.rev !== eMeta.rev) {
    return cMeta.rev > eMeta.rev ? 1 : -1;
  }

  if (candidateSourceRank !== existingSourceRank) {
    return candidateSourceRank > existingSourceRank ? 1 : -1;
  }

  return 0;
}

export function resolveDuplicateCustomerConflict<T>(
  existing: { record: T; sourceRank: number },
  incoming: { record: T; sourceRank: number }
): { record: T; sourceRank: number } {
  const cmp = compareCustomerFreshness(
    incoming.record,
    existing.record,
    incoming.sourceRank,
    existing.sourceRank
  );
  return cmp > 0 ? incoming : existing;
}

function cleanStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function extractCanonicalCustomerIdFromRef(ref: string): string {
  const s = ref.trim();
  if (!s) return '';
  if (s.startsWith('MCR-')) {
    const suffix = s.slice(4).trim();
    if (/^\d{4}-\d{2}-\d+$/.test(suffix)) {
      return `MCC-${suffix}`;
    }
  }
  return '';
}

export type ClassifiedCustomerOutcome =
  | {
      kind: 'ERP';
      customerId: string;
      record: Record<string, unknown>;
      recoveredFromLegacyFields: boolean;
    }
  | {
      kind: 'CSC';
      customerId: string;
      record: Record<string, unknown>;
      recoveredFromLegacyFields: boolean;
    }
  | {
      kind: 'QUARANTINE';
      reason: string;
      candidateCustomerId: string | null;
      detectedSignals: string[];
    };

/**
 * Safely classifies a Firestore customer document into ERP, CSC, or QUARANTINE.
 * - Preserves explicit `_cscExtended === true` (CSC) and `_cscExtended === false` (ERP) when an ID is valid.
 * - Recovers legacy records lacking `_cscExtended` or `customerId` ONLY when other fields unambiguously
 *   establish both identity and ownership.
 * - Quarantines ambiguous, conflicting, or unidentifiable records instead of silently dropping or guessing.
 */
export function classifyAndNormalizeCustomerDoc(
  doc: { id: string; data: Record<string, unknown> },
  sourceCol: CustomerCollectionSource
): ClassifiedCustomerOutcome {
  const raw = doc.data && typeof doc.data === 'object' ? doc.data : {};
  const docId = String(doc.id || '').trim();
  const explicitCid = cleanStr(raw.customerId);
  const codeCid = cleanStr(raw.customerCode);
  const stringIdField = typeof raw.id === 'string' ? raw.id.trim() : '';
  const refDerivedCid = extractCanonicalCustomerIdFromRef(cleanStr(raw.referenceNo));

  const fullName = cleanStr(raw.fullName) || cleanStr(raw.name);
  const mobile = cleanStr(raw.mobile);
  const hasBasicIdentity = Boolean(fullName || mobile);

  const hasCscDocPrefix = docId.startsWith('CSC-');
  const hasCscDoublePrefix = docId.startsWith('CSC-CSC-');
  const cscPrefixMatchesExplicit = Boolean(explicitCid && docId === `CSC-${explicitCid}`);

  const cscSignals: string[] = [];
  if (raw._cscExtended === true) cscSignals.push('_cscExtended:true');
  if (cscPrefixMatchesExplicit) cscSignals.push('docId:CSC-<customerId>');
  if (hasCscDoublePrefix) cscSignals.push('docId:CSC-CSC-*');
  if (cleanStr(raw.blockOrMunicipality)) cscSignals.push('blockOrMunicipality');
  if (['Active', 'Inactive', 'Blocked'].includes(cleanStr(raw.accountStatus))) {
    cscSignals.push('accountStatus');
  }
  if (cleanStr(raw.registrationDate)) cscSignals.push('registrationDate');
  if (cleanStr(raw.aadhaarMasked) && !cleanStr(raw.aadhaarLast4)) cscSignals.push('aadhaarMasked');
  if (cleanStr(raw.altMobile)) cscSignals.push('altMobile');
  if (typeof raw.referralLocked === 'boolean' && !Array.isArray(raw.consents)) {
    cscSignals.push('referralLocked');
  }

  const erpSignals: string[] = [];
  if (raw._cscExtended === false) erpSignals.push('_cscExtended:false');
  if (Array.isArray(raw.consents)) erpSignals.push('consents');
  if (cleanStr(raw.crmTag)) erpSignals.push('crmTag');
  if (cleanStr(raw.segment)) erpSignals.push('segment');
  if (cleanStr(raw.verificationStatus)) erpSignals.push('verificationStatus');
  if (cleanStr(raw.fatherOrHusbandName)) erpSignals.push('fatherOrHusbandName');
  if (cleanStr(raw.village)) erpSignals.push('village');
  if (cleanStr(raw.postOffice)) erpSignals.push('postOffice');
  if (cleanStr(raw.policeStation)) erpSignals.push('policeStation');
  if (cleanStr(raw.presentAddress)) erpSignals.push('presentAddress');
  if (cleanStr(raw.referenceNo)) erpSignals.push('referenceNo');
  if (typeof raw.id === 'number' && Number.isFinite(raw.id)) erpSignals.push('numericId');
  if (['Active', 'Inactive', 'Blocked'].includes(cleanStr(raw.status))) erpSignals.push('status');

  const detectedSignals = [...cscSignals, ...erpSignals];

  // Explicit _cscExtended === true branch (existing CSC contract)
  if (raw._cscExtended === true) {
    const resolvedId =
      explicitCid ||
      codeCid ||
      stringIdField ||
      (hasCscDocPrefix ? docId.slice(4).trim() : docId);
    if (!resolvedId) {
      return {
        kind: 'QUARANTINE',
        reason: 'Explicit _cscExtended document is missing a usable customer identifier.',
        candidateCustomerId: null,
        detectedSignals,
      };
    }
    const copy: Record<string, unknown> = { ...raw, customerId: resolvedId };
    delete copy._cscExtended;
    return {
      kind: 'CSC',
      customerId: resolvedId,
      record: copy,
      recoveredFromLegacyFields: !explicitCid,
    };
  }

  // Explicit _cscExtended === false branch (existing ERP contract)
  if (raw._cscExtended === false) {
    const resolvedId = explicitCid || codeCid || stringIdField || refDerivedCid || docId;
    if (!resolvedId) {
      return {
        kind: 'QUARANTINE',
        reason: 'Explicit _cscExtended=false document is missing a usable customer identifier.',
        candidateCustomerId: null,
        detectedSignals,
      };
    }
    const copy = { ...raw, customerId: resolvedId };
    return {
      kind: 'ERP',
      customerId: resolvedId,
      record: copy,
      recoveredFromLegacyFields: !explicitCid,
    };
  }

  // Missing _cscExtended, WITH explicit customerId: preserve existing backward-compatible rule
  if (explicitCid) {
    if (sourceCol === 'erp_customers' && cscPrefixMatchesExplicit && erpSignals.length === 0) {
      const copy: Record<string, unknown> = { ...raw, customerId: explicitCid };
      delete copy._cscExtended;
      return {
        kind: 'CSC',
        customerId: explicitCid,
        record: copy,
        recoveredFromLegacyFields: false,
      };
    }
    if (sourceCol === 'erp_customers' && cscPrefixMatchesExplicit && erpSignals.length > 0 && cscSignals.length > 1) {
      // Both doc prefix CSC-<cid> and explicit CSC fields present alongside synced fields -> CSC
      const copy: Record<string, unknown> = { ...raw, customerId: explicitCid };
      delete copy._cscExtended;
      return {
        kind: 'CSC',
        customerId: explicitCid,
        record: copy,
        recoveredFromLegacyFields: false,
      };
    }
    return {
      kind: 'ERP',
      customerId: explicitCid,
      record: { ...raw, customerId: explicitCid },
      recoveredFromLegacyFields: false,
    };
  }

  // Missing BOTH _cscExtended AND customerId: evaluate safe classification vs quarantine
  const candidateId =
    codeCid ||
    stringIdField ||
    refDerivedCid ||
    (hasCscDoublePrefix ? docId.slice(4).trim() : '') ||
    (docId && !hasCscDocPrefix ? docId : '') ||
    (hasCscDocPrefix ? docId.slice(4).trim() : '');

  if (!hasBasicIdentity || !candidateId) {
    return {
      kind: 'QUARANTINE',
      reason: !candidateId
        ? 'Legacy document lacks _cscExtended, customerId, and any recoverable identifier.'
        : 'Malformed legacy customer document lacks _cscExtended, customerId, and basic identity fields (fullName/name/mobile).',
      candidateCustomerId: candidateId || null,
      detectedSignals,
    };
  }

  const hasNonPrefixCscSignals = cscSignals.some((s) => !s.startsWith('docId:'));
  const hasPureErpSignals = erpSignals.length > 0;

  // Conflicting signals without _cscExtended -> never guess!
  if (hasNonPrefixCscSignals && hasPureErpSignals) {
    return {
      kind: 'QUARANTINE',
      reason:
        'Ambiguous legacy customer document missing _cscExtended and customerId has conflicting CSC and ERP schema fields.',
      candidateCustomerId: candidateId,
      detectedSignals,
    };
  }

  // Safe CSC recovery: clear CSC schema fields (or CSC-CSC-* key) and no ERP fields
  if (
    sourceCol === 'erp_customers' &&
    (hasCscDoublePrefix || (hasNonPrefixCscSignals && !hasPureErpSignals))
  ) {
    const recoveredCscId =
      codeCid ||
      stringIdField ||
      (hasCscDocPrefix ? docId.slice(4).trim() : docId);
    if (!recoveredCscId) {
      return {
        kind: 'QUARANTINE',
        reason: 'CSC-shaped legacy document has empty stripped customerId.',
        candidateCustomerId: null,
        detectedSignals,
      };
    }
    const copy: Record<string, unknown> = { ...raw, customerId: recoveredCscId };
    delete copy._cscExtended;
    return {
      kind: 'CSC',
      customerId: recoveredCscId,
      record: copy,
      recoveredFromLegacyFields: true,
    };
  }

  // Ambiguous CSC-* docId without _cscExtended, without customerId, and without decisive CSC fields
  if (hasCscDocPrefix && !hasNonPrefixCscSignals) {
    return {
      kind: 'QUARANTINE',
      reason:
        'Legacy CSC-prefixed document lacks _cscExtended, customerId, and decisive ownership fields (could be CSC-<id> or ERP CSC-* id).',
      candidateCustomerId: candidateId,
      detectedSignals,
    };
  }

  // Safe ERP recovery:
  // 1) Has explicit ERP schema fields (and no CSC fields), OR
  // 2) Legacy `customers` collection doc keyed by MCC-* / CUST-* (not starting with CSC-) with no CSC signals, OR
  // 3) `erp_customers` doc keyed by canonical MCC-* ID with valid fullName + mobile and no CSC signals.
  const hasCanonicalErpPrefix =
    candidateId.startsWith('MCC-') ||
    (sourceCol === 'customers' && /^[A-Z]{2,8}-/.test(candidateId));

  if ((hasPureErpSignals && !hasNonPrefixCscSignals) || (hasCanonicalErpPrefix && !hasNonPrefixCscSignals)) {
    return {
      kind: 'ERP',
      customerId: candidateId,
      record: { ...raw, customerId: candidateId },
      recoveredFromLegacyFields: true,
    };
  }

  // Anything else missing both _cscExtended and customerId cannot be classified safely -> QUARANTINE
  return {
    kind: 'QUARANTINE',
    reason:
      'Legacy customer document lacks _cscExtended and customerId and does not contain unambiguous ownership signals.',
    candidateCustomerId: candidateId,
    detectedSignals,
  };
}
