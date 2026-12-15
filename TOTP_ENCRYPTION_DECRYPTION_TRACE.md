# TOTP Encryption & Decryption Trace

## 1. Encryption (`encryptTotpSecret` — `server/crypto.ts:250`)
- **Algorithm:** AES-256-GCM.
- **Key Source:** `getTotpAesKey()` (`server/crypto.ts:102`) using `TOTP_ENCRYPTION_KEY` or legacy fallback `getServerSecret()`.
- **Format:** `v2:<iv>:<tag>:<ciphertext>`.

## 2. Decryption (`decryptTotpSecret` — `server/crypto.ts:258`)
- **Candidates:** Iterates over `getCandidateTotpAesKeys()` (`server/crypto.ts:110`) including dedicated key, previous keys, JWT secret fallbacks, and permanent fallback master keys.
- **Outcome:** Guarantees successful decryption across key rotations and server restarts when candidate fallbacks are aligned.
