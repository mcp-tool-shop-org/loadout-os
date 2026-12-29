/**
 * Single-pass refresh context tests:
 * Verifies that `analyzeMemoryMd` → `generateIndex` → `validateMemory` reads
 * MEMORY.md and each topic file at most ONCE from disk and parses frontmatter
 * at most ONCE per file, while remaining backward-compatible when a caller
 * passes a `MemoryAnalysis` without `snapshot`.
 */

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import {
  analyzeMemoryMd,
  generateIndex,
  validateMemory,
  frontmatterHooks,
} from "../index.js";

describe("single-pass refresh snapshot (analyze -> generateIndex -> validateMemory)", () => {
  it("reads MEMORY.md and each topic file at most once and parses frontmatter at most once per file", () => {
    const tmp = mkdtempSync(join(tmpdir(), "loadout-mem-single-pass-"));
    try {
      const topicA = join(tmp, "topic-a.md");
      const topicB = join(tmp, "topic-b.md");
      const subIdx = join(tmp, "index-ops.md");
      const memMd = join(tmp, "MEMORY.md");

      writeFileSync(
        topicA,
        [
          "---",
          "id: topic-a",
          "name: Topic A",
          "description: Alpha topic summary",
          "priority: domain",
          "keywords: [alpha, cache]",
          "---",
          "# Topic A",
          "Body A.",
          "",
        ].join("\n"),
        "utf-8",
      );
      writeFileSync(
        topicB,
        [
          "---",
          "name: Topic B",
          "description: Beta topic summary",
          "metadata:",
          "  priority: core",
          "---",
          "# Topic B",
          "Body B.",
          "",
        ].join("\n"),
        "utf-8",
      );
      writeFileSync(
        subIdx,
        [
          "---",
          "loadout_role: subindex",
          "---",
          "# Ops",
          "- [Topic B](topic-b.md) — Beta topic summary",
          "",
        ].join("\n"),
        "utf-8",
      );
      writeFileSync(
        memMd,
        [
          "---",
          "metadata:",
          "  enforce_limits: true",
          "  max_lines: 180",
          "---",
          "# Memory",
          "- [Topic A](topic-a.md) — Alpha topic summary",
          "- [Ops](index-ops.md) — Ops sub-index",
          "",
        ].join("\n"),
        "utf-8",
      );

      const readCounts = new Map<string, number>();
      const parseCounts = new Map<string, number>();

      const normKey = (p: string) =>
        process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);

      const origRead = fs.readFileSync.bind(fs);
      const readMock = mock.method(
        fs,
        "readFileSync",
        (...args: Parameters<typeof fs.readFileSync>) => {
          const target = typeof args[0] === "string" ? normKey(args[0]) : "";
          if (target) {
            readCounts.set(target, (readCounts.get(target) ?? 0) + 1);
          }
          return origRead(...args);
        },
      );

      const origParse = frontmatterHooks.parseFrontmatter;
      const parseMock = mock.method(
        frontmatterHooks,
        "parseFrontmatter",
        (content: string) => {
          const label = content.includes("enforce_limits")
            ? "MEMORY.md"
            : content.includes("loadout_role: subindex")
              ? "index-ops"
              : content.includes("id: topic-a")
                ? "topic-a"
                : content.includes("name: Topic B")
                  ? "topic-b"
                  : "other";
          parseCounts.set(label, (parseCounts.get(label) ?? 0) + 1);
          return origParse(content);
        },
      );

      try {
        const analysis = analyzeMemoryMd(memMd);
        const index = generateIndex(analysis, { projectMode: true });
        const issues = validateMemory(analysis, { projectMode: true });

        assert.equal(index.entries.length, 2);
        assert.equal(
          issues.filter((i) => i.severity === "error").length,
          0,
        );

        assert.equal(readCounts.get(normKey(memMd)), 1, "MEMORY.md read once");
        assert.equal(readCounts.get(normKey(topicA)), 1, "topic-a.md read once");
        assert.equal(readCounts.get(normKey(topicB)), 1, "topic-b.md read once");
        assert.equal(readCounts.get(normKey(subIdx)), 1, "index-ops.md read once");

        assert.equal(parseCounts.get("MEMORY.md"), 1, "MEMORY.md parsed once");
        assert.equal(parseCounts.get("topic-a"), 1, "topic-a parsed once");
        assert.equal(parseCounts.get("topic-b"), 1, "topic-b parsed once");
        assert.equal(parseCounts.get("index-ops"), 1, "index-ops parsed once");
      } finally {
        readMock.mock.restore();
        parseMock.mock.restore();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back cleanly to disk reads when caller provides a MemoryAnalysis without snapshot", () => {
    const tmp = mkdtempSync(join(tmpdir(), "loadout-mem-nosnap-"));
    try {
      const topicA = join(tmp, "topic-a.md");
      const memMd = join(tmp, "MEMORY.md");
      writeFileSync(
        topicA,
        [
          "---",
          "id: topic-a",
          "description: Fallback topic",
          "priority: domain",
          "keywords: [fallback]",
          "---",
          "# Topic A",
          "",
        ].join("\n"),
        "utf-8",
      );
      writeFileSync(
        memMd,
        "# Memory\n- [Topic A](topic-a.md) — Fallback topic\n",
        "utf-8",
      );

      const fullAnalysis = analyzeMemoryMd(memMd);
      // Strip non-enumerable snapshot by shallow-cloning own enumerable properties
      const stripped = { ...fullAnalysis };
      assert.equal(stripped.snapshot, undefined);

      const indexWithSnap = generateIndex(fullAnalysis);
      const indexNoSnap = generateIndex(stripped);
      assert.deepEqual(indexNoSnap.entries, indexWithSnap.entries);

      const issuesWithSnap = validateMemory(fullAnalysis);
      const issuesNoSnap = validateMemory(stripped);
      assert.deepEqual(issuesNoSnap, issuesWithSnap);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
