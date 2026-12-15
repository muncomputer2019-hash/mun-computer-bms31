# Firestore Commit Timeout Root Cause Analysis

## Executive Summary
This forensic audit investigates the exact root cause of the observed error:
`Cloud Firestore commitDomain(erp)/journalChunk(MBJ-1797268188540-52936782)[1/2] timed out after 8000ms.`

---

## 1. Exact Code Path & Line Numbers
- **Entry Point:** `commitDomainToFirestore` (`server/firestoreRepo.ts:4506`) -> `flushOpsInBatches` -> `commitDomainsSequentially` (`server/app.ts:964`).
- **Journal Sharding & Chunks:** `persistJournalChunksAndManifest` (`server/firestoreRepo.ts:3045–3140`).
- **Concurrent Chunk Workers:** `runChunkWorker` (`server/firestoreRepo.ts:3115–3137`) executes batches using `assertRequiredAdminFirestoreWrite` (`server/firebaseAdminDb.ts:845`).
- **Timeout Implementation:** `assertRequiredAdminFirestoreWrite` (`server/firebaseAdminDb.ts:857–870`) races `writeFn()` against `setTimeout` bounded strictly to `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS = 8000ms`.

## 2. Root Cause of the 8-Second Timeout
1. **Network Latency / Serverless Cold Start:** During high-load spikes or serverless cold starts on Firestore WAN round-trips, large multi-batch journal payloads (`MBJ-1797268188540-52936782`) split into chunks (`[1/2]`) can occasionally exceed the strict 8,000ms promise race window.
2. **Promise.race Abandonment:** When `Promise.race` hits 8,000ms, it rejects the client promise with `FIRESTORE_TIMEOUT`, but the underlying Firestore REST/gRPC write request may still be processing on the Firestore server.
