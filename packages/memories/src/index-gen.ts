/**
 * Index generator for claude-memories.
 *
 * Takes a MemoryAnalysis and generates a LoadoutIndex (dispatch table)
 * from the parsed memory references and their topic files.
 */

import fs, { existsSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { estimateTokens } from "@mcptoolshop/ai-loadout";
import type { LoadoutEntry, Budget, Frontmatter, Priority } from "@mcptoolshop/ai-loadout";
import { DEFAULT_TRIGGERS } from "@mcptoolshop/ai-loadout";
import type {
  IdSource,
  MemoryAnalysis,
  MemoryFileSnapshot,
  MemoryIndex,
  MemoryRef,
  MemoryStoreSnapshot,
} from "./types.js";
import {
  extractKeywords,
  classifySubindexFromMetadata,
  frontmatterHooks,
  snapshotFileKey,
  snapshotRefKey,
} from "./analyze.js";
import { resolveRefPath } from "./paths.js";
import { parseMemoryMd } from "./parser.js";

/**
 * Extract clean `[a-z0-9]{3,}` keywords from a reference title and optional file path.
 * F-04: Strips punctuation (`[^a-z0-9\s-]`) before splitting and includes file-stem tokens.
 */
export function extractKeywordsFromTitle(title: string, filePath?: string): string[] {
  return extractKeywords(title, "", filePath);
}

const VALID_PRIORITIES = new Set<Priority>(["core", "domain", "manual"]);

// #22: must stay in exact parity with `unquoteScalar` in
// packages/kernel/src/frontmatter.ts — strip surrounding quotes, unescape
// `\"`/`\'`, then trim interior whitespace (so `priority: " core "` resolves
// to the valid enum value "core" the same way in both readers).
function stripSurroundingQuotes(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/g, '"').trim();
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/\\'/g, "'").trim();
  }
  return t;
}

/**
 * Parse top-level and `metadata.` fallback values for `priority` and `id` from
 * the raw YAML frontmatter block (#19). Indented lines outside `metadata:` are ignored.
 */
function parseFrontmatterPriorityAndId(content: string): {
  topPriority?: Priority;
  metaPriority?: Priority;
  topId?: string;
  metaId?: string;
} {
  const normalized = content.startsWith("\ufeff") ? content.slice(1) : content;
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") return {};

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) return {};

  const fmLines = lines.slice(1, closeIndex);
  let topPriority: Priority | undefined;
  let metaPriority: Priority | undefined;
  let topId: string | undefined;
  let metaId: string | undefined;
  let inMetadataBlock = false;

  for (let i = 0; i < fmLines.length; i++) {
    const rawLine = fmLines[i];
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;

    if (inMetadataBlock && rawLine.startsWith("  ")) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx !== -1) {
        const key = trimmed.slice(0, colonIdx).trim();
        const rawVal = trimmed.slice(colonIdx + 1).trim();
        const val = stripSurroundingQuotes(rawVal);
        // #22: a duplicate key's LAST occurrence always wins, even when it's
        // invalid — unconditionally overwrite (to undefined when invalid)
        // rather than only setting on success, so this agrees with kernel's
        // `parseFrontmatter`, which overwrites `data[key]` on every
        // occurrence regardless of validity.
        if (key === "priority") {
          metaPriority = VALID_PRIORITIES.has(val as Priority) ? (val as Priority) : undefined;
        } else if (key === "id") {
          const idValid =
            val.length > 0 &&
            rawVal !== "true" &&
            rawVal !== "false" &&
            !/^-?\d+(\.\d+)?$/.test(rawVal);
          metaId = idValid ? val : undefined;
        }
        continue;
      }
    }

    inMetadataBlock = false;
    if (rawLine.startsWith(" ") || rawLine.startsWith("\t") || trimmed.startsWith("- ")) {
      continue;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;

    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();

    if (rawVal === "") {
      if (key === "metadata" && i + 1 < fmLines.length) {
        const nextTrimmed = fmLines[i + 1].trim();
        if (!nextTrimmed.startsWith("- ") && fmLines[i + 1].startsWith("  ")) {
          inMetadataBlock = true;
        }
      }
      continue;
    }

    if (rawVal.startsWith("[") && rawVal.endsWith("]")) continue;
    if (rawVal === "true" || rawVal === "false") {
      if (key === "priority") topPriority = undefined;
      else if (key === "id") topId = undefined;
      continue;
    }

    const val = stripSurroundingQuotes(rawVal);
    // #22: same unconditional last-wins overwrite as the metadata block above.
    if (key === "priority") {
      topPriority = VALID_PRIORITIES.has(val as Priority) ? (val as Priority) : undefined;
    } else if (key === "id") {
      topId = val.length > 0 ? val : undefined;
    }
  }

  return { topPriority, metaPriority, topId, metaId };
}

