import {
  RAW_CSC_CATALOG,
  RAW_PMJAY_SERVICES,
  INITIAL_PVC_CARD_TYPE_NAMES,
  buildInitialPvcCardTypeNameMap,
  normalizePvcCardTypeName,
} from './cscCatalogSeed.js';
import { GRIEVANCE_SERVICE_TYPES } from './cscTypes.js';

import {
  ADDITIVE_PAN_TAX_SERVICE_NAMES,
  BUSINESS_TAX_CATEGORY_CODE,
  GST_INCOME_TAX_SUBCATEGORY_NAME,
  normalizeServiceName,
} from './serviceDedupe.js';

export interface SeedCategoryDef {
  id: number;
  code: string;
  name: string;
  description: string;
  displayOrder: number;
}

export interface SeedSubcategoryDef {
  id: number;
  code: string;
  categoryId: number;
  categoryCode: string;
  categoryName: string;
  name: string;
  description: string;
  displayOrder: number;
}

export interface SeedFormFieldDef {
  fieldKey: string;
  label: string;
  fieldType:
    | 'short_text'
    | 'long_text'
    | 'number'
    | 'date'
    | 'mobile'
    | 'email'
    | 'dropdown'
    | 'radio'
    | 'checkbox'
    | 'multi_select'
    | 'file_upload'
    | 'aadhaar'
    | 'pan'
    | 'address'
    | 'yes_no';
  required: boolean;
  displayOrder: number;
  colSpan?: 1 | 2;
  enabled: boolean;
  description?: string;
}

export interface SeedServiceDef {
  id: number;
  serviceId: string;
  serviceCode: string;
  name: string;
  categoryId: number;
  categoryCode: string;
  categoryName: string;
  subcategoryId: number;
  subcategoryCode: string;
  subcategoryName: string;
  description: string;
  displayOrder: number;
  expectedDays: number;
  requiredDocuments: Array<{
    docKey: string;
    label: string;
    category: string;
    required: boolean;
  }>;
  pvcCardTypeId?: string;
  formFields?: SeedFormFieldDef[];
  serviceInstructions: string;
}

function getRawItems(rawCode: string): Array<{ name: string; subGroup?: string }> {
  return RAW_CSC_CATALOG.find((c) => c.code === rawCode)?.items ?? [];
}

function sliceNames(rawCode: string, start: number, end?: number): string[] {
  return getRawItems(rawCode)
    .slice(start, end)
    .map((x) => x.name);
}

interface RawCategoryBuildInput {
  code: string;
  name: string;
  description: string;
  expectedDays?: number;
  serviceInstructions?: string;
  subcategories: Array<{
    name: string;
    description: string;
    services: string[];
  }>;
}

function dedupeCyberItems(subGroupName: string): string[] {
  const cyberItems = getRawItems('CYBER-CRIME');
  const seenBefore = new Set<string>();
  const result: string[] = [];

  for (const item of cyberItems) {
    const normalized = item.name.trim().toLowerCase().replace(/^online blackmail complaint$/, 'blackmail complaint');
    if (item.subGroup === subGroupName) {
      if (!seenBefore.has(normalized)) {
        result.push(item.name);
      }
    }
    seenBefore.add(normalized);
  }
  return result;
}

