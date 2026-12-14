# PASSWORD, SESSION & ATOMICITY AUDIT (`AUTH-05`, `AUTH-06`, `AUTH-07`)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Repository:** `/app/applet`  
**Scope:** First-login password persistence & gates (`AUTH-05`), session revocation across tabs/instances/missing docs (`AUTH-06`), and atomic commit/rollback/concurrency/idempotency guarantees (`AUTH-07`).

---

## 1. Executive Summary

- **First-Login Password Gate (`AUTH-05`):** Persists cleanly for `MC2627110001` when `mustChangePassword: true` (`tests/auth_first_login_persistence_repair.test.ts`: **3/3 PASS**). **However**, `MC2627110002` seed flags omit `mustChangePassword`/`passwordMigrationRequired`, `requireAuth` omits `user.isFirstLogin` (`AUTH-CONF-11`), `/api/users/:id/change-password` permits bypassing `verifyPassword` via an un-timed `firebaseIdToken` (`AUTH-CONF-02`), and `tests/persistence_password.test.ts` fails (`2 PASS / 2 FAIL`) because of the `STAFF` Layer-4 TOTP contradiction.
- **Session Revocation (`AUTH-06`):** Single-instance revocation works, **but** 8 administrative revocation endpoints plus `GET/DELETE /api/sessions` mutate worker RAM only without batch-revoking Firestore `auth_sessions` (`AUTH-CONF-01`), and ERP/finance routes cache remote verification for `3,000 ms` (`AUTH-CONF-09`). `verifyActiveSessionInFirebase` fails closed (`checked: true, valid: false`) when a session doc is missing, **except** during the 3-second cache window or when `test` / unconfigured modes return `checked: false, valid: true`.
- **Atomicity & Rollback (`AUTH-07`):** Core ERP/Finance multi-domain writes use `executeIdempotentMutation`, `commitRecordRevisionsAtomic`, `claimCoordinatorAndIdempotency`, `acquireOperationLease`, and `MultiBatchJournal` (`tests/sl05_*`, `sl06_*`, `sl02b_*`: **100% PASS locally**). **However**, `change-password` (`server/app.ts:3247–3311`) uses non-atomic `Promise.all` + full store snapshots, and auth Layer-3/4 flows execute 31–45 sequential/non-transactional writes with no compensating Firestore rollback on `registeredDevices` if challenge/session persistence fails (`AUTH-CONF-17`).

---

## 2. Detailed Findings Register

### `FINDING-PWD-01` — `firebaseIdToken` Current-Password Bypass Without `auth_time` Freshness (`AUTH-CONF-02`)
- **Finding ID:** `FINDING-PWD-01` (`AUTH-CONF-02`)
- **Severity:** `CRITICAL`
- **Exact File Path & Line Numbers:** `server/app.ts:3076–3106`
- **Actual Code Behavior:** In `POST /api/users/:id/change-password`, if `firebaseIdToken` is supplied and `verifyFirebaseIdToken` validates `uid`/`email` matching `target`, `firebasePasswordVerified = true` is set **without checking `decoded.auth_time` recency or recent re-authentication**. Line `3102` then checks `if (!cleanCurrent || (!verifyPassword(cleanCurrent, target.passwordHash) && !firebasePasswordVerified))`, allowing any caller with a non-empty dummy `currentPassword` (e.g., `"x"`) + an older cached Firebase ID token to change the ERP password without knowing `currentPassword`.
- **Reproducible Evidence:** Direct inspection of `server/app.ts:3076–3106`. Notice also line `3128` skips old-password equality check whenever `firebasePasswordVerified` is true (`!firebasePasswordVerified && verifyPassword(...)`).
- **Root Cause:** Firebase ID token fallback was retained for migration convenience without binding `auth_time` recency (e.g., `<= 5 minutes`) or limiting to first-login unlinked migration.
- **Impact:** Anyone holding an active ERP session plus a stale Firebase ID token can hijack a password change for Admin (`MC2627110001`), Manager (`MC2627110002`), or Staff without knowledge of `currentPassword`.
- **Required Safe Repair:** Always verify `cleanCurrent` with `verifyPassword(cleanCurrent, target.passwordHash)` unless performing an audited first-login Firebase migration with a freshly minted token (`Date.now()/1000 - decoded.auth_time <= 300`).
- **Regression Test Required:** Send `POST /api/users/:id/change-password` with valid `firebaseIdToken` (or old `auth_time`) and wrong `currentPassword` -> assert `401 Current password is incorrect`.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-PWD-02` — Manager Seed First-Login Parity & `isFirstLogin` Enforcement Gap (`AUTH-CONF-11`)
- **Finding ID:** `FINDING-PWD-02` (`AUTH-CONF-11`)
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/securityStore.ts:684–734, 831–860`; `server/app.ts:1967–1990`
- **Actual Code Behavior:**
  - `securityStore.ts:668–669, 816–817` explicitly sets `mustChangePassword: true, passwordMigrationRequired: true` for Admin `MC2627110001`, whereas `MC2627110002` (`684–734, 831–860`) sets neither `mustChangePassword` nor `passwordMigrationRequired` nor `isFirstLogin`.
  - `server/app.ts:1967` enforces `if (user.mustChangePassword || user.passwordMigrationRequired)` — omitting `user.isFirstLogin` — even though `sanitizePublicUser` (`securityStore.ts:1818`) computes `mustChangePassword: Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin)` and `frontend/App.tsx:2438–2440` locks UI routes if `isFirstLogin === true`.
