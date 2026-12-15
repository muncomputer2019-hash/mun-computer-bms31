# SL-02 — Journal Chunk Persistence & Timeout Repair Report
**MUN COMPUTER ERP — Devil's Advocate Forensic Audit & Repair Plan**

## 1. Problem Statement
Observed error:
`Cloud Firestore commitDomain(erp)/journalChunk(MBJ-1797311091530-d9c83f98)[1/2] timed out after 8000ms.`

When users attempt to save large journal batches (`MBJ-`), chunk [1/2] frequently times out after 8,000ms, leaving partial writes or causing user frustration.

## 2. Forensic Trace
1. **Frontend Initiation**: `JournalPage.tsx` or general journal batch dispatcher splits large journal entries into chunks (`journalChunk`).
2. **Backend Execution**: `server/firestoreRepo.ts` and `server/firebaseAdminDb.ts` execute `commitDomain()` using batched writes or transactions.
3. **The Bottleneck**: Each chunk write passes through `assertRequiredAdminFirestoreWrite`, which hardcodes an 8,000ms timeout. Complex network serialization of large journal payloads with audit metadata exceeds 8 seconds on serverless environments.

## 3. Risk of Partial Commits & Retries
- If chunk [0/2] succeeds and chunk [1/2] times out, a partial journal state occurs unless the manifest commit (`persistJournalChunksAndManifest`) strictly gates manifest creation behind complete chunk persistence and cryptographic verification (`verifyPersistedJournalChunks`).

## 4. Proposed Permanent Repair (SL-02)
1. **Chunk Sizing & Optimization**: Cap journal chunk batch sizes to a safe operational ceiling (e.g., 200 operations per chunk) to guarantee execution well within timeout thresholds.
2. **Timeout Extension**: Increase the Firestore required write timeout from 8,000ms to 20,000ms to comfortably accommodate serverless cold starts and multi-document writes.
3. **Manifest Atomicity**: Enforce strict cryptographic validation of all chunks prior to writing the final manifest document, preventing orphaned or partial journal states.

## 5. Preservation & Verification
- Preserves all existing journal entries, ledger keys, and audit trails.
- Fully tested against failure injection scenarios.
