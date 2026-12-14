# MUN COMPUTER ERP — AUTH BLOCKER RESOLUTION AUDIT REPORT (STRICT READ-ONLY)

**Audit Mode:** STRICT READ-ONLY (Zero source, test, CSS, UI, Firestore, rule, or configuration edits)  
**Scope:** `AUTH-CONF-01..17`, `AUTH-POT-01..04`, `AUTH-NR-01..04` + Blocker 1–4 & Environment Parity  
**Accounts Audited Separately:** Master Admin `MC2627110001` (`SARMINA KHATUN`) and Manager `MC2627110002` (`MAMUN REJA`). *(`MC2627120001` appears strictly as an auto-generated `STAFF` test fixture in automated tests and is never treated as Manager.)*  
**Locked Login UI Baseline:** `docs/LOGIN-DESIGN-LOCK.md` (`tests/login_ui_lock.test.ts` — `3/3 PASS`, hashes unchanged).

---

## 1. Executive Verdict

**VERDICT: `REPAIR_HOLD`**

Repair execution must **remain on hold** pending explicit owner policy approval and pre-repair parity verification because:
1. All **4 local blockers** are **`CONFIRMED`** in the current `/app/applet` codebase (`server/phase08/phase08Store.ts`, `server/authRoutes.ts`, `server/firebaseAdminDb.ts`, `server/app.ts`, `server/phase08/phase08Routes.ts`).
2. Active test suites contain **irreconcilable security-contract contradictions** across `tests/sl01_20_hardening.test.ts`, `tests/phase2_auth_and_sync.test.ts`, `tests/real_firestore_emulator_integration.test.ts`, and `tests/persistence_password.test.ts` that cannot be resolved safely without owner sign-off on the authoritative `STAFF` 4-layer TOTP policy and global 3-device blocking policy (and without violating the rule against modifying tests merely to force a pass).
3. `/app/applet` shows **uncommitted post-manifest drift** relative to `WINDOWS_SAFE_SYNC_MANIFEST.md` and `SANDBOX_SOURCE_INTEGRITY_REPORT.md`, contains `.firebaserc` (`appmuncomputerorg`) vs `firebase-applet-config.json` (`tensile-setup-mbcxw`) divergence, lacks `.git` history and `package-lock.json`, and **cannot verify live Firestore Emulator, Windows Reference, Staging, or Production** (`BLOCKED` / `INCONCLUSIVE` externally).

---

## 2. Blocker-by-Blocker Findings & Environment Parity

### Blocker 1 — Global Three-Device Quota (`AUTH-CONF-03` + Active Bypass) — **`CONFIRMED` (`LOCAL`)**
- **Intent of Security Control:** Operational accounts (`ADMIN`, `MANAGER`, `STAFF`) share **one global pool** of `MAX_GLOBAL_APPROVED_DEVICES = 3` trusted device IDs (`server/phase08/phase08Store.ts:525–526`). Any 4th unrecognized physical device must register as `PENDING_VERIFICATION`, receive `403 DEVICE_APPROVAL_REQUIRED` (`quotaExceeded: true`), issue **zero** session cookies, and remain blocked by session validation until Master Admin calls `approveOrRecoverDevice` (`POST /api/v1/security/devices/:deviceId/approve`, optionally replacing an existing device with `replaceDeviceId`).
- **Observed Defect in Current Code (`server/phase08/phase08Store.ts`):**
  - Lines `606–608`: Existing `PENDING_VERIFICATION` devices are silently promoted to `'TRUSTED'` on touch (`if (existing.verificationStatus === 'PENDING_VERIFICATION') { existing.verificationStatus = 'TRUSTED'; }`).
  - Line `622`: New devices unconditionally receive `const status: RegisteredDeviceRecord['verificationStatus'] = 'TRUSTED';` — `OPERATIONAL_DEVICE_ROLES` and `summary.approvedDeviceCount >= MAX_GLOBAL_APPROVED_DEVICES` are completely ignored inside `registerOrTouchDevice`.
  - Line `652`: `const quotaExceeded = false;` is hardcoded.
  - Even on the read path (`server/app.ts:1667–1683`), `evaluateSessionToken` checks ONLY `REVOKED` and `SUSPICIOUS` in RAM, whereas `verifyActiveSessionInFirebase` (`server/firebaseAdminDb.ts:3331–3339`) rejects **any** `verificationStatus !== 'TRUSTED'` (which includes `PENDING_VERIFICATION`). Thus RAM-only mode and Firestore-backed mode disagree on `PENDING_VERIFICATION`.
- **Route Gate Impact:** Neither `/api/auth/verify-sms-otp` (`server/authRoutes.ts:1607–1684`) nor `/api/auth/verify-totp` (`server/authRoutes.ts:2058–2135`) checks `device.verificationStatus === 'PENDING_VERIFICATION'` or `regOutcome.quotaExceeded`; both only block `'REVOKED' | 'SUSPICIOUS'`.

---

