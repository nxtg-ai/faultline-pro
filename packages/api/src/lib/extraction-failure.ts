import type { FastifyReply } from 'fastify';
import { ExtractionError, isExtractionError, type ExtractionErrorReason } from '@nxtg/faultline/providers/extraction-error.js';

/**
 * There is no place for this request (store/places.ts). Told before anything is spent, with
 * the seconds after which it makes sense to come back.
 */
export class BusyError extends ExtractionError {
  constructor(readonly retryAfterSeconds = 60, message?: string) {
    super('busy');
    if (message !== undefined) this.message = `${message} Nothing was checked and nothing was charged.`;
  }
}

/** The file itself was too much to read: a picture can be made smaller, not cut into parts. */
export class FileTooLargeError extends ExtractionError {
  constructor(cause: Error, picture: boolean) {
    super('text_too_demanding', cause);
    this.message = `${picture ? 'This picture is too large to read. Send it with fewer pixels.' : 'This file is too much to read at once. Send it in smaller parts.'} Nothing was checked and nothing was charged.`;
  }
}

/** The file gives no text and never will: sending it again does not help. `message` is a sentence of ours. */
export class UnusableFileError extends Error {
  static damaged(picture: boolean): UnusableFileError {
    return new UnusableFileError(`${picture ? 'This picture cannot be opened. It may be damaged.' : 'This file cannot be opened. It may be damaged or locked with a password.'} Nothing was checked and nothing was charged.`);
  }
}

/** The body every route sends when claim extraction failed. Never carries provider text. */
export interface ExtractionFailedBody {
  error: 'extraction_failed';
  reason: ExtractionErrorReason;
  /** One sentence for the person, for a refusal they can do something about. */
  message?: string;
}

export function extractionFailedBody(err: ExtractionError): ExtractionFailedBody {
  return { error: 'extraction_failed', reason: err.reason, ...(isRefusedText(err) ? { message: err.message } : {}) };
}

/**
 * True when the server refused the text itself (lib/text-reader.ts, store/places.ts):
 * it takes too long to read (`text_too_demanding`), or there is no place for another one
 * right now (`busy`). Nothing was checked and nothing is charged.
 */
export function isRefusedText(err: unknown): err is ExtractionError {
  return isExtractionError(err) && (err.reason === 'text_too_demanding' || err.reason === 'busy');
}

/**
 * True when extraction found no fact claim in a text that has a sentence to check
 * (`no_fact_claims`). That is a property of the INPUT (a plain question, pure
 * opinion), not a provider failure: a route answers it once, tries no other
 * provider and records no circuit-breaker failure, so factless inputs can never
 * mark a provider down or spend an extraction on every provider in the chain.
 * The same holds for a text the server refused (isRefusedText).
 */
export function isFactlessInput(err: unknown): err is ExtractionError {
  return isRefusedText(err) || (isExtractionError(err) && err.reason === 'no_fact_claims');
}

/**
 * The status of a failed extraction: 422 for a factless input (the provider
 * answered; the text states no fact to check, and retrying will not change
 * that) or a text that takes too long to read, 503 when there is no place, else 502 (the upstream extraction provider failed or returned an
 * unreadable claim list).
 */
export function extractionFailedStatus(err: ExtractionError): 422 | 502 | 503 {
  if (err.reason === 'busy') return 503;
  return isFactlessInput(err) ? 422 : 502;
}

/**
 * Nothing was checked: 502 when the extraction provider failed, 422 for a
 * factless input (extractionFailedStatus). Never a 500 (the API itself is fine)
 * and never a result built on synthetic per-sentence claims.
 */
export function sendExtractionFailed(reply: FastifyReply, err: ExtractionError): FastifyReply {
  if (err.reason === 'busy') reply.header('Retry-After', String(err instanceof BusyError ? err.retryAfterSeconds : 60));
  return reply.status(extractionFailedStatus(err)).send(extractionFailedBody(err));
}
