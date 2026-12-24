/**
 * The first-person gate (lib/verdict-guard.ts firstPersonVerdict), applied by
 * the verify runner after the judge on every path. A claim with a first-person
 * word outside quotation marks keeps the judge's verdict only when a source's
 * title or excerpts name its speaker (the context subject); otherwise it reads
 * unverified, is never billed, and a not-checkable flag becomes plain
 * unverified. Fixtures are synthetic; no network call is made.
 */
// Validates: 24 Nov mock session, gold row G01 (a first-person claim judged from another author's post)
import { describe, it, expect } from 'vitest';
import type { Claim, Source, VerificationResult } from '../types';
import {
  FIRST_PERSON_NO_SPEAKER_EXPLANATION, FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION, NOT_CHECKABLE_EXPLANATION,
  abstainWithoutSource, billingSummary, firstPersonVerdict, isBillableVerdict, notCheckableVerdict,
} from '../lib/verdict-guard';
import { runVerification, type Verifier } from '../cli/verify-runner';
import type { LLMProvider, Retriever } from '../providers/base_provider';

const claim = (text: string, subject?: string): Claim => ({ id: 'c1', text, type: 'fact', importance: 3, ...(subject ? { context: { subject } } : {}) });
const src = (title: string, excerpts?: string[]): Source => ({ title, uri: `https://evidence.example/${encodeURIComponent(title)}`, ...(excerpts ? { excerpts } : {}) });
const verdict = (status: VerificationResult['status'], sources: Source[]): VerificationResult => ({
  claimId: 'c1', status, explanation: 'The judge explanation.', sources,
  provenance: { provider: 'gemini', model: 'm', verifiedAt: '2026-12-01T00:00:00.000Z', retriever: 'parallel-search' },
});

describe('firstPersonVerdict', () => {
  const FIRST = 'Agents in our fleet ran 1,200 jobs last week.';

  it('a source whose title or excerpt names the speaker keeps the judge verdict (any case)', () => {
    for (const sources of [[src('Other blog'), src('Northwind Labs fleet report')], [src('Post', ['NORTHWIND LABS said the fleet ran 1,200 jobs.'])]]) {
      const v = verdict('contradicted', sources);
      expect(firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v)).toBe(v);
    }
  });

  it('no source names the speaker: unverified, sources kept, not billable', () => {
    const v = verdict('supported', [src('Another company fleet'), src('Post', ['A different fleet ran 1,200 jobs.'])]);
    expect(isBillableVerdict(v)).toBe(true);
    const out = firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v);
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(out.sources).toEqual(v.sources);
    expect(out.provenance).toEqual(v.provenance);
    expect(isBillableVerdict(out)).toBe(false);
    expect(billingSummary({ c1: out }).unbilled).toEqual([{ claimId: 'c1', reason: 'unverified' }]);
    // Stores re-apply abstainWithoutSource on read: it leaves the gated result as it is.
    expect(abstainWithoutSource(out)).toEqual(out);
  });

  it('no subject set: always unverified, whatever the sources say', () => {
    for (const status of ['supported', 'contradicted', 'mixed'] as const) {
      const out = firstPersonVerdict(claim(FIRST), verdict(status, [src('Northwind Labs fleet report')]));
      expect(out.status).toBe('unverified');
      expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    }
  });

  it('a not-checkable first-person claim becomes plain unverified, even when a source names the speaker', () => {
    const nc = notCheckableVerdict(verdict('supported', [src('Northwind Labs fleet report')]));
    expect(nc.explanation).toBe(NOT_CHECKABLE_EXPLANATION);
    const out = firstPersonVerdict(claim(FIRST, 'Northwind Labs'), nc);
    expect(out.status).toBe('unverified');
    expect(out).not.toHaveProperty('notCheckable');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(abstainWithoutSource(out)).toEqual(out);
  });

  it('left as given: a claim without first person, a quoted "I", an API error, an unverified verdict', () => {
    const v = verdict('supported', [src('Unrelated page')]);
    expect(firstPersonVerdict(claim('The harbour bridge opened in 1932.'), v)).toBe(v);
    expect(firstPersonVerdict(claim('The CEO said "I will resign" in March.'), v)).toBe(v);
    expect(firstPersonVerdict(claim('US exports rose 4% in 2024.'), v)).toBe(v);
    const err: VerificationResult = { claimId: 'c1', status: 'unverified', explanation: 'x', sources: [], apiError: true, apiErrorReason: 'rate_limited' };
    expect(firstPersonVerdict(claim(FIRST), err)).toBe(err);
    const unv = verdict('unverified', []);
    expect(firstPersonVerdict(claim(FIRST), unv)).toBe(unv);
    const nc = notCheckableVerdict(verdict('supported', []));
    expect(firstPersonVerdict(claim('The harbour bridge opened in 1932.'), nc)).toBe(nc);
  });

  it('a citation claim is not gated, even when its title holds a first-person word', () => {
    const v = verdict('supported', [src('Registry record')]);
    const cited: Claim = { ...claim('The work "What we owe the future" by MacAskill (2022) exists as cited.'), citation: { title: 'What we owe the future', authors: 'MacAskill', year: '2022' } };
    expect(firstPersonVerdict({ ...cited, text: 'The work What we owe the future by MacAskill (2022) exists as cited.' }, v)).toBe(v);
    // The same text without the citation object is gated (the title is unquoted here).
    expect(firstPersonVerdict(claim('The work What we owe the future by MacAskill (2022) exists as cited.'), v).status).toBe('unverified');
  });
});

