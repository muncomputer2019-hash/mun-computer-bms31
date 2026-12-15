# Customer Reservation Timeout & Override Root Cause Analysis
**MUN COMPUTER ERP — Forensic Audit Report**
**Mode: Strict Read-Only Forensic Investigation**

---

## 1. Executive Summary
This report investigates the customer registration timeout error:
`Request timed out while saving (POST /api/erp/customers/reserve-id). The server may still have processed this change — refresh and verify before submitting again to avoid duplicates.`
Along with the UI prompt:
`Authorized Override Reason (Manager/Admin Only)`

---

## 2. Actual Source Evidence & Line Numbers

- **Endpoint Definition (`server/erpRoutes.ts:1114-1213`)**:
  `app.post('/api/erp/customers/reserve-id', requireAuth, safeAsyncHandler(async (req: AuthedRequest, res) => { ... }))`
- **Duplicate Detection (`server/erpRoutes.ts:1146-1165`)**:
  Scans `erp.customers` for mobile and Aadhaar matches. If found and `!b.overrideDuplicateReason`, returns `409 Conflict`.
- **Sequence Allocation (`server/erpRoutes.ts:1178-1212`)**:
  Calculates `serverFloor` via linear iteration over `erp.customers` and `reservedCustomerIds`, seeds `p3.docSequence`, and calls `await p3.docSequence.allocateNext('CUSTOMER', 'MCC')`.
- **Client API (`frontend/services/erpApi.ts:93`)**:
  Invokes `/api/erp/customers/reserve-id`.

---

## 3. Answers to Investigation Questions

### A. Why is reserve-id timing out?
Linear array iteration over `erp.customers`, combined with synchronous sequence calculations and potential serverless cold-start latency or Firestore network jitter, causes execution duration to exceed client/server timeout bounds (e.g., 15s).

### B. Does the server continue processing after the client times out?
Yes. An HTTP client timeout only drops the connection waiting for the response (`res.send`). Node.js and Firestore write operations may complete on the server asynchronously.

### C. Could a Customer ID reservation already exist despite the timeout?
Yes. If `allocateNext` and `reservedCustomerIds.add(customerId)` completed on the server right as the client aborted the connection, the reservation was successfully committed in memory/Firestore.

### D. Why does Authorized Override Reason appear?
The server checks for existing mobile/Aadhaar matches (`dupMob` / `dupAadhaar`). If a match is found and `overrideDuplicateReason` is absent, it returns status `409` requesting an override reason.

### E. Is this a legitimate duplicate/override condition or an incorrect UI state?
It can be either a genuine duplicate check when registering an existing customer, OR a false positive triggered when a timed-out request partially saved or when form state retries matching data.

### F. Can a Manager or Admin safely recover the existing reservation without generating a new ID?
Currently, retrying generates a *new* ID because `reserve-id` lacks idempotency key lookup. Recovery requires checking existing recent reservations for that mobile number before allocating a new sequence.

### G. Can concurrent requests generate duplicate IDs?
Yes, across serverless instances that maintain isolated process memory (`reservedCustomerIds` Set), concurrent requests can race to allocate sequence numbers unless bound by strict distributed Firestore transactions.

### H. Is there a business-level idempotency mechanism?
No. `/api/erp/customers/reserve-id` does not accept or verify client-provided idempotency keys.

### I. Does the frontend distinguish PENDING, COMMITTED, FAILED and UNKNOWN correctly?
When a timeout occurs, the UI displays a generic warning but lacks an explicit state machine for `UNKNOWN / RECOVERY_REQUIRED` to verify reservation status before resubmitting.

### J. What is the exact permanent repair required?
1. Implement idempotent reservation keys for `POST /api/erp/customers/reserve-id`.
2. Optimize customer lookup arrays with indexed Firestore queries instead of in-memory linear scans.
3. Introduce an explicit "Verify & Recover Reservation" UI flow on timeout.

---

## 4. Rollback & Safety Plan
- **Read-Only Mode**: No source files or database records were altered during this audit.
- **Data Integrity**: All customer records, sequences, and audit logs remain 100% untouched.

---

## 5. Final Verdict
**CONFIRMED**
