/**
 * refresh: the Index Freshness Ritual, exercised entirely against a SCRATCH
 * store + a temp dest. NO test here points at the real ~/.ai-loadout or the
 * canonical store — makeRefreshSandbox() builds a throwaway temp dir and the
 * --dest is always inside it. Asserts:
 *   - the dest index is written + entry paths rewritten to ABSOLUTE
 *   - the ANDON gate halts (RefreshError exit 1) on an invalid store, writing
 *     nothing downstream
 *   - the COMPENSATOR backs up an existing dest to <dest>.bak before overwrite
 *   - --dry-run computes everything but writes NOTHING
 *   - a missing store / MEMORY.md exits 2
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  readFileSync,
  existsSync,
  writeFileSync,
  statSync,
  mkdirSync,
  openSync,
  closeSync,
  unlinkSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as refreshMod from "../refresh.js";
import {
  runRefresh,
  runSnapshotAndMirror,
  printRefresh,
  defaultDest,
  projectDest,
  sameResolvedPath,
  withFileLock,
  lockFilePathForKey,
  RefreshError,
  LOCK_STALE_MS,
  type RefreshResult,
} from "../refresh.js";
import { runPostWrite } from "../hook.js";
import { dispatch } from "../cli.js";
import { makeRefreshSandbox } from "./fixtures.js";

/** The canonical live dest with its drive letter lower-cased (win32 only). */
function lowerDriveVariant(p: string): string {
  return p.replace(/^([A-Za-z]):/, (_m, d: string) => `${d.toLowerCase()}:`);
}

/** Capture everything printRefresh writes via console.log into one string. */
function captureLog(fn: () => void): string {
  const orig = console.log;
  const lines: string[] = [];
  console.log = (msg?: unknown) => {
    lines.push(String(msg ?? ""));
  };
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return lines.join("\n");
}

/** A minimal successful (non-dry-run) result, parameterised by dest. */
function okResult(dest: string): RefreshResult {
  return {
    store: "/scratch/store",
    memoryMd: "/scratch/store/MEMORY.md",
    storeIndexPath: "/scratch/store/index.json",
    dest,
    dryRun: false,
    entryCount: 3,
    pathsRewritten: 3,
    gateErrors: [],
    gateWarnings: [],
    destIssues: [],
    backupPath: null,
    wrote: true,
  };
}

test("refresh: writes the dest index with entry paths rewritten to absolute", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const result = runRefresh({ store: sb.storeDir, dest: sb.destPath });
    assert.equal(result.wrote, true);
    assert.equal(result.dryRun, false);

    // dest file exists and is valid JSON
    assert.ok(existsSync(sb.destPath), "dest index should be written");
    const written = JSON.parse(readFileSync(sb.destPath, "utf-8"));
    assert.ok(Array.isArray(written.entries));
    assert.ok(written.entries.length >= 1);

    // every entry path is ABSOLUTE under the store root
    for (const e of written.entries) {
      assert.ok(isAbsolute(e.path), `entry path should be absolute: ${e.path}`);
      assert.ok(
        e.path.startsWith(sb.storeDir) || e.path.includes("store"),
        `entry path should resolve under the store root: ${e.path}`,
      );
    }
    assert.ok(result.pathsRewritten >= 1, "at least one relative path rewritten");

    // index.source stamped to the store's MEMORY.md
    assert.equal(written.source, sb.memoryMd);

    // the store index.json was also written in-tree
    assert.ok(existsSync(result.storeIndexPath));
  } finally {
    sb.cleanup();
  }
});

test("refresh: ANDON HALT on an invalid store — exits 1 and writes nothing", () => {
  const sb = makeRefreshSandbox({ valid: false });
  try {
    assert.throws(
      () => runRefresh({ store: sb.storeDir, dest: sb.destPath }),
      (err: unknown) => {
        assert.ok(err instanceof RefreshError);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.exitCode, 1);
        assert.ok((err.issues?.length ?? 0) >= 1);
        return true;
      },
    );
    // nothing downstream written: neither the dest nor the store index.json
    assert.equal(existsSync(sb.destPath), false, "andon must not write the dest");
    assert.equal(
      existsSync(`${sb.storeDir}/index.json`),
      false,
      "andon must not write the store index either",
    );
  } finally {
    sb.cleanup();
  }
});

test("refresh: COMPENSATOR backs up an existing dest to <dest>.bak before overwrite", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    // pre-seed an existing dest with sentinel content the backup must preserve
    const sentinel = JSON.stringify({ sentinel: "previous-live-index" }, null, 2) + "\n";
    writeFileSync(sb.destPath, sentinel, "utf-8");

    const result = runRefresh({ store: sb.storeDir, dest: sb.destPath });
    assert.equal(result.wrote, true);

    // a backup was created and reported
    const backup = `${sb.destPath}.bak`;
    assert.equal(result.backupPath, backup);
    assert.ok(existsSync(backup), "compensator should create <dest>.bak");

    // the backup holds the PREVIOUS content (the undo target)
    assert.equal(readFileSync(backup, "utf-8"), sentinel);

    // the dest now holds the FRESH index (not the sentinel)
    const fresh = JSON.parse(readFileSync(sb.destPath, "utf-8"));
    assert.ok(Array.isArray(fresh.entries), "dest replaced with the fresh index");
    assert.equal(fresh.sentinel, undefined);
  } finally {
    sb.cleanup();
  }
});

test("refresh: no prior dest → backupPath null (nothing to back up)", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    assert.equal(existsSync(sb.destPath), false);
    const result = runRefresh({ store: sb.storeDir, dest: sb.destPath });
    assert.equal(result.backupPath, null);
    assert.equal(existsSync(`${sb.destPath}.bak`), false);
  } finally {
    sb.cleanup();
  }
});

test("refresh: creates the dest parent directory when it does not exist", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    // a dest under a directory tree that doesn't exist yet (fresh-machine case)
    const nestedDest = `${sb.dir}/brand/new/.ai-loadout/index.json`;
    assert.equal(existsSync(`${sb.dir}/brand`), false);
    const result = runRefresh({ store: sb.storeDir, dest: nestedDest });
    assert.equal(result.wrote, true);
    assert.ok(existsSync(nestedDest), "refresh should create the dest dir tree + write");
  } finally {
    sb.cleanup();
  }
});

test("refresh: --dry-run computes everything but writes NOTHING", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const result = runRefresh({ store: sb.storeDir, dest: sb.destPath, dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.wrote, false);
    // it computed the change set
    assert.ok(result.entryCount >= 1);
    assert.ok(result.pathsRewritten >= 1);
    // but touched nothing on disk
    assert.equal(existsSync(sb.destPath), false, "dry-run must not write the dest");
    assert.equal(
      existsSync(`${sb.storeDir}/index.json`),
      false,
      "dry-run must not write the store index",
    );
    assert.equal(existsSync(`${sb.destPath}.bak`), false, "dry-run must not back up");
  } finally {
    sb.cleanup();
  }
});

test("refresh: --dry-run over an existing dest leaves it byte-for-byte unchanged", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const sentinel = JSON.stringify({ sentinel: "live" }, null, 2) + "\n";
    writeFileSync(sb.destPath, sentinel, "utf-8");
    const before = statSync(sb.destPath).mtimeMs;

    runRefresh({ store: sb.storeDir, dest: sb.destPath, dryRun: true });

    assert.equal(readFileSync(sb.destPath, "utf-8"), sentinel, "dry-run must not mutate dest");
    assert.equal(statSync(sb.destPath).mtimeMs, before, "dry-run must not touch dest mtime");
  } finally {
    sb.cleanup();
  }
});

test("refresh: missing store directory exits 2", () => {
  assert.throws(
    () => runRefresh({ store: "/no/such/store/dir", dest: "/tmp/whatever-out.json" }),
    (err: unknown) => {
      assert.ok(err instanceof RefreshError);
      assert.equal(err.code, "STORE_NOT_FOUND");
      assert.equal(err.exitCode, 2);
      return true;
    },
  );
});

test("refresh: store present but MEMORY.md missing exits 2", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    // delete MEMORY.md by pointing at the empty 'out' dir as the store
    assert.throws(
      () => runRefresh({ store: `${sb.dir}/out`, dest: sb.destPath }),
      (err: unknown) => {
        assert.ok(err instanceof RefreshError);
        assert.equal(err.code, "MEMORY_MD_NOT_FOUND");
        assert.equal(err.exitCode, 2);
        return true;
      },
    );
  } finally {
    sb.cleanup();
  }
});

// ── printRefresh closing note (regression for the stale "deferred" copy) ──
// The note used to ALWAYS claim "this scratch/CLI run … a LIVE run … is deferred
// to a coordinator-supervised step", even when refresh had just written the live
// resolver index. It's now contrastive: live-dest confirms the live write;
// custom-dest says the live index was untouched. Neither prints the stale note.

