export type BlockAreaType = 'Rural' | 'Urban';
export type BlockMunicipalityStatus = 'Active' | 'Inactive';

export interface BlockMunicipalityRecord {
  id: string;
  name: string;
  areaType: BlockAreaType;
  status: BlockMunicipalityStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BlockMunicipalityUsageCounts {
  customerCount: number;
  caseCount: number;
  totalUsageCount: number;
}

export interface BlockMunicipalityWithUsage extends BlockMunicipalityRecord, BlockMunicipalityUsageCounts {}

export type BlockMunicipalityAuditAction =
  | 'ADD'
  | 'EDIT'
  | 'RENAME'
  | 'DEACTIVATE'
  | 'ACTIVATE'
  | 'DELETE'
  | 'WARD_ADD'
  | 'WARD_RANGE_ADD'
  | 'WARD_EDIT'
  | 'DOMKAL_WARD_SEED';

export interface BlockMunicipalityAuditEntry {
  id: string;
  action: BlockMunicipalityAuditAction;
  recordId?: string;
  recordName?: string;
  areaType?: BlockAreaType;
  actorUserId?: string;
  actorName?: string;
  actorRole?: string;
  oldValue?: string;
  newValue?: string;
  details?: string;
  actorId?: string;
  timestamp?: string;
  timestampIso?: string;
  timestampIst?: string;
}

export interface BlockMunicipalityDropdownOption {
  id: string;
  name: string;
  label: string;
  areaType: BlockAreaType;
  status: BlockMunicipalityStatus;
  isInactive: boolean;
  isLegacyUnmatched: boolean;
}

export const BLOCK_MUNICIPALITY_NAME_MAX_LENGTH = 60;
export const BLOCK_MUNICIPALITY_SEED_TIMESTAMP = '2026-04-01T00:00:00.000Z';
export const BLOCK_MUNICIPALITY_INITIAL_NEXT_SEQ = 6;

export const BLOCK_MUNICIPALITY_SEED: ReadonlyArray<BlockMunicipalityRecord> = [
  {
    id: 'BM-0001',
    name: 'Domkal',
    areaType: 'Rural',
    status: 'Active',
    createdAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
    updatedAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
  },
  {
    id: 'BM-0002',
    name: 'Raninagar I',
    areaType: 'Rural',
    status: 'Active',
    createdAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
    updatedAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
  },
  {
    id: 'BM-0003',
    name: 'Raninagar II',
    areaType: 'Rural',
    status: 'Active',
    createdAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
    updatedAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
  },
  {
    id: 'BM-0004',
    name: 'Jalangi',
    areaType: 'Rural',
    status: 'Active',
    createdAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
    updatedAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
  },
  {
    id: 'BM-0005',
    name: 'Domkal Municipality',
    areaType: 'Urban',
    status: 'Active',
    createdAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
    updatedAt: BLOCK_MUNICIPALITY_SEED_TIMESTAMP,
  },
];

export function cloneDefaultBlockMunicipalitySeed(): BlockMunicipalityRecord[] {
  return BLOCK_MUNICIPALITY_SEED.map((item) => ({ ...item }));
}

export function formatBlockMunicipalityId(seq: number): string {
  const safe = Math.max(1, Math.trunc(Number(seq) || 1));
  return `BM-${String(safe).padStart(4, '0')}`;
}

export function parseBlockMunicipalitySeq(id: unknown): number {
  const match = /^BM-(\d+)$/i.exec(String(id ?? '').trim());
  if (!match) return 0;
  const num = Number(match[1]);
  return Number.isFinite(num) ? Math.trunc(num) : 0;
}

export function sanitizeBlockMunicipalityName(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizeBlockNameKey(value: unknown): string {
  return sanitizeBlockMunicipalityName(value).toLowerCase();
}

export function normalizeBlockAreaType(value: unknown): BlockAreaType | '' {
  const clean = String(value ?? '').trim().toLowerCase();
  if (clean === 'rural') return 'Rural';
  if (clean === 'urban') return 'Urban';
  return '';
}

export function formatBlockIstTimestamp(input?: Date | string): string {
  const d = input instanceof Date ? input : input ? new Date(input) : new Date();
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(safe);
    return `${formatted} IST`;
  } catch {
    return `${safe.toISOString()} (IST)`;
  }
}

export function validateBlockMunicipalityInput(
  records: ReadonlyArray<BlockMunicipalityRecord>,
  input: {
    name: unknown;
    areaType: unknown;
    excludeId?: string;
  }
):
  | { ok: true; name: string; areaType: BlockAreaType }
  | { ok: false; error: string; field: 'name' | 'areaType' } {
  const name = sanitizeBlockMunicipalityName(input.name);
  if (!name) {
    return { ok: false, error: 'Block / Municipality name is required.', field: 'name' };
  }
  if (name.length > BLOCK_MUNICIPALITY_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: `Name must be ${BLOCK_MUNICIPALITY_NAME_MAX_LENGTH} characters or fewer.`,
      field: 'name',
    };
  }
  const areaType = normalizeBlockAreaType(input.areaType);
  if (!areaType) {
    return { ok: false, error: 'Area Type must be Rural or Urban.', field: 'areaType' };
  }
  const key = normalizeBlockNameKey(name);
  const dup = records.find(
    (rec) =>
      rec.id !== input.excludeId &&
      rec.areaType === areaType &&
      normalizeBlockNameKey(rec.name) === key
  );
  if (dup) {
    return {
      ok: false,
      error: `A Block / Municipality named "${dup.name}" already exists in ${areaType}.`,
      field: 'name',
    };
  }
  return { ok: true, name, areaType };
}