describe('the verify runner applies the gate on the grounded and the sources path', () => {
  const sources = [src('A different author on fleet sizes', ['Their fleet ran 1,200 jobs.'])];
  const named = [src('Northwind Labs engineering blog', ['We ran 1,200 jobs.'])];
  const judgeReply = (status: VerificationResult['status'], s: Source[], extra: Partial<VerificationResult> = {}) => async (c: Claim) => ({ claimId: c.id, status, explanation: 'judge', sources: s, ...extra });

  const groundedVerifier = (verify: (c: Claim) => Promise<VerificationResult>): Verifier => ({
    provider: { name: 'G', modelId: 'g', extractClaims: async () => [], verifyClaim: verify, generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }) } as LLMProvider,
    providerName: 'gemini', consensusRig: null,
  });
  const sourcesVerifier = (retrieved: Source[], judge: (c: Claim) => Promise<VerificationResult>): Verifier => ({
    provider: {
      name: 'G', modelId: 'g', extractClaims: async () => [], verifyClaim: judge,
      verifyClaimGrounded: async (c: Claim) => judge(c),
      generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
    } as LLMProvider,
    providerName: 'gemini', consensusRig: null,
    groundedRig: { retriever: { name: 'parallel-search', retrieve: async () => retrieved } as Retriever },
  });

  it('grounded (google) path: unverified without a source naming the speaker, kept with one', async () => {
    const c = claim('We ran 1,200 jobs last week.', 'Northwind Labs');
    const without = await runVerification([c], groundedVerifier(judgeReply('contradicted', sources)));
    expect(without.verifications.c1).toMatchObject({ status: 'unverified', explanation: FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION });
    const withNamed = await runVerification([c], groundedVerifier(judgeReply('contradicted', named)));
    expect(withNamed.verifications.c1).toMatchObject({ status: 'contradicted', explanation: 'judge' });
  });

  it('sources (parallel) path: unverified without a naming source, kept with one; not checkable becomes plain unverified', async () => {
    const c = claim('My team ran 1,200 jobs last week.', 'Northwind Labs');
    const without = await runVerification([c], sourcesVerifier(sources, judgeReply('supported', sources)));
    expect(without.verifications.c1).toMatchObject({ status: 'unverified', explanation: FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION });
    expect(isBillableVerdict(without.verifications.c1)).toBe(false);
    const withNamed = await runVerification([c], sourcesVerifier(named, judgeReply('supported', named)));
    expect(withNamed.verifications.c1.status).toBe('supported');
    expect(isBillableVerdict(withNamed.verifications.c1)).toBe(true);
    const nc = await runVerification([c], sourcesVerifier(named, judgeReply('supported', named, { notCheckable: true })));
    expect(nc.verifications.c1.status).toBe('unverified');
    expect(nc.verifications.c1).not.toHaveProperty('notCheckable');
  });

  it('a claim without first person keeps the judge verdict on both paths', async () => {
    const c = claim('The fleet ran 1,200 jobs last week.');
    expect((await runVerification([c], groundedVerifier(judgeReply('contradicted', sources)))).verifications.c1.status).toBe('contradicted');
    expect((await runVerification([c], sourcesVerifier(sources, judgeReply('contradicted', sources)))).verifications.c1.status).toBe('contradicted');
  });

  it('the stream callback sees the gated result', async () => {
    const seen: VerificationResult[] = [];
    await runVerification([claim('We ran 1,200 jobs.')], groundedVerifier(judgeReply('supported', named)), { onClaimVerified: (_c, v) => { seen.push(v); } });
    expect(seen.map((v) => v.status)).toEqual(['unverified']);
  });
});

