/**
 * loadout-os refresh — the Index Freshness Ritual, folded into one command.
 *
 * Replaces the manual three-step ritual (claude-memories index → validate →
 * copy to ~/.ai-loadout/index.json or <projectRoot>/.claude/loadout/index.json).
 * It (a) regenerates the store index from MEMORY.md (including linked sub-indexes),
 * (b) validates with an ANDON HALT on any error-severity issue,
 * (c) rewrites relative entry paths to absolute paths under the store root and
 * writes the target resolver index (global or project), then (d) re-validates
 * the written destination (warn-only), and (e) optionally snapshots the store's
 * `.md` files into a git history repository and pushes to a bare mirror repo,
 * all under an OS file lock (F-07, F-10, F-12, F-16, F-21, F-23, F-31).
 */

import fs, {
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
  copyFileSync,
  renameSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  openSync,
  closeSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

import {
  analyzeMemoryMd,
  generateIndex as generateMemoryIndex,
  validateMemory,
  validateMemoryIndex,
  syncSummaries,
  parseIdSourceValue,
  type IdSource,
  type MemoryFileSnapshot,
  type MemoryIndex,
  type ValidateMemoryOptions,
} from "@mcptoolshop/claude-memories";

import {
  validateIndex as kernelValidateIndex,
  type LoadoutIndex,
  type ValidationIssue,
} from "@mcptoolshop/ai-loadout";

import {
  BOLD,
  DIM,
  RESET,
  YELLOW,
  RED,
  CYAN,
  log,
  ok,
  warn,
  info,
  fail,
  hasFlag,
  flagValue,
} from "./console.js";
import { loadProfileConfig, normalizePreToolPath } from "./pretool.js";

/**
 * Resolve the configured default memory store for global refresh / doctor.
 * Precedence (after explicit `--store`): `AI_LOADOUT_STORE` env var > `defaultStore` in `profiles.json`.
 * Never guesses or derives a store from `process.cwd()`.
 */
export function resolveDefaultStore(profilesPath?: string): string | null {
  const envStore = process.env.AI_LOADOUT_STORE?.trim();
  if (envStore) {
    return resolve(envStore);
  }
  try {
    const pc = loadProfileConfig(profilesPath);
    if (pc.defaultStore && pc.defaultStore.trim()) {
      return resolve(pc.defaultStore.trim());
    }
    return null;
  } catch {
    return null;
  }
}

/** Default destination: the live global resolver index the hook reads. */
export function defaultDest(): string {
  return join(homedir(), ".ai-loadout", "index.json");
}

/** Project layer destination: `<projectRoot>/.claude/loadout/index.json`. */
export function projectDest(projectRoot: string): string {
  return join(resolve(projectRoot), ".claude", "loadout", "index.json");
}

/**
 * True when two paths resolve to the SAME file on disk. On Windows —
 * case-insensitive volumes — drive-letter and path case are folded.
 */
export function sameResolvedPath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === "win32"
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

export interface RefreshOptions {
  /** Store directory containing MEMORY.md (overrides AI_LOADOUT_STORE and profiles.json defaultStore). */
  store?: string;
  /** Destination index path (default ~/.ai-loadout/index.json, or <project>/.claude/loadout/index.json when project is set). */
  dest?: string;
  /** Project root: writes <project>/.claude/loadout/index.json and leaves global index untouched. */
  project?: string;
  /** Compute everything, write nothing; report what WOULD change. */
  dryRun?: boolean;
  /** Sync drifted bullet summaries from topic frontmatter descriptions before validating (--fix). */
  fixSummaries?: boolean;
  /** Optional git working tree to snapshot all store `.md` files into (F-10 / F-21). */
  snapshotRepo?: string;
  /** Optional bare git mirror repository to push `main` to (F-10 / F-31). */
  mirrorRepo?: string;
  /** Commit message note for `--snapshot-repo` (default "loadout-os refresh snapshot"). */
  note?: string;
  /** Configurable MEMORY.md line limit (default 180). */
  maxLines?: number;
  /** Configurable MEMORY.md byte limit (default 24,000). */
  maxBytes?: number;
  /** Explicit ID source override (`"title"` or `"name"`). Wins over store setting and mode default. */
  idSource?: IdSource;
  /** Subprocess timeout in milliseconds for git commands (default 30,000). */
  gitTimeoutMs?: number;
  /** Optional path to `profiles.json` for resolving `--project` store when `--store` is omitted. */
  profilesPath?: string;
  /** Explicit override allowing `refresh` to replace an index whose recorded source store differs. */
  allowStoreChange?: boolean;
}

export interface SnapshotResult {
  committed: boolean;
  noChange: boolean;
  sha?: string;
  mirrored: boolean;
  message: string;
}

export interface RefreshResult {
  store: string;
  memoryMd: string;
  storeIndexPath: string;
  dest: string;
  project?: string;
  dryRun: boolean;
  /** Entries in the generated index. */
  entryCount: number;
  /** How many entry paths were rewritten to absolute (i.e. were relative). */
  pathsRewritten: number;
  /** Validation issues from the ANDON gate (memory + memory-index). */
  gateErrors: ValidationIssue[];
  gateWarnings: ValidationIssue[];
  /** Issues from re-validating the written dest (warn-only). */
  destIssues: ValidationIssue[];
  /** Backup path written by the compensator (when dest pre-existed + not dry-run). */
  backupPath: string | null;
  /** True once the dest was written (false on dry-run or andon halt). */
  wrote: boolean;
  /** Snapshot/mirror result when `--snapshot-repo` was provided. */
  snapshot?: SnapshotResult;
}

/** Structured error carrying an exit code, so the caller maps it 1:1. */
export class RefreshError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly issues?: ValidationIssue[];
  readonly hint?: string;
  constructor(
    code: string,
    message: string,
    exitCode: number,
    issues?: ValidationIssue[],
    hint?: string,
  ) {
    super(message);
    this.name = "RefreshError";
    this.code = code;
    this.exitCode = exitCode;
    this.issues = issues;
    this.hint = hint;
  }
}

