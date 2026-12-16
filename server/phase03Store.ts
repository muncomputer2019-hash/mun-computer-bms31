import crypto from 'node:crypto';
import {
  ApiIntegrationItem,
  BackupRecord,
  BranchItem,
  CashDenominationBreakdown,
  CompanyProfileSettings,
  CounterItem,
  CustomerPrivacyConfig,
  DailyCashClosingRecord,
  DashboardPreferenceConfig,
  DocumentTemplateItem,
  DocumentType,
  GlobalConfiguration,
  HistoricalTransactionSnapshot,
  LanguageCode,
  MaintenanceSettingsConfig,
  NotificationTemplateItem,
  PaymentQrSettings,
  PrintSettingsConfig,
  ReportSettingsConfig,
  SecurityPolicyConfig,
  ServiceRateItem,
  SettingsHistoryEntry,
  SettingsProposalItem,
  ThemeMode,
  UploadedDocumentItem,
} from './phase03Types.js';
import {
  BlockMunicipalityAuditEntry,
  BlockMunicipalityRecord,
  BLOCK_MUNICIPALITY_INITIAL_NEXT_SEQ,
  cloneDefaultBlockMunicipalitySeed,
  formatBlockIstTimestamp,
  formatBlockMunicipalityId,
  parseBlockMunicipalitySeq,
  resolveBlockMunicipalityDisplay,
} from '../shared/blockMunicipalityMaster.js';
import { decryptSensitiveField, encryptSensitiveField, sanitizeText, sha256 } from './crypto.js';
import { normalizeCounterCode } from './finance/counterMigration.js';
import { cleanFast2SmsApiKey } from './fast2smsService.js';
import {
  cleanFast2SmsTemplateId,
  FAST2SMS_TEMPLATE_PURPOSES,
  Fast2SmsTemplatePurpose,
  getDefaultFast2SmsGatewayConfig,
  resolveFast2SmsEnvDefaultTemplateId,
  resolveFast2SmsEnvTemplateId,
} from './smsDefaults.js';

export class Phase03ValidationError extends Error {
  public readonly statusCode: number;
  public readonly errors?: Record<string, string[]>;

  constructor(
    message: string,
    statusCode = 422,
    errors?: Record<string, string[]>
  ) {
    super(message);
    this.name = 'Phase03ValidationError';
    this.statusCode = statusCode;
    this.errors = errors;
  }
}

export function toCashPaise(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
}

export function fromCashPaise(paise: number): number {
  return Math.round(paise) / 100;
}

export function formatRupeesFromPaise(paise: number, signed = false): string {
  const abs = (Math.abs(Math.round(paise)) / 100).toFixed(2);
  if (!signed) return `₹${abs}`;
  return paise < 0 ? `-₹${abs}` : `+₹${abs}`;
}

function normalizeStoreDateYmd(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return s;
}

export function validateCounter2ClosingZeroVariance(params: {
  counterCode: string;
  entryType: 'OPENING' | 'CLOSING';
  expectedCash: number;
  actualCashCount: number;
}): { expectedPaise: number; actualPaise: number; diffPaise: number } {
  const counter =
    normalizeCounterCode(params.counterCode) === 'COUNTER-1' ? 'COUNTER-1' : 'COUNTER-2';
  const expectedPaise = toCashPaise(params.expectedCash);
  const actualPaise = toCashPaise(params.actualCashCount);
  if (!Number.isFinite(actualPaise) || actualPaise < 0) {
    throw new Phase03ValidationError(
      'Counted cash amount must be a valid non-negative number.',
      422
    );
  }
  if (!Number.isFinite(expectedPaise)) {
    throw new Phase03ValidationError(
      'Server expected cash could not be computed cleanly.',
      422
    );
  }
  const diffPaise = actualPaise - expectedPaise;
  if (counter === 'COUNTER-2' && params.entryType === 'CLOSING' && diffPaise !== 0) {
    const signedDiff = formatRupeesFromPaise(diffPaise, true);
    const expectedStr = formatRupeesFromPaise(expectedPaise);
    const actualStr = formatRupeesFromPaise(actualPaise);
    throw new Phase03ValidationError(
      `Counter-2 Closing rejected: Cash difference of ${signedDiff} detected (Expected ${expectedStr}, Counted ${actualStr}). Counter-2 Closing requires exact balance (₹0.00 difference); difference override is disabled for all roles.`,
      422,
      {
        actualCashCount: [
          `Cash difference ${signedDiff} must be ₹0.00 for Counter-2 Closing.`,
        ],
      }
    );
  }
  return { expectedPaise, actualPaise, diffPaise };
}

export class DocumentSequenceGenerator {
  private counters = new Map<string, number>();
  private issued = new Set<string>();
  private lock: Promise<void> = Promise.resolve();

  public getCurrentFinancialYear(date = new Date()): string {
    // Convert to Asia/Kolkata (UTC+5:30)
    const istOffsetMs = 330 * 60_000;
    const ist = new Date(date.getTime() + istOffsetMs);
    const year = ist.getUTCFullYear();
    const month = ist.getUTCMonth() + 1;
    const startYear = month >= 4 ? year : year - 1;
    const endShort = String(startYear + 1).slice(-2);
    return `${startYear}-${endShort}`;
  }

  public seed(docType: DocumentType, prefix: string, fy: string, serial: number): void {
    const key = `${docType}:${fy}`;
    const prev = this.counters.get(key) ?? 0;
    if (serial > prev) this.counters.set(key, serial);
    if (serial > 0) {
      this.issued.add(`${prefix}-${fy}-${String(serial).padStart(6, '0')}`);
    }
  }

  public allocateNextSync(
    docType: DocumentType,
    prefix: string,
    date = new Date()
  ): string {
    const fy = this.getCurrentFinancialYear(date);
    const key = `${docType}:${fy}`;
    let next = (this.counters.get(key) ?? 0) + 1;
    let code = `${prefix}-${fy}-${String(next).padStart(6, '0')}`;
    while (this.issued.has(code)) {
      next += 1;
      code = `${prefix}-${fy}-${String(next).padStart(6, '0')}`;
    }
    this.counters.set(key, next);
    this.issued.add(code);
    return code;
  }

  public async allocateNext(
    docType: DocumentType,
    prefix: string,
    date = new Date()
  ): Promise<string> {
    let release!: () => void;
    const wait = this.lock;
    this.lock = new Promise((r) => {
      release = r;
    });
    await wait;

    try {
      return this.allocateNextSync(docType, prefix, date);
    } finally {
      release();
    }
  }

  public getCountersSnapshot(prefixes: GlobalConfiguration['prefixes']) {
    const fy = this.getCurrentFinancialYear();
    return (['RECEIPT', 'INVOICE', 'APPLICATION', 'APPOINTMENT'] as const).map((docType) => {
      const serial = this.counters.get(`${docType}:${fy}`) ?? 0;
      const prefix = prefixes[docType] || (docType === 'APPOINTMENT' ? 'MAP' : docType.slice(0, 3));
      return {
        docType,
        prefix,
        financialYear: fy,
        lastSerial: serial,
        nextPreview: `${prefix}-${fy}-${String(serial + 1).padStart(6, '0')}`,
      };
    });
  }

  public exportState(): { counters: Record<string, number>; issued: string[] } {
    return {
      counters: Object.fromEntries(this.counters.entries()),
      issued: Array.from(this.issued.values()),
    };
  }

