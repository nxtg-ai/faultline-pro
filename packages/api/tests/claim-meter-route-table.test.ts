// Validates: claim meter and usage-record contract
//
// Every verifying route goes through the claim meter.
//
// The verifying routes are found by behaviour, not from a list:
//  1. Every route of a built server (enumerated through Fastify's onRoute hook)
//     is called with a metered customer key that has headroom, each with its own marker
//     in the text it submits. Background runners (scan queue, scheduled jobs)
//     are then driven. A route is VERIFYING when the provider verified a claim
//     carrying its marker.
//  2. Each verifying route is called again with a metered key whose cap is 0.
//     It must answer 402 claim_cap_reached, and no claim carrying its new marker
//     may reach the provider, even after the runners are driven.
//  3. Every route that sends a caller's text to a provider in any way (extract,
//     verify or critique), admin routes and GraphQL included, is either one of
//     the routes swept in step 2 or listed in NOT_METERED with a one-line
//     reason. A listed route that no longer reaches a provider fails too.
//  4. Each verifying route is called with a key bound to its own customer, and
//     the binding is changed (then, in a second pass, cleared) while the
//     provider verifies that route's claim. Every row the route commits carries
//     the customer bound when it reserved.
//  5. Each verifying route is called while every append to the usage record
//     fails (a full volume). No verdict reaches the caller or any other surface:
//     the response, a stream event, a job or queue result, a full-scan poll, a
//     webhook, the claim index or the scan store. Nothing is debited or held.
//  6. Each verifying route is called twice by one key with the same text (docs/
//     billing-event.md rule 3): the repeat writes no new usage row.
//  7. The same, with the key's cap lowered to what it has used before the repeat:
//     the repeat is not refused 402 (the reservation is sized after the record is
//     looked up) and writes no row. Routes whose text is unknown until the handler
//     parses an upload are listed in AT_CAP_UNKNOWN_TEXT with the reason.
//  Red control: a route added to the test server that calls the engine without
//  the meter is found in step 1 and flagged in step 2.
//
//  The provider is a fixture answering as the engine's own 'gemini' instance
//  (helpers/engine-stand-in.ts), so its sourced verdicts are billable under
//  isBillableVerdict and every verifying route commits rows.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import AdmZip from 'adm-zip';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { ENGINE_PROVIDER, ONE_SOURCE, placeholderProviderKey } from './helpers/engine-stand-in.js';
import { scan } from '@nxtg/faultline/cli/scan.js';
import { buildServer } from '../src/server.js';
import { requireApiKey } from '../src/plugins/auth.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { getClaimMeter, resetClaimMeter, setClaimMeterAppendForTests } from '../src/store/claim-meter.js';
import { getClaimIndex } from '../src/store/claims.js';
import { getScanStore } from '../src/store/scans.js';
import { cacheCaller } from '../src/lib/cache-caller.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { resetCache } from '../src/store/cache.js';
import { getTemplateStore } from '../src/store/templates.js';
import { getScheduleStore, resetScheduleStore, resetScheduleRunner } from '../src/store/schedules.js';
import { getJobScheduler, getJobStore, resetJobStore, resetJobScheduler } from '../src/store/jobs.js';
import { getScanQueue, resetScanQueue } from '../src/store/scan-queue.js';
import { getFullScanJobStore, resetFullScanJobStore } from '../src/store/full-scan-jobs.js';
import { resetFullScanEstimateLimiter } from '../src/routes/full-scan.js';

// Upload text passes straight through, so an uploaded file's marker reaches the provider.
vi.mock('@nxtg/faultline/cli/extract.js', () => ({
  extractTextFromBuffer: async (buffer: Buffer) => buffer.toString('utf8'),
}));

/** Every claim text the provider was asked to verify. */
const verified: string[] = [];
/** Everything any provider call was given (extract, verify, critique), as JSON. */
const touched: string[] = [];
/** Called with each claim text as the provider starts verifying it (the payer sweep rebinds keys here). */
let onVerify: ((text: string) => void) | null = null;

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Route-table fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> => {
      touched.push(JSON.stringify(text));
      return text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 }));
    },
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      onVerify?.(claim.text);
      verified.push(claim.text);
      touched.push(JSON.stringify(claim.text));
      return { claimId: claim.id, status: 'supported', explanation: 'ok', sources: ONE_SOURCE };
    },
    generateCritiqueAndPrompt: async (...args: unknown[]) => {
      touched.push(JSON.stringify(args));
      return { critique: '', improvedPrompt: '' };
    },
  }));
});

