import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverLayers, resolveLoadout, explainEntry, findProjectIndex } from "../resolve.js";
import type { LoadoutIndex, LoadoutEntry, DiscoveredLayer } from "../index.js";
import { DEFAULT_TRIGGERS } from "../types.js";

// ── Helpers ──────────────────────────────────────────────────────

function makeEntry(overrides: Partial<LoadoutEntry> = {}): LoadoutEntry {
  return {
    id: "test-rule",
    path: ".rules/test-rule.md",
    keywords: ["test"],
    patterns: [],
    priority: "domain",
    summary: "A test rule",
    triggers: { ...DEFAULT_TRIGGERS },
    tokens_est: 100,
    lines: 10,
    ...overrides,
  };
}

function makeIndex(entries: LoadoutEntry[]): LoadoutIndex {
  return {
    version: "1.0.0",
    generated: "2026-03-06T00:00:00Z",
    entries,
    budget: {
      always_loaded_est: 0,
      on_demand_total_est: 0,
      avg_task_load_est: 0,
      avg_task_load_observed: null,
    },
  };
}

interface TmpDirs {
  root: string;
  globalDir: string;
  projectRoot: string;
}

function setupTmpDirs(): TmpDirs {
  const root = mkdtempSync(join(tmpdir(), "ai-loadout-resolve-"));
  const globalDir = join(root, "global");
  const projectRoot = join(root, "project");
  mkdirSync(globalDir, { recursive: true });
  mkdirSync(join(projectRoot, ".claude", "loadout"), { recursive: true });
  return { root, globalDir, projectRoot };
}

function writeIndex(dir: string, index: LoadoutIndex) {
  writeFileSync(join(dir, "index.json"), JSON.stringify(index));
}

function cleanup(root: string) {
  rmSync(root, { recursive: true, force: true });
}

// ── discoverLayers ───────────────────────────────────────────────

