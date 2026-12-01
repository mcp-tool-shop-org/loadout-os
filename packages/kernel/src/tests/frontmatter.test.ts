import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.js";
import { DEFAULT_TRIGGERS } from "../types.js";

describe("parseFrontmatter", () => {
  it("returns null when no delimiters", () => {
    const { frontmatter, body } = parseFrontmatter("Just content");
    assert.equal(frontmatter, null);
    assert.equal(body, "Just content");
  });

  it("parses basic frontmatter", () => {
    const content = "---\nid: test\nkeywords: [ci, deploy]\npriority: domain\n---\n\nBody";
    const { frontmatter, body } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.id, "test");
    assert.deepEqual(frontmatter.keywords, ["ci", "deploy"]);
    assert.equal(frontmatter.priority, "domain");
    assert.ok(body.includes("Body"));
  });

  it("parses triggers block", () => {
    const content = "---\nid: t\nkeywords: [x]\npriority: core\ntriggers:\n  task: false\n  plan: true\n  edit: true\n---\nBody";
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.triggers.task, false);
    assert.equal(frontmatter.triggers.plan, true);
    assert.equal(frontmatter.triggers.edit, true);
  });

  it("defaults triggers when missing", () => {
    const content = "---\nid: t\nkeywords: [x]\npriority: domain\n---\nBody";
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.deepEqual(frontmatter.triggers, DEFAULT_TRIGGERS);
  });

  it("returns null when id missing", () => {
    const content = "---\nkeywords: [x]\npriority: domain\n---\nBody";
    const { frontmatter } = parseFrontmatter(content);
    assert.equal(frontmatter, null);
  });

  it("falls back to kebab-case name when id is omitted and parses description and metadata (F-03)", () => {
    const content = [
      "---",
      "name: udlab: understanding-dataset-lab (PRIVATE)",
      "description: Authoritative summary from topic frontmatter",
      "type: project",
      "priority: core",
      "metadata:",
      "  loadout_role: subindex",
      "  loadout_inject: session-start",
      "  loadout_default_priority: manual",
      "  stale_after_min: 60",
      "  active: true",
      "---",
      "Body text",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter, "frontmatter with name instead of id must parse");
    assert.equal(frontmatter.id, "udlab-understanding-dataset-lab-private");
    assert.equal(frontmatter.name, "udlab: understanding-dataset-lab (PRIVATE)");
    assert.equal(frontmatter.description, "Authoritative summary from topic frontmatter");
    assert.equal(frontmatter.priority, "core");
    assert.deepEqual(frontmatter.metadata, {
      loadout_role: "subindex",
      loadout_inject: "session-start",
      loadout_default_priority: "manual",
      stale_after_min: 60,
      active: true,
    });

    // Also cover BOM prefix, quoted scalars, top-level metadata keys, and unclosed delimiter
    const unclosed = parseFrontmatter("---\nid: unclosed\nbody");
    assert.equal(unclosed.frontmatter, null);

    const quotedAndTopMeta = parseFrontmatter(
      [
        "\ufeff---",
        'id: "quoted-id"',
        "name: 'Single Quoted'",
        'description: "Escaped \\"quote\\" description"',
        "loadout_role: subindex",
        "stale_after_min: 45",
        "loadout_inject: true",
        "keywords:",
        "  - 'kw-one'",
        '  - "kw-two"',
        "---",
        "Body",
      ].join("\n"),
    );
    assert.ok(quotedAndTopMeta.frontmatter);
    assert.equal(quotedAndTopMeta.frontmatter.id, "quoted-id");
    assert.equal(quotedAndTopMeta.frontmatter.name, "Single Quoted");
    assert.equal(quotedAndTopMeta.frontmatter.metadata?.loadout_role, "subindex");
    assert.equal(quotedAndTopMeta.frontmatter.metadata?.stale_after_min, 45);
    assert.equal(quotedAndTopMeta.frontmatter.metadata?.loadout_inject, true);

    // Q5-1(a): slugifyName must strip apostrophes the way nameToId does
    const withApostrophes = parseFrontmatter(
      [
        "---",
        "name: Read the Tool's Own Record — Operator\u2019s Guide",
        "description: Apostrophe test",
        "---",
        "Body",
      ].join("\n"),
    );
    assert.ok(withApostrophes.frontmatter);
    assert.equal(withApostrophes.frontmatter.id, "read-the-tools-own-record-operators-guide");
  });

  it("defaults invalid priority to domain", () => {
    const content = "---\nid: t\nkeywords: [x]\npriority: bogus\n---\nBody";
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.priority, "domain");
  });

  it("handles patterns field", () => {
    const content = "---\nid: t\nkeywords: [x]\npatterns: [ci_pipeline, deploy_flow]\npriority: domain\n---\nBody";
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.deepEqual(frontmatter.patterns, ["ci_pipeline", "deploy_flow"]);
  });

  it("handles empty keywords gracefully", () => {
    const content = "---\nid: t\nkeywords: []\npriority: manual\n---\nBody";
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.deepEqual(frontmatter.keywords, []);
  });

  it("peeks the correct next line for byte-identical empty-value keys", () => {
    // Regression (KER-03): the empty-value block-key peek used
    // `fmLines.indexOf(line)`, which returns the FIRST byte-identical line.
    // When the same empty-value key line ("triggers:") appears twice, the
    // SECOND occurrence would peek the FIRST occurrence's next line and
    // mis-classify its block (array vs object).
    //
    // First `triggers:` is followed by a dash item (would open an array);
    // the last-wins `triggers:` is followed by an indented object. With the
    // buggy indexOf, the second `triggers:` peeks the first occurrence's next
    // line ("- task") and wrongly opens an array, so the real triggers object
    // is dropped and triggers fall back to DEFAULT_TRIGGERS. With numeric
    // indexing, the second occurrence peeks its OWN next line and parses the
    // object correctly.
    const content = [
      "---",
      "id: dup-key",
      "keywords: [x]",
      "priority: core",
      "triggers:",        // first occurrence — dash item follows
      "- task",           //   (buggy indexOf peek target for the 2nd key)
      "triggers:",        // byte-identical key line — indented object follows
      "  task: false",
      "  plan: false",
      "  edit: true",
      "---",
      "Body",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    // The winning (second) triggers block must be parsed as an object.
    // On the buggy code it would be skipped, leaving DEFAULT_TRIGGERS
    // (task: true, edit: false) — distinct from the expected values below.
    assert.equal(frontmatter.triggers.task, false);
    assert.equal(frontmatter.triggers.plan, false);
    assert.equal(frontmatter.triggers.edit, true);
  });

  it("falls back to metadata.priority and metadata.id when top-level keys are absent, and lets top-level win (#19)", () => {
    const rewritten = parseFrontmatter(
      [
        "---",
        "name: Session Board",
        "description: Rewritten by Claude Code",
        "metadata:",
        "  node_type: memory",
        "  id: nested-board-id",
        "  priority: core",
        "  loadout_inject: session-start",
        "  originSessionId: sess-123",
        "  modified: 1731090000000",
        "---",
        "Body",
      ].join("\n"),
    );
    assert.ok(rewritten.frontmatter);
    assert.equal(rewritten.frontmatter.id, "nested-board-id");
    assert.equal(rewritten.frontmatter.priority, "core");

    const conflict = parseFrontmatter(
      [
        "---",
        "id: top-id",
        "priority: domain",
        "metadata:",
        "  id: meta-id",
        "  priority: core",
        "---",
        "Body",
      ].join("\n"),
    );
    assert.ok(conflict.frontmatter);
    assert.equal(conflict.frontmatter.id, "top-id");
    assert.equal(conflict.frontmatter.priority, "domain");
  });

  // #22 item 6: whitespace inside quotes must be trimmed away AFTER unquoting,
  // so a stray quoted-with-padding value still resolves to a valid enum/id.
  it("trims interior whitespace inside quoted scalars (#22)", () => {
    const content = [
      "---",
      'id: "  padded-id  "',
      'priority: " core "',
      "---",
      "Body",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.id, "padded-id");
    assert.equal(frontmatter.priority, "core");
  });

  // #22 item 6: escaped quotes inside a quoted `id:` must be unescaped.
  it("unescapes escaped quotes inside a quoted id (#22)", () => {
    const content = [
      "---",
      'id: "esc\\"aped\\"id"',
      "---",
      "Body",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.id, 'esc"aped"id');
  });

  // #22 item 6: a duplicate top-level key's LAST occurrence wins, even when
  // that last occurrence is invalid — the earlier valid value must NOT stick.
  it("lets a duplicate key's last (invalid) occurrence win over an earlier valid one (#22)", () => {
    const content = [
      "---",
      "id: dup-priority",
      "priority: core",
      "priority: bogus",
      "---",
      "Body",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    // Last occurrence ("bogus") is invalid and no metadata.priority fallback
    // exists, so priority falls all the way back to the "domain" default —
    // it must NOT stay pinned to the earlier valid "core".
    assert.equal(frontmatter.priority, "domain");
  });

  // #22 item 7: an invalid top-level priority with a valid metadata.priority
  // falls back to the metadata value.
  it("falls back to a valid metadata.priority when the top-level priority is invalid (#22)", () => {
    const content = [
      "---",
      "id: t",
      "priority: bogus",
      "metadata:",
      "  priority: core",
      "---",
      "Body",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.priority, "core");
  });

  // #22 item 7: a non-string metadata.id (numeric 123, boolean true) must NOT
  // be used as the frontmatter id — it falls back to the slugified name.
  it("ignores a non-string metadata.id (number or boolean) and falls back to slugified name (#22)", () => {
    const numericMetaId = parseFrontmatter(
      [
        "---",
        "name: Numeric Meta Id",
        "metadata:",
        "  id: 123",
        "---",
        "Body",
      ].join("\n"),
    );
    assert.ok(numericMetaId.frontmatter);
    assert.equal(numericMetaId.frontmatter.id, "numeric-meta-id");
    assert.equal(numericMetaId.frontmatter.metadata?.id, 123);

    const booleanMetaId = parseFrontmatter(
      [
        "---",
        "name: Boolean Meta Id",
        "metadata:",
        "  id: true",
        "---",
        "Body",
      ].join("\n"),
    );
    assert.ok(booleanMetaId.frontmatter);
    assert.equal(booleanMetaId.frontmatter.id, "boolean-meta-id");
    assert.equal(booleanMetaId.frontmatter.metadata?.id, true);
  });

  // #22 item 8: an indented line that happens to look like "priority: core"
  // under a block-scalar `description: |` must NOT be picked up as a real
  // top-level (or metadata) key.
  it("ignores an indented line under a block scalar instead of misreading it as a key (#22)", () => {
    const content = [
      "---",
      "id: block-scalar",
      "description: |",
      "  priority: core",
      "---",
      "Body",
    ].join("\n");
    const { frontmatter } = parseFrontmatter(content);
    assert.ok(frontmatter);
    assert.equal(frontmatter.id, "block-scalar");
    // No valid top-level or metadata priority was actually declared, so the
    // indented "priority: core" line must NOT leak through as "core".
    assert.equal(frontmatter.priority, "domain");
  });
});

