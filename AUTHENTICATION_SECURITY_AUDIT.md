# AUTHENTICATION SECURITY AUDIT (`AUTH-01`, `AUTH-02`, `AUTH-03`, & Module RBAC/IDOR)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Repository:** `/app/applet` (local workspace; distinct from Windows reference & Production)  
**Target Environments:** `LOCAL` (inspected directly) | `STAGING` (`NOT_TESTED`) | `PRODUCTION` (`https://app.muncomputer.org/`, `NOT_TESTED` / `BLOCKED`)  
**Secrets & PII Policy:** Zero passwords, OTPs, TOTP secrets, API keys, tokens, or personal customer PII printed.

---

## 1. Scope & Exact Accounts Audited

- **Admin (`MC2627110001`):** `AUTH-01` — Master Admin account lifecycle, alias resolution (`MC262711001` / designated Firebase UID), 4-layer sequencing, lockout/recovery, TOTP enrollment/verification/reset, step-up authentication.
- **Manager (`MC2627110002`):** `AUTH-02` — Canonical Manager account (`MC2627110002` ONLY; wrong ID `MC2627120001` rejected fail-closed), 4-layer enforcement, non-admin isolation, first-login and TOTP controls.
- **Staff (`STAFF` role):** `AUTH-03` — Layer-1 through Layer-4 enforcement (`User ID/Email + Password` -> `CAPTCHA` -> `Fast2SMS OTP` -> `Google Authenticator TOTP` -> Session), role isolation, and module/record RBAC/IDOR boundaries across ERP, CSC, Finance, BI Reports, and Notifications.

---

## 2. Executive Summary of Authentication Controls

1. **`MC2627110001` (Admin) and `MC2627110002` (Manager) 4-Layer Gate Holds Locally:** `server/authRoutes.ts:1447–1565` enforces `requiresMandatoryTotp = user.role === 'ADMIN' || user.role === 'MANAGER' || store.isMasterAdminUser(user)` and withholds `mun_session`, `mun_csrf`, and `accessToken` across Layers 1–3 until Layer-4 TOTP succeeds (`1863–2212`). Wrong Manager ID `MC2627120001` is rejected (`401`).
2. **`STAFF` Layer-4 TOTP Bypass (`AUTH-03`) Remains Open in Current Code:** Because `requiresMandatoryTotp` at `server/authRoutes.ts:1447–1448` omits `'STAFF'`, `/api/auth/verify-sms-otp` (`1567–1838`) issues full authenticated sessions immediately after Layer-3 SMS OTP for every `STAFF` user regardless of `totpEnabled` status, contradicting the locked 4-layer security model and causing `tests/persistence_password.test.ts` (`2/4` FAIL).
3. **Post-Auth Hardening & Module RBAC Gaps Persist:** Residual defects include un-cleared `pendingTotpSecretEncrypted` on Admin TOTP reset, non-transactional `lastTotpStepUsed` / recovery-code consumption (`AUTH-CONF-05`), step-up reuse window + non-replay-tracked TOTP in `verifyTotpManagementStepUp` (`AUTH-CONF-08`), CSC/Report/Notification/ERP write IDOR (`AUTH-CONF-06`, `AUTH-CONF-07`, `AUTH-CONF-12`, `AUTH-CONF-14`, `AUTH-POT-03`), and missing live Production/Firebase verification.

---

## 3. Detailed Findings Register

### `FINDING-AUTH-01` — `STAFF` Layer-4 TOTP Bypass in `verify-sms-otp` (`AUTH-03`)
- **Finding ID:** `FINDING-AUTH-01` (`AUTH-03`)
- **Severity:** `CRITICAL`
- **Exact File Path & Line Numbers:** `server/authRoutes.ts:1447–1448, 1567–1838`; `frontend/pages/LoginPage.tsx:470–508`
- **Actual Code Behavior:** In `POST /api/auth/verify-sms-otp`, `requiresMandatoryTotp` is computed as `user.role === 'ADMIN' || user.role === 'MANAGER' || store.isMasterAdminUser(user)`. Any `STAFF` user bypasses the Layer-4 branch (`1450–1565`) and drops to `1567–1838`, which registers/trusts the device, creates an `ACTIVE` `ServerSession`, writes Firestore auth state, sets `mun_session` + `mun_csrf` cookies, and returns `accessToken` directly after Layer-3 SMS OTP—even when TOTP is enabled on the account. Meanwhile, `frontend/pages/LoginPage.tsx:470–508` already supports transitioning cleanly to the `'TOTP'` UI step whenever `/api/auth/verify-sms-otp` returns `nextStep: 'TOTP'`.
- **Reproducible Evidence:**
  - Inspected `server/authRoutes.ts:1447–1838` directly.
  - Observed `npx tsx --test tests/persistence_password.test.ts` fail (`2 PASS / 2 FAIL`, `exit 1`) at `loginAcrossRestart` (`tests/persistence_password.test.ts:217` via `:471` and `:758` -> `AssertionError: Expected TOTP secret for MC2627120001`), because `tests/testAuthHelper.ts:239–242` masks the bypass on first login while Boot 2/restart tests expect mandatory Layer-4 TOTP.
