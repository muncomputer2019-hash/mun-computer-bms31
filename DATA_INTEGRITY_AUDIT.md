# DATA INTEGRITY AUDIT (`DATA-08` — Customer, Financial, Photo, & Backup Integrity)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Repository:** `/app/applet`  
**Scope:** Customers, Applications, Receipts, Invoices, Payments, Financial Ledgers & Journals, Sequence Counters, Backup/Restore, Legacy Base64 Customer Photographs, Attachments & Storage Fallback Handling.  
**PII & Preservation Notice:** Zero customer PII printed; zero customer records, Base64 photographs, ledgers, or sequence counters modified.

---

## 1. Executive Summary

- **Legacy Base64 Photographs & Storage Fallback:** Legacy inline `data:image/*;base64,...` customer photographs are preserved bit-for-bit (`server/erpStore.ts:632–679`, `server/erpRoutes.ts:1030–1059`). New customer registrations reject inline Base64 (`1278–1280`) and require private backend storage paths (`/api/erp/storage/files/...`) or safe HTTPS URLs. When Firebase Storage is disabled (`!isFirebaseStorageInitialized()`), `/api/erp/storage/upload`, `/files/*`, and `/proxy-image` **fail closed with HTTP `503 STORAGE_NOT_ENABLED`** (`9188–9199, 9275–9282, 9404–9411`), without silent data loss or bogus fallback URLs.
- **Financial & GL Double-Entry Integrity:** Voucher posting (`financeRoutes.ts`, `financeStore.ts:209–325`), atomic unique-ref uniqueness (`receipt_no`, `invoice_no`, `upi_ref`, `payment_ext_ref` at `erpRoutes.ts:7303–7336`), fiscal period locks (`420–425`), and Trial Balance parity all pass locally (`tests/finance.test.ts`, `tests/erp.test.ts`, `tests/phase12_data_integrity.test.ts`, `tests/save_perf_01.test.ts`).
- **Backup & Restore Integrity:** Encrypted backup creation (`phase08Store.ts:1090`), pre-restore integrity verification + mandatory pre-restore safety backup (`1603–1621`), step-wise full rollback snapshots (`1632–1663`), SSRF Cloud Run allowlisting (`backupRoutes.ts:63–97`), and Backup RBAC all pass locally (`tests/firebase_backup.test.ts`: **5/5**, `tests/phase12_backup_restore.test.ts`: **5/5**).
- **Residual Data Integrity Risks Identified:** (1) `DELETE /api/erp/applications/:appNo` (`erpRoutes.ts:6941–6985`) hard-deletes unpaid applications/payments/documents in RAM while omitting `canAccessApplication` scope checks (`FINDING-AUTH-05`); (2) `POST /api/erp/payments` lacks `canAccessApplication` check (`AUTH-POT-03`); (3) sequence counters (`CUSTOMER`, `RECEIPT`, `INVOICE`) are allocated in RAM prior to `commitRecordRevisionsAtomic` (`erpRoutes.ts:1404, 7236–7240`), consuming/rolling back via `docSequence` RAM snapshot locally, while concurrent multi-instance allocations rely on `uniqueRefs` collision retry rather than distributed sequence transactions; and (4) live `appmuncomputerorg` Firestore & Storage state is `NOT_TESTED`.

---

## 2. Detailed Findings Register