describe("serializeFrontmatter", () => {
  it("round-trips correctly", () => {
    const original = {
      id: "github-actions",
      name: "GitHub Actions",
      description: "CI workflow rules",
      keywords: ["ci", "workflow"],
      patterns: ["ci_pipeline"],
      priority: "domain" as const,
      triggers: { task: true, plan: true, edit: false },
      metadata: { loadout_inject: "session-start", stale_after_min: 60 },
    };
    const serialized = serializeFrontmatter(original);
    const { frontmatter } = parseFrontmatter(serialized + "\n\nBody");
    assert.ok(frontmatter);
    assert.equal(frontmatter.id, original.id);
    assert.equal(frontmatter.name, original.name);
    assert.equal(frontmatter.description, original.description);
    assert.deepEqual(frontmatter.keywords, original.keywords);
    assert.deepEqual(frontmatter.patterns, original.patterns);
    assert.equal(frontmatter.priority, original.priority);
    assert.deepEqual(frontmatter.triggers, original.triggers);
    assert.deepEqual(frontmatter.metadata, original.metadata);
  });

  it("omits empty patterns", () => {
    const fm = {
      id: "test",
      keywords: ["x"],
      patterns: [],
      priority: "core" as const,
      triggers: { task: true, plan: true, edit: false },
    };
    const serialized = serializeFrontmatter(fm);
    assert.ok(!serialized.includes("patterns:"));
  });
});
