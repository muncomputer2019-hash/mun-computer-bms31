# Global Data Save Failure Injection Test Plan

## Test Scenarios & Verification
1. **Network Latency / Slow WAN:** Simulate 10s network delay on customer reservation and journal chunk writes. Verify requests succeed within the expanded 20s timeout window.
2. **Concurrent Customer Registration:** Simulate 10 simultaneous customer registrations with identical phone numbers. Verify atomic sequence allocation prevents duplicate ID collision.
3. **Journal Chunk Timeout & Retry:** Simulate chunk write timeout followed by retry. Verify idempotent `overwriteExact: true` upsert prevents duplicate journal entries.
4. **Double-Entry Ledger Integrity:** Attempt unbalanced journal posting. Verify transaction is rejected by `accountingEngine.ts`.
