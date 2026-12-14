# P0 & P1 SECURITY FIX REPORT (`SL-002` & `SL-003`)

**Target Environment Verified:** `LOCAL (AI Studio Sandbox / Local Repo)`  
**Staging / Production Status:** `NOT VERIFIED` (Production untouched by policy)

---

## Finding 1 — `SL-002-ENV`: Environment Separation, Authoritative Auth Persistence & Fail-Closed Secrets
- **Original Finding ID:** `SL-002`
- **Original Severity:** `P0`
- **Root Cause:** `CONFIRMED VULNERABILITY` — Preview/local environments could target Production Firebase (`appmuncomputerorg`), `ALLOW_EPHEMERAL_DEV_AUTH` lacked strict confinement away from `preview`/`staging`/`production`, warm serverless instances could rely on stale in-memory user hashes during email/mobile login or password changes, and missing `SESSION_SECRET` / `Firestore` needed explicit `503 AUTH_PERSISTENCE_UNAVAILABLE` fail-closed responses.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/runtimeEnv.ts`, `server/captchaCrypto.ts`, `server/crypto.ts`, `server/firebaseAdminDb.ts`, `server/firestoreRepo.ts`, `server/app.ts`, `server.ts`, `frontend/services/firebase.ts`, `.env.example`
- **Exact Fix:**
  - Canonicalized `getRuntimeEnvironment()` into `production | staging | preview | local_dev | test` in `server/runtimeEnv.ts` and restricted `isEphemeralDevAuthAllowed()` to isolated `local_dev` (with explicit `ALLOW_EPHEMERAL_DEV_AUTH=true`) and `test`.
  - Blocked `preview`/`local_dev` from initializing Production Firebase (`appmuncomputerorg`) without an emulator in both `server/firebaseAdminDb.ts` and `frontend/services/firebase.ts`.
  - Enforced `assertAuthoritativeAuthPersistenceAsync` returning HTTP `503` with `AUTH_PERSISTENCE_UNAVAILABLE` across login, forgot-password, session-status, and `requireAuth`; eliminated silent no-op writes in `server/firestoreRepo.ts`.
  - Refreshed user records from Firestore by normalized email/mobile/ID on login, forgot-password, `/api/auth/reauthenticate`, and password-change routes so rotated hashes take effect immediately across warm instances.
  - Enforced `getServerSecret()` throwing when `SESSION_SECRET`/`JWT_SECRET` is missing in `production`/`staging`, while accurately reporting `sessionSecretConfigured` vs `sessionSecretUsingDevFallback` on `/api/health` and `/api/auth/config`.
- **Before / After Behavior:**
  - *Before:* Preview/local without Firestore could silently authenticate starter accounts or hit Production Firebase; warm instances could accept stale passwords.
  - *After:* Preview/Staging/Production fail closed (`503 AUTH_PERSISTENCE_UNAVAILABLE`) when Firestore is unavailable; Production/Staging throw on missing `SESSION_SECRET`; warm instances refresh authoritative Firestore user records.
- **Test Name & Result:** `SL-002 (1)..(6)` in `tests/sl002_env_separation_and_fail_closed.test.ts` — **PASS (`6/6`, exit 0)**.
- **Remaining Risk:** Live Vercel Preview/Production environment variables and real Firebase Project connection are `NOT VERIFIED` from this sandbox.
- **Rollback Method:** Revert `server/runtimeEnv.ts`, `server/captchaCrypto.ts`, `server/firebaseAdminDb.ts`, `server/firestoreRepo.ts`, `server/app.ts`, `server.ts`, and `frontend/services/firebase.ts` from `.backups/20261210T054550Z/` (note: rolling back restores preview/auth vulnerabilities and is not recommended).

---

## Finding 2 — `AUD-P0-01`: Customer Mobile OTP Binding & Atomic Consumption
- **Original Finding ID:** `AUD-P0-01`
- **Original Severity:** `P0`
- **Root Cause:** `CONFIRMED VULNERABILITY` — `POST /api/erp/customers/:customerId/verify-mobile` accepted a `verificationToken` without strictly binding it to the normalized target mobile number (and customer binding when supplied), allowing cross-mobile OTP token replay.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/authRoutes.ts`, `server/erpRoutes.ts`, `server/types.ts`, `server/persistence.ts`
- **Exact Fix:** Bound OTP challenges and resulting `verificationToken` records to normalized target phone (`normalizeIndianMobile`) and optional `customerId` metadata, enforced `MOBILE_VERIFICATION` purpose isolation, and consumed challenge/token records atomically.
- **Before / After Behavior:**
  - *Before:* A verified OTP token for phone A could verify or update a customer's phone B.
  - *After:* Mismatched phone/customer verification returns HTTP `422`; only the exact normalized phone bound to the challenge succeeds, once.
