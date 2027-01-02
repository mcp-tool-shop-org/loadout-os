# loadout-os: how it works

Mapped at 2027-01-02 from commit 7442bb5 by Atlas 1.28.0.

## What this is

9 parts, mostly Markdown (237 files); code in TypeScript (105), CSS (8), JavaScript (8), Astro (4) and PowerShell (1). Work enters through 7 doors; the busiest is CI, which reaches 7 parts. It publishes @mcptoolshop/loadout-os to npm. It deploys a site to GitHub Pages. People run ai-loadout, claude-memories, claude-rules and loadout-os.

## What changed since 2026-12-29 (18e6e42)

- CI now also runs packages/cli/src/tests/ansi-words.test.ts, packages/kernel/site/astro.config.mjs, packages/kernel/site/src/ and 4 more.
- Release now also runs packages/cli/src/tests/ansi-words.test.ts.
- 1 file added and 51 changed content, across 8 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 10 paths; or by hand. Runs apps/hook/esbuild.config.mjs, packages/cli/esbuild.config.mjs, packages/cli/src/tests/ansi-words.test.ts and 45 more; builds packages/cli/src/, packages/kernel/src/, packages/memories/src/ and 18 more; checks apps/hook/loadout-hook.mjs, apps/, eslint.config.js and 33 more. On a pull request, it also runs packages/kernel/site/astro.config.mjs, packages/kernel/site/src/, packages/memories/site/astro.config.mjs and 5 more. Except when run by hand, it also runs site/astro.config.mjs and site/src/.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs apps/hook/esbuild.config.mjs, packages/cli/esbuild.config.mjs, packages/cli/src/tests/ansi-words.test.ts and 45 more; builds packages/cli/src/, packages/kernel/src/, packages/memories/src/ and 18 more; checks apps/hook/loadout-hook.mjs, apps/, eslint.config.js and 33 more.
3. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`41 9 * * 6`), Saturday at 09:41 UTC; or by hand. Runs no file this map can see.
4. **claude-memories** (a command people run). Runs packages/memories/src/cli.ts.
5. **claude-rules** (a command people run). Runs packages/rules/src/cli.ts.
6. **ai-loadout** (a command people run). Runs packages/kernel/src/cli.ts.
7. **loadout-os** (a command people run). Runs packages/cli/dist/loadout-os.js, built from a source this map cannot place.

## What happens through CI

1. The workflow runs 16 files in cli, apps/hook/esbuild.config.mjs in hook, packages/kernel/src/tests/ in kernel, packages/memories/src/tests/ in memories, and packages/rules/src/tests/ in rules; it builds packages/cli/src/ in cli, packages/kernel/src/ in kernel, packages/memories/src/ in memories and packages/rules/src/ in rules; it checks packages/cli/ in cli, apps/hook/loadout-hook.mjs and apps/ in hook, and eslint.config.js in the repository root.
2. On a pull request, it also runs packages/kernel/site/astro.config.mjs, packages/kernel/site/src/, packages/memories/site/astro.config.mjs and 5 more.
3. Except when run by hand, it also runs site/astro.config.mjs and site/src/.
4. It writes to .claude/loadout/, which is not tracked.
5. It uploads coverage to Codecov.
6. It deploys the site on a push to main.

## Who reads the results

CI writes only to .claude/loadout/, which is not tracked.

## The other doors

**Release** runs apps/hook/esbuild.config.mjs, packages/cli/esbuild.config.mjs, packages/cli/src/tests/ansi-words.test.ts and 45 more, builds packages/cli/src/, packages/kernel/src/, packages/memories/src/ and 18 more, checks apps/hook/loadout-hook.mjs, apps/, eslint.config.js and 33 more, writes to .claude/loadout/, which is not tracked, uploads dist-tarballs/* and files named at run time to the release, and publishes @mcptoolshop/loadout-os to npm and creates a GitHub release (on a run by hand, only with dry_run false).

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**claude-memories** (a command people run) runs packages/memories/src/cli.ts and reaches kernel.

**claude-rules** (a command people run) runs packages/rules/src/cli.ts and reaches kernel.

**ai-loadout** (a command people run) runs packages/kernel/src/cli.ts.

**loadout-os** (a command people run) runs packages/cli/dist/loadout-os.js, built from a source this map cannot place.

## What breaks what

- **kernel** is imported by 4 parts (cli, hook, memories, rules) and sits on the path of 5 doors.
- **memories** is imported by 1 part (cli) and sits on the path of 3 doors.
- **rules** is imported by 1 part (cli) and sits on the path of 3 doors.
- **cli** is imported by no other part and sits on the path of 2 doors.
- **hook** is imported by no other part and sits on the path of 2 doors.
- **the repository root** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since the window holds fewer than 30 qualifying commits.

## What no test touches

- **site** is imported by no test.

hook is tested only by its package's own test script, which a workflow runs.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

These are candidates from names and call order, not a judgement.

- **extractKeywords** is exported by packages/memories/src/analyze.ts (memories) and packages/rules/src/analyze.ts (rules); the two look alike.
- **fail** is exported by packages/cli/src/console.ts (cli) and packages/rules/src/console.ts (rules); the two look alike.
- **flagValue** is exported by packages/cli/src/console.ts (cli) and packages/rules/src/console.ts (rules); the two look alike.
- **hasFlag** is exported by packages/cli/src/console.ts (cli) and packages/rules/src/console.ts (rules); the two look alike.
- **info** is exported by packages/cli/src/console.ts (cli) and packages/rules/src/console.ts (rules); the two look alike.

And 4 more pairs.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .claude/, .github/, packages/kernel/, packages/memories/, packages/rules/ and the repository root; 7 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → packages/kernel/src/index.ts → packages/kernel/src/frontmatter.ts → packages/kernel/src/types.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 7 writes and 33 reads use paths built at run time and are not named here.
- 1 write goes to places this repository does not track, so it is not listed as generated.
- 6 writes and 78 reads go to a path their caller passes, not to this repository.
- 3 writes and 30 reads go to the directory the command is run in, not to this repository.
- 8 writes and 13 reads go to the home directory (.ai-loadout/) or a path their caller passes, not to this repository.
- 1 write and 12 reads go to the directory the command is run in (.claude/, MEMORY.md/ and memory/) or the home directory (.claude/), not to this repository.
- 2 writes and 8 reads go to the home directory (.ai-loadout/), not to this repository.
- 7 reads go to the directory the command is run in or a path their caller passes, not to this repository.
- 6 writes and 1 read go to a temporary directory, not to this repository.
- 3 reads go to the directory the command is run in (.claude/ and MEMORY.md/), the home directory (.claude/) or a path their caller passes, not to this repository.
- 23 commands are built at run time and not followed, 22 of them in tests.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 25 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
