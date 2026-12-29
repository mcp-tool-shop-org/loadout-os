/**
 * loadout-os hook — runtime hook commands:
 *   - loadout-os hook test           (drive the UserPromptSubmit router on a sample prompt)
 *   - loadout-os hook session-start  (SessionStart / UserPromptSubmit board injector & staleness check)
 *   - loadout-os hook pre-compact    (PreCompact board staleness check before context compaction)
 */

import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  rmSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir, homedir } from "node:os";

import {
  findProjectIndex,
  parseFrontmatter,
  type LoadoutIndex,
} from "@mcptoolshop/ai-loadout";

import { BOLD, DIM, RESET, YELLOW, CYAN, log, ok, warn, info } from "./console.js";
import { runRefresh, projectDest } from "./refresh.js";
import {
  DEFAULT_BOARD_MAX_LINES,
  DEFAULT_BOARD_MAX_BYTES,
  DEFAULT_PRECOMPACT_STALE_MIN,
  writeUtf8Stdout,
  readHookStdin,
  normalizeHookPath,
  isPathInsideDir,
  resolveCanonicalPath,
  isCanonicalPathInsideRoots,
  clampBoardLimit,
  parsePostToolUsePayload,
  resolvePostWriteContext,
  runUserPromptSubmitFast,
  type SessionStartOptions,
  type SessionStartResult,
  type PostWriteOptions,
  type PostWriteResult,
} from "./hook-fast.js";

export {
  DEFAULT_BOARD_MAX_LINES,
  DEFAULT_BOARD_MAX_BYTES,
  DEFAULT_PRECOMPACT_STALE_MIN,
  writeUtf8Stdout,
  readHookStdin,
  normalizeHookPath,
  isPathInsideDir,
  parsePostToolUsePayload,
};
export type {
  SessionStartOptions,
  SessionStartResult,
  PostWriteOptions,
  PostWriteResult,
};

export interface HookTestOptions {
  prompt: string;
  hookPath: string;
  /** Live global index to copy into the isolated HOME (default ~/.ai-loadout/index.json). */
  liveIndex?: string;
}

export interface HookTestResult {
  ran: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  injected: boolean;
  /** Parsed additionalContext when the hook injected, else null. */
  additionalContext: string | null;
  note: string;
}

const DEFAULT_PROMPT =
  "How do I validate memory entries and refresh the index before npm publish?";

/**
 * Issue #15: point at the BUNDLED hook (apps/hook/dist/loadout-hook.mjs), not
 * the dependency-having source (apps/hook/loadout-hook.mjs) — this is the same
 * artifact `doctor`'s hook-drift check compares against the live copy under
 * `~/.claude/loadout-hook/` (see doctor.ts `hookSource`), and the one actually
 * deployed. Running `hook test` against the un-bundled source would exercise
 * a different file than the one that ships.
 */
export function defaultHookPath(repoRoot: string = process.cwd()): string {
  return resolve(repoRoot, "apps", "hook", "dist", "loadout-hook.mjs");
}

/**
 * Run the hook against a sample prompt in an isolated HOME so the live
 * usage.jsonl is never written. Returns a structured result; never throws for
 * an absent hook (returns ran:false).
 */