- **Test Name & Result:** `SL-003 (AUD-P0-01 & AUD-P1-05)` in `tests/sl003_security_remediation.test.ts` — **PASS**.
- **Remaining Risk:** Live Fast2SMS DLT delivery in Production is `NOT VERIFIED` in sandbox.
- **Rollback Method:** Restore `server/authRoutes.ts`, `server/erpRoutes.ts`, `server/types.ts`, and `server/persistence.ts` from `.backups/20261210T054550Z/`.

---

## Finding 3 — `AUD-P0-02`: TOTP Setup/Reset & Disable Step-Up Reauthentication
- **Original Finding ID:** `AUD-P0-02`
- **Original Severity:** `P0`
- **Root Cause:** `CONFIRMED VULNERABILITY` — `/api/auth/totp/setup` (when TOTP was already enabled) and `/api/auth/totp/disable` did not require recent step-up verification (`currentPassword` / valid TOTP / fresh `reauthenticatedUntil`) and risked disrupting active TOTP state before `/api/auth/totp/confirm-setup`.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/authRoutes.ts`, `frontend/components/GoogleAuthenticatorModal.tsx`
- **Exact Fix:** Enforced step-up authentication (`currentPassword` verification against fresh user record or valid recent reauth window) on `/api/auth/totp/setup` (when already enabled) and `/api/auth/totp/disable`. Staged new secrets into `pendingTotpSecretEncrypted` while keeping `totpEnabled` and `totpSecretEncrypted` intact until `/api/auth/totp/confirm-setup` succeeds.
- **Before / After Behavior:**
  - *Before:* A stale session could call `/totp/setup` or `/totp/disable` without step-up verification.
  - *After:* Stale sessions without `currentPassword` return HTTP `403`, wrong passwords return `401`, and active TOTP remains intact until setup confirmation.
- **Test Name & Result:** `SL-003 (AUD-P0-02)` in `tests/sl003_security_remediation.test.ts` — **PASS**.
- **Remaining Risk:** None identified locally; end-to-end UI modal interaction in live browser is `NOT VERIFIED`.
- **Rollback Method:** Restore `server/authRoutes.ts` and `frontend/components/GoogleAuthenticatorModal.tsx` from `.backups/20261210T054550Z/`.

---

## Finding 4 — `AUD-P0-03`: Master Settings Schema Validation, Allowlists & Payment QR URL Sanitization
- **Original Finding ID:** `AUD-P0-03`
- **Original Severity:** `P0`
- **Root Cause:** `CONFIRMED VULNERABILITY` — Master Settings `PUT` routes (`payment-qr`, `notifications`, `customer-privacy`, `reports`, `maintenance`, `dashboard-preferences`) accepted unsanitized fields, prototype keys (`toString`, `__proto__`), or unsafe `javascript:`/`data:image/svg+xml` QR URLs.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `shared/paymentQr.ts`, `server/phase03Routes.ts`, `frontend/components/PaymentQrBox.tsx`, `frontend/services/companyBranding.ts`, `frontend/pages/master-settings/GovernanceSecurityPanels.tsx`
- **Exact Fix:** Created/enforced `sanitizePaymentQrImageUrl` & `evaluatePaymentQrRenderState` in `shared/paymentQr.ts` (allowing only safe relative paths, `https://`, and raster `data:image/(png|jpeg|jpg|webp);base64,...`), added strict field allowlists, type/length validation, prototype-pollution key rejection, and HTML tag stripping in `server/phase03Routes.ts`.
- **Before / After Behavior:**
  - *Before:* Malicious `javascript:` or SVG XSS URIs and invalid notification eventKeys/prototype role keys could be saved.
  - *After:* Rejected with HTTP `422`; rendered QR states sanitize defensively on the frontend as well.
