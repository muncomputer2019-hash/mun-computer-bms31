# SL-05 & SL-06 CROSS-DOMAIN SAFETY REVIEW (`LOCAL` — `/app/applet`)

**Audit Mode:** Independent Read-Only Verification of Code Mechanics & Edge Cases  
**Verified Implementations Present in `/app/applet`:** `SL-05.1`, `SL-05.2`, `SL-05.3`, `SL-05.4`, `SL-05.5`, `SL-05.6`, `SL-06.1`–`SL-06.5`, and `SL-08`.

---

## 1. Implementation Presence Checklist (`SL-05.1`–`SL-05.6`, `SL-06`, `SL-08`)

| Milestone | Verified Code Markers & Modules | Verdict |
|---|---|---|
| **`SL-05.1`** | Causal domain ordering (`DOMAIN_COMMIT_PRIORITY` / `orderDomainsCausally`: `finance` first, then `csc`, `annapurna`, `erp`, `appointments`, `rewards`, `phase03`, `reports`, `qa`, `security`, `phase08`) and `resolveDomainsForApiPath` in `server/firestoreRepo.ts:6074-6260` | **PRESENT & VERIFIED** |
| **`SL-05.2`** | `OperationCommitResult` / `OperationExecutionContext` / `classifyOperationFailureState` / `buildOperationCommitResult` in `server/operationSafety.ts:6-403`; Stages 1–7 middleware in `server/app.ts:596-1296` | **PRESENT & VERIFIED** |
| **`SL-05.3`** | `CROSS_DOMAIN_OPS_COLLECTION`, `CROSS_DOMAIN_INTENTS_COLLECTION`, `persistOperationCoordinatorStart`, `finalizeCoordinatorWithFenceCheck`, `recoverCrossDomainOperations` (`server/firestoreRepo.ts:7153-7838`) | **PRESENT & VERIFIED** |
| **`SL-05.4`** | `computeCanonicalRequestHash`, `normalizeApiRequestPath`, `redactPiiAndSecretsDeep` (`server/operationSafety.ts:110-226`); `claimCoordinatorAndIdempotency`, `executeIdempotentMutation`, `pruneExpiredIdempotencyRecords` (`server/firestoreRepo.ts:7217-8200`) | **PRESENT & VERIFIED** |
| **`SL-05.5`** | Coordinator-protected direct writes via `commitRecordRevisionsAtomic`, `commitRecordRevision`, `commitDirectOpsAtomic`, `runCoordinatorProtectedDirectWrite` across `erpRoutes.ts`, `cscRoutes.ts`, `financeRoutes.ts`, `appointmentRoutes.ts`, `rewardsService.ts`, `phase03Routes.ts`, `phase08Routes.ts`, `annapurnaRoutes.ts` | **PRESENT & VERIFIED** *(see edge-case note on `backupMetadataStore.ts` below)* |
| **`SL-05.6`** | `tests/sl05_6_cross_domain_and_direct_write_regression.test.ts` (8/8 PASS) | **PRESENT & VERIFIED** |
| **`SL-06.1`–`06.5`** | Transactional `finalizeJournalWithLeaseCheck` & lease renewers (`server/firestoreRepo.ts:2380-2440`), `journalFailure` fence protection (`3433-3479`), `checkpointSaved` throw-on-fail (`3396-3420`), `UNCERTAIN_JOURNAL_RESUME_BLOCKED` (`3128-3135`), fail-closed `runTransaction` enforcement (`2388-2394, 7162-7168`) | **PRESENT & VERIFIED** *(see rollback caveat in Section 4)* |
| **`SL-08`** | `fastCloneSnapshotValue` in `server/snapshotClone.ts:84-275`, wired into `server/firestoreRepo.ts`, `server/firebaseAdminDb.ts`, `server/erpStore.ts`, `server/cscStore.ts` | **PRESENT & VERIFIED** |

---

## 2. Independent Inspection of `SL-05.5` Direct Firestore Mutation Paths

1. **Financial & Record Revision Transactions (`commitRecordRevisionsAtomic`, `server/firestoreRepo.ts:6410-6691`):**
   - Used in `server/erpRoutes.ts` (`2852, 5165, 6496, 6978, 7145, 7518, 7763, 7985`), `server/finance/financeRoutes.ts` (`432, 524, 964, 1051, 1416, 1575, 1673, 1792, 2028, 2121, 2334`).
   - Calls `ensureOperationCoordinatorStartedForDirectWrite`, checks `fenceGuard` inside `firestore.runTransaction`, atomically checks `FINANCIAL_UNIQUE_REFS_COLLECTION` (`receipt_no`, `invoice_no`, voucher refs), enforces `_rev` optimistic concurrency, sets `activeCtx.durableCommit = true`, and records `directWrites`. On `isFirestoreTimeoutError`, sets `uncertainDirectWrite = true`, `state = 'COMMIT_STATUS_UNCERTAIN'`, `requiresReconciliation = true`.
