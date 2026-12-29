// ── Types ──────────────────────────────────────────────────────
export type {
  Priority,
  Triggers,
  LoadMode,
  VerificationStatus,
  LoadoutEntry,
  Budget,
  LoadoutIndex,
  Frontmatter,
  MatchResult,
  ScoreComponents,
  UsageEvent,
  MergeConflict,
  MergedIndex,
  IssueSeverity,
  ValidationIssue,
} from "./types.js";

export { DEFAULT_TRIGGERS } from "./types.js";

// ── Frontmatter ────────────────────────────────────────────────
export { parseFrontmatter, serializeFrontmatter } from "./frontmatter.js";

// ── Tokens ─────────────────────────────────────────────────────
export { estimateTokens } from "./tokens.js";

// ── Matcher ────────────────────────────────────────────────────
export { matchLoadout, lookupEntry, DEFAULT_MIN_SCORE } from "./match.js";
export type { MatchOptions } from "./match.js";

// ── Validator ──────────────────────────────────────────────────
export { validateIndex } from "./validate.js";

// ── Merge ─────────────────────────────────────────────────────
export { mergeIndexes } from "./merge.js";
export type { MergeOptions } from "./merge.js";

// ── Usage ─────────────────────────────────────────────────────
export { recordUsage, readUsage, readUsageWithStats, summarizeUsage, summaryToJSON } from "./usage.js";
export type { UsageSummary, UsageSummaryJSON } from "./usage.js";

// ── Analysis ──────────────────────────────────────────────────
export { findDeadEntries, findKeywordOverlaps, analyzeBudget } from "./analysis.js";
export type { DeadEntry, KeywordOverlap, BudgetBreakdown } from "./analysis.js";

// ── Resolver ─────────────────────────────────────────────────
export { discoverLayers, resolveLoadout, explainEntry, findProjectIndex } from "./resolve.js";
export type {
  DiscoveredLayer,
  SearchedLayer,
  ResolvedLoadout,
  EntryDefinition,
  EntryExplanation,
  ResolveOptions,
} from "./resolve.js";

// ── Runtime (Agent Contract) ─────────────────────────────────
export { planLoad, recordLoad, manualLookup } from "./runtime.js";
export type { RuntimeOptions, LoadPlan } from "./runtime.js";

// ── Shared CLI & I/O helpers ─────────────────────────────────
export {
  hasFlag,
  getFlagValue,
  diagnoseFlagValue,
  parsePositionalArgs,
  writeAtomic,
} from "./cli-helpers.js";