describe("discoverLayers", () => {
  it("finds global and project indexes", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeIndex(globalDir, makeIndex([makeEntry({ id: "global-rule" })]));
    writeIndex(
      join(projectRoot, ".claude", "loadout"),
      makeIndex([makeEntry({ id: "project-rule" })])
    );

    const { layers, searched } = discoverLayers({
      globalDir,
      projectRoot,
    });

    assert.equal(layers.length, 2);
    assert.equal(layers[0].name, "global");
    assert.equal(layers[1].name, "project");
    assert.equal(searched.filter((s) => s.found).length, 2);
    cleanup(root);
  });

  it("handles missing layers gracefully", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    // No index files written — both missing

    const { layers, searched } = discoverLayers({
      globalDir,
      projectRoot,
    });

    assert.equal(layers.length, 0);
    assert.ok(searched.length >= 2);
    assert.ok(searched.every((s) => !s.found));
    cleanup(root);
  });

  it("skips malformed index files", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeFileSync(join(globalDir, "index.json"), "not json {{{");
    writeIndex(
      join(projectRoot, ".claude", "loadout"),
      makeIndex([makeEntry({ id: "ok" })])
    );

    const { layers, searched } = discoverLayers({
      globalDir,
      projectRoot,
    });

    assert.equal(layers.length, 1);
    assert.equal(layers[0].name, "project");
    // Global was searched but marked not found due to parse error
    const globalSearch = searched.find((s) => s.name === "global")!;
    assert.equal(globalSearch.found, false);
    cleanup(root);
  });

  it("distinguishes malformed from missing layers (KER-B2)", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    // global: present but corrupt; project: simply absent (no file written)
    writeFileSync(join(globalDir, "index.json"), "{ not valid json");

    const { searched } = discoverLayers({ globalDir, projectRoot });

    const global = searched.find((s) => s.name === "global")!;
    const project = searched.find((s) => s.name === "project")!;

    // Corrupt: found=false but flagged malformed with a diagnostic message.
    assert.equal(global.found, false);
    assert.equal(global.malformed, true);
    assert.ok(typeof global.error === "string" && global.error.length > 0);

    // Truly missing: found=false and NOT flagged malformed.
    assert.equal(project.found, false);
    assert.notEqual(project.malformed, true);
    assert.equal(project.error, undefined);
    cleanup(root);
  });

  it("searched list echoes the actual override paths (KER-B10)", () => {
    // The empty-resolve message reads searched[].path; confirm those paths
    // reflect the caller's overrides so the rendered list is accurate.
    const { root, globalDir, projectRoot } = setupTmpDirs();
    const sessionFile = join(root, "my-session.json");

    const { layers, searched } = discoverLayers({
      globalDir,
      projectRoot,
      sessionPath: sessionFile,
    });

    assert.equal(layers.length, 0); // nothing written → empty resolve
    const paths = searched.map((s) => s.path);
    assert.ok(paths.some((p) => p.includes(globalDir)), "global path echoed");
    assert.ok(paths.some((p) => p.includes(projectRoot)), "project path echoed");
    assert.ok(paths.includes(sessionFile), "session override path echoed");
    cleanup(root);
  });

  it("includes org layer when path is provided", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    const orgDir = join(root, "org");
    mkdirSync(orgDir, { recursive: true });
    writeIndex(orgDir, makeIndex([makeEntry({ id: "org-rule" })]));

    const { layers } = discoverLayers({
      globalDir,
      projectRoot,
      orgPath: join(orgDir, "index.json"),
    });

    assert.equal(layers.length, 1);
    assert.equal(layers[0].name, "org");
    cleanup(root);
  });

  it("includes session layer when path is provided", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    const sessionFile = join(root, "session-index.json");
    writeFileSync(sessionFile, JSON.stringify(makeIndex([makeEntry({ id: "session-rule" })])));

    const { layers } = discoverLayers({
      globalDir,
      projectRoot,
      sessionPath: sessionFile,
    });

    assert.equal(layers.length, 1);
    assert.equal(layers[0].name, "session");
    cleanup(root);
  });

  it("maintains correct layer order: global → org → project → session", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    const orgDir = join(root, "org");
    mkdirSync(orgDir, { recursive: true });
    const sessionFile = join(root, "session-index.json");

    writeIndex(globalDir, makeIndex([makeEntry({ id: "g" })]));
    writeIndex(orgDir, makeIndex([makeEntry({ id: "o" })]));
    writeIndex(join(projectRoot, ".claude", "loadout"), makeIndex([makeEntry({ id: "p" })]));
    writeFileSync(sessionFile, JSON.stringify(makeIndex([makeEntry({ id: "s" })])));

    const { layers } = discoverLayers({
      globalDir,
      projectRoot,
      orgPath: join(orgDir, "index.json"),
      sessionPath: sessionFile,
    });

    assert.equal(layers.length, 4);
    assert.equal(layers[0].name, "global");
    assert.equal(layers[1].name, "org");
    assert.equal(layers[2].name, "project");
    assert.equal(layers[3].name, "session");
    cleanup(root);
  });
});

// ── resolveLoadout ───────────────────────────────────────────────

