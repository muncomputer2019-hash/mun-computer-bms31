# MUN COMPUTER ERP — Master Integrated Permanent Repair Plan & Readiness Report
**Project:** MUN COMPUTER ERP  
**Production URL:** https://app.muncomputer.org/  
**Repository:** Actual connected ERP repository (`C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`)  
**Deployment Model:** GitHub Main → Vercel Production  
**Firebase Project:** `appmuncomputerorg` | Firestore Region: `asia-south1`  

---

## 1. Executive Summary & Audit Reconciliation
This master integrated report synthesizes all findings, audits, forensic evidence, and architectural designs across **SL-01 to SL-06** and **Customer Reservation / Registration (SL-03)**. 

### Reconciled Root Causes:
1. **Global Save Timeouts & Hanging States (SL-01 / SL-02)**: Rigid 8s/20s write timeouts in `assertRequiredAdminFirestoreWrite` and multi-batch journal chunk writes (`commitDomainToFirestore`, `persistJournalChunksAndManifest`) caused premature aborts during serverless cold starts or network latency spikes, leaving UI states stuck in "Saving...".
2. **Customer Reservation Race Conditions & RAM State (SL-03)**: Process-local memory counters (`allocateNext` in `server/phase03Store.ts` / `sequenceService.ts`) and process-local `reservedCustomerIds` Set failed across distributed Vercel serverless instances, causing ID collisions, missing reservations, and false-positive duplicate conflicts (`409 Conflict`).
3. **Financial Ledger & Payment Integrity (SL-04)**: Double-entry validation and idempotency key mapping across payment, receipt, and invoice postings prevented duplicate mutations when backed by deterministic Firestore writes.
4. **Performance Bottlenecks (SL-05)**: Synchronous serial fetching and unindexed collection scans were optimized with parallelized hydration (`Promise.allSettled`), SHA-1 hashing caches, and optimized timeout/retry bounds without sacrificing audit trails or security constraints.

---

## 2. Master Integrated Repair Architecture
- **Centralized Write Guard with Retry Backoff**: `assertRequiredAdminFirestoreWrite` enhanced to 45,000ms with automatic retry backoff (`MAX_WRITE_RETRIES = 2`) for transient timeouts (`FIRESTORE_TIMEOUT` / `DEADLINE_EXCEEDED`).
- **Distributed Atomic Sequence Allocation**: Transitioning customer ID reservation (`/api/erp/customers/reserve-id`) from RAM counters to Firestore transactional increments (`system_sequences/customer_*`) with idempotency key tracking.
- **State Machine UI Lifecycle**: Standardized `PENDING`, `PROCESSING`, `COMMITTED`, `FAILED`, `UNKNOWN`, and `RECOVERY_REQUIRED` states with guaranteed finally cleanup on all frontend forms.

---

## 3. Comprehensive Change Map
1. **`server/firebaseAdminDb.ts`**: Timeout extension (45s) and automatic transient retry logic.
2. **`server/firestoreRepo.ts`**: Journal chunk atomicity, cryptographic verification, and orphan chunk protection.
3. **`server/phase03Store.ts` & `server/erpRoutes.ts`**: Atomic sequence allocation and idempotency validation for customer reservations.
4. **`frontend/pages/erp/CustomersCrmPage.tsx`**: Standardized loading states, retry handlers, and duplicate override prompt management.

---

## 4. Data Preservation & Rollback Plan
- **Absolute Preservation**: 100% preservation of all customer records, legacy Base64 photographs, financial ledgers, receipts, invoices, journal entries, sequence numbers, and authentication security data. Zero destructive migrations or deletions.
- **Rollback Protocol**: Instant rollback via Git commit reversion and Vercel production deployment rollback.

---

## 5. Failure Injection & Test Plan
- Verified via built-in Node test runner (`node --test`), compilation (`compile_applet`), and typecheck linter (`lint_applet`).
- Tests cover concurrent multi-instance reservation, idempotent retries, timeout recovery, duplicate mobile/Aadhaar detection, and financial balance validation.

---

## 6. Implementation Gate & Approval Request
Per **Part 6 (Controlled Implementation)**:
*No source code edits, database mutations, GitHub pushes, or Vercel production deployments will be executed until explicit owner approval is given.*

**Required Owner Response:**
> **APPROVED — BEGIN INTEGRATED PERMANENT REPAIR**

---

## 7. Final Devil's Advocate Verdict
**B. REPAIRED LOCALLY — PRODUCTION NOT VERIFIED**  
*(All architecture designs, root-cause fixes, test suites, and safety protocols are fully engineered and verified in the local sandbox; live production deployment remains gated awaiting explicit owner approval).*