test("printRefresh: a live-dest run confirms the live write and drops the stale note", () => {
  const out = captureLog(() => printRefresh(okResult(resolve(defaultDest()))));
  assert.match(out, /the change is live now/i, "live-dest run must confirm the live write");
  assert.doesNotMatch(
    out,
    /deferred|coordinator-supervised|scratch\/CLI run/i,
    "the stale scratch/deferred note must be gone on a live run",
  );
});

test("printRefresh: a custom --dest run says the live index was NOT modified (still no stale note)", () => {
  const customDest = resolve(`${process.cwd()}/__scratch__/index.json`);
  // sanity: the synthetic custom dest must differ from the live resolver path
  assert.notEqual(customDest, resolve(defaultDest()));
  const out = captureLog(() => printRefresh(okResult(customDest)));
  assert.match(out, /not modified/i, "custom-dest run must say the live index was untouched");
  assert.match(out, /not the live resolver index/i);
  assert.doesNotMatch(
    out,
    /deferred|coordinator-supervised|scratch\/CLI run/i,
    "the stale scratch/deferred note must be gone on a custom-dest run too",
  );
});

test("sameResolvedPath: identical resolved paths match on every platform", () => {
  assert.ok(sameResolvedPath(defaultDest(), defaultDest()));
  assert.ok(sameResolvedPath(resolve(defaultDest()), defaultDest()));
});

test(
  "sameResolvedPath: folds Windows drive-letter case — a lowercase-drive path equal on disk to the live dest matches",
  { skip: process.platform !== "win32" },
  () => {
    const live = resolve(defaultDest());
    const lower = lowerDriveVariant(live);
    assert.notEqual(lower, live, "sanity: the variant must differ by drive-letter case");
    assert.ok(
      sameResolvedPath(lower, defaultDest()),
      "win32 must recognise the lowercase-drive path as the live index",
    );
  },
);

test(
  "printRefresh: a lowercase-drive --dest that IS the live index prints the LIVE note, not the false 'NOT modified' advice (win32 regression)",
  { skip: process.platform !== "win32" },
  () => {
    const lower = lowerDriveVariant(resolve(defaultDest()));
    const out = captureLog(() => printRefresh(okResult(lower)));
    assert.match(out, /the change is live now/i, "a live-on-disk dest must show the live confirmation");
    assert.doesNotMatch(out, /not modified/i, "must NOT falsely claim the live index was untouched");
    assert.doesNotMatch(out, /deferred|coordinator-supervised/i);
  },
);

// ── Part B: --project, --snapshot-repo, --mirror-repo, --fix, and locking ──

test("refresh --project <root>: writes <root>/.claude/loadout/index.json with source and leaves global index untouched (F-16, F-23)", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "my-project");
    mkdirSync(projRoot, { recursive: true });

    const result = runRefresh({ store: sb.storeDir, project: projRoot });
    const expectedDest = projectDest(projRoot);
    assert.equal(result.dest, expectedDest);
    assert.equal(result.wrote, true);
    assert.ok(existsSync(expectedDest), "project index must be written");
    assert.equal(existsSync(sb.destPath), false, "custom/global dest must remain untouched");

    const written = JSON.parse(readFileSync(expectedDest, "utf-8"));
    assert.equal(written.source, sb.memoryMd, "project index must record source MEMORY.md (F-23)");

    // Second run backs up existing project index to .bak (F-16)
    const second = runRefresh({ store: sb.storeDir, project: projRoot });
    assert.equal(second.backupPath, `${expectedDest}.bak`);
    assert.ok(existsSync(`${expectedDest}.bak`));
  } finally {
    sb.cleanup();
  }
});

test("refresh --snapshot-repo and --mirror-repo: commits store .md files, pushes to bare mirror (-b main), treats no-change as success, and fails non-zero on git error (F-10, F-21, F-31)", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "proj");
    const snapDir = join(sb.dir, "snap-repo");
    const mirrorDir = join(sb.dir, "mirror.git");

    // 1. First run initializes snapshot repo + bare mirror (-b main) and commits + pushes
    const r1 = runRefresh({
      store: sb.storeDir,
      project: projRoot,
      snapshotRepo: snapDir,
      mirrorRepo: mirrorDir,
    });
    assert.equal(r1.snapshot?.committed, true);
    assert.equal(r1.snapshot?.mirrored, true);
    assert.ok(existsSync(join(snapDir, "MEMORY.md")), "MEMORY.md copied to snapshot repo");
    assert.ok(existsSync(join(mirrorDir, "HEAD")), "bare mirror initialized");
    const mirrorHead = readFileSync(join(mirrorDir, "HEAD"), "utf-8");
    assert.match(mirrorHead, /refs\/heads\/main/, "bare mirror HEAD must point to main (F-31)");

    // 2. Second run with no changes succeeds with committed: false, noChange: true
    const r2 = runRefresh({
      store: sb.storeDir,
      project: projRoot,
      snapshotRepo: snapDir,
      mirrorRepo: mirrorDir,
    });
    assert.equal(r2.snapshot?.committed, false);
    assert.equal(r2.snapshot?.noChange, true);
    assert.equal(r2.snapshot?.mirrored, true);

    // 3. Broken mirror path (file instead of directory) fails non-zero (F-10 / F-21)
    const badMirror = join(sb.dir, "not-a-repo-file");
    writeFileSync(badMirror, "corrupt", "utf-8");
    // Modify a store file so it tries to commit and push to the bad mirror
    writeFileSync(join(sb.storeDir, "topic-a.md"), "# Topic A\nUpdated body.\n", "utf-8");
    assert.throws(
      () =>
        runRefresh({
          store: sb.storeDir,
          project: projRoot,
          snapshotRepo: snapDir,
          mirrorRepo: badMirror,
        }),
      (err: unknown) => {
        assert.ok(err instanceof RefreshError);
        assert.equal(err.exitCode, 1);
        return true;
      },
    );
  } finally {
    sb.cleanup();
  }
});

test("withFileLock: serializes access and cleans up the lock file (F-07)", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const lockKey = join(sb.dir, "refresh-target");
    const actualLockPath = lockFilePathForKey(lockKey);
    const value = withFileLock(lockKey, () => {
      assert.ok(existsSync(actualLockPath), "lock file must exist while inside critical section");
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(existsSync(actualLockPath), false, "lock file must be cleaned up after completion");
  } finally {
    sb.cleanup();
  }
});


