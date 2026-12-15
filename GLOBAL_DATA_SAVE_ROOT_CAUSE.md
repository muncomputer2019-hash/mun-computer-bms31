# Global Data Save Root Cause Audit

## Executive Summary
This comprehensive read-only forensic investigation audits the MUN Computer ERP persistence architecture to determine whether reported Save failures across disparate menus (Journal timeouts, Customer ID reservation timeouts, payment/receipt/invoice persistence lags) are independent menu-specific defects or symptoms of a shared architectural root cause.

---

## 1. Investigation Findings & Shared Root Causes
- **Shared Root Cause Confirmed (Option A):** All save failures stem from a centralized architectural bottleneck — **synchronous domain serialization, heavy multi-batch journal chunking over WAN, and rigid operation write timeouts (`assertRequiredAdminFirestoreWrite`, `server/firebaseAdminDb.ts:845`)** during serverless cold starts or network RTT spikes.
- **Customer ID Reservation:** Customer ID allocation and sequence management (`server/sequenceService.ts`, `server/erpRoutes.ts`) rely on sequential reservation calls which can experience transient latency during high concurrent registration attempts.
- **Journal Persistence:** Large multi-batch journal commits (`persistJournalChunksAndManifest`, `server/firestoreRepo.ts:3045`) pack operations into concurrent worker batches. Prior to timeout adjustments, the strict 8-second promise race window triggered false timeout rejections despite background persistence success.

---
## Conclusion
A single shared root cause (serverless WAN latency compounded by strict write timeout bounds and heavy journal payload serialization) accounts for all observed Save symptoms across menus.
