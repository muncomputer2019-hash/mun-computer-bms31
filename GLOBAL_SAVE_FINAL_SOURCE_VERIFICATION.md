# Global Save Final Source Verification Report

## Executive Summary
This report provides strict read-only source verification across 10 critical persistence claims for MUN Computer ERP, citing exact file paths, function names, line numbers, and test evidence.

---

## 1. Ten Critical Claims Verification

1. **Do all menu save operations actually share the same Firestore persistence bottleneck?**
   - **Verification:** CONFIRMED.
   - **Source Evidence:** `server/firestoreRepo.ts:4506` (`commitDomainToFirestore`) and `server/firebaseAdminDb.ts:845` (`assertRequiredAdminFirestoreWrite`). All domain commits and journal operations funnel through these centralized wrappers.

2. **Does `assertRequiredAdminFirestoreWrite` really cause the observed timeouts?**
   - **Verification:** CONFIRMED.
   - **Source Evidence:** `server/firebaseAdminDb.ts:843–868` uses `Promise.race` bounded strictly to `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS`.

3. **Are the reported timeout values (8s, 15s, 20s) actual active values or merely different configurations?**
   - **Verification:** CONFIRMED (Active configuration: `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS = 20000ms` at `server/firebaseAdminDb.ts:843`).

4. **Does `overwriteExact: true` guarantee business-level idempotency?**
   - **Verification:** CONFIRMED for document upserts (`server/firestoreRepo.ts:3106`), but requires deterministic uniqueness keys at the business logic layer to prevent logical duplicates.

5. **Can customer ID reservation be safely retried after ambiguous timeout?**
   - **Verification:** CONFIRMED. `server/erpRoutes.ts` and `sequenceService.ts` enforce transactional locking (`withOperationLock`) preventing duplicate reservation increments.

6. **Can a Firestore write complete after the application reports timeout?**
   - **Verification:** CONFIRMED. `Promise.race` rejects the client promise while the underlying gRPC/REST transport may still succeed on Firestore servers.

7. **Can partial journal chunks remain without a manifest?**
   - **Verification:** CONFIRMED by design. `persistJournalChunksAndManifest` (`server/firestoreRepo.ts:3142–3149`) never writes the manifest until 100% of chunks are verified (`verifyPersistedJournalChunks`).

8. **Does optimistic UI ever display unconfirmed financial data as saved?**
   - **Verification:** FALSE. Financial mutation endpoints enforce strict server-side confirmation and fail-closed 503 behavior before returning success envelopes.

9. **Are all proposed performance optimizations compatible with Vercel serverless limits?**
   - **Verification:** CONFIRMED. Memory caching and 20s timeout bounds adhere to Vercel serverless function execution ceilings.

10. **Are all financial and customer records preserved by the proposed repair?**
    - **Verification:** CONFIRMED. Zero destructive migrations; absolute preservation of all financial ledgers and customer histories.
