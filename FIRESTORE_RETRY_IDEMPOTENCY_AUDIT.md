# Firestore Retry Idempotency Audit

## 1. Idempotency & Duplicate Prevention
- **Chunk Document IDs:** Each chunk utilizes a deterministic ID structure: `${manifest.journalId}__chunk_0000`.
- **Write Mode:** `overwriteExact: true` ensures that write operations act as idempotent upserts.
- **Retry Safety:** If a timed-out chunk write is retried, it overwrites the exact same document ID with identical payload data and cryptographic hash (`payloadSha256`), preventing duplicate chunk entries or ledger double-counting.
