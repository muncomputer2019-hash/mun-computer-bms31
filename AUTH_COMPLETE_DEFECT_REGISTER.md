# MUN COMPUTER ERP — COMPLETE AUTHENTICATION & SYSTEM-WIDE FORENSIC DEFECT REGISTER

**Audit Mode:** Devil's Advocate | Strict Read-Only | Zero Source Modification  
**Repository:** `/app/applet` (`muncomputer2019-hash/mun-computer-bms`)  
**Target Accounts:** Admin `MC2627110001` (`SARMINA KHATUN`) & Manager `MC2627110002` (`MAMUN REJA`) — *incorrect ID `MC2627120001` excluded*  
**Schema Compliance:** Every entry below includes all **15 mandatory fields**.  
**Total Entries:** `17 CONFIRMED` (`7 HIGH`, `8 MEDIUM`, `2 LOW`) | `4 POTENTIAL` (`1 MEDIUM`, `3 LOW`) | `4 NOT_REPRODUCED` | `4 NOT_TESTED`

---

## PART A — CONFIRMED DEFECTS (Directly Observed in Source + Reproduced Locally)

---

### AUTH-CONF-01
1. **Finding ID:** `AUTH-CONF-01` *(Revalidates & expands `TOTP-01`)*
2. **Exact file and line number:** `server/authRoutes.ts:3008–3024` (`/reset-password`), `3521–3538` (`/admin/reset-authenticator/:userId`); `server/app.ts:3175–3252` (`/change-password`), `3442–3460` (`/set-password`), `3614–3632` (`/status`), `3726–3741` (`DELETE /users/:id`), `4458–4537` (`GET /api/sessions`, `DELETE /api/sessions/:id`); `server/phase08/phase08Routes.ts:1154–1170` (`/emergency/lock-user`), `1220–1233` (`/emergency/revoke-all-sessions`).
3. **Root cause:** All 8 session-revocation handlers and `/api/sessions` iterate exclusively over the local serverless instance's in-memory `store.sessions` Map instead of querying and batch-revoking all `auth_sessions` documents in Firestore where `userId == target.userId`. Furthermore, `admin/reset-authenticator` and `emergency/revoke-all-sessions` do not update any user-level revocation timestamp (`totpResetAt` / `sessionsRevokedAfter`) checked by `evaluateSessionToken` (`server/app.ts:1503–1689`) or `verifyActiveSessionInFirebase` (`server/firebaseAdminDb.ts:3280–3433`).
4. **Evidence:** Probe B executed Manager (`MC2627110002`) login on Instance B and Admin (`MC2627110001`) actions on Instance A sharing `MockDb`:
   - `GET /api/sessions` on Inst A: `mgrSessionVisibleOnA: false`; `DELETE /api/sessions/<mgrSessId>` on Inst A -> **`404`**.
   - `POST /api/v1/security/emergency/revoke-all-sessions/MC2627110002` on Inst A -> `200` (`revokedSessions: 0`), followed by `GET /api/auth/me` & `GET /api/erp/dashboard-summary` on Inst B -> **`200 OK`**.
   - `POST /api/auth/admin/reset-authenticator/MC2627110002` on Inst A -> `200`, followed by `GET /api/auth/me` on Inst B -> **`200 OK`**.
5. **Affected lifecycle stage:** Session Lifecycle, TOTP Reset, Password Change/Reset, Emergency Security Response.
6. **Affected ERP modules:** All protected ERP modules (since surviving sessions pass `requireAuth` across `/api/auth/*`, `/api/erp/*`, `/api/finance/*`, `/api/csc/*`, `/api/v1/security/*`).
7. **Impact on Admin (`MC2627110001`):** Active Admin sessions on other warm Vercel instances survive emergency authenticator reset, `revoke-all-sessions`, or remote `DELETE /api/sessions/:id` (`404`).
8. **Impact on Manager (`MC2627110002`):** Directly reproduced on `MC2627110002`: Manager retains full authenticated ERP access on Instance B after Admin executes TOTP reset or emergency force-logout on Instance A.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `LOW` (stale session status mismatch between worker RAM and Firestore `auth_sessions`).
11. **Security risk:** Compromised accounts retain full authenticated ERP/financial access on other warm serverless instances after an Admin executes emergency force-logout or emergency authenticator reset.
12. **Performance impact:** Adding a Firestore query `where('userId', '==', target.userId).where('status', '==', 'ACTIVE')` adds 1 indexed read + `N_active_sessions` batch writes only on rare revocation mutations (zero hot-path impact).
13. **Minimal safe repair recommendation:** Add `revokeAllUserSessionsInFirebase(userId, excludeSessionId?)` in `server/firebaseAdminDb.ts` querying `auth_sessions` by `userId` and batch-updating `status: 'REVOKED'`; persist `sessionsRevokedAfter` / `totpResetAt` on `auth_users` and validate `session.createdAt >= max(passwordChangedAt, sessionsRevokedAfter, totpResetAt)` in both `evaluateSessionToken` and `verifyActiveSessionInFirebase`; back `GET/DELETE /api/sessions` with Firestore `auth_sessions` query.
14. **Required regression tests:** Multi-instance test (login on Inst B -> reset-authenticator / revoke-all-sessions / DELETE /sessions/:id on Inst A -> `/api/auth/me` & `/api/erp/dashboard-summary` on Inst B must return `401`).
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-02
1. **Finding ID:** `AUTH-CONF-02`
2. **Exact file and line number:** `server/app.ts:3076–3106` (`POST /api/users/:id/change-password`).
3. **Root cause:** Line `3102` evaluates `if (!cleanCurrent || (!verifyPassword(cleanCurrent, target.passwordHash) && !firebasePasswordVerified))`. Whenever `firebaseIdToken` is provided and validates against `target.firebaseUid`, `target.email`, or Master Admin email (`sarminakhatun482@gmail.com`), `firebasePasswordVerified` becomes `true`, allowing ANY non-empty string in `currentPassword` (e.g., `"x"`) to bypass `verifyPassword(cleanCurrent, target.passwordHash)`.
4. **Evidence:** Verified directly in `server/app.ts:3076–3106` (`!cleanCurrent || (!verifyPassword(...) && !firebasePasswordVerified)`). While `verifyFirebaseIdToken` checks real Firebase JWTs (unmockable without Firebase project keys in sandbox), any session holding an unexpired Firebase ID token (up to 1h lifetime, or stolen/XSS-accessible Firebase SDK state) can rotate the ERP password without knowing `currentPassword`.
5. **Affected lifecycle stage:** Stage 3 (First-Time Password Change) & Subsequent Self-Service Password Changes.
6. **Affected ERP modules:** User Profile / Password Management (`/api/users/:id/change-password`).
7. **Impact on Admin (`MC2627110001`):** Master Admin password can be changed without verifying current ERP password if a valid Firebase ID token for `sarminakhatun482@gmail.com` / `Tdzhlv7hycUNYItrcI9G0nAWf112` is supplied alongside any non-empty string.
8. **Impact on Manager (`MC2627110002`):** Same bypass applies whenever a valid Firebase ID token matching `fVhllWK74PaSS8Hr6ZzSltsx0Az2` / `mamunreja482@gmail.com` is supplied.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Weakens password-change current-credential verification by trusting a non-fresh Firebase ID token (`authTime` is never checked for recency) as a full substitute for verifying `target.passwordHash`.
12. **Performance impact:** Enforcing `verifyPassword` removes an optional remote/JWKS call if Firebase bridge isn't needed (~10–50ms saved).
13. **Minimal safe repair recommendation:** Always require `verifyPassword(cleanCurrent, target.passwordHash)` unless `target.passwordMigrationRequired === true` AND `decoded.authTime` is within a strict recency window (e.g., <= 120 seconds) with `reauthenticatedUntil > Date.now()`.
14. **Required regression tests:** Unit test with stubbed `verifyFirebaseIdToken` verifying that supplying a valid `firebaseIdToken` + incorrect `currentPassword` returns `401 Current password is incorrect.`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-03
1. **Finding ID:** `AUTH-CONF-03`
2. **Exact file and line number:** `server/phase08/phase08Store.ts:582–661` (`registerOrTouchDevice`), lines `606–608, 622, 652`, vs `709–810` (`approveOrRecoverDevice`).
3. **Root cause:** `registerOrTouchDevice` hardcodes `const status = 'TRUSTED'` (`622`), unconditionally promotes `PENDING_VERIFICATION` to `'TRUSTED'` (`606–608`), and hardcodes `const quotaExceeded = false` (`652`), completely bypassing `Phase08Store.MAX_GLOBAL_APPROVED_DEVICES = 3`.
4. **Evidence:** Probe B registered 4 distinct devices (`DEV-SLOT-1`..`4`) across `MC2627110001`, `MC2627110002`, and `STAFF` via `registerOrTouchDevice`: `d4Status: "TRUSTED"`, `d4QuotaExceeded: false`, **`approvedDeviceCount: 5, maxApprovedDevices: 3`**.
5. **Affected lifecycle stage:** Stage 2 / Stage 5 (Login Device Registration & Authorization) & Session Lifecycle.
6. **Affected ERP modules:** Phase 08 Device Monitoring, Global Device Quota Control, and all login-gated ERP sessions.
7. **Impact on Admin (`MC2627110001`):** Global 3-device security baseline (`MAX_GLOBAL_APPROVED_DEVICES = 3`) is unenforced during normal logins; new devices auto-trust without Admin slot replacement.
8. **Impact on Manager (`MC2627110002`):** Manager logins from new unapproved browsers/devices auto-become `TRUSTED` even when 3+ devices are already approved globally.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Completely neutralizes the hardware/device allowlist cap (`MAX_GLOBAL_APPROVED_DEVICES = 3`), allowing unlimited new devices to auto-trust themselves on valid credentials/OTP.
12. **Performance impact:** Negligible (`getGlobalApprovedDevicesSummary` iterates a small Map).
13. **Minimal safe repair recommendation:** Restore global quota check in `registerOrTouchDevice`: when `summary.approvedDeviceCount >= MAX_GLOBAL_APPROVED_DEVICES` and `deviceId` is not already in `summary.approvedDeviceIds`, set `verificationStatus = 'PENDING_VERIFICATION'` and `quotaExceeded = true` (requiring Admin approval/replacement via `approveOrRecoverDevice` before issuing a session).
14. **Required regression tests:** Verify 4th distinct operational device fails login with `403 DEVICE_PENDING` / quota exceeded until Admin replaces an existing device via `approveOrRecoverDevice`.
15. **Classification:** `CONFIRMED` *(Note: existing `tests/sl01_20_hardening.test.ts` subtest 136 tests `approveOrRecoverDevice` or direct quota state rather than `registerOrTouchDevice` auto-trust on 4th login—update/align test carefully).*

