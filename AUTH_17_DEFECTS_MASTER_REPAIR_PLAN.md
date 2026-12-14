# MUN COMPUTER ERP — DEVIL'S ADVOCATE 17 CONFIRMED DEFECTS MASTER REPAIR PLAN

**Planning Mode:** Strict Read-Only Forensic Engineering Plan (Zero source edits, zero live Firestore writes, zero deployments)  
**Repository:** `/app/applet` (`muncomputer2019-hash/mun-computer-bms`)  
**Production Target:** `https://app.muncomputer.org/` (`PRODUCTION_NOT_VERIFIED`)  
**Firebase Project / Firestore:** `appmuncomputerorg` / `(default)` (`asia-south1`, `PRODUCTION_NOT_VERIFIED`)  
**Reference Reports Read & Synthesized:**
1. `AUTH_COMPLETE_FIRST_LOGIN_TO_ERP_FORENSIC_AUDIT.md`
2. `AUTH_LIFECYCLE_FLOW_MAP.md`
3. `ERP_MODULE_AUTHORIZATION_MATRIX.md`
4. `AUTH_DATA_PERSISTENCE_AUDIT.md`
5. `AUTH_PERFORMANCE_AUDIT.md`
6. `AUTH_COMPLETE_DEFECT_REGISTER.md`

---

## 1. EXECUTIVE PLANNING SUMMARY & IMMUTABLE VALIDATION CONSTRAINTS

This Master Repair Plan defines the exact sequence, code-level minimal safe patches, dependencies, regression verification gates, data-preservation safeguards, and instant rollback procedures for **all 29 audited findings** across the MUN COMPUTER ERP:
- **17 `CONFIRMED` Defects:** `AUTH-CONF-01` through `AUTH-CONF-17`
- **4 `POTENTIAL` Findings:** `AUTH-POT-01` through `AUTH-POT-04`
- **4 `NOT_REPRODUCED` Verified Controls:** `AUTH-NR-01` through `AUTH-NR-04`
- **4 `NOT_TESTED` Environment Boundaries:** `AUTH-NT-01` through `AUTH-NT-04`

### Immutable Preservation & Architecture Locks
1. **Exact Core Accounts:**
   - **Admin (Master Admin):** `MC2627110001` (`SARMINA KHATUN`, UID `Tdzhlv7hycUNYItrcI9G0nAWf112`)
   - **Manager:** `MC2627110002` (`MAMUN REJA`, UID `fVhllWK74PaSS8Hr6ZzSltsx0Az2`)
   - **Excluded ID:** `MC2627120001` is NEVER substituted for Manager (it is the auto-allocated pattern for the first `STAFF` user).
2. **Zero Credential / Enrollment Disruption:** Preserve all rotated personal passwords, bcrypt-12 password hashes, `passwordHistory`, `totpEnabled`, `totpSecretEncrypted` (AES-256-GCM `v2:`), `totpEnrolledAt`, and unused `recoveryCodeHashes` for existing Admin (`MC2627110001`), Manager (`MC2627110002`), and Staff accounts.
3. **Zero Business / Financial Data Loss:** Preserve all customer documents, Base64/Storage customer photos, applications, invoices, payment receipts, expenses, refunds, GL vouchers, CSC orders, and historical audit logs.
4. **Locked 4-Layer Authentication & UI (`docs/LOGIN-DESIGN-LOCK.md`):**
   - Preserve exact mandatory flow: `User ID/Email + Password` → `Dynamic CAPTCHA` → `Fast2SMS OTP` → `Google Authenticator TOTP` → Final `sess1.` + `HttpOnly`/`Secure` session cookies.
   - Zero edits to locked login files (`frontend/pages/LoginPage.tsx`, `frontend/css/login-lock.css`, `frontend/components/BrandLogo.tsx`, `frontend/assets/brand.ts`), and `npx tsx --test tests/login_ui_lock.test.ts` MUST pass after every repair phase.

---

## 2. SYSTEM-WIDE DEPENDENCY MAP & INTERACTION GRAPH

```
[Phase 1: Auth Bypass & Financial RBAC/IDOR]
  |-- AUTH-CONF-02 (/change-password firebaseIdToken bypass)
  |     `-- protects Stage 3 alongside AUTH-CONF-11 (Phase 3) & AUTH-CONF-17 (Phase 7)
  |-- AUTH-CONF-06 (ERP invoices/receipts/payments/deliveries/customers/:id/reports/summary IDOR)
  |     `-- shares `canAccessApplication` pattern with AUTH-POT-03 (/archive & POST /payments)

[Phase 2: Cross-Instance Session Revocation & Consistency]  <-- SECURITY BACKBONE
  |-- AUTH-CONF-01 (Local RAM-only revocation on 8 paths + /api/sessions blind across instances)
  |     |-- blocks replay survival for AUTH-CONF-04 (Phase 4: pre-reset sessions)
  |     |-- blocks stale sessions after AUTH-CONF-02 (Phase 1: password change)
  |     `-- must precede Phase 5 device-quota revocation enforcement
  |-- AUTH-CONF-09 (3,000ms remoteSessionCheckAt cache skip on ERP/Finance/CSC/Reports)
  |     `-- directly gates how fast AUTH-CONF-01 & AUTH-CONF-03 revocations take effect
  `-- AUTH-CONF-10 (RAM-only lastActiveAt + sess1. synthesis + missing idle check in Firebase)
        `-- shares `verifyActiveSessionInFirebase` & `auth_sessions` touch path with AUTH-CONF-01/09

[Phase 3: First-Login Password Enforcement]
  `-- AUTH-CONF-11 (Manager seed missing mustChangePassword/passwordMigrationRequired; requireAuth omits isFirstLogin)
        `-- depends on AUTH-CONF-02 (Phase 1) so forced password rotation cannot bypass currentPassword

[Phase 4: TOTP Hardening, Replay & Concurrency]
  |-- AUTH-CONF-04 (admin/reset-authenticator leaves pendingTotpSecretEncrypted) <-- amplifies AUTH-CONF-01
  |-- AUTH-CONF-05 (Unlocked read-check-write TOTP & recovery-code cross-instance race)
  |     `-- atomic `consumeTotpOrRecoveryStepInFirebase` TX resolves AUTH-CONF-15 & bounds AUTH-POT-01
  |-- AUTH-CONF-08 (verifyTotpManagementStepUp skips replay check & honors initial login reauthenticatedUntil)
  |-- AUTH-CONF-15 (/totp/verify-code & /recovery-codes/regenerate omit refreshUserRecordFromFirebase)
  |-- AUTH-POT-01 (TOTP Date.now() 1ms boundary drift)
  `-- AUTH-POT-02 (Alias merge lacks totpEnrolledAt vs totpResetAt timestamp comparison)

[Phase 5: Global 3-Device Quota Enforcement]
  `-- AUTH-CONF-03 (registerOrTouchDevice auto-trusts 4th+ device)
        |-- requires blocking PENDING_VERIFICATION in BOTH verify-totp & verify-sms-otp
        `-- requires aligning tests/sl01_20_hardening.test.ts:322-341 with tests/real_firestore_emulator_integration.test.ts:558-583

[Phase 6: Remaining ERP Modules & UI Guards]
  |-- AUTH-CONF-07 (GET /api/csc/workspace blocks only CUSTOMER)
  |-- AUTH-CONF-12 (BI Report templates allow MANAGER roleScope='ADMIN' & cross-owner PUT/DELETE)
  |-- AUTH-CONF-13 (Notifications mark-read/mark-all-read global mutation with VIEW perm)
  |-- AUTH-CONF-14 (Phase 08 OTP sensitive-challenge RAM-only & unenforced on /backups/create & PUT /settings)
  `-- AUTH-CONF-16 (navigation.ts missing requiredPermission on 5 routes + QA reports.VIEW vs report.view)

[Phase 7: Persistence, Performance & Read-Only Production Audit]
  |-- AUTH-CONF-17 (change-password 31 Firestore writes + sync bcrypt-12 425-449ms CPU block)
  |-- AUTH-POT-04 (hydrateAuthStateFromFirebase unscoped 30s full-collection scans)
  |-- AUTH-NR-01..04 (Regression re-verification)
  `-- AUTH-NT-01..04 (Owner-run non-destructive read-only production/staging verification gate)
```

---

## 3. ORDERED REPAIR PHASES (PHASES 1–7)

| Phase | Priority Focus | Findings Included | Rationale for Execution Order |
| :--- | :--- | :--- | :--- |
| **Phase 1** | Authentication Bypass, Financial API RBAC/IDOR & Write Scoping | `AUTH-CONF-02`, `AUTH-CONF-06`, `AUTH-POT-03` | Eliminates active credential verification bypass on password rotation and stops immediate horizontal financial data leaks across Invoices, Receipts, Payments, Expenses, Refunds, Deliveries, and Customer 360 views. |
| **Phase 2** | Cross-Instance Session Revocation & Session Consistency | `AUTH-CONF-01`, `AUTH-CONF-09`, `AUTH-CONF-10` | Fixes distributed session revocation across Vercel serverless instances so password resets, TOTP resets, emergency locks, and device revocations propagate immediately. |
| **Phase 3** | First-Login Password Change Parity & Gate Enforcement | `AUTH-CONF-11` | Ensures seeded fallback Manager (`MC2627110002`) and `isFirstLogin` flags enforce server-side `403` portal lock without bypassing `currentPassword` (secured in Phase 1). |
| **Phase 4** | TOTP Security, Pending Secrets, Replay & Concurrency | `AUTH-CONF-04`, `AUTH-CONF-05`, `AUTH-CONF-08`, `AUTH-CONF-15`, `AUTH-POT-01`, `AUTH-POT-02` | Eliminates stale staged QR takeover, single-use TOTP/recovery code races, post-login MFA step-up bypass, and multi-alias TOTP overwrite hazards. |
| **Phase 5** | Global 3-Device Quota & Login Gate Enforcement | `AUTH-CONF-03` | Restores `MAX_GLOBAL_APPROVED_DEVICES = 3` enforcement at login (`403 DEVICE_APPROVAL_REQUIRED`) while preserving existing approved devices. |
| **Phase 6** | CSC Workspace, BI Reports, Notifications & Remaining Guards | `AUTH-CONF-07`, `AUTH-CONF-12`, `AUTH-CONF-13`, `AUTH-CONF-14`, `AUTH-CONF-16` | Closes remaining module-level RBAC/BOLA gaps, persists Phase 08 step-up OTP challenges, and aligns frontend navigation permissions. |
| **Phase 7** | Persistence Scaling, Write Amplification, CPU Blocking & Live Gates | `AUTH-CONF-17`, `AUTH-POT-04`, `AUTH-NR-01..04`, `AUTH-NT-01..04` | Cuts `change-password` from 31 Firestore writes to minimal atomic writes, eliminates event-loop CPU stalls, bounds auth collection hydration, and closes with owner-side production/staging checks. |

---

## 4. DETAILED REMEDIATION SPECIFICATIONS — ALL 17 CONFIRMED DEFECTS

---

### PHASE 1: Authentication Bypass, Financial API RBAC/IDOR & Unauthorized Access

