# Duplicate Transaction Risk Analysis

## Risk Assessment
- **Chunk Document IDs:** Each chunk utilizes a deterministic ID structure: `${manifest.journalId}__chunk_0000`.
- **Write Mode:** `overwriteExact: true` ensures idempotent upsert behavior.
- **Retry Safety:** Retrying a timed-out journal write overwrites the exact same chunk IDs with identical payloads and cryptographic hashes (`payloadSha256`), eliminating duplicate record creation or ledger double-counting.
