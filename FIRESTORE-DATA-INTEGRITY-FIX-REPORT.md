# FIRESTORE DATA INTEGRITY FIX REPORT (`SL-004`)

**Target Environment Verified:** `LOCAL (AI Studio Sandbox / In-Memory MockFirestore Harness)`  
**Live Firestore / Emulator Status:** `NOT VERIFIED` (`java` JDK unavailable for Emulator; Production Firestore untouched)

---

## Finding 1 — `AUD-P0-04`: Fail-Closed Firestore Persistence & Safe RAM Rollback
- **Original Finding ID:** `AUD-P0-04`
- **Original Severity:** `P0`
- **Root Cause:** `CONFIRMED BUG` — `BackupMetadataStore` fell back to in-memory `locks` when Firestore was unavailable, and API routes could return HTTP 200 or leave RAM mutated when Firestore domain persistence failed.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/backup/backupMetadataStore.ts`, `server/app.ts`, `server/firestoreRepo.ts`
- **Exact Fix:**
  - Removed unsafe RAM lock fallback in `BackupMetadataStore.tryAcquireFirestoreLock` outside isolated test/local_dev mode; enforced `FirestorePersistenceError (503)` when Firestore is unavailable or write fails, and rolled back `config` / cleared stale `restorePreviews` cache on failure.
  - Added pre-mutation domain snapshot capture (`captureDomainSnapshots`) and `restoreDomainSnapshots` + `onFirestoreRollback` hooks in `server/app.ts` so failed Firestore commits return `503`, strip `Set-Cookie`, and restore RAM state cleanly.
- **Before / After Behavior:**
  - *Before:* Failed or unavailable Firestore writes could leave mutated RAM state or return 200.
  - *After:* All required writes fail closed with HTTP `503` and roll back in-memory state.
- **Test Name & Result:** `SL-004 (AUD-P0-04a)` & `SL-004 (AUD-P0-04b & AUD-P2-06)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** Real Firestore network contention/latency under Production load is `NOT VERIFIED`.
- **Rollback Method:** Restore `server/backup/backupMetadataStore.ts`, `server/app.ts`, and `server/firestoreRepo.ts`.

---

## Finding 2 — `AUD-P1-01`: Multi-Instance Shared Persistence for Public Appointment OTP & Booking Tokens
- **Original Finding ID:** `AUD-P1-01`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — Public appointment OTP challenges, resend rate-limit windows, and verified `bookingToken` records were stored only in instance-local RAM, failing across serverless instances and enabling cross-instance replay.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/appointmentRoutes.ts`, `server/erpTypes.ts`
- **Exact Fix:** Persisted `appointment_otp_challenges` and verified booking tokens in shared Firestore via transactional atomic consumption (`consumed: true`) and expiry cleanup, with `bookingSessionId` + normalized mobile binding.
- **Before / After Behavior:**
  - *Before:* OTP sent on Instance A failed verification on Instance B, and consumed booking tokens were not shared across instances.
  - *After:* Instance B verifies OTP sent on Instance A, Instance A consumes the booking token, and replay on Instance B fails with `401`.
- **Test Name & Result:** `SL-004 (AUD-P1-01)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** Requires Firestore composite/field behavior in live Firestore (`NOT VERIFIED`).
- **Rollback Method:** Restore `server/appointmentRoutes.ts` and `server/erpTypes.ts`.

---

## Finding 3 — `AUD-P1-02`: Dual-Domain Persistence (`erp` + `phase03`) for `/api/erp/services`
- **Original Finding ID:** `AUD-P1-02`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — Mutations on `/api/erp/services` updated synchronized service rate entries in `phase03Store` without consistently committing both `erp` and `phase03` domains to Firestore.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/firestoreRepo.ts`
- **Exact Fix:** Updated `resolveDomainsForApiPath` so `/api/erp/services` mutations resolve both `'erp'` and `'phase03'` (plus `'phase08'` audit) domains for Firestore commit and rollback.
- **Before / After Behavior:**
  - *Before:* Rate updates linked to service mutations could be omitted from `phase03` Firestore persistence.
  - *After:* Both `erp` and `phase03` commit together atomically on `/api/erp/services` writes.
- **Test Name & Result:** `SL-004 (AUD-P1-02 & AUD-P1-03)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Revert `resolveDomainsForApiPath` mapping in `server/firestoreRepo.ts`.

---