const RAW_21_CATEGORIES: RawCategoryBuildInput[] = [
  {
    code: 'CAT-01',
    name: 'Government Scheme Services',
    description: 'West Bengal state welfare schemes and Central Government citizen benefit schemes.',
    expectedDays: 5,
    subcategories: [
      {
        name: 'West Bengal Government Schemes',
        description: 'Lakshmir Bhandar, Swasthya Sathi, Krishak Bandhu, Kanyashree, Pensions & Duare Sarkar schemes.',
        services: sliceNames('WB-GOV', 0),
      },
      {
        name: 'Central Government Schemes',
        description: 'PM-KISAN, PMAY, Ujjwala, Vishwakarma, NPS, APY, e-Shram, EPFO, ESIC & NSP.',
        services: sliceNames('CENTRAL-GOV', 0),
      },
    ],
  },
  {
    code: 'CAT-02',
    name: 'Identity & Document Services',
    description: 'Aadhaar, PAN, Voter ID (EPIC), Ration Card, Driving Licence, Passport & Vital document assistance.',
    expectedDays: 5,
    subcategories: [
      {
        name: 'Aadhaar Services',
        description: 'Aadhaar PVC card, download, print, updates & status tracking.',
        services: sliceNames('IDENTITY-DOCS', 0, 9),
      },
      {
        name: 'PAN Card Services',
        description: 'New PAN, corrections, e-PAN download & Aadhaar linking status.',
        services: sliceNames('IDENTITY-DOCS', 9, 14),
      },
      {
        name: 'Voter ID (EPIC) Services',
        description: 'New voter registration, corrections, downloads & voter list lookup.',
        services: sliceNames('IDENTITY-DOCS', 14, 20),
      },
      {
        name: 'Ration Card Services',
        description: 'Digital ration card application, corrections, member add/delete & status.',
        services: sliceNames('IDENTITY-DOCS', 20, 25),
      },
      {
        name: 'Driving Licence & Vehicle Services',
        description: 'Learner & driving licence applications and vehicle RC download.',
        services: sliceNames('IDENTITY-DOCS', 25, 29),
      },
      {
        name: 'Passport & Vital Documents',
        description: 'Passport Seva appointments, status, birth/death downloads & general ID assistance.',
        services: sliceNames('IDENTITY-DOCS', 29),
      },
    ],
  },
  {
    code: 'CAT-03',
    name: 'Certificate & Land Services',
    description: 'Domicile, Income, Caste (SC/ST/OBC), EWS, Vital certificates, Khatian/Porcha & Land mutation.',
    expectedDays: 7,
    subcategories: [
      {
        name: 'Statutory & Category Certificates',
        description: 'Residential, domicile, income, caste, EWS, minority, disability & legal heir certificates.',
        services: sliceNames('CERT-LAND', 0, 11),
      },
      {
        name: 'Vital & Marriage Registration',
        description: 'Birth, death and marriage certificate application assistance.',
        services: sliceNames('CERT-LAND', 11, 14),
      },
      {
        name: 'Land Records, Mutation & Property',
        description: 'Khatian, plot/mouza search, RS/LR info, mutation, conversion, tax & Porcha/deed support.',
        services: sliceNames('CERT-LAND', 14),
      },
    ],
  },
  {
    code: 'CAT-04',
    name: 'Grievance, Complaint & RTI Services',
    description: 'WB Govt, MLA/MP, District Admin, Central CPGRAMS, RTI & Appeals, Consumer complaints & Drafting workflow.',
    expectedDays: 5,
    subcategories: [
      {
        name: 'Grievance Assistance Workflow',
        description: 'Core drafting, online filing, RTI appeals, status tracking, acknowledgement & follow-up services.',
        services: [...GRIEVANCE_SERVICE_TYPES],
      },
      {
        name: 'West Bengal Government Grievance',
        description: 'CMO, Duare Sarkar, Bangla Sahayata Kendra, scheme, electricity & state complaints.',
        services: getRawItems('GRIEVANCE-RTI')
          .filter((i) => i.subGroup === 'West Bengal Government Grievance')
          .map((i) => i.name),
      },
      {
        name: 'MLA / MP / Public Representative',
        description: 'MLA, MP, Panchayat, Municipality and Councillor level grievance petitions.',
        services: getRawItems('GRIEVANCE-RTI')
          .filter((i) => i.subGroup === 'MLA / MP / Public Representative')
          .map((i) => i.name),
      },
      {
        name: 'District Administration',
        description: 'DM, ADM, SDO, BDO, BLLRO, SP and district departmental complaints.',
        services: getRawItems('GRIEVANCE-RTI')
          .filter((i) => i.subGroup === 'District Administration')
          .map((i) => i.name),
      },
      {
        name: 'Higher Authority & Central Government',
        description: 'PMO, Governor, Commissions, CPGRAMS, EPFO, Railway, Banking & Central grievances.',
        services: getRawItems('GRIEVANCE-RTI')
          .filter((i) => i.subGroup === 'Higher Authority & Central Government')
          .map((i) => i.name),
      },
      {
        name: 'RTI Services',
        description: 'Central & WB RTI applications, departmental RTIs, First & Second appeals.',
        services: getRawItems('GRIEVANCE-RTI')
          .filter((i) => i.subGroup === 'RTI Services')
          .map((i) => i.name),
      },
      {
        name: 'Consumer & Public Grievance',
        description: 'National Consumer Helpline, Consumer Court, utility, hospital & public complaints.',
        services: getRawItems('GRIEVANCE-RTI')
          .filter((i) => i.subGroup === 'Consumer & Public Grievance')
          .map((i) => i.name),
      },
    ],
  },
  {
    code: 'CAT-05',
    name: 'Job & Examination Services',
    description: 'WBPSC, WBCS, Police, TET, SSC, RRB, UPSC, IBPS, GDS, Defence recruitment & exam support.',
    expectedDays: 2,
    subcategories: [
      {
        name: 'State & West Bengal Recruitment',
        description: 'General job applications, WBPSC, WBCS, WB Police, Kolkata Police & WBSSC.',
        services: sliceNames('JOB-EXAM', 0, 7),
      },
      {
        name: 'Teaching & Eligibility Tests (TET)',
        description: 'WB Primary TET and WB Upper Primary TET application assistance.',
        services: sliceNames('JOB-EXAM', 7, 9),
      },
      {
        name: 'SSC & Railway Recruitment',
        description: 'SSC CGL/CHSL/MTS/GD and RRB NTPC/Group D/ALP/Technician applications.',
        services: sliceNames('JOB-EXAM', 9, 19),
      },
      {
        name: 'UPSC, Banking, Postal & Defence',
        description: 'UPSC, IBPS, SBI, India Post GDS, Army, Navy & Air Force recruitments.',
        services: sliceNames('JOB-EXAM', 19, 27),
      },
      {
        name: 'Admit Cards, Results & Exam Support',
        description: 'Admit cards, results, answer keys, merit lists, corrections & exam fee payment.',
        services: sliceNames('JOB-EXAM', 27),
      },
    ],
  },
  {
    code: 'CAT-06',
    name: 'Education & Student Services',
    description: 'School/college admissions, SVMCM/Oasis/NSP scholarships, Student Credit Card, DigiLocker & APAAR ID.',
    expectedDays: 3,
    subcategories: [
      {
        name: 'Admissions & Fee Payments',
        description: 'School, college, university admission forms and institutional fee payment assistance.',
        services: [
          ...sliceNames('EDUCATION', 0, 3),
          ...sliceNames('EDUCATION', 11, 13),
          ...sliceNames('EDUCATION', 19, 22),
        ],
      },
      {
        name: 'Scholarships & Student Credit Card',
        description: 'Aikyashree, SVMCM, OASIS, NSP, Kanyashree, Sikhashree & Student Credit Card.',
        services: [
          ...sliceNames('EDUCATION', 3, 11),
          ...sliceNames('EDUCATION', 22, 24),
        ],
      },
      {
        name: 'Results, Marksheets & Digital Student IDs',
        description: 'Admit cards, results, marksheets, migration, DigiLocker, ABC ID & APAAR ID.',
        services: [
          ...sliceNames('EDUCATION', 13, 19),
          ...sliceNames('EDUCATION', 24),
        ],
      },
    ],
  },
  {
    code: 'CAT-07',
    name: 'Printing & Digital Services',
    description: 'B&W/colour printing, scanning, lamination, passport photos, PDF tools, typing, CV & DSC.',
    expectedDays: 1,
    subcategories: [
      {
        name: 'Print, Scan & Lamination',
        description: 'Black & white print, colour print, photocopy, scanning and document lamination.',
        services: sliceNames('PRINT-DIGITAL', 0, 5),
      },
      {
        name: 'Photo & Image Processing',
        description: 'Passport & stamp size photos, photo editing, background change & document resize.',
        services: sliceNames('PRINT-DIGITAL', 5, 10),
      },
      {
        name: 'PDF & File Utilities',
        description: 'PDF creation, merge, split, compression, image-to-PDF and PDF-to-image conversion.',
        services: sliceNames('PRINT-DIGITAL', 10, 16),
      },
      {
        name: 'Typing, Resume & Digital Submissions',
        description: 'English/Bengali typing, resume/biodata drafting, online uploads, DSC & formatting.',
        services: sliceNames('PRINT-DIGITAL', 16),
      },
    ],
  },
  {
    code: 'CAT-08',
    name: 'PVC Card Printing Services',
    description: 'Individual & wholesale PVC card printing workflow and supported official PVC card types.',
    expectedDays: 1,
    subcategories: [
      {
        name: 'Individual PVC Printing',
        description: 'Single, multiple, customer-wise PVC orders, reprints and delivery tracking.',
        services: getRawItems('PVC-PRINTING')
          .filter((i) => i.subGroup === 'Individual PVC Printing')
          .map((i) => i.name),
      },
      {
        name: 'Wholesale PVC Printing',
        description: 'Wholesale shop registration, slab rates, bulk orders, wholesale payments & dues.',
        services: getRawItems('PVC-PRINTING')
          .filter((i) => i.subGroup === 'Wholesale PVC Printing')
          .map((i) => i.name),
      },
      {
        name: 'PVC Card Types',
        description: 'Supported thermal duplex waterproof PVC card printing formats.',
        services: [...INITIAL_PVC_CARD_TYPE_NAMES],
      },
    ],
  },
  {
    code: 'CAT-09',
    name: 'Recharge & Bill Payment',
    description: 'Mobile, DTH, WBSEDCL/CESC electricity, water, gas, LPG, broadband, FASTag & EMI bills.',
    expectedDays: 1,
    subcategories: [
      {
        name: 'Mobile & DTH Recharge',
        description: 'Prepaid, postpaid mobile recharges and DTH recharge services.',
        services: sliceNames('RECHARGE-BILL', 0, 4),
      },
      {
        name: 'Electricity & Utility Bills',
        description: 'WBSEDCL, CESC, water, piped gas, LPG, broadband, landline & FASTag.',
        services: sliceNames('RECHARGE-BILL', 4, 13),
      },
      {
        name: 'Insurance, Loan & Card Bills',
        description: 'Insurance premiums, loan EMI, credit card bills & miscellaneous utilities.',
        services: sliceNames('RECHARGE-BILL', 13),
      },
    ],
  },
  {
    code: 'CAT-10',
    name: 'Travel & Ticket Booking',
    description: 'Train, bus, flight, hotel booking assistance and authorized IRCTC support.',
    expectedDays: 1,
    subcategories: [
      {
        name: 'Train & IRCTC Services',
        description: 'Train booking, PNR check, seat availability, timetable, cancellation & IRCTC.',
        services: [
          ...sliceNames('TRAVEL-TICKET', 0, 5),
          ...sliceNames('TRAVEL-TICKET', 10, 11),
        ],
      },
      {
        name: 'Bus, Flight, Hotel & Travel Docs',
        description: 'Bus/flight tickets, flight status, hotel & tour packages, itinerary printing.',
        services: [
          ...sliceNames('TRAVEL-TICKET', 5, 10),
          ...sliceNames('TRAVEL-TICKET', 11),
        ],
      },
    ],
  },
  {
    code: 'CAT-11',
    name: 'Business & Tax Services',
    description: 'Udyam MSME, GST, ITR, PAN/TAN, Trade Licence, FSSAI, DSC & business documentation.',
    expectedDays: 5,
    subcategories: [
      {
        name: 'Udyam MSME & Business Licences',
        description: 'Udyam registration/download, Trade licence, Shop Act, FSSAI & DSC.',
        services: [
          ...sliceNames('BUSINESS-TAX', 0, 3),
          ...sliceNames('BUSINESS-TAX', 10, 15),
        ],
      },
      {
        name: 'GST & Income Tax Services',
        description: 'GST registration, returns, downloads, ITR, PAN/TAN & tax payments.',
        services: [
          ...sliceNames('BUSINESS-TAX', 3, 10),
          ...sliceNames('BUSINESS-TAX', 19),
        ],
      },
      {
        name: 'Business Documentation & Invoicing',
        description: 'Partnership deed typing, project reports, invoice creation & business printing.',
        services: sliceNames('BUSINESS-TAX', 15, 19),
      },
    ],
  },
  {
    code: 'CAT-12',
    name: 'Banking & Financial Services',
    description: 'Bank account opening, KYC, authorized AEPS/Micro ATM, DBT seeding, loans & insurance.',
    expectedDays: 2,
    serviceInstructions: 'AEPS and Micro ATM transactions are strictly operated via authorized banking correspondents.',
    subcategories: [
      {
        name: 'Account Opening, KYC & Statements',
        description: 'Savings & Jan Dhan accounts, KYC updates, passbook printing & mini statements.',
        services: sliceNames('BANKING-FINANCE', 0, 8),
      },
      {
        name: 'Transfers, AEPS & DBT Mapping',
        description: 'NEFT/RTGS/IMPS, authorized AEPS/Micro ATM, bank seeding & DBT status.',
        services: sliceNames('BANKING-FINANCE', 8, 15),
      },
      {
        name: 'Loans, Insurance & Financial Grievances',
        description: 'Personal/business/agri loan assistance, insurance, pension & financial complaints.',
        services: sliceNames('BANKING-FINANCE', 15),
      },
    ],
  },
  {
    code: 'CAT-13',
    name: 'Labour & Employment Services',
    description: 'e-Shram, Labour Card, Construction Worker, MGNREGA, EPFO UAN & ESIC services.',
    expectedDays: 4,
    subcategories: [
      {
        name: 'e-Shram & Labour Cards',
        description: 'e-Shram registration/download, Labour card applications, renewal & welfare schemes.',
        services: sliceNames('LABOUR-EMPLOYMENT', 0, 8),
      },
      {
        name: 'Employment & MGNREGA',
        description: 'Employment exchange, job seeker registration, job card & MGNREGA work status.',
        services: sliceNames('LABOUR-EMPLOYMENT', 8, 13),
      },
      {
        name: 'EPFO & ESIC Services',
        description: 'PF balance check, UAN assistance, PF withdrawal, ESIC card & labour grievances.',
        services: sliceNames('LABOUR-EMPLOYMENT', 13),
      },
    ],
  },
  {
    code: 'CAT-14',
    name: 'Police, Legal & Safety Services',
    description: 'Police complaints, FIR/GD assistance, verification, affidavits, agreements & e-Courts.',
    expectedDays: 3,
    subcategories: [
      {
        name: 'Police Complaints, GD & Verification',
        description: 'Police/lost mobile/document complaints, GD, character & tenant verification.',
        services: sliceNames('POLICE-LEGAL', 0, 10),
      },
      {
        name: 'Legal Drafting & Affidavits',
        description: 'Legal notices, affidavits, agreements, rent agreements & general drafting.',
        services: sliceNames('POLICE-LEGAL', 10, 15),
      },
      {
        name: 'Courts, Legal Aid & Safety',
        description: 'Court case status, e-Courts, legal aid, women safety & emergency contact info.',
        services: sliceNames('POLICE-LEGAL', 15),
      },
    ],
  },
  {
    code: 'CAT-15',
    name: 'Health & Medical Services',
    description: 'Hospital appointments, ABHA Health ID, health record linking & scheme guidance.',
    expectedDays: 2,
    subcategories: [
      {
        name: 'Hospital & Appointments',
        description: 'Hospital & doctor appointments, blood group directory & medical report printing/scanning.',
        services: sliceNames('HEALTH-MEDICAL', 0, 7),
      },
      {
        name: 'ABHA Health ID & Records',
        description: 'ABHA ID creation, card download/print & digital health record linking.',
        services: sliceNames('HEALTH-MEDICAL', 7, 12),
      },
      {
        name: 'Health Schemes & Grievances',
        description: 'Ayushman Bharat, MMSBY navigation, eligibility, insurance & hospital grievances.',
        services: sliceNames('HEALTH-MEDICAL', 12),
      },
    ],
  },
  {
    code: 'CAT-16',
    name: 'Online Document & Certificate Download',
    description: 'Official downloads for Aadhaar, PAN, EPIC, Ration, Certificates, Porcha, DL/RC & DigiLocker.',
    expectedDays: 1,
    subcategories: [
      {
        name: 'Identity & Ration Card Downloads',
        description: 'Aadhaar, PAN, Voter ID and Digital Ration Card downloads.',
        services: sliceNames('DOC-DOWNLOAD', 0, 4),
      },
      {
        name: 'Certificates & Land Record Downloads',
        description: 'Birth, death, caste, income, domicile, EWS, marriage & Khatian/Porcha downloads.',
        services: sliceNames('DOC-DOWNLOAD', 4, 15),
      },
      {
        name: 'Transport, Health, Labour & DigiLocker Downloads',
        description: 'DL/RC, Ayushman, ABHA, e-Shram, Labour, scholarship, marksheet & DigiLocker.',
        services: sliceNames('DOC-DOWNLOAD', 15),
      },
    ],
  },
  {
    code: 'CAT-17',
    name: 'Other Online & Citizen Services',
    description: 'DigiLocker, UMANG, portal registration, online appointments & general citizen assistance.',
    expectedDays: 2,
    subcategories: [
      {
        name: 'Digital Portals & Account Access',
        description: 'DigiLocker, UMANG app, govt portal registration, mobile/email update assistance.',
        services: sliceNames('CITIZEN-OTHER', 0, 6),
      },
      {
        name: 'General Citizen Applications & Tracking',
        description: 'Document verification, govt application tracking, appointments & online payments.',
        services: sliceNames('CITIZEN-OTHER', 6),
      },
    ],
  },
  {
    code: 'CAT-18',
    name: 'NPCI & Digital Payment Services',
    description: 'Aadhaar Seeding/Mapper, UPI, BHIM & FASTag, NACH/APB/DBT & NPCI Dispute tracking.',
    expectedDays: 2,
    serviceInstructions: 'NPCI-related mapper/payment actions must be routed through the relevant bank, PSP, or authorized official channel.',
    subcategories: [
      {
        name: 'Aadhaar Seeding & NPCI Mapper',
        description: 'Seeding status, bank mapping, DBT status, de-seeding & mapping complaints.',
        services: getRawItems('NPCI-PAYMENTS')
          .filter((i) => i.subGroup === 'Aadhaar Seeding & NPCI Mapper')
          .map((i) => i.name),
      },
      {
        name: 'UPI Services',
        description: 'UPI registration, PIN guidance, failed/pending transactions, AutoPay & fraud reporting.',
        services: getRawItems('NPCI-PAYMENTS')
          .filter((i) => i.subGroup === 'UPI Services')
          .map((i) => i.name),
      },
      {
        name: 'BHIM & FASTag',
        description: 'BHIM support, FASTag status, recharge, blacklist, double deduction & closure.',
        services: getRawItems('NPCI-PAYMENTS')
          .filter((i) => i.subGroup === 'BHIM & FASTag')
          .map((i) => i.name),
      },
      {
        name: 'NACH / APB / DBT',
        description: 'NACH mandate management, APB, subsidy/scholarship/pension/LPG DBT complaints.',
        services: getRawItems('NPCI-PAYMENTS')
          .filter((i) => i.subGroup === 'NACH / APB / DBT')
          .map((i) => i.name),
      },
      {
        name: 'NPCI Grievance',
        description: 'UPI, Aadhaar seeding, FASTag & digital payment dispute tracking and DigiSaathi.',
        services: getRawItems('NPCI-PAYMENTS')
          .filter((i) => i.subGroup === 'NPCI Grievance')
          .map((i) => i.name),
      },
    ],
  },
  {
    code: 'CAT-19',
    name: 'Cyber Crime Cell & Online Fraud Services',
    description: 'National Cyber Crime Portal, Financial Fraud, Social Media, Mobile/Email, Women & Child Safety & Cyber Police.',
    expectedDays: 1,
    serviceInstructions: 'Emergency Notice: For financial cyber fraud, immediately call Helpline 1930 and contact the bank while filing at https://cybercrime.gov.in/.',
    subcategories: [
      {
        name: 'National Cyber Crime Portal',
        description: 'Portal registration, complaint filing, acknowledgement check & follow-up assistance.',
        services: dedupeCyberItems('National Cyber Crime Portal'),
      },
      {
        name: 'Financial Cyber Fraud',
        description: 'UPI, GPay, PhonePe, Paytm, bank/ATM/card, OTP, phishing, QR & loan app fraud.',
        services: dedupeCyberItems('Financial Cyber Fraud'),
      },
      {
        name: 'Social Media & Account Hacking',
        description: 'Facebook, Instagram, WhatsApp, Telegram hacking, impersonation, blackmail & defamation.',
        services: dedupeCyberItems('Social Media & Account Hacking'),
      },
      {
        name: 'Mobile, Email & E-commerce',
        description: 'Email hacking, SIM fraud, fake websites, identity theft & e-commerce disputes.',
        services: dedupeCyberItems('Mobile, Email & E-commerce'),
      },
      {
        name: 'Women & Child Cyber Safety',
        description: 'Online harassment, child online safety & cyber sexual harassment complaints.',
        services: dedupeCyberItems('Women & Child Cyber Safety'),
      },
      {
        name: 'Cyber Police & Emergency Assistance',
        description: 'Local/District Cyber Cell complaints, police station/SP drafting, FIR copy & bank disputes.',
        services: dedupeCyberItems('Cyber Police & Emergency Assistance'),
      },
    ],
  },
  {
    code: 'CAT-20',
    name: 'MMSBY Services',
    description: 'Dedicated Mukhyamantri Swasthya Bima Yojana (MMSBY) eligibility, e-KYC, card print, hospital info & grievance.',
    expectedDays: 3,
    serviceInstructions: 'MMSBY and Swasthya Sathi are separate schemes; verify official scheme eligibility and portal before processing.',
    subcategories: [
      {
        name: 'Eligibility & e-KYC',
        description: 'Beneficiary eligibility, new registration, Aadhaar e-KYC, OTP & family verification.',
        services: sliceNames('MMSBY-HEALTH', 0, 7),
      },
      {
        name: 'Corrections & Verification',
        description: 'Aadhaar, name, DOB, gender, mobile updates & ration card verification.',
        services: sliceNames('MMSBY-HEALTH', 7, 13),
      },
      {
        name: 'Card Download & Printing',
        description: 'Application status, MMSBY beneficiary card download, print & duplicate card.',
        services: sliceNames('MMSBY-HEALTH', 13, 17),
      },
      {
        name: 'Hospitals, Treatment & Grievances',
        description: 'Empanelled hospitals, cashless benefits, hospital & pending e-KYC grievances.',
        services: sliceNames('MMSBY-HEALTH', 17),
      },
    ],
  },
  {
    code: 'CAT-21',
    name: 'Ayushman Bharat PM-JAY Services',
    description: 'Dedicated PM-JAY eligibility, Aadhaar/biometric e-KYC, card download, hospital search & grievance.',
    expectedDays: 2,
    serviceInstructions: 'Only officially supported PM-JAY authentication methods (OTP, Face Auth, Biometric/IRIS) are permitted.',
    subcategories: [
      {
        name: 'Eligibility, Registration & e-KYC',
        description: 'PM-JAY eligibility check, Aadhaar OTP/Face/Biometric/IRIS e-KYC & Aadhaar linking.',
        services: RAW_PMJAY_SERVICES.slice(0, 10),
      },
      {
        name: 'Family Details & Corrections',
        description: 'Family member search/addition, beneficiary verification & demographic corrections.',
        services: RAW_PMJAY_SERVICES.slice(10, 17),
      },
      {
        name: 'Ayushman Card Download & Print',
        description: 'Ayushman Card download, PDF, print, duplicate & family member card download.',
        services: RAW_PMJAY_SERVICES.slice(17, 22),
      },
      {
        name: 'Hospitals & Grievances',
        description: 'Hospital search, empanelled info, cashless benefits, rejection & PM-JAY grievances.',
        services: RAW_PMJAY_SERVICES.slice(22),
      },
    ],
  },
];

