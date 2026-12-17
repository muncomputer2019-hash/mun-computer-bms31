import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import {
  checkFirebaseConnectionHealth,
  getResolvedFirebaseAdminConfig,
  validateAdminTargetProjectAlignment,
  verifyFirebaseIdToken,
} from '../server/firebaseAdminDb';
import { getFirebaseRuntimeDiagnostics, resolvedFirebaseConfig } from '../frontend/services/firebase';

const appletCfg = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8')
) as {
  projectId: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
};
const expectedProjectId =
  (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '').trim() ||
  appletCfg.projectId;
const expectedDbId =
  (process.env.FIREBASE_DATABASE_ID || process.env.VITE_FIREBASE_DATABASE_ID || '').trim() ||
  (appletCfg.firestoreDatabaseId && appletCfg.firestoreDatabaseId !== 'remixed-firestore-database-id'
    ? appletCfg.firestoreDatabaseId
    : '(default)');
const expectedBucket =
  (process.env.FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET || '').trim() ||
  appletCfg.storageBucket ||
  `${expectedProjectId}.firebasestorage.app`;

test('Phase 6B: Frontend and backend resolve aligned Firebase config and fail closed when credentials are unconfigured', async () => {
  const clientDiag = getFirebaseRuntimeDiagnostics();
  const adminCfg = getResolvedFirebaseAdminConfig();
  const health = await checkFirebaseConnectionHealth();

  assert.equal(resolvedFirebaseConfig.projectId, expectedProjectId);
  assert.equal(resolvedFirebaseConfig.firestoreDatabaseId, expectedDbId);
  assert.equal(clientDiag.projectId, adminCfg.projectId);
  assert.equal(clientDiag.firestoreDatabaseId, adminCfg.firestoreDatabaseId);
  assert.equal(clientDiag.storageBucket, adminCfg.storageBucket);

  assert.equal(health.projectId, expectedProjectId);
  assert.equal(health.firestoreDatabaseId, expectedDbId);
  assert.equal(health.storageBucket, expectedBucket);

  if (!health.adminInitialized) {
    assert.equal(health.authMode, 'unconfigured');
    assert.equal(health.firestoreConnected, false);
    assert.equal(health.storageConnected, false);
    assert.match(String(health.error || ''), /credentials not configured/i);
  }
});

test('Phase 6B: Service account project mismatch guard blocks fallback to wrong Firebase project', () => {
  const match = validateAdminTargetProjectAlignment(expectedProjectId, expectedProjectId);
  assert.equal(match.ok, true);

  const mismatch = validateAdminTargetProjectAlignment('gen-lang-client-0360991580', expectedProjectId);
  assert.equal(mismatch.ok, false);
  assert.match(String(mismatch.error || ''), /does not match/i);
});

test('Phase 6B: Backend Firebase ID token verification rejects malformed, unsigned, and wrong-project tokens fail-closed', async () => {
  assert.equal(await verifyFirebaseIdToken(''), null);
  assert.equal(await verifyFirebaseIdToken('not-a-jwt'), null);

  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const forgedWrongProjectJwt = `${b64({ alg: 'RS256', kid: 'nonexistent' })}.${b64({
    aud: 'gen-lang-client-0360991580',
    iss: 'https://securetoken.google.com/gen-lang-client-0360991580',
    sub: 'fake-uid',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.invalid-signature`;
  assert.equal(await verifyFirebaseIdToken(forgedWrongProjectJwt), null);
});

test('Phase 6B: GET /api/health reports aligned Firebase project/database and real Admin connection status without exposing secrets', async () => {
  const store = new SecurityStore();
  const app = createApp(store, { enableRateLimit: false });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { success: boolean; data: Record<string, unknown> };
    assert.equal(body.success, true);
    assert.equal(body.data.firebaseProjectId, expectedProjectId);
    assert.equal(body.data.firebaseDatabaseId, expectedDbId);
    assert.equal(body.data.firebaseStorageBucket, expectedBucket);
    assert.equal(body.data.firebaseFrontendBackendAligned, true);
    assert.equal(typeof body.data.firebaseAdminInitialized, 'boolean');
    assert.equal(typeof body.data.firebaseFirestoreConnected, 'boolean');
    assert.equal(typeof body.data.firebaseStorageConnected, 'boolean');

    if (!body.data.firebaseAdminInitialized) {
      assert.equal(body.data.firebaseAdminAuthMode, 'unconfigured');
      assert.equal(body.data.firebaseFirestoreConnected, false);
      assert.equal(body.data.firebaseStorageConnected, false);
      assert.equal(body.data.firebaseAdminDbActive, false);
    }

    const rawText = JSON.stringify(body);
    assert.equal(/BEGIN PRIVATE KEY|private_key|client_email/i.test(rawText), false);

    // Real HTTP check verifying disabled /api/auth/firebase-session bridge returns 410 Gone
    const invalidAuth = await fetch(`${baseUrl}/api/auth/firebase-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ firebaseIdToken: 'header.payload.signature' }),
    });
    assert.equal(invalidAuth.status, 410);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