## Finding 4 — `AUD-P1-03`: Atomic Appointment Holiday & Conflict Notification Execution
- **Original Finding ID:** `AUD-P1-03`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — Creating a holiday with conflicting appointments wrote holiday settings and conflict notifications across non-atomic steps, risking partial persistence if `notifications` failed.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/appointmentRoutes.ts`, `server/app.ts`
- **Exact Fix:** Executed holiday creation and notification commits inside atomic Firestore batch/rollback boundaries so any failure on `notifications` returns `503` and rolls back both `appointmentSettings.holidays` and `notifications`.
- **Before / After Behavior:**
  - *Before:* A failure writing `notifications` left the holiday persisted without conflict notifications.
  - *After:* Failure on `notifications` rolls back both `settings/appointmentSettings` and `notifications/*` in RAM and Firestore.
- **Test Name & Result:** `SL-004 (AUD-P1-02 & AUD-P1-03)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/appointmentRoutes.ts` and `server/app.ts`.

---

## Finding 5 — `AUD-P1-04`: Cold-Serverless Lazy Hydration of `report_blobs` Before Scheduled Report Execution
- **Original Finding ID:** `AUD-P1-04`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — On cold serverless instances, deferred `report_blobs` were not hydrated before scheduled report retries/ticks, causing missing archive blob errors.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/app.ts`, `server/firestoreRepo.ts`
- **Exact Fix:** Wired `createLazyHydrationMiddleware('report_blobs')` and scheduler `onBeforeTick` hooks to hydrate `report_blobs` from Firestore before scheduled report execution/retry routes execute.
- **Before / After Behavior:**
  - *Before:* Cold instances executing `/api/reports/schedule-runs/:runCode/retry` had empty `encryptedArchiveBlobs`.
  - *After:* Lazy hydration populates `reportStore` encrypted blobs before route/scheduler execution.
- **Test Name & Result:** `SL-004 (AUD-P1-04)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** Large archive blob counts (>500 docs) in Production require monitoring against `maxDocsPerCollection` pagination.
- **Rollback Method:** Restore `server/app.ts` and `server/firestoreRepo.ts`.

---

## Finding 6 — `AUD-P1-08`: Read-Only `CHK-09` Audit Probe & Durable Chunked Archive Persistence
- **Original Finding ID:** `AUD-P1-08`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — `runSelfAuditVerification` (`CHK-09`) mutated `backupLogs` and `nextBackupId` during read-only audit verification, and serverless environments cannot rely on ephemeral local disk for archive blobs.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/finance/financeStore.ts`, `server/firestoreRepo.ts`, `server/app.ts`
- **Exact Fix:** Refactored `CHK-09` in `FinanceStore.runSelfAuditVerification` to perform strictly read-only verification without mutating `phase03Store.backupLogs` or `nextBackupId`; preserved durable encrypted chunked Firestore persistence for report/backup blobs.
- **Before / After Behavior:**
  - *Before:* Running self-audit altered `backupLogs.length` and `nextBackupId`.
  - *After:* `backupLogs.length` and `nextBackupId` remain completely unchanged while `CHK-09` passes.
- **Test Name & Result:** `SL-004 (AUD-P1-08 & AUD-P2-05)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/finance/financeStore.ts`.

---

## Finding 7 — `AUD-P2-05`: Preservation of >500 Historical Audit & Activity Logs via Sharding
- **Original Finding ID:** `AUD-P2-05`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED BUG` — Historical collections (`settingsHistory`, `securityLogs`, `activities`) risked 500-item truncation during Firestore commits/hydration.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/firestoreRepo.ts`
- **Exact Fix:** Sharded/chunked historical log collections across deterministic multi-doc Firestore batches during commit and reconstructed all entries cleanly during `hydrateAllStoresFromFirestore`.
- **Before / After Behavior:**
  - *Before:* Collections exceeding 500 entries could lose older historical entries on commit/hydrate.
  - *After:* >600 `settingsHistory`, >550 `securityLogs`, and >550 `activities` round-trip with exact count preservation.
- **Test Name & Result:** `SL-004 (AUD-P1-08 & AUD-P2-05)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/firestoreRepo.ts`.

---

## Finding 8 — `AUD-P2-06`: Atomic Registration Approval & `auth_users` Consistency
- **Original Finding ID:** `AUD-P2-06`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED BUG` — Approving a staff/manager registration request wrote `auth_users` before domain batch commit (`auth_audit_logs`, sequence, registration status); if the batch failed, `auth_users` remained orphaned and RAM state diverged.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/app.ts`
- **Exact Fix:** Registered `onFirestoreRollback` compensation on `/api/registration-requests/:id/approve` so any Firestore batch failure deletes the newly created `auth_users` document and rolls back RAM user list, sequence counter, password history, and `registrationRequests` status to `PENDING`.
- **Before / After Behavior:**
  - *Before:* Partial batch failure left orphan `auth_users` doc in Firestore and approved user in RAM.
  - *After:* Batch failure returns `503`, deletes orphan `auth_users` doc, and restores `PENDING` state and sequence counter.
- **Test Name & Result:** `SL-004 (AUD-P0-04b & AUD-P2-06)` in `tests/sl004_persistence_integrity.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/app.ts`.
