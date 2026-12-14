# Auto-Fix Changelog

**Backup Snapshot Directory (Pre-Edit Originals):** `/.backups/20261213T101305Z/`  
**Scope:** Local `/app/applet` source-code and regression test additions only. Zero production, Firebase, Vercel, or GitHub remote mutations performed.

---

## 1. Pre-Edit Backups Created
Copied unmodified originals prior to editing:
- `/.backups/20261213T101305Z/server/authRoutes.ts`
- `/.backups/20261213T101305Z/server/appointmentRoutes.ts`
- `/.backups/20261213T101305Z/server/firestoreRepo.ts`
- `/.backups/20261213T101305Z/server/app.ts`
- `/.backups/20261213T101305Z/server/phase03Routes.ts`
- `/.backups/20261213T101305Z/server/finance/financeRoutes.ts`

---

## 2. Source Code & Workspace Changes

### 1. Deleted `/bun.lock`
- **Reason:** Project standardizes on Node `22.x` + `npm` (`package-lock.json`). Stale `/bun.lock` failed `tests/sl01_05_wave1_remediation.test.ts` (`SL-02 & SL-03`).

### 2. `/server/authRoutes.ts` (`POST /api/auth/verify-sms-otp`)
- **Change:** Expanded `data.session` payload to return `createdAt`, `maxAllowedExpiresAt`, `rememberMeMaxMinutes: 240`, and `reauthenticated` alongside `id`, `expiresAt`, and `rememberMe`.
- **Result:** Fixes `phase02_master.test.ts` (`INT-01`) and matches `/api/auth/verify-totp`.

### 3. `/server/appointmentRoutes.ts` (`isPortalAppointmentOwner`)
- **Change:** Removed `if (actor.role !== 'CUSTOMER' && securityStore.hasPermission(actor, 'appointments', 'VIEW')) return true;` so `/api/appointments/my/*` enforces strict record ownership (`createdBy`, resolved mobile, or `existingCustomerId`).
- **Result:** Eliminates cross-user appointment cancellation, rescheduling, and slip download IDOR for `AUDITOR` and non-owner staff.

### 4. `/server/firestoreRepo.ts` (`commitDomainToFirestore`)
- **Change:** Added `APPEND_ONLY_DEFERRED_COLS` (`reportArchiveBlobs`, `reportArchiveBlobChunks`, `phase08_backup_bundles`, `phase08_backup_bundle_chunks`) and bypassed `skippedDeferredCols` filtering whenever `opts?.forceFull` is `true` or the collection is append-only blob storage.
- **Result:** Prevents archived PDF blobs and FULL disaster recovery restores from silently dropping deferred collections on cold instances.

### 5. `/server/app.ts` (Lazy Hydration Middleware Mounts)
- **Change:**
  - Added `/api/reports/export/pdf`, `/api/reports/export/excel`, `/api/reports/schedules/:code/run`, `/api/reports/schedule-runs/:runCode/retry` (plus `/api/v1/reports/...` counterparts) to `createLazyHydrationMiddleware('report_blobs')`.
  - Added `createLazyHydrationMiddleware('report_blobs')` and `createLazyHydrationMiddleware('qa_registry')` to `/api/security/backups/create`, `/api/security/backups/schedules/:scheduleCode/run`, `/api/security/restore/preview`, `/api/security/restore/execute` (plus `/api/v1/security/...` and `/api/phase08/...`).
- **Result:** Ensures deferred collections hydrate on-demand before exports, backups, or restores execute on cold instances.

### 6. `/server/phase03Routes.ts` (Master Settings & Backup Persistence)
- **Change:** Replaced unguarded `{ ...existing, ...(req.body ?? {}) }` spreads in `PUT /api/master-settings/customer-privacy`, `PUT /api/master-settings/reports`, and `PUT /api/master-settings/maintenance` with explicit typed field whitelists and `sanitizeText()`. Added `persistSecurityState?.()` after those routes, `PUT /api/master-settings/appearance`, `POST /api/backups`, and `POST /api/backups/:code/restore`.
- **Result:** Prevents mass assignment / extra field injection and ensures disk/cloud sync triggers reliably.

### 7. `/server/finance/financeRoutes.ts` (Locks, Fiscal Period Enforcement & Validation)
- **Change:**
  - Imported `withOperationLock` and `PnbCspTxnType`.
  - Wrapped `POST /api/finance/vouchers/:voucherNo/approve` in `withOperationLock` and added fiscal period lock enforcement (`Closed` / `Soft_Locked` periods block approval with `422`).
  - Wrapped `POST /api/finance/vouchers/:voucherNo/reverse` in `withOperationLock`.
  - Validated `txnType` against `PnbCspTxnType` and enforced `Number.isFinite` + non-negative amounts in `POST /api/finance/pnb-csp`.
  - Wrapped `POST /api/finance/loans/:loanId/pay-emi` in `executeIdempotentMutation` with snapshot rollback on error, `finance.recomputeCounterBalances()`, `commitRecordRevision()`, and `saveEncryptedSnapshotToDisk()`.
  - Added `'Pending' | 'In Progress' | 'Completed'` enum validation and disk snapshot save on `PATCH /api/finance/tasks/:taskId`.

### 8. `/tests/sl008_remediation_regression.test.ts` (New Regression Test File)
- **Change:** Added 4 integration tests (`SL008-01` through `SL008-04`) verifying all fixes above against live HTTP Express servers.

### 9. Build Artifacts Refreshed (`npm run build`)
- **Change:** Rebuilt `dist/`, `dist/server.cjs`, `api/_serverHandler.cjs`, and verified `npm run smoke:serverless`.