// ── OS File Lock (F-07 / Q3-4) ─────────────────────────────────

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const LOCK_STALE_MS = 60_000;
export const LOCK_WAIT_MS = DEFAULT_GIT_TIMEOUT_MS + 5_000;

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

export function lockFilePathForKey(lockKey: string): string {
  const hash = createHash("sha256")
    .update(process.platform === "win32" ? resolve(lockKey).toLowerCase() : resolve(lockKey))
    .digest("hex")
    .slice(0, 16);
  return join(tmpdir(), `loadout-os-lock-${hash}.lock`);
}

/**
 * Acquire ONE exclusive atomic OS lockfile (`wx`) keyed to `lockKey`, retrying
 * (with stale-lock eviction) until `deadline`. Internal helper for `withFileLock`.
 */
function acquireOneLock(lockKey: string, deadline: number): { lockPath: string; fd: number } {
  const lockPath = lockFilePathForKey(lockKey);
  let acquiredFd: number | null = null;
  let backoffMs = 5;

  while (Date.now() < deadline) {
    try {
      acquiredFd = openSync(lockPath, "wx");
      writeFileSync(acquiredFd, `${process.pid}\n${Date.now()}\n`, "utf-8");
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      // Check if the existing lock is stale and try to evict it.
      let evicted = false;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          evicted = true;
        }
      } catch (evictErr) {
        const evictCode = (evictErr as NodeJS.ErrnoException).code;
        if (evictCode === "EPERM" || evictCode === "EBUSY") {
          // #16d: Windows can throw EPERM/EBUSY from statSync/unlinkSync when
          // the stale lock file is mid-delete/mid-rename by another process
          // (e.g. AV scanner, or the other process releasing it right now).
          // Treat the lock as still held rather than crashing the wait loop —
          // fall through to sleep + retry below until `waitMs` expires.
        } else {
          // ENOENT etc: the lock file disappeared between our EEXIST and this
          // check — it was just released by another process; retry now.
          continue;
        }
      }
      if (evicted) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      sleepSync(Math.min(backoffMs, remaining));
      backoffMs = Math.min(40, backoffMs * 2);
    }
  }

  if (acquiredFd === null) {
    throw new RefreshError(
      "LOCK_TIMEOUT",
      `Timed out waiting for file lock on ${lockKey} (${lockPath})`,
      2,
    );
  }
  return { lockPath, fd: acquiredFd };
}

/**
 * Execute `fn` while holding exclusive atomic OS lockfile(s) (`wx`) keyed to
 * `lockKeys`. Prevents overlapping async `refresh` / `post-write` runs from
 * racing on `index.json` or git history snapshots (F-07 / Q3-4).
 *
 * `lockKeys` may be a single key or several (#16a): a `refresh` run that
 * touches more than one shared path (`dest`, plus `store` under `--fix`,
 * plus `--snapshot-repo`) locks ALL of them for the duration, so a second
 * concurrent run with a *different* `--dest` but an overlapping `store` /
 * `--snapshot-repo` cannot interleave `MEMORY.md` rewrites or git commits
 * with the first run. Resolved paths are de-duplicated and sorted into one
 * deterministic order before acquiring, so two runs locking the same set of
 * paths (passed in any order) always acquire them in the SAME order —
 * preventing a lock-ordering deadlock between them.
 */
export function withFileLock<T>(
  lockKeys: string | string[],
  fn: () => T,
  waitMs: number = LOCK_WAIT_MS,
): T {
  const rawKeys = Array.isArray(lockKeys) ? lockKeys : [lockKeys];
  const sortedKeys = Array.from(
    new Set(
      rawKeys.map((k) => (process.platform === "win32" ? resolve(k).toLowerCase() : resolve(k))),
    ),
  ).sort();

  const deadline = Date.now() + Math.max(waitMs, LOCK_WAIT_MS);
  const held: { lockPath: string; fd: number }[] = [];
  try {
    for (const key of sortedKeys) {
      held.push(acquireOneLock(key, deadline));
    }
    return fn();
  } finally {
    // Release in reverse-acquisition order (LIFO), best-effort.
    for (const { lockPath, fd } of held.reverse()) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
}

// ── Git History Snapshot & Mirror (F-10 / F-12 / F-21 / F-31) ───

function runGit(
  cwd: string,
  args: string[],
  timeoutMs: number,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: timeoutMs,
    windowsHide: true,
  });

  if (res.error) {
    const errCode = (res.error as NodeJS.ErrnoException).code;
    if (errCode === "ETIMEDOUT" || /ETIMEDOUT|timed out/i.test(res.error.message)) {
      // F-12: A subprocess timeout exits 2 with a message, never 1.
      throw new RefreshError(
        "SUBPROCESS_TIMEOUT",
        `git ${args[0] ?? ""} timed out after ${timeoutMs}ms in ${cwd}`,
        2,
      );
    }
    throw new RefreshError(
      "GIT_EXEC_FAILED",
      `git ${args[0] ?? ""} failed to spawn: ${res.error.message}`,
      1,
    );
  }

  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Resolve a loose git ref (e.g. `"HEAD"` or `"refs/heads/main"`) directly from
 * `.git` / bare repo metadata without spawning a git subprocess. Returns `null`
 * if packed, missing, or unreadable so callers fall back safely to `runGit`.
 */
