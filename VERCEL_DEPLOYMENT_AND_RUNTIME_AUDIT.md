# Vercel Deployment and Runtime Audit

## Runtime Findings
- **Serverless Function Routing:** Vercel handlers (`api/_serverHandler.cjs`) mount Express middleware via `vite.middlewares` in dev and compile to serverless bundles for production.
- **Cold Start Latency:** Initial invocation initializes Firebase Admin SDK and Firestore connection pools, which can induce transient latency spikes.
- **Recommendation:** Maintain connection pooling and keepalive configurations across serverless invocations.
