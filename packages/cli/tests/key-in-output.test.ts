/**
 * What a command prints never holds a key: not when the key is damaged, not when a server
 * repeats it, not when a provider's error quotes it. The keys here are made up.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { callWithKey, hideKeys } from '../lib/hide-key';

const HALVES = ['flk_madeup_FIRSThalf', 'SECONDhalf_madeup'];
const BROKEN = HALVES.join('\n');
const WHOLE = 'flk_madeup_WHOLEkey';

describe('hideKeys', () => {
  beforeEach(() => { vi.stubEnv('FAULTLINE_API_KEY', undefined); vi.stubEnv('GEMINI_API_KEY', undefined); });
  afterEach(() => vi.unstubAllEnvs());

  it('takes out every key of the environment, whole or in the lines it is broken into', () => {
    vi.stubEnv('FAULTLINE_API_KEY', ` ${BROKEN}\n`);
    vi.stubEnv('GEMINI_API_KEY', WHOLE);
    vi.stubEnv('OPENAI_API_KEY', 'lettersonlybutfarlongerthanaword');
    expect(hideKeys(`a ${BROKEN} b ${JSON.stringify(BROKEN)} c ${HALVES[1]} d ${WHOLE} e lettersonlybutfarlongerthanaword.`)).toBe('a [redacted] b "[redacted]" c [redacted] d [redacted] e [redacted].');
  });

  it.each(['test', 'mock', 'key', 'supported', 'explanation'])('leaves the words of a report alone when the key is the word "%s"', (word) => {
    vi.stubEnv('FAULTLINE_API_KEY', word);
    const report = `{"status":"supported","explanation":"A test key of the mock."}`;
    expect(hideKeys(report)).toBe(report);
  });

  it('takes out a key as JSON and an address write it', () => {
    const key = 'flk_1"2\\3\t4';
    expect(hideKeys(`${JSON.stringify({ error: key })} /keys?of=${encodeURIComponent(key)} ${key}`, key)).toBe('{"error":"[redacted]"} /keys?of=[redacted] [redacted]');
  });
});

describe('callWithKey', () => {
  it.each([BROKEN, 'flk_madeup\u2028SECONDhalf', 'flk_madeup\u0000SECONDhalf'])('does not send a key that no request can carry, and does not quote it (%#)', async (key) => {
    const fetchImpl = vi.fn();
    const error = await callWithKey('http://127.0.0.1:9/keys', key, {}, fetchImpl as never).catch((e: Error) => e);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((error as Error).message).toMatch(/^The Faultline API key has a line break or another sign in it/);
    for (const part of key.split(/[\n\u2028\0]/)) expect(String((error as Error).stack)).not.toContain(part);
  });

  it('sends a key without the space and the line end around it, and keeps the other headers', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}'));
    await callWithKey('http://127.0.0.1:9/keys', ` ${WHOLE}\n`, { method: 'POST', headers: { 'content-type': 'application/json' } }, fetchImpl as never);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:9/keys', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': WHOLE } });
  });
});

describe('the real commands', () => {
  let dir: string;
  let server: Server;
  let url: string;
  const asked: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'key-in-output-'));
    writeFileSync(join(dir, 'doc.txt'), 'The bridge opened in 1932.');
    // A server that repeats the key in its answer, as a proxy can.
    server = createServer((req, res) => {
      const key = String(req.headers['x-api-key'] ?? '');
      asked.push(key);
      req.resume().on('end', () => res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `no such key: ${key}` })));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs a bin of the package; gives all it printed and wrote. */
  const run = (bin: string, args: string[], env: Record<string, string>, input?: string): Promise<{ code: number | null; all: string }> => new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve(__dirname, '../bin', bin), ...args], { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir, FAULTLINE_API_URL: url, ...env } });
    let all = '';
    const take = (chunk: Buffer): void => {
      all += chunk;
      if (input !== undefined && /"id":2/.test(all)) child.stdin.end();
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', fail);
    child.on('close', (code) => done({ code, all: all + readdirSync(dir).filter((f) => f.startsWith('out')).map((f) => readFileSync(join(dir, f), 'utf-8')).join('') }));
    if (input === undefined) child.stdin.end('The bridge opened in 1932.');
    else child.stdin.write(input);
  });

  const COMMANDS = [
    ['scan', '--input', 'doc.txt'], ['scan', '--input', 'doc.txt', '--output', 'out.json'], ['guard', '--fail-on', 'unverified'],
    ['stream', '--text', 'The bridge opened in 1932.'], ['keys', 'list'], ['keys', 'rotate', 'k1'], ['scans', 'stale'], ['stats', '--costs'],
  ];
  const parts = (key: string): string[] => key.split('\n').filter(Boolean);

  // Starts eight programs of its own, each loading the TypeScript sources: more than the 5 seconds of a test.
  it.each([['a line break in it', BROKEN], ['a line end behind it', `${WHOLE}\n`], ['nothing wrong', WHOLE]])('no command prints a key with %s', async (_, key) => {
    for (const debug of [{}, { FAULTLINE_DEBUG: '1' }]) {
      const runs = await Promise.all(COMMANDS.map(async (args) => ({ args, ...(await run('faultline.js', args, { FAULTLINE_API_KEY: key, ...debug })) })));
      for (const { args, code, all } of runs) {
        expect(code, args.join(' ')).toBeGreaterThan(0);
        for (const part of parts(key)) expect(all, args.join(' ')).not.toContain(part);
        if (key === BROKEN) expect(all, args.join(' ')).toContain('The Faultline API key has a line break');
      }
    }
    if (key === BROKEN) expect(asked.join()).not.toContain(HALVES[1]);
    else expect(asked).toContain(WHOLE);
  }, 120_000);

  it('an error that is not a text is still told', async () => {
    const other = createServer((req, res) => { req.resume().on('end', () => res.writeHead(500).end('{"error":{"code":"E7"}}')); });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    for (const args of [['keys', 'list'], ['scans', 'stale']]) {
      const { code, all } = await run('faultline.js', args, { FAULTLINE_API_KEY: WHOLE, FAULTLINE_API_URL: `http://127.0.0.1:${(other.address() as AddressInfo).port}` });
      expect({ code, told: all.includes('{"code":"E7"}') }, all).toEqual({ code: 1, told: true });
    }
    await new Promise((done) => other.close(done));
  }, 60_000);

  it('a key given as --api-key is not printed either', async () => {
    for (const key of [BROKEN, WHOLE]) {
      const { all } = await run('faultline.js', ['keys', 'list', '--api-key', key], {});
      for (const part of parts(key)) expect(all).not.toContain(part);
    }
  }, 60_000);

  // Starts the MCP server as a program of its own.
  it.each([['a line break in it', BROKEN], ['nothing wrong', WHOLE]])('the MCP server does not answer with a key that has %s', async (_, key) => {
    const call = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'verify_claims', arguments: { text: 'The bridge opened in 1932.' } } },
    ].map((m) => `${JSON.stringify(m)}\n`).join('');
    const { all } = await run('faultline-mcp.js', [], { FAULTLINE_API_KEY: key }, call);
    expect(all).toContain('Faultline verification failed');
    for (const part of parts(key)) expect(all).not.toContain(part);
  }, 60_000);
});
