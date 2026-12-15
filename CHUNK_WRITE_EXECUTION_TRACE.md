# Chunk Write Execution Trace

## Trace Steps (`MBJ-1797310474882-45f48fef`)
1. **Payload Sealing & Sharding:** Payload sealed and split into chunk 0 (`[0/2]`) and chunk 1 (`[1/2]`) via `splitStringChunks` (`server/firestoreRepo.ts:3076`).
2. **Concurrent Workers:** `runChunkWorker` fires concurrent workers via `Promise.all` (`server/firestoreRepo.ts:3140`).
3. **Chunk [0/2]:** Successfully persisted and acknowledged within 8000ms.
4. **Chunk [1/2]:** Encounted network lag / RTT variance, causing `assertRequiredAdminFirestoreWrite` to time out at 8000ms.
5. **Abort & Graceful Handling:** Manifest creation aborted; orphaned chunks left for grace-period background cleanup without exposing incomplete journals.
