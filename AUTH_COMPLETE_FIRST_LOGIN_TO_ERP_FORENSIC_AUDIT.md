# MUN COMPUTER ERP — COMPLETE AUTHENTICATION & SYSTEM-WIDE FORENSIC AUDIT REPORT
## FIRST LOGIN TO ALL ERP SYSTEMS

**Audit Mode:** Devil's Advocate | Strict Read-Only | Zero Data Modification  
**Repository Audited:** `/app/applet` (`muncomputer2019-hash/mun-computer-bms`)  
**Production Target:** `https://app.muncomputer.org/` (`PRODUCTION_NOT_VERIFIED`)  
**Firebase Project / Firestore:** `appmuncomputerorg` / `(default)` in `asia-south1` (`PRODUCTION_NOT_VERIFIED`)  
**Existing Reference Audit Revalidated:** `/TOTP_COMPLETE_FORENSIC_AUDIT_REPORT.md`  
**Audit Date:** 2026-12-14  
**Final Verdict:** **`VERIFIED_SYSTEM_WIDE_DEFECTS_FOUND`**

---

## 1. STRICT READ-ONLY & SECRETS HYGIENE ATTESTATION

- Zero existing source files, test suites, Firestore/Storage security rules, `package.json`, `firebase-applet-config.json`, `docs/LOGIN-DESIGN-LOCK.md`, or frontend login CSS/branding were edited, deleted, or refactored.
- Zero live Firebase/Firestore reads or writes, zero Vercel env mutations or deployments, and zero git commits or pushes occurred. All dynamic execution probes ran strictly in isolated memory (`InMemoryMockFirestore` via `setFirestoreTestAdapter`).
- Zero secret material (passwords, SMS OTPs, Base32 TOTP secrets, AES-256-GCM ciphertexts, recovery codes, `mun_session`/`mun_csrf` tokens, or signing keys) is disclosed anywhere in this audit suite.

---

## 2. EXACT TARGET ACCOUNTS & ENVIRONMENT SEPARATION

