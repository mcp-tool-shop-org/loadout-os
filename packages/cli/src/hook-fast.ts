/**
 * Lightweight, zero-heavy-dependency helpers for `loadout-os hook` fast paths:
 *   - `hook post-write` outside-store early exit & hashed backup recovery (never imports `refresh.ts` / `claude-memories`)
 *   - `hook session-start --user-prompt-submit` metadata-only staleness check (never imports `refresh.ts`
 *     and never reads full board bodies)
 *   - Canonical `realpathSync` containment checks, hard board cap clamping (94dbd2de),
 *     and bounded sanitized warning emission (66191cc3)
 */

import fs, { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

import { findProjectIndex, type LoadoutIndex } from "@mcptoolshop/ai-loadout";

export const DEFAULT_BOARD_MAX_LINES = 60;
export const DEFAULT_BOARD_MAX_BYTES = 6_000;
export const DEFAULT_PRECOMPACT_STALE_MIN = 60;

export const MAX_WARNING_FIELD_CHARS = 120;
export const MAX_WARNING_LINE_CHARS = 240;
export const MAX_WARNINGS = 20;
export const MAX_WARNING_BYTES = 4_096;

export interface SessionStartOptions {
  /** Explicit project root containing `.claude/loadout/index.json`. */
  project?: string;
  /** Explicit memory store directory containing `MEMORY.md` and topic files. */
  store?: string;
  /** Override path to `profiles.json` for external store trust lookup. */
  profilesPath?: string;
  /** Working directory fallback (e.g. from stdin hook payload `cwd`). */
  cwd?: string;
  /** When true, emit only staleness/health warnings (for UserPromptSubmit). */
  userPromptSubmit?: boolean;
  /** When true, check board staleness before compaction (for PreCompact). */
  preCompact?: boolean;
  /** Maximum lines per injected session-start file (default 60). */
  maxLines?: number;
  /** Maximum UTF-8 bytes per injected session-start file (default 6,000). */
  maxBytes?: number;
  /** Override stale threshold in minutes. */
  staleAfterMin?: number;
  /** Optional clock override for deterministic tests (epoch ms). */
  nowMs?: number;
}

export interface SessionStartResult {
  output: string;
  warnings: string[];
  injectedFiles: string[];
  refreshedStore: boolean;
  truncatedFiles: string[];
}

export interface PostWriteOptions {
  /** Explicit project root containing `.claude/loadout/index.json`. */
  project?: string;
  /** Explicit memory store directory (optional when project index has `source`). */
  store?: string;
  /** Override path to `profiles.json` for external store trust lookup. */
  profilesPath?: string;
  /** Edited file path (from PostToolUse stdin payload or `--file`). */
  filePath?: string;
  /** Working directory from PostToolUse stdin payload. */
  cwd?: string;
  /** Raw stdin JSON string (parsed when `filePath` is not provided directly). */
  stdinJson?: string;
  /** Optional git working tree to snapshot store `.md` files into (F-10 / F-21). */
  snapshotRepo?: string;
  /** Optional bare git mirror repository to push `main` to (F-10 / F-31). */
  mirrorRepo?: string;
  /** Synchronize drifted bullet summaries from topic frontmatter before validating. */
  fixSummaries?: boolean;
  /** Subprocess timeout in milliseconds for git commands (default 30,000). */
  gitTimeoutMs?: number;
}

export interface PostWriteResult {
  matchedStore: boolean;
  exitCode: 0 | 2;
  stderr: string;
  refreshedDest?: string;
}

export function projectDestFast(projectRoot: string): string {
  return join(resolve(projectRoot), ".claude", "loadout", "index.json");
}

/**
 * Write a string to stdout as explicit UTF-8 bytes so non-ASCII characters
 * (em-dash, arrows, stars, warning symbols) never mojibake on Windows (F-05).
 */
export function writeUtf8Stdout(text: string): void {
  if (!text) return;
  process.stdout.write(Buffer.from(text, "utf-8"));
}

/**
 * Read stdin synchronously if piped/redirected; returns empty string on TTY or error.
 */
export function readHookStdin(): string {
  try {
    if (process.stdin.isTTY || process.env.NODE_TEST_CONTEXT === "child-v8") return "";
    return fs.readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

// ── Sanitized & Bounded Warning Helpers (66191cc3) ────────────

// ANSI CSI (`\x1b[...`) and OSC (`\x1b]...`) escape sequence matchers
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_RE = /[\r\n\x00-\x1f\x7f]+/g;
const INJECTION_DELIM_RE = /(?:`{3,}|={3,}|-{3,})/g;

/**
 * Sanitize an untrusted field before interpolating it into a hook warning:
 * - Converts unknown values to string safely
 * - Strips ANSI escape sequences (CSI/OSC) and ASCII control chars / newlines
 * - Neutralizes markdown/prompt-injection fence delimiters (` ``` `, `===`, `---`)
 * - Collapses whitespace and clips to `maxChars`
 */
export function sanitizeWarningField(
  value: unknown,
  maxChars: number = MAX_WARNING_FIELD_CHARS,
): string {
  if (value === null || value === undefined) return "";
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (typeof value === "number" || typeof value === "boolean") {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }

  const cleaned = text
    .replace(ANSI_OSC_RE, " ")
    .replace(ANSI_CSI_RE, " ")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(INJECTION_DELIM_RE, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (maxChars <= 0) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…";
}

export interface WarningCollector {
  push(message: string): void;
  finalize(): string[];
  readonly count: number;
}

/**
 * Bounded single-line warning collector enforcing per-line length, total count,
 * and total UTF-8 byte budget, emitting at most one truncation summary line
 * when excess warnings are dropped (66191cc3).
 */
export function createWarningCollector(opts?: {
  maxLineChars?: number;
  maxWarnings?: number;
  maxBytes?: number;
}): WarningCollector {
  const maxLineChars = opts?.maxLineChars ?? MAX_WARNING_LINE_CHARS;
  const maxWarnings = opts?.maxWarnings ?? MAX_WARNINGS;
  const maxBytes = opts?.maxBytes ?? MAX_WARNING_BYTES;
  const lines: string[] = [];
  let totalBytes = 0;
  let omitted = 0;

  return {
    get count() {
      return lines.length;
    },
    push(message: string): void {
      const sanitized = sanitizeWarningField(message, maxLineChars);
      if (!sanitized) return;
      const lineBytes = Buffer.byteLength(sanitized + "\n", "utf-8");
      if (lines.length >= maxWarnings || totalBytes + lineBytes > maxBytes) {
        omitted++;
        return;
      }
      lines.push(sanitized);
      totalBytes += lineBytes;
    },
    finalize(): string[] {
      if (omitted > 0) {
        return [
          ...lines,
          `[loadout-os] WARNING: ${omitted} additional warning(s) omitted (warning budget exceeded).`,
        ];
      }
      return [...lines];
    },
  };
}

/**
 * Normalize a file or directory path for containment checks (F-13 / Q3-1):
 * - Strips Windows extended-length prefixes (`\\?\UNC\...` -> `\\...`, `\\?\C:\...` -> `C:\...`, `//?/C:/...` -> `C:/...`)
 * - Expands leading `~` / `~/...` / `~\...` to `homedir()`
 * - Converts MSYS `/c/...` drive prefixes to `C:/...` on Windows
 * - Resolves relative paths against `baseDir` (default `process.cwd()`)
 */
export function normalizeHookPath(rawPath: string, baseDir?: string): string {
  let p = rawPath.trim().replace(/\\/g, "/");

  // 1. Strip Windows extended-length prefix \\?\ or //?/
  if (p.startsWith("//?/") || p.startsWith("//./")) {
    const rest = p.slice(4);
    if (/^UNC\//i.test(rest)) {
      p = "//" + rest.slice(4);
    } else {
      p = rest;
    }
  }

  // 2. Expand leading ~ or ~/
  if (p === "~") {
    p = homedir().replace(/\\/g, "/");
  } else if (p.startsWith("~/")) {
    p = join(homedir(), p.slice(2)).replace(/\\/g, "/");
  }

  // 3. Convert MSYS /c/... or /c to C:/... on Windows
  if (process.platform === "win32") {
    const msysMatch = p.match(/^\/([a-zA-Z])(\/.*|$)/);
    if (msysMatch) {
      const drive = msysMatch[1].toUpperCase();
      const tail = msysMatch[2] || "/";
      p = `${drive}:${tail}`;
    }
  }

  const resolvedBase = baseDir ? normalizeHookPath(baseDir) : process.cwd();
  return resolve(resolvedBase, p).replace(/\\/g, "/");
}

/**
 * Normalize a path for containment checks, folding case and separators on Windows (F-13 / Q3-1).
 * Rejects bare filesystem root `/` (66191cc3) so an empty stripped prefix never matches all paths.
 */
export function isPathInsideDir(filePath: string, dirPath: string, baseDir?: string): boolean {
  if (typeof filePath !== "string" || typeof dirPath !== "string") return false;
  const normFile = normalizeHookPath(filePath, baseDir);
  const rawDir = normalizeHookPath(dirPath, baseDir);
  let dirEnd = rawDir.length;
  while (dirEnd > 0 && rawDir.charCodeAt(dirEnd - 1) === 47) {
    dirEnd--;
  }
  const normDir = rawDir.slice(0, dirEnd);
  if (!normDir) return false;
  const cmpFile = process.platform === "win32" ? normFile.toLowerCase() : normFile;
  const cmpDir = process.platform === "win32" ? normDir.toLowerCase() : normDir;
  return cmpFile === cmpDir || cmpFile.startsWith(cmpDir + "/");
}

/**
 * Resolve a directory or file path to its canonical `realpathSync` form when it
 * exists on disk, or resolve its nearest existing ancestor + trailing segments
 * when the leaf does not yet exist (catching symlinked parent directories).
 */
export function resolveCanonicalPath(rawPath: string, baseDir?: string): string {
  const norm = normalizeHookPath(rawPath, baseDir);
  try {
    return normalizeHookPath(realpathSync(norm));
  } catch {
    // Walk up to the nearest existing ancestor so symlinked parents are still resolved.
    const tail: string[] = [];
    let probe = norm;
    while (true) {
      const parent = dirname(probe).replace(/\\/g, "/");
      if (parent === probe) {
        return norm;
      }
      tail.unshift(basename(probe));
      probe = parent;
      if (existsSync(probe)) {
        try {
          const realAncestor = normalizeHookPath(realpathSync(probe));
          return normalizeHookPath(join(realAncestor, ...tail));
        } catch {
          return norm;
        }
      }
    }
  }
}

/**
 * Check whether `rawPath` (resolved against `baseDir`) is strictly contained
 * inside at least one canonical root in `allowedCanonicalRoots` — rejecting
 * non-strings, absolute paths outside root, `..` traversals, `~` home paths outside root,
 * and symlinks targeting outside root (94dbd2de, 66191cc3).
 */
export function isCanonicalPathInsideRoots(
  rawPath: unknown,
  allowedCanonicalRoots: string[],
  baseDir?: string,
): boolean {
  if (
    typeof rawPath !== "string" ||
    !rawPath.trim() ||
    rawPath.includes("\0") ||
    allowedCanonicalRoots.length === 0
  ) {
    return false;
  }
  const trimmed = rawPath.trim();
  const lexicalNorm = normalizeHookPath(trimmed, baseDir);
  const canonicalTarget = resolveCanonicalPath(trimmed, baseDir);

  for (const root of allowedCanonicalRoots) {
    if (
      isPathInsideDir(canonicalTarget, root) &&
      (existsSync(lexicalNorm)
        ? isPathInsideDir(resolveCanonicalPath(lexicalNorm), root)
        : true)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Clamp a board `max_lines` or `max_bytes` value to a positive finite integer
 * bounded above by `explicitCeiling` (when valid) or `defaultCeiling` (94dbd2de).
 */
export function clampBoardLimit(
  entryValue: unknown,
  explicitLimit: number | undefined,
  defaultCeiling: number,
): number {
  const hasValidExplicit =
    typeof explicitLimit === "number" &&
    Number.isFinite(explicitLimit) &&
    explicitLimit > 0;
  const ceiling = hasValidExplicit ? Math.floor(explicitLimit) : defaultCeiling;
  if (hasValidExplicit) {
    return ceiling;
  }
  if (typeof entryValue === "number" && Number.isFinite(entryValue) && entryValue > 0) {
    return Math.min(Math.floor(entryValue), ceiling);
  }
  return ceiling;
}

// ── Shared Session-Start / Pre-Compact Index Discovery Helpers (2a8ea15e, 66191cc3) ──

export interface DiscoveredProjectIndex {
  startDir: string;
  envProjectIndex: string | undefined;
  explicitProject: boolean;
  indexPath: string | null;
  indexBaseDir: string;
  canonicalBaseDir: string;
}

export function discoverProjectIndex(opts: {
  project?: string;
  cwd?: string;
}): DiscoveredProjectIndex {
  const startDir = opts.project
    ? resolve(opts.project)
    : opts.cwd
      ? resolve(opts.cwd)
      : process.cwd();

  const envProjectIndex = process.env.AI_LOADOUT_PROJECT_INDEX?.trim() || undefined;
  const explicitProject = Boolean(opts.project || envProjectIndex);

  let indexPath: string | null = null;
  if (envProjectIndex) {
    indexPath = resolve(envProjectIndex);
  } else if (opts.project) {
    indexPath = projectDestFast(opts.project);
  } else {
    indexPath = findProjectIndex(startDir);
  }

  // Only derive indexBaseDir from dirname^3 when auto-discovered at
  // <project>/.claude/loadout/index.json; explicit --project or shallow
  // AI_LOADOUT_PROJECT_INDEX overrides keep startDir so shallow paths
  // never collapse indexBaseDir to `/` (66191cc3).
  const indexBaseDir =
    indexPath && !opts.project && !envProjectIndex
      ? dirname(dirname(dirname(indexPath)))
      : startDir;

  const canonicalBaseDir = resolveCanonicalPath(indexBaseDir);
  return {
    startDir,
    envProjectIndex,
    explicitProject,
    indexPath,
    indexBaseDir,
    canonicalBaseDir,
  };
}

/**
 * Load and validate a discovered project `index.json` with canonical symlink
 * containment and safe error reporting (no raw JSON parse prefix byte leaks).
 */
export function loadContainedProjectIndex(
  discovered: DiscoveredProjectIndex,
  warnings: WarningCollector,
): LoadoutIndex | null {
  const { indexPath, explicitProject, indexBaseDir, canonicalBaseDir } = discovered;
  if (!indexPath) return null;

  const safeIndexPath = sanitizeWarningField(indexPath);
  if (!existsSync(indexPath)) {
    if (explicitProject) {
      warnings.push(
        `[loadout-os] WARNING: project index not found at ${safeIndexPath}. Run 'loadout-os refresh --project <root> --store <dir>' to build it.`,
      );
    }
    return null;
  }

  // Enforce canonical containment before reading indexPath (blocks symlinks escaping
  // the project root or, for explicit AI_LOADOUT_PROJECT_INDEX overrides, escaping
  // the index file's own parent directory).
  const allowedIndexRoots = [canonicalBaseDir];
  if (explicitProject) {
    const parentRoot = resolveCanonicalPath(dirname(indexPath));
    if (parentRoot) {
      allowedIndexRoots.push(parentRoot);
    }
  }
  if (!isCanonicalPathInsideRoots(indexPath, allowedIndexRoots, indexBaseDir)) {
    warnings.push(
      `[loadout-os] WARNING: rejected project index symlink outside allowed root: ${safeIndexPath}`,
    );
    return null;
  }

  try {
    const raw = fs.readFileSync(indexPath, "utf-8");
    const parsed = JSON.parse(raw) as LoadoutIndex;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) {
      warnings.push(
        `[loadout-os] WARNING: project index at ${safeIndexPath} is malformed (missing entries array).`,
      );
      return null;
    }
    return parsed;
  } catch (err) {
    if (err instanceof SyntaxError) {
      warnings.push(
        `[loadout-os] WARNING: failed to parse project index at ${safeIndexPath}: invalid JSON`,
      );
    } else {
      const msg = sanitizeWarningField(err instanceof Error ? err.message : String(err));
      warnings.push(
        `[loadout-os] WARNING: failed to read project index at ${safeIndexPath}: ${msg}`,
      );
    }
    return null;
  }
}

export interface SessionStartEntryCandidate {
  id: string;
  rawPath: string;
  resolvedPath: string;
  staleAfterMin?: number;
  maxLines?: number;
  maxBytes?: number;
}

/**
 * Shared filter collecting core `metadata.loadout_inject === "session-start"`
 * entries from a loaded index while enforcing canonical root containment and
 * sanitizing all rejected-entry warnings (2a8ea15e, 66191cc3).
 */
export function collectSessionStartEntries(
  loadedIndex: LoadoutIndex | null,
  allowedRoots: string[],
  indexBaseDir: string,
  warnings: WarningCollector,
  seenPaths: Set<string>,
): SessionStartEntryCandidate[] {
  const results: SessionStartEntryCandidate[] = [];
  if (!loadedIndex || !Array.isArray(loadedIndex.entries)) {
    return results;
  }

  for (const entry of loadedIndex.entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.priority !== "core") continue;
    if (entry.metadata?.loadout_inject !== "session-start") continue;

    const safeId = sanitizeWarningField(entry.id) || "(unnamed)";
    if (typeof entry.path !== "string" || !entry.path.trim()) {
      warnings.push(
        `[loadout-os] WARNING: rejected session-start entry '${safeId}' with invalid path`,
      );
      continue;
    }

    if (!isCanonicalPathInsideRoots(entry.path, allowedRoots, indexBaseDir)) {
      const safePath = sanitizeWarningField(entry.path);
      warnings.push(
        `[loadout-os] WARNING: rejected session-start entry '${safeId}' outside project root: ${safePath}`,
      );
      continue;
    }

    const resolvedPath = resolve(indexBaseDir, entry.path);
    const normKey = process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
    if (seenPaths.has(normKey)) continue;
    seenPaths.add(normKey);

    results.push({
      id: safeId,
      rawPath: entry.path,
      resolvedPath,
      staleAfterMin:
        typeof entry.metadata?.stale_after_min === "number"
          ? entry.metadata.stale_after_min
          : undefined,
      maxLines:
        typeof entry.metadata?.max_lines === "number" ? entry.metadata.max_lines : undefined,
      maxBytes:
        typeof entry.metadata?.max_bytes === "number" ? entry.metadata.max_bytes : undefined,
    });
  }

  return results;
}

/**
 * Extract `filePath` and `cwd` from a Claude Code `PostToolUse` JSON payload.
 */
export function parsePostToolUsePayload(raw: string): { filePath?: string; cwd?: string } {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;
    const toolInput =
      parsed.tool_input && typeof parsed.tool_input === "object"
        ? (parsed.tool_input as Record<string, unknown>)
        : undefined;
    const toolResponse =
      parsed.tool_response && typeof parsed.tool_response === "object"
        ? (parsed.tool_response as Record<string, unknown>)
        : undefined;

    const candidate =
      toolInput?.file_path ??
      toolInput?.path ??
      toolResponse?.filePath ??
      toolResponse?.file_path ??
      parsed.file_path;

    return {
      filePath: typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined,
      cwd,
    };
  } catch {
    return {};
  }
}

export interface ResolvedPostWriteContext {
  matchedStore: boolean;
  storeDir: string | null;
  projectRoot: string;
  indexPath: string | null;
  /** Set when `indexPath` exists with corrupt JSON and no valid backup can recover the store (b741ab02). */
  indexError?: string;
}

/**
 * Discover candidate backup files for a corrupt `indexPath`:
 *   1. `${indexPath}.bak` (default backup)
 *   2. `${basename(indexPath)}.*.bak` in `dirname(indexPath)` sorted newest mtime first
 */
function listIndexBackupCandidates(indexPath: string): string[] {
  const candidates: string[] = [];
  const defaultBak = `${indexPath}.bak`;
  if (existsSync(defaultBak)) {
    candidates.push(defaultBak);
  }

  const idxDir = dirname(indexPath);
  const idxBase = basename(indexPath);
  const prefix = `${idxBase}.`;
  try {
    const hashed: { path: string; mtimeMs: number }[] = [];
    for (const name of readdirSync(idxDir)) {
      if (name === `${idxBase}.bak`) continue;
      if (name.startsWith(prefix) && name.endsWith(".bak")) {
        const full = join(idxDir, name);
        try {
          const st = statSync(full);
          if (st.isFile()) {
            hashed.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore unreadable backup candidate
        }
      }
    }
    hashed.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const h of hashed) {
      candidates.push(h.path);
    }
  } catch {
    // ignore unreadable directory
  }
  return candidates;
}

/**
 * Normalize a path prefix for `profiles.json` matching (case-folded, forward-slashed,
 * trailing slashes stripped).
 */
function normalizeProfilePrefix(rawPath: string): string {
  let norm = normalizeHookPath(rawPath);
  while (norm.endsWith("/")) norm = norm.slice(0, -1);
  return norm.toLowerCase();
}

/**
 * Look up user-configured external store roots for `projectRoot` from the global
 * `~/.ai-loadout/profiles.json` (or `profilesPath` / `AI_LOADOUT_PROFILES_PATH`).
 * Mirrors `apps/hook/loadout-hook.mjs` and `loadProfileConfig` (`profiles.<prefix>`
 * including `worktrees` and `prefixes` aliases, plus `projectStores` fallback)
 * without importing `pretool.ts` or `refresh.ts` (945693ea).
 */
export function resolveTrustedProjectStores(
  projectRoot: string,
  profilesPath?: string,
): string[] {
  const explicitPath = profilesPath?.trim();
  const envPath = process.env.AI_LOADOUT_PROFILES_PATH?.trim();
  const profilesFile = explicitPath
    ? resolve(explicitPath)
    : envPath
      ? resolve(envPath)
      : join(homedir(), ".ai-loadout", "profiles.json");
  if (!existsSync(profilesFile)) return [];

  try {
    const parsed = JSON.parse(fs.readFileSync(profilesFile, "utf-8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];

    const normProj = normalizeProfilePrefix(projectRoot);
    const normCanonProj = normalizeProfilePrefix(resolveCanonicalPath(projectRoot));
    const matchesPrefix = (rawPrefix: unknown): number => {
      if (typeof rawPrefix !== "string" || !rawPrefix.trim()) return -1;
      const normPrefix = normalizeProfilePrefix(rawPrefix);
      if (!normPrefix) return -1;
      const hit =
        normProj === normPrefix ||
        normProj.startsWith(normPrefix + "/") ||
        normCanonProj === normPrefix ||
        normCanonProj.startsWith(normPrefix + "/");
      return hit ? normPrefix.length : -1;
    };

    let bestLen = -1;
    let bestStores: string[] = [];

    const profilesObj = parsed.profiles;
    if (profilesObj && typeof profilesObj === "object" && !Array.isArray(profilesObj)) {
      for (const [prefix, val] of Object.entries(profilesObj as Record<string, unknown>)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        const entryStores: string[] = [];
        if (typeof rec.store === "string" && rec.store.trim()) {
          entryStores.push(rec.store.trim());
        }
        if (Array.isArray(rec.stores)) {
          for (const st of rec.stores) {
            if (typeof st === "string" && st.trim()) entryStores.push(st.trim());
          }
        }
        if (entryStores.length === 0) continue;

        const candidatePrefixes: unknown[] = [prefix];
        if (Array.isArray(rec.worktrees)) candidatePrefixes.push(...rec.worktrees);
        if (Array.isArray(rec.prefixes)) candidatePrefixes.push(...rec.prefixes);

        let entryBest = -1;
        for (const pfx of candidatePrefixes) {
          const len = matchesPrefix(pfx);
          if (len > entryBest) entryBest = len;
        }
        if (entryBest > bestLen) {
          bestLen = entryBest;
          bestStores = entryStores;
        }
      }
    }

    const projectStoresObj = parsed.projectStores;
    if (
      bestStores.length === 0 &&
      projectStoresObj &&
      typeof projectStoresObj === "object" &&
      !Array.isArray(projectStoresObj)
    ) {
      for (const [rawPrefix, storeDir] of Object.entries(
        projectStoresObj as Record<string, unknown>,
      )) {
        if (typeof storeDir !== "string" || !storeDir.trim()) continue;
        const len = matchesPrefix(rawPrefix);
        if (len > bestLen) {
          bestLen = len;
          bestStores = [storeDir.trim()];
        }
      }
    }

    return Array.from(new Set(bestStores.map((s) => resolveCanonicalPath(s))));
  } catch {
    return [];
  }
}

/**
 * Resolve whether a `PostToolUse` edit falls inside an authorized memory store
 * without importing `refresh.ts` or `@mcptoolshop/claude-memories`.
 *
 * When `--store` is NOT explicitly passed:
 * - Any `storeDir` derived from `index.json` (or `.bak` / `.<hash>.bak`) `source`
 *   is validated against canonical `projectRoot` via `realpathSync` (94dbd2de).
 * - If `index.json` contains corrupt JSON and no valid backup recovers an in-project
 *   store, sets `indexError` so callers fail closed with exit code 2 (b741ab02).
 */
export function resolvePostWriteContext(opts: PostWriteOptions = {}): ResolvedPostWriteContext {
  const payload = opts.stdinJson ? parsePostToolUsePayload(opts.stdinJson) : {};
  const editedPath = opts.filePath ?? payload.filePath;
  const startDir = opts.project
    ? normalizeHookPath(opts.project)
    : opts.cwd
      ? normalizeHookPath(opts.cwd)
      : payload.cwd
        ? normalizeHookPath(payload.cwd)
        : normalizeHookPath(process.cwd());

  if (!editedPath) {
    return { matchedStore: false, storeDir: null, projectRoot: startDir, indexPath: null };
  }

  const resolvedEditedPath = normalizeHookPath(editedPath, startDir);

  const envProjectIndex = process.env.AI_LOADOUT_PROJECT_INDEX?.trim();
  let indexPath: string | null = null;
  if (envProjectIndex) {
    indexPath = normalizeHookPath(envProjectIndex, startDir);
  } else if (opts.project) {
    indexPath = projectDestFast(startDir);
  } else {
    indexPath = findProjectIndex(startDir);
  }

  let projectRoot = opts.project ? normalizeHookPath(opts.project) : startDir;
  const explicitStore = Boolean(opts.store);
  let storeDir: string | null = opts.store ? normalizeHookPath(opts.store, startDir) : null;
  let indexError: string | undefined;

  if (indexPath && existsSync(indexPath)) {
    if (!opts.project && !envProjectIndex) {
      projectRoot = dirname(dirname(dirname(indexPath)));
    }
    if (!storeDir) {
      const canonicalProjectRoot = resolveCanonicalPath(projectRoot);
      const trustedStores = resolveTrustedProjectStores(projectRoot, opts.profilesPath);
      const allowedStoreRoots = [canonicalProjectRoot, ...trustedStores];
      let primaryParseFailed = false;
      let parseReason = "invalid JSON";

      try {
        const raw = fs.readFileSync(indexPath, "utf-8");
        const parsed = JSON.parse(raw) as LoadoutIndex;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          primaryParseFailed = true;
          parseReason = "not a JSON object";
        } else if (typeof parsed.source === "string" && parsed.source.trim()) {
          const candidateStore = dirname(normalizeHookPath(parsed.source.trim(), projectRoot));
          if (isCanonicalPathInsideRoots(candidateStore, allowedStoreRoots, projectRoot)) {
            storeDir = candidateStore;
          }
        }
      } catch (err) {
        primaryParseFailed = true;
        parseReason = err instanceof SyntaxError ? "invalid JSON" : "unreadable index";
      }

      if (primaryParseFailed) {
        // #16c / b741ab02: scan default .bak and sibling hashed .<hash>.bak backups.
        // Prefer an authorized backup whose store contains resolvedEditedPath.
        let fallbackStore: string | null = null;
        let matchingStore: string | null = null;

        for (const bakPath of listIndexBackupCandidates(indexPath)) {
          try {
            const rawBak = fs.readFileSync(bakPath, "utf-8");
            const parsedBak = JSON.parse(rawBak) as LoadoutIndex;
            if (
              !parsedBak ||
              typeof parsedBak !== "object" ||
              typeof parsedBak.source !== "string" ||
              !parsedBak.source.trim()
            ) {
              continue;
            }
            const candidateStore = dirname(normalizeHookPath(parsedBak.source.trim(), projectRoot));
            if (!isCanonicalPathInsideRoots(candidateStore, allowedStoreRoots, projectRoot)) {
              continue;
            }
            if (!fallbackStore) {
              fallbackStore = candidateStore;
            }
            const canonicalCandidate = resolveCanonicalPath(candidateStore);
            if (
              isPathInsideDir(resolvedEditedPath, candidateStore, startDir) &&
              isCanonicalPathInsideRoots(resolvedEditedPath, [canonicalCandidate], startDir)
            ) {
              matchingStore = candidateStore;
              break;
            }
          } catch {
            // Backup unreadable or corrupt — keep scanning other candidates
          }
        }

        storeDir = matchingStore ?? fallbackStore;
        if (!storeDir) {
          indexError =
            `Project index at ${indexPath} is corrupt (${parseReason}) and no valid backup could recover the memory store. ` +
            `Run 'loadout-os refresh --project ${projectRoot} --store <dir>' to rebuild it.`;
        }
      }
    }
  }

  if (indexError) {
    return {
      matchedStore: false,
      storeDir: null,
      projectRoot,
      indexPath,
      indexError,
    };
  }

  if (!storeDir) {
    return { matchedStore: false, storeDir: null, projectRoot, indexPath };
  }

  // Verify the edited file is inside the resolved store (including canonical symlink check)
  const canonicalStore = resolveCanonicalPath(storeDir);
  const insideStore =
    isPathInsideDir(resolvedEditedPath, storeDir, startDir) &&
    (explicitStore || isCanonicalPathInsideRoots(resolvedEditedPath, [canonicalStore], startDir));

  return {
    matchedStore: insideStore,
    storeDir,
    projectRoot,
    indexPath,
  };
}

/**
 * Slim `UserPromptSubmit` hot path for `runSessionStart({ userPromptSubmit: true })` (c2947425 + 94dbd2de + 66191cc3):
 *   - Skips `isStoreNewerThanIndex` full directory walks
 *   - Skips synchronous `runRefresh`
 *   - Skips fallback `.md` store scanning
 *   - Checks board staleness via `statSync` mtime against indexed `stale_after_min`
 *     WITHOUT reading full board file bodies
 *   - Enforces canonical `realpathSync` containment on indexPath, every `entry.path`, and `loadedIndex.source`
 *   - Sanitizes and bounds all emitted warnings.
 */
export function runUserPromptSubmitFast(opts: SessionStartOptions = {}): SessionStartResult {
  const warnings = createWarningCollector();
  const nowMs = opts.nowMs ?? Date.now();

  const discovered = discoverProjectIndex(opts);
  const loadedIndex = loadContainedProjectIndex(discovered, warnings);

  const trustedStores = resolveTrustedProjectStores(discovered.indexBaseDir, opts.profilesPath);
  const allowedRoots: string[] = [discovered.canonicalBaseDir, ...trustedStores];
  if (opts.store) {
    allowedRoots.push(resolveCanonicalPath(opts.store));
  }

  // Warn if loadedIndex.source escapes project root (and trusted profile stores) when --store was not explicitly passed
  if (!opts.store && loadedIndex && loadedIndex.source !== undefined) {
    if (typeof loadedIndex.source !== "string" || !loadedIndex.source.trim()) {
      warnings.push(
        `[loadout-os] WARNING: ignoring malformed index source outside project root (pass --store to allow an external store).`,
      );
    } else {
      const derivedStore = dirname(normalizeHookPath(loadedIndex.source, discovered.indexBaseDir));
      if (!isCanonicalPathInsideRoots(derivedStore, allowedRoots, discovered.indexBaseDir)) {
        const safeSource = sanitizeWarningField(loadedIndex.source);
        warnings.push(
          `[loadout-os] WARNING: ignoring external index source outside project root: ${safeSource} (pass --store to allow an external store).`,
        );
      }
    }
  }

  const seenPaths = new Set<string>();
  const candidates = collectSessionStartEntries(
    loadedIndex,
    allowedRoots,
    discovered.indexBaseDir,
    warnings,
    seenPaths,
  );

  for (const candidate of candidates) {
    const safeResolved = sanitizeWarningField(candidate.resolvedPath);
    if (!existsSync(candidate.resolvedPath)) {
      warnings.push(
        `[loadout-os] WARNING: session-start file missing on disk: ${safeResolved} (entry '${candidate.id}').`,
      );
      continue;
    }

    let mtimeMs: number;
    try {
      // Re-verify canonical target before statSync (defense-in-depth)
      const realTarget = normalizeHookPath(realpathSync(candidate.resolvedPath));
      if (!allowedRoots.some((root) => isPathInsideDir(realTarget, root))) {
        const safeRaw = sanitizeWarningField(candidate.rawPath);
        warnings.push(
          `[loadout-os] WARNING: rejected session-start symlink '${candidate.id}' escaping project root: ${safeRaw}`,
        );
        continue;
      }
      mtimeMs = statSync(candidate.resolvedPath).mtimeMs;
    } catch (err) {
      const msg = sanitizeWarningField(err instanceof Error ? err.message : String(err));
      warnings.push(
        `[loadout-os] WARNING: session-start file unreadable: ${safeResolved} (${msg}).`,
      );
      continue;
    }

    const effectiveStaleMin = opts.staleAfterMin ?? candidate.staleAfterMin;
    if (typeof effectiveStaleMin === "number" && effectiveStaleMin > 0) {
      const ageMin = (nowMs - mtimeMs) / 60_000;
      if (ageMin > effectiveStaleMin) {
        const safeBase = sanitizeWarningField(basename(candidate.resolvedPath));
        warnings.push(
          `[loadout-os] WARNING: ${safeBase} is stale (${Math.round(ageMin)}m old > threshold ${effectiveStaleMin}m). Refresh ${safeResolved} before acting or compacting.`,
        );
      }
    }
  }

  const finalWarnings = warnings.finalize();
  const output = finalWarnings.length > 0 ? finalWarnings.join("\n") + "\n" : "";
  return {
    output,
    warnings: finalWarnings,
    injectedFiles: [],
    refreshedStore: false,
    truncatedFiles: [],
  };
}