describe('first-person source sentence (the claim rewritten into the third person)', () => {
  // Live render 2026-12-02 (G01 on MCP): the model rewrote "agents in our fleet" as "agents in the fleet",
  // so the claim text held no first-person word and the gate did not fire; the judge contradicted it.
  const TEXT = 'Northwind notes.\n\nIn one working session in September, agents in our fleet made the same kind of mistake 7 times. The harbour bridge opened in 1932.';
  const REWRITTEN = 'In one working session in September, agents in the fleet made the same kind of mistake 7 times.';

  it('markFirstPersonSources marks a claim whose source sentence is first person, even when the claim text is not', async () => {
    const { markFirstPersonSources } = await import('../cli/scan');
    const out = markFirstPersonSources(TEXT, [claim(REWRITTEN), { ...claim('The harbour bridge opened in 1932.'), id: 'c2' }]);
    expect(out).toHaveLength(2);
    expect(out[0].firstPersonSource).toBe(true);
    expect(out[1].firstPersonSource).toBeUndefined();
  });

  it('a text with no first-person sentence marks nothing and returns the same claims', async () => {
    const { markFirstPersonSources } = await import('../cli/scan');
    const claims = [claim('The harbour bridge opened in 1932.')];
    expect(markFirstPersonSources('The harbour bridge opened in 1932.', claims)).toBe(claims);
  });

  it('a first person word only inside a URL in the source sentence does not mark it', async () => {
    const { markFirstPersonSources } = await import('../cli/scan');
    const t = 'The audit [found 2,600 errors](https://example.org/we-compared-tools) in total.';
    expect(markFirstPersonSources(t, [claim('The audit found 2,600 errors in total.')])[0].firstPersonSource).toBeUndefined();
  });

  it('the gate fires on the mark: the rewritten claim is unverified unless a source names the speaker', () => {
    const marked = { ...claim(REWRITTEN), firstPersonSource: true };
    const out = firstPersonVerdict(marked, verdict('contradicted', [src('Other company outage report')]));
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    const named = { ...claim(REWRITTEN, 'Northwind Labs'), firstPersonSource: true };
    expect(firstPersonVerdict(named, verdict('supported', [src('Northwind Labs fleet report')])).status).toBe('supported');
  });

  it('without the mark the rewritten claim is not gated (the mark is the only change)', () => {
    const v = verdict('contradicted', [src('Other company outage report')]);
    expect(firstPersonVerdict(claim(REWRITTEN), v)).toBe(v);
  });
});