export const AGRICULTURE_CATEGORY_CODE = 'CAT-22';
export const OLD_AGRICULTURE_INSTRUCTIONS =
  'Verify farmer identity, land record (Khatian/Porcha/Dag), and Aadhaar-seeded bank details before submitting agricultural portal applications.';
export const AGRICULTURE_SERVICE_INSTRUCTIONS =
  'Verify farmer identity and land record documents (Village / Block, Mouza, J.L. No, Khatian / Porcha, and Dag details) before submitting agricultural portal applications. Only review the optional Bank Passbook Front Page Copy when uploaded by the applicant.';

const REMOVED_FARMER_FIELD_KEYS = new Set<string>(['land_khatian_dag', 'bank_account_ifsc']);
const SEPARATED_LAND_FIELD_KEYS = new Set<string>(['mouza', 'jlNo', 'khatian', 'dagDetails']);

export function buildSeparatedFarmerLandFields(options?: {
  requireCoreLand?: boolean;
  startOrder?: number;
}): SeedFormFieldDef[] {
  const requireCoreLand = Boolean(options?.requireCoreLand);
  const startOrder = options?.startOrder ?? 1;
  return [
    {
      fieldKey: 'mouza',
      label: 'Mouza',
      fieldType: 'short_text',
      required: requireCoreLand,
      displayOrder: startOrder,
      colSpan: 2,
      enabled: true,
    },
    {
      fieldKey: 'jlNo',
      label: 'J.L. No',
      fieldType: 'short_text',
      required: false,
      displayOrder: startOrder + 1,
      colSpan: 1,
      enabled: true,
    },
    {
      fieldKey: 'khatian',
      label: 'Khatian',
      fieldType: 'short_text',
      required: requireCoreLand,
      displayOrder: startOrder + 2,
      colSpan: 1,
      enabled: true,
    },
    {
      fieldKey: 'dagDetails',
      label: 'Dag Details',
      fieldType: 'long_text',
      required: requireCoreLand,
      displayOrder: startOrder + 3,
      colSpan: 2,
      enabled: true,
    },
  ];
}

