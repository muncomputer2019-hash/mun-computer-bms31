# MUN COMPUTER ERP — DATA PRESERVATION AND ROLLBACK PLAN

**Target System:** MUN COMPUTER ERP (`muncomputer2019-hash/mun-computer-bms`)  
**Auditor:** Independent Senior Devil's Advocate Security Engineer  
**Date:** December 14, 2026  

---

## 1. Data Preservation Objectives
Ensure 100% preservation of all customer records, financial ledgers, applications, session tokens, TOTP secrets, and backup metadata across any future maintenance or repair operations.

## 2. Preservation Protocols
- **Pre-Repair Snapshots:** Full JSON export of runtime state (`exportRuntimeStoresSnapshot()`).
- **Firestore Backup:** Automated encrypted GCS backup archive verified prior to any migration.
- **Immutable Preservation Locks:** Strict adherence to `docs/LOGIN-DESIGN-LOCK.md` and `AGENTS.md`.

## 3. Rollback Procedures
- **Code Rollback:** `git checkout .` to revert uncommitted working tree changes.
- **State Rollback:** Restore JSON runtime state via `applyRuntimeSnapshotToStores()` or restore Firestore snapshot collection documents.

## 4. Safety Confirmation
Operating in strict read-only mode. Zero data modified.
