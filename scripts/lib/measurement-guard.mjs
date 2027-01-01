/**
 * Keeps a measurement run away from production. On 2026-11-23 a run on the production key used up
 * the Google project's monthly spend cap, and every scan was refused for about 7 minutes.
 *
 * Two ways lead to production, and both are refused unless the caller proves otherwise:
 *
 *   the hosted API   refused by its host name. FAULTLINE_MEASURE_PRODUCTION=1 lets one run through;
 *                    it needs the owner's word for that run.
 *   a Gemini key     refused unless FAULTLINE_MEASUREMENT_GEMINI_SHA12 holds the first 12 hex digits
 *                    of the key's SHA-256. A list of allowed keys fails closed: an unknown key, the
 *                    production one included, does not run.
 */
import { createHash } from 'node:crypto';

export const PRODUCTION_HOST = 'faultline-api.fly.dev';

const sha12 = (key) => createHash('sha256').update(key).digest('hex').slice(0, 12);

/**
 * Why this run may not start, or null. Never contains a key or its fingerprint.
 * @param {{ api?: string, geminiKey?: string }} run
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function measurementRefusal({ api, geminiKey }, env = process.env) {
  if (api !== undefined) {
    let host;
    try {
      host = new URL(api).hostname.toLowerCase().replace(/\.+$/, '');
    } catch {
      return `REFUSED: ${JSON.stringify(api)} is not a web address.`;
    }
    if (host === PRODUCTION_HOST && env.FAULTLINE_MEASURE_PRODUCTION !== '1') {
      return `REFUSED: ${PRODUCTION_HOST} serves customers, and a measurement there spends their Google budget. Start the API yourself with the measurement key and name it with --api. Nothing was sent.`;
    }
  }
  if (geminiKey !== undefined) {
    const allowed = (env.FAULTLINE_MEASUREMENT_GEMINI_SHA12 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{12}$/.test(allowed)) {
      return 'REFUSED: set FAULTLINE_MEASUREMENT_GEMINI_SHA12 to the first 12 hex digits of the SHA-256 of the measurement key. Nothing was sent.';
    }
    if (sha12(geminiKey.trim()) !== allowed) {
      return 'REFUSED: GEMINI_API_KEY is not the measurement key. Nothing was sent.';
    }
  }
  return null;
}