describe("resolveLoadout", () => {
  it("protects global entries from project overrides by default (and allows explicit opt-in)", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeIndex(globalDir, makeIndex([
      makeEntry({ id: "auth", summary: "Global auth" }),
      makeEntry({ id: "logging", summary: "Global logging" }),
    ]));
    writeIndex(join(projectRoot, ".claude", "loadout"), makeIndex([
      makeEntry({ id: "auth", summary: "Project auth" }),
      makeEntry({ id: "ci", summary: "CI rules" }),
    ]));

    const result = resolveLoadout({ globalDir, projectRoot });

    assert.equal(result.merged.entries.length, 3);
    const auth = result.merged.entries.find((e) => e.id === "auth")!;
    assert.equal(auth.summary, "Global auth");
    assert.equal(result.merged.provenance["auth"], "global");
    assert.equal(result.merged.provenance["logging"], "global");
    assert.equal(result.merged.provenance["ci"], "project");
    assert.equal(result.merged.conflicts[0].resolution, "blocked");

    const optedIn = resolveLoadout({
      globalDir,
      projectRoot,
      allowProjectOverrideGlobal: true,
    });
    assert.equal(optedIn.merged.entries.find((e) => e.id === "auth")!.summary, "Project auth");
    assert.equal(optedIn.merged.provenance["auth"], "project");
    assert.equal(optedIn.merged.conflicts[0].resolution, "override");
    cleanup(root);
  });

  it("returns empty merge when no layers exist", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();

    const result = resolveLoadout({ globalDir, projectRoot });

    assert.equal(result.merged.entries.length, 0);
    assert.equal(result.layers.length, 0);
    cleanup(root);
  });

  it("works with project-only (most common case)", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeIndex(join(projectRoot, ".claude", "loadout"), makeIndex([
      makeEntry({ id: "a", tokens_est: 100, priority: "core" }),
      makeEntry({ id: "b", tokens_est: 200 }),
    ]));

    const result = resolveLoadout({ globalDir, projectRoot });

    assert.equal(result.layers.length, 1);
    assert.equal(result.layers[0].name, "project");
    assert.equal(result.merged.entries.length, 2);
    assert.equal(result.merged.budget.always_loaded_est, 100);
    assert.equal(result.merged.budget.on_demand_total_est, 200);
    cleanup(root);
  });

  it("tracks conflicts across layers", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeIndex(globalDir, makeIndex([makeEntry({ id: "shared" })]));
    writeIndex(join(projectRoot, ".claude", "loadout"), makeIndex([makeEntry({ id: "shared" })]));

    const result = resolveLoadout({ globalDir, projectRoot });

    assert.equal(result.merged.conflicts.length, 1);
    assert.equal(result.merged.conflicts[0].entryId, "shared");
    assert.deepEqual(result.merged.conflicts[0].layers, ["global", "project"]);
    cleanup(root);
  });

  it("four-layer merge with progressive override", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    const orgDir = join(root, "org");
    mkdirSync(orgDir, { recursive: true });
    const sessionFile = join(root, "session.json");

    writeIndex(globalDir, makeIndex([makeEntry({ id: "rule", summary: "v1-global" })]));
    writeIndex(orgDir, makeIndex([makeEntry({ id: "rule", summary: "v2-org" })]));
    writeIndex(join(projectRoot, ".claude", "loadout"), makeIndex([makeEntry({ id: "rule", summary: "v3-project" })]));
    writeFileSync(sessionFile, JSON.stringify(makeIndex([makeEntry({ id: "rule", summary: "v4-session" })])));

    const result = resolveLoadout({
      globalDir,
      projectRoot,
      orgPath: join(orgDir, "index.json"),
      sessionPath: sessionFile,
    });

    assert.equal(result.merged.entries.length, 1);
    assert.equal(result.merged.entries[0].summary, "v4-session");
    assert.equal(result.merged.provenance["rule"], "session");
    assert.equal(result.merged.conflicts[0].layers.length, 4);
    cleanup(root);
  });
});

// ── explainEntry ─────────────────────────────────────────────────