export function buildStandardizedCat22FormFields<T extends SeedFormFieldDef>(
  existingFields?: T[],
  options?: { requireCoreLand?: boolean }
): T[] {
  const requireCoreLand = Boolean(options?.requireCoreLand);
  const baseFields: T[] =
    Array.isArray(existingFields) && existingFields.length > 0
      ? existingFields
      : ([
          {
            fieldKey: 'applicant_name',
            label: 'Applicant Full Name',
            fieldType: 'short_text',
            required: true,
            displayOrder: 1,
            colSpan: 2,
            enabled: true,
          },
          {
            fieldKey: 'applicant_mobile',
            label: 'Mobile Number',
            fieldType: 'mobile',
            required: true,
            displayOrder: 2,
            colSpan: 2,
            enabled: true,
          },
          {
            fieldKey: 'service_notes',
            label: 'Service Request Notes / Details',
            fieldType: 'long_text',
            required: false,
            displayOrder: 3,
            colSpan: 2,
            enabled: true,
          },
        ] as T[]);

  const orderedSorted = [...baseFields].sort(
    (a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)
  );
  const seenKeys = new Set<string>();
  const keptBeforeNotes: T[] = [];
  let notesField: T | null = null;
  let hasVillageField = false;

  for (const field of orderedSorted) {
    if (
      REMOVED_FARMER_FIELD_KEYS.has(field.fieldKey) ||
      SEPARATED_LAND_FIELD_KEYS.has(field.fieldKey) ||
      seenKeys.has(field.fieldKey)
    ) {
      continue;
    }
    seenKeys.add(field.fieldKey);
    if (field.fieldKey === 'village_mouza_block') {
      hasVillageField = true;
      keptBeforeNotes.push({
        ...field,
        label: 'Village / Block',
        colSpan: field.colSpan ?? 2,
      });
    } else if (field.fieldKey === 'service_notes') {
      notesField = {
        ...field,
        colSpan: field.colSpan ?? 2,
      };
    } else {
      keptBeforeNotes.push({
        ...field,
        colSpan: field.colSpan ?? 2,
      });
    }
  }

  if (!hasVillageField) {
    keptBeforeNotes.push({
      fieldKey: 'village_mouza_block',
      label: 'Village / Block',
      fieldType: 'address',
      required: false,
      displayOrder: keptBeforeNotes.length + 1,
      colSpan: 2,
      enabled: true,
    } as T);
  }

  const landFields = buildSeparatedFarmerLandFields({ requireCoreLand }) as T[];
  const combined: T[] = [...keptBeforeNotes, ...landFields];
  if (notesField) {
    combined.push(notesField);
  }

  return combined.map((field, index) => ({
    ...field,
    displayOrder: index + 1,
  }));
}

