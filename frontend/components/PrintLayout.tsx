import React, { useEffect, useState } from 'react';
import { BRAND } from '../assets/brand';
import { CompanyProfileSettings, PrintSettingsConfig } from '../modules/types';
import { formatCompanyAddressLine } from '../services/companyBranding';
import { formatDateIST, formatDateTimeIST, getCurrentFyLabelIST } from '../services/formatters';

interface ShopLogoContainerProps {
  logoUrl?: string | null;
  alt?: string;
  sizeClass?: string;
  className?: string;
}

export const ShopLogoContainer: React.FC<ShopLogoContainerProps> = ({
  logoUrl,
  alt = 'MUN COMPUTER Logo',
  sizeClass = 'h-14 w-20 sm:h-16 sm:w-24',
  className = '',
}) => {
  const effectiveUrl = (logoUrl || '').trim() || BRAND.logoPath;
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [effectiveUrl]);

  return (
    <div
      className={`${sizeClass} rounded-md border border-neutral-300 bg-white overflow-hidden flex items-center justify-center shrink-0 p-1 ${className}`}
    >
      {!imgError && effectiveUrl ? (
        <img
          src={effectiveUrl}
          alt={alt}
          referrerPolicy="no-referrer"
          onError={() => setImgError(true)}
          className="h-full w-full object-contain"
        />
      ) : (
        <svg viewBox="0 0 36 36" className="h-full w-full" aria-label={alt}>
          <rect x="2" y="2" width="32" height="32" rx="4" fill="#0A2E8A" />
          <path
            d="M8 25V11h4.2l5.8 8.2L23.8 11H28v14h-4v-7.5L18 25l-6-7.5V25H8z"
            fill="#FFFFFF"
          />
          <circle cx="29" cy="7" r="3" fill="#DC2626" />
        </svg>
      )}
    </div>
  );
};

interface PrintDocumentHeaderProps {
  company: CompanyProfileSettings;
  documentTitle: string;
  documentSubtitle?: string;
  referenceNo?: string;
  secondaryRefLabel?: string;
  dateValue?: string | Date | null;
  financialYear?: string;
  includeLogo?: boolean;
  rightBadgeText?: string;
}

export const PrintDocumentHeader: React.FC<PrintDocumentHeaderProps> = ({
  company,
  documentTitle,
  documentSubtitle,
  referenceNo,
  secondaryRefLabel,
  dateValue,
  financialYear,
  includeLogo = true,
  rightBadgeText,
}) => {
  const companyName = company.companyName || BRAND.name;
  const fullAddress = formatCompanyAddressLine(company);

  return (
    <header className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b-2 border-neutral-950 pb-4">
      <div className="flex items-start gap-3.5">
        {includeLogo && (
          <ShopLogoContainer logoUrl={company.logoUrl} alt={`${companyName} Logo`} />
        )}
        <div className="min-w-0">
          <h1 className="text-base sm:text-lg font-bold tracking-tight text-neutral-950 uppercase">
            {companyName}
          </h1>
          {fullAddress && (
            <p className="text-[11px] leading-snug text-neutral-700 mt-0.5">{fullAddress}</p>
          )}
          <p className="text-[11px] font-mono text-neutral-700 mt-0.5">
            {company.mobile ? `Mob: ${company.mobile}` : ''}
            {company.whatsapp && company.whatsapp !== company.mobile
              ? ` · WA: ${company.whatsapp}`
              : ''}
            {company.email ? ` · Email: ${company.email}` : ''}
            {company.website ? ` · ${company.website}` : ''}
          </p>
          {(company.gstNumber || company.panNumber) && (
            <p className="text-[10px] font-mono text-neutral-600 mt-0.5">
              {company.gstNumber ? `GSTIN: ${company.gstNumber}  ` : ''}
              {company.panNumber ? `PAN: ${company.panNumber}` : ''}
            </p>
          )}
        </div>
      </div>

      <div className="text-left sm:text-right shrink-0">
        <div className="text-xs font-bold uppercase tracking-wider text-neutral-950">
          {documentTitle}
        </div>
        {documentSubtitle && (
          <div className="text-[11px] text-neutral-600 mt-0.5">{documentSubtitle}</div>
        )}
        {referenceNo && (
          <div className="text-sm font-bold font-mono text-neutral-950 mt-1">{referenceNo}</div>
        )}
        {secondaryRefLabel && (
          <div className="text-[11px] font-mono text-neutral-700">{secondaryRefLabel}</div>
        )}
        <div className="text-[11px] font-mono text-neutral-600 mt-0.5 tabular-nums">
          Date: {formatDateIST(dateValue || new Date())} ·{' '}
          {financialYear ? `FY ${financialYear}` : getCurrentFyLabelIST()}
        </div>
        {rightBadgeText && (
          <div className="mt-1 inline-block px-2 py-0.5 border border-neutral-800 text-[10px] font-mono font-semibold text-neutral-900 rounded">
            {rightBadgeText}
          </div>
        )}
      </div>
    </header>
  );
};

interface PrintDocumentFooterProps {
  company: CompanyProfileSettings;
  printSettings?: PrintSettingsConfig;
  disclaimer?: string;
  includeSignatureBlock?: boolean;
  pageLabel?: string;
  generatedBy?: string;
}

export const PrintDocumentFooter: React.FC<PrintDocumentFooterProps> = ({
  company,
  printSettings,
  disclaimer,
  includeSignatureBlock = true,
  pageLabel = 'Page 1 of 1',
  generatedBy,
}) => {
  const showStamp =
    includeSignatureBlock &&
    (printSettings?.includeCompanyStamp ?? true) &&
    Boolean(company.stampUrl);
  const showSig =
    includeSignatureBlock &&
    (printSettings?.includeDigitalSignature ?? true) &&
    Boolean(company.signatureUrl);

  return (
    <footer className="mt-5 pt-3 border-t border-neutral-300 space-y-2.5 print-avoid-break">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="text-[10px] leading-relaxed text-neutral-600 max-w-xl">
          {disclaimer ||
            'Disclaimer: MUN COMPUTER acts strictly as an authorized private digital & filing assistance service centre. Statutory outcomes and department processing times depend solely on the concerned Government/External Authority.'}
        </div>
        {includeSignatureBlock && (
          <div className="flex items-end gap-3 shrink-0 self-end">
            {showStamp && company.stampUrl && (
              <img
                src={company.stampUrl}
                alt="Company Stamp"
                className="h-11 w-14 object-contain opacity-90"
              />
            )}
            <div className="text-center min-w-[130px]">
              {showSig && company.signatureUrl && (
                <img
                  src={company.signatureUrl}
                  alt="Authorised Signature"
                  className="h-9 w-28 mx-auto object-contain mb-0.5"
                />
              )}
              <div className="border-t border-neutral-500 pt-1 text-[10px] font-semibold text-neutral-900">
                Authorised Signatory
              </div>
              <div className="text-[9px] text-neutral-500">{company.companyName || BRAND.name}</div>
            </div>
          </div>
        )}
      </div>

      <div className="pt-2 border-t border-neutral-200 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-neutral-500 tabular-nums">
        <span>
          {company.companyName || BRAND.name} · Generated {formatDateTimeIST(new Date())}
          {generatedBy ? ` · By ${generatedBy}` : ''}
        </span>
        <span className="font-semibold text-neutral-700 mun-preview-page-number">
          {pageLabel}
        </span>
      </div>
    </footer>
  );
};
