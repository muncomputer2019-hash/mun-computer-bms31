export type AnnapurnaCaseStatus =
  | 'Draft'
  | 'Submitted'
  | 'Document Verification'
  | 'Verified'
  | 'Approved'
  | 'Disbursed'
  | 'Completed'
  | 'On Hold'
  | 'Rejected';

export const ALL_ANNAPURNA_CASE_STATUSES: AnnapurnaCaseStatus[] = [
  'Draft',
  'Submitted',
  'Document Verification',
  'Verified',
  'Approved',
  'Disbursed',
  'Completed',
  'On Hold',
  'Rejected',
];

export const ALLOWED_ANNAPURNA_TRANSITIONS: Record<AnnapurnaCaseStatus, AnnapurnaCaseStatus[]> = {
  Draft: ['Submitted', 'Document Verification', 'On Hold', 'Rejected'],
  Submitted: ['Document Verification', 'Verified', 'On Hold', 'Rejected'],
  'Document Verification': ['Verified', 'Approved', 'On Hold', 'Rejected'],
  Verified: ['Approved', 'On Hold', 'Rejected'],
  Approved: ['Disbursed', 'Completed', 'On Hold', 'Rejected'],
  Disbursed: ['Disbursed', 'Completed', 'On Hold'],
  'On Hold': ['Submitted', 'Document Verification', 'Verified', 'Approved', 'Rejected'],
  Completed: [],
  Rejected: [],
};

export const ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES = new Set<AnnapurnaCaseStatus>([
  'Approved',
  'Disbursed',
  'Completed',
  'Rejected',
]);

export type RationCardCategory =
  | 'AAY'
  | 'PHH'
  | 'SPHH'
  | 'RKSY-I'
  | 'RKSY-II'
  | 'Annapurna'
  | 'BPL';

export const RATION_CARD_CATEGORIES: RationCardCategory[] = [
  'AAY',
  'PHH',
  'SPHH',
  'RKSY-I',
  'RKSY-II',
  'Annapurna',
  'BPL',
];

export interface AnnapurnaDocumentCheckItem {
  key: string;
  label: string;
  required: boolean;
  verified: boolean;
  referenceNo?: string;
  verifiedBy?: string;
  verifiedAt?: string;
  note?: string;
}

export interface AnnapurnaTrancheRecord {
  trancheId: string;
  trancheNo: number;
  amount: number;
  entitlementKg?: number;
  installmentMonth: string;
  paymentMode: 'DBT' | 'Bank Transfer' | 'Cash' | 'Food Grain Voucher';
  referenceNo: string;
  disbursedBy: string;
  disbursedAt: string;
  remarks?: string;
}

export interface AnnapurnaCaseAuditEntry {
  timestamp: string;
  actorUserId: string;
  actorRole: string;
  action: string;
  fromStatus?: string;
  toStatus?: string;
  note?: string;
}

export interface AnnapurnaCaseRecord {
  id: number;
  caseId: string;
  beneficiaryName: string;
  guardianName: string;
  mobile: string;
  altMobile?: string;
  customerId?: string;
  customerUid?: string;
  rationCardNumber: string;
  rationCardCategory: RationCardCategory;
  aadhaarMasked?: string;
  familyMembersCount: number;
  headOfFamilyAge: number;
  village: string;
  blockMunicipality: string;
  district: string;
  pinCode: string;
  bankAccountMasked?: string;
  ifscCode?: string;
  schemeSubType: 'Annapurna Anna Yojana' | 'Antyodaya Senior Support' | 'State Food Subsidy Assistance';
  entitlementKgPerMonth: number;
  monthlySubsidyAmount: number;
  serviceCharge: number;
  govtFee: number;
  totalFee: number;
  paidAmount: number;
  status: AnnapurnaCaseStatus;
  trancheHistory: AnnapurnaTrancheRecord[];
  documentsChecklist: AnnapurnaDocumentCheckItem[];
  assignedStaffId?: string;
  createdBy: string;
  createdByUid: string;
  remarks?: string;
  rejectionReason?: string;
  holdReason?: string;
  createdAt: string;
  updatedAt: string;
  auditTrail: AnnapurnaCaseAuditEntry[];
}

export const DEFAULT_ANNAPURNA_CHECKLIST: AnnapurnaDocumentCheckItem[] = [
  { key: 'ration_card', label: 'Valid Digital Ration Card', required: true, verified: false },
  { key: 'aadhaar_ekyc', label: 'Aadhaar e-KYC Verification (Last 4 Only)', required: true, verified: false },
  { key: 'age_proof', label: 'Senior Citizen / Eligibility Age Proof', required: true, verified: false },
  { key: 'income_cert', label: 'Income / BPL Self-Declaration', required: false, verified: false },
  { key: 'bank_passbook', label: 'DBT-Linked Bank Passbook Verification', required: false, verified: false },
];
