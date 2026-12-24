/**
 * A fake Gemini for tests of verifyClaim. A verify is two kinds of request: a
 * search (googleSearch tool, replies with findings and grounding metadata) and
 * a judge (no tool, replies with the JSON verdict).
 */
export interface GeminiRequest {
  model?: string;
  contents?: unknown;
  config?: Record<string, any>;
}

/** Which request this is. Only extraction asks for a JSON array. */
export function requestKind(req: GeminiRequest): 'search' | 'judge' | 'extract' {
  if ((req.config?.tools ?? []).some((t: Record<string, unknown>) => 'googleSearch' in t)) return 'search';
  return req.config?.responseSchema?.type === 'ARRAY' ? 'extract' : 'judge';
}

/** True for the request that asks for the context of a text's claims. Its schema is an array too, of objects with no claim text. */
export function isContextCall(req: GeminiRequest): boolean {
  const schema = req.config?.responseSchema;
  return schema?.type === 'ARRAY' && !('text' in (schema.items?.properties ?? {}));
}

/** True for the question asked after a "contradicted" verdict: is the evidence about the same subject? */
export function isSameSubjectQuestion(req: GeminiRequest): boolean {
  return 'claimIsAbout' in (req.config?.responseSchema?.properties ?? {});
}

/** The answer to that question that leaves the verdict as it is. */
export const SAME_SUBJECT = '{"claimIsAbout":"x","evidenceIsAbout":"x","same":"yes"}';

/** What the fake search reports. Prose, so it can never be read as a verdict. */
export const FINDINGS = 'archive.example: the record gives the date and the figure.';

/** Candidates of a search that found one page the reader can open. */
export const ONE_SOURCE = [{ groundingMetadata: { groundingChunks: [{ web: { title: 'S', uri: 'https://s.example/a' } }] } }];

/**
 * Answers the search with `findings` and `candidates`, and the judge with
 * `text`. The judge reply never carries grounding metadata, so a source on the
 * result can only have come from the search.
 */
export function searchThenJudge(reply: { text?: string; candidates?: unknown[]; findings?: string; [key: string]: unknown }) {
  const { text, candidates = [], findings = FINDINGS, ...both } = reply;
  return async (req: GeminiRequest) => (requestKind(req) === 'search'
    ? { ...both, text: findings, candidates }
    : { ...both, text, candidates: [{ finishReason: 'STOP' }] });
}

/** Queues on a mocked generateContent the two replies one verify takes when its first search finds a page: the search, then the judge. */
export function queueVerify(
  mock: { mockImplementationOnce(answer: ReturnType<typeof searchThenJudge>): unknown },
  reply: Parameters<typeof searchThenJudge>[0],
): void {
  const answer = searchThenJudge(reply);
  mock.mockImplementationOnce(answer);
  mock.mockImplementationOnce(answer);
}
