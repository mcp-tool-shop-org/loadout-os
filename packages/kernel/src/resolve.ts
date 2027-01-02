/**
 * Layer resolver for hierarchical loadouts.
 *
 * Discovers loadout indexes from canonical locations, loads them,
 * and merges them deterministically. Provides provenance and
 * per-entry explanation for debugging "why did this rule win?"
 *
 * Canonical layer stack (earlier → later, later wins):
 *   1. global   — ~/.ai-loadout/index.json
 *   2. org      — explicit path or $AI_LOADOUT_ORG
 *   3. project  — <cwd>/.claude/loadout/index.json
 *   4. session  — explicit path or $AI_LOADOUT_SESSION
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import type { LoadoutIndex, MergedIndex, Priority } from "./types.js";
import { mergeIndexes, type MergeOptions } from "./merge.js";

// ── Types ────────────────────────────────────────────────────────

/** A layer that was discovered and loaded. */
export interface DiscoveredLayer {
  name: string;           // "global" | "org" | "project" | "session"
  path: string;           // absolute path to the index.json
  index: LoadoutIndex;
}

/** A layer search location and whether it was found. */
export interface SearchedLayer {
  name: string;
  path: string;
  found: boolean;
  /**
   * The file exists on disk but its JSON could not be parsed. Distinct from
   * `found: false` (file absent) so callers don't report a present-but-corrupt
   * layer as "not found" — that's misleading. Additive/optional: undefined
   * means "not malformed" (either absent, or found and parsed fine).
   */
  malformed?: boolean;
  /** Parse error message when `malformed` is true (for diagnostics). */
  error?: string;
}

/** Result of resolving the full layer stack. */
export interface ResolvedLoadout {
  merged: MergedIndex;
  layers: DiscoveredLayer[];     // layers that were found and loaded
  searched: SearchedLayer[];     // all locations checked
}

/** One layer's definition of a specific entry. */
export interface EntryDefinition {
  layer: string;
  summary: string;
  priority: Priority;
  tokens: number;
  keywords: string[];
  path: string;
  /** True when merge policy blocked this layer from overriding an earlier global rule. */
  blocked?: boolean;
}

/** Explanation of how one entry was resolved across layers. */
export interface EntryExplanation {
  id: string;
  finalLayer: string;                   // which layer the winning version came from
  definitions: EntryDefinition[];       // every layer that defined this entry (in order)
  overrideChain: string[];              // layer names in override order
  isConflict: boolean;                  // defined in multiple layers
  /** Layers whose override attempt was blocked by default global-layer protection. */
  blockedLayers?: string[];
}

// ── Options ──────────────────────────────────────────────────────

export interface ResolveOptions {
  /** Override the project root (default: cwd). */
  projectRoot?: string;
  /** Explicit project-level index path. Falls back to $AI_LOADOUT_PROJECT_INDEX or walking up from projectRoot. */
  projectIndexPath?: string;
  /** Walk up from projectRoot to the first parent directory holding `.claude/loadout/index.json`. */
  walkUpProject?: boolean;
  /** Override the global directory (default: ~/.ai-loadout). */
  globalDir?: string;
  /** Explicit org-level index path. Falls back to $AI_LOADOUT_ORG. */
  orgPath?: string;
  /** Explicit session overlay index path. Falls back to $AI_LOADOUT_SESSION. */
  sessionPath?: string;
  /**
   * When true, allow `project`-layer entries to overwrite `global`-layer entries
   * with the same `id`. Defaults to `false` to protect global rules.
   */
  allowProjectOverrideGlobal?: boolean;
}

// ── Project Index Walk-up ────────────────────────────────────────

/**
 * Walk up from `startDir` to the first directory containing `.claude/loadout/index.json`.
 * Stops after checking the nearest `.git` directory/file boundary or the user home
 * directory (and never climbs into the filesystem root), returning `null` if none exists.
 */