### Blocker 2 — STAFF Layer-4 TOTP (`AUTH-CONF-10`) — **`CONFIRMED` (`LOCAL`)**
- **Complete Auth Sequence Trace:**
  1. **Layer 1 (`POST /api/auth/login-credentials`, `server/authRoutes.ts:540–792`):** Validates password/lockout for Admin, Manager, and Staff; returns `{ challengeId: ch1.*, nextStep: 'CAPTCHA', captcha }` with **zero session cookies**.
  2. **Layer 2 (`POST /api/auth/verify-captcha`, `server/authRoutes.ts:797–1031`):** Consumes `ch1`, verifies CAPTCHA nonce, dispatches Fast2SMS OTP, returns `{ challengeId: ch2.*, nextStep: 'SMS_OTP' }` with **zero session cookies**.
  3. **Layer 3 (`POST /api/auth/verify-sms-otp`, `server/authRoutes.ts:1373–1848`):**
     - Line `1447–1448`: `const requiresMandatoryTotp = user.role === 'ADMIN' || user.role === 'MANAGER' || store.isMasterAdminUser(user);`
     - **Admin (`MC2627110001`) & Manager (`MC2627110002`):** Enter `if (requiresMandatoryTotp)` (`lines 1450–1565`), auto-provision un-enrolled secret if needed, seal `ch3.*`, and return `{ nextStep: 'TOTP', challengeId: ch3.* }` with **zero session cookies**. No Stage 1–3 cookie bypass exists for Admin or Manager.
     - **Staff (`role === 'STAFF'`):** **Always skips `if (requiresMandatoryTotp)`**, falling directly into `lines 1567–1838`, which calls `registerOrTouchDevice`, creates `sess1.*` + `mun_session` + `mun_csrf` cookies, and returns `200 OK { user, csrfToken, accessToken, session }` at Stage 3 — **even if `user.totpEnabled` is `true` or `false`!** Note that for `STAFF`, even an account with `totpEnabled: true` bypasses Layer 4 TOTP entirely during login because `requiresMandatoryTotp` does not check `user.totpEnabled` either.
  4. **Layer 4 (`POST /api/auth/verify-totp`, `server/authRoutes.ts:1853–2275`):** Only reachable by `ADMIN` and `MANAGER` (canonical flow); verifies 6-digit TOTP or single-use recovery code (`lines 1892–2026`), registers device, mints `sess1.*` cookies.
- **UI Behavior (`frontend/pages/LoginPage.tsx:470–508`):** The locked LoginPage already supports transitioning cleanly to Layer-4 TOTP (`setStep('TOTP')`) whenever `/api/auth/verify-sms-otp` responds with `nextStep === 'TOTP'`. Only line `470` (`if (res.data.user && res.data.nextStep !== 'TOTP')`) accepts the server's 3-layer shortcut when the backend emits a user without `nextStep: 'TOTP'`. Thus restoring `STAFF` 4-layer TOTP on the server requires **zero changes to `LoginPage.tsx` or locked CSS**.

---

### Blocker 3 — First-Login Password Persistence (`tests/persistence_password.test.ts`) — **`CONFIRMED` (`LOCAL`)**
- **Exact Failing Assertions (Directly Observed in `npx tsx --test tests/persistence_password.test.ts` -> Exit `1`, `2 PASS / 2 FAIL`):**
  1. Subtest 1 (`tests/persistence_password.test.ts:471` -> helper `loginAcrossRestart` at `tests/persistence_password.test.ts:217`):
     `AssertionError [ERR_ASSERTION]: Expected TOTP secret for MC2627120001`
  2. Subtest 2 (`tests/persistence_password.test.ts:758` -> helper `loginAcrossRestart` at `tests/persistence_password.test.ts:217`):
     `AssertionError [ERR_ASSERTION]: Expected TOTP secret for MC2627120001`
  *(Subtests 3 and 4 at lines `955` and `1138` passed.)*
- **Exact Root Cause Chain (Production Regression + Asymmetric Test Helper):**
  1. In both failing subtests, Boot #1 calls `createTestUser(..., { role: 'STAFF' })` (`lines 264, 669`), generating `STAFF` user `MC2627120001`.
  2. Boot #1 calls `performFourLayerLogin(baseUrl, store, staffUserId, ...)` (`tests/persistence_password.test.ts:271, 677`).
  3. Because `requiresMandatoryTotp` (`server/authRoutes.ts:1447`) excludes `STAFF`, `POST /api/auth/verify-sms-otp` logs `MC2627120001` in at Layer 3 **without** issuing `ch3` or `manualSecret` (`totpEnabled` remains `false`).
  4. In `tests/testAuthHelper.ts:239–242`, `performFourLayerLogin` silently accepts a 3-layer `verify-sms-otp` cookie response without setting `totpData.manualSecret`, so `totpSecrets.set('MC2627120001', ...)` (`persistence_password.test.ts:278, 684`) is never populated.
  5. Across restart in Boot #2, `loginAcrossRestart` (`tests/persistence_password.test.ts:216–235`) **strictly enforces the 4-layer contract**: it asserts `assert.ok(secret, 'Expected TOTP secret for MC2627120001')` (`line 217`) and calls `POST /api/auth/verify-totp` (`line 231`). That assertion fails on Boot #2 line `471` and line `758`.
  6. Note further evidence in Subtest 2 (`lines 773–805`): immediately after `loginAcrossRestart`, lines `776–777` verify `forgotRes.body.data.totpRequired === true` for `MC2627120001` and reject `/api/auth/reset-password` without `totpCode` (`line 785`).
- **Additional Persistence / First-Login Findings Verified in `change-password` & Hydration Paths:**
  - `POST /api/users/:id/change-password` (`server/app.ts:3158–3316`) trims whitespace (`cleanCurrent`, `cleanNew`, `cleanConfirm`), updates `passwordHash`, `passwordHistory`, `passwordChangedAt`, clears `mustChangePassword`/`passwordMigrationRequired`/`isFirstLogin`, and sets `passwordChanged = true`.
  - However, `app.ts:3273, 3310, 3311` execute `store.saveSnapshot()`, `persistSecurityState()`, AND `persistRuntimeState(undefined, false)` *after* `syncUserRecordToFirebase` + `syncSessionRecordToFirebase` (`lines 3247–3252`), causing **15–31 Firestore writes** per password change (`AUTH-CONF-17`) instead of a bounded auth write.
  - Meanwhile, in `evaluateSessionToken` (`server/app.ts:1632–1642`) and `verifyActiveSessionInFirebase` (`server/firebaseAdminDb.ts:3389–3422`), first-login clearance relies on comparing `passwordChangedAt` / `updatedAt` timestamps and un-revoked `sess1.*` claims when warm workers haven't invalidated cross-instance RAM maps.

