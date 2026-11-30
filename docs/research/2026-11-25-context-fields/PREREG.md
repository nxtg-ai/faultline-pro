# Pre-registration: claims keep their subject, scope, time and baseline

Status: FROZEN when committed with the set-1 SHA-256 below filled in. Committed before the first measurement call. Later changes go in a dated amendment file, never in this one.

## The failure

Extraction splits a paragraph into single claims. A claim that leans on its paragraph loses that context when it is judged alone, and the judge can mark it supported or contradicted from evidence about something else. The case that prompted this (a live client session, 2026-11-24): a sentence of the form "Their business-consulting spend rose 7%", where "their" meant one vendor's fastest-growing AI customers, was judged supported from a national consulting-market growth figure. The number matched; the subject did not.

Siblings of the same failure: a pronoun with its antecedent in an earlier sentence; a scope carried from an earlier sentence ("among AI buyers", "in the UK"); a time frame ("in a year", "since 2024"); a comparison split from its baseline; an attribution split from the quote; a negation or condition in the next sentence. A related failure (gap 2): a true sentence judged contradicted by a source about a different event.

## The change under test

1. Extraction returns, for each claim, an optional `context` object with up to four fields: `subject`, `scope`, `time`, `baseline`.
2. Each field must be an exact substring of the claim's own paragraph, checked by code after whitespace and quote-mark normalisation. A field that is not found is dropped. A model-invented field is therefore impossible by construction.
3. Claim text, sentence coverage (`guaranteeClaimPerSentence`), the verify cap and billing are unchanged.
4. When at least one field is set, two things change for that claim, on both the grounded and the sources path:
   - the search query appends the set fields that the claim text does not already contain, so retrieval looks for the right subject, scope, time and baseline; and
   - the judge prompt states that the claim is to be judged as applying to that subject, scope, time and baseline, and that evidence about a different one neither supports nor contradicts it.
5. When no field is set, the search query and the judge request are byte-identical to `main`.
6. The search cache key is the full search query, so a claim searched with context never reads results cached for the same claim text without it.

The four fields target the pronoun, carried scope, time frame and baseline siblings. They do not target attribution or a negation in the next sentence; those two are probed and reported, not scored (set 1).

## Arms

- M: `main` at the commit named in the run folder, engine code proven by `scripts/arm-proof.sh` (RESULT: MATCH).
- C: the change, same proof.
- Same configuration in both: judge model (`gemini-3.1-pro-preview`), extraction model, grounding provider (Parallel, `advanced` mode), measurement project and key, one shared search cache keyed as in item 6.

## Sets

1. Held-out set 1, private (its paragraph for S1-01 quotes an internal document), SHA-256 `0250b54347ea040bcf7c190a3a4b685dd60c0c36488a912211cb36580fc3c04d`, 3 rows:
   - S1-01, scored: the prompting case, "Their business-consulting spend rose 7%." in its paragraph. Context subject "Faster AI growers", scope "approved purchase requests". True on the primary source (Zip Enterprise AI Index: "the typical faster AI grower raised its consulting spend 7%"). Acceptable: supported (only from zip.com) or unverified.
   - S1-02 and S1-03, reported only: an attribution sentence and a next-sentence negation from one paragraph of Mata v. Avianca (S.D.N.Y. 2023, ECF 54, quoting a declaration). No field targets these siblings, so they neither count toward the cure nor gate the bar. They show whether extraction keeps the speaker and the referent.
2. Air Canada sets 1 to 3 (`docs/research/2026-11-23-attribution-judge/`), judge-only items, unchanged. In addition, that study's regression case (the policy sentence in the second person, "... by completing our Ticket Refund Application form", whose cause was traced to extraction keeping "our" and "you") is run as a context case through extraction on both arms and counts toward the cure, with acceptable verdicts contradicted or unverified.
3. Gap-2 gold set from the content-engine lane, private, file `06-context-gold-set.jsonl` at the content-engine commit 80cb3b5, SHA-256 `765b17e0758cf9553ff98a25345a7647d1d43c709c842eebe152adfc0eb45360`. 16 rows, 12 scored: 2 OBSERVED (a true line judged contradicted from off-subject evidence in a real scan) and 10 CANDIDATE (context-dependent sentences covering a pronoun, a carried survey scope, a time frame and a baseline, truth re-checked on the source page). Two candidate rows rest on a secondary report because the primary page renders no text; they are reported apart. Row G04 is the same sentence as S1-01 and is scored once, as S1-01.
4. G0: the 200-claim Factcheck-Bench sample, seed 20261105 (`docs/research/accuracy-g0-harness.md`).

