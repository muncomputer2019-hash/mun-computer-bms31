# Performance, Cold-Start & Reliability Audit Report

**Target Runtime:** Node `22.x` · Vercel Serverless (`/api/index.js` + `/api/_serverHandler.cjs`) + Vite `8.4.0` Frontend  

---

## 1. Cold-Start Hydration Architecture (`FIXED AND TESTED`)
- **Health, Version & Config Fast Paths (`/server/app.ts`):**
  - `/api/health`, `/api/v1/health`, `/api/system/health`, `/api/version`, and `/api/auth/captcha` bypass full cold-start hydration so readiness probes respond immediately without waiting for all ERP collections.
  - `/api/auth/config` hydrates only Phase 03 integrations; `/api/auth/*` hydrates only `auth` state and integrations in parallel (`Promise.all`).
- **Bounded On-Demand Lazy Hydration (`server/app.ts` & `server/firestoreRepo.ts`):**
  - `ensureColdHydratedFn()` boots operational collections with `{ includeDeferredArchives: false }`, deferring heavy archive/backup/QA collections (`report_blobs`, `backup_bundles`, `qa_registry`) via `createLazyHydrationMiddleware` (`maxDocsPerCollection: 500`, bounded concurrency `<= 8`).
  - **Repair Applied:** Fixed `commitDomainToFirestore()` so append-only runtime blob collections and `forceFull: true` restores never silently drop writes, and extended `createLazyHydrationMiddleware` coverage to `/api/reports/export/pdf`, `/api/reports/export/excel`, `/api/reports/schedules/:code/run`, `/api/reports/schedule-runs/:runCode/retry` (`/api/v1/...`), and full backup/restore endpoints.
  - Verified by `tests/phase12_cold_start.test.ts`, `tests/phase12_part3_blockers.test.ts` (5/5), and `tests/serverless_deploy_hardening.test.ts` (`npm test` PASS).

---

## 2. Distributed Rate Limiting & Proxy Trust (`VERIFIED SAFE`)
- **Client IP Extraction & Distributed Backends:** `tests/step5_rate_limit_and_ip.test.ts` (Tests 1–20 PASS) confirms spoofed `X-Forwarded-For` / `x-vercel-*` headers fail closed, multi-instance `FirestoreRateLimitBackend` shares atomic counters across instances, timeouts fail closed (`503` + `Retry-After`) without unhandled promise rejections, and bounded memory buckets enforce a `5000`-bucket ceiling against OOM leaks.

---

## 3. Build, Bundle & Serverless Smoke Verification (`VERIFIED SAFE` Locally)
- **TypeScript (`npm run lint` / `tsc --noEmit`):** 0 errors.
- **Production Client + Serverless Build (`npm run build`):**
  - `vite build` transformed 2,044 modules in `2.47s` (`dist/index.html` 7.12 kB, `dist/assets/index-DVemBJg6.css` 97.26 kB, `dist/assets/index-Bj0smiKD.js` 3,930.21 kB / 887.88 kB gzip — note: Vite flags large chunk >500 kB due to static/dynamic import overlap on `usersFirestore.ts` & `runtimeSync.ts`, non-fatal).
  - `api/_serverHandler.cjs` compiled cleanly (`3.9 MB` in `282ms`); `dist/server.cjs` compiled cleanly (`2.4 MB` in `139ms`).
  - `npm run smoke:serverless` passed both CJS `require('./api/_serverHandler.cjs')` (`function`) and ESM `import('./api/index.js')` (`function`).

---

## 4. Live Local Runtime Probe (`VERIFIED SAFE` Locally / `NOT VERIFIED` Production)
- **Local Dev Server (`http://127.0.0.1:3000/api/health` after restart):**
  - Returned `200 OK` (`status: "ok"`, `appVersion: "1.1.0+20261213.1019"`, `sessionSecretConfigured: true`, `encryptionConfigValid: true`, `firebaseFrontendBackendAligned: true`).
  - Expected sandbox warnings: `firebaseAdminAuthMode: "unconfigured"` and `fast2smsConfigured: false` (no production credentials injected in `/app/applet`).
- **Live Vercel Production Cold-Start Latency (`https://app.muncomputer.org/`):** `NOT VERIFIED` from this sandbox.