export function resolveBlockMunicipalityRecord(
  records: ReadonlyArray<BlockMunicipalityRecord>,
  input?: {
    blockMunicipalityId?: unknown;
    blockMunicipality?: unknown;
    blockOrMunicipality?: unknown;
    areaType?: unknown;
  } | null
): BlockMunicipalityRecord | undefined {
  if (!input || records.length === 0) return undefined;
  const id = String(input.blockMunicipalityId ?? '').trim();
  if (id) {
    const byId = records.find((rec) => rec.id === id);
    if (byId) return byId;
  }
  const rawName = sanitizeBlockMunicipalityName(
    input.blockMunicipality ?? input.blockOrMunicipality ?? ''
  );
  if (!rawName) return undefined;
  const key = normalizeBlockNameKey(rawName);
  const areaType = normalizeBlockAreaType(input.areaType);
  if (areaType) {
    const exactScoped = records.find(
      (rec) => rec.areaType === areaType && normalizeBlockNameKey(rec.name) === key
    );
    if (exactScoped) return exactScoped;
  }
  const nameMatches = records.filter((rec) => normalizeBlockNameKey(rec.name) === key);
  if (nameMatches.length === 1) return nameMatches[0];
  return nameMatches.find((rec) => rec.status === 'Active') ?? nameMatches[0];
}

export function resolveBlockMunicipalityDisplay(
  records: ReadonlyArray<BlockMunicipalityRecord>,
  input?: {
    blockMunicipalityId?: unknown;
    blockMunicipality?: unknown;
    blockOrMunicipality?: unknown;
    areaType?: unknown;
  } | null
): {
  blockMunicipalityId: string;
  blockMunicipality: string;
  areaType: BlockAreaType | '';
  masterStatus?: BlockMunicipalityStatus;
} {
  const rawId = String(input?.blockMunicipalityId ?? '').trim();
  const rawName = sanitizeBlockMunicipalityName(
    input?.blockMunicipality ?? input?.blockOrMunicipality ?? ''
  );
  const rawAreaType = normalizeBlockAreaType(input?.areaType);
  const matched = resolveBlockMunicipalityRecord(records, input);
  if (matched) {
    return {
      blockMunicipalityId: matched.id,
      blockMunicipality: matched.name,
      areaType: matched.areaType,
      masterStatus: matched.status,
    };
  }
  return {
    blockMunicipalityId: rawId,
    blockMunicipality: rawName,
    areaType: rawAreaType,
    masterStatus: undefined,
  };
}

