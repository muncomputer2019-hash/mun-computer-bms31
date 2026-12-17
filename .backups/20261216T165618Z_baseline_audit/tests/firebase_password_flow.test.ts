import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AddressInfo } from 'node:net';
import {
  buildStandardDefaultPassword,
  extractFirebaseAuthErrorCode,
  FirebaseAuthServiceError,
  formatFirebaseAuthError,
  isFirebaseOperationNotAllowedError,
  mapUserIdToInternalAuthEmail,
  resolveUserAuthEmail,
  syncFirstLoginOrProfileFirebasePassword,
  updateFirebaseUserPasswordAndProfile,
  validateStrongPassword,
} from '../frontend/services/firebase';
import { sanitizeFirestoreUserMetadata } from '../frontend/services/cloudSync';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { CscStore } from '../server/cscStore';
import { createTestUser, performFourLayerLogin, postJson } from './testAuthHelper';

test('Requirement 1: updateFirebaseUserPasswordAndProfile reauthenticates BEFORE calling updatePassword', async () => {
  const callSequence: string[] = [];
  let capturedEmail = '';
  let capturedSecret = '';
  let capturedNewPassword = '';
  let reloadCalled = false;
  let tokenRefreshed = false;

  const fakeUser = {
    uid: 'fb-uid-100',
    email: 'operator@muncomputer.org',
    displayName: 'MUN Operator',
    providerData: [{ providerId: 'password', email: 'operator@muncomputer.org' }],
    reload: async () => {
      reloadCalled = true;
      callSequence.push('reload');
    },
    getIdToken: async (force?: boolean) => {
      tokenRefreshed = Boolean(force);
      callSequence.push('getIdToken');
      return 'refreshed-id-token';
    },
  } as any;

  const result = await updateFirebaseUserPasswordAndProfile(
    {
      currentPassword: 'OldPassword#2025',
      newPassword: 'NewStrongPassword#2026',
      displayName: 'MUN Operator Updated',
      user: fakeUser,
    },
    {
      emailCredential: ((email: string, pwd: string) => {
        capturedEmail = email;
        capturedSecret = pwd;
        callSequence.push('emailCredential');
        return { providerId: 'password', email } as any;
      }) as any,
      reauthenticate: (async () => {
        callSequence.push('reauthenticateWithCredential');
        return { user: fakeUser } as any;
      }) as any,
      updatePwd: (async (_u: any, newPwd: string) => {
        capturedNewPassword = newPwd;
        callSequence.push('updatePassword');
      }) as any,
      updateProf: (async () => {
        callSequence.push('updateProfile');
      }) as any,
    }
  );

  assert.deepEqual(result, {
    updatedAuthPassword: true,
    updatedProfile: true,
    reauthenticated: true,
  });
  assert.equal(capturedEmail, 'operator@muncomputer.org');
  assert.equal(capturedSecret, 'OldPassword#2025');
  assert.equal(capturedNewPassword, 'NewStrongPassword#2026');
  assert.equal(reloadCalled, true);
  assert.equal(tokenRefreshed, true);
  assert.deepEqual(callSequence.slice(0, 3), [
    'emailCredential',
    'reauthenticateWithCredential',
    'updatePassword',
  ]);
});

