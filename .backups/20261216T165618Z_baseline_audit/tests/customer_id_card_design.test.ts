import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import QRCode from 'qrcode';
import { createApp } from '../server/app';
import { ErpStore } from '../server/erpStore';
import { Phase03Store } from '../server/phase03Store';
import { SecurityStore } from '../server/securityStore';
import { seedTestFixtures } from '../server/testFixtures';
import {
  buildCustomerAddressDisplay,
  buildCustomerCardData,
  buildCustomerQrPayload,
  buildCustomerVerificationUrl,
  CR80_EXPORT_HEIGHT_PX,
  CR80_EXPORT_WIDTH_PX,
  CR80_HEIGHT_MM,
  CR80_WIDTH_MM,
  FIXED_ID_CARD_PHONE,
  FIXED_ID_CARD_WEBSITE_DISPLAY,
  getCustomerIdCardFilename,
  getCustomerIdCardPdfFilename,
  QR_CENTER_LOGO_PATH,
  resolveCustomerVerificationStatus,
} from '../frontend/components/CustomerIdCard';
import { BRAND } from '../frontend/assets/brand';

test('Test A: Fixed header/footer branding, approved logos on disk, and CR80 export proportions', () => {
  assert.equal(CR80_WIDTH_MM, 85.6);
  assert.equal(CR80_HEIGHT_MM, 53.98);
  assert.equal(CR80_EXPORT_WIDTH_PX, 1370);
  assert.equal(CR80_EXPORT_HEIGHT_PX, 864);
  assert.equal(FIXED_ID_CARD_PHONE, '+91 8101352105');
  assert.equal(FIXED_ID_CARD_WEBSITE_DISPLAY, 'www.muncomputer.org');

  const headerLogoDisk = path.resolve(process.cwd(), 'public', BRAND.logoPath.replace(/^\//, ''));
  const qrCenterLogoDisk = path.resolve(
    process.cwd(),
    'public',
    QR_CENTER_LOGO_PATH.replace(/^\//, '')
  );
  assert.ok(fs.existsSync(headerLogoDisk), 'Approved MUN COMPUTER header logo asset must exist');
  assert.ok(fs.existsSync(qrCenterLogoDisk), 'Approved MUN COMPUTER QR orbit logo asset must exist');

  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'frontend/components/CustomerIdCard.tsx'),
    'utf8'
  );
  assert.match(source, /CUSTOMER IDENTITY CARD/);
  assert.match(source, /Digital/);
  assert.match(source, /Power To Empower/);
  assert.match(source, /CSC DIGITAL SEVA/);
  assert.match(source, /IdCardHeader/);
  assert.match(source, /IdCardPhotoColumn/);
  assert.match(source, /IdCardDetailsColumn/);
  assert.match(source, /IdCardQrAndVerificationColumn/);
  assert.match(source, /IdCardVerificationBadge/);
  assert.match(source, /IdCardFooter/);
});

test('Test B: Dynamic customer data binding & deduplicated address formatting across varied profiles', () => {
  const customerA = buildCustomerCardData({
    customerId: 'MCC-2026-27-000101',
    fullName: 'Ayan Mondal',
    fatherOrHusbandName: 'Subhash Mondal',
    mobile: '9876543210',
    village: 'Mamudpur',
    postOffice: 'Juginda',
    policeStation: 'Domkal',
    district: 'Murshidabad',
    state: 'West Bengal',
    pinCode: '742406',
    createdAt: '2026-04-12T10:15:00.000Z',
    verificationStatus: 'Fully Verified',
    mobileOtpVerifiedAt: '2026-04-12T10:16:00.000Z',
  });

  const customerB = buildCustomerCardData({
    customerId: 'MCC-2026-27-000202',
    fullName: 'Mohammad Rejaul Karim Chowdhury Siddiqui',
    fatherOrHusbandName: 'Late Abdul Karim Siddiqui',
    mobile: '+91 8101352109',
    village: 'Chowmatha More, Mamudpur',
    presentAddress: 'Chowmatha More, Mamudpur',
    district: 'Murshidabad',
    pinCode: '742406',
    createdAt: '2026-05-01T08:00:00.000Z',
    verificationStatus: 'Pending Verification',
  });

  const customerC = buildCustomerCardData({
    customerId: 'MCC-2026-27-000303',
    fullName: 'Riya Khatun',
    mobile: '9000011111',
    district: 'Murshidabad',
    verificationStatus: 'Consent Verified',
  });

  assert.equal(customerA.fatherOrHusbandName, 'Subhash Mondal');
  assert.equal(customerA.mobile, '+91 9876543210');
  assert.equal(
    buildCustomerAddressDisplay(customerA),
    'Mamudpur, PO: Juginda, PS: Domkal, Murshidabad, West Bengal - 742406'
  );

  assert.equal(
    buildCustomerAddressDisplay(customerB),
    'Chowmatha More, Mamudpur, Murshidabad - 742406'
  );
  assert.equal(customerC.fatherOrHusbandName, '');
  assert.equal(buildCustomerAddressDisplay(customerC), 'Murshidabad');

  assert.equal(getCustomerIdCardFilename(customerA.customerId), 'MCC-Card-MCC-2026-27-000101.png');
  assert.equal(getCustomerIdCardPdfFilename(customerA.customerId), 'MCC-Card-MCC-2026-27-000101.pdf');
});

test('Test C: Verification badge logic never renders Verified for non-verified statuses', () => {
  assert.equal(resolveCustomerVerificationStatus('Verified'), 'Verified');
  assert.equal(resolveCustomerVerificationStatus('Fully Verified'), 'Verified');
  assert.equal(resolveCustomerVerificationStatus('OTP Verified'), 'Verified');
  assert.equal(resolveCustomerVerificationStatus('Mobile Verified'), 'Verified');
  assert.equal(
    resolveCustomerVerificationStatus(undefined, '2026-04-15T09:00:00.000Z'),
    'Verified'
  );

  assert.equal(resolveCustomerVerificationStatus('Pending Verification'), 'Pending Verification');
  assert.equal(resolveCustomerVerificationStatus('Pending'), 'Pending Verification');
  assert.equal(
    resolveCustomerVerificationStatus('Pending Verification', '2026-04-15T09:00:00.000Z'),
    'Pending Verification'
  );

  assert.equal(resolveCustomerVerificationStatus('Unverified'), 'Unverified');
  assert.equal(resolveCustomerVerificationStatus('Consent Verified'), 'Unverified');
  assert.equal(resolveCustomerVerificationStatus('Rejected'), 'Unverified');
  assert.equal(resolveCustomerVerificationStatus('Verification Expired'), 'Unverified');
  assert.equal(resolveCustomerVerificationStatus('Re-verification Required'), 'Unverified');
  assert.equal(resolveCustomerVerificationStatus('Unknown'), 'Unverified');
  assert.equal(resolveCustomerVerificationStatus(''), 'Unverified');
  assert.equal(
    resolveCustomerVerificationStatus('Rejected', '2026-04-15T09:00:00.000Z'),
    'Unverified'
  );
});

test('Test D: QR verification URLs & public GET /api/public/customers/verify/:customerId integration', async () => {
  const qr1 = buildCustomerQrPayload({ customerId: 'MCC-2026-27-000101' });
  const qr2 = buildCustomerQrPayload({ customerId: 'MCC-2026-27-000202' });
  assert.notEqual(qr1, qr2);
  assert.equal(
    buildCustomerVerificationUrl('MCC-2026-27-000101', 'https://app.muncomputer.org'),
    'https://app.muncomputer.org/?verifyCustomer=MCC-2026-27-000101'
  );
  const qrPng = await QRCode.toDataURL(qr1, { width: 240, margin: 1, errorCorrectionLevel: 'H' });
  assert.ok(qrPng.startsWith('data:image/png;base64,'));

  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });

  erpStore.customers.push(
    {
      id: 901,
      customerId: 'MCC-2026-27-000901',
      referenceNo: 'MCR-2026-27-000901',
      fullName: 'Faruk Hossain',
      fatherOrHusbandName: 'Jabbar Hossain',
      dob: '1992-03-15',
      gender: 'Male',
      mobile: '9876501234',
      whatsapp: '9876501234',
      email: 'private@example.com',
      aadhaarLast4: '7890',
      panNumber: 'ABCDE1234F',
      voterId: 'WBX1234567',
      village: 'Mamudpur',
      postOffice: 'Juginda',
      policeStation: 'Domkal',
      district: 'Murshidabad',
      pinCode: '742406',
      presentAddress: 'Mamudpur',
      permanentAddress: 'Mamudpur',
      sameAsPresent: true,
      segment: 'Regular',
      crmTag: 'Active',
      status: 'Active',
      verificationStatus: 'Fully Verified',
      mobileOtpVerifiedAt: '2026-04-10T11:20:00.000Z',
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [{ id: 1, type: 'INTERNAL_NOTE', text: 'Sensitive CRM note', authorUserId: 'ADMIN', createdAt: '2026-04-10T11:20:00.000Z' }],
      statusHistory: [],
      deletedAt: null,
      createdBy: 'MC2627110001',
      createdAt: '2026-04-10T11:00:00.000Z',
      updatedAt: '2026-04-10T11:20:00.000Z',
    },
    {
      id: 902,
      customerId: 'MCC-2026-27-000902',
      referenceNo: 'MCR-2026-27-000902',
      fullName: 'Nasrin Parvin',
      fatherOrHusbandName: 'Sattar Sk',
      dob: '1998-07-02',
      gender: 'Female',
      mobile: '9123405678',
      whatsapp: '9123405678',
      email: '',
      village: 'Domkal',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      pinCode: '742303',
      presentAddress: 'Domkal',
      permanentAddress: 'Domkal',
      sameAsPresent: true,
      segment: 'Regular',
      crmTag: 'New',
      status: 'Active',
      verificationStatus: 'Consent Verified',
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      statusHistory: [],
      deletedAt: null,
      createdBy: 'MC2627110001',
      createdAt: '2026-04-11T09:00:00.000Z',
      updatedAt: '2026-04-11T09:00:00.000Z',
    },
    {
      id: 903,
      customerId: 'MCC-2026-27-000903',
      referenceNo: 'MCR-2026-27-000903',
      fullName: 'Tariqul Islam',
      fatherOrHusbandName: 'Anarul Islam',
      dob: '1995-01-12',
      gender: 'Male',
      mobile: '9830011223',
      whatsapp: '9830011223',
      email: '',
      village: 'Juginda',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      pinCode: '742406',
      presentAddress: 'Juginda',
      permanentAddress: 'Juginda',
      sameAsPresent: true,
      segment: 'Regular',
      crmTag: 'New',
      status: 'Active',
      verificationStatus: 'Pending Verification' as never,
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      statusHistory: [],
      deletedAt: null,
      createdBy: 'MC2627110001',
      createdAt: '2026-04-12T09:00:00.000Z',
      updatedAt: '2026-04-12T09:00:00.000Z',
    }
  );

  const app = createApp(store, { phase03Store, erpStore, enableRateLimit: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Verified customer
    const resVerified = await fetch(`${baseUrl}/api/public/customers/verify/MCC-2026-27-000901`);
    assert.equal(resVerified.status, 200);
    const bodyVerified = (await resVerified.json()) as {
      success: boolean;
      data: Record<string, unknown>;
    };
    assert.equal(bodyVerified.success, true);
    assert.equal(bodyVerified.data.customerId, 'MCC-2026-27-000901');
    assert.equal(bodyVerified.data.fullName, 'Faruk Hossain');
    assert.equal(bodyVerified.data.fatherOrHusbandName, 'Jabbar Hossain');
    assert.equal(bodyVerified.data.maskedMobile, '+91 ••••••1234');
    assert.equal(bodyVerified.data.verificationBadge, 'Verified');
    // Sensitive PII must NEVER be exposed publicly
    assert.equal('panNumber' in bodyVerified.data, false);
    assert.equal('aadhaarLast4' in bodyVerified.data, false);
    assert.equal('aadhaarMasked' in bodyVerified.data, false);
    assert.equal('voterId' in bodyVerified.data, false);
    assert.equal('email' in bodyVerified.data, false);
    assert.equal('dob' in bodyVerified.data, false);
    assert.equal('mobile' in bodyVerified.data, false);
    assert.equal('notesAndFollowUps' in bodyVerified.data, false);

    // 2. Consent Verified -> must strictly report 'Unverified' publicly
    const resUnverified = await fetch(`${baseUrl}/api/public/customers/verify/MCC-2026-27-000902`);
    assert.equal(resUnverified.status, 200);
    const bodyUnverified = (await resUnverified.json()) as { data: Record<string, unknown> };
    assert.equal(bodyUnverified.data.verificationBadge, 'Unverified');

    // 3. Pending Verification
    const resPending = await fetch(`${baseUrl}/api/public/customers/verify/MCC-2026-27-000903`);
    assert.equal(resPending.status, 200);
    const bodyPending = (await resPending.json()) as { data: Record<string, unknown> };
    assert.equal(bodyPending.data.verificationBadge, 'Pending Verification');

    // 4. Not Found & Bad Input
    const resMissing = await fetch(`${baseUrl}/api/public/customers/verify/MCC-NOT-FOUND-999`);
    assert.equal(resMissing.status, 404);

    const resBad = await fetch(`${baseUrl}/api/public/customers/verify/bad%24id!`);
    assert.equal(resBad.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