#### `AUTH-CONF-02` — `POST /api/users/:id/change-password` `firebaseIdToken` Password Verification Bypass
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-02` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 37–52; `AUTH_COMPLETE_FIRST_LOGIN_TO_ERP_FORENSIC_AUDIT.md` Section 3 Stage 3).
2. **Exact Source File, Function & Line:** `server/app.ts`, route handler `app.post('/api/users/:id/change-password', ...)`, lines `3076–3106` (specifically `3076–3100` Firebase verification and `3102–3106` boolean condition).
3. **Root Cause & Evidence:** Line `3102` evaluates `if (!cleanCurrent || (!verifyPassword(cleanCurrent, target.passwordHash) && !firebasePasswordVerified))`. If a caller submits any non-empty placeholder string (e.g., `"x"`) in `currentPassword` alongside an unexpired Firebase ID token (`firebaseIdToken`) for `target.firebaseUid`, `target.email`, or Master Admin email (`sarminakhatun482@gmail.com`), `firebasePasswordVerified` evaluates to `true` (lines `3077–3096`) without checking `decoded.auth_time` recency or `target.passwordMigrationRequired`, bypassing `verifyPassword(cleanCurrent, target.passwordHash)`. Also at line `3128`, `!firebasePasswordVerified` skips checking `verifyPassword(cleanNew, target.passwordHash)` reuse against the current hash.
4. **Affected Account:** **Both** Admin (`MC2627110001`, UID `Tdzhlv7hycUNYItrcI9G0nAWf112`) and Manager (`MC2627110002`, UID `fVhllWK74PaSS8Hr6ZzSltsx0Az2`).
5. **Affected ERP Modules & APIs:** User Profile / Password Management (`POST /api/users/:id/change-password`).
6. **Security & Data-Integrity Risk:** `HIGH` security risk — weakens current-credential proof on password changes by accepting a long-lived (up to 60 min) Firebase ID token in lieu of verifying `target.passwordHash`; `NONE` data-loss risk.
7. **Dependencies on Other Defects:**
   - Must execute **before** `AUTH-CONF-11` (Phase 3) so forced first-login password changes cannot bypass `currentPassword`.
   - Depends on `AUTH-CONF-01` (Phase 2) for full cross-instance session revocation after password rotation.
8. **Minimal Safe Repair Proposal:**
   - Remove the `firebasePasswordVerified` bypass of `verifyPassword(cleanCurrent, target.passwordHash)` in `server/app.ts:3102`. Always enforce `if (!cleanCurrent || !verifyPassword(cleanCurrent, target.passwordHash)) return apiError(...)` (unless an explicit legacy scrypt/unhashed `target.passwordMigrationRequired === true && !target.passwordHash` fallback is ever needed, which still requires `decoded.authTime` within `120` seconds of `Date.now()`).
   - Remove `!firebasePasswordVerified &&` on line `3128` so `verifyPassword(cleanNew, target.passwordHash)` always prevents setting the new password equal to the current password.
   - Keep lines `3077–3096` strictly as optional Firebase UID/email linkage metadata (`target.firebaseUid = decoded.uid`), **never** as credential bypass.
9. **Required Regression Tests:**
   - New test in `tests/auth_first_login_persistence_repair.test.ts` (with mocked `verifyFirebaseIdToken` returning valid `uid`/`email`): submit `{ currentPassword: 'WrongPassword!', firebaseIdToken: 'valid-stub-jwt', ... }` for `MC2627110001` and `MC2627110002` -> assert `401 Current password is incorrect.`.
   - Verify valid `currentPassword` + `revokeCurrentSession: true` still returns `200` and completes Stage 3 cleanly.
10. **Rollback & Recovery Strategy:** Revert lines `3102` and `3128` in `server/app.ts`. Zero database schema or stored credential changes; existing hashes remain intact.

---

#### `AUTH-CONF-06` — ERP Financial & Operational Sub-Routes Lack `canAccessApplication` / Permission Scoping (IDOR)
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-06` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 113–134; `ERP_MODULE_AUTHORIZATION_MATRIX.md` Rows 5, 7, 8, 10).
2. **Exact Source File, Function & Line:** `server/erpRoutes.ts`:
   - `GET /api/erp/customers/:customerId` (`1062–1095`, specifically `1074–1081`)
   - `GET /api/erp/deliveries` (`6990–7012`, specifically line `7009`)
   - `GET /api/erp/invoices` (`7014–7086`, specifically lines `7043–7047`)
   - `GET /api/erp/receipts` (`7088–7127`, specifically lines `7105–7108`)
   - `GET /api/erp/payments` (`7129–7145`)
   - `GET /api/erp/reports/summary` (`8800–8890`, specifically line `8804` and lines `8883–8888`)
3. **Root Cause & Evidence:** Unlike `GET /api/erp/applications`, these 6 handlers omit `canAccessApplication(actor, appItem)` scoping for non-Admin/non-Manager `STAFF`:
   - Line `7009`: orphaned deliveries (`!appItem`) return `true` instead of `false`.
   - Lines `7043–7047` (`/invoices`) & `7105–7108` (`/receipts`): filter only for `CUSTOMER`, returning all other staff/Manager records to narrow `STAFF`.
   - Lines `7129–7145` (`/payments`): permits `receipts.VIEW` alone to read **all** `payments`, `refunds`, and **shop-wide `expenses`**, bypassing `transactions.VIEW` and `expenses.VIEW`.
   - Lines `1074–1081` (`/customers/:customerId`): scopes `custApps` via `canAccessApplication` (`1070`), yet returns unscoped `custDocs`, `custPayments`, `custRefunds`, `custDeliveries`, and `custNotifs` (and computes `totalPaid` from unscoped `custPayments`).
   - Line `8804` (`/erp/reports/summary`): aggregates all non-archived `erp.applications`, `followUps`, `deliveries`, `cancellationRequests`, and `refunds` without `canAccessApplication` filtering for `STAFF`.
   - *Evidence (`Probe C2`):* Narrow `STAFF` without `applications.VIEW`/`transactions.VIEW`/`expenses.VIEW` received `200` with `leakedOtherInvoice: true`, `leakedOtherReceipt: true`, `paymentsCount: 1`, `expensesCount: 1`, `sawOrphan: true`, `customers/:id` `paymentsCount: 1`, and `reports/summary` `totalApplications: 1`.
4. **Affected Account:** **Manager (`MC2627110002`)** and **Admin (`MC2627110001`)** data exposed horizontally to restricted `STAFF` accounts.
5. **Affected ERP Modules & APIs:** Customer 360 (`GET /api/erp/customers/:customerId`), Deliveries (`GET /api/erp/deliveries`), Invoices (`GET /api/erp/invoices`), Receipts (`GET /api/erp/receipts`), Payments/Expenses/Refunds (`GET /api/erp/payments`), ERP MIS Summary (`GET /api/erp/reports/summary`).
6. **Security & Data-Integrity Risk:** `HIGH` horizontal & vertical privilege escalation / financial IDOR exposing customer billing, receipts, UPI refs, and internal shop expenses to unprivileged `STAFF`; `NONE` data-loss risk.
7. **Dependencies on Other Defects:**
   - Shares the exact `canAccessApplication` guard pattern with **`AUTH-POT-03`** (`/archive` and `POST /payments` in `server/erpRoutes.ts`). Repair together cleanly.
   - Benefits from `AUTH-CONF-09` (Phase 2) so revoked `STAFF` lose access immediately.
8. **Minimal Safe Repair Proposal:**
   - Add a small helper `isPrivilegedErpViewer(actor)` (`actor.role === 'ADMIN' || actor.role === 'MANAGER' || actor.role === 'AUDITOR'` where Auditor read-only is permitted, or `!['STAFF', 'CUSTOMER'].includes(actor.role)`—note check whether `AUDITOR` has read-only access or `canAccessApplication` already allows `ADMIN`/`MANAGER` — inspect `canAccessApplication` at `erpRoutes.ts:394` before editing!).
   - Build `appByNo = new Map(erp.applications.map((a) => [a.applicationNo, a]))`.
   - `/deliveries` (`7009`): return `appItem ? canAccessApplication(actor, appItem) : (actor.role === 'ADMIN' || actor.role === 'MANAGER' || d.deliveredBy === actor.userId)`.
   - `/invoices` (`7043`): for non-Customer roles, skip `appItem` unless `canAccessApplication(actor, appItem)`.
   - `/receipts` (`7106`): for non-Customer roles, check parent `appByNo.get(p.applicationNo)` via `canAccessApplication` (or `p.collectedBy === actor.userId` if no app exists and actor is Manager/Admin).
   - `/payments` (`7140`): filter `payments` and `refunds` to accessible applications (when `actor.role === 'STAFF'`) and gate `expenses` strictly on `securityStore.hasPermission(actor, 'expenses', 'VIEW') ? erp.expenses : []`, and gate `refunds` when neither `transactions.VIEW` nor `refunds.VIEW` is held (or scope by accessible apps if `receipts.VIEW` only).
   - `/customers/:customerId` (`1074–1086`): filter `custDocs`, `custPayments`, `custRefunds`, `custDeliveries` by `custAppNos.has(...)` (or `isManagerOrAdmin`), and compute `totalPaid` from the scoped `custPayments`.
   - `/erp/reports/summary` (`8804`, `8883–8886`): filter `apps`, `followUps`, `deliveries`, `cancellations`, `refunds` by `canAccessApplication(actor, app)` for `STAFF`.
9. **Required Regression Tests:** Add an IDOR test matrix in `tests/erp.test.ts` verifying:
   - Narrow `STAFF` with `invoices.VIEW`/`receipts.VIEW`/`customers.VIEW`/`reports.VIEW` cannot read Manager-owned (`MC2627110002`) applications, invoices, receipts, payments, orphaned deliveries, or shop expenses.
   - `MC2627110001` (Admin) and `MC2627110002` (Manager) still see all expected shop records cleanly (`200`).
10. **Rollback & Recovery Strategy:** Revert the `canAccessApplication` / `expenses.VIEW` filters in `server/erpRoutes.ts`. Zero schema or Firestore mutations; all invoices, payments, receipts, expenses, and customer docs remain untouched.

---

### PHASE 2: Cross-Instance Session Revocation & Session Consistency

#### `AUTH-CONF-01` — Cross-Instance Session Survival Across 8 Revocation Paths & `/api/sessions` Blindness
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-01` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 15–33; `AUTH_LIFECYCLE_FLOW_MAP.md` Section 3 Cross-Instance Revocation Gap Map; revalidates `TOTP-01`).
2. **Exact Source File, Function & Line:**
   - `server/authRoutes.ts`: `3008–3024` (`/reset-password`), `3521–3538` (`/admin/reset-authenticator/:userId`)
   - `server/app.ts`: `3175–3252` (`/change-password`), `3442–3460` (`/set-password`), `3614–3632` (`/status`), `3726–3741` (`DELETE /users/:id`), `4458–4537` (`GET /api/sessions`, `DELETE /api/sessions/:id`), `1503–1689` (`evaluateSessionToken`), `1833–1913` (`requireAuth`)
   - `server/phase08/phase08Routes.ts`: `1154–1170` (`/emergency/lock-user`), `1220–1233` (`/emergency/revoke-all-sessions`)
   - `server/firebaseAdminDb.ts`: `3280–3433` (`verifyActiveSessionInFirebase`)
3. **Root Cause & Evidence:** All 8 revocation paths iterate only over local RAM `store.sessions` and write only locally-known `ServerSession` objects to `auth_sessions`, ignoring active sessions minted on other Vercel serverless instances (`auth_sessions` in Firestore). `admin/reset-authenticator` and `emergency/revoke-all-sessions` also omit persisting a user-level timestamp cutoff (`totpResetAt` / `sessionsRevokedAfter`) on `auth_users`. Furthermore, `GET /api/sessions` and `DELETE /api/sessions/:id` inspect only local RAM `store.sessions` (`Probe B`: `DELETE /api/sessions/:id` on Inst A returned `404`; `revoke-all-sessions` and `admin/reset-authenticator` left Inst B sessions returning `200 OK` on `/api/auth/me` and `/api/erp/dashboard-summary`).
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002` — directly reproduced in Probe B).
5. **Affected ERP Modules & APIs:** All protected ERP modules (`/api/auth/*`, `/api/erp/*`, `/api/finance/*`, `/api/csc/*`, `/api/reports/*`, `/api/v1/security/*`, `/api/sessions*`).
6. **Security & Data-Integrity Risk:** `HIGH` security risk — compromised Admin or Manager sessions remain active on other warm Vercel instances after emergency force-logout, emergency lock, password reset, or emergency authenticator reset; `LOW` data-loss risk (stale session state only).
7. **Dependencies on Other Defects:**
   - **Foundational dependency** for `AUTH-CONF-09` (cached ERP remote check), `AUTH-CONF-04` (pre-reset stale TOTP takeover), `AUTH-CONF-02` (post-password-change revocation), and `AUTH-CONF-03` (global device revocation/replacement).
