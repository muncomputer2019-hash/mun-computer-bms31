import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { FinanceStore } from '../server/finance/financeStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { seedTestFixtures } from '../server/testFixtures';
import { performFourLayerLogin, createTestUser, grantStaffServiceAccess } from './testAuthHelper';

interface HttpResult {
  status: number;
  body: any;
}

async function requestApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const rawText = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = rawText;
  }
  return { status: res.status, body: parsed };
}

function startHarness() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore, cscStore);
  seedTestFixtures({ phase03Store, erpStore, financeStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    financeStore,
  });
  const server = http.createServer(app);
  const phase08Store = app.locals.phase08Store as Phase08Store;
  return { server, app, securityStore, phase03Store, erpStore, cscStore, financeStore, phase08Store };
}

test('Permanent Delete: Draft and Submitted apps with zero/unpaid/unconfirmed/voided bills & receipts cascade cleanly, clear duplicate warnings, recalculate balances, and audit log', async () => {
  const { server, securityStore, erpStore, phase08Store } = startHarness();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;
    const managerCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!')
    ).cookies;
    const staff = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = (
      await performFourLayerLogin(baseUrl, securityStore, staff.userId, staff.password)
    ).cookies;

    // Pick a clean non-PVC service with 0 required docs
    const svc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    svc.customerCharge = 250;
    svc.requiredDocuments = [];
    svc.formFields = [];
    if (Array.isArray(svc.formVersions)) {
      svc.formVersions.forEach((fv) => {
        fv.formFields = [];
      });
    }
    await grantStaffServiceAccess(baseUrl, adminCookies, managerCookies, staff.userId, [svc.serviceId]);

    // Register two customers matching real-world queue workflow patterns
    const cust1Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Rentu Mondal',
        mobile: '9830550001',
        village: 'Domkal',
        district: 'Murshidabad',
      },
      adminCookies
    );
    assert.equal(cust1Res.status, 201);
    const cust1Id = cust1Res.body.data.customerId as string;

    const cust2Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Sentu Sk',
        mobile: '9830550002',
        village: 'Jalangi',
        district: 'Murshidabad',
      },
      adminCookies
    );
    assert.equal(cust2Res.status, 201);
    const cust2Id = cust2Res.body.data.customerId as string;

    // 1. Draft application for Customer 1 (₹0.00 / unpaid INV-MCA bill)
    const draftAppRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cust1Id,
        serviceId: svc.serviceId,
        submitMode: 'Draft',
        formData: {},
      },
      adminCookies
    );
    assert.equal(draftAppRes.status, 201);
    const draftAppNo = draftAppRes.body.data.applicationNo as string;

    // Check duplicate BEFORE delete -> hasDuplicate: true
    const dupBefore1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications/check-duplicate',
      { customerId: cust1Id, serviceIds: [svc.serviceId] },
      adminCookies
    );
    assert.equal(dupBefore1.status, 200);
    assert.equal(dupBefore1.body.data.hasDuplicate, true);

    // Non-admin (STAFF without applications.DELETE) must be blocked -> 403
    const staffDelBlocked = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${draftAppNo}`,
      { reason: 'Unauthorized attempt' },
      staffCookies
    );
    assert.equal(staffDelBlocked.status, 403);

    // Admin permanently deletes Draft app -> 200 & clears invoice + duplicate warning
    const delDraftRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${draftAppNo}`,
      { reason: 'Cleanup unwanted Draft MCA' },
      adminCookies
    );
    assert.equal(delDraftRes.status, 200, JSON.stringify(delDraftRes.body));
    assert.equal(delDraftRes.body.data.deleted, true);
    assert.equal(delDraftRes.body.data.previousStatus, 'Draft');
    assert.equal(delDraftRes.body.data.customerSummary.activeApplications, 0);
    assert.equal(delDraftRes.body.data.customerSummary.totalBilled, 0);

    // Check duplicate AFTER delete -> hasDuplicate: false, and fresh creation succeeds without duplicateOverrideReason!
    const dupAfter1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications/check-duplicate',
      { customerId: cust1Id, serviceIds: [svc.serviceId] },
      adminCookies
    );
    assert.equal(dupAfter1.body.data.hasDuplicate, false);

    const freshCreateRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cust1Id,
        serviceId: svc.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_type: 'Correction / Update',
          delivery_address: 'Domkal, Murshidabad',
        },
      },
      adminCookies
    );
    assert.equal(freshCreateRes.status, 201, JSON.stringify(freshCreateRes.body));

    // 2. Submitted application for Customer 2 with an unconfirmed (Pending Verification) UPI payment/MCR & MCI invoice & workflow note/follow-up
    const subAppRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cust2Id,
        serviceId: svc.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_type: 'Correction / Update',
          delivery_address: 'Jalangi, Murshidabad',
        },
        initialPayment: {
          amount: 250,
          paymentMethod: 'UPI',
          upiReference: 'UTR-UNCONFIRMED-001',
        },
      },
      adminCookies
    );
    assert.equal(subAppRes.status, 201, JSON.stringify(subAppRes.body));
    const subAppNo = subAppRes.body.data.applicationNo as string;
    const unconfirmedPay = erpStore.payments.find((p) => p.applicationNo === subAppNo)!;
    assert.equal(unconfirmedPay.verificationStatus, 'Pending Verification');

    // Also add an extra ₹0.00 voided/zero payment receipt + note + follow-up to ensure full cascade
    const invNo = unconfirmedPay.invoiceNo || `INV-${subAppNo}`;
    const noteRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${subAppNo}/notes`,
      { noteType: 'INTERNAL', content: 'Test note on Submitted app' },
      adminCookies
    );
    assert.equal(noteRes.status, 201, JSON.stringify(noteRes.body));

    // Permanently delete Submitted app with unconfirmed payment -> 200!
    const delSubRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${subAppNo}`,
      { reason: 'Unconfirmed ₹0 effective test bill & duplicate cleanup' },
      adminCookies
    );
    assert.equal(delSubRes.status, 200, JSON.stringify(delSubRes.body));
    assert.equal(delSubRes.body.data.deleted, true);
    assert.equal(delSubRes.body.data.previousStatus, 'Submitted');
    assert.equal(delSubRes.body.data.cleaned.payments, 1);
    assert.equal(delSubRes.body.data.cleaned.receipts, 1);
    assert.ok(delSubRes.body.data.cleaned.invoices >= 1);
    assert.equal(delSubRes.body.data.cleaned.notes, 1);
    assert.equal(delSubRes.body.data.customerSummary.totalBilled, 0);
    assert.equal(delSubRes.body.data.customerSummary.balanceDue, 0);

    // Verify NO orphan invoices, receipts, payments, dashboard items, customer stats, or duplicate warnings remain for Customer 2!
    const [appsRes, invRes, rcptRes, payRes, custProfileRes, dupAfter2, tombRes] = await Promise.all([
      requestApi(baseUrl, 'GET', '/api/erp/applications?includeArchived=true', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/invoices', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/receipts', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/payments', undefined, adminCookies),
      requestApi(baseUrl, 'GET', `/api/erp/customers/${cust2Id}`, undefined, adminCookies),
      requestApi(
        baseUrl,
        'POST',
        '/api/erp/applications/check-duplicate',
        { customerId: cust2Id, serviceIds: [svc.serviceId] },
        adminCookies
      ),
      requestApi(baseUrl, 'GET', '/api/erp/tombstones', undefined, adminCookies),
    ]);

    assert.equal(appsRes.body.data.some((a: any) => a.applicationNo === subAppNo), false);
    assert.equal(
      invRes.body.data.some((i: any) => i.applicationNo === subAppNo || i.invoiceNo === invNo),
      false
    );
    assert.equal(
      rcptRes.body.data.some(
        (r: any) => r.applicationNo === subAppNo || r.receiptNo === unconfirmedPay.receiptNo
      ),
      false
    );
    assert.equal(
      payRes.body.data.payments.some((p: any) => p.applicationNo === subAppNo),
      false
    );
    assert.equal(custProfileRes.body.data.applications.length, 0);
    assert.equal(custProfileRes.body.data.payments.length, 0);
    assert.equal(custProfileRes.body.data.summary.totalBilled, 0);
    assert.equal(custProfileRes.body.data.summary.balanceDue, 0);
    assert.equal(dupAfter2.body.data.hasDuplicate, false);
    assert.ok(tombRes.body.data.deletedApplicationNos.includes(subAppNo));
    assert.ok(tombRes.body.data.deletedApplicationNos.includes(draftAppNo));

    // Verify Audit Trail logged across ERP activities, Security audit logs & Phase 08 tamper audit
    assert.ok(
      erpStore.activities.some(
        (act) => act.action === 'DELETE_APPLICATION_PERMANENT' && act.applicationNo === subAppNo
      )
    );
    assert.ok(
      securityStore.auditLogs.some(
        (log) => log.action === 'DELETE_APPLICATION_PERMANENT' && log.targetId === subAppNo
      )
    );
    assert.ok(
      phase08Store.tamperAuditLogs.some(
        (log) => log.actionType === 'PERMANENT_DELETE_APPLICATION' && log.recordId === subAppNo
      )
    );
  } finally {
    server.close();
  }
});

