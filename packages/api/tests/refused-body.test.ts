/** A request refused while its body is still arriving: the next request on the same connection is answered. */
// Validates: GoPMO 1.18.11.41
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import { Places, resetPlaces } from '../src/store/places.js';

const KEY = 'the-key-of-the-refused-body-test';
let server: FastifyInstance;
let before: string | undefined;

beforeAll(async () => {
  before = process.env.FAULTLINE_API_KEY;
  process.env.FAULTLINE_API_KEY = KEY;
  server = await buildServer();
  await server.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  await server.close();
  resetPlaces();
  if (before === undefined) delete process.env.FAULTLINE_API_KEY; else process.env.FAULTLINE_API_KEY = before;
});
beforeEach(() => resetPlaces());

const head = (path: string, type: string, length: number, key = KEY): string =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nx-api-key: ${key}\r\nx-faultline-user-ref: person-aaaa\r\ncontent-type: ${type}\r\ncontent-length: ${length}\r\n\r\n`;

const multipart = (field: string, bytes: number): Buffer => Buffer.concat([
  Buffer.from(`--b\r\nContent-Disposition: form-data; name="${field}"; filename="a"\r\nContent-Type: application/pdf\r\n\r\n`),
  Buffer.alloc(bytes, 120),
  Buffer.from('\r\n--b--\r\n'),
]);

/** Sends the request whole and /health right behind it on the same connection. */
function thenHealth(request: string, body: Buffer): Promise<{ statuses: string[] }> {
  return new Promise((resolve) => {
    const socket = connect((server.server.address() as AddressInfo).port, '127.0.0.1');
    let got = '';
    const done = (): void => { clearTimeout(timer); socket.destroy(); resolve({ statuses: [...got.matchAll(/HTTP\/1\.1 (\d+)/g)].map((m) => m[1]!) }); };
    const timer = setTimeout(done, 4_000);
    socket.on('data', (chunk) => { got += chunk.toString('latin1'); if (/HTTP\/1\.1 200[\s\S]*"version"/.test(got)) done(); });
    socket.on('close', done);
    socket.on('error', () => {});
    socket.write(request);
    socket.write(body);
    socket.write('GET /health HTTP/1.1\r\nHost: x\r\n\r\n');
  });
}

for (const [what, path, body, type, places] of [
  ['an upload past the share of bytes', '/scan/upload?provider=mock', multipart('file', 6_000_000), 'multipart/form-data; boundary=b', { bodies: new Places(1_000_000) }],
  ['an archive past the share of bytes', '/scan/bulk?provider=mock', multipart('archive', 6_000_000), 'multipart/form-data; boundary=b', { bodies: new Places(1_000_000) }],
  ['an archive without a place', '/scan/bulk?provider=mock', multipart('archive', 6_000_000), 'multipart/form-data; boundary=b', { archives: new Places(0) }],
  ['a text past the share of bytes', '/scan', Buffer.from(JSON.stringify({ text: 'x'.repeat(900_000) })), 'application/json', { bodies: new Places(100_000) }],
] as const) {
  it(`${what}: refused, and the next request on the connection is answered`, async () => {
    resetPlaces(places);
    const { statuses } = await thenHealth(head(path, type, body.length), body);
    expect(statuses[0]).toBe('503');
    expect(statuses[1]).toBe('200');
  });
}

it('an upload with a wrong key: refused, and the next request on the connection is answered', async () => {
  const body = multipart('file', 6_000_000);
  const { statuses } = await thenHealth(head('/scan/upload', 'multipart/form-data; boundary=b', body.length, 'no-such-key'), body);
  expect(statuses[0]).toBe('401');
  expect(statuses[1]).toBe('200');
});