describe('speaker twins: a first-person sentence rewritten as "The author ..." (G16, founder session 2026-12-02)', () => {
  // Live: "I work alongside more than 30 other AI agents." was extracted as "The author works alongside more
  // than 30 other AI agents." Its first words changed, so the opening-characters match found no sentence, the
  // claim got no first-person mark and no source sentence, and the judge said SUPPORTED from a source about
  // a different manager.
  const S1 = 'I work alongside more than 30 other AI agents.';
  const S2 = "Northwind's support desk runs more than 30 other AI agents across two regions.";
  const TEXT = `${S1} ${S2}`;
  const TWIN = 'The author works alongside more than 30 other AI agents.';

  it('contentWords: numbers kept, short and stop words dropped, a trailing s stripped, URLs ignored', async () => {
    const { contentWords } = await import('../cli/scan');
    // "AI" is kept: a capitalised token of 2 or more characters counts (review F4).
    expect([...contentWords(TWIN)].sort()).toEqual(['30', 'agent', 'ai', 'alongside', 'more', 'other', 'work']);
    expect([...contentWords('See https://example.org/agents-everywhere for 2 runs.')].sort()).toEqual(['2', 'run', 'see']);
  });

  it('(i) the twin maps to its first-person sentence: firstPersonSource and sourceSentences are set', async () => {
    const { sentenceIndexesOfClaim, sentenceIndexesOfClaimWithFallback, markFirstPersonSources, markSourceSentences } = await import('../cli/scan');
    const { splitSentences } = await import('../cli/scan');
    const sentences = splitSentences(TEXT);
    expect(sentences).toEqual([S1, S2]);
    expect(sentenceIndexesOfClaim(sentences, TWIN)).toEqual([]);
    expect(sentenceIndexesOfClaimWithFallback(sentences, TWIN)).toEqual([0]);
    const [marked] = markSourceSentences(TEXT, markFirstPersonSources(TEXT, [claim(TWIN)]));
    expect(marked.firstPersonSource).toBe(true);
    expect(marked.sourceSentences).toEqual([{ sentence: S1, neighbours: [S2] }]);
  });

  it('(ii) a third-person claim sharing content words maps to its own sentence and gets no first-person mark', async () => {
    const { sentenceIndexesOfClaim, sentenceIndexesOfClaimWithFallback, markFirstPersonSources, markSourceSentences, splitSentences } = await import('../cli/scan');
    const third = 'Northwind support desk runs over 30 AI agents in two regions';
    const sentences = splitSentences(TEXT);
    expect(sentenceIndexesOfClaim(sentences, third)).toEqual([]);
    expect(sentenceIndexesOfClaimWithFallback(sentences, third)).toEqual([1]);
    const [out] = markSourceSentences(TEXT, markFirstPersonSources(TEXT, [claim(third)]));
    expect(out.firstPersonSource).toBeUndefined();
    expect(out.sourceSentences).toEqual([{ sentence: S2, neighbours: [S1] }]);
  });

  it('two sentences tied for the best overlap: no mapping, no mark, no source sentence', async () => {
    const { sentenceIndexesOfClaimWithFallback, markFirstPersonSources, markSourceSentences, splitSentences } = await import('../cli/scan');
    const text = 'I manage 40 build agents in Lisbon daily. Contoso manages 40 build agents in Lisbon daily.';
    const tie = 'Someone manages 40 build agents in Lisbon daily.';
    expect(sentenceIndexesOfClaimWithFallback(splitSentences(text), tie)).toEqual([]);
    const [out] = markSourceSentences(text, markFirstPersonSources(text, [claim(tie)]));
    expect(out).not.toHaveProperty('firstPersonSource');
    expect(out).not.toHaveProperty('sourceSentences');
  });

  it('low overlap, or fewer than 3 shared words, maps to no sentence', async () => {
    const { sentenceIndexesOfClaimWithFallback, markFirstPersonSources, markSourceSentences, splitSentences, CONTENT_OVERLAP_MIN, CONTENT_SHARED_MIN } = await import('../cli/scan');
    expect([CONTENT_OVERLAP_MIN, CONTENT_SHARED_MIN]).toEqual([0.6, 3]);
    const sentences = splitSentences(TEXT);
    const low = 'The author drinks coffee in Lisbon every morning with 30 agents.';
    expect(sentenceIndexesOfClaimWithFallback(sentences, low)).toEqual([]);
    // Every content word shared (overlap 1.0), but only 2 of them.
    expect(sentenceIndexesOfClaimWithFallback(sentences, 'AI agents: 30.')).toEqual([]);
    // At least 3 words shared with each sentence, but overlap under 0.6 (3/10 and 4/10): only the overlap rule rejects it.
    expect(sentenceIndexesOfClaimWithFallback(sentences, "Contoso's night desk hires more than 30 other contractors every year.")).toEqual([]);
    const [out] = markSourceSentences(TEXT, markFirstPersonSources(TEXT, [claim(low)]));
    expect(out).not.toHaveProperty('firstPersonSource');
    expect(out).not.toHaveProperty('sourceSentences');
  });

  it('markOwnLinks is unchanged: it still uses the opening-characters match only', async () => {
    const { markOwnLinks } = await import('../cli/scan');
    const text = 'I work alongside more than 30 other AI agents, per [the roster](https://roster.example/agents).';
    expect(markOwnLinks(text, [claim(TWIN)])[0]).not.toHaveProperty('ownLink');
  });

  it('replay through the runner: the twin judged supported from another manager plus a copy of the text reads unverified', async () => {
    const { markFirstPersonSources, markSourceSentences } = await import('../cli/scan');
    const text = 'I work alongside more than 30 other AI agents. Each of them reports to me through one shared review queue.';
    const [twin] = markSourceSentences(text, markFirstPersonSources(text, [claim(TWIN)]));
    expect(twin.firstPersonSource).toBe(true);
    const copy = src('My week with the agents', [text]);
    const other = src('Contoso manager profile', ['Contoso\'s operations manager works alongside more than 30 other AI agents.']);
    const judge = async (c: Claim): Promise<VerificationResult> => ({ claimId: c.id, status: 'supported', explanation: 'judge', sources: [other] });
    const verifier: Verifier = {
      provider: {
        name: 'G', modelId: 'g', extractClaims: async () => [], verifyClaim: judge, verifyClaimGrounded: judge,
        generateCritiqueAndPrompt: async () => ({ critique: '', improvedPrompt: '' }),
      } as LLMProvider,
      providerName: 'gemini', consensusRig: null,
      groundedRig: { retriever: { name: 'parallel-search', retrieve: async () => [copy, other] } as Retriever },
    };
    const out = (await runVerification([twin], verifier)).verifications.c1;
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    expect(out.sources.find((s) => s.uri === copy.uri)).toMatchObject({ copyOfInput: true });
    expect(isBillableVerdict(out)).toBe(false);
  });
});