- **Root Cause:** Layer-4 TOTP enforcement was gated strictly on `ADMIN` and `MANAGER` instead of all privileged/operator roles (`ADMIN`, `MANAGER`, `STAFF`), and no unified role policy enforces Layer-4 TOTP before issuing session tokens.
- **Impact:** Every `STAFF` operator with ERP credentials and SMS OTP can access protected customer, payment, application, and storage endpoints without Google Authenticator TOTP, violating the mandatory 4-layer login policy.
- **Required Safe Repair:** Include `'STAFF'` in `requiresMandatoryTotp` (`['ADMIN', 'MANAGER', 'STAFF'].includes(user.role) || store.isMasterAdminUser(user)`), or enforce mandatory TOTP enrollment & verification prior to session issuance for all `STAFF` accounts; reconcile contradictory test expectations in `tests/testAuthHelper.ts` and `tests/persistence_password.test.ts` after owner approval.
- **Regression Test Required:** Attempt `POST /api/auth/verify-sms-otp` as `STAFF` (both newly created and TOTP-enrolled) and assert `status === 200` with `nextStep === 'TOTP'`, zero `Set-Cookie: mun_session`, no `accessToken`, `/api/auth/me` returning `401` pre-TOTP, and successful session issuance only after `/api/auth/verify-totp`.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-AUTH-02` — Admin Authenticator Reset Leaves Stale `pendingTotpSecretEncrypted` (`AUTH-CONF-04`)
- **Finding ID:** `FINDING-AUTH-02` (`AUTH-CONF-04`)
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/authRoutes.ts:3514–3519`
- **Actual Code Behavior:** `POST /api/auth/admin/reset-authenticator/:userId` clears `target.totpSecretEncrypted = undefined`, `target.totpEnabled = false`, `target.totpEnrolledAt = undefined`, `target.totpSecretVersion = undefined`, `target.lastTotpStepUsed = undefined`, and `target.recoveryCodeHashes = undefined`, **but never clears `target.pendingTotpSecretEncrypted`** (nor `totpRecoveryCodes` / pending setup expiry if any).
- **Reproducible Evidence:** Direct inspection of `server/authRoutes.ts:3514–3519`.
- **Root Cause:** Incomplete field-clearing list during administrative authenticator reset.
- **Impact:** If an operator had an in-flight TOTP setup (`pendingTotpSecretEncrypted` stored prior to reset), an orphaned pending secret survives administrative authenticator reset and could allow a previously scanned QR secret to be finalized unless re-cleared.
- **Required Safe Repair:** Set `target.pendingTotpSecretEncrypted = undefined` explicitly inside `POST /api/auth/admin/reset-authenticator/:userId` and sync via `syncUserRecordToFirebase` + revoke all remote sessions in `auth_sessions`.
- **Regression Test Required:** Initiate `/api/auth/totp/setup`, run `/api/auth/admin/reset-authenticator/:userId`, verify old `pendingTotpSecretEncrypted` fails `/api/auth/totp/confirm-setup` (`400`/`404`).
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-AUTH-03` — Non-Transactional TOTP Step Replay & Recovery Code Consumption (`AUTH-CONF-05`)
- **Finding ID:** `FINDING-AUTH-03` (`AUTH-CONF-05`)
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/authRoutes.ts:1863–2212, 2881–3025`
- **Actual Code Behavior:** In `POST /api/auth/verify-totp` (`1863–2212`) and `POST /api/auth/reset-password` (`2881–3025`), only the challenge document (`auth_challenges/<id>`) is claimed in a transaction, while `user.lastTotpStepUsed` replay prevention and single-use `user.recoveryCodeHashes` removal are read/mutated in worker RAM and synced afterward (`syncUserRecordToFirebase`).
- **Reproducible Evidence:** Direct inspection of `server/authRoutes.ts:1863–2212, 2881–3025`. Across concurrent Vercel serverless workers, two parallel requests with different `auth_challenges` (two separate Layer-1->3 logins or concurrent `/reset-password` + `/verify-totp`) using the same 6-digit TOTP step or the same recovery code will both observe stale `lastTotpStepUsed` / `recoveryCodeHashes` in Firestore before either writes back.
- **Root Cause:** Missing `firestore.runTransaction(...)` atomic read-check-and-write directly on `auth_users/<userId>` when consuming a TOTP 30-second time step or recovery code.
- **Impact:** Cross-instance TOTP step replay and double-spend of single-use backup recovery codes for Admin (`MC2627110001`), Manager (`MC2627110002`), and TOTP-enabled Staff.
- **Required Safe Repair:** Move `lastTotpStepUsed` verification/advancement and `recoveryCodeHashes` removal into an atomic Firestore `runTransaction` on `auth_users/<userId>` (and canonical alias doc if present), rejecting concurrent reuse with `401`/`409`.
- **Regression Test Required:** Race two concurrent `/api/auth/verify-totp` calls across separate challenges with the same TOTP step or recovery code against Mock/Emulator Firestore; assert exactly 1 succeeds (`200`) and 1 fails (`401`/`409`).
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-AUTH-04` — Weak TOTP Management Step-Up & Unchecked TOTP Replay (`AUTH-CONF-08`)
- **Finding ID:** `FINDING-AUTH-04` (`AUTH-CONF-08`)
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/authRoutes.ts:3123–3172` (`verifyTotpManagementStepUp`)
- **Actual Code Behavior:** Sensitive TOTP management routes (`/api/auth/totp/setup`, `/api/auth/totp/disable`, etc.) call `verifyTotpManagementStepUp`, which accepts a 10-minute initial login `session.reauthenticatedUntil > Date.now()` without requiring fresh current password / TOTP input. Furthermore, when a `totpCode` IS provided inside `verifyTotpManagementStepUp`, it validates the code without updating `user.lastTotpStepUsed`.
- **Reproducible Evidence:** Direct inspection of `server/authRoutes.ts:3123–3172`.
- **Root Cause:** Step-up check reuses initial session login reauth window (`reauthenticatedUntil`) rather than a fresh factor proof on credential/MFA reconfiguration, and omits replay-step tracking.
- **Impact:** An unattended browser tab within 10 minutes of login can initiate TOTP setup/rotation/disablement without re-entering a factor; TOTP codes used on management routes can be replayed within the same 30s window.
- **Required Safe Repair:** Require explicit fresh current password or transactional single-use TOTP verification (`lastTotpStepUsed` updated atomically) for TOTP disable/re-enrollment.
- **Regression Test Required:** Assert `/api/auth/totp/disable` rejects requests with no fresh factor even when `reauthenticatedUntil > now`, and rejects replaying the same TOTP step.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-AUTH-05` — Unauthenticated / Weakly Authorized Module Endpoints (`CSC`, `Reports`, `ERP`, `Notifications`)
- **Finding ID:** `FINDING-AUTH-05` (`AUTH-CONF-06`, `AUTH-CONF-07`, `AUTH-CONF-12`, `AUTH-POT-03`)
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:**
  - `server/cscRoutes.ts:254–311` (`GET /api/csc/workspace` checks `requireAuth` only; leaks `cscStore.customers`, `orders`, `pvcOrders`, `grievances`, `kpis` to any authenticated `EMPLOYEE`/`AUDITOR`/unauthorized `STAFF`).
  - `server/erpRoutes.ts:7014–7145` (`GET /api/erp/invoices`, `GET /api/erp/receipts`, `GET /api/erp/payments` omit `canAccessApplication` row-level staff isolation, exposing all operators' & Manager/Admin financial records to any `STAFF` with `invoices.VIEW` / `receipts.VIEW` / `transactions.VIEW`).
  - `server/erpRoutes.ts:6913–6947, 7147–7155` (`POST /api/erp/applications/:appNo/archive`, `DELETE /api/erp/applications/:appNo`, and `POST /api/erp/payments` omit `canAccessApplication(actor, application)` ownership check — `AUTH-POT-03`).
  - `server/erpRoutes.ts:8754–8798` (`PATCH /api/erp/notifications/:id/read` and `POST /api/erp/notifications/mark-all-read` only check `notifications.VIEW` and globally mark **all** workspace notifications as read rather than scoping to `actor`).
  - `server/reports/reportRoutes.ts:401–519` (`PUT`, `POST /duplicate`, `DELETE /templates/:code` validate `report.update`/`report.create`/`report.delete` permission only without enforcing `tpl.roleScope` / `createdBy` or re-checking `canViewFinancialReports(actor)` on `PUT` field updates).
- **Reproducible Evidence:** Direct line-by-line inspection of all cited route handlers.
- **Root Cause:** Route handlers enforce coarse `requireAuth` or module-level action flags without row/scope predicates (`canAccessApplication`, `tpl.roleScope`, `canViewFinancialReports`, or per-recipient notification ownership).
- **Impact:** Cross-staff financial data disclosure and unauthorized write/archive/mark-read actions by low-privilege accounts (`STAFF`, `EMPLOYEE`, `AUDITOR`).
- **Required Safe Repair:** Gate `/api/csc/workspace` by role/CSC permission; filter `/erp/invoices`, `/erp/receipts`, `/erp/payments`, `/applications/:appNo/archive`, `DELETE /applications/:appNo`, and `POST /payments` with `canAccessApplication` (preserving Admin/Manager global scope); enforce `roleScope` & financial source guard on report template CRUD; scope notification read mutations per actor or require `notifications.MANAGE` for global mark-all-read.
- **Regression Test Required:** Negative RBAC/IDOR tests for `EMPLOYEE`, `AUDITOR`, and narrow `STAFF` accounts across each cited route (`403` expected).
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-AUTH-06` — `AUTH-01` & `AUTH-02` 4-Layer Sequencing, Lockout, & Master Admin Unlock
- **Finding ID:** `FINDING-AUTH-06` (`AUTH-NR-01`, `AUTH-01`, `AUTH-02`)
- **Severity:** `LOW` (Verified Control)
- **Exact File Path & Line Numbers:** `server/authRoutes.ts:1447–1565, 1863–2212`; `server/app.ts:3559–3612`; `server/securityStore.ts:650–738, 913–920`
- **Actual Code Behavior:** Both `MC2627110001` (Admin) and `MC2627110002` (Manager) enforce credentials -> CAPTCHA -> Fast2SMS OTP -> Google Authenticator TOTP before any session cookie or bearer token is issued. Wrong Manager ID `MC2627120001` is not seeded and fails closed (`401`). Master Admin `ACTIVE` unlock (`PATCH /api/users/:id/status`) succeeds cleanly.
- **Reproducible Evidence:** `npx tsx --test tests/auth_admin_repair.test.ts` (**3/3 PASS**); `npx tsx --test tests/auth_manager_repair.test.ts` (**4/4 PASS**).
- **Root Cause:** N/A (verified control intact locally).
- **Impact:** Protected locally; live Production verification remains `NOT_TESTED`.
- **Required Safe Repair:** None on L1–L4 sequencing (preserve locked UI and 4-layer flow; pair with `FINDING-AUTH-02/03/04`).
- **Regression Test Required:** Retain `tests/auth_admin_repair.test.ts` & `tests/auth_manager_repair.test.ts`.
- **Status:** `NOT_REPRODUCED` *(locally)* / `NOT_TESTED` *(Staging & Production)*

