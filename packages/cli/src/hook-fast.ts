/**
 * Lightweight, zero-heavy-dependency helpers for `loadout-os hook` fast paths:
 *   - `hook post-write` outside-store early exit (never imports `refresh.ts` / `claude-memories`)
 *   - `hook session-start --user-prompt-submit` metadata-only staleness check (never imports `refresh.ts`
 *     and never reads full board bodies)
 *   - Canonical `realpathSync` containment checks and hard board cap clamping (94dbd2de)
 */

import fs, { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

import { findProjectIndex, type LoadoutIndex } from "@mcptoolshop/ai-loadout";

export const DEFAULT_BOARD_MAX_LINES = 60;
export const DEFAULT_BOARD_MAX_BYTES = 6_000;
export const DEFAULT_PRECOMPACT_STALE_MIN = 60;

export interface SessionStartOptions {
  /** Explicit project root containing `.claude/loadout/index.json`. */
  project?: string;
  /** Explicit memory store directory containing `MEMORY.md` and topic files. */
  store?: string;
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
 */
export function isPathInsideDir(filePath: string, dirPath: string, baseDir?: string): boolean {
  const normFile = normalizeHookPath(filePath, baseDir);
  const rawDir = normalizeHookPath(dirPath, baseDir);
  let dirEnd = rawDir.length;
  while (dirEnd > 0 && rawDir.charCodeAt(dirEnd - 1) === 47) {
    dirEnd--;
  }
  const normDir = rawDir.slice(0, dirEnd);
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
 * absolute paths outside root, `..` traversals, `~` home paths outside root,
 * and symlinks targeting outside root (94dbd2de).
 */
export function isCanonicalPathInsideRoots(
  rawPath: string,
  allowedCanonicalRoots: string[],
  baseDir?: string,
): boolean {
  if (!rawPath || !rawPath.trim() || allowedCanonicalRoots.length === 0) {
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
}

/**
 * Resolve whether a `PostToolUse` edit falls inside an authorized memory store
 * without importing `refresh.ts` or `@mcptoolshop/claude-memories`.
 *
 * When `--store` is NOT explicitly passed, any `storeDir` derived from
 * `index.json` (or `.bak`) `source` is validated against canonical `projectRoot`
 * via `realpathSync` (94dbd2de): external sources are rejected (`matchedStore: false`).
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

  if (indexPath && existsSync(indexPath)) {
    if (!opts.project && !envProjectIndex) {
      projectRoot = dirname(dirname(dirname(indexPath)));
    }
    if (!storeDir) {
      let derivedSource: string | null = null;
      try {
        const raw = fs.readFileSync(indexPath, "utf-8");
        const parsed = JSON.parse(raw) as LoadoutIndex;
        if (parsed && typeof parsed.source === "string" && parsed.source.trim()) {
          derivedSource = parsed.source.trim();
        }
      } catch {
        // #16c: fallback to <indexPath>.bak if primary index is corrupt JSON
        try {
          const bakPath = `${indexPath}.bak`;
          if (existsSync(bakPath)) {
            const rawBak = fs.readFileSync(bakPath, "utf-8");
            const parsedBak = JSON.parse(rawBak) as LoadoutIndex;
            if (parsedBak && typeof parsedBak.source === "string" && parsedBak.source.trim()) {
              derivedSource = parsedBak.source.trim();
            }
          }
        } catch {
          // .bak also missing/corrupt
        }
      }

      if (derivedSource) {
        const candidateStore = dirname(normalizeHookPath(derivedSource, projectRoot));
        const canonicalProjectRoot = resolveCanonicalPath(projectRoot);
        if (isCanonicalPathInsideRoots(candidateStore, [canonicalProjectRoot], projectRoot)) {
          storeDir = candidateStore;
        }
        // Else: derived storeDir escapes projectRoot without explicit --store -> reject
      }
    }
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
 * Slim `UserPromptSubmit` hot path for `runSessionStart({ userPromptSubmit: true })` (c2947425 + 94dbd2de):
 *   - Skips `isStoreNewerThanIndex` full directory walks
 *   - Skips synchronous `runRefresh`
 *   - Skips fallback `.md` store scanning
 *   - Checks board staleness via `statSync` mtime against indexed `stale_after_min`
 *     WITHOUT reading full board file bodies
 *   - Enforces canonical `realpathSync` containment on every `entry.path` and `loadedIndex.source`.
 */
export function runUserPromptSubmitFast(opts: SessionStartOptions = {}): SessionStartResult {
  const warnings: string[] = [];
  const nowMs = opts.nowMs ?? Date.now();

  const startDir = opts.project
    ? resolve(opts.project)
    : opts.cwd
      ? resolve(opts.cwd)
      : process.cwd();

  const envProjectIndex = process.env.AI_LOADOUT_PROJECT_INDEX?.trim();
  const explicitProject = Boolean(opts.project || envProjectIndex);

  let indexPath: string | null = null;
  if (envProjectIndex) {
    indexPath = resolve(envProjectIndex);
  } else if (opts.project) {
    indexPath = projectDestFast(opts.project);
  } else {
    indexPath = findProjectIndex(startDir);
  }

  let loadedIndex: LoadoutIndex | null = null;
  let indexBaseDir = startDir;

  if (indexPath) {
    indexBaseDir = dirname(dirname(dirname(indexPath)));
    if (!existsSync(indexPath)) {
      if (explicitProject) {
        warnings.push(
          `[loadout-os] WARNING: project index not found at ${indexPath}. Run 'loadout-os refresh --project <root> --store <dir>' to build it.`,
        );
      }
    } else {
      try {
        const raw = fs.readFileSync(indexPath, "utf-8");
        const parsed = JSON.parse(raw) as LoadoutIndex;
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) {
          warnings.push(
            `[loadout-os] WARNING: project index at ${indexPath} is malformed (missing entries array).`,
          );
        } else {
          loadedIndex = parsed;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `[loadout-os] WARNING: failed to parse project index at ${indexPath}: ${msg}`,
        );
      }
    }
  }

  const canonicalBaseDir = resolveCanonicalPath(indexBaseDir);
  const allowedRoots: string[] = [canonicalBaseDir];
  if (opts.store) {
    allowedRoots.push(resolveCanonicalPath(opts.store));
  }

  // Warn if loadedIndex.source escapes project root when --store was not explicitly passed
  if (!opts.store && loadedIndex?.source) {
    const derivedStore = dirname(normalizeHookPath(loadedIndex.source, indexBaseDir));
    if (!isCanonicalPathInsideRoots(derivedStore, [canonicalBaseDir], indexBaseDir)) {
      warnings.push(
        `[loadout-os] WARNING: ignoring external index source outside project root: ${loadedIndex.source} (pass --store to allow an external store).`,
      );
    }
  }

  const seenPaths = new Set<string>();
  if (loadedIndex && Array.isArray(loadedIndex.entries)) {
    for (const entry of loadedIndex.entries) {
      if (entry.priority !== "core") continue;
      if (entry.metadata?.loadout_inject !== "session-start") continue;

      if (!isCanonicalPathInsideRoots(entry.path, allowedRoots, indexBaseDir)) {
        warnings.push(
          `[loadout-os] WARNING: rejected session-start entry '${entry.id}' outside project root: ${entry.path}`,
        );
        continue;
      }

      const resolvedPath = resolve(indexBaseDir, entry.path);
      const normKey = process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
      if (seenPaths.has(normKey)) continue;
      seenPaths.add(normKey);

      if (!existsSync(resolvedPath)) {
        warnings.push(
          `[loadout-os] WARNING: session-start file missing on disk: ${resolvedPath} (entry '${entry.id}').`,
        );
        continue;
      }

      let mtimeMs: number;
      try {
        // Re-verify canonical target before statSync (defense-in-depth)
        const realTarget = normalizeHookPath(realpathSync(resolvedPath));
        if (!allowedRoots.some((root) => isPathInsideDir(realTarget, root))) {
          warnings.push(
            `[loadout-os] WARNING: rejected session-start symlink '${entry.id}' escaping project root: ${entry.path}`,
          );
          continue;
        }
        mtimeMs = statSync(resolvedPath).mtimeMs;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `[loadout-os] WARNING: session-start file unreadable: ${resolvedPath} (${msg}).`,
        );
        continue;
      }

      const indexedStaleMin =
        typeof entry.metadata?.stale_after_min === "number"
          ? entry.metadata.stale_after_min
          : undefined;
      const effectiveStaleMin = opts.staleAfterMin ?? indexedStaleMin;

      if (typeof effectiveStaleMin === "number" && effectiveStaleMin > 0) {
        const ageMin = (nowMs - mtimeMs) / 60_000;
        if (ageMin > effectiveStaleMin) {
          warnings.push(
            `[loadout-os] WARNING: ${basename(resolvedPath)} is stale (${Math.round(ageMin)}m old > threshold ${effectiveStaleMin}m). Refresh ${resolvedPath} before acting or compacting.`,
          );
        }
      }
    }
  }

  const output = warnings.length > 0 ? warnings.join("\n") + "\n" : "";
  return {
    output,
    warnings,
    injectedFiles: [],
    refreshedStore: false,
    truncatedFiles: [],
  };
}