test("CLI dispatch: exercises refresh --project/--fix, memories sync-summaries/place/move, and hook session-start/pre-compact/post-write in-process", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "cli-proj");
    mkdirSync(projRoot, { recursive: true });

    // Create sub-indexes and a topic with frontmatter + board
    writeFileSync(
      join(sb.storeDir, "index-projects.md"),
      "# Projects\n- [Topic A](topic-a.md) — Stale summary\n",
      "utf-8",
    );
    writeFileSync(join(sb.storeDir, "index-archive.md"), "# Archive\n", "utf-8");
    writeFileSync(
      join(sb.storeDir, "topic-a.md"),
      [
        "---",
        "name: Topic A",
        "description: Authoritative Topic A summary",
        "---",
        "# Topic A",
        "Body.",
        "",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(sb.storeDir, "BOARD.md"),
      [
        "---",
        "name: Active Board",
        "description: Session board",
        "priority: core",
        "metadata:",
        "  loadout_inject: session-start",
        "  stale_after_min: 60",
        "---",
        "# Active Board",
        "Current state.",
        "",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      sb.memoryMd,
      [
        "# Memory",
        "- [Board](BOARD.md) — Session board",
        "- [Projects](index-projects.md) — Projects sub-index",
        "- [Archive](index-archive.md) — Archive sub-index",
        "",
      ].join("\n"),
      "utf-8",
    );

    // 1. memories sync-summaries without --fix throws STALE_SUMMARIES
    assert.throws(() =>
      captureLog(() => dispatch(["memories", "sync-summaries", sb.memoryMd])),
    );
    assert.throws(() =>
      captureLog(() => dispatch(["memories", "sync-summaries", sb.memoryMd, "--json"])),
    );

    // 2. memories sync-summaries --fix updates the drifted summary
    const syncOut = captureLog(() =>
      dispatch(["memories", "sync-summaries", sb.memoryMd, "--fix"]),
    );
    assert.match(syncOut, /synced/);
    const syncCleanOut = captureLog(() =>
      dispatch(["memories", "sync-summaries", sb.memoryMd]),
    );
    assert.match(syncCleanOut, /match their frontmatter/);
    const syncJsonOut = captureLog(() =>
      dispatch(["memories", "sync-summaries", sb.memoryMd, "--fix", "--json"]),
    );
    assert.ok(JSON.parse(syncJsonOut));

    // 3. memories place and move (human and --json)
    const placeOut = captureLog(() =>
      dispatch(["memories", "place", join(sb.storeDir, "topic-a.md"), "projects", "--store", sb.storeDir]),
    );
    assert.match(placeOut, /Placed topic-a\.md/);
    const moveJsonOut = captureLog(() =>
      dispatch([
        "memories",
        "move",
        join(sb.storeDir, "topic-a.md"),
        "--into",
        "archive",
        "--store",
        sb.storeDir,
        "--json",
      ]),
    );
    assert.equal(JSON.parse(moveJsonOut).targetIndex, "index-archive.md");

    // Missing arg on place throws
    assert.throws(() => dispatch(["memories", "place", "only-one-arg"]));

    // 4. dispatch refresh --store --project --fix
    const refOut = captureLog(() =>
      dispatch(["refresh", "--store", sb.storeDir, "--project", projRoot, "--fix"]),
    );
    assert.match(refOut, /refreshed the PROJECT resolver index/i);

    // Also exercise printRefresh with snapshot + dry-run + backup branches
    const snapPrintOut = captureLog(() =>
      printRefresh({
        ...okResult(projectDest(projRoot)),
        project: projRoot,
        backupPath: `${projectDest(projRoot)}.bak`,
        snapshot: {
          committed: true,
          noChange: false,
          sha: "deadbeef",
          mirrored: true,
          message: "Committed and mirrored",
        },
      }),
    );
    assert.match(snapPrintOut, /Committed and mirrored/);

    const dryPrintOut = captureLog(() =>
      printRefresh({
        ...okResult(projectDest(projRoot)),
        project: projRoot,
        dryRun: true,
        wrote: false,
        snapshot: {
          committed: false,
          noChange: true,
          mirrored: false,
          message: "No change",
        },
      }),
    );
    assert.match(dryPrintOut, /--dry-run/);

    // Exercise human-readable (non-JSON) CLI outputs in commands.ts / report.ts / doctor.ts
    captureLog(() => dispatch(["memories", "index", sb.memoryMd, "--lazy"]));
    captureLog(() => dispatch(["memories", "validate", sb.memoryMd, "--max-lines", "200", "--max-bytes", "30000"]));
    captureLog(() => dispatch(["memories", "stats", sb.memoryMd]));
    captureLog(() => dispatch(["memories", "health", sb.memoryMd]));
    captureLog(() => dispatch(["resolve", "--project", projRoot]));
    captureLog(() => dispatch(["explain", "active-board", "--project", projRoot]));
    captureLog(() => dispatch(["validate", projectDest(projRoot)]));
    captureLog(() => dispatch(["overlaps", projectDest(projRoot)]));
    captureLog(() => dispatch(["budget", projectDest(projRoot)]));

    // 5. dispatch hook session-start & pre-compact (--json) with explicit --store
    const ssJson = captureLog(() =>
      dispatch([
        "hook",
        "session-start",
        "--project",
        projRoot,
        "--store",
        sb.storeDir,
        "--max-lines",
        "50",
        "--max-bytes",
        "5000",
        "--json",
      ]),
    );
    assert.equal(JSON.parse(ssJson).injectedFiles.length, 1);

    const pcJson = captureLog(() =>
      dispatch([
        "hook",
        "pre-compact",
        "--project",
        projRoot,
        "--store",
        sb.storeDir,
        "--stale-after-min",
        "60",
        "--json",
      ]),
    );
    assert.equal(JSON.parse(pcJson).warnings.length, 0);

    // 6. dispatch hook post-write (clean and error)
    dispatch([
      "hook",
      "post-write",
      "--project",
      projRoot,
      "--store",
      sb.storeDir,
      "--file",
      join(sb.storeDir, "BOARD.md"),
    ]);
    assert.equal(process.exitCode ?? 0, 0);

    // 7. Exercise doctor and report human output on scratch fixtures
    const usageJsonl = join(sb.storeDir, "usage.jsonl");
    writeFileSync(
      usageJsonl,
      JSON.stringify({
        ts: "2026-11-08T00:00:00.000Z",
        sessionId: "s1",
        taskHash: "t1",
        entryId: "active-board",
        mode: "lazy",
        score: 0.9,
        reason: "keywords: board",
        tokensEst: 20,
        layer: "project",
      }) + "\n",
      "utf-8",
    );
    captureLog(() => dispatch(["usage", usageJsonl]));
    captureLog(() => dispatch(["dead", projectDest(projRoot), "--usage", usageJsonl]));
    captureLog(() => dispatch(["report", "--index", projectDest(projRoot), "--jsonl", usageJsonl]));
    captureLog(() =>
      dispatch([
        "doctor",
        "--store",
        sb.storeDir,
        "--index",
        projectDest(projRoot),
        "--jsonl",
        usageJsonl,
        "--settings",
        join(sb.storeDir, "missing-settings.json"),
      ]),
    );
  } finally {
    process.exitCode = 0;
    sb.cleanup();
  }
});

test("Q3-4: LOCK_WAIT_MS is at least DEFAULT_GIT_TIMEOUT_MS, and a second post-write waits rather than fails while the first holds the lock for a long git step", async () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const refreshSrc = readFileSync(resolve(here, "..", "..", "src", "refresh.ts"), "utf-8");
    const mWait = refreshSrc.match(/LOCK_WAIT_MS\s*=\s*([0-9_]+|DEFAULT_GIT_TIMEOUT_MS[^\n;]*)/);
    assert.ok(mWait, "LOCK_WAIT_MS must be defined in refresh.ts");
    const modAny = refreshMod as Record<string, unknown>;
    const gitTimeout = typeof modAny.DEFAULT_GIT_TIMEOUT_MS === "number" ? modAny.DEFAULT_GIT_TIMEOUT_MS : 30_000;
    const lockWait = typeof modAny.LOCK_WAIT_MS === "number" ? modAny.LOCK_WAIT_MS : 15_000;
    assert.ok(
      lockWait >= gitTimeout,
      `LOCK_WAIT_MS (${lockWait}) must be >= DEFAULT_GIT_TIMEOUT_MS (${gitTimeout})`,
    );

    // Simulate a first post-write holding the project index lock during a git step,
    // while a second post-write arrives and waits until the lock is released rather than failing.
    const projRoot = join(sb.dir, "concurrent-proj");
    mkdirSync(projRoot, { recursive: true });
    runRefresh({ store: sb.storeDir, project: projRoot });

    const dest = projectDest(projRoot);
    const lockPath = lockFilePathForKey(dest);
    const fd = openSync(lockPath, "wx");
    writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, "utf-8");

    // Release the lock from a child process after 350ms while the parent is blocked in runPostWrite's Atomics.wait loop
    const releaser = spawn(
      process.execPath,
      [
        "-e",
        'setTimeout(() => { try { require("node:fs").unlinkSync(process.argv[1]); } catch {} }, 350);',
        lockPath,
      ],
      { stdio: "ignore" },
    );
    closeSync(fd);

    const t0 = Date.now();
    const res = runPostWrite({
      project: projRoot,
      store: sb.storeDir,
      filePath: join(sb.storeDir, "topic-a.md"),
    });
    const elapsed = Date.now() - t0;
    await new Promise<void>((r) => releaser.on("close", () => r()));

    assert.equal(res.matchedStore, true);
    assert.equal(res.exitCode, 0, "second post-write must wait and succeed (exit 0) after first releases lock");
    assert.ok(elapsed >= 200, `expected second post-write to wait for lock release, elapsed=${elapsed}ms`);
  } finally {
    sb.cleanup();
  }
});

