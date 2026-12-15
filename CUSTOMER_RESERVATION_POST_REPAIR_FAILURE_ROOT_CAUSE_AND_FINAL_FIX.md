# CUSTOMER RESERVATION POST-REPAIR FAILURE — ROOT CAUSE AND FINAL FIX

**Project:** MUN COMPUTER ERP (`muncomputer2019-hash/mun-computer-bms31`)  
**Scope:** Controlled Local Source-Code Fix & Verification Only  
**Environment Boundary:**  
- **LOCAL (AI Studio Sandbox / Local Repo):** Audited, repaired, compiled, linted, and tested against real Express HTTP servers + shared transactional `ReservationMockFirestore` test adapter.  
- **STAGING:** `NOT VERIFIED` (no staging URL or credentials in sandbox).  
- **PRODUCTION (`appmuncomputerorg` / Vercel Production / Live Cloud Firestore):** `NOT VERIFIED` (no Vercel CLI/Firebase Console access in sandbox; production env vars, rules, indexes, and remote GitHub origin untouched per `AGENTS.md`).

---

## 1. Previous Report Claims (`CUSTOMER_RESERVATION_FINAL_IMPLEMENTATION_REPORT.md`) vs. Actual Code Reality

| Previous Report Claim (`CUSTOMER_RESERVATION_FINAL_IMPLEMENTATION_REPORT.md`) | Actual Source Reality Found Before This Fix | Impact on User Failure |
|---|---|---|
| Claimed RAM sequence bottleneck fixed via durable idempotency & Firestore timeouts raised to `45,000ms` (`MAX_WRITE_RETRIES = 2`). | `server/erpRoutes.ts` still used process-local `reservedCustomerIds` (`Set`), `customerReservationIdempotencyMap` (`Map`), and RAM `p3.docSequence.allocateNext`. `server/firestoreRepo.ts` `resolveDomainsForApiPath` still matched `POST /api/erp/customers/reserve-id` under `/api/erp/` -> `['erp', 'phase08']`, causing `server/app.ts` `flushAndRespond` to block on full-domain `commitDomainsSequentially` (up to `45s * 3` retries) BEFORE responding while client `securityApi.ts` timed out at `25,000ms`. | Caused real timeouts on `POST /api/erp/customers/reserve-id` under slow Firestore / lock contention and lost reservations on serverless cold starts / multi-instance hops. |
| Claimed `POST /api/erp/customers/verify-reservation` repaired timeout recovery. | `frontend/services/erpApi.ts` had **zero** `verifyCustomerReservation` method, and `reserveCustomerId` / `createCustomer` did not forward caller `idempotencyKey` headers (so `securityApi.ts` auto-generated fresh random `ui-...` headers on each request). `CustomersCrmPage.tsx` never called `verify-reservation` and never rotated `idempotencyKeyRef.current` in `resetRegistrationForm()`. | Frontend could never recover a server-side reservation after timeout or lost response, and retried/new submissions could collide on keys or remain stuck. |
| Claimed duplicate override UI ambiguity fixed. | `frontend/pages/erp/CustomersCrmPage.tsx` classified errors via `if (msg.toLowerCase().includes('duplicate')) setDupOverridePrompt(msg)`. Because `securityApi.ts` timeout & network errors end with `"...before submitting again to avoid duplicates."`, EVERY timeout/network error matched `"duplicate"`. | Directly displayed `Authorized Override Reason (Manager/Admin Only)` on timeouts and network failures! |
| Claimed "ALL REQUIRED TESTS PASSED" & Verdict `A`. | No customer reservation post-repair test suite existed covering timeouts, lost responses, multi-instance concurrency, cold restarts, PII log hygiene, or RBAC override rejection. Furthermore, `assertRequiredAdminFirestoreWrite` in `server/firebaseAdminDb.ts` wrapped 4xx `HttpValidationError` (e.g., `409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`) as `503 FIRESTORE_WRITE_FAILED`. | False `PASS` claim masked broken recovery and incorrect HTTP 503 masking on idempotency payload mismatches. |

---

## 2. Exact Root Causes Identified & Fixed

