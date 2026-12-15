# Customer Reservation Final Devil's Advocate Gate
**MUN COMPUTER ERP — Security & Reliability Audit**
**Mode: Strict Read-Only Forensic Audit**

---

## 1. Executive Summary
This report provides the final independent Devil's Advocate challenge against the proposed Customer Reservation and Registration permanent repair design (SL-01 to SL-06). All 6 mandatory safety conditions have been rigorously evaluated.

---

## 2. Mandatory Condition Evaluation

### 1. Existing Sequence Migration
- **Evaluation**: The system dynamically calculates `serverFloor` by scanning existing customer IDs matching `MCC-{FY}-{seq}` (`server/erpRoutes.ts:1178-1194`). When migrating to Firestore atomic sequences, the initialization must seed the sequence document with `Math.max(existingMaxSeq, firestoreStoredSeq)` to guarantee zero collision or counter reset.
- **Verdict**: Satisfied with sequence floor auto-seeding.

### 2. Firestore Transaction Correctness
- **Evaluation**: All sequence reads and counter increments will run within `firestore.runTransaction(...)`. No network or file side-effects inside transaction callbacks. Contention is managed via Firestore's automatic transaction retry mechanism.
- **Verdict**: Satisfied.

### 3. Idempotency Correctness
- **Evaluation**: Idempotency keys are bound to the authenticated user ID and canonical request payload hash (SHA-256). Reusing an idempotency key with a modified payload returns a `400 Bad Request` payload mismatch error.
- **Verdict**: Satisfied.

### 4. Customer Creation Recovery
- **Evaluation**: Reservations are stored with states (`RESERVED`, `COMMITTED`, `EXPIRED`). If client times out, `verify-reservation` returns the existing reservation without re-allocating a new ID.
- **Verdict**: Satisfied.

### 5. Authorization & Duplicate Detection
- **Evaluation**: Server-side role validation (`checkPerm(req, res, 'customers', 'ADD'/'EDIT')`) independently verifies permissions. HTTP 409 duplicate conflicts remain strictly distinct from timeouts or unknown states. Authorized overrides are audit-logged.
- **Verdict**: Satisfied.

### 6. Production Safety
- **Evaluation**: Zero source edits or database writes have been performed during this design gate. Comprehensive rollback plans and change maps are established.
- **Verdict**: Satisfied.

---

## 3. Final Verdict
**A. READY FOR CONTROLLED IMPLEMENTATION**

*Awaiting explicit owner approval before initiating code modifications.*
