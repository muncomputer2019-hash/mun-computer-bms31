import { useEffect, useState } from 'react';
import { BRAND } from '../assets/brand';
import { sanitizePaymentQrImageUrl } from '../../shared/paymentQr';
import {
  CompanyProfileSettings,
  MasterSettingsOverview,
  PaymentQrSettings,
  PrintSettingsConfig,
} from '../modules/types';
import { securityRequest } from './securityApi';
import { subscribeMasterSettingsFromFirestore } from './erpFirestore';
import { hasVerifiedFirebaseUser } from './firebase';
import { getActiveCloudUserContext, resolveFirestoreListenerScope } from './firestoreAccess';
import { hasActiveApiSession } from './realtimeApiSync';

export const DEFAULT_COMPANY_PROFILE: CompanyProfileSettings = {
  companyName: BRAND.name,
  addressLine: 'Village Mamudpur (Chowmatha More)',
  postOffice: 'Juginda',
  policeStation: 'Domkal',
  district: 'Murshidabad',
  stateName: 'West Bengal',
  countryName: 'India',
  pinCode: '742406',
  mobile: '+91 8101352105',
  whatsapp: '+91 8101352105',
  email: 'MUNCOMPUTER2019@GMAIL.COM',
  website: '',
  gstNumber: '',
  panNumber: '',
  upiId: BRAND.defaultUpiId,
  bankDetails: '',
  logoUrl: BRAND.logoPath,
  signatureUrl: '',
  stampUrl: '',
  updatedAt: '',
};

export const DEFAULT_PRINT_SETTINGS: PrintSettingsConfig = {
  paperSize: 'A4',
  printMode: 'Print Preview then Print',
  includeLogo: true,
  includeCompanyStamp: true,
  includeDigitalSignature: true,
  defaultCopies: 1,
};

export const DEFAULT_PAYMENT_QR_SETTINGS: PaymentQrSettings = {
  cashEnabled: true,
  upiEnabled: true,
  otherEnabled: true,
  qrType: 'Dynamic QR',
  qrOnReceipt: true,
  qrOnInvoice: true,
  qrOnAcknowledgement: true,
  manualVerificationRequired: true,
  upiId: BRAND.defaultUpiId,
  payeeName: BRAND.defaultPayeeName,
  staticQrPreviewUrl: BRAND.staticQrPath,
  qrAmountSource: 'BALANCE_DUE',
  hideQrWhenZeroDue: false,
  dynamicQrProviderConfigured: false,
};

interface CachedBrandingState {
  companyProfile: CompanyProfileSettings;
  printSettings: PrintSettingsConfig;
  paymentQrSettings: PaymentQrSettings;
  maxDiscountPercent: number;
}

function normalizeCompanyProfile(raw?: Partial<CompanyProfileSettings> | null): CompanyProfileSettings {
  const merged = { ...DEFAULT_COMPANY_PROFILE, ...(raw || {}) };
  const logoTrimmed = String(merged.logoUrl || '').trim();
  if (!logoTrimmed || logoTrimmed === BRAND.legacyLogoPath) {
    merged.logoUrl = BRAND.logoPath;
  }
  if (!String(merged.upiId || '').trim()) {
    merged.upiId = BRAND.defaultUpiId;
  }
  return merged;
}

function normalizePaymentQrSettings(raw?: Partial<PaymentQrSettings> | null): PaymentQrSettings {
  const merged = { ...DEFAULT_PAYMENT_QR_SETTINGS, ...(raw || {}) };
  const rawUpi = String(raw?.upiId ?? '').trim();
  const rawStatic = sanitizePaymentQrImageUrl(raw?.staticQrPreviewUrl);
  const wasUnconfigured = !rawUpi && !rawStatic;
  if (wasUnconfigured) {
    merged.upiId = BRAND.defaultUpiId;
    merged.staticQrPreviewUrl = BRAND.staticQrPath;
    if (!raw?.payeeName || raw.payeeName === BRAND.name) {
      merged.payeeName = BRAND.defaultPayeeName;
    }
    if (raw?.qrOnAcknowledgement === undefined || raw?.qrOnAcknowledgement === false) {
      merged.qrOnAcknowledgement = true;
    }
    if (!raw?.qrType || raw.qrType === 'Static QR') {
      merged.qrType = 'Dynamic QR';
    }
  } else {
    if (!String(merged.upiId || '').trim()) {
      merged.upiId = BRAND.defaultUpiId;
    }
    merged.staticQrPreviewUrl = rawStatic || BRAND.staticQrPath;
    if (!String(merged.payeeName || '').trim()) {
      merged.payeeName = BRAND.defaultPayeeName;
    }
  }
  return merged;
}

function defaultBrandingState(): CachedBrandingState {
  return {
    companyProfile: DEFAULT_COMPANY_PROFILE,
    printSettings: DEFAULT_PRINT_SETTINGS,
    paymentQrSettings: DEFAULT_PAYMENT_QR_SETTINGS,
    maxDiscountPercent: 100,
  };
}

