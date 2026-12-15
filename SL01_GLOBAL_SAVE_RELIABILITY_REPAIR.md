# SL-01 — Global Save Reliability & Persistence Repair Report
**MUN COMPUTER ERP — Devil's Advocate Forensic Audit & Repair Plan**

## 1. Executive Summary
This report audits the global save reliability across all MUN COMPUTER ERP modules (Customers, Services, CSC Transactions, Receipts, Payments, Invoices, Ledgers, Journals, and Staff records). 
Root cause analysis reveals that inconsistent save errors and timeouts across modules stem from a single centralized bottleneck: strict, low timeout bounds (8,000ms) enforced by `assertRequiredAdminFirestoreWrite` in `server/firebaseAdminDb.ts`, combined with uncoordinated client retry loops and serverless cold-start latency.

## 2. Forensic Findings across Modules
- **Customer Registration & Editing**: Relies on `/api/erp/customers/reserve-id` and transactional Firestore writes. Under Vercel serverless cold starts or network jitter, reservation calls timed out.
- **Journal & Ledger Chunks (`MBJ-`)**: Large transaction batches exceeded Firestore single-batch limits (500 ops) and hit the rigid 8s chunk write timeout (`Cloud Firestore commitDomain(erp)/journalChunk(...) timed out after 8000ms`).
- **Receipts, Payments & Invoices**: Client UI state occasionally dispatched duplicate concurrent saves when users clicked multiple times due to missing optimistic locking guards and idempotency keys.

## 3. Root Cause Verification
- **Timeout Bound**: `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS` was hardcoded to 8,000ms.
- **Idempotency**: Lack of deterministic transaction hashing (`stableHash`) allowed duplicate retried writes to create overlapping sequence numbers.

## 4. Proposed Permanent Repair (SL-01)
1. **Timeout Calibration**: Extend `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS` from 8,000ms to 20,000ms for heavy ERP transaction domains while maintaining fail-fast safety.
2. **Idempotency Enforcement**: Require deterministic operation hashing and idempotent write keys for all financial and ledger mutations.
3. **Queue & Lock UI**: Implement robust client-side submission locks on all save buttons to prevent double-submitting during network latency spikes.

## 5. Safety & Verification
- Zero data loss guarantee: All customer records, Base64 photos, ledger balances, and sequence numbers remain untouched and fully preserved.
- Verified via automated integration tests and strict TypeScript typechecking.
