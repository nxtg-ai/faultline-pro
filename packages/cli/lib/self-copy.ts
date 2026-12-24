/**
 * Self-copy guard (ruling Dx3 cfc6d505). A search result can be a copy of the very
 * text being checked: a published version of the article, a syndicated copy. A copy
 * is not independent evidence, so it must neither support nor contradict a claim.
 *
 * A source counts as a copy only when its title, excerpts or snippet hold BOTH:
 * - the claim's source sentence, verbatim after normalisation; and
 * - at least one neighbouring sentence of the submitted text (the sentence before
 *   or after it), verbatim after normalisation.
 * A page that quotes one sentence word for word (a press release a stat was copied
 * from, a news story quoting it) is NOT a copy: it does not carry the text's next
 * sentence too, and a primary source quoting the fact is the evidence itself.
 *
 * Normalisation: markdown links read as their link text; URLs removed; curly quotes
 * and dashes made plain; case and runs of whitespace folded. A sentence shorter
 * than MIN_CHARS after normalisation is not used (too short to tell a copy apart).
 */
import type { Source } from '../types.js';

export const MIN_CHARS = 25;

/** The text under check around one claim: its source sentence and the sentences next to it. */
export interface SourceSentence {
  sentence: string;
  neighbours: string[];
}

export function normaliseForCopy(s: string): string {
  return (s || '')
    .replace(/\[([^\[\]]{0,1000})\]\([^)]{0,2048}\)/g, '$1')
    .replace(/https?:\/\/\S+|www\.\S+/g, ' ')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[*_`]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function sourceText(source: Source): string {
  const parts: string[] = [source.title ?? ''];
  if (Array.isArray(source.excerpts)) parts.push(...source.excerpts.filter((e) => typeof e === 'string'));
  if (typeof source.snippet === 'string') parts.push(source.snippet);
  return normaliseForCopy(parts.join(' \n '));
}

/** A probe as compared, read once: claims with the same wording share theirs, and each is compared with every source. */
const probesRead = new WeakMap<SourceSentence, { sentence: string; neighbours: () => string[] }>();
function readProbe(probe: SourceSentence): { sentence: string; neighbours: () => string[] } {
  let read = probesRead.get(probe);
  if (read === undefined) {
    let neighbours: string[] | undefined;
    read = { sentence: normaliseForCopy(probe.sentence), neighbours: () => (neighbours ??= (probe.neighbours ?? []).map(normaliseForCopy)) };
    probesRead.set(probe, read);
  }
  return read;
}

/** True when `source` carries the source sentence AND at least one of its neighbours, verbatim. */
export function isCopyOfInput(source: Source, probes: SourceSentence[] | undefined): boolean {
  if (!Array.isArray(probes) || probes.length === 0) return false;
  const text = sourceText(source);
  if (text === '') return false;
  return probes.some((p) => {
    const { sentence: s, neighbours } = readProbe(p);
    if (s.length < MIN_CHARS || !text.includes(s)) return false;
    return neighbours().some((nn) => {
      return nn.length >= MIN_CHARS && text.includes(nn);
    });
  });
}

/** Split retrieved sources into those the judge may see and copies of the text under check. */
export function partitionCopies(sources: Source[], probes: SourceSentence[] | undefined): { kept: Source[]; copies: Source[] } {
  const kept: Source[] = [];
  const copies: Source[] = [];
  for (const s of sources) (isCopyOfInput(s, probes) ? copies : kept).push(s);
  return { kept, copies };
}

export const COPY_NOTE = 'copy of the text under check';

/** The explanation line added when copies were set aside. */
export function copiesExplanation(n: number): string {
  return n === 1
    ? 'One source was a copy of the text under check, so it did not count as evidence.'
    : `${n} sources were copies of the text under check, so they did not count as evidence.`;
}