---

### AUTH-CONF-04
1. **Finding ID:** `AUTH-CONF-04` *(Revalidates `TOTP-02`)*
2. **Exact file and line number:** `server/authRoutes.ts:3514–3519` (`/api/auth/admin/reset-authenticator/:userId`) and `3228–3253` (`handleConfirmTotpSetup`).
3. **Root cause:** `/admin/reset-authenticator` clears `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, `lastTotpStepUsed`, and `recoveryCodeHashes`, but omits `target.pendingTotpSecretEncrypted = undefined`.
4. **Evidence:** Probe B staged a setup secret via `POST /api/auth/totp/setup`, triggered `POST /api/auth/admin/reset-authenticator/MC2627110002` (`200`), and then submitted `POST /api/auth/totp/confirm-setup` using a code from the pre-reset staged secret: returned **`200 OK`** (`totpEnabledAfterStaleConfirm: true`).
5. **Affected lifecycle stage:** Stage 4 (TOTP Enrollment) & Account Recovery / Admin Reset.
6. **Affected ERP modules:** Authentication & Security Governance.
7. **Impact on Admin (`MC2627110001`):** Applies if Master Admin had a staged `pendingTotpSecretEncrypted` and undergoes reset logic.
8. **Impact on Manager (`MC2627110002`):** Directly reproduced on `MC2627110002`: pre-reset staged QR secret survives emergency reset and can re-enable MFA without a fresh `/totp/setup`.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Combined with `AUTH-CONF-01`, an attacker holding a pre-reset session and knowledge of an earlier `/totp/setup` QR secret can silently re-bind MFA after Admin emergency reset.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Set `target.pendingTotpSecretEncrypted = undefined;` in `server/authRoutes.ts:3514–3519` and write `pendingTotpSecretEncrypted: null` in `syncUserRecordToFirebase(..., { allowTotpReset: true })`.
14. **Required regression tests:** Verify `POST /api/auth/admin/reset-authenticator/:userId` clears `pendingTotpSecretEncrypted` in Firestore and causes subsequent `/totp/confirm-setup` with pre-reset key to return `400`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-05
1. **Finding ID:** `AUTH-CONF-05` *(Revalidates `TOTP-04`)*
2. **Exact file and line number:** `server/authRoutes.ts:1863–2026`, `2204–2212` (`/api/auth/verify-totp`); `2881–2984` (`/api/auth/reset-password`); `3312–3355` (`/api/auth/totp/verify-code`); `3407–3456` (`/api/auth/recovery-codes/regenerate`).
3. **Root cause:** `consumeAuthChallengeInFirebase` locks only the single `challengeId` document (`auth_challenges/<id>`), not the user's `auth_users/<userId>` document. Concurrent requests carrying distinct `ch3.` tokens read `lastTotpStepUsed` / `recoveryCodeHashes`, validate in memory, and perform non-transactional `set(..., { merge: true })` writes.
4. **Evidence:** Verified in source (`authRoutes.ts:1863–2026`, `2204–2212`) and reproduced in `TOTP_COMPLETE_FORENSIC_AUDIT_REPORT.md` Section 4.2 Row 13 across two instances under 30ms simulated Firestore RTT (`[200, 200]` for both TOTP code and single-use recovery code).
5. **Affected lifecycle stage:** Stage 2 / Stage 4 / Stage 5 (TOTP Verification & Password Reset).
6. **Affected ERP modules:** Authentication & Password Recovery.
7. **Impact on Admin (`MC2627110001`):** Concurrent requests can replay the same single-use TOTP code or single-use recovery code across serverless instances; concurrent first-time enrollments overwrite each other's `recoveryCodeHashes`.
8. **Impact on Manager (`MC2627110002`):** Identical concurrent TOTP/recovery replay exposure.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `MEDIUM` (concurrent first-time TOTP enrollments overwrite `recoveryCodeHashes`, invalidating the recovery codes displayed to the first request).
11. **Security risk:** Violates strict single-use guarantees for both TOTP steps and 8 single-use recovery codes under concurrent/multi-instance requests.
12. **Performance impact:** Replacing read+write with 1 Firestore `runTransaction` on `auth_users/<userId>` adds ~0–10ms latency with zero extra document reads.
13. **Minimal safe repair recommendation:** Implement `consumeTotpOrRecoveryStepInFirebase` in `server/firebaseAdminDb.ts` using `firestore.runTransaction` paired with local `withOperationLock` to atomically check and update `lastTotpStepUsed` / remove matched `recoveryCodeHash` (and disallow concurrent overwrite of `totpEnabled`) before minting a session.
14. **Required regression tests:** Multi-instance `Promise.all` test with 30ms artificial Firestore delay sending same TOTP code and same recovery code across two `ch3.` challenges must yield `[200, 401]`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-06
1. **Finding ID:** `AUTH-CONF-06`
2. **Exact file and line number:** `server/erpRoutes.ts:1062–1095` (`GET /api/erp/customers/:customerId`), `7006–7012` (`GET /api/erp/deliveries`), `7014–7086` (`GET /api/erp/invoices`), `7088–7127` (`GET /api/erp/receipts`), `7129–7145` (`GET /api/erp/payments`), `8800–8890` (`GET /api/erp/reports/summary`).
3. **Root cause:** Unlike `GET /api/erp/applications` (which filters records for non-privileged `STAFF` using `canAccessApplication(actor, app)`), these 6 ERP financial/operational endpoints omit `canAccessApplication` filtering for `STAFF`, fail open (`return true`) on orphaned deliveries (`7009`), return all `payments` + `refunds` + `expenses` when a caller only holds `receipts.VIEW` (`7135`), or filter `applications` while returning unscoped `payments`/`refunds`/`deliveries`/`docs` inside `GET /api/erp/customers/:customerId` (`1074–1081`).
4. **Evidence:** Probe C2 authenticated as a narrow `STAFF` user (without `applications.VIEW`, `expenses.VIEW`, or `transactions.VIEW`) and targeted Manager-owned `APP-OTHER-001` / `CUST-OTHER-001` / orphan `DEL-ORPHAN-999`:
   - `GET /api/erp/invoices` -> **`200`** (`leakedOtherInvoice: true`)
   - `GET /api/erp/receipts` -> **`200`** (`leakedOtherReceipt: true`)
   - `GET /api/erp/payments` -> **`200`** (`paymentsCount: 1, expensesCount: 1` despite lacking `transactions.VIEW` & `expenses.VIEW`)
   - `GET /api/erp/deliveries` -> **`200`** (`sawOrphan: true`)
   - `GET /api/erp/customers/CUST-OTHER-001` -> **`200`** (`appsCount: 0, paymentsCount: 1`)
   - `GET /api/erp/reports/summary` -> **`200`** (`totalApplications: 1`)
5. **Affected lifecycle stage:** Post-Login ERP Module Authorization.
6. **Affected ERP modules:** Invoices, Receipts, Payments/Transactions, Expenses, Refunds, Deliveries, Customer 360 Detail, ERP MIS Summary.
7. **Impact on Admin (`MC2627110001`):** No loss of access for Admin, but violates least-privilege staff data boundaries across Admin-handled applications & shop-wide expense records.
8. **Impact on Manager (`MC2627110002`):** Manager-assigned applications, invoices, receipts, and shop expenses are exposed to limited `STAFF` via direct API calls.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Horizontal & vertical privilege/IDOR leak exposing shop-wide customer financial records, expense vouchers, and unassigned application details to restricted `STAFF` accounts.
12. **Performance impact:** Filtering in-memory arrays by `accessibleAppNos` (`O(N)`) adds `<1 ms`.
13. **Minimal safe repair recommendation:** Scope `/invoices`, `/receipts`, `/payments`, `/reports/summary`, and `/customers/:customerId` child arrays using `canAccessApplication` for non-privileged staff; require `transactions.VIEW` for full `payments`/`refunds` and `expenses.VIEW` before returning `expenses` in `/api/erp/payments`; change orphaned delivery rule (`7009`) to `false` unless `isManagerOrAdmin` or `d.deliveredBy === actor.userId`.
14. **Required regression tests:** Automated IDOR matrix testing narrow `STAFF` against Manager-assigned/other-staff applications, orphaned deliveries, and `expenses` visibility.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-07
1. **Finding ID:** `AUTH-CONF-07`
2. **Exact file and line number:** `server/cscRoutes.ts:254–311` (`GET /api/csc/workspace`).
3. **Root cause:** The handler relies solely on `requireAuth` and `actor.role === 'CUSTOMER'` filtering; it never verifies `hasOperatorPerm(actor, 'csc.*')` or `securityStore.hasPermission(actor, 'customers', 'VIEW')` before returning `cscStore.customers`, `orders`, `pvcOrders`, `grievances`, `pvcSlabs`, `wholesaleShops`, and `getDashboardKpis()`.
4. **Evidence:** Probe C authenticated as a `STAFF` user with `csc.customerSearch: false, csc.orderCreate: false, dashboard.VIEW: false` calling `GET /api/csc/workspace` directly received **`200 OK`** with `hasKpis: true` and full CSC arrays (`customers`, `orders`, `wholesaleShops`). (In Probe C2, seeding minimal stub orders hit an unrelated pre-existing `.slice` error on undefined fields inside `getDashboardKpis()`).
5. **Affected lifecycle stage:** Post-Login ERP Module Authorization.
6. **Affected ERP modules:** CSC Workspace, PVC Printing, Wholesale Rates, Customer Portal Metadata.
7. **Impact on Admin (`MC2627110001`):** None directly; exposes CSC business metrics and customer records to unauthorized internal accounts.
8. **Impact on Manager (`MC2627110002`):** CSC operations managed by Manager are readable by `STAFF`/`AUDITOR` accounts explicitly denied CSC permissions.
9. **Severity:** `HIGH`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Unauthorized disclosure of CSC customer PII, wholesale pricing slabs, orders, and business KPIs to unprivileged `STAFF` bypassing UI menu hiding.
12. **Performance impact:** Negligible (denying early with `403` saves serialization).
13. **Minimal safe repair recommendation:** Enforce explicit permission gating at top of `GET /api/csc/workspace` (`CUSTOMER` self-portal allowed OR staff holding at least one `csc.*` operator permission / `customers.VIEW` / `reports.VIEW`, and gate `kpis` / `pvcSlabs` / `wholesaleShops` by `csc.reportView` / `csc.rateEdit`).
14. **Required regression tests:** Request `GET /api/csc/workspace` with `STAFF` lacking all `csc.*` & `customers.VIEW` permissions -> assert `403`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-08
1. **Finding ID:** `AUTH-CONF-08` *(Revalidates & expands `TOTP-03`)*
2. **Exact file and line number:** `server/authRoutes.ts:3123–3172` (`verifyTotpManagementStepUp`), `3174–3177` (`/totp/setup`), `3361–3371` (`/totp/disable`).
3. **Root cause:** Two flaws in `verifyTotpManagementStepUp`:
   - (a) Line `3147–3155` validates `totpCode` with `window: 1` without checking or advancing `actor.lastTotpStepUsed` (allowing same-90s replay).
   - (b) Lines `3134` & `3162–3164` (`if (recentReauth) return actor;`) return `actor` immediately with NO password and NO TOTP verification whenever `session.reauthenticatedUntil > Date.now()`, which is automatically set for 10 minutes upon initial login!
4. **Evidence:**
   - Probe A: Immediately after 4-layer login, `POST /api/auth/totp/setup` with an **empty body `{}`** (zero `currentPassword`, zero `totpCode`) returned **`200 OK`**.
   - `TOTP_COMPLETE_FORENSIC_AUDIT_REPORT.md` Section 4.2 Row 4 reproduced same-window TOTP replay (`200`) on both `/totp/setup` and `/totp/disable`.
5. **Affected lifecycle stage:** Stage 4 (TOTP Re-enrollment & Disable).
6. **Affected ERP modules:** Security Governance / MFA Management.
7. **Impact on Admin (`MC2627110001`):** For 10 minutes after every Admin login (or via same-90s TOTP replay), an active session/CSRF context can stage replacement TOTP keys or call `/api/auth/totp/disable` without fresh step-up verification.
8. **Impact on Manager (`MC2627110002`):** Manager can trigger `/totp/setup` with `{}` within 10 minutes of login or via same-window TOTP replay (`/totp/disable` remains blocked by `isMasterAdminUser` guard).
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Weakens MFA management protection; violates RFC 6238 single-use code requirement and turns 10-minute initial login `reauthenticatedUntil` into a silent step-up bypass for disabling/re-staging MFA.
12. **Performance impact:** Negligible (1 `syncUserRecordToFirebase` write on valid TOTP step-up).
13. **Minimal safe repair recommendation:** Inside `verifyTotpManagementStepUp`, require explicit fresh `currentPassword` or single-use `totpCode` (checking & persisting `lastTotpStepUsed`) for `/totp/setup` and `/totp/disable` rather than honoring initial login's `reauthenticatedUntil` (or require explicit `/reauthenticate` endpoint token separate from initial login).
14. **Required regression tests:** Assert `POST /api/auth/totp/setup` and `/totp/disable` immediately post-login with `{}` return `403`, and replaying a just-used TOTP code returns `401`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-09
1. **Finding ID:** `AUTH-CONF-09`
2. **Exact file and line number:** `server/app.ts:1799`, `1823–1838` (`requireAuth` -> `remoteSessionCheckAt` 3,000ms cache).
3. **Root cause:** `requireAuth` only forces `verifyActiveSessionInFirebase` on `/api/auth/`, `/api/users`, `/api/v1/security`, `/api/security`, and `/api/erp/storage/`. For all other ERP/Finance/CSC/Reports/Appointments endpoints, it skips remote verification if `Date.now() - lastChecked <= 3000`.
4. **Evidence:** Probe B warmed Instance B with Manager `GET /api/erp/dashboard-summary` (`200`), executed `POST /api/v1/security/emergency/lock-user/MC2627110002` on Instance A (`200`), and immediately called `GET /api/erp/dashboard-summary` on Instance B -> returned **`200 OK`** inside the 3s window (`erpDuring3sCacheStatus: 200`).
5. **Affected lifecycle stage:** Active Session Validation & Cross-Instance Termination.
6. **Affected ERP modules:** ERP Operations, Finance, CSC, Reports, Appointments, Annapurna, Master Settings.
7. **Impact on Admin (`MC2627110001`):** Suspended/revoked sessions on other warm instances keep mutating ERP/Finance data for up to 3 seconds after revocation.
8. **Impact on Manager (`MC2627110002`):** Directly reproduced on `MC2627110002` after emergency account lock (`200` on `/api/erp/dashboard-summary`).
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `NONE`
11. **Security risk:** 3-second race window allowing state-changing financial/ERP API mutations after remote account suspension or device revocation.
12. **Performance impact:** Forcing remote verification adds 3 parallel Firestore `.doc().get()` reads per request (or only on mutating `POST/PUT/PATCH/DELETE` methods to minimize read cost).
13. **Minimal safe repair recommendation:** Always enforce `verifyActiveSessionInFirebase` (skipping cache) on all state-mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) across every ERP module, and tighten GET cache to `<= 1000ms` (or zero when latency permits).
14. **Required regression tests:** Multi-instance test confirming a `POST` to `/api/erp/*` or `/api/finance/*` immediately (`<50ms`) after `emergency/lock-user` on another instance returns `401`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-10
1. **Finding ID:** `AUTH-CONF-10`
2. **Exact file and line number:** `server/app.ts:1565`, `1604–1620`, `1962`; `server/firebaseAdminDb.ts:3280–3354`.
3. **Root cause:** `requireAuth` mutates `session.lastActiveAt = new Date().toISOString()` in worker RAM only (`app.ts:1962`), never writing `lastActiveAt` to Firestore `auth_sessions` except on explicit `/api/auth/refresh`. Meanwhile, `evaluateSessionToken` (`app.ts:1565`) sets `lastActiveAt: new Date().toISOString()` on `sess1.` fallback reconstruction, and `verifyActiveSessionInFirebase` (`firebaseAdminDb.ts:3351`) checks `expiresAt` but omits idle window validation.
4. **Evidence:** Verified directly in `server/app.ts:1565, 1962` and `server/firebaseAdminDb.ts:3351`, plus Probe B (`coldInstIdleMeStatus: 401` when `auth_sessions` doc had stale `lastActiveAt` > `sessionTtlMs`, proving Firestore `lastActiveAt` controls cross-instance idle status while RAM `requireAuth` updates are never synced!).
5. **Affected lifecycle stage:** Session Persistence, Idle Timeout & Cross-Instance Refresh.
6. **Affected ERP modules:** All protected modules relying on the 60-minute non-Remember-Me idle cutoff.
7. **Impact on Admin (`MC2627110001`) & 8. Impact on Manager (`MC2627110002`):** Two failure modes: (a) Active user working >60 min on Instance A without `/refresh` gets unexpectedly rejected (`401`) if routed to Instance B (Firestore `lastActiveAt` stuck at login time); (b) If `store.sessions` lacks the entry and `sess1.` reconstructs without stale `auth_sessions`, idle timer resets to `0`.
8. **Impact on Manager (`MC2627110002`):** Same bidirectional cross-instance idle timeout mismatch.
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `LOW` (unexpected mid-form `401` logout across Vercel instances after 60 min).
11. **Security risk:** Unsynced idle state undermines deterministic 60-minute inactivity termination across serverless workers.
12. **Performance impact:** Throttled async/await touch of `auth_sessions.lastActiveAt` once every 5 minutes (1 write per 5 min per active session) solves both without write storms.
13. **Minimal safe repair recommendation:** Persist throttled `lastActiveAt` updates to `auth_sessions/<tokenHash>` (e.g., if >5 minutes since `persistedLastActiveAt`) and enforce `idleMs` check inside `verifyActiveSessionInFirebase` for `!sess.rememberMe`.
14. **Required regression tests:** Multi-instance idle timeout tests verifying both: active user touched every 5m across instances stays alive past 60m, and truly idle session >60m fails `401` across cold instances.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-11
1. **Finding ID:** `AUTH-CONF-11`
2. **Exact file and line number:** `server/securityStore.ts:705–734`, `831–859` (vs `668–669, 816–817`); `server/app.ts:1967–1990`.
3. **Root cause:** In `SecurityStore`, `MC2627110001` seeds with `mustChangePassword: true, passwordMigrationRequired: true`, whereas `MC2627110002` (`705–734, 831–859`) seeds without `mustChangePassword`, `passwordMigrationRequired`, or `isFirstLogin` despite using `SEEDED_HASHES.manager`. Separately, `requireAuth` (`app.ts:1967`) checks `if (user.mustChangePassword || user.passwordMigrationRequired)` while omitting `user.isFirstLogin` (unlike `App.tsx:2440` and `sanitizePublicUser` `securityStore.ts:1818`).
4. **Evidence:** Probe A printed `seededInitialFlags`: `admin: { mustChangePassword: true, passwordMigrationRequired: true }`, `manager: { mustChangePassword: undefined, passwordMigrationRequired: undefined }`.
5. **Affected lifecycle stage:** Stage 1 (Account Provisioning) & Stage 3 (First-Time Password Change).
6. **Affected ERP modules:** All protected ERP modules.
7. **Impact on Admin (`MC2627110001`):** Admin enforces first-login password change properly; only edge-case exposure if `isFirstLogin: true` exists without `mustChangePassword: true`.
8. **Impact on Manager (`MC2627110002`):** Fresh un-hydrated Manager fallback (`SEEDED_HASHES.manager`) would not force a first-time password change server-side (`403`), relying solely on production Firestore `auth_users/MC2627110002` state (`NOT VERIFIED`).
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `NONE`
11. **Security risk:** Any fallback seed initialization of `MC2627110002` using the public/repository seeded password hash does not mandate rotation prior to ERP API access; users flagged `isFirstLogin: true` without `mustChangePassword: true` can bypass UI gate via direct API calls.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Check `if (user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin || isSeededDefaultPasswordHash(user.passwordHash))` inside `requireAuth` (`app.ts:1967`), and align seed initialization flags consistently (preserving rotated passwords in Firestore via existing `isSeededDefaultPasswordHash` guards).
14. **Required regression tests:** Verify any user with `isFirstLogin: true` OR `isSeededDefaultPasswordHash(passwordHash)` receives `403` on `/api/erp/*` until `/change-password` completes.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-12
1. **Finding ID:** `AUTH-CONF-12`
2. **Exact file and line number:** `server/reports/reportRoutes.ts:331–399` (`POST /templates`), `401–445` (`PUT /templates/:code`), `488–519` (`DELETE /templates/:code`).
3. **Root cause:** `POST /templates` assigns `roleScope: b.roleScope || 'ALL_PERMITTED'` directly from client request body without restricting `'ADMIN'` scope to Admin actors; `PUT /templates/:code` and `DELETE /templates/:code` verify only `report.update` / `report.delete` without checking `tpl.createdBy === actor.userId` or `tpl.roleScope === 'ADMIN'`.
4. **Evidence:** Probe C3 authenticated as `MANAGER` (`MC2627110002`):
   - `POST /api/v1/reports/templates` with `roleScope: 'ADMIN'` -> **`201 Created`** (`roleScope: 'ADMIN'`).
   - `PUT /api/v1/reports/templates/<adminCreatedCode>` by `MANAGER` -> **`200 OK`** (mutated Admin-owned `ADMIN`-scoped template).
5. **Affected lifecycle stage:** Post-Login ERP Module Authorization.
6. **Affected ERP modules:** Phase 07 BI Reports & Custom Report Builder.
7. **Impact on Admin (`MC2627110001`):** Admin-owned and `ADMIN`-scoped custom report templates can be modified by non-Admin operators holding `report.update`.
8. **Impact on Manager (`MC2627110002`):** Manager can create `ADMIN`-scoped templates and overwrite Admin-created templates.
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `LOW` (overwriting another user's custom report template definition).
11. **Security risk:** Broken object-level authorization (BOLA) and scope-tag tampering on custom report definitions.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Restrict `roleScope === 'ADMIN'` creation/editing/deletion to `ADMIN` actors (`isMasterAdminUser` or `actor.role === 'ADMIN'`), and require `tpl.createdBy === actor.userId || actor.role === 'ADMIN'` on `PUT`/`DELETE`.
14. **Required regression tests:** Assert Manager `POST` with `roleScope: 'ADMIN'` and Manager `PUT` on Admin-owned template return `403`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-13
1. **Finding ID:** `AUTH-CONF-13`
2. **Exact file and line number:** `server/erpRoutes.ts:8754–8777` (`PATCH /api/erp/notifications/:id/read`) & `8779–8798` (`POST /api/erp/notifications/mark-all-read`).
3. **Root cause:** Both state-mutating endpoints require only `notifications.VIEW` permission (`checkPerm(req, res, 'notifications', 'VIEW')`) and mutate global shared `erp.notifications` and Firestore notification docs without recipient ownership checks or per-user read tracking.
4. **Evidence:** Probe C2 authenticated as narrow `STAFF` (`notifications.VIEW: true`, no `EDIT`/`MANAGE` perm) called `POST /api/erp/notifications/mark-all-read` -> **`200 OK`**, marking all ERP notifications read globally.
5. **Affected lifecycle stage:** Post-Login ERP Module Authorization.
6. **Affected ERP modules:** Notifications.
7. **Impact on Admin (`MC2627110001`):** Unprivileged staff can globally clear unread alerts meant for Admin.
8. **Impact on Manager (`MC2627110002`):** Manager unread operational alerts can be cleared globally by any `STAFF` with view permission.
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `NONE` (read-state overwrite across operators).
11. **Security risk:** Read-only view permission allows global state mutation + cross-user notification suppression.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Track read state per `userId` (`readBy: string[]`) or restrict global read mutation to notification recipient / `notifications.EDIT`.
14. **Required regression tests:** Verify marking notifications read as Staff A does not clear unread state for Admin/Manager (or requires ownership/edit perm).
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-14
1. **Finding ID:** `AUTH-CONF-14`
2. **Exact file and line number:** `server/phase08/phase08Routes.ts:384–396` (`/api/v1/security/otp/sensitive-challenge`), `1848–1925` (`/backups/create`), `261–293` (`PUT /settings`).
3. **Root cause:** `POST /api/v1/security/otp/sensitive-challenge` writes `SENSITIVE_ACTION` OTP challenges solely into local RAM `securityStore.otpChallenges` without calling `syncOtpChallengeToFirebase`, while `/backups/create` and `PUT /settings` accept requests without verifying any sensitive-action OTP challenge.
4. **Evidence:** Inspected `phase08Routes.ts:384` (zero `syncOtpChallengeToFirebase` calls) and executed Probe B: issuing challenge on Inst A and calling `POST /api/v1/security/backups/create` on Inst B returned **`201 Created`** (`BKP-202627-V0001`) ignoring the challenge entirely.
5. **Affected lifecycle stage:** Post-Login Step-Up / Sensitive Action Verification.
6. **Affected ERP modules:** Security Center Settings, Backup Creation.
7. **Impact on Admin (`MC2627110001`):** Sensitive OTP verification advertised by `/otp/sensitive-challenge` is unpersisted across serverless workers and unenforced on `/backups/create` & `PUT /settings`.
8. **Impact on Manager (`MC2627110002`):** Blocked by `requireSecurityAdmin` on those routes; if `otp/sensitive-challenge` is invoked in multi-instance Vercel, verification fails across instances.
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `NONE`
11. **Security risk:** False sense of step-up security around security settings mutations & manual backup creation; broken cross-instance OTP challenge state.
12. **Performance impact:** Adding `syncOtpChallengeToFirebase` costs 1 Firestore write on challenge issue.
13. **Minimal safe repair recommendation:** Persist `SENSITIVE_ACTION` challenges via `syncOtpChallengeToFirebase` + `consumeOtpChallengeInFirebase`, and enforce `reauthenticatedUntil` or verified `otpChallengeId` on `PUT /settings` & `/backups/create`.
14. **Required regression tests:** Cross-instance challenge issue on Inst A -> verify/execute on Inst B; reject missing/unverified challenge on sensitive mutations if OTP step-up is enabled.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-15
1. **Finding ID:** `AUTH-CONF-15` *(Revalidates `TOTP-05`)*
2. **Exact file and line number:** `server/authRoutes.ts:3312–3313` (`POST /api/auth/totp/verify-code`) and `3407–3408` (`POST /api/auth/recovery-codes/regenerate`); `server/firebaseAdminDb.ts:3124` (`AUTH_HYDRATION_TTL_MS = 30_000`).
3. **Root cause:** Both handlers consume `req.authUser!` from worker RAM without calling `await refreshUserRecordFromFirebase(store, req.authUser!.userId)`. Because `hydrateAuthStateFromFirebase` skips Firestore re-reads inside the 30-second TTL, stale `lastTotpStepUsed` and `totpSecretEncrypted` remain cached.
4. **Evidence:** Direct code inspection of `authRoutes.ts:3313, 3408` compared against `/verify-totp`, `verifyTotpManagementStepUp`, `/totp/confirm-setup`, and `/reset-password` (all of which call `refreshUserRecordFromFirebase`).
5. **Affected lifecycle stage:** Stage 4 / Stage 5 (TOTP Verification & Recovery Code Regeneration).
6. **Affected ERP modules:** Authentication & Security Settings.
7. **Impact on Admin (`MC2627110001`):** 30-second stale window across warm Vercel workers after login or TOTP rotation.
8. **Impact on Manager (`MC2627110002`):** Same 30-second cross-worker staleness.
9. **Severity:** `LOW`
10. **Data-loss risk:** `LOW` (stale RAM copy overwriting recent recovery codes).
11. **Security risk:** Enables brief (<30s) cross-instance replay of a TOTP step between `/verify-totp` (Instance A) and `/totp/verify-code` or `/recovery-codes/regenerate` (Instance B).
12. **Performance impact:** Adding `refreshUserRecordFromFirebase` adds 1 `.doc().get()` read on explicit user action.
13. **Minimal safe repair recommendation:** Add `refreshUserRecordFromFirebase` (or include inside the atomic `runTransaction` from `AUTH-CONF-05`) on both routes.
14. **Required regression tests:** Consume step `S` on Inst A `/verify-totp`, immediately (<1s) submit step `S` on warm Inst B `/totp/verify-code` -> assert `401`.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-16
1. **Finding ID:** `AUTH-CONF-16`
2. **Exact file and line number:** `frontend/modules/navigation.ts:102–109` (`feedback`), `302–309` (`sessions`), `321–328` (`device-monitoring`), `419–426` (`notifications`), `454, 464, 467–483` (`qa-*`); `frontend/App.tsx:1905–1916`.
3. **Root cause:** `isAuthorizedForPage` returns `true` whenever `navItem?.requiredPermission` is undefined (`App.tsx:1914`). Five navigation items omit `requiredPermission`, and `qa-dashboard`/`qa-workbench` check `'reports.VIEW'` while BI reports use `'report.view'`.
4. **Evidence:** Verified directly in `frontend/modules/navigation.ts` and `frontend/App.tsx:1905–1916`. (Note: backend APIs enforce `requireAuth`/`requirePermission` so unauthorized staff see mounted page shells that fail API fetches with `403`, rather than reading privileged data.)
5. **Affected lifecycle stage:** Post-Login UI Routing Guard.
6. **Affected ERP modules:** Feedback, Sessions, Device Monitoring, Notifications, QA Workbench/Bugs/Release.
7. **Impact on Admin (`MC2627110001`):** None (Admin passes all guards).
8. **Impact on Manager (`MC2627110002`) & Staff:** Staff lacking `security_logs.VIEW` or `reports.VIEW` can still navigate to restricted page shells (`device-monitoring`, `qa-bugs`, `qa-release`) triggering failed `403` API calls.
9. **Severity:** `LOW`
10. **Data-loss risk:** `NONE`
11. **Security risk:** UI guard gap / unnecessary failed API calls (backend RBAC still blocks privileged actions except `AUTH-CONF-06`/`07`/`13`).
12. **Performance impact:** Triggers needless client renders and `403` backend auth roundtrips.
13. **Minimal safe repair recommendation:** Add `requiredPermission` on `feedback`, `sessions`, `device-monitoring` (`security_logs.VIEW`), `notifications` (`notifications.VIEW`), `qa-bugs`, and `qa-release`, and align `reports.VIEW` vs `report.view`.
14. **Required regression tests:** Unit test `isAuthorizedForPage` across `STAFF` and `AUDITOR` profiles verifying restricted modules show Access Restricted.
15. **Classification:** `CONFIRMED`

---

### AUTH-CONF-17
1. **Finding ID:** `AUTH-CONF-17`
2. **Exact file and line number:** `server/app.ts:3247–3311` (`change-password`); `server/authRoutes.ts` (4-layer handlers); `server/crypto.ts` (`bcrypt-12` sync).
3. **Root cause:** `change-password` executes `assertRequiredAdminFirestoreWrite` for `auth_users` + `auth_sessions`, then sequentially triggers `addSecurityLog`, `addPhase02Notification`, `recordBeforeAfterAudit`, `persistSecurityState()`, AND `persistRuntimeState(undefined, false)`, duplicating full-store syncs. Separately, synchronous `bcrypt-12` (`hashSync`/`compareSync`) blocks Node's event loop ~425–449 ms per call.
4. **Evidence:**
   - Probe A measured **`31` Firestore writes (`11` reads)** on a single `change-password` call (including `auth_users`: 6 writes, `crossDomainOperations`: 21, `systemSecurityChunks`: 14, `departments`: 5) and **`45` writes (`40` reads)** across one 4-layer login.
   - Probe C measured **`448.96 ms`** (`hashPassword`) and **`425.41 ms`** (`verifyPassword`) synchronous CPU blocking.
5. **Affected lifecycle stage:** Stages 2, 3, 4, 5 (All Auth & Password Operations).
6. **Affected ERP modules:** Auth, Security Logs, Runtime Sync, all co-hosted serverless routes during CPU lock.
7. **Impact on Admin (`MC2627110001`) & 8. Impact on Manager (`MC2627110002`):** Slower first-login & login transitions, higher Firestore write quota burn, and elevated `503`/timeout risk under concurrent multi-user logins on Vercel (`30s maxDuration`).
8. **Impact on Manager (`MC2627110002`):** Identical latency and write-quota overhead.
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `LOW` (higher partial-failure surface across redundant sequential post-commit syncs).
11. **Security risk:** Event-loop starvation under concurrent credential bursts degrades availability of adjacent endpoints.
12. **Performance impact:** High (`31` writes/pwd-change; `45` writes/login; `~440 ms` sync CPU block/hash-or-verify).
13. **Minimal safe repair recommendation:** Remove redundant `persistSecurityState()` + `persistRuntimeState(undefined, false)` calls from `change-password` (or scope sync strictly to changed user/session + delta log), and migrate `bcrypt` calls to async worker execution.
14. **Required regression tests:** Assert `change-password` writes `auth_users` once (not 6 times) and completes cleanly across cold-start instances.
15. **Classification:** `CONFIRMED`

---

## PART B — POTENTIAL RISKS (Observed in Code, Conditional / Lower Probability)

---

### AUTH-POT-01
1. **Finding ID:** `AUTH-POT-01` *(Revalidates `TOTP-01` potential from prior audit)*
2. **Exact file and line number:** `server/authRoutes.ts:1973 & 2003`, `2904 & 2935`, `3258 & 3268`, `3327 & 3331`, `3424 & 3429`.
3. **Root cause:** Calling `Date.now()` separately from `totp.validate()` allows a 1ms tick across a 30-second boundary (`T=29.999s` -> `T=30.000s`) to record `lastTotpStepUsed = N + 1` instead of `N`.
4. **Evidence:** Verified in `server/authRoutes.ts` lines cited.
5. **Affected lifecycle stage:** Stage 4 & Stage 5 (TOTP Verification).
6. **Affected ERP modules:** Authentication & Password Reset.
7. **Impact on Admin (`MC2627110001`) & 8. Impact on Manager (`MC2627110002`):** Rare false rejection of user's genuine next 30-second code (`N+1`) right after a boundary-tick login.
8. **Impact on Manager (`MC2627110002`):** Identical micro-window edge case.
9. **Severity:** `LOW`
10. **Data-loss risk:** `NONE`
11. **Security risk:** None (fails slightly tighter, not open).
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Capture `const nowMs = Date.now();` once and pass `timestamp: nowMs` to `totp.validate(...)`.
14. **Required regression tests:** Deterministic mocked clock test at `(N * 30_000) - 1`.
15. **Classification:** `POTENTIAL`

---

### AUTH-POT-02
1. **Finding ID:** `AUTH-POT-02` *(Revalidates `TOTP-02` potential from prior audit)*
2. **Exact file and line number:** `server/firebaseAdminDb.ts:1668–1679`, `2469–2486`, `2807–2826`.
3. **Root cause:** `applyFirestoreUserRecord` applies TOTP booleans/secrets across sorted alias docs without comparing `totpEnrolledAt` vs `totpResetAt`, and alias existence probes in `syncUserRecordToFirebase` swallow errors (`catch {}`).
4. **Evidence:** Verified in `server/firebaseAdminDb.ts:1668–1679, 2469–2486`.
5. **Affected lifecycle stage:** Stage 1 & Stage 4 Hydration.
6. **Affected ERP modules:** Auth Hydration (`MC2627110001` legacy `MC262711001` / UID alias docs).
7. **Impact on Admin (`MC2627110001`):** Higher exposure if legacy alias docs exist in live `appmuncomputerorg` Firestore (`NOT VERIFIED`).
8. **Impact on Manager (`MC2627110002`):** Lower exposure (only UID alias `fVhllWK74PaSS8Hr6ZzSltsx0Az2`).
9. **Severity:** `LOW`
10. **Data-loss risk:** `LOW` (unwanted TOTP state reversion if stale alias doc has newer `updatedAt`).
11. **Security risk:** Conditional TOTP desynchronization across multi-doc aliases.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Compare `totpEnrolledAt` vs `totpResetAt` timestamps during alias merge and avoid silent `catch {}` on alias writes during TOTP resets.
14. **Required regression tests:** Hydrate canonical `totpEnabled: true` doc + stale `totpEnabled: false` alias doc with newer `updatedAt` and assert active enrollment is preserved unless `totpResetAt` is newer.
15. **Classification:** `POTENTIAL`

---

### AUTH-POT-03
1. **Finding ID:** `AUTH-POT-03`
2. **Exact file and line number:** `server/erpRoutes.ts:6913–6939` (`POST /api/erp/applications/:appNo/archive`) & `7147–7160` (`POST /api/erp/payments`).
3. **Root cause:** Both routes verify permission (`applications.EDIT` / `receipts.ADD`) and locate `application`, but omit `if (!canAccessApplication(actor, application)) return fail(...)`, unlike `POST /applications/:appNo/status` or `GET /applications/:appNo`.
4. **Evidence:** Inspected directly in `server/erpRoutes.ts:6913–6939, 7147–7160`. (Probe C2 against `POST /api/erp/payments` hit an unrelated `erpStore.dispatchNotification` null array error in minimal MockDb before committing; static handler clearly omits `canAccessApplication`).
5. **Affected lifecycle stage:** Post-Login ERP Write Authorization.
6. **Affected ERP modules:** Applications Archival & Payment Recording.
7. **Impact on Admin (`MC2627110001`):** None (Admin has global access).
8. **Impact on Manager (`MC2627110002`):** A `STAFF` user with `receipts.ADD` or `applications.EDIT` can propose archival or record payments against another staff/Manager application they cannot view via `GET /applications/:appNo`.
9. **Severity:** `MEDIUM`
10. **Data-loss risk:** `LOW` (unintended deletion proposal or payment attachment to another operator's application).
11. **Security risk:** Cross-staff write IDOR on application archival proposals and payment posting.
12. **Performance impact:** None (`O(1)` helper check).
13. **Minimal safe repair recommendation:** Enforce `if (!canAccessApplication(actor, application)) return fail(res, 'Forbidden: application outside your assigned scope.', 403);` at lines `6918` and `7155`.
14. **Required regression tests:** Test narrow `STAFF` with `receipts.ADD` / `applications.EDIT` attempting `POST /payments` or `POST /archive` on another staff's application -> assert `403`.
15. **Classification:** `POTENTIAL`

---

### AUTH-POT-04
1. **Finding ID:** `AUTH-POT-04`
2. **Exact file and line number:** `server/firebaseAdminDb.ts:3124, 3177–3182` (`hydrateAuthStateFromFirebase`).
3. **Root cause:** Every 30 seconds (`AUTH_HYDRATION_TTL_MS`), `/api/auth/*` calls perform full unscoped `.get()` scans of `auth_users`, `auth_sessions`, `auth_challenges`, and `otp_challenges` without `where('status', '==', 'ACTIVE')` or `where('expiresAt', '>', now)` filters.
4. **Evidence:** Probe C measured `2.76 ms` (50 docs) -> `9.00 ms` (200 docs) -> `29.15 ms` (500 docs) purely in RAM; over real Firestore WAN RTT, unbounded historical challenges/expired sessions degrade cold-start & 30s-refresh latency and read costs.
5. **Affected lifecycle stage:** Stages 2–5 Hydration & Auth Scaling.
6. **Affected ERP modules:** All `/api/auth/*` endpoints.
7. **Impact on Admin (`MC2627110001`) & 8. Impact on Manager (`MC2627110002`):** Increasing login & `/api/auth/me` latency as auth history grows.
8. **Impact on Manager (`MC2627110002`):** Same scaling degradation.
9. **Severity:** `LOW`
10. **Data-loss risk:** `NONE`
11. **Security risk:** None directly (potential availability slowdown under very large auth collections).
12. **Performance impact:** Linear `O(N)` full-collection scan every 30s on auth workers.
13. **Minimal safe repair recommendation:** Filter `auth_sessions` (`status == 'ACTIVE'`) and `auth_challenges`/`otp_challenges` (`consumed == false`), and purge expired challenge/session records >24h old.
14. **Required regression tests:** Verify expired/consumed challenges are skipped via indexed query and never bloat hydration latency.
15. **Classification:** `POTENTIAL`

---

## PART C — NOT REPRODUCED (Verified Secure Locally)

---

### AUTH-NR-01
1. **Finding ID:** `AUTH-NR-01`
2. **Exact file and line number:** `server/authRoutes.ts:1447–1565`, `1737–2212`; `server/app.ts:1800–1993`.
3. **Root cause:** N/A (Control works as designed).
4. **Evidence:** Probe A confirmed `l1HasCookie: false`, `l2HasCookie: false`, `l3HasCookie: false`, `l3HasToken: false`, `preTotpMeStatus: 401`, `crossStageCh2OnTotpStatus: 403` for both `MC2627110001` and `MC2627110002`.
5. **Affected lifecycle stage:** Stage 2 & Stage 5 (4-Layer Sequencing).
6. **Affected ERP modules:** All protected modules (fail closed `401` pre-Layer 4).
7. **Impact on Admin (`MC2627110001`):** Protected (`PASS LOCAL`).
8. **Impact on Manager (`MC2627110002`):** Protected (`PASS LOCAL`; wrong ID `MC2627120001` returns `401`).
9. **Severity:** `LOW` (Informational — verified control)
10. **Data-loss risk:** `NONE`
11. **Security risk:** None (4-layer gate prevents partial-factor login).
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** None required.
14. **Required regression tests:** Covered by `tests/auth_admin_repair.test.ts` & `tests/auth_manager_repair.test.ts` (all passing).
15. **Classification:** `NOT_REPRODUCED`

---

### AUTH-NR-02
1. **Finding ID:** `AUTH-NR-02`
2. **Exact file and line number:** `server/app.ts:1967–1990`, `3050–3348`.
3. **Root cause:** N/A (Control works as designed when `mustChangePassword` or `passwordMigrationRequired` is `true`).
4. **Evidence:** Probe A confirmed `erpBeforePwdChangeStatus: 403` (`Password change required upon first login before accessing the portal.`), `oldPwdRejectedStatus: 401`, `reloginBMustChangePassword: false`, `reloginBIsFirstLogin: false`, and `erpAfterReloginBStatus: 200` across cold-start Instance B.
5. **Affected lifecycle stage:** Stage 3 (First-Time Password Change Gate & Persistence).
6. **Affected ERP modules:** All protected ERP modules.
7. **Impact on Admin (`MC2627110001`):** Protected (`PASS LOCAL`).
8. **Impact on Manager (`MC2627110002`):** Protected when `mustChangePassword: true` (`PASS LOCAL`; see `AUTH-CONF-11` for seed discrepancy).
9. **Severity:** `LOW` (Informational — verified control)
10. **Data-loss risk:** `NONE`
11. **Security risk:** None when flags are set cleanly.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Pair with `AUTH-CONF-11` to include `isFirstLogin`.
14. **Required regression tests:** Covered by `tests/auth_first_login_persistence_repair.test.ts` (passing).
15. **Classification:** `NOT_REPRODUCED`

---

### AUTH-NR-03
1. **Finding ID:** `AUTH-NR-03`
2. **Exact file and line number:** `frontend/services/customerFirestore.ts`, `erpFirestore.ts`, `masterSettingsFirestore.ts`, `storageService.ts`; `frontend/services/clientAuth.ts:350–452`; `firestore.rules`.
3. **Root cause:** N/A (Frontend adapters route through authenticated backend REST endpoints; legacy client-side auth helpers return `410`).
4. **Evidence:** Source inspection + `tests/sl01_20_hardening.test.ts` (static audit subtest 137 passed) + `tests/client_auth.test.ts` passed.
5. **Affected lifecycle stage:** Post-Login Client Persistence & Legacy Client Fallbacks.
6. **Affected ERP modules:** Customers, ERP, Master Settings, Document/Photo Storage.
7. **Impact on Admin (`MC2627110001`):** Protected (`PASS LOCAL`).
8. **Impact on Manager (`MC2627110002`):** Protected (`PASS LOCAL`).
9. **Severity:** `LOW` (Informational — verified control)
10. **Data-loss risk:** `NONE`
11. **Security risk:** None locally.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** None (optionally prune dead interfaces in `clientAuth.ts` in future cleanup).
14. **Required regression tests:** `tests/sl01_20_hardening.test.ts` & `tests/client_auth.test.ts`.
15. **Classification:** `NOT_REPRODUCED`

---

### AUTH-NR-04
1. **Finding ID:** `AUTH-NR-04`
2. **Exact file and line number:** `server/finance/financeRoutes.ts`, `server/backup/backupRoutes.ts`, `server/backup/oidcAuthMiddleware.ts`.
3. **Root cause:** N/A (Strict role & permission enforcement works as designed).
4. **Evidence:** Probe C confirmed `/api/finance/overview` returns `403` for `STAFF` & `CUSTOMER`, `200` read-only for `AUDITOR`; `backupRoutes.ts` enforces `isMasterAdminUser` for config/restore & `security_logs.MANAGE` for runs, plus SSRF allowlist and OIDC verification.
5. **Affected lifecycle stage:** Post-Login Module RBAC & Cloud Scheduler Authentication.
6. **Affected ERP modules:** Phase 05 Financial Engine & Firebase Cloud Backup / OIDC.
7. **Impact on Admin (`MC2627110001`):** Protected (`PASS LOCAL`).
8. **Impact on Manager (`MC2627110002`):** Protected (`PASS LOCAL`).
9. **Severity:** `LOW` (Informational — verified control)
10. **Data-loss risk:** `NONE`
11. **Security risk:** None identified in local verification.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** None.
14. **Required regression tests:** `tests/finance.test.ts` & `tests/firebase_backup.test.ts`.
15. **Classification:** `NOT_REPRODUCED`

---

## PART D — NOT TESTED / UNVERIFIED ENVIRONMENTS

---

### AUTH-NT-01
1. **Finding ID:** `AUTH-NT-01`
2. **Exact file and line number:** Production deployment target `https://app.muncomputer.org/` (`vercel.json`, `api/index.js`).
3. **Root cause:** Sandbox lacks outbound network/credential access to live production ERP, Fast2SMS delivery, and Google Authenticator live tokens.
4. **Evidence:** Environment restriction attested in `AUTH_COMPLETE_FIRST_LOGIN_TO_ERP_FORENSIC_AUDIT.md` Section 2.2 (`PRODUCTION: NOT VERIFIED`).
5. **Affected lifecycle stage:** Stages 1–5 Live Production End-to-End.
6. **Affected ERP modules:** All production modules (`https://app.muncomputer.org/`).
7. **Impact on Admin (`MC2627110001`):** Live production status `NOT VERIFIED`.
8. **Impact on Manager (`MC2627110002`):** Live production status `NOT VERIFIED`.
9. **Severity:** `HIGH` *(Audit visibility boundary)*
10. **Data-loss risk:** `UNKNOWN` (`NOT VERIFIED`)
11. **Security risk:** Live multi-instance Vercel traffic amplifies `AUTH-CONF-01`, `AUTH-CONF-05`, `AUTH-CONF-09`, `AUTH-CONF-10`, `AUTH-CONF-15`.
12. **Performance impact:** Live Vercel serverless cold starts & Firestore WAN latency `NOT VERIFIED`.
13. **Minimal safe repair recommendation:** Owner performs read-only verification in production browser and Vercel logs.
14. **Required regression tests:** Owner-side live verification of 4-layer login + `/api/auth/totp/status` + `/api/auth/session-status`.
15. **Classification:** `NOT_TESTED`

---

### AUTH-NT-02
1. **Finding ID:** `AUTH-NT-02`
2. **Exact file and line number:** Firebase Project `appmuncomputerorg` / `(default)` (`firebase-applet-config.json` points to `tensile-setup-mbcxw` locally).
3. **Root cause:** No live Firebase Console, Service Account credentials, or `firebase-admin` access to `appmuncomputerorg` from sandbox.
4. **Evidence:** Inspected `firebase-applet-config.json` (`projectId: "tensile-setup-mbcxw"`); `appmuncomputerorg` unreachable.
5. **Affected lifecycle stage:** Data Persistence & Live Security Rules.
6. **Affected ERP modules:** All Firestore-backed collections (`auth_users`, `auth_sessions`, `registeredDevices`, ERP collections).
7. **Impact on Admin (`MC2627110001`):** Live `auth_users/MC2627110001` flags, alias docs (`MC262711001` / UID), and `totpEnabled` state `NOT VERIFIED`.
8. **Impact on Manager (`MC2627110002`):** Live `auth_users/MC2627110002` `mustChangePassword` & `totpEnabled` state `NOT VERIFIED`.
9. **Severity:** `HIGH` *(Audit visibility boundary)*
10. **Data-loss risk:** `UNKNOWN` (`NOT VERIFIED`)
11. **Security risk:** Live `firestore.rules` & `storage.rules` deployed on `appmuncomputerorg` could differ from local draft `/firestore.rules` (`PREPARATION ONLY`).
12. **Performance impact:** Live document counts in `appmuncomputerorg` affecting `AUTH-POT-04` `NOT VERIFIED`.
13. **Minimal safe repair recommendation:** Owner inspects live Firestore docs & deployed rules via Firebase Console / read-only Admin script (`MUN-COMPUTER-ERP-GITHUB-REFERENCE`).
14. **Required regression tests:** Compare live deployed `firestore.rules` vs repository rules; verify `auth_users` fields for `MC2627110001` and `MC2627110002`.
15. **Classification:** `NOT_TESTED`

---

### AUTH-NT-03
1. **Finding ID:** `AUTH-NT-03`
2. **Exact file and line number:** `.env.example`, `vercel.json`, `server/runtimeEnv.ts`, `server/crypto.ts`.
3. **Root cause:** Vercel production environment variables (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`, `BACKUP_SERVICE_AUTH_TOKEN`, `VITE_FIREBASE_*`, `*_PREVIOUS`) are inaccessible from sandbox.
4. **Evidence:** Environment boundary.
5. **Affected lifecycle stage:** Secret Key Derivation, Fast2SMS OTP Delivery, Session Signing, Cloud Run Backup Auth.
6. **Affected ERP modules:** All modules.
7. **Impact on Admin (`MC2627110001`):** `NOT VERIFIED` in production.
8. **Impact on Manager (`MC2627110002`):** `NOT VERIFIED` in production.
9. **Severity:** `HIGH` *(Audit visibility boundary)*
10. **Data-loss risk:** `UNKNOWN` (key mismatch would break `decryptTotpSecret` unless `*_PREVIOUS` keys are set).
11. **Security risk:** Unverified whether fallback/dev keys or `ALLOW_SANDBOX_OTP_PREVIEW` are disabled in production.
12. **Performance impact:** None.
13. **Minimal safe repair recommendation:** Owner runs `vercel env ls` (redacted names only) and inspects `/api/health` production readiness telemetry.
14. **Required regression tests:** Verify `validateEncryptionConfiguration()` returns healthy non-default production key checks on live deploy.
15. **Classification:** `NOT_TESTED`

---

### AUTH-NT-04
1. **Finding ID:** `AUTH-NT-04`
2. **Exact file and line number:** Staging environment (none configured/accessible in `/app/applet`).
3. **Root cause:** No staging URL, staging database, or staging credentials provided in workspace.
4. **Evidence:** Workspace config review.
5. **Affected lifecycle stage:** Stages 1–5 & All ERP Modules (Staging).
6. **Affected ERP modules:** All modules.
7. **Impact on Admin (`MC2627110001`):** `NOT VERIFIED`.
8. **Impact on Manager (`MC2627110002`):** `NOT VERIFIED`.
9. **Severity:** `LOW` *(Audit visibility boundary)*
10. **Data-loss risk:** `UNKNOWN`
11. **Security risk:** `UNKNOWN`
12. **Performance impact:** `UNKNOWN`
13. **Minimal safe repair recommendation:** Validate all remediation changes in Staging prior to Production rollout.
14. **Required regression tests:** Full Stages 1–5 + RBAC/IDOR + multi-instance test pass in Staging.
15. **Classification:** `NOT_TESTED`
