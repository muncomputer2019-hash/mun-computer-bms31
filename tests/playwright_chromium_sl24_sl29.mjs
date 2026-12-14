import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import * as OTPAuth from 'otpauth';
import { chromium } from '/usr/local/share/bun-global/node_modules/playwright/index.mjs';
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/crypto.js';
import { SecurityStore } from '../server/securityStore.js';
import { seedTestFixtures } from '../server/testFixtures.js';

const EXECUTABLE_PATH =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';
const EVIDENCE_DIR = '/tmp/pw_evidence';
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

process.env.ALLOW_SANDBOX_OTP = 'true';
process.env.NODE_ENV = 'development';
process.env.SESSION_SECRET = 'playwright-e2e-session-secret-isolated-2026';
process.env.DATA_ENCRYPTION_KEY = 'playwright-e2e-data-encryption-key-isolated-2026';
process.env.TOTP_ENCRYPTION_KEY = 'playwright-e2e-totp-encryption-key-isolated-2026';

function createSyntheticTestEnv() {
  const store = new SecurityStore();

  const admin = store.findUserByUserId('MC2627110001');
  assert.ok(admin, 'Master Admin MC2627110001 must exist');
  admin.passwordHash = hashPassword('AdminE2E#2026!Pass');
  admin.passwordAlgo = 'bcrypt-12';
  admin.passwordChangedAt = new Date().toISOString();

  admin.passwordChanged = true;
  admin.isFirstLogin = false;
  admin.mustChangePassword = false;
  admin.passwordMigrationRequired = false;

  const manager = store.findUserByUserId('MC2627110002');
  assert.ok(manager, 'Manager MC2627110002 must exist');
  manager.passwordHash = hashPassword('ManagerE2E#2026!Pass');
  manager.passwordAlgo = 'bcrypt-12';
  manager.passwordChangedAt = new Date().toISOString();
  manager.passwordChanged = true;
  manager.isFirstLogin = false;
  manager.mustChangePassword = false;
  manager.passwordMigrationRequired = false;

  const staffUserId = 'MC2627110003';
  if (!store.findUserByUserId(staffUserId)) {
    const seq = store.sequenceService.allocateNext('STAFF', 2026, 11);
    store.users.push({
      id: store.nextUserNumericId++,
      userId: staffUserId,
      isMasterAdmin: false,
      fullName: 'E2E Counter Staff',
      role: 'STAFF',
      mobile: '+919800003333',
      email: 'staff.e2e@muncomputer.local',
      address: 'Domkal Branch, Murshidabad',
      designation: 'CSC Counter Operator',
      departmentCode: 'DEPT-CSC',
      joiningDate: '2026-03-01',
      passwordHash: hashPassword('StaffE2E#2026!Pass'),
      passwordAlgo: 'bcrypt-12',
      branch: 'Main Service Center',
      status: 'ACTIVE',
      mobileVerified: true,
      emailVerified: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      createdBy: 'MC2627110001',
      createdAt: '2026-03-01T10:00:00.000Z',
      updatedAt: new Date().toISOString(),
      passwordChangedAt: new Date().toISOString(),
      passwordChanged: true,
      isFirstLogin: false,
      mustChangePassword: false,
      passwordMigrationRequired: false,
      customPermissions: {},
    });
    assert.ok(seq);
  } else {
    const existingStaff = store.findUserByUserId(staffUserId);
    existingStaff.passwordHash = hashPassword('StaffE2E#2026!Pass');
    existingStaff.status = 'ACTIVE';
    existingStaff.passwordChangedAt = new Date().toISOString();
    existingStaff.passwordChanged = true;
    existingStaff.isFirstLogin = false;
    existingStaff.mustChangePassword = false;
    existingStaff.passwordMigrationRequired = false;
  }

  const apiApp = createApp(store, {
    enableRateLimit: false,
    enableBackupScheduler: false,
    enableReportScheduler: false,
  });

  const phase08Store = apiApp.locals.storeBundle?.phase08Store;
  assert.ok(phase08Store, 'phase08Store must be attached to app.locals.storeBundle');
  if (apiApp.locals.storeBundle) {
    seedTestFixtures({
      phase03Store: apiApp.locals.storeBundle.phase03Store,
      erpStore: apiApp.locals.storeBundle.erpStore,
      financeStore: apiApp.locals.storeBundle.financeStore,
    });
  }

  const rootApp = express();
  rootApp.use(apiApp);
  const distDir = path.resolve(process.cwd(), 'dist');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'dist/index.html must exist before Playwright run');
  rootApp.use(express.static(distDir));
  rootApp.get('*', (req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) return next();
    return res.sendFile(path.join(distDir, 'index.html'));
  });

  return { rootApp, store, phase08Store };
}