  public hydrateState(state?: { counters?: Record<string, number>; issued?: string[] }): void {
    if (!state) return;
    if (state.counters && typeof state.counters === 'object') {
      for (const [k, v] of Object.entries(state.counters)) {
        const prev = this.counters.get(k) ?? 0;
        if (typeof v === 'number' && v > prev) {
          this.counters.set(k, v);
        }
      }
    }
    if (Array.isArray(state.issued)) {
      for (const code of state.issued) {
        if (typeof code === 'string' && code) this.issued.add(code);
      }
    }
  }

  public restoreState(state?: { counters?: Record<string, number>; issued?: string[] }): void {
    if (!state) return;
    this.counters.clear();
    if (state.counters && typeof state.counters === 'object') {
      for (const [k, v] of Object.entries(state.counters)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.counters.set(k, v);
        }
      }
    }
    this.issued.clear();
    if (Array.isArray(state.issued)) {
      for (const code of state.issued) {
        if (typeof code === 'string' && code) this.issued.add(code);
      }
    }
  }
}

export class Phase03Store {
  public readonly docSequence = new DocumentSequenceGenerator();

  public companyProfile: CompanyProfileSettings = {
    companyName: 'MUN COMPUTER',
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
    upiId: '8101352105-10@ybl',
    bankDetails: '',
    logoUrl: '/assets/aistudio/MUN_COMPUTER_Gmail_Profile_1024_32358fab.png',
    signatureUrl: '',
    stampUrl: '',
    updatedAt: '2026-11-16T10:00:00.000Z',
  };

  public serviceRates: ServiceRateItem[] = [
    {
      id: 1,
      serviceCode: 'MC2627SRV-001',
      serviceName: 'Lakshmir Bhandar Application',
      category: 'Government Scheme Services',
      customerCharge: 500,
      serviceCost: 150,
      profitAmount: 350,
      currentVersion: 1,
      effectiveDate: '2026-04-01',
      status: 'active',
      versions: [
        {
          versionNo: 1,
          customerCharge: 500,
          serviceCost: 150,
          profitAmount: 350,
          effectiveDate: '2026-04-01',
          changeReason: 'FY 2026-27 Base Schedule',
          approvalStatus: 'Approved',
          proposedBy: 'MC2627110001',
          approvedBy: 'MC2627110001',
          createdAt: '2026-04-01T09:00:00.000Z',
        },
      ],
    },
    {
      id: 2,
      serviceCode: 'MC2627SRV-002',
      serviceName: 'Swasthya Sathi Card Application',
      category: 'Government Scheme Services',
      customerCharge: 1200,
      serviceCost: 400,
      profitAmount: 800,
      currentVersion: 1,
      effectiveDate: '2026-04-01',
      status: 'active',
      versions: [
        {
          versionNo: 1,
          customerCharge: 1200,
          serviceCost: 400,
          profitAmount: 800,
          effectiveDate: '2026-04-01',
          changeReason: 'FY 2026-27 Base Schedule',
          approvalStatus: 'Approved',
          proposedBy: 'MC2627110001',
          approvedBy: 'MC2627110001',
          createdAt: '2026-04-01T09:00:00.000Z',
        },
      ],
    },
    {
      id: 3,
      serviceCode: 'MC2627SRV-003',
      serviceName: 'Krishak Bandhu Registration',
      category: 'Government Scheme Services',
      customerCharge: 3200,
      serviceCost: 2400,
      profitAmount: 800,
      currentVersion: 1,
      effectiveDate: '2026-04-01',
      status: 'active',
      versions: [
        {
          versionNo: 1,
          customerCharge: 3200,
          serviceCost: 2400,
          profitAmount: 800,
          effectiveDate: '2026-04-01',
          changeReason: 'FY 2026-27 Base Schedule',
          approvalStatus: 'Approved',
          proposedBy: 'MC2627110001',
          approvedBy: 'MC2627110001',
          createdAt: '2026-04-01T09:00:00.000Z',
        },
      ],
    },
  ];

  // Completed transaction snapshots remain IMMUTABLE even when service rates change
  public completedRateSnapshots: HistoricalTransactionSnapshot[] = [];

  public globalConfig: GlobalConfiguration = {
    financialYearLabel: 'April to March',
    financialYearStartMonth: 4,
    financialYearEndMonth: 3,
    timezone: 'Asia/Kolkata',
    defaultLanguage: 'en',
    dateFormat: 'DD/MM/YYYY',
    currencyCode: 'INR',
    currencySymbol: '₹',
    maxDiscountPercent: 100,
    prefixes: {
      RECEIPT: 'MCR',
      INVOICE: 'MCI',
      APPLICATION: 'MCA',
      APPOINTMENT: 'MAP',
    },
  };

  public notificationTemplates: NotificationTemplateItem[] = [
    {
      eventKey: 'PAYMENT_RECEIVED',
      eventLabel: 'Payment Received',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'MUN COMPUTER — Payment Receipt {{receipt_no}}',
      body: 'Dear {{customer_name}}, we received ₹{{amount}} for {{service_name}} ({{receipt_no}}). Thank you — MUN COMPUTER.',
    },
    {
      eventKey: 'PAYMENT_PENDING',
      eventLabel: 'Payment Pending',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'MUN COMPUTER — Payment Reminder {{application_no}}',
      body: 'Dear {{customer_name}}, balance ₹{{balance_due}} is pending for {{application_no}}.',
    },
    {
      eventKey: 'APPLICATION_STATUS_UPDATE',
      eventLabel: 'Application Status Update',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'Application {{application_no}} Status: {{status}}',
      body: 'Hello {{customer_name}}, your application {{application_no}} status is now {{status}}.',
    },
    {
      eventKey: 'SERVICE_COMPLETED',
      eventLabel: 'Service Completed',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'Service Completed — {{application_no}}',
      body: 'Dear {{customer_name}}, your service {{service_name}} is completed and ready for delivery at MUN COMPUTER.',
    },
    {
      eventKey: 'SECURE_LOGIN_OTP',
      eventLabel: 'Secure Login OTP',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'MUN COMPUTER Login Verification OTP',
      body: 'Your one-time verification code is {{otp}}. Valid for 5 minutes. Never share this code.',
    },
    {
      eventKey: 'PASSWORD_RESET_OTP',
      eventLabel: 'Password Reset OTP',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'MUN COMPUTER Password Reset OTP',
      body: 'Use code {{otp}} to reset your MUN COMPUTER password. Valid for 5 minutes.',
    },
    {
      eventKey: 'SERVICE_THANK_YOU',
      eventLabel: 'Service Thank You',
      smsEnabled: false,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'Thank You for Visiting MUN COMPUTER',
      body: 'Thank you {{customer_name}} for choosing MUN COMPUTER, Mamudpur, Domkal. Call +91 8101352105 for assistance.',
    },
    {
      eventKey: 'APPOINTMENT_CONFIRMED',
      eventLabel: 'Appointment Confirmed',
      smsEnabled: true,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'Appointment Confirmed — {{appointment_id}} (Token {{token_number}})',
      body: 'Dear {{customer_name}}, your appointment {{appointment_id}} (Token {{token_number}}) for {{service_name}} is confirmed on {{appointment_date}} at {{slot_time}} IST — MUN COMPUTER.',
    },
    {
      eventKey: 'APPOINTMENT_RESCHEDULED',
      eventLabel: 'Appointment Rescheduled',
      smsEnabled: true,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'Appointment Rescheduled — {{appointment_id}}',
      body: 'Dear {{customer_name}}, your appointment {{appointment_id}} (Token {{token_number}}) has been rescheduled to {{appointment_date}} at {{slot_time}} IST — MUN COMPUTER.',
    },
    {
      eventKey: 'APPOINTMENT_CANCELLED',
      eventLabel: 'Appointment Cancelled',
      smsEnabled: true,
      emailEnabled: false,
      whatsappEnabled: false,
      dashboardEnabled: true,
      subject: 'Appointment Cancelled — {{appointment_id}}',
      body: 'Dear {{customer_name}}, your appointment {{appointment_id}} scheduled for {{appointment_date}} at {{slot_time}} has been cancelled. Reason: {{reason}} — MUN COMPUTER.',
    },
  ];