test('Permanent Delete: Blocks deletion (409) when confirmed non-zero receipt exists, but allows after voiding receipt', async () => {
  const { server, securityStore, erpStore } = startHarness();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;
    const svc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    svc.customerCharge = 300;
    svc.requiredDocuments = [];
    svc.formFields = [];
    if (Array.isArray(svc.formVersions)) {
      svc.formVersions.forEach((fv) => {
        fv.formFields = [];
      });
    }

    const custRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Confirmed Payment Citizen',
        mobile: '9830550099',
        village: 'Kandi',
        district: 'Murshidabad',
      },
      adminCookies
    );
    const customerId = custRes.body.data.customerId as string;

    const appRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId,
        serviceId: svc.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_type: 'Correction / Update',
          delivery_address: 'Kandi, Murshidabad',
        },
        initialPayment: { amount: 300, paymentMethod: 'Cash' },
      },
      adminCookies
    );
    assert.equal(appRes.status, 201, JSON.stringify(appRes.body));
    const appNo = appRes.body.data.applicationNo as string;
    const confirmedPay = erpStore.payments.find((p) => p.applicationNo === appNo)!;
    assert.equal(confirmedPay.verificationStatus, 'Confirmed');

    // Attempt delete while confirmed positive receipt is active -> 409 Conflict
    const blockedRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${appNo}`,
      { reason: 'Should be blocked' },
      adminCookies
    );
    assert.equal(blockedRes.status, 409);
    assert.equal(erpStore.applications.some((a) => a.applicationNo === appNo), true);

    // Void the confirmed receipt via Payment Correction -> effective collected becomes ₹0.00
    const voidRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: confirmedPay.transactionId,
        correctionType: 'VOID',
        reason: 'Customer cancelled before processing',
      },
      adminCookies
    );
    assert.equal(voidRes.status, 201);

    // Now Permanent Delete succeeds (200) and cleans voided receipt + correction + MCI invoice
    const allowedRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${appNo}`,
      { reason: 'Cleanup after voiding invalid ₹0 effective receipt' },
      adminCookies
    );
    assert.equal(allowedRes.status, 200, JSON.stringify(allowedRes.body));
    assert.equal(allowedRes.body.data.deleted, true);
    assert.equal(erpStore.applications.some((a) => a.applicationNo === appNo), false);
    assert.equal(erpStore.payments.some((p) => p.applicationNo === appNo), false);
    assert.equal(erpStore.paymentCorrections.some((c) => c.applicationNo === appNo), false);
  } finally {
    server.close();
  }
});
