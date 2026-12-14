# MUN COMPUTER ERP — FINAL REPAIR ROADMAP

**Target System:** MUN COMPUTER ERP (`muncomputer2019-hash/mun-computer-bms`)  
**Auditor:** Independent Devil's Advocate Security & Engineering Auditor  
**Date:** December 14, 2026  
**Status:** READY_FOR_CONTROLLED_LOCAL_REPAIR

---

## 1. Roadmap Objectives
This final repair roadmap outlines the structured execution path for future maintenance or enhancements under strict adherence to preservation locks (`docs/LOGIN-DESIGN-LOCK.md` and `AGENTS.md`).

## 2. Phase-Based Execution Order
- **Phase 1:** Database schema verification and persistence repository hardening (`firestoreRepo.ts`, `persistence.ts`).
- **Phase 2:** Authentication and cryptographic core maintenance (`authRoutes.ts`, `crypto.js`).
- **Phase 3:** Financial ledger and double-entry accounting updates (`accountingEngine.ts`, `financeRoutes.ts`).
- **Phase 4:** CSC service workflow and frontend component polish (`frontend/pages/*`).
- **Phase 5:** Full regression test suite verification (`npx tsx --test tests/*.test.ts`).

## 3. Final Verdict
**READY_FOR_CONTROLLED_LOCAL_REPAIR**