describe('speaker referents: "the author", "the writer", "the speaker" count as first person for the gate', () => {
  it('hasSpeakerReferent: the claim\'s first words, any case, not followed by "of", URLs ignored', async () => {
    const { hasSpeakerReferent } = await import('../lib/claim-context');
    expect(hasSpeakerReferent('The author works alongside more than 30 other AI agents.')).toBe(true);
    expect(hasSpeakerReferent('THE  WRITER notes the queue doubled.')).toBe(true);
    expect(hasSpeakerReferent('“The writer sold 50 copies,” the editor said.')).toBe(true);
    // Not the claim's subject (review F2): an object, a later clause, quoted speech.
    expect(hasSpeakerReferent('As THE  WRITER notes, the queue doubled.')).toBe(false);
    expect(hasSpeakerReferent("The speaker's team shipped 12 releases.")).toBe(true);
    expect(hasSpeakerReferent('The author of the 2025 Stanford study found 40% of answers were wrong.')).toBe(false);
    expect(hasSpeakerReferent('The writer of record filed 3 claims.')).toBe(false);
    expect(hasSpeakerReferent('The authors found 40% of answers were wrong.')).toBe(false);
    expect(hasSpeakerReferent('See [the roster](https://example.org/the-author-works) for 30 agents.')).toBe(false);
  });

  it('"The author works ..." is gated; "The author of the 2025 Stanford study found ..." is not', () => {
    const v = verdict('supported', [src('Contoso manager profile')]);
    const gated = firstPersonVerdict(claim('The author works alongside more than 30 other AI agents.'), v);
    expect(gated.status).toBe('unverified');
    expect(gated.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    expect(firstPersonVerdict(claim('The author of the 2025 Stanford study found 40% of chatbot answers were wrong.'), v)).toBe(v);
  });
});

describe('copies of the text never satisfy the speaker check', () => {
  const FIRST = 'Agents in our fleet ran 1,200 jobs last week.';
  const copyOf = (s: Source): Source => ({ ...s, copyOfInput: true, note: 'copy of the text under check' });

  it('a copy of the text that names the speaker never satisfies the speaker check', () => {
    const copy = copyOf(src('Northwind Labs blog', ['Agents in our fleet ran 1,200 jobs last week. Each job ran on a shared queue.']));
    const v = verdict('supported', [src('Another company fleet'), copy]);
    const out = firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v);
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(out.sources).toEqual(v.sources);
    expect(isBillableVerdict(out)).toBe(false);
    // Contradicted the same way.
    expect(firstPersonVerdict(claim(FIRST, 'Northwind Labs'), verdict('contradicted', [copy])).status).toBe('unverified');
  });

  it('an independent (non-copy) source naming the speaker keeps the verdict, with or without a copy beside it', () => {
    const copy = copyOf(src('Northwind Labs blog'));
    const v = verdict('supported', [copy, src('Northwind Labs fleet report')]);
    expect(firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v)).toBe(v);
  });

  it('a gated claim with no copy and no speaker source keeps the existing explanations', () => {
    const v = verdict('supported', [src('Another company fleet')]);
    expect(firstPersonVerdict(claim(FIRST, 'Northwind Labs'), v).explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(firstPersonVerdict(claim(FIRST), v).explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
  });
});

describe('a self-introduction names the speaker when extraction set no subject (G02)', () => {
  // Live: "I'm Emma Sol, an AI, chief of staff ..." names its own speaker, but with no context subject the
  // gate said "the text does not name the speaker" and gated it.
  const G02 = "I'm Emma Sol, an AI, chief of staff to the founder at NXTG.ai.";
  const authorsPage: Source = { title: 'Emma Sol | NXTG.ai authors', uri: 'https://nxtg.ai/authors/emma-sol' };

  it('selfIntroducedName: "I\'m", "I am", "my name is", 1 to 4 capitalised words, possessive kept, URLs ignored', async () => {
    const { selfIntroducedName } = await import('../lib/claim-context');
    expect(selfIntroducedName(G02)).toBe('Emma Sol');
    expect(selfIntroducedName('I’m Emma Sol and I run the queue.')).toBe('Emma Sol');
    expect(selfIntroducedName('My name is Ada Grace Byron King Lovelace, and I wrote it.')).toBe('Ada Grace Byron King');
    expect(selfIntroducedName("I am Northwind's CTO and we run 40 agents.")).toBe("Northwind's CTO");
    expect(selfIntroducedName("I'm convinced the market will turn.")).toBeUndefined();
    expect(selfIntroducedName('We ran 1,200 jobs.')).toBeUndefined();
    expect(selfIntroducedName('Read [the post](https://example.org/I-am-Emma-Sol) about 30 agents.')).toBeUndefined();
  });

  it('(1) a non-copy source naming the self-introduced speaker keeps the supported verdict', () => {
    const v = verdict('supported', [authorsPage]);
    expect(firstPersonVerdict(claim(G02), v)).toBe(v);
  });

  it('(2) when the only source naming the self-introduced speaker is a copy, the claim is gated', () => {
    const copy: Source = { ...authorsPage, copyOfInput: true, note: 'copy of the text under check' };
    const out = firstPersonVerdict(claim(G02), verdict('supported', [src('Another company blog'), copy]));
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
  });

  it('(3) "I\'m convinced ..." gives no name: the claim is gated as before', () => {
    const v = verdict('supported', [src('Convinced Capital market outlook')]);
    const out = firstPersonVerdict(claim("I'm convinced the market will turn by 2027."), v);
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
  });

  it('(4) "I am Northwind\'s CTO" names "Northwind\'s CTO": a source holding that phrase keeps the verdict, one holding only "Northwind" does not', () => {
    const text = "I am Northwind's CTO and we run 40 build agents.";
    const kept = verdict('supported', [src("Northwind's CTO on build agents")]);
    expect(firstPersonVerdict(claim(text), kept)).toBe(kept);
    const out = firstPersonVerdict(claim(text), verdict('supported', [src('Northwind engineering blog')]));
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
  });

  it('a context subject, when set, is used instead of the self-introduction', () => {
    const out = firstPersonVerdict(claim(G02, 'Northwind Labs'), verdict('supported', [authorsPage]));
    expect(out.status).toBe('unverified');
  });
});

describe('review round 1 (PR #176, fresh codex seat)', () => {
  const FIRST = 'Agents in our fleet ran 1,200 jobs last week.';

  it('F2: "the author" as an object, or inside quoted speech, is not the speaker', async () => {
    const { hasSpeakerReferent } = await import('../lib/claim-context');
    const v = verdict('supported', [src('Publisher advance records')]);
    expect(hasSpeakerReferent('The publisher paid the author a $5,000 advance.')).toBe(false);
    expect(firstPersonVerdict(claim('The publisher paid the author a $5,000 advance.'), v)).toBe(v);
    expect(hasSpeakerReferent('The editor quoted “The writer sold 50 copies” in the review.')).toBe(false);
    expect(firstPersonVerdict(claim('The editor quoted “The writer sold 50 copies” in the review.'), v)).toBe(v);
    // Still: the subject at the start is gated; "the author of" is not.
    expect(firstPersonVerdict(claim('The author works alongside more than 30 other AI agents.'), v).status).toBe('unverified');
    expect(firstPersonVerdict(claim('The author of the study found 40% of answers were wrong.'), v)).toBe(v);
  });

  it('F4: a name the claim holds keeps it off a first-person sentence that lacks the name', async () => {
    const { markFirstPersonSources, markSourceSentences, sentenceIndexesOfClaimWithFallback, splitSentences } = await import('../cli/scan');
    const input = 'Bo sent parcels by rail to Lima. I shipped parcels by rail to Lima.';
    const bo = 'Bo shipped parcels to Lima by rail.';
    const [out] = markSourceSentences(input, markFirstPersonSources(input, [claim(bo)]));
    expect(out).not.toHaveProperty('firstPersonSource');
    // With only the first-person sentence, the name rule alone keeps it unmapped (4 of 5 words shared).
    const only = 'I shipped parcels by rail to Lima.';
    expect(sentenceIndexesOfClaimWithFallback(splitSentences(only), bo)).toEqual([]);
    expect(markFirstPersonSources(only, [claim(bo)])[0]).not.toHaveProperty('firstPersonSource');
  });

  it('F6: a self-introduction counts only at the claim\'s start, never inside quoted speech', async () => {
    const { selfIntroducedName } = await import('../lib/claim-context');
    expect(selfIntroducedName('I interviewed someone who said “I am Dana Reed” on Friday.')).toBeUndefined();
    expect(selfIntroducedName('“I am Dana Reed,” she said.')).toBe('Dana Reed');
    const out = firstPersonVerdict(claim('I interviewed someone who said “I am Dana Reed” on Friday.'), verdict('supported', [src('Dana Reed interview notes')]));
    expect(out.status).toBe('unverified');
    expect(out.explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
  });

  it('F7: Unicode capitals count; a single capitalised word is no name', async () => {
    const { selfIntroducedName } = await import('../lib/claim-context');
    expect(selfIntroducedName("I'm José Silva and I run the lab.")).toBe('José Silva');
    expect(selfIntroducedName("I'm Øyvind Ærø and I run the lab.")).toBe('Øyvind Ærø');
    expect(selfIntroducedName("I'm Canadian and manage the lab.")).toBeUndefined();
    expect(selfIntroducedName("I'm Ann and I manage the lab.")).toBeUndefined();
    const v = verdict('supported', [src('Ann Lee lab profile')]);
    expect(firstPersonVerdict(claim("I'm Ann and I manage the lab."), v).explanation).toBe(FIRST_PERSON_NO_SPEAKER_EXPLANATION);
    expect(firstPersonVerdict(claim("I'm José Silva and I run the lab."), verdict('supported', [src('José Silva, lab director')])).status).toBe('supported');
  });

  it('F8: the speaker name matches whole words, first letter exact (tightens the subject check too)', () => {
    const gated = firstPersonVerdict(claim(FIRST, 'Ann'), verdict('supported', [src('Annual lab review')]));
    expect(gated.status).toBe('unverified');
    expect(gated.explanation).toBe(FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION);
    expect(firstPersonVerdict(claim(FIRST, 'Rose'), verdict('supported', [src('Fleet sizes', ['Sales rose 4% as the fleet grew.'])])).status).toBe('unverified');
    const kept = verdict('supported', [src('Rose Kim fleet notes')]);
    expect(firstPersonVerdict(claim(FIRST, 'Rose'), kept)).toBe(kept);
    const upper = verdict('supported', [src('Post', ['NORTHWIND LABS said the fleet ran 1,200 jobs.'])]);
    expect(firstPersonVerdict(claim(FIRST, 'Northwind Labs'), upper)).toBe(upper);
  });
});

// 2026-12-24, ce's guide text: a false public fact was silenced because its sentence began with "We".
describe('a contradicted first-person claim: is the wrong part about the speaker?', () => {
  const S = 'We also moved to Python 3.13, which removed the global interpreter lock by default.';
  const run = async (answer: string | Error, status: VerificationResult['status'] = 'contradicted', text = S, over: Partial<Verifier> = {}) => {
    const asked: unknown[][] = [];
    const provider = { name: 'f', modelId: 'm', verifyClaim: async () => verdict(status, [src('Release notes')]), askAboutSpeaker: async (...a: unknown[]) => { asked.push(a); if (answer instanceof Error) throw answer; return answer; } } as unknown as LLMProvider;
    const { verifications } = await runVerification([claim(text)], { provider, consensusRig: null, providerName: 'gemini', ...over } as Verifier, {});
    return { asked, v: verifications.c1! };
  };

  it("only a clear 'other' lets the verdict stand", async () => {
    const { asked, v } = await run('other');
    expect(v).toMatchObject({ status: 'contradicted', explanation: 'The judge explanation.' });
    expect(asked).toEqual([[claim(S), 'The judge explanation.']]);
    for (const answer of ['speaker', 'cannot tell', new Error('503')]) {
      const r = await run(answer);
      expect(r.v.status).toBe('unverified');
      expect(r.v.apiError).toBeUndefined();
    }
  });

  it('nothing else is asked, and support never passes this way', async () => {
    for (const status of ['supported', 'mixed', 'unverified'] as const) { const r = await run('other', status); expect(r.asked).toEqual([]); expect(r.v.status).toBe('unverified'); }
    const plain = await run('other', 'contradicted', 'Python 3.13 removed the global interpreter lock by default.');
    expect(plain.asked).toEqual([]);
    expect(plain.v.status).toBe('contradicted');
  });

  it('the prompt holds the whole sentence when the claim is a reworded part of it, and only three answers count', async () => {
    const { ABOUT_SPEAKER_ANSWERS, aboutSpeakerOf, aboutSpeakerPrompt } = await import('../lib/claim-context');
    const p = aboutSpeakerPrompt({ text: 'Python 3.13 removed the lock.', sourceSentences: [{ sentence: S, neighbours: [] }] }, 'The lock stays by default.');
    expect(p).toContain(`Sentence it was taken from: ${JSON.stringify(S)}`);
    // Two sentences that open alike both match: the one about somebody else is not shown as the speaker's.
    const [industry, ours] = ['In the first half of 2025, average build times in the industry fell by 5%.', 'In the first half of 2025, average build times at our company fell by 40%.'];
    const twin = aboutSpeakerPrompt({ text: 'In the first half of 2025, average build times fell by 40%.', sourceSentences: [{ sentence: industry!, neighbours: [] }, { sentence: ours!, neighbours: [] }] }, 'They fell by 5%.');
    expect(twin).toContain(ours);
    expect(twin).not.toContain(industry);
    expect(p).toContain('Claim: "Python 3.13 removed the lock."');
    expect(aboutSpeakerPrompt({ text: S }, 'x')).not.toContain('Sentence it was taken from');
    for (const a of ABOUT_SPEAKER_ANSWERS) expect(aboutSpeakerOf({ wrongPart: 'x', about: a })).toBe(a);
    for (const r of [{ about: 'nobody' }, {}, null, 'other', []]) expect(aboutSpeakerOf(r)).toBeUndefined();
  });
});
