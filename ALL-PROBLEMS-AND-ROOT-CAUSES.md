# All Detected Problems and Root Causes

This report catalogs every confirmed issue, root cause, policy conflict, and environment limitation observed across `/app/applet` during the SL-001 through SL-015 audit.

---

## 1. Confirmed Defects Fixed Locally (`FIXED AND TESTED`)

### Problem 1 — `verify-sms-otp` Omitted Session Expiry Cap Metadata
- **Severity:** Medium (`SL-004`)
- **Affected File & Function:** `/server/authRoutes.ts` (`POST /api/auth/verify-sms-otp`, lines 1660–1664 prior to edit)
- **Root Cause:** Under Gate B, `POST /api/auth/verify-sms-otp` became a final session-issuing endpoint alongside `POST /api/auth/verify-totp`. However, its JSON response included only `{ id, expiresAt, rememberMe }` and omitted `createdAt`, `maxAllowedExpiresAt`, `rememberMeMaxMinutes: 240`, and `reauthenticated`. `Date.parse(session.maxAllowedExpiresAt) - Date.parse(session.createdAt)` evaluated to `NaN`, failing `tests/phase02_master.test.ts` (`INT-01`).
- **Fix Applied:** Added `createdAt`, `maxAllowedExpiresAt`, `rememberMeMaxMinutes: 240`, and `reauthenticated` to the `verify-sms-otp` session response matching `verify-totp`.
- **Verification:** `tests/phase02_master.test.ts` (`7/7` PASS) and `tests/sl008_remediation_regression.test.ts` (`SL008-01` PASS).

### Problem 2 — Appointment `/api/appointments/my/*` IDOR & Read-Only Privilege Escalation
- **Severity:** High (`SL-008`)
- **Affected File & Function:** `/server/appointmentRoutes.ts` (`isPortalAppointmentOwner`, lines 3392–3399 prior to edit)
- **Root Cause:** `isPortalAppointmentOwner()` returned `true` whenever `actor.role !== 'CUSTOMER' && securityStore.hasPermission(actor, 'appointments', 'VIEW')`. Because `PATCH /api/appointments/my/:appointmentId/cancel`, `PATCH /api/appointments/my/:appointmentId/reschedule`, and `GET /api/appointments/my/:appointmentId/slip.pdf` relied on `isPortalAppointmentOwner()` for access control, any read-only `AUDITOR` or restricted `STAFF`/`EMPLOYEE` with `appointments.VIEW` (and without `appointments.EDIT`) could view, cancel, or reschedule arbitrary citizens' appointments.
- **Fix Applied:** Removed the `appointments.VIEW` short-circuit from `isPortalAppointmentOwner()` so `/my/*` strictly enforces actual appointment ownership (`createdBy === actor.userId`, `resolvedMobile`, or `resolvedCustomerId`). Staff needing to manage all appointments must use the role/permission-gated `/api/appointments/*` routes.
- **Verification:** `tests/sl008_remediation_regression.test.ts` (`SL008-02` PASS) and `tests/appointments.test.ts` (`PASS`).

### Problem 3 — Deferred Archive Commit Drops & Missing Lazy Hydration Middleware Caused Cold Restore Mismatch
- **Severity:** High (`SL-007` / `SL-012`)
- **Affected Files & Functions:**
  - `/server/firestoreRepo.ts` (`commitDomainToFirestore`, lines 2841–2856 prior to edit)
  - `/server/app.ts` (Phase 07 & Phase 08 `createLazyHydrationMiddleware` mounts, lines 4095–4166)
- **Root Cause:**
  1. `ensureColdHydratedFn()` hydrates stores with `{ includeDeferredArchives: false }`, placing `reportArchiveBlobs`, `reportArchiveBlobChunks`, `phase08_backup_bundles`, `phase08_backup_bundle_chunks`, and `qa*` in `deferredCollectionsSkipped`.
  2. `createLazyHydrationMiddleware('report_blobs')` was mounted on `/archives/:archiveCode/download`, `/reprint`, and `/generate`, omitting `/export/pdf`, `/export/excel`, `/schedules/:code/run`, and `/schedule-runs/:runCode/retry`. Likewise, backup/restore routes only mounted `'backup_bundles'`, omitting `'report_blobs'` and `'qa_registry'`.
  3. `commitDomainToFirestore()` unconditionally skipped any collection in `skippedDeferredCols` — even runtime-generated encrypted blob collections (`reportArchiveBlobs`, `reportArchiveBlobChunks`) and even during `opts?.forceFull === true` full disaster recovery restores! Consequently, archived PDF blobs were silently dropped before hitting Firestore, breaking Module 16 cold post-restore reconciliation (`6 !== 7` in `phase12_part3_blockers.test.ts` Test 1 and missing chunks in Test 4).
- **Fix Applied:** Exempted `opts?.forceFull` and append-only blob/chunk collections (`reportArchiveBlobs`, `reportArchiveBlobChunks`, `phase08_backup_bundles`, `phase08_backup_bundle_chunks`) from `skippedDeferredCols` write-skipping, and wired `createLazyHydrationMiddleware` on the missing report and backup/restore routes.
- **Verification:** `tests/phase12_part3_blockers.test.ts` now passes **5/5** (`Live Post-Restore` & `Cold MockFirestore Post-Restore` reconcile all modules identically; Test 4 PDF chunk verification passes).

