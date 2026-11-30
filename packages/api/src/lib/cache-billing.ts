/**
 * The 24-hour scan cache and the claim meter (docs/billing-event.md, rule 3).
 *
 * A repeated request is a new verification and is billed again, with one
 * exception: the same key repeating the same POST /scan or POST /scan/deep
 * request while its result is in the 24-hour scan cache gets the cached result
 * and is not billed twice. The cache entry keeps the scan id its verdicts were
 * billed under (store/cache.ts `billedScanId`); a hit commits under that id, so
 * the usage record's `scanId:claimId` identifier skips every claim already
 * billed. An entry stored while the key was not metered is billed once, on its
 * first metered hit.
 *
 * A hit verifies nothing, so it must not need a claim reservation it will not
 * use. These routes look the cache up ONCE, here, while the reservation is
 * sized: a hit reserves only its claims with no row yet under `billedScanId`
 * (normally none), a miss reserves what the route verifies. The hit (or null) is
 * kept on the request and the handler serves that same hit: looking up again
 * could find the entry expired and run a full scan on a reservation sized for a hit.
 */
import type { FastifyRequest } from 'fastify';
import type { MaxClaims } from '../plugins/claim-meter.js';
import { getScanCache, type CacheHit } from '../store/cache.js';
import { claimIdentifier, getClaimMeter, isClaimMeterEnabled } from '../store/claim-meter.js';
import { cacheCaller } from './cache-caller.js';
import { billableClaims, recordScanId } from './claim-meter.js';

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The scan-cache lookup made while the claim reservation was sized: the hit,
     * or null for a miss or a request the cache does not serve. Undefined when
     * the route made no lookup.
     */
    scanCacheHit?: CacheHit | null;
  }
}

/** What a route looks the cache up by, or null when the request is never served from the cache. */
export interface CacheLookup {
  text: string;
  /** The cache's provider key (`deep:<provider>` for POST /scan/deep). */
  cacheProvider: string;
  /** The provider a billed row names when the verdict names none. */
  billingProvider: string;
  verifyCap?: number;
  /** The limit the request sent (POST /scan `maxClaims`), undefined when none: part of the cache key. */
  requestedLimit?: number;
}

/** A hit's billable claims that have no usage row yet under the scan id it is billed under. */
export function unbilledCachedClaims(hit: CacheHit, billingProvider: string): number {
  if (!isClaimMeterEnabled()) return 0;
  const scanId = recordScanId(hit.billedScanId);
  const meter = getClaimMeter();
  return billableClaims(hit.result, billingProvider).filter((c) => !meter.hasRow(claimIdentifier(scanId, c.claimId))).length;
}

/**
 * Size a cached route's reservation: look the cache up once and keep the result
 * on the request (`scanCacheHit`); a hit reserves its unbilled claims, a miss `miss(request)`.
 */
export function cacheHitOr(lookupOf: (request: FastifyRequest) => CacheLookup | null, miss: MaxClaims): MaxClaims {
  return (request) => {
    const lookup = lookupOf(request);
    const caller = lookup === null ? null : cacheCaller(request);
    const hit = lookup === null || caller === null ? null : getScanCache().get(caller, lookup.text, lookup.cacheProvider, lookup.verifyCap, lookup.requestedLimit);
    request.scanCacheHit = hit;
    return hit !== null && lookup !== null ? unbilledCachedClaims(hit, lookup.billingProvider) : miss(request);
  };
}
