import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseMemoryMd } from "../parser.js";
import { analyzeMemoryMd } from "../analyze.js";
import { validateMemory } from "../validate.js";

describe("parseMemoryMd", () => {
  it("parses sections from headings", () => {
    const content = `# Main Title

## Active

- Item A → \`memory/a.md\`

## Products

- Item B → \`memory/b.md\`
`;
    const { sections } = parseMemoryMd(content);
    assert.equal(sections.length, 3);
    assert.equal(sections[0].heading, "Main Title");
    assert.equal(sections[0].level, 1);
    assert.equal(sections[1].heading, "Active");
    assert.equal(sections[1].level, 2);
    assert.equal(sections[2].heading, "Products");
  });

  it("parses arrow references with em-dash", () => {
    const content = `## Active

- AI Loadout — routing core (v1.0.3) → \`memory/ai-loadout.md\`
- Claude Rules — CLAUDE.md optimizer → \`memory/claude-rules.md\`
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 2);
    assert.equal(refs[0].name, "AI Loadout");
    assert.equal(refs[0].description, "routing core (v1.0.3)");
    assert.equal(refs[0].path, "memory/ai-loadout.md");
    assert.equal(refs[1].name, "Claude Rules");
  });

  it("handles references without descriptions", () => {
    const content = `## Section

- MyTool → \`memory/mytool.md\`
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].name, "MyTool");
    assert.equal(refs[0].description, "");
    assert.equal(refs[0].path, "memory/mytool.md");
  });

  it("returns empty for non-list content", () => {
    const content = `# Title

Just some text, no list items.

More text.
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 0);
  });

  it("associates refs with their parent section", () => {
    const content = `## Active

- Tool A → \`memory/a.md\`
- Tool B → \`memory/b.md\`

## Archived

- Tool C → \`memory/c.md\`
`;
    const { sections } = parseMemoryMd(content);
    assert.equal(sections[0].entries.length, 2);
    assert.equal(sections[1].entries.length, 1);
    assert.equal(sections[1].entries[0].name, "Tool C");
  });

  it("handles asterisk bullets", () => {
    const content = `## Section

* Tool A — desc → \`memory/a.md\`
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].name, "Tool A");
  });

  it("ignores non-reference list items", () => {
    const content = `## Section

- Just a normal list item
- Another item without path
- Tool A → \`memory/a.md\`
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].name, "Tool A");
  });

  it("parses non-bulleted arrow references", () => {
    const content = `## Active

AI Loadout — routing core (v1.0.3) → \`memory/ai-loadout.md\`
Claude Rules — optimizer → \`memory/claude-rules.md\`
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 2);
    assert.equal(refs[0].name, "AI Loadout");
    assert.equal(refs[0].path, "memory/ai-loadout.md");
    assert.equal(refs[1].name, "Claude Rules");
  });

  // MEM-001 / MEM-003: prose path-citations must NOT become refs.
  it("rejects prose path-citation junk shapes (MEM-001)", () => {
    const content = `## Prose

- Memory files: see \`memory/index.json\` for the generated dispatch table
Full frame in \`C:/Users/Public/.claude/projects/memory/user_profile.md\` — read it if unsure
See also: the post-proof balance tuning notes live at \`memory/post-proof-balance-tuning.md\` and cover wave-based tuning

## Real

- Genuine Tool — a real entry → \`memory/genuine.md\`
`;
    const { refs } = parseMemoryMd(content);
    // Only the genuine bullet+arrow entry survives.
    assert.equal(refs.length, 1, "exactly one ref should parse");
    assert.equal(refs[0].name, "Genuine Tool");
    assert.equal(refs[0].path, "memory/genuine.md");

    // None of the junk shapes leak through under any derived name.
    const junkNames = ["Memory files", "Full frame in", "See also"];
    for (const junk of junkNames) {
      assert.ok(
        !refs.some((r) => r.name.startsWith(junk)),
        `junk shape "${junk}" must not be parsed as a ref`,
      );
    }
    // The kebab ids that used to leak (memory-files / full-frame / see-also)
    // are absent because the lines are not parsed as refs at all.
    const paths = refs.map((r) => r.path);
    assert.ok(!paths.includes("memory/index.json"));
    assert.ok(!paths.includes("memory/post-proof-balance-tuning.md"));
  });

  it("rejects absolute/glob paths reached via the inline-path branch (MEM-001)", () => {
    // These lines have a bullet + arrow but the backtick path is NOT the
    // arrow target (text follows it), so the well-behaved arrow branch does
    // NOT match and they fall through to the inline-path branch — which is
    // the branch MEM-001 tightens. Absolute and glob paths must be rejected
    // there; only the relative topic ref survives.
    const content = `## Edge

- Drive Path — see \`C:/Users/Public/memory/x.md\` → for more details here
- Glob Path — see \`memory/*.md\` → for all the files
- Real One — see \`memory/real.md\` → for the real one
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].path, "memory/real.md");
  });

  it("still parses a genuine bullet + arrow inline-path ref (MEM-001 regression guard)", () => {
    // No em-dash separator, path in backticks, bullet + arrow present.
    const content = `## Active

- MyTopic → \`memory/my-topic.md\`
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].name, "MyTopic");
    assert.equal(refs[0].path, "memory/my-topic.md");
  });

  it("parses Markdown-link entries in Claude Code's index format (MEM-B12)", () => {
    const content = `## Feedback corrections (index)

- [Docs as you go](Feedback/feedback_docs_as_you_go.md) — Maintainer 2026-09-25: update docs after each merge
- [python-gpu — GPU Python on the rig](python-gpu.md) — run CUDA scripts with \`python-gpu\`
- **[Bold entry](bold.md)** — emphasised in the index
- [No hook](no-hook.md)
* [Anchored](anchored.md#section): colon separator
`;
    const { refs, sections } = parseMemoryMd(content);
    assert.equal(refs.length, 5);
    assert.deepEqual(refs.map((r) => r.path), [
      "Feedback/feedback_docs_as_you_go.md", "python-gpu.md", "bold.md", "no-hook.md", "anchored.md",
    ]);
    assert.equal(refs[0].name, "Docs as you go");
    assert.equal(refs[0].description, "Maintainer 2026-09-25: update docs after each merge");
    // An em-dash inside the link text splits name from subtitle; the text after
    // the link still wins as the description.
    assert.equal(refs[1].name, "python-gpu");
    assert.equal(refs[1].description, "run CUDA scripts with `python-gpu`");
    assert.equal(refs[3].description, "");
    assert.equal(refs[4].description, "colon separator");
    assert.equal(sections[0].entries.length, 5);
  });

  it("accepts a short status marker before the link (MEM-B12)", () => {
    const content = `- **⭐ [ai-rpg-engine v3.9.0 SHIPPED](memory/ai-rpg-engine-v39.md)** — 2026-08-31: authoring loop
- ✅ [Done thing](done.md) — shipped
- some words [Not first](not-first.md) — prose, not an entry
`;
    const { refs } = parseMemoryMd(content);
    assert.deepEqual(refs.map((r) => r.path), ["memory/ai-rpg-engine-v39.md", "done.md"]);
    assert.equal(refs[0].name, "ai-rpg-engine v3.9.0 SHIPPED");
    assert.equal(refs[0].description, "2026-08-31: authoring loop");
  });

  it("falls back to the link text's subtitle when nothing follows the link (MEM-B12)", () => {
    const { refs } = parseMemoryMd("- [Topic — what it covers](topic.md)\n");
    assert.equal(refs.length, 1);
    assert.equal(refs[0].name, "Topic");
    assert.equal(refs[0].description, "what it covers");
  });

  it("rejects Markdown links that are citations, URLs or absolute paths (MEM-B12)", () => {
    const content = `- See [the protocol](protocol.md) for details
Full frame in [user profile](user_profile.md).
- [Site](https://example.com/readme.md) — external
- [Abs](D:/notes/abs.md) — absolute
- [Root](/memory/root.md) — posix absolute
- [Glob](memory/*.md) — glob
- [Not markdown](notes.txt) — wrong extension
`;
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 0, `expected no refs, got ${JSON.stringify(refs.map((r) => r.path))}`);
  });

  it("keeps arrow lines on the arrow branch even when they contain a link (MEM-B12 regression guard)", () => {
    const { refs } = parseMemoryMd("- [Old](old.md) Topic — desc → `memory/topic.md`\n");
    assert.equal(refs.length, 1);
    assert.equal(refs[0].path, "memory/topic.md");
  });

  it("parses Markdown-link bullets with arrows in their hook text via the link branch without MISSING_TOPIC_FILE, while keeping arrow-form lines on the arrow branch (#20)", () => {
    const table: Array<{ line: string; name: string; path: string; description: string }> = [
      // Four #20 hook texts
      {
        line: "- [Loop](loop.md) — teach → apply → verify",
        name: "Loop",
        path: "loop.md",
        description: "teach → apply → verify",
      },
      {
        line: "- [Loop](loop.md) — teach then apply → verify",
        name: "Loop",
        path: "loop.md",
        description: "teach then apply → verify",
      },
      {
        line: "- [Loop](loop.md) — one → arrow",
        name: "Loop",
        path: "loop.md",
        description: "one → arrow",
      },
      {
        line: "- [Loop](loop.md) — see loop.md → apply",
        name: "Loop",
        path: "loop.md",
        description: "see loop.md → apply",
      },
      // Non-separator text after leading link (no em-dash/hyphen/colon prefix)
      {
        line: "- [Loop](loop.md) (11-08) teach loop",
        name: "Loop",
        path: "loop.md",
        description: "(11-08) teach loop",
      },
      {
        line: "- [Loop](loop.md) **core** teach loop",
        name: "Loop",
        path: "loop.md",
        description: "**core** teach loop",
      },
      // Plain-text .md tail after arrow (not backticked)
      {
        line: "- [Loop](loop.md) — teach → notes.md",
        name: "Loop",
        path: "loop.md",
        description: "teach → notes.md",
      },
      // Existing arrow-form line (no leading link)
      {
        line: "- Name — desc → `path.md`",
        name: "Name",
        path: "path.md",
        description: "desc",
      },
      // MEM-B12 shape (leading link + backticked arrow target)
      {
        line: "- [Old](old.md) Topic — desc → `memory/topic.md`",
        name: "[Old](old.md) Topic",
        path: "memory/topic.md",
        description: "desc",
      },
    ];

    for (const c of table) {
      const { refs } = parseMemoryMd(`## Active\n${c.line}\n`);
      assert.equal(refs.length, 1, `expected 1 ref for: ${c.line}`);
      assert.equal(refs[0].name, c.name, `name mismatch for: ${c.line}`);
      assert.equal(refs[0].path, c.path, `path mismatch for: ${c.line}`);
      assert.equal(refs[0].description, c.description, `description mismatch for: ${c.line}`);
    }

    // Verify in a temp store with loop.md and path.md present that none of the
    // link-branch bullets trigger MISSING_TOPIC_FILE or ORPHAN_TOPIC_FILE.
    const tmp = mkdtempSync(join(tmpdir(), "loadout-issue20-"));
    try {
      writeFileSync(join(tmp, "loop.md"), "# Loop\nBody.\n", "utf-8");
      writeFileSync(join(tmp, "path.md"), "# Path\nBody.\n", "utf-8");
      for (const c of table.filter((row) => row.path === "loop.md")) {
        const memPath = join(tmp, "MEMORY.md");
        writeFileSync(
          memPath,
          `# Memory\n${c.line}\n- Name — desc → \`path.md\`\n`,
          "utf-8",
        );
        const analysis = analyzeMemoryMd(memPath);
        const issues = validateMemory(analysis);
        assert.equal(
          analysis.missingFiles.length,
          0,
          `bullet "${c.line}" must not report missingFiles (got ${analysis.missingFiles.join(", ")})`,
        );
        assert.equal(
          analysis.orphanFiles.length,
          0,
          `bullet "${c.line}" must not report orphanFiles (got ${analysis.orphanFiles.join(", ")})`,
        );
        assert.ok(
          !issues.some((iss) => iss.code === "MISSING_TOPIC_FILE"),
          `bullet "${c.line}" must not raise MISSING_TOPIC_FILE`,
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #22 item 1: a backticked token sitting after the FINAL arrow in the hook
  // text (not a genuine arrow-ref target) must not steal the ref away from
  // the leading link, while the MEM-B12 shape (backticked arrow target that
  // IS a .md path) must still win.
  it("keeps the link branch when the hook text ends with a backticked non-.md token, but still lets a backticked .md arrow target override (MEM-B12 + #22)", () => {
    const table: Array<{ line: string; path: string; description: string }> = [
      {
        line: "- [Loop](loop.md) — teach → `verify`",
        path: "loop.md",
        description: "teach → `verify`",
      },
      {
        line: "- [Loop](loop.md) — teach → apply → `verify`",
        path: "loop.md",
        description: "teach → apply → `verify`",
      },
      // MEM-B12 shape still overrides: backticked target itself looks like a .md path.
      {
        line: "- [Old](old.md) Topic — desc → `memory/topic.md`",
        path: "memory/topic.md",
        description: "desc",
      },
    ];
    for (const c of table) {
      const { refs } = parseMemoryMd(`## Active\n${c.line}\n`);
      assert.equal(refs.length, 1, `expected 1 ref for: ${c.line}`);
      assert.equal(refs[0].path, c.path, `path mismatch for: ${c.line}`);
      assert.equal(refs[0].description, c.description, `description mismatch for: ${c.line}`);
    }
  });

  // #22 item 2: a leading status marker/emoji outside the bold wrapper.
  it("accepts a leading status marker OUTSIDE the bold wrapper (#22)", () => {
    const content = "- ⭐ **[Loop](loop.md)** — hook\n";
    const { refs } = parseMemoryMd(content);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].path, "loop.md");
    assert.equal(refs[0].name, "Loop");
    assert.equal(refs[0].description, "hook");
  });

  // #22 item 3: nested brackets in link text, and link text with no
  // alphanumerics at all — both must parse cleanly instead of being dropped.
  it("parses link text with nested brackets and link text with no alphanumerics (#22)", () => {
    const nested = parseMemoryMd("- [Loop [v2]](loop.md) — hook\n");
    assert.equal(nested.refs.length, 1);
    assert.equal(nested.refs[0].name, "Loop [v2]");
    assert.equal(nested.refs[0].path, "loop.md");
    assert.equal(nested.refs[0].description, "hook");

    // Link text with no alphanumerics at all (and no em-dash/hyphen/colon
    // separator inside it, so splitNameDesc doesn't carve it up further).
    const noAlnum = parseMemoryMd("- [?!](loop.md) — hook\n");
    assert.equal(noAlnum.refs.length, 1);
    assert.equal(noAlnum.refs[0].name, "?!");
    assert.equal(noAlnum.refs[0].path, "loop.md");
    assert.equal(noAlnum.refs[0].description, "hook");
  });

  // #22 item 4 / item 9: `#` fragment boundary behavior.
  it("handles `#` fragments: loop.md#sec resolves cleanly, notes.txt#sec.md is rejected (#22)", () => {
    const { refs: withFragment } = parseMemoryMd(
      "- [Loop](loop.md#sec) — teach → verify\n",
    );
    assert.equal(withFragment.length, 1);
    assert.equal(withFragment[0].path, "loop.md");
    assert.equal(withFragment[0].name, "Loop");
    assert.equal(withFragment[0].description, "teach → verify");

    const { refs: wrongExtension } = parseMemoryMd(
      "- [Notes](notes.txt#sec.md) — hook\n",
    );
    assert.equal(
      wrongExtension.length,
      0,
      `expected no refs, got ${JSON.stringify(wrongExtension.map((r) => r.path))}`,
    );
  });
});