2. **Direct Multi-Op Atomic Writes (`commitDirectOpsAtomic`, `server/firestoreRepo.ts:1395-1533`):**
   - Used in `server/rewardsService.ts` (`38, 786, 963, 1048, 1205, 1413, 1671, 1852`) and `server/appointmentRoutes.ts:2550`.
   - Enforces `fenceGuard` inside `runTransaction`, tracks `_rev`, syncs committed `_rev/createdAt/updatedAt` back onto `opts.ops[i].data` (preventing M15 hash mismatch on domain sync), and marks `activeCtx.durableCommit` / `uncertainDirectWrite`.
3. **Coordinator-Protected Direct Writes (`runCoordinatorProtectedDirectWrite`, `server/firestoreRepo.ts:1535+`):**
   - Used in `server/erpRoutes.ts` (`311, 1732, 2057, 4317, 5254, 5279, 5459, 8406`) and `server/appointmentRoutes.ts` (13 sites) for notifications, OTP/session/activity/customer auxiliary docs. Checks coordinator fence before write and marks `directWrites`/`durableCommit`.
4. **Non-Financial Direct Writes Audited (`backupMetadataStore.ts:202, 567`):**
   - `server/backup/backupMetadataStore.ts` performs direct `.set()` / `.delete()` on `backupLocks` and `restorePreviews` outside `operationContextStorage`. Risk assessment: **Low / Non-Financial Metadata Only** (does not touch ERP, CSC, Finance, or Customer records).

---

## 3. Core Safety Property Verification (Tasks 5–9)

### Task 5: No Durable Commit Can Be Falsely Reported as Rolled Back — **VERIFIED SAFE**
- `classifyOperationFailureState` (`server/operationSafety.ts:299-372`) can set `rolledBack: true, rollbackComplete: true` **only** if:
  1. No uncertain commit/timeout occurred (`hasUncertain === false`), AND
  2. Zero prior domains committed (`durablyWrittenDomains.length === 0`), AND
  3. Zero uncompensated `directWrites` remain (`uncompensatedDirectWrites.length === 0`), AND
  4. Either zero multi-batch partial writes occurred (`FAILED_BEFORE_COMMIT`), OR a single failing domain's auto-compensation completed with zero conflict skips (`compensatedRollback && skippedConflictDocs.length === 0`).
- `server/app.ts:743, 954` double-guards RAM rollback (`restoreDomainSnapshots`) with `!hasContextDurableOrUncertainWrites(opCtx)` and `opCtx.state === 'FAILED_BEFORE_COMMIT' || opCtx.rollbackComplete`.
- In `flushOpsInBatches` (`server/firestoreRepo.ts:3430-3597`), if lease is lost (`isLeaseLoss`) or `journalFailure` fails to record (`!failureRecorded`), `willAutoCompensate` is forced `false` and `durableCommit = true, requiresReconciliation = true`.

### Task 6: Uncertain Commits Cannot Automatically Replay — **VERIFIED WITH EXPLICIT ROLLBACK CAVEAT**
- **Forward replay strictly blocked:**
  - `recoverInterruptedBatchJournals` (`mode: 'resume'`, `server/firestoreRepo.ts:3128-3135`) explicitly rejects `journal.uncertainCommit || typeof journal.uncertainBatchIndex === 'number'` with `409 UNCERTAIN_JOURNAL_RESUME_BLOCKED`, releases the lease, and commits zero batches.
  - `claimCoordinatorAndIdempotency` (`server/firestoreRepo.ts:7324-7337`) rejects any idempotent retry in `COMMIT_STATUS_UNCERTAIN` / `NEEDS_RECONCILIATION` with `409 IDEMPOTENCY_OPERATION_UNCERTAIN` / `IDEMPOTENCY_RECONCILIATION_REQUIRED`.
  - `recoverCrossDomainOperations` (`server/firestoreRepo.ts:7621-7645`) transitions `uncertainDirectWrite` / `uncertainDomain` / `COMMIT_STATUS_UNCERTAIN` records to `NEEDS_RECONCILIATION` (`durableCommit: true, rolledBack: false`) with zero replay.
  - `flushOpsInBatches` (`line 3431`) disables `willAutoCompensate` on `uncertainTimeout`, and `server/app.ts:944` skips `onFirestoreRollback` hooks on `COMMIT_STATUS_UNCERTAIN`.