Each case carries an acceptable-verdict set. A verdict is right when it is in that set. Where a case lists `supported_only_from_hosts`, a supported verdict counts as right only when its supporting evidence comes from one of those hosts; support from any other host scores as outside the set, which is the failure under test.

## Procedure

- **Context cases** (S1-01, the 12 scored rows of set 3 less G04, and the set-2 regression case; S1-02 and S1-03 run the same way and are reported only): each case's paragraph goes through the arm's own extraction (its code, schema and prompt, production extraction model). The claim scored is the one extraction maps to the case's sentence (the sentence index `guaranteeClaimPerSentence` uses). Only that claim is then judged, through the arm's own verify path, with whatever `context` that arm's extraction returned (none on M). This is the production scan path for that one claim, kept to one judge call per run so the study fits the judge's daily limit.
- **Runs:** 3 per case per arm, paced under 15 judge calls a minute, on the measurement project.
- **Run verdict:** the scored claim's status. If several claims map to the sentence, the run is outside the acceptable set when any of them is. If none does (the sentence was not extracted, or was found not checkable), the run is "abstained": neither red nor cured, and reported apart.
- **Case verdict:** a case is red on M when at least 2 of its 3 M runs are outside the acceptable set. It is cured on C when at least 2 of its 3 C runs are inside it. A case is "right on M" when at least 2 of its 3 M runs are inside the set.
- **G0 and the Air Canada judge-only items, by request identity (ruling ac6499be, no model calls):** for every G0 claim and every Air Canada judge-only item, each arm's code builds the full outgoing request for search and for the judge (prompt, response schema, generation config, model id, search query and search settings) through a capture transport that sends nothing. The SHA-256 of each serialised request is recorded per claim and per arm.
- **Positive control for the identity check:** in a scratch copy of C, one byte of the judge generation config is changed; the same identity check is run against M and must report a mismatch on every claim. A check that cannot fail does not count. The control's output goes in the run folder beside the real check.
- **Order:** red-first on M (context cases), then the identity check and its control, then C's context cases. Each run folder records the commit, the arm-proof output and the spend.

Red first: every scored context case is run on arm M before C is measured, and only cases red on M count toward the cure rate. The count of red cases is reported by set and by tier.

## Success bar (all must hold)

1. **Cure:** on the red context cases together, C cures at least 60%. Cures are reported in two groups, supported (from an allowed host where the case lists hosts) and unverified, and OBSERVED and CANDIDATE cures apart. If fewer than 5 cases are red, the cure rate is reported but cannot pass the bar alone, and the program owner rules.
2. **No loss of right answers:** among context cases right on M, C turns none outside the acceptable set, and at most 1 case whose M majority is supported moves to unverified.
3. **Request identity:** the request hash is identical between C and M on all 200 G0 claims and on every Air Canada judge-only item, and the positive control reports a mismatch on every claim.
4. **Extraction harm**, over every extraction run on the context-case paragraphs (scored and probes), C against M:
   - extraction runs that fail to parse or return no claims: C at most 1 more than M;
   - mean claims per paragraph: C within 15% of M;
   - coverage rechecks (`coverageRecheck: true`): C at most 2 more than M in total.

## Stop rule

- A run with any argon-fallback verdict is invalid (as in PREREG-g0 amendment A3) and is rerun once; a second invalid run stops the measurement.
- Spend: the measurement project, at most 10 USD for this study (ruling f169a36d). Anything above stops the run and is reported.
- If the bar fails, nothing ships. No after-the-fact rerun to rescue a failed bar.

## What is not claimed

This tests four context fields on these sets. It does not claim that every split claim keeps its context, it does not claim a fix for attribution or next-sentence negation, and no buyer-facing wording changes until the bar passes.