export function runHookTest(opts: HookTestOptions): HookTestResult {
  const prompt = opts.prompt || DEFAULT_PROMPT;
  const hookPath = opts.hookPath;
  const liveIndex = opts.liveIndex ?? join(homedir(), ".ai-loadout", "index.json");

  if (!existsSync(hookPath)) {
    return {
      ran: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      injected: false,
      additionalContext: null,
      note:
        `hook test runs from the loadout-os repo; apps/hook not found ` +
        `(${hookPath}). Clone/run from the repo to exercise the runtime hook.`,
    };
  }

  const sandbox = mkdtempSync(join(tmpdir(), "loadout-hook-test-"));
  try {
    const sandboxAiLoadout = join(sandbox, ".ai-loadout");
    mkdirSync(sandboxAiLoadout, { recursive: true });

    let indexCopied = false;
    if (existsSync(liveIndex)) {
      copyFileSync(liveIndex, join(sandboxAiLoadout, "index.json"));
      indexCopied = true;
    }

    const payload = JSON.stringify({
      prompt,
      session_id: "loadout-os-hook-test",
    });

    const env = {
      ...process.env,
      HOME: sandbox,
      USERPROFILE: sandbox,
    };

    const res = spawnSync(process.execPath, [hookPath], {
      input: payload,
      env,
      encoding: "utf-8",
      cwd: dirname(hookPath),
    });

    const stdout = res.stdout ?? "";
    const stderr = res.stderr ?? "";

    let injected = false;
    let additionalContext: string | null = null;
    if (stdout.trim()) {
      try {
        const parsed = JSON.parse(stdout);
        additionalContext =
          parsed?.hookSpecificOutput?.additionalContext ?? null;
        injected = !!additionalContext;
      } catch {
        // non-JSON stdout — leave injected false, surface raw stdout
      }
    }

    const note = indexCopied
      ? "Ran against an isolated copy of the live index (usage.jsonl write sandboxed)."
      : `No live index at ${liveIndex} — hook ran but had nothing to match (expected silent).`;

    return {
      ran: true,
      exitCode: res.status,
      stdout,
      stderr,
      injected,
      additionalContext,
      note,
    };
  } finally {
    try {
      rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/** Render a hook-test result. */
export function printHookTest(prompt: string, r: HookTestResult): void {
  log();
  log(`${BOLD}loadout-os hook test${RESET}`);
  log(`  ${DIM}prompt:${RESET} ${CYAN}${prompt}${RESET}`);
  log();
  if (!r.ran) {
    warn(r.note);
    return;
  }
  info(r.note);
  log(`  ${DIM}exit code: ${r.exitCode}${RESET}`);
  log();
  if (r.injected && r.additionalContext) {
    ok("Hook injected pointers:");
    for (const line of r.additionalContext.split("\n")) {
      log(`    ${line}`);
    }
  } else {
    log(`  ${YELLOW}!${RESET} Hook was silent (no pointer met the score floor for this prompt).`);
    if (r.stderr.trim()) {
      log(`  ${DIM}stderr:${RESET}`);
      for (const line of r.stderr.split("\n")) {
        if (line.trim()) log(`    ${DIM}${line}${RESET}`);
      }
    }
  }
  log();
}

// ── Part C: Session-Start Board & Pre-Compact Staleness Hook ──────────

interface DiscoveredBoard {
  id: string;
  filePath: string;
  staleAfterMin?: number;
  maxLines?: number;
  maxBytes?: number;
}

/**
 * Check whether any `.md` file in `storeDir` has an `mtimeMs` newer than `indexPath` (F-13).
 */
function isStoreNewerThanIndex(storeDir: string, indexPath: string): boolean {
  try {
    if (!existsSync(storeDir) || !existsSync(indexPath)) return false;
    const indexMtime = statSync(indexPath).mtimeMs;
    const entries = readdirSync(storeDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        const mdPath = join(storeDir, entry.name);
        if (statSync(mdPath).mtimeMs > indexMtime) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Truncate `content` to at most `maxLines` lines and `maxBytes` UTF-8 bytes,
 * appending a visible truncation note when either cap is exceeded (F-29).
 */
export function capBoardContent(
  content: string,
  fileName: string,
  maxLines: number,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const safeMaxLines =
    typeof maxLines === "number" && Number.isFinite(maxLines) && maxLines > 0
      ? Math.floor(maxLines)
      : DEFAULT_BOARD_MAX_LINES;
  const safeMaxBytes =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : DEFAULT_BOARD_MAX_BYTES;

  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(normalized, "utf-8");

  if (totalLines <= safeMaxLines && totalBytes <= safeMaxBytes) {
    return { text: normalized.endsWith("\n") ? normalized : normalized + "\n", truncated: false };
  }

  const keptLines: string[] = [];
  let runningBytes = 0;
  for (let i = 0; i < Math.min(lines.length, safeMaxLines); i++) {
    const lineWithNl = lines[i] + "\n";
    const lineBytes = Buffer.byteLength(lineWithNl, "utf-8");
    if (runningBytes + lineBytes > safeMaxBytes) {
      if (keptLines.length === 0) {
        // First line alone exceeds maxBytes: slice buffer safely on UTF-8 boundary
        const buf = Buffer.from(lines[i], "utf-8").subarray(0, Math.max(1, safeMaxBytes));
        keptLines.push(buf.toString("utf-8"));
      }
      break;
    }
    keptLines.push(lines[i]);
    runningBytes += lineBytes;
  }

  const note =
    `[truncated: ${fileName} exceeded session-start cap ` +
    `(${totalLines} lines / ${totalBytes} bytes > cap ${safeMaxLines} lines / ${safeMaxBytes} bytes) ` +
    `— trim the board or archive completed items]\n`;

  return {
    text: keptLines.join("\n") + "\n" + note,
    truncated: true,
  };
}

/**
 * Run `session-start` (or its `--user-prompt-submit` / `pre-compact` variants).
 * Always fails open (never throws) and surfaces visible warnings when the index
 * or board is missing, corrupt, escaping root, or stale (F-01, F-11, F-13, F-17, F-29, 94dbd2de, c2947425).
 */
export function runSessionStart(opts: SessionStartOptions = {}): SessionStartResult {
  // c2947425: Slim UserPromptSubmit hot path — skip full store walks, synchronous
  // runRefresh, fallback .md scans, and full board reads.
  if (opts.userPromptSubmit) {
    return runUserPromptSubmitFast(opts);
  }

  const warnings: string[] = [];
  const injectedFiles: string[] = [];
  const truncatedFiles: string[] = [];
  let refreshedStore = false;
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
    indexPath = projectDest(opts.project);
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

  // 94dbd2de: Compute canonical allowed roots via realpathSync.
  // Explicit --store CLI override adds the configured external store root.
  const canonicalBaseDir = resolveCanonicalPath(indexBaseDir);
  const allowedRoots: string[] = [canonicalBaseDir];
  let storeDir: string | null = null;
  if (opts.store) {
    storeDir = resolve(opts.store);
    allowedRoots.push(resolveCanonicalPath(storeDir));
  } else if (loadedIndex?.source) {
    const derivedStore = dirname(normalizeHookPath(loadedIndex.source, indexBaseDir));
    if (isCanonicalPathInsideRoots(derivedStore, [canonicalBaseDir], indexBaseDir)) {
      storeDir = resolve(derivedStore);
    } else {
      warnings.push(
        `[loadout-os] WARNING: ignoring external index source outside project root: ${loadedIndex.source} (pass --store to allow an external store).`,
      );
    }
  }

  // F-13: If any <store>/*.md is newer than the project index.json, auto-refresh or warn
  if (storeDir && indexPath && existsSync(indexPath) && isStoreNewerThanIndex(storeDir, indexPath)) {
    try {
      const refreshRes = runRefresh({
        store: storeDir,
        dest: indexPath,
        project: indexBaseDir,
      });
      if (refreshRes.wrote) {
        refreshedStore = true;
        const raw = fs.readFileSync(indexPath, "utf-8");
        loadedIndex = JSON.parse(raw) as LoadoutIndex;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(
        `[loadout-os] WARNING: store files in ${storeDir} are newer than ${indexPath} and auto-refresh failed: ${msg}`,
      );
    }
  }

  // Discover all core entries with metadata.loadout_inject === "session-start"
  const boards: DiscoveredBoard[] = [];
  const seenPaths = new Set<string>();

  if (loadedIndex && Array.isArray(loadedIndex.entries)) {
    for (const entry of loadedIndex.entries) {
      if (entry.priority !== "core") continue;
      if (entry.metadata?.loadout_inject !== "session-start") continue;

      // 94dbd2de: Enforce canonical realpathSync containment inside allowed roots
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

      const staleMin =
        typeof entry.metadata?.stale_after_min === "number"
          ? entry.metadata.stale_after_min
          : undefined;
      const entryMaxLines =
        typeof entry.metadata?.max_lines === "number" ? entry.metadata.max_lines : undefined;
      const entryMaxBytes =
        typeof entry.metadata?.max_bytes === "number" ? entry.metadata.max_bytes : undefined;

      boards.push({
        id: entry.id,
        filePath: resolvedPath,
        staleAfterMin: staleMin,
        maxLines: entryMaxLines,
        maxBytes: entryMaxBytes,
      });
    }
  }

  // Fallback: if index was missing/corrupt or had no entries, scan storeDir for session-start files
  if (boards.length === 0 && storeDir && existsSync(storeDir)) {
    try {
      const files = readdirSync(storeDir, { withFileTypes: true });
      for (const f of files) {
        if ((!f.isFile() && !f.isSymbolicLink()) || !f.name.endsWith(".md") || f.name === "MEMORY.md") {
          continue;
        }
        const fullPath = join(storeDir, f.name);
        // 94dbd2de: Reject symlinks in fallback store scan pointing outside allowed roots
        if (!isCanonicalPathInsideRoots(fullPath, allowedRoots, storeDir)) {
          warnings.push(
            `[loadout-os] WARNING: rejected session-start fallback file outside allowed root: ${f.name}`,
          );
          continue;
        }
        try {
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        const normKey = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
        if (seenPaths.has(normKey)) continue;
        try {
          const raw = fs.readFileSync(fullPath, "utf-8");
          const { frontmatter } = parseFrontmatter(raw);
          if (
            frontmatter &&
            frontmatter.priority === "core" &&
            frontmatter.metadata?.loadout_inject === "session-start"
          ) {
            seenPaths.add(normKey);
            boards.push({
              id: frontmatter.id,
              filePath: fullPath,
              staleAfterMin:
                typeof frontmatter.metadata?.stale_after_min === "number"
                  ? frontmatter.metadata.stale_after_min
                  : undefined,
              maxLines:
                typeof frontmatter.metadata?.max_lines === "number"
                  ? frontmatter.metadata.max_lines
                  : undefined,
              maxBytes:
                typeof frontmatter.metadata?.max_bytes === "number"
                  ? frontmatter.metadata.max_bytes
                  : undefined,
            });
          }
        } catch {
          // ignore unreadable store file during fallback scan
        }
      }
    } catch {
      // ignore unreadable storeDir
    }
  }

  if (boards.length === 0 && (explicitProject || Boolean(opts.store)) && warnings.length === 0) {
    warnings.push(
      `[loadout-os] WARNING: no core entry with metadata.loadout_inject: session-start found.`,
    );
  }

  const sections: string[] = [];

  for (const board of boards) {
    if (!existsSync(board.filePath)) {
      warnings.push(
        `[loadout-os] WARNING: session-start file missing on disk: ${board.filePath} (entry '${board.id}').`,
      );
      continue;
    }

    let rawContent: string;
    let mtimeMs: number;
    try {
      // Defense-in-depth: re-check canonical realpathSync immediately prior to reading
      const realTarget = normalizeHookPath(realpathSync(board.filePath));
      if (!allowedRoots.some((root) => isPathInsideDir(realTarget, root))) {
        warnings.push(
          `[loadout-os] WARNING: rejected session-start symlink '${board.id}' escaping project root: ${board.filePath}`,
        );
        continue;
      }
      rawContent = fs.readFileSync(board.filePath, "utf-8");
      mtimeMs = statSync(board.filePath).mtimeMs;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(
        `[loadout-os] WARNING: session-start file unreadable: ${board.filePath} (${msg}).`,
      );
      continue;
    }

    // Parse frontmatter in the file itself in case stale_after_min was updated directly
    const { frontmatter } = parseFrontmatter(rawContent);
    const fmStale =
      typeof frontmatter?.metadata?.stale_after_min === "number"
        ? frontmatter.metadata.stale_after_min
        : undefined;
    const effectiveStaleMin =
      opts.staleAfterMin ??
      fmStale ??
      board.staleAfterMin ??
      (opts.preCompact ? DEFAULT_PRECOMPACT_STALE_MIN : undefined);

    if (typeof effectiveStaleMin === "number" && effectiveStaleMin > 0) {
      const ageMin = (nowMs - mtimeMs) / 60_000;
      if (ageMin > effectiveStaleMin) {
        warnings.push(
          `[loadout-os] WARNING: ${basename(board.filePath)} is stale (${Math.round(ageMin)}m old > threshold ${effectiveStaleMin}m). Refresh ${board.filePath} before acting or compacting.`,
        );
      }
    }

    if (!opts.preCompact) {
      // 94dbd2de: Clamp index/frontmatter max_lines and max_bytes to positive finite
      // integers bounded by hard ceilings (DEFAULT_BOARD_MAX_* or explicit CLI flags).
      const maxLines = clampBoardLimit(board.maxLines, opts.maxLines, DEFAULT_BOARD_MAX_LINES);
      const maxBytes = clampBoardLimit(board.maxBytes, opts.maxBytes, DEFAULT_BOARD_MAX_BYTES);
      const capped = capBoardContent(rawContent, basename(board.filePath), maxLines, maxBytes);
      if (capped.truncated) {
        truncatedFiles.push(board.filePath);
      }
      injectedFiles.push(board.filePath);
      sections.push(
        `=== [loadout-os session-start] ${basename(board.filePath)} (${board.filePath}) ===\n${capped.text}`,
      );
    }
  }

  const outParts: string[] = [];
  if (warnings.length > 0) {
    outParts.push(warnings.join("\n"));
  }
  if (sections.length > 0) {
    outParts.push(sections.join("\n"));
  }

  const joinedOut = outParts.join("\n\n");
  let endIdx = joinedOut.length;
  while (endIdx > 0 && joinedOut.charCodeAt(endIdx - 1) === 10) {
    endIdx--;
  }
  const output = outParts.length > 0 ? joinedOut.slice(0, endIdx) + "\n" : "";
  return {
    output,
    warnings,
    injectedFiles,
    refreshedStore,
    truncatedFiles,
  };
}


// ── Part D: Post-Write Validation & Project Refresh Hook ──────────────

/**
 * Run `loadout-os hook post-write`:
 * - Checks whether the edited file is inside the configured memory store (resolved from
 *   `--store` or from the `source` field of `<projectRoot>/.claude/loadout/index.json` — F-23,
 *   validated for canonical containment inside `projectRoot` when `--store` is not passed — 94dbd2de).
 * - Paths outside the store return `{ matchedStore: false, exitCode: 0, stderr: "" }` immediately.
 * - Paths inside the store run `runRefresh` (validate + project index refresh + optional
 *   snapshot/mirror under OS file lock — F-07).
 * - Any validation error, git failure, or timeout returns `exitCode: 2` (never 1, for
 *   `asyncRewake` — F-10, F-12) with the error details in `stderr`.
 * - A clean edit returns `exitCode: 0` silently.
 */
export function runPostWrite(opts: PostWriteOptions = {}): PostWriteResult {
  const ctx = resolvePostWriteContext(opts);
  if (!ctx.matchedStore || !ctx.storeDir) {
    return { matchedStore: false, exitCode: 0, stderr: "" };
  }

  try {
    const dest = ctx.indexPath ?? projectDest(ctx.projectRoot);
    const res = runRefresh({
      store: ctx.storeDir,
      dest,
      project: ctx.projectRoot,
      fixSummaries: opts.fixSummaries,
      snapshotRepo: opts.snapshotRepo,
      mirrorRepo: opts.mirrorRepo,
      gitTimeoutMs: opts.gitTimeoutMs,
    });
    return {
      matchedStore: true,
      exitCode: 0,
      stderr: "",
      refreshedDest: res.dest,
    };
  } catch (err) {
    const lines: string[] = [];
    const msg = err instanceof Error ? err.message : String(err);
    lines.push(`[loadout-os post-write] ${msg}`);
    if (err && typeof err === "object" && "issues" in err && Array.isArray((err as { issues?: unknown[] }).issues)) {
      const issues = (err as { issues: { code?: string; message?: string; hint?: string }[] }).issues;
      for (const issue of issues) {
        lines.push(`  - [${issue.code ?? "ERROR"}] ${issue.message ?? ""}`);
        if (issue.hint) {
          lines.push(`    hint: ${issue.hint}`);
        }
      }
    }
    return {
      matchedStore: true,
      exitCode: 2,
      stderr: lines.join("\n") + "\n",
    };
  }
}