  public printSettings: PrintSettingsConfig = {
    paperSize: 'A4',
    printMode: 'Print Preview then Print',
    includeLogo: true,
    includeDigitalSignature: true,
    includeCompanyStamp: true,
    defaultCopies: 1,
  };

  public documentTemplates: DocumentTemplateItem[] = [
    {
      id: 1,
      docType: 'RECEIPT',
      designVariant: 'Simple Professional',
      termsAndConditions:
        '1. All receipts are valid subject to realization of payment. 2. Original receipt required for hardware pickup.',
      disclaimer:
        'MUN COMPUTER is not responsible for customer-supplied external storage media beyond 30 days.',
      showQr: true,
      versionNo: 1,
      updatedAt: '2026-04-01T09:00:00.000Z',
      snapshots: [
        {
          versionNo: 1,
          designVariant: 'Simple Professional',
          termsAndConditions:
            '1. All receipts are valid subject to realization of payment. 2. Original receipt required for hardware pickup.',
          disclaimer:
            'MUN COMPUTER is not responsible for customer-supplied external storage media beyond 30 days.',
          savedAt: '2026-04-01T09:00:00.000Z',
        },
      ],
    },
    {
      id: 2,
      docType: 'INVOICE',
      designVariant: 'Detailed Professional',
      termsAndConditions:
        '1. Payment due upon delivery unless corporate credit is approved. 2. Subject to Murshidabad jurisdiction.',
      disclaimer:
        'Computer-generated invoice verified by MUN COMPUTER authorized counter.',
      showQr: true,
      versionNo: 1,
      updatedAt: '2026-04-01T09:00:00.000Z',
      snapshots: [
        {
          versionNo: 1,
          designVariant: 'Detailed Professional',
          termsAndConditions:
            '1. Payment due upon delivery unless corporate credit is approved. 2. Subject to Murshidabad jurisdiction.',
          disclaimer:
            'Computer-generated invoice verified by MUN COMPUTER authorized counter.',
          savedAt: '2026-04-01T09:00:00.000Z',
        },
      ],
    },
  ];

  public paymentQrSettings: PaymentQrSettings = {
    cashEnabled: true,
    upiEnabled: true,
    otherEnabled: true,
    qrType: 'Dynamic QR',
    qrOnReceipt: true,
    qrOnInvoice: true,
    qrOnAcknowledgement: true,
    manualVerificationRequired: true,
    upiId: '8101352105-10@ybl',
    payeeName: 'MAMUN REJA',
    staticQrPreviewUrl: '/assets/aistudio/WhatsApp_Image_2026-11-24_at_5.41.45_PM_2269e4e5.jpeg',
    qrAmountSource: 'BALANCE_DUE',
    hideQrWhenZeroDue: false,
    dynamicQrProviderConfigured: false,
  };

  public securityPolicy: SecurityPolicyConfig = {
    masterSettingsAccess: 'ADMIN_ONLY',
    userCreationAuthority: 'ADMIN_ONLY',
    approvalAuthority: 'ADMIN_ONLY',
    sessionDurationMinutes: 60,
    inactivityAutoLogoutMinutes: 60,
    passwordPolicy: 'Strong',
    failedLoginAttemptsLimit: 5,
    accountLockoutMinutes: 3,
    twoFactorRequiredRoles: ['ADMIN', 'MANAGER', 'STAFF'],
  };

  public settingsProposals: SettingsProposalItem[] = [];

  public settingsHistory: SettingsHistoryEntry[] = [
    {
      id: 1,
      settingModule: 'Global Configuration',
      settingName: 'Financial Year & Timezone',
      oldValue: 'Default',
      newValue: 'April–March · Asia/Kolkata · INR ₹',
      changeReason: 'Phase 03 Initial Regional Configuration',
      changedBy: 'MC2627110001',
      approvedBy: 'MC2627110001',
      createdAt: '2026-04-01T09:00:00.000Z',
    },
  ];

  public branches: BranchItem[] = [
    {
      id: 1,
      branchCode: 'BR-01',
      name: 'Single Branch – MUN COMPUTER',
      address:
        'Village Mamudpur (Chowmatha More), P.O. Juginda, P.S. Domkal, Murshidabad, WB - 742406',
      pinCode: '742406',
      isDefault: true,
      status: 'active',
    },
  ];

  public counters: CounterItem[] = [
    {
      id: 1,
      branchId: 1,
      counterCode: 'COUNTER-1',
      name: 'Counter 1 – Kiosk Banking / PNB CSP',
      assignedUserId: 'MC2627110001',
      status: 'active',
    },
    {
      id: 2,
      branchId: 1,
      counterCode: 'COUNTER-2',
      name: 'Counter 2 – Shop Cash Drawer',
      assignedUserId: 'MC2627110002',
      status: 'active',
    },
  ];

  public dailyCashClosings: DailyCashClosingRecord[] = [];

  public customerPrivacy: CustomerPrivacyConfig = {
    duplicateCheckMobile: true,
    duplicateCheckAadhaar: true,
    consentMandatory: true,
    maskAadhaarByDefault: true,
    dataExportAdminOnly: true,
    retentionPolicy: 'Long-term retention subject to applicable Indian law',
    declarationModes: ['Digital', 'Printed'],
    termsEditableByAdmin:
      'Customer information is collected solely for requested services at MUN COMPUTER with explicit consent.',
  };

  public uploadedDocuments: UploadedDocumentItem[] = [];

