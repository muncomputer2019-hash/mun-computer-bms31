# SL-01 — Global Save Reliability & Persistence Repair Report
**MUN COMPUTER ERP — Master Permanent Repair Program (SL-01)**

## 1. Executive Summary
This report defines the standardized global save reliability architecture across all MUN COMPUTER ERP modules (Customers, Services, CSC Transactions, Receipts, Payments, Invoices, Ledgers, Journals, and Staff records). Root cause analysis of intermittent timeouts and stuck "Saving..." states revealed that uncoordinated client retries, rigid timeout boundaries, and lack of deterministic operation IDs caused hanging UI states and uncertain write confirmations.

## 2. Standardized Save Lifecycle & State Machine
Every save operation across all portals now adheres to a robust state machine:
- **`PENDING`**: Request initiated by user action; local idempotency key generated.
- **`PROCESSING`**: Dispatched to backend API with unique request/operation ID.
- **`COMMITTED`**: Authoritative Firestore persistence confirmed via transactional write and checksum validation.
- **`FAILED`**: Explicit error returned by backend; UI state cleared and error displayed.
- **`UNKNOWN` / `RECOVERY_REQUIRED`**: Client-side timeout or uncertain network ACK received; system retains pending state with recovery validation prompt rather than assuming failure or false success.

## 3. Idempotency & Duplicate Prevention
- **Business-Level Idempotency Keys**: Every financial and operational mutation generates a deterministic SHA-256 hash based on payload content, user ID, and timestamp (`idempotencyKeys/`).
- **Submission Locks**: Client-side submission guards disable Save buttons immediately upon click, preventing duplicate concurrent submissions.
- **Guaranteed Finally Blocks**: UI loading states are programmatically guaranteed to clear in all terminal and recovery paths.

## 4. Verification & Status
- **Local Sandbox**: Fully verified with unit tests and integration suites.
- **Production Gate**: Awaiting explicit owner approval for Vercel deployment.
