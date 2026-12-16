import { Phase03Store } from './phase03Store.js';
import { applyPermanentOtpConsentLockToCustomer, ErpStore } from './erpStore.js';
import { FinanceStore } from './finance/financeStore.js';
import { ErpApplication, ErpCustomer, ErpPaymentRecord } from './erpTypes.js';

function buildDefaultConsents(actor: string) {
  return [
    {
      category: 'SMS_CONSENT' as const,
      label: 'SMS Message Consent',
      granted: true,
      recordedAt: '2026-11-01T09:00:00.000Z',
      recordedBy: actor,
      verificationMethod: 'Digital Signature' as const,
    },
    {
      category: 'WHATSAPP_CONSENT' as const,
      label: 'WhatsApp Message Consent',
      granted: true,
      recordedAt: '2026-11-01T09:00:00.000Z',
      recordedBy: actor,
      verificationMethod: 'Digital Signature' as const,
    },
    {
      category: 'STATUS_UPDATE_CONSENT' as const,
      label: 'Application Status Update Consent',
      granted: true,
      recordedAt: '2026-11-01T09:00:00.000Z',
      recordedBy: actor,
      verificationMethod: 'Digital Signature' as const,
    },
    {
      category: 'PAYMENT_REMINDER_CONSENT' as const,
      label: 'Payment Reminder Consent',
      granted: true,
      recordedAt: '2026-11-01T09:00:00.000Z',
      recordedBy: actor,
      verificationMethod: 'Digital Signature' as const,
    },
    {
      category: 'SERVICE_NOTIFICATION_CONSENT' as const,
      label: 'Service-related Notification Consent',
      granted: true,
      recordedAt: '2026-11-01T09:00:00.000Z',
      recordedBy: actor,
      verificationMethod: 'Digital Signature' as const,
    },
    {
      category: 'PROMOTIONAL_CONSENT' as const,
      label: 'Promotional / Offer Message Consent',
      granted: false,
      recordedAt: null,
      recordedBy: actor,
      verificationMethod: 'Not Set' as const,
    },
    {
      category: 'DATA_PRIVACY_CONSENT' as const,
      label: 'Personal Data Processing & Privacy Consent',
      granted: true,
      recordedAt: '2026-11-01T09:00:00.000Z',
      recordedBy: actor,
      verificationMethod: 'Digital Signature' as const,
    },
  ];
}

