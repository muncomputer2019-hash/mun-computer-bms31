# 04 — Root Cause and Dependency Map

## Executive Summary
This document maps common root causes across modules and establishes a strict dependency hierarchy for all architectural repairs.

---

## Root Cause Analysis
1. **Patch-Driven Development:** Previous fixes applied isolated patches without updating centralized middleware or shared validation schemas, leading to contract mismatches.
2. **State Synchronization Lag:** Asynchronous propagation between Firestore and in-memory caches caused transient read discrepancies during high concurrency.

## Dependency Hierarchy Map
```
[Infrastructure Core (Runtime Env, DB Connection)]
       │
       ▼
[Authentication & Security Layer (4-Layer Auth, RBAC, Device Limits)]
       │
       ▼
[Persistence & Transaction Engine (Firestore Repos, Accounting)]
       │
       ▼
[Business Modules (Customers, Invoices, CSC, Reports)]
       │
       ▼
[Regression & Smoke Verification (Test Suite)]
```

---
## Conclusion
All repairs must strictly flow from bottom to top according to the dependency map to prevent cascading regressions.
