/**
 * Memory validator.
 *
 * Validates MEMORY.md + topic files for structural issues.
 * Uses ai-loadout's validateIndex for the dispatch table,
 * and adds memory-specific checks (including loader limits, sub-index links,
 * and summary drift against frontmatter descriptions).
 */

import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { validateIndex as validateLoadoutIndex } from "@mcptoolshop/ai-loadout";
import type { Frontmatter, ValidationIssue } from "@mcptoolshop/ai-loadout";
import type {
  IdSource,
  MemoryAnalysis,
  MemoryFileSnapshot,
  MemoryIndex,
  MemoryStoreSnapshot,
} from "./types.js";
import { readExplicitId, nameToId, readStoreConfig, resolveStoreIdSource } from "./index-gen.js";
import { frontmatterHooks, snapshotFileKey, snapshotRefKey } from "./analyze.js";
import { resolveRefPath } from "./paths.js";

/** ROADMAP Phase 2 (MEM-004): derived ids longer than this are flagged. */
const MAX_ID_LENGTH = 60;

/**
 * Default MEMORY.md loader limits (Part B.3).
 * Claude Code truncates MEMORY.md past ~200 lines or ~25 KB
 * (measured 2026-11-08: a 242-line / 33 KB index was cut at line 194).
 */
export const DEFAULT_MAX_MEMORY_LINES = 180;
export const DEFAULT_MAX_MEMORY_BYTES = 24_000;

export interface ValidateMemoryOptions {
  /** Max allowed lines in MEMORY.md (default 180; passing explicitly opts in to error severity). */
  maxLines?: number;
  /** Max allowed UTF-8 bytes in MEMORY.md (default 24,000; passing explicitly opts in to error severity). */
  maxBytes?: number;
  /** Whether exceeding MEMORY.md limits is an error rather than a warning (default: false unless store or caller opts in). */
  enforceLimits?: boolean;
  /** Explicit ID source override (`"title"` or `"name"`). Wins over store setting and mode default. */
  idSource?: IdSource;
  /** True when validating a project store (`--project`), shifting the default `idSource` from `"title"` to `"name"`. */
  projectMode?: boolean;
}

/**
 * Inspect MEMORY.md frontmatter and optional `<store>/.loadout.json` config to see
 * whether the store opted in to enforcing MEMORY_LIMIT_EXCEEDED as an error (Q5-1b).
 */
function resolveStoreLimitOptIn(
  memoryFilePath: string,
  rawMemory: string,
  snapshot?: MemoryStoreSnapshot,
): { optedIn: boolean; maxLines?: number; maxBytes?: number } {
  let optedIn = false;
  let maxLines: number | undefined;
  let maxBytes: number | undefined;

  // #14: use the always-present `metadata` field (not `frontmatter?.metadata`)
  // so MEMORY.md/sub-index frontmatter holding ONLY opt-in keys — no `name:`
  // or `id:` — still opts in (parseFrontmatter returns `frontmatter: null`
  // in that case, which would otherwise silently drop these keys).
  const meta = snapshot
    ? snapshot.memoryMetadata
    : frontmatterHooks.parseFrontmatter(rawMemory).metadata;
  if (meta) {
    if (meta.enforce_limits === true || meta.enforce_limits === "true") {
      optedIn = true;
    }
    if (typeof meta.max_lines === "number" && Number.isFinite(meta.max_lines)) {
      maxLines = meta.max_lines;
      optedIn = true;
    }
    if (typeof meta.max_bytes === "number" && Number.isFinite(meta.max_bytes)) {
      maxBytes = meta.max_bytes;
      optedIn = true;
    }
  }

  const cfg = readStoreConfig(memoryFilePath, snapshot);

  if (cfg) {
    if (
      cfg.enforceMemoryLimits === true ||
      cfg.enforce_limits === true
    ) {
      optedIn = true;
    }
    if (typeof cfg.maxLines === "number" && Number.isFinite(cfg.maxLines)) {
      maxLines = cfg.maxLines;
      optedIn = true;
    } else if (typeof cfg.max_lines === "number" && Number.isFinite(cfg.max_lines)) {
      maxLines = cfg.max_lines;
      optedIn = true;
    }
    if (typeof cfg.maxBytes === "number" && Number.isFinite(cfg.maxBytes)) {
      maxBytes = cfg.maxBytes;
      optedIn = true;
    } else if (typeof cfg.max_bytes === "number" && Number.isFinite(cfg.max_bytes)) {
      maxBytes = cfg.max_bytes;
      optedIn = true;
    }
  }

  return { optedIn, maxLines, maxBytes };
}

/**
 * Normalize a summary or frontmatter description for drift comparison.
 */