export {
  ADDITIVE_PAN_TAX_SERVICE_NAMES,
  BUSINESS_TAX_CATEGORY_CODE,
  GST_INCOME_TAX_SUBCATEGORY_NAME,
};

export const MAX_SEEDED_SERVICE_NUM = 653;

export const RETIRED_SEED_SERVICE_CODES = new Set<string>([
  // Duplicates (10)
  'MC2627SRV-365',
  'MC2627SRV-503',
  'MC2627SRV-590',
  'MC2627SRV-460',
  'MC2627SRV-112',
  'MC2627SRV-324',
  'MC2627SRV-294',
  'MC2627SRV-450',
  'MC2627SRV-181',
  'MC2627SRV-438',
  // Others (11)
  'MC2627SRV-002',
  'MC2627SRV-009',
  'MC2627SRV-010',
  'MC2627SRV-011',
  'MC2627SRV-013',
  'MC2627SRV-014',
  'MC2627SRV-015',
  'MC2627SRV-016',
  'MC2627SRV-017',
  'MC2627SRV-018',
  'MC2627SRV-035',
]);

export const RETIRED_SEED_SERVICE_IDS = new Set<string>(
  Array.from(RETIRED_SEED_SERVICE_CODES).map((code) => {
    const num = code.replace('MC2627SRV-', '');
    return `MCS-2026-27-${num.padStart(6, '0')}`;
  })
);

export const RETIRED_SEED_SUBCATEGORY_CODES = new Set<string>([
  'SUB-02-02',
  'SUB-16-01',
]);

export const CATALOG_CATEGORIES_21: SeedCategoryDef[] = [];
export const CATALOG_SUBCATEGORIES: SeedSubcategoryDef[] = [];
export const CATALOG_SERVICES_675: SeedServiceDef[] = [];