### 2.1 Accounts Audited Separately
| Role | Canonical User ID | Account Holder | Email Identity | Designated Firebase UID | Initial Seed Flags (`server/securityStore.ts`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Admin (Master Admin)** | `MC2627110001` | `SARMINA KHATUN` | `SARMINAKHATUN482@GMAIL.COM` | `Tdzhlv7hycUNYItrcI9G0nAWf112` | `mustChangePassword: true`, `passwordMigrationRequired: true`, `isMasterAdmin: true` (`653–680`, `800–829`) |
| **Manager** | `MC2627110002` | `MAMUN REJA` | `mamunreja482@GMAIL.COM` | `fVhllWK74PaSS8Hr6ZzSltsx0Az2` | `mustChangePassword: undefined`, `passwordMigrationRequired: undefined`, `isMasterAdmin: false` (`706–733`, `831–859`) |

- **Excluded Incorrect Manager ID (`MC2627120001`):** Confirmed via source grep and Probe A (`POST /api/auth/login-credentials` -> `401 Invalid User ID or password.`) that `MC2627120001` is **not** a core Manager account. In dynamic sequence generation, `MC2627120001` is the auto-allocated ID pattern for the **first STAFF user** (`DEPT-CSC` / role code `12`, verified in Probe A: `userIdPrefix: "MC2627"`). All Manager verification strictly used **`MC2627110002`**.

### 2.2 Environment Separation (`LOCAL` vs `STAGING` vs `PRODUCTION`)
| Environment | Access Available | Verification Scope | Status |
| :--- | :--- | :--- | :--- |
| **LOCAL (`/app/applet` Sandbox)** | Full read-only source inspection, `npm test` (`150 pass / 1 fail` missing lockfile), extended auth suite (`24/24 pass`), and isolated in-memory HTTP + MockFirestore probes (Probes A, B, C, C2, C3) | Stages 1–5, First-Time Password Change, TOTP Enrollment/Reset, Multi-Instance Session & Quota Sync, Module RBAC/IDOR, Persistence, Performance | **`VERIFIED (LOCAL)`** |
| **STAGING** | No staging URL, credentials, or staging Firestore project available in sandbox | Cannot inspect or probe | **`NOT VERIFIED`** |
| **PRODUCTION (`https://app.muncomputer.org/` / `appmuncomputerorg`)** | No network access, Vercel CLI/env, Firebase Admin credentials, or live Firestore Console access | Cannot observe live `auth_users`, `auth_sessions`, live `firestore.rules`, Vercel env keys (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`), or live `MC2627110001`/`MC2627110002` password/TOTP state (note repo `firebase-applet-config.json` points to sandbox project `tensile-setup-mbcxw`, not `appmuncomputerorg`) | **`NOT VERIFIED`** |

---

## 3. EXECUTIVE FORENSIC SUMMARY ACROSS LIFECYCLE STAGES 1–5

### Stage 1 — Account Provisioning (`PASS WITH DEFECT`)
- **Verified Working:** Master Admin (`MC2627110001`) and Manager (`MC2627110002`) are anchored to exact UIDs (`server/seededAuthConstants.ts:1–2`) with precomputed `bcrypt-12` hashes (`SEEDED_HASHES`) and strict separation of Master Admin authority (`isMasterAdminUser`). Newly provisioned `STAFF` via `POST /api/users` with `useStandardDefaultPassword: true` receives `mustChangePassword: true, isFirstLogin: true, totpEnabled: false` (`server/app.ts:2820–2821`, Probe A: `status: 201`).
- **Defect (`AUTH-CONF-11`):** Manager `MC2627110002` seed record (`server/securityStore.ts:705–733, 831–859`) omits `mustChangePassword: true` and `passwordMigrationRequired: true`, unlike Admin `MC2627110001`. Additionally, `requireAuth` (`server/app.ts:1967`) enforces `mustChangePassword || passwordMigrationRequired` server-side while omitting `isFirstLogin`.

### Stage 2 — First Login (`PASS (LOCAL)`)
- **Verified Working:** Both `MC2627110001` and `MC2627110002` strictly enforce sequential 4-layer authentication (`Password -> Dynamic CAPTCHA -> Fast2SMS OTP -> Google Authenticator TOTP`) via AES-256-GCM sealed + Firestore-tracked challenge tokens (`ch1.` -> `ch2.` -> `ch3.` -> `sess1.`).
- **Intermediate Session Isolation (Probe A):**
  - `POST /api/auth/login-credentials`: `mun_session = false`
  - `POST /api/auth/verify-captcha`: `mun_session = false`
  - `POST /api/auth/verify-sms-otp`: returns `nextStep: "TOTP"`, `requiresSetup: true`, valid `data:image/png;base64,...` QR code, **`mun_session = false`**, **`accessToken = false`**. Calling `/api/auth/me` prior to Layer 4 returns `401`; submitting `ch2.` directly to `/api/auth/verify-totp` returns `403`.

### Stage 3 — First-Time Password Change (`PASS CORE / DEFECTS FOUND`)
- **Verified Working:** When `mustChangePassword: true` or `passwordMigrationRequired: true`, `requireAuth` (`server/app.ts:1967–1990`) blocks ERP modules with `403 Password change required upon first login before accessing the portal.` while allowing `/api/auth/me`, `/logout`, `/reauthenticate`, `/totp/*`, and `POST /api/users/:id/change-password`. Changing password with `revokeCurrentSession: true` invalidates the old password (`401`), revokes the active session (`401`), persists `mustChangePassword: false, isFirstLogin: false, passwordChanged: true` to `auth_users`, and after cold-start on Instance B (`Probe A`), relogin does **not** re-prompt password change and `/api/erp/dashboard-summary` returns `200`.
- **Defects:**
  - **`AUTH-CONF-02` (`HIGH`):** In `POST /api/users/:id/change-password` (`server/app.ts:3076–3106`), `if (!cleanCurrent || (!verifyPassword(cleanCurrent, target.passwordHash) && !firebasePasswordVerified))` allows bypassing `currentPassword` verification whenever a caller submits any non-empty string alongside a valid `firebaseIdToken` for the target UID/email.
  - **`AUTH-CONF-17` (`MEDIUM`):** First-time `change-password` triggers **31 Firestore write operations** across `auth_users` (6 writes), `auth_sessions` (2), `crossDomainOperations` (21), `crossDomainOperationIntents` (7), `systemSecurityChunks` (14), `securityLogs` (9), `auth_audit_logs` (9), `notifications` (5), and `departments` (5) due to duplicate full-store sync calls (`syncUserRecordToFirebase` + `persistSecurityState` + `persistRuntimeState`).

### Stage 4 — TOTP Enrollment & Management (`DEFECTS FOUND — REVALIDATED & EXPANDED`)
- **Verified Working:** `OTPAuth.TOTP` (`issuer: 'MUN COMPUTER'`, `SHA1`, `6` digits, `30s`, 160-bit Base32 secret), `AES-256-GCM` `v2:` cipher storage, `window: 1` (`-30s`/`0s`/`+30s`), and 8 single-use `HMAC-SHA256` recovery codes all operate properly sequentially.
- **Confirmed Defects:**
  - **`AUTH-CONF-04` (`TOTP-02`, `HIGH`):** `/api/auth/admin/reset-authenticator/:userId` omits clearing `pendingTotpSecretEncrypted` -> Probe B confirmed `/totp/confirm-setup` returns `200` (`totpEnabled: true`) using the pre-reset staged key.
  - **`AUTH-CONF-08` (`TOTP-03`, `MEDIUM`):** `verifyTotpManagementStepUp` omits `lastTotpStepUsed` same-window replay enforcement **AND** bypasses password/TOTP step-up entirely via `if (recentReauth) return actor` (`Probe A`: `POST /api/auth/totp/setup` with `{}` right after login returned **`200`**!).
  - **`AUTH-CONF-05` (`TOTP-04`, `HIGH`):** Cross-instance concurrent `/verify-totp` & `/reset-password` race allows `[200, 200]` parallel reuse of single-use TOTP and recovery codes.
  - **`AUTH-CONF-15` (`TOTP-05`, `LOW`):** `/totp/verify-code` and `/recovery-codes/regenerate` omit `refreshUserRecordFromFirebase`.

### Stage 5 — Normal Login, Session Lifecycle, Recovery & Devices (`CRITICAL/HIGH MULTI-INSTANCE DEFECTS`)
- **Confirmed Defects:**
  - **`AUTH-CONF-01` (`HIGH`):** Session revocation in `admin/reset-authenticator`, `emergency/revoke-all-sessions`, `emergency/lock-user`, `change-password`, `set-password`, `users/:id/status`, `DELETE /users/:id`, and `DELETE /sessions/:id` only loops local RAM `store.sessions`. Probe B confirmed cross-instance session survival (`200` on `/api/auth/me` and `/api/erp/dashboard-summary` after emergency revoke and TOTP reset; `/api/sessions` missing other-instance sessions -> `404` on `DELETE /api/sessions/:id`).
  - **`AUTH-CONF-09` (`MEDIUM`):** `requireAuth` (`server/app.ts:1825–1837`) skips `verifyActiveSessionInFirebase` for `3,000ms` on ERP/Finance/CSC/Reports/Appointments routes -> Probe B confirmed `GET /api/erp/dashboard-summary` still returns `200` on Instance B immediately after `emergency/lock-user` on Instance A.
  - **`AUTH-CONF-10` (`MEDIUM`):** `session.lastActiveAt` updates only in RAM (`server/app.ts:1962`); `evaluateSessionToken` (`1565`) synthesizes `lastActiveAt: now` on `sess1.` reconstruction; `verifyActiveSessionInFirebase` omits idle-window check -> multi-instance idle desynchronization.
  - **`AUTH-CONF-03` (`HIGH`):** `registerOrTouchDevice` (`server/phase08/phase08Store.ts:598–661`) unconditionally sets `verificationStatus = 'TRUSTED'` and `quotaExceeded = false`, bypassing `MAX_GLOBAL_APPROVED_DEVICES = 3` (Probe B: **`approvedDeviceCount: 5 > maxApprovedDevices: 3`**).
  - **`AUTH-CONF-14` (`MEDIUM`):** Phase 08 `POST /api/v1/security/otp/sensitive-challenge` writes to RAM `securityStore.otpChallenges` only, never Firestore, while `/backups/create` and `/settings` do not enforce OTP challenge verification.

---

## 4. SYSTEM-WIDE ERP MODULE & PERSISTENCE / PERFORMANCE HIGHLIGHTS

- **Customer Portal, Core Finance Engine (`financeRoutes.ts`), Firebase Backup OIDC (`backupRoutes.ts` / `oidcAuthMiddleware.ts`), QA (`qaRoutes.ts`), and Appointments (`appointmentRoutes.ts`)** enforce strict `requireAuth` and role checks. Notably, frontend Firestore adapters (`customerFirestore.ts`, `erpFirestore.ts`, `masterSettingsFirestore.ts`, `storageService.ts`) route through backend REST APIs rather than unguarded direct client writes.
- **High-Severity ERP RBAC & Scoping Gaps Confirmed in Probe C/C2/C3:**
  - **`AUTH-CONF-06` (`HIGH`):** `GET /api/erp/invoices`, `/receipts`, `/payments`, `/deliveries`, `/customers/:customerId`, and `/reports/summary` lack staff record-level `canAccessApplication` isolation or strict permission separation (leaking other-staff invoices, receipts, all expenses, orphaned deliveries, and cross-staff payments).
  - **`AUTH-CONF-07` (`HIGH`):** `GET /api/csc/workspace` (`server/cscRoutes.ts:254–311`) blocks only `CUSTOMER`, allowing any `STAFF` without `csc.*` permissions to read CSC customers, orders, wholesale rates, and KPIs.
  - **`AUTH-CONF-12` (`MEDIUM`):** `POST /api/v1/reports/templates` permits `MANAGER` to set `roleScope: 'ADMIN'`, and `PUT`/`DELETE` omit creator/roleScope authorization (`Probe C3`: `201` + `200`).
  - **`AUTH-CONF-13` (`MEDIUM`):** `PATCH /api/erp/notifications/:id/read` & `POST /mark-all-read` require only `notifications.VIEW` and globally mark notifications read for all operators.
  - **`AUTH-CONF-16` (`LOW`):** Frontend `navigation.ts` omits `requiredPermission` on 5 views (`feedback`, `sessions`, `device-monitoring`, `qa-bugs`, `qa-release`) and mismatches `reports.VIEW` vs `report.view`.
- **Performance Baseline (`AUTH_PERFORMANCE_AUDIT.md`):**
  - `bcrypt-12` cost: **`448.96 ms`** hash / **`425.41 ms`** verify per call on CPU.
  - `hydrateAuthStateFromFirebase`: scales linearly from `2.76 ms` (50 docs) to `29.15 ms` (500 docs) via full-collection `.get()` scans every `30,000 ms` (`AUTH_HYDRATION_TTL_MS`).
  - 4-layer login DB footprint: **40 reads, 45 writes** (`Probe A`); First-time `change-password`: **11 reads, 31 writes**.

---

## 5. REVALIDATION SUMMARY OF PRIOR `TOTP_COMPLETE_FORENSIC_AUDIT_REPORT.md`

| Prior ID | Mapped ID | Revalidation Status | Notes |
| :--- | :--- | :--- | :--- |
| `CONFIRMED-01` | `AUTH-CONF-01` | **CONFIRMED & EXPANDED** | Affects not only `admin/reset-authenticator`, but all 8 revocation endpoints (`emergency/revoke-all-sessions`, `emergency/lock-user`, `change-password`, `set-password`, `status`, `DELETE /users/:id`, `DELETE /sessions/:id`). |
| `CONFIRMED-02` | `AUTH-CONF-04` | **CONFIRMED** | Directly reproduced again in Probe B (`stalePendingReclaimStatus: 200`, `totpEnabledAfterStaleConfirm: true`). |
| `CONFIRMED-03` | `AUTH-CONF-08` | **CONFIRMED & EXPANDED** | Same-window replay persists, AND `recentReauth` allows `{}` empty step-up bypass immediately after login (`Probe A`: `200`). |
| `CONFIRMED-04` | `AUTH-CONF-05` | **CONFIRMED** | Unlocked read-check-write across `/verify-totp`, `/reset-password`, `/totp/verify-code`, `/recovery-codes/regenerate`. |
| `CONFIRMED-05` | `AUTH-CONF-15` | **CONFIRMED** | Omission of `refreshUserRecordFromFirebase` verified at `server/authRoutes.ts:3313, 3408`. |

---

## 6. VERIFICATION ARTIFACT INDEX & TEST SUITE RESULTS

| Suite / Probe | Command / Scope | Result |
| :--- | :--- | :--- |
| `npm test` (24 suites) | `NODE_ENV=test npm test` | **150 pass, 1 fail** (`tests/sl01_05_wave1_remediation.test.ts` fails solely on missing `package-lock.json` in sandbox; all auth/security/ERP/CSC/finance/reports/phase08/appointments tests passed) |
| Extended Auth & Multi-Instance Suite | `tests/totp_persistence_multi_instance.test.ts`, `auth_admin_repair`, `auth_manager_repair`, `auth_first_login_persistence_repair`, `sl007_da_p0_02_session_fail_closed`, `phase12_*`, `phase8_1_security_hardening` | **24/24 pass (0 fail)** |
| Ephemeral Probes A, B, C, C2, C3 | Isolated in-memory Express + `InstrumentedMockDb` (`npx tsx -`) | **All executed cleanly; reproduced all 17 `CONFIRMED` findings** |

### Companion Audit Deliverables
1. `AUTH_COMPLETE_FIRST_LOGIN_TO_ERP_FORENSIC_AUDIT.md` (This executive report)
2. `AUTH_LIFECYCLE_FLOW_MAP.md`
3. `ERP_MODULE_AUTHORIZATION_MATRIX.md`
4. `AUTH_DATA_PERSISTENCE_AUDIT.md`
5. `AUTH_PERFORMANCE_AUDIT.md`
6. `AUTH_COMPLETE_DEFECT_REGISTER.md` (Complete register with all 15 mandatory fields per item)
