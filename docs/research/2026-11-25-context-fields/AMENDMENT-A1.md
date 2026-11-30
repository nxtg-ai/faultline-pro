# Amendment A1 (2026-11-30, before any arm-C call)

**What happened.** On the red-first run on arm M, 5 of the 12 scored gold rows (G07, G08, G09, G10, G15) came back "abstained" on all 3 runs with the reason `sentence_not_in_split`. Their case sentence is a fragment of a sentence in the paragraph (for example a clause that starts mid-sentence, or one ending in a semicolon), so the study runner's exact match against the split sentences found nothing. This is a fault in how the runner locates the target sentence, not an extraction or judge outcome, so it is not the "abstained" the pre-registration defines (sentence not extracted, or not checkable).

**Change.** The runner's target lookup (`scripts/lib/sentence-map.mjs`, `targetSentenceIndex`, branch commit 214bee8) now tries, in order: an exact match; else the one split sentence that contains the whole target; else the one that contains its first 40 characters. More than one candidate returns "not found", never a guess. With it, all 16 cases map; the 11 that mapped before keep the same sentence.

**What reruns.** Arm M runs again for those 5 cases only, with the same configuration, and their new rows replace their abstained rows. The other 11 cases keep their first M rows. Arm C uses the same lookup. Nothing else in the pre-registration changes, and no bar changes.