---

### `FINDING-AUTH-07` — Live Production & Firebase Project `appmuncomputerorg` Auth State
- **Finding ID:** `FINDING-AUTH-07` (`AUTH-NT-01`, `AUTH-NT-02`, `AUTH-NT-03`)
- **Severity:** `HIGH` *(Audit visibility boundary)*
- **Exact File Path & Line Numbers:** `https://app.muncomputer.org/`, Firebase Project `appmuncomputerorg` / `(default)` (`asia-south1`), Vercel Production Env (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`)
- **Actual Code Behavior:** Cannot be queried or verified from the local sandbox due to absence of production Service Account keys, Vercel env access, live Fast2SMS delivery, and live `auth_users` records (`MC2627110001`, `MC2627110002`).
- **Reproducible Evidence:** Sandbox network/credential isolation; local `firebase-applet-config.json` points to `tensile-setup-mbcxw`, whereas `.firebaserc` points to `appmuncomputerorg`.
- **Root Cause:** Strict sandbox read-only isolation and lack of production credentials.
- **Impact:** Live `totpEnabled`, `mustChangePassword`, encryption key rotation (`*_PREVIOUS`), and live `firestore.rules` enforcement remain unverified in Production.
- **Required Safe Repair:** Owner read-only inspection via PowerShell & Firebase Console (see `ENVIRONMENT_PARITY_AUDIT.md`).
- **Regression Test Required:** Owner live check of 4-layer login, `/api/health`, `/api/auth/totp/status`, and `auth_users` fields for `MC2627110001` & `MC2627110002`.
- **Status:** `NOT_TESTED`
