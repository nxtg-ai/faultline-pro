/**
 * Which extracted claims map to which input sentence, by the tests
 * guaranteeClaimPerSentence (packages/cli/cli/scan.ts) uses: a claim holds the
 * whole sentence, or one begins like the other (the 40-character fingerprint).
 * Sentences are indexed as splitSentences gives them.
 *
 * The study runner carries this copy so that both arms (main and the change)
 * map claims with the same code: main does not export the mapping. On the
 * change, packages/cli/tests/study-scripts.test.ts checks that this copy and the
 * engine's sentenceIndexesOfClaim agree.
 */

function normalizeSentence(s) {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

function coverageText(s) {
  return s.toLowerCase()
    .replace(/(\d)[.,](?=\d)/g, '$1․')
    .replace(/[^a-z0-9%․ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NEGATION_WORDS = new Set(['not', 'no', 'never', 'none', 'nor', 'neither', 'nothing', 'nobody', 'cannot', 'false', 'untrue']);

function negationCount(s) {
  return s.toLowerCase().replace(/’/g, "'").split(/[^a-z']+/).filter((w) => NEGATION_WORDS.has(w) || w.endsWith("n't")).length;
}

function holdsWholeSentence(claim, sentence) {
  return coverageText(claim).includes(coverageText(sentence)) && negationCount(claim) <= negationCount(sentence);
}

/** Indexes into `sentences` of the sentences `claimText` maps to. */
export function sentenceIndexesOfClaim(sentences, claimText) {
  const nc = normalizeSentence(claimText);
  const out = [];
  sentences.forEach((sentence, i) => {
    const ns = normalizeSentence(sentence);
    if (!ns) return;
    if (holdsWholeSentence(claimText, sentence) || nc.includes(ns.slice(0, 40)) || (nc !== '' && ns.includes(nc.slice(0, 40)))) out.push(i);
  });
  return out;
}

/** Text compared for finding the target sentence: quote marks straightened, whitespace collapsed. */
export function sentenceKey(s) {
  return String(s)
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The index of `target` among `sentences`, or -1 (context-fields prereg amendment A1).
 * 1. Exact match after sentenceKey.
 * 2. Else the one sentence that contains the whole target (a case may quote a
 *    fragment of its sentence, or a sentence ending in ";" that the splitter joins).
 * 3. Else the one sentence that contains the target's first 40 characters (a target
 *    the splitter cut in two maps to the sentence where it starts).
 * More than one candidate at a step is ambiguous and returns -1, never a guess.
 */
export function targetSentenceIndex(sentences, target) {
  const key = sentenceKey(target);
  if (!key) return -1;
  const keys = sentences.map(sentenceKey);
  const exact = keys.findIndex((k) => k === key);
  if (exact !== -1) return exact;
  const unique = (pred) => {
    const hits = keys.flatMap((k, i) => (pred(k) ? [i] : []));
    return hits.length === 1 ? hits[0] : (hits.length > 1 ? -2 : -1);
  };
  const whole = unique((k) => k.includes(key));
  if (whole >= 0) return whole;
  if (whole === -2) return -1;
  const head = key.slice(0, 40);
  const start = unique((k) => k.includes(head));
  return start >= 0 ? start : -1;
}