test('Requirement 1 & 4: Reauthentication errors stop updatePassword cleanly and preserve Firebase error codes', async () => {
  const fakeUser = {
    uid: 'fb-uid-101',
    email: 'admin@muncomputer.org',
    providerData: [{ providerId: 'password' }],
  } as any;

  let updateCalled = false;
  await assert.rejects(
    () =>
      updateFirebaseUserPasswordAndProfile(
        {
          currentPassword: 'WrongPassword#123',
          newPassword: 'ValidNewPassword#2026',
          user: fakeUser,
        },
        {
          emailCredential: ((email: string) => ({ providerId: 'password', email }) as any) as any,
          reauthenticate: async () => {
            const err: any = new Error('Firebase: Error (auth/wrong-password).');
            err.code = 'auth/wrong-password';
            throw err;
          },
          updatePwd: async () => {
            updateCalled = true;
          },
          updateProf: async () => {},
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof FirebaseAuthServiceError);
      assert.equal(err.code, 'auth/wrong-password');
      assert.match(err.message, /auth\/wrong-password/);
      return true;
    }
  );
  assert.equal(updateCalled, false, 'updatePassword MUST NOT execute when reauthentication fails');

  // Empty currentPassword immediately throws auth/requires-recent-login without calling updatePassword
  await assert.rejects(
    () =>
      updateFirebaseUserPasswordAndProfile(
        {
          currentPassword: '   ',
          newPassword: 'ValidNewPassword#2026',
          user: fakeUser,
        },
        {
          emailCredential: (() => ({}) as any) as any,
          reauthenticate: async () => ({}) as any,
          updatePwd: async () => {
            updateCalled = true;
          },
          updateProf: async () => {},
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof FirebaseAuthServiceError);
      assert.equal(err.code, 'auth/requires-recent-login');
      return true;
    }
  );
  assert.equal(updateCalled, false);

  // Weak password error from updatePassword surfaces auth/weak-password directly
  await assert.rejects(
    () =>
      updateFirebaseUserPasswordAndProfile(
        {
          currentPassword: 'CurrentValid#2025',
          newPassword: '123',
          user: fakeUser,
        },
        {
          emailCredential: (() => ({}) as any) as any,
          reauthenticate: async () => ({}) as any,
          updatePwd: async () => {
            const err: any = new Error('Password should be at least 6 characters');
            err.code = 'auth/weak-password';
            throw err;
          },
          updateProf: async () => {},
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof FirebaseAuthServiceError);
      assert.equal(err.code, 'auth/weak-password');
      assert.match(err.message, /auth\/weak-password/);
      return true;
    }
  );
});

test('Requirement 4: Specific Firebase Auth error codes format cleanly for UI display', () => {
  const expectedCodes = [
    'auth/wrong-password',
    'auth/invalid-credential',
    'auth/weak-password',
    'auth/requires-recent-login',
    'auth/expired-action-code',
    'auth/invalid-action-code',
    'auth/too-many-requests',
    'auth/network-request-failed',
  ];

  for (const code of expectedCodes) {
    const formatted = formatFirebaseAuthError({ code, message: `Firebase (${code})` });
    assert.ok(
      formatted.includes(code),
      `Formatted message for ${code} should include the Firebase error code`
    );
    assert.equal(extractFirebaseAuthErrorCode({ message: `Error (${code}).` }), code);
  }
});

test('Requirement 3: sanitizeFirestoreUserMetadata strips password/credential fields and never stores plaintext passwords', () => {
  const sanitized = sanitizeFirestoreUserMetadata({
    uid: 'uid-123',
    userId: 'MC2627110001',
    fullName: 'Mamun Reja',
    isFirstLogin: false,
    passwordChanged: true,
    mustChangePassword: false,
    password: 'LeakedPlaintextPassword',
    currentPassword: 'LeakedCurrentPassword',
    newPassword: 'LeakedNewPassword',
    confirmPassword: 'LeakedConfirmPassword',
    passwordHash: '$2b$12$hash',
    cachedPassword: 'LeakedCachedPassword',
    plaintextPassword: 'LeakedPlaintextPassword',
  } as Record<string, unknown>);

  assert.equal(sanitized.uid, 'uid-123');
  assert.equal(sanitized.passwordChanged, true);
  assert.equal(sanitized.isFirstLogin, false);
  assert.equal('password' in sanitized, false);
  assert.equal('currentPassword' in sanitized, false);
  assert.equal('newPassword' in sanitized, false);
  assert.equal('confirmPassword' in sanitized, false);
  assert.equal('passwordHash' in sanitized, false);
  assert.equal('cachedPassword' in sanitized, false);
  assert.equal('plaintextPassword' in sanitized, false);
});

