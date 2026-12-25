/** What the API keeps in memory is counted in places: taken before anything is spent, a share for each person, ended by time only. */
// Validates: GoPMO 1.18.11.41
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { Places, places, resetPlaces } from '../src/store/places.js';
import { personOf, personOfKey } from '../src/lib/person.js';
import { getScanStore, resetScanStore } from '../src/store/scans.js';
import { getScanCache, resetCache } from '../src/store/cache.js';
import { getScanQueue, resetScanQueue } from '../src/store/scan-queue.js';
import { getJobScheduler, getJobStore, resetJobStore } from '../src/store/jobs.js';
import { getScheduleRunner, getScheduleStore, resetScheduleRunner, resetScheduleStore } from '../src/store/schedules.js';
import { getAuditLogger, resetAuditLogger } from '../src/store/audit.js';
import { buildServer } from '../src/server.js';
import { pushNewest } from '../src/store/newest.js';
import { scan } from '@nxtg/faultline/cli/scan.js';

vi.mock('@nxtg/faultline/cli/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nxtg/faultline/cli/scan.js')>();
  return { ...actual, scan: vi.fn(actual.scan) };
});
const scanSpy = vi.mocked(scan);
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('places', () => {
  it('are taken in one step or not at all, and given back once', () => {
    const row = new Places(10);
    const batch = row.take(8)!;
    expect(row.take(3)).toBeUndefined();
    expect(row.taken).toBe(8);
    batch.free();
    batch.free();
    expect(row.taken).toBe(0);
    expect(row.take(10)).toBeDefined();
  });

  it('nobody has more than a share; without a person they count for the total only', () => {
    const row = new Places(10, 4);
    const a = row.take(4, 'a')!;
    expect(row.full(1, 'a')).toBe('share');
    expect(row.take(1, 'a')).toBeUndefined();
    expect(row.take(4, 'b')).toBeDefined();
    expect(row.take(2)).toBeDefined();
    expect(row.full(1, 'c')).toBe('all');
    a.free();
    expect([row.takenBy('a'), row.takenBy('b'), row.taken]).toEqual([0, 4, 6]);
    expect(row.take(1, 'a')).toBeDefined();
  });

  it('say once when many are taken, and again after there was room', () => {
    const say = vi.fn();
    const row = new Places(10, 10, 6, say);
    row.take(5);
    const more = row.take(3)!;
    more.free();
    expect(say).toHaveBeenCalledTimes(1);
    const all = row.take(5)!;
    expect(say).toHaveBeenCalledTimes(2);
    row.take(0);
    all.free();
    expect(say).toHaveBeenCalledTimes(2);
  });

  it('work nobody waits for gets its turn in the order it came, never past the others', async () => {
    const row = new Places(1);
    const first = await row.turn();
    const order: string[] = [];
    const later = ['b', 'c'].map(async (name) => { const place = await row.turn(); order.push(name); return place; });
    await settled();
    expect(order).toEqual([]);
    first.free();
    const b = await later[0]!;
    expect(order).toEqual(['b']);
    expect(row.taken).toBe(1);
    b.free();
    (await later[1]!).free();
    expect(order).toEqual(['b', 'c']);
    expect(row.taken).toBe(0);
  });
});

describe('a person', () => {
  const saved = process.env.FAULTLINE_API_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.FAULTLINE_API_KEY; else process.env.FAULTLINE_API_KEY = saved; });
  const asked = (keyId: string, ref?: string) => personOf({ keyId, headers: ref === undefined ? {} : { 'x-faultline-user-ref': ref } } as unknown as FastifyRequest);

  it('is the key, and behind the website key the one it names; an outside key cannot name anybody', () => {
    process.env.FAULTLINE_API_KEY = 'server-key';
    expect(asked('admin', 'user_0001')).not.toBe(asked('admin', 'user_0002'));
    expect(asked('admin')).toBeUndefined();
    expect(asked('key-1', 'user_0001')).toBe(asked('key-1', 'user_0002'));
    expect(asked('key-1')).toBe(personOfKey('key-1'));
    expect(personOfKey('admin')).toBeUndefined();
  });
});

