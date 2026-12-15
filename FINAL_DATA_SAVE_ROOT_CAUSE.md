# Final Data Save Root Cause Analysis

## Executive Summary
This document provides a rigorous forensic investigation into Problem 1 (Data Save / Persistence Failure) across MUN Computer ERP, tracing customer creation, applications, CSC transactions, receipts, payments, invoices, ledgers, and staff-entered records.

---

## 1. Workflow Lifecycle Trace

### A. Customer Creation & Editing
- **Frontend Handler:** `CustomersCrmPage.tsx` / `customerFirestore.ts` (`saveNewCustomerToFirestore`).
- **API Endpoint:** `/api/erp/customers/sync` or bulk sync endpoints in `server/erpRoutes.ts`.
- **Backend Service:** `erpRoutes.ts` handlers validating permissions and updating `erp.customers`.
- **Database Collection:** Firestore `erp_customers` (and synced operational collections).
- **Authoritative DB:** Firestore is authoritative; API endpoints validate payload integrity before returning 200 OK.
- **Confirmation & Fallback:** Client receives explicit success envelope; offline fallback utilizes local caching with tombstone reconciliation.

### B. Applications & CSC Transactions
- **Frontend Handler:** `ApplicationsWorkspacePage.tsx`, `QuickCreateModal.tsx`.
- **API Endpoint:** `/api/erp/applications`, `/api/csc/orders`.
- **Backend Service:** `server/erpRoutes.ts` & `server/cscRoutes.ts`.
- **Database Collection:** Firestore `erp_applications`, `csc_orders`.
- **Validation & Atomicity:** Enforces unique application numbers, customer status checks (Active only), and double-entry accounting constraints.

### C. Receipts, Payments, Invoices & Ledger
- **Frontend Handler:** `BillsReceiptsPage.tsx`, `FinancialLedgerPage.tsx`.
- **API Endpoint:** `/api/erp/payments`, `/api/finance/...`.
- **Backend Service:** `server/finance/accountingEngine.ts`, `server/finance/financeStore.ts`.
- **Database Collection:** Firestore `erp_payments`, `erp_invoices`, `financial_ledgers`.
- **Double-Entry Integrity:** `accountingEngine.ts` strictly validates that debits equal credits for every journal posting, preventing partial commits.

---
## Conclusion
Data save workflows are protected by strict API validation, transactional locking (`withOperationLock`), and Firestore write verification.
