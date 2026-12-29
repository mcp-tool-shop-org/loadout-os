/**
 * `rules split` in-process verification (4b445ec7).
 *
 * Verifies the real in-process `rulesSplit` command runs non-interactively
 * under `--dry-run` against a scratch `CLAUDE.md` without writing rule files.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { rulesSplit } from "../commands.js";
import { dispatch } from "../cli.js";
import { captureLog, makeSandbox } from "./fixtures.js";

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

    const out = captureLog(() => {
      rulesSplit([claudeMd, "--dry-run"]);
    });
    // Allow microtask queue for async runSplit under --dry-run to settle
    await new Promise((r) => setTimeout(r, 50));

    assert.match(out, /Analyzing/i);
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
      dispatch(["rules", "split", claudeMd, "--dry-run"]);
    });
    await new Promise((r) => setTimeout(r, 50));

    assert.match(out, /Analyzing/i);
    assert.equal(existsSync(join(sb.dir, ".claude", "rules")), false);
  } finally {
    sb.cleanup();
  }
});