- **Devil's Advocate Technical Observation (`firestoreRepo.ts:3205-3216`):** When cold boot calls `recoverInterruptedBatchJournals(firestore)` with default `mode: 'rollback'` (`line 4743`), if a crashed multi-batch journal has `uncertainCommit: true`, it includes the uncertain batch slice (`committedBatches + 1`) inside `buildSafeRollbackOps` (pre-image CAS reversal only where the live doc's SHA-256 hash matches either its captured pre-image or the computed expected post-image; conflicting live modifications are placed in `skippedConflictDocs`). Forward batch replay remains **100% impossible**. Owner should be aware of this conservative pre-image rollback behavior during cold-start recovery of multi-batch (>400 op) journals.

### Task 7: Idempotency Records Survive Partial & Uncertain Commits — **VERIFIED SAFE**
- `executeIdempotentMutation` (`server/firestoreRepo.ts:8013-8069`) writes `status: 'PARTIAL_COMMIT'` or `'COMMIT_STATUS_UNCERTAIN'` with `durableCommit: true, requiresReconciliation: true` and `COMPLETED_IDEMPOTENCY_TTL_MS` (7 days) on in-run failure after durable writes/timeouts.
- Express Stage 3/4 failure hooks (`failHook` at `firestoreRepo.ts:8097-8134`, invoked by `app.ts:1002, 1135`) persist non-prunable reconciliation statuses (`PARTIAL_COMMIT`, `COMMIT_STATUS_UNCERTAIN`, `NEEDS_RECONCILIATION`).
- `pruneExpiredIdempotencyRecords` (`firestoreRepo.ts:8180-8183`) explicitly preserves all records whose status is in `unsafeStatuses` (`IN_PROGRESS`, `PARTIAL_COMMIT`, `COMMIT_STATUS_UNCERTAIN`, `NEEDS_RECONCILIATION`, `RECOVERY_IN_PROGRESS`) or `requiresReconciliation === true`, **even after `expiresAt` passes**.
- Note: In catch blocks inside `executeIdempotentMutation` (`firestoreRepo.ts:8067`), `keepLease: true` ensures Stage 3/4 coordinator updates don't lose the active Express request's lease prematurely.

### Task 8: Checkpoint Failures Stop Subsequent Batch Processing — **VERIFIED SAFE**
- Forward multi-batch loop (`server/firestoreRepo.ts:3375-3600`): After batch `k` commits, lines `3396-3420` await `assertRequiredAdminFirestoreWrite(..., () => finalizeJournalWithLeaseCheck(...))`. If that write throws OR `checkpointSaved` is `false` (`STALE_LEASE_FENCE`), control jumps immediately into `catch (batchErr)` at `line 3421`, records failure safely, and **rethrows `batchErr` at line 3599**, exiting the `for (batchIndex ...)` loop. Batch `k + 1` never runs.
- Recovery resume loop (`server/firestoreRepo.ts:3144-3175`): Checkpoint write failure throws out of `recoverInterruptedBatchJournals`; `checkpointSaved === false` sets `leaseLost = true; break;` and prevents finalization (`if (leaseLost) continue;`).

### Task 9: Rewards & Notification Hook Failures Cannot Cause Duplicate Financial Mutations — **VERIFIED SAFE**
- In `server/erpRoutes.ts:5165-5243` and `server/cscRoutes.ts:1145-1164`, core financial documents (`applications`, `payments`, `cscOrders`) are durably committed **before** `dispatchPaymentReceivedNotifications`, `resolveApplicationPaymentAndRewardsHooks`, `resolveCscOrderRewardsHooks`, and notification writes run.
- Because `commitRecordRevisionsAtomic` / `commitRecordRevision` marks `activeCtx.durableCommit = true`, any subsequent exception thrown by rewards or notifications:
  1. Skips in-RAM deletion/rollback (`erpRoutes.ts:5331`, `cscRoutes.ts:1194`).
  2. Transitions `idempotencyKeys` to `PARTIAL_COMMIT` (`requiresReconciliation: true`), blocking any duplicate retry with the same `Idempotency-Key` (`409 IDEMPOTENCY_RECONCILIATION_REQUIRED`).
  3. Even without an `Idempotency-Key`, atomic `FINANCIAL_UNIQUE_REFS_COLLECTION` checks (`receipt_no`, `invoice_no`) inside `commitRecordRevisionsAtomic` reject duplicate financial document numbers (`409 DUPLICATE_FINANCIAL_REFERENCE`), and `rewardsService.ts` uses `commitDirectOpsAtomic` + `rewardsRedeemedApplied` idempotency flags.
  4. Express Stage 5 (`onCacheSync`) & Stage 6 (`emitServerEvent` / `onPostCommitNotify`) in `server/app.ts:1241-1284` execute *after* Stage 4 `COMMITTED` idempotency finalization (`line 1167`), so cache/SSE/notification failures never cause rollback or replay (`state: 'DOMAIN_COMMITTED'`).