- **Test Name & Result:** `SL-003 (AUD-P0-03)` in `tests/sl003_security_remediation.test.ts` — **PASS**.
- **Remaining Risk:** None in server/shared validation.
- **Rollback Method:** Restore `shared/paymentQr.ts`, `server/phase03Routes.ts`, and affected frontend files from `.backups/20261210T054550Z/`.

---

## Finding 5 — `AUD-P1-05`: Mobile OTP Send Authentication, Cooldown & Purpose Isolation
- **Original Finding ID:** `AUD-P1-05`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED VULNERABILITY` — `/api/auth/mobile-otp/send` lacked strict staff/manager/admin authorization, target phone cooldown enforcement, and distinct `MOBILE_VERIFICATION` purpose isolation.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/authRoutes.ts`, `server/app.ts`
- **Exact Fix:** Required authenticated non-`CUSTOMER` staff/manager/admin role (`401`/`403`), enforced `auth_otp_send` rate limiting + per-normalized-mobile cooldown (`429`), validated 10-digit Indian mobile numbers (`422`), and issued time-limited `MOBILE_VERIFICATION` challenges.
- **Before / After Behavior:**
  - *Before:* Unauthenticated or `CUSTOMER` actors or rapid repeat calls could trigger OTP sends.
  - *After:* Unauthenticated returns `401`, `CUSTOMER` returns `403`, invalid mobile returns `422`, rapid repeat returns `429`.
- **Test Name & Result:** `SL-003 (AUD-P0-01 & AUD-P1-05)` in `tests/sl003_security_remediation.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/authRoutes.ts` and `server/app.ts` from `.backups/20261210T054550Z/`.

---

## Finding 6 — `AUD-P2-03`: Spreadsheet Formula Injection Protection (CSV & XLSX)
- **Original Finding ID:** `AUD-P2-03`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED VULNERABILITY` — Untrusted strings beginning with `=`, `+`, `-`, `@`, `\t`, or `\r` (or leading whitespace followed by triggers) could be written unescaped into CSV or ExcelJS cells across Summary, Report Data, and Pivot sheets.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/reports/excelExportService.ts`, `frontend/services/clientExportService.ts`
- **Exact Fix:** Applied spreadsheet formula neutralization (prefixing `'`) consistently across all CSV cells and all Excel worksheets (`Executive Summary`, `Report Data`, `Pivot Ready Data`, headers, cards, notes, and company metadata) as well as client-side export helpers.
- **Before / After Behavior:**
  - *Before:* `=HYPERLINK(...)`, `+cmd`, `  =1+1` could execute as spreadsheet formulas when opened in Excel/LibreOffice.
  - *After:* Prefixed with `'` across every sheet/cell while preserving numeric types (e.g., `fee: 250`).
- **Test Name & Result:** `SL-003 (AUD-P2-03 & AUD-P2-04)` in `tests/sl003_security_remediation.test.ts` — **PASS**.
- **Remaining Risk:** None.
- **Rollback Method:** Restore `server/reports/excelExportService.ts` and `frontend/services/clientExportService.ts`.

---

## Finding 7 — `AUD-P2-04`: Removal of Hardcoded Backup Encryption Fallback in Preview/Staging
- **Original Finding ID:** `AUD-P2-04`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED VULNERABILITY` — `encryptBackupSnapshot` in `server/phase08/phase08Crypto.ts` could fall back to a known static dev key when `BACKUP_MASTER_KEY` was unset in `staging` or `preview`.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/phase08/phase08Crypto.ts`
- **Exact Fix:** Removed static key fallback in `staging` and `preview` (in addition to `production`), throwing an explicit configuration error (`Staging/Preview backup encryption secret is missing`) unless `BACKUP_MASTER_KEY` is configured.
- **Before / After Behavior:**
  - *Before:* Unconfigured `staging`/`preview` backups encrypted with a predictable fallback key.
  - *After:* Fails closed with explicit error until `BACKUP_MASTER_KEY` is provided.
- **Test Name & Result:** `SL-003 (AUD-P2-03 & AUD-P2-04)` in `tests/sl003_security_remediation.test.ts` — **PASS**.
- **Remaining Risk:** Staging/Preview deployments must ensure `BACKUP_MASTER_KEY` is provisioned in environment config.
- **Rollback Method:** Restore `server/phase08/phase08Crypto.ts` from `.backups/20261210T054550Z/`.
