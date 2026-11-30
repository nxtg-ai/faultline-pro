// Validates: claim meter and usage-record contract (an org key has a payer)
//
// A customer (non-admin) key could create an organization, become its admin
// and mint an org key through POST /orgs/:id/keys. The new key had no
// stripeCustomerId and a fresh default claim cap of its own, so its scans were
// committed to the usage ledger with no payer and outside the caller's cap.
// The meter reserves per key id, so an org key cannot share its caller's
// allowance yet: until it can, only an API admin caller may mint an org key,
// and a customer caller gets 403 org_key_requires_payer.
//
// Every test runs the real server, the real org, key and claim-meter stores
// and the real engine through Fastify inject. The provider is a fixture
// answering as the engine's own 'gemini' instance (helpers/engine-stand-in.ts),
// so its sourced verdicts are billable. No real provider is called.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { ENGINE_PROVIDER, ONE_SOURCE, placeholderProviderKey } from './helpers/engine-stand-in.js';
import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import { getOrgStore, resetOrgStore } from '../src/store/orgs.js';
import { issuedKeyBilling } from '../src/lib/key-issuance.js';
import { meteredScan } from '../src/lib/claim-meter.js';
import { randomUUID } from 'node:crypto';
import { getClaimMeter, resetClaimMeter, type UsageRecord } from '../src/store/claim-meter.js';
import { resetRateLimiter } from '../src/store/ratelimit.js';
import { resetUsageMeter } from '../src/store/usage.js';
import { resetCache } from '../src/store/cache.js';
import { resetProviderSpendLedger } from '../src/store/provider-spend.js';
import { resetCircuitBreaker } from '../src/store/circuit-breaker.js';

/** Provider calls made by the fixture (extract and verify). */
const calls = vi.hoisted(() => ({ extract: 0, verify: 0 }));

vi.mock('@nxtg/faultline/providers/registry.js', async (importOriginal) => {
  const { engineStandInRegistry } = await import('./helpers/engine-stand-in.js');
  return engineStandInRegistry(await importOriginal(), () => ({
    name: 'Org key fixture',
    modelId: 'fixture-v1',
    extractClaims: async (text: string): Promise<Claim[]> => {
      calls.extract += 1;
      return text.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => ({ id: `c${i + 1}`, text: s, type: 'fact' as const, importance: 5 }));
    },
    verifyClaim: async (claim: Claim): Promise<VerificationResult> => {
      calls.verify += 1;
      return { claimId: claim.id, status: 'supported', explanation: 'ok', sources: ONE_SOURCE } as VerificationResult;
    },
    generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
  }));
});

const SERVER_KEY = 'org-key-payer-server-key-0123456789';
const PAYER = 'cus_TestPayer0001';
const ENV_KEYS = [
  'GEMINI_API_KEY', 'FAULTLINE_API_KEY', 'FAULTLINE_CLAIM_METER', 'FAULTLINE_CLAIM_METER_LEDGER', 'FAULTLINE_KEY_IDEMPOTENCY_LEDGER',
  'FAULTLINE_PROVIDER_SPEND_LEDGER', 'FAULTLINE_GROUNDING_LEDGER', 'FAULTLINE_CUSTOMER_KEYS', 'FAULTLINE_GRAPHQL', 'FAULTLINE_KEYSTORE_FILE',
];
let saved: Record<string, string | undefined>;
let dir: string;
let app: FastifyInstance;

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'fl-org-key-payer-'));
  process.env.FAULTLINE_API_KEY = SERVER_KEY;
  process.env.FAULTLINE_CUSTOMER_KEYS = 'on';
  process.env.FAULTLINE_CLAIM_METER = '1';
  process.env.FAULTLINE_GRAPHQL = 'on';
  process.env.GEMINI_API_KEY = placeholderProviderKey();
  process.env.FAULTLINE_CLAIM_METER_LEDGER = join(dir, 'claim-meter.jsonl');
  process.env.FAULTLINE_KEY_IDEMPOTENCY_LEDGER = join(dir, 'key-idempotency.jsonl');
  process.env.FAULTLINE_PROVIDER_SPEND_LEDGER = join(dir, 'provider-spend.jsonl');
  process.env.FAULTLINE_GROUNDING_LEDGER = join(dir, 'grounding.jsonl');
  calls.extract = 0;
  calls.verify = 0;
  resetClaimMeter();
  resetKeyStore();
  resetOrgStore();
  resetRateLimiter();
  resetUsageMeter();
  resetCache();
  resetProviderSpendLedger();
  resetCircuitBreaker();
  app = buildServer();
  await app.ready();
});