/** Every webhook event fired, with its data, as JSON (step 5 checks no verdict leaves this way). */
const fired: string[] = [];
vi.mock('../src/store/webhooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/store/webhooks.js')>();
  return {
    ...actual,
    fireWebhookEvent: ((...args: Parameters<typeof actual.fireWebhookEvent>) => {
      fired.push(JSON.stringify(args.slice(0, 2)));
      return actual.fireWebhookEvent(...args);
    }) as typeof actual.fireWebhookEvent,
  };
});

/**
 * Routes that reach a provider and do not reserve through the claim meter, each
 * with the reason. Everything else that reaches a provider must be metered.
 */
const NOT_METERED: Readonly<Record<string, string>> = {
  'POST /scan/full/estimate': 'extracts claims to price a full scan and verifies none; POST /scan/full reserves the claims it prices',
  'POST /critique': 'critiques a prompt and verifies no claim, so there is no claim to bill; the burst limiter and fleet spend cap gate it',
  'POST /admin/verify-claims': 'admin only (server, admin and measurement keys), and those keys are never metered',
  'POST /graphql': 'its scan and scanBatch resolvers are admin only and GraphQL is off unless FAULTLINE_GRAPHQL=on; admin keys are never metered',
};

const RED_CONTROL = 'POST /test/unmetered-scan';
const ENV_KEYS = [
  'GEMINI_API_KEY', 'FAULTLINE_GRAPHQL', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER', 'FAULTLINE_KEY_IDEMPOTENCY_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_FULL_JOBS_LEDGER', 'FAULTLINE_GROUNDING_LEDGER',
];
let saved: Record<string, string | undefined>;
let dir: string;

beforeAll(() => { process.env.FAULTLINE_CUSTOMER_KEYS = 'on'; });
afterAll(() => { delete process.env.FAULTLINE_CUSTOMER_KEYS; });

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-claim-route-table-'));
  process.env.FAULTLINE_API_KEY = 'claim-route-table-server-key';
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_GRAPHQL = 'on';
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_KEY_IDEMPOTENCY_LEDGER = join(dir, 'key-idempotency.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_FULL_JOBS_LEDGER = join(dir, 'full-scan-jobs.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  resetClaimMeter();
  resetKeyStore();
});

afterEach(() => {
  onVerify = null;
  setClaimMeterAppendForTests(null);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  rmSync(dir, { recursive: true, force: true });
});

interface RouteRow { method: string; url: string; access: string | undefined; schema: RouteOptions['schema'] }
interface Key { id: string; key: string }

/** A server, the red-control route added when asked, and every route it registered. */
async function serverWithRoutes(withRedControl: boolean): Promise<{ app: FastifyInstance; rows: RouteRow[] }> {
  const app = buildServer();
  const rows = new Map<string, RouteRow>();
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const m of methods) {
      if (m === 'HEAD') continue;
      rows.set(`${m} ${route.url}`, { method: m, url: route.url, access: route.config?.access, schema: route.schema });
    }
  });
  if (withRedControl) {
    app.post<{ Body: { text: string } }>('/test/unmetered-scan', {
      config: { access: 'key' },
      preHandler: requireApiKey,
      schema: { body: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } },
    }, async (request) => scan(request.body.text, ENGINE_PROVIDER));
  }
  await app.ready();
  return { app, rows: [...rows.values()].sort((a, b) => `${a.url} ${a.method}`.localeCompare(`${b.url} ${b.method}`)) };
}

const fill = (url: string, value: string) => url.replace(/:[A-Za-z]+/g, value).replaceAll('*', value);

