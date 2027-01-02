/**
 * `rules split` in-process verification (4b445ec7).
 *
 * Verifies the real in-process `rulesSplit` command runs non-interactively
 * under `--dry-run` against a scratch `CLAUDE.md` without writing rule files.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { rulesSplit } from "../commands.js";
import { dispatch } from "../cli.js";
import { dispatchAsync } from "../bin.js";
import { CliError } from "../console.js";
import { captureLog, makeSandbox } from "./fixtures.js";

const BUNDLED_BIN = resolve(process.cwd(), "dist", "loadout-os.js");

test("rulesSplit --dry-run runs in-process against a scratch CLAUDE.md without writing files", async () => {
  const sb = makeSandbox();
  try {
    const claudeMd = join(sb.dir, "CLAUDE.md");
    const githubBlock = Array.from({ length: 20 }, (_, i) =>
      `Rule line ${i + 1}: CI minutes are finite — paths-gate every workflow, default to ubuntu-latest, never macos, cap matrices at 6 jobs, require a concurrency block, and trigger release workflows on release:published only.`,
    ).join("\n");
    writeFileSync(
      claudeMd,
      `# Project

## Role
Short core section that stays inline.

## GitHub Actions Rules
${githubBlock}
`,
    );

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      await rulesSplit([claudeMd, "--dry-run"]);
    } finally {
      console.log = origLog;
    }

    assert.match(lines.join("\n"), /Analyzing/i);
    assert.equal(
      existsSync(join(sb.dir, ".claude", "rules")),
      false,
      "dry-run must not write rule files",
    );
  } finally {
    sb.cleanup();
  }
});

test("dispatch(['rules', 'split', claudeMd, '--dry-run']) routes cleanly without prompting", async () => {
  const sb = makeSandbox();
  try {
    const claudeMd = join(sb.dir, "CLAUDE.md");
    writeFileSync(claudeMd, "# Project\n\n## Role\nShort inline rule.\n", "utf-8");

    const out = captureLog(() => {
      void dispatch(["rules", "split", claudeMd, "--dry-run"]);
    });
    await new Promise((r) => setTimeout(r, 50));

    assert.match(out, /Analyzing/i);
    assert.equal(existsSync(join(sb.dir, ".claude", "rules")), false);
  } finally {
    sb.cleanup();
  }
});

test("47dd8d42: rulesSplit and dispatchAsync propagate structured CliError code + hint without unhandled rejections", async () => {
  const sb = makeSandbox();
  try {
    const missing = join(sb.dir, "does-not-exist-CLAUDE.md");

    await assert.rejects(
      () => rulesSplit([missing]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === "FILE_NOT_FOUND" &&
        typeof err.hint === "string" &&
        err.hint.includes("CLAUDE.md"),
    );

    await assert.rejects(
      () => dispatchAsync(["rules", "split", missing]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === "FILE_NOT_FOUND" &&
        typeof err.hint === "string" &&
        err.hint.includes("CLAUDE.md"),
    );

    if (existsSync(BUNDLED_BIN)) {
      const res = spawnSync(process.execPath, [BUNDLED_BIN, "rules", "split", missing], {
        encoding: "utf-8",
      });
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}: ${res.stderr}`);
      assert.match(res.stderr, /\[FILE_NOT_FOUND\]/);
      assert.match(res.stderr, /Provide a path to your CLAUDE\.md/);
      assert.doesNotMatch(res.stderr, /UnhandledPromiseRejection|RULES_SPLIT_FAILED/);
    }
  } finally {
    sb.cleanup();
  }
});
