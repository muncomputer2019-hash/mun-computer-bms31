export interface FormFieldLayoutLike {
  fieldKey: string;
  label: string;
  fieldType?: string;
  displayOrder?: number;
  enabled?: boolean;
  colSpan?: 1 | 2;
}

export interface DisplayableFormEntry {
  fieldKey: string;
  label: string;
  valueText: string;
  isHistoricalExtra: boolean;
  colSpan: 1 | 2;
}

export const FARMER_LAND_FIELD_KEYS = ['mouza', 'jlNo', 'khatian', 'dagDetails'] as const;

export const HISTORICAL_REMOVED_FARMER_FIELD_KEYS = [
  'land_khatian_dag',
  'bank_account_ifsc',
] as const;

export const HISTORICAL_AND_FARMER_FIELD_LABELS: Record<string, string> = {
  applicant_name: 'Farmer Name',
  father_or_husband_name: 'Father / Husband Name',
  applicant_mobile: 'Mobile Number',
  aadhaar_number: 'Aadhaar Number (Masked)',
  village_mouza_block: 'Village / Block',
  mouza: 'Mouza',
  jlNo: 'J.L. No',
  khatian: 'Khatian',
  dagDetails: 'Dag Details',
  land_khatian_dag: 'Land Record / Khatian / Dag Details (Historical)',
  bank_account_ifsc: 'Bank Account & IFSC Details (Historical)',
  service_notes: 'Service Request Notes / Details',
};

export function humanizeFieldKey(key: string): string {
  if (HISTORICAL_AND_FARMER_FIELD_LABELS[key]) {
    return HISTORICAL_AND_FARMER_FIELD_LABELS[key];
  }
  return String(key || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function resolveFieldColSpan(field: Pick<FormFieldLayoutLike, 'fieldKey' | 'colSpan'>): 1 | 2 {
  if (field.colSpan === 1 || field.colSpan === 2) {
    return field.colSpan;
  }
  if (field.fieldKey === 'jlNo' || field.fieldKey === 'khatian') {
    return 1;
  }
  return 2;
}

export function formatFormValueDisplay(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (Array.isArray(val)) {
    return val
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .join(', ');
  }
  if (typeof val === 'boolean') {
    return val ? 'Yes' : 'No';
  }
  return String(val).trim();
}

export function collectDisplayableFormEntries(
  formFieldsSnapshot: FormFieldLayoutLike[] | undefined,
  formData: Record<string, unknown> | undefined
): DisplayableFormEntry[] {
  const safeData = formData && typeof formData === 'object' ? formData : {};
  const snapshot = Array.isArray(formFieldsSnapshot) ? [...formFieldsSnapshot] : [];
  snapshot.sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));

  const seenKeys = new Set<string>();
  const entries: DisplayableFormEntry[] = [];

  for (const field of snapshot) {
    const valueText = formatFormValueDisplay(safeData[field.fieldKey]);
    if (field.enabled === false && !valueText) {
      continue;
    }
    seenKeys.add(field.fieldKey);
    entries.push({
      fieldKey: field.fieldKey,
      label: field.label || humanizeFieldKey(field.fieldKey),
      valueText: valueText || '-',
      isHistoricalExtra: false,
      colSpan: resolveFieldColSpan(field),
    });
  }

  for (const key of Object.keys(safeData)) {
    if (seenKeys.has(key)) continue;
    const valueText = formatFormValueDisplay(safeData[key]);
    if (!valueText) continue;
    entries.push({
      fieldKey: key,
      label: humanizeFieldKey(key),
      valueText,
      isHistoricalExtra: true,
      colSpan: resolveFieldColSpan({ fieldKey: key }),
    });
  }

  return entries;
}

export function buildFormDataSummaryText(
  formData: Record<string, unknown> | undefined,
  formFieldsSnapshot?: FormFieldLayoutLike[]
): string {
  const entries = collectDisplayableFormEntries(formFieldsSnapshot, formData).filter(
    (entry) => entry.valueText && entry.valueText !== '-'
  );
  if (entries.length === 0) return '-';
  return entries.map((entry) => `${entry.label}: ${entry.valueText}`).join(' | ');
}

export const FARMER_ID_SERVICE_ID = 'MCS-2026-27-000641';

export const FARMER_ID_AUTO_FILL_KEYS = new Set<string>([
  'applicant_name',
  'father_or_husband_name',
  'applicant_mobile',
  'aadhaar_number',
  'village_mouza_block',
]);

export interface CustomerAutoFillProfileLike {
  fullName?: string;
  name?: string;
  fatherOrHusbandName?: string;
  mobile?: string;
  phone?: string;
  whatsapp?: string;
  aadhaarMasked?: string;
  aadhaar?: string;
  village?: string;
  blockMunicipality?: string;
  presentAddress?: string;
}

const UNAVAILABLE_SENTINELS = new Set([
  'not provided',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  '-',
  '--',
]);

export function isFarmerIdService(serviceId?: string | null): boolean {
  return String(serviceId || '').trim() === FARMER_ID_SERVICE_ID;
}

export function cleanAvailableCustomerText(value: unknown): string {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  if (UNAVAILABLE_SENTINELS.has(trimmed.toLowerCase())) return '';
  return trimmed;
}

export function normalizeCustomerMaskedAadhaar(
  aadhaarMasked?: unknown,
  aadhaarFallback?: unknown
): string {
  const candidates = [
    cleanAvailableCustomerText(aadhaarMasked),
    cleanAvailableCustomerText(aadhaarFallback),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const maskedMatch = /^X{4}[-\s]?X{4}[-\s]?(\d{4})$/i.exec(raw);
    if (maskedMatch) {
      return `XXXX-XXXX-${maskedMatch[1]}`;
    }
    const digits = raw.replace(/[\s-]/g, '');
    if (/^\d{12}$/.test(digits)) {
      return `XXXX-XXXX-${digits.slice(-4)}`;
    }
  }
  return '';
}

export function resolveFarmerIdCustomerAutoFillValue(
  fieldKey: string,
  customer: CustomerAutoFillProfileLike | null | undefined
): string | undefined {
  if (!customer) return undefined;
  switch (fieldKey) {
    case 'applicant_name':
      return cleanAvailableCustomerText(customer.fullName || customer.name);
    case 'father_or_husband_name':
      return cleanAvailableCustomerText(customer.fatherOrHusbandName);
    case 'applicant_mobile':
      return (
        cleanAvailableCustomerText(customer.mobile) ||
        cleanAvailableCustomerText(customer.phone) ||
        cleanAvailableCustomerText(customer.whatsapp)
      );
    case 'aadhaar_number':
      return normalizeCustomerMaskedAadhaar(customer.aadhaarMasked, customer.aadhaar);
    case 'village_mouza_block': {
      const combined = [
        cleanAvailableCustomerText(customer.village),
        cleanAvailableCustomerText(customer.blockMunicipality),
      ]
        .filter(Boolean)
        .join(', ');
      return combined || cleanAvailableCustomerText(customer.presentAddress);
    }
    case 'service_notes':
      return '';
    default:
      return undefined;
  }
}

export function isFarmerIdFieldReadOnly(params: {
  serviceId?: string | null;
  fieldKey: string;
  customer: CustomerAutoFillProfileLike | null | undefined;
}): boolean {
  if (!isFarmerIdService(params.serviceId) || !params.customer) return false;
  if (!FARMER_ID_AUTO_FILL_KEYS.has(params.fieldKey)) return false;
  const populated = resolveFarmerIdCustomerAutoFillValue(params.fieldKey, params.customer);
  return Boolean(populated && populated.trim().length > 0);
}
