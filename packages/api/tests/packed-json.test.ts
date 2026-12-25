/** A large answer is sent in stretches: the service answers others in between. */
// Validates: GoPMO 1.18.11.41
import { expect, it } from 'vitest';
import { jsonStream, PackedJson } from '../src/lib/packed-json.js';

it('a large answer is whole, and others get their turn while it is sent', async () => {
  const verdict = { why: Array.from({ length: 1_500 }, (_, i) => `fact ${i} é`).join(' '), sources: [{ uri: 'https://example.org/a' }] };
  const packed = PackedJson.of(verdict);
  const value = { id: 'x', left: undefined, progress: Array.from({ length: 1_500 }, () => packed) };
  let turns = 0;
  let sending = true;
  const others = (): void => { turns += 1; if (sending) setImmediate(others); };
  setImmediate(others);
  let bytes = 0;
  let head = '';
  const started = performance.now();
  for await (const chunk of jsonStream(value)) {
    bytes += (chunk as Buffer).length;
    if (head.length < 100) head += (chunk as Buffer).toString().slice(0, 100);
  }
  const ms = performance.now() - started;
  sending = false;
  expect(bytes).toBe(Buffer.byteLength(JSON.stringify({ id: 'x', progress: value.progress.map(() => verdict) })));
  expect(head.startsWith('{"id":"x","progress":[{"why":"fact 0 é')).toBe(true);
  // Without the stretches this is 0 or 1, however long it takes.
  expect(turns).toBeGreaterThan(2);
  expect(turns).toBeGreaterThan(ms / 100);
});

it('a small value keeps no more memory than its bytes', () => {
  const value = { why: 'The bridge opened in 1932.' };
  const kept = PackedJson.of(value);
  const { packed } = kept as unknown as { packed: Uint8Array };
  expect(packed.byteLength).toBeGreaterThan(10);
  expect(packed.buffer.byteLength).toBe(packed.byteLength);
  expect(kept.value()).toEqual(value);
});
