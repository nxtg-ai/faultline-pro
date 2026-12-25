import { Transform, type Readable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import { places, type Place } from '../store/places.js';
import { BusyError } from './extraction-failure.js';
import { personOf } from './person.js';
import { atEnd } from './request-end.js';

/** The bodies of requests are counted in bytes (places.bodies), taken as their bytes arrive: a slow or false sender takes no more than it sends. */
const held = new WeakMap<FastifyRequest, Place[]>();

/** Count `bytes` more of this request's body. Throws BusyError when there is no room for them, or its person has a share already. */
export function takeBody(request: FastifyRequest, bytes: number): void {
  const more = places.bodies.take(bytes, personOf(request));
  if (more === undefined) throw new BusyError();
  const holds = held.get(request);
  if (holds !== undefined) {
    holds.push(more);
    return;
  }
  held.set(request, [more]);
  atEnd(request, () => bodyOver(request));
}

/** The body is let go, or counted elsewhere from now on. */
export function bodyOver(request: FastifyRequest): void {
  for (const hold of held.get(request) ?? []) hold.free();
  held.delete(request);
}

const isMultipart = (request: FastifyRequest): boolean => /^multipart\//i.test(String(request.headers['content-type'] ?? ''));

/** The handler has what it needs of the body as an object; only an uploaded file is still there as it came. */
export function bodyRead(request: FastifyRequest): void {
  if (!isMultipart(request)) bodyOver(request);
}

/** `payload`, counted as it arrives. The parts of an upload are read past this stream: their routes count them (takeBody). */
export function countedBody(request: FastifyRequest, payload: Readable): Readable {
  if (isMultipart(request)) return payload;
  const counted = Object.assign(new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try {
        takeBody(request, chunk.length);
      } catch (error) {
        done(error as Error);
        return;
      }
      // Fastify compares this with the length the sender stated.
      counted.receivedEncodedLength += chunk.length;
      done(null, chunk);
    },
  }), { receivedEncodedLength: 0 });
  // Not pipeline(): it would end the connection on a refusal, and the sender would never read the answer.
  payload.on('error', (error) => counted.destroy(error));
  payload.on('close', () => { if (!payload.readableEnded) counted.destroy(); });
  payload.pipe(counted);
  return counted;
}

/**
 * After the answer: what is still to come of a refused body is read and thrown away, so
 * that the connection is free for the next request.
 */
export function dropRest(request: FastifyRequest): void {
  if (request.raw.complete) return;
  request.raw.unpipe();
  request.raw.resume();
}