export function findProjectIndex(startDir: string): string | null {
  const home = resolvePath(homedir());
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const homeNorm = norm(home);

  let current = resolvePath(startDir);
  while (true) {
    const candidate = join(current, ".claude", "loadout", "index.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    // Stop after checking the nearest git repository boundary (.git dir or worktree file)
    if (existsSync(join(current, ".git"))) {
      return null;
    }
    // Stop after checking the user home directory boundary
    if (norm(current) === homeNorm) {
      return null;
    }
    const parent = dirname(current);
    // Stop before climbing into the filesystem root (or if already at root)
    if (parent === current || dirname(parent) === parent) {
      return null;
    }
    current = parent;
  }
}

// ── Discovery ────────────────────────────────────────────────────

/**
 * Discover canonical layer locations and load any that exist.
 *
 * Missing layers are normal — most setups only have project-level.
 * The resolver never guesses; it looks in fixed places in a fixed order.
 */
export function discoverLayers(opts?: ResolveOptions): {
  layers: DiscoveredLayer[];
  searched: SearchedLayer[];
} {
  const projectRoot = resolvePath(opts?.projectRoot ?? process.cwd());
  const globalDir = opts?.globalDir ?? join(homedir(), ".ai-loadout");
  const orgPath = opts?.orgPath ?? process.env.AI_LOADOUT_ORG ?? null;
  const sessionPath = opts?.sessionPath ?? process.env.AI_LOADOUT_SESSION ?? null;
  const envProjectIndex = opts?.projectIndexPath ?? process.env.AI_LOADOUT_PROJECT_INDEX ?? null;

  const candidates: { name: string; path: string }[] = [
    { name: "global", path: join(globalDir, "index.json") },
  ];

  if (orgPath) {
    candidates.push({ name: "org", path: resolvePath(orgPath) });
  }

  let projectPath: string;
  if (envProjectIndex && envProjectIndex.trim()) {
    projectPath = resolvePath(envProjectIndex.trim());
  } else if (opts?.walkUpProject) {
    projectPath =
      findProjectIndex(projectRoot) ??
      join(projectRoot, ".claude", "loadout", "index.json");
  } else {
    projectPath = join(projectRoot, ".claude", "loadout", "index.json");
  }

  candidates.push({
    name: "project",
    path: projectPath,
  });

  if (sessionPath) {
    candidates.push({ name: "session", path: resolvePath(sessionPath) });
  }

  const layers: DiscoveredLayer[] = [];
  const searched: SearchedLayer[] = [];

  for (const { name, path } of candidates) {
    const found = existsSync(path);
    searched.push({ name, path, found });

    if (found) {
      try {
        const raw = readFileSync(path, "utf-8");
        const index = JSON.parse(raw) as LoadoutIndex;
        if (!index || typeof index !== "object" || Array.isArray(index) || !Array.isArray(index.entries)) {
          throw new Error("Index JSON is missing entries[] array");
        }
        if (index.entries.some((e) => !e || typeof e !== "object" || Array.isArray(e))) {
          throw new Error("Index JSON contains null or non-object entries");
        }
        layers.push({ name, path, index });
      } catch (e) {
        // Malformed file — skip it (don't sink the whole resolve), but record
        // that it was malformed (not merely absent) so callers can report the
        // difference. A present-but-corrupt file shown as "not found" hides a
        // problem the user needs to fix.
        const rec = searched[searched.length - 1];
        rec.found = false;
        rec.malformed = true;
        rec.error = (e as Error).message;
      }
    }
  }

  return { layers, searched };
}

// ── Resolution ───────────────────────────────────────────────────

/**
 * Resolve the full loadout by discovering layers and merging them.
 *
 * Returns the merged index, the layers that contributed, and all
 * locations that were searched.
 */
export function resolveLoadout(opts?: ResolveOptions): ResolvedLoadout {
  const { layers, searched } = discoverLayers(opts);

  const merged = mergeIndexes(
    layers.map((l) => ({ name: l.name, index: l.index })),
    { allowProjectOverrideGlobal: opts?.allowProjectOverrideGlobal },
  );

  return { merged, layers, searched };
}

// ── Explanation ──────────────────────────────────────────────────

/**
 * Explain how a specific entry was resolved across layers.
 *
 * Mirrors `mergeIndexes` policy exactly: protects `global`-defined IDs from
 * `project`-layer overrides unless `opts.allowProjectOverrideGlobal === true`.
 * Shows every layer that defined it, the override chain, blocked attempts, and
 * the actual winning layer.
 */
export function explainEntry(
  entryId: string,
  layers: DiscoveredLayer[],
  opts?: MergeOptions,
): EntryExplanation | null {
  const allowProjectOverrideGlobal = opts?.allowProjectOverrideGlobal === true;
  const definitions: EntryDefinition[] = [];
  const overrideChain: string[] = [];
  const blockedLayers: string[] = [];
  let finalLayer = "";
  let hasGlobal = false;

  for (const layer of layers) {
    if (!layer?.index || !Array.isArray(layer.index.entries)) {
      continue;
    }
    const entry = layer.index.entries.find(
      (e) => e && typeof e === "object" && !Array.isArray(e) && e.id === entryId,
    );
    if (!entry) {
      continue;
    }

    const isBlocked =
      Boolean(finalLayer) &&
      layer.name === "project" &&
      !allowProjectOverrideGlobal &&
      (finalLayer === "global" || hasGlobal);

    definitions.push({
      layer: layer.name,
      summary: entry.summary,
      priority: entry.priority,
      tokens: entry.tokens_est,
      keywords: Array.isArray(entry.keywords) ? entry.keywords : [],
      path: entry.path,
      ...(isBlocked ? { blocked: true } : {}),
    });
    overrideChain.push(layer.name);
    if (layer.name === "global") {
      hasGlobal = true;
    }
    if (isBlocked) {
      blockedLayers.push(layer.name);
    } else {
      finalLayer = layer.name;
    }
  }

  if (definitions.length === 0) {
    return null; // Entry not found in any layer
  }

  return {
    id: entryId,
    finalLayer,
    definitions,
    overrideChain,
    isConflict: definitions.length > 1,
    ...(blockedLayers.length > 0 ? { blockedLayers } : {}),
  };
}