/**
 * Resolve the explicit `priority:` (top-level wins, else `metadata.priority`)
 * declared in the raw YAML frontmatter block, or `undefined` when neither is a
 * valid, explicitly-declared priority. Exported (#22) so tests can pin exact
 * parity against kernel's `parseFrontmatter(...).frontmatter.priority`.
 */
export function readExplicitPriority(content: string): Priority | undefined {
  const { topPriority, metaPriority } = parseFrontmatterPriorityAndId(content);
  return topPriority ?? metaPriority;
}

/**
 * Check if the raw YAML frontmatter block explicitly declared a valid `priority:`
 * (top-level `priority:` or `metadata.priority` fallback).
 */
export function hasExplicitPriority(content: string): boolean {
  return readExplicitPriority(content) !== undefined;
}

/**
 * Resolve the explicit `id:` (top-level wins, else `metadata.id`) declared in
 * the raw YAML frontmatter block, or `undefined` when neither is a valid,
 * non-empty, explicitly-declared id. Exported (#22) so tests can pin exact
 * parity against kernel's `parseFrontmatter(...).frontmatter.id` fallback chain.
 */
export function readExplicitId(content: string): string | undefined {
  const { topId, metaId } = parseFrontmatterPriorityAndId(content);
  return topId ?? metaId;
}

/**
 * Check if the raw YAML frontmatter block declared a non-empty UNINDENTED
 * top-level `id:` (#17). A nested `metadata:\n  id: …` is deliberately NOT
 * treated as a top-level id here: `parseFrontmatterPriorityAndId` only sets
 * `topId` from a column-0 `id:` line, so `metadata.id` lands in `metaId`
 * instead. Id *resolution* still honours the `metadata.id` fallback via
 * `readExplicitId`; this predicate is narrower on purpose.
 */
export function hasExplicitId(content: string): boolean {
  const { topId } = parseFrontmatterPriorityAndId(content);
  return topId !== undefined;
}

function normalizeIdSource(val: unknown): IdSource | undefined {
  if (typeof val !== "string") return undefined;
  const v = val.trim().toLowerCase();
  if (v === "title" || v === "name") return v;
  return undefined;
}

/**
 * Does `rawMemory` (the raw MEMORY.md text) link at least one `index-*.md`
 * sub-index — via either a Markdown link (`[Title](index-foo.md)`) or an
 * arrow reference (`Name — desc → \`index-foo.md\``)? Reuses `parseMemoryMd`'s
 * own ref-extraction (the same conventions `analyzeMemoryMd`/`detectSubindex`
 * use to spot sub-indexes) so detection matches exactly what the store's
 * real analysis sees (#18).
 */
function linksNamedSubindex(rawMemory: string): boolean {
  try {
    const { refs } = parseMemoryMd(rawMemory);
    return refs.some((ref) => /^index-.+\.md$/i.test(basename(ref.path)));
  } catch {
    return false;
  }
}

function parseRawMemoryIdSource(rawMemory: string): IdSource | undefined {
  const normalized = rawMemory.startsWith("\ufeff") ? rawMemory.slice(1) : rawMemory;
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") return undefined;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---") break;
    const colonIdx = t.indexOf(":");
    if (colonIdx !== -1) {
      const key = t.slice(0, colonIdx).trim();
      if (key === "idSource" || key === "id_source") {
        const rawVal = stripSurroundingQuotes(t.slice(colonIdx + 1));
        const parsed = normalizeIdSource(rawVal);
        if (parsed) return parsed;
      }
    }
  }
  return undefined;
}

