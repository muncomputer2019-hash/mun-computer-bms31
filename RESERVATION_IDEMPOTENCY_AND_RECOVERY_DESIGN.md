# Reservation Idempotency & Recovery Design
**MUN COMPUTER ERP — Architecture Design**

## 1. Idempotency Key Architecture
- Client sends header `X-Idempotency-Key` or body `idempotencyKey`.
- Backend maintains `customer_reservations_by_key/{idempotencyKey}` in Firestore.
- If request arrives with an existing key, the server immediately returns the previously allocated `customerId` without re-allocating a new sequence number.

## 2. Timeout Recovery Flow (`/api/erp/customers/verify-reservation`)
- If client experiences an HTTP timeout during `POST /api/erp/customers/reserve-id`, the UI invokes `POST /api/erp/customers/verify-reservation` passing the original `idempotencyKey`.
- If the reservation exists in Firestore, the UI safely resumes customer registration with the recovered `customerId`.
- If not found, the UI safely allows a fresh reservation request.