8. **Minimal Safe Repair Proposal:**
   - In `server/firebaseAdminDb.ts`, export:
     1. `revokeAllUserSessionsInFirebase(userId: string, opts?: { excludeTokenHash?: string; reason?: string }): Promise<number>` — queries `firestore.collection('auth_sessions').where('userId', '==', normalizeAuthUserId(userId)).where('status', '==', 'ACTIVE').get()` (with case-insensitive fallback if needed) and batch-updates `status: 'REVOKED'`, `revokedAt: nowIso`.
     2. `listSessionsFromFirebase(actorUserId: string, canManageAll: boolean)` & `revokeSessionByIdInFirebase(sessionId: string)` for `GET /api/sessions` and `DELETE /api/sessions/:id`.
   - Add `sessionsRevokedAfter?: string` and `totpResetAt?: string` on `ServerUser` (`server/types.ts`, serialized in `syncUserRecordToFirebase` and returned by `verifyActiveSessionInFirebase`).
   - Update `evaluateSessionToken` (`server/app.ts:1645–1664`) and `verifyActiveSessionInFirebase` (`server/firebaseAdminDb.ts:3378+`) so any session whose `createdAt` precedes `max(passwordChangedAt, sessionsRevokedAfter, totpResetAt)` (with `1000ms` clock/same-request exclusion only when `excludeSessionId` applies, or exact strict `<` comparison against ISO timestamp captured *prior* to issuing rotated session) is rejected with `401`.
   - Wire `revokeAllUserSessionsInFirebase` into **all 8 revocation paths** (`reset-password`, `admin/reset-authenticator`, `change-password` passing `excludeTokenHash` if `!revokeCurrentSession`, `set-password`, `users/:id/status`, `DELETE /users/:id`, `emergency/lock-user`, `emergency/revoke-all-sessions`) AND back `GET/DELETE /api/sessions` with Firestore (`auth_sessions`) merged with RAM.
9. **Required Regression Tests:** Extend `tests/totp_persistence_multi_instance.test.ts` and `tests/auth_manager_repair.test.ts` with 2-instance (`Inst A` + `Inst B`) tests covering:
   - Login `MC2627110002` & `MC2627110001` on `Inst B`.
   - Execute each of `admin/reset-authenticator`, `emergency/revoke-all-sessions`, `emergency/lock-user`, `change-password`, `set-password`, `DELETE /sessions/:id` on `Inst A`.
   - Assert `GET /api/sessions` on `Inst A` sees `Inst B`'s session, and `/api/auth/me` + `/api/erp/dashboard-summary` on `Inst B` return **`401`**.
10. **Rollback & Recovery Strategy:** Revert the `revokeAllUserSessionsInFirebase` / `sessionsRevokedAfter` checks and Firestore `/api/sessions` query; users only experience an extra re-login if a revocation occurred (zero customer or TOTP data altered).

---

