# Permanent Repair Roadmap

1. **Phase 1: Local & Staging Parity Validation** — Ensure all environment variables (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, etc.) are explicitly configured in Vercel.
2. **Phase 2: Timeout Adaptive Scaling** — Dynamically scale write timeouts for large journal payloads.
3. **Phase 3: Production Smoke Verification** — Execute live health checks (`/api/health`) post-deployment.
