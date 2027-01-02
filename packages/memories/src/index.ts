// ── Types ──────────────────────────────────────────────────────
export type {
  IdSource,
  MemorySection,
  MemoryRef,
  MemoryFileSnapshot,
  MemoryStoreSnapshot,
  MemoryAnalysis,
  MemoryIndex,
  Diagnostic,
} from "./types.js";

// Re-export kernel types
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
} from "./types.js";

export { DEFAULT_TRIGGERS } from "./types.js";

// ── Parser ────────────────────────────────────────────────────
export { parseMemoryMd } from "./parser.js";

// ── Analyzer ──────────────────────────────────────────────────
export {
  analyzeMemoryMd,
  extractKeywords,
  detectSubindex,
  classifySubindexFromMetadata,
  frontmatterHooks,
  snapshotFileKey,
  snapshotRefKey,
} from "./analyze.js";
export type { AnalyzeMemoryOptions } from "./analyze.js";

// ── Index Generator ───────────────────────────────────────────
export {
  generateIndex,
  extractKeywordsFromTitle,
  nameToId,
  hasExplicitId,
  hasExplicitPriority,
  resolveStoreIdSource,
} from "./index-gen.js";
export type { GenerateIndexOptions } from "./index-gen.js";

// ── Validator ─────────────────────────────────────────────────
export {
  validateMemory,
  validateMemoryIndex,
  summariesMatch,
  DEFAULT_MAX_MEMORY_LINES,
  DEFAULT_MAX_MEMORY_BYTES,
} from "./validate.js";
export type { ValidateMemoryOptions } from "./validate.js";

// ── Sync & Placement ──────────────────────────────────────────
export {
  syncSummaries,
  placeOrMoveEntry,
  resolveTargetIndexFile,
} from "./sync.js";
export type { SyncChange, SyncSummariesResult, PlaceMoveResult } from "./sync.js";

// ── Split ─────────────────────────────────────────────────────
export {
  splitMemoryStore,
  parseSplitRules,
  loadSplitRulesFile,
  normalizeSubindexFilename,
  SplitError,
} from "./split.js";
export type {
  SplitMatcher,
  SplitRule,
  SplitRulesConfig,
  SplitSubindexSummary,
  SplitResult,
  SplitMemoryOptions,
  ProposedSplitFiles,
} from "./split.js";

// ── Path resolution & store containment ───────────────────────
export {
  resolveRefPath,
  resolveRefPathInStore,
  normalizeStorePath,
  resolveCanonicalStorePath,
  isPathInsideStoreRoot,
  isCanonicalInsideStoreRoot,
  assertContainedWriteTarget,
  writeAtomicInStore,
} from "./paths.js";

// ── Shared CLI value parsing ──────────────────────────────────
export function parseIdSourceValue(raw: string | undefined): import("./types.js").IdSource | undefined {
  if (raw === undefined) return undefined;
  const val = raw.trim().toLowerCase();
  if (val === "title" || val === "name") return val;
  throw new Error(`Invalid --id-source "${raw}": expected "title" or "name"`);
}

// ── Stats ─────────────────────────────────────────────────────
export { generateStats, formatStats } from "./stats.js";
export type { StatsReport } from "./stats.js";