/** A value that satisfies a JSON schema, its free-text strings carrying `marker` as a sentence. */
function sample(schema: unknown, marker: string, field = ''): unknown {
  const s = (schema ?? {}) as Record<string, unknown>;
  if (Array.isArray(s.enum)) return s.enum.includes(ENGINE_PROVIDER) ? ENGINE_PROVIDER : s.enum[0];
  if (s.default !== undefined) return s.default;
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
  switch (type) {
    case 'object': {
      const props = (s.properties ?? {}) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, sample(v, marker, k)]));
    }
    case 'array': return Array.from({ length: Number(s.minItems ?? 1) }, () => sample(s.items, marker, field));
    case 'integer':
    case 'number': return Number(s.minimum ?? 1);
    case 'boolean': return false;
    case 'string': {
      if (s.format === 'uri' || /url/i.test(field)) return `https://example.com/${marker}`;
      if (s.format === 'email') return 'probe@example.com';
      if (s.format === 'date-time') return '2099-01-01T00:00:00Z';
      if (field === 'cron') return '0 0 * * 0';
      if (field === 'provider') return ENGINE_PROVIDER;
      if (field === 'schedule') return 'hourly';
      if (s.pattern) return `${marker.toLowerCase()}-probe-1234`;
      const text = `${marker} says the Eiffel Tower is in Paris.`;
      return text.slice(0, Number(s.maxLength ?? text.length));
    }
    default: return `${marker} says the Eiffel Tower is in Paris.`;
  }
}

const BOUNDARY = 'ClaimMeterBoundary0001';