#### `AUTH-CONF-09` — 3,000ms `remoteSessionCheckAt` Cache Window Permits Suspended/Revoked Sessions on ERP Routes
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-09` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 180–195; `AUTH_PERFORMANCE_AUDIT.md` Section 2.3).
2. **Exact Source File, Function & Line:** `server/app.ts`, `remoteSessionCheckAt` & `requireAuth`, lines `1799`, `1823–1838`.
3. **Root Cause & Evidence:** `requireAuth` only sets `forceRemoteCheck = true` for `/api/auth/`, `/api/users`, `/api/v1/security`, `/api/security`, and `/api/erp/storage/`. All other routes (`/api/erp/*`, `/api/finance/*`, `/api/csc/*`, `/api/reports/*`, `/api/appointments/*`, `/api/annapurna/*`, `/api/master-settings/*`) skip `verifyActiveSessionInFirebase` whenever `Date.now() - lastChecked <= 3000`. In Probe B, `MC2627110002` warmed `GET /api/erp/dashboard-summary` (`200`) on Inst B, Admin locked `MC2627110002` via `emergency/lock-user` on Inst A, and immediate `GET /api/erp/dashboard-summary` on Inst B returned **`200 OK`** (`erpDuring3sCacheStatus: 200`).
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002` — directly reproduced in Probe B).
5. **Affected ERP Modules & APIs:** ERP Operations, Finance Engine (`financeRoutes.ts`), CSC (`cscRoutes.ts`), Phase 07 Reports (`reportRoutes.ts`), Appointments (`appointmentRoutes.ts`), Annapurna (`annapurnaRoutes.ts`), Master Settings (`phase03Routes.ts`).
6. **Security & Data-Integrity Risk:** `MEDIUM` security risk — 3-second race window after emergency suspension, password reset, or device revocation during which state-changing financial/ERP writes (`POST`/`PUT`/`PATCH`/`DELETE`) still succeed on warm workers; `NONE` data-loss risk.
7. **Dependencies on Other Defects:**
   - Directly tied to `AUTH-CONF-01` (cross-instance revocation) and `AUTH-CONF-03` (device revocation): even if Firestore marks `auth_sessions` or `registeredDevices` revoked, this 3s cache delays enforcement on ERP routes.
   - Connects to `AUTH-PERFORMANCE_AUDIT` Section 2.5 (frontend startup burst of 7 parallel calls).
8. **Minimal Safe Repair Proposal:**
   - Force `verifyActiveSessionInFirebase` (skipping `remoteSessionCheckAt` cache) on **every non-GET/HEAD mutating request** (`!['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())`) across all `/api/*` routes.
   - Reduce the read-only `GET` `remoteSessionCheckAt` cache TTL from `3000ms` to `500ms` (or `0ms` if `options.verifyRemoteSession` / Firestore latency budget allows; `500ms` coalesces the simultaneous 7-call React dashboard mount burst into 1 remote verify per worker while closing the cross-instance human revocation gap to sub-second).
9. **Required Regression Tests:** Multi-instance test in `tests/totp_persistence_multi_instance.test.ts` or `tests/sl007_da_p0_02_session_fail_closed.test.ts`: warm `Inst B` with `GET /api/erp/dashboard-summary` (`200`), trigger `emergency/lock-user` or `revoke-all-sessions` on `Inst A`, and immediately (`<20ms`) send `POST /api/erp/customers` (or any mutating ERP/Finance endpoint) on `Inst B` -> assert **`401`**.
10. **Rollback & Recovery Strategy:** Restore the `3000` constant and route prefix condition in `server/app.ts:1825–1832`. Zero persistent changes.

---

#### `AUTH-CONF-10` — `lastActiveAt` Updated in RAM Only, Synthesized on `sess1.`, & Idle Timeout Omitted in Firebase Check
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-10` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 199–214; `AUTH_LIFECYCLE_FLOW_MAP.md` Section 3).
2. **Exact Source File, Function & Line:**
   - `server/app.ts`: `1565` (`evaluateSessionToken` `sess1.` reconstruction sets `lastActiveAt: new Date().toISOString()`), `1604–1620` (idle cutoff check), `1962` (`session.lastActiveAt = new Date().toISOString()` RAM-only mutation).
   - `server/firebaseAdminDb.ts`: `3280–3354` (`verifyActiveSessionInFirebase` checks `expiresAt <= Date.now()` at `3351` without checking `lastActiveAt` idle window).
3. **Root Cause & Evidence:** Two-way cross-instance desynchronization:
   - (a) Normal API calls update `session.lastActiveAt` in RAM only (`app.ts:1962`), never updating `auth_sessions/<hash>.lastActiveAt` unless `/api/auth/refresh` is called. When Probe B tested an aged `auth_sessions` doc on a cold instance, `Inst C` rejected (`401`), demonstrating that an active user on `Inst A` (>60 min without `/refresh`) would be unexpectedly dropped if load-balanced to `Inst B` whose hydration reads the stale login-time `lastActiveAt`!
   - (b) Conversely, if `sess1.` falls back to cookie-reconstruction (`app.ts:1565`) before `auth_sessions` idle checks run (`firebaseAdminDb.ts:3351`), `lastActiveAt` resets to `now`.
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002`).
5. **Affected ERP Modules & APIs:** All protected modules using standard 60-minute non-Remember-Me sessions.
6. **Security & Data-Integrity Risk:** `MEDIUM` security & reliability risk — un-synced idle state undermines deterministic 60-minute inactivity revocation (`LOW` data-loss risk from unexpected mid-workflow `401` logout across Vercel workers).
7. **Dependencies on Other Defects:** Tied to `AUTH-CONF-01` & `AUTH-CONF-09` (`verifyActiveSessionInFirebase` and `auth_sessions` persistence).
8. **Minimal Safe Repair Proposal:**
   - In `server/firebaseAdminDb.ts`: pass `idleTtlMs` (e.g., `60 * 60_000`) into `verifyActiveSessionInFirebase` (or check `!sess.rememberMe && sess.lastActiveAt` against `sessionTtlMs`) and reject stale idle sessions (`401`) while persisting `status: 'EXPIRED'`.
   - In `server/app.ts:1565`: when reconstructing from `sess1.` on cold start, initialize `lastActiveAt: parsed.ca` (NOT `now`), then hydrate authoritative `remoteLastActiveAt` from `verifyActiveSessionInFirebase` (extending `verifyActiveSessionInFirebase` return to include `remoteLastActiveAt`).
   - In `server/app.ts:1962`: add a throttled background/awaited touch (`touchSessionActivityInFirebase(session.tokenHash, nowIso)` at most once every `5 * 60_000` ms per session) so active cross-instance users stay alive without per-request Firestore write storms.
9. **Required Regression Tests:** Multi-instance tests in `tests/sl007_da_p0_02_session_fail_closed.test.ts`:
   - (a) Active non-Remember-Me user hits `Inst A` past the throttled sync interval -> cold `Inst B` remains `200` past 60m from login.
   - (b) Truly idle non-Remember-Me session (>60m since last activity in Firestore) sent to cold `Inst B` fails `401` even with valid `sess1.` cookie.
10. **Rollback & Recovery Strategy:** Revert the `lastActiveAt` touch/check lines in `app.ts` and `firebaseAdminDb.ts`. Zero permanent data corruption.

---

### PHASE 3: First-Login Password Change & Password Verification

#### `AUTH-CONF-11` — Manager Seed Missing First-Login Flags & `requireAuth` Omits `isFirstLogin`
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-11` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 218–233; `AUTH_DATA_PERSISTENCE_AUDIT.md` Section 2.1).
2. **Exact Source File, Function & Line:**
   - `server/securityStore.ts`: `ensureProtectedCoreUsers` (`705–734`) and `seedInitialData` (`831–859`) for `MC2627110002` (compare with Admin `MC2627110001` at `668–669, 816–817`).
   - `server/app.ts`: `requireAuth` first-login gate (`1967–1990`, specifically line `1967`).
3. **Root Cause & Evidence:**
   - `MC2627110001` seeds with `mustChangePassword: true, passwordMigrationRequired: true`, whereas `MC2627110002` (`705–734, 831–859`) omits `mustChangePassword`, `passwordMigrationRequired`, and `isFirstLogin` despite seeding with `SEEDED_HASHES.manager`.
   - `requireAuth` (`server/app.ts:1967`) only blocks `if (user.mustChangePassword || user.passwordMigrationRequired)`, omitting `user.isFirstLogin` (even though `frontend/App.tsx:2438–2440` and `sanitizePublicUser` check `isFirstLogin === true` and `POST /api/users` sets `isFirstLogin`). Probe A confirmed `manager: { mustChangePassword: undefined, passwordMigrationRequired: undefined }` in fresh store.
4. **Affected Account:** Primarily **Manager (`MC2627110002`)** on un-hydrated fallback seed; **Both** (`MC2627110001` & `MC2627110002` plus `STAFF`) if `isFirstLogin: true` exists without `mustChangePassword: true`.
5. **Affected ERP Modules & APIs:** All protected ERP endpoints gated behind `requireAuth` (`app.ts:1967–1990`).
6. **Security & Data-Integrity Risk:** `MEDIUM` security risk — any fallback initialization using `SEEDED_HASHES.manager` or any account holding `isFirstLogin: true` alone can bypass the frontend `ForcePasswordChangeGate` via direct API calls; `NONE` data-loss risk.
7. **Dependencies on Other Defects:** Depends on **`AUTH-CONF-02` (Phase 1)** so forced password rotation strictly verifies `currentPassword`.
8. **Minimal Safe Repair Proposal:**
   - **Critical Preservation Constraint:** Do **NOT** force an unnecessary password change on an already-rotated `MC2627110002` production Firestore record! Inspect how `applyFirestoreUserRecord` (`firebaseAdminDb.ts:2415–2450`) hydrates flags: when Firestore has `passwordChanged: true` or `!isSeededDefaultPasswordHash(user.passwordHash)`, those rotated flags win!
   - In `server/securityStore.ts:705–734, 831–859`: set `mustChangePassword: true, passwordMigrationRequired: true, isFirstLogin: true` on the fallback `MC2627110002` seed **only** when `passwordHash === SEEDED_HASHES.manager` (i.e., initial un-rotated seed). Note: verify whether existing tests (`tests/auth_manager_repair.test.ts` or `tests/sl01_20_hardening.test.ts`) log in as `MC2627110002` with `Manager@2026!` and expect immediate ERP access in tests—check and preserve test expectations or explicitly document any test helper updates!
   - In `server/app.ts:1967`: update the gate to `if (user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin || isSeededDefaultPasswordHash(user.passwordHash))` (checking `isSeededDefaultPasswordHash` guarantees that **only** un-rotated seeded/default passwords are locked until changed, while rotated Admin `MC2627110001` & Manager `MC2627110002` production accounts remain completely unaffected!).
9. **Required Regression Tests:**
   - Assert any user with `isFirstLogin: true` OR `isSeededDefaultPasswordHash(user.passwordHash)` receives `403 passwordChangeRequired: true` on `/api/erp/*` until `/change-password` runs.
   - Assert a user whose Firestore doc has rotated `passwordHash` and `mustChangePassword: false, isFirstLogin: false, passwordChanged: true` immediately passes (`200 OK`) across cold restarts.
10. **Rollback & Recovery Strategy:** Revert line `1967` in `server/app.ts` and the `MC2627110002` seed flags in `server/securityStore.ts`. Live Firestore user hashes and flags remain untouched.

---

### PHASE 4: TOTP, Pending Secrets, Replay Protection & Recovery Concurrency

#### `AUTH-CONF-04` — `/api/auth/admin/reset-authenticator/:userId` Leaves `pendingTotpSecretEncrypted` Uncleared
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-04` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 75–90; revalidates `TOTP-02`).
2. **Exact Source File, Function & Line:** `server/authRoutes.ts:3514–3519` (`/api/auth/admin/reset-authenticator/:userId`) and `3228–3253` (`handleConfirmTotpSetup`).
3. **Root Cause & Evidence:** Lines `3514–3519` clear `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, `lastTotpStepUsed`, and `recoveryCodeHashes`, but omit `target.pendingTotpSecretEncrypted = undefined`. Because `syncUserRecordToFirebase` (`firebaseAdminDb.ts:1630–1633`) serializes `pendingTotpSecretEncrypted` when defined/cleared (`''`), omitting the reset leaves the old staged secret active in Firestore. Probe B staged a secret via `/totp/setup`, executed `/admin/reset-authenticator/MC2627110002`, and called `/totp/confirm-setup` with the pre-reset code -> **`200 OK`** (`totpEnabledAfterStaleConfirm: true`).
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002` — directly reproduced).
5. **Affected ERP Modules & APIs:** `POST /api/auth/admin/reset-authenticator/:userId`, `POST /api/auth/totp/confirm-setup`, `POST /api/auth/totp/enable`.
6. **Security & Data-Integrity Risk:** `HIGH` security risk — combined with `AUTH-CONF-01`, an attacker with a pre-reset session and prior staged QR secret can silently re-enable MFA after emergency Admin reset; `NONE` data-loss risk.
7. **Dependencies on Other Defects:** Amplified by **`AUTH-CONF-01`** (surviving session on other instances can invoke `/totp/confirm-setup`). Also pair with `AUTH-POT-02` for alias cleanup (`pendingTotpSecretEncrypted: ''` synced across aliases).
8. **Minimal Safe Repair Proposal:**
   - In `server/authRoutes.ts:3514–3519`: add `target.pendingTotpSecretEncrypted = undefined;`, `target.totpResetAt = new Date().toISOString();`, and `target.sessionsRevokedAfter = target.totpResetAt;`.
   - Also check `applyFirestoreUserRecord` (`firebaseAdminDb.ts:2473–2476`) so empty string `''` properly clears `existing.pendingTotpSecretEncrypted = undefined` (already `|| undefined`, which works when `record.pendingTotpSecretEncrypted = ''`!).
9. **Required Regression Tests:** Stage `/totp/setup` -> call `/admin/reset-authenticator/:userId` -> call `/totp/confirm-setup` with the pre-reset staged secret/code -> assert **`400 No pending TOTP setup key found`**.
10. **Rollback & Recovery Strategy:** Revert single line in `server/authRoutes.ts:3514`. Existing active TOTP enrollments are completely untouched.

---

#### `AUTH-CONF-05` — Cross-Instance Race Condition Enables Replay of Single-Use TOTP & Recovery Codes
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-05` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 94–109; revalidates `TOTP-04`).
2. **Exact Source File, Function & Line:** `server/authRoutes.ts:1863–2026`, `2204–2212` (`/api/auth/verify-totp`), `2881–2984` (`/api/auth/reset-password`), `3312–3355` (`/api/auth/totp/verify-code`), `3407–3456` (`/api/auth/recovery-codes/regenerate`); `server/firebaseAdminDb.ts` (lacks transactional user-level TOTP consumption).
3. **Root Cause & Evidence:** `consumeAuthChallengeInFirebase` locks only `auth_challenges/<challengeId>`. Two parallel requests holding distinct `ch3.` tokens (or distinct `/totp/verify-code`, `/reset-password`, `/recovery-codes/regenerate` requests) across serverless instances independently read `auth_users/<userId>`, validate `lastTotpStepUsed` / `recoveryCodeHashes` in RAM, and then execute non-transactional `set(..., { merge: true })`. Prior and current forensic audits reproduced `[200, 200]` parallel acceptance for both a single TOTP code and a single-use recovery code, and concurrent first-time enrollment overwrites `recoveryCodeHashes`.
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002`).
5. **Affected ERP Modules & APIs:** `POST /api/auth/verify-totp`, `POST /api/auth/reset-password`, `POST /api/auth/totp/verify-code`, `POST /api/auth/recovery-codes/regenerate`, `POST /api/auth/totp/confirm-setup`.
6. **Security & Data-Integrity Risk:** `HIGH` security risk (violates single-use TOTP step and single-use recovery code guarantees) + `MEDIUM` data-integrity risk (concurrent first-time enrollment clobbers `recoveryCodeHashes`).
7. **Dependencies on Other Defects:**
   - Resolving via an authoritative Firestore transaction directly fixes **`AUTH-CONF-15`** (stale RAM `lastTotpStepUsed` in `/totp/verify-code` & `/recovery-codes/regenerate`) and provides the foundation to fix **`AUTH-POT-01`** and **`AUTH-POT-02`**.
8. **Minimal Safe Repair Proposal:**
   - Add `consumeTotpOrRecoveryStepInFirebase` in `server/firebaseAdminDb.ts` using `firestore.runTransaction(async (tx) => ...)` on `auth_users/<safeUserId>` (and within `withOperationLock(\`totp_consume:\${user.userId}\`, ...)` locally for single-instance/no-emulator concurrency):
     - Reads latest `auth_users/<userId>` inside the transaction.
     - Checks `currentStep > (doc.lastTotpStepUsed ?? -Infinity)` (for TOTP) or verifies `matchIdx` exists in `doc.recoveryCodeHashes` (for recovery code), or rejects if `totpEnabled === true` during concurrent first-time enrollment!
     - Atomically writes `lastTotpStepUsed: currentStep`, spliced `recoveryCodeHashes`, or first-time enrollment fields before the handler mints any session cookie.
   - Mirror the updated `lastTotpStepUsed` / `recoveryCodeHashes` / `totpEnabled` back into local `SecurityStore`.
9. **Required Regression Tests:** Two-instance `Promise.all` race test with 30ms simulated Firestore latency sending:
   - Two distinct `ch3.` tokens + same TOTP code -> assert `[200, 401]`.
   - Two distinct `ch3.` tokens + same recovery code -> assert `[200, 401]`.
   - Concurrent `/reset-password` or `/recovery-codes/regenerate` with same code -> assert `[200, 401]`.
10. **Rollback & Recovery Strategy:** Revert transactional `consumeTotpOrRecoveryStepInFirebase` call to `syncUserRecordToFirebase`. No schema changes; existing `lastTotpStepUsed` and `recoveryCodeHashes` remain valid.

---

#### `AUTH-CONF-08` — `verifyTotpManagementStepUp` Allows Same-Window TOTP Replay & Initial-Login Step-Up Bypass
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-08` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 157–176; revalidates & expands `TOTP-03`).
2. **Exact Source File, Function & Line:** `server/authRoutes.ts:3123–3172` (`verifyTotpManagementStepUp`), invoked at `3176` (`/api/auth/totp/setup`) and `3370` (`/api/auth/totp/disable`).
3. **Root Cause & Evidence:**
   - (a) Lines `3147–3155`: validates `totpCode` with `window: 1` without checking `currentStep <= actor.lastTotpStepUsed` or advancing `actor.lastTotpStepUsed`.
   - (b) Lines `3134, 3162–3164`: `if (recentReauth) return actor;` unconditionally passes whenever `session.reauthenticatedUntil > Date.now()`. However, `/verify-totp` (`authRoutes.ts:2166`) automatically sets `reauthenticatedUntil = nowMs + 10 * 60_000` on **every normal login**! Probe A confirmed `POST /api/auth/totp/setup` with empty body `{}` right after login returned **`200 OK`**.
4. **Affected Account:** **Both** Admin (`MC2627110001` — exposes both `/totp/setup` and `/totp/disable`) and Manager (`MC2627110002` — exposes `/totp/setup`; `/totp/disable` stays blocked by `isMasterAdminUser` guard).
5. **Affected ERP Modules & APIs:** `POST /api/auth/totp/setup`, `POST /api/auth/totp/disable`.
6. **Security & Data-Integrity Risk:** `MEDIUM` security risk — allows silent MFA key re-staging or Admin MFA disabling for 10 minutes post-login with zero fresh credential challenge, plus 90-second TOTP replay; `NONE` data-loss risk.
7. **Dependencies on Other Defects:** Uses the transactional `consumeTotpOrRecoveryStepInFirebase` helper from **`AUTH-CONF-05`** when verifying `totpCode`.
8. **Minimal Safe Repair Proposal:**
   - Check how `/api/auth/reauthenticate` works (`authRoutes.ts`): if `reauthenticatedUntil` is meant only for explicit `/reauthenticate` step-ups (such as `/restore/execute`), track a separate `stepUpVerifiedAt` flag set **only** by `POST /api/auth/reauthenticate` (or require explicit `currentPassword` or single-use `totpCode` inside `verifyTotpManagementStepUp` on `/totp/setup` & `/totp/disable`, removing the initial-login `if (recentReauth) return actor;` bypass at lines `3162–3164`).
   - When `totpCode` is used in `verifyTotpManagementStepUp` (`3144–3160`), capture `nowMs = Date.now()`, validate, and consume `currentStep` via `consumeTotpOrRecoveryStepInFirebase` (checking `currentStep > lastTotpStepUsed`).
9. **Required Regression Tests:**
   - Immediately after normal 4-layer login (`MC2627110001` & `MC2627110002`), call `POST /api/auth/totp/setup` and `/totp/disable` with `{}` -> assert **`403`**.
   - Replaying the just-used TOTP code from login or previous `/totp/setup` within 30s -> assert **`401`**.
   - Supplying valid `currentPassword` OR a fresh next-window `totpCode` -> assert **`200`**.
   - Also check `frontend/components/GoogleAuthenticatorModal.tsx` / `UserManagementPages.tsx` to verify UI already prompts for `currentPassword` or `totpCode` (zero Login UI change).
10. **Rollback & Recovery Strategy:** Revert `verifyTotpManagementStepUp` changes in `server/authRoutes.ts:3123–3172`. No persistent state broken.

---

#### `AUTH-CONF-15` — `/totp/verify-code` & `/recovery-codes/regenerate` Omit `refreshUserRecordFromFirebase`
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-15` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 296–311; revalidates `TOTP-05`).
2. **Exact Source File, Function & Line:** `server/authRoutes.ts:3312–3313` (`POST /api/auth/totp/verify-code`), `3407–3408` (`POST /api/auth/recovery-codes/regenerate`).
3. **Root Cause & Evidence:** Both handlers read `req.authUser!` directly from RAM without calling `await refreshUserRecordFromFirebase(store, req.authUser!.userId)`. Inside the 30s `AUTH_HYDRATION_TTL_MS`, a warm second instance holds stale `lastTotpStepUsed` / `totpSecretEncrypted` / `recoveryCodeHashes`.
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002`).
5. **Affected ERP Modules & APIs:** `POST /api/auth/totp/verify-code`, `POST /api/auth/recovery-codes/regenerate`.
6. **Security & Data-Integrity Risk:** `LOW` security & data-integrity risk (<30s cross-instance TOTP replay / stale recovery code overwrite).
7. **Dependencies on Other Defects:** Directly resolved alongside **`AUTH-CONF-05`** transactional consumption.
8. **Minimal Safe Repair Proposal:** Call `await refreshUserRecordFromFirebase(store, req.authUser!.userId)` at lines `3313` & `3408` AND execute step verification/consumption through `consumeTotpOrRecoveryStepInFirebase` (`AUTH-CONF-05`).
9. **Required Regression Tests:** Consume TOTP step `S` on Inst A (`/verify-totp`), immediately (<1s) submit step `S` to warm Inst B `/totp/verify-code` or `/recovery-codes/regenerate` -> assert **`401`**.
10. **Rollback & Recovery Strategy:** Revert those two route calls in `server/authRoutes.ts`. Zero data impact.

---

### PHASE 5: Global Three-Device Quota & Device Approval

#### `AUTH-CONF-03` — `registerOrTouchDevice` Auto-Trusts Unlimited Devices, Bypassing `MAX_GLOBAL_APPROVED_DEVICES = 3`
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-03` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 56–71; `AUTH_LIFECYCLE_FLOW_MAP.md` Section 4.5).
2. **Exact Source File, Function & Line:**
   - `server/phase08/phase08Store.ts:582–661` (`registerOrTouchDevice`, lines `606–608`, `622`, `652`).
   - `server/authRoutes.ts:1593–1684` (`verify-sms-otp` non-TOTP login path) and `2044–2135` (`verify-totp` login path — **both only block `REVOKED`/`SUSPICIOUS`, NOT `PENDING_VERIFICATION`!**).
3. **Root Cause & Evidence:**
   - In `phase08Store.ts`, `registerOrTouchDevice` unconditionally promotes `PENDING_VERIFICATION` -> `'TRUSTED'` (`606–608`), hardcodes `const status = 'TRUSTED'` (`622`), and hardcodes `const quotaExceeded = false` (`652`), completely ignoring `Phase08Store.MAX_GLOBAL_APPROVED_DEVICES = 3` (`525`). Probe B registered 5 approved devices globally (`approvedDeviceCount: 5, maxApprovedDevices: 3`).
   - Furthermore, inspecting `server/authRoutes.ts:1668` and `2119` reveals both login completion handlers check only `REVOKED` / `SUSPICIOUS` and **never reject `PENDING_VERIFICATION`**!
   - **Important Test Discrepancy Discovered:** `tests/real_firestore_emulator_integration.test.ts:558–583` expects the 4th device login to return **`403`** with `code: 'DEVICE_APPROVAL_REQUIRED'` and `quotaExceeded: true`, whereas `tests/sl01_20_hardening.test.ts:322–341` and `tests/phase2_auth_and_sync.test.ts:925–934` were modified later to assert auto-trust (`approvedDeviceCount: 4`).
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002`) — plus all operational Staff.
5. **Affected ERP Modules & APIs:** `POST /api/auth/verify-totp`, `POST /api/auth/verify-sms-otp`, `Phase08Store.registerOrTouchDevice`, `GET/POST /api/v1/security/devices/*`.
6. **Security & Data-Integrity Risk:** `HIGH` security risk — completely disables the global 3-device operational hardware/browser cap (`MAX_GLOBAL_APPROVED_DEVICES = 3`); `NONE` data-loss risk.
7. **Dependencies on Other Defects:**
   - Depends on **`AUTH-CONF-01`** (Phase 2) so replacing/revoking a device slot immediately terminates existing sessions on all instances.
   - `verifyActiveSessionInFirebase` (`firebaseAdminDb.ts:3333`) already rejects `dev.verificationStatus !== 'TRUSTED'`, so restoring `PENDING_VERIFICATION` seamlessly aligns with `AUTH-CONF-09`.
8. **Minimal Safe Repair Proposal (Safe for Existing Production Devices):**
   - **Preserve existing `TRUSTED` devices:** Never retroactively demote devices already marked `TRUSTED` in Firestore `registeredDevices`.
   - In `server/phase08/phase08Store.ts:582–661`:
     - Remove unconditional promotion of `PENDING_VERIFICATION` at `606–608` (only allow re-checking if slots are now `< MAX_GLOBAL_APPROVED_DEVICES` or keep `PENDING_VERIFICATION` requiring explicit `approveOrRecoverDevice` by Master Admin; note check `tests/real_firestore_emulator_integration.test.ts:585–630` which tests explicit `/approve` after freeing a slot—requiring Admin `/approve`!).
     - For new devices (`!existing`): compute `const isOperational = this.isOperationalDeviceOwner(params.userId);`, check if `!isOperational` (Customers are not counted in operational quota) OR `summary.approvedDeviceCount < Phase08Store.MAX_GLOBAL_APPROVED_DEVICES` -> `'TRUSTED'`; otherwise set `status = 'PENDING_VERIFICATION'` and `quotaExceeded = true`.
   - In `server/authRoutes.ts` (`verify-sms-otp` around `1668` and `verify-totp` around `2119`): when `device.verificationStatus === 'PENDING_VERIFICATION'`, persist the pending device record (so Master Admin sees it in `GET /api/v1/security/devices` to approve/replace!), roll back any challenge consumption or session issuance, and return **`403`** with `{ code: 'DEVICE_APPROVAL_REQUIRED', quotaExceeded: regOutcome.quotaExceeded, device, approvedDeviceCount: regOutcome.approvedDeviceCount, maxApprovedDevices: regOutcome.maxApprovedDevices }`.
   - **Operational Pre-Check Required Before Prod Deploy:** Because historical logins while this bug was active may have accumulated `> 3` `TRUSTED` devices in live `appmuncomputerorg` `registeredDevices`, Master Admin (`MC2627110001`) should inspect `/api/v1/security/devices` first and retain the 3 authorized shop devices before enabling enforcement on new unknown devices—known already-`TRUSTED` devices continue working seamlessly.
9. **Required Regression Tests:**
   - Update `tests/sl01_20_hardening.test.ts:322–341` back to its own test title (`"4th device 403 gate, Admin slot replacement"`) and align `tests/phase2_auth_and_sync.test.ts:925–934` to test explicit `approveOrRecoverDevice` instead of silent auto-trust.
   - Run `tests/real_firestore_emulator_integration.test.ts` quota + concurrent-approve checks -> assert 4th device receives `403 DEVICE_APPROVAL_REQUIRED` and `quotaExceeded: true`.
10. **Rollback & Recovery Strategy:** Emergency rollback toggles `registerOrTouchDevice` or lets Master Admin (`MC2627110001`) approve/swap devices via existing `POST /api/v1/security/devices/:deviceId/approve` (`replaceDeviceId`). Existing `TRUSTED` devices are never revoked by the repair.

---

### PHASE 6: CSC, BI Reports, Notifications & Remaining ERP API Authorization

#### `AUTH-CONF-07` — `GET /api/csc/workspace` Blocks Only `CUSTOMER` (Leaks CSC PII/KPIs/Wholesale to Any `STAFF`)
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-07` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 138–153; `ERP_MODULE_AUTHORIZATION_MATRIX.md` Row 13).
2. **Exact Source File, Function & Line:** `server/cscRoutes.ts:254–311` (`GET /api/csc/workspace`).
3. **Root Cause & Evidence:** Handler filters only `actor.role === 'CUSTOMER'`, never verifying `csc.*`, `customers.VIEW`, or `reports.VIEW`. Probe C authenticated as `STAFF` (`csc.* = false`, `dashboard.VIEW = false`) -> received **`200 OK`** with full CSC `customers`, `orders`, `wholesaleShops`, `pvcSlabs`, and `kpis`.
4. **Affected Account:** Admin (`MC2627110001`) and Manager (`MC2627110002`) — CSC business data exposed to unauthorized `STAFF`.
5. **Affected ERP Modules & APIs:** CSC & Citizen Services (`GET /api/csc/workspace`).
6. **Security & Data-Integrity Risk:** `HIGH` information disclosure (CSC customer PII, orders, wholesale vendor pricing slabs, KPIs); `NONE` data-loss risk.
7. **Dependencies on Other Defects:** Independent module RBAC fix; verify frontend CSC pages still load cleanly for `CUSTOMER` and authorized `ADMIN`/`MANAGER`/CSC-permitted `STAFF`.
8. **Minimal Safe Repair Proposal:**
   - At `server/cscRoutes.ts:256`, if `actor.role !== 'CUSTOMER'`: require at least one CSC operator capability (`hasOperatorPerm(actor, 'csc.customerSearch') || hasOperatorPerm(actor, 'csc.orderCreate') || hasOperatorPerm(actor, 'csc.pvcManage') || hasOperatorPerm(actor, 'csc.reportView') || hasOperatorPerm(actor, 'csc.rateEdit') || securityStore.hasPermission(actor, 'customers', 'VIEW')`), returning `403` otherwise.
   - Gate `kpis` on `(hasOperatorPerm(actor, 'csc.reportView') || securityStore.hasPermission(actor, 'reports', 'VIEW')) ? cscStore.getDashboardKpis() : null`, and gate `pvcSlabs`/`pvcRateHistory`/`wholesaleShops` on `hasOperatorPerm(actor, 'csc.pvcManage') || hasOperatorPerm(actor, 'csc.rateEdit') || actor.role === 'ADMIN' || actor.role === 'MANAGER'`.
   - Also harden `cscStore.getDashboardKpis()` defensively against partial order records (missing optional string fields observed in Probe C2).
9. **Required Regression Tests:** Add test in `tests/csc.test.ts` verifying `STAFF` with zero `csc.*` & `customers.VIEW` permissions gets `403` on `GET /api/csc/workspace`, while `CUSTOMER` still gets self-scoped data and `MC2627110001`/`MC2627110002` get full workspace `200`.
10. **Rollback & Recovery Strategy:** Revert permission check in `server/cscRoutes.ts:256`. Zero data changes.

---

#### `AUTH-CONF-12` — Phase 07 BI Report Templates Permit Manager `roleScope: 'ADMIN'` Tagging & Cross-Owner Modification
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-12` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 237–254; `ERP_MODULE_AUTHORIZATION_MATRIX.md` Row 15).
2. **Exact Source File, Function & Line:** `server/reports/reportRoutes.ts:331–399` (`POST /templates`), `401–445` (`PUT /templates/:code`), `488–519` (`DELETE /templates/:code`).
3. **Root Cause & Evidence:** `POST /templates` accepts client `b.roleScope` verbatim (line `375`), letting `MANAGER` create `'ADMIN'`-scoped templates (`201` in Probe C3). `PUT` and `DELETE` check only `report.update`/`report.delete` without checking `tpl.createdBy === actor.userId` or `tpl.roleScope === 'ADMIN'` (`200` in Probe C3 when `MANAGER` overwrote an Admin-owned template).
4. **Affected Account:** **Admin (`MC2627110001`)** templates modifiable by **Manager (`MC2627110002`)** or permitted `STAFF`.
5. **Affected ERP Modules & APIs:** Phase 07 BI Custom Report Builder (`POST/PUT/DELETE /api/reports/templates*` and `/api/v1/reports/templates*`).
6. **Security & Data-Integrity Risk:** `MEDIUM` broken object-level authorization (BOLA) & scope tampering (`LOW` data-integrity risk of overwriting Admin templates).
7. **Dependencies on Other Defects:** None.
8. **Minimal Safe Repair Proposal:**
   - In `POST /templates` (`375`): allow `roleScope: 'ADMIN'` only when `actor.role === 'ADMIN'` (`403` if non-Admin explicitly requests `'ADMIN'`, otherwise default to `'ALL_PERMITTED'` or actor-valid scope).
   - In `PUT /templates/:code` (`411`) & `DELETE /templates/:code` (`498`): enforce `if (actor.role !== 'ADMIN' && (tpl.roleScope === 'ADMIN' || (tpl.createdBy && tpl.createdBy !== actor.userId))) return fail(res, 'Forbidden: cannot modify another owner or Admin-scoped template.', 403);` (and validate `roleScope` changes in `PUT`).
9. **Required Regression Tests:** Extend `tests/reports.test.ts`: Manager `POST` with `roleScope: 'ADMIN'` -> `403`; Manager `PUT`/`DELETE` on Admin-created template -> `403`; Manager editing own template -> `200`.
10. **Rollback & Recovery Strategy:** Revert those checks in `server/reports/reportRoutes.ts`. Existing templates remain intact.

---

#### `AUTH-CONF-13` — ERP Notification Read Endpoints Mutate Shared Global Read State with Only `notifications.VIEW`
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-13` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 258–273; `ERP_MODULE_AUTHORIZATION_MATRIX.md` Row 9).
2. **Exact Source File, Function & Line:** `server/erpRoutes.ts:8754–8777` (`PATCH /api/erp/notifications/:id/read`) & `8779–8798` (`POST /api/erp/notifications/mark-all-read`).
3. **Root Cause & Evidence:** Both mutating routes check only `notifications.VIEW` (`8755`, `8780`) and mutate shared `erp.notifications` `isRead = true` globally without `recipientUserId` or per-user `readBy` tracking. Probe C2 marked all notifications read globally as a narrow `STAFF` user (`200 OK`).
4. **Affected Account:** **Admin (`MC2627110001`)** and **Manager (`MC2627110002`)** unread alerts can be cleared globally by read-only `STAFF`.
5. **Affected ERP Modules & APIs:** Notifications (`PATCH /api/erp/notifications/:id/read`, `POST /api/erp/notifications/mark-all-read`).
6. **Security & Data-Integrity Risk:** `MEDIUM` cross-user operational state tamper / alert suppression; `NONE` data-loss risk.
7. **Dependencies on Other Defects:** Coordinates with `AUTH-CONF-16` (`navigation.ts` adding `notifications.VIEW`).
8. **Minimal Safe Repair Proposal:**
   - Preserve existing global `isRead` for backward compatibility only when Admin/Manager explicitly clears or when targeted to `recipientUserId === actor.userId`, while adding per-user `readByUserIds?: string[]` array on notifications (recording `actor.userId` into `readByUserIds`) OR requiring `notifications.EDIT` / `isManagerOrAdmin` for global broadcast notifications and ownership (`n.recipientUserId === actor.userId || n.customerId === actor.userId`) for user-targeted notifications. Using `readByUserIds` keeps `notifications.VIEW` usable in the UI for each operator's own read badge without clearing Admin/Manager unread alerts!
9. **Required Regression Tests:** Add test in `tests/annapurna_and_notifications.test.ts` verifying Staff marking notifications read does NOT clear unread visibility for `MC2627110001` or `MC2627110002`.
10. **Rollback & Recovery Strategy:** Revert to previous read handler in `server/erpRoutes.ts:8754–8798`. Zero data loss.

---

#### `AUTH-CONF-14` — Phase 08 `otp/sensitive-challenge` Is RAM-Only & Unenforced on `PUT /settings` / `/backups/create`
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-14` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 277–292; `AUTH_DATA_PERSISTENCE_AUDIT.md` Section 1 Row 4).
2. **Exact Source File, Function & Line:** `server/phase08/phase08Routes.ts:384–396` (`POST /api/v1/security/otp/sensitive-challenge`), `261–293` (`PUT /settings`), `1848–1925` (`/backups/create`).
3. **Root Cause & Evidence:** Line `384` writes the `SENSITIVE_ACTION` challenge solely to RAM `securityStore.otpChallenges` without `syncOtpChallengeToFirebase`, breaking cross-instance OTP verification. Meanwhile, `PUT /settings` and `/backups/create` omit checking `reauthenticatedUntil` or any OTP challenge (`Probe B`: `201` on Inst B without completing challenge issued on Inst A).
4. **Affected Account:** Primarily **Admin (`MC2627110001`)** (who controls `requireSecurityAdmin` routes).
5. **Affected ERP Modules & APIs:** Phase 08 Security Center (`POST /api/v1/security/otp/sensitive-challenge`, `PUT /api/v1/security/settings`, `POST /api/v1/security/backups/create`).
6. **Security & Data-Integrity Risk:** `MEDIUM` broken cross-instance step-up challenge persistence & missing step-up enforcement on security policy/backup endpoints; `NONE` data-loss risk.
7. **Dependencies on Other Defects:**
   - Check `/restore/execute` and frontend `SecurityDashboardPage.tsx` / `BackupRecoveryPage.tsx` before adding strict OTP challenge requirements to `POST /backups/create` (especially note `tests/phase12_part3_blockers.test.ts:1101` calls `/backups/create` with `{ frequency: 'MANUAL' }` after normal Admin login without an extra OTP step!).
8. **Minimal Safe Repair Proposal:**
   - Persist `SENSITIVE_ACTION` challenges via `await assertRequiredAdminFirestoreWrite(..., () => syncOtpChallengeToFirebase(otpChallenge))` at `phase08Routes.ts:396` and consume via `consumeOtpChallengeInFirebase` inside the verification handler (check `/otp/verify-sensitive` in `phase08Routes.ts`).
   - On `PUT /api/v1/security/settings`, require fresh step-up (`verifiedOtpChallengeId` OR `reauthenticate` token — verify existing `tests/phase08.test.ts` callers first so automated tests either supply `currentPassword`/reauth or verify the new step-up contract intentionally).
   - For `POST /backups/create`, keep automated scheduler/backup drills compatible (`tests/phase12_part3_blockers.test.ts`) or gate optional `requireOtpChallenge` when configured in `p8.settings` while ensuring `otp/sensitive-challenge` itself is 100% Firestore-backed across instances.
9. **Required Regression Tests:** Multi-instance test in `tests/phase08.test.ts`: issue `/otp/sensitive-challenge` on `Inst A` -> verify/consume on `Inst B` (`200`, replay -> `400/403`); verify `PUT /settings` rejects missing step-up (`403`).
10. **Rollback & Recovery Strategy:** Revert `phase08Routes.ts` persistence/step-up guard. Zero backup or settings data loss.

---

#### `AUTH-CONF-16` — `frontend/modules/navigation.ts` Omits `requiredPermission` on 5 Modules & Mismatches QA Key
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-16` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 315–330; `ERP_MODULE_AUTHORIZATION_MATRIX.md` Rows 3, 9, 17, 19).
2. **Exact Source File, Function & Line:** `frontend/modules/navigation.ts:102–109` (`feedback`), `302–309` (`sessions`), `321–328` (`device-monitoring`), `419–426` (`notifications`), `454, 464, 467–483` (`qa-dashboard`, `qa-workbench`, `qa-bugs`, `qa-release`); `frontend/App.tsx:1905–1916` (`isAuthorizedForPage`).
3. **Root Cause & Evidence:** `isAuthorizedForPage` (`App.tsx:1914`) returns `true` whenever `navItem?.requiredPermission` is undefined. Five routes omit `requiredPermission`, and `qa-dashboard`/`qa-workbench` use `'reports.VIEW'` while BI reports use `'report.view'`.
4. **Affected Account:** **Manager (`MC2627110002`)** and **Staff** UI routing (Admin `MC2627110001` passes `if (user.role === 'ADMIN') return true` at `App.tsx:1906`).
5. **Affected ERP Modules & APIs:** Customer Feedback, Sessions, Device Monitoring, Notifications, Phase 09 QA Workbench/Bugs/Release.
6. **Security & Data-Integrity Risk:** `LOW` UI guard gap (triggers unneeded `403` API fetches); `NONE` data-loss risk.
7. **Dependencies on Other Defects:** Complements `AUTH-CONF-13` (Notifications) and `AUTH-CONF-01` (`/api/sessions` self vs `security_logs.MANAGE`). Note: users viewing their **own** sessions (`sessions`) or **own** devices (`device-monitoring`) or submitting feedback may intentionally rely on self-service access—verify `Sidebar.tsx` and `securityStore.ts` default role permissions for `MANAGER` & `STAFF` before restricting `sessions`/`device-monitoring`/`feedback`!
8. **Minimal Safe Repair Proposal:**
   - Add `requiredPermission: 'notifications.VIEW'` to `notifications` (`419`), `requiredPermission: 'reports.VIEW'` (or `'report.view'`, matching `qaRoutes.ts` permission key — inspect `server/phase09/qaRoutes.ts` & `securityStore.ts` to unify!) on `qa-bugs` (`467`) and `qa-release` (`476`), `requiredPermission: 'security_logs.VIEW'` on `device-monitoring` (`321`, or keep self-device check if Staff can view own), and explicit permission or intentional `feedback` / `sessions` check matching backend routes.
   - **Strict Lock Check:** Zero edits to `frontend/pages/LoginPage.tsx` or `frontend/css/login-lock.css`.
9. **Required Regression Tests:** Unit test `isAuthorizedForPage` across `ADMIN`, `MANAGER`, `STAFF`, `AUDITOR`, and `CUSTOMER` roles in `tests/role_listeners_and_auth.test.ts`; run `npx tsx --test tests/login_ui_lock.test.ts` and `npm run build`.
10. **Rollback & Recovery Strategy:** Revert `frontend/modules/navigation.ts`. Pure frontend metadata change.

---

### PHASE 7: Persistence, Performance & Remaining Defects

#### `AUTH-CONF-17` — `change-password` Write Amplification (31 Firestore Writes) & Synchronous `bcrypt-12` CPU Blocking
1. **Finding ID & Exact Report Reference:** `AUTH-CONF-17` (`AUTH_COMPLETE_DEFECT_REGISTER.md` lines 334–351; `AUTH_DATA_PERSISTENCE_AUDIT.md` Section 3; `AUTH_PERFORMANCE_AUDIT.md` Section 1 & 2.1/2.4).
2. **Exact Source File, Function & Line:**
   - `server/app.ts:3247–3311` (`POST /api/users/:id/change-password` calling `syncUserRecordToFirebase` + `addSecurityLog` + `addPhase02Notification` + `recordBeforeAfterAudit` + `persistSecurityState()` + `persistRuntimeState(undefined, false)`).
   - `server/crypto.ts:186–205` (`hashPassword` using `bcrypt.hashSync`, `verifyPassword` using `bcrypt.compareSync`).
3. **Root Cause & Evidence:**
   - In `change-password`, after explicitly committing `auth_users/<userId>` and `auth_sessions/*` via `assertRequiredAdminFirestoreWrite`, lines `3310–3311` invoke full-store `persistSecurityState()` and `persistRuntimeState(undefined, false)`, triggering **31 Firestore writes** (including **6 writes to `auth_users`**, 21 to `crossDomainOperations`, 14 to `systemSecurityChunks`, 5 to `departments`) for a single password change (`Probe A`).
   - In `server/crypto.ts`, synchronous `bcrypt-12` blocks Node's single thread for **`448.96 ms`** (`hashPassword`) and **`425.41 ms`** (`verifyPassword`) per call (`Probe C`).
4. **Affected Account:** **Both** Admin (`MC2627110001`) and Manager (`MC2627110002`), plus all co-hosted requests during event-loop freeze.
5. **Affected ERP Modules & APIs:** `POST /api/users/:id/change-password`, `POST /api/auth/login-credentials`, `POST /api/auth/reset-password`, `POST /api/auth/reauthenticate`, `POST /api/users`.
6. **Security & Data-Integrity Risk:** `MEDIUM` availability & partial-failure surface risk (event-loop starvation under concurrent auth traffic + elevated Vercel 30s timeout risk + redundant `auth_users` re-writes); `LOW` data-loss risk.
7. **Dependencies on Other Defects:** Runs safely **after** Phases 1–4 lock in the exact `change-password`, `reset-password`, and session revocation behaviors.
8. **Minimal Safe Repair Proposal:**
   - **Step 7A (Eliminate Write Amplification first):** In `server/app.ts:3310–3311` (and matching handlers in `set-password`, `reset-password`), remove redundant full-collection `persistRuntimeState(undefined, false)` (which re-syncs unrelated ERP/department tables) and replace full `persistSecurityState()` (which re-writes every `auth_users` doc!) with targeted persistence of only `passwordHistory` / `securityLogs` / `notifications` / `tamperAuditLogs` delta documents. Verify cold-start hydration of logs & password history in `tests/auth_first_login_persistence_repair.test.ts`!
   - **Step 7B (Async Password Hashing/Verification):** Introduce `hashPasswordAsync` and `verifyPasswordAsync` in `server/crypto.ts` using `bcrypt.hash` / `bcrypt.compare` (which yield the JS event loop or run off-thread; preserve synchronous `hashPassword`/`verifyPassword` exports if any synchronous test helpers still import them, while migrating all Express `async` auth handlers to the async variants). Zero hash format change (`$2b$12$` preserved 100%).
9. **Required Regression Tests:**
   - Instrumented MockFirestore count assertion in `tests/auth_first_login_persistence_repair.test.ts`: `POST /api/users/:id/change-password` executes **exactly 1** write to `auth_users/<userId>` (not 6) and `<= 8` total Firestore writes, while cold Instance B retains updated `passwordHash`, `passwordHistory`, `securityLogs`, and `mustChangePassword: false`.
   - Latency / non-blocking test verifying `verifyPasswordAsync` / `hashPasswordAsync` produce hashes 100% compatible with existing `SEEDED_HASHES` and `verifyPassword`.
10. **Rollback & Recovery Strategy:** Restore `persistSecurityState()`/`persistRuntimeState()` calls or switch async handlers back to `hashPassword`/`verifyPassword`. Stored `$2b$12$` password hashes are identical and require zero migration.

---

## 5. REMAINING FINDINGS REMEDIATION & VERIFICATION PLAN (`POTENTIAL`, `NOT_REPRODUCED`, `NOT_TESTED`)

### 5.1 PART B — 4 `POTENTIAL` Findings (Scheduled Across Phases 1, 4 & 7)

| Finding ID | Target Phase | Exact Source File & Line | Root Cause & Risk | Minimal Safe Repair | Required Regression Test | Rollback Strategy |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`AUTH-POT-01`** | **Phase 4** | `server/authRoutes.ts:1973 & 2003`, `2904 & 2935`, `3258 & 3268`, `3327 & 3331`, `3424 & 3429` | Calling `Date.now()` separately after `totp.validate()` allows a 1ms 30s-window boundary roll to mark `lastTotpStepUsed = N + 1` instead of `N`, falsely rejecting the user's real next code (`LOW` risk; affects both `MC2627110001` & `MC2627110002`). | Capture `const nowMs = Date.now();` once per validation, pass `timestamp: nowMs` to `totp.validate({ token, window: 1, timestamp: nowMs })`, and compute `Math.floor(nowMs / 30_000) + delta`. | Deterministic mocked-clock test (`(N * 30_000) - 1`) in `tests/totp_persistence_multi_instance.test.ts` verifying step `N` logs `N` and immediate next step `N+1` succeeds. | Revert `timestamp: nowMs` parameter. |
| **`AUTH-POT-02`** | **Phase 4** | `server/firebaseAdminDb.ts:1668–1679`, `2469–2486`, `2807–2826` | `applyFirestoreUserRecord` applies TOTP fields sequentially across sorted aliases (`MC262711001`, UID, canonical `MC2627110001`) without comparing `totpEnrolledAt` vs `totpResetAt`; alias reads at `1677` swallow errors via `catch {}` (`LOW` conditional reversion risk if live alias docs exist). | Inside `applyFirestoreUserRecord`, preserve the newest TOTP enrollment (`totpEnabled: true`) unless a doc has `totpResetAt > totpEnrolledAt`; log/fail-closed on alias write failures during `{ allowTotpReset: true }`. | Test in `tests/totp_persistence_multi_instance.test.ts`: hydrate canonical `totpEnabled: true` doc + stale `totpEnabled: false` alias doc with newer `updatedAt` (no `totpResetAt`) -> assert TOTP remains enabled. | Revert alias timestamp guard in `firebaseAdminDb.ts`. |
| **`AUTH-POT-03`** | **Phase 1** | `server/erpRoutes.ts:6913–6939` (`POST /archive`) & `7147–7160` (`POST /payments`) | Both routes check module permission (`applications.EDIT` / `receipts.ADD`) and find `application`, but omit `canAccessApplication(actor, application)`, allowing cross-staff archive proposal or payment posting (`MEDIUM` horizontal write IDOR affecting `STAFF` vs `MC2627110002` apps). | Add `if (!canAccessApplication(actor, application)) return fail(res, 'Forbidden: application outside your assigned scope.', 403);` immediately after finding `application` at `6918` and `7155`. | Extend `tests/erp.test.ts`: narrow `STAFF` attempting `POST /archive` or `POST /payments` on another operator's application -> assert `403`. | Revert the two `canAccessApplication` checks. |
| **`AUTH-POT-04`** | **Phase 7** | `server/firebaseAdminDb.ts:3124, 3177–3182` (`hydrateAuthStateFromFirebase`) | Every 30s (`AUTH_HYDRATION_TTL_MS`), `/api/auth/*` performs 4 unscoped `.get()` full-collection scans (`auth_users`, `auth_sessions`, `auth_challenges`, `otp_challenges`), scaling linearly (`2.76ms` @ 50 -> `29.15ms` @ 500 docs RAM-only, plus WAN RTT in prod). | Filter `auth_sessions` with `.where('status', '==', 'ACTIVE')` and `auth_challenges`/`otp_challenges` with `.where('consumed', '==', false)` (verify `InMemoryMockFirestore` & Firestore index compatibility first!), plus periodic batch purge of expired/consumed challenges >24h old. | Test hydration ignoring expired/consumed challenge docs and confirm zero degradation with 500+ historical consumed docs. | Revert `.where(...)` clauses in `hydrateAuthStateFromFirebase`. |

---

### 5.2 PART C — 4 `NOT_REPRODUCED` Verified Controls (Retain & Regression-Lock Only)

| Finding ID | Verified Control | Source Location | Preservation Requirement During All Repairs | Regression Verification Gate |
| :--- | :--- | :--- | :--- | :--- |
| **`AUTH-NR-01`** | Strict 4-layer pre-TOTP session isolation (`Password -> CAPTCHA -> SMS OTP -> TOTP`; zero `mun_session` before Layer 4) | `server/authRoutes.ts:1447–1565, 1737–2212`; `server/app.ts:1800–1993` | Never issue cookies or skip challenge stages in Layers 1–3 during Phase 4/5 edits. | `tests/auth_admin_repair.test.ts` + `tests/auth_manager_repair.test.ts` + `tests/login_ui_lock.test.ts` |
| **`AUTH-NR-02`** | First-login `403` portal lock & persistence when `mustChangePassword` / `passwordMigrationRequired` is `true` | `server/app.ts:1967–1990, 3050–3348` | Preserve `allowedWhileLocked` paths during Phase 1 (`AUTH-CONF-02`), Phase 3 (`AUTH-CONF-11`), and Phase 7 (`AUTH-CONF-17`). | `tests/auth_first_login_persistence_repair.test.ts` |
| **`AUTH-NR-03`** | Frontend service adapters (`customerFirestore.ts`, `erpFirestore.ts`, `masterSettingsFirestore.ts`, `storageService.ts`) proxy via authenticated backend REST + `410` legacy client auth | `frontend/services/*`, `firestore.rules` | Never introduce direct client Firestore writes bypassing backend RBAC. | `tests/sl01_20_hardening.test.ts` (subtest 137) + `tests/client_auth.test.ts` |
| **`AUTH-NR-04`** | Phase 05 Finance RBAC (`financeRoutes.ts`) & Firebase Cloud Backup OIDC / SSRF protections (`backupRoutes.ts`, `oidcAuthMiddleware.ts`) | `server/finance/financeRoutes.ts`, `server/backup/*` | Maintain existing role guards & SSRF blocklist while tightening session cache in Phase 2 (`AUTH-CONF-09`). | `tests/finance.test.ts` + `tests/firebase_backup.test.ts` |

---

### 5.3 PART D — 4 `NOT_TESTED` Environment Boundaries (Mandatory Pre-/Post-Repair Verification Protocol)

| Finding ID | Unverified Target | Risk / Blind Spot | Owner-Side Read-Only Verification Protocol (`C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`) |
| :--- | :--- | :--- | :--- |
| **`AUTH-NT-01`** | **Production Vercel Deployment (`https://app.muncomputer.org/`)** | Live multi-instance Vercel serverless routing, real Fast2SMS OTP delivery, real Google Authenticator verification, and live latency cannot be verified from sandbox. | Run live browser & read-only PowerShell `Invoke-RestMethod` checks on `/api/health`, `/api/auth/config`, `/api/auth/session-status`, plus post-deploy 4-layer login smoke tests for `MC2627110001` and `MC2627110002` (without modifying customer/ledger records). |
| **`AUTH-NT-02`** | **Production Firebase / Firestore (`appmuncomputerorg` / `(default)`, `asia-south1`)** | Live `auth_users` (`MC2627110001`, `MC2627110002`, legacy aliases), `registeredDevices` count (critical before Phase 5 3-device quota enforcement!), and deployed `firestore.rules` / `storage.rules` are unverified locally (repo `firebase-applet-config.json` points to `tensile-setup-mbcxw`). | Inspect read-only via Firebase Console or read-only Node/Admin script (never printing secrets) to confirm: (a) live `registeredDevices` TRUSTED count <= 3 before Phase 5 rollout; (b) live `firestore.rules` matches hardened draft deny-all on auth collections; (c) live `MC2627110002` password/TOTP flags before Phase 3. |
| **`AUTH-NT-03`** | **Production Vercel Environment Variables** | Cannot verify presence/non-default status of `TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`, `BACKUP_SERVICE_AUTH_TOKEN`, `*_PREVIOUS` key rotation chains, and `ALLOW_SANDBOX_OTP_PREVIEW=false` without secret disclosure. | Owner runs `vercel env ls` (variable names & target scopes only — never pull/print values into chat or logs) and verifies `/api/health` readiness indicators in production. |
| **`AUTH-NT-04`** | **Staging Environment** | No staging URL/DB configured in sandbox for pre-production multi-instance soak testing. | Provision/designate an isolated Vercel Preview + Staging Firestore DB prior to deploying Phases 1–7, run full Phases 1–7 regression matrix there first, and record staging `PASS` before touching Production. |

---

## 6. MASTER REGRESSION TEST MATRIX

| Phase | Defects Covered | Existing Test Suites to Update / Extend | Mandatory Assertions Required Before Phase Sign-Off |
| :--- | :--- | :--- | :--- |
| **Phase 1** | `AUTH-CONF-02`, `AUTH-CONF-06`, `AUTH-POT-03` | `tests/auth_first_login_persistence_repair.test.ts`, `tests/erp.test.ts` | (1) Valid `firebaseIdToken` + wrong `currentPassword` returns `401` on `/change-password`. (2) Narrow `STAFF` gets scoped/filtered `200` or `403` across `/invoices`, `/receipts`, `/payments` (`expenses` hidden), `/deliveries` (orphans hidden), `/customers/:id`, `/erp/reports/summary`, `/archive`, `POST /payments`. (3) Admin `MC2627110001` & Manager `MC2627110002` operational workflows pass intact. |
| **Phase 2** | `AUTH-CONF-01`, `AUTH-CONF-09`, `AUTH-CONF-10` | `tests/totp_persistence_multi_instance.test.ts`, `tests/auth_manager_repair.test.ts`, `tests/sl007_da_p0_02_session_fail_closed.test.ts` | (1) Session created on `Inst B` is visible in `GET /api/sessions` on `Inst A` and revocable via `DELETE /api/sessions/:id` (`200`). (2) All 8 revocation paths on `Inst A` make `Inst B` `/api/auth/me` AND immediate (`<50ms`) ERP/Finance `POST` return `401`. (3) Cross-instance idle timeout keeps active throttled sessions alive >60m and rejects truly idle sessions `401`. |
| **Phase 3** | `AUTH-CONF-11` | `tests/auth_manager_repair.test.ts`, `tests/auth_first_login_persistence_repair.test.ts` | (1) `isFirstLogin: true` or `isSeededDefaultPasswordHash(passwordHash)` returns `403` on `/api/erp/*` until `/change-password`. (2) Rotated `MC2627110001` & `MC2627110002` accounts immediately access `/api/erp/*` (`200`) across cold starts. |
| **Phase 4** | `AUTH-CONF-04`, `AUTH-CONF-05`, `AUTH-CONF-08`, `AUTH-CONF-15`, `AUTH-POT-01`, `AUTH-POT-02` | `tests/totp_persistence_multi_instance.test.ts`, `tests/auth_admin_repair.test.ts` | (1) `/admin/reset-authenticator` clears `pendingTotpSecretEncrypted`; pre-reset `/confirm-setup` -> `400`. (2) `Promise.all` TOTP/recovery code race across 2 instances -> `[200, 401]`. (3) `{}` on `/totp/setup` & `/totp/disable` post-login -> `403`; same-window replay -> `401`. (4) Boundary clock & stale-alias preservation pass. |
| **Phase 5** | `AUTH-CONF-03` | `tests/sl01_20_hardening.test.ts` (update lines `322–341`), `tests/phase2_auth_and_sync.test.ts` (update lines `925–934`), `tests/real_firestore_emulator_integration.test.ts` | (1) Devices 1–3 (`MC2627110001`, `MC2627110002`, `STAFF`) trust `200`; Device 4 returns `403 DEVICE_APPROVAL_REQUIRED` + `quotaExceeded: true` until Master Admin swaps via `approveOrRecoverDevice` (`replaceDeviceId`). |
| **Phase 6** | `AUTH-CONF-07`, `AUTH-CONF-12`, `AUTH-CONF-13`, `AUTH-CONF-14`, `AUTH-CONF-16` | `tests/csc.test.ts`, `tests/reports.test.ts`, `tests/annapurna_and_notifications.test.ts`, `tests/phase08.test.ts`, `tests/role_listeners_and_auth.test.ts` | (1) Non-CSC `STAFF` gets `403` on `/api/csc/workspace`. (2) `MANAGER` blocked `403` from `roleScope: 'ADMIN'` & Admin templates. (3) Staff read-mark does not clear Admin/Manager unread alerts. (4) Cross-instance `/otp/sensitive-challenge` passes & `PUT /settings` enforces step-up. (5) `isAuthorizedForPage` passes all role tests. |
| **Phase 7** | `AUTH-CONF-17`, `AUTH-POT-04`, `AUTH-NR-01..04` | `tests/auth_first_login_persistence_repair.test.ts`, `tests/perf02_app_performance.test.ts`, **All** suites + `tests/login_ui_lock.test.ts` | (1) `change-password` executes 1 `auth_users` write (down from 6) and `<= 8` total writes. (2) Async bcrypt hash/verify passes compatibility with `SEEDED_HASHES` without blocking event loop. (3) Full suite (`npm test`), `npm run lint`, `npm run build`, and `tests/login_ui_lock.test.ts` achieve 100% pass. |

---

## 7. DATA PRESERVATION & ZERO-DISRUPTION STRATEGY

1. **Zero Credential & TOTP Mutations:**
   - No migration script is permitted to overwrite `passwordHash`, `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, or `recoveryCodeHashes` in `auth_users`.
   - Phase 3 (`AUTH-CONF-11`) uses `isSeededDefaultPasswordHash(user.passwordHash)` rather than unconditionally forcing `mustChangePassword = true`, guaranteeing existing rotated `MC2627110001` and `MC2627110002` accounts never receive a spurious forced password prompt.
2. **Pre-Flight Snapshot & Read-Only Inventory Before Phase 5 & Phase 7:**
   - Before deploying Phase 5 (`AUTH-CONF-03`), owner inspects live `registeredDevices` where `verificationStatus == 'TRUSTED'`. If `> 3` historical devices accrued while the bug was active, Master Admin revokes surplus stale browsers via the Security Center UI so active shop workstations stay `TRUSTED` within the 3-device baseline.
   - Before deploying Phase 7 (`AUTH-POT-04` indexed `.where()` queries on `auth_sessions`, `auth_challenges`, `otp_challenges`), verify Firestore single-field/composite indexes exist on `appmuncomputerorg` (single-field `status` and `consumed` are auto-indexed by Firestore).
3. **Customer, Photo & Financial Ledger Preservation:**
   - Phases 1 & 6 only restrict API read/write visibility scopes (`canAccessApplication`, `expenses.VIEW`, `readByUserIds`, `roleScope`) — zero records are deleted, archived, or altered in `customers`, `applications`, `payments`, `invoices`, `expenses`, `refunds`, `csc_*`, or customer photo storage.
4. **4-Layer Login & UI Lock Preservation:**
   - Every phase preserves the exact sequence `Password -> CAPTCHA -> SMS OTP -> TOTP -> Session`, and runs `npx tsx --test tests/login_ui_lock.test.ts` to mathematically prove `LoginPage.tsx`, `login-lock.css`, `BrandLogo.tsx`, `brand.ts`, and `docs/LOGIN-DESIGN-LOCK.md` remain untouched.

---

## 8. SYSTEM-WIDE ROLLBACK & RECOVERY STRATEGY

| Failure Scenario During Rollout | Immediate Safe Recovery Action | Persistent Data Side Effects |
| :--- | :--- | :--- |
| **Phase 1–6 Code Regression (`500`/`403` on valid Admin/Manager workflow)** | Instant Git revert of the specific phase commit / Vercel instant rollback to prior production deployment ID. | **None** — schema-compatible code changes only; no customer, ledger, password, or TOTP records modified. |
| **Phase 2 Over-Aggressive Idle Expiry (`AUTH-CONF-10`)** | Temporarily bypass `verifyActiveSessionInFirebase` idle cutoff or raise `remoteSessionCheckAt` cache fallback; users simply re-authenticate cleanly via 4-layer login. | **None** (`auth_sessions` expired status simply requires fresh login). |
| **Phase 5 Unexpected Legitimate Workstation Blocked (`AUTH-CONF-03`)** | Master Admin (`MC2627110001`) immediately clicks Approve / Replace Slot (`replaceDeviceId`) inside **Devices & OTP Logs** (`POST /api/v1/security/devices/:deviceId/approve`) — zero code deploy needed! | **None** (1 device slot swap audit log). |
| **Phase 7 Firestore Index Missing for Filtered Auth Hydration (`AUTH-POT-04`)** | Instant revert of `.where(...)` clause in `hydrateAuthStateFromFirebase` or add Firestore index from error link in logs. | **None**. |

---

## 9. EXACT FINAL ACCEPTANCE CRITERIA (ALL 7 PHASES)

Future remediation cannot be signed off until **all 10 acceptance gates** pass with observed evidence:

1. **Zero Unauthorized Touches:** `tests/login_ui_lock.test.ts` (`3/3` pass) confirms zero alterations to locked Login UI, CSS, branding, or 4-layer sequencing (`Password -> CAPTCHA -> SMS OTP -> TOTP`).
2. **Phase 1 Verified:** Submitting valid `firebaseIdToken` + wrong `currentPassword` on `POST /api/users/:id/change-password` returns `401`; narrow `STAFF` cannot read/write cross-staff `/invoices`, `/receipts`, `/payments` (`expenses`), `/deliveries`, `/customers/:id`, `/archive`, `POST /payments`, or `/erp/reports/summary`.
3. **Phase 2 Verified:** All 8 revocation paths (`admin/reset-authenticator`, `emergency/revoke-all-sessions`, `emergency/lock-user`, `change-password`, `set-password`, `status`, `DELETE /users/:id`, `DELETE /sessions/:id`) revoke active sessions across all serverless instances; `POST`/`PUT`/`PATCH`/`DELETE` routes always enforce remote session validity (`0ms` cache); idle sessions sync and expire deterministically.
4. **Phase 3 Verified:** `isFirstLogin: true` or `isSeededDefaultPasswordHash` enforces `403` portal lock until password rotation, while rotated `MC2627110001` & `MC2627110002` accounts pass seamlessly without forced re-prompts.
5. **Phase 4 Verified:** `/admin/reset-authenticator` clears `pendingTotpSecretEncrypted` (`400` on stale `/confirm-setup`); concurrent multi-instance TOTP & recovery-code races return `[200, 401]`; `/totp/setup` & `/totp/disable` reject `{}` (`403`) and same-window replay (`401`); `/totp/verify-code` & `/recovery-codes/regenerate` enforce fresh Firestore state.
6. **Phase 5 Verified:** 4th distinct operational device fails login with `403 DEVICE_APPROVAL_REQUIRED` + `quotaExceeded: true` until Master Admin swaps a slot via `approveOrRecoverDevice`.
7. **Phase 6 Verified:** Unauthorized `STAFF` gets `403` on `/api/csc/workspace`; `MANAGER` cannot create `roleScope: 'ADMIN'` or overwrite Admin BI templates; notification read actions do not clear Admin/Manager unread state; Phase 08 sensitive OTP challenges persist to Firestore across instances; `navigation.ts` guards all views consistently.
8. **Phase 7 Verified:** `change-password` writes `auth_users` exactly `1` time (`<= 8` total Firestore writes) and async bcrypt hashing/verification avoids event-loop stalls.
9. **Local Clean Suite:** `npm test` (including updated quota tests), `npm run lint`, and `npm run build` all pass `100%` (`0` failures).
10. **Staging & Production Owner Sign-Off (`AUTH-NT-01..04`):** Staging validation passes before Production deploy; post-deploy read-only owner checks confirm `MC2627110001` and `MC2627110002` complete 4-layer login and access all permitted ERP modules cleanly on `https://app.muncomputer.org/`.
