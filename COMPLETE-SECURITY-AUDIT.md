# MUN COMPUTER ERP — Complete Security & Engineering Audit (SL-001 to SL-015)

**Audit Target:** `muncomputer2019-hash/mun-computer-bms`  
**Local Sandbox Workspace:** `/app/applet`  
**Owner Local Reference:** `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`  
**Production Target (Unreachable / Read-Restricted):** `https://app.muncomputer.org/` (`appmuncomputerorg` / `(default)`)  
**Audit Date (UTC):** 2026-12-13  

> **Environment Separation Policy:** Every check below is separated between **LOCAL (AI Studio Sandbox)** and **PRODUCTION (`appmuncomputerorg` / Vercel Production)**. Local verification never counts as live Production proof.

---

## Security & Engineering Matrix (SL-001 to SL-015)

| Level | Audit Domain | Local Status | Production Status | Summary of Directly Observed Evidence |
| :--- | :--- | :--- | :--- | :--- |
| **SL-001** | Lockfile & Package Hygiene | **FIXED AND TESTED** | **NOT VERIFIED** | Removed stale `/bun.lock` that broke `sl01_05_wave1_remediation.test.ts` (`151/151` `npm test` now PASS). `package-lock.json` is authoritative for Node `22.x`. |
| **SL-002** | Runtime Dependencies & Advisories | **BLOCKED — OWNER APPROVAL REQUIRED** | **NOT VERIFIED** | `npm audit --omit=dev` reports **8 vulnerabilities** (6 moderate, 2 high: `glob`, `unzipper` GHSA-2756-j7rr-9464, `uuid`) via `exceljs@4.4.0`. `npm audit fix --force` downgrades `exceljs` to `1.7.0` (breaking change); left untouched pending owner approval. |
| **SL-003** | Secrets & Client Exposure Hygiene | **VERIFIED SAFE** | **NOT VERIFIED** | Static audit (`sl01_20_hardening.test.ts` Test 137) confirms zero hardcoded secrets, zero `VITE_FAST2SMS`, zero `localStorage` TOTP secrets or `sessionStorage` JWTs, and `redactSensitiveErrorText()` strips PEM keys/Bearer tokens. |
| **SL-004** | Auth, Session Cap & Cookie Restoration | **FIXED AND TESTED** | **NOT VERIFIED** | `POST /api/auth/verify-sms-otp` omitted `createdAt`, `maxAllowedExpiresAt`, `rememberMeMaxMinutes: 240`, `reauthenticated`, causing `phase02_master.test.ts` `INT-01` (`NaN !== 14400000`) to fail. Fixed in `server/authRoutes.ts`; `phase02_master.test.ts` now passes `7/7` and `sl008_remediation_regression.test.ts` (`SL008-01`) passes. |
| **SL-005** | Gate B vs Legacy TOTP/Device Policy | **BLOCKED — OWNER APPROVAL REQUIRED** | **NOT VERIFIED** | Under explicit **Approval Gate B**, `verify-sms-otp` completes login cleanly without blocking on device approval or auto-enrolling TOTP. Consequently `persistence_password.test.ts` (`0/2`) and `phase8_1_security_hardening.test.ts` Task 3 fail on legacy TOTP-at-SMS-login assertions (untouched; not weakened). |
| **SL-006** | Login UI & Architecture Design Lock | **VERIFIED SAFE** | **NOT VERIFIED** | `tests/login_ui_lock.test.ts` passes **3/3**; `LoginPage.tsx`, `login-lock.css`, `BrandLogo.tsx`, `brand.ts`, `App.tsx`, and `docs/LOGIN-DESIGN-LOCK.md` remain completely intact. |
| **SL-007** | CSRF, Origin, Rate Limiting & Headers | **VERIFIED SAFE** | **NOT VERIFIED** | `HttpOnly`, `Secure` (on HTTPS), `SameSite=None; Partitioned` (HTTPS) / `SameSite=Lax` (dev), CSRF cookie + `X-CSRF-Token`, Origin checks, and distributed Firestore rate limiting verified across `sl01_20_hardening.test.ts` and `step5_rate_limit_and_ip.test.ts`. Live dev `curl` returned `401` on `/api/erp/customers`, `/api/finance/overview`, and unauthenticated `POST /api/auth/logout`. |
| **SL-008** | Portal IDOR & RBAC Enforcement | **FIXED AND TESTED** | **NOT VERIFIED** | `isPortalAppointmentOwner()` in `server/appointmentRoutes.ts` previously returned `true` for any non-customer with `appointments.VIEW`, allowing read-only `AUDITOR` / unrelated `STAFF` to cancel/reschedule/download others' `/api/appointments/my/*` records. Fixed and proven blocked (`403`) in `SL008-02`. |
| **SL-009** | Financial Engine Locks & Validation | **FIXED AND TESTED** | **NOT VERIFIED** | Hardened `server/finance/financeRoutes.ts`: added `withOperationLock` + fiscal period lock check on `/vouchers/:voucherNo/approve`, `withOperationLock` on `/reverse`, `executeIdempotentMutation` + rollback on `/loans/:loanId/pay-emi`, finite/enum validation on `/pnb-csp`, and strict status enum validation on `PATCH /tasks/:taskId`. Verified in `SL008-04` and `finance.test.ts`. |
| **SL-010** | Master Settings Input Validation & Persistence | **FIXED AND TESTED** | **NOT VERIFIED** | Replaced raw `req.body` spread in `server/phase03Routes.ts` (`customer-privacy`, `reports`, `maintenance`) with explicit field whitelists + `sanitizeText`, and added `persistSecurityState?.()` on settings and `/api/backups` mutations. Verified in `SL008-03` and `phase03.test.ts`. |
| **SL-011** | Firestore Security Rules & Storage Policy | **VERIFIED SAFE (Static / ESLint)** / **NOT VERIFIED (Emulator)** | **NOT VERIFIED** | `firestore.rules` (596 lines, byte-identical to `DRAFT_firestore.rules`) and `storage.rules` (global deny) pass `npx eslint firestore.rules DRAFT_firestore.rules` and `phase12_firestore_rules_and_rbac.test.ts`. Emulator suites (`firestore.rules*.test.ts`, `storage.rules.emulator.test.ts`, `real_firestore_emulator_integration.test.ts`) could not run locally because `java` is missing in `/app/applet`. |
| **SL-012** | Cold Hydration, Lazy Loading & Restore Integrity | **FIXED AND TESTED** | **NOT VERIFIED** | `server/firestoreRepo.ts` (`commitDomainToFirestore`) previously dropped deferred blob collections (`reportArchiveBlobs`) even during `forceFull: true` restores, and `server/app.ts` lacked lazy hydration middleware on `/export/pdf`, `/export/excel`, schedule run/retry, and full restore/backup routes. Fixed both; `phase12_part3_blockers.test.ts` now passes **5/5** (including full 18-module cold post-restore reconciliation). |
| **SL-013** | Legacy Photos & Document Storage | **VERIFIED SAFE** | **NOT VERIFIED** | Legacy Base64 photo paths preserved; Firebase Storage remains disabled (`503 STORAGE_NOT_ENABLED` on raw base64 uploads); chunked report archive blobs verified in `phase12_document_storage.test.ts` (`5/5`) and `phase12_part3_blockers.test.ts`. |
| **SL-014** | Build, Typecheck & Serverless Smoke | **VERIFIED SAFE** | **NOT VERIFIED** | `npm run lint` (`tsc --noEmit`) passes cleanly with 0 errors; `npm run build` (`vite build` + `build-api.mjs` + `smoke:serverless`) passes cleanly (`api/_serverHandler.cjs` and `api/index.js` both export valid functions). |
| **SL-015** | Live Local Server Health & End-to-End Verification | **VERIFIED SAFE (Local HTTP)** | **NOT VERIFIED** | After `restart_dev_server`, `http://127.0.0.1:3000/api/health` returned `200 OK` (reporting expected sandbox warnings for unconfigured `FIREBASE_SERVICE_ACCOUNT_JSON` and `FAST2SMS_API_KEY`); protected routes failed closed (`401`). |

---

## Scope & Integrity Attestations

- **Customer & Financial Records Preserved:** Zero production Firestore writes, deletes, migrations, or resets executed.
- **Rules & Deployment Gates Respected:** Zero modifications to `firestore.rules`, `storage.rules`, `AGENTS.md`, `docs/LOGIN-DESIGN-LOCK.md`, Vercel env vars, or GitHub remote.
- **Backups Captured:** All 6 modified server source files were archived before editing under `/.backups/20261213T101305Z/server/`.
