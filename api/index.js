let cachedHandler = null;

export default async function handler(req, res) {
  try {
    if (!cachedHandler) {
      const mod = await import('./_serverHandler.cjs');
      const resolved = mod?.default?.default || mod?.default || mod;
      if (typeof resolved !== 'function') {
        throw new TypeError(`Invalid serverless handler export type: ${typeof resolved}`);
      }
      cachedHandler = resolved;
    }
    return await cachedHandler(req, res);
  } catch (err) {
    const safeMsg =
      err instanceof Error && err.message
        ? err.message.replace(/[\r\n]+/g, ' ').slice(0, 200)
        : 'Serverless handler failed to initialize.';
    console.error('[api/index bootstrap error]', err);
    if (!res.headersSent && !res.writableEnded) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          success: false,
          message: `Serverless bootstrap error: ${safeMsg}`,
          data: null,
          meta: { timestamp: new Date().toISOString() },
        })
      );
    }
  }
}