afterEach(async () => {
  await app.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetClaimMeter();
  resetKeyStore();
  resetOrgStore();
  rmSync(dir, { recursive: true, force: true });
});

const sentences = (n: number): string => Array.from({ length: n }, (_, i) => `Sentence ${i + 1} states a checkable fact.`).join(' ');

/** A metered customer key with an established payer and a small cap. */
function payingCustomer() {
  return getKeyStore().create('paying customer', ['scan'], undefined, { claimCap: 100, stripeCustomerId: PAYER, metered: true });
}

function send(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, key: string, payload?: object) {
  return app.inject({
    method, url,
    headers: { 'x-api-key': key, ...(payload ? { 'content-type': 'application/json' } : {}) },
    ...(payload ? { payload } : {}),
  });
}

function ledgerRows(): UsageRecord[] {
  const path = process.env.FAULTLINE_CLAIM_METER_LEDGER as string;
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.kind !== 'header') as unknown as UsageRecord[];
}

const keyIds = () => getKeyStore().list().map((k) => k.id).sort();

describe('H3. a customer org key never gets a fresh cap and no payer', () => {
  it('H3-1. a customer that creates an org cannot mint an org key; no payer-less usage is recorded', async () => {
    const customer = payingCustomer();
    const created = await send('POST', '/orgs', customer.key, { name: 'Customer Org' });
    expect(created.statusCode).toBe(201);
    const orgId = created.json().id as string;
    expect(getOrgStore().getMemberRole(orgId, customer.id)).toBe('admin');

    const res = await send('POST', `/orgs/${orgId}/keys`, customer.key, { name: 'ci', permissions: ['scan'] });

    // On a build with the defect the mint answers 201: follow it through to a scan.
    let minted: { stripeCustomerId: string | null; claimCap: number | undefined; metered: boolean | undefined } | null = null;
    let scanStatus: number | null = null;
    let payerlessRows = 0;
    if (res.statusCode === 201) {
      const body = res.json() as { key: string; keyId: string };
      const stored = getKeyStore().validateById(body.keyId)!;
      minted = { stripeCustomerId: stored.stripeCustomerId ?? null, claimCap: stored.claimCap, metered: stored.metered };
      const scan = await send('POST', '/scan', body.key, { text: sentences(2), provider: ENGINE_PROVIDER });
      scanStatus = scan.statusCode;
      payerlessRows = ledgerRows().filter((r) => r.keyId === body.keyId && r.stripeCustomerId === null).length;
    }

    expect({
      status: res.statusCode,
      error: res.json().error,
      minted,
      scanStatus,
      payerlessRows,
      keys: keyIds(),
      orgKeys: getOrgStore().get(orgId)!.keys.length,
    }).toEqual({
      status: 403,
      error: 'org_key_requires_payer',
      minted: null,
      scanStatus: null,
      payerlessRows: 0,
      keys: [customer.id],
      orgKeys: 0,
    });
    expect(ledgerRows().filter((r) => r.stripeCustomerId === null)).toEqual([]);
  });

  it('H3-2. the caller\'s own key still scans and bills its payer', async () => {
    const customer = payingCustomer();
    const scan = await send('POST', '/scan', customer.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(scan.statusCode).toBe(200);
    const rows = ledgerRows().filter((r) => r.keyId === customer.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.stripeCustomerId === PAYER)).toBe(true);
    expect(getClaimMeter().usageFor(customer.id).used).toBe(rows.length);
  });

  it.each([
    ['omitted', undefined],
    ['scan', ['scan']],
    ['scan + pro', ['scan', 'pro']],
    ['report + upload', ['report', 'upload']],
  ])('H3-3. every non-admin permission set is refused (%s)', async (_label, permissions) => {
    const customer = payingCustomer();
    const org = (await send('POST', '/orgs', customer.key, { name: 'Perm Org' })).json() as { id: string };
    const res = await send('POST', `/orgs/${org.id}/keys`, customer.key, { name: 'k', ...(permissions ? { permissions } : {}) });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('org_key_requires_payer');
    expect(keyIds()).toEqual([customer.id]);
  });

  it('H3-4. a customer made admin of an operator\'s org by invitation cannot mint either', async () => {
    const customer = payingCustomer();
    const org = (await send('POST', '/orgs', SERVER_KEY, { name: 'Operator Org' })).json() as { id: string };
    const invite = await send('POST', `/orgs/${org.id}/members/invite`, SERVER_KEY, { email: 'member@example.com', role: 'admin' });
    expect(invite.statusCode).toBe(201);
    const accepted = await send('POST', `/orgs/invites/${invite.json().token as string}/accept`, customer.key, {});
    expect(accepted.statusCode).toBe(200);
    expect(getOrgStore().getMemberRole(org.id, customer.id)).toBe('admin');
    const res = await send('POST', `/orgs/${org.id}/keys`, customer.key, { name: 'k', permissions: ['scan'] });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('org_key_requires_payer');
    expect(keyIds()).toEqual([customer.id]);
  });

  it('H3-5. revoking an org key, or deleting and re-creating the org, does not reopen minting', async () => {
    const customer = payingCustomer();
    // An operator's org with the customer as a second admin: the operator issues an org key
    // (allowed), the customer revokes it, then tries to mint its own.
    const shared = (await send('POST', '/orgs', SERVER_KEY, { name: 'Shared Org' })).json() as { id: string };
    const invite = await send('POST', `/orgs/${shared.id}/members/invite`, SERVER_KEY, { email: 'member@example.com', role: 'admin' });
    expect((await send('POST', `/orgs/invites/${invite.json().token as string}/accept`, customer.key, {})).statusCode).toBe(200);
    const operatorMint = await send('POST', `/orgs/${shared.id}/keys`, SERVER_KEY, { name: 'op', permissions: ['scan'] });
    expect(operatorMint.statusCode).toBe(201);
    const operatorKeyId = operatorMint.json().keyId as string;
    expect((await send('DELETE', `/orgs/${shared.id}/keys/${operatorKeyId}`, customer.key)).statusCode).toBe(204);
    const afterRevoke = await send('POST', `/orgs/${shared.id}/keys`, customer.key, { name: 'k0', permissions: ['scan'] });
    expect(afterRevoke.statusCode).toBe(403);
    expect(afterRevoke.json().error).toBe('org_key_requires_payer');
    // The customer's own org, deleted and created again.
    const org = (await send('POST', '/orgs', customer.key, { name: 'Cycle Org' })).json() as { id: string };
    const first = await send('POST', `/orgs/${org.id}/keys`, customer.key, { name: 'k1', permissions: ['scan'] });
    expect(first.statusCode).toBe(403);
    expect((await send('DELETE', `/orgs/${org.id}`, customer.key)).statusCode).toBe(204);
    const again = (await send('POST', '/orgs', customer.key, { name: 'Cycle Org' })).json() as { id: string };
    const second = await send('POST', `/orgs/${again.id}/keys`, customer.key, { name: 'k2', permissions: ['scan'] });
    expect(second.statusCode).toBe(403);
    expect(second.json().error).toBe('org_key_requires_payer');
    expect(keyIds()).toEqual([customer.id]);
  });

  it('H3-6. no other route hands a customer a new or payer-less key', async () => {
    const customer = payingCustomer();
    const before = getKeyStore().validateById(customer.id)!;
    const attempts = [
      await send('POST', '/keys', customer.key, { name: 'k', permissions: ['scan'] }),
      await send('PATCH', `/keys/${customer.id}`, customer.key, { stripeCustomerId: null }),
      await send('PATCH', `/keys/${customer.id}`, customer.key, { claimCap: 10_000 }),
      await send('POST', `/keys/${customer.id}/rotate`, customer.key),
      await send('POST', `/keys/${customer.id}/rotate-now`, customer.key),
    ];
    for (const res of attempts) expect(res.statusCode).toBe(403);
    const gql = await app.inject({
      method: 'POST', url: '/graphql',
      headers: { 'x-api-key': customer.key, 'content-type': 'application/json' },
      payload: JSON.stringify({ query: 'mutation { createKey(name: "gql") { id } }' }),
    });
    expect(gql.json().data?.createKey ?? null).toBeNull();
    expect(gql.json().errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(keyIds()).toEqual([customer.id]);
    const after = getKeyStore().validateById(customer.id)!;
    expect({ stripeCustomerId: after.stripeCustomerId, claimCap: after.claimCap, keyPrefix: after.keyPrefix })
      .toEqual({ stripeCustomerId: before.stripeCustomerId, claimCap: before.claimCap, keyPrefix: before.keyPrefix });
  });
});

describe('H3. admin and server-key org flows work as before', () => {
  it('H3-7. the server key mints a metered org key at the default cap (201)', async () => {
    const org = (await send('POST', '/orgs', SERVER_KEY, { name: 'Server Org' })).json() as { id: string };
    const res = await send('POST', `/orgs/${org.id}/keys`, SERVER_KEY, { name: 'ci', permissions: ['scan'] });
    expect(res.statusCode).toBe(201);
    expect(res.json().key).toBeTruthy();
    expect(getKeyStore().validateById(res.json().keyId as string)).toMatchObject({ permissions: ['scan'], metered: true, claimCap: 1000 });
    expect(getOrgStore().get(org.id)!.keys).toHaveLength(1);
  });

  it('H3-8. an admin keystore key that owns an org mints scan and admin org keys (201)', async () => {
    const operator = getKeyStore().create('operator', ['admin', 'scan']);
    const org = (await send('POST', '/orgs', operator.key, { name: 'Ops Org' })).json() as { id: string };
    const scanKey = await send('POST', `/orgs/${org.id}/keys`, operator.key, { name: 'ci', permissions: ['scan'] });
    expect(scanKey.statusCode).toBe(201);
    const adminKey = await send('POST', `/orgs/${org.id}/keys`, operator.key, { name: 'ops', permissions: ['admin'] });
    expect(adminKey.statusCode).toBe(201);
    expect(getOrgStore().get(org.id)!.keys).toHaveLength(2);
  });

  it('H3-9. with customer keys closed, a customer still gets customer_keys_closed', async () => {
    delete process.env.FAULTLINE_CUSTOMER_KEYS;
    const customer = payingCustomer();
    const org = (await send('POST', '/orgs', customer.key, { name: 'Closed Org' })).json() as { id: string };
    const res = await send('POST', `/orgs/${org.id}/keys`, customer.key, { name: 'k', permissions: ['scan'] });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('customer_keys_closed');
  });
});

describe('H3. a payer-less org key is refused at scan admission', () => {
  /**
   * An org key as one minted before the mint guard would be: issued straight
   * into the keystore with the default billing of every non-admin key
   * (metered, claimCap 1000, no stripeCustomerId) and listed as one of the
   * org's keys. Nothing about it says who pays.
   */
  function preFixOrgKey(): { key: string; id: string; orgId: string } {
    const owner = getKeyStore().create('operator', ['admin', 'scan']);
    const org = getOrgStore().create({ name: 'Legacy Org' }, owner.id);
    const issued = getKeyStore().create(`[${org.slug}] ci`, ['scan'], undefined, issuedKeyBilling(['scan']));
    org.keys.push({ keyId: issued.id, keyName: 'ci', addedAt: new Date().toISOString(), addedBy: owner.id });
    return { key: issued.key, id: issued.id, orgId: org.id };
  }

  it('H3-10. a metered org key with no payer gets 402 org_key_requires_payer before any provider call', async () => {
    const legacy = preFixOrgKey();
    // The key really is the case the finding names: metered, capped, non-admin, no payer.
    expect(getKeyStore().validateById(legacy.id)).toMatchObject({ permissions: ['scan'], metered: true, claimCap: 1000 });
    expect(getKeyStore().validateById(legacy.id)?.stripeCustomerId).toBeUndefined();
    expect(getOrgStore().get(legacy.orgId)!.keys.map((k) => k.keyId)).toEqual([legacy.id]);

    const res = await send('POST', '/scan', legacy.key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect({ status: res.statusCode, body: res.json(), extract: calls.extract, verify: calls.verify, rows: ledgerRows().length })
      .toEqual({ status: 402, body: { error: 'org_key_requires_payer' }, extract: 0, verify: 0, rows: 0 });
    expect(getClaimMeter().reservedFor(legacy.id)).toBe(0);
  });

  it('H3-11. an admin-minted org key is refused until an admin gives it a payer; then it scans and bills that payer', async () => {
    const org = (await send('POST', '/orgs', SERVER_KEY, { name: 'Billed Org' })).json() as { id: string };
    const minted = await send('POST', `/orgs/${org.id}/keys`, SERVER_KEY, { name: 'ci', permissions: ['scan'] });
    expect(minted.statusCode).toBe(201);
    const { key, keyId } = minted.json() as { key: string; keyId: string };
    expect(getKeyStore().validateById(keyId)).toMatchObject({ metered: true, claimCap: 1000, orgId: org.id });

    const refused = await send('POST', '/scan', key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toEqual({ error: 'org_key_requires_payer' });
    expect(calls.extract + calls.verify).toBe(0);

    expect((await send('PATCH', `/keys/${keyId}`, SERVER_KEY, { stripeCustomerId: PAYER })).statusCode).toBe(200);
    const served = await send('POST', '/scan', key, { text: sentences(2), provider: ENGINE_PROVIDER });
    expect(served.statusCode).toBe(200);
    const rows = ledgerRows().filter((r) => r.keyId === keyId);
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.stripeCustomerId === PAYER)).toBe(true);
  });

  it('H3-12. the refusal survives a restart (the org store is in memory) and the org\'s deletion', async () => {
    process.env.FAULTLINE_KEYSTORE_FILE = join(dir, 'keystore.json');
    resetKeyStore();
    const org = (await send('POST', '/orgs', SERVER_KEY, { name: 'Restart Org' })).json() as { id: string };
    const minted = await send('POST', `/orgs/${org.id}/keys`, SERVER_KEY, { name: 'ci', permissions: ['scan'] });
    expect(minted.statusCode).toBe(201);
    const { key, keyId } = minted.json() as { key: string; keyId: string };
    expect((await send('DELETE', `/orgs/${org.id}`, SERVER_KEY)).statusCode).toBe(204);
    // A restart: the org store starts empty, the keystore is read back from its file.
    resetOrgStore();
    resetKeyStore();
    expect(getOrgStore().isOrgKey(keyId)).toBe(false);
    expect(getKeyStore().validateById(keyId)).toMatchObject({ orgId: org.id, metered: true });
    const res = await send('POST', '/scan', key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toEqual({ error: 'org_key_requires_payer' });
    expect(calls.extract + calls.verify).toBe(0);
    expect(ledgerRows()).toEqual([]);
  });

  it('H3-13. background work: a payer-less org key cannot queue a scan, a job or a schedule, and a runner never runs one', async () => {
    const legacy = preFixOrgKey();
    const submits: Array<[string, object]> = [
      ['/queue/scans', { text: sentences(1), provider: ENGINE_PROVIDER }],
      ['/jobs', { text: sentences(1), provider: ENGINE_PROVIDER, schedule: 'hourly' }],
      ['/schedules', { text: sentences(1), provider: ENGINE_PROVIDER, cron: '0 0 * * 0', name: 'n' }],
    ];
    for (const [url, body] of submits) {
      const res = await send('POST', url, legacy.key, body);
      expect(res.statusCode, url).toBe(402);
      expect(res.json(), url).toEqual({ error: 'org_key_requires_payer' });
    }
    // A runner reserves through the same check when it runs.
    let ran = false;
    await expect(meteredScan(legacy.id, 8, randomUUID(), ENGINE_PROVIDER, async () => { ran = true; return {}; }))
      .rejects.toMatchObject({ name: 'ClaimMeterRefusedError', statusCode: 402, body: { error: 'org_key_requires_payer' } });
    expect(ran).toBe(false);
    expect(calls.extract + calls.verify).toBe(0);
    expect(ledgerRows()).toEqual([]);
  });

  it('H3-14. unaffected: a payer-less key outside any org, an org key with a payer, an admin org key and the server key are served', async () => {
    const plain = getKeyStore().create('plain customer', ['scan'], undefined, issuedKeyBilling(['scan']));
    const plainScan = await send('POST', '/scan', plain.key, { text: sentences(1), provider: ENGINE_PROVIDER });
    expect(plainScan.statusCode).toBe(200);
    expect(ledgerRows().filter((r) => r.keyId === plain.id).map((r) => r.stripeCustomerId)).toEqual([null]);

    const paid = preFixOrgKey();
    getKeyStore().update(paid.id, { stripeCustomerId: PAYER });
    expect((await send('POST', '/scan', paid.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect(ledgerRows().filter((r) => r.keyId === paid.id).map((r) => r.stripeCustomerId)).toEqual([PAYER]);

    const org = (await send('POST', '/orgs', SERVER_KEY, { name: 'Admin Key Org' })).json() as { id: string };
    const adminOrgKey = await send('POST', `/orgs/${org.id}/keys`, SERVER_KEY, { name: 'ops', permissions: ['admin'] });
    expect(adminOrgKey.statusCode).toBe(201);
    expect((await send('POST', '/scan', adminOrgKey.json().key as string, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect((await send('POST', '/scan', SERVER_KEY, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
  });

  it('H3-15. with the claim meter off nothing is billed, and an org key with no payer runs as before', async () => {
    delete process.env.FAULTLINE_CLAIM_METER;
    const legacy = preFixOrgKey();
    expect((await send('POST', '/scan', legacy.key, { text: sentences(1), provider: ENGINE_PROVIDER })).statusCode).toBe(200);
    expect(ledgerRows()).toEqual([]);
  });
});
