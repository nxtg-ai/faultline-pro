# Faultline by NXTG.ai demo ads: every pre-flight run, December 2026

Before any demo video is filmed, every subject runs once, off camera, and all of it is published here, including runs that did not go cleanly. Faultline by NXTG.ai is alpha.

## The rules, fixed before any run

- **Subjects:** each one has a public-record source page and a scan text written fresh by an AI from a fixed prompt, with no hand edits. Each claim's expected verdict was checked against its source and written down before the scan ran.
- **One run each:** a subject runs once. A failed or degraded scan counts as the run, and nothing is re-run to get a better result.
- **Drop rule:** any claim that comes back CONTRADICTED, MIXED, UNVERIFIED or not checked drops the whole subject. Dropped subjects stay in this log.
- **The clock:** a stopwatch script runs from the Verify Claims click to the last change on screen, polling the page every 0.5 seconds.

## The subjects

**c1. Source:** U.S. Bureau of Economic Analysis, "Outdoor Recreation Economic Statistics, U.S. and States, 2025" (released 2026-11-18), https://www.bea.gov/news/2026/outdoor-recreation-economic-statistics-us-and-states-2025

AI-written summary (gpt-6-astra, 2026-12-07; the prompt gave the release text and asked for five self-contained sentences):

> U.S. outdoor recreation contributed $704.2 billion to national GDP in 2025.
> U.S. outdoor recreation’s inflation-adjusted GDP grew 1.9 percent in 2025.
> U.S. outdoor recreation employment increased 1.7 percent in 2025.
> U.S. outdoor recreation employee compensation rose 4.6 percent in 2025.
> Boating and fishing contributed $39.1 billion to U.S. outdoor recreation value added in 2025.

Checked against the page before the run: all five are true, so each expected verdict was SUPPORTED. This summary has no AI error.

**c2. Source:** U.S. Census Bureau, 2020 Census apportionment results (2021-04-26), https://www.census.gov/newsroom/press-releases/2021/2020-census-apportionment-results.html

AI-written facts (gpt-6-astra, 2026-12-07; the prompt asked for five facts from the model's own knowledge, with no page given):

> The 2020 Census counted 331,449,281 residents in the 50 states and the District of Columbia.
> The 2020 Census showed that the U.S. population grew 7.4% from 2010.
> California was the most populous state in the 2020 Census, with 39,538,223 residents.
> Wyoming was the least populous state in the 2020 Census, with 576,851 residents.
> Texas gained 2 seats in the U.S. House of Representatives through reapportionment following the 2020 Census.

Checked against the release before the run: all five are true, so each expected verdict was SUPPORTED.

**c1b.** Added after c1 and c2 were dropped, with its expected verdicts fixed before its one run. Source: U.S. Bureau of Economic Analysis, "New Foreign Direct Investment in the United States, 2025" (released 2026-06-10), https://www.bea.gov/news/2026/new-foreign-direct-investment-united-states-2025

AI-written summary (gpt-6-astra, 2026-12-07, generated once; the prompt gave the release text and asked for three self-contained sentences):

> Foreign investors spent a preliminary $232.2 billion to acquire, establish, or expand U.S. businesses in 2025.
> Foreign investment spending on these U.S. businesses rose 49.5 percent in 2025 from 2024.
> Acquisitions of existing U.S. businesses accounted for $218.4 billion in foreign investment spending in 2025.

Checked against the release before the run: all three are true, so each expected verdict was SUPPORTED.

**anon.** One sentence written to test the no-account path, not an AI subject: "The U.S. Census Bureau reported that the 2020 Census counted 29,145,505 people in Texas." It is true per the same Census release.

## The runs (2026-12-07, engine 0.12.3, the same commit before and after every run)

| Subject | Click (UTC) | Scan ID | Verdicts | Risk band | Seconds | Result |
|---|---|---|---|---|---|---|
| anon, no account | 03:36:53 | none shown without an account | SUPPORTED | Low (1/1 supported) | 11.6 | Matched |
| c1, signed in | 03:38:08 | a4ab5115-e9d8-497b-b4db-d173926d52a4 | 1 to 4 SUPPORTED; 5 not checked (provider error) | Medium (1/5 unverified) | 23.2 | Dropped |
| c2, signed in | 03:40:48 | 5a95deed-9e47-4c3d-8f16-c487c91a6baa | 1 not checked (provider error); 2 to 5 SUPPORTED | Medium (1/5 unverified) | 25.2 | Dropped |
| c1b, signed in | 03:49:44 | 4ca56397-5ab8-4541-b7d9-bd730e97e069 | 1 not checked (provider error); 2 and 3 SUPPORTED | Medium (1/3 unverified) | 19.2 | Dropped |

## What it showed

- **No wrong verdicts:** 14 claims were scanned. 11 came back SUPPORTED, matching the check made before the run. None came back CONTRADICTED or MIXED.
- **Three claims not checked:** one in each signed-in run. The scan reported "1 claim could not be checked (provider error)". Under the drop rule, that drops c1, c2 and c1b, so none is used in a video as tested.
- **Right, but unquoted:** for c1b's two SUPPORTED claims, every listed source showed "No matching passage found on the page", so the verdict had no quote on screen. That is expected: Faultline quotes only a prose sentence (docs/INTEGRATION.md), and these figures sit in tables, so the verdict came from the retrieved excerpts instead.
- **Cause of the unchecked claims:** the judge model sometimes wrapped its verdict in a one-element list, which the reader rejected. Fixed in Faultline API 0.12.3, commit 2378892 (PR 183, live 2026-12-08): the reader accepts that shape and the judge is told to return a single object. fp's re-measure on the same three texts: 0 of 42 judge replies unreadable, against 2 of 15 before. That shows the failure is rare now, not that it cannot happen.
- **Same text, proven:** the saved scan records show an input SHA-256 starting 0f1770dd6212 for c1, 9613af5d9bf3 for c2 and b20f7f9626fc for c1b, which are the hashes of the texts above.
- **No account needed:** the anonymous scan ran without one, and the page showed "1 / 3 free scan left" and "Resets in 23d 9h".
- **Open items found by these runs:**
  - the provider error;
  - the same unchecked claim shows "Not checked" on the results page and UNVERIFIED in the saved record;
  - saving the c2 scan to history returned an error, although the record was saved.

## Run it yourself

Paste either AI text above into https://faultline.nxtg.ai/ and compare. Results can differ from run to run; this page records what these runs showed.