  // Secrets are stored encrypted in `integrationSecrets` and NEVER sent to the frontend!
  private integrationSecrets = new Map<string, string>();
  public apiIntegrations: ApiIntegrationItem[] = [
    {
      channel: 'SMS',
      providerName: 'Fast2SMS API Gateway',
      endpointOrHost: 'https://www.fast2sms.com/dev/bulkV2',
      senderOrFrom:
        process.env.FAST2SMS_SENDER_ID ||
        process.env.SMS_SENDER_ID ||
        'MUNCMP',
      smsRoute: (['dlt', 'dlt_manual', 'otp', 'q'].includes(
        (process.env.FAST2SMS_ROUTE || '').trim().toLowerCase()
      )
        ? (process.env.FAST2SMS_ROUTE || '').trim().toLowerCase()
        : 'dlt') as 'dlt' | 'dlt_manual' | 'otp' | 'q',
      dltTemplateId: resolveFast2SmsEnvDefaultTemplateId(),
      dltTemplates: this.buildMergedDltTemplates(),
      isConfigured: Boolean(
        cleanFast2SmsApiKey(
          process.env.FAST2SMS_API_KEY ||
            process.env.SMS_API_KEY
        )
      ),
      hasSecret: Boolean(
        cleanFast2SmsApiKey(
          process.env.FAST2SMS_API_KEY ||
            process.env.SMS_API_KEY
        )
      ),
      lastTestedAt: null,
      lastTestStatus: cleanFast2SmsApiKey(
        process.env.FAST2SMS_API_KEY ||
          process.env.SMS_API_KEY
      )
        ? 'Connected'
        : 'Not Tested',
    },
    {
      channel: 'EMAIL_SMTP',
      providerName: 'SMTP (Gmail / Custom)',
      endpointOrHost: process.env.SMTP_HOST || '',
      senderOrFrom: 'MUNCOMPUTER2019@GMAIL.COM',
      isConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER),
      hasSecret: Boolean(process.env.SMTP_PASS),
      lastTestedAt: null,
      lastTestStatus: 'Not Tested',
    },
    {
      channel: 'WHATSAPP',
      providerName: 'Official WhatsApp Business API',
      endpointOrHost: '',
      senderOrFrom: '+91 8101352105',
      isConfigured: false,
      hasSecret: false,
      lastTestedAt: null,
      lastTestStatus: 'Not Tested',
    },
  ];

  public dashboardPreferences: Record<'ADMIN' | 'MANAGER' | 'STAFF', DashboardPreferenceConfig> = {
    ADMIN: {
      role: 'ADMIN',
      defaultPeriod: 'Today',
      enabledWidgets: [
        'Total Customers',
        'Total Applications',
        'Today Collection',
        'Pending Payments',
        'Total Expenses',
        'Today Profit',
        'Recent Activities',
        'Pending Approvals',
        'Service-wise Reports',
        'Monthly Collection',
      ],
    },
    MANAGER: {
      role: 'MANAGER',
      defaultPeriod: 'Today',
      enabledWidgets: [
        'Total Customers',
        'Total Applications',
        'Today Collection',
        'Pending Payments',
        'Recent Activities',
        'Pending Approvals',
        'Service-wise Reports',
      ],
    },
    STAFF: {
      role: 'STAFF',
      defaultPeriod: 'Today',
      enabledWidgets: [
        'Total Customers',
        'Total Applications',
        'Today Collection',
        'Pending Payments',
        'Recent Activities',
      ],
    },
  };

  public reportSettings: ReportSettingsConfig = {
    defaultExportFormat: 'PDF',
    autoDailyReportEnabled: false,
    autoReportTime: '21:00',
  };

  public appearanceTheme: ThemeMode = 'light';
  public userLanguagePrefs = new Map<string, LanguageCode>();
  public userUiPrefs = new Map<string, { lang?: string; theme?: 'light' | 'dark' }>();

  public maintenanceSettings: MaintenanceSettingsConfig = {
    maintenanceMode: false,
    maintenanceMessage: 'MUN COMPUTER is undergoing scheduled maintenance.',
    debugMode: false,
    errorAlertAdmin: true,
    errorAlertManager: true,
    lastHealthCheckAt: new Date().toISOString(),
  };

  public backupLogs: BackupRecord[] = [];
  public lastSuccessfulBackupAt: string | null = null;
  public nextScheduledBackupNote =
    'Requires server Cron Job (daily at 23:30 IST) — automatic server cron is not active in preview sandbox.';

  public blockMunicipalityMaster: BlockMunicipalityRecord[] = cloneDefaultBlockMunicipalitySeed();
  public blockMunicipalityMasterSeeded = true;
  public blockMunicipalityAuditLogs: BlockMunicipalityAuditEntry[] = [];
  private blockMunicipalityNextSeq = BLOCK_MUNICIPALITY_INITIAL_NEXT_SEQ;

  private nextHistoryId = 2;
  private nextProposalNum = 1;
  private nextRateId = 4;
  private nextBackupId = 1;
  private nextClosingId = 1;
  private dailyCashLocks = new Map<string, Promise<void>>();

  constructor() {
    this.docSequence.seed('RECEIPT', 'MCR', '2026-27', 0);
    this.docSequence.seed('INVOICE', 'MCI', '2026-27', 0);
    this.docSequence.seed('APPLICATION', 'MCA', '2026-27', 0);
    this.docSequence.seed('CUSTOMER', 'MCC', '2026-27', 0);
    this.docSequence.seed('SERVICE', 'MCS', '2026-27', 3);
    this.docSequence.seed('DELIVERY', 'MCD', '2026-27', 0);
    this.docSequence.seed('REFUND', 'MCRF', '2026-27', 0);
    this.docSequence.seed('APPOINTMENT', 'MAP', '2026-27', 0);
    this.docSequence.seed('PAYMENT_CORRECTION', 'MCPC', '2026-27', 0);
  }

  public addHistory(
    entry: Omit<SettingsHistoryEntry, 'id' | 'createdAt'>
  ): SettingsHistoryEntry {
    const rec: SettingsHistoryEntry = {
      id: this.nextHistoryId++,
      ...entry,
      createdAt: new Date().toISOString(),
    };
    this.settingsHistory.unshift(rec);
    return rec;
  }

  public nextProposalCode(): string {
    return `PROP-2026-${String(this.nextProposalNum++).padStart(4, '0')}`;
  }

  public nextRateNumericId(): number {
    return this.nextRateId++;
  }

  public nextClosingCode(): string {
    const n = this.nextClosingId++;
    const istDate = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    return `DCC-${istDate}-${String(n).padStart(2, '0')}`;
  }

  public async runWithDailyCashLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const prior = this.dailyCashLocks.get(lockKey) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = prior.then(
      () => current,
      () => current
    );
    this.dailyCashLocks.set(lockKey, chained);
    await prior.catch(() => {});
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.dailyCashLocks.get(lockKey) === chained) {
        this.dailyCashLocks.delete(lockKey);
      }
    }
  }

  public createDailyCashEntry(input: {
    counterCode: 'COUNTER-1' | 'COUNTER-2';
    closingDateYmd: string;
    entryType: 'OPENING' | 'CLOSING';
    actualCashCount: number;
    expectedCash: number;
    openingCash: number;
    cashReceived: number;
    cashExpenses: number;
    accountBalance?: number;
    cashInHand?: number;
    denominationBreakdown?: CashDenominationBreakdown;
    differenceReason?: string;
    previousApprovedClosing: number | null;
    submittedBy: string;
  }): DailyCashClosingRecord {
    const targetCounter: 'COUNTER-1' | 'COUNTER-2' =
      normalizeCounterCode(input.counterCode) === 'COUNTER-1' ? 'COUNTER-1' : 'COUNTER-2';
    const normDate = normalizeStoreDateYmd(input.closingDateYmd);

    const existingDup = this.dailyCashClosings.find(
      (r) =>
        (normalizeCounterCode(r.counterCode) === 'COUNTER-1' ? 'COUNTER-1' : 'COUNTER-2') ===
          targetCounter &&
        normalizeStoreDateYmd(r.closingDate) === normDate &&
        (input.entryType === 'OPENING'
          ? r.entryType === 'OPENING'
          : r.entryType === 'CLOSING' || !r.entryType)
    );
    if (existingDup) {
      throw new Phase03ValidationError(
        `${input.entryType === 'OPENING' ? 'Opening' : 'Closing'} cash is already recorded for ${targetCounter} on ${normDate}. Duplicate entries are blocked; Admin can edit with a mandatory reason.`,
        409
      );
    }

    const { expectedPaise, actualPaise, diffPaise } = validateCounter2ClosingZeroVariance({
      counterCode: targetCounter,
      entryType: input.entryType,
      expectedCash: input.expectedCash,
      actualCashCount: input.actualCashCount,
    });
    const actual = fromCashPaise(actualPaise);
    const expected = fromCashPaise(expectedPaise);
    const diff = fromCashPaise(diffPaise);
    const cleanReason = sanitizeText(String(input.differenceReason || ''));

    if (
      ((input.entryType === 'OPENING' &&
        input.previousApprovedClosing !== null &&
        diffPaise !== 0) ||
        (input.entryType === 'CLOSING' && diffPaise !== 0)) &&
      !cleanReason
    ) {
      throw new Phase03ValidationError(
        'Reason is mandatory whenever Counted Cash differs from Expected Cash.',
        422,
        { differenceReason: ['Provide an explanation for the cash difference.'] }
      );
    }

    const approvalStatus: 'Approved' | 'Pending Admin Approval' | 'Locked' =
      input.entryType === 'OPENING'
        ? 'Locked'
        : diffPaise !== 0
          ? 'Pending Admin Approval'
          : 'Approved';
    const isLocked = input.entryType === 'OPENING' || diffPaise === 0;
    const now = new Date().toISOString();

    const record: DailyCashClosingRecord = {
      id: this.dailyCashClosings.length + 1,
      closingCode: this.nextClosingCode(),
      branchId: 1,
      counterCode: targetCounter,
      closingDate: normDate,
      entryType: input.entryType,
      ...(targetCounter === 'COUNTER-1'
        ? {
            accountBalance: fromCashPaise(toCashPaise(input.accountBalance ?? 0)),
            cashInHand: fromCashPaise(toCashPaise(input.cashInHand ?? 0)),
          }
        : {}),
      ...(input.denominationBreakdown ? { denominationBreakdown: input.denominationBreakdown } : {}),
      openingCash: fromCashPaise(toCashPaise(input.openingCash)),
      cashReceived: fromCashPaise(toCashPaise(input.cashReceived)),
      cashExpenses: fromCashPaise(toCashPaise(input.cashExpenses)),
      expectedCash: expected,
      actualCashCount: actual,
      cashDifference: diff,
      differenceReason:
        cleanReason ||
        (diffPaise === 0
          ? targetCounter === 'COUNTER-1' && input.entryType === 'CLOSING'
            ? 'Matched'
            : 'Balanced'
          : 'No prior closing'),
      submittedBy: input.submittedBy,
      approvedBy: approvalStatus === 'Pending Admin Approval' ? null : input.submittedBy,
      approvalStatus,
      isLocked,
      createdAt: now,
      correctionAudit: [
        {
          action:
            input.entryType === 'OPENING'
              ? diffPaise === 0
                ? 'OPENING_LOCKED'
                : 'OPENING_LOCKED_WITH_DIFFERENCE'
              : diffPaise === 0
                ? 'CLOSING_APPROVED_BALANCED'
                : 'CLOSING_PENDING_VARIANCE',
          actor: input.submittedBy,
          note:
            diffPaise === 0
              ? `${input.entryType} Counted ₹${actual} (Expected ₹${expected})`
              : `${input.entryType} Difference ₹${diff}: ${cleanReason}`,
          at: now,
        },
      ],
    };

    this.dailyCashClosings.unshift(record);
    return record;
  }

  public editDailyCashEntry(input: {
    closingCode: string;
    actorUserId: string;
    actorRole: string;
    editReason: string;
    nextActualCashCount: number;
    nextAccountBalance?: number;
    nextCashInHand?: number;
    denominationBreakdown?: CashDenominationBreakdown;
    differenceReason?: string;
    previousApprovedClosing: number | null;
    serverCashIn: number;
    serverCashOut: number;
    serverExpectedClosing: number;
    recomputeSiblingExpectedClosing?: (nextOpeningCash: number) => number;
  }): {
    record: DailyCashClosingRecord;
    siblingClosing: DailyCashClosingRecord | null;
    prevActual: number;
  } {
    if (input.actorRole !== 'ADMIN') {
      throw new Phase03ValidationError(
        'Forbidden: Only Admin role can edit locked Daily Cash Counting records.',
        403
      );
    }

    const record = this.dailyCashClosings.find((c) => c.closingCode === input.closingCode);
    if (!record) {
      throw new Phase03ValidationError('Cash counting record not found.', 404);
    }

    const cleanEditReason = sanitizeText(String(input.editReason || ''));
    if (cleanEditReason.length < 3) {
      throw new Phase03ValidationError(
        'Edit reason (minimum 3 characters) is mandatory to modify a locked cash record.',
        422,
        { editReason: ['Provide an audit reason for modifying this locked cash record.'] }
      );
    }

    const targetCounter: 'COUNTER-1' | 'COUNTER-2' =
      normalizeCounterCode(record.counterCode) === 'COUNTER-1' ? 'COUNTER-1' : 'COUNTER-2';
    const normDate = normalizeStoreDateYmd(record.closingDate);
    const entryType: 'OPENING' | 'CLOSING' =
      record.entryType === 'OPENING' ? 'OPENING' : 'CLOSING';
    const nextActual = fromCashPaise(toCashPaise(input.nextActualCashCount));
    if (!Number.isFinite(nextActual) || nextActual < 0) {
      throw new Phase03ValidationError(
        'Counted cash amount must be a valid non-negative number.',
        422
      );
    }

    const nextExpected =
      entryType === 'OPENING'
        ? input.previousApprovedClosing !== null
          ? fromCashPaise(toCashPaise(input.previousApprovedClosing))
          : nextActual
        : fromCashPaise(toCashPaise(input.serverExpectedClosing));

    const { diffPaise } = validateCounter2ClosingZeroVariance({
      counterCode: targetCounter,
      entryType,
      expectedCash: nextExpected,
      actualCashCount: nextActual,
    });

    let siblingClosing: DailyCashClosingRecord | null = null;
    let projectedSiblingExpected = 0;
    let siblingDiffPaise = 0;
    if (entryType === 'OPENING') {
      siblingClosing =
        this.dailyCashClosings.find(
          (c) =>
            c.closingCode !== record.closingCode &&
            (normalizeCounterCode(c.counterCode) === 'COUNTER-1' ? 'COUNTER-1' : 'COUNTER-2') ===
              targetCounter &&
            normalizeStoreDateYmd(c.closingDate) === normDate &&
            (c.entryType === 'CLOSING' || !c.entryType)
        ) || null;
      if (siblingClosing) {
        projectedSiblingExpected = input.recomputeSiblingExpectedClosing
          ? fromCashPaise(toCashPaise(input.recomputeSiblingExpectedClosing(nextActual)))
          : nextActual;
        const siblingCheck = validateCounter2ClosingZeroVariance({
          counterCode: targetCounter,
          entryType: 'CLOSING',
          expectedCash: projectedSiblingExpected,
          actualCashCount: siblingClosing.actualCashCount,
        });
        siblingDiffPaise = siblingCheck.diffPaise;
      }
    }

    const now = new Date().toISOString();
    const prevActual = record.actualCashCount;
    if (input.denominationBreakdown) {
      record.denominationBreakdown = input.denominationBreakdown;
    }
    if (targetCounter === 'COUNTER-1') {
      record.accountBalance = fromCashPaise(toCashPaise(input.nextAccountBalance ?? 0));
      record.cashInHand = fromCashPaise(toCashPaise(input.nextCashInHand ?? 0));
    }
    record.actualCashCount = nextActual;

    if (entryType === 'OPENING') {
      record.openingCash = nextActual;
      record.expectedCash = nextExpected;
      record.cashDifference = fromCashPaise(diffPaise);
      record.approvalStatus = 'Locked';
      record.isLocked = true;
    } else {
      record.cashReceived = fromCashPaise(toCashPaise(input.serverCashIn));
      record.cashExpenses = fromCashPaise(toCashPaise(input.serverCashOut));
      record.expectedCash = nextExpected;
      record.cashDifference = fromCashPaise(diffPaise);
      record.approvalStatus = diffPaise !== 0 ? 'Pending Admin Approval' : 'Approved';
      record.isLocked = diffPaise === 0;
      record.approvedBy = diffPaise !== 0 ? null : input.actorUserId;
    }

    if (typeof input.differenceReason === 'string' && input.differenceReason.trim()) {
      record.differenceReason = sanitizeText(input.differenceReason);
    } else if (diffPaise === 0) {
      record.differenceReason =
        targetCounter === 'COUNTER-1' && entryType !== 'OPENING' ? 'Matched' : 'Balanced';
    } else {
      record.differenceReason = cleanEditReason;
    }

    record.editedBy = input.actorUserId;
    record.editedAt = now;
    record.editReason = cleanEditReason;
    record.correctionAudit.push({
      action: `ADMIN_EDITED_${record.entryType || 'CLOSING'}`,
      actor: input.actorUserId,
      note: `₹${prevActual} -> ₹${nextActual} | Reason: ${cleanEditReason}`,
      at: now,
    });

    if (siblingClosing) {
      siblingClosing.openingCash = nextActual;
      siblingClosing.expectedCash = projectedSiblingExpected;
      siblingClosing.cashDifference = fromCashPaise(siblingDiffPaise);
      siblingClosing.approvalStatus =
        siblingDiffPaise !== 0 ? 'Pending Admin Approval' : 'Approved';
      siblingClosing.isLocked = siblingDiffPaise === 0;
      siblingClosing.approvedBy = siblingDiffPaise !== 0 ? null : input.actorUserId;
      siblingClosing.correctionAudit.push({
        action: 'RECOMPUTED_FROM_OPENING_EDIT',
        actor: input.actorUserId,
        note: `Opening updated to ₹${nextActual}; Expected Closing recalculated to ₹${siblingClosing.expectedCash}`,
        at: now,
      });
    }

    return { record, siblingClosing, prevActual };
  }

  public approveDailyCashEntry(input: {
    closingCode: string;
    actorUserId: string;
    actorRole: string;
    note?: string;
  }): { record: DailyCashClosingRecord; alreadyApproved: boolean } {
    if (input.actorRole !== 'ADMIN') {
      throw new Phase03ValidationError(
        'Forbidden: Only Admin role can approve Daily Cash Counting records.',
        403
      );
    }
    const record = this.dailyCashClosings.find((c) => c.closingCode === input.closingCode);
    if (!record) {
      throw new Phase03ValidationError('Closing record not found.', 404);
    }
    if (record.entryType === 'OPENING') {
      throw new Phase03ValidationError(
        'Opening cash entries are already locked and do not require approval.',
        422
      );
    }
    if (record.approvalStatus === 'Approved') {
      return { record, alreadyApproved: true };
    }
    record.approvalStatus = 'Approved';
    record.isLocked = true;
    record.approvedBy = input.actorUserId;
    record.correctionAudit.push({
      action: 'ADMIN_APPROVED_VARIANCE',
      actor: input.actorUserId,
      note: sanitizeText(String(input.note || 'Variance approved by Admin')),
      at: new Date().toISOString(),
    });
    return { record, alreadyApproved: false };
  }

  public nextBlockMunicipalityId(): string {
    const existingIds = new Set(this.blockMunicipalityMaster.map((item) => item.id));
    let candidate = formatBlockMunicipalityId(this.blockMunicipalityNextSeq++);
    while (existingIds.has(candidate)) {
      candidate = formatBlockMunicipalityId(this.blockMunicipalityNextSeq++);
    }
    return candidate;
  }

  public addBlockMunicipalityAudit(
    entry: Omit<BlockMunicipalityAuditEntry, 'id' | 'timestampIso' | 'timestampIst'>
  ): BlockMunicipalityAuditEntry {
    const now = new Date();
    const record: BlockMunicipalityAuditEntry = {
      id: `BMA-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      ...entry,
      timestampIso: now.toISOString(),
      timestampIst: formatBlockIstTimestamp(now),
    };
    this.blockMunicipalityAuditLogs.unshift(record);
    if (this.blockMunicipalityAuditLogs.length > 500) {
      this.blockMunicipalityAuditLogs = this.blockMunicipalityAuditLogs.slice(0, 500);
    }
    return record;
  }

  public resolveBlockMunicipality(input?: {
    blockMunicipalityId?: unknown;
    blockMunicipality?: unknown;
    blockOrMunicipality?: unknown;
    areaType?: unknown;
  } | null) {
    return resolveBlockMunicipalityDisplay(this.blockMunicipalityMaster, input);
  }

  public saveIntegrationCredential(channel: string, rawSecret: string): void {
    const cleaned = channel === 'SMS' ? cleanFast2SmsApiKey(rawSecret) : rawSecret.trim();
    if (cleaned) {
      this.integrationSecrets.set(channel, encryptSensitiveField(cleaned));
    }
  }

  public getIntegrationCredential(channel: string): string {
    const enc = this.integrationSecrets.get(channel);
    if (!enc) return '';
    try {
      const decrypted = decryptSensitiveField(enc);
      return channel === 'SMS' ? cleanFast2SmsApiKey(decrypted) : decrypted;
    } catch {
      return '';
    }
  }

  public exportIntegrationsSnapshot(): {
    apiIntegrations: ApiIntegrationItem[];
    integrationSecrets: Record<string, string>;
  } {
    return {
      apiIntegrations: this.apiIntegrations.map((item) => ({ ...item })),
      integrationSecrets: Object.fromEntries(this.integrationSecrets.entries()),
    };
  }

  public hydrateIntegrationsSnapshot(snapshot?: {
    apiIntegrations?: ApiIntegrationItem[];
    integrationSecrets?: Record<string, string>;
  }): void {
    if (!snapshot || typeof snapshot !== 'object') return;

    if (snapshot.integrationSecrets && typeof snapshot.integrationSecrets === 'object') {
      for (const [channel, encVal] of Object.entries(snapshot.integrationSecrets)) {
        if (typeof encVal === 'string' && encVal.trim()) {
          this.integrationSecrets.set(channel, encVal);
        }
      }
    }

    if (Array.isArray(snapshot.apiIntegrations)) {
      for (const saved of snapshot.apiIntegrations) {
        if (!saved || typeof saved.channel !== 'string') continue;
        const target = this.apiIntegrations.find((i) => i.channel === saved.channel);
        if (!target) continue;
        if (typeof saved.providerName === 'string' && saved.providerName.trim()) {
          target.providerName = saved.providerName;
        }
        if (typeof saved.endpointOrHost === 'string') {
          const cleanedHost = saved.endpointOrHost.trim();
          if (target.channel === 'SMS') {
            target.endpointOrHost =
              cleanedHost.includes('fast2sms.com') && /\/dev\/bulk(v2)?\/?$/i.test(cleanedHost)
                ? cleanedHost.replace(/\/+$/, '')
                : 'https://www.fast2sms.com/dev/bulkV2';
          } else {
            target.endpointOrHost = saved.endpointOrHost;
          }
        }
        if (typeof saved.senderOrFrom === 'string' && saved.senderOrFrom.trim()) {
          target.senderOrFrom = saved.senderOrFrom.trim();
        }
        if (
          typeof saved.smsRoute === 'string' &&
          ['dlt', 'dlt_manual', 'otp', 'q'].includes(saved.smsRoute.trim().toLowerCase())
        ) {
          target.smsRoute = saved.smsRoute.trim().toLowerCase() as
            | 'dlt'
            | 'dlt_manual'
            | 'otp'
            | 'q';
        }
        if (typeof saved.dltTemplateId === 'string') {
          target.dltTemplateId = cleanFast2SmsTemplateId(saved.dltTemplateId);
        }
        if (target.channel === 'SMS') {
          target.dltTemplates = this.buildMergedDltTemplates(
            saved.dltTemplates as Partial<Record<Fast2SmsTemplatePurpose, string>> | undefined
          );
          if (!target.dltTemplateId) {
            target.dltTemplateId =
              resolveFast2SmsEnvDefaultTemplateId() ||
              target.dltTemplates?.LOGIN_OTP ||
              '';
          }
        }
        const hasDecryptedSecret = Boolean(this.getIntegrationCredential(target.channel));
        const hasEnvSecret =
          target.channel === 'SMS'
            ? Boolean(
                cleanFast2SmsApiKey(
                  process.env.FAST2SMS_API_KEY ||
                    process.env.SMS_API_KEY
                )
              )
            : target.channel === 'EMAIL_SMTP'
              ? Boolean(process.env.SMTP_PASS)
              : false;
        target.hasSecret = hasDecryptedSecret || hasEnvSecret;
        target.isConfigured = Boolean(target.endpointOrHost && target.hasSecret);
        if (saved.lastTestedAt !== undefined) {
          target.lastTestedAt = saved.lastTestedAt;
        }
        if (saved.lastTestStatus) {
          target.lastTestStatus = saved.lastTestStatus;
        }
      }
    }
  }

  public buildMergedDltTemplates(
    overrides?: Partial<Record<Fast2SmsTemplatePurpose, string>>
  ): Partial<Record<Fast2SmsTemplatePurpose, string>> {
    const merged: Partial<Record<Fast2SmsTemplatePurpose, string>> = {};
    for (const { key } of FAST2SMS_TEMPLATE_PURPOSES) {
      const val =
        cleanFast2SmsTemplateId(overrides?.[key]) ||
        resolveFast2SmsEnvTemplateId(key) ||
        (key === 'PORTAL_LOGIN_OTP'
          ? cleanFast2SmsTemplateId(overrides?.LOGIN_OTP) ||
            resolveFast2SmsEnvTemplateId('LOGIN_OTP')
          : '');
      if (val) {
        merged[key] = val;
      }
    }
    return merged;
  }

  public syncSmsIntegrationMetadataFromRuntime(): ApiIntegrationItem | undefined {
    const sms = this.apiIntegrations.find((i) => i.channel === 'SMS');
    if (!sms) return undefined;
    const cfg = this.getSmsGatewayConfig();
    sms.endpointOrHost = cfg.endpoint || 'https://www.fast2sms.com/dev/bulkV2';
    sms.senderOrFrom = cfg.senderId || 'MUNCMP';
    if (
      cfg.route === 'dlt' ||
      cfg.route === 'dlt_manual' ||
      cfg.route === 'otp' ||
      cfg.route === 'q'
    ) {
      sms.smsRoute = cfg.route;
    }
    sms.dltTemplateId = cfg.dltTemplateId;
    sms.dltTemplates = cfg.dltTemplates;
    sms.hasSecret = Boolean(cfg.apiKey);
    sms.isConfigured = Boolean(sms.endpointOrHost && sms.hasSecret);
    if (sms.hasSecret && sms.lastTestStatus === 'Not Tested') {
      sms.lastTestStatus = 'Connected';
    }
    return sms;
  }

  public getSmsGatewayConfig(): {
    apiKey?: string;
    senderId: string;
    route: string;
    dltTemplateId: string;
    dltTemplates: Partial<Record<Fast2SmsTemplatePurpose, string>>;
    endpoint: string;
  } {
    const sms = this.apiIntegrations.find((i) => i.channel === 'SMS');
    const savedSecret = this.getIntegrationCredential('SMS');
    const dltTemplates = this.buildMergedDltTemplates(sms?.dltTemplates);
    const resolvedApiKey =
      savedSecret ||
      cleanFast2SmsApiKey(
        process.env.FAST2SMS_API_KEY ||
          process.env.SMS_API_KEY ||
          ''
      );
    return {
      apiKey: resolvedApiKey || undefined,
      senderId: (
        sms?.senderOrFrom?.trim() ||
        process.env.FAST2SMS_SENDER_ID ||
        process.env.SMS_SENDER_ID ||
        'MUNCMP'
      ).trim(),
      route: (
        sms?.smsRoute ||
        process.env.FAST2SMS_ROUTE ||
        'dlt'
      )
        .trim()
        .toLowerCase(),
      dltTemplateId:
        cleanFast2SmsTemplateId(sms?.dltTemplateId) ||
        resolveFast2SmsEnvDefaultTemplateId() ||
        dltTemplates.LOGIN_OTP ||
        '',
      dltTemplates,
      endpoint: (sms?.endpointOrHost || 'https://www.fast2sms.com/dev/bulkV2').trim(),
    };
  }

  public createEncryptedBackup(
    storageTarget: 'Hosting Server' | 'Computer Download',
    triggeredBy: string
  ): BackupRecord {
    const snapshot = JSON.stringify({
      exportedAt: new Date().toISOString(),
      companyProfile: this.companyProfile,
      globalConfig: this.globalConfig,
      serviceRates: this.serviceRates,
      notificationTemplates: this.notificationTemplates,
      printSettings: this.printSettings,
      documentTemplates: this.documentTemplates,
      paymentQrSettings: this.paymentQrSettings,
      securityPolicy: this.securityPolicy,
      branches: this.branches,
      counters: this.counters,
      customerPrivacy: this.customerPrivacy,
      blockMunicipalityMaster: this.blockMunicipalityMaster,
      blockMunicipalityMasterSeeded: this.blockMunicipalityMasterSeeded,
      blockMunicipalityNextSeq: this.blockMunicipalityNextSeq,
    });
    const encryptedPayload = encryptSensitiveField(snapshot);
    const checksumSha256 = sha256(encryptedPayload);
    const now = new Date().toISOString();
    const record: BackupRecord = {
      id: this.nextBackupId++,
      backupCode: `BKP-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      storageTarget,
      encryptionAlgo: 'AES-256-GCM',
      checksumSha256,
      fileSizeBytes: Buffer.byteLength(encryptedPayload, 'utf8'),
      triggeredBy,
      status: 'Success',
      encryptedPayload,
      createdAt: now,
    };
    this.backupLogs.unshift(record);
    this.lastSuccessfulBackupAt = now;
    return record;
  }

  public exportCounters(): {
    nextHistoryId: number;
    nextProposalNum: number;
    nextRateId: number;
    nextBackupId: number;
    nextClosingId: number;
    blockMunicipalityNextSeq: number;
    lastSuccessfulBackupAt: string | null;
  } {
    return {
      nextHistoryId: this.nextHistoryId,
      nextProposalNum: this.nextProposalNum,
      nextRateId: this.nextRateId,
      nextBackupId: this.nextBackupId,
      nextClosingId: this.nextClosingId,
      blockMunicipalityNextSeq: this.blockMunicipalityNextSeq,
      lastSuccessfulBackupAt: this.lastSuccessfulBackupAt,
    };
  }

  public exportSnapshot() {
    return {
      companyProfile: this.companyProfile,
      serviceRates: this.serviceRates,
      completedRateSnapshots: this.completedRateSnapshots,
      globalConfig: this.globalConfig,
      notificationTemplates: this.notificationTemplates,
      printSettings: this.printSettings,
      documentTemplates: this.documentTemplates,
      paymentQrSettings: this.paymentQrSettings,
      securityPolicy: this.securityPolicy,
      settingsProposals: this.settingsProposals,
      settingsHistory: this.settingsHistory,
      branches: this.branches,
      counters: this.counters,
      dailyCashClosings: this.dailyCashClosings,
      customerPrivacy: this.customerPrivacy,
      uploadedDocuments: this.uploadedDocuments,
      dashboardPreferences: this.dashboardPreferences,
      reportSettings: this.reportSettings,
      appearanceTheme: this.appearanceTheme,
      userLanguagePrefs: Object.fromEntries(this.userLanguagePrefs.entries()),
      userUiPrefs: Object.fromEntries(this.userUiPrefs.entries()),
      maintenanceSettings: this.maintenanceSettings,
      backupLogs: this.backupLogs,
      lastSuccessfulBackupAt: this.lastSuccessfulBackupAt,
      blockMunicipalityMaster: this.blockMunicipalityMaster,
      blockMunicipalityMasterSeeded: this.blockMunicipalityMasterSeeded,
      blockMunicipalityAuditLogs: this.blockMunicipalityAuditLogs,
      blockMunicipalityNextSeq: this.blockMunicipalityNextSeq,
      nextHistoryId: this.nextHistoryId,
      nextProposalNum: this.nextProposalNum,
      nextRateId: this.nextRateId,
      nextBackupId: this.nextBackupId,
      nextClosingId: this.nextClosingId,
    };
  }

  public hydrateSnapshot(
    snapshot?: Partial<ReturnType<Phase03Store['exportSnapshot']>> | null,
    opts?: { exactRestore?: boolean }
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const exact = Boolean(opts?.exactRestore);
    if (snapshot.companyProfile) this.companyProfile = snapshot.companyProfile;
    if (Array.isArray(snapshot.serviceRates)) this.serviceRates = snapshot.serviceRates;
    if (Array.isArray(snapshot.completedRateSnapshots)) {
      this.completedRateSnapshots = snapshot.completedRateSnapshots;
    }
    if (snapshot.globalConfig) {
      this.globalConfig = {
        ...this.globalConfig,
        ...snapshot.globalConfig,
        prefixes: {
          RECEIPT: snapshot.globalConfig.prefixes?.RECEIPT || 'MCR',
          INVOICE: snapshot.globalConfig.prefixes?.INVOICE || 'MCI',
          APPLICATION: snapshot.globalConfig.prefixes?.APPLICATION || 'MCA',
          APPOINTMENT: snapshot.globalConfig.prefixes?.APPOINTMENT || 'MAP',
        },
      };
    }
    if (Array.isArray(snapshot.notificationTemplates)) {
      const existingKeys = new Set(snapshot.notificationTemplates.map((t) => t.eventKey));
      const missingDefaults = this.notificationTemplates.filter((d) => !existingKeys.has(d.eventKey));
      this.notificationTemplates = [...snapshot.notificationTemplates, ...missingDefaults];
    }
    if (snapshot.printSettings) this.printSettings = snapshot.printSettings;
    if (Array.isArray(snapshot.documentTemplates)) this.documentTemplates = snapshot.documentTemplates;
    if (snapshot.paymentQrSettings) this.paymentQrSettings = snapshot.paymentQrSettings;
    if (snapshot.securityPolicy) this.securityPolicy = snapshot.securityPolicy;
    if (Array.isArray(snapshot.settingsProposals)) this.settingsProposals = snapshot.settingsProposals;
    if (Array.isArray(snapshot.settingsHistory)) this.settingsHistory = snapshot.settingsHistory;
    if (Array.isArray(snapshot.branches)) this.branches = snapshot.branches;
    if (Array.isArray(snapshot.counters)) this.counters = snapshot.counters;
    if (Array.isArray(snapshot.dailyCashClosings)) this.dailyCashClosings = snapshot.dailyCashClosings;
    if (snapshot.customerPrivacy) this.customerPrivacy = snapshot.customerPrivacy;
    if (Array.isArray(snapshot.uploadedDocuments)) this.uploadedDocuments = snapshot.uploadedDocuments;
    if (snapshot.dashboardPreferences) this.dashboardPreferences = snapshot.dashboardPreferences;
    if (snapshot.reportSettings) this.reportSettings = snapshot.reportSettings;
    if (snapshot.appearanceTheme) this.appearanceTheme = snapshot.appearanceTheme;
    if (snapshot.userLanguagePrefs && typeof snapshot.userLanguagePrefs === 'object') {
      this.userLanguagePrefs.clear();
      for (const [k, v] of Object.entries(snapshot.userLanguagePrefs)) {
        if (v) this.userLanguagePrefs.set(k, v);
      }
    }
    if (snapshot.userUiPrefs && typeof snapshot.userUiPrefs === 'object') {
      this.userUiPrefs.clear();
      for (const [k, v] of Object.entries(snapshot.userUiPrefs)) {
        if (v && typeof v === 'object') {
          this.userUiPrefs.set(k, {
            ...(typeof v.lang === 'string' ? { lang: v.lang } : {}),
            ...(v.theme === 'dark' || v.theme === 'light' ? { theme: v.theme } : {}),
          });
        }
      }
    }
    if (snapshot.maintenanceSettings) this.maintenanceSettings = snapshot.maintenanceSettings;
    if (Array.isArray(snapshot.backupLogs)) this.backupLogs = snapshot.backupLogs;
    if (snapshot.lastSuccessfulBackupAt !== undefined) {
      this.lastSuccessfulBackupAt = snapshot.lastSuccessfulBackupAt;
    }
    if (typeof snapshot.nextHistoryId === 'number') {
      this.nextHistoryId = exact ? snapshot.nextHistoryId : Math.max(this.nextHistoryId, snapshot.nextHistoryId);
    }
    if (typeof snapshot.nextProposalNum === 'number') {
      this.nextProposalNum = exact ? snapshot.nextProposalNum : Math.max(this.nextProposalNum, snapshot.nextProposalNum);
    }
    if (typeof snapshot.nextRateId === 'number') {
      this.nextRateId = exact ? snapshot.nextRateId : Math.max(this.nextRateId, snapshot.nextRateId);
    }
    if (typeof snapshot.nextBackupId === 'number') {
      this.nextBackupId = exact ? snapshot.nextBackupId : Math.max(this.nextBackupId, snapshot.nextBackupId);
    }
    if (typeof snapshot.nextClosingId === 'number') {
      this.nextClosingId = exact ? snapshot.nextClosingId : Math.max(this.nextClosingId, snapshot.nextClosingId);
    }
    if (Array.isArray(snapshot.blockMunicipalityMaster)) {
      this.blockMunicipalityMaster = snapshot.blockMunicipalityMaster.map((item) => ({ ...item }));
      this.blockMunicipalityMasterSeeded = true;
    } else if (snapshot.blockMunicipalityMasterSeeded === true) {
      this.blockMunicipalityMaster = [];
      this.blockMunicipalityMasterSeeded = true;
    } else if (!this.blockMunicipalityMasterSeeded) {
      this.blockMunicipalityMaster = cloneDefaultBlockMunicipalitySeed();
      this.blockMunicipalityMasterSeeded = true;
    }
    if (Array.isArray(snapshot.blockMunicipalityAuditLogs)) {
      this.blockMunicipalityAuditLogs = snapshot.blockMunicipalityAuditLogs.map((a) => ({ ...a }));
    }
    const maxItemSeq = this.blockMunicipalityMaster.reduce(
      (max, item) => Math.max(max, parseBlockMunicipalitySeq(item.id) + 1),
      BLOCK_MUNICIPALITY_INITIAL_NEXT_SEQ
    );
    if (typeof snapshot.blockMunicipalityNextSeq === 'number') {
      this.blockMunicipalityNextSeq = exact
        ? Math.max(snapshot.blockMunicipalityNextSeq, maxItemSeq)
        : Math.max(this.blockMunicipalityNextSeq, snapshot.blockMunicipalityNextSeq, maxItemSeq);
    } else {
      this.blockMunicipalityNextSeq = Math.max(this.blockMunicipalityNextSeq, maxItemSeq);
    }
  }
}
