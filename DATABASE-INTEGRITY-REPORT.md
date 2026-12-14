# Database Integrity, Backup & Concurrency Audit Report

**Persistence Backend:** Cloud Firestore (`appmuncomputerorg` / `(default)`) via Firebase Admin SDK (`server/firebaseAdminDb.ts`, `server/firestoreRepo.ts`) + AES-256-GCM Encrypted Local/Cloud Snapshots (`server/phase08/phase08Store.ts`, `server/backup/backupOrchestrator.ts`)  

---

## 1. Preserved Business & Customer Data Locks (`VERIFIED SAFE`)
- **Zero Destructive Actions Performed:** Zero customer records, ledgers, invoices, applications, legacy Base64 photos, or TOTP secrets/hashes were altered, migrated, or deleted.
- **Quarantine & Safe Coexistence:** `server/firestoreRepo.ts` reconciles legacy `customers` and `erp_customers` without deleting quarantined records (`quarantinedDocIdsByAnchor`).
- **Revision Conflicts (`409 REVISION_CONFLICT`):** `commitRecordRevision()` and `upsertEntityWithRevision()` prevent silent lost updates when two concurrent operators edit the same customer/application/voucher (`phase12_data_integrity.test.ts` Scenarios 1–7 PASS; `phase12_multi_user.test.ts` PASS).

---

## 2. Cold-Start Hydration, Lazy Collections & Disaster Recovery (`FIXED AND TESTED`)
- **Defect Resolved:** On cold boots with `includeDeferredArchives: false`, `deferredCollectionsSkipped` previously blocked `commitDomainToFirestore()` from writing `reportArchiveBlobs` and `reportArchiveBlobChunks` during normal PDF archive exports AND during `FULL` 18-module restore (`opts.forceFull: true`), leaving Module 16 cold post-restore reconciliation short (`6 !== 7`). Additionally, `/api/v1/reports/export/pdf`, `/export/excel`, schedule run/retry, and backup/restore routes lacked `report_blobs` / `qa_registry` lazy hydration middleware.
- **Fix Verified:**
  - `server/firestoreRepo.ts`: Added `APPEND_ONLY_DEFERRED_COLS` exemption and `opts?.forceFull` bypass on `skippedDeferredCols` during commits.
  - `server/app.ts`: Mounted `createLazyHydrationMiddleware('report_blobs')` on report export/schedule routes and both `'report_blobs'` + `'qa_registry'` alongside `'backup_bundles'` on backup/restore routes.
  - **Test Proof:** `tests/phase12_part3_blockers.test.ts` now passes **5/5** (`Live Post-Restore` & `Cold MockFirestore Post-Restore` reconcile all 18 modules with identical counts, IDs, SHA-256 digests, and sequences; interrupted restore/corrupt chunk tests also PASS).

---

## 3. Financial Engine Integrity (`FIXED AND TESTED`)
- **Double-Entry Balancing & Immutability:** `validateAndBuildVoucher` enforces >= 2 lines, balanced debits/credits, active non-group accounts, and closed-period rejection (`accountingEngine.ts`). Posted vouchers are reversed via immutable contra `Reversal` vouchers rather than deletion.
- **PNB CSP Isolation:** `pnbCspLedger` isolates customer deposit/withdrawal principals from business P&L, recognizing only `commissionIncome` as revenue.
- **Hardening Applied (`server/finance/financeRoutes.ts`):**
  - `POST /api/finance/vouchers/:voucherNo/approve`: Wrapped in `withOperationLock` + enforces fiscal period lock check (`Closed` / `Soft_Locked` blocks approval with `422`).
  - `POST /api/finance/vouchers/:voucherNo/reverse`: Wrapped in `withOperationLock`.
  - `POST /api/finance/loans/:loanId/pay-emi`: Wrapped in `executeIdempotentMutation` + `finSnap` rollback on error + `commitRecordRevision()`. Duplicate replay returns `200` without double-deducting principal or posting a second EMI voucher.
  - `POST /api/finance/pnb-csp`: Validates `PnbCspTxnType` and finite non-negative numbers.
  - `PATCH /api/finance/tasks/:taskId`: Enforces `'Pending' | 'In Progress' | 'Completed'` enum validation and saves encrypted snapshot to disk.
- **Test Proof:** `tests/finance.test.ts` (PASS), `tests/master_audit_security_and_journal.test.ts` (PASS), and `tests/sl008_remediation_regression.test.ts` (`SL008-04` PASS).

---

## 4. Backup Encryption, Chunking & Tamper Audit (`VERIFIED SAFE`)
- **Backup Integrity:** `phase08Store` encrypts full 18-module bundles with AES-256-GCM + SHA-256 checksums, verifies tampered payloads and missing/out-of-order Firestore chunks before restore (`phase12_part3_blockers.test.ts` Test 3 PASS; `phase12_document_storage.test.ts` Test 3 PASS), and executes pre-restore safety snapshots with automatic rollback on mid-restore failure.
- **Cloud Run Backup Orchestrator:** `server/backup/backupOrchestrator.ts` & `cloud-run-backup/server.ts` verified intact (`tests/firebase_backup.test.ts` PASS).

---

## 5. Production Database State (`NOT VERIFIED`)
- Live Cloud Firestore `(default)` document integrity, collection sizes, and production Cloud Run backup schedules on `appmuncomputerorg` cannot be queried or mutated from this sandbox without credentials and owner authorization.
