/**
 * Index merge for hierarchical loadouts.
 *
 * Deterministic merge: later layers override earlier ones.
 * Same-ID entries from a later layer replace the earlier version.
 * Conflicts (same keyword, different payload, same priority) are reported.
 */

import type { LoadoutIndex, LoadoutEntry, MergedIndex, MergeConflict, Budget } from "./types.js";

interface LayeredIndex {
  name: string;     // e.g. "global", "org", "project", "task"
  index: LoadoutIndex;
}

export interface MergeOptions {
  /**
   * When true, allow a `project` layer entry to overwrite an existing `global`
   * entry sharing the same `id`. Defaults to `false` so untrusted project
   * indexes cannot shadow global workstation rules.
   */
  allowProjectOverrideGlobal?: boolean;
}

/**
 * Merge multiple loadout indexes in order (earlier → later, later wins),
 * protecting `global`-layer entries from silent `project`-layer overwrites
 * unless `opts.allowProjectOverrideGlobal` is explicitly `true`.
 *
 * Returns a MergedIndex with provenance tracking and conflict reports.
 */
export function mergeIndexes(
  layers: LayeredIndex[],
  opts?: MergeOptions,
): MergedIndex {
  const allowProjectOverrideGlobal = opts?.allowProjectOverrideGlobal === true;
  const entryMap = new Map<string, { entry: LoadoutEntry; layer: string }>();
  const provenance: Record<string, string> = {};
  const conflicts: MergeConflict[] = [];

  // Track which layers define each ID for conflict detection
  const idLayers = new Map<string, string[]>();
  const blockedIds = new Set<string>();

  for (const { name, index } of layers) {
    if (!index || typeof index !== "object" || !Array.isArray(index.entries)) {
      continue;
    }
    for (const entry of index.entries) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof entry.id !== "string" ||
        !entry.id
      ) {
        continue;
      }
      // Track all layers that define this ID
      const existing = idLayers.get(entry.id) ?? [];
      existing.push(name);
      idLayers.set(entry.id, existing);

      // Protect global-defined IDs from untrusted project-layer overwrites by default
      const prev = entryMap.get(entry.id);
      if (
        prev &&
        name === "project" &&
        !allowProjectOverrideGlobal &&
        (prev.layer === "global" || existing.includes("global"))
      ) {
        blockedIds.add(entry.id);
        continue;
      }

      // Later trusted layer overrides earlier (defineProperty avoids __proto__ setter mutation)
      blockedIds.delete(entry.id);
      entryMap.set(entry.id, { entry, layer: name });
      Object.defineProperty(provenance, entry.id, {
        value: name,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  // Report entries defined in multiple layers
  for (const [id, layerNames] of idLayers) {
    if (layerNames.length > 1) {
      conflicts.push({
        entryId: id,
        layers: layerNames,
        resolution: blockedIds.has(id) ? "blocked" : "override",
      });
    }
  }

  const entries = [...entryMap.values()].map((v) => v.entry);

  // Recalculate budget from merged entries (ignore non-finite/negative token estimates)
  const safeTokens = (n: number): number =>
    typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
  const coreTokens = entries
    .filter((e) => e.priority === "core")
    .reduce((sum, e) => sum + safeTokens(e.tokens_est), 0);
  const onDemandTokens = entries
    .filter((e) => e.priority !== "core")
    .reduce((sum, e) => sum + safeTokens(e.tokens_est), 0);
  const domainEntries = entries.filter((e) => e.priority === "domain");
  const avgTaskLoad = domainEntries.length > 0
    ? Math.round(onDemandTokens / domainEntries.length)
    : 0;

  const budget: Budget = {
    always_loaded_est: coreTokens,
    on_demand_total_est: onDemandTokens,
    avg_task_load_est: avgTaskLoad,
    avg_task_load_observed: null,
  };

  return {
    version: "1.0.0",
    generated: new Date().toISOString(),
    entries,
    budget,
    provenance,
    conflicts,
  };
}