---

### Blocker 4 — Atomic Rollback & Concurrency Gaps — **`CONFIRMED` (`LOCAL`)**

1. **Device Quota Reservation vs Auth Session Creation Split (`server/authRoutes.ts` & `server/firebaseAdminDb.ts`):**
   - Both `/api/auth/verify-sms-otp` (`lines 1594–1643` vs `1750–1757`) and `/api/auth/verify-totp` (`lines 2045–2094` vs `2205–2212`) commit `runGlobalDeviceQuotaTransaction` (`registeredDevices` + `systemSecurity/global_device_quota`) **before** `consumeAuthChallengeInFirebase` and `syncUserRecordToFirebase` / `syncSessionRecordToFirebase`.
   - If step 2 fails (`line 1758` / `line 2218`), the `catch` handler restores `user`, `store.sessions`, and `authChallenges` in RAM, **leaving the Firestore `registeredDevices` and `global_device_quota` commit orphaned and un-rolled-back**.
   - Inside `runGlobalDeviceQuotaTransaction` (`server/firebaseAdminDb.ts:2140`), `const colSnap = await devicesCol.get()` is a **non-transactional collection read** outside `tx.get(...)`, and when `!firestore` (or fallback in `phase08Routes.ts:481–498`), `commitDomainToFirestore('phase08', bundle)` writes outside any transaction sentinel fence.
2. **TOTP Verification & Recovery Code Concurrency (`server/authRoutes.ts:1853–2231` & `server/firebaseAdminDb.ts:1893–1939`):**
   - `verify-totp` reads `user` non-transactionally via `refreshUserRecordFromFirebase` (`line 1864`), validates `lastTotpStepUsed` / `recoveryCodeHashes` in RAM (`lines 1897–2025`), splices `user.recoveryCodeHashes` in memory (`line 1927`), and only later calls `consumeAuthChallengeInFirebase(prevChallengeSnap.id)` followed by **non-atomic** `Promise.all([syncUserRecordToFirebase, syncSessionRecordToFirebase, ...])` (`lines 2205–2212`).
   - Because `consumeAuthChallengeInFirebase` only transactionally fences `auth_challenges/<ch3>`, **two distinct `ch3` challenges** (from two concurrent logins for the same account) on Instance A and Instance B can both consume their own `ch3` and both accept the **same single-use `recoveryCode` or 30s TOTP code** (`[200, 200]` instead of `[200, 403/401]`, confirming `AUTH-CONF-05`).
   - Also in `/verify-totp` (`lines 2206–2224`): `consumeAuthChallengeInFirebase` executes *before* `Promise.all([syncUserRecordToFirebase, syncSessionRecordToFirebase])`; if `syncSessionRecordToFirebase` throws, `auth_challenges/<ch3>` is already marked `CONSUMED` in Firestore while RAM puts `prevChallengeSnap` back into `store.authChallenges`, creating split-brain retry behavior.