### Root Cause 1 — Timeout on `POST /api/erp/customers/reserve-id` & Broken Recovery Chain
1. **Heavy Multi-Domain Flush Blocking Reserve Endpoint (`server/firestoreRepo.ts`)**: `resolveDomainsForApiPath` (`server/firestoreRepo.ts:6521`) returned `['erp', 'phase08']` for `POST /api/erp/customers/reserve-id` and `POST /api/erp/customers/verify-reservation`, forcing full `erp` + `phase08` coordinator commits on every reservation attempt (`commitDomainsSequentially` with `45,000ms` timeouts) exceeding the browser's `25,000ms` default `AbortController`.
2. **Non-Durable Reservation State & Stale 4xx Exception Wrapping (`server/erpRoutes.ts`, `server/firebaseAdminDb.ts`)**: `reserve-id`, `verify-reservation`, and `POST /api/erp/customers` checked RAM-only `Set`/`Map` instead of durable Firestore documents across instances; and `assertRequiredAdminFirestoreWrite` (`server/firebaseAdminDb.ts:846`) wrapped `409`/`403` `HttpValidationError` into `503 FIRESTORE_WRITE_FAILED`.
3. **Disconnected Frontend Recovery & Key Rotation (`frontend/services/erpApi.ts`, `frontend/services/customerFirestore.ts`, `frontend/pages/erp/CustomersCrmPage.tsx`)**: Frontend did not pass stable `Idempotency-Key` / `X-Correlation-Id` headers on `reserveCustomerId` / `createCustomer`, had no `verifyCustomerReservation` client call, lacked timeout recovery state, and failed to rotate `idempotencyKeyRef.current` in `resetRegistrationForm()`.

### Root Cause 2 — False `Authorized Override Reason (Manager/Admin Only)` Dialog
1. `securityApi.ts` formats timeout/network errors (`code: 'REQUEST_TIMEOUT' | 'NETWORK_ERROR'`, `commitStatus: 'UNCERTAIN'`) with guidance text containing `"to avoid duplicates"`.
2. `CustomersCrmPage.tsx` tested `msg.toLowerCase().includes('duplicate')` instead of structured HTTP status/error code, triggering `setDupOverridePrompt(...)` (which opens the Manager/Admin override prompt) on timeouts, network drops, HTTP 500/503, and generic errors.
3. Also `securityApi.ts` checked `payload.error?.code` only, whereas `server/erpRoutes.ts` `fail(...)` previously omitted `error.code` (`data: null`).

---

## 3. Changed Files, Key Functions, and Before/After Behavior

| File | Changed Symbols / Functions | Before | After |
|---|---|---|---|
| `server/firestoreRepo.ts` | `resolveDomainsForApiPath` (lines `6521`, `6594–6595`) | Treated `reserve-id` and `verify-reservation` as `['erp', 'phase08']` full-domain mutations. | Returns `[]` for `POST /api/erp/customers/reserve-id` and `POST /api/erp/customers/verify-reservation` so they use targeted atomic Firestore transactions without blocking on unrelated domain flushes. |
| `server/firebaseAdminDb.ts` | `assertRequiredAdminFirestoreWrite` (lines `846–918`) | Hardcoded `45,000ms` timeout / `2` retries and wrapped any thrown error into `503 FIRESTORE_WRITE_FAILED`. | Accepts optional `{ timeoutMs, maxRetries }`; preserves and rethrows 4xx application errors (`400–499`, e.g., `409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`, `403 FORBIDDEN_MIN_SEQUENCE`) without wrapping as 503. |
| `server/erpRoutes.ts` | `fail`, `HttpValidationError`, `safeAsyncHandler`, `resolveErpMutationTopics`, `POST /api/erp/customers/reserve-id`, `POST /api/erp/customers/verify-reservation`, `POST /api/erp/customers` (lines `132–245`, `276–378`, `1225–2365`) | RAM-only reservation `Set`/`Map`; no error `code` in responses; cross-instance Staff commits rejected if RAM lacked `reservedCustomerIds`; no structured reservation logs. | Emits structured `data.code` + `error.code`; performs single atomic `firestore.runTransaction` updating `sequences/docSequence`, `customerReservations/{id}`, and `customerReservationIdempotency/{resv_<sha256>}` with `{ timeoutMs: 25000, maxRetries: 1 }`; preserves sequence continuity from historical `erp_customers` docs; verifies & commits durably across instances/restarts; keeps reservation `RESERVED` if customer creation fails pre-commit; logs safe JSON `{ scope: 'CustomerReservation', correlationId, keyTag, ... }` with zero PII/secrets. |
| `frontend/services/securityApi.ts` | `securityRequest` error code extraction (lines `600–612`) | Only inspected `payload.error?.code`, falling back to `HTTP_<status>`. | Inspects `payload.error?.code` and `payload.data?.code` before `HTTP_<status>`. |
| `frontend/services/erpApi.ts` | `reserveCustomerId`, `verifyCustomerReservation`, `createCustomer` (lines `92–146`) | No `verifyCustomerReservation`; no `Idempotency-Key`/`X-Correlation-Id` option forwarding; hardcoded 25s timeout. | Adds `verifyCustomerReservation` (`15_000ms`), passes `Idempotency-Key` & `X-Correlation-Id` headers, and sets explicit `35_000ms` reservation/create timeouts. |
| `frontend/services/customerFirestore.ts` | `ensureFirestoreUniqueCustomerAllocation` (lines `163–198`) | Called `reserveCustomerId` without forwarding idempotency/correlation headers. | Accepts and forwards `{ idempotencyKey, correlationId }`. |
| `frontend/services/customerReservationRecovery.ts` *(new)* | `classifyCustomerRegistrationError`, `recoverCustomerReservationAfterUncertainError` (lines `1–187`) | Did not exist. | Strictly permits `'DUPLICATE_CONFLICT'` **only** for HTTP `409` with `DUPLICATE_CUSTOMER_CONFLICT`; routes `REQUEST_TIMEOUT`, `NETWORK_ERROR`, `commitStatus === 'UNCERTAIN'`, `503`, `504`, `FIRESTORE_TIMEOUT`, `IDEMPOTENCY_OPERATION_UNCERTAIN`, and `DUPLICATE_IDEMPOTENT_REQUEST` to `'UNCERTAIN_NEEDS_VERIFY'` and invokes `verify-reservation`. |
| `frontend/pages/erp/CustomersCrmPage.tsx` | `resetRegistrationForm`, `handleVerifyPendingReservation`, `handleRegisterCustomer`, recovery banner & modal state (lines `85–86`, `172–191`, `864`, `1127–1360`, `2503`, `2971`) | Matched `.includes('duplicate')` in error message; never called `verify-reservation`; didn't rotate `idempotencyKeyRef` on reset. | Uses `classifyCustomerRegistrationError` & `recoverCustomerReservationAfterUncertainError`; rotates `idempotencyKeyRef` on fresh registration opens/resets while keeping the exact key across retries & verification recovery; renders a dedicated Recovery UI banner completely separate from `dupOverridePrompt`. |
| `tests/customer_reservation_post_repair.test.ts` *(new)* | 14 end-to-end + behavioral tests | Did not exist. | Verifies all 14 required customer reservation, timeout, recovery, concurrency, restart, RBAC, sequence, and zero-PII log scenarios. |

