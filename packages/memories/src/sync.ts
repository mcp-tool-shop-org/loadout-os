/**
 * Index maintenance utilities for claude-memories:
 * - syncSummaries: check or fix (`--fix`) bullet summaries in MEMORY.md and linked
 *   sub-indexes against each topic file's frontmatter `description` (F-02 / F-09 / F-21).
 * - placeMemoryEntry / moveMemoryEntry: place or move a topic file bullet into a target
 *   index file (`MEMORY.md` or `index-<name>.md`) atomically (F-19 / F-21).
 *
 * Security (c38f59df) & Perf (903a453c):
 * - All reads and writes enforce canonical store-root containment and reject symlink targets.
 * - `syncSummaries` reads and parses each referenced topic file once, and attaches cached
 *   non-subindex `MemoryFileSnapshot` records non-enumerably so `runRefresh` can pass them
 *   straight into `analyzeMemoryMd`.
 */

import fs, { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { estimateTokens } from "@mcptoolshop/ai-loadout";
import { parseMemoryMd } from "./parser.js";
import {
  classifySubindexFromMetadata,
  frontmatterHooks,
  snapshotFileKey,
} from "./analyze.js";
import {
  assertContainedWriteTarget,
  isCanonicalInsideStoreRoot,
  resolveCanonicalStorePath,
  resolveRefPathInStore,
  writeAtomicInStore,
} from "./paths.js";
import { summariesMatch } from "./validate.js";
import type { MemoryFileSnapshot } from "./types.js";

const MAIN_CLIP = 120;
const SUBINDEX_CLIP = 140;

function clipSummary(s: string, maxLen: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).trimEnd() + "…";
}

export interface SyncChange {
  indexFile: string;
  line: number;
  refPath: string;
  before: string;
  after: string;
}

export interface SyncSummariesResult {
  memoryMd: string;
  fixed: boolean;
  changes: SyncChange[];
  /**
   * Non-enumerable cache of non-subindex topic snapshots parsed during `syncSummaries`
   * so downstream `analyzeMemoryMd` avoids re-reading and re-parsing topic files.
   */
  topicSnapshots?: Record<string, MemoryFileSnapshot>;
}

interface ParsedFileCacheEntry {
  resolvedPath: string;
  content: string;
  parsed: ReturnType<typeof frontmatterHooks.parseFrontmatter>;
  isSubindex: boolean;
  defaultPriority?: ReturnType<typeof classifySubindexFromMetadata>["defaultPriority"];
}

/**
 * Rewrite a single reference line's description while preserving its link or arrow format.
 */
function rewriteRefLine(line: string, newDesc: string): string {
  // Markdown link format: `- [Title](file.md) — desc`
  const openBracket = line.indexOf("[");
  const midLink = openBracket !== -1 ? line.indexOf("](", openBracket + 1) : -1;
  if (midLink !== -1) {
    const closeParen = line.indexOf(")", midLink + 2);
    if (closeParen !== -1 && line.slice(midLink + 2, closeParen).toLowerCase().includes(".md")) {
      let splitPos = closeParen + 1;
      if (line.startsWith("**", splitPos)) {
        splitPos += 2;
      }
      return `${line.slice(0, splitPos)} — ${newDesc}`;
    }
  }

  // Arrow format: `- Name — old desc → \`path\`` or `Name — old desc → path`
  const arrowIdx = line.lastIndexOf("→");
  if (arrowIdx !== -1) {
    let prefixEnd = 0;
    const trimmedStart = line.trimStart();
    const indentLen = line.length - trimmedStart.length;
    if (trimmedStart.startsWith("- ") || trimmedStart.startsWith("* ")) {
      prefixEnd = indentLen + 2;
    }
    const prefix = line.slice(0, prefixEnd);
    const nameDesc = line.slice(prefixEnd, arrowIdx).trimEnd();
    const suffix = " " + line.slice(arrowIdx);
    const emIdx = nameDesc.indexOf("—");
    const hhIdx = nameDesc.indexOf("--");
    const nameOnly = emIdx !== -1
      ? nameDesc.slice(0, emIdx).trim()
      : hhIdx !== -1
        ? nameDesc.slice(0, hhIdx).trim()
        : nameDesc.trim();
    return `${prefix}${nameOnly} — ${newDesc}${suffix}`;
  }

  return line;
}

