import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { analyzeMemoryMd, extractKeywords, detectSubindex } from "../analyze.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, "..", "..", "src", "tests", "fixtures");

describe("analyzeMemoryMd", () => {
  it("analyzes fixture MEMORY.md", () => {
    const analysis = analyzeMemoryMd(join(FIXTURES, "MEMORY.md"));

    assert.ok(analysis.sections.length >= 3);
    assert.ok(analysis.refs.length >= 3); // at least ai-loadout, claude-rules, artifact
    assert.ok(analysis.inlineTokens > 0);
    assert.ok(analysis.topicTokens > 0);
    assert.ok(analysis.totalTokens > analysis.inlineTokens);
  });

  it("detects missing files", () => {
    const analysis = analyzeMemoryMd(join(FIXTURES, "MEMORY.md"));
    // nullout.md and xrpl-lab.md don't exist in fixtures
    assert.ok(analysis.missingFiles.length >= 2);
    assert.ok(analysis.missingFiles.some((f) => f.includes("nullout")));
  });

  it("detects existing referenced files", () => {
    const analysis = analyzeMemoryMd(join(FIXTURES, "MEMORY.md"));
    // ai-loadout.md, claude-rules.md, artifact.md exist
    assert.ok(analysis.missingFiles.length < analysis.refs.length);
  });
});

describe("analyzeMemoryMd error handling", () => {
  it("throws descriptive error for non-existent MEMORY.md", () => {
    assert.throws(
      () => analyzeMemoryMd(join(FIXTURES, "nonexistent", "MEMORY.md")),
      (err: Error) => {
        assert.ok(err.message.includes("Cannot read MEMORY.md"));
        return true;
      },
    );
  });

  it("treats unreadable topic files as missing", () => {
    // The fixture has refs to files that don't exist — those should be in missingFiles
    const analysis = analyzeMemoryMd(join(FIXTURES, "MEMORY.md"));
    assert.ok(analysis.missingFiles.length >= 2);
    // Should not throw even when topic files are missing
    assert.ok(typeof analysis.totalTokens === "number");
  });
});

// Issue #14: a referenced file's frontmatter holding ONLY the `loadout_role:
// subindex` opt-in key — no `name:`, no `id:` — must still be classified as a
// sub-index. parseFrontmatter previously returned `frontmatter: null` whenever
// name/id were both absent, so `detectSubindex` (reading `frontmatter?.metadata`)
// silently missed it and the file would wrongly fall through as a topic entry.
describe("detectSubindex (#14)", () => {
  it("classifies a file as a sub-index via metadata.loadout_role even with no name/id in its frontmatter", () => {
    const content = ["---", "loadout_role: subindex", "---", "# Archive", "Body."].join("\n");
    const result = detectSubindex("archive-board.md", content);
    assert.equal(result.isSubindex, true);
  });

  it("does not misclassify ordinary nameless/idless frontmatter (no loadout_role) as a sub-index", () => {
    const content = ["---", "enforce_limits: true", "---", "# Not A Subindex", "Body."].join("\n");
    const result = detectSubindex("plain-topic.md", content);
    assert.equal(result.isSubindex, false);
  });

  it("MEMORY.md analysis treats a nameless/idless loadout_role: subindex file as a SUB-INDEX, not a bogus topic entry", () => {
    const tmp = mkdtempSync(join(tmpdir(), "loadout-analyze-subindex-noname-"));
    try {
      writeFileSync(
        join(tmp, "nested-topic.md"),
        ["---", "id: nested-topic", "keywords: [nested]", "priority: domain", "---", "# Nested", "Body.", ""].join(
          "\n",
        ),
      );
      writeFileSync(
        join(tmp, "archive-board.md"),
        [
          "---",
          "loadout_role: subindex",
          "---",
          "# Archive",
          "",
          "- Nested Topic — a nested entry → `nested-topic.md`",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(tmp, "MEMORY.md"),
        ["# MEMORY", "", "## Topics", "", "- Archive — archive board → `archive-board.md`", ""].join("\n"),
      );

      const analysis = analyzeMemoryMd(join(tmp, "MEMORY.md"));
      assert.ok(
        analysis.subindexFiles?.includes("archive-board.md"),
        "archive-board.md (nameless/idless frontmatter) must be classified as a sub-index",
      );
      assert.ok(
        !analysis.refs.some((r) => r.path === "archive-board.md"),
        "the sub-index file itself must NOT appear as a topic entry ref",
      );
      assert.ok(
        analysis.refs.some((r) => r.path === "nested-topic.md"),
        "the sub-index's own entries must be expanded into refs",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("extractKeywords", () => {
  it("extracts keywords from name", () => {
    const keywords = extractKeywords("AI Loadout", "# AI Loadout\nSome content");
    assert.ok(keywords.includes("loadout"));
  });

  it("extracts keywords from headings", () => {
    const content = `# Title
## Architecture
## Key Types
`;
    const keywords = extractKeywords("Test", content);
    assert.ok(keywords.includes("architecture"));
    assert.ok(keywords.includes("key"));
    assert.ok(keywords.includes("types"));
  });

  it("filters stop words", () => {
    const keywords = extractKeywords("The Big Tool", "# The And For Content");
    assert.ok(!keywords.includes("the"));
    assert.ok(!keywords.includes("and"));
    assert.ok(!keywords.includes("for"));
  });

  it("filters short words", () => {
    const keywords = extractKeywords("AI ML", "# AI ML");
    // "ai" and "ml" are 2 chars, filtered out
    assert.ok(!keywords.includes("ai"));
    assert.ok(!keywords.includes("ml"));
  });
});
