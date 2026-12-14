# Critical & High-Impact Security Findings

**Scope:** `muncomputer2019-hash/mun-computer-bms` (Local Workspace `/app/applet`)  
**Policy Baseline:** `AGENTS.md`, `docs/LOGIN-DESIGN-LOCK.md`, Approval Gate B  

---

## Finding 1 — Appointment Self-Service Endpoint IDOR & Read-Only Write Bypass (`FIXED AND TESTED`)
- **Severity:** **HIGH** (OWASP API1:2023 Broken Object Level Authorization & API5:2023 Broken Function Level Authorization)
- **Location:** `/server/appointmentRoutes.ts` (`isPortalAppointmentOwner`, lines 3392–3399 pre-fix)
- **Exploit Scenario:** Any authenticated internal user holding read-only `appointments.VIEW` permission (including `AUDITOR` or restricted `STAFF`/`EMPLOYEE` without `appointments.EDIT`) passed `isPortalAppointmentOwner()` on:
  - `PATCH /api/appointments/my/:appointmentId/cancel`
  - `PATCH /api/appointments/my/:appointmentId/reschedule`
  - `GET /api/appointments/my/:appointmentId/slip.pdf`
  allowing cancellation, rescheduling, and PII slip download for any customer appointment in the system.
- **Resolution:** Removed the `actor.role !== 'CUSTOMER' && securityStore.hasPermission(actor, 'appointments', 'VIEW')` bypass so `/my/*` strictly enforces ownership (`createdBy`, verified mobile, or linked `customerId`).
- **Proof:** `tests/sl008_remediation_regression.test.ts` (`SL008-02`) confirms both `AUDITOR` and non-owner `STAFF` with `appointments.VIEW` receive `403`, while the owner receives `200`.

---

## Finding 2 — Silent Data Loss of Deferred Archive Blobs During Cold Operation & Full Restore (`FIXED AND TESTED`)
- **Severity:** **HIGH** (Availability & Disaster Recovery Integrity / SL-012)
- **Location:** `/server/firestoreRepo.ts` (`commitDomainToFirestore`), `/server/app.ts` (lazy hydration middleware)
- **Impact Scenario:** On cold instances booted with `{ includeDeferredArchives: false }`, creating an archived PDF report (`POST /api/v1/reports/export/pdf` with `saveToArchive: true`) or executing a `FULL` restore (`POST /api/v1/security/restore/execute`) silently skipped writing `reportArchiveBlobs` / `reportArchiveBlobChunks` to Firestore. Subsequent cold instances could lose archived encrypted PDF payloads despite restore reporting success.
- **Resolution:** Exempted `opts?.forceFull` and append-only encrypted blob collections from `deferredCollectionsSkipped` filtering in `commitDomainToFirestore()`, and attached `createLazyHydrationMiddleware` to report export/schedule endpoints and full backup/restore endpoints.
- **Proof:** `tests/phase12_part3_blockers.test.ts` (`5/5` PASS) confirms full 18-module reconciliation across live and fresh cold Firestore instances.

---

## Finding 3 — Financial Concurrency Race, Closed-Period Approval Bypass & Unvalidated Counters (`FIXED AND TESTED`)
- **Severity:** **MEDIUM** (Financial Data Integrity)
- **Location:** `/server/finance/financeRoutes.ts`
- **Impact Scenario:**
  - Retried/double-clicked `POST /api/finance/loans/:loanId/pay-emi` requests could deduct multiple EMIs and post duplicate GL vouchers.
  - `POST /api/finance/vouchers/:voucherNo/approve` could post a `Pending_Approval` voucher dated inside an already `Closed` or `Soft_Locked` fiscal period without Maker-Checker period reopening.
  - `POST /api/finance/pnb-csp` accepted arbitrary strings as `txnType` and unchecked numeric coercions (`NaN`), and `PATCH /api/finance/tasks/:taskId` accepted unvalidated task statuses.
- **Resolution:** Enforced `executeIdempotentMutation` + snapshot rollback on `pay-emi`, `withOperationLock` + fiscal period lock validation on voucher `approve`/`reverse`, strict `PnbCspTxnType` + `Number.isFinite` checks on `pnb-csp`, and strict task status validation.
- **Proof:** `tests/sl008_remediation_regression.test.ts` (`SL008-04` PASS).

---

## Finding 4 — Incomplete Session Metadata on `verify-sms-otp` (`FIXED AND TESTED`)
- **Severity:** **MEDIUM** (Session Accounting & Expiry Enforcement)
- **Location:** `/server/authRoutes.ts` (`POST /api/auth/verify-sms-otp`)
- **Impact Scenario:** Omitted `createdAt`, `maxAllowedExpiresAt`, `rememberMeMaxMinutes: 240`, and `reauthenticated` fields, breaking client/audit session ceiling verification (`INT-01`).
- **Resolution:** Aligned `verify-sms-otp` response session object with `verify-totp`.
- **Proof:** `tests/phase02_master.test.ts` (`7/7` PASS) and `tests/sl008_remediation_regression.test.ts` (`SL008-01` PASS).

---

## Finding 5 — Mass-Assignment Spread on Master Settings (`FIXED AND TESTED`)
- **Severity:** **MEDIUM** (OWASP API3:2023 Broken Object Property Level Authorization)
- **Location:** `/server/phase03Routes.ts` (`customer-privacy`, `reports`, `maintenance`)
- **Impact Scenario:** Direct `{ ...existing, ...(req.body ?? {}) }` merges allowed unexpected keys to pollute persisted configuration objects, and omitted `persistSecurityState?.()`.
- **Resolution:** Added explicit property whitelists, regex/enum/boolean guards, `sanitizeText`, and `persistSecurityState?.()`.
- **Proof:** `tests/sl008_remediation_regression.test.ts` (`SL008-03` PASS).

---

## Finding 6 — Transitive Production Dependency Advisories via `exceljs@4.4.0` (`BLOCKED — OWNER APPROVAL REQUIRED`)
- **Severity:** **MEDIUM / HIGH (Transitive)**
- **Details:** `npm audit --omit=dev` flags 8 vulnerabilities (6 moderate, 2 high: `unzipper <=0.12.4` `GHSA-2756-j7rr-9464`, `glob`, `uuid`) pulled in by `exceljs@4.4.0`. Upgrading automatically via `npm audit fix --force` forces a breaking downgrade to `exceljs@1.7.0`. Currently mitigated by never feeding untrusted ZIP archives into `exceljs` reader paths (used strictly for report export writing).

---

## Finding 7 — Live Production & Emulator Suites Unverified in Sandbox (`NOT VERIFIED`)
- **Details:** Live production (`https://app.muncomputer.org/`), Vercel env vars, Firebase Console IAM/Rules, and Java-backed Firebase Emulator tests remain `NOT VERIFIED` from this sandbox and require owner-side PowerShell checks listed in `BLOCKED-ITEMS-OWNER-APPROVAL.md`.
