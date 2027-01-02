/**
 * MEMORY.md analyzer.
 *
 * Reads MEMORY.md, parses references (including linked sub-indexes `index-*.md`
 * or files marked `metadata.loadout_role: subindex` in frontmatter), checks
 * topic files on disk, extracts keywords, and produces an analysis report.
 *
 * Path resolution: tries paths relative to MEMORY.md's directory first,
 * then relative to its parent (for when MEMORY.md lives inside memory/
 * but references use project-root-relative paths like "memory/foo.md").
 */

import fs, { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, dirname, relative, extname, basename, resolve } from "node:path";
import { estimateTokens, parseFrontmatter } from "@mcptoolshop/ai-loadout";
import type { Priority } from "@mcptoolshop/ai-loadout";
import { parseMemoryMd } from "./parser.js";
import {
  isCanonicalInsideStoreRoot,
  resolveCanonicalStorePath,
  resolveRefPathInStore,
} from "./paths.js";
import type {
  MemoryAnalysis,
  MemoryFileSnapshot,
  MemoryRef,
  MemoryStoreSnapshot,
  Diagnostic,
} from "./types.js";

const VALID_PRIORITIES = new Set<string>(["core", "domain", "manual"]);

/**
 * Shared frontmatter parser hook object so callers/tests can observe parse counts
 * across the analyze → generate → validate single-pass pipeline without global counters.
 */
export const frontmatterHooks = {
  parseFrontmatter,
};