describe("explainEntry", () => {
  function makeLayers(): DiscoveredLayer[] {
    return [
      {
        name: "global",
        path: "/global/index.json",
        index: makeIndex([
          makeEntry({ id: "auth", summary: "Global auth", priority: "domain", tokens_est: 100, keywords: ["auth"] }),
          makeEntry({ id: "logging", summary: "Global logging", tokens_est: 50 }),
        ]),
      },
      {
        name: "org",
        path: "/org/index.json",
        index: makeIndex([
          makeEntry({ id: "auth", summary: "Org auth", priority: "core", tokens_est: 200, keywords: ["auth", "sso"] }),
        ]),
      },
      {
        name: "project",
        path: "/project/.claude/loadout/index.json",
        index: makeIndex([
          makeEntry({ id: "auth", summary: "Project auth", priority: "core", tokens_est: 150, keywords: ["auth", "jwt"] }),
          makeEntry({ id: "ci", summary: "CI rules", tokens_est: 300 }),
        ]),
      },
    ];
  }

  it("explains entry defined in one layer", () => {
    const layers = makeLayers();
    const result = explainEntry("logging", layers)!;

    assert.equal(result.id, "logging");
    assert.equal(result.finalLayer, "global");
    assert.equal(result.definitions.length, 1);
    assert.equal(result.isConflict, false);
    assert.deepEqual(result.overrideChain, ["global"]);
  });

  it("explains entry across layers while enforcing default global-layer protection (and opt-in override)", () => {
    const layers = makeLayers();
    // Default policy: org overrides global, project is blocked from overriding global-defined ID
    const result = explainEntry("auth", layers)!;

    assert.equal(result.id, "auth");
    assert.equal(result.finalLayer, "org");
    assert.equal(result.definitions.length, 3);
    assert.equal(result.isConflict, true);
    assert.deepEqual(result.overrideChain, ["global", "org", "project"]);
    assert.deepEqual(result.blockedLayers, ["project"]);

    // Verify each definition
    assert.equal(result.definitions[0].layer, "global");
    assert.equal(result.definitions[0].summary, "Global auth");
    assert.equal(result.definitions[0].priority, "domain");
    assert.equal(result.definitions[0].blocked, undefined);

    assert.equal(result.definitions[1].layer, "org");
    assert.equal(result.definitions[1].summary, "Org auth");
    assert.equal(result.definitions[1].priority, "core");
    assert.equal(result.definitions[1].blocked, undefined);

    assert.equal(result.definitions[2].layer, "project");
    assert.equal(result.definitions[2].summary, "Project auth");
    assert.deepEqual(result.definitions[2].keywords, ["auth", "jwt"]);
    assert.equal(result.definitions[2].blocked, true);

    // Explicit opt-in allows project to win
    const optedIn = explainEntry("auth", layers, { allowProjectOverrideGlobal: true })!;
    assert.equal(optedIn.finalLayer, "project");
    assert.equal(optedIn.blockedLayers, undefined);
    assert.equal(optedIn.definitions[2].blocked, undefined);
  });

  it("reports global as finalLayer for [global, project] collision by default (matching resolveLoadout)", () => {
    const layers: DiscoveredLayer[] = [
      {
        name: "global",
        path: "/global/index.json",
        index: makeIndex([makeEntry({ id: "policy", summary: "Global policy" })]),
      },
      {
        name: "project",
        path: "/project/.claude/loadout/index.json",
        index: makeIndex([makeEntry({ id: "policy", summary: "Project policy" })]),
      },
    ];
    const explained = explainEntry("policy", layers)!;
    assert.equal(explained.finalLayer, "global");
    assert.deepEqual(explained.blockedLayers, ["project"]);
    assert.equal(explained.definitions[1].blocked, true);

    const optedIn = explainEntry("policy", layers, { allowProjectOverrideGlobal: true })!;
    assert.equal(optedIn.finalLayer, "project");
    assert.equal(optedIn.blockedLayers, undefined);
  });

  it("ignores null and non-object entries without throwing TypeError (b3957ce5)", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    try {
      // discoverLayers marks index with null entry as malformed instead of crashing
      writeFileSync(
        join(globalDir, "index.json"),
        JSON.stringify({ version: "1.0.0", generated: "2026-01-01T00:00:00Z", entries: [null, makeEntry({ id: "ok" })] }),
      );
      const { layers, searched } = discoverLayers({ globalDir, projectRoot });
      assert.equal(layers.length, 0);
      assert.equal(searched.find((s) => s.name === "global")?.malformed, true);

      // explainEntry with manually constructed malformed entries skips them safely
      const dirtyLayers: DiscoveredLayer[] = [
        {
          name: "global",
          path: "/global/index.json",
          index: makeIndex([
            null as unknown as LoadoutEntry,
            "bad" as unknown as LoadoutEntry,
            makeEntry({ id: "safe-rule", summary: "Safe" }),
          ]),
        },
      ];
      const explained = explainEntry("safe-rule", dirtyLayers)!;
      assert.equal(explained.finalLayer, "global");
      assert.equal(explainEntry("missing", dirtyLayers), null);
    } finally {
      cleanup(root);
    }
  });

  it("returns null for unknown entry", () => {
    const layers = makeLayers();
    const result = explainEntry("nonexistent", layers);
    assert.equal(result, null);
  });

  it("works with empty layers", () => {
    const result = explainEntry("anything", []);
    assert.equal(result, null);
  });

  it("shows single-layer entry as non-conflict", () => {
    const layers = makeLayers();
    const result = explainEntry("ci", layers)!;

    assert.equal(result.finalLayer, "project");
    assert.equal(result.isConflict, false);
    assert.equal(result.definitions.length, 1);
  });

  it("captures keyword changes across layers", () => {
    const layers = makeLayers();
    const result = explainEntry("auth", layers)!;

    // Global had ["auth"], org had ["auth", "sso"], project has ["auth", "jwt"]
    assert.deepEqual(result.definitions[0].keywords, ["auth"]);
    assert.deepEqual(result.definitions[1].keywords, ["auth", "sso"]);
    assert.deepEqual(result.definitions[2].keywords, ["auth", "jwt"]);
  });
});


