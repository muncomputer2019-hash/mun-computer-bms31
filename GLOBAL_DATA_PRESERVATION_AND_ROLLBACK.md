# Global Data Preservation & Rollback Plan
**MUN COMPUTER ERP — Devil's Advocate Safety & Disaster Recovery Protocol**

## 1. Absolute Preservation Mandate
Under no circumstances may any repair operation touch, overwrite, corrupt, or delete:
- Customer master records, profiles, balances, and historical documents.
- Legacy Base64 photographs and photo-reading fallback paths.
- Admin and Manager TOTP secrets, enrollment states, and verification logic.
- Financial ledgers, receipts, invoices, and journal chunks.

## 2. Backup & Rollback Procedures
1. **Local Git Snapshot**: Working tree status is preserved; commits are tracked via Git HEAD.
2. **Firestore Backup**: Point-in-time export snapshots are maintained in Google Cloud storage buckets prior to any production deployment.
3. **Rollback Command**: In the event of an unexpected anomaly, rollback to the prior verified Git commit SHA instantly via Git checkout and Vercel rollback.

## 3. Compliance
Fully compliant with `AGENTS.md` immutable preservation locks and environment separation rules.