describe('what the stores keep', () => {
  beforeEach(() => { resetPlaces(); resetScanStore(); resetCache(); resetScanQueue(); resetJobStore(); resetScheduleStore(); resetScheduleRunner(); scanSpy.mockReset(); });
  afterEach(() => { resetScanStore(); resetCache(); resetScanQueue(); resetJobStore(); resetScheduleStore(); resetPlaces(); });
  const result = (why: string) => ({ claims: [{ id: 'c1', text: 'It rose.' }], verifications: { c1: { claimId: 'c1', status: 'supported', explanation: why, sources: [{ title: 's', uri: 'https://e.example/1' }] } } });
  const answers = () => scanSpy.mockResolvedValue({ ...result('ok'), overallRisk: 'low' } as never);

  it('comes back as it was', () => {
    const { id } = getScanStore().record('k', 'the text', result('why'));
    getScanCache().set('k', 'the text', 'openai', result('why'));
    const item = getScanQueue().enqueue('k', 1, 'the text', 'openai');
    expect(getScanStore().getById(id)).toMatchObject({ text: 'the text', result: result('why') });
    expect(getScanCache().get('k', 'the text', 'openai')!.result).toEqual(result('why'));
    const read = getScanQueue().get(item.id)!;
    expect(read).toMatchObject({ text: 'the text', status: 'pending' });
    expect(read).not.toHaveProperty('place');
  });

  it('the newest 200 repeats stay', () => {
    for (let i = 0; i < 201; i++) getScanCache().set('k', `t${i}`, 'openai', result('why'));
    expect(getScanCache().stats().size).toBe(200);
    expect(getScanCache().get('k', 't0', 'openai')).toBeNull();
    expect(getScanCache().get('k', 't200', 'openai')).not.toBeNull();
  });

  it('a key has 100 queued scans waiting; a cancelled one gives its place back', () => {
    const items = Array.from({ length: 100 }, () => getScanQueue().enqueue('k', 1, 't', 'mock'));
    expect(() => getScanQueue().enqueue('k', 1, 't', 'mock')).toThrow(expect.objectContaining({ reason: 'busy' }));
    expect(getScanQueue().enqueue('other', 1, 't', 'mock').status).toBe('pending');
    getScanQueue().cancel(items[0]!.id);
    expect(getScanQueue().enqueue('k', 1, 't', 'mock').status).toBe('pending');
  });

  it('each person of the website has a share of what waits and what stands', async () => {
    const before = process.env.FAULTLINE_API_KEY;
    process.env.FAULTLINE_API_KEY = 'the-website-key-of-this-test';
    resetPlaces({ queued: new Places(10, 2), standing: new Places(10, 2) });
    const server = await buildServer();
    try {
      const send = async (url: string, person: string, payload: object) => (await server.inject({ method: 'POST', url, headers: { 'x-api-key': 'the-website-key-of-this-test', 'x-faultline-user-ref': person }, payload }));
      const queue = (person: string) => send('/queue/scans', person, { text: 'It rose 5%.', provider: 'mock' });
      const job = (person: string) => send('/jobs', person, { text: 'It rose 5%.', provider: 'mock', schedule: '0 * * * *' });
      const schedule = (person: string) => send('/schedules', person, { name: 's', cron: '0 0 1 1 *', text: 'It rose 5%.', provider: 'mock' });
      for (const [one, two, ok] of [[queue, queue, 202], [job, schedule, 201]] as const) {
        expect((await one('person-aaaa')).statusCode).toBe(ok);
        expect((await two('person-aaaa')).statusCode).toBe(ok);
        for (const more of [one, two]) {
          const refused = await more('person-aaaa');
          expect([refused.statusCode, refused.json().reason]).toEqual([503, 'busy']);
        }
        expect((await one('person-bbbb')).statusCode).toBe(ok);
      }
    } finally {
      await server.close();
      if (before === undefined) delete process.env.FAULTLINE_API_KEY; else process.env.FAULTLINE_API_KEY = before;
    }
  });

  it('a schedule paused while it waits is not run, one started by hand is, and a second start by hand is refused', async () => {
    const before = process.env.FAULTLINE_API_KEY;
    process.env.FAULTLINE_API_KEY = 'the-website-key-of-this-test';
    resetPlaces({ background: new Places(1) });
    answers();
    const server = await buildServer();
    const trigger = (id: string) => server.inject({ method: 'POST', url: `/schedules/${id}/trigger`, headers: { 'x-api-key': 'the-website-key-of-this-test' } });
    try {
      const store = getScheduleStore();
      const schedule = store.create({ name: 's', cron: '0 * * * *', text: 'It rose 5%.', provider: 'mock' }, 'admin');
      let holder = await places.background.turn();
      const planned = getScheduleRunner().runSchedule(schedule);
      store.update(schedule.id, { status: 'paused' });
      holder.free();
      await planned;
      expect(scanSpy).not.toHaveBeenCalled();

      holder = await places.background.turn();
      expect((await trigger(schedule.id)).statusCode).toBe(202);
      const second = await trigger(schedule.id);
      expect([second.statusCode, second.json().error]).toEqual([409, 'A run of this schedule is waiting or at work. No second one was started.']);
      holder.free();
      await vi.waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(getScheduleRunner().isAtWork(schedule.id)).toBe(false));
    } finally {
      await server.close();
      if (before === undefined) delete process.env.FAULTLINE_API_KEY; else process.env.FAULTLINE_API_KEY = before;
    }
  });

  it('of finished queued scans a fetched one goes first, then the oldest of whoever has the most', async () => {
    const queue = getScanQueue();
    const finish = (key: string) => { const { id } = queue.enqueue(key, 1, 't', 'mock'); queue.cancel(id); return id; };
    const quiet = finish('quiet');
    const busy = Array.from({ length: 499 }, () => finish('busy'));
    queue.markFetched(busy[300]!);
    finish('busy');
    expect(queue.get(busy[300]!)).toBeUndefined();
    finish('busy');
    expect(queue.get(busy[0]!)).toBeUndefined();
    expect(queue.get(quiet)?.status).toBe('cancelled');
    expect(queue.getStats().total).toBe(500);
  });

  it('a recurring job is refused when its key has 20, and deleting one makes room', () => {
    const store = getJobStore();
    const make = () => store.create({ text: 'The text.', schedule: '* * * * *', owner: { keyId: 'k', caller: null } });
    const ids = Array.from({ length: 20 }, () => make().id);
    expect(make).toThrow(expect.objectContaining({ reason: 'busy', message: 'There is no place for another recurring job. Delete one first. Nothing was checked and nothing was charged.' }));
    store.delete(ids[0]!);
    const job = make();
    expect(job.text).toBe('The text.');
    expect(JSON.parse(JSON.stringify(job)).text).toBe('The text.');
  });

  for (const kind of ['recurring job', 'schedule'] as const) {
    it(`a ${kind} is started once, and has its next time from then on`, async () => {
      resetPlaces({ background: new Places(1) });
      answers();
      const holder = await places.background.turn();
      const inAnHour = () => new Date(Date.now() - 1_000).toISOString();
      if (kind === 'schedule') {
        const schedule = getScheduleStore().create({ name: 's', cron: '0 * * * *', text: 'It rose 5%.', provider: 'mock' }, 'k');
        schedule.nextRunAt = inAnHour();
      } else {
        const job = getJobStore().create({ text: 'It rose 5%.', schedule: '0 * * * *', provider: 'mock' });
        getJobStore().update(job.id, { nextRunAt: inAnHour() });
      }
      const tick = () => void (kind === 'schedule' ? getScheduleRunner() : getJobScheduler()).tick();
      tick(); tick(); tick();
      await settled();
      expect(scanSpy).not.toHaveBeenCalled();
      holder.free();
      await vi.waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
      tick();
      await settled();
      expect(scanSpy).toHaveBeenCalledTimes(1);
      const next = kind === 'schedule' ? getScheduleStore().list()[0]!.nextRunAt! : getJobStore().list()[0]!.nextRunAt;
      expect(Date.parse(next)).toBeGreaterThan(Date.now());
    });

    it(`a ${kind} that is due again while its last run waits is in line once`, async () => {
      resetPlaces({ background: new Places(1) });
      answers();
      const holder = await places.background.turn();
      const due = () => new Date(Date.now() - 1_000).toISOString();
      const schedule = kind === 'schedule' ? getScheduleStore().create({ name: 's', cron: '* * * * *', text: 'It rose 5%.', provider: 'mock' }, 'k') : undefined;
      const job = kind === 'schedule' ? undefined : getJobStore().create({ text: 'It rose 5%.', schedule: '* * * * *', provider: 'mock' });
      for (let i = 0; i < 3; i++) {
        if (schedule) schedule.nextRunAt = due();
        if (job) getJobStore().update(job.id, { nextRunAt: due() });
        void (kind === 'schedule' ? getScheduleRunner() : getJobScheduler()).tick();
      }
      holder.free();
      await vi.waitFor(() => expect(places.background.taken).toBe(0));
      await settled();
      expect(scanSpy).toHaveBeenCalledTimes(1);
    });

    it(`a ${kind} deleted while it waits for its turn is not run`, async () => {
      resetPlaces({ background: new Places(1) });
      answers();
      const holder = await places.background.turn();
      if (kind === 'schedule') {
        const schedule = getScheduleStore().create({ name: 's', cron: '0 * * * *', text: 'It rose 5%.', provider: 'mock' }, 'k');
        void getScheduleRunner().runSchedule(schedule);
        getScheduleStore().delete(schedule.id);
      } else {
        const job = getJobStore().create({ text: 'It rose 5%.', schedule: '0 * * * *', provider: 'mock' });
        void getJobScheduler().triggerJob(job.id);
        getJobStore().delete(job.id);
      }
      holder.free();
      await settled();
      expect(scanSpy).not.toHaveBeenCalled();
      expect(places.background.taken).toBe(0);
    });
  }

  it('records of requests keep the newest', () => {
    const list: number[] = [];
    for (let i = 0; i < 1_000; i++) pushNewest(list, i, 100);
    expect(list.length).toBeLessThanOrEqual(105);
    expect(list.at(-1)).toBe(999);
    resetAuditLogger();
    for (let i = 0; i < 21_100; i++) getAuditLogger().log({ timestamp: '', keyId: 'k', endpoint: `/${i}`, method: 'GET', statusCode: 200, latencyMs: 1 });
    expect(getAuditLogger().getEntries().length).toBeLessThanOrEqual(21_000);
    expect(getAuditLogger().getEntries().at(-1)!.endpoint).toBe('/21099');
    resetAuditLogger();
  });
});