### `FINDING-DATA-01` — Cross-Instance Sequence Allocation & `reservedCustomerId` RAM Set Risk
- **Finding ID:** `FINDING-DATA-01`
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/erpRoutes.ts:1209–1211, 1366–1406, 7236–7240`; `server/app.ts:110`
- **Actual Code Behavior:**
  - `POST /api/erp/customers/reserve-id` (`1209–1210`) allocates a `CUSTOMER` ID via `p3.docSequence` and stores it only in process-local `reservedCustomerIds` Set (`new Set()`). On Vercel serverless multi-instance traffic, Instance B does not see `reservedCustomerIds` held in Instance A's RAM (causing a `403 Customer ID must be reserved through /api/erp/customers/reserve-id first` error for non-Admin operators if `POST /api/erp/customers` lands on Instance B).
  - For `RECEIPT` and `INVOICE` numbers (`7236–7240`), uniqueness is safely enforced at Firestore commit time via `uniqueRefs` (`receipt_no`, `invoice_no`), but `allocateNext` itself mutates local `docSequence` state rather than running a distributed Firestore sequence increment inside the transaction.
- **Reproducible Evidence:** Direct inspection of `server/erpRoutes.ts:1209–1212, 1390–1400, 7236–7240`.
- **Root Cause:** `reservedCustomerIds` and `docSequence` increments rely on worker-local memory synced via periodic domain commits rather than per-allocation Firestore transactions.
- **Impact:** Non-Admin staff reserving a Customer ID before uploading a customer photo on Vercel serverless may hit `403` across warm/cold instances; simultaneous payment commits on two workers can generate the same next receipt sequence before `uniqueRefs` rejects the second request (`409`).
- **Required Safe Repair:** Persist `reservedCustomerIds` (with TTL) in Firestore (e.g., `sequences/reserved_customer_ids`) or allocate receipt/invoice/customer sequences inside a short Firestore `runTransaction` while retaining `uniqueRefs` guards.
- **Regression Test Required:** Reserve Customer ID on simulated Instance A -> call `POST /api/erp/customers` with `reservedCustomerId` as `STAFF` on Instance B -> assert `201` (and reject cross-operator reuse).
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-DATA-02` — Unscoped Application Permanent Delete & Unscoped Payment Posting (`AUTH-POT-03`)
- **Finding ID:** `FINDING-DATA-02`
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/erpRoutes.ts:6913–6985, 7147–7155`
- **Actual Code Behavior:**
  - `POST /api/erp/applications/:appNo/archive` (`6913`) checks `applications.EDIT` without `canAccessApplication(actor, application)`.
  - `DELETE /api/erp/applications/:appNo` (`6941`) checks `applications.DELETE` and blocks deletion if confirmed payments exist (`6948–6957`), **but** omits `canAccessApplication(actor, application)` and performs splice mutations (`6959–6972`) in RAM relying on `app.ts` post-response domain commit instead of an explicit `commitRecordRevisionsAtomic` / tombstone batch before response.
  - `POST /api/erp/payments` (`7147–7155`) checks `receipts.ADD` without verifying `canAccessApplication(actor, application)`.
- **Reproducible Evidence:** Direct inspection of `server/erpRoutes.ts:6913–6985, 7147–7155`.
- **Root Cause:** Missing `canAccessApplication` row-level check on three application-scoped mutators.
- **Impact:** Narrow `STAFF` users with `receipts.ADD` or `applications.EDIT` can attach payments or propose archival on unassigned/other-staff applications.
- **Required Safe Repair:** Enforce `canAccessApplication(actor, application)` (`403` on mismatch) on `/archive`, `DELETE /:appNo`, and `POST /payments`.
- **Regression Test Required:** `STAFF` without access attempting `POST /archive`, `DELETE /:appNo`, or `POST /payments` on another staff's application -> `403`.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-DATA-03` — Legacy Base64 Photographs, Customer Sanitization, & Storage Fail-Closed Handling
- **Finding ID:** `FINDING-DATA-03`
- **Severity:** `LOW` (Verified Control)
- **Exact File Path & Line Numbers:** `server/erpStore.ts:632–679`; `server/erpRoutes.ts:938–955, 1016–1060, 1262–1297, 9108–9427`; `frontend/services/customerPhotoStorage.ts:1–208`
- **Actual Code Behavior:**
  - `erpStore.sanitizePublicCustomer` (`632–679`) permits existing Base64 images (`allowLegacyBase64: true`) and never strips or alters stored Base64 data.
  - `GET /api/erp/customers?compact=true` (`erpRoutes.ts:938–955`) replaces inline Base64 `>512` bytes with `/api/erp/customers/:id/photo`, where `:id/photo` (`1030–1059`) decodes `data:image/*;base64,...` natively or streams from Firebase Storage via Admin SDK.
  - `POST /api/erp/customers` (`1277–1280`) blocks new inline Base64 uploads (`422`), enforcing `/api/erp/storage/upload` (`9108–9251`), which validates MIME + magic bytes, enforces path traversal checks, and returns `503 STORAGE_NOT_ENABLED` cleanly when Storage Admin is unavailable (`9188–9199`).