---

## 4. Actual Test Execution Results (LOCAL Sandbox)

### A. Required 14-Test Suite — `npx tsx --test tests/customer_reservation_post_repair.test.ts`
**Result:** **14 / 14 PASSED, 0 FAILED** (`duration_ms: 61237.25`)

| # | Scenario | Status | Direct Observed Evidence |
|---|---|---|---|
| 1 | Normal customer registration | **PASS** | `reserve-id` returned `200`, `RESERVED`; `createCustomer` returned `201`, updated `customerReservations` & `erp_customers` in `ReservationMockFirestore`. |
| 2 | Slow Firestore response (`450ms+` tx delay) | **PASS** | `resolveDomainsForApiPath('POST', '/api/erp/customers/reserve-id')` returned `[]`; `reserveCustomerId` completed `200` cleanly (`>= 400ms` duration). |
| 3 | Browser timeout (`60ms`) while server finishes (`250ms`) | **PASS** | Client caught `SecurityApiError(code='REQUEST_TIMEOUT', commitStatus='UNCERTAIN')` with `"to avoid duplicates"`; classified as `UNCERTAIN_NEEDS_VERIFY` (not `DUPLICATE_CONFLICT`); server completed reservation; `verify-reservation` recovered `RESERVED` ID and saved customer with 1 total reservation doc. |
| 4 | Lost response after reserve & after customer commit | **PASS** | Simulated dropped socket after server commit on both `reserve-id` and `POST /api/erp/customers`; `verify-reservation` recovered `RESERVED` then `COMMITTED` record cleanly with zero extra IDs allocated. |
| 5 | Same-key retry with canonical formatting changes | **PASS** | Second `reserve-id` returned `200`, `replayed: true`, and exact same `customerId`. |
| 6 | Same-key retry with modified payload | **PASS** | Rejected with `409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`, classified as `PAYLOAD_CONFLICT`; total `customerReservations` stayed `1`. |
| 7 | Concurrent requests from separate server instances (`instA`, `instB`) | **PASS** | 4 concurrent requests across Staff A, Staff B, Admin, and Manager yielded 4 unique sequential `MCC-2026-27-*` IDs; Staff A reserved on `instA` and successfully committed (`201`) on `instB`. |
| 8 | Cold server restart + verification + failed create durability | **PASS** | `inst1` closed (RAM cleared); fresh `inst2` verified same `idempotencyKey` (`200`, `RESERVED`); `422` validation failure on create kept status `RESERVED`; valid retry committed `201` (`COMMITTED`). |
| 9 | Genuine duplicate customer | **PASS** | Duplicate mobile returned `409 DUPLICATE_CUSTOMER_CONFLICT`, classified as `DUPLICATE_CONFLICT`. |
| 10 | Timeout / network / 500 / 503 / 504 / stale wording never opens override | **PASS** | All 7 non-duplicate errors classified away from `DUPLICATE_CONFLICT`; verified `CustomersCrmPage.tsx` has zero `.includes('duplicate')`. |
| 11 | Unauthorized Staff duplicate override attempt | **PASS** | Staff without `customers.EDIT` rejected with `403 FORBIDDEN_DUPLICATE_OVERRIDE` on both `reserve-id` and `create`; customer count unchanged. |
| 12 | Authorized Manager & Admin duplicate override | **PASS** | Manager (`MC2627110002`) hit `409` then succeeded `200` + `201` with same key + `overrideDuplicateReason`; Admin (`MC2627110001`) also succeeded `200` + `201`. |
| 13 | Historical customer ID & sequence continuity | **PASS** | Seeded historical `MCC-<FY>-000250` in Firestore `erp_customers` without `sequences/docSequence`; next `reserve-id` allocated `MCC-<FY>-000251` / `MCR-<FY>-000251` and left historical record untouched. |
| 14 | Structured diagnostic logs & zero PII/secrets | **PASS** | Intercepted `console.info/warn/error`; confirmed structured `CustomerReservation` logs with `correlationId` and `0` occurrences of Aadhaar, PAN, mobile, full name, village, password, session cookie, CSRF token, or raw idempotency key. |

