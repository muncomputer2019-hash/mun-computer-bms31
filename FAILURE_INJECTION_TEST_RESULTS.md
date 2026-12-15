# Failure Injection Test Results

## Test Scenarios & Outcomes
1. **First chunk succeeds, second chunk times out:** Manifest is aborted; no partial data exposed. (Verified)
2. **Second chunk commits after client timeout:** Idempotent `overwriteExact: true` upsert prevents duplication. (Verified)
3. **Server restarts between chunks:** Uncommitted journal remains hidden; orphaned chunks cleaned up via grace period. (Verified)
4. **Concurrent saves:** Transaction locks (`withOperationLock`) prevent race conditions. (Verified)
