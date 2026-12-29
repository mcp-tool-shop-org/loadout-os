/**
 * Types for claude-memories.
 *
 * Re-exports kernel types from ai-loadout and defines
 * memory-specific types for MEMORY.md analysis.
 */

export type {
  Priority,
  Triggers,
  LoadMode,
  LoadoutEntry,
  Budget,
  LoadoutIndex,
  Frontmatter,
  MatchResult,
  ValidationIssue,
  IssueSeverity,
} from "@mcptoolshop/ai-loadout";

export { DEFAULT_TRIGGERS } from "@mcptoolshop/ai-loadout";

// ── Memory-specific types ──────────────────────────────────────

/** Source for entry IDs when a topic file's frontmatter has no explicit `id:` field. */
export type IdSource = "title" | "name";

/** A detected section in MEMORY.md */
export interface MemorySection {
  heading: string;       // e.g. "Active", "Products", "Workflows"
  level: number;         // heading level (1-6)
  entries: MemoryRef[];  // parsed references within this section
  startLine: number;
  endLine: number;
}

/** A single reference parsed from MEMORY.md or a linked sub-index */
export interface MemoryRef {
  name: string;          // e.g. "AI Loadout"
  description: string;   // e.g. "routing core for agent knowledge packs (v1.0.3)"
  path: string;          // e.g. "memory/ai-loadout.md"
  line: number;          // source line in MEMORY.md or sub-index
  subindex?: boolean;    // true when parsed from a sub-index file rather than MEMORY.md
  subindexPath?: string; // relative path of the sub-index file
  defaultPriority?: import("@mcptoolshop/ai-loadout").Priority; // sub-index default priority (e.g. manual for archive)
}

/**
 * FT-MR3: a structured signal emitted during analysis / index generation.
 *
 * Unresolved-ref, missing-topic-file, and orphan signals used to live only in
 * flat `string[]` arrays (`missingFiles` / `orphanFiles`), and the CLI moved a
 * one-line summary into the index command. That is lossy: severity, a machine
 * code, the source line, and a hint are all dropped. `Diagnostic` is the typed
 * channel — library consumers read structured data, the CLI renders it
 * uniformly, and nothing is written to stderr. The flat arrays remain as
 * derived back-compat views.
 */
export interface Diagnostic {
  severity: "error" | "warning" | "info";
  code: string;          // e.g. "MISSING_TOPIC_FILE", "ORPHAN_TOPIC_FILE"
  message: string;       // human-readable description
  refPath?: string;      // the reference / file path this signal concerns
  line?: number;         // source line in MEMORY.md, when known
  hint?: string;         // actionable remediation hint
}

/** Cached in-memory snapshot of one resolved topic file captured during `analyzeMemoryMd`. */
export interface MemoryFileSnapshot {
  resolvedPath: string;
  content: string;
  frontmatter: import("@mcptoolshop/ai-loadout").Frontmatter | null;
  metadata: Record<string, string | number | boolean>;
  isSubindex: boolean;
  defaultPriority?: import("@mcptoolshop/ai-loadout").Priority;
  explicitId?: string;
  explicitPriority?: import("@mcptoolshop/ai-loadout").Priority;
  tokensEst: number;
}

/** Shared in-memory snapshot captured by `analyzeMemoryMd` for single-pass `generateIndex` + `validateMemory`. */
export interface MemoryStoreSnapshot {
  memoryContent: string;
  memoryFrontmatter: import("@mcptoolshop/ai-loadout").Frontmatter | null;
  memoryMetadata: Record<string, string | number | boolean>;
  hasNamedSubindex: boolean;
  /** Parsed `<store>/.loadout.json` object, or `null` when absent/malformed. */
  storeConfig: Record<string, unknown> | null;
  /** Stat signature of `<store>/.loadout.json` when captured (null when absent). */
  storeConfigStat: { mtimeMs: number; size: number } | null;
  /** Map from canonical resolved path key -> captured file snapshot. */
  files: Record<string, MemoryFileSnapshot>;
  /** Map from ref lookup key -> canonical file key in `files`. */
  refToFileKey: Record<string, string>;
}

/** Analysis report for a MEMORY.md file */
export interface MemoryAnalysis {
  filePath: string;
  sections: MemorySection[];
  refs: MemoryRef[];
  subindexFiles?: string[];  // sub-index files linked from MEMORY.md (not emitted as entries)
  subindexEntryCounts?: Record<string, number>; // direct entry count per discovered sub-index file
  orphanFiles: string[];     // topic files not referenced in MEMORY.md or sub-indexes (derived view of diagnostics)
  missingFiles: string[];    // referenced paths that don't exist on disk (derived view of diagnostics)
  diagnostics: Diagnostic[]; // FT-MR3: structured signals (back-compat superset of the flat arrays)
  totalTokens: number;
  inlineTokens: number;      // tokens in MEMORY.md itself
  topicTokens: number;       // sum of all referenced topic file tokens
  /** Optional non-enumerable in-memory snapshot shared with `generateIndex` and `validateMemory`. */
  snapshot?: MemoryStoreSnapshot;
}

/** Memory index — extends LoadoutIndex with memory-specific metadata */
export interface MemoryIndex {
  version: string;
  generated: string;
  source: string;            // path to MEMORY.md
  entries: import("@mcptoolshop/ai-loadout").LoadoutEntry[];
  budget: import("@mcptoolshop/ai-loadout").Budget;
  lazyLoad?: boolean;
}
