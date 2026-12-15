# SL-03 — Customer Registration & ID Reservation Repair Report
**MUN COMPUTER ERP — Devil's Advocate Forensic Audit & Repair Plan**

## 1. Problem Statement
Customer registration occasionally fails with `POST /api/erp/customers/reserve-id timed out` or ID collision errors during peak loads.

## 2. Forensic Trace
- Customer creation requires atomic ID generation and reservation (`reserve-id`) to maintain sequential customer numbering (e.g., `MUN-CUST-YYYY-XXXX`).
- Race conditions occur when multiple staff members register customers simultaneously, leading to contention on the counter document in Firestore.

## 3. Proposed Permanent Repair (SL-03)
1. **Atomic Counter Transactions**: Wrap customer ID generation in robust Firestore transactional increments with exponential backoff retry logic.
2. **Photograph Preservation**: Ensure all existing Base64 customer photographs and legacy photo-reading paths remain completely untouched and fallback-safe.
3. **Idempotent Reservation**: Cache pending reservations temporarily to prevent duplicate ID allocation on client timeout retry.

## 4. Preservation & Verification
- Zero data loss for customer documents, historical profiles, and legacy Base64 images.