function readLooseGitSha(gitDir: string, refName: string): string | null {
  try {
    let ref = refName;
    for (let depth = 0; depth < 4; depth++) {
      const refPath = join(gitDir, ...ref.split("/"));
      if (!existsSync(refPath)) return null;
      const raw = readFileSync(refPath, "utf-8").trim();
      if (GIT_SHA_RE.test(raw)) return raw.toLowerCase();
      if (raw.startsWith("ref:")) {
        ref = raw.slice(4).trim();
        continue;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Return true iff `candidate` resolves inside `root` (case-insensitive on Windows).
 */
function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = process.platform === "win32"
    ? relative(root.toLowerCase(), candidate.toLowerCase())
    : relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Copy a regular non-symlink file from `storeDir` into `snapshotRepo` without
 * following source or destination symlinks. Enforces canonical containment inside
 * both `realStoreDir` and `realSnapshotRepo`.
 */
function copyRegularFileNoFollow(
  srcPath: string,
  dstPath: string,
  realStoreDir: string,
  realSnapshotRepo: string,
): void {
  const srcLstat = fs.lstatSync(srcPath);
  if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) {
    throw new RefreshError(
      "SNAPSHOT_SYMLINK_REJECTED",
      `Refusing to snapshot non-regular or symlinked store entry: ${srcPath}`,
      1,
    );
  }
  const realSrc = fs.realpathSync(srcPath);
  if (!isPathInsideRoot(realSrc, realStoreDir)) {
    throw new RefreshError(
      "SNAPSHOT_SYMLINK_REJECTED",
      `Refusing to snapshot store entry resolving outside store directory: ${srcPath}`,
      1,
    );
  }

  let dstExists = false;
  try {
    const dstLstat = fs.lstatSync(dstPath);
    if (dstLstat.isSymbolicLink() || !dstLstat.isFile()) {
      throw new RefreshError(
        "SNAPSHOT_SYMLINK_REJECTED",
        `Refusing to overwrite non-regular or symlinked snapshot entry: ${dstPath}`,
        1,
      );
    }
    const realDst = fs.realpathSync(dstPath);
    if (!isPathInsideRoot(realDst, realSnapshotRepo)) {
      throw new RefreshError(
        "SNAPSHOT_SYMLINK_REJECTED",
        `Refusing to overwrite snapshot entry resolving outside snapshot repo: ${dstPath}`,
        1,
      );
    }
    dstExists = true;
  } catch (err) {
    if (err instanceof RefreshError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let srcFd = -1;
  let dstFd = -1;
  try {
    srcFd = fs.openSync(srcPath, fs.constants.O_RDONLY | noFollow);
    if (!fs.fstatSync(srcFd).isFile()) {
      throw new RefreshError(
        "SNAPSHOT_SYMLINK_REJECTED",
        `Refusing to snapshot non-regular store file: ${srcPath}`,
        1,
      );
    }
    const payload = fs.readFileSync(srcFd);
    const dstFlags =
      fs.constants.O_WRONLY |
      (dstExists ? fs.constants.O_TRUNC : fs.constants.O_CREAT | fs.constants.O_EXCL) |
      noFollow;
    dstFd = fs.openSync(dstPath, dstFlags, 0o644);
    if (!fs.fstatSync(dstFd).isFile()) {
      throw new RefreshError(
        "SNAPSHOT_SYMLINK_REJECTED",
        `Refusing to write non-regular snapshot target: ${dstPath}`,
        1,
      );
    }
    fs.writeFileSync(dstFd, payload);
  } finally {
    if (srcFd >= 0) fs.closeSync(srcFd);
    if (dstFd >= 0) fs.closeSync(dstFd);
  }
}

/**
 * Return true iff `srcPath` and `dstPath` both exist as regular non-symlink files
 * with identical byte contents.
 */
function filesHaveSameContent(srcPath: string, dstPath: string): boolean {
  try {
    const srcStat = fs.lstatSync(srcPath);
    const dstStat = fs.lstatSync(dstPath);
    if (
      srcStat.isSymbolicLink() ||
      dstStat.isSymbolicLink() ||
      !srcStat.isFile() ||
      !dstStat.isFile() ||
      srcStat.size !== dstStat.size
    ) {
      return false;
    }
    return Buffer.compare(fs.readFileSync(srcPath), fs.readFileSync(dstPath)) === 0;
  } catch {
    return false;
  }
}

/**
 * Snapshot all `.md` files from `storeDir` into `snapshotRepo` on branch `main`,
 * and optionally push `main` to `mirrorRepo` (initialising bare mirror with `-b main`).
 * Exits non-zero on a failed commit or push; "no change" is success (F-10, F-31).
 *
 * Perf (903a453c): skips unchanged file copies, skips `git add`/`git diff` when
 * no `.md` files changed and `HEAD` exists, reads `HEAD` SHA once, and skips
 * `git push` when the bare mirror's `refs/heads/main` already matches `HEAD`.
 */
export function runSnapshotAndMirror(opts: {
  storeDir: string;
  snapshotRepo: string;
  mirrorRepo?: string;
  note?: string;
  timeoutMs?: number;
}): SnapshotResult {
  const storeDir = resolve(opts.storeDir);
  const snapshotRepo = resolve(opts.snapshotRepo);
  const mirrorRepo = opts.mirrorRepo ? resolve(opts.mirrorRepo) : undefined;
  const note = opts.note?.trim() || "loadout-os refresh snapshot";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  // Ensure snapshotRepo exists and is an initialized git repo on branch `main`
  if (!existsSync(snapshotRepo)) {
    mkdirSync(snapshotRepo, { recursive: true });
  }
  const gitDir = join(snapshotRepo, ".git");
  let newlyInitialized = false;
  if (!existsSync(gitDir)) {
    const init = runGit(snapshotRepo, ["init", "-q", "-b", "main", snapshotRepo], timeoutMs);
    if (init.status !== 0) {
      throw new RefreshError(
        "SNAPSHOT_INIT_FAILED",
        `Failed to initialize snapshot repo at ${snapshotRepo}: ${init.stderr.trim()}`,
        1,
      );
    }
    newlyInitialized = true;
  }

  // Copy only changed regular (non-symlink) store *.md files contained within storeDir
  // into snapshotRepo (refusing destination symlinks), and remove deleted *.md files.
  const realStoreDir = fs.realpathSync(storeDir);
  const realSnapshotRepo = fs.realpathSync(snapshotRepo);
  const storeMdFiles = new Set<string>();
  let filesChanged = false;
  for (const entry of readdirSync(storeDir)) {
    if (extname(entry) !== ".md") continue;
    const full = join(storeDir, entry);
    try {
      const entryStat = fs.lstatSync(full);
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
        continue;
      }
      if (!isPathInsideRoot(fs.realpathSync(full), realStoreDir)) {
        continue;
      }
      const destFile = join(snapshotRepo, entry);
      try {
        const destStat = fs.lstatSync(destFile);
        if (destStat.isSymbolicLink() || !destStat.isFile()) {
          throw new RefreshError(
            "SNAPSHOT_SYMLINK_REJECTED",
            `Refusing to overwrite non-regular or symlinked snapshot entry: ${destFile}`,
            1,
          );
        }
        if (!isPathInsideRoot(fs.realpathSync(destFile), realSnapshotRepo)) {
          throw new RefreshError(
            "SNAPSHOT_SYMLINK_REJECTED",
            `Refusing to overwrite snapshot entry resolving outside snapshot repo: ${destFile}`,
            1,
          );
        }
      } catch (destErr) {
        if (destErr instanceof RefreshError) throw destErr;
        if ((destErr as NodeJS.ErrnoException)?.code !== "ENOENT") throw destErr;
      }
      storeMdFiles.add(entry);
      if (!filesHaveSameContent(full, destFile)) {
        copyRegularFileNoFollow(full, destFile, realStoreDir, realSnapshotRepo);
        filesChanged = true;
      }
    } catch (err) {
      if (err instanceof RefreshError) throw err;
      /* ignore unreadable */
    }
  }

  for (const entry of readdirSync(snapshotRepo)) {
    if (entry === ".git") continue;
    const full = join(snapshotRepo, entry);
    try {
      const st = fs.lstatSync(full);
      if (!st.isSymbolicLink() && st.isFile() && extname(entry) === ".md" && !storeMdFiles.has(entry)) {
        unlinkSync(full);
        filesChanged = true;
      }
    } catch {
      /* ignore */
    }
  }

  let committed = false;
  let noChange = false;
  let sha: string | undefined;
  let headFullSha: string | null = newlyInitialized ? null : readLooseGitSha(gitDir, "HEAD");

  if (!filesChanged && headFullSha) {
    // No .md files added, modified, or deleted and repo already has HEAD -> skip git add/diff
    noChange = true;
  } else {
    const addRes = runGit(snapshotRepo, ["add", "-A"], timeoutMs);
    if (addRes.status !== 0) {
      throw new RefreshError(
        "SNAPSHOT_COMMIT_FAILED",
        `git add failed in ${snapshotRepo}: ${addRes.stderr.trim()}`,
        1,
      );
    }

    const diffRes = runGit(snapshotRepo, ["diff", "--cached", "--quiet"], timeoutMs);
    if (diffRes.status === 0) {
      // No staged changes — "No change" is success (F-10)
      noChange = true;
    } else {
      const commitRes = runGit(
        snapshotRepo,
        [
          "-c",
          "user.name=loadout-os",
          "-c",
          "user.email=loadout-os@localhost",
          "commit",
          "-q",
          "-m",
          note,
        ],
        timeoutMs,
      );
      if (commitRes.status !== 0) {
        throw new RefreshError(
          "SNAPSHOT_COMMIT_FAILED",
          `git commit failed in ${snapshotRepo}: ${(commitRes.stderr || commitRes.stdout).trim()}`,
          1,
        );
      }
      committed = true;
      headFullSha = readLooseGitSha(gitDir, "HEAD");
      if (!headFullSha) {
        const rev = runGit(snapshotRepo, ["rev-parse", "--verify", "HEAD"], timeoutMs);
        if (rev.status === 0 && rev.stdout.trim()) {
          headFullSha = rev.stdout.trim().toLowerCase();
        }
      }
      if (headFullSha) {
        sha = headFullSha.slice(0, 7);
      }
    }
  }

  let mirrored = false;
  if (mirrorRepo) {
    // Check if snapshotRepo has at least one commit to push
    if (!headFullSha) {
      const headCheck = runGit(snapshotRepo, ["rev-parse", "--verify", "HEAD"], timeoutMs);
      if (headCheck.status === 0 && headCheck.stdout.trim()) {
        headFullSha = headCheck.stdout.trim().toLowerCase();
      }
    }
    if (headFullSha) {
      const mirrorParent = dirname(mirrorRepo);
      if (!existsSync(mirrorParent)) {
        throw new RefreshError(
          "MIRROR_PUSH_FAILED",
          `Mirror parent directory does not exist: ${mirrorParent}`,
          1,
        );
      }
      if (!existsSync(mirrorRepo)) {
        // F-31: Initialise bare repos with `-b main`
        const bareInit = runGit(mirrorParent, ["init", "-q", "--bare", "-b", "main", mirrorRepo], timeoutMs);
        if (bareInit.status !== 0) {
          throw new RefreshError(
            "MIRROR_INIT_FAILED",
            `Failed to initialize bare mirror repo at ${mirrorRepo}: ${bareInit.stderr.trim()}`,
            1,
          );
        }
      }

      // Skip `git push` when mirrorRepo is a valid bare repo whose refs/heads/main already equals HEAD
      let mirrorUpToDate = false;
      try {
        if (statSync(mirrorRepo).isDirectory() && existsSync(join(mirrorRepo, "HEAD"))) {
          const mirrorMainSha = readLooseGitSha(mirrorRepo, "refs/heads/main");
          if (mirrorMainSha && mirrorMainSha === headFullSha) {
            mirrorUpToDate = true;
          }
        }
      } catch {
        mirrorUpToDate = false;
      }

      if (mirrorUpToDate) {
        mirrored = true;
      } else {
        const pushRes = runGit(snapshotRepo, ["push", "-q", mirrorRepo, "HEAD:refs/heads/main"], timeoutMs);
        if (pushRes.status !== 0) {
          throw new RefreshError(
            "MIRROR_PUSH_FAILED",
            `git push to mirror ${mirrorRepo} failed: ${(pushRes.stderr || pushRes.stdout).trim()}`,
            1,
          );
        }
        mirrored = true;
      }
    }
  }

  const msgParts: string[] = [];
  if (noChange) {
    msgParts.push("history: no change");
  } else {
    msgParts.push(`history: committed ${sha ?? "HEAD"}`);
  }
  if (mirrored) {
    msgParts.push(`(mirrored to ${mirrorRepo})`);
  }

  return {
    committed,
    noChange,
    sha,
    mirrored,
    message: msgParts.join(" "),
  };
}

/**
 * Rewrite each entry's relative `path` to an absolute path under the store
 * root, and stamp `source` = <store>/MEMORY.md and `source_store` = <store> (F-23).
 * Returns a fresh index object (does not mutate the input) plus a count of how
 * many paths were rewritten.
 */
export function rewritePathsAbsolute(
  index: MemoryIndex,
  storeRoot: string,
  memoryMd: string,
): { index: MemoryIndex & { source_store?: string }; pathsRewritten: number } {
  let pathsRewritten = 0;
  const entries = index.entries.map((e) => {
    if (isAbsolute(e.path)) return { ...e };
    pathsRewritten++;
    return { ...e, path: resolve(storeRoot, e.path) };
  });
  return {
    index: {
      ...index,
      entries,
      source: memoryMd,
      source_store: resolve(storeRoot),
    },
    pathsRewritten,
  };
}

function canonicalDirOrResolved(p: string): string {
  const abs = resolve(p);
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Rewrite entry paths for a project-scoped index (`<project>/.claude/loadout/index.json`).
 *
 * When a target file resolves canonically inside `projectRoot`, emit a clean
 * project-root-relative forward-slash path (e.g. `memory/topic.md`) so the
 * project index stays portable and passes `loadout-hook.mjs` containment checks.
 * When the configured store lives outside `projectRoot` (e.g. shared external store),
 * preserve the absolute resolved path.
 */
export function rewritePathsForProject(
  index: MemoryIndex,
  storeRoot: string,
  projectRoot: string,
  memoryMd: string,
): { index: MemoryIndex & { source_store?: string }; pathsRewritten: number } {
  const canonProject = canonicalDirOrResolved(projectRoot);
  let pathsRewritten = 0;
  const entries = index.entries.map((e) => {
    const absTarget = isAbsolute(e.path) ? resolve(e.path) : resolve(storeRoot, e.path);
    const canonTarget = canonicalDirOrResolved(absTarget);
    const rel = relative(canonProject, canonTarget);
    const insideProject =
      Boolean(rel) && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
    const nextPath = insideProject ? rel.replace(/\\/g, "/") : absTarget;
    if (nextPath !== e.path) {
      pathsRewritten++;
    }
    return { ...e, path: nextPath };
  });
  return {
    index: {
      ...index,
      entries,
      source: memoryMd,
      source_store: resolve(storeRoot),
    },
    pathsRewritten,
  };
}

/**
 * Extract the recorded source store directory from a parsed index JSON object,
 * if `source_store` or `source` (`<store>/MEMORY.md`) was recorded.
 */
export function extractIndexSourceStore(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.source_store === "string" && parsed.source_store.trim()) {
      return resolve(parsed.source_store.trim());
    }
    if (typeof parsed.source === "string" && parsed.source.trim()) {
      return resolve(dirname(parsed.source.trim()));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Detect whether a parsed index JSON payload was produced by `rules split`
 * (either explicitly stamped `source_kind: "rules"` or a legacy lazy rules
 * index carrying `lazyLoad: true` without memory-store provenance).
 */
export function isRulesIndexPayload(rawJson: string): boolean {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if (parsed.source_kind === "rules") return true;
    const hasMemoryProvenance =
      (typeof parsed.source_store === "string" && parsed.source_store.trim().length > 0) ||
      (typeof parsed.source === "string" && parsed.source.trim().length > 0);
    if (parsed.lazyLoad === true && !hasMemoryProvenance && Array.isArray(parsed.entries)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Look up the memory store configured for `projectRoot` in `profiles.json`.
 */
export function resolveStoreForProject(
  projectRoot: string,
  profilesPath?: string,
): string | null {
  try {
    const pc = loadProfileConfig(profilesPath);
    const normProj = normalizePreToolPath(projectRoot).toLowerCase();
    const normCanonProj = normalizePreToolPath(canonicalDirOrResolved(projectRoot)).toLowerCase();
    if (!normProj && !normCanonProj) return null;

    let bestStore: string | null = null;
    let bestLen = -1;
    for (const [rawPrefix, storeDir] of Object.entries(pc.projectStores ?? {})) {
      const normPrefix = normalizePreToolPath(rawPrefix).toLowerCase();
      if (!normPrefix) continue;
      const hit =
        (Boolean(normProj) && (normProj === normPrefix || normProj.startsWith(normPrefix + "/"))) ||
        (Boolean(normCanonProj) &&
          (normCanonProj === normPrefix || normCanonProj.startsWith(normPrefix + "/")));
      if (hit && normPrefix.length > bestLen) {
        bestLen = normPrefix.length;
        bestStore = storeDir;
      }
    }
    return bestStore ? resolve(bestStore) : null;
  } catch {
    return null;
  }
}

/**
 * Core refresh logic.
 *
 * When `opts.project` is provided (`loadout-os refresh --store <dir> --project <root>`):
 * - Writes `<root>/.claude/loadout/index.json` (with `source: <store>/MEMORY.md` and `source_store: <store>` — F-23)
 * - Leaves the global `~/.ai-loadout/index.json` untouched (and does not drop a stale
 *   `index.json` inside the live memory store directory — F-36).
 * - Keeps the ANDON HALT and `<dest>.bak` COMPENSATOR natively (F-16).
 * - Runs under an OS file lock (F-07).
 */
export function runRefresh(opts: RefreshOptions): RefreshResult {
  const project = opts.project ? resolve(opts.project) : undefined;
  let resolvedStorePath: string;
  if (opts.store && opts.store.trim()) {
    resolvedStorePath = resolve(opts.store);
  } else if (project) {
    const projectStore = resolveStoreForProject(project, opts.profilesPath);
    if (!projectStore) {
      throw new RefreshError(
        "PROJECT_STORE_REQUIRED",
        `Refusing to refresh --project (${project}) without --store: no store is recorded for this project in profiles.json. Pass --store <dir> explicitly or configure the project's store in profiles.json.`,
        2,
      );
    }
    resolvedStorePath = projectStore;
  } else {
    const configuredDefault = resolveDefaultStore(opts.profilesPath);
    if (!configuredDefault) {
      throw new RefreshError(
        "DEFAULT_STORE_REQUIRED",
        "Refusing global refresh without a configured default store: neither --store, AI_LOADOUT_STORE, nor defaultStore in profiles.json is set.",
        2,
        undefined,
        'Pass --store <dir>, set AI_LOADOUT_STORE=<dir>, or set "defaultStore" in ~/.ai-loadout/profiles.json.',
      );
    }
    resolvedStorePath = configuredDefault;
  }
  const store = resolvedStorePath;
  const dest = resolve(
    opts.dest ?? (project ? projectDest(project) : defaultDest()),
  );
  const dryRun = !!opts.dryRun;
  const lockWaitMs =
    opts.gitTimeoutMs !== undefined && Number.isFinite(opts.gitTimeoutMs)
      ? Math.max(LOCK_WAIT_MS, opts.gitTimeoutMs + 5_000)
      : LOCK_WAIT_MS;

  // #16a: lock `dest` ALWAYS, plus `store` when `--fix` will rewrite MEMORY.md
  // in place, plus `--snapshot-repo` when a git snapshot/mirror push will run
  // against it — so two concurrent `refresh`/`post-write` runs that share a
  // store or snapshot repo (even with different `--dest` paths) cannot
  // interleave writes. withFileLock sorts + de-dupes these deterministically.
  const lockKeys = [dest];
  if (opts.fixSummaries) lockKeys.push(store);
  if (opts.snapshotRepo) lockKeys.push(resolve(opts.snapshotRepo));

  return withFileLock(
    lockKeys,
    () => {
    // ── precondition: store + MEMORY.md present (exit 2 when missing) ──
    const memoryMd = join(store, "MEMORY.md");
    if (!existsSync(store) || !statSync(store).isDirectory()) {
      throw new RefreshError(
        "STORE_NOT_FOUND",
        `Store directory not found: ${store}. Pass --store <dir> or configure per-project stores in profiles.json.`,
        2,
      );
    }
    if (!existsSync(memoryMd)) {
      throw new RefreshError(
        "MEMORY_MD_NOT_FOUND",
        `MEMORY.md not found in store: ${memoryMd}`,
        2,
      );
    }

    // ── precondition: check existing dest provenance against store ──
    if (existsSync(dest) && !opts.allowStoreChange) {
      const existingRaw = readFileSync(dest, "utf-8");
      const existingDestStore = extractIndexSourceStore(existingRaw);
      if (isRulesIndexPayload(existingRaw)) {
        throw new RefreshError(
          "STORE_MISMATCH",
          `Destination index (${dest}) is a lazy rules index${existingDestStore ? ` from "${existingDestStore}"` : ""}, not built from memory store "${store}". Refusing to overwrite it silently (pass --allow-store-change to override).`,
          2,
        );
      }
      if (existingDestStore && !sameResolvedPath(existingDestStore, store)) {
        throw new RefreshError(
          "STORE_MISMATCH",
          `Destination index (${dest}) was built from store "${existingDestStore}", which differs from requested store "${store}". Refusing to overwrite across stores (pass --allow-store-change to override).`,
          2,
        );
      }
    }

    // Optional pre-validation summary sync (--fix); reuse cached non-subindex topic
    // snapshots in analyzeMemoryMd so topic files are read and parsed only once (903a453c).
    let preloadedTopics: Record<string, MemoryFileSnapshot> | undefined;
    if (opts.fixSummaries && !dryRun) {
      const syncRes = syncSummaries(memoryMd, { fix: true });
      preloadedTopics = syncRes.topicSnapshots;
    }

    // ── (a) index the store ──────────────────────────────────────
    const projectMode = !!project;
    const analysis = analyzeMemoryMd(memoryMd, preloadedTopics ? { preloadedTopics } : undefined);
    const storeIndex = generateMemoryIndex(analysis, {
      idSource: opts.idSource,
      projectMode,
    });
    const storeIndexPath = project ? dest : join(store, "index.json");

    // ── (b) validate — ANDON HALT on any error-severity issue ────
    const valOpts: ValidateMemoryOptions = {
      idSource: opts.idSource,
      projectMode,
    };
    if (opts.maxLines !== undefined) valOpts.maxLines = opts.maxLines;
    if (opts.maxBytes !== undefined) valOpts.maxBytes = opts.maxBytes;

    const gate: ValidationIssue[] = [
      ...validateMemory(analysis, valOpts),
      ...validateMemoryIndex(storeIndex),
    ];
    const gateErrors = gate.filter((i) => i.severity === "error");
    const gateWarnings = gate.filter((i) => i.severity === "warning");
    if (gateErrors.length > 0) {
      // Halt the pipeline: nothing downstream is written.
      throw new RefreshError(
        "VALIDATION_FAILED",
        `${gateErrors.length} validation error(s) — halting, nothing written`,
        1,
        gateErrors,
      );
    }

    // ── (c) path-rewrite (compute always; write only when not dry-run) ──
    const { index: rewritten, pathsRewritten } = project
      ? rewritePathsForProject(storeIndex, store, project, memoryMd)
      : rewritePathsAbsolute(storeIndex, store, memoryMd);
    const destJson = JSON.stringify(rewritten, null, 2) + "\n";
    const storeJson =
      JSON.stringify({ ...storeIndex, source_store: resolve(store) }, null, 2) +
      "\n";

    // re-validate the rewritten dest payload (warn-only) — kernel structure check
    const destIssues = kernelValidateIndex(rewritten as unknown as LoadoutIndex);

    if (dryRun) {
      return {
        store,
        memoryMd,
        storeIndexPath,
        dest,
        ...(project ? { project } : {}),
        dryRun: true,
        entryCount: rewritten.entries.length,
        pathsRewritten,
        gateErrors,
        gateWarnings,
        destIssues,
        backupPath: null,
        wrote: false,
      };
    }

    // For global refresh (no --project), write the in-tree store index.json too for back-compat.
    // For --project refresh, only write <project>/.claude/loadout/index.json so we don't leave
    // an unrequested index.json inside the project's memory store (F-36).
    if (!project) {
      const tmpStoreIndex = `${storeIndexPath}.tmp.${process.pid}`;
      writeFileSync(tmpStoreIndex, storeJson, "utf-8");
      renameSync(tmpStoreIndex, storeIndexPath);
    }

    // ── COMPENSATOR (NAMED, irreversible write to the resolver index) ──
    let backupPath: string | null = null;
    if (existsSync(dest)) {
      const defaultBak = `${dest}.bak`;
      if (existsSync(defaultBak)) {
        const destStore = extractIndexSourceStore(readFileSync(dest, "utf-8")) ?? store;
        const bakStore = extractIndexSourceStore(readFileSync(defaultBak, "utf-8"));
        if (bakStore && !sameResolvedPath(bakStore, destStore)) {
          // Never overwrite an existing .bak whose source store differs: keep both
          const storeHash = createHash("sha256")
            .update(process.platform === "win32" ? destStore.toLowerCase() : destStore)
            .digest("hex")
            .slice(0, 8);
          backupPath = `${dest}.${storeHash}.bak`;
        } else {
          backupPath = defaultBak;
        }
      } else {
        backupPath = defaultBak;
      }
      copyFileSync(dest, backupPath);
    }
    const tmpDest = `${dest}.tmp.${process.pid}`;
    try {
      const destDir = dirname(dest);
      if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
      writeFileSync(tmpDest, destJson, "utf-8");
      renameSync(tmpDest, dest);
    } catch (e) {
      try {
        if (existsSync(tmpDest)) unlinkSync(tmpDest);
      } catch {
        /* ignore */
      }
      if (backupPath && existsSync(backupPath)) {
        try {
          copyFileSync(backupPath, dest);
        } catch {
          /* best-effort restore */
        }
      }
      if (e instanceof RefreshError) throw e;
      throw new RefreshError(
        "WRITE_FAILED",
        `Failed to write dest (${dest}): ${(e as Error).message}${
          backupPath ? ` — restored from ${backupPath}` : ""
        }`,
        1,
      );
    }

    // ── (e) Optional git snapshot & bare mirror push (F-10 / F-21 / F-31) ──
    let snapshot: SnapshotResult | undefined;
    if (opts.snapshotRepo) {
      try {
        snapshot = runSnapshotAndMirror({
          storeDir: store,
          snapshotRepo: opts.snapshotRepo,
          mirrorRepo: opts.mirrorRepo,
          note: opts.note,
          timeoutMs: opts.gitTimeoutMs,
        });
      } catch (e) {
        // #16b: `dest` was already written above (rename succeeded) by the
        // time a snapshot/mirror git step fails — restore it from `<dest>.bak`
        // (best-effort compensator) so a failed snapshot never leaves a
        // half-applied refresh live, matching the existing `.bak` rollback
        // discipline used for a mid-write crash.
        if (backupPath && existsSync(backupPath)) {
          try {
            copyFileSync(backupPath, dest);
          } catch {
            /* best-effort restore */
          }
        }
        throw e;
      }
    }

    return {
      store,
      memoryMd,
      storeIndexPath,
      dest,
      ...(project ? { project } : {}),
      dryRun: false,
      entryCount: rewritten.entries.length,
      pathsRewritten,
      gateErrors,
      gateWarnings,
      destIssues,
      backupPath,
      wrote: true,
      ...(snapshot ? { snapshot } : {}),
    };
  }, lockWaitMs);
}

/** Render a refresh result as a human screen. */
export function printRefresh(r: RefreshResult): void {
  log();
  log(`${BOLD}loadout-os refresh${RESET} ${DIM}— Index Freshness Ritual${RESET}`);
  log(`  ${DIM}store: ${r.store}${RESET}`);
  if (r.project) {
    log(`  ${DIM}project: ${r.project}${RESET}`);
  }
  log(`  ${DIM}dest:  ${r.dest}${RESET}`);
  log();

  if (r.dryRun) {
    info(`${BOLD}--dry-run${RESET} — nothing was written.`);
    log(
      `  ${CYAN}Would write${RESET} ${r.dest}: ` +
        `${r.entryCount} entr${r.entryCount === 1 ? "y" : "ies"}, ` +
        `${r.pathsRewritten} relative path(s) → absolute.`,
    );
    if (existsSync(r.dest)) {
      log(`  ${DIM}A live dest exists; a real run would back it up to ${r.dest}.bak first.${RESET}`);
    } else {
      log(`  ${DIM}No live dest yet; a real run would create it (no backup needed).${RESET}`);
    }
    if (r.gateWarnings.length > 0) warn(`${r.gateWarnings.length} validation warning(s) (non-blocking).`);
    log();
    return;
  }

  if (!r.project) {
    ok(`Wrote store index: ${r.storeIndexPath}`);
  }
  const label = r.project ? "project index" : "global index";
  ok(`Wrote ${label}: ${r.dest} (${r.entryCount} entries, ${r.pathsRewritten} paths → absolute)`);
  if (r.backupPath) {
    log(`  ${DIM}compensator: backed up previous dest → ${r.backupPath}${RESET}`);
    log(`  ${DIM}undo: copy ${r.backupPath} back over ${r.dest}${RESET}`);
  } else {
    log(`  ${DIM}compensator: no prior dest existed; nothing to back up (undo = delete ${r.dest})${RESET}`);
  }
  if (r.snapshot) {
    ok(r.snapshot.message);
  }
  if (r.gateWarnings.length > 0) {
    warn(`${r.gateWarnings.length} validation warning(s) (non-blocking):`);
    for (const i of r.gateWarnings) log(`    ${YELLOW}![${i.code}]${RESET} ${i.message}`);
  }
  if (r.destIssues.length > 0) {
    const errs = r.destIssues.filter((i) => i.severity === "error");
    const wrns = r.destIssues.filter((i) => i.severity === "warning");
    if (errs.length > 0) {
      warn(`dest re-validation found ${errs.length} structural error(s) (reported, not blocking):`);
      for (const i of errs) log(`    ${RED}✗[${i.code}]${RESET} ${i.message}`);
    }
    if (wrns.length > 0) {
      for (const i of wrns) log(`    ${DIM}![${i.code}] ${i.message}${RESET}`);
    }
  }
  log();
  if (r.project) {
    log(
      `  ${DIM}This refreshed the PROJECT resolver index (${r.dest}); the global index (${defaultDest()}) was NOT modified.${RESET}`,
    );
  } else if (sameResolvedPath(r.dest, defaultDest())) {
    log(
      `  ${DIM}This refreshed the LIVE global resolver index the UserPromptSubmit hook reads on every prompt — the change is live now.${RESET}`,
    );
  } else {
    log(
      `  ${DIM}Note: --dest is a custom path, not the live resolver index (${defaultDest()}) — the index the hook reads was NOT modified. Re-run without --dest to refresh the live one.${RESET}`,
    );
  }
  log();
}

/**
 * Print the validation errors that triggered the andon halt, in the shared
 * structured shape, for the dispatcher to render before exiting 1.
 */
export function printRefreshAndon(issues: ValidationIssue[]): void {
  log();
  log(`${RED}${BOLD}loadout-os refresh — ANDON HALT${RESET}`);
  log(`  ${DIM}validation failed; nothing was written downstream.${RESET}`);
  log();
  for (const i of issues) {
    log(`  ${RED}✗ [${i.code}]${RESET} ${i.message}`);
    if (i.hint) log(`    ${DIM}${i.hint}${RESET}`);
  }
  log();
}

/**
 * Parse and validate `--id-source title|name` from CLI args.
 */
export function parseIdSourceFlag(args: string[]): IdSource | undefined {
  const raw = flagValue(args, "id-source");
  if (raw === undefined) return undefined;
  try {
    return parseIdSourceValue(raw);
  } catch (err) {
    fail(
      "INVALID_FLAG_VALUE",
      `${err instanceof Error ? err.message : String(err)}.`,
      "Use '--id-source title' or '--id-source name'.",
      1,
    );
  }
}

/**
 * Dispatcher wiring: parse flags, run refresh, render, map exit codes.
 *   0 success · 1 andon validation error OR write/git failure · 2 store/MEMORY.md missing or timeout
 */
export function dispatchRefresh(args: string[]): void {
  const store = flagValue(args, "store");
  const project = flagValue(args, "project");
  const dest = flagValue(args, "dest");
  const profilesPath = flagValue(args, "profiles");
  const allowStoreChange = hasFlag(args, "allow-store-change");
  const dryRun = hasFlag(args, "dry-run");
  const fixSummaries = hasFlag(args, "fix") || hasFlag(args, "sync-summaries");
  const snapshotRepo = flagValue(args, "snapshot-repo");
  const mirrorRepo = flagValue(args, "mirror-repo");
  const note = flagValue(args, "note");
  const idSource = parseIdSourceFlag(args);
  const maxLinesStr = flagValue(args, "max-lines");
  const maxBytesStr = flagValue(args, "max-bytes");
  const maxLines = maxLinesStr !== undefined ? Number(maxLinesStr) : undefined;
  const maxBytes = maxBytesStr !== undefined ? Number(maxBytesStr) : undefined;

  try {
    const result = runRefresh({
      store,
      project,
      dest,
      profilesPath,
      allowStoreChange,
      dryRun,
      fixSummaries,
      snapshotRepo,
      mirrorRepo,
      note,
      idSource,
      maxLines: Number.isFinite(maxLines) ? maxLines : undefined,
      maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined,
    });
    printRefresh(result);
  } catch (e) {
    if (e instanceof RefreshError) {
      if (e.code === "VALIDATION_FAILED" && e.issues) {
        printRefreshAndon(e.issues);
      } else {
        log();
        log(`  ${RED}✗ [${e.code}]${RESET} ${e.message}`);
        if (e.hint) log(`    ${DIM}${e.hint}${RESET}`);
        log();
      }
      fail(e.code, e.message, e.hint, e.exitCode);
    }
    throw e;
  }
}
