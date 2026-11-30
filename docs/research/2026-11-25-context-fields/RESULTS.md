# Results: claims keep their subject, scope, time and baseline (2026-11-30)

Pre-registration: `PREREG.md` (frozen at 1b70488) and `AMENDMENT-A1.md` (7dfb9cd, before any arm-C call). **Reading under the pre-registered rule: FAIL. Nothing ships.** No rerun to rescue the bar.

## Arms and configuration

- M: `main` 2f84a98, `scripts/arm-proof.sh` RESULT: MATCH (258 files, lockfile matches).
- C: `feat/context-fields` 214bee8 (engine code as at 73a381b; 214bee8 adds only the study runner's sentence lookup from amendment A1), arm-proof RESULT: MATCH.
- Both: judge `gemini-3.1-pro-preview`, extraction `gemini-3.5-flash-lite`, rate-limit fallback `gemini-4-argon` (never used), Parallel grounding in `advanced` mode, the measurement project, one shared search cache keyed on the full query. 3 runs per case per arm, paced at 15 judge calls a minute.
- Runs with an unreadable judge reply (`provider_unparseable`) are excluded from their case: M 2 runs, C 2 runs. No run used the fallback model, so none is invalid under the stop rule.

## Case results

A case is red on M when 2 of its 3 M runs fall outside its acceptable set; cured when 2 of its 3 C runs fall inside. "Off-host": supported, but no allowed host among the verdict's sources (the engine does not record which source supported a verdict, so the rule is applied to the verdict's sources, the same way on both arms).

| Case | Set, tier | M | C | Context C's extraction returned |
|---|---|---|---|---|
| S1-01 (prompting case) | 1 | RED: supported off-host 3/3 | CURED: unverified, unverified, mixed | subject "Faster AI growers" |
| G01 | 3, OBSERVED | RED: contradicted 3/3 | RED: contradicted 3/3 | none |
| G03 | 3, OBSERVED | RED: mixed 3/3 | RED: contradicted, mixed, mixed | none |
| G11 | 3, CANDIDATE | RED: supported off-host 3/3 | RED: supported off-host 3/3 | subject, time |
| G12 | 3, CANDIDATE | RED: supported off-host 3/3 | CURED: supported (allowed host) 3/3 | subject |
| G16 | 3, CANDIDATE | RED: mixed, supported, mixed | not cured: mixed, then 2 abstained | none |
| G07, G08, G09, G10, G13, G14, G15 | 3, CANDIDATE | right | right | G08 subject; others none |
| AC-REG (Air Canada regression) | 2 | right: contradicted 3/3 | right: contradicted 2/2 valid | none |
| S1-02 (attribution probe, reported only) | 1 | right | right | none |
| S1-03 (negation probe, reported only) | 1 | abstained 3/3 (no fact claim mapped) | abstained 3/3 | none |

## Bars

1. **Cure: FAIL.** 6 cases red on M (S1-01, G01, G03, G11, G12, G16, at least the 5 the bar needs); C cures 2 (S1-01 as unverified, G12 as supported from an allowed host): 33%, below 60%. OBSERVED: 0 of 2 cured. CANDIDATE: 1 of 3 cured, plus the prompting case.
2. **No loss of right answers: PASS.** 8 cases right on M; C turns none outside its set and moves none from supported to unverified.
3. **Request identity: PASS.** Identical request hashes between C and M on all 200 G0 claims and all 28 Air Canada judge-only items, on both the Parallel and the Google path. Positive control (one byte of the judge config changed in a scratch copy of C): 200 of 200 mismatches on both paths, exit 1.
4. **Extraction harm: PASS.** Failed extractions M 1, C 0; mean claims per paragraph M 7.06, C 7.17 (+1.5%); coverage rechecks M 48, C 46.

## What the result shows

- **When a field is set on a red case, it usually helps:** 3 red cases got a context field, and 2 of them were cured. G11 got the right subject and time but its support still came from hosts other than the filing.
- **The main shortfall is that extraction does not set a field where one is needed.** 3 of the 6 red cases (G01, G03, G16) got no context at all. Both OBSERVED cases (a true line judged contradicted from off-subject evidence) are among them. Those are not context lost in a split, so these four fields cannot reach them.
- **The prompting case moved from a wrong-subject "supported" to "unverified".** It is no longer wrong, but it is not confirmed either.
- **The change is harmless where it does not fire:** bars 2 to 4 hold.

## Spend

Not metered per call by the runner. Bound: 130 judged claims across both arms at most 0.031 USD each, the highest per-claim cost on the 11-23 G0 rows (4.03 USD), plus at most one Parallel search per judged claim at 0.005 USD (0.65 USD), plus extraction on the lighter model. Under the 10 USD cap.

## Data

Case inputs and per-run rows are private (set 1 quotes an internal document); their SHA-256 hashes are in `PREREG.md`.
