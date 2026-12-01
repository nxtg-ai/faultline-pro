# Results: gap 2, the same-subject judge rule (2026-12-01)

Pre-registration: `PREREG.md` (frozen at 835c8c8, 2026-11-30 23:56Z) and `AMENDMENT-A1.md` (ec8bd18, before any call). **Reading under the pre-registered rule: FAIL. Nothing ships.** No rerun.

## Runs

- M: `main` 8dc9135, local API, arm-proof RESULT: MATCH. C: `fix/gap2-judge-rule` d803cbd, arm-proof RESULT: MATCH.
- Both: judge `gemini-3.1-pro-preview`, no fallback model, Parallel `advanced`, the measurement project and key. M wrote the search cache (100 entries) and C read it, so the arms differ only in the judge prompt.
- 100 claims per arm, one run each, by `run.mjs` (amendment A1), 2026-12-01 00:02Z to about 00:20Z. Every verdict names `gemini-3.1-pro-preview`; no fallback-model row, so no run is invalid.
- Spend, from the local spend ledgers: M 1.58 USD, C 1.10 USD, 2.67 USD in all, under the 25 USD cap.

## Bars (scored by `score.py`, SHA-256 1931f43a6fa1ada6...)

1. **Cure: FAIL.** 7 red claims (gold true, M contradicted); C cured 0 (6 stayed contradicted, 1 became mixed).
2. **No harm on false claims: FAIL.** Of the 15 gold-false claims M contradicted, C kept 11; it lost 4 (2 to unverified, 2 to mixed). The bar allows 1.
3. **No harm on true claims: PASS.** Of the 60 gold-true claims M supported, C kept 58 (0.97).
4. **Unreadable replies: PASS.** M 3, C 0.

Reported: balanced accuracy on all 100, unreadable counted wrong, M 0.689, C 0.633 (C minus M -0.056). Status counts: M supported 66, contradicted 22, mixed 6, unverified 6; C supported 68, contradicted 18, mixed 9, unverified 5.

## What the result shows

- **The fresh set did not hold the failure under test.** Its 7 red claims are not true lines contradicted by off-subject evidence. Most are items where the Factcheck-Bench "true" label is itself doubtful: a peregrine falcon "with wings and fur", "seats on a hippo", a quasar defined as the burst from two merging black holes. The judge's contradiction is defensible on several of them, so the cure bar measured little about gap 2.
- **The harm is real.** A rule applied to every claim made the judge give up 4 correct contradictions of false claims (to unverified or mixed). This repeats the 2026-11-23 lesson: a judge-prompt change that fires on every claim moves verdicts it was not aimed at.
- **What the next design needs.**
  - A rule that fires only on the claims it is meant for: for example, only when extraction set a context field, or when a source is shown to concern a different subject or event. With that, it leaves the judge request byte-identical everywhere else, which can be proven without model calls.
  - A held-out set built from real gap-2 cases: true lines contradicted from off-subject evidence in real scans, as in the content-engine gold set's OBSERVED rows, not a general fact-check sample.

## Arm 1 (extraction sets the context field)

Not built, as pre-registered. Its own study is due 2026-12-07.

## Data

Per-run rows and the spend ledgers are kept outside the repository; the input set and scorer are in this folder.
