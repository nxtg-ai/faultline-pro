import type { FastifyRequest } from 'fastify';
import { isServerKeyId } from '../plugins/consensus-entitlement.js';

const USER_REF_HEADER = 'x-faultline-user-ref';
const USER_REF_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Who the request is for, inside its key. All web traffic arrives on
 * faultline-web's one server key, so fw names the user with x-faultline-user-ref
 * (an HMAC of the Clerk id). The header is trusted only from the server's own key,
 * by the same check as x-user-tier (isServerKeyId); from any other key, or when
 * malformed, it is ignored and the key counts as one user.
 *
 * The name stays in memory: it is never written to a log, a ledger or an answer.
 */
export function resolveUserRef(request: FastifyRequest): string {
  const keyId = request.keyId ?? 'unknown';
  if (!isServerKeyId(keyId)) return keyId;
  const raw = request.headers[USER_REF_HEADER];
  const header = Array.isArray(raw) ? raw[0] : raw;
  return header !== undefined && USER_REF_PATTERN.test(header) ? header : keyId;
}

/** The person whose share a request counts against (store/places.ts). Undefined: the website named nobody, and it counts for the total only. */
export function personOf(request: FastifyRequest): string | undefined {
  const keyId = request.keyId ?? 'unknown';
  const ref = resolveUserRef(request);
  return isServerKeyId(keyId) && ref === keyId ? undefined : `${keyId}\u0000${ref}`;
}

/** The same for work a key left to be done later: nobody in particular for the website's key. */
export const personOfKey = (keyId: string): string | undefined => (isServerKeyId(keyId) ? undefined : `${keyId}\u0000${keyId}`);

let unnamed = 0;

/** Personal share of a scan, counting how often the website named nobody: a number only, to see whether the names arrive. */
export function scanPersonOf(request: FastifyRequest): string | undefined {
  const person = personOf(request);
  if (person === undefined) unnamed += 1;
  return person;
}

export const unnamedScans = (): number => unnamed;