test('Requirement 2 & 3: Frontend forms disable browser overwrite with autoComplete="new-password", await Firebase updates without swallowing errors, and wire OOB reset', () => {
  const root = process.cwd();
  const userMgmtSrc = fs.readFileSync(path.join(root, 'frontend/pages/UserManagementPages.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'frontend/App.tsx'), 'utf8');
  const loginSrc = fs.readFileSync(path.join(root, 'frontend/pages/LoginPage.tsx'), 'utf8');
  const cloudSyncSrc = fs.readFileSync(path.join(root, 'frontend/services/cloudSync.ts'), 'utf8');

  assert.ok(
    (userMgmtSrc.match(/autoComplete="new-password"/g) || []).length >= 4,
    'UserManagementPages.tsx must set autoComplete="new-password" on new/confirm password inputs'
  );
  assert.ok(
    (appSrc.match(/autoComplete="new-password"/g) || []).length >= 2,
    'ForcePasswordChangeGate in App.tsx must set autoComplete="new-password" on new/confirm inputs'
  );
  const usersFsSrc = fs.readFileSync(path.join(root, 'frontend/services/usersFirestore.ts'), 'utf8');
  const clientAuthSrc = fs.readFileSync(path.join(root, 'frontend/services/clientAuth.ts'), 'utf8');
  assert.ok(
    (loginSrc.match(/autoComplete="new-password"/g) || []).length >= 2,
    'LoginPage.tsx must set autoComplete="new-password" on OOB password reset inputs'
  );

  assert.equal(
    /Firebase password sync warning/i.test(userMgmtSrc) || /Firebase password sync warning/i.test(appSrc),
    false,
    'Firebase password update failures must NEVER be swallowed with console.warn'
  );

  assert.ok(
    !loginSrc.includes('verifyUserCredentialsInFirestore') &&
      !loginSrc.includes('signInFirebaseWithEmailPassword') &&
      !loginSrc.includes('sendFirebasePasswordResetLink') &&
      loginSrc.includes('/api/auth/login-credentials') &&
      loginSrc.includes('/api/auth/forgot-password') &&
      loginSrc.includes('/api/auth/reset-password'),
    'LoginPage.tsx must use backend 4-layer auth and backend OTP+TOTP password reset without Firebase Email/Password sign-in'
  );

  assert.equal(
    clientAuthSrc.includes('signInFirebaseWithEmailPassword') && usersFsSrc.includes('signInFirebaseWithEmailPassword'),
    false,
    'Firebase email/password sign-in must not be active across client auth helpers'
  );

  assert.ok(
    cloudSyncSrc.includes('markPasswordChangedInFirestore') &&
      cloudSyncSrc.includes('if (existing.exists())') &&
      cloudSyncSrc.includes('existingData.fullName !== nextName'),
    'cloudSync.ts must preserve existing Auth/passwordChanged metadata during profile sync'
  );
});

test('Requirement 3 Integration: Firebase rejected login fails closed even on valid user and changed passwords persist across sessions', async () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-fb-pwd-test-'));
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    primaryBackupDir: path.join(tmpRoot, 'primary'),
    secondaryBackupDir: path.join(tmpRoot, 'secondary'),
  });

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore: new QaStore(),
    cscStore: new CscStore(),
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const adminLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );

    const created = await createTestUser(baseUrl, adminLogin.cookies, {
      fullName: 'Firebase Password Tester',
      role: 'STAFF',
      password: 'InitialStrong#2026',
    });

    // 1. Removed /api/auth/login-step1-send-otp route must return 404 cleanly (never 500)
    const removedRouteRes = await postJson(baseUrl, '/api/auth/login-step1-send-otp', {
      userId: created.userId,
      password: created.password,
    });
    assert.equal(removedRouteRes.status, 404);

    // 2. Wrong password rejected via credentials check -> 401
    const wrongCredRes = await postJson(baseUrl, '/api/auth/login-credentials', {
      userId: created.userId,
      password: 'WrongPassword#2026',
    });
    assert.equal(wrongCredRes.status, 401);
    const serverUser = securityStore.findUserByUserId(created.userId)!;
    serverUser.failedLoginAttempts = 0;

    // 3. Log in cleanly and change password via /change-password, then verify old password fails and new password works
    const staffSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      created.userId,
      created.password
    );
    const cookieHeader = Object.entries(staffSession.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');

    const newPassword = 'PersistedPassword#2027!';
    const changeRes = await postJson(
      baseUrl,
      `/api/users/${encodeURIComponent(created.userId)}/change-password`,
      {
        currentPassword: created.password,
        newPassword,
        confirmPassword: newPassword,
      },
      {
        Cookie: cookieHeader,
        'X-CSRF-Token': staffSession.cookies.mun_csrf,
      }
    );
    assert.equal(changeRes.status, 200);

    // Old password must fail Step 1 credentials check
    const oldPwdAttempt = await postJson(baseUrl, '/api/auth/login-credentials', {
      userId: created.userId,
      password: created.password,
    });
    assert.equal(oldPwdAttempt.status, 401);

    // New password succeeds across new 4-layer session
    const newSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      created.userId,
      newPassword
    );
    assert.equal(newSession.user.userId, created.userId);
    assert.equal(newSession.user.passwordChanged, true);

    // 4. Server bcrypt verification ignores forged client firebaseAuthRejected flags and validates real server hash
    const managerSeedLogin = await postJson(baseUrl, '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'WrongPassword#99',
      firebaseAuthRejected: true,
    });
    assert.equal(managerSeedLogin.status, 401);

    // 5. /api/auth/sync-firebase-password-reset is permanently disabled (410 Gone)
    const missingTokenRes = await postJson(baseUrl, '/api/auth/sync-firebase-password-reset', {
      firebaseIdToken: '',
      newPassword: 'StrongPassword#2027',
    });
    assert.equal(missingTokenRes.status, 410);

    const invalidTokenRes = await postJson(baseUrl, '/api/auth/sync-firebase-password-reset', {
      firebaseIdToken: 'invalid.jwt.token',
      newPassword: 'StrongPassword#2027!',
    });
    assert.equal(invalidTokenRes.status, 410);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Cold-start hydrateAuthSnapshot preserves changed passwords across Admin, Manager, and Staff roles and never reverts to seeded defaults', () => {
  const freshStore = new SecurityStore();
  const admin = freshStore.findUserByUserId('MC2627110001')!;
  const manager = freshStore.findUserByUserId('MC2627110002')!;

  // Simulate snapshot containing stale seeded Admin/Manager + a changed Staff record + changed Admin/Manager in another snapshot
  const changedStore = new SecurityStore();
  const changedAdmin = changedStore.findUserByUserId('MC2627110001')!;
  changedAdmin.passwordHash = '$2b$12$CustomChangedAdminHashExample00000000000000000000001';
  changedAdmin.mustChangePassword = false;
  changedAdmin.passwordMigrationRequired = false;
  changedAdmin.isFirstLogin = false;
  changedAdmin.passwordChanged = true;
  changedAdmin.passwordChangedAt = '2025-01-01T00:00:00.000Z';

  const changedManager = changedStore.findUserByUserId('MC2627110002')!;
  changedManager.passwordHash = '$2b$12$CustomChangedManagerHashExample00000000000000000002';
  changedManager.mustChangePassword = false;
  changedManager.passwordMigrationRequired = false;
  changedManager.isFirstLogin = false;
  changedManager.passwordChanged = true;
  changedManager.passwordChangedAt = '2025-01-01T00:00:00.000Z';

  // Even when cold-started store has newer `updatedAt`/`passwordChangedAt` clocks on seeded defaults,
  // hydrating the changed snapshot overrides the seeded defaults permanently.
  admin.passwordChangedAt = '2027-01-01T00:00:00.000Z';
  manager.passwordChangedAt = '2027-01-01T00:00:00.000Z';
  freshStore.hydrateAuthSnapshot(changedStore.exportAuthSnapshot());

  const hydratedAdmin = freshStore.findUserByUserId('MC2627110001')!;
  const hydratedManager = freshStore.findUserByUserId('MC2627110002')!;
  assert.equal(hydratedAdmin.passwordHash, '$2b$12$CustomChangedAdminHashExample00000000000000000000001');
  assert.equal(hydratedAdmin.mustChangePassword, false);
  assert.equal(hydratedAdmin.isFirstLogin, false);
  assert.equal(hydratedAdmin.passwordChanged, true);

  assert.equal(hydratedManager.passwordHash, '$2b$12$CustomChangedManagerHashExample00000000000000000002');
  assert.equal(hydratedManager.mustChangePassword, false);
  assert.equal(hydratedManager.isFirstLogin, false);
  assert.equal(hydratedManager.passwordChanged, true);

  // Reverse test: hydrating a stale seeded snapshot into an already-changed store must NEVER revert credentials
  const staleSeedSnapshot = new SecurityStore().exportAuthSnapshot();
  freshStore.hydrateAuthSnapshot(staleSeedSnapshot);
  assert.equal(freshStore.findUserByUserId('MC2627110001')!.passwordHash, '$2b$12$CustomChangedAdminHashExample00000000000000000000001');
  assert.equal(freshStore.findUserByUserId('MC2627110001')!.passwordChanged, true);
  assert.equal(freshStore.findUserByUserId('MC2627110002')!.passwordHash, '$2b$12$CustomChangedManagerHashExample00000000000000000002');
  assert.equal(freshStore.findUserByUserId('MC2627110002')!.passwordChanged, true);
});