function getOrLoadParsedFile(
  resolvedPath: string,
  refPathForClassify: string,
  cache: Map<string, ParsedFileCacheEntry>,
): ParsedFileCacheEntry | null {
  const key = snapshotFileKey(resolvedPath);
  const existing = cache.get(key);
  if (existing) return existing;

  let content: string;
  try {
    content = fs.readFileSync(resolvedPath, "utf-8");
  } catch {
    return null;
  }
  const parsed = frontmatterHooks.parseFrontmatter(content);
  const subCheck = classifySubindexFromMetadata(refPathForClassify, parsed.metadata);
  const entry: ParsedFileCacheEntry = {
    resolvedPath,
    content,
    parsed,
    isSubindex: subCheck.isSubindex,
    defaultPriority: subCheck.defaultPriority,
  };
  cache.set(key, entry);
  return entry;
}

/**
 * Recursively discover all sub-index files reachable from `absMemoryMd` (with
 * cycle guard and canonical store-root containment), caching raw index and topic
 * file contents to avoid redundant reads/parses.
 */
function discoverLinkedSubindexes(
  absMemoryMd: string,
  storeDir: string,
  parentDir: string,
  canonicalStoreRoot: string,
  fileCache: Map<string, ParsedFileCacheEntry>,
  indexRawCache: Map<string, string>,
): { absPath: string; label: string }[] {
  const visited = new Set<string>([snapshotFileKey(absMemoryMd)]);
  const queue: { absPath: string; currentDir: string; currentParent: string }[] = [
    { absPath: absMemoryMd, currentDir: storeDir, currentParent: parentDir },
  ];
  const discovered: { absPath: string; label: string }[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentKey = snapshotFileKey(current.absPath);
    let content = indexRawCache.get(currentKey);
    if (content === undefined) {
      try {
        content = fs.readFileSync(current.absPath, "utf-8");
        indexRawCache.set(currentKey, content);
      } catch {
        continue;
      }
    }
    const { refs } = parseMemoryMd(content);
    for (const ref of refs) {
      const resolved =
        resolveRefPathInStore(ref.path, canonicalStoreRoot, current.currentDir, current.currentParent) ??
        resolveRefPathInStore(ref.path, canonicalStoreRoot, storeDir, parentDir);
      if (!resolved || !existsSync(resolved)) continue;
      const canonicalKey = snapshotFileKey(resolved);
      if (visited.has(canonicalKey)) continue;

      const loaded = getOrLoadParsedFile(resolved, ref.path, fileCache);
      if (!loaded) continue;
      if (loaded.isSubindex) {
        visited.add(canonicalKey);
        indexRawCache.set(canonicalKey, loaded.content);
        discovered.push({ absPath: resolved, label: ref.path });
        const subDir = dirname(resolved);
        queue.push({ absPath: resolved, currentDir: subDir, currentParent: dirname(subDir) });
      }
    }
  }

  return discovered;
}

/**
 * Scan MEMORY.md and all linked sub-index files for bullet summaries that differ
 * from their topic files' frontmatter `description`. When `opts.fix` is true,
 * rewrites the drifted index lines atomically on disk (rejecting symlinks and
 * external targets).
 */
