export interface ResolveAuthEmailParams {
  userId: string;
  fbEmail?: string | null;
  profileEmail?: string | null;
  directoryEmail?: string | null;
  domain?: string;
}

/**
 * Generates the standardized MUN COMPUTER initial/default password:
 *   Mc#[Serial_Last_4_Digits]@[Mobile_Last_4_Digits]#26
 * Example: MC2627110001 + mobile ending in 9876 -> Mc#0001@9876#26 (15 chars)
 */
function getIstTwoDigitYear(date = new Date()): string {
  try {
    const yearStr = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: '2-digit',
    }).format(date);
    const cleaned = yearStr.replace(/\D/g, '');
    if (cleaned.length >= 2) return cleaned.slice(-2);
  } catch {
    // fallback below
  }
  return String(date.getFullYear()).slice(-2).padStart(2, '0');
}

export function buildStandardDefaultPassword(
  userId: string,
  mobile: string,
  yearTwoDigits?: string
): string {
  const userDigits = String(userId ?? '').replace(/\D/g, '');
  const serialLast4 = (userDigits.slice(-4) || String(userId ?? '').trim().slice(-4) || '0000').padStart(4, '0');

  const mobileDigits = String(mobile ?? '').replace(/\D/g, '');
  const mobileLast4 = mobileDigits.slice(-4).padStart(4, '0');

  const rawYear = yearTwoDigits !== undefined
    ? String(yearTwoDigits).replace(/\D/g, '')
    : getIstTwoDigitYear();
  const yy = (rawYear.slice(-2) || '26').padStart(2, '0');

  return `Mc#${serialLast4}@${mobileLast4}#${yy}`;
}

/**
 * Checks whether a password matches the predictable temporary initial format
 * (Mc#[Serial_Last_4]@[Mobile_Last_4]#YY) or the user's derived temporary password.
 * Predictable temporary passwords must NEVER be saved as permanent user passwords.
 */
export function isPredictableDefaultPasswordFormat(
  password: unknown,
  userId?: string,
  mobile?: string
): boolean {
  const clean = typeof password === 'string' ? password.trim() : '';
  if (!clean) return false;
  if (/^Mc#\d{4}@\d{4}#\d{2}$/i.test(clean)) return true;
  if (userId && mobile) {
    const derived = buildStandardDefaultPassword(userId, mobile);
    if (clean === derived) return true;
  }
  return false;
}

/**
 * Maps a MUN COMPUTER User ID (e.g. MC2627110001) to an internal Firebase Auth email
 * (e.g. mc2627110001@muncomputer.org) so User-ID logins work consistently with Email/Password Auth.
 */
export function mapUserIdToInternalAuthEmail(
  userId: string,
  domain = 'muncomputer.org'
): string {
  const cleanedId = String(userId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  if (!cleanedId) return '';
  const cleanDomain = String(domain || 'muncomputer.org')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '');
  return `${cleanedId}@${cleanDomain}`;
}

function isUsableAuthEmail(candidate?: string | null): candidate is string {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed || !trimmed.includes('@')) return false;
  if (trimmed.toLowerCase().endsWith('.local')) return false;
  return true;
}

/**
 * Resolves the canonical email used for Firebase Authentication operations,
 * falling back to `<userid>@muncomputer.org` when no non-`.local` email is set.
 */
export function resolveUserAuthEmail(params: ResolveAuthEmailParams): string {
  if (isUsableAuthEmail(params.fbEmail)) {
    return params.fbEmail.trim();
  }
  if (isUsableAuthEmail(params.profileEmail)) {
    return params.profileEmail.trim();
  }
  if (isUsableAuthEmail(params.directoryEmail)) {
    return params.directoryEmail.trim();
  }
  return mapUserIdToInternalAuthEmail(params.userId, params.domain);
}

/**
 * Enforces the 12-character strong password policy (uppercase, lowercase, digit, special).
 */
export function validateStrongPassword(password: unknown): string | null {
  const pwd = typeof password === 'string' ? password : '';
  if (pwd.length < 12) {
    return 'Strong Password Policy requires at least 12 characters.';
  }
  if (
    !/[A-Z]/.test(pwd) ||
    !/[a-z]/.test(pwd) ||
    !/[0-9]/.test(pwd) ||
    !/[^A-Za-z0-9]/.test(pwd)
  ) {
    return 'Strong Password Policy requires uppercase, lowercase, number, and special character.';
  }
  return null;
}
