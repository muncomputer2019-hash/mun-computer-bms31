export type RuntimeEnvironment =
  | 'production'
  | 'staging'
  | 'preview'
  | 'local_dev'
  | 'test';

function readTrimmedEnv(name: string): string {
  return typeof process !== 'undefined' ? String(process.env?.[name] || '').trim() : '';
}

function readLowerEnv(name: string): string {
  return readTrimmedEnv(name).toLowerCase();
}

export function isAiStudioPreviewHostEnv(): boolean {
  const kService = readLowerEnv('K_SERVICE');
  if (kService.startsWith('ais-')) {
    return true;
  }
  const appUrl = readTrimmedEnv('APP_URL');
  const sharedAppUrl = readTrimmedEnv('SHARED_APP_URL');
  if (/^https?:\/\/ais-(dev|pre)-/i.test(appUrl) || /^https?:\/\/ais-(dev|pre)-/i.test(sharedAppUrl)) {
    return true;
  }
  if (readTrimmedEnv('AI_STUDIO')) {
    return true;
  }
  return false;
}

/**
 * Classifies the active server execution environment strictly across:
 * production | staging | preview | local_dev | test.
 *
 * Precedence prevents host preview variables (e.g. K_SERVICE/APP_URL in AI Studio)
 * from overriding explicit production/staging/preview/test runner controls.
 */
export function getRuntimeEnvironment(): RuntimeEnvironment {
  const nodeEnv = readLowerEnv('NODE_ENV');
  const vercelEnv = readLowerEnv('VERCEL_ENV');
  const appEnv = readLowerEnv('APP_ENV');
  const vercelFlag = readLowerEnv('VERCEL');

  if (appEnv === 'staging' || appEnv === 'stage' || vercelEnv === 'staging') {
    return 'staging';
  }

  if (appEnv === 'preview' || vercelEnv === 'preview') {
    return 'preview';
  }

  if (nodeEnv === 'production' || vercelEnv === 'production' || appEnv === 'production') {
    return 'production';
  }

  if (
    (appEnv === 'local_dev' || appEnv === 'local' || appEnv === 'development') &&
    nodeEnv !== 'test'
  ) {
    return 'local_dev';
  }

  if (nodeEnv === 'test' || Boolean(readTrimmedEnv('NODE_TEST_CONTEXT')) || Boolean(readTrimmedEnv('VITEST'))) {
    return 'test';
  }

  if (isAiStudioPreviewHostEnv() || vercelFlag === '1' || vercelFlag === 'true') {
    return 'preview';
  }

  return 'local_dev';
}

export function isExplicitProductionEnv(): boolean {
  return getRuntimeEnvironment() === 'production';
}

export function isStagingEnv(): boolean {
  return getRuntimeEnvironment() === 'staging';
}

export function isPreviewEnv(): boolean {
  return getRuntimeEnvironment() === 'preview';
}

export function isLocalDevEnv(): boolean {
  return getRuntimeEnvironment() === 'local_dev';
}

export function isTestRunnerEnv(): boolean {
  return getRuntimeEnvironment() === 'test';
}

/**
 * Ephemeral in-memory authentication is NEVER allowed in production, staging, or preview,
 * even if ALLOW_EPHEMERAL_DEV_AUTH=true is configured.
 * In local_dev it requires explicit opt-in via ALLOW_EPHEMERAL_DEV_AUTH=true.
 */
export function isEphemeralDevAuthAllowed(): boolean {
  const runtimeEnv = getRuntimeEnvironment();
  const rawOptIn = readLowerEnv('ALLOW_EPHEMERAL_DEV_AUTH');
  if (
    runtimeEnv === 'preview' &&
    isAiStudioPreviewHostEnv() &&
    readLowerEnv('AI_STUDIO_IN_MEMORY_FALLBACK') === 'true'
  ) {
    return rawOptIn !== 'false' && rawOptIn !== '0';
  }
  if (runtimeEnv === 'production' || runtimeEnv === 'staging' || runtimeEnv === 'preview') {
    return false;
  }
  if (runtimeEnv === 'local_dev') {
    return rawOptIn === 'true';
  }
  // Test runner retains in-memory test capability unless explicitly disabled for fail-closed tests.
  if (rawOptIn === 'false' || rawOptIn === '0') {
    return false;
  }
  return true;
}