function normalizeSummaryText(s: string): string {
  return s.replace(/\s+/g, " ").trim().replace(/…|\.\.\.$/, "").trim();
}

/**
 * Check whether an index bullet's summary matches the topic file's frontmatter description
 * (allowing for clipping/truncation of the frontmatter description in the index bullet).
 */
export function summariesMatch(bulletDesc: string, frontmatterDesc: string): boolean {
  const b = normalizeSummaryText(bulletDesc);
  const f = normalizeSummaryText(frontmatterDesc);
  if (!b || !f) return true;
  if (b === f) return true;
  // An index bullet often clips the frontmatter description to ~120–140 chars with `…` or `...`
  if (f.startsWith(b) && b.length >= Math.min(20, f.length)) return true;
  if (b.startsWith(f)) return true;
  return false;
}

/**
 * Validate a memory analysis for structural issues.
 */
export function validateMemory(
  analysis: MemoryAnalysis,
  opts: ValidateMemoryOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const snapshot = analysis.snapshot;

  // Part B.3 & Q5-1(b): Loader-limit check on MEMORY.md.
  // Warning by default so large intentional stores never halt refresh/doctor.
  // Becomes an error when the store opts in (frontmatter metadata or .loadout.json)
  // or when the caller explicitly passes maxLines / maxBytes / enforceLimits.
  try {
    const rawMemory = snapshot
      ? snapshot.memoryContent
      : fs.readFileSync(analysis.filePath, "utf-8");
    const storeOpt = resolveStoreLimitOptIn(analysis.filePath, rawMemory, snapshot);
    const maxLines = opts.maxLines ?? storeOpt.maxLines ?? DEFAULT_MAX_MEMORY_LINES;
    const maxBytes = opts.maxBytes ?? storeOpt.maxBytes ?? DEFAULT_MAX_MEMORY_BYTES;
    const enforceAsError =
      opts.enforceLimits !== undefined
        ? opts.enforceLimits
        : opts.maxLines !== undefined || opts.maxBytes !== undefined || storeOpt.optedIn;

    const rawLines = rawMemory.endsWith("\n")
      ? rawMemory.slice(0, -1).split("\n").length
      : rawMemory.split("\n").length;
    const rawBytes = Buffer.byteLength(rawMemory, "utf-8");

    if (rawLines > maxLines || rawBytes > maxBytes) {
      const reasons: string[] = [];
      if (rawLines > maxLines) {
        reasons.push(`${rawLines} lines > limit ${maxLines}`);
      }
      if (rawBytes > maxBytes) {
        reasons.push(`${rawBytes} bytes > limit ${maxBytes}`);
      }
      issues.push({
        severity: enforceAsError ? "error" : "warning",
        code: "MEMORY_LIMIT_EXCEEDED",
        message: `MEMORY.md exceeds Claude Code auto-loader limits (${reasons.join("; ")}) — measured 2026-11-08: a 242-line / 33 KB index was cut at line 194`,
        hint: `Move domain entries into linked sub-index files (index-*.md) so MEMORY.md stays <= ${maxLines} lines and <= ${maxBytes} bytes (opt in to hard error via --max-lines/--max-bytes, frontmatter metadata.enforce_limits: true, or .loadout.json)`,
      });
    }
  } catch {
    // If filePath cannot be read, analyzeMemoryMd has already surfaced it.
  }

  // Missing referenced files
  for (const path of analysis.missingFiles) {
    issues.push({
      severity: "error",
      code: "MISSING_TOPIC_FILE",
      message: `Referenced topic file not found: ${path}`,
      hint: "Create the file or remove the reference from MEMORY.md",
    });
  }

  // Orphan files (exist on disk but not in MEMORY.md or any linked sub-index)
  for (const path of analysis.orphanFiles) {
    issues.push({
      severity: "warning",
      code: "ORPHAN_TOPIC_FILE",
      message: `Topic file not referenced in MEMORY.md: ${path}`,
      hint: "Add a reference in MEMORY.md or delete the file",
    });
  }

  // No references at all
  if (analysis.refs.length === 0 && (!analysis.subindexFiles || analysis.subindexFiles.length === 0)) {
    issues.push({
      severity: "warning",
      code: "NO_REFS",
      message: "MEMORY.md has no topic file references",
      hint: "Add references using the format: Name — description → `path`",
    });
  }

  // Duplicate paths
  const pathCounts = new Map<string, number>();
  for (const ref of analysis.refs) {
    pathCounts.set(ref.path, (pathCounts.get(ref.path) ?? 0) + 1);
  }
  for (const [path, count] of pathCounts) {
    if (count > 1) {
      issues.push({
        severity: "warning",
        code: "DUPLICATE_REF",
        message: `Topic file referenced ${count} times: ${path}`,
      });
    }
  }

  // Empty names
  for (const ref of analysis.refs) {
    if (!ref.name || ref.name.trim().length === 0) {
      issues.push({
        severity: "warning",
        code: "EMPTY_NAME",
        message: `Reference at line ${ref.line + 1} has no name`,
      });
    }
  }

  // Over-long ids (MEM-004 / MEM-B08) & summary drift check (F-02 / F-09: STALE_INDEX_SUMMARY)
  const fileDir = dirname(resolve(analysis.filePath));
  const parentDir = dirname(fileDir);
  const effectiveIdSource = resolveStoreIdSource(
    analysis.filePath,
    opts,
    undefined,
    snapshot,
  );
  for (const ref of analysis.refs) {
    let effectiveId = nameToId(ref.name);
    let source = "Derived";

    let fileSnap: MemoryFileSnapshot | undefined;
    if (snapshot) {
      const mappedKey =
        snapshot.refToFileKey[snapshotRefKey(ref.path, ref.subindexPath)] ??
        snapshot.refToFileKey[ref.path];
      if (mappedKey && snapshot.files[mappedKey]) {
        fileSnap = snapshot.files[mappedKey];
      }
    }

    let frontmatter: Frontmatter | null = null;
    let explicitId: string | undefined;
    let hasParsedTopic = false;

    if (fileSnap) {
      frontmatter = fileSnap.frontmatter;
      explicitId = fileSnap.explicitId;
      hasParsedTopic = true;
    } else {
      const resolved = resolveRefPath(ref.path, fileDir, parentDir);
      if (resolved) {
        const cached = snapshot?.files[snapshotFileKey(resolved)];
        if (cached) {
          frontmatter = cached.frontmatter;
          explicitId = cached.explicitId;
          hasParsedTopic = true;
        } else {
          try {
            const content = fs.readFileSync(resolved, "utf-8");
            const parsed = frontmatterHooks.parseFrontmatter(content);
            frontmatter = parsed.frontmatter;
            explicitId = parsed.explicitId ?? readExplicitId(content);
            hasParsedTopic = true;
          } catch {
            // Unreadable topic file — already flagged via MISSING_TOPIC_FILE above.
          }
        }
      }
    }

    if (hasParsedTopic) {
      if (frontmatter && typeof frontmatter.id === "string" && frontmatter.id.length > 0) {
        // #17/#22: use the full explicit-id chain (top-level `id:` OR
        // `metadata.id`) here so the effective id this validator reports
        // stays in parity with `entryFromFrontmatter`, which also resolves
        // via `readExplicitId`.
        if (explicitId !== undefined || effectiveIdSource === "name") {
          effectiveId = frontmatter.id;
          source = "Frontmatter";
        } else {
          effectiveId = nameToId(ref.name) || frontmatter.id;
          source = "Derived";
        }
      }
      // F-02 / F-09: Check whether the index bullet summary differs from the topic file's frontmatter description
      if (
        frontmatter &&
        typeof frontmatter.description === "string" &&
        frontmatter.description.trim().length > 0 &&
        ref.description &&
        ref.description.trim().length > 0
      ) {
        if (!summariesMatch(ref.description, frontmatter.description)) {
          const indexLabel = ref.subindexPath ?? "MEMORY.md";
          issues.push({
            severity: "warning",
            code: "STALE_INDEX_SUMMARY",
            message: `Index bullet summary in ${indexLabel} (line ${ref.line + 1}) differs from frontmatter description in ${ref.path}`,
            hint: `Run 'loadout-os memories sync-summaries <MEMORY.md> --fix' to sync bullet summaries from frontmatter`,
            entryId: effectiveId,
          });
        }
      }
    }

    if (effectiveId.length > MAX_ID_LENGTH) {
      issues.push({
        severity: "warning",
        code: "ID_TOO_LONG",
        message: `${source} id at line ${ref.line + 1} is ${effectiveId.length} chars (max ${MAX_ID_LENGTH}): "${effectiveId}"`,
        hint:
          source === "Frontmatter"
            ? `Shorten the frontmatter id in ${ref.path} so it stays under ${MAX_ID_LENGTH} chars`
            : `Shorten the reference name so its kebab-case id stays under ${MAX_ID_LENGTH} chars`,
      });
    }
  }

  return issues;
}

/**
 * Validate a generated memory index using ai-loadout's validator.
 */
export function validateMemoryIndex(index: MemoryIndex): ValidationIssue[] {
  return validateLoadoutIndex(index);
}
