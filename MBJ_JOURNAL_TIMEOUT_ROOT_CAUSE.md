# MBJ Journal Timeout Root Cause Analysis

## Executive Summary
This audit investigates the root cause of the specific error:
`Cloud Firestore commitDomain(erp)/journalChunk(MBJ-1797310474882-45f48fef)[1/2] timed out after 8000ms.`

---

## 1. Code Trace & Exact References
- **Function:** `persistJournalChunksAndManifest` (`server/firestoreRepo.ts:3045–3160`).
- **Timeout Guard:** `assertRequiredAdminFirestoreWrite` (`server/firebaseAdminDb.ts:845–880`) bounded at `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS = 8000ms`.
- **Worker Execution:** `runChunkWorker` (`server/firestoreRepo.ts:3115–3137`) executes concurrent chunk write workers.

## 2. Root Cause of Timeout on Chunk [1/2]
Large multi-batch journal payloads (`MBJ-1797310474882-45f48fef`) split into chunks (`[1/2]`) occasionally exceed the strict 8-second promise race window during high WAN latency or serverless cold starts. Because `Promise.race` abandons the client promise upon timeout while the Firestore server might still be processing, an uncertain timeout is flagged (`sawUncertainTimeout = true`).