/**
 * Single shared dropdown helper for Block / Municipality fields across the entire ERP.
 * - Shows only Active records matching the selected Area Type.
 * - When editing an existing customer/case linked to an Inactive (or legacy) record,
 *   keeps that existing selection visible with an "(inactive)" suffix so old forms stay valid.
 */
export function getBlockMunicipalityDropdownOptions(
  records: ReadonlyArray<BlockMunicipalityRecord>,
  areaType: BlockAreaType | '',
  currentSelection?: {
    id?: string | null;
    name?: string | null;
  } | null
): BlockMunicipalityDropdownOption[] {
  const scopedActive = areaType
    ? records.filter((rec) => rec.status === 'Active' && rec.areaType === areaType)
    : [];

  const options: BlockMunicipalityDropdownOption[] = scopedActive.map((rec) => ({
    id: rec.id,
    name: rec.name,
    label: rec.name,
    areaType: rec.areaType,
    status: rec.status,
    isInactive: false,
    isLegacyUnmatched: false,
  }));

  const currentId = String(currentSelection?.id ?? '').trim();
  const currentName = sanitizeBlockMunicipalityName(currentSelection?.name ?? '');
  if (!currentId && !currentName) {
    return options;
  }

  const alreadyPresent = options.some(
    (opt) =>
      (currentId && opt.id === currentId) ||
      (!currentId && currentName && normalizeBlockNameKey(opt.name) === normalizeBlockNameKey(currentName))
  );
  if (alreadyPresent) {
    return options;
  }

  const matched = resolveBlockMunicipalityRecord(records, {
    blockMunicipalityId: currentId,
    blockMunicipality: currentName,
    areaType,
  });

  if (matched) {
    // Only include inactive existing selection when its areaType matches or none was picked yet
    if (!areaType || matched.areaType === areaType) {
      const inactive = matched.status !== 'Active';
      options.push({
        id: matched.id,
        name: matched.name,
        label: inactive ? `${matched.name} (inactive)` : matched.name,
        areaType: matched.areaType,
        status: matched.status,
        isInactive: inactive,
        isLegacyUnmatched: false,
      });
    }
    return options;
  }

  if (currentName) {
    options.push({
      id: currentId || `__legacy__:${currentName}`,
      name: currentName,
      label: `${currentName} (inactive)`,
      areaType: areaType || 'Rural',
      status: 'Inactive',
      isInactive: true,
      isLegacyUnmatched: true,
    });
  }

  return options;
}

export type WardStatus = 'Active' | 'Inactive';

