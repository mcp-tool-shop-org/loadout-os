/**
 * Security & containment tests for @mcptoolshop/claude-memories (c38f59df):
 * - resolveRefPath rejects traversal (`..`), absolute paths, null bytes, and external symlinks
 * - parseMemoryMd rejects `..` in markdown links, inline code paths, and arrow references
 * - analyzeMemoryMd / scanDir skip external symlinks and terminate on circular directory symlinks
 * - resolveTargetIndexFile, syncSummaries, placeOrMoveEntry, and splitMemoryStore reject
 *   external targets, traversal paths, and symlink write targets with zero external writes
 * - splitMemoryStore normalizes pre-shaped SplitRulesConfig subindex names, rejects nested-quantifier
 *   regex patterns, and evaluates repeated-wildcard globs in linear time.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  resolveRefPath,
  parseMemoryMd,
  analyzeMemoryMd,
  syncSummaries,
  placeOrMoveEntry,
  resolveTargetIndexFile,
  splitMemoryStore,
  SplitError,
} from "../index.js";

function trySymlink(target: string, linkPath: string, type: "file" | "dir" | "junction" = "file"): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "UNKNOWN") {
      return false;
    }
    throw err;
  }
}

describe("c38f59df: memories store path & symlink containment", () => {
  it("resolveRefPath rejects traversal, absolute paths, null bytes, and external symlinks while allowing project-root-relative store paths", () => {
    const root = mkdtempSync(join(tmpdir(), "cm-contain-ref-"));
    try {
      const storeDir = join(root, "memory");
      mkdirSync(storeDir, { recursive: true });
      const secretFile = join(root, "secret.md");
      const insideFile = join(storeDir, "inside.md");
      writeFileSync(secretFile, "# Secret\n", "utf-8");
      writeFileSync(insideFile, "# Inside\n", "utf-8");

      // Valid in-store and project-root-relative references stay allowed
      assert.equal(resolveRefPath("inside.md", storeDir, root), insideFile);
      assert.equal(resolveRefPath("memory/inside.md", storeDir, root), insideFile);

      // Traversals, absolute paths, and null bytes are rejected
      assert.equal(resolveRefPath("../secret.md", storeDir, root), null);
      assert.equal(resolveRefPath("secret.md", storeDir, root), null);
      assert.equal(resolveRefPath(secretFile, storeDir, root), null);
      assert.equal(resolveRefPath("inside.md\0.txt", storeDir, root), null);

      // External symlink inside storeDir is rejected via realpathSync
      const evilLink = join(storeDir, "evil-link.md");
      if (trySymlink(secretFile, evilLink, "file")) {
        assert.equal(resolveRefPath("evil-link.md", storeDir, root), null);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parseMemoryMd rejects '..' traversal segments across Markdown links, arrow refs, and inline paths", () => {
    const md = [
      "# Memory",
      "- [Valid](topic.md) — valid link",
      "- [Escape Link](../secret.md) — link traversal",
      "- Arrow Escape — desc → `../secret.md`",
      "- Arrow Abs — desc → `/etc/passwd`",
      "- Inline Escape — desc → `memory/../../secret.md` extra",
      "- Valid Arrow — desc → `valid-arrow.md`",
    ].join("\n");

    const { refs } = parseMemoryMd(md);
    const paths = refs.map((r) => r.path);
    assert.deepEqual(paths, ["topic.md", "valid-arrow.md"]);
  });

  it("analyzeMemoryMd skips external symlinks and terminates cleanly on circular directory symlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "cm-contain-scan-"));
    try {
      const storeDir = join(root, "memory");
      const subDir = join(storeDir, "nested");
      const outsideDir = join(root, "outside");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const secretFile = join(outsideDir, "secret.md");
      writeFileSync(secretFile, "# Outside Secret\n", "utf-8");
      writeFileSync(join(storeDir, "ok.md"), "---\nname: OK\ndescription: OK\n---\nBody.\n", "utf-8");
      writeFileSync(join(storeDir, "MEMORY.md"), "# Memory\n- [OK](ok.md) — OK\n", "utf-8");

      trySymlink(secretFile, join(storeDir, "ext-file.md"), "file");
      trySymlink(outsideDir, join(storeDir, "ext-dir"), process.platform === "win32" ? "junction" : "dir");
      trySymlink(storeDir, join(subDir, "loop-back"), process.platform === "win32" ? "junction" : "dir");

      const analysis = analyzeMemoryMd(join(storeDir, "MEMORY.md"));
      assert.equal(analysis.refs.length, 1);
      assert.equal(analysis.orphanFiles.includes("ext-file.md"), false);
      assert.equal(
        analysis.orphanFiles.some((f) => f.includes("secret.md") || f.includes("ext-dir")),
        false,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveTargetIndexFile, placeOrMoveEntry, and syncSummaries reject external/traversal/symlink targets with zero external writes", () => {
    const root = mkdtempSync(join(tmpdir(), "cm-contain-write-"));
    try {
      const storeDir = join(root, "memory");
      mkdirSync(storeDir, { recursive: true });
      const outsideFile = join(root, "outside.md");
      const sentinel = "# DO NOT OVERWRITE\n";
      writeFileSync(outsideFile, sentinel, "utf-8");
      writeFileSync(
        join(storeDir, "topic.md"),
        "---\nname: Topic\ndescription: Updated summary\n---\nBody.\n",
        "utf-8",
      );
      writeFileSync(
        join(storeDir, "MEMORY.md"),
        "# Memory\n- [Topic](topic.md) — Old summary\n",
        "utf-8",
      );

      assert.throws(() => resolveTargetIndexFile(storeDir, "../outside.md"), /escapes|outside/i);
      assert.throws(() => resolveTargetIndexFile(storeDir, outsideFile), /escapes|outside/i);

      assert.throws(
        () => placeOrMoveEntry({ storeDir, topicFile: "topic.md", targetIndex: "../outside.md" }),
        /escapes|outside/i,
      );
      assert.equal(readFileSync(outsideFile, "utf-8"), sentinel);

      // Symlinked target index inside store pointing outside must throw and never overwrite
      const symTarget = join(storeDir, "index-sym.md");
      if (trySymlink(outsideFile, symTarget, "file")) {
        assert.throws(() => resolveTargetIndexFile(storeDir, "index-sym.md"), /outside/i);
        assert.throws(
          () => placeOrMoveEntry({ storeDir, topicFile: "topic.md", targetIndex: "index-sym.md" }),
          /outside|symlink/i,
        );
        assert.equal(readFileSync(outsideFile, "utf-8"), sentinel);
      }

      // Symlinked MEMORY.md pointing to an in-store or external file must refuse syncSummaries --fix write
      const symSub = join(storeDir, "index-local-sym.md");
      const realSub = join(storeDir, "real-sub.md");
      writeFileSync(
        realSub,
        "---\nmetadata:\n  loadout_role: subindex\n---\n- [Topic](topic.md) — Drifted\n",
        "utf-8",
      );
      if (trySymlink(realSub, symSub, "file")) {
        writeFileSync(
          join(storeDir, "MEMORY.md"),
          "# Memory\n- [SymSub](index-local-sym.md) — sub\n",
          "utf-8",
        );
        assert.throws(
          () => syncSummaries(join(storeDir, "MEMORY.md"), { fix: true }),
          /symlink/i,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("splitMemoryStore validates pre-shaped SplitRulesConfig subindex, rejects unsafe regexes, and bounds globs", () => {
    const root = mkdtempSync(join(tmpdir(), "cm-contain-split-"));
    try {
      const storeDir = join(root, "memory");
      mkdirSync(storeDir, { recursive: true });
      const memoryMd = join(storeDir, "MEMORY.md");
      writeFileSync(
        join(storeDir, "alpha.md"),
        "---\nname: Alpha\ndescription: Alpha topic\n---\nBody.\n",
        "utf-8",
      );
      writeFileSync(memoryMd, "# Memory\n- [Alpha](alpha.md) — Alpha topic\n", "utf-8");

      // Pre-shaped SplitRulesConfig with traversal subindex must throw SplitError and never write outside
      assert.throws(
        () =>
          splitMemoryStore(memoryMd, {
            rules: [
              {
                subindex: "../escaped.md",
                title: "Escaped",
                description: "Should fail",
                catchAll: true,
              },
            ],
          }),
        (err: unknown) => err instanceof SplitError && err.code === "INVALID_SPLIT_RULES",
      );
      assert.equal(existsSync(join(dirname(storeDir), "escaped.md")), false);

      // Nested-quantifier ReDoS regex pattern must be rejected
      assert.throws(
        () =>
          splitMemoryStore(memoryMd, {
            rules: [
              {
                subindex: "index-evil.md",
                title: "Evil",
                description: "Evil regex",
                pattern: "(a+)+$",
              },
            ],
          }),
        (err: unknown) => err instanceof SplitError && err.code === "INVALID_SPLIT_RULES",
      );

      // Repeated-wildcard glob collapses consecutive '*' and completes immediately in linear time
      const t0 = performance.now();
      const res = splitMemoryStore(
        memoryMd,
        {
          rules: [
            {
              subindex: "index-fast.md",
              title: "Fast",
              description: "Collapsed glob",
              globs: ["********************alpha********************.md"],
            },
          ],
        },
        { dryRun: true },
      );
      const elapsed = performance.now() - t0;
      assert.equal(res.movedEntryCount, 1);
      assert.ok(elapsed < 2000, `Expected linear glob evaluation, took ${elapsed}ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