### B. Existing Regression & Login Lock Suites
Command:
`npx tsx --test tests/customer_crm_sync.test.ts tests/sl005_workflow_validation.test.ts tests/sl05_4_idempotency_hardening.test.ts tests/sl03_security_api_retry.test.ts tests/firebase_storage_permanent_repair.test.ts tests/login_ui_lock.test.ts`
- **Result:** **33 / 33 PASSED, 0 FAILED** (`tests 33, suites 1, pass 33, fail 0`, including `tests/login_ui_lock.test.ts` & 6 subtests in `tests/sl05_4_idempotency_hardening.test.ts`).

### C. Typecheck, Build & Lint Verification
- `npx tsc --noEmit`: **PASS** (exit code `0`, no output errors).
- `compile_applet`: **PASS** (`Build succeeded - the applet is compiled`).
- `lint_applet` (`$ tsc --noEmit`): **PASS** (`Linting completed successfully`).

---

## 5. Blocked / Non-Executable Environment Checks (Honest Reporting)

| Check | Status | Cause |
|---|---|---|
| Live Production Cloud Firestore & Vercel (`appmuncomputerorg`) Reservation E2E | `BLOCKED / NOT VERIFIED` | Sandbox has no Vercel CLI session, Firebase service account credentials, or production deployment/push authority (`AGENTS.md` Gate 3). Mock transactional adapter (`ReservationMockFirestore`) exercised real code paths locally. |
| Real Browser DOM Click-Through against Deployed Bundle | `NOT VERIFIED` | Frontend classification & recovery logic verified via imported TypeScript services (`customerReservationRecovery.ts`, `erpApi.ts`, `securityApi.ts`) + AST/source assertion against `CustomersCrmPage.tsx`; live browser click-through against production requires owner preview/staging verification after explicit deploy approval. |

---

## 6. Data Preservation & Repository Change Hygiene
- **Zero Unauthorized Mutations:** Canonical login lock files (`AGENTS.md`, `docs/LOGIN-DESIGN-LOCK.md`, `frontend/pages/LoginPage.tsx`, `frontend/css/login-lock.css`, `frontend/components/BrandLogo.tsx`, `frontend/assets/brand.ts`, `frontend/App.tsx`, `tests/login_ui_lock.test.ts`) were **not modified** and `tests/login_ui_lock.test.ts` **PASSED**.
- **Customer Data & Sequence Continuity:** No existing customer documents, Base64 photos, TOTP secrets, `firestore.rules`, `storage.rules`, or `VITE_FIREBASE_*` settings were modified. Historical `MCC-YYYY-YY-NNNNNN` / `MCR-YYYY-YY-NNNNNN` format and existing max-sequence continuity are strictly enforced.
- **Workspace Version Control Note:** `.git` directory does not exist in `/app/applet` (snapshot history exists only under `.backups/`), so `git diff` is unavailable locally in this sandbox; exact modified files are listed in Section 3.

---

## 7. Final Verdict

**B. LOCAL REPAIR IMPLEMENTED AND VERIFIED AGAINST TEST HARNESS; LIVE PRODUCTION REQUIRES OWNER DEPLOY APPROVAL & PRODUCTION VERIFICATION.**

*(All 14 required local customer-reservation tests, all 33 regression/security/login-lock tests, `tsc --noEmit`, `compile_applet`, and `lint_applet` pass locally after the final code edit; production Vercel/Cloud Firestore behavior remains `NOT VERIFIED` pending explicit owner deployment.)*
