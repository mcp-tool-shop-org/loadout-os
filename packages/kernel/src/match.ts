/**
 * Loadout matcher.
 *
 * Given a task description and a loadout index, returns which payload
 * entries should be loaded, ranked by match strength.
 *
 * Matching is deterministic:
 * - Tokenizes the task into lowercase words
 * - Scores each entry by keyword and pattern overlap (recall-aware)
 * - Returns entries above a minimum score threshold
 * - Core entries are always included (score 1.0)
 * - Manual entries are never auto-included (require explicit lookup)
 */

import type {
  LoadoutIndex,
  LoadoutEntry,
  MatchResult,
  LoadMode,
  ScoreComponents,
} from "./types.js";

// Minimum score to include a domain entry. Exported so callers can see
// (and override via matchLoadout opts) the inclusion threshold.
export const DEFAULT_MIN_SCORE = 0.1;

/**
 * Recall-aware absolute-hit denominator (FT-K1).
 *
 * The original matcher scored domain entries by pure coverage
 * (matched / entry.keywords.length). On the live index, entries average
 * 30.8 keywords each (median 21, p90 71), so a genuine 2-3 keyword
 * topical match on a keyword-rich entry scored ~0.07-0.10 — below the
 * 0.1 inclusion floor and effectively unreachable — while the noise we
 * actually wanted to filter (single incidental hits) sat at 0.1-0.25.
 *
 * Pure coverage punishes keyword-rich entries for being thorough. The
 * fix blends coverage with an *absolute* recall signal: matched / 5.
 * ABSOLUTE_K = 5 means "5 matched keywords is a full-confidence match
 * regardless of how many keywords the entry declares." The blended base
 * is max(coverage, absolute), so:
 *
 *   - A keyword-rich entry can no longer be starved by its own breadth
 *     (a real 2-3 kw match becomes reachable).
 *   - A tiny entry still benefits from high coverage (max() keeps the
 *     stronger of the two signals).
 *
 * Why 5 (not 3 or 10): with a 0.3 practical "genuine match" expectation
 * and the existing 0.1 inclusion floor, ABSOLUTE_K = 5 places the
 * thresholds where we want them:
 *
 *   - 1 incidental hit  → absolute 0.20 → stays below a 0.3 floor (noise filtered)
 *   - 2 genuine hits     → absolute 0.40 → comfortably reachable
 *   - 3 genuine hits     → absolute 0.60 → clearly a match
 *   - 5 genuine hits     → absolute 1.00 → full confidence
 *
 * A larger K (e.g. 10) would push 2-3 kw matches back below the floor;
 * a smaller K (e.g. 3) would let single incidental hits (0.33) cross a
 * 0.3 noise threshold. 5 is the value that keeps genuine multi-keyword
 * matches reachable while single incidental hits stay quiet.
 */
const ABSOLUTE_K = 5;

// ── Options for matchLoadout (FT-K3, additive) ─────────────────
export interface MatchOptions {
  minScore?: number;  // inclusion threshold for domain entries (default DEFAULT_MIN_SCORE)
}

// ── Tokenize a task description into matchable words ───────────
function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 1),
  );
}

// ── Pre-split caches for multi-word keywords & underscore patterns ──
const MAX_SPLIT_CACHE = 4096;
const MULTI_KEYWORD_CACHE = new Map<string, string[]>();
const PATTERN_PARTS_CACHE = new Map<string, string[]>();

/**
 * Fast ASCII check for single-token keywords (no `-`, no ASCII whitespace <= 32,
 * no non-ASCII characters >= 127 that could match `\s`). When true, `kw.split(/[\s-]+/)`
 * is guaranteed to be `[kw]`, avoiding regex execution and array allocation.
 */
function isSingleTokenKeyword(kw: string): boolean {
  for (let i = 0; i < kw.length; i++) {
    const c = kw.charCodeAt(i);
    if (c === 45 || c <= 32 || c >= 127) return false;
  }
  return true;
}

function getKeywordWords(kw: string): string[] {
  let words = MULTI_KEYWORD_CACHE.get(kw);
  if (words !== undefined) return words;
  words = kw.split(/[\s-]+/);
  if (MULTI_KEYWORD_CACHE.size >= MAX_SPLIT_CACHE) {
    MULTI_KEYWORD_CACHE.clear();
  }
  MULTI_KEYWORD_CACHE.set(kw, words);
  return words;
}

function getPatternWords(pattern: string): string[] {
  let words = PATTERN_PARTS_CACHE.get(pattern);
  if (words !== undefined) return words;
  words = pattern.split("_");
  if (PATTERN_PARTS_CACHE.size >= MAX_SPLIT_CACHE) {
    PATTERN_PARTS_CACHE.clear();
  }
  PATTERN_PARTS_CACHE.set(pattern, words);
  return words;
}

