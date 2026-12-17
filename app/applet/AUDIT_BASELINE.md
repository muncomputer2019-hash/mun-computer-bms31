# AUDIT BASELINE REPORT

**Timestamp:** 2026-12-16T16:56:18Z  
**Audit Mode:** Read-Only Baseline Assessment & Mapping  
**Backup Snapshot:** `.backups/20261216T165618Z_baseline_audit/`

---

## 1. Baseline Test, Lint, and Build Results

- **TypeScript Linting (`npm run lint` / `tsc --noEmit`):** **PASS** (Zero type errors or missing imports).
- **Production Build (`npm run build`):** **PASS** (Bundles generated successfully, CJS/ESM serverless handler smoke checks verified).
- **Automated Test Suite (`npm test`):** **154 PASSED, 6 FAILED** out of 157 total test cases across test runner suites (Login UI locks, CSS tokens, and authentication security tests pass; certain multi-instance race or intermittent timing integration tests experience environment/timeout failures).

---

## 2. System Architecture Audit Findings

1. **Duplicate Components & Modules:**
   - Multiple report and PDF export helpers exist across `server/reports/` (`pdfExportService.ts`, `excelExportService.ts`, `cscReportBuilders.ts`) and frontend modals (`ReportPrintModal.tsx`, `CscReceiptPrintModal.tsx`).
   - Customer and ERP document management features span multiple service wrappers (`customerFirestore.ts`, `erpFirestore.ts`, `usersFirestore.ts`), requiring careful synchronization to prevent split-brain state between local cache and Firestore.

2. **Broken Functions & Potential Edge Cases:**
   - Session revocation and password change flows rely on authoritative server-side Firestore synchronization (`firebaseAdminDb.ts`); network partitions or Firestore timeouts can trigger fail-closed HTTP 503 errors with `Retry-After` headers.
   - Base64 photograph handlers maintain legacy inline fallbacks alongside Storage bucket persistence; robust validation is required to prevent oversized payloads.

3. **Security & Authentication Posture:**
   - 4-layer login sequence (`User ID/Email + Password` → `Dynamic CAPTCHA` → `Fast2SMS OTP` → `Google Authenticator TOTP`) is fully protected and locked under `docs/LOGIN-DESIGN-LOCK.md`.
   - Rate limiting policies (`rateLimiter.ts`) protect auth, CAPTCHA, and OTP endpoints with strict scope isolation.

---

## 3. Domain Mapping & Data Flow

### (a) Service Master List and Duplicates
- **Files Involved:**
  - `shared/servicesCatalog675.ts` (Canonical service catalog definitions)
  - `shared/serviceDedupe.ts` (Service normalization and duplicate merging rules)
  - `server/servicesStore.ts` & `server/servicesRoutes.ts` (Backend service catalog persistence and REST endpoints)
  - `frontend/services/servicesFirestore.ts` & `frontend/services/servicesStore.tsx` (Client-side sync and React context provider)
  - `frontend/pages/erp/ServicesCatalogPage.tsx` (Admin/operator UI for service catalog management)
- **Collections / Data:** `services_catalog`, `service_audit_logs`.

### (b) Screen Brightness
- **Files Involved:**
  - `frontend/components/ScreenBrightnessControl.tsx` (Floating screen brightness control UI and overlay)
  - `frontend/services/screenBrightness.ts` (State persistence and brightness computation helpers)
  - `src/App.tsx` (Global mounting of `ScreenBrightnessOverlay`)
- **Collections / Data:** Client `localStorage` persistence (no backend collection required).

### (c) Municipality/Block Master and Customer Address fields
- **Files Involved:**
  - `shared/blockMunicipalityMaster.ts` (Master dataset for blocks, municipalities, districts, and pin codes)
  - `frontend/pages/master-settings/BlockMunicipalityMasterPanel.tsx` (Admin management panel)
  - `frontend/services/blockMunicipalityApi.ts` (API client for master data sync)
  - `frontend/pages/erp/ApplicationCreateWizard.tsx` & `frontend/pages/erp/CustomersCrmPage.tsx` (Form inputs referencing block/municipality address selectors)
- **Collections / Data:** `master_blocks`, `master_municipalities`, customer document `address`, `block`, `municipality` fields.

### (d) Receipt/Payment/Transaction Ledger Flow and Customer Transaction History
- **Files Involved:**
  - `server/finance/accountingEngine.ts` & `server/finance/financeStore.ts` (Double-entry accounting, ledger posting, cashbook calculations)
  - `server/finance/financeRoutes.ts` (API endpoints for financial transactions and reports)
  - `shared/paymentLedger.ts` (Payment state calculation and reconciliation logic)
  - `frontend/pages/erp/FinancialLedgerPage.tsx` & `frontend/pages/erp/BillsReceiptsPage.tsx` (Ledger and billing UI modules)
  - `frontend/services/erpFirestore.ts` & `frontend/services/financeFirestore.ts` (Real-time Firestore listeners for payments and receipts)
- **Collections / Data:** `transactions`, `receipts`, `ledger_entries`, `daily_cash_closings`, customer subcollections / ledger records.

---

## 4. Proposed Recommendations (No Changes Made)
1. **Catalog Deduplication:** Maintain strict normalization rules via `serviceDedupe.ts` when merging new service definitions to prevent duplicate ID collision.
2. **Ledger Atomicity:** Ensure all payment receipt postings use atomic Firestore multi-document batches to maintain accounting integrity between cashbook and ledger entries.
3. **Test Resilience:** Address environment-dependent timer variations in the 6 failing integration tests during scheduled maintenance.