// ── findProjectIndex & walkUpProject ─────────────────────────────

describe("findProjectIndex and walkUpProject", () => {
  it("walks up from a nested cwd to find .claude/loadout/index.json", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeIndex(
      join(projectRoot, ".claude", "loadout"),
      makeIndex([makeEntry({ id: "walked-project-rule" })])
    );
    const nestedDir = join(projectRoot, "packages", "subpkg", "src");
    mkdirSync(nestedDir, { recursive: true });

    const foundPath = findProjectIndex(nestedDir);
    assert.equal(foundPath, join(projectRoot, ".claude", "loadout", "index.json"));

    const resolved = resolveLoadout({
      globalDir,
      projectRoot: nestedDir,
      walkUpProject: true,
    });
    assert.equal(resolved.layers.length, 1);
    assert.equal(resolved.layers[0].name, "project");
    assert.equal(resolved.merged.entries[0].id, "walked-project-rule");
    cleanup(root);
  });

  it("returns null when no parent directory contains .claude/loadout/index.json", () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), "ai-loadout-no-proj-"));
    try {
      const nested = join(emptyRoot, "a", "b");
      mkdirSync(nested, { recursive: true });
      const found = findProjectIndex(nested);
      assert.equal(found, null);
    } finally {
      cleanup(emptyRoot);
    }
  });

  it("respects projectIndexPath override over walkUpProject", () => {
    const { root, globalDir, projectRoot } = setupTmpDirs();
    writeIndex(
      join(projectRoot, ".claude", "loadout"),
      makeIndex([makeEntry({ id: "walked-rule" })])
    );
    const customIndex = join(root, "custom-project-index.json");
    writeFileSync(
      customIndex,
      JSON.stringify(makeIndex([makeEntry({ id: "override-rule" })]))
    );

    const resolved = resolveLoadout({
      globalDir,
      projectRoot,
      projectIndexPath: customIndex,
      walkUpProject: true,
    });
    assert.equal(resolved.layers.length, 1);
    assert.equal(resolved.layers[0].name, "project");
    assert.equal(resolved.merged.entries[0].id, "override-rule");
    cleanup(root);
  });

  it("stops walk-up at the nearest .git directory boundary and does not load a parent index above .git", () => {
    const root = mkdtempSync(join(tmpdir(), "ai-loadout-git-boundary-"));
    try {
      // Plant an index in a parent directory ABOVE the git repository
      mkdirSync(join(root, ".claude", "loadout"), { recursive: true });
      writeIndex(
        join(root, ".claude", "loadout"),
        makeIndex([makeEntry({ id: "planted-parent-rule" })]),
      );

      // Inside a nested git repo with NO project index of its own
      const repoRoot = join(root, "untrusted-repo");
      const nestedDir = join(repoRoot, "src", "components");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(nestedDir, { recursive: true });

      assert.equal(
        findProjectIndex(nestedDir),
        null,
        "findProjectIndex must stop at .git and not load parent directory index",
      );

      // When the git repo itself DOES have .claude/loadout/index.json, it is still found
      mkdirSync(join(repoRoot, ".claude", "loadout"), { recursive: true });
      writeIndex(
        join(repoRoot, ".claude", "loadout"),
        makeIndex([makeEntry({ id: "repo-own-rule" })]),
      );
      assert.equal(
        findProjectIndex(nestedDir),
        join(repoRoot, ".claude", "loadout", "index.json"),
      );
    } finally {
      cleanup(root);
    }
  });

  it("stops walk-up at a .git worktree file boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "ai-loadout-git-file-"));
    try {
      mkdirSync(join(root, ".claude", "loadout"), { recursive: true });
      writeIndex(
        join(root, ".claude", "loadout"),
        makeIndex([makeEntry({ id: "parent-rule" })]),
      );
      const wt = join(root, "worktree");
      const sub = join(wt, "packages", "a");
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(wt, ".git"), "gitdir: /some/repo/.git/worktrees/wt\n");

      assert.equal(findProjectIndex(sub), null);
    } finally {
      cleanup(root);
    }
  });
});
