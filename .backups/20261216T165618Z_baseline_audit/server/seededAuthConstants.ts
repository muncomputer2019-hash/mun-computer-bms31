export const SINGLE_DESIGNATED_ADMIN_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';
export const SINGLE_DESIGNATED_MANAGER_UID = 'fVhllWK74PaSS8Hr6ZzSltsx0Az2';

// Precomputed bcrypt-12 hashes avoid 3.5s+ synchronous hashing during serverless cold starts
export const SEEDED_HASHES = {
  admin: '$2b$12$2C9hr8IoNWCd9Wz6Q4bCjuZIo.ZdK2kLJTR6vJv.A97OKSmFxlZzS',
  manager: '$2b$12$vbMzIFmcbZQv4vd4WIXrfevD8gh5uXu39cIuy9CrWETO1z9v5ByXe',
} as const;

export function isSeededDefaultPasswordHash(hash: unknown): boolean {
  return hash === SEEDED_HASHES.admin || hash === SEEDED_HASHES.manager;
}
