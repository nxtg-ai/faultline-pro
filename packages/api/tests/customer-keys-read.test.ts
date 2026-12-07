/**
 * Admin GET /usage reports `customerKeys`: 'open' when a non-admin key would be
 * issued now, 'closed' when not. faultline-web reads it before it takes payment
 * for a key, so it must agree with the mint and must never mint or write
 * (GoPMO 1.18.11.7.10, T-H10 case 1).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildServer } from '../src/server.js';
import { getKeyStore, resetKeyStore } from '../src/store/keys.js';
import type { FastifyInstance } from 'fastify';

const ADMIN = 'ckr-admin-key';
const MEASUREMENT = 'ckr-measurement-key';
const H = { 'x-api-key': ADMIN, 'content-type': 'application/json' };

describe('GET /usage customerKeys', () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    process.env.FAULTLINE_API_KEY = ADMIN;
    process.env.FAULTLINE_MEASUREMENT_KEY = MEASUREMENT;
    delete process.env.FAULTLINE_CUSTOMER_KEYS;
    resetKeyStore();
    server = buildServer();
    await server.ready();
  });

  afterEach(async () => {
    await server.close();
    delete process.env.FAULTLINE_API_KEY;
    delete process.env.FAULTLINE_MEASUREMENT_KEY;
    delete process.env.FAULTLINE_CUSTOMER_KEYS;
  });

  const read = async (key = ADMIN) => {
    const res = await server.inject({ method: 'GET', url: '/usage', headers: { 'x-api-key': key } });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as Record<string, unknown>;
  };

  it('CKR-1. flag unset: the admin read says closed', async () => {
    expect((await read()).customerKeys).toBe('closed');
  });

  it('CKR-2. flag on: the admin read says open', async () => {
    process.env.FAULTLINE_CUSTOMER_KEYS = 'on';
    expect((await read()).customerKeys).toBe('open');
  });

  // The read and the mint run the same check, so for every flag value the read
  // says open exactly when POST /keys issues a non-admin key.
  it.each([[undefined], ['on'], ['ON'], ['1'], ['true'], ['off'], ['']])('CKR-3. flag %j: open exactly when the mint issues a customer key', async (flag) => {
    if (flag === undefined) delete process.env.FAULTLINE_CUSTOMER_KEYS;
    else process.env.FAULTLINE_CUSTOMER_KEYS = flag;
    const state = (await read()).customerKeys;
    expect(['open', 'closed']).toContain(state);
    const mint = await server.inject({ method: 'POST', url: '/keys', headers: H, body: JSON.stringify({ name: 'customer', permissions: ['scan'] }) });
    expect(mint.statusCode).toBe(state === 'open' ? 201 : 403);
    expect(state).toBe(flag === 'on' ? 'open' : 'closed');
  });

  it('CKR-4. the read mints and writes nothing', async () => {
    process.env.FAULTLINE_CUSTOMER_KEYS = 'on';
    const store = getKeyStore();
    const before = store.list().length;
    for (let i = 0; i < 3; i++) expect((await read()).customerKeys).toBe('open');
    expect(store.list().length).toBe(before);
    expect(store.getWriteFailures()).toBe(0);
  });

  it('CKR-5. a customer key and the measurement key never get the field', async () => {
    process.env.FAULTLINE_CUSTOMER_KEYS = 'on';
    const customer = getKeyStore().create('customer', ['scan']);
    const asCustomer = await read(customer.key);
    expect(asCustomer).not.toHaveProperty('customerKeys');
    expect(asCustomer.keyId).toBe(customer.id);
    const asMeasurement = await read(MEASUREMENT);
    expect(asMeasurement).not.toHaveProperty('customerKeys');
    expect(asMeasurement).toHaveProperty('providerBudget');
  });
});