- **Reproducible Evidence:**
  - `tests/save_perf_01.test.ts` Subtest 1 (`6/6 PASS`): verifies 50KB Base64 `photoDownloadURL` preserved bit-for-bit across updates & Firestore commits.
  - `tests/firebase_storage_permanent_repair.test.ts` (**1/1 PASS**); `tests/perf02_app_performance.test.ts` (**3/3 PASS**).
- **Root Cause:** N/A (verified intact locally).
- **Impact:** Zero unintended mutation or deletion of existing customer photos locally; live GCS bucket CORS/rules/contents in `appmuncomputerorg` remain `NOT_TESTED`.
- **Required Safe Repair:** None locally; run owner-side Storage integrity check on Production bucket.
- **Regression Test Required:** Retain `save_perf_01.test.ts`, `firebase_storage_permanent_repair.test.ts`, and `perf02_app_performance.test.ts`.
- **Status:** `NOT_REPRODUCED` *(locally)* / `NOT_TESTED` *(live GCS bucket `appmuncomputerorg`)*

---

### `FINDING-DATA-04` — Ledgers, Financial Journals, Balances, & Encrypted Backup/Restore Safety
- **Finding ID:** `FINDING-DATA-04`
- **Severity:** `LOW` (Verified Control Locally)
- **Exact File Path & Line Numbers:** `server/finance/financeRoutes.ts:297–465`; `server/finance/financeStore.ts:209–325, 531–540`; `server/erpRoutes.ts:7180–7418`; `server/phase08/phase08Store.ts:1566–1820`; `server/backup/backupRoutes.ts:63–250`
- **Actual Code Behavior:**
  - Double-entry vouchers validate balanced debits == credits, enforce fiscal period locks (`Closed` / `Soft_Locked`), enforce Maker-Checker approval thresholds, and commit atomically via `commitRecordRevisionsAtomic` + `executeIdempotentMutation`.
  - Application & customer balance summaries compute net payables (`subtotal - discount`), subtract `Confirmed` payments, and block overpayment (`erpRoutes.ts:7215–7233`).
  - `phase08Store.executeRestore` requires Master Admin + recent step-up (`reauthenticatedUntil > now`), consumes a one-time preview under distributed restore lock, verifies backup checksum before creating a mandatory `PRE_RESTORE_SAFETY` backup, and rolls back all stores atomically on simulated mid-restore failure.
- **Reproducible Evidence:**
  - `tests/finance.test.ts` (**1/1 PASS**), `tests/erp.test.ts` (**16/16 PASS**), `tests/phase12_data_integrity.test.ts` (**7/7 PASS**), `tests/firebase_backup.test.ts` (**5/5 PASS**), `tests/phase12_backup_restore.test.ts` (**5/5 PASS**).
- **Root Cause:** N/A (verified locally).
- **Impact:** Data/ledger math and backup rollback verified locally in mock stores; live `appmuncomputerorg` production Firestore records, live GL balances, and live Cloud Run backup worker (`BACKUP_CLOUD_RUN_URL`) remain `NOT_TESTED`.
- **Required Safe Repair:** None locally (never touch live customer/ledger/photo data without owner approval).
- **Regression Test Required:** Retain all `finance`, `erp`, `phase12_*`, `firebase_backup`, and `save_perf_01` suites.
- **Status:** `NOT_REPRODUCED` *(locally)* / `NOT_TESTED` *(live Firestore & Cloud Run backup)*