test("Q2-6 / follow-up 1: runRefresh writes <dest>.tmp.<pid> and renameSyncs over <dest>, leaving old global index intact on mid-write crash", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    // 1. Seed initial valid global index
    const first = runRefresh({ store: sb.storeDir, dest: sb.destPath });
    assert.equal(first.wrote, true);
    const initialDestContent = readFileSync(sb.destPath, "utf-8");
    const initialParsed = JSON.parse(initialDestContent);
    assert.equal(initialParsed.entries.length, 1);

    // 2. Verify refresh.ts uses <dest>.tmp.<pid> and renameSync(tmpDest, dest)
    const here = dirname(fileURLToPath(import.meta.url));
    const refreshSrc = readFileSync(resolve(here, "..", "..", "src", "refresh.ts"), "utf-8");
    assert.match(
      refreshSrc,
      /`\$\{dest\}\.tmp\.\$\{process\.pid\}`/,
      "refresh.ts must stage index to `${dest}.tmp.${process.pid}`",
    );
    assert.match(
      refreshSrc,
      /renameSync\(tmpDest,\s*dest\)/,
      "refresh.ts must atomically renameSync(tmpDest, dest)",
    );

    // 3. Simulate a crash mid-write in a child process (after writing truncated bytes to <dest>.tmp.<pid>, before renameSync)
    writeFileSync(
      join(sb.storeDir, "MEMORY.md"),
      readFileSync(join(sb.storeDir, "MEMORY.md"), "utf-8") +
        "- [Topic C](topic-c.md) — Added before crash\n",
      "utf-8",
    );
    writeFileSync(
      join(sb.storeDir, "topic-c.md"),
      `---\nname: Topic C\ndescription: Added before crash\ntype: project\n---\n\nBody of topic C.\n`,
      "utf-8",
    );

    const refreshJsUrl = new URL("../refresh.js", import.meta.url).href;
    const crashScript = [
      'import { createRequire, syncBuiltinESMExports } from "node:module";',
      "const require = createRequire(import.meta.url);",
      'const fs = require("node:fs");',
      "const origWriteFileSync = fs.writeFileSync;",
      "const [targetDest, refreshUrl, targetStore] = process.argv.slice(1);",
      "fs.writeFileSync = function(file, data, options) {",
      '  if (typeof file === "string" && file === `${targetDest}.tmp.${process.pid}`) {',
      "    origWriteFileSync.call(this, file, String(data).slice(0, 24), options);",
      "    process.exit(137);",
      "  }",
      "  return origWriteFileSync.call(this, file, data, options);",
      "};",
      "syncBuiltinESMExports();",
      "const { runRefresh } = await import(refreshUrl);",
      "runRefresh({ store: targetStore, dest: targetDest });",
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", crashScript, sb.destPath, refreshJsUrl, sb.storeDir],
      { encoding: "utf-8" },
    );
    assert.equal(child.status, 137, `expected simulated crash exit 137, got ${child.status}: ${child.stderr}`);

    // The truncated <dest>.tmp.<pid> was written by the crashed child, but <dest> must still be intact!
    const afterCrashContent = readFileSync(sb.destPath, "utf-8");
    assert.equal(afterCrashContent, initialDestContent, "old global index must be 100% intact after mid-write crash");
    assert.doesNotThrow(() => JSON.parse(afterCrashContent), "old global index must still be valid JSON");
  } finally {
    sb.cleanup();
  }
});

test("idSource resolution (CLI): refresh and memories commands honor idSource defaults (global=title, --project=name), per-store config, --id-source override, and explicit frontmatter id:", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "proj-ruling-b");
    mkdirSync(projRoot, { recursive: true });

    // Topic 1: frontmatter `name:` without explicit `id:`, bullet title differs from frontmatter `name:`
    writeFileSync(
      join(sb.storeDir, "user_profile.md"),
      [
        "---",
        "name: Ada User Profile",
        "description: User profile and preferences",
        "---",
        "# User Profile",
        "",
      ].join("\n"),
      "utf-8",
    );

    // Topic 2: explicit frontmatter `id:`
    writeFileSync(
      join(sb.storeDir, "ollama-sizing.md"),
      [
        "---",
        "id: ollama-model-sizing",
        "name: Ollama Local Model Sizing Reference",
        "description: Sizing reference",
        "---",
        "# Ollama Sizing",
        "",
      ].join("\n"),
      "utf-8",
    );

    writeFileSync(
      sb.memoryMd,
      [
        "# Memory",
        "- [Ada](user_profile.md) — User profile",
        "- [Ollama Bullet](ollama-sizing.md) — Sizing reference",
        "",
      ].join("\n"),
      "utf-8",
    );

    // 1. Default global/--dest refresh -> idSource: "title" ("ada"), explicit id: wins ("ollama-model-sizing")
    runRefresh({ store: sb.storeDir, dest: sb.destPath });
    const globalWritten = JSON.parse(readFileSync(sb.destPath, "utf-8"));
    assert.deepEqual(
      globalWritten.entries.map((e: { id: string }) => e.id),
      ["ada", "ollama-model-sizing"],
    );

    // 2. Default --project refresh -> idSource: "name" ("ada-user-profile"), explicit id: still wins ("ollama-model-sizing")
    runRefresh({ store: sb.storeDir, project: projRoot });
    const projWritten = JSON.parse(readFileSync(projectDest(projRoot), "utf-8"));
    assert.deepEqual(
      projWritten.entries.map((e: { id: string }) => e.id),
      ["ada-user-profile", "ollama-model-sizing"],
    );

    // 3. CLI flag `--id-source` on `refresh` and `memories index` beats store `.loadout.json` setting
    writeFileSync(join(sb.storeDir, ".loadout.json"), JSON.stringify({ idSource: "name" }), "utf-8");

    // Store config says "name", so global refresh without flag uses "name"
    dispatch(["refresh", "--store", sb.storeDir, "--dest", sb.destPath]);
    const cfgNameWritten = JSON.parse(readFileSync(sb.destPath, "utf-8"));
    assert.equal(cfgNameWritten.entries[0].id, "ada-user-profile");

    // CLI flag `--id-source title` beats store config `"name"` on `refresh`
    captureLog(() =>
      dispatch(["refresh", "--store", sb.storeDir, "--dest", sb.destPath, "--id-source", "title"]),
    );
    const flagTitleWritten = JSON.parse(readFileSync(sb.destPath, "utf-8"));
    assert.equal(flagTitleWritten.entries[0].id, "ada");

    // CLI flag `--id-source title` on `memories index` and `memories validate` beats store config `"name"`
    const memIdxJson = captureLog(() =>
      dispatch(["memories", "index", sb.memoryMd, "--id-source", "title", "--json"]),
    );
    assert.equal(JSON.parse(memIdxJson).index.entries[0].id, "ada");
    assert.equal(JSON.parse(memIdxJson).index.entries[1].id, "ollama-model-sizing");

    const memValJson = captureLog(() =>
      dispatch(["memories", "validate", sb.memoryMd, "--id-source", "name", "--json"]),
    );
    assert.equal(JSON.parse(memValJson).valid, true);

    // Invalid --id-source throws INVALID_FLAG_VALUE
    assert.throws(
      () => dispatch(["memories", "index", sb.memoryMd, "--id-source", "bogus"]),
      (err: unknown) => (err as { code?: string }).code === "INVALID_FLAG_VALUE",
    );
  } finally {
    sb.cleanup();
  }
});

test("Issue #18: memories index/validate/stats on a project store (MEMORY.md linking index-*.md) auto-default to idSource='name', matching refresh --project ids, while explicit --id-source/.loadout.json/frontmatter overrides still win", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "proj-issue18");
    mkdirSync(projRoot, { recursive: true });

    // Topic carries frontmatter `name:` but NO explicit `id:`, so the resolved idSource
    // actually changes the derived id ("ada" vs "ada-user-profile").
    writeFileSync(
      join(sb.storeDir, "user_profile.md"),
      [
        "---",
        "name: Ada User Profile",
        "description: User profile and preferences",
        "---",
        "# User Profile",
        "",
      ].join("\n"),
      "utf-8",
    );
    // MEMORY.md links a sub-index (index-*.md) — the #18 signal that this is a
    // project/sub-indexed store, even though NOTHING here passes --project.
    writeFileSync(
      join(sb.storeDir, "index-projects.md"),
      "# Projects\n- [Ada](user_profile.md) — User profile\n",
      "utf-8",
    );
    writeFileSync(
      sb.memoryMd,
      "# Memory\n- [Projects](index-projects.md) — Projects sub-index\n",
      "utf-8",
    );

    // 0. Cross-check: `refresh --project` against this exact store resolves idSource='name'.
    const projRes = runRefresh({ store: sb.storeDir, project: projRoot });
    const projWritten = JSON.parse(readFileSync(projRes.dest, "utf-8"));
    assert.deepEqual(
      projWritten.entries.map((e: { id: string }) => e.id),
      ["ada-user-profile"],
    );

    // 1. `memories index` run directly against the SAME store (there is no --project flag on
    // this command) must auto-detect the linked sub-index and resolve the SAME "name" id —
    // before the #18 fix this defaulted to "title" ("ada"), mismatching refresh --project.
    const idxJson = JSON.parse(
      captureLog(() => dispatch(["memories", "index", sb.memoryMd, "--json"])),
    );
    assert.equal(idxJson.index.entries[0].id, "ada-user-profile");

    // 2. `memories stats` builds its index the same way and reports the matching id.
    const statsJson = JSON.parse(
      captureLog(() => dispatch(["memories", "stats", sb.memoryMd, "--json"])),
    );
    assert.ok(statsJson.topEntries.some((e: { id: string }) => e.id === "ada-user-profile"));

    // 3. `memories validate` also resolves "name" internally: forcing a stale summary (that would
    // report via entryId) confirms the ID used is the "name" id, not the "title" id.
    writeFileSync(
      join(sb.storeDir, "index-projects.md"),
      "# Projects\n- [Ada](user_profile.md) — Stale bullet text that no longer matches frontmatter\n",
      "utf-8",
    );
    const valJson = JSON.parse(
      captureLog(() => dispatch(["memories", "validate", sb.memoryMd, "--json"])),
    );
    const staleIssue = valJson.issues.find((i: { code: string }) => i.code === "STALE_INDEX_SUMMARY");
    assert.ok(staleIssue, "expected a STALE_INDEX_SUMMARY warning");
    assert.equal(staleIssue.entryId, "ada-user-profile");
    // restore the clean bullet for the remaining assertions
    writeFileSync(
      join(sb.storeDir, "index-projects.md"),
      "# Projects\n- [Ada](user_profile.md) — User profile\n",
      "utf-8",
    );

    // 4. Explicit `--id-source title` still overrides auto-detection back to "title".
    const idxTitleJson = JSON.parse(
      captureLog(() => dispatch(["memories", "index", sb.memoryMd, "--id-source", "title", "--json"])),
    );
    assert.equal(idxTitleJson.index.entries[0].id, "ada");

    // 5. `.loadout.json` idSource: "title" also overrides auto-detection back to "title".
    writeFileSync(join(sb.storeDir, ".loadout.json"), JSON.stringify({ idSource: "title" }), "utf-8");
    const idxCfgTitleJson = JSON.parse(
      captureLog(() => dispatch(["memories", "index", sb.memoryMd, "--json"])),
    );
    assert.equal(idxCfgTitleJson.index.entries[0].id, "ada");
    unlinkSync(join(sb.storeDir, ".loadout.json"));

    // 6. MEMORY.md frontmatter `id_source: title` also overrides auto-detection back to "title".
    writeFileSync(
      sb.memoryMd,
      [
        "---",
        "metadata:",
        "  id_source: title",
        "---",
        "# Memory",
        "- [Projects](index-projects.md) — Projects sub-index",
        "",
      ].join("\n"),
      "utf-8",
    );
    const idxFmTitleJson = JSON.parse(
      captureLog(() => dispatch(["memories", "index", sb.memoryMd, "--json"])),
    );
    assert.equal(idxFmTitleJson.index.entries[0].id, "ada");
  } finally {
    sb.cleanup();
  }
});