let memoryCache: CachedBrandingState = defaultBrandingState();

function writeCachedBranding(next: Partial<CachedBrandingState>): CachedBrandingState {
  const merged: CachedBrandingState = {
    companyProfile: next.companyProfile
      ? normalizeCompanyProfile({ ...memoryCache.companyProfile, ...next.companyProfile })
      : memoryCache.companyProfile,
    printSettings: next.printSettings
      ? { ...memoryCache.printSettings, ...next.printSettings }
      : memoryCache.printSettings,
    paymentQrSettings: next.paymentQrSettings
      ? normalizePaymentQrSettings({ ...memoryCache.paymentQrSettings, ...next.paymentQrSettings })
      : memoryCache.paymentQrSettings,
    maxDiscountPercent:
      typeof next.maxDiscountPercent === 'number' && Number.isFinite(next.maxDiscountPercent)
        ? Math.max(0, Math.min(100, next.maxDiscountPercent))
        : memoryCache.maxDiscountPercent,
  };
  memoryCache = merged;
  return merged;
}

export function broadcastCompanyBrandingUpdated(next: {
  companyProfile?: Partial<CompanyProfileSettings>;
  printSettings?: Partial<PrintSettingsConfig>;
  paymentQrSettings?: Partial<PaymentQrSettings>;
  maxDiscountPercent?: number;
}) {
  const merged = writeCachedBranding({
    companyProfile: next.companyProfile
      ? { ...memoryCache.companyProfile, ...next.companyProfile }
      : undefined,
    printSettings: next.printSettings
      ? { ...memoryCache.printSettings, ...next.printSettings }
      : undefined,
    paymentQrSettings: next.paymentQrSettings
      ? { ...memoryCache.paymentQrSettings, ...next.paymentQrSettings }
      : undefined,
    maxDiscountPercent: next.maxDiscountPercent,
  });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('mun:company-branding-updated', { detail: merged }));
  }
}

export function formatCompanyAddressLine(company: CompanyProfileSettings): string {
  return [
    company.addressLine,
    company.postOffice ? `P.O. ${company.postOffice}` : '',
    company.policeStation ? `P.S. ${company.policeStation}` : '',
    company.district,
    company.stateName,
    company.countryName,
    company.pinCode ? `PIN ${company.pinCode}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

export function useCompanyBranding(
  overrideCompany?: CompanyProfileSettings | null,
  overridePrintSettings?: PrintSettingsConfig | null
): CachedBrandingState {
  const [state, setState] = useState<CachedBrandingState>(() => memoryCache);

  useEffect(() => {
    let active = true;

    const handleEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<CachedBrandingState>).detail;
      if (active && detail) {
        setState(detail);
      }
    };
    window.addEventListener('mun:company-branding-updated', handleEvent);

    const cloudCtx = getActiveCloudUserContext();
    const canReadSettings = resolveFirestoreListenerScope('settings_master', cloudCtx).allowed;

    if (canReadSettings) {
      securityRequest<MasterSettingsOverview>('/api/master-settings/overview')
        .then((res) => {
          if (!active || !res?.data) return;
          const next = writeCachedBranding({
            companyProfile: res.data.companyProfile,
            printSettings: res.data.printSettings,
            paymentQrSettings: res.data.paymentQrSettings,
            maxDiscountPercent: res.data.globalConfig?.maxDiscountPercent,
          });
          setState(next);
        })
        .catch((err) => {
          console.warn(
            '[companyBranding] Master settings overview fetch warning:',
            err instanceof Error ? err.message : String(err)
          );
        });
    }

    let unsub = () => {};
    if ((hasVerifiedFirebaseUser() || hasActiveApiSession()) && canReadSettings) {
      unsub = subscribeMasterSettingsFromFirestore(
        (overview) => {
          if (!active || !overview) return;
          if (
            overview.companyProfile ||
            overview.printSettings ||
            overview.paymentQrSettings ||
            overview.globalConfig
          ) {
            const next = writeCachedBranding({
              companyProfile: overview.companyProfile,
              printSettings: overview.printSettings,
              paymentQrSettings: overview.paymentQrSettings,
              maxDiscountPercent: overview.globalConfig?.maxDiscountPercent,
            });
            setState(next);
          }
        },
        undefined,
        cloudCtx
      );
    }

    return () => {
      active = false;
      window.removeEventListener('mun:company-branding-updated', handleEvent);
      unsub();
    };
  }, []);

  return {
    companyProfile: overrideCompany
      ? { ...state.companyProfile, ...overrideCompany }
      : state.companyProfile,
    printSettings: overridePrintSettings
      ? { ...state.printSettings, ...overridePrintSettings }
      : state.printSettings,
    paymentQrSettings: state.paymentQrSettings,
    maxDiscountPercent: state.maxDiscountPercent,
  };
}
