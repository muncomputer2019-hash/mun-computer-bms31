import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ClientAuthError,
  cacheClientUserDirectoryEntry,
  constantTimeEqual,
  dispatchFast2SmsClientOtp,
  extractIndianMobileDigits,
  generateCryptoNumericOtp,
  maskMobileNumber,
  resolveIdentifierToEmail,
  sendStep1ClientOtp,
  sha256Hex,
} from '../frontend/services/clientAuth';

test('Client OTP crypto primitives generate 6-digit codes and verify SHA-256 hashes safely', async () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20; i += 1) {
    const otp = generateCryptoNumericOtp(6);
    assert.match(otp, /^\d{6}$/);
    seen.add(otp);
  }
  assert.ok(seen.size > 1, 'CSPRNG OTP generator must not emit constant codes');

  const h1 = await sha256Hex('salt1:123456:uid1:ch1');
  const h2 = await sha256Hex('salt1:123456:uid1:ch1');
  const h3 = await sha256Hex('salt1:654321:uid1:ch1');
  assert.equal(h1.length, 64);
  assert.equal(constantTimeEqual(h1, h2), true);
  assert.equal(constantTimeEqual(h1, h3), false);
});

test('Client directory resolves direct emails, cached User IDs, and rejects uncached User IDs cleanly', () => {
  const emailResolved = resolveIdentifierToEmail('  Admin@MunComputer.Org ');
  assert.deepEqual(emailResolved, {
    email: 'admin@muncomputer.org',
    identifierType: 'email',
  });

  assert.throws(
    () => resolveIdentifierToEmail('MC9999999999'),
    (err: unknown) =>
      err instanceof ClientAuthError && err.code === 'user_id_email_required' && err.status === 422
  );

  cacheClientUserDirectoryEntry({
    userId: 'MC2627110001',
    uid: 'admin-firebase-uid-1',
    email: 'sarminakhatun482@gmail.com',
    fullName: 'SARMINA KHATUN',
    role: 'ADMIN',
    updatedAt: new Date().toISOString(),
  });

  const cachedResolved = resolveIdentifierToEmail('mc2627110001');
  assert.deepEqual(cachedResolved, {
    email: 'sarminakhatun482@gmail.com',
    identifierType: 'userId',
  });

  assert.equal(extractIndianMobileDigits('+91 81013 52105'), '8101352105');
  assert.equal(extractIndianMobileDigits('12345'), null);
  assert.equal(maskMobileNumber('+918101352105'), '*********2105');
});

test('Legacy Fast2SMS client relay dispatch fails closed with zero browser SMS or API key exposure', async () => {
  let networkCalled = false;
  const dispatchRes = await dispatchFast2SmsClientOtp({
    mobile: '+918101352105',
    otp: '482913',
    firebaseIdToken: 'fb-id-token-123',
    fetchImpl: (async () => {
      networkCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(dispatchRes.deliveredViaSms, false);
  assert.equal(dispatchRes.deliveryStatus, 'FALLBACK');
  assert.match(dispatchRes.detail, /permanently disabled/i);
  assert.equal(networkCalled, false, 'Disabled client SMS relay must never fire network calls');

  await assert.rejects(
    () =>
      sendStep1ClientOtp({
        identifier: 'MC2627110001',
        password: 'SamplePassword#1',
        rememberMe: false,
        captchaVerified: true,
      }),
    (err: unknown) => err instanceof ClientAuthError && err.status === 410
  );

  const clientAuthSrc = fs.readFileSync(path.join(process.cwd(), 'frontend/services/clientAuth.ts'), 'utf8');
  assert.equal(clientAuthSrc.includes('CLIENT_TOTP_STORAGE_PREFIX'), false);
  assert.equal(clientAuthSrc.includes('/api/sms/send-login-otp'), false);
});

test('Zero references to removed /api/auth/login-step1-send-otp remain in server or frontend code', () => {
  const root = process.cwd();
  const targets = [
    'server/authRoutes.ts',
    'frontend/pages/LoginPage.tsx',
    'frontend/services/clientAuth.ts',
    'frontend/App.tsx',
  ];
  for (const rel of targets) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(
      src.includes('login-step1-send-otp'),
      false,
      `${rel} must not contain removed login-step1-send-otp route`
    );
  }
});
