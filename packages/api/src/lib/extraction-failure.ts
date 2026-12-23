import type { FastifyReply } from 'fastify';
import { isExtractionError, type ExtractionError, type ExtractionErrorReason } from '@nxtg/faultline/providers/extraction-error.js';

/** The body every route sends when claim extraction failed. Never carries provider text. */
export interface ExtractionFailedBody {
  error: 'extraction_failed';
  reason: ExtractionErrorReason;
}

export function extractionFailedBody(err: ExtractionError): ExtractionFailedBody {
  return { error: 'extraction_failed', reason: err.reason };
}

/**
 * True when extraction found no fact claim in a text that has a sentence to check
 * (`no_fact_claims`). That is a property of the INPUT (a plain question, pure
 * opinion), not a provider failure: a route answers it once, tries no other
 * provider and records no circuit-breaker failure, so factless inputs can never
 * mark a provider down or spend an extraction on every provider in the chain.
 */
export function isFactlessInput(err: unknown): err is ExtractionError {
  return isExtractionError(err) && err.reason === 'no_fact_claims';
}

/**
 * The status of a failed extraction: 422 for a factless input (the provider
 * answered; the text states no fact to check, and retrying will not change
 * that), else 502 (the upstream extraction provider failed or returned an
 * unreadable claim list).
 */
export function extractionFailedStatus(err: ExtractionError): 422 | 502 {
  return isFactlessInput(err) ? 422 : 502;
}

/**
 * Nothing was checked: 502 when the extraction provider failed, 422 for a
 * factless input (extractionFailedStatus). Never a 500 (the API itself is fine)
 * and never a result built on synthetic per-sentence claims.
 */
export function sendExtractionFailed(reply: FastifyReply, err: ExtractionError): FastifyReply {
  return reply.status(extractionFailedStatus(err)).send(extractionFailedBody(err));
}
