import crypto from 'node:crypto';
import {
  getRuntimeEnvironment,
  isExplicitProductionEnv,
  isStagingEnv,
  isTestRunnerEnv,
} from './runtimeEnv.js';

export { getRuntimeEnvironment, isExplicitProductionEnv, isStagingEnv };

export function hasConfiguredServerSecret(): boolean {
  return Boolean((process.env.SESSION_SECRET || process.env.JWT_SECRET || '').trim());
}

export function isUsingDevServerSecretFallback(opts?: { enforceProduction?: boolean }): boolean {
  if (hasConfiguredServerSecret()) {
    return false;
  }
  if (isExplicitProductionEnv() || isStagingEnv()) {
    return false;
  }
  if (opts?.enforceProduction) {
    return !isExplicitProductionEnv() && !isStagingEnv();
  }
  const runtimeEnv = getRuntimeEnvironment();
  return runtimeEnv === 'local_dev' || runtimeEnv === 'preview' || runtimeEnv === 'test' || isTestRunnerEnv();
}

export function getServerSecret(opts?: { enforceProduction?: boolean }): string {
  const configured = (
    process.env.SESSION_SECRET ||
    process.env.JWT_SECRET ||
    ''
  ).trim();
  if (configured) {
    return configured;
  }
  if (isUsingDevServerSecretFallback(opts)) {
    return crypto
      .createHash('sha256')
      .update('mun-computer-phase02-dev-secret-key')
      .digest('hex');
  }
  throw new Error(
    'Production security secret is missing: configure SESSION_SECRET (or JWT_SECRET) in server environment variables.'
  );
}

/**
 * Redacts Bearer tokens, PEM private keys, and sensitive credential assignments before logging.
 */
export function redactSensitiveErrorText(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  return str
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/("?(?:private_key|FIREBASE_PRIVATE_KEY|FIREBASE_SERVICE_ACCOUNT_JSON|serviceAccountJson|apiKey|api_key|secret|password|totpSecret|otpHash|smtpPass|SESSION_SECRET|JWT_SECRET|DATA_ENCRYPTION_KEY|TOTP_ENCRYPTION_KEY|BACKUP_MASTER_KEY|RECOVERY_CODE_HMAC_KEY|FAST2SMS_API_KEY|CRON_SECRET|BACKUP_SERVICE_AUTH_TOKEN|CLOUD_BACKUP_TOKEN|authorization)"?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;}]+)/gi, '$1[REDACTED]');
}

/**
 * Optional retiring secrets accepted during controlled dual-key rotation windows.
 * Never used to sign new tokens or encrypt new records.
 */
export function getPreviousServerSecrets(): string[] {
  const raw = (process.env.SESSION_SECRET_PREVIOUS || '').trim();
  if (!raw) return [];
  const active = getServerSecret();
  const seen = new Set<string>([active]);
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const cleaned = part.trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function verifyTimingSafeHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export function hmacOtp(otp: string, challengeId: string): string {
  return crypto
    .createHmac('sha256', getServerSecret())
    .update(`${challengeId}:${otp}`)
    .digest('hex');
}

export function generateToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateCaptchaChallenge(): {
  id: string;
  answerHash: string;
  svg: string;
  questionHint: string;
} {
  const chars = 'ACDEFHJKMNPRTUVWXY34679';
  let code = '';
  for (let i = 0; i < 5; i += 1) {
    code += chars[crypto.randomInt(0, chars.length)];
  }
  const id = generateToken(12);
  const answerHash = hmacOtp(code.toUpperCase(), id);

  const svgLetters = code
    .split('')
    .map((ch, idx) => {
      const x = 22 + idx * 30;
      const y = 31 + (idx % 2 === 0 ? -2 : 2);
      const rot = idx % 2 === 0 ? -5 : 5;
      return `<text x="${x}" y="${y}" transform="rotate(${rot} ${x} ${y})" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="23" font-weight="700" fill="#0a0a0a">${ch}</text>`;
    })
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="176" height="48" viewBox="0 0 176 48" role="img" aria-label="Security verification code">
    <rect width="176" height="48" rx="6" fill="#fafafa" stroke="#e5e5e5"/>
    <line x1="8" y1="12" x2="168" y2="16" stroke="#e4e4e7" stroke-width="1"/>
    <line x1="10" y1="38" x2="166" y2="34" stroke="#e4e4e7" stroke-width="1"/>
    ${svgLetters}
  </svg>`;

  return {
    id,
    answerHash,
    svg,
    questionHint: 'Enter the 5-character code',
  };
}