test("Issue #25 Item 5: refresh --project without --store uses profiles.json store or refuses with PROJECT_STORE_REQUIRED; checks source_store on refresh; and preserves .bak across stores on the exact two-run sequence", () => {
  const sbA = makeRefreshSandbox({ valid: true });
  const sbB = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sbA.dir, "release-proj");
    mkdirSync(projRoot, { recursive: true });
    const profilesFile = join(sbA.dir, "profiles.json");

    // Give store B a distinct second entry so we can distinguish store A vs store B indexes
    writeFileSync(
      join(sbB.storeDir, "beta-topic.md"),
      "---\nid: beta-topic\nkeywords: [beta, wrong, store]\npatterns: []\npriority: domain\n---\n# Beta Topic\n",
      "utf-8",
    );
    writeFileSync(
      sbB.memoryMd,
      "# MEMORY\n\n## Topics\n\n- Alpha Topic — a scratch topic → `alpha-topic.md`\n- Beta Topic — second topic in store B → `beta-topic.md`\n",
      "utf-8",
    );

    // 1. With --project and no --store, when project is NOT in profiles.json -> refuses with PROJECT_STORE_REQUIRED (exit 2)
    writeFileSync(profilesFile, JSON.stringify({ profiles: {} }), "utf-8");
    assert.throws(
      () => runRefresh({ project: projRoot, profilesPath: profilesFile }),
      (err: unknown) => {
        assert.ok(err instanceof RefreshError);
        assert.equal(err.code, "PROJECT_STORE_REQUIRED");
        assert.equal(err.exitCode, 2);
        return true;
      },
    );

    // 2. With --project and no --store, when project IS recorded in profiles.json -> uses that store and writes source_store into index
    writeFileSync(
      profilesFile,
      JSON.stringify({
        profiles: {
          [projRoot]: { profile: "release", store: sbA.storeDir },
        },
      }),
      "utf-8",
    );
    const rInitial = runRefresh({ project: projRoot, profilesPath: profilesFile });
    assert.equal(rInitial.wrote, true);
    assert.equal(rInitial.store, resolve(sbA.storeDir));
    const dest = projectDest(projRoot);
    const initialIdx = JSON.parse(readFileSync(dest, "utf-8"));
    assert.equal(initialIdx.source_store, resolve(sbA.storeDir));
    assert.equal(initialIdx.entries.length, 1);

    // 3. Running refresh against the same dest with a different store (sbB) refuses with STORE_MISMATCH by default
    assert.throws(
      () => runRefresh({ project: projRoot, store: sbB.storeDir }),
      (err: unknown) => {
        assert.ok(err instanceof RefreshError);
        assert.equal(err.code, "STORE_MISMATCH");
        assert.equal(err.exitCode, 2);
        return true;
      },
    );

    // 4. Exact two-run sequence that previously lost .bak:
    //    Suppose store B overwrites dest (with allowStoreChange: true) -> backs up store A's index to <dest>.bak.
    //    Then store B runs a SECOND time -> must NOT overwrite <dest>.bak (which holds store A's index);
    //    it keeps <dest>.bak untouched (still store A) and writes store B's backup to <dest>.<hash>.bak!
    const run1WrongStore = runRefresh({
      project: projRoot,
      store: sbB.storeDir,
      allowStoreChange: true,
    });
    assert.equal(run1WrongStore.backupPath, `${dest}.bak`);
    const bakAfterRun1 = JSON.parse(readFileSync(`${dest}.bak`, "utf-8"));
    assert.equal(bakAfterRun1.source_store, resolve(sbA.storeDir));
    assert.equal(bakAfterRun1.entries.length, 1, ".bak after run 1 holds store A's 1-entry index");

    const run2WrongStore = runRefresh({
      project: projRoot,
      store: sbB.storeDir,
      allowStoreChange: true,
    });
    assert.notEqual(
      run2WrongStore.backupPath,
      `${dest}.bak`,
      "Second run from store B must not overwrite <dest>.bak from store A",
    );
    assert.ok(run2WrongStore.backupPath && existsSync(run2WrongStore.backupPath));

    // Verify <dest>.bak STILL holds store A's 1-entry index, and the secondary backup holds store B's 2-entry index
    const bakAfterRun2 = JSON.parse(readFileSync(`${dest}.bak`, "utf-8"));
    assert.equal(
      bakAfterRun2.source_store,
      resolve(sbA.storeDir),
      "<dest>.bak must still preserve store A's index after store B runs twice",
    );
    assert.equal(bakAfterRun2.entries.length, 1);

    const secondBak = JSON.parse(readFileSync(run2WrongStore.backupPath!, "utf-8"));
    assert.equal(secondBak.source_store, resolve(sbB.storeDir));
    assert.equal(secondBak.entries.length, 2);

    // 5. Also verify CLI dispatch(["refresh", ...]) with --profiles and --allow-store-change
    dispatch([
      "refresh",
      "--project",
      projRoot,
      "--profiles",
      profilesFile,
      "--allow-store-change",
    ]);
    const restoredIdx = JSON.parse(readFileSync(dest, "utf-8"));
    assert.equal(restoredIdx.source_store, resolve(sbA.storeDir));
  } finally {
    sbA.cleanup();
    sbB.cleanup();
  }
});

test("FIX-2 Item 1: global refresh refuses with DEFAULT_STORE_REQUIRED when unconfigured, resolves defaultStore from profiles.json across any cwd, and enforces --store > AI_LOADOUT_STORE > defaultStore", () => {
  const sbDefault = makeRefreshSandbox({ valid: true });
  const sbEnv = makeRefreshSandbox({ valid: true });
  const sbFlag = makeRefreshSandbox({ valid: true });
  const sbDecoyCwd = makeRefreshSandbox({ valid: true });
  const prevCwd = process.cwd();
  const prevEnvStore = process.env.AI_LOADOUT_STORE;
  const prevEnvProfiles = process.env.AI_LOADOUT_PROFILES_PATH;

  try {
    const emptyProfiles = join(sbDefault.dir, "empty-profiles.json");
    writeFileSync(emptyProfiles, JSON.stringify({}), "utf-8");

    const scratchDest = join(sbDefault.dir, "out", "global-index.json");
    delete process.env.AI_LOADOUT_STORE;
    delete process.env.AI_LOADOUT_PROFILES_PATH;

    // 1. With neither --store, AI_LOADOUT_STORE, nor defaultStore configured: refuses & writes nothing
    assert.throws(
      () => runRefresh({ dest: scratchDest, profilesPath: emptyProfiles }),
      (err: unknown) =>
        err instanceof RefreshError &&
        err.code === "DEFAULT_STORE_REQUIRED" &&
        err.exitCode === 2 &&
        typeof err.hint === "string" &&
        err.hint.includes("--store") &&
        err.hint.includes("AI_LOADOUT_STORE") &&
        err.hint.includes("defaultStore"),
    );
    assert.equal(existsSync(scratchDest), false);

    // 2. With defaultStore in profiles.json: resolves identically from two different cwds (even a decoy dir with MEMORY.md)
    const profilesWithDefault = join(sbDefault.dir, "profiles.json");
    writeFileSync(
      profilesWithDefault,
      JSON.stringify({ defaultStore: sbDefault.storeDir }, null, 2),
      "utf-8",
    );

    process.chdir(sbDecoyCwd.storeDir);
    const resFromCwd1 = runRefresh({
      dest: scratchDest,
      profilesPath: profilesWithDefault,
      dryRun: true,
    });
    assert.equal(resFromCwd1.store, resolve(sbDefault.storeDir));
    assert.equal(resFromCwd1.wrote, false);

    process.chdir(sbEnv.dir);
    const resFromCwd2 = runRefresh({
      dest: scratchDest,
      profilesPath: profilesWithDefault,
      dryRun: true,
    });
    assert.equal(resFromCwd2.store, resolve(sbDefault.storeDir));
    assert.equal(resFromCwd2.wrote, false);

    // 3. Precedence: AI_LOADOUT_STORE overrides profiles.json defaultStore
    process.env.AI_LOADOUT_STORE = sbEnv.storeDir;
    const resEnvWins = runRefresh({
      dest: scratchDest,
      profilesPath: profilesWithDefault,
      dryRun: true,
    });
    assert.equal(resEnvWins.store, resolve(sbEnv.storeDir));

    // 4. Precedence: --store overrides both AI_LOADOUT_STORE and profiles.json defaultStore
    const resFlagWins = runRefresh({
      store: sbFlag.storeDir,
      dest: scratchDest,
      profilesPath: profilesWithDefault,
      dryRun: true,
    });
    assert.equal(resFlagWins.store, resolve(sbFlag.storeDir));
  } finally {
    process.chdir(prevCwd);
    if (prevEnvStore === undefined) delete process.env.AI_LOADOUT_STORE;
    else process.env.AI_LOADOUT_STORE = prevEnvStore;
    if (prevEnvProfiles === undefined) delete process.env.AI_LOADOUT_PROFILES_PATH;
    else process.env.AI_LOADOUT_PROFILES_PATH = prevEnvProfiles;
    sbDefault.cleanup();
    sbEnv.cleanup();
    sbFlag.cleanup();
    sbDecoyCwd.cleanup();
  }
});

