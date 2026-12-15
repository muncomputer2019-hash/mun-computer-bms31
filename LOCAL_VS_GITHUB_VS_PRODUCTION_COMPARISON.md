# Local vs GitHub vs Production Comparison Report

## Parity Analysis Matrix
1. **Local Repository Source (`/app/applet`):** Node 22, local Vite dev server, mock/emulator persistence.
2. **GitHub Main Branch (`muncomputer2019-hash/mun-computer-bms`):** Source of truth repository synchronized with local state.
3. **Vercel Production (`app.muncomputer.org`):** Serverless deployment target executing compiled Node.js serverless bundles (`server.ts` / API handlers).
4. **Environment Parity Status:** Source code aligns, but runtime execution dynamics (serverless cold starts, network latency, distributed Firestore rules) account for production-only variations.
