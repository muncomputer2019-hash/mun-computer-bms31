# 03 — Hidden Regression Audit

## Executive Summary
This document investigates hidden regressions, edge-case vulnerabilities, and latent failure modes that were not part of the initial 13 findings.

---

## Identified Hidden Regressions & Risks

1. **Lockfile & Dependency Divergence (`bun.lock` vs `package-lock.json`)**
   - **Risk:** CI environments expecting `package-lock.json` fail when only `bun.lock` is present.
   - **Mitigation:** Standardize package manager lockfile generation or ensure CI compatibility matching `package.json`.

2. **Serverless Cold Start Latency on Firestore Pool Initialization**
   - **Risk:** Initial connection establishment during serverless cold starts can lead to transient 503 timeouts if not warmed or pooled correctly.
   - **Mitigation:** Implement resilient connection pooling and graceful degradation wrappers.

3. **Client-Side Storage Quota Limits with Large Base64 Photographs**
   - **Risk:** Storing large base64 strings in browser `localStorage` or session cache can trigger quota exceeded errors.
   - **Mitigation:** Offload heavy media assets to Firebase Storage while maintaining small metadata references in local state.

4. **Concurrent Ledger Posting Race Conditions Under High Transaction Volume**
   - **Risk:** Rapid concurrent invoice creation could theoretically introduce sequence gaps if atomic transactions are not strictly bounded.
   - **Mitigation:** Enforce Firestore transactional locks on sequence number increments.

---
## Conclusion
Proactive identification of these hidden risks ensures long-term operational stability and prevents recurring patch cycles.