// ── Score a single entry against task tokens ───────────────────
function scoreEntry(
  entry: LoadoutEntry,
  taskTokens: Set<string>,
): {
  score: number;
  matchedKeywords: string[];
  matchedPatterns: string[];
  scoreComponents?: ScoreComponents;
} {
  // Core entries always match
  if (entry.priority === "core") {
    return { score: 1.0, matchedKeywords: [], matchedPatterns: [] };
  }

  // Manual entries never auto-match
  if (entry.priority === "manual") {
    return { score: 0, matchedKeywords: [], matchedPatterns: [] };
  }

  // Domain entries: score by keyword and pattern overlap
  const matchedKeywords: string[] = [];
  const matchedPatterns: string[] = [];

  // Keyword matching: fast path for single-word keywords (zero regex/array alloc);
  // cached split for multi-word / hyphenated keywords.
  const keywords = entry.keywords;
  for (let i = 0; i < keywords.length; i++) {
    const kw = keywords[i];
    if (isSingleTokenKeyword(kw)) {
      if (taskTokens.has(kw)) {
        matchedKeywords.push(kw);
      }
    } else {
      const kwWords = getKeywordWords(kw);
      let allPresent = true;
      for (let j = 0; j < kwWords.length; j++) {
        if (!taskTokens.has(kwWords[j])) {
          allPresent = false;
          break;
        }
      }
      if (allPresent) {
        matchedKeywords.push(kw);
      }
    }
  }

  // Pattern matching: fast path when no underscore; cached split otherwise.
  const patterns = entry.patterns;
  for (let i = 0; i < patterns.length; i++) {
    const pattern = patterns[i];
    if (pattern.indexOf("_") === -1) {
      if (taskTokens.has(pattern)) {
        matchedPatterns.push(pattern);
      }
    } else {
      const patternWords = getPatternWords(pattern);
      for (let j = 0; j < patternWords.length; j++) {
        if (taskTokens.has(patternWords[j])) {
          matchedPatterns.push(pattern);
          break;
        }
      }
    }
  }

  // FT-K1: recall-aware blend.
  // coverage = the old pure metric (matched / declared keyword count).
  // absolute = recall signal (matched / ABSOLUTE_K) — independent of how
  //            many keywords the entry declares.
  // base     = max(coverage, absolute) — keeps the stronger of the two,
  //            so keyword-rich entries are not starved by their breadth
  //            and tiny entries still benefit from high coverage.
  const matched = matchedKeywords.length;
  const coverage =
    entry.keywords.length > 0 ? matched / entry.keywords.length : 0;
  const absolute = matched / ABSOLUTE_K;
  const base = Math.max(coverage, absolute);

  const patternBonus =
    entry.patterns.length > 0 && matchedPatterns.length > 0 ? 0.2 : 0;

  const score = Math.min(1.0, base + patternBonus);

  const scoreComponents: ScoreComponents = {
    matched,
    coverage,
    absolute,
    base,
    patternBonus,
  };

  return { score, matchedKeywords, matchedPatterns, scoreComponents };
}

// ── Match a task against a loadout index ────────────────────────
// Returns entries that should be loaded, sorted by score (highest first).
//
// FT-K3: `opts.minScore` overrides the inclusion threshold; the 2-arg
// call form is unchanged and defaults to DEFAULT_MIN_SCORE.
export function matchLoadout(
  task: string,
  index: LoadoutIndex,
  opts?: MatchOptions,
): MatchResult[] {
  const rawMin = opts?.minScore;
  const minScore =
    typeof rawMin === "number" && Number.isFinite(rawMin)
      ? rawMin
      : DEFAULT_MIN_SCORE;
  const taskTokens = tokenize(task);
  const results: MatchResult[] = [];

  for (const entry of index.entries) {
    if (entry.priority === "manual") continue;
    const { score, matchedKeywords, matchedPatterns, scoreComponents } =
      scoreEntry(entry, taskTokens);

    if (score >= minScore) {
      const mode: LoadMode = entry.priority === "core" ? "eager" : "lazy";

      const reason = entry.priority === "core"
        ? "core: always loaded"
        : matchedKeywords.length > 0 && matchedPatterns.length > 0
          ? `keywords [${matchedKeywords.join(", ")}] + patterns [${matchedPatterns.join(", ")}]`
          : matchedKeywords.length > 0
            ? `keywords [${matchedKeywords.join(", ")}]`
            : `patterns [${matchedPatterns.join(", ")}]`;

      const result: MatchResult = {
        entry,
        score,
        matchedKeywords,
        matchedPatterns,
        reason,
        mode,
      };
      // Additive: only domain entries produce a component breakdown.
      if (scoreComponents) result.scoreComponents = scoreComponents;

      results.push(result);
    }
  }

  // Sort by score descending, then by token cost ascending (prefer cheaper)
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aTokens = Number.isFinite(a.entry.tokens_est) ? a.entry.tokens_est : 0;
    const bTokens = Number.isFinite(b.entry.tokens_est) ? b.entry.tokens_est : 0;
    return aTokens - bTokens;
  });

  return results;
}

// ── Look up a specific entry by ID ─────────────────────────────
// For manual entries or explicit lookup.
export function lookupEntry(
  id: string,
  index: LoadoutIndex,
): LoadoutEntry | undefined {
  return index.entries.find((e) => e.id === id);
}
