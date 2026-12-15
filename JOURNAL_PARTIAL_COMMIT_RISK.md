# Journal Partial Commit Risk Analysis

## 1. Can a Timed-Out Chunk Leave the Journal Partially Committed?
- **Analysis:** No. The multi-batch journal architecture (`persistJournalChunksAndManifest`, `server/firestoreRepo.ts:3142–3149`) strictly gates journal visibility.
- **Gating Mechanism:** 
  1. All chunks (`[1/2]`, etc.) must successfully write.
  2. `verifyPersistedJournalChunks` validates SHA-256 integrity across all persisted chunks.
  3. Only *after* all chunks pass verification is the Journal Manifest written to make the journal visible to readers and queries.
- **Outcome on Timeout:** If chunk 1 times out (`sawUncertainTimeout = true`), `firstError` is caught, manifest creation is immediately aborted, and the journal remains hidden. Orphaned chunks are left for graceful background cleanup without corrupting active accounting views.