/**
 * Resolve the effective `idSource` (`"title"` or `"name"`) for a memory store (#19, #18):
 * 1. Explicit CLI/caller `opts.idSource` (`--id-source title|name`) wins over the store setting.
 * 2. Per-store setting in `<store>/.loadout.json` (`idSource` / `id_source`) or `MEMORY.md`
 *    frontmatter (`metadata.id_source` / `metadata.idSource` / `idSource` / `id_source`).
 * 3. Auto-detect (#18): when `opts.projectMode` is not explicitly `true` and MEMORY.md links
 *    at least one `index-*.md` sub-index, treat the store as project/sub-indexed and resolve
 *    `"name"` — matching what `refresh --project` already produces for the same store, so
 *    `memories index/validate/stats` run directly against a project store stop defaulting to
 *    mismatched `"title"` ids.
 * 4. Default: `"name"` in project mode (`opts.projectMode`), `"title"` otherwise (global / `--dest`).
 */
/**
 * Read `<store>/.loadout.json` using the cached snapshot when the file's
 * presence/mtime/size has not changed since `analyzeMemoryMd`, avoiding
 * redundant disk reads while still observing post-analysis config edits.
 */
export function readStoreConfig(
  memoryFilePath: string,
  snapshot?: MemoryStoreSnapshot,
): Record<string, unknown> | null {
  const storeDir = dirname(resolve(memoryFilePath));
  const cfgPath = join(storeDir, ".loadout.json");
  if (!existsSync(cfgPath)) {
    if (snapshot) {
      snapshot.storeConfig = null;
      snapshot.storeConfigStat = null;
    }
    return null;
  }
  try {
    const st = statSync(cfgPath);
    if (
      snapshot &&
      snapshot.storeConfigStat &&
      snapshot.storeConfigStat.mtimeMs === st.mtimeMs &&
      snapshot.storeConfigStat.size === st.size
    ) {
      return snapshot.storeConfig;
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    if (snapshot) {
      snapshot.storeConfig = parsed;
      snapshot.storeConfigStat = { mtimeMs: st.mtimeMs, size: st.size };
    }
    return parsed;
  } catch {
    return null;
  }
}

export function resolveStoreIdSource(
  memoryFilePath: string,
  opts: { idSource?: IdSource; projectMode?: boolean } = {},
  rawMemoryOverride?: string,
  snapshot?: MemoryStoreSnapshot,
): IdSource {
  if (opts.idSource === "title" || opts.idSource === "name") {
    return opts.idSource;
  }

  const cfg = readStoreConfig(memoryFilePath, snapshot);
  if (cfg) {
    const fromCfg = normalizeIdSource(cfg.idSource ?? cfg.id_source);
    if (fromCfg) return fromCfg;
  }

  if (snapshot) {
    const meta = snapshot.memoryFrontmatter?.metadata ?? snapshot.memoryMetadata;
    const fromFm = normalizeIdSource(meta?.id_source ?? meta?.idSource);
    if (fromFm) return fromFm;
    const rawMemory = rawMemoryOverride ?? snapshot.memoryContent;
    if (rawMemory) {
      const fromRaw = parseRawMemoryIdSource(rawMemory);
      if (fromRaw) return fromRaw;
    }
    if (opts.projectMode !== true && snapshot.hasNamedSubindex) {
      return "name";
    }
    return opts.projectMode ? "name" : "title";
  }

  let rawMemory = rawMemoryOverride;
  if (rawMemory === undefined) {
    try {
      rawMemory = fs.readFileSync(memoryFilePath, "utf-8");
    } catch {
      rawMemory = "";
    }
  }
  if (rawMemory) {
    const { frontmatter } = frontmatterHooks.parseFrontmatter(rawMemory);
    const meta = frontmatter?.metadata;
    const fromFm = normalizeIdSource(meta?.id_source ?? meta?.idSource);
    if (fromFm) return fromFm;
    const fromRaw = parseRawMemoryIdSource(rawMemory);
    if (fromRaw) return fromRaw;

    if (opts.projectMode !== true && linksNamedSubindex(rawMemory)) {
      return "name";
    }
  }

  return opts.projectMode ? "name" : "title";
}

export interface GenerateIndexOptions {
  lazyLoad?: boolean;
  /** Explicit ID source override (`"title"` or `"name"`). Wins over store setting and mode default. */
  idSource?: IdSource;
  /** True when generating a project store index (`--project`), shifting the default `idSource` from `"title"` to `"name"`. */
  projectMode?: boolean;
}

/**
 * Generate a memory dispatch index from analysis results.
 *
 * For each referenced topic file:
 * 1. If it is a sub-index (`index-*.md` or `metadata.loadout_role: subindex`), skip emitting it as an entry.
 * 2. If it has frontmatter, use that (source of truth; summary from `fm.description` when present — F-02;
 *    `id` from explicit `id:`, else `fm.id` when `idSource === "name"`, else `nameToId(ref.name)` when `idSource === "title"`).
 * 3. Otherwise, auto-generate entry from name + content keywords + file-stem tokens.
 */
export function generateIndex(
  analysis: MemoryAnalysis,
  opts: GenerateIndexOptions = {},
): MemoryIndex {
  const fileDir = dirname(resolve(analysis.filePath));
  const parentDir = dirname(fileDir);
  const snapshot = analysis.snapshot;
  const effectiveIdSource = resolveStoreIdSource(
    analysis.filePath,
    opts,
    undefined,
    snapshot,
  );
  const entries: LoadoutEntry[] = [];
  const seenStorePaths = new Set<string>();

  for (const ref of analysis.refs) {
    let fileSnap: MemoryFileSnapshot | undefined;
    let fullPath: string | null = null;

    if (snapshot) {
      const mappedKey =
        snapshot.refToFileKey[snapshotRefKey(ref.path, ref.subindexPath)] ??
        snapshot.refToFileKey[ref.path];
      if (mappedKey && snapshot.files[mappedKey]) {
        fileSnap = snapshot.files[mappedKey];
        fullPath = fileSnap.resolvedPath;
      }
    }

    if (!fullPath) {
      // Fallback for callers that construct MemoryAnalysis without snapshot
      fullPath = resolveRefPath(ref.path, fileDir, parentDir);
      if (fullPath && snapshot) {
        fileSnap = snapshot.files[snapshotFileKey(fullPath)];
      }
    }

    if (!fullPath) {
      if (!analysis.missingFiles.includes(ref.path)) {
        analysis.missingFiles.push(ref.path);
      }
      if (!analysis.diagnostics.some(
        (d) => d.code === "UNRESOLVED_REF" && d.refPath === ref.path,
      )) {
        analysis.diagnostics.push({
          severity: "error",
          code: "UNRESOLVED_REF",
          message: `Reference could not be resolved to a file on disk: ${ref.path}`,
          refPath: ref.path,
          line: ref.line,
          hint: "Create the file, fix the path, or remove the reference from MEMORY.md",
        });
      }
      continue;
    }

    const storePath = toStoreRelative(fileDir, fullPath);
    const storePathKey = process.platform === "win32" ? storePath.toLowerCase() : storePath;

    // Q5-1(a): Collapse duplicate bullets pointing to the same resolved topic file
    // into ONE entry at the first bullet's position.
    if (seenStorePaths.has(storePathKey)) {
      continue;
    }
    seenStorePaths.add(storePathKey);

    let content: string;
    let frontmatter: Frontmatter | null;
    let explicitId: string | undefined;
    let explicitPriority: Priority | undefined;
    let tokensEst: number;

    if (fileSnap) {
      // Single-pass reuse: zero disk read and zero frontmatter re-parse
      if (classifySubindexFromMetadata(ref.path, fileSnap.metadata).isSubindex) {
        continue;
      }
      content = fileSnap.content;
      frontmatter = fileSnap.frontmatter;
      explicitId = fileSnap.explicitId;
      explicitPriority = fileSnap.explicitPriority;
      tokensEst = fileSnap.tokensEst;
    } else {
      content = fs.readFileSync(fullPath, "utf-8");
      const parsed = frontmatterHooks.parseFrontmatter(content);
      // Never emit a sub-index file itself as an entry in index.json
      if (classifySubindexFromMetadata(ref.path, parsed.metadata).isSubindex) {
        continue;
      }
      frontmatter = parsed.frontmatter;
      explicitId = parsed.explicitId;
      explicitPriority = parsed.explicitPriority;
      tokensEst = estimateTokens(content);
    }

    if (frontmatter) {
      // Frontmatter is source of truth
      entries.push(
        entryFromFrontmatter(
          frontmatter,
          ref,
          content,
          storePath,
          effectiveIdSource,
          explicitId,
          explicitPriority,
          tokensEst,
        ),
      );
    } else {
      // Auto-generate from name + content + file-stem
      entries.push(entryFromContent(ref, content, storePath, tokensEst));
    }
  }

  // Calculate budget
  const coreTokens = entries
    .filter((e) => e.priority === "core")
    .reduce((sum, e) => sum + e.tokens_est, 0);
  const onDemandTokens = entries
    .filter((e) => e.priority !== "core")
    .reduce((sum, e) => sum + e.tokens_est, 0);
  const domainEntries = entries.filter((e) => e.priority === "domain");
  const avgTaskLoad = domainEntries.length > 0
    ? Math.round(onDemandTokens / domainEntries.length)
    : 0;

  const budget: Budget = {
    always_loaded_est: analysis.inlineTokens + coreTokens,
    on_demand_total_est: onDemandTokens,
    avg_task_load_est: avgTaskLoad,
    avg_task_load_observed: null,
  };

  return {
    version: "1.0.0",
    generated: new Date().toISOString(),
    source: analysis.filePath,
    entries,
    budget,
    ...(opts.lazyLoad ? { lazyLoad: true } : {}),
  };
}

/**
 * FT-MR11: record the path that ACTUALLY resolved, expressed relative to the
 * store root (the directory holding MEMORY.md) with POSIX separators.
 */
function toStoreRelative(storeRoot: string, fullPath: string): string {
  return relative(storeRoot, fullPath).split(sep).join("/");
}

/** Max summary length — keep entry summaries compact in the dispatch table. */
const MAX_SUMMARY = 120;

/** Truncate a summary to MAX_SUMMARY chars. Shared by both entry builders. */
function truncateSummary(summary: string): string {
  return summary.slice(0, MAX_SUMMARY);
}

function toUnderscorePattern(text: string): string {
  const parts: string[] = [];
  let current = "";
  const lower = text.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlphaNum) {
      current += lower[i];
    } else if (current.length > 0) {
      parts.push(current);
      current = "";
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts.join("_");
}

/**
 * Build distinct patterns from the file stem and entry id so 1–2 exact technical
 * tokens (e.g. "udlab", "whea", "buttondown") gain patternBonus (+0.2) and clear
 * the hook's 0.5 score floor on keyword-rich entries (F-04).
 */
function deriveStemPatterns(id: string, storePath: string, existingPatterns: string[]): string[] {
  if (existingPatterns.length > 0) return existingPatterns;
  const stem = basename(storePath).replace(/\.md$/i, "");
  const stemPattern = toUnderscorePattern(stem);
  const idPattern = toUnderscorePattern(id);
  const out = new Set<string>();
  if (stemPattern && stemPattern.length > 2) out.add(stemPattern);
  if (idPattern && idPattern.length > 2) out.add(idPattern);
  return [...out];
}

function entryFromFrontmatter(
  fm: Frontmatter,
  ref: MemoryRef,
  content: string,
  storePath: string,
  idSource: IdSource,
  parsedExplicitId?: string,
  parsedExplicitPriority?: Priority,
  cachedTokensEst?: number,
): LoadoutEntry {
  const lines = content.split("\n").length;

  // #19: an explicit frontmatter `id:` (top-level or `metadata.id` fallback)
  // always wins over both idSource values.
  // Otherwise, use `nameToId(ref.name)` when idSource === "title", and `fm.id` (from `name:`) when idSource === "name".
  const explicitId = parsedExplicitId;
  const id = explicitId
    ? explicitId
    : idSource === "title"
      ? nameToId(ref.name) || fm.id
      : fm.id;

  // F-03 / F-04: when frontmatter has no explicit `keywords:` (such as Claude Code
  // memory files with `name:` and `description:`), extract keywords from the title,
  // content headings, and file stem, plus cleaned tokens from `fm.name`.
  const keywords = fm.keywords.length > 0
    ? fm.keywords
    : extractKeywords(fm.name ? `${ref.name} ${fm.name}` : ref.name, content, storePath);

  const patterns = fm.patterns.length > 0
    ? fm.patterns
    : deriveStemPatterns(id, storePath, fm.patterns);

  // Amendment 4 (Archive = manual) & #19: entries listed in a sub-index whose frontmatter
  // sets `metadata.loadout_default_priority: manual` get `priority: "manual"` unless
  // the topic file's own frontmatter explicitly sets `priority:` (top-level or `metadata.priority`).
  const explicitPriority = parsedExplicitPriority;
  let priority: Priority = explicitPriority ?? fm.priority;
  if (ref.defaultPriority && !explicitPriority) {
    priority = ref.defaultPriority;
  }

  // F-02: The entry `summary` comes from the file's frontmatter `description`,
  // falling back to the index bullet `ref.description` only when `fm.description` is absent.
  const rawSummary = fm.description || ref.description || `Memory: ${ref.name}`;

  return {
    id,
    path: storePath,
    keywords,
    patterns,
    priority,
    summary: truncateSummary(rawSummary),
    triggers: fm.triggers,
    tokens_est: cachedTokensEst ?? estimateTokens(content),
    lines,
    ...(fm.metadata && Object.keys(fm.metadata).length > 0 ? { metadata: fm.metadata } : {}),
    ...(ref.subindex ? { subindex: true } : {}),
    ...(fm.loadout_skill !== undefined ? { loadout_skill: fm.loadout_skill } : {}),
    ...(fm.loadout_triggers !== undefined ? { loadout_triggers: fm.loadout_triggers } : {}),
    ...(fm.author_agent !== undefined ? { author_agent: fm.author_agent } : {}),
    ...(fm.created_at !== undefined ? { created_at: fm.created_at } : {}),
    ...(fm.verification_status !== undefined ? { verification_status: fm.verification_status } : {}),
    ...(fm.evidence_ref !== undefined ? { evidence_ref: fm.evidence_ref } : {}),
    ...(fm.supersedes !== undefined ? { supersedes: fm.supersedes } : {}),
  };
}

function entryFromContent(
  ref: MemoryRef,
  content: string,
  storePath: string,
  cachedTokensEst?: number,
): LoadoutEntry {
  const id = nameToId(ref.name);
  const keywords = extractKeywords(ref.name, content, storePath);
  const patterns = deriveStemPatterns(id, storePath, []);
  const lines = content.split("\n").length;
  const priority: Priority = ref.defaultPriority ?? "domain";

  return {
    id,
    path: storePath,
    keywords,
    patterns,
    priority,
    summary: ref.description
      ? truncateSummary(ref.description)
      : `Memory: ${ref.name}`,
    triggers: { ...DEFAULT_TRIGGERS },
    tokens_est: cachedTokensEst ?? estimateTokens(content),
    lines,
    ...(ref.subindex ? { subindex: true } : {}),
  };
}

/**
 * Convert a display name to kebab-case ID.
 * "AI Loadout" → "ai-loadout"
 * "Claude Guardian" → "claude-guardian"
 */
export function nameToId(name: string): string {
  return name
    .toLowerCase()
    .replace(/['\u2018\u2019]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}