export interface WardRecord {
  wardId: string;
  municipalityId: string;
  wardNo: number | string;
  wardName?: string;
  status: WardStatus;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface WardDropdownOption {
  wardId: string;
  wardNo: string | number;
  wardName?: string;
  label: string;
  status: WardStatus;
  isInactive: boolean;
}

export function formatWardLabel(wardNo: number | string, wardName?: string): string {
  const numStr = String(wardNo).trim();
  const cleanNo = numStr.toLowerCase().startsWith('ward') ? numStr : `Ward ${numStr}`;
  const cleanName = sanitizeBlockMunicipalityName(wardName);
  if (cleanName && cleanName.toLowerCase() !== cleanNo.toLowerCase()) {
    return `${cleanNo} - ${cleanName}`;
  }
  return cleanNo;
}

export function parseWardNumberValue(value: unknown): number {
  const num = Number(value);
  if (Number.isFinite(num)) return Math.trunc(num);
  const match = /(\d+)/.exec(String(value ?? ''));
  return match ? Number(match[1]) : 0;
}

export function getWardDropdownOptions(
  wards: ReadonlyArray<WardRecord>,
  municipalityId: string,
  currentSelection?: { wardId?: string | null; wardNo?: string | null } | null
): WardDropdownOption[] {
  const mId = String(municipalityId ?? '').trim();
  if (!mId) return [];
  const scopedActive = wards.filter(
    (w) => w.municipalityId === mId && w.status === 'Active'
  );
  const sorted = [...scopedActive].sort(
    (a, b) => parseWardNumberValue(a.wardNo) - parseWardNumberValue(b.wardNo)
  );

  const options: WardDropdownOption[] = sorted.map((w) => ({
    wardId: w.wardId,
    wardNo: w.wardNo,
    wardName: w.wardName,
    label: formatWardLabel(w.wardNo, w.wardName),
    status: w.status,
    isInactive: false,
  }));

  const curId = String(currentSelection?.wardId ?? '').trim();
  const curNo = String(currentSelection?.wardNo ?? '').trim();
  if (!curId && !curNo) return options;

  const alreadyPresent = options.some(
    (opt) =>
      (curId && opt.wardId === curId) ||
      (!curId && curNo && String(opt.wardNo) === curNo)
  );
  if (alreadyPresent) return options;

  const matched = wards.find(
    (w) =>
      w.municipalityId === mId &&
      (w.wardId === curId || String(w.wardNo) === curNo)
  );
  if (matched) {
    const inactive = matched.status !== 'Active';
    options.push({
      wardId: matched.wardId,
      wardNo: matched.wardNo,
      wardName: matched.wardName,
      label: inactive
        ? `${formatWardLabel(matched.wardNo, matched.wardName)} (inactive)`
        : formatWardLabel(matched.wardNo, matched.wardName),
      status: matched.status,
      isInactive: inactive,
    });
  }
  return options;
}


export type WardStatus = 'Active' | 'Inactive';

export interface WardRecord {
  wardId: string;
  municipalityId: string;
  wardNo: number | string;
  wardName?: string;
  status: WardStatus;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface WardDropdownOption {
  wardId: string;
  wardNo: string | number;
  wardName?: string;
  label: string;
  status: WardStatus;
  isInactive: boolean;
}

export function formatWardLabel(wardNo: number | string, wardName?: string): string {
  const numStr = String(wardNo).trim();
  const cleanNo = numStr.toLowerCase().startsWith('ward') ? numStr : `Ward ${numStr}`;
  const cleanName = sanitizeBlockMunicipalityName(wardName);
  if (cleanName && cleanName.toLowerCase() !== cleanNo.toLowerCase()) {
    return `${cleanNo} - ${cleanName}`;
  }
  return cleanNo;
}

export function parseWardNumberValue(value: unknown): number {
  const num = Number(value);
  if (Number.isFinite(num)) return Math.trunc(num);
  const match = /(\d+)/.exec(String(value ?? ''));
  return match ? Number(match[1]) : 0;
}

export function getWardDropdownOptions(
  wards: ReadonlyArray<WardRecord>,
  municipalityId: string,
  currentSelection?: { wardId?: string | null; wardNo?: string | null } | null
): WardDropdownOption[] {
  const mId = String(municipalityId ?? '').trim();
  if (!mId) return [];
  const scopedActive = wards.filter(
    (w) => w.municipalityId === mId && w.status === 'Active'
  );
  const sorted = [...scopedActive].sort(
    (a, b) => parseWardNumberValue(a.wardNo) - parseWardNumberValue(b.wardNo)
  );

  const options: WardDropdownOption[] = sorted.map((w) => ({
    wardId: w.wardId,
    wardNo: w.wardNo,
    wardName: w.wardName,
    label: formatWardLabel(w.wardNo, w.wardName),
    status: w.status,
    isInactive: false,
  }));

  const curId = String(currentSelection?.wardId ?? '').trim();
  const curNo = String(currentSelection?.wardNo ?? '').trim();
  if (!curId && !curNo) return options;

  const alreadyPresent = options.some(
    (opt) =>
      (curId && opt.wardId === curId) ||
      (!curId && curNo && String(opt.wardNo) === curNo)
  );
  if (alreadyPresent) return options;

  const matched = wards.find(
    (w) =>
      w.municipalityId === mId &&
      (w.wardId === curId || String(w.wardNo) === curNo)
  );
  if (matched) {
    const inactive = matched.status !== 'Active';
    options.push({
      wardId: matched.wardId,
      wardNo: matched.wardNo,
      wardName: matched.wardName,
      label: inactive
        ? `${formatWardLabel(matched.wardNo, matched.wardName)} (inactive)`
        : formatWardLabel(matched.wardNo, matched.wardName),
      status: matched.status,
      isInactive: inactive,
    });
  }
  return options;
}