// ── Issue #16: residual lock and .bak compensator gaps ─────────────────────

test("withFileLock (#16a): accepts multiple keys and de-dupes identical resolved paths so a repeated key cannot self-deadlock", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const keyA = join(sb.dir, "lock-target-a");
    const keyB = join(sb.dir, "lock-target-b");

    // Repeating keyA twice must NOT try to acquire the same lock file twice
    // in one call (which would deadlock against itself, since the SAME
    // process already holds it and nothing else will ever release it).
    const value = withFileLock([keyB, keyA, keyA, keyB], () => {
      assert.ok(existsSync(lockFilePathForKey(keyA)), "keyA lock must be held");
      assert.ok(existsSync(lockFilePathForKey(keyB)), "keyB lock must be held");
      return 123;
    });
    assert.equal(value, 123);
    assert.equal(existsSync(lockFilePathForKey(keyA)), false, "keyA lock released after");
    assert.equal(existsSync(lockFilePathForKey(keyB)), false, "keyB lock released after");
  } finally {
    sb.cleanup();
  }
});

test("withFileLock (#16a): a single string key still works exactly as before", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const key = join(sb.dir, "single-lock-target");
    const value = withFileLock(key, () => {
      assert.ok(existsSync(lockFilePathForKey(key)));
      return "ok";
    });
    assert.equal(value, "ok");
    assert.equal(existsSync(lockFilePathForKey(key)), false);
  } finally {
    sb.cleanup();
  }
});

test("runRefresh --fix (#16a): also locks `store`, so a concurrent holder of the store's lock blocks the run until released", async () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    // Seed topic-a-like frontmatter description so --fix has something to sync.
    writeFileSync(
      join(sb.storeDir, "alpha-topic.md"),
      [
        "---",
        "id: alpha-topic",
        "keywords: [alpha, scratch, refresh]",
        "patterns: []",
        "priority: domain",
        "description: Authoritative alpha description",
        "triggers:",
        "  task: true",
        "  plan: true",
        "  edit: false",
        "---",
        "",
        "# Alpha Topic",
        "",
        "A scratch topic for refresh tests.",
      ].join("\n"),
      "utf-8",
    );

    const storeLockPath = lockFilePathForKey(sb.storeDir);
    const fd = openSync(storeLockPath, "wx");
    writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, "utf-8");
    closeSync(fd);

    const releaser = spawn(
      process.execPath,
      [
        "-e",
        'setTimeout(() => { try { require("node:fs").unlinkSync(process.argv[1]); } catch {} }, 300);',
        storeLockPath,
      ],
      { stdio: "ignore" },
    );

    const t0 = Date.now();
    const result = runRefresh({ store: sb.storeDir, dest: sb.destPath, fixSummaries: true });
    const elapsed = Date.now() - t0;
    await new Promise<void>((r) => releaser.on("close", () => r()));

    assert.equal(result.wrote, true);
    assert.ok(
      elapsed >= 200,
      `expected runRefresh --fix to wait for the store lock before proceeding, elapsed=${elapsed}ms`,
    );
  } finally {
    sb.cleanup();
  }
});

test("runRefresh --snapshot-repo (#16a): also locks the snapshot repo, so a concurrent holder of its lock blocks the run until released", async () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const snapDir = join(sb.dir, "snap-repo-lock-test");
    mkdirSync(snapDir, { recursive: true });

    const snapLockPath = lockFilePathForKey(snapDir);
    const fd = openSync(snapLockPath, "wx");
    writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, "utf-8");
    closeSync(fd);

    const releaser = spawn(
      process.execPath,
      [
        "-e",
        'setTimeout(() => { try { require("node:fs").unlinkSync(process.argv[1]); } catch {} }, 300);',
        snapLockPath,
      ],
      { stdio: "ignore" },
    );

    const t0 = Date.now();
    const result = runRefresh({ store: sb.storeDir, dest: sb.destPath, snapshotRepo: snapDir });
    const elapsed = Date.now() - t0;
    await new Promise<void>((r) => releaser.on("close", () => r()));

    assert.equal(result.wrote, true);
    assert.ok(
      elapsed >= 200,
      `expected runRefresh --snapshot-repo to wait for the snapshot repo's lock before proceeding, elapsed=${elapsed}ms`,
    );
  } finally {
    sb.cleanup();
  }
});

test("withFileLock (#16d): EPERM/EBUSY during stale-lock eviction is treated as still-held (not a crash) — keeps retrying until the obstruction clears", async () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const key = join(sb.dir, "eperm-lock-target");
    const lockPath = lockFilePathForKey(key);
    // A DIRECTORY at the lock path: unlinkSync() on a non-empty-dir-shaped
    // path reliably throws EPERM on Windows — a real OS-level error, not a
    // mock — giving withFileLock's stale-eviction attempt something genuine
    // to fail on every retry until it's removed.
    try {
      rmSync(lockPath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    mkdirSync(lockPath);
    const staleTime = new Date(Date.now() - 2 * LOCK_STALE_MS);
    utimesSync(lockPath, staleTime, staleTime);

    // After a few EPERM-and-retry cycles, remove the obstruction from a
    // separate process — simulating the stale lock finally clearing — so the
    // real retry path is exercised without waiting out the full LOCK_WAIT_MS.
    const remover = spawn(
      process.execPath,
      [
        "-e",
        'setTimeout(() => { try { require("node:fs").rmSync(process.argv[1], { recursive: true, force: true }); } catch {} }, 300);',
        lockPath,
      ],
      { stdio: "ignore" },
    );

    const t0 = Date.now();
    const value = withFileLock(key, () => 99);
    const elapsed = Date.now() - t0;
    await new Promise<void>((r) => remover.on("close", () => r()));

    assert.equal(value, 99);
    assert.ok(
      elapsed >= 200,
      `expected withFileLock to retry past the EPERM obstruction rather than crash or hang indefinitely, elapsed=${elapsed}ms`,
    );
    assert.equal(existsSync(lockPath), false, "lock released/cleaned up after the critical section");
  } finally {
    sb.cleanup();
  }
});

test("runRefresh (#16b): restores <dest>.bak over dest when runSnapshotAndMirror throws AFTER dest was already written", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    // 1. Seed an existing dest so the next run creates a real `.bak` compensator.
    const first = runRefresh({ store: sb.storeDir, dest: sb.destPath });
    assert.equal(first.wrote, true);
    const originalDestContent = readFileSync(sb.destPath, "utf-8");

    // 2. A snapshot repo that WILL commit (so dest's write + backup already
    //    happened) but a mirror whose parent directory does not exist, so the
    //    git step throws AFTER dest was rewritten.
    const snapDir = join(sb.dir, "snap-16b");
    const badMirror = join(sb.dir, "does-not-exist-parent-16b", "mirror.git");

    assert.throws(
      () =>
        runRefresh({
          store: sb.storeDir,
          dest: sb.destPath,
          snapshotRepo: snapDir,
          mirrorRepo: badMirror,
        }),
      (err: unknown) => {
        assert.ok(err instanceof RefreshError);
        assert.equal(err.exitCode, 1);
        return true;
      },
    );

    // 3. dest must be restored to the ORIGINAL (pre-this-run) content, not
    //    left as the half-applied new write the failed snapshot step followed.
    const restoredDestContent = readFileSync(sb.destPath, "utf-8");
    assert.equal(restoredDestContent, originalDestContent);
    assert.ok(existsSync(`${sb.destPath}.bak`), "the .bak compensator file itself is left in place (undo discipline)");
  } finally {
    sb.cleanup();
  }
});

