# Pre-registration: a true claim is not contradicted by evidence about something else (2026-12-01)

Status: FROZEN when committed. Committed before any measurement call. Later changes go in a dated amendment file, never in this one.

## The failure (gap 2)

The judge marks a claim contradicted, or supported, from a source that is about a different subject, event, place or period. The context-fields study (`../2026-11-25-context-fields/RESULTS.md`) found this behind most of its uncured cases: two true lines judged contradicted from off-subject evidence, and a first-person claim judged from sources about others. Extraction not setting a context field explained none of its six red cases on its own, so this study tests the judge.

## The change under test (arm C)

One rule added to the judge instruction, on both the grounded and the sources path, for every claim: a source contradicts the claim only when it states something incompatible with the claim about the same subject, event, place and period; a source about a different subject, event, place or period, even a similar or related one, neither supports nor contradicts it; if only such sources are found, the verdict is unverified. Nothing else changes: extraction, retrieval, the verdict schema, coverage, the verify cap and billing are untouched.

## Arms

- M: `main` at 8dc9135, local API, proven by `scripts/arm-proof.sh` (RESULT: MATCH).
- C: M plus the change; its commit is recorded in the run folder and proven the same way.
- Both: judge `gemini-3.1-pro-preview` with no fallback model set, Parallel grounding in `advanced` mode, the measurement project and key. M runs first and writes the search cache; C reads it and must make zero searches, so the arms differ only in the judge.

## The held-out set

`fresh-gold.jsonl` in this folder, SHA-256 `7d1830092afc104bd6af71f3cb7fda69d9c43aedc3e1fa7cefaa17f863c1dfad`: 100 claims (73 gold true, 27 gold false) drawn with seed 20261201 from the 375 Factcheck-Bench binary claims that are in neither the 200-claim G0 sample nor the verify subsample. None of it has been run on any arm before this commit.

## Procedure

- `scripts/accuracy-g0.mjs --gold docs/research/2026-12-01-gap2-judge/fresh-gold.jsonl --arm parallel --label <arm>` against each arm's local API, one run per claim per arm, paced under 25 judge calls a minute.
- Scored by `score.py` in this folder, SHA-256 `1931f43a6fa1ada6121098e65102f639677855d2efd68433a59e01349ae7ed56`.
- A claim with an unreadable judge reply in either arm is left out of bars 1 to 3 and counted under bar 4.
- Red: gold true and M's verdict contradicted (one run).

## Success bar (all must hold)

1. **Cure:** of the red claims, C gives supported or unverified on at least 60%. Fewer than 5 red claims makes the cure inconclusive, not a pass, and the program owner rules.
2. **No harm on false claims:** of the gold-false claims M marked contradicted, C keeps contradicted on all but at most one.
3. **No harm on true claims:** of the gold-true claims M marked supported, C keeps supported on at least 90%.
4. **Unreadable replies:** C has at most 2 more than M.

Reported, not a bar: balanced accuracy of each arm on all 100 with unreadable replies counted wrong, and each arm's count of every status. A run-to-run drift of about 7% on the same prompt and searches is expected (`../2026-11-23-attribution-judge/RESULTS.md`: 179 of 193 kept their status), which bars 2 and 3 allow for.

## Arm 1 (extraction sets the context field)

Not built in this study. In the context-fields results no red case was cured or lost because extraction left the field unset; the cases without a field needed the judge to hold back (G01, G16) or to contradict (G03). A study of extraction's field-setting rate on its own is due 2026-12-07.

## Stop rule

- Any verdict from a model other than `gemini-3.1-pro-preview` makes that run invalid; it is rerun once, and a second invalid run stops the study.
- Spend: the measurement project, at most 25 USD for this study. Anything above stops the run and is reported.
- If a bar fails, nothing ships, and there is no rerun to rescue it.

## What is not claimed

This tests one judge rule on 100 Factcheck-Bench claims. It does not claim the judge never uses off-subject evidence, and no buyer-facing wording changes until the bar passes.