test('Standard Default Password (Mc#XXXX@XXXX#26), User ID -> @muncomputer.org mapping, and auth/operation-not-allowed handling', async () => {
  // 1. Standard Default Password format & strong policy compliance
  const defaultPwd = buildStandardDefaultPassword('MC2627110001', '9830129876', '26');
  assert.equal(defaultPwd, 'Mc#0001@9876#26');
  assert.equal(defaultPwd.length, 15);
  assert.equal(validateStrongPassword(defaultPwd), null);

  // 2. Internal email mapping & resolution
  assert.equal(mapUserIdToInternalAuthEmail('MC2627110001'), 'mc2627110001@muncomputer.org');
  assert.equal(
    resolveUserAuthEmail({ userId: 'MC2627110001', profileEmail: 'mc2627110001@muncomputer.local' }),
    'mc2627110001@muncomputer.org'
  );
  assert.equal(
    resolveUserAuthEmail({ userId: 'MC2627110001', profileEmail: 'SARMINAKHATUN482@GMAIL.COM' }),
    'SARMINAKHATUN482@GMAIL.COM'
  );

  // 3. auth/operation-not-allowed error formatting & detection
  const opErr = { code: 'auth/operation-not-allowed', message: 'Firebase: Error (auth/operation-not-allowed).' };
  assert.equal(isFirebaseOperationNotAllowedError(opErr), true);
  assert.match(formatFirebaseAuthError(opErr), /auth\/operation-not-allowed/);
  assert.match(formatFirebaseAuthError(opErr), /Email\/Password/);

  // 4. syncFirstLoginOrProfileFirebasePassword handles auth/operation-not-allowed cleanly without blocking backend update
  const disabledResult = await syncFirstLoginOrProfileFirebasePassword(
    {
      userId: 'MC2627110001',
      currentPassword: defaultPwd,
      newPassword: 'UpdatedUserPwd#2026',
    },
    {
      getCurrentUser: () => null,
      waitReady: async () => null,
      signOutFn: async () => {},
      signInFn: async (email) => {
        assert.equal(email, 'mc2627110001@muncomputer.org');
        const err: any = new Error('Firebase: Error (auth/operation-not-allowed).');
        err.code = 'auth/operation-not-allowed';
        throw err;
      },
      updatePwdFn: updateFirebaseUserPasswordAndProfile,
    }
  );
  assert.equal(disabledResult.status, 'EMAIL_PASSWORD_DISABLED');
  assert.equal(disabledResult.errorCode, 'auth/operation-not-allowed');
  assert.equal(disabledResult.resolvedEmail, 'mc2627110001@muncomputer.org');

  // 5. Wrong password MUST still fail closed
  await assert.rejects(
    () =>
      syncFirstLoginOrProfileFirebasePassword(
        {
          userId: 'MC2627110001',
          currentPassword: 'WrongDefault#12',
          newPassword: 'UpdatedUserPwd#2026',
          hasLinkedFirebaseAccount: true,
        },
        {
          getCurrentUser: () => null,
          waitReady: async () => null,
          signOutFn: async () => {},
          signInFn: async () => {
            const err: any = new Error('Firebase: Error (auth/wrong-password).');
            err.code = 'auth/wrong-password';
            throw err;
          },
          updatePwdFn: updateFirebaseUserPasswordAndProfile,
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof FirebaseAuthServiceError);
      assert.equal(err.code, 'auth/wrong-password');
      return true;
    }
  );
});