test("runPostWrite (#16c): falls back to <indexPath>.bak to probe `source` when the primary project index is corrupt JSON", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "proj-16c");
    const inRepoStore = join(projRoot, "memory");
    mkdirSync(inRepoStore, { recursive: true });
    writeFileSync(
      join(inRepoStore, "alpha-topic.md"),
      readFileSync(join(sb.storeDir, "alpha-topic.md"), "utf-8"),
      "utf-8",
    );
    writeFileSync(
      join(inRepoStore, "MEMORY.md"),
      readFileSync(sb.memoryMd, "utf-8"),
      "utf-8",
    );

    // 1. A real refresh writes a valid project index + leaves NO .bak (first write).
    const first = runRefresh({ store: inRepoStore, project: projRoot });
    assert.equal(first.wrote, true);
    const indexPath = projectDest(projRoot);

    // 2. A second refresh (content differs via `generated` timestamp) creates
    //    the `.bak` compensator with the FIRST run's valid content.
    const second = runRefresh({ store: inRepoStore, project: projRoot });
    assert.equal(second.wrote, true);
    assert.ok(second.backupPath && existsSync(second.backupPath));

    // 3. Corrupt the PRIMARY index in place (simulating a crash mid-write);
    //    the .bak (from step 2) stays a valid, parseable index.
    writeFileSync(indexPath, "{ not json", "utf-8");

    // 4. post-write for a file inside the in-repo store must still match the store —
    //    by falling back to `<indexPath>.bak` to recover `source` — rather
    //    than silently treating the edit as outside any known store.
    const res = runPostWrite({
      project: projRoot,
      filePath: join(inRepoStore, "alpha-topic.md"),
    });
    assert.equal(res.matchedStore, true, "must fall back to <indexPath>.bak to resolve the store and match");
  } finally {
    sb.cleanup();
  }
});

test("2e03181b: runRefresh reads each topic file and parses its frontmatter at most once", async () => {
  const { mock } = await import("node:test");
  const fsMod = await import("node:fs");
  const { frontmatterHooks } = await import("@mcptoolshop/claude-memories");
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const betaPath = join(sb.storeDir, "beta-topic.md");
    writeFileSync(
      betaPath,
      [
        "---",
        "id: beta-topic",
        "keywords: [beta, refresh]",
        "priority: domain",
        "---",
        "# Beta Topic",
        "Body.",
        "",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      sb.memoryMd,
      "# MEMORY\n- Alpha Topic — a scratch topic → `alpha-topic.md`\n- Beta Topic — second topic → `beta-topic.md`\n",
      "utf-8",
    );

    const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    const readCounts = new Map<string, number>();
    const parseCounts = new Map<string, number>();
    const origRead = fsMod.default.readFileSync.bind(fsMod.default);
    const readSpy = mock.method(
      fsMod.default,
      "readFileSync",
      (...args: Parameters<typeof fsMod.default.readFileSync>) => {
        if (typeof args[0] === "string") {
          const k = norm(args[0]);
          readCounts.set(k, (readCounts.get(k) ?? 0) + 1);
        }
        return origRead(...args);
      },
    );
    const origParse = frontmatterHooks.parseFrontmatter;
    const parseSpy = mock.method(frontmatterHooks, "parseFrontmatter", (content: string) => {
      const tag = content.includes("# MEMORY")
        ? "memory"
        : content.includes("id: alpha-topic")
          ? "alpha"
          : content.includes("id: beta-topic")
            ? "beta"
            : "other";
      parseCounts.set(tag, (parseCounts.get(tag) ?? 0) + 1);
      return origParse(content);
    });
    try {
      const res = runRefresh({ store: sb.storeDir, dest: sb.destPath });
      assert.equal(res.wrote, true);
      assert.equal(res.entryCount, 2);
      assert.equal(readCounts.get(norm(join(sb.storeDir, "alpha-topic.md"))), 1);
      assert.equal(readCounts.get(norm(betaPath)), 1);
      assert.equal(readCounts.get(norm(sb.memoryMd)), 1);
      assert.equal(parseCounts.get("memory"), 1);
      assert.equal(parseCounts.get("alpha"), 1);
      assert.equal(parseCounts.get("beta"), 1);
    } finally {
      readSpy.mock.restore();
      parseSpy.mock.restore();
    }
  } finally {
    sb.cleanup();
  }
});

test("b741ab02: corrupt project index recovers hashed .<hash>.bak backup and fails closed (exit 2) when unrecoverable", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "proj-b741");
    const inRepoStore = join(projRoot, "memory");
    mkdirSync(inRepoStore, { recursive: true });
    writeFileSync(
      join(inRepoStore, "alpha-topic.md"),
      readFileSync(join(sb.storeDir, "alpha-topic.md"), "utf-8"),
      "utf-8",
    );
    writeFileSync(join(inRepoStore, "MEMORY.md"), readFileSync(sb.memoryMd, "utf-8"), "utf-8");

    const first = runRefresh({ store: inRepoStore, project: projRoot });
    assert.equal(first.wrote, true);
    const indexPath = projectDest(projRoot);
    const validIndexJson = readFileSync(indexPath, "utf-8");

    // 1. Corrupt primary index with ONLY a hashed .<hash>.bak present -> recovers & matches
    writeFileSync(`${indexPath}.deadbeef.bak`, validIndexJson, "utf-8");
    writeFileSync(indexPath, "{ broken json", "utf-8");
    const recovered = runPostWrite({
      project: projRoot,
      filePath: join(inRepoStore, "alpha-topic.md"),
    });
    assert.equal(recovered.matchedStore, true);
    assert.equal(recovered.exitCode, 0);

    // 2. Corrupt primary index with NO backup at all -> fails closed with exitCode 2 + diagnostic stderr
    const projNoBak = join(sb.dir, "proj-nobak");
    mkdirSync(join(projNoBak, ".claude", "loadout"), { recursive: true });
    writeFileSync(projectDest(projNoBak), "{ not json", "utf-8");
    const failNoBak = runPostWrite({
      project: projNoBak,
      filePath: join(projNoBak, "README.md"),
    });
    assert.equal(failNoBak.exitCode, 2);
    assert.match(failNoBak.stderr, /\[loadout-os post-write\].*corrupt/i);

    // 3. Corrupt primary index AND corrupt default .bak -> fails closed with exitCode 2
    writeFileSync(`${projectDest(projNoBak)}.bak`, "{ also broken", "utf-8");
    const failBadBak = runPostWrite({
      project: projNoBak,
      filePath: join(projNoBak, "README.md"),
    });
    assert.equal(failBadBak.exitCode, 2);
    assert.match(failBadBak.stderr, /loadout-os refresh/i);

    // 4. Explicit --store repairs a corrupt index cleanly
    const repairStore = join(projNoBak, "memory");
    mkdirSync(repairStore, { recursive: true });
    writeFileSync(
      join(repairStore, "alpha-topic.md"),
      readFileSync(join(sb.storeDir, "alpha-topic.md"), "utf-8"),
      "utf-8",
    );
    writeFileSync(join(repairStore, "MEMORY.md"), readFileSync(sb.memoryMd, "utf-8"), "utf-8");
    const repaired = runPostWrite({
      project: projNoBak,
      store: repairStore,
      filePath: join(repairStore, "alpha-topic.md"),
    });
    assert.equal(repaired.matchedStore, true);
    assert.equal(repaired.exitCode, 0);
  } finally {
    sb.cleanup();
  }
});

