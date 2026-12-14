# BUSINESS WORKFLOW FIX REPORT (`SL-005`)

**Target Environment Verified:** `LOCAL (AI Studio Sandbox)`  
**Live Production Status:** `NOT VERIFIED` (Production untouched by policy)

---

## Finding 1 — `AUD-P1-06`: Master Settings Role Preferences, Counters & Validated Proposal Applicators
- **Original Finding ID:** `AUD-P1-06`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — `GET /api/master-settings/overview` returned incomplete/non-role-specific dashboard preferences and inaccurate proposal/document counters, while `POST /api/settings-proposals/:id/approve` could mark proposals `Approved` even when the module had no applicator or invalid payload.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/phase03Routes.ts`
- **Exact Fix:**
  - Returned actor-role-specific `dashboardPreferences`, array `documentCounters`, and exact live `pendingProposalsCount` from `/api/master-settings/overview`.
  - Implemented strict validation and live applicators for supported proposal modules (`Service Rate Management`, `Notification Settings`, `Print Settings`, `Customer Settings`, etc.) and rejected invalid/unsupported proposals with `422` while keeping `approvalStatus: 'Pending'`.
- **Before / After Behavior:**
  - *Before:* Invalid or unsupported proposals were marked `Approved` without updating live settings; overview counters were inaccurate.
  - *After:* Invalid proposals return `422` and stay `Pending`; approved proposals atomically mutate live settings and decrement `pendingProposalsCount`.
- **Test Name & Result:** `SL-005 / AUD-P1-06` in `tests/sl005_workflow_validation.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/phase03Routes.ts`.

---

## Finding 2 — `AUD-P1-09`: Real Mandatory Document Checklist Calculation
- **Original Finding ID:** `AUD-P1-09`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — `ErpStore.computeDocumentChecklist` did not accurately match uploaded non-rejected documents against each enabled mandatory requirement in `serviceSnapshot.requiredDocsSnapshot`.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/erpStore.ts`, `tests/erp.test.ts`
- **Exact Fix:**
  - Rewrote `computeDocumentChecklist` to separate enabled `mandatoryDefs` vs `optionalDefs`, exclude `Rejected` documents from satisfaction, match `docKey` / `category` (preserving legacy `aadhaar_copy` -> `applicant_id_proof` compatibility), and compute exact `uploadedMandatoryCount`, `missingCount`, `missingRequiredLabels`, and `isSubmissionReady`.
  - Updated `tests/erp.test.ts` (`Q13-Q35`) to verify `isSubmissionReady === false` after uploading 1 of 2 mandatory docs (`aadhaar_copy`) and `true` after uploading the 2nd mandatory doc (`poa_proof`).
- **Before / After Behavior:**
  - *Before:* Applications with missing or rejected mandatory docs could report `isSubmissionReady: true`.
  - *After:* Accurately reflects mandatory vs optional counts and marks `isSubmissionReady: false` until all mandatory docs (or an exception reason) exist.
- **Test Name & Result:** `SL-005 / AUD-P1-09` (`tests/sl005_workflow_validation.test.ts`) and `Q13-Q35` (`tests/erp.test.ts`) — **PASS**.
- **Remaining Risk:** Legacy submitted records without `requiredDocsSnapshot` rely on empty snapshot (`requiredDocuments: 0`, preserved).
- **Rollback Method:** Restore `server/erpStore.ts` and `tests/erp.test.ts`.

---

## Finding 3 — `AUD-P2-07`: Server-Side Customer ID Sequence Authority (No Client `minSequence`)
- **Original Finding ID:** `AUD-P2-07`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED VULNERABILITY` — Non-admin clients could send `minSequence` to `/api/erp/customers/reserve-id` or pass an arbitrary unreserved `reservedCustomerId` to `/api/erp/customers`.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/erpRoutes.ts`, `frontend/pages/erp/CustomersCrmPage.tsx`, `frontend/pages/erp/ApplicationCreateWizard.tsx`, `frontend/pages/erp/ServicesCatalogPage.tsx`, `frontend/App.tsx`
- **Exact Fix:** Rejected non-admin `minSequence` and out-of-range `minSequence` (`403`/`422`), required `reservedCustomerId` to match an active server-issued reservation (`403`), and removed client `minSequence` calculation/transmission from frontend pages.
- **Before / After Behavior:**
  - *Before:* Staff clients could bump customer sequence numbers or forge arbitrary `MCC-...` IDs.
  - *After:* Enforced server-side sequence authority via `/api/erp/customers/reserve-id`; unauthorized tampering returns `403`/`422`.