(() => {
  let subSeq = 1;
  let srvSeq = 1;
  const seenNormalizedNames = new Set<string>();

  RAW_21_CATEGORIES.forEach((rawCat, catIdx) => {
    const categoryId = catIdx + 1;
    const categoryDef: SeedCategoryDef = {
      id: categoryId,
      code: rawCat.code,
      name: rawCat.name,
      description: rawCat.description,
      displayOrder: categoryId,
    };
    CATALOG_CATEGORIES_21.push(categoryDef);

    rawCat.subcategories.forEach((rawSub, subIdx) => {
      const subcategoryId = subSeq++;
      const subcategoryCode = `SUB-${String(categoryId).padStart(2, '0')}-${String(subIdx + 1).padStart(2, '0')}`;
      const subDef: SeedSubcategoryDef = {
        id: subcategoryId,
        code: subcategoryCode,
        categoryId,
        categoryCode: rawCat.code,
        categoryName: rawCat.name,
        name: rawSub.name,
        description: rawSub.description,
        displayOrder: subIdx + 1,
      };
      CATALOG_SUBCATEGORIES.push(subDef);

      rawSub.services.forEach((serviceName) => {
        const normKey = normalizeServiceName(serviceName);
        if (!normKey || seenNormalizedNames.has(normKey)) {
          return;
        }
        seenNormalizedNames.add(normKey);

        const orderNum = srvSeq++;
        const serviceId = `MCS-2026-27-${String(orderNum).padStart(6, '0')}`;
        const serviceCode = `MC2627SRV-${String(orderNum).padStart(3, '0')}`;
        const pvcTypeMap = subcategoryCode === 'SUB-08-03' ? buildInitialPvcCardTypeNameMap() : null;
        const pvcCardTypeId = pvcTypeMap?.get(normalizePvcCardTypeName(serviceName));
        CATALOG_SERVICES_675.push({
          id: orderNum,
          serviceId,
          serviceCode,
          name: serviceName,
          categoryId,
          categoryCode: rawCat.code,
          categoryName: rawCat.name,
          subcategoryId,
          subcategoryCode,
          subcategoryName: rawSub.name,
          description: `${rawCat.name} · ${rawSub.name} — ${serviceName}`,
          displayOrder: orderNum,
          expectedDays: rawCat.expectedDays ?? 3,
          ...(pvcCardTypeId ? { pvcCardTypeId } : {}),
          requiredDocuments: [
            {
              docKey: 'applicant_id_proof',
              label: 'Applicant ID Proof (Masked Aadhaar / Voter ID / PAN)',
              category: 'Identity Proof',
              required: true,
            },
          ],
          serviceInstructions:
            rawCat.serviceInstructions ||
            'MUN COMPUTER provides private filing & digital assistance; statutory outcomes are governed by respective authorities.',
        });
      });
    });
  });

  // Category 22: Agriculture & Farmer Services
  // Existing agriculture services keep their 100% identical original serviceId/serviceCode while moving to CAT-22.
  const agriCatId = CATALOG_CATEGORIES_21.length + 1; // 22
  const agriCatName = 'Agriculture & Farmer Services';
  const agriInstructions = AGRICULTURE_SERVICE_INSTRUCTIONS;
  CATALOG_CATEGORIES_21.push({
    id: agriCatId,
    code: AGRICULTURE_CATEGORY_CODE,
    name: agriCatName,
    description:
      'Farmer ID cards, Krishak Bandhu, PM-KISAN, Bangla Shasya Bima, Kisan Credit Card (KCC), Soil Health Card, Seed & Fertilizer assistance, and agricultural land support.',
    displayOrder: agriCatId,
  });

  const agriSubSpecs: Array<{
    name: string;
    description: string;
  }> = [
    {
      name: 'Farmer ID & Registry Services',
      description: 'Farmer ID card creation, correction/update & farmer registry assistance.',
    },
    {
      name: 'Farmer Welfare & Benefit Schemes',
      description: 'Krishak Bandhu, PM-KISAN registration, e-KYC, beneficiary status & corrections.',
    },
    {
      name: 'Crop Insurance & Agricultural Credit',
      description: 'Bangla Shasya Bima, PM Fasal Bima Yojana, Kisan Credit Card (KCC) & crop loss claims.',
    },
    {
      name: 'Soil, Seed, Fertilizer & Land Support',
      description: 'Soil Health Card, seed & fertilizer subsidy assistance and agricultural land/khatian support.',
    },
  ];

  const agriSubs: SeedSubcategoryDef[] = agriSubSpecs.map((spec, idx) => {
    const subcategoryId = subSeq++;
    const subcategoryCode = `SUB-${String(agriCatId).padStart(2, '0')}-${String(idx + 1).padStart(2, '0')}`;
    const subDef: SeedSubcategoryDef = {
      id: subcategoryId,
      code: subcategoryCode,
      categoryId: agriCatId,
      categoryCode: AGRICULTURE_CATEGORY_CODE,
      categoryName: agriCatName,
      name: spec.name,
      description: spec.description,
      displayOrder: idx + 1,
    };
    CATALOG_SUBCATEGORIES.push(subDef);
    return subDef;
  });

  const rehomeTargetByNormName = new Map<string, SeedSubcategoryDef>([
    ['krishak registration assistance', agriSubs[0]],
    ['krishak bandhu', agriSubs[1]],
    ['farmer benefit status check', agriSubs[1]],
    ['pm-kisan registration', agriSubs[1]],
    ['pm-kisan e-kyc assistance', agriSubs[1]],
    ['pm-kisan beneficiary status', agriSubs[1]],
    ['pm-kisan correction', agriSubs[1]],
    ['bangla shasya bima', agriSubs[2]],
    ['pm fasal bima yojana', agriSubs[2]],
  ]);

  for (const svc of CATALOG_SERVICES_675) {
    const targetSub = rehomeTargetByNormName.get(normalizeServiceName(svc.name));
    if (!targetSub) continue;
    svc.categoryId = agriCatId;
    svc.categoryCode = AGRICULTURE_CATEGORY_CODE;
    svc.categoryName = agriCatName;
    svc.subcategoryId = targetSub.id;
    svc.subcategoryCode = targetSub.code;
    svc.subcategoryName = targetSub.name;
    svc.description = `${agriCatName} · ${targetSub.name} — ${svc.name}`;
    svc.expectedDays = 5;
    svc.serviceInstructions = agriInstructions;
  }

  const farmerIdFormFields: SeedFormFieldDef[] = [
    {
      fieldKey: 'applicant_name',
      label: 'Farmer Name',
      fieldType: 'short_text',
      required: true,
      displayOrder: 1,
      colSpan: 2,
      enabled: true,
    },
    {
      fieldKey: 'father_or_husband_name',
      label: 'Father / Husband Name',
      fieldType: 'short_text',
      required: true,
      displayOrder: 2,
      colSpan: 2,
      enabled: true,
    },
    {
      fieldKey: 'applicant_mobile',
      label: 'Mobile Number',
      fieldType: 'mobile',
      required: true,
      displayOrder: 3,
      colSpan: 2,
      enabled: true,
    },
    {
      fieldKey: 'aadhaar_number',
      label: 'Aadhaar Number (Masked)',
      fieldType: 'aadhaar',
      required: true,
      displayOrder: 4,
      colSpan: 2,
      enabled: true,
    },
    {
      fieldKey: 'village_mouza_block',
      label: 'Village / Block',
      fieldType: 'address',
      required: true,
      displayOrder: 5,
      colSpan: 2,
      enabled: true,
    },
    ...buildSeparatedFarmerLandFields({ requireCoreLand: true, startOrder: 6 }),
    {
      fieldKey: 'service_notes',
      label: 'Service Request Notes / Details',
      fieldType: 'long_text',
      required: false,
      displayOrder: 10,
      colSpan: 2,
      enabled: true,
    },
  ];

  const farmerIdRequiredDocs: SeedServiceDef['requiredDocuments'] = [
    {
      docKey: 'applicant_id_proof',
      label: 'Aadhaar / Government ID Proof (Masked)',
      category: 'Identity Proof',
      required: true,
    },
    {
      docKey: 'land_khatian_porcha',
      label: 'Land Record / Khatian / Porcha Copy',
      category: 'Land Document',
      required: true,
    },
    {
      docKey: 'bank_passbook_copy',
      label: 'Bank Passbook Front Page Copy',
      category: 'Bank Proof',
      required: false,
    },
    {
      docKey: 'farmer_passport_photo',
      label: 'Farmer Passport Size Photograph',
      category: 'Photograph',
      required: true,
    },
  ];

  const agriDefaultDocs: SeedServiceDef['requiredDocuments'] = [
    {
      docKey: 'applicant_id_proof',
      label: 'Aadhaar / Government ID Proof (Masked)',
      category: 'Identity Proof',
      required: true,
    },
    {
      docKey: 'land_khatian_porcha',
      label: 'Land Record / Khatian / Porcha Copy',
      category: 'Land Document',
      required: true,
    },
  ];

  const newAgricultureServices: Array<{
    name: string;
    sub: SeedSubcategoryDef;
    expectedDays?: number;
    requiredDocuments?: SeedServiceDef['requiredDocuments'];
    formFields?: SeedFormFieldDef[];
  }> = [
    {
      name: 'Farmer ID Card Creation',
      sub: agriSubs[0],
      expectedDays: 5,
      requiredDocuments: farmerIdRequiredDocs,
      formFields: farmerIdFormFields,
    },
    {
      name: 'Farmer ID Card Correction / Update',
      sub: agriSubs[0],
      expectedDays: 5,
      requiredDocuments: farmerIdRequiredDocs,
    },
    {
      name: 'Soil Health Card Application',
      sub: agriSubs[3],
      expectedDays: 7,
      requiredDocuments: agriDefaultDocs,
    },
    {
      name: 'Kisan Credit Card (KCC) Assistance',
      sub: agriSubs[2],
      expectedDays: 7,
      requiredDocuments: farmerIdRequiredDocs,
    },
    {
      name: 'Seed & Fertilizer Subsidy / Input Assistance',
      sub: agriSubs[3],
      expectedDays: 5,
      requiredDocuments: agriDefaultDocs,
    },
    {
      name: 'Crop Loss & Agricultural Compensation Claim Assistance',
      sub: agriSubs[2],
      expectedDays: 7,
      requiredDocuments: agriDefaultDocs,
    },
    {
      name: 'Agricultural Land & Khatian Record Support',
      sub: agriSubs[3],
      expectedDays: 5,
      requiredDocuments: agriDefaultDocs,
    },
  ];

  for (const spec of newAgricultureServices) {
    const normKey = normalizeServiceName(spec.name);
    if (!normKey || seenNormalizedNames.has(normKey)) {
      continue;
    }
    seenNormalizedNames.add(normKey);
    const orderNum = srvSeq++;
    const serviceId = `MCS-2026-27-${String(orderNum).padStart(6, '0')}`;
    const serviceCode = `MC2627SRV-${String(orderNum).padStart(3, '0')}`;
    CATALOG_SERVICES_675.push({
      id: orderNum,
      serviceId,
      serviceCode,
      name: spec.name,
      categoryId: agriCatId,
      categoryCode: AGRICULTURE_CATEGORY_CODE,
      categoryName: agriCatName,
      subcategoryId: spec.sub.id,
      subcategoryCode: spec.sub.code,
      subcategoryName: spec.sub.name,
      description: `${agriCatName} · ${spec.sub.name} — ${spec.name}`,
      displayOrder: orderNum,
      expectedDays: spec.expectedDays ?? 5,
      requiredDocuments: spec.requiredDocuments ?? agriDefaultDocs,
      formFields: spec.formFields ?? buildStandardizedCat22FormFields(),
      serviceInstructions: agriInstructions,
    });
  }

  for (const svc of CATALOG_SERVICES_675) {
    if (svc.categoryCode !== AGRICULTURE_CATEGORY_CODE) continue;
    if (svc.serviceId === 'MCS-2026-27-000641') continue;
    svc.formFields = buildStandardizedCat22FormFields(svc.formFields, {
      requireCoreLand: false,
    });
  }

  const businessTaxCat = CATALOG_CATEGORIES_21.find(
    (c) => c.code === BUSINESS_TAX_CATEGORY_CODE
  );
  const gstTaxSub = businessTaxCat
    ? CATALOG_SUBCATEGORIES.find(
        (sc) =>
          sc.categoryId === businessTaxCat.id &&
          sc.name === GST_INCOME_TAX_SUBCATEGORY_NAME
      )
    : undefined;

  if (businessTaxCat && gstTaxSub) {
    for (const panServiceName of ADDITIVE_PAN_TAX_SERVICE_NAMES) {
      const normKey = normalizeServiceName(panServiceName);
      if (!normKey || seenNormalizedNames.has(normKey)) {
        continue;
      }
      seenNormalizedNames.add(normKey);
      const orderNum = srvSeq++;
      const serviceId = `MCS-2026-27-${String(orderNum).padStart(6, '0')}`;
      const serviceCode = `MC2627SRV-${String(orderNum).padStart(3, '0')}`;
      CATALOG_SERVICES_675.push({
        id: orderNum,
        serviceId,
        serviceCode,
        name: panServiceName,
        categoryId: businessTaxCat.id,
        categoryCode: businessTaxCat.code,
        categoryName: businessTaxCat.name,
        subcategoryId: gstTaxSub.id,
        subcategoryCode: gstTaxSub.code,
        subcategoryName: gstTaxSub.name,
        description: `${businessTaxCat.name} · ${gstTaxSub.name} — ${panServiceName}`,
        displayOrder: orderNum,
        expectedDays: 5,
        requiredDocuments: [
          {
            docKey: 'applicant_id_proof',
            label: 'Applicant ID Proof (Masked Aadhaar / Voter ID / PAN)',
            category: 'Identity Proof',
            required: true,
          },
        ],
        serviceInstructions:
          'Verify applicant identity, masked Aadhaar / existing PAN details, and consent before submitting PAN card assistance.',
      });
    }
  }

  // =========================================================================
  // Catalog Seed Update (Immutable IDs MC2627SRV-001..653; next new ID = 654)
  // =========================================================================

  // 1) Remove 21 retired services (10 duplicates + 11 others) while keeping their IDs unused
  const retainedServices = CATALOG_SERVICES_675.filter(
    (svc) => !RETIRED_SEED_SERVICE_CODES.has(svc.serviceCode)
  );
  CATALOG_SERVICES_675.length = 0;
  CATALOG_SERVICES_675.push(...retainedServices);

  // 2) Rename 5 existing services (same ID/code, updated name & description)
  const renamesByCode = new Map<string, string>([
    ['MC2627SRV-001', 'Annapurna Yojana'],
    ['MC2627SRV-054', 'Aadhaar PVC Card Order'],
    ['MC2627SRV-272', 'Lamination – A4 Size'],
    ['MC2627SRV-273', 'Passport Size Photo 3 Copy'],
    ['MC2627SRV-274', 'Stamp Size Photo 3 Copy'],
  ]);
  for (const svc of CATALOG_SERVICES_675) {
    const newName = renamesByCode.get(svc.serviceCode);
    if (!newName) continue;
    svc.name = newName;
    svc.description = `${svc.categoryName} · ${svc.subcategoryName} — ${newName}`;
  }

  // 3) Add 4 new services in CAT-07 (MC2627SRV-650..653)
  const cat07 = CATALOG_CATEGORIES_21.find((c) => c.code === 'CAT-07');
  const sub0701 = CATALOG_SUBCATEGORIES.find((sc) => sc.code === 'SUB-07-01');
  const sub0702 = CATALOG_SUBCATEGORIES.find((sc) => sc.code === 'SUB-07-02');
  const cat07Instructions =
    'MUN COMPUTER provides private filing & digital assistance; statutory outcomes are governed by respective authorities.';

  if (cat07 && sub0701 && sub0702) {
    const newCat07Specs: Array<{
      num: number;
      name: string;
      sub: SeedSubcategoryDef;
      anchorCode: string;
      anchorOffset: number;
    }> = [
      {
        num: 650,
        name: 'Lamination – Aadhaar Card Size',
        sub: sub0701,
        anchorCode: 'MC2627SRV-272',
        anchorOffset: 1,
      },
      {
        num: 651,
        name: 'Lamination – PVC Card Size',
        sub: sub0701,
        anchorCode: 'MC2627SRV-272',
        anchorOffset: 2,
      },
      {
        num: 652,
        name: 'Passport Size Photo 6 Copy',
        sub: sub0702,
        anchorCode: 'MC2627SRV-274',
        anchorOffset: 1,
      },
      {
        num: 653,
        name: 'Stamp Size Photo 6 Copy',
        sub: sub0702,
        anchorCode: 'MC2627SRV-274',
        anchorOffset: 2,
      },
    ];

    for (const spec of newCat07Specs) {
      const serviceId = `MCS-2026-27-${String(spec.num).padStart(6, '0')}`;
      const serviceCode = `MC2627SRV-${String(spec.num).padStart(3, '0')}`;
      const newSvc: SeedServiceDef = {
        id: spec.num,
        serviceId,
        serviceCode,
        name: spec.name,
        categoryId: cat07.id,
        categoryCode: cat07.code,
        categoryName: cat07.name,
        subcategoryId: spec.sub.id,
        subcategoryCode: spec.sub.code,
        subcategoryName: spec.sub.name,
        description: `${cat07.name} · ${spec.sub.name} — ${spec.name}`,
        displayOrder: spec.num,
        expectedDays: 1,
        requiredDocuments: [
          {
            docKey: 'applicant_id_proof',
            label: 'Applicant ID Proof (Masked Aadhaar / Voter ID / PAN)',
            category: 'Identity Proof',
            required: true,
          },
        ],
        serviceInstructions: cat07Instructions,
      };
      CATALOG_SERVICES_675.push(newSvc);
    }
    srvSeq = Math.max(srvSeq, MAX_SEEDED_SERVICE_NUM + 1);
  }

  // 4) Move 7 PAN services to new SUB-11-04 "PAN Card Services" under CAT-11 in exact order
  if (businessTaxCat) {
    const panSubId = subSeq++;
    const panSub: SeedSubcategoryDef = {
      id: panSubId,
      code: 'SUB-11-04',
      categoryId: businessTaxCat.id,
      categoryCode: businessTaxCat.code,
      categoryName: businessTaxCat.name,
      name: 'PAN Card Services',
      description: 'New PAN, corrections, reprint, PAN find, e-PAN download & Aadhaar linking status.',
      displayOrder: 4,
    };
    const sub1103Idx = CATALOG_SUBCATEGORIES.findIndex((sc) => sc.code === 'SUB-11-03');
    if (sub1103Idx >= 0) {
      CATALOG_SUBCATEGORIES.splice(sub1103Idx + 1, 0, panSub);
    } else {
      CATALOG_SUBCATEGORIES.push(panSub);
    }

    const panMoveOrder = [
      'MC2627SRV-648',
      'MC2627SRV-649',
      'MC2627SRV-063',
      'MC2627SRV-064',
      'MC2627SRV-065',
      'MC2627SRV-066',
      'MC2627SRV-067',
    ];
    for (const code of panMoveOrder) {
      const svc = CATALOG_SERVICES_675.find((s) => s.serviceCode === code);
      if (!svc) continue;
      svc.categoryId = businessTaxCat.id;
      svc.categoryCode = businessTaxCat.code;
      svc.categoryName = businessTaxCat.name;
      svc.subcategoryId = panSub.id;
      svc.subcategoryCode = panSub.code;
      svc.subcategoryName = panSub.name;
      svc.description = `${businessTaxCat.name} · ${panSub.name} — ${svc.name}`;
    }
  }

  // 5) Remove empty subcategories (SUB-02-02 and SUB-16-01) without renumbering other subcategories
  const retainedSubs = CATALOG_SUBCATEGORIES.filter(
    (sc) => !RETIRED_SEED_SUBCATEGORY_CODES.has(sc.code)
  );
  CATALOG_SUBCATEGORIES.length = 0;
  CATALOG_SUBCATEGORIES.push(...retainedSubs);

  // 6) Order services strictly in category -> subcategory -> intra-subcategory order & set continuous S.No (1..632)
  const subOrderMap = new Map<string, number>();
  CATALOG_SUBCATEGORIES.forEach((sc, idx) => {
    subOrderMap.set(sc.code, idx);
  });

  const panExplicitRank = new Map<string, number>([
    ['MC2627SRV-648', 1],
    ['MC2627SRV-649', 2],
    ['MC2627SRV-063', 3],
    ['MC2627SRV-064', 4],
    ['MC2627SRV-065', 5],
    ['MC2627SRV-066', 6],
    ['MC2627SRV-067', 7],
  ]);

  const cat07ExplicitSortKey = new Map<string, number>([
    ['MC2627SRV-272', 272.0],
    ['MC2627SRV-650', 272.1],
    ['MC2627SRV-651', 272.2],
    ['MC2627SRV-274', 274.0],
    ['MC2627SRV-652', 274.1],
    ['MC2627SRV-653', 274.2],
  ]);

  const originalIndex = new Map<string, number>();
  CATALOG_SERVICES_675.forEach((svc, idx) => {
    originalIndex.set(svc.serviceCode, idx);
  });

  CATALOG_SERVICES_675.sort((a, b) => {
    if (a.categoryId !== b.categoryId) return a.categoryId - b.categoryId;
    const subIdxA = subOrderMap.get(a.subcategoryCode) ?? Number.MAX_SAFE_INTEGER;
    const subIdxB = subOrderMap.get(b.subcategoryCode) ?? Number.MAX_SAFE_INTEGER;
    if (subIdxA !== subIdxB) return subIdxA - subIdxB;

    if (a.subcategoryCode === 'SUB-11-04' && b.subcategoryCode === 'SUB-11-04') {
      return (
        (panExplicitRank.get(a.serviceCode) ?? Number.MAX_SAFE_INTEGER) -
        (panExplicitRank.get(b.serviceCode) ?? Number.MAX_SAFE_INTEGER)
      );
    }

    const keyA = cat07ExplicitSortKey.get(a.serviceCode) ?? a.id;
    const keyB = cat07ExplicitSortKey.get(b.serviceCode) ?? b.id;
    if (keyA !== keyB) return keyA - keyB;

    return (
      (originalIndex.get(a.serviceCode) ?? Number.MAX_SAFE_INTEGER) -
      (originalIndex.get(b.serviceCode) ?? Number.MAX_SAFE_INTEGER)
    );
  });

  CATALOG_SERVICES_675.forEach((svc, idx) => {
    svc.displayOrder = idx + 1;
  });
})();