### Problem 4 — Mass-Assignment Spread & Missing State Persistence in Master Settings / Backups
- **Severity:** Medium (`SL-010`)
- **Affected File & Functions:** `/server/phase03Routes.ts` (`PUT /api/master-settings/customer-privacy`, `PUT /api/master-settings/reports`, `PUT /api/master-settings/maintenance`, `PUT /api/master-settings/appearance`, `POST /api/backups`, `POST /api/backups/:code/restore`)
- **Root Cause:** The settings `PUT` routes merged `{ ...existing, ...(req.body ?? {}) }`, permitting arbitrary unvalidated fields to be attached to persisted configuration objects, and skipped `persistSecurityState?.()` after configuration/backup changes.
- **Fix Applied:** Replaced object spreads with explicit typed field whitelists + `sanitizeText` / format checks matching `phase03Types.ts`, and called `persistSecurityState?.()` on all 6 handlers.
- **Verification:** `tests/sl008_remediation_regression.test.ts` (`SL008-03` PASS) and `tests/phase03.test.ts` (`PASS`).

### Problem 5 — Finance Route Concurrency, Closed-Period Bypass, and Validation Gaps
- **Severity:** Medium (`SL-009`)
- **Affected File & Functions:** `/server/finance/financeRoutes.ts`
- **Root Cause:**
  1. `POST /api/finance/loans/:loanId/pay-emi` lacked `withOperationLock` / `executeIdempotentMutation` and error rollback, enabling duplicate EMI deductions on concurrent/retried requests.
  2. `POST /api/finance/vouchers/:voucherNo/approve` lacked `withOperationLock` and did not verify whether the voucher's fiscal period had since transitioned to `Closed` or `Soft_Locked` after creation.
  3. `POST /api/finance/vouchers/:voucherNo/reverse` lacked `withOperationLock`.
  4. `POST /api/finance/pnb-csp` did not validate `txnType` against `PnbCspTxnType` or enforce `Number.isFinite` before calling `recordPnbCspEntry`.
  5. `PATCH /api/finance/tasks/:taskId` accepted arbitrary strings for `task.status` without enum validation or disk snapshot persistence.
- **Fix Applied:** Wrapped voucher `approve`/`reverse` in `withOperationLock`, enforced fiscal period lock checks in `approve`, wrapped `pay-emi` in `executeIdempotentMutation` with snapshot rollback + `commitRecordRevision`, validated `PnbCspTxnType` & finite amounts in `pnb-csp`, and enforced `'Pending' | 'In Progress' | 'Completed'` enum validation in `PATCH /api/finance/tasks/:taskId`.
- **Verification:** `tests/sl008_remediation_regression.test.ts` (`SL008-04` PASS) and `tests/finance.test.ts` (`PASS`).

### Problem 6 — Stray `/bun.lock` Respawned Next to `package-lock.json`
- **Severity:** Low (`SL-001`)
- **Affected File:** `/bun.lock`
- **Root Cause:** Workspace contained a regenerated `/bun.lock` despite standardized Node `22.x` + `npm` (`package-lock.json`) builds enforced by `tests/sl01_05_wave1_remediation.test.ts:158`.
- **Fix Applied:** Deleted `/bun.lock` cleanly.
- **Verification:** Verified `tests/sl01_05_wave1_remediation.test.ts` and full `npm test` pass (`151/151`).

---

## 2. Blocked / Policy-Gated / Environment-Limited Items (`BLOCKED — OWNER APPROVAL REQUIRED` / `NOT VERIFIED`)

1. **Legacy Tests Expecting Mandatory TOTP Auto-Enrollment on SMS OTP Login (`persistence_password.test.ts` 0/2, `phase8_1_security_hardening.test.ts` Task 3):** Fail intentionally because Approval Gate B preserves the approved 3-layer flow (`User ID/Email + Password → CAPTCHA → Fast2SMS OTP → Dashboard`) without writing `totpSecretEncrypted` on SMS login or forcing TOTP enrollment. Requires explicit owner decision if legacy tests should be updated to match Gate B.
2. **Transitive `npm audit --omit=dev` Advisories via `exceljs@4.4.0`:** Reports 8 advisories (`glob`, `unzipper` GHSA-2756-j7rr-9464, `uuid`). `npm audit fix --force` downgrades `exceljs` to `1.7.0` (breaking API change). Mitigated operationally because `exceljs` is used for server-side workbook generation, not untrusted archive extraction; remediation requires package replacement or owner-approved refactor (`BLOCKED — OWNER APPROVAL REQUIRED`).
3. **Firebase Rules & Storage Emulator Integration Tests:** `tests/firestore.rules.test.ts`, `tests/firestore.rules.emulator.test.ts`, `tests/storage.rules.emulator.test.ts`, and `tests/real_firestore_emulator_integration.test.ts` require a Java JRE/JDK for Firebase Emulators, which is absent in this sandbox (`NOT VERIFIED`).
4. **Live Production (`https://app.muncomputer.org/` / Vercel / Firebase Console / GCP IAM):** Unreachable/gated by `AGENTS.md` production freeze rules (`NOT VERIFIED` locally; owner PowerShell verification steps provided in `BLOCKED-ITEMS-OWNER-APPROVAL.md`).