- **Reproducible Evidence:** Direct inspection of `server/securityStore.ts:666–734, 814–860, 1818` and `server/app.ts:1967`.
- **Root Cause:** Mismatch between UI/serializer checks (`mustChangePassword || passwordMigrationRequired || isFirstLogin`) and `requireAuth` enforcement (`mustChangePassword || passwordMigrationRequired`), plus asymmetric seed defaults between Admin and Manager.
- **Impact:** An account flagged solely with `isFirstLogin: true` passes `requireAuth` API calls (`200`) despite UI lock; if Firestore `auth_users/MC2627110002` lacks explicit first-login flags on fresh provisioning, first-login password rotation is not enforced server-side. (Live `MC2627110002` flags in `appmuncomputerorg` remain `NOT_TESTED`.)
- **Required Safe Repair:** Include `Boolean(user.isFirstLogin)` in `server/app.ts:1967` (whenever `!user.passwordChanged`), and align Manager seed/hydration defaults cleanly only with explicit owner approval (never overwriting live changed passwords).
- **Regression Test Required:** Seed a user with `{ isFirstLogin: true, mustChangePassword: false, passwordChanged: false }` and verify protected `/api/erp/*` endpoints return `403 passwordChangeRequired`.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-PWD-03` — Contradictory First-Login Persistence Failures in `tests/persistence_password.test.ts` (`AUTH-05`)
- **Finding ID:** `FINDING-PWD-03`
- **Severity:** `HIGH` *(Blocked Verification & Auth Contract Contradiction)*
- **Exact File Path & Line Numbers:** `tests/persistence_password.test.ts:217, 471, 758`; `tests/testAuthHelper.ts:239–242`
- **Actual Code Behavior:** `tests/persistence_password.test.ts` runs 4 subtests; subtests 1 & 2 (`:471` and `:758`) fail consistently at `loginAcrossRestart` line `:217` (`Expected TOTP secret for MC2627120001`). Subtests 1 & 2 create a `STAFF` user (`MC2627120001` test fixture) via `testAuthHelper.ts`, which passes Boot #1 only because `testAuthHelper.ts` accepts SMS-only completion when Layer 4 is skipped, whereas `loginAcrossRestart` asserts a Stage-4 TOTP secret exists. Meanwhile, `tests/auth_first_login_persistence_repair.test.ts` (**3/3 PASS**) confirms first-login password persistence across restarts for `MC2627110001` & `MC2627110002` does work cleanly when 4-layer auth completes.
- **Reproducible Evidence:** `npx tsx --test tests/persistence_password.test.ts` -> **2 PASS / 2 FAIL** (`exit 1`). `npx tsx --test tests/auth_first_login_persistence_repair.test.ts` -> **3 PASS / 0 FAIL** (`exit 0`).
- **Root Cause:** `FINDING-AUTH-01` (`STAFF` bypassing Layer-4 TOTP in `server/authRoutes.ts:1447–1448`) combined with `testAuthHelper.ts:239–242` hiding that bypass during initial user setup.
- **Impact:** Pre-existing 2/4 CI test failure masks regression detection in the password persistence suite until `STAFF` TOTP enforcement is resolved.
- **Required Safe Repair:** Fix `FINDING-AUTH-01` (`STAFF` mandatory Layer-4 TOTP) and verify `tests/persistence_password.test.ts` passes all 4 subtests without weakening TOTP assertions.
- **Regression Test Required:** Full 4/4 pass of `tests/persistence_password.test.ts` alongside `tests/auth_first_login_persistence_repair.test.ts`.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-SESS-01` — Cross-Instance Session Revocation Omitted Across 8 Auth/Admin Endpoints (`AUTH-06` / `AUTH-CONF-01`)
- **Finding ID:** `FINDING-SESS-01` (`AUTH-CONF-01`)
- **Severity:** `CRITICAL`
- **Exact File Path & Line Numbers:** `server/app.ts:4458–4537` (`GET /api/sessions`, `DELETE /api/sessions/:sessionId`, and user status/lock/role/reset revocation loops); `server/phase08/phase08Routes.ts:415–620`
- **Actual Code Behavior:** Revoking sessions via `/api/sessions/:sessionId`, user disable/lockout, admin password reset, or role/device revocation loops over worker-local `store.sessions.values()` and syncs `store.sessions` snapshots or individual matched RAM entries. Sessions stored in Firestore `auth_sessions` by **other Vercel serverless instances** (or after cold-start hydration gaps) are never queried/batch-revoked in Firestore, nor is a user-level monotonic `sessionsRevokedAfter` / `totpResetAt` timestamp stamped on `auth_users/<userId>`. Additionally, `GET /api/sessions` only lists worker RAM sessions.
- **Reproducible Evidence:** Direct inspection of `server/app.ts:4458–4537` (and corroboration across prior multi-instance audits).
- **Root Cause:** Multi-instance session state lives in Firestore `auth_sessions`, yet administrative revocation handlers still assume single-process `store.sessions` Map completeness.
- **Impact:** Revoked sessions created on Serverless Instance A continue functioning on Instance B for hours (up to TTL / `requireAuth` expiry) even after Master Admin locks a user, resets credentials, or revokes a compromised session/device.
- **Required Safe Repair:** Add a Firestore batch revocation helper (`revokeUserSessionsInFirebase(userId, excludeSessionId?, reason)` querying `auth_sessions.where('userId', '==', userId)` and marking `status: 'REVOKED'`), plus stamp monotonic `sessionsRevokedAfter` on `auth_users/<userId>` inside the revocation transaction so `verifyActiveSessionInFirebase` & `evaluateSessionToken` reject any older token instantaneously across all instances.
- **Regression Test Required:** Multi-instance test (Instance A creates session -> Instance B revokes via `/api/sessions/:id`, `/status`, `/reset-password`, or device revoke -> Instance A immediately fails `401` on protected ERP route).
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-SESS-02` — 3,000 ms Remote Verification Cache Window on Non-Auth ERP Routes (`AUTH-06` / `AUTH-CONF-09`)
- **Finding ID:** `FINDING-SESS-02` (`AUTH-CONF-09`)
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/app.ts:1799, 1823–1844`
- **Actual Code Behavior:** `requireAuth` checks `forceRemoteCheck` only for `/api/auth/`, `/api/users`, `/api/v1/security`, `/api/security`, and `/api/erp/storage/`. For all other protected endpoints (`/api/erp/*`, `/api/finance/*`, `/api/csc/*`, `/api/reports/*`, `/api/appointments/*`), if `Date.now() - remoteSessionCheckAt.get(session.tokenHash) <= 3000`, Firestore verification is skipped completely.
- **Reproducible Evidence:** Direct inspection of `server/app.ts:1823–1837`.
- **Root Cause:** Performance optimization caching remote verification for 3 seconds per worker instance.
- **Impact:** Within 3 seconds after Admin revokes a session, locks a user, or marks a device `REVOKED`/`SUSPICIOUS` on another serverless instance, compromised tokens continue authorizing financial/customer mutations on warm workers.
- **Required Safe Repair:** Remove or strictly bound remote revocation cache for state-changing (`POST`/`PUT`/`PATCH`/`DELETE`) financial/customer/admin requests, or propagate real-time invalidation / reduce TTL with lightweight single-doc/user epoch checks after profiling WAN RTT.
- **Regression Test Required:** Revoke session on Instance B; assert immediate `POST /api/erp/payments` on warm Instance A within <100 ms fails `401` (fail-closed, zero 3s grace).
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-SESS-03` — Deleted/Missing Session Doc Fail-Closed Logic vs Test/Unconfigured Fallback (`AUTH-06`)
- **Finding ID:** `FINDING-SESS-03`
- **Severity:** `LOW` (Verified Control when Firestore active) / `MEDIUM` (Multi-tab `app.ts` behavior note)
- **Exact File Path & Line Numbers:** `server/firebaseAdminDb.ts:3300–3354`; `server/app.ts:1833–1918`; `tests/sl007_da_p0_02_session_fail_closed.test.ts`
- **Actual Code Behavior:** When Firestore Admin is active (`!isTestRuntimeWithoutEmulator()`), `verifyActiveSessionInFirebase` reads `auth_sessions/<safeTokenKey>`, `auth_users/<safeUserKey>`, and `registeredDevices/<uid_dev>` in parallel; if `!sessSnap.exists`, `sess.status !== 'ACTIVE'`, `sess.expiresAt <= Date.now()`, or `deviceSnap.verificationStatus !== 'TRUSTED'`, it returns `{ checked: true, valid: false }` and `requireAuth` (`1839–1844`) revokes local RAM state and returns `401`. If Firestore throws, `requireAuth` (`1914–1917`) fails closed with `503`. Only if Firestore Admin is inactive and `!isAuthoritativeFirestoreRequired()` does it return `{ checked: false, valid: true }` (`firebaseAdminDb.ts:3307`).
- **Reproducible Evidence:** `npx tsx --test tests/sl007_da_p0_02_session_fail_closed.test.ts` **PASS (1/1)**; direct inspection of `firebaseAdminDb.ts:3300–3354` & `app.ts:1833–1918`.
- **Root Cause:** N/A (fail-closed behavior verified when Firestore is active; multi-tab cross-broadcast uses `BroadcastChannel`/`localStorage` events in `frontend/App.tsx:2452–2453`).
- **Impact:** Live missing session docs fail closed (`401`) outside the 3s cache window (`FINDING-SESS-02`).
- **Required Safe Repair:** Eliminate the 3s cache gap (`FINDING-SESS-02`) on mutations; verify multi-tab session revocation sync in live Chromium (`NOT_TESTED` headless).
- **Regression Test Required:** Add deleted-session-doc `401` assertion on `/api/erp/applications` immediately (<500ms) after doc deletion.
- **Status:** `NOT_REPRODUCED` *(for fail-closed missing-doc logic)* / `NOT_TESTED` *(live multi-tab browser UI)*

---

### `FINDING-ATOM-01` — Non-Atomic Password Change Commit & Triple Persistence Write Amplification (`AUTH-07` / `AUTH-CONF-17`)
- **Finding ID:** `FINDING-ATOM-01` (`AUTH-CONF-17`)
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/app.ts:3247–3311`
- **Actual Code Behavior:** `POST /api/users/:id/change-password` executes `Promise.all([syncUserRecordToFirebase(target), ...sessionsToSync.map(...)])` instead of a single Firestore `WriteBatch` or `runTransaction`. If one write fails mid-flight, another write may already have persisted to Firestore while the catch block (`3257–3271`) rolls back RAM (`prevTarget`, `prevHistory`, `prevSessionsSnapshot`). Afterward (`3273, 3310–3311`), it executes three separate local snapshot/persistence steps (`store.saveSnapshot()`, `persistSecurityState()`, `persistRuntimeState(undefined, false)`).
- **Reproducible Evidence:** Direct inspection of `server/app.ts:3247–3311`.
- **Root Cause:** Pre-existing manual `Promise.all` persistence pattern not yet migrated to `commitDirectOpsAtomic` / single `WriteBatch`.
- **Impact:** Split-brain risk during transient Firestore partial failures (new password hash stored while old sessions stay `ACTIVE`, or old password left with revoked sessions), plus unnecessary disk/snapshot serialization overhead.
- **Required Safe Repair:** Commit `auth_users/<userId>` and all `auth_sessions/*` updates in a single atomic Firestore `WriteBatch` / `runTransaction` (`commitDirectOpsAtomic`, chunked `<=500` if session count exceeds batch cap), and remove redundant duplicate disk snapshot saves.
- **Regression Test Required:** Simulate failure on 2nd write in `change-password` -> assert neither `auth_users` nor `auth_sessions` diverges in Firestore vs RAM.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-ATOM-02` — Core ERP/Finance Coordinator, Multi-Batch Journal, & Idempotency Rollback Controls (`AUTH-07`)
- **Finding ID:** `FINDING-ATOM-02`
- **Severity:** `LOW` (Verified Control Locally)
- **Exact File Path & Line Numbers:** `server/app.ts:624–1325`; `server/firestoreRepo.ts:1591–1734, 3470–3620, 6265–6489, 6709–8400`
- **Actual Code Behavior:** Financial & ERP mutations (`POST /api/erp/customers`, `POST /api/erp/applications`, `POST /api/erp/payments`, `POST /api/finance/vouchers`) execute inside `executeIdempotentMutation` / `claimCoordinatorAndIdempotency`, `commitRecordRevisionsAtomic` (`runTransaction` with `_rev` optimistic concurrency + `uniqueRefs`), `flushOpsInBatches` (`<=400` single `WriteBatch`, `>400` encrypted sharded `MultiBatchJournal` with pre-images and lease fencing), and `app.ts` staged coordinator finalization (preventing `preSnap` rollback over `COMMIT_STATUS_UNCERTAIN`).
- **Reproducible Evidence:**
  - `tests/sl05_2_commit_result_safety.test.ts`: **8/8 PASS**
  - `tests/sl05_3_coordinator_recovery.test.ts`: **8/8 PASS**
  - `tests/sl05_4_idempotency_hardening.test.ts`: **6/6 PASS**
  - `tests/sl05_6_cross_domain_and_direct_write_regression.test.ts`: **8/8 PASS**
  - `tests/sl06_journal_and_lease_hardening.test.ts`: **4/4 PASS**
  - `tests/sl02b_journal_recovery.test.ts`: **8/8 PASS**
  - `tests/save_perf_01.test.ts`: **6/6 PASS** (including timeout -> `COMMIT_STATUS_UNCERTAIN` & interrupted recovery).
- **Root Cause:** N/A (verified locally against Mock Firestore adapter). Note: real Cloud Firestore contention / transaction retry rates under concurrent production traffic remain `NOT_TESTED`.
- **Impact:** Protected locally in ERP & Finance core paths; auth flows (`FINDING-DEV-03`, `FINDING-ATOM-01`) remain outside this transactional boundary.
- **Required Safe Repair:** Bring auth flows (`change-password`, device quota + challenge + session commit) into single-transaction / coordinator boundaries.
- **Regression Test Required:** Retain `sl05_*`, `sl06_*`, `sl02b_*`, `save_perf_01` and verify under Firestore Emulator once available.
- **Status:** `NOT_REPRODUCED` *(locally for ERP/Finance core)* / `NOT_TESTED` *(live Production Firestore)*
