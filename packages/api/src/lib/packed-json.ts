import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { Readable } from 'node:stream';

/**
 * A value kept as compressed JSON. A store that keeps whole texts, claims or verdicts
 * keeps them like this: they take a fraction of the memory.
 */
export class PackedJson<T = unknown> {
  private readonly packed: Uint8Array;

  private constructor(packed: Uint8Array) {
    // zlib answers with a piece of a 16 KB block, and a small value would keep the whole block.
    this.packed = packed.byteLength === packed.buffer.byteLength ? packed : new Uint8Array(packed);
  }

  static of<T>(value: T): PackedJson<T> {
    return PackedJson.ofJson<T>(JSON.stringify(value));
  }

  static ofJson<T>(json: string): PackedJson<T> {
    return new PackedJson<T>(deflateRawSync(json, { level: 1 }));
  }

  /** JSON that was compressed elsewhere (lib/text-reader-process.ts). */
  static ofBytes<T>(packed: Uint8Array): PackedJson<T> {
    return new PackedJson<T>(packed);
  }

  get bytes(): number {
    return this.packed.byteLength;
  }

  json(): string {
    return inflateRawSync(this.packed).toString('utf8');
  }

  value(): T {
    return JSON.parse(this.json()) as T;
  }
}

const CHUNK_CHARS = 65_536;
/** An answer of tens of megabytes takes a second to unpack: after each such stretch others get their turn. */
const STRETCH_MS = 10;

function* jsonTokens(value: unknown): Generator<string> {
  if (value instanceof PackedJson) {
    yield value.json();
  } else if (Array.isArray(value)) {
    yield '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield ',';
      yield* jsonTokens(value[i] ?? null);
    }
    yield ']';
  } else if (value !== null && typeof value === 'object') {
    yield '{';
    let first = true;
    for (const [key, member] of Object.entries(value)) {
      if (member === undefined) continue;
      yield `${first ? '' : ','}${JSON.stringify(key)}:`;
      first = false;
      yield* jsonTokens(member);
    }
    yield '}';
  } else {
    yield JSON.stringify(value) ?? 'null';
  }
}

function* chunksOf(value: unknown): Generator<Buffer> {
  let chunk = '';
  for (const token of jsonTokens(value)) {
    chunk += token;
    if (chunk.length < CHUNK_CHARS) continue;
    yield Buffer.from(chunk);
    chunk = '';
  }
  if (chunk !== '') yield Buffer.from(chunk);
}

async function* inStretches(chunks: Iterable<Buffer>): AsyncGenerator<Buffer> {
  let since = performance.now();
  for (const chunk of chunks) {
    yield chunk;
    if (performance.now() - since < STRETCH_MS) continue;
    await new Promise((resolve) => setImmediate(resolve));
    since = performance.now();
  }
}

/**
 * `value` as JSON.stringify writes it, with each PackedJson in it as the value it holds.
 * Written as fast as the reader takes it, so a large answer never stands whole in memory.
 * For plain data only: an object with a toJSON of its own is not supported.
 */
export function jsonStream(value: unknown): Readable {
  return Readable.from(inStretches(chunksOf(value)), { objectMode: false, highWaterMark: CHUNK_CHARS });
}