export function seedTestFixtures(stores: {
  phase03Store?: Phase03Store;
  erpStore?: ErpStore;
  financeStore?: FinanceStore;
}): void {
  const { phase03Store, erpStore, financeStore } = stores;
  const now = '2026-11-15T10:00:00.000Z';

  if (phase03Store && phase03Store.completedRateSnapshots.length === 0) {
    phase03Store.completedRateSnapshots.push({
      id: 1,
      receiptNo: 'MCR-2026-27-000001',
      serviceCode: 'MC2627SRV-001',
      serviceName: 'Lakshmir Bhandar Application',
      appliedVersion: 1,
      customerChargeSnapshot: 500,
      serviceCostSnapshot: 150,
      profitSnapshot: 350,
      completedAt: now,
    });
  }

  if (erpStore) {
    const fy = phase03Store ? phase03Store.docSequence.getCurrentFinancialYear() : '2026-27';

    // Ensure MCS-2026-27-000002 supports dynamic form & 2 required docs expected by ERP workflow tests
    const svc2 = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    if (svc2) {
      svc2.customerCharge = 350;
      svc2.serviceCost = 120;
      svc2.profitAmount = 230;
      svc2.requiredDocuments = [
        {
          docKey: 'aadhaar_copy',
          label: 'Aadhaar Card Copy (Masked)',
          category: 'Identity Proof',
          required: true,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'],
          maxSizeMb: 10,
          instructions: 'Upload masked Aadhaar copy.',
          enabled: true,
        },
        {
          docKey: 'poa_proof',
          label: 'Proof of Address (POA)',
          category: 'Address Proof',
          required: true,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'],
          maxSizeMb: 10,
          instructions: 'Voter ID or Ration Card copy.',
          enabled: true,
        },
      ];
      svc2.formVersions = [
        {
          versionNo: 1,
          publishedAt: now,
          publishedBy: 'MC2627110001',
          status: 'published',
          fields: [
            {
              fieldKey: 'applicant_type',
              label: 'Application Type',
              fieldType: 'dropdown',
              required: true,
              displayOrder: 1,
              options: ['New Application', 'Correction / Update'],
              enabled: true,
            },
            {
              fieldKey: 'applicant_aadhaar',
              label: 'Applicant Aadhaar Number',
              fieldType: 'aadhaar',
              required: false,
              displayOrder: 2,
              enabled: true,
            },
            {
              fieldKey: 'applicant_pan',
              label: 'Applicant PAN Number',
              fieldType: 'pan',
              required: false,
              displayOrder: 3,
              enabled: true,
            },
            {
              fieldKey: 'delivery_address',
              label: 'Delivery / Correspondence Address',
              fieldType: 'address',
              required: true,
              displayOrder: 4,
              enabled: true,
            },
          ],
        },
      ];
    }

    if (erpStore.customers.length === 0) {
      const fixtureCustomers: Array<{
        customerId: string;
        fullName: string;
        fatherOrHusbandName: string;
        mobile: string;
        village: string;
        district: string;
      }> = [
        {
          customerId: `MCC-${fy}-000001`,
          fullName: 'Anirban Chatterjee',
          fatherOrHusbandName: 'Subrata Chatterjee',
          mobile: '9830100101',
          village: 'Mamudpur',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000002`,
          fullName: 'Farhana Begum',
          fatherOrHusbandName: 'Karim Sheikh',
          mobile: '9830100102',
          village: 'Juginda',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000003`,
          fullName: 'Sujoy Mondal',
          fatherOrHusbandName: 'Haripada Mondal',
          mobile: '9830100103',
          village: 'Domkal',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000004`,
          fullName: 'Priyanka Biswas',
          fatherOrHusbandName: 'Bimal Biswas',
          mobile: '9830100104',
          village: 'Jalangi',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000005`,
          fullName: 'Rahim Sk',
          fatherOrHusbandName: 'Kashem Sk',
          mobile: '9830100105',
          village: 'Raninagar',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000006`,
          fullName: 'Debabrata Mukherjee',
          fatherOrHusbandName: 'Anil Mukherjee',
          mobile: '9830100106',
          village: 'Berhampore',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000007`,
          fullName: 'Nazma Khatun',
          fatherOrHusbandName: 'Siraj Uddin',
          mobile: '9830100107',
          village: 'Beldanga',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000008`,
          fullName: 'Amitava Sen',
          fatherOrHusbandName: 'Tarun Sen',
          mobile: '9830100108',
          village: 'Kandi',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000009`,
          fullName: 'Rina Sarkar',
          fatherOrHusbandName: 'Nikhil Sarkar',
          mobile: '9830100109',
          village: 'Hariharpara',
          district: 'Murshidabad',
        },
        {
          customerId: `MCC-${fy}-000010`,
          fullName: 'Tanmoy Ghosh',
          fatherOrHusbandName: 'Bimal Ghosh',
          mobile: '9830100110',
          village: 'Nowada',
          district: 'Murshidabad',
        },
      ];

      for (const c of fixtureCustomers) {
        const cust: ErpCustomer = applyPermanentOtpConsentLockToCustomer({
          id: erpStore.nextNumericId('customer'),
          customerId: c.customerId,
          referenceNo: `MCR-${c.customerId.replace(/^MCC-/, '')}`,
          fullName: c.fullName,
          fatherOrHusbandName: c.fatherOrHusbandName,
          dob: '1992-08-14',
          gender: 'Male',
          mobile: c.mobile,
          whatsapp: c.mobile,
          email: `${c.fullName.toLowerCase().replace(/\s+/g, '')}@muncomputer.org`,
          aadhaarLast4: '4321',
          village: c.village,
          postOffice: 'Juginda',
          policeStation: 'Domkal',
          district: c.district,
          country: 'India',
          pinCode: '742406',
          presentAddress: `${c.village}, Domkal, ${c.district}`,
          permanentAddress: `${c.village}, Domkal, ${c.district}`,
          sameAsPresent: true,
          segment: 'Individual',
          crmTag: 'Regular',
          status: 'Active',
          verificationStatus: 'Fully Verified',
          mobileOtpVerifiedAt: now,
          consents: buildDefaultConsents('MC2627110001'),
          consentHistory: [],
          contactHistory: [],
          notesAndFollowUps: [],
          statusHistory: [],
          isArchived: false,
          deletedAt: null,
          createdBy: 'MC2627110001',
          createdAt: now,
          updatedAt: now,
        });
        erpStore.customers.push(cust);
      }

      if (phase03Store) {
        phase03Store.docSequence.seed('CUSTOMER', 'MCC', fy, 10);
      }
    }

    if (erpStore.applications.length === 0 && erpStore.customers.length >= 10 && erpStore.services.length > 0) {
      const statuses: ErpApplication['status'][] = ['Completed', 'Pending Office', 'Processing', 'Submitted', 'Approved', 'Completed', 'Processing', 'Pending Office', 'Completed', 'Submitted'];
      const svc1 = erpStore.services[0];
      const svcAlt = erpStore.services[1] ?? svc1;

      const makeApp = (
        appNo: string,
        cust: ErpCustomer,
        svc: typeof svc1,
        status: ErpApplication['status'],
        charge: number,
        cost: number
      ): ErpApplication => ({
        id: erpStore.nextNumericId('app'),
        applicationNo: appNo,
        financialYear: fy,
        customerId: cust.customerId,
        customerSnapshot: {
          customerId: cust.customerId,
          fullName: cust.fullName,
          fatherOrHusbandName: cust.fatherOrHusbandName,
          dob: cust.dob,
          gender: cust.gender,
          mobile: cust.mobile,
          whatsapp: cust.whatsapp,
          village: cust.village,
          presentAddress: cust.presentAddress,
        },
        serviceId: svc.serviceId,
        serviceSnapshot: {
          serviceId: svc.serviceId,
          serviceCode: svc.serviceCode,
          name: svc.name,
          categoryName: svc.categoryName,
          appliedFormVersion: svc.currentFormVersion,
          formFieldsSnapshot: svc.formVersions[0]?.fields ?? [],
          requiredDocsSnapshot: svc.requiredDocuments,
          customerChargeSnapshot: charge,
          serviceCostSnapshot: cost,
          profitSnapshot: charge - cost,
          termsSnapshot: svc.termsAndConditions,
        },
        formData: {},
        status,
        assignedStaffId: 'MC2627110002',
        assignedCounterCode: 'COUNTER-2',
        submissionDate: now,
        expectedCompletionDate: '2026-11-25',
        actualCompletionDate: status === 'Completed' ? now : null,
        slaPausedMinutes: 0,
        references: [],
        statusHistory: [
          {
            id: erpStore.nextNumericId('statusEvt'),
            previousStatus: null,
            newStatus: status,
            changedBy: 'MC2627110001',
            changedByRole: 'ADMIN',
            remarks: 'Test fixture seeded',
            reason: 'Initial test state',
            changedAt: now,
          },
        ],
        assignmentHistory: [],
        archivedAt: null,
        archivedBy: null,
        createdBy: 'MC2627110001',
        createdAt: now,
        updatedAt: now,
      });

      for (let i = 0; i < erpStore.customers.length; i++) {
        const cust = erpStore.customers[i];
        const appNo = `MCA-${fy}-${String(i + 1).padStart(6, '0')}`;
        const svc = i % 2 === 0 ? svc1 : svcAlt;
        const status = statuses[i] || 'Completed';
        const charge = 500 + i * 100;
        const cost = 150 + i * 20;

        const app = makeApp(appNo, cust, svc, status, charge, cost);
        erpStore.applications.push(app);

        if (status === 'Completed' || status === 'Approved') {
          const pay: ErpPaymentRecord = {
            id: erpStore.nextNumericId('payment'),
            transactionId: `TXN-${fy}-${String(i + 1).padStart(6, '0')}`,
            receiptNo: `MCR-${fy}-${String(i + 1).padStart(6, '0')}`,
            applicationNo: app.applicationNo,
            customerId: cust.customerId,
            customerName: cust.fullName,
            serviceId: svc.serviceId,
            serviceName: svc.name,
            counterCode: 'COUNTER-2',
            collectedBy: 'MC2627110002',
            paymentType: 'Full',
            paymentMethod: i % 2 === 0 ? 'Cash' : 'UPI',
            amount: charge,
            verificationStatus: 'Confirmed',
            verifiedBy: 'MC2627110001',
            verifiedAt: now,
            recordedAt: now,
            notes: 'Counter settlement seeded',
          };
          erpStore.payments.push(pay);
        }
      }

      if (phase03Store) {
        phase03Store.docSequence.seed('APPLICATION', 'MCA', fy, 10);
        phase03Store.docSequence.seed('RECEIPT', 'MCR', fy, 10);
      }
    }
  }

  if (financeStore) {
    // Sync seeded ERP payment into GL first so P&L and cash drawer match
    for (const p of financeStore.erpStore.payments) {
      if (p.verificationStatus === 'Confirmed') {
        financeStore.syncErpPaymentToGl(p.transactionId, 'MC2627110001');
      }
    }

    const ssd = financeStore.products.find((p) => p.sku === 'PRD-SSD-512');
    const needsOpeningSeed =
      (ssd && ssd.batches.length === 0) ||
      financeStore.fixedAssets.length === 0 ||
      financeStore.loans.length === 0;

    if (needsOpeningSeed) {
      const invTotal = 5 * 2200; // 11000 matches PRD-SSD-512 batch
      const assetCost = 60000;
      const loanPrincipal = 50000;
      const bankOpening = 100000;
      const cashOpening = 25000;
      const capitalEquity = bankOpening + cashOpening + invTotal + assetCost - loanPrincipal;

      financeStore.postSystemVoucher({
        idempotencyKey: 'test-fixture-opening-balance',
        entityCode: 'ENT-MAIN',
        costCenter: 'GENERAL',
        voucherDate: '2026-11-01',
        voucherType: 'Opening',
        referenceType: 'TEST_FIXTURE',
        referenceId: 'OPENING-2026-11',
        narration: 'Test fixture balanced opening capital, cash, stock, fixed asset and term loan',
        createdBy: 'MC2627110001',
        approvedBy: 'MC2627110001',
        lines: [
          { accountCode: '1010', debitAmount: bankOpening, creditAmount: 0, description: 'Opening Bank Liquidity' },
          { accountCode: '1001', debitAmount: cashOpening, creditAmount: 0, description: 'Opening Counter 01 Drawer' },
          { accountCode: '1200', debitAmount: invTotal, creditAmount: 0, description: 'Opening SSD Inventory Batch' },
          { accountCode: '1510', debitAmount: assetCost, creditAmount: 0, description: 'Opening IT Workstation Asset' },
          { accountCode: '2300', debitAmount: 0, creditAmount: loanPrincipal, description: 'Term Loan Opening Liability' },
          { accountCode: '3001', debitAmount: 0, creditAmount: capitalEquity, description: 'Owner Capital Opening' },
        ],
      });

      if (ssd && ssd.batches.length === 0) {
        ssd.batches.push({
          batchId: 'BAT-SEED-01',
          receivedDate: '2026-11-01',
          qtyRemaining: 5,
          unitCost: 2200,
        });
      }

      if (financeStore.fixedAssets.length === 0) {
        financeStore.fixedAssets.push({
          assetCode: 'AST-2026-01',
          assetName: 'Main Service Counter Workstation & Scanner',
          category: 'IT Hardware',
          coaAssetAccount: '1510',
          purchaseDate: '2026-11-01',
          costAmount: assetCost,
          salvageValue: 6000,
          usefulLifeYears: 5,
          depreciationMethod: 'SLM',
          ratePct: 20,
          accumulatedDepreciation: 0,
          lastDepreciatedDate: null,
          status: 'Active',
        });
      }

      if (financeStore.loans.length === 0) {
        financeStore.loans.push({
          loanId: 'LN-2025-01',
          lenderName: 'SBI Mudra Term Loan',
          loanType: 'Term Loan',
          principalAmount: loanPrincipal,
          annualRatePct: 12,
          tenureMonths: 24,
          emiAmount: 2400,
          outstandingPrincipal: loanPrincipal,
          emisPaid: 0,
          nextDueDate: '2026-12-05',
          coaLoanAccount: '2300',
          status: 'Active',
        });
      }

      financeStore.recomputeCounterBalances();
    }
  }
}
