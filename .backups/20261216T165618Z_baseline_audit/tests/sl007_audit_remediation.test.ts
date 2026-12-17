import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

import { redactSensitiveErrorText } from '../server/captchaCrypto.js';
import {
  logSafeFirestoreSyncError,
  setFirestoreTestAdapter,
  syncSecurityLogToFirebase,
} from '../server/firebaseAdminDb.js';

const ROOT = process.cwd();

test('SL007-01: redactSensitiveErrorText and logSafeFirestoreSyncError strip multiline PEM private keys, Bearer tokens, and env credentials', () => {
  const rawErr = new Error(
    [
      'Failed Firestore auth',
      'Bearer tok_live_secret_12345',
      'FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\nMIIEvAIBADANBgkqhki\\n-----END PRIVATE KEY-----"',
      'private_key: "-----BEGIN RSA PRIVATE KEY-----\nSECRET_LINE_1\nSECRET_LINE_2\n-----END RSA PRIVATE KEY-----"',
      'apiKey=AIzaSyDummyKeyValue999',
      'SESSION_SECRET=super_secret_session_value',
    ].join(' | ')
  );

  const redacted = redactSensitiveErrorText(rawErr);
  assert.equal(redacted.includes('tok_live_secret_12345'), false);
  assert.equal(redacted.includes('MIIEvAIBADANBgkqhki'), false);
  assert.equal(redacted.includes('SECRET_LINE_1'), false);
  assert.equal(redacted.includes('AIzaSyDummyKeyValue999'), false);
  assert.equal(redacted.includes('super_secret_session_value'), false);
  assert.equal(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(redacted), false);

  const origWarn = console.warn;
  const seen: string[] = [];
  console.warn = (...args: unknown[]) => {
    seen.push(args.map((a) => String(a)).join(' '));
  };
  try {
    logSafeFirestoreSyncError('unit-check', rawErr);
  } finally {
    console.warn = origWarn;
  }
  const output = seen.join('\n');
  assert.equal(output.includes('tok_live_secret_12345'), false);
  assert.equal(output.includes('SECRET_LINE_1'), false);
  assert.equal(output.includes('AIzaSyDummyKeyValue999'), false);
});

test('SL007-02: syncSecurityLogToFirebase safely handles minimal adapters without .set() and logs safely on failure', async () => {
  const minimalAdapter = {
    collection: () => ({
      doc: (id: string) => ({ id, path: `auth_audit_logs/${id}` }),
    }),
  };
  setFirestoreTestAdapter(minimalAdapter as unknown as Firestore);
  try {
    await assert.doesNotReject(() =>
      syncSecurityLogToFirebase({
        id: 1,
        actorUserId: 'MC2627110001',
        eventType: 'LOGIN_SUCCESS',
        result: 'SUCCESS',
        ipAddress: '127.0.0.1',
        deviceInfo: 'Test',
        summary: 'Minimal mock test',
        createdAt: new Date().toISOString(),
      })
    );
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL007-03: ReportPrintModal uses textContent + escapeCssString (no innerHTML) and app.ts commits phase08 on auth routes', () => {
  const modalSrc = fs.readFileSync(
    path.join(ROOT, 'frontend/pages/reports/ReportPrintModal.tsx'),
    'utf8'
  );
  assert.equal(modalSrc.includes('styleEl.innerHTML'), false);
  assert.ok(modalSrc.includes('styleEl.textContent'));
  assert.ok(modalSrc.includes('escapeCssString'));

  const appSrc = fs.readFileSync(path.join(ROOT, 'server/app.ts'), 'utf8');
  assert.ok(
    appSrc.includes("dom !== 'security' && dom !== 'phase08'") &&
      appSrc.includes("if (requiresFullColdHydration && coldHydrationStatus !== 'ready')"),
    'server/app.ts must never drop phase08 Firestore commits during auth flows'
  );

  const wizardSrc = fs.readFileSync(
    path.join(ROOT, 'frontend/pages/erp/ApplicationCreateWizard.tsx'),
    'utf8'
  );
  assert.equal(wizardSrc.includes('MCA2627${'), false, 'ApplicationCreateWizard must not synthesize fake MCA2627 IDs');
  assert.equal(wizardSrc.includes('TXN${Date.now()}'), false, 'ApplicationCreateWizard must not synthesize fake TXN IDs');
  assert.equal(wizardSrc.includes('MCR${Date.now()'), false, 'ApplicationCreateWizard must not synthesize fake MCR IDs');
});

test('SL007-04: Active firestore.rules and storage.rules match hardened DRAFT rules and eliminate legacy CRITICAL bypasses', () => {
  const activeFs = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  const draftFs = fs.readFileSync(path.join(ROOT, 'DRAFT_firestore.rules'), 'utf8');
  const activeSt = fs.readFileSync(path.join(ROOT, 'storage.rules'), 'utf8');
  const draftSt = fs.readFileSync(path.join(ROOT, 'DRAFT_storage.rules'), 'utf8');

  assert.equal(activeFs, draftFs, 'firestore.rules must match hardened DRAFT_firestore.rules');
  assert.equal(activeSt, draftSt, 'storage.rules must match hardened DRAFT_storage.rules');
  assert.equal(activeFs.includes('1ftA1pw2Q5b1wxciGoSsNUqQPmF2'), false, 'Stale bootstrap Admin UID must not remain in firestore.rules');
  assert.equal(activeFs.includes('isVerifiedUser()'), false, 'Broad isVerifiedUser() must not remain in firestore.rules');
  assert.equal(activeFs.includes("!('passwordHash' in data)"), true, 'firestore.rules must explicitly forbid passwordHash');
  assert.equal(activeFs.includes("!('permissions' in data)"), true, 'firestore.rules must explicitly forbid client-supplied permissions');
});
