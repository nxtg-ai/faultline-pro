/**
 * Who a cached scan belongs to (EP4 Amendment 2 item 7). A cached result is
 * served back only to the same caller: the same API key and, behind
 * faultline-web's one server key, the same user (x-faultline-user-ref,
 * trusted from that key alone; lib/person.ts).
 *
 * Null means "no cache for this request": the server key without a valid
 * user ref could be any of faultline-web's users, so caching under it would
 * share results between them (Fable seat, item 7: fail closed).
 */
import type { FastifyRequest } from 'fastify';
import { personOf } from './person.js';

export const cacheCaller = (request: FastifyRequest): string | null => personOf(request) ?? null;

/**
 * The owner of what this request produces, for webhook delivery
 * (store/webhooks.ts webhookMayReceive): its API key and its caller.
 */
export function requestOwner(request: FastifyRequest): { keyId: string; caller: string | null } {
  return { keyId: request.keyId ?? 'unknown', caller: cacheCaller(request) };
}