- **Test Name & Result:** `SL-005 / AUD-P2-07` & `SL-005 / AUD-P2-07 & AUD-P2-08` in `tests/sl005_workflow_validation.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/erpRoutes.ts` and the 4 frontend files.

---

## Finding 4 — `AUD-P2-08`: Removal of Unnecessary Secondary Firebase Email/Password Provisioning
- **Original Finding ID:** `AUD-P2-08`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED BUG` — `frontend/services/usersFirestore.ts` called `provisionFirebaseEmailUserWithoutSwitchingSession`, creating client-side secondary Firebase Auth accounts outside authoritative server-side user management and risking orphaned Firebase Auth users.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `frontend/services/usersFirestore.ts`
- **Exact Fix:** Removed secondary Firebase Auth provisioning from `usersFirestore.ts`, keeping server authentication and Admin API provisioning authoritative.
- **Before / After Behavior:**
  - *Before:* Creating/updating users could leave orphaned client-provisioned Firebase Auth accounts.
  - *After:* Server auth/user lifecycle remains single source of truth; zero secondary client provisioning calls.
- **Test Name & Result:** `SL-005 / AUD-P2-07 & AUD-P2-08` in `tests/sl005_workflow_validation.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `frontend/services/usersFirestore.ts`.

---

## Finding 5 — `AUD-P3-01`: Reject Document & Storage Uploads for Missing or Deleted Applications
- **Original Finding ID:** `AUD-P3-01`
- **Original Severity:** `P3`
- **Root Cause:** `CONFIRMED BUG` — `POST /api/erp/storage/upload` and `POST /api/documents/validate-upload` needed pre-validation against existing active applications, and `POST /api/erp/applications/:appNo/documents` only checked `a.applicationNo === req.params.appNo` without excluding `archivedAt`, `deletedAt`, or `erp.deletedApplicationNos` (confirmed during Final Regression on `POST /api/erp/applications/:appNo/documents` returning 201 for a deleted app).
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/erpRoutes.ts`, `server/app.ts`
- **Exact Fix:** Checked `!a.archivedAt && !a.deletedAt && !erp.deletedApplicationNos.has(a.applicationNo)` across `/api/erp/applications/:appNo/documents`, `/api/erp/storage/upload`, and `/api/documents/validate-upload`, returning `404` before storage checks or document creation.
- **Before / After Behavior:**
  - *Before:* Uploading/validating documents against a nonexistent or soft-deleted application succeeded (`201`) or hit storage error (`503`) first.
  - *After:* All three endpoints return HTTP `404` immediately.
- **Test Name & Result:** `SL-005 / AUD-P3-01` in `tests/sl005_workflow_validation.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `server/erpRoutes.ts` and `server/app.ts`.

---

## Finding 6 — `AUD-P3-02`: Targeted Indexed Lookups for `auth_users` Instead of Full Collection Scans
- **Original Finding ID:** `AUD-P3-02`
- **Original Severity:** `P3`
- **Root Cause:** `CONFIRMED BUG` — `findAndRefreshUserByIdentifierFromFirebase` could trigger a full `auth_users` collection scan (`collection('auth_users').get()`).
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `server/firebaseAdminDb.ts`
- **Exact Fix:** Replaced broad fallback collection scans with targeted `.where('email', '==', ...).limit(5)` and `.where('mobile', '==', ...).limit(5)` indexed queries after direct `doc(userId)` lookup.
- **Before / After Behavior:**
  - *Before:* Email/mobile resolution risked reading the entire `auth_users` collection.
  - *After:* Executes zero full collection scans (`fullScanCalled === 0`) and uses bounded `.where(...).limit(5)` queries.
- **Test Name & Result:** `SL-005 / AUD-P3-02` in `tests/sl005_workflow_validation.test.ts` — **PASS**.
- **Remaining Risk:** Production Firestore must support single-field equality indexes on `email` and `mobile` (enabled by default in Firestore).
- **Rollback Method:** Restore `server/firebaseAdminDb.ts`.