export function syncSummaries(
  memoryMdPath: string,
  opts: { fix?: boolean } = {},
): SyncSummariesResult {
  const absMemoryMd = resolve(memoryMdPath);
  const storeDir = dirname(absMemoryMd);
  const parentDir = dirname(storeDir);
  const canonicalStoreRoot = resolveCanonicalStorePath(storeDir);
  const fix = !!opts.fix;
  const changes: SyncChange[] = [];

  if (!isCanonicalInsideStoreRoot(absMemoryMd, canonicalStoreRoot)) {
    throw new Error(`MEMORY.md escapes store root (${canonicalStoreRoot}): ${memoryMdPath}`);
  }

  const fileCache = new Map<string, ParsedFileCacheEntry>();
  const indexRawCache = new Map<string, string>();

  const indexFilesToScan: { absPath: string; label: string; clipLen: number }[] = [
    { absPath: absMemoryMd, label: "MEMORY.md", clipLen: MAIN_CLIP },
    ...discoverLinkedSubindexes(
      absMemoryMd,
      storeDir,
      parentDir,
      canonicalStoreRoot,
      fileCache,
      indexRawCache,
    ).map((s) => ({
      absPath: s.absPath,
      label: s.label,
      clipLen: SUBINDEX_CLIP,
    })),
  ];

  for (const idxFile of indexFilesToScan) {
    const idxKey = snapshotFileKey(idxFile.absPath);
    let raw = indexRawCache.get(idxKey);
    if (raw === undefined) {
      raw = fs.readFileSync(idxFile.absPath, "utf-8");
      indexRawCache.set(idxKey, raw);
    }
    const lines = raw.split(/\r?\n/);
    const { refs } = parseMemoryMd(lines.join("\n"));
    let fileChanged = false;

    for (const ref of refs) {
      const resolvedTopic =
        resolveRefPathInStore(
          ref.path,
          canonicalStoreRoot,
          dirname(idxFile.absPath),
          dirname(dirname(idxFile.absPath)),
        ) ?? resolveRefPathInStore(ref.path, canonicalStoreRoot, storeDir, parentDir);
      if (!resolvedTopic || !existsSync(resolvedTopic)) continue;

      const loaded = getOrLoadParsedFile(resolvedTopic, ref.path, fileCache);
      if (!loaded) continue;

      // Skip sub-index bullets themselves in MEMORY.md
      if (loaded.isSubindex) continue;

      const fmDesc = loaded.parsed.frontmatter?.description?.trim();
      if (!fmDesc) continue;

      const clipped = clipSummary(fmDesc, idxFile.clipLen);
      const currentDesc = ref.description?.trim() ?? "";

      if (!currentDesc || !summariesMatch(currentDesc, fmDesc)) {
        const oldLine = lines[ref.line];
        const newLine = rewriteRefLine(oldLine, clipped);
        if (newLine !== oldLine) {
          changes.push({
            indexFile: idxFile.label,
            line: ref.line + 1,
            refPath: ref.path,
            before: oldLine,
            after: newLine,
          });
          lines[ref.line] = newLine;
          fileChanged = true;
        }
      }
    }

    if (fix && fileChanged) {
      const joined = lines.join("\n");
      writeAtomicInStore(
        idxFile.absPath,
        joined.endsWith("\n") ? joined : joined + "\n",
        storeDir,
      );
    }
  }

  // Build reusable non-subindex topic snapshots for downstream analyzeMemoryMd
  const topicSnapshots: Record<string, MemoryFileSnapshot> = {};
  for (const [key, entry] of fileCache) {
    if (entry.isSubindex) continue;
    topicSnapshots[key] = {
      resolvedPath: entry.resolvedPath,
      content: entry.content,
      frontmatter: entry.parsed.frontmatter,
      metadata: entry.parsed.metadata,
      isSubindex: false,
      defaultPriority: entry.defaultPriority,
      explicitId: entry.parsed.explicitId,
      explicitPriority: entry.parsed.explicitPriority,
      tokensEst: estimateTokens(entry.content),
    };
  }

  const result: SyncSummariesResult = {
    memoryMd: absMemoryMd,
    fixed: fix && changes.length > 0,
    changes,
  };
  Object.defineProperty(result, "topicSnapshots", {
    value: topicSnapshots,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return result;
}

/**
 * Resolve an index target shorthand (`"main"`, `"MEMORY.md"`, `"cards"`, `"index-cards.md"`, etc.)
 * to an absolute file path strictly contained inside `storeDir`.
 */
export function resolveTargetIndexFile(storeDir: string, targetIndex: string): string {
  const trimmed = targetIndex.trim();
  if (!trimmed) {
    throw new Error("Target index name cannot be empty");
  }
  if (trimmed.includes("\0")) {
    throw new Error(`Invalid target index path (null byte): ${targetIndex}`);
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed === ".." ||
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)
  ) {
    throw new Error(`Target index escapes memory store root: ${targetIndex}`);
  }

  const canonicalRoot = resolveCanonicalStorePath(storeDir);
  let candidate: string;
  if (trimmed === "main" || trimmed.toLowerCase() === "memory.md") {
    candidate = join(storeDir, "MEMORY.md");
  } else if (existsSync(resolve(storeDir, trimmed))) {
    candidate = resolve(storeDir, trimmed);
  } else if (trimmed.endsWith(".md")) {
    candidate = join(storeDir, trimmed);
  } else {
    candidate = join(storeDir, `index-${trimmed}.md`);
  }

  if (!isCanonicalInsideStoreRoot(candidate, canonicalRoot)) {
    throw new Error(
      `Target index resolves outside memory store root (${canonicalRoot}): ${targetIndex}`,
    );
  }
  return candidate;
}

export interface PlaceMoveResult {
  action: "place" | "move";
  topicFile: string;
  targetIndex: string;
  removedFrom: string[];
  bullet: string;
}

/**
 * Place or move a topic `.md` file into a target index (`MEMORY.md` or `index-<name>.md`).
 * Removes any existing reference to the topic file across `MEMORY.md` and all linked
 * sub-indexes so the file is never listed twice (F-19 / F-21).
 */
export function placeOrMoveEntry(opts: {
  storeDir: string;
  topicFile: string;
  targetIndex: string;
  action?: "place" | "move";
}): PlaceMoveResult {
  const storeDir = resolve(opts.storeDir);
  const canonicalStoreRoot = resolveCanonicalStorePath(storeDir);
  const memoryMd = join(storeDir, "MEMORY.md");
  if (!existsSync(memoryMd)) {
    throw new Error(`MEMORY.md not found in store: ${memoryMd}`);
  }
  assertContainedWriteTarget(memoryMd, storeDir);

  const rawFile = opts.topicFile.trim();
  if (!rawFile) {
    throw new Error("Topic file name is required");
  }
  if (rawFile.includes("\0") || rawFile === ".." || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawFile)) {
    throw new Error(`Invalid topic file path outside store: ${opts.topicFile}`);
  }
  const withExt = rawFile.endsWith(".md") ? rawFile : `${rawFile}.md`;
  const topicAbs = resolve(storeDir, withExt);
  if (!isCanonicalInsideStoreRoot(topicAbs, canonicalStoreRoot)) {
    throw new Error(`Topic file resolves outside store root: ${opts.topicFile}`);
  }
  if (!existsSync(topicAbs)) {
    throw new Error(`Topic file not found in store: ${topicAbs}`);
  }
  const fileName = basename(topicAbs);

  const targetAbs = resolveTargetIndexFile(storeDir, opts.targetIndex);
  if (!existsSync(targetAbs)) {
    throw new Error(`Target index file not found: ${targetAbs}`);
  }
  assertContainedWriteTarget(targetAbs, storeDir);

  // Read topic file frontmatter for title + description
  const topicContent = fs.readFileSync(topicAbs, "utf-8");
  const { frontmatter } = frontmatterHooks.parseFrontmatter(topicContent);
  let title = frontmatter?.name?.trim() || fileName.replace(/\.md$/i, "").replace(/-/g, " ");
  const descText = frontmatter?.description?.trim() || "";

  // Gather all index files in the store (MEMORY.md + linked sub-indexes + targetAbs)
  const indexPaths = new Set<string>([memoryMd, targetAbs]);
  const fileCache = new Map<string, ParsedFileCacheEntry>();
  const indexRawCache = new Map<string, string>();
  for (const sub of discoverLinkedSubindexes(
    memoryMd,
    storeDir,
    dirname(storeDir),
    canonicalStoreRoot,
    fileCache,
    indexRawCache,
  )) {
    indexPaths.add(sub.absPath);
  }

  const removedFrom: string[] = [];

  // Remove existing bullet for `fileName` from all index files (preserving its title if present)
  for (const idxPath of indexPaths) {
    if (!existsSync(idxPath)) continue;
    assertContainedWriteTarget(idxPath, storeDir);
    const content = fs.readFileSync(idxPath, "utf-8");
    const lines = content.split(/\r?\n/);
    const { refs } = parseMemoryMd(lines.join("\n"));
    const matchingLines = new Set<number>();

    for (const ref of refs) {
      if (basename(ref.path) === fileName || ref.path === fileName) {
        if (ref.name && ref.name.trim()) {
          title = ref.name.trim();
        }
        matchingLines.add(ref.line);
      }
    }

    if (matchingLines.size > 0) {
      const filtered = lines.filter((_, idx) => !matchingLines.has(idx));
      const joined = filtered.join("\n");
      writeAtomicInStore(idxPath, joined.endsWith("\n") ? joined : joined + "\n", storeDir);
      removedFrom.push(basename(idxPath));
    }
  }

  // Append bullet to targetAbs
  const isMain = resolve(targetAbs) === resolve(memoryMd);
  const clipLen = isMain ? MAIN_CLIP : SUBINDEX_CLIP;
  const clippedDesc = descText ? clipSummary(descText, clipLen) : `Memory: ${title}`;
  const bullet = `- [${title}](${fileName}) — ${clippedDesc}`;

  const targetContent = fs.readFileSync(targetAbs, "utf-8");
  const trimmedTarget = targetContent.trimEnd();
  const updatedTarget = trimmedTarget ? `${trimmedTarget}\n${bullet}\n` : `${bullet}\n`;
  writeAtomicInStore(targetAbs, updatedTarget, storeDir);

  return {
    action: opts.action ?? "place",
    topicFile: fileName,
    targetIndex: basename(targetAbs),
    removedFrom,
    bullet,
  };
}