3. **Stale `pendingTotpSecretEncrypted` on Authenticator Reset (`server/authRoutes.ts:3183, 3228–3253, 3514–3519` — `AUTH-CONF-04`):**
   - `POST /api/auth/totp/setup` writes `actor.pendingTotpSecretEncrypted` (`line 3183`).
   - `POST /api/auth/admin/reset-authenticator/:userId` (`lines 3514–3519`) clears `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, `lastTotpStepUsed`, `recoveryCodeHashes` — **omitting `target.pendingTotpSecretEncrypted = undefined`!**
   - Consequently, a user can still confirm setup using the *pre-reset* pending secret (`lines 3228–3230`) on `POST /api/auth/totp/confirm-setup` / `enable`.
4. **Password Change / Reset Partial-Write & Cache Staleness (`server/app.ts:3247–3271`, `server/authRoutes.ts:3019–3045`):**
   - `Promise.all([syncUserRecordToFirebase(target), ...sessionsToSync.map(syncSessionRecordToFirebase)])` is not a Firestore `WriteBatch` or `runTransaction`. If `syncUserRecordToFirebase` succeeds (`auth_users` password updated) and one session write fails, the `catch` block restores `target.passwordHash` in RAM (`Object.assign(target, prevTarget)`), **leaving Firestore `auth_users` updated with the new password while local RAM holds the old password**.
   - Additionally, **cross-instance session revocation (`AUTH-CONF-01`) & status lock propagation (`AUTH-CONF-09`)**:
     - `change-password` (`app.ts:3175`), `set-password` (`app.ts:3444`), `status` (`app.ts:3617`), `DELETE /api/users/:id` (`app.ts:3727`), `reset-password` (`authRoutes.ts:3009`), `admin/reset-authenticator` (`authRoutes.ts:3524`), `emergency/lock-user` (`phase08Routes.ts:1156`), and `emergency/revoke-all-sessions` (`phase08Routes.ts:1222`) revoke ONLY sessions inside the handling worker's `store.sessions` Map. Active sessions in Firestore created on *other* serverless instances are never queried/revoked in a batch, and no monotonic `sessionsRevokedAfter` user timestamp is stamped/checked during session evaluation.
     - Legacy `/api/sessions` (`app.ts:4458–4480`) reads `store.sessions` in RAM without Firestore verification, and `/api/auth/logout` (`authRoutes.ts:3699`) does not fail closed across warm instances hitting `/api/sessions`.
     - Warm-instance user status checks also remain vulnerable to cached RAM state across instances within hydration/cache windows (`AUTH-CONF-09`).

---

### Audit Task 5 — Environment Parity Assessment

| Environment | Observed Reality | Parity Status vs Authoritative / Production |
|---|---|---|
| **`LOCAL` (`/app/applet`)** | Exists on disk. **No `.git` directory**; **`bun.lock` present, no `package-lock.json`** (contravening `.github/workflows/ci-cd-qa.yml` expectations); `eslint.config.mjs` ignores `frontend/**/*`, `server/**/*`, `src/**/*`, `tests/**/*`. **Hash drift detected after Dec 13 manifest (`SANDBOX_SOURCE_INTEGRITY_REPORT.md` / `WINDOWS_SAFE_SYNC_MANIFEST.md`):** `server/authRoutes.ts` (`a599edd5...` vs `5859284c...`), `server/app.ts` (`d0f1aedc...` vs `b0802e8d...`), `server/firebaseAdminDb.ts` (`a81860d9...` vs `0c0c5e85...`). Project config split: `.firebaserc` points to `appmuncomputerorg`, whereas `/firebase-applet-config.json` points to `tensile-setup-mbcxw` / `ai-studio-muncomputerbms31-baf6cc03-2c5b-4601-9b1a-b4739897e867`. `tests/login_ui_lock.test.ts` passes (`3/3`), `npm run lint` passes (`exit 0`), `tests/persistence_password.test.ts` fails (`2/4`). | **DRIFTED / UNRECONCILED** |
| **`WINDOWS_REFERENCE`** (`C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`) | Filesystem and Git commit/status inaccessible from this sandbox container. Cannot verify whether local Dec 13–14 sandbox edits (`authRoutes.ts`, `phase08Store.ts`, `tests/*`) exist in Windows repo or match `HEAD`. | **`BLOCKED` / `NOT VERIFIED`** |
| **`STAGING`** | No staging deployment URL, build ID, commit SHA, or runtime env accessible from sandbox. | **`BLOCKED` / `NOT VERIFIED`** |
| **`PRODUCTION`** (`https://app.muncomputer.org/` / GCP `appmuncomputerorg`) | No live Vercel deployment manifest, build commit SHA, Vercel env vars, or live `appmuncomputerorg` Firestore state/rules verification possible from read-only sandbox (Java/Firestore Emulator also unavailable here). | **`BLOCKED` / `NOT VERIFIED`** |

---

## 3. Exact Source Files and Function Names

| Domain | File Path | Exact Function / Route Handler | Lines |
|---|---|---|---|
| **3-Device Quota Store** | `server/phase08/phase08Store.ts` | `Phase08Store.getGlobalApprovedDevicesSummary` | `557–580` |
| **3-Device Quota Registration** | `server/phase08/phase08Store.ts` | `Phase08Store.registerOrTouchDevice` | `582–661` |
| **3-Device Approve/Replace/Recover** | `server/phase08/phase08Store.ts` | `Phase08Store.approveOrRecoverDevice`, `revokePhysicalDevice` | `663–823` |
| **3-Device Quota Firestore Tx** | `server/firebaseAdminDb.ts` | `runGlobalDeviceQuotaTransaction` | `2094–2260+` |
| **Device Admin Routes** | `server/phase08/phase08Routes.ts` | `commitFallbackDeviceStateIfNeeded`, `handleApproveDevice`, `/devices/:deviceId/reject`, `/recover`, `/suspicious`, `/revoke` | `481–1134` |
| **Emergency Lock / Force Logout** | `server/phase08/phase08Routes.ts` | `/emergency/lock-user/:userId`, `/emergency/revoke-all-sessions/:userId` | `1136–1260+` |
| **Auth L1–L4 & TOTP Endpoints** | `server/authRoutes.ts` | `/api/auth/login-credentials`, `/verify-captcha`, `/verify-sms-otp`, `/verify-totp`, `/forgot-password`, `/reset-password`, `/totp/setup`, `handleConfirmTotpSetup`, `/recovery-codes/regenerate`, `/admin/reset-authenticator/:userId`, `/logout`, `/session-status`, `/refresh`, `/sessions/:id/revoke` | `540–4298` |
| **Locked Login UI** | `frontend/pages/LoginPage.tsx` | `handleSendOtpFlow`, `handleMainLoginSubmit`, `handleTotpSubmit` | `292–560+` |
| **Session Eval & Password Admin** | `server/app.ts` | `evaluateSessionToken`, `/api/users/:id/change-password`, `/api/users/:id/set-password`, `/api/users/:id/status`, `DELETE /api/users/:id`, `/api/sessions`, `DELETE /api/sessions/:id` | `1503–1689`, `3070–3765`, `4458–4537` |
| **Firestore Session & Challenge Tx** | `server/firebaseAdminDb.ts` | `syncUserRecordToFirebase`, `syncSessionRecordToFirebase`, `consumeAuthChallengeInFirebase`, `consumeOtpChallengeInFirebase`, `verifyActiveSessionInFirebase` | `1579–2042`, `3280–3433` |

---

## 4. Conflicting Test Expectations & Authoritative Security Contract

### Authoritative Security Contract (Preserved Baseline)
1. **Sequential 4-Layer Authentication (No Bypass):** `User ID/Email + Password` → `Dynamic CAPTCHA` → `Fast2SMS OTP` → `Google Authenticator TOTP (or single-use Recovery Code)` → authenticated session cookies (`docs/LOGIN-DESIGN-LOCK.md` §3.5, `AGENTS.md` §2.4).
2. **Global 3-Device Quota Across All Operational Accounts:** `ADMIN + MANAGER + STAFF` share `3` max `TRUSTED` devices globally (`Phase08Store.MAX_GLOBAL_APPROVED_DEVICES = 3`). The **4th unrecognized device MUST receive `403 DEVICE_APPROVAL_REQUIRED`**, stay `PENDING_VERIFICATION` without session cookies, and be rejected by session checks (`verifyActiveSessionInFirebase`) unless Master Admin approves or replaces a slot.

### Exact Conflicting Mismatches Across the 3 Compared Test Suites (+ `persistence_password.test.ts`)

| Test File & Location | Current Assertion in File | Matches Authoritative Contract? | Exact Conflict Details |
|---|---|---|---|
| `tests/real_firestore_emulator_integration.test.ts:263–355, 535–645` | Expects **`STAFF` to execute all 4 layers including TOTP (`l3 -> ch3 -> manualSecret -> verify-totp`)**, and asserts **4th operational device (`STAFF2` on Instance B) gets `403 DEVICE_APPROVAL_REQUIRED` (`quotaExceeded: true`)**, plus concurrent approve race yields **`[200, 409]`** capped at 3 in Firestore. | **YES (Authoritative)** | Directly encodes both 4-layer auth for `STAFF` and hard 3-device quota blocking (`403` + `409` race). Currently `# SKIP` in sandbox because Java/Firestore Emulator is absent. |
| `tests/sl01_20_hardening.test.ts:281–346` | Test title literally states **`4th device 403 gate`**, **but body lines `322–341` assert `d4Sms.status === 200`, `d4Sms.cookies.mun_session`, `verificationStatus === 'TRUSTED'`, `approvedDeviceCount === 4`**, and uses 3-layer login for `staff2` (`STAFF`)! | **NO (Weakened / Contradicts Title & Spec)** | Self-contradictory: title promises `4th device 403 gate`, while lines `322–341` were rewritten to validate the regression (`approvedDeviceCount: 4` and 3-layer `STAFF` session creation). |
| `tests/phase2_auth_and_sync.test.ts:860–963` | Asserts `"Non-blocking PENDING_VERIFICATION device handling ... and preserved 3-layer login"`: sets `verificationStatus = 'PENDING_VERIFICATION'` (`line 906`) and asserts `/api/auth/session-status` (`200`, `authenticated: true`), `/api/erp/customers` (`200`), and `registerOrTouchDevice` auto-trusting `PENDING_VERIFICATION` → `'TRUSTED'` (`line 934`). | **NO (Conflicts with 3-Device Gate & Emulator Test)** | Directly contradicts `verifyActiveSessionInFirebase:3333` (`verificationStatus !== 'TRUSTED'` fails closed) and the `PENDING_VERIFICATION` 403 quarantine contract in `real_firestore_emulator_integration.test.ts:559–583`. |
| `tests/persistence_password.test.ts:216–236, 471, 758` vs `tests/testAuthHelper.ts:239–242` | `persistence_password.test.ts` expects `MC2627120001` (`STAFF`) to complete **4-layer login including TOTP** across server restarts (`assert.ok(secret, 'Expected TOTP secret for MC2627120001')`), whereas `testAuthHelper.ts:239–242` silently accepts 3-layer SMS cookies without TOTP in Boot #1. | **`persistence_password.test.ts` aligns with 4-layer; `testAuthHelper.ts` hides drift** | Produces immediate `AssertionError` at `tests/persistence_password.test.ts:217` when `STAFF` Layer-4 TOTP is disabled in `server/authRoutes.ts:1447`. |

---

## 5. Reproduction Evidence and Failing Assertions

All commands below were executed strictly read-only in `/app/applet` during this session:

1. **TypeScript Lint (`npm run lint` -> `tsc --noEmit`):** **PASS** (`exit 0`).
2. **Locked Login UI Suite (`npx tsx --test tests/login_ui_lock.test.ts`):** **PASS** (`3/3`, `exit 0`). Current SHA-256 baseline verified:
   - `frontend/pages/LoginPage.tsx`: `4427536c0dff5779ad17f7379d2386396d1d121ffd3536c3e62bb6a2c40fe0bf`
   - `frontend/css/login-lock.css`: `30d53561c520714eca671738ceff5962648ca205f147c9dd240c92b03adb37b1`
   - `frontend/components/BrandLogo.tsx`: `dc9592c5f4d874d67d219d400ee53df3185acb7c7768583909a36723ef0f9a7c`
   - `frontend/assets/brand.ts`: `97432caa9d05e440eefd45580fc4a56308c03bfed00267848fbc3d7387950790`
   - `frontend/App.tsx`: `b34a779d6e23e0cf3b7e0eed47c0e705125160fea06f165d7e206955463ed06f`
   - `tests/login_ui_lock.test.ts`: `1c513fd49066c3e3fbd660e6f16a8baf2b3a4fcb19962503d951357358842996`
   - `docs/LOGIN-DESIGN-LOCK.md`: `4efb2c83a87aa78b6895f4e86305c9c136455fe20daee8de2d79bcd7bdeb295e`
3. **Persistence & Password Suite (`npx tsx --test tests/persistence_password.test.ts`):** **FAIL** (`2 PASS / 2 FAIL`, `exit 1`):
   - `Subtest 1` (`tests/persistence_password.test.ts:217` called from `:471`):
     `Error: Expected TOTP secret for MC2627120001` (`ERR_ASSERTION`, `operator: '=='`).
   - `Subtest 2` (`tests/persistence_password.test.ts:217` called from `:758`):
     `Error: Expected TOTP secret for MC2627120001` (`ERR_ASSERTION`, `operator: '=='`).
   - `Subtests 3 & 4` (`lines 955, 1138`): **PASS**.
4. **Hardening / Sync / Emulator Suites (`npx tsx --test tests/sl01_20_hardening.test.ts tests/phase2_auth_and_sync.test.ts tests/real_firestore_emulator_integration.test.ts`):**
   - `sl01_20_hardening.test.ts`: `4/4 PASS` (because its 4th-device & STAFF assertions were previously rewritten to assert `200 OK` / `4 TRUSTED devices` and 3-layer login).
   - `phase2_auth_and_sync.test.ts`: `8/8 PASS` (because it asserts `PENDING_VERIFICATION` auto-trusts and does not block requests).
   - `real_firestore_emulator_integration.test.ts`: **`# SKIP`** (no live Firestore Emulator on `127.0.0.1:8080` in sandbox; its strict 403 quota / 409 race / 4-layer STAFF assertions remain unexecuted locally).
5. **Code-Verified Concurrency / Atomicity Repro Points (Static Inspection + Multi-Instance Failure Analysis):**
   - `Phase08Store.registerOrTouchDevice` (`phase08Store.ts:606–652`) unconditionally allows 4th+ devices as `'TRUSTED'`.
   - `authRoutes.ts:1447` bypasses Stage 4 TOTP for `STAFF`.
   - `authRoutes.ts:1897–2212` + `consumeAuthChallengeInFirebase` (`firebaseAdminDb.ts:1893`) fail to transact `auth_users/<userId>` during `verify-totp` / `reset-password`, allowing concurrent single-use recovery code / TOTP replay across two workers (`AUTH-CONF-05`).
   - `authRoutes.ts:3514–3519` leaves `pendingTotpSecretEncrypted` intact on `admin/reset-authenticator` (`AUTH-CONF-04`).

---

## 6. Atomicity and Rollback Risk Matrix

| Operation Flow | Pre-Commit Checks | Remote Writes Executed | Rollback on Partial Failure | Concurrency / Fencing | Severity |
|---|---|---|---|---|---|
| **Device quota reservation & registration** (`/verify-sms-otp`, `/verify-totp`) | None on 4th device (`phase08Store.ts:622`) | 1) `runGlobalDeviceQuotaTransaction` (`registeredDevices` + `systemSecurity/global_device_quota`); 2) later `consumeAuthChallengeInFirebase` + `syncSessionRecordToFirebase` | **BROKEN:** If step 2 throws, `registeredDevices` + quota sentinel remain committed in Firestore while RAM reverts | `withOperationLock` (single-process only) + sentinel doc `txGet`; `devicesCol.get()` at `:2140` is non-transactional; fallback uses non-tx `commitDomainToFirestore` | **HIGH** |
| **TOTP verification & session creation** (`/verify-totp`) | Non-tx `refreshUserRecordFromFirebase` (`:1864`); RAM splice `recoveryCodeHashes` (`:1927`) | Sequential: `consumeAuthChallengeInFirebase(ch3)` then `Promise.all([syncUserRecordToFirebase, syncSessionRecordToFirebase, ...evicted])` | **PARTIAL:** `ch3` can be marked `CONSUMED` in Firestore before `syncSessionRecordToFirebase` fails; `auth_users` & `auth_sessions` are not in one `WriteBatch`/Tx | No Firestore transaction/version check on `auth_users/<userId>`; two concurrent logins (`ch3_A`, `ch3_B`) race past single-use `recoveryCodeHashes` & `lastTotpStepUsed` | **CRITICAL** |
| **Password change & persistence** (`/api/users/:id/change-password`, `/reset-password`) | Non-tx read + bcrypt check + `phase08Store` history check | `Promise.all([syncUserRecordToFirebase, ...sessionsToSync])`, followed by `saveSnapshot()`, `persistSecurityState()`, `persistRuntimeState()` | **SPLIT-BRAIN:** If `auth_users` succeeds and one `auth_sessions` write fails, RAM restores old `passwordHash` (`app.ts:3258`) while Firestore has new `passwordHash`; 15–31 writes | No per-user transaction/revision fence; cross-instance `auth_sessions` not queried/revoked in Firestore | **HIGH** |
| **Session revocation & device removal** (`/logout`, `/set-password`, `/status`, `DELETE /users/:id`, `/devices/:id/revoke`, `/emergency/*`) | Permission + `requireReauth` (where applicable) | Device endpoints use `runGlobalDeviceQuotaTransaction`; user/session endpoints iterate ONLY local worker RAM `store.sessions` | **INCOMPLETE:** Non-atomic `Promise.all` on `auth_users` + local sessions; fallback `commitFallbackDeviceStateIfNeeded` splits session & phase08 writes if `!usedFirestoreTx` | **CROSS-INSTANCE BYPASS:** Sessions issued on Worker B are never in Worker A's `store.sessions`, so they are not tombstoned in `auth_sessions` (`AUTH-CONF-01`); `/api/sessions` trusts local RAM | **CRITICAL** |
| **Admin authenticator reset** (`/admin/reset-authenticator/:userId`) | Role check + `refreshUserRecordFromFirebase` | `Promise.all([syncUserRecordToFirebase({ allowTotpReset: true }), ...localSessions])` | Reverts RAM on error; `target.pendingTotpSecretEncrypted` never cleared | Pre-reset `pendingTotpSecretEncrypted` remains valid (`AUTH-CONF-04`); remote-worker sessions remain active in Firestore | **HIGH** |

---

## 7. Data-Loss and Account-Lockout Risk Assessment

| Risk Scenario | Likelihood | Impact | Existing Protections & Residual Gap |
|---|---|---|---|
| **Master Admin (`MC2627110001`) or Manager (`MC2627110002`) permanent lockout if 3-device quota restored** | **MODERATE** (during rollout / cookie clear) | **HIGH** (Operational halt) | If browser clears `mun_device_bind` cookie when 3 slots are occupied by Admin/Manager/Staff or stale test device IDs, a 4th device ID lands in `PENDING_VERIFICATION` (`403`). **Mitigation requirement before repair:** Master Admin (`MC2627110001`) must have an audited, TOTP+Password recovery path or clean `registeredDevices` inventory (`<=3` active slots) verified in Firestore before flipping quota enforcement live. |
| **Accidental wipe of TOTP secrets or `recoveryCodeHashes`** | **LOW–MODERATE** (under concurrent login/reset) | **CRITICAL** | `syncUserRecordToFirebase` preserves non-empty `totpSecretEncrypted` unless `allowTotpReset: true` (`firebaseAdminDb.ts:1718`), preventing blind overwrite. However, non-transactional `syncUserRecordToFirebase` during concurrent `/verify-totp` + `recovery-codes/regenerate` risks last-write-wins loss of `recoveryCodeHashes`. |
| **Customer records, balances, invoices, legacy Base64 photos** | **NONE (under current read-only audit)** | **CRITICAL (if blindly synced)** | Auth blocker fixes do **not** touch `erpStore`, `financeStore`, `cscStore`, or `customerPhotoStorage.ts`. Risk arises only if `/app/applet` files (`server/app.ts`, `.firebaserc`) are copied blindly to Windows without diffing against `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`. |
| **Split-brain password lockout (`change-password` partial Firestore fail)** | **LOW–MODERATE** | **HIGH** | Because `app.ts:3248–3264` commits `auth_users` and `auth_sessions` concurrently via `Promise.all`, failure of one `syncSessionRecordToFirebase` reverts local worker RAM to the *old* password while Firestore already persists the *new* password, rejecting the user (`401`) on that worker until refresh/restart. |

---

## 8. Minimal Repair Sequence, Dependencies, and Regression Tests

> **Pre-condition:** No source/test edits until Owner grants explicit written approval for each item in Section 9. All repairs must preserve `MC2627110001` & `MC2627110002` credentials/TOTP secrets, all customer/financial data, and the `docs/LOGIN-DESIGN-LOCK.md` UI.

1. **Step 1 — Reconcile Environment Config & Baseline Diff (Before Any Edit)**
   - Compare `/app/applet` against `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` via PowerShell `Get-FileHash` & `git diff`; decide canonical Firebase config (`appmuncomputerorg` vs sandbox `tensile-setup-mbcxw`).
2. **Step 2 — Atomic Auth User / Challenge / Session Commit Helper (`server/firebaseAdminDb.ts`)**
   - Add transactional fence on `auth_users/<userId>` inside `verify-totp` / `reset-password` (for single-use `recoveryCodeHashes`, `lastTotpStepUsed`, `ch3` consumption, and `pendingTotpSecretEncrypted` clearing) plus `WriteBatch`/transactional `auth_users` + `auth_sessions` write and `sessionsRevokedAfter` query-free revocation stamp checked in `verifyActiveSessionInFirebase` and `evaluateSessionToken`.
   - Regression: Concurrent cross-instance `verify-totp` single-use recovery/TOTP replay test (`[200, 403/401]`), cross-instance logout/revocation on `/api/sessions` and `/api/auth/sessions`, `AUTH-CONF-04` pending secret clear test.
3. **Step 3 — Restore Authoritative Global 3-Device Quota (`server/phase08/phase08Store.ts`, `server/authRoutes.ts`, `server/app.ts`)** *(Depends on Owner Approval #2)*
   - Restore `'PENDING_VERIFICATION'` status and `quotaExceeded: true` when `approvedDeviceCount >= 3` inside `registerOrTouchDevice`; remove `PENDING_VERIFICATION` auto-trust on re-touch; fail closed with `403 DEVICE_APPROVAL_REQUIRED` before minting session cookies (while executing device quota reservation atomically with/after challenge/session checks or rolling back slot on session abort).
   - Align `evaluateSessionToken` RAM check with `verifyActiveSessionInFirebase` (`verificationStatus !== 'TRUSTED'`).
   - Regression: Run `tests/real_firestore_emulator_integration.test.ts` against live Firestore Emulator (`200` on 1st–3rd, `403 DEVICE_APPROVAL_REQUIRED` on 4th, `[200, 409]` concurrent approve race).
4. **Step 4 — Enforce Mandatory 4-Layer TOTP for `STAFF` (or Approved Policy) (`server/authRoutes.ts`)** *(Depends on Owner Approval #1)*
   - Require Stage-4 TOTP (`requiresMandatoryTotp = true` for `ADMIN | MANAGER | STAFF`) so `STAFF` never gets session cookies at `/api/auth/verify-sms-otp` and enrolls TOTP at first login (`LoginPage.tsx` needs zero visual changes).
   - Regression: Re-run `tests/persistence_password.test.ts` (verifies `MC2627120001` passes `loginAcrossRestart` and `reset-password` with `totpCode`) + `tests/auth_admin_repair.test.ts` + `tests/auth_manager_repair.test.ts`.
5. **Step 5 — Optimize Password-Change Write Amplification & Reconcile Conflicting Tests** *(Depends on Owner Approval #3)*
   - Avoid invoking full multi-domain `persistRuntimeState` inside `POST /api/users/:id/change-password` when only `auth_users` / `auth_sessions` / targeted audit records mutated.
   - Update only the contradictory test assertions in `tests/sl01_20_hardening.test.ts:322–341` and `tests/phase2_auth_and_sync.test.ts:860–960` **strictly as approved by the owner to match the authoritative security contract** (never to weaken security).
   - Final local verification gate: `npx tsx --test tests/login_ui_lock.test.ts`, `npm test`, `npm run lint`, `npm run build`.

---

## 9. Items Requiring Explicit Owner Approval

1. **STAFF Layer-4 Policy Decision:** Explicitly approve restoring mandatory Stage-4 Google Authenticator TOTP for all `STAFF` accounts (eliminating 3-layer `verify-sms-otp` session issuance in `server/authRoutes.ts:1447`).
2. **Global 3-Device Quota Enforcement & Existing Session Quarantine Decision:** Explicitly approve blocking the 4th operational device (`PENDING_VERIFICATION` -> `403 DEVICE_APPROVAL_REQUIRED`) across `ADMIN + MANAGER + STAFF`, and confirm whether any legacy `PENDING_VERIFICATION` devices in production `appmuncomputerorg` must first be audited/trusted before deploying so no branch terminal is unexpectedly locked out.
3. **Conflicting Test Alignment Authorization:** Grant explicit permission to repair the contradictory assertions in `tests/sl01_20_hardening.test.ts:322–341` and `tests/phase2_auth_and_sync.test.ts:860–960` so all test suites enforce the same authoritative security contract.
4. **Source Edit Authorization (`server/*`) & Parity Scope:** Written approval for the exact scope of files to edit (`server/phase08/phase08Store.ts`, `server/authRoutes.ts`, `server/firebaseAdminDb.ts`, `server/app.ts`) without touching locked login UI files (`docs/LOGIN-DESIGN-LOCK.md`).
5. **Firebase Config / Production Gates (Separate Owner-Side Steps):**
   - Resolve `.firebaserc` (`appmuncomputerorg`) vs `firebase-applet-config.json` (`tensile-setup-mbcxw`) before any production sync.
   - Separate approval required before any Windows repo sync, `git push`, `firestore.rules` deploy, or Vercel redeploy.

---

## 10. Final Status for Every Blocker

| Blocker / Audit Target | Final Status (`LOCAL`) | Final Status (`WINDOWS_REFERENCE` / `STAGING` / `PRODUCTION`) | Evidence Summary |
|---|---|---|---|
| **Blocker 1: Global Three-Device Quota** | **`CONFIRMED`** | **`BLOCKED`** *(Inaccessible from sandbox)* | `phase08Store.ts:606–652` hardcodes `'TRUSTED'` and `quotaExceeded = false`; `tests/sl01_20_hardening.test.ts:322–341` & `phase2_auth_and_sync.test.ts:860–960` contradict `real_firestore_emulator_integration.test.ts:558–633`. |
| **Blocker 2: STAFF Layer-4 TOTP** | **`CONFIRMED`** | **`BLOCKED`** *(Inaccessible from sandbox)* | `authRoutes.ts:1447–1448` limits `requiresMandatoryTotp` to `ADMIN` & `MANAGER`, issuing full `STAFF` session cookies at Layer 3 (`/verify-sms-otp:1567–1838`). Zero intermediate cookies found for Admin/Manager at Stages 1–3. |
| **Blocker 3: First-Login Password Persistence (`tests/persistence_password.test.ts`)** | **`CONFIRMED`** | **`BLOCKED`** *(Inaccessible from sandbox)* | `npx tsx --test tests/persistence_password.test.ts` fails `2/4` (`:217` via `:471` & `:758` — `Expected TOTP secret for MC2627120001`) caused by `STAFF` 3-layer bypass (`authRoutes.ts:1447`) + permissive `testAuthHelper.ts:239–242` vs strict 4-layer `loginAcrossRestart`. Also `change-password` emits full `persistRuntimeState` write amplification. |
| **Blocker 4: Atomic Rollback and Concurrency** | **`CONFIRMED`** *(Static + local logic; Emulator race `INCONCLUSIVE`/`BLOCKED` without JVM)* | **`BLOCKED`** *(Inaccessible from sandbox)* | `verify-sms-otp`/`verify-totp` commit device quota *before* session/challenge persistence; `consumeAuthChallengeInFirebase` fails to lock `auth_users/<userId>` against concurrent recovery/TOTP replay; `admin/reset-authenticator` omits `pendingTotpSecretEncrypted`; `Promise.all` password/session writes lack batch/transaction atomicity and miss cross-instance `auth_sessions` revocation. |
| **Task 5: Environment & Config Parity** | **`CONFIRMED`** *(Drifted & Unreconciled locally)* | **`BLOCKED`** *(Windows, Staging, `appmuncomputerorg` Production unreachable)* | No `.git`, `bun.lock` without `package-lock.json`, `.firebaserc` vs `firebase-applet-config.json` mismatch, `eslint.config.mjs` ignores all TS code, and post-manifest SHA-256 drift on `authRoutes.ts`, `app.ts`, `firebaseAdminDb.ts`. |

---

## Appendix A — Owner-Side Read-Only Verification Commands (Windows PowerShell)

Run on Windows before approving any code repair or sync (secret-safe, zero writes):

```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"

# 1. Verify clean Git state and exact commit baseline
git status -sb
git log -n 5 --oneline

# 2. Check SHA-256 hashes of canonical auth & locked login files against local sandbox output
Get-FileHash `
  frontend\pages\LoginPage.tsx, `
  frontend\css\login-lock.css, `
  frontend\components\BrandLogo.tsx, `
  frontend\assets\brand.ts, `
  frontend\App.tsx, `
  tests\login_ui_lock.test.ts, `
  docs\LOGIN-DESIGN-LOCK.md, `
  server\authRoutes.ts, `
  server\app.ts, `
  server\firebaseAdminDb.ts, `
  server\phase08\phase08Store.ts, `
  server\phase08\phase08Routes.ts `
  -Algorithm SHA256 | Format-Table -AutoSize

# 3. Run locked UI, password persistence, hardening, and Firestore emulator suites on Windows
npm run lint
npx tsx --test tests\login_ui_lock.test.ts
npx tsx --test tests\persistence_password.test.ts
npx tsx --test tests\real_firestore_emulator_integration.test.ts
```