function multipart(parts: Array<{ name: string; value?: string; file?: { filename: string; mimetype: string; data: Buffer } }>): Buffer {
  const crlf = '\r\n';
  const chunks: Buffer[] = [];
  for (const p of parts) {
    if (p.file) {
      chunks.push(Buffer.from(`--${BOUNDARY}${crlf}Content-Disposition: form-data; name="${p.name}"; filename="${p.file.filename}"${crlf}Content-Type: ${p.file.mimetype}${crlf}${crlf}`));
      chunks.push(p.file.data, Buffer.from(crlf));
    } else {
      chunks.push(Buffer.from(`--${BOUNDARY}${crlf}Content-Disposition: form-data; name="${p.name}"${crlf}${crlf}${p.value}${crlf}`));
    }
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--${crlf}`));
  return Buffer.concat(chunks);
}

const sentence = (marker: string) => `${marker} says the Eiffel Tower is in Paris.`;

interface Probe { statusCode: number; body?: string }

/** Call one route as `key`, its submitted text carrying `marker`. Routes that need set-up get it here. */
async function probe(app: FastifyInstance, r: RouteRow, key: Key, marker: string, attempt = 1): Promise<Probe> {
  const name = `${r.method} ${r.url}`;
  const json = { 'x-api-key': key.key, 'content-type': 'application/json' };
  const send = async (method: string, url: string, payload?: object, headers: Record<string, string> = {}) =>
    app.inject({ method: method as 'POST', url, headers: { ...(payload ? json : { 'x-api-key': key.key }), ...headers }, ...(payload ? { payload } : {}) });

  switch (name) {
    case 'POST /scan/upload': {
      const body = multipart([{ name: 'provider', value: ENGINE_PROVIDER }, { name: 'file', file: { filename: 'probe.pdf', mimetype: 'application/pdf', data: Buffer.from(sentence(marker)) } }]);
      return app.inject({ method: 'POST', url: r.url, headers: { 'x-api-key': key.key, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, payload: body });
    }
    case 'POST /scan/bulk': {
      const zip = new AdmZip();
      zip.addFile('probe.txt', Buffer.from(sentence(marker)));
      const body = multipart([{ name: 'archive', file: { filename: 'probe.zip', mimetype: 'application/zip', data: zip.toBuffer() } }]);
      return app.inject({ method: 'POST', url: `${r.url}?provider=${ENGINE_PROVIDER}`, headers: { 'x-api-key': key.key, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, payload: body });
    }
    case 'POST /scan/full': {
      const est = await send('POST', '/scan/full/estimate', { text: sentence(marker), provider: ENGINE_PROVIDER });
      const estimateId = (est.json() as { estimateId?: string }).estimateId ?? 'none';
      return send('POST', r.url, { estimateId }, { 'idempotency-key': `idem-${marker.toLowerCase()}-000${attempt}` });
    }
    case 'POST /scan/template/:id': {
      const tpl = getTemplateStore().create(`tpl-${marker}`, { provider: ENGINE_PROVIDER }, key.id);
      return send('POST', fill(r.url, tpl.id), { text: sentence(marker), provider: ENGINE_PROVIDER });
    }
    case 'POST /schedules/:id/trigger': {
      const schedule = getScheduleStore().create({ name: `s-${marker}`, text: sentence(marker), provider: ENGINE_PROVIDER, cron: '0 0 * * 0' } as never, key.id);
      return send('POST', fill(r.url, schedule.id));
    }
    case 'POST /graphql':
      return send('POST', r.url, { query: `{ scan(text: ${JSON.stringify(sentence(marker))}, provider: "${ENGINE_PROVIDER}") { id } }` },
        { authorization: `Bearer ${key.key}` });
    case 'POST /critique': {
      // Critique calls the provider only for claims that did not pass.
      const claim = { id: 'c1', text: sentence(marker), type: 'fact', importance: 5 };
      const verifications = { c1: { claimId: 'c1', status: 'unverified', explanation: 'none', sources: [] } };
      return send('POST', r.url, { claims: [claim], verifications, text: sentence(marker), provider: ENGINE_PROVIDER });
    }
    case 'POST /scan/compliance/:template':
      return send('POST', fill(r.url, 'healthcare'), { text: sentence(marker), provider: ENGINE_PROVIDER });
    case 'POST /mcp': {
      // Hosted MCP: a real verify_claims tools/call. The route scans through POST
      // /scan in-process with this key, so the meter is POST /scan's. At the HTTP
      // layer it answers 200 and carries POST /scan's refusal as an MCP tool
      // error; the probe reports the refusal's status (402 claim_cap_reached).
      const res = await send('POST', r.url,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'verify_claims', arguments: { text: sentence(marker), provider: ENGINE_PROVIDER } } },
        { accept: 'application/json, text/event-stream' });
      const result = (res.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }).result;
      const message = result?.content?.[0]?.text ?? '';
      if (res.statusCode === 200 && result?.isError && /\(402\)/.test(message) && /claim_cap_reached/.test(message)) return { statusCode: 402 };
      if (res.statusCode === 200 && result?.isError && /\(503\)/.test(message) && /ledger_unavailable/.test(message)) return { statusCode: 503, body: res.body };
      return { statusCode: res.statusCode, body: res.body };
    }
    default: break;
  }

  const schema = r.schema as { body?: unknown; querystring?: { properties?: Record<string, unknown> } } | undefined;
  const url = fill(r.url, `${marker.toLowerCase()}-id`);
  if (r.method === 'GET' || r.method === 'DELETE') {
    const props = schema?.querystring?.properties ?? {};
    const query = new URLSearchParams(Object.fromEntries(Object.entries(props).map(([k, v]) => [k, String(sample(v, marker, k))])));
    return send(r.method, query.size > 0 ? `${url}?${query}` : url);
  }
  const body = (schema?.body ? sample(schema.body, marker) : { text: sentence(marker), provider: ENGINE_PROVIDER }) as object;
  return send(r.method, url, body);
}

/** Run what background runners would run later: the scan queue and every scheduled job. */
async function driveRunners(): Promise<void> {
  const queue = getScanQueue();
  for (let i = 0; i < 20 && queue.list().some((item) => item.status === 'pending' || item.status === 'processing'); i++) {
    queue.tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Each job runs once: a run of an earlier job again would be a further repeat, billed (N2).
  for (const job of getJobStore().list()) if (job.runCount === 0) await getJobScheduler().triggerJob(job.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const markerFor = (phase: string, i: number) => `MK${phase}${i}Q`;
const reached = (marker: string) => verified.some((text) => text.includes(marker));
const reachedProvider = (marker: string) => touched.some((text) => text.includes(marker));

function resetState(): void {
  resetRateLimiter();
  resetCache();
  resetFullScanJobStore();
  resetFullScanEstimateLimiter();
  resetJobStore();
  resetJobScheduler();
  resetScanQueue();
  resetScheduleStore();
  resetScheduleRunner();
}

/** Step 1: which routes send a caller's text to the provider. */
async function findVerifyingRoutes(app: FastifyInstance, rows: RouteRow[], key: Key): Promise<RouteRow[]> {
  const candidates = rows.filter((r) => r.access === 'key' || r.access === 'owner');
  const markers = candidates.map((_, i) => markerFor('A', i));
  for (const [i, r] of candidates.entries()) await probe(app, r, key, markers[i]);
  await driveRunners();
  return candidates.filter((_, i) => reached(markers[i]));
}

/**
 * Step 3: every route that sends a caller's text to any provider call. Routes
 * open to customer keys are called with `customerKey`, admin routes and GraphQL
 * with the server key.
 */
async function findProviderRoutes(app: FastifyInstance, rows: RouteRow[], customerKey: Key, serverKey: Key): Promise<string[]> {
  const markers = rows.map((_, i) => markerFor('C', i));
  for (const [i, r] of rows.entries()) {
    // GraphQL takes any key at the door, but its scan resolvers are admin only.
    const customerRoute = (r.access === 'key' || r.access === 'owner') && r.url !== '/graphql';
    await probe(app, r, customerRoute ? customerKey : serverKey, markers[i]);
  }
  await driveRunners();
  return rows.filter((_, i) => reachedProvider(markers[i])).map((r) => `${r.method} ${r.url}`);
}

interface Violation { route: string; reason: string }

/** Step 2: each verifying route, called with a zero-cap key, answers 402 and verifies nothing. */
async function sweepZeroCap(app: FastifyInstance, verifying: RouteRow[], key: Key): Promise<Violation[]> {
  resetState();
  const violations: Violation[] = [];
  const markers = verifying.map((_, i) => markerFor('B', i));
  const statuses: number[] = [];
  for (const [i, r] of verifying.entries()) statuses.push((await probe(app, r, key, markers[i])).statusCode);
  await driveRunners();
  for (const [i, r] of verifying.entries()) {
    const route = `${r.method} ${r.url}`;
    if (reached(markers[i])) violations.push({ route, reason: 'a claim reached the provider with no headroom' });
    else if (statuses[i] !== 402) violations.push({ route, reason: `answered ${statuses[i]}, expected 402 claim_cap_reached` });
  }
  return violations;
}

interface PayerViolation { route: string; payers: Array<string | null> }

/**
 * Step 4: each verifying route is called with its own metered key bound to its
 * own customer. While the provider is verifying that route's claim, the key is
 * rebound (`to`). Every row the route commits must carry the customer bound
 * when it reserved, never the new binding.
 */
async function sweepRebind(app: FastifyInstance, verifying: RouteRow[], to: (i: number) => string | null): Promise<PayerViolation[]> {
  resetState();
  const markers = verifying.map((_, i) => markerFor('D', i));
  const keys = verifying.map((_, i) => getKeyStore().create(`payer-${i}`, ['scan', 'pro'], undefined,
    { claimCap: 1_000_000, metered: true, stripeCustomerId: `cus_Admitted${i}` }));
  onVerify = (text) => {
    const i = markers.findIndex((m) => text.includes(m));
    if (i < 0) return;
    const next = to(i);
    getKeyStore().update(keys[i].id, { stripeCustomerId: next });
  };
  for (const [i, r] of verifying.entries()) await probe(app, r, keys[i], markers[i]);
  await driveRunners();
  onVerify = null;
  const rows = getClaimMeter().page(0, 10_000).records;
  const violations: PayerViolation[] = [];
  for (const [i, r] of verifying.entries()) {
    const payers = rows.filter((row) => row.keyId === keys[i].id).map((row) => row.stripeCustomerId);
    // A route that committed nothing proves nothing: it is a violation too.
    if (payers.length === 0 || payers.some((p) => p !== `cus_Admitted${i}`)) violations.push({ route: `${r.method} ${r.url}`, payers });
  }
  return violations;
}

/** The verdict status every fixture verify returns: a body carrying it carries a served verdict. */
const SERVED_VERDICT = '"status":"supported"';

/**
 * Step 5: each verifying route, called in a fresh process whose usage record cannot be
 * written. The route may verify (the failure is at its commit), but no verdict may reach
 * any surface, and nothing may stay debited or held.
 */
async function sweepLedgerDown(app: FastifyInstance, verifying: RouteRow[], key: Key): Promise<Violation[]> {
  const violations: Violation[] = [];
  const caller = cacheCaller({ keyId: key.id, headers: {} } as never);
  for (const [i, r] of verifying.entries()) {
    const route = `${r.method} ${r.url}`;
    resetState();
    resetClaimMeter(); // admission open: the failure is at the route's commit
    fired.length = 0;
    setClaimMeterAppendForTests(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
    const marker = markerFor('E', i);
    const res = await probe(app, r, key, marker);
    await driveRunners();
    const surfaces = [res.body ?? ''];
    if (route === 'POST /scan/full') {
      const jobId = (JSON.parse(res.body ?? '{}') as { jobId?: string }).jobId;
      for (let t = 0; jobId && t < 200; t++) {
        const poll = await app.inject({ method: 'GET', url: `/scan/full/${jobId}`, headers: { 'x-api-key': key.key } });
        surfaces.push(poll.body);
        const status = (poll.json() as { status?: string }).status;
        if (status === 'done' || status === 'failed' || status === 'stopped') break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    surfaces.push(
      JSON.stringify(getScanQueue().list().map((item) => item.result ?? null)),
      JSON.stringify(getScanStore().list(key.id)),
      JSON.stringify(getClaimIndex().getTrending(caller, 1_000)),
      ...fired,
    );
    if (!reached(marker)) violations.push({ route, reason: 'never verified, so the sweep proves nothing' });
    else if (surfaces.some((surface) => surface.includes(SERVED_VERDICT))) violations.push({ route, reason: 'served a verdict that has no usage row' });
    else if (getClaimMeter().usageFor(key.id).used !== 0 || getClaimMeter().reservedFor(key.id) !== 0) {
      violations.push({ route, reason: 'debited or held claims with no usage row' });
    }
    setClaimMeterAppendForTests(null);
  }
  return violations;
}

/** Routes that cannot look the record up before reserving, with the reason (step 7). */
const AT_CAP_UNKNOWN_TEXT: Readonly<Record<string, string>> = {
  'POST /scan/upload': 'the text is extracted from the uploaded file in the handler, after the reservation; a repeat still bills no new row (step 6)',
  'POST /scan/bulk': 'the texts are inside the uploaded archive, unknown when the submit checks headroom; each run looks its record up (step 6)',
};

/** Wait for every full-scan job to finish (a key may run one at a time). */
async function fullScansIdle(): Promise<void> {
  for (let i = 0; i < 400 && getFullScanJobStore().runningCount() > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 10));
}

const usageRows = (keyId: string) => getClaimMeter().page(0, 100_000).records.filter((row) => row.keyId === keyId && row.kind === 'usage').length;

/** No background run of `keyId` failed. */
function runnersClean(keyId: string): boolean {
  return getScanQueue().list(keyId).every((item) => item.status !== 'failed')
    && getJobStore().list().every((job) => job.lastError === undefined)
    && getScheduleStore().list(keyId).every((s) => s.history.every((run) => run.error === undefined));
}

/**
 * Steps 6 and 7: each verifying route, called twice by one key with the same text.
 * The repeat writes no new usage row; with `atCap`, the key's cap is lowered to what
 * it used before the repeat, and the repeat must not be refused either.
 */
async function sweepRepeat(app: FastifyInstance, verifying: RouteRow[], atCap: boolean): Promise<Violation[]> {
  const violations: Violation[] = [];
  for (const [i, r] of verifying.entries()) {
    const route = `${r.method} ${r.url}`;
    if (atCap && route in AT_CAP_UNKNOWN_TEXT) continue;
    resetState();
    const key = getKeyStore().create(`repeat-${atCap ? 'cap' : 'roomy'}-${i}`, ['scan', 'pro'], undefined, { claimCap: 1_000_000, metered: true });
    const marker = markerFor(atCap ? 'H' : 'G', i);
    const first = await probe(app, r, key, marker, 1);
    await driveRunners();
    await fullScansIdle();
    const billed = usageRows(key.id);
    if (first.statusCode >= 400 || billed === 0) {
      violations.push({ route, reason: `the first call billed nothing (status ${first.statusCode}), so the sweep proves nothing` });
      continue;
    }
    if (atCap) getKeyStore().update(key.id, { claimCap: getClaimMeter().usageFor(key.id).used });
    const repeat = await probe(app, r, key, marker, 2);
    await driveRunners();
    await fullScansIdle();
    if (repeat.statusCode >= 400) violations.push({ route, reason: `the repeat answered ${repeat.statusCode}` });
    else if (usageRows(key.id) !== billed) violations.push({ route, reason: `the repeat billed again (${billed} rows, then ${usageRows(key.id)})` });
    else if (!runnersClean(key.id)) violations.push({ route, reason: 'a background run of the repeat failed' });
  }
  return violations;
}

describe('every verifying route is metered', () => {
  it('finds the verifying routes by behaviour, and each refuses a zero-cap key before any provider call', async () => {
    verified.length = 0;
    resetState();
    const { app, rows } = await serverWithRoutes(false);
    try {
      const roomy = getKeyStore().create('roomy', ['scan', 'pro'], undefined, { claimCap: 1_000_000, metered: true });
      const verifying = await findVerifyingRoutes(app, rows, roomy);
      const names = verifying.map((r) => `${r.method} ${r.url}`);
      // The sweep must actually reach the routes the meter is for (a broken sampler would pass vacuously).
      expect(names).toEqual(expect.arrayContaining([
        'POST /scan', 'GET /scan/stream', 'POST /scan/stream', 'POST /scan/deep', 'POST /scan/batch', 'POST /scan/upload',
        'POST /scan/template/:id', 'POST /scan/full', 'POST /scan/compliance-gate', 'POST /scan/diff',
        'POST /scan/compliance/:template', 'POST /scan/report', 'POST /scan/eu-report', 'POST /scan/bulk',
        'POST /jobs', 'POST /queue/scans', 'POST /schedules/:id/trigger', 'POST /mcp',
      ]));
      // The estimate extracts but never verifies.
      expect(names).not.toContain('POST /scan/full/estimate');
      // Every verifying route recorded its claims: none was dropped for an out-of-shape scanId or claimId.
      const totals = getClaimMeter().totals();
      expect(totals.used).toBeGreaterThan(0);
      expect(totals.refusedIdentifiers).toBe(0);
      const scans = new Set(getClaimMeter().page(0, 1000).records.map((r) => r.scanId));
      expect(scans.size).toBeGreaterThanOrEqual(verifying.length);

      const zero = getKeyStore().create('zero', ['scan', 'pro'], undefined, { claimCap: 0, metered: true });
      expect(await sweepZeroCap(app, verifying, zero)).toEqual([]);

      // Step 4: a payer rebound, or cleared, while a route's provider call is in flight bills nothing to the new binding.
      expect(await sweepRebind(app, verifying, (i) => `cus_Rebound${i}`)).toEqual([]);
      expect(await sweepRebind(app, verifying, () => null)).toEqual([]);

      // Steps 6 and 7: a repeat by the same key bills nothing new, at its cap too.
      expect(await sweepRepeat(app, verifying, false)).toEqual([]);
      expect(await sweepRepeat(app, verifying, true)).toEqual([]);
      for (const reason of Object.values(AT_CAP_UNKNOWN_TEXT)) expect(reason.length).toBeGreaterThan(20);

      // Step 5: with the usage record unwritable, no route serves a verdict anywhere.
      const unwritable = getKeyStore().create('unwritable', ['scan', 'pro'], undefined, { claimCap: 1_000_000, metered: true });
      expect(await sweepLedgerDown(app, verifying, unwritable)).toEqual([]);

      // Step 3: nothing else reaches a provider unless it is listed with a reason.
      resetState();
      const server = { id: 'admin', key: process.env.FAULTLINE_API_KEY as string };
      const roomy2 = getKeyStore().create('roomy-2', ['scan', 'pro'], undefined, { claimCap: 1_000_000, metered: true });
      const providerRoutes = await findProviderRoutes(app, rows.filter((r) => r.method !== 'DELETE'), roomy2, server);
      expect(providerRoutes).toEqual(expect.arrayContaining(names));
      const unaccounted = providerRoutes.filter((route) => !names.includes(route) && !(route in NOT_METERED));
      expect(unaccounted).toEqual([]);
      // Every exemption names a route that does reach a provider and is not metered.
      expect(Object.keys(NOT_METERED).filter((route) => !providerRoutes.includes(route))).toEqual([]);
      expect(Object.keys(NOT_METERED).filter((route) => names.includes(route))).toEqual([]);
      for (const reason of Object.values(NOT_METERED)) expect(reason.length).toBeGreaterThan(20);
    } finally {
      await app.close();
    }
  }, 90_000);

  it('red control: a route that calls the engine without the meter is flagged', async () => {
    verified.length = 0;
    resetState();
    const { app, rows } = await serverWithRoutes(true);
    try {
      const roomy = getKeyStore().create('roomy', ['scan', 'pro'], undefined, { claimCap: 1_000_000, metered: true });
      const verifying = await findVerifyingRoutes(app, rows.filter((r) => `${r.method} ${r.url}` === RED_CONTROL || r.url === '/scan'), roomy);
      expect(verifying.map((r) => `${r.method} ${r.url}`)).toContain(RED_CONTROL);
      const zero = getKeyStore().create('zero', ['scan', 'pro'], undefined, { claimCap: 0, metered: true });
      expect(await sweepZeroCap(app, verifying, zero)).toEqual([{ route: RED_CONTROL, reason: 'a claim reached the provider with no headroom' }]);
    } finally {
      await app.close();
    }
  });
});