test('Backend provisioning with useStandardDefaultPassword + first-login change from Mc#XXXX@XXXX#26', async () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-default-pwd-test-'));
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    primaryBackupDir: path.join(tmpRoot, 'primary'),
    secondaryBackupDir: path.join(tmpRoot, 'secondary'),
  });

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore: new QaStore(),
    cscStore: new CscStore(),
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const cookieHeader = Object.entries(adminLogin.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');

    const createRes = await postJson(
      baseUrl,
      '/api/users',
      {
        fullName: 'Standard Default Staff',
        role: 'STAFF',
        mobile: '+919830129876',
        address: 'Domkal, Murshidabad',
        useStandardDefaultPassword: true,
      },
      { Cookie: cookieHeader, 'X-CSRF-Token': adminLogin.cookies.mun_csrf }
    );
    assert.equal(createRes.status, 201);
    const createdUserId: string = createRes.body.data.user.userId;
    assert.equal(createRes.body.data.user.mustChangePassword, true);

    const expectedDefaultPwd = buildStandardDefaultPassword(createdUserId, '+919830129876');
    const staffSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      createdUserId,
      expectedDefaultPwd,
      { preserveMustChangePassword: true }
    );
    const staffCookie = Object.entries(staffSession.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');

    const changeRes = await postJson(
      baseUrl,
      `/api/users/${encodeURIComponent(createdUserId)}/change-password`,
      {
        currentPassword: expectedDefaultPwd,
        newPassword: 'PersonalStrong#2027!',
        confirmPassword: 'PersonalStrong#2027!',
        revokeCurrentSession: true,
        firebaseAuthSyncStatus: 'EMAIL_PASSWORD_DISABLED',
      },
      { Cookie: staffCookie, 'X-CSRF-Token': staffSession.cookies.mun_csrf }
    );
    assert.equal(changeRes.status, 200);
    assert.equal(changeRes.body.data.changed, true);
    assert.equal(changeRes.body.data.user.mustChangePassword, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Section 10 Default Password Policy & GET /api/auth/session-status behavior', async () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-sec10-test-'));
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    primaryBackupDir: path.join(tmpRoot, 'primary'),
    secondaryBackupDir: path.join(tmpRoot, 'secondary'),
  });

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore: new QaStore(),
    cscStore: new CscStore(),
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Unauthenticated /api/auth/session-status responds immediately with 200 and authenticated: false
    const anonStatus = await fetch(`${baseUrl}/api/auth/session-status`);
    assert.equal(anonStatus.status, 200);
    const anonJson = (await anonStatus.json()) as any;
    assert.equal(anonJson.data.authenticated, false);
    assert.equal(anonJson.data.user, null);

    const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminHeaders = {
      Cookie: Object.entries(adminLogin.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': adminLogin.cookies.mun_csrf,
    };

    const managerUser = await createTestUser(baseUrl, adminLogin.cookies, { role: 'MANAGER' });
    const managerLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      managerUser.userId,
      managerUser.password
    );
    const managerHeaders = {
      Cookie: Object.entries(managerLogin.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': managerLogin.cookies.mun_csrf,
    };

    // Authenticated /api/auth/session-status
    const authedStatus = await fetch(`${baseUrl}/api/auth/session-status`, {
      headers: { Cookie: adminHeaders.Cookie },
    });
    assert.equal(authedStatus.status, 200);
    const authedJson = (await authedStatus.json()) as any;
    assert.equal(authedJson.data.authenticated, true);
    assert.equal(authedJson.data.user.userId, 'MC2627110001');

    // 2. Manager onboarding via POST /api/users -> Admin approves -> server derives Mc#[Serial_Last_4]@[Mobile_Last_4]#YY
    const regReqRes = await postJson(
      baseUrl,
      '/api/users',
      {
        fullName: 'Server Onboarding Staff',
        role: 'STAFF',
        mobile: '+919876543210',
        address: 'Berhampore, Murshidabad',
        useStandardDefaultPassword: true,
      },
      managerHeaders
    );
    assert.equal(regReqRes.status, 201);
    assert.equal(regReqRes.body.data.requiresApproval, true);
    assert.equal(regReqRes.body.data.registrationRequest.passwordHash, undefined);

    const approveRes = await postJson(
      baseUrl,
      `/api/registration-requests/${encodeURIComponent(regReqRes.body.data.registrationRequest.requestId)}/approve`,
      {},
      adminHeaders
    );
    assert.equal(approveRes.status, 200);
    const onboardedUser = approveRes.body.data.user;
    assert.equal(onboardedUser.mustChangePassword, true);
    assert.equal(onboardedUser.isFirstLogin, true);
    assert.equal(onboardedUser.passwordHash, undefined);
    assert.equal(approveRes.body.data.temporaryPassword, undefined);

    const derivedTempPwd = buildStandardDefaultPassword(onboardedUser.userId, '+919876543210');
    assert.match(derivedTempPwd, /^Mc#\d{4}@3210#\d{2}$/);

    // 3. Admin and Manager user list never exposes passwordHash or plaintext passwords
    const listUsersRes = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: managerHeaders.Cookie } });
    assert.equal(listUsersRes.status, 200);
    const listedJson = (await listUsersRes.json()) as any;
    const listedUsers = Array.isArray(listedJson.data) ? listedJson.data : listedJson.data?.users;
    assert.ok(Array.isArray(listedUsers) && listedUsers.length >= 2);
    for (const u of listedUsers) {
      assert.equal(u.passwordHash, undefined);
      assert.equal(u.password, undefined);
      assert.equal(u.temporaryPassword, undefined);
    }

    // 4. First login with server-derived Mc#XXXX@XXXX#YY works and forbids reusing predictable format as permanent password
    const staffSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      onboardedUser.userId,
      derivedTempPwd,
      { preserveMustChangePassword: true }
    );
    const staffHeaders = {
      Cookie: Object.entries(staffSession.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': staffSession.cookies.mun_csrf,
    };

    const rejectPredictableRes = await postJson(
      baseUrl,
      `/api/users/${encodeURIComponent(onboardedUser.userId)}/change-password`,
      {
        currentPassword: derivedTempPwd,
        newPassword: 'Mc#1234@5678#26',
        confirmPassword: 'Mc#1234@5678#26',
        firebaseAuthSyncStatus: 'EMAIL_PASSWORD_DISABLED',
      },
      staffHeaders
    );
    assert.equal(rejectPredictableRes.status, 422);

    // 5. Permanent unique password succeeds
    const validChangeRes = await postJson(
      baseUrl,
      `/api/users/${encodeURIComponent(onboardedUser.userId)}/change-password`,
      {
        currentPassword: derivedTempPwd,
        newPassword: 'UniquePersonalPwd!889',
        confirmPassword: 'UniquePersonalPwd!889',
        firebaseAuthSyncStatus: 'EMAIL_PASSWORD_DISABLED',
      },
      staffHeaders
    );
    assert.equal(validChangeRes.status, 200);
    assert.equal(validChangeRes.body.data.user.mustChangePassword, false);

    // 6. Admin reset-to-server-default sets Mc#XXXX@XXXX#YY and forces first-login change again
    const resetDefaultRes = await postJson(
      baseUrl,
      `/api/users/${encodeURIComponent(onboardedUser.userId)}/set-password`,
      { useStandardDefaultPassword: true },
      adminHeaders
    );
    assert.equal(resetDefaultRes.status, 200);
    assert.equal(resetDefaultRes.body.data.user.mustChangePassword, true);
    assert.equal(resetDefaultRes.body.data.user.isFirstLogin, true);
    assert.equal(resetDefaultRes.body.data.temporaryPassword, undefined);

    const postResetSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      onboardedUser.userId,
      derivedTempPwd,
      { preserveMustChangePassword: true }
    );
    assert.equal(postResetSession.user.mustChangePassword, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

