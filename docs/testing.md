# Which tests run when

| When | What runs | Where |
|---|---|---|
| Before a push | The typecheck and the tests the change can break | Your machine, `scripts/test-changed.mjs` through the first line of `.asif-ci` |
| On a pull request, and on `main` | The typecheck and every test | GitHub, `ci.yml` |
| Every night, and on demand | The typecheck and every test, with the coverage limits | GitHub, `full-suite.yml` |

The pull request is the gate before a merge. It runs every test, so a test the push did not choose
still runs before the change is on `main`.

## The tests a change can break

```bash
node scripts/test-changed.mjs             # choose and run
node scripts/test-changed.mjs --dry-run   # only say what it would run, and why
node scripts/test-changed.mjs --base HEAD # only what is not committed yet
```

1. **The changed files** are the difference between the working tree, the commits on the branch, and
   the point where the branch left `origin/main`.
2. **Imports.** The script parses every script in the repo and follows imports, by relative path, by
   `@/` and by package name, so a change in `packages/cli` reaches the tests of `packages/api`.
3. **Files read as data.** A test is chosen when it, or code it reaches, names a changed file in a
   string, such as `join(ROOT, 'README.md')` or a program it starts. A test that lists a folder is
   chosen when any file in that folder changes.
4. **Billing, keys and judging.** These areas are listed at the top of the script (`AREAS`). A change
   in one adds every test that reaches any file of that area. Add a new file of such an area to the list.
5. **Everything**, when the script cannot tell: a dependency, `tsconfig` or `vitest` config change, a
   test setup file, a kind of file it does not know, a deleted file nothing names any more, a file in a
   tested package that no test leads to, no `origin/main`, or an error in the script itself. A release
   that changes only our own version numbers in `package.json` and `package-lock.json` is not such a case.

It uses at most 4 workers. `vitest related` follows the same imports, but it does not see step 3.

A run of everything can take turns with other full runs on a shared machine. Name a lock file with
`git config faultline.testSlot <file>` or `FAULTLINE_TEST_SLOT`; the run then waits for it with `flock`
and uses all the workers vitest wants. Without one it runs at once with 4 workers.

### What it can miss

- A test that builds a file's path from parts that are not written in the test, for example from a
  variable or a loop over names. Name the file or its folder in the test.
- A test that depends on something that is not a file in the repo, such as the git history.
- Python and Go. Their tests run on GitHub, not in the push gate.

## Time limits

A test has 5 seconds, the vitest default. A test that hits it only on a busy machine is waiting for
something it does not need:

- **The disk.** Temp files of the tests are in memory (`vitest.memory-tmp.ts`), so a flush does not wait.
- **The network.** No test calls a real host. Stub `fetch`.
- **A fixed sleep.** Wait for the thing itself with `vi.waitFor`. Keep a short sleep after it only where
  one event too many would be a fault.
- **Loading the server** inside a test. Import it at the top of the file.

Only a test that starts a program of its own (node, npm, git) gets more, with the reason beside it.

## Coverage limits

Vitest reads coverage settings only from the config of the folder it starts in. The limits are in the
root `vitest.config.ts` for `npm run test:coverage`, and in the package configs for a run inside a package.

## Measured 2026-12-23

On a shared 20-core machine at a load of 11 to 33, 381 test files, 8,020 tests.

**Time from start to green**, typecheck included, 4 workers, no slot. The script was given the files of
a past change (`--range <commit>~1..<commit>`) and ran on the current code.

| Change | Test files | Time |
|---|---|---|
| `3b90e52`, one CLI command | 35 | 20 s |
| `c6cf1a0`, an API route | 344 | 2 min 31 s |
| `2378892`, the judge | 354 | 2 min 38 s |

Most changes in the API or the engine choose most of the suite, because most API tests build the whole
server. The four workers, not a short list, are what keeps such a run light. A run of everything took
1 min 24 s with the slot free and all the workers vitest wants, and 3 min 35 s on a busier machine with
coverage.

**Faults put in on purpose.** Each turned the chosen tests red.

| Area | Fault | Caught by |
|---|---|---|
| Billing | The claim cap lets one claim too many through (`store/claim-meter.ts`) | `claim-meter-store`, `claim-meter-routes`, `claim-meter-route-table`, `scan-cache-claim-meter` |
| Keys | An expired key still works (`store/keys.ts`) | `key-expiry` |
| Judging | Half the claims unverified no longer reads high risk (`lib/overall-risk.ts`) | `overall-risk`, `judge-reference-not-found` |
| Ordinary | `watch` counts the wrong findings as resolved (`cli/watch.ts`) | `watch` |

**What the choice missed: nothing.** A full run recorded every module each test file loaded and every
repo file it opened, the node programs it started included: 43,604 pairs of a file and a test. For every pair,
a change to that file chooses that test. The same record against twelve past commits:

| Commit | Files changed | Chosen | Needed | Missed |
|---|---|---|---|---|
| `7648625` fix: references in a report | 8 | 354 | 323 | 0 |
| `2378892` fix(judge): one-element array verdict | 5 | 354 | 302 | 0 |
| `788d68e` fix(engine,api): coverage re-checks | 35 | 366 | 323 | 0 |
| `6e8296c` fix(models): judge fallback model | 8 | 340 | 221 | 0 |
| `c6cf1a0` feat(api): customerKeys in GET /usage | 5 | 344 | 210 | 0 |
| `8dc9135` fix(api): stream error logs | 1 | 354 | 197 | 0 |
| `1fa7e7b` fix(api): money path | 56 | 366 | 253 | 0 |
| `2f84a98` fix(mcp): capped reply | 10 | 354 | 207 | 0 |
| `3b90e52` feat(cli): audit-report | 13 | 35 | 29 | 0 |
| `c0416cf` docs: the accuracy line | 4 | 225 | 8 | 0 |
| `88c4350` fix(security): baseline entry | 2 | 8 | 2 | 0 |
| `ee60443` docs: the npm page | 3 | 35 | 8 | 0 |

**Coverage** in the same full run: 94% of statements, 87% of branches, 96% of functions, 95% of lines.
