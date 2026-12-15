# Safe Permanent Repair Plan

## 1. Recommendations for Firestore Commit Stability
1. **Adaptive Timeout Scaling for Large Payloads:** Scale write timeout dynamically based on chunk payload byte size (e.g., allow up to 15,000ms for payloads > 500KB) rather than a rigid 8,000ms ceiling.
2. **Chunk Size Tuning:** Optimize `SHARD_TARGET_BYTES` to prevent excessively large individual chunk batches during peak network latency.
3. **Idempotent Retry Wrapper:** Wrap transient Firestore commit timeouts with an automated exponential backoff retry mechanism leveraging the existing chunk idempotency guarantees.

---
## 2. Data Safety Confirmation
- Zero destructive migrations.
- Zero modification of production data.
- Absolute preservation of financial ledgers and sequence counters.
