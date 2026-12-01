/**
 * A key's payer is set once (docs/billing-event.md, rule 5).
 *
 * A key's `stripeCustomerId` is the customer billed for its claims. Moving
 * billing to another customer is done by issuing a new key and retiring the
 * old one, never by changing the payer in place: whoever holds the key's secret
 * would otherwise keep submitting work the new payer pays for, and work already
 * accepted for one payer (a queued scan, a job, a schedule) would run and bill
 * under the other.
 *
 * So, for any request that would change `stripeCustomerId`:
 * - a key that has a payer keeps it: a different value, or clearing it, is refused;
 * - a key with no payer may be given one only while nothing has been accepted
 *   on it: no usage row in the claim record, no open reservation, no queued or
 *   running scan, no job, no schedule, no open bulk upload and no open full-scan
 *   job. Otherwise it is refused the same way.
 * Repeating the payer a key already has, or `null` on a key with none, changes
 * nothing and is allowed.
 *
 * `PATCH /keys/:id` is the only path that changes a key's payer after it is
 * issued (`POST /keys` sets it at issue; GraphQL `createKey` and
 * `POST /orgs/:id/keys` cannot set it). It calls this check before it changes
 * anything, so a refused patch applies none of its fields.
 */
import type { ApiKey } from '../store/keys.js';
import { getClaimMeter } from '../store/claim-meter.js';

export const PAYER_CHANGE_REQUIRES_NEW_KEY = { error: 'payer_change_requires_new_key' } as const;

/**
 * Each store that holds work to run later registers a probe here when its
 * module loads: the scan queue, scheduled jobs, schedules, bulk uploads and
 * full-scan jobs. The stores register themselves (rather than this module
 * importing them) so that the key routes do not import the scan engine. A
 * store that was never loaded holds no work. tests/payer-binding.test.ts
 * checks that the real server registers all five.
 */
const acceptedWorkProbes = new Map<string, (keyId: string) => boolean>();

export function registerAcceptedWork(name: string, probe: (keyId: string) => boolean): void {
  acceptedWorkProbes.set(name, probe);
}

/** The names of the registered probes, for the registration test. */
export function acceptedWorkProbeNames(): string[] {
  return [...acceptedWorkProbes.keys()].sort();
}

/**
 * True when work has been accepted on `keyId`: a usage or void row in any
 * period, claims held by an open reservation (a scan, stream or full-scan job
 * in flight), or background work that will run later.
 */
export function hasAcceptedWork(keyId: string): boolean {
  const meter = getClaimMeter();
  if (meter.hasRowsFor(keyId) || meter.reservedFor(keyId) > 0) return true;
  for (const probe of acceptedWorkProbes.values()) {
    if (probe(keyId)) return true;
  }
  return false;
}

/**
 * True when setting `next` as the payer of `current` must be refused with
 * `409 payer_change_requires_new_key`. `next` undefined means the request does
 * not touch the payer.
 */
export function payerChangeRefused(current: ApiKey, next: string | null | undefined): boolean {
  if (next === undefined) return false;
  const now = current.stripeCustomerId ?? null;
  if (next === now) return false;
  if (now !== null) return true;
  return hasAcceptedWork(current.id);
}