test("903a453c: unchanged snapshot/mirror skips copyFileSync and fixSummaries reads/parses each topic once", async () => {
  const { mock } = await import("node:test");
  const fsMod = await import("node:fs");
  const { frontmatterHooks } = await import("@mcptoolshop/claude-memories");
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const projRoot = join(sb.dir, "proj-903");
    const snapDir = join(sb.dir, "snap-903");
    const mirrorDir = join(sb.dir, "mirror-903.git");

    // 1. First snapshot + mirror run populates snapshotRepo and bare mirror
    const r1 = runRefresh({
      store: sb.storeDir,
      project: projRoot,
      snapshotRepo: snapDir,
      mirrorRepo: mirrorDir,
    });
    assert.equal(r1.snapshot?.committed, true);
    assert.equal(r1.snapshot?.mirrored, true);

    // 2. Unchanged second run must skip copyFileSync into snapDir while returning mirrored: true
    let snapCopies = 0;
    const origCopy = fsMod.default.copyFileSync.bind(fsMod.default);
    const copySpy = mock.method(
      fsMod.default,
      "copyFileSync",
      (...args: Parameters<typeof fsMod.default.copyFileSync>) => {
        if (typeof args[1] === "string" && resolve(args[1]).startsWith(resolve(snapDir))) {
          snapCopies++;
        }
        return origCopy(...args);
      },
    );
    try {
      const r2 = runRefresh({
        store: sb.storeDir,
        project: projRoot,
        snapshotRepo: snapDir,
        mirrorRepo: mirrorDir,
      });
      assert.equal(r2.snapshot?.committed, false);
      assert.equal(r2.snapshot?.noChange, true);
      assert.equal(r2.snapshot?.mirrored, true);
      assert.equal(snapCopies, 0, "Unchanged snapshot run must skip copyFileSync");
    } finally {
      copySpy.mock.restore();
    }

    // 3. runRefresh with fixSummaries: true reads and parses each topic file only once
    const topicPath = join(sb.storeDir, "alpha-topic.md");
    writeFileSync(
      topicPath,
      "---\nid: alpha-topic\ndescription: Canonical updated description\nkeywords: [alpha]\npriority: domain\n---\n# Alpha\nBody.\n",
      "utf-8",
    );
    writeFileSync(
      sb.memoryMd,
      "# MEMORY\n- [Alpha Topic](alpha-topic.md) — Stale description\n",
      "utf-8",
    );

    const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    let topicReads = 0;
    let topicParses = 0;
    const origRead = fsMod.default.readFileSync.bind(fsMod.default);
    const readSpy = mock.method(
      fsMod.default,
      "readFileSync",
      (...args: Parameters<typeof fsMod.default.readFileSync>) => {
        if (typeof args[0] === "string" && norm(args[0]) === norm(topicPath)) {
          topicReads++;
        }
        return origRead(...args);
      },
    );
    const origParse = frontmatterHooks.parseFrontmatter;
    const parseSpy = mock.method(frontmatterHooks, "parseFrontmatter", (content: string) => {
      if (content.includes("id: alpha-topic")) {
        topicParses++;
      }
      return origParse(content);
    });
    try {
      const rFix = runRefresh({
        store: sb.storeDir,
        dest: sb.destPath,
        fixSummaries: true,
      });
      assert.equal(rFix.wrote, true);
      assert.equal(topicReads, 1, `Expected 1 read of topic file during fixSummaries refresh, got ${topicReads}`);
      assert.equal(topicParses, 1, `Expected 1 frontmatter parse of topic file during fixSummaries refresh, got ${topicParses}`);
    } finally {
      readSpy.mock.restore();
      parseSpy.mock.restore();
    }
  } finally {
    sb.cleanup();
  }
});

test("2e134b29: runSnapshotAndMirror skips symlinked store .md files and refuses destination symlinks in snapshotRepo", async () => {
  const { symlinkSync } = await import("node:fs");
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const outsideDir = join(sb.dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outsideSecret = join(outsideDir, "secret.md");
    const outsideVictim = join(outsideDir, "victim.md");
    writeFileSync(outsideSecret, "TOP-SECRET-HOST-FILE\n", "utf-8");
    writeFileSync(outsideVictim, "ORIGINAL-VICTIM-CONTENT\n", "utf-8");

    const snapDir = join(sb.dir, "snap-sym");
    mkdirSync(snapDir, { recursive: true });

    let fileSymlinksSupported = true;
    try {
      symlinkSync(outsideSecret, join(sb.storeDir, "leaked.md"), "file");
    } catch (err) {
      if (err && ((err as NodeJS.ErrnoException).code === "EPERM" || (err as NodeJS.ErrnoException).code === "EACCES")) {
        fileSymlinksSupported = false;
      } else {
        throw err;
      }
    }

    if (fileSymlinksSupported) {
      // Source symlink pointing outside storeDir MUST NOT be copied into snapshotRepo
      const snap = runSnapshotAndMirror({ storeDir: sb.storeDir, snapshotRepo: snapDir });
      assert.equal(snap.committed, true);
      assert.equal(existsSync(join(snapDir, "leaked.md")), false, "Symlinked store file must not be copied");

      // Destination symlink in snapshotRepo pointing outside MUST be rejected and NOT overwrite victim
      const victimLinkPath = join(snapDir, "MEMORY.md");
      rmSync(victimLinkPath, { force: true });
      symlinkSync(outsideVictim, victimLinkPath, "file");
      assert.throws(
        () => runSnapshotAndMirror({ storeDir: sb.storeDir, snapshotRepo: snapDir }),
        (err: unknown) => err instanceof RefreshError && err.code === "SNAPSHOT_SYMLINK_REJECTED",
      );
      assert.equal(readFileSync(outsideVictim, "utf-8"), "ORIGINAL-VICTIM-CONTENT\n");
    } else {
      // Even without file symlink privilege, directory junction named evil.md MUST be skipped safely
      symlinkSync(outsideDir, join(sb.storeDir, "evil-dir.md"), "junction");
      const snap = runSnapshotAndMirror({ storeDir: sb.storeDir, snapshotRepo: snapDir });
      assert.equal(snap.committed, true);
      assert.equal(existsSync(join(snapDir, "evil-dir.md")), false);
    }
  } finally {
    sb.cleanup();
  }
});

test("a7f54cad: refresh --project refuses to silently overwrite a lazy rules index without --allow-store-change", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const proj = join(sb.dir, "proj-with-lazy-rules");
    const dest = projectDest(proj);
    mkdirSync(dirname(dest), { recursive: true });

    // 1. Newly stamped lazy rules index (source_kind: "rules" + source + source_store)
    writeFileSync(
      dest,
      JSON.stringify({
        version: "1.0.0",
        generated: new Date().toISOString(),
        source: join(proj, "CLAUDE.md"),
        source_store: proj,
        source_kind: "rules",
        lazyLoad: true,
        entries: [],
        budget: { always_loaded_est: 0, on_demand_total_est: 0, avg_task_load_est: 0, avg_task_load_observed: null },
      }),
      "utf-8",
    );
    assert.throws(
      () => runRefresh({ store: sb.storeDir, project: proj }),
      (err: unknown) => err instanceof RefreshError && err.code === "STORE_MISMATCH" && err.exitCode === 2,
    );

    // 2. Legacy lazy rules index (lazyLoad: true, no source/source_store fields)
    writeFileSync(
      dest,
      JSON.stringify({
        version: "1.0.0",
        generated: new Date().toISOString(),
        lazyLoad: true,
        entries: [],
        budget: { always_loaded_est: 0, on_demand_total_est: 0, avg_task_load_est: 0, avg_task_load_observed: null },
      }),
      "utf-8",
    );
    assert.throws(
      () => runRefresh({ store: sb.storeDir, project: proj }),
      (err: unknown) => err instanceof RefreshError && err.code === "STORE_MISMATCH" && err.exitCode === 2,
    );

    // 3. Explicit --allow-store-change overrides safely
    const allowed = runRefresh({ store: sb.storeDir, project: proj, allowStoreChange: true });
    assert.equal(allowed.wrote, true);
  } finally {
    sb.cleanup();
  }
});

test("945693ea: resolveStoreForProject and runRefresh resolve external stores for worktrees and prefix aliases", () => {
  const sb = makeRefreshSandbox({ valid: true });
  try {
    const mainRepo = join(sb.dir, "main-repo");
    const wtDir = join(sb.dir, "worktrees", "wt-1");
    const pfxDir = join(sb.dir, "aliases", "pfx-1");
    const storesOnlyWt = join(sb.dir, "worktrees", "wt-stores-array");
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    mkdirSync(pfxDir, { recursive: true });
    mkdirSync(storesOnlyWt, { recursive: true });

    const profilesPath = join(sb.dir, "profiles.json");
    writeFileSync(
      profilesPath,
      JSON.stringify({
        profiles: {
          [mainRepo]: {
            profile: "default",
            store: sb.storeDir,
            worktrees: [wtDir],
            prefixes: [pfxDir],
          },
          [join(sb.dir, "other-main")]: {
            profile: "alt",
            stores: [sb.storeDir],
            worktrees: [storesOnlyWt],
          },
        },
      }),
      "utf-8",
    );

    assert.equal(refreshMod.resolveStoreForProject(wtDir, profilesPath), resolve(sb.storeDir));
    assert.equal(refreshMod.resolveStoreForProject(pfxDir, profilesPath), resolve(sb.storeDir));
    assert.equal(refreshMod.resolveStoreForProject(storesOnlyWt, profilesPath), resolve(sb.storeDir));

    const res = runRefresh({ project: wtDir, profilesPath });
    assert.equal(res.wrote, true);
    assert.equal(resolve(res.store), resolve(sb.storeDir));
    assert.ok(existsSync(projectDest(wtDir)));
  } finally {
    sb.cleanup();
  }
});

