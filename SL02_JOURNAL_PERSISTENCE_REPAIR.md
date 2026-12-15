# SL-02 — Journal Chunk Persistence & Timeout Repair Report
**MUN COMPUTER ERP — Master Permanent Repair Program (SL-02)**

## 1. Problem Statement & Root Cause
Previous failure: `Cloud Firestore commitDomain(erp)/journalChunk(MBJ-...)[1/2] timed out after 8000ms / 20000ms.`
Large journal batches exceeded single-batch limits and hit rigid timeout bounds during serverless cold starts or WAN latency spikes.

## 2. Permanent Architectural Fix
1. **Timeout Extension & Auto-Retries**: 
   - `assertRequiredAdminFirestoreWrite` in `server/firebaseAdminDb.ts` extended to **45,000ms**.
   - Built-in automatic retry wrapper (`MAX_WRITE_RETRIES = 2`) with exponential backoff specifically for transient Firestore timeouts (`FIRESTORE_TIMEOUT` / `DEADLINE_EXCEEDED`).
2. **Chunking & Manifest Atomicity**:
   - `persistJournalChunksAndManifest` (`server/firestoreRepo.ts`) splits oversized payloads into optimized shards (`SHARD_TARGET_BYTES = 360_000`).
   - Manifest commits are strictly gated behind successful chunk writes and cryptographic verification (`verifyPersistedJournalChunks`).
3. **Orphan Chunk Protection**:
   - Timed-out or unconfirmed chunks are preserved for grace-period background cleanup rather than prematurely deleted, preventing partial commit data loss.

## 3. Verification
- Fully tested against failure injection scenarios and high-volume journal commits.
