# Customer Reservation Permanent Repair Design
**MUN COMPUTER ERP — Architecture Design**
**Mode: Strict Read-Only Design Phase**

## 1. Objective
Design a durable, distributed, and cross-instance safe Customer ID Reservation and Registration architecture that eliminates memory-only state races (`reservedCustomerIds` Set and process-local `allocateNext`), supports client-side idempotency keys, and provides robust recovery after timeouts.

## 2. Architectural Principles
1. **Durable State Storage**: Move customer sequence counters and active reservations from process RAM into Firestore documents (`system_sequences/customer` and `customer_reservations/{reservationId}`).
2. **Atomic Firestore Transactions**: Utilize Firestore transactions (`runTransaction`) to read, increment, and record sequence numbers atomically, preventing duplicate ID allocation across Vercel serverless instances.
3. **Idempotency Keys**: Require a client-supplied `idempotencyKey` (UUID) for `POST /api/erp/customers/reserve-id`. Repeated identical requests return the exact same reserved customer ID without incrementing sequence counters.
4. **Recovery & Verification**: Allow clients or Admin/Manager operators to query existing reservations by `idempotencyKey` or mobile number on timeout.

## 3. Core Workflow
1. Client generates UUID `idempotencyKey` and sends POST request to `/api/erp/customers/reserve-id`.
2. Backend checks `customer_reservations` collection for existing `idempotencyKey`. If found and active, returns the existing `customerId`.
3. If not found, executes Firestore transaction:
   - Reads current counter for `MCC-{FY}`.
   - Increments counter.
   - Writes reservation record to `customer_reservations/{customerId}` and `customer_reservations_by_key/{idempotencyKey}`.
4. Returns `{ customerId, referenceNo }` to client.