function parseCaptchaSvgDataUrl(dataUrl) {
  assert.ok(dataUrl.startsWith('data:image/svg+xml;utf8,'), `Unexpected CAPTCHA src: ${dataUrl.slice(0, 60)}`);
  const svg = decodeURIComponent(dataUrl.slice('data:image/svg+xml;utf8,'.length));
  const matches = [...svg.matchAll(/<text[^>]*>([A-Z0-9])<\/text>/g)];
  const code = matches.map((m) => m[1]).join('');
  assert.equal(code.length, 5, `Expected 5 CAPTCHA chars, parsed "${code}"`);
  return code;
}

function computeTotpCode(secretBase32, label) {
  const totp = new OTPAuth.TOTP({
    issuer: 'MUN COMPUTER',
    label,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate();
}

const totpSecretsByUser = new Map();
const lastTotpStepByUser = new Map();
const recoveryCodesByUser = new Map();

async function loginThroughUi(page, baseUrl, userId, password, expectPendingDevice = false) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#erp-user-id').waitFor({ state: 'visible', timeout: 15000 });
  await page.fill('#erp-user-id', userId);
  await page.fill('#erp-password', password);

  const captchaImg = page.locator('img[alt="Security CAPTCHA Challenge"]');
  await captchaImg.waitFor({ state: 'visible', timeout: 15000 });
  const captchaSrc = await captchaImg.getAttribute('src');
  const captchaCode = parseCaptchaSvgDataUrl(captchaSrc || '');
  await page.getByPlaceholder('Enter 5-character code').fill(captchaCode);
  await page.getByRole('button', { name: /^Send OTP$/i }).click();

  const otpBanner = page.locator('text=Development OTP Preview:');
  await otpBanner.waitFor({ state: 'visible', timeout: 15000 });
  const otpText = await page.locator('div:has-text("Development OTP Preview:") span.font-bold').last().textContent();
  const otp = (otpText || '').trim();
  assert.match(otp, /^\d{6}$/, `Invalid sandbox OTP text: "${otp}"`);
  await page.getByPlaceholder('Enter 6-digit OTP').fill(otp);
  await page.getByRole('button', { name: /^Continue$/i }).click();

  await page.getByText('Step 4: Google Authenticator (TOTP)').waitFor({ state: 'visible', timeout: 15000 });
  const secretLoc = page.locator('div.select-all.font-mono').first();
  if (await secretLoc.isVisible().catch(() => false)) {
    const manualSecret = ((await secretLoc.textContent()) || '').trim();
    assert.ok(manualSecret.length >= 16, 'TOTP setup secret must be present on first login');
    totpSecretsByUser.set(userId, manualSecret);
  }
  const secret = totpSecretsByUser.get(userId);
  assert.ok(secret, `Missing TOTP secret for ${userId}`);

  let currentStep = Math.floor(Date.now() / 30000);
  const recoveryPool = recoveryCodesByUser.get(userId) || [];
  const canUseRecovery =
    lastTotpStepByUser.get(userId) === currentStep && recoveryPool.length > 0;

  if (canUseRecovery) {
    const recoveryCode = recoveryPool.shift();
    await page.getByRole('button', { name: /Use a single-use recovery code/i }).click();
    await page.getByPlaceholder('XXXX-XXXX').fill(recoveryCode);
  } else {
    if (lastTotpStepByUser.get(userId) === currentStep) {
      const waitMs = (currentStep + 1) * 30000 - Date.now() + 600;
      if (waitMs > 0) {
        await page.waitForTimeout(waitMs);
      }
      currentStep = Math.floor(Date.now() / 30000);
    }
    const totpCode = computeTotpCode(secret, userId);
    lastTotpStepByUser.set(userId, currentStep);
    await page.getByPlaceholder('000000').fill(totpCode);
  }
  await page.getByRole('button', { name: /Complete Sign-In & Open ERP/i }).click();

  if (expectPendingDevice) {
    await page.getByText('Master Admin Device Approval Required').waitFor({ state: 'visible', timeout: 15000 });
    const deviceLine = await page.locator('text=/Device ID: DEV-/').textContent();
    const m = deviceLine && deviceLine.match(/(DEV-[0-9A-F]{12})/);
    assert.ok(m, `Expected pending device ID in UI, got: ${deviceLine}`);
    return { pendingDeviceId: m[1] };
  }

  // First-time TOTP enrollment shows 8 recovery codes gate
  const continueBtn = page.getByRole('button', { name: /Continue to Dashboard/i });
  const userMenuBtn = page.locator('button[aria-label="User account menu"]');
  await Promise.race([
    continueBtn.waitFor({ state: 'visible', timeout: 15000 }),
    userMenuBtn.waitFor({ state: 'visible', timeout: 15000 }),
  ]);
  if (await continueBtn.isVisible().catch(() => false)) {
    const codeTexts = await page.locator('div.grid.grid-cols-2 div.select-all').allTextContents();
    if (codeTexts.length > 0) {
      recoveryCodesByUser.set(
        userId,
        codeTexts.map((c) => c.trim()).filter(Boolean)
      );
    }
    await continueBtn.click();
  }
  await userMenuBtn.waitFor({ state: 'visible', timeout: 15000 });
  return { pendingDeviceId: null };
}

async function navigateSidebar(page, labelRegex) {
  const navBtn = page.locator('aside nav button', { hasText: labelRegex }).first();
  if (!(await navBtn.isVisible().catch(() => false))) {
    const openMenu = page.locator('button[aria-label="Open navigation menu"]');
    if (await openMenu.isVisible().catch(() => false)) {
      await openMenu.click();
    }
  }
  await navBtn.waitFor({ state: 'visible', timeout: 10000 });
  await navBtn.click();
}

async function main() {
  const { rootApp, store, phase08Store } = createSyntheticTestEnv();
  const server = http.createServer(rootApp);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const browser = await chromium.launch({
    executablePath: EXECUTABLE_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const uncaughtPageErrors = [];
  const unexpectedConsoleErrors = [];
  let expectedTransientErrorWindow = false;

  const attachErrorListeners = (page, tag) => {
    const recentDeniedUrls = new Set();
    page.on('response', (res) => {
      if (res.status() === 403 && tag === 'StaffDesk1') {
        const u = res.url();
        if (u.includes('/api/csc/dashboard-kpis') || u.includes('/api/v1/security/devices/quota')) {
          recentDeniedUrls.add(u);
        }
      }
    });
    page.on('pageerror', (err) => {
      uncaughtPageErrors.push(`[${tag}] ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (
          expectedTransientErrorWindow &&
          (text.includes('503') ||
            text.includes('401') ||
            text.includes('403') ||
            text.includes('ERR_FAILED') ||
            text.includes('Failed to load resource') ||
            text.includes('[API Network Error]') ||
            text.includes('[API HTTP Error]'))
        ) {
          return;
        }
        // Ignore expected single-attempt 403 on pending device login & RBAC-gated optional widgets for Staff
        if (text.includes('403') && (tag.includes('Pending') || recentDeniedUrls.size > 0)) return;
        unexpectedConsoleErrors.push(`[${tag}] ${text}`);
      }
    });
  };

  try {
    console.log(`=== STARTING PLAYWRIGHT CHROMIUM E2E (SL-24 & SL-29) AT ${baseUrl} ===`);

    // -------------------------------------------------------------------------
    // PART 1: SL-24 REAL DEVICE MONITORING UI + APPROVAL/REJECTION/RBAC
    // -------------------------------------------------------------------------
    const adminCtx = await browser.newContext({
      viewport: { width: 1366, height: 860 },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chromium-Admin-Workstation/1.0',
    });
    const adminTab1 = await adminCtx.newPage();
    attachErrorListeners(adminTab1, 'AdminTab1');

    // SL-24 Check 1: Master Admin logs into real UI (slot 1/3)
    await loginThroughUi(adminTab1, baseUrl, 'MC2627110001', 'AdminE2E#2026!Pass', false);
    console.log('[SL-24 1/9] Master Admin logged in cleanly via 4-layer Chromium UI (1/3 device slot).');

    // Staff Context 1 logs in -> 2/3 trusted
    const staffCtx1 = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chromium-Staff-Desk1/1.0',
    });
    const staffPage1 = await staffCtx1.newPage();
    attachErrorListeners(staffPage1, 'StaffDesk1');
    await loginThroughUi(staffPage1, baseUrl, 'MC2627110003', 'StaffE2E#2026!Pass', false);

    // Staff Context 2 (second machine) attempts login -> PENDING_VERIFICATION
    const staffCtx2 = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chromium-Staff-Pending2/2.0',
    });
    const staffPage2 = await staffCtx2.newPage();
    attachErrorListeners(staffPage2, 'StaffPending2');
    const { pendingDeviceId: staffPendingDevId } = await loginThroughUi(
      staffPage2,
      baseUrl,
      'MC2627110003',
      'StaffE2E#2026!Pass',
      true
    );
    await staffPage2.screenshot({ path: path.join(EVIDENCE_DIR, 'sl24_staff_pending_device.png') });
    console.log(`[SL-24 2/9] Real pending Staff device triggered via Chromium login: ${staffPendingDevId}`);

    // SL-24 Check 2: Master Admin navigates to Device Monitoring page & sees pending device
    await navigateSidebar(adminTab1, /Devices & OTP Logs/i);
    await adminTab1.getByText('Device Monitoring & Global 3-Device Policy').waitFor({ state: 'visible', timeout: 10000 });
    await adminTab1.locator(`tr:has-text("${staffPendingDevId}")`).waitFor({ state: 'visible', timeout: 10000 });

    // SL-24 Check 3 & 4 & 5: Approve in UI, capture request payload checking explicit userId, verify UI refresh -> TRUSTED (3/3)
    const approveReqPromise = adminTab1.waitForRequest(
      (req) => req.url().includes(`/api/v1/security/devices/${staffPendingDevId}/approve`) && req.method() === 'POST'
    );
    const staffRow = adminTab1.locator(`tr:has-text("${staffPendingDevId}")`);
    await staffRow.getByRole('button', { name: 'Approve' }).click();
    await adminTab1.getByText('Approve Device Access').waitFor({ state: 'visible', timeout: 10000 });
    await adminTab1.getByRole('button', { name: 'Confirm Approval' }).click();

    const approveReq = await approveReqPromise;
    const approveBody = JSON.parse(approveReq.postData() || '{}');
    assert.equal(approveBody.userId, 'MC2627110003', 'Approve request MUST include explicit userId');
    await staffRow.getByText('TRUSTED').waitFor({ state: 'visible', timeout: 10000 });
    await adminTab1.screenshot({ path: path.join(EVIDENCE_DIR, 'sl24_admin_approved_device.png') });
    console.log(`[SL-24 3-5/9] UI Approve sent explicit userId=${approveBody.userId} and refreshed row to TRUSTED (3/3).`);

    // SL-24 Check 6: Trigger a new pending device (Manager MC2627110002 -> 4th global device -> PENDING_VERIFICATION),
    // Admin clicks Reject -> sends explicit userId -> UI updates to REVOKED
    const mgrCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chromium-Manager-Pending/3.0',
    });
    const mgrPage = await mgrCtx.newPage();
    attachErrorListeners(mgrPage, 'ManagerPending');
    const { pendingDeviceId: mgrPendingDevId } = await loginThroughUi(
      mgrPage,
      baseUrl,
      'MC2627110002',
      'ManagerE2E#2026!Pass',
      true
    );

    await adminTab1.getByRole('button', { name: 'Refresh' }).click();
    const mgrRow = adminTab1.locator(`tr:has-text("${mgrPendingDevId}")`);
    await mgrRow.waitFor({ state: 'visible', timeout: 10000 });

    const rejectReqPromise = adminTab1.waitForRequest(
      (req) => req.url().includes(`/api/v1/security/devices/${mgrPendingDevId}/reject`) && req.method() === 'POST'
    );
    await mgrRow.getByRole('button', { name: 'Reject' }).click();
    const rejectReq = await rejectReqPromise;
    const rejectBody = JSON.parse(rejectReq.postData() || '{}');
    assert.equal(rejectBody.userId, 'MC2627110002', 'Reject request MUST include explicit userId');
    await mgrRow.getByText('REVOKED').waitFor({ state: 'visible', timeout: 10000 });
    await adminTab1.screenshot({ path: path.join(EVIDENCE_DIR, 'sl24_admin_rejected_device.png') });
    console.log(`[SL-24 6/9] UI Reject sent explicit userId=${rejectBody.userId} and updated row to REVOKED.`);

    // SL-24 Check 7 & 8: Staff RBAC — UI hides Master Admin actions AND direct POST approve/reject returns 403
    expectedTransientErrorWindow = true;
    await navigateSidebar(staffPage1, /Devices & OTP Logs/i);
    await staffPage1.getByText('Device Monitoring & Global 3-Device Policy').waitFor({ state: 'visible', timeout: 10000 });
    const approveButtonsVisibleToStaff = await staffPage1.locator('button:has-text("Approve")').count();
    const rejectButtonsVisibleToStaff = await staffPage1.locator('button:has-text("Reject")').count();
    const revokeButtonsVisibleToStaff = await staffPage1.locator('button:has-text("Revoke")').count();
    assert.equal(approveButtonsVisibleToStaff, 0, 'Staff UI must hide Approve button');
    assert.equal(rejectButtonsVisibleToStaff, 0, 'Staff UI must hide Reject button');
    assert.equal(revokeButtonsVisibleToStaff, 0, 'Staff UI must hide Revoke button');

    const staffRbacCheck = await staffPage1.evaluate(async ({ devId }) => {
      const m = document.cookie.match(/(?:^|;\s*)mun_csrf=([^;]+)/);
      const csrf = m ? decodeURIComponent(m[1]) : '';
      const r1 = await fetch(`/api/v1/security/devices/${devId}/approve`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
        body: JSON.stringify({ userId: 'MC2627110003' }),
      });
      const r2 = await fetch(`/api/v1/security/devices/${devId}/reject`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
        body: JSON.stringify({ userId: 'MC2627110003' }),
      });
      return { approveStatus: r1.status, rejectStatus: r2.status };
    }, { devId: mgrPendingDevId });
    assert.equal(staffRbacCheck.approveStatus, 403, 'Staff direct POST approve must be HTTP 403');
    assert.equal(staffRbacCheck.rejectStatus, 403, 'Staff direct POST reject must be HTTP 403');
    await staffPage1.waitForTimeout(150);
    expectedTransientErrorWindow = false;
    console.log('[SL-24 7-8/9] RBAC verified: Staff UI hides Master-Admin actions & backend returns HTTP 403.');

    // Verify Manager RBAC when Manager device is approved -> non-Admin UI & 403 enforcement
    // Free up Staff second device first via Admin Revoke so Manager slot opens cleanly under 3-device quota
    await staffRow.getByRole('button', { name: 'Revoke' }).click();
    await staffRow.getByText('REVOKED').waitFor({ state: 'visible', timeout: 10000 });
    await mgrRow.getByRole('button', { name: 'Recover' }).click();
    await adminTab1.getByRole('button', { name: 'Confirm Recovery' }).click();
    await mgrRow.getByText('TRUSTED').waitFor({ state: 'visible', timeout: 10000 });

    // Manager logs in on now-trusted device and verifies Manager UI hides Approve/Reject & backend enforces 403
    expectedTransientErrorWindow = true;
    await mgrPage.getByRole('button', { name: 'Return to Sign-In' }).click();
    await loginThroughUi(mgrPage, baseUrl, 'MC2627110002', 'ManagerE2E#2026!Pass', false);
    await navigateSidebar(mgrPage, /Devices & OTP Logs/i);
    await mgrPage.getByText('Device Monitoring & Global 3-Device Policy').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await mgrPage.locator('button:has-text("Approve")').count(), 0, 'Manager UI must hide Approve');
    assert.equal(await mgrPage.locator('button:has-text("Reject")').count(), 0, 'Manager UI must hide Reject');
    const mgrRbacStatus = await mgrPage.evaluate(async ({ devId }) => {
      const m = document.cookie.match(/(?:^|;\s*)mun_csrf=([^;]+)/);
      const csrf = m ? decodeURIComponent(m[1]) : '';
      const r = await fetch(`/api/v1/security/devices/${devId}/approve`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
        body: JSON.stringify({ userId: 'MC2627110003' }),
      });
      return r.status;
    }, { devId: mgrPendingDevId });
    assert.equal(mgrRbacStatus, 403, 'Manager direct POST approve must be HTTP 403');
    await mgrPage.waitForTimeout(150);
    expectedTransientErrorWindow = false;
    await mgrCtx.close();
    await staffCtx2.close();
    console.log('[SL-24 9/9] Manager RBAC & full SL-24 UI verification passed.');

    // -------------------------------------------------------------------------
    // PART 2: SL-29 REAL MULTI-TAB CHROMIUM BEHAVIOR (3 REAL TABS)
    // -------------------------------------------------------------------------
    const adminTab2 = await adminCtx.newPage();
    const adminTab3 = await adminCtx.newPage();
    attachErrorListeners(adminTab2, 'AdminTab2');
    attachErrorListeners(adminTab3, 'AdminTab3');

    // SL-29 Check 1: Tab 1 authenticated -> Tab 2 & Tab 3 open -> ALL 3 stay authenticated
    await adminTab2.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await adminTab3.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await adminTab2.locator('button[aria-label="User account menu"]').waitFor({ state: 'visible', timeout: 15000 });
    await adminTab3.locator('button[aria-label="User account menu"]').waitFor({ state: 'visible', timeout: 15000 });
    console.log('[SL-29 1/10] Shared HTTP-only session authenticated across 3 real Chromium tabs.');

    // SL-29 Check 2 & 5: Concurrent 401 across Tabs 1, 2, 3 triggers Web Locks + BroadcastChannel
    // single-flight refresh + automatic retry -> 200 across all 3 real Chromium tabs!
    expectedTransientErrorWindow = true;
    await Promise.all([
      navigateSidebar(adminTab1, /Devices & OTP Logs/i),
      navigateSidebar(adminTab2, /Devices & OTP Logs/i),
      navigateSidebar(adminTab3, /Devices & OTP Logs/i),
    ]);
    await Promise.all([
      adminTab1.getByRole('button', { name: 'Refresh' }).waitFor({ state: 'visible', timeout: 10000 }),
      adminTab2.getByRole('button', { name: 'Refresh' }).waitFor({ state: 'visible', timeout: 10000 }),
      adminTab3.getByRole('button', { name: 'Refresh' }).waitFor({ state: 'visible', timeout: 10000 }),
    ]);

    let refreshHttpHits = 0;
    let retried200Count = 0;
    const simulatedOnce401 = { t1: false, t2: false, t3: false };
    await adminCtx.route('**/api/auth/refresh', async (route) => {
      refreshHttpHits += 1;
      await route.continue();
    });
    for (const [pg, key] of [
      [adminTab1, 't1'],
      [adminTab2, 't2'],
      [adminTab3, 't3'],
    ]) {
      await pg.route('**/api/v1/security/devices', async (route) => {
        if (!simulatedOnce401[key]) {
          simulatedOnce401[key] = true;
          return route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ success: false, message: 'Token briefly expired', data: null }),
          });
        }
        return route.continue();
      });
      pg.on('response', (res) => {
        if (res.url().endsWith('/api/v1/security/devices') && res.status() === 200 && simulatedOnce401[key]) {
          retried200Count += 1;
        }
      });
    }

    await Promise.all([
      adminTab1.getByRole('button', { name: 'Refresh' }).click(),
      adminTab2.getByRole('button', { name: 'Refresh' }).click(),
      adminTab3.getByRole('button', { name: 'Refresh' }).click(),
    ]);
    await adminTab1.waitForTimeout(1500);
    await Promise.all([
      adminTab1.unroute('**/api/v1/security/devices'),
      adminTab2.unroute('**/api/v1/security/devices'),
      adminTab3.unroute('**/api/v1/security/devices'),
    ]);
    await adminCtx.unroute('**/api/auth/refresh');

    assert.ok(
      refreshHttpHits >= 1 && refreshHttpHits <= 2,
      `Expected coordinated single-flight refresh hits <= 2 across 3 concurrent tabs, got ${refreshHttpHits}`
    );
    assert.ok(retried200Count >= 3, `Expected all 3 tabs to retry protected API to HTTP 200, got ${retried200Count}`);
    assert.equal(await adminTab1.locator('#erp-user-id').count(), 0, 'Tab 1 must not drop on recoverable 401');
    assert.equal(await adminTab2.locator('#erp-user-id').count(), 0, 'Tab 2 must not drop on recoverable 401');
    assert.equal(await adminTab3.locator('#erp-user-id').count(), 0, 'Tab 3 must not drop on recoverable 401');
    console.log(`[SL-29 2,5/10] 3-tab single-flight refresh (${refreshHttpHits} network hit(s)) + 3/3 HTTP 200 automatic retries passed cleanly.`);

    // SL-29 Check 3: Offline / network drop -> NO false logout; restore online -> still active
    await adminCtx.setOffline(true);
    await adminTab2.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await adminTab2.waitForTimeout(1800);
    assert.equal(await adminTab1.locator('button[aria-label="User account menu"]').count(), 1, 'Tab 1 stays logged in during offline');
    assert.equal(await adminTab2.locator('button[aria-label="User account menu"]').count(), 1, 'Tab 2 stays logged in during offline');
    assert.equal(await adminTab3.locator('button[aria-label="User account menu"]').count(), 1, 'Tab 3 stays logged in during offline');
    await adminCtx.setOffline(false);
    await adminTab2.waitForTimeout(500);
    console.log('[SL-29 3/10] Temporary network drop caused ZERO false logout across 3 Chromium tabs.');

    // SL-29 Check 4 & 5: HTTP 503 on /api/auth/session-status & /api/auth/refresh during visibilitychange -> NO false logout
    await adminCtx.route('**/api/auth/session-status', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, message: 'Firestore temporary unavailable', data: null }),
      })
    );
    await adminCtx.route('**/api/auth/refresh', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, message: 'Firestore temporary unavailable', data: null }),
      })
    );
    await adminTab2.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await adminTab2.waitForTimeout(1200);
    assert.equal(await adminTab2.locator('button[aria-label="User account menu"]').count(), 1, 'HTTP 503 must NOT log out Tab 2');
    await adminCtx.unroute('**/api/auth/session-status');
    await adminCtx.unroute('**/api/auth/refresh');
    // Verify clean recovery on 200 after 503 clears
    await adminTab2.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await adminTab2.waitForTimeout(600);
    assert.equal(await adminTab2.locator('button[aria-label="User account menu"]').count(), 1, 'Recovers cleanly on HTTP 200');
    await adminTab2.waitForTimeout(150);
    expectedTransientErrorWindow = false;
    console.log('[SL-29 4,6/10] Transient HTTP 503 + visibilitychange caused ZERO false logout and recovered on 200.');

    // SL-29 Check 10: All 3 Admin tabs share exactly ONE registered device slot
    const adminDevices = Array.from(phase08Store.registeredDevices.values()).filter(
      (d) => d.userId === 'MC2627110001'
    );
    assert.equal(adminDevices.length, 1, `3 Admin tabs must consume only 1 device slot, found ${adminDevices.length}`);
    console.log(`[SL-29 10/10] Verified all 3 Chromium tabs consume exactly 1 device slot (${adminDevices[0].deviceId}).`);

    // SL-29 Check 8: Explicit UI Logout in Tab 1 -> Tabs 2 & 3 automatically log out cleanly via BroadcastChannel/storage
    await adminTab1.locator('button[aria-label="User account menu"]').click();
    await adminTab1.getByRole('menuitem', { name: /Sign Out/i }).or(adminTab1.locator('button:has-text("Sign Out")')).first().click();
    await adminTab1.getByText('Sign out of MUN COMPUTER?').waitFor({ state: 'visible', timeout: 10000 });
    await adminTab1.locator('div[role="dialog"], div.fixed').getByRole('button', { name: 'Sign Out' }).last().click();

    await Promise.all([
      adminTab1.locator('#erp-user-id').waitFor({ state: 'visible', timeout: 15000 }),
      adminTab2.locator('#erp-user-id').waitFor({ state: 'visible', timeout: 15000 }),
      adminTab3.locator('#erp-user-id').waitFor({ state: 'visible', timeout: 15000 }),
    ]);
    await adminTab1.screenshot({ path: path.join(EVIDENCE_DIR, 'sl29_multitab_logout_synced.png') });
    console.log('[SL-29 8/10] Explicit UI logout in Tab 1 immediately synced Tabs 2 & 3 back to Login screen.');

    // SL-29 Check 9: Re-login Admin on Tab 1 + Tab 2 + Tab 3, then Admin revokes Staff device ->
    // Admin tabs remain active while Staff session immediately invalidates (401 -> logged out)
    await loginThroughUi(adminTab1, baseUrl, 'MC2627110001', 'AdminE2E#2026!Pass', false);
    await adminTab2.reload({ waitUntil: 'domcontentloaded' });
    await adminTab3.reload({ waitUntil: 'domcontentloaded' });
    await adminTab2.locator('button[aria-label="User account menu"]').waitFor({ state: 'visible', timeout: 15000 });
    await adminTab3.locator('button[aria-label="User account menu"]').waitFor({ state: 'visible', timeout: 15000 });

    const staffDevices = Array.from(phase08Store.registeredDevices.values()).filter(
      (d) => d.userId === 'MC2627110003' && d.verificationStatus === 'TRUSTED'
    );
    assert.equal(staffDevices.length, 1, 'StaffDesk1 should still have 1 active TRUSTED device');
    const staffActiveDevId = staffDevices[0].deviceId;

    await navigateSidebar(adminTab1, /Devices & OTP Logs/i);
    const staffActiveRow = adminTab1.locator(`tr:has-text("${staffActiveDevId}")`);
    await staffActiveRow.waitFor({ state: 'visible', timeout: 10000 });
    await staffActiveRow.getByRole('button', { name: 'Revoke' }).click();
    await staffActiveRow.getByText('REVOKED').waitFor({ state: 'visible', timeout: 10000 });

    // Staff triggers session probe / protected call -> HTTP 401 -> Staff logged out cleanly while Admin Tabs 1/2/3 remain active!
    expectedTransientErrorWindow = true;
    await staffPage1.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await staffPage1.locator('#erp-user-id').waitFor({ state: 'visible', timeout: 15000 });
    await staffPage1.waitForTimeout(150);
    expectedTransientErrorWindow = false;
    assert.equal(await adminTab1.locator('button[aria-label="User account menu"]').count(), 1, 'Admin Tab 1 unaffected');
    assert.equal(await adminTab2.locator('button[aria-label="User account menu"]').count(), 1, 'Admin Tab 2 unaffected');
    assert.equal(await adminTab3.locator('button[aria-label="User account menu"]').count(), 1, 'Admin Tab 3 unaffected');
    console.log('[SL-29 9/10] Revoking Staff device terminated Staff Chromium session cleanly while Admin 3 tabs stayed active.');

    assert.equal(
      uncaughtPageErrors.length,
      0,
      `Uncaught pageerror(s) detected: ${uncaughtPageErrors.join('; ')}`
    );
    assert.equal(
      unexpectedConsoleErrors.length,
      0,
      `Unexpected console.error(s) detected: ${unexpectedConsoleErrors.join('; ')}`
    );
    console.log('=== PLAYWRIGHT CHROMIUM SL-24 & SL-29 VERIFICATION: ALL CHECKS PASSED (ZERO PAGE ERRORS) ===');

    await adminCtx.close();
    await staffCtx1.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error('PLAYWRIGHT_SL24_SL29_FAILED:', err);
  process.exit(1);
});