/** Canonical key for indexing resolved topic file snapshots. */
export function snapshotFileKey(resolvedPath: string): string {
  const abs = resolve(resolvedPath);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** Lookup key mapping a `MemoryRef` to its resolved snapshot key. */
export function snapshotRefKey(refPath: string, subindexPath?: string): string {
  return subindexPath ? `${subindexPath}::${refPath}` : refPath;
}

/**
 * Classify whether a file is a sub-index using already-parsed frontmatter metadata
 * (avoids re-parsing frontmatter when the caller already parsed it once).
 */
export function classifySubindexFromMetadata(
  refPath: string,
  metadata: Record<string, string | number | boolean>,
): { isSubindex: boolean; defaultPriority?: Priority } {
  const base = basename(refPath).toLowerCase();
  const isNamedSubindex = /^index-.+\.md$/i.test(base);
  const role = metadata.loadout_role;
  const isRoleSubindex = role === "subindex";

  if (!isNamedSubindex && !isRoleSubindex) {
    return { isSubindex: false };
  }

  let defaultPriority: Priority | undefined;
  const rawDefault = metadata.loadout_default_priority;
  if (typeof rawDefault === "string" && VALID_PRIORITIES.has(rawDefault)) {
    defaultPriority = rawDefault as Priority;
  } else if (base === "index-archive.md") {
    defaultPriority = "manual";
  }

  return { isSubindex: true, defaultPriority };
}

/**
 * Determine whether a referenced file is a sub-index rather than a topic entry:
 * 1. Its basename matches `index-*.md`, OR
 * 2. Its frontmatter carries `metadata.loadout_role === "subindex"`.
 * Also returns the sub-index's `defaultPriority` if specified via
 * `metadata.loadout_default_priority` or if the file is `index-archive.md`.
 */
export function detectSubindex(
  refPath: string,
  content: string,
): { isSubindex: boolean; defaultPriority?: Priority } {
  // #14: read the always-present `metadata` field (not `frontmatter?.metadata`)
  // so a sub-index file whose frontmatter carries ONLY `loadout_role: subindex`
  // (no `name:`/`id:`) is still detected — parseFrontmatter returns
  // `frontmatter: null` in that case, which would otherwise hide the opt-in.
  const { metadata } = frontmatterHooks.parseFrontmatter(content);
  return classifySubindexFromMetadata(refPath, metadata);
}

export interface AnalyzeMemoryOptions {
  /**
   * Optional pre-parsed non-subindex topic snapshots (e.g. from `syncSummaries`)
   * keyed by `snapshotFileKey(resolvedPath)` so refresh avoids re-reading and
   * re-parsing unchanged topic files. Index and sub-index files are always read
   * fresh from disk unless overridden via `virtualFiles`.
   */
  preloadedTopics?: Record<string, MemoryFileSnapshot>;
  /**
   * Optional in-memory UTF-8 file overrides keyed by `snapshotFileKey(absPath)`
   * (e.g. proposed `MEMORY.md` and sub-index contents during `splitMemoryStore`
   * verification), avoiding temp-directory copies and disk writes.
   */
  virtualFiles?: Record<string, string>;
  /**
   * When true, skip scanning the store directory for unreferenced orphan files.
   * Useful for verification passes that only inspect referenced entries.
   */
  skipOrphanScan?: boolean;
}

/**
 * Analyze a MEMORY.md file and its referenced topic files (including sub-indexes).
 * Captures a shared in-memory snapshot of MEMORY.md and every resolved topic file so
 * downstream `generateIndex` and `validateMemory` avoid re-reading or re-parsing files.
 */
export function analyzeMemoryMd(
  filePath: string,
  opts?: AnalyzeMemoryOptions,
): MemoryAnalysis {
  const virtualFiles = opts?.virtualFiles;
  const rootKey = snapshotFileKey(filePath);
  let content: string;
  if (virtualFiles && virtualFiles[rootKey] !== undefined) {
    content = virtualFiles[rootKey]!;
  } else {
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot read MEMORY.md at ${filePath}: ${msg}`);
    }
  }

  const fileDir = dirname(resolve(filePath));
  const parentDir = dirname(fileDir);
  const canonicalStoreRoot = resolveCanonicalStorePath(fileDir);
  const preloadedTopics = opts?.preloadedTopics;
  const { sections, refs: topRefs } = parseMemoryMd(content);
  const parsedMemory = frontmatterHooks.parseFrontmatter(content);
  const hasNamedSubindex = topRefs.some((ref) =>
    /^index-.+\.md$/i.test(basename(ref.path)),
  );

  // Read optional <store>/.loadout.json once for the entire refresh pipeline
  let storeConfig: Record<string, unknown> | null = null;
  let storeConfigStat: { mtimeMs: number; size: number } | null = null;
  const cfgPath = join(fileDir, ".loadout.json");
  if (existsSync(cfgPath)) {
    try {
      const st = statSync(cfgPath);
      storeConfigStat = { mtimeMs: st.mtimeMs, size: st.size };
      const parsedCfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
      if (parsedCfg && typeof parsedCfg === "object" && !Array.isArray(parsedCfg)) {
        storeConfig = parsedCfg as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed optional store config
    }
  }

  const snapshotFiles: Record<string, MemoryFileSnapshot> = {};
  const refToFileKey: Record<string, string> = {};

  const inlineTokens = estimateTokens(content);

  const diagnostics: Diagnostic[] = [];
  const missingFiles: string[] = [];
  const subindexFiles: string[] = [];
  const subindexEntryCounts: Record<string, number> = {};
  const expandedRefs: MemoryRef[] = [];
  const referencedBasenames = new Set<string>();
  const rootCanonical = resolve(filePath);
  const activeIndexStack = new Set<string>([rootCanonical]);
  const expandedIndexFiles = new Set<string>([rootCanonical]);
  let topicTokens = 0;

  const recordMissing = (ref: MemoryRef, sourceLabel: string) => {
    missingFiles.push(ref.path);
    diagnostics.push({
      severity: "error",
      code: "MISSING_TOPIC_FILE",
      message: `Referenced topic file not found: ${ref.path}`,
      refPath: ref.path,
      line: ref.line,
      hint: `Create the file or remove the reference from ${sourceLabel}`,
    });
  };

  const resolveVirtualRefInStore = (
    refPath: string,
    ...baseDirs: string[]
  ): string | null => {
    if (!virtualFiles) return null;
    if (typeof refPath !== "string" || !refPath.trim() || refPath.includes("\0")) {
      return null;
    }
    const trimmed = refPath.trim();
    if (
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      /^[a-zA-Z]:[\\/]/.test(trimmed) ||
      trimmed === ".." ||
      /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)
    ) {
      return null;
    }
    for (const base of baseDirs) {
      const candidate = resolve(base, trimmed);
      if (
        virtualFiles[snapshotFileKey(candidate)] !== undefined &&
        isCanonicalInsideStoreRoot(candidate, canonicalStoreRoot)
      ) {
        return candidate;
      }
    }
    return null;
  };

  const expandIndexRefs = (
    refs: MemoryRef[],
    currentDir: string,
    currentParentDir: string,
    sourceLabel: string,
    inSubindex: boolean,
    subindexPathLabel?: string,
    inheritedDefaultPriority?: Priority,
  ) => {
    for (const ref of refs) {
      const effectiveRef: MemoryRef = inSubindex
        ? {
            ...ref,
            subindex: true,
            subindexPath: subindexPathLabel,
            ...(inheritedDefaultPriority ? { defaultPriority: inheritedDefaultPriority } : {}),
          }
        : ref;

      referencedBasenames.add(ref.path);
      referencedBasenames.add(basename(ref.path));

      const resolved =
        resolveVirtualRefInStore(ref.path, currentDir, currentParentDir) ??
        resolveRefPathInStore(ref.path, canonicalStoreRoot, currentDir, currentParentDir) ??
        (inSubindex
          ? resolveVirtualRefInStore(ref.path, fileDir, parentDir) ??
            resolveRefPathInStore(ref.path, canonicalStoreRoot, fileDir, parentDir)
          : null);

      if (!resolved) {
        expandedRefs.push(effectiveRef);
        recordMissing(effectiveRef, sourceLabel);
        continue;
      }

      const relResolved = relative(fileDir, resolved).replace(/\\/g, "/");
      referencedBasenames.add(relResolved);
      referencedBasenames.add(basename(resolved));

      const fileKey = snapshotFileKey(resolved);
      let fileSnap = snapshotFiles[fileKey];
      const virtualContent = virtualFiles?.[fileKey];
      if (!fileSnap && virtualContent === undefined && preloadedTopics) {
        const preloaded = preloadedTopics[fileKey];
        // Never reuse preloaded index/sub-index files (syncSummaries may have rewritten them)
        if (preloaded && !preloaded.isSubindex && !/^index-.+\.md$/i.test(basename(ref.path))) {
          fileSnap = preloaded;
          snapshotFiles[fileKey] = fileSnap;
        }
      }
      if (!fileSnap) {
        let refContent: string;
        if (virtualContent !== undefined) {
          refContent = virtualContent;
        } else {
          try {
            refContent = fs.readFileSync(resolved, "utf-8");
          } catch {
            expandedRefs.push(effectiveRef);
            recordMissing(effectiveRef, sourceLabel);
            continue;
          }
        }
        const parsed = frontmatterHooks.parseFrontmatter(refContent);
        const subCheck = classifySubindexFromMetadata(ref.path, parsed.metadata);
        fileSnap = {
          resolvedPath: resolved,
          content: refContent,
          frontmatter: parsed.frontmatter,
          metadata: parsed.metadata,
          isSubindex: subCheck.isSubindex,
          defaultPriority: subCheck.defaultPriority,
          explicitId: parsed.explicitId,
          explicitPriority: parsed.explicitPriority,
          tokensEst: estimateTokens(refContent),
        };
        snapshotFiles[fileKey] = fileSnap;
      }

      // Record both scoped and bare lookup keys so generateIndex/validateMemory
      // resolve directly to the captured snapshot without re-reading disk.
      refToFileKey[snapshotRefKey(ref.path, subindexPathLabel)] = fileKey;
      if (refToFileKey[ref.path] === undefined) {
        refToFileKey[ref.path] = fileKey;
      }

      const subCheck = classifySubindexFromMetadata(ref.path, fileSnap.metadata);
      if (subCheck.isSubindex) {
        const canonicalSub = resolve(resolved);
        if (activeIndexStack.has(canonicalSub)) {
          diagnostics.push({
            severity: "warning",
            code: "SUBINDEX_CYCLE",
            message: `Circular sub-index reference skipped: ${ref.path} (from ${sourceLabel})`,
            refPath: ref.path,
            line: ref.line,
            hint: `Remove the circular sub-index link in ${sourceLabel}`,
          });
          continue;
        }
        if (expandedIndexFiles.has(canonicalSub)) {
          continue;
        }
        expandedIndexFiles.add(canonicalSub);

        const subLabel = inSubindex
          ? relResolved && !relResolved.startsWith("..")
            ? relResolved
            : ref.path
          : ref.path;
        if (!subindexFiles.includes(subLabel)) {
          subindexFiles.push(subLabel);
        }

        const subDir = dirname(resolved);
        const subParent = dirname(subDir);
        const { refs: subRefs } = parseMemoryMd(fileSnap.content);
        subindexEntryCounts[subLabel] = subRefs.length;

        const nextDefaultPriority = subCheck.defaultPriority ?? inheritedDefaultPriority;
        activeIndexStack.add(canonicalSub);
        try {
          expandIndexRefs(
            subRefs,
            subDir,
            subParent,
            subLabel,
            true,
            subLabel,
            nextDefaultPriority,
          );
        } finally {
          activeIndexStack.delete(canonicalSub);
        }
      } else {
        expandedRefs.push(effectiveRef);
        topicTokens += fileSnap.tokensEst;
      }
    }
  };

  expandIndexRefs(topRefs, fileDir, parentDir, "MEMORY.md", false);

  const orphanFiles: string[] = [];

  // Scan MEMORY.md's own directory for unreferenced .md files, enforcing
  // canonical store-root containment and tracking visited canonical directories
  // so external symlinks are skipped and circular directory symlinks terminate.
  const visitedDirs = new Set<string>([
    process.platform === "win32" ? canonicalStoreRoot.toLowerCase() : canonicalStoreRoot,
  ]);
  if (!opts?.skipOrphanScan && existsSync(fileDir)) {
    try {
      for (const entry of readdirSync(fileDir)) {
        const fullPath = join(fileDir, entry);
        try {
          const lstat = lstatSync(fullPath);
          if (lstat.isSymbolicLink() && !isCanonicalInsideStoreRoot(fullPath, canonicalStoreRoot)) {
            continue;
          }
          const stat = statSync(fullPath);
          if (stat.isFile() && extname(entry) === ".md" && entry !== "MEMORY.md") {
            if (!isCanonicalInsideStoreRoot(fullPath, canonicalStoreRoot)) continue;
            if (!referencedBasenames.has(entry)) {
              orphanFiles.push(entry);
              diagnostics.push(orphanDiagnostic(entry));
            }
          }
          // Also scan subdirectories (with cycle + containment guards)
          if (stat.isDirectory()) {
            const realDir = resolveCanonicalStorePath(realpathSync(fullPath));
            if (!isCanonicalInsideStoreRoot(realDir, canonicalStoreRoot)) continue;
            const dirKey = process.platform === "win32" ? realDir.toLowerCase() : realDir;
            if (visitedDirs.has(dirKey)) continue;
            visitedDirs.add(dirKey);
            scanDir(
              fullPath,
              fileDir,
              canonicalStoreRoot,
              visitedDirs,
              referencedBasenames,
              orphanFiles,
              diagnostics,
            );
          }
        } catch {
          // Skip entries we can't stat (permission denied, broken symlinks)
        }
      }
    } catch {
      // Skip directories we can't read
    }
  }

  const snapshot: MemoryStoreSnapshot = {
    memoryContent: content,
    memoryFrontmatter: parsedMemory.frontmatter,
    memoryMetadata: parsedMemory.metadata,
    hasNamedSubindex,
    storeConfig,
    storeConfigStat,
    files: snapshotFiles,
    refToFileKey,
  };

  const result: MemoryAnalysis = {
    filePath,
    sections,
    refs: expandedRefs,
    subindexFiles,
    subindexEntryCounts,
    orphanFiles,
    missingFiles,
    diagnostics,
    totalTokens: inlineTokens + topicTokens,
    inlineTokens,
    topicTokens,
  };
  // Attach non-enumerably so JSON.stringify(analysis) stays compact while
  // generateIndex / validateMemory reuse the single-pass snapshot directly.
  Object.defineProperty(result, "snapshot", {
    value: snapshot,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return result;
}

/** FT-MR3: build the structured Diagnostic for an orphan topic file. */
function orphanDiagnostic(path: string): Diagnostic {
  return {
    severity: "warning",
    code: "ORPHAN_TOPIC_FILE",
    message: `Topic file not referenced in MEMORY.md: ${path}`,
    refPath: path,
    hint: "Add a reference in MEMORY.md or delete the file",
  };
}

/**
 * Recursively scan a directory for .md files not in the referenced set,
 * skipping symlinks escaping `canonicalStoreRoot` and circular directory links.
 */
function scanDir(
  dir: string,
  baseDir: string,
  canonicalStoreRoot: string,
  visitedDirs: Set<string>,
  referenced: Set<string>,
  orphans: string[],
  diagnostics: Diagnostic[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return; // Skip unreadable directories
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    try {
      const lstat = lstatSync(fullPath);
      if (lstat.isSymbolicLink() && !isCanonicalInsideStoreRoot(fullPath, canonicalStoreRoot)) {
        continue;
      }
      const stat = statSync(fullPath);

      if (stat.isDirectory()) {
        const realDir = resolveCanonicalStorePath(realpathSync(fullPath));
        if (!isCanonicalInsideStoreRoot(realDir, canonicalStoreRoot)) continue;
        const dirKey = process.platform === "win32" ? realDir.toLowerCase() : realDir;
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
        scanDir(
          fullPath,
          baseDir,
          canonicalStoreRoot,
          visitedDirs,
          referenced,
          orphans,
          diagnostics,
        );
      } else if (extname(entry) === ".md") {
        if (!isCanonicalInsideStoreRoot(fullPath, canonicalStoreRoot)) continue;
        const relPath = relative(baseDir, fullPath).replace(/\\/g, "/");
        if (!referenced.has(relPath) && !referenced.has(basename(relPath))) {
          orphans.push(relPath);
          diagnostics.push(orphanDiagnostic(relPath));
        }
      }
    } catch {
      // Skip entries we can't stat
    }
  }
}

/**
 * Extract keywords from a memory topic file name, content, and optional file path.
 *
 * F-04: Strips punctuation (`[^a-z0-9\s-]`) before splitting title/name words so
 * tokens like `udlab:`, `(PRIVATE)`, or `v1.0.2` yield clean matchable `[a-z0-9]{3,}`
 * keywords, and includes file-stem tokens when `filePath` is provided.
 */
export function extractKeywords(name: string, content: string, filePath?: string): string[] {
  const words = new Set<string>();

  const addCleanedTokens = (text: string) => {
    const cleaned = text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ");
    for (const w of cleaned.split(/[\s-]+/)) {
      if (w.length > 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w)) {
        words.add(w);
      }
    }
  };

  // From the display name (strip punctuation first — F-04)
  addCleanedTokens(name);

  // From the file stem when available (F-04)
  if (filePath) {
    const stem = basename(filePath).replace(/\.md$/i, "");
    addCleanedTokens(stem);
  }

  // From the file content — extract heading words
  for (const line of content.split("\n")) {
    const headingMatch = line.match(/^#{1,3}\s+(.+)/);
    if (headingMatch) {
      addCleanedTokens(headingMatch[1]);
    }
  }

  return [...words].sort();
}

const STOP_WORDS = new Set([
  "the", "and", "for", "are", "not", "but", "with", "from",
  "this", "that", "have", "has", "had", "was", "were", "been",
  "will", "can", "may", "should", "would", "could", "about",
  "into", "than", "then", "when", "where", "which", "what",
  "how", "all", "each", "every", "both", "few", "more", "most",
  "other", "some", "such", "only", "own", "same", "just",
  "also", "very", "often", "once", "here", "there", "why",
  "use", "used", "using", "note", "notes",
]);
