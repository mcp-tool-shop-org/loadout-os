/**
 * Shared path-resolution and store-root containment helpers for claude-memories.
 *
 * Security (c38f59df): every memory reference read, directory scan, and atomic
 * maintenance write must stay inside the canonical (`realpathSync`) store root.
 * Traversal segments (`..`), external absolute paths, and symlinks pointing
 * outside the store directory are rejected fail-closed.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeAtomic } from "@mcptoolshop/ai-loadout";

/**
 * Normalize a path to forward slashes and resolve against `baseDir`.
 */
export function normalizeStorePath(rawPath: string, baseDir?: string): string {
  let p = rawPath.trim().replace(/\\/g, "/");
  if (p.startsWith("//?/") || p.startsWith("//./")) {
    const rest = p.slice(4);
    p = /^UNC\//i.test(rest) ? "//" + rest.slice(4) : rest;
  }
  const abs = baseDir ? resolve(baseDir, p) : resolve(p);
  return abs.replace(/\\/g, "/");
}

/**
 * Resolve `rawPath` to its canonical `realpathSync` path when it exists on disk,
 * or resolve its nearest existing ancestor + trailing segments when creating a
 * new file (so symlinked parent directories are still caught).
 */
export function resolveCanonicalStorePath(rawPath: string, baseDir?: string): string {
  const norm = normalizeStorePath(rawPath, baseDir);
  try {
    return normalizeStorePath(realpathSync(norm));
  } catch {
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
          const realAncestor = normalizeStorePath(realpathSync(probe));
          return normalizeStorePath(join(realAncestor, ...tail));
        } catch {
          return norm;
        }
      }
    }
  }
}

/**
 * True iff normalized `filePath` is equal to or strictly inside `dirPath`.
 * Rejects empty stripped prefixes (e.g. POSIX root `/`) so root collapse can
 * never match all paths on the filesystem.
 */
export function isPathInsideStoreRoot(filePath: string, dirPath: string): boolean {
  const normFile = normalizeStorePath(filePath);
  const rawDir = normalizeStorePath(dirPath);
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
 * True iff `candidatePath` resolves canonically (following symlinks via
 * `realpathSync`) inside `canonicalStoreRoot`.
 */
export function isCanonicalInsideStoreRoot(
  candidatePath: string,
  canonicalStoreRoot: string,
  baseDir?: string,
): boolean {
  if (typeof candidatePath !== "string" || !candidatePath.trim() || candidatePath.includes("\0")) {
    return false;
  }
  const canonicalTarget = resolveCanonicalStorePath(candidatePath, baseDir);
  return isPathInsideStoreRoot(canonicalTarget, canonicalStoreRoot);
}

/**
 * Assert that `targetPath` is canonically inside `storeRoot` and (when it
 * already exists on disk) is NOT a symbolic link. Returns the normalized path.
 */
export function assertContainedWriteTarget(targetPath: string, storeRoot: string): string {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new Error(`Refusing write to invalid path: ${String(targetPath)}`);
  }
  const canonicalRoot = resolveCanonicalStorePath(storeRoot);
  const absTarget = resolve(targetPath);

  if (existsSync(absTarget)) {
    let lst;
    try {
      lst = lstatSync(absTarget);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Refusing write to unstatable target ${targetPath}: ${msg}`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target: ${targetPath}`);
    }
  }

  if (!isCanonicalInsideStoreRoot(absTarget, canonicalRoot)) {
    throw new Error(
      `Refusing write outside memory store root (${canonicalRoot}): ${targetPath}`,
    );
  }
  return absTarget;
}

/**
 * Atomically write UTF-8 `content` to `targetPath`, enforcing canonical
 * store-root containment and rejecting symlink targets before touching disk.
 */
export function writeAtomicInStore(
  targetPath: string,
  content: string,
  storeRoot: string,
): void {
  const safeTarget = assertContainedWriteTarget(targetPath, storeRoot);
  writeAtomic(safeTarget, content);
}

/**
 * Resolve a reference path against one or more base directories, enforcing
 * canonical `realpathSync` containment inside `storeRoot`.
 */
export function resolveRefPathInStore(
  refPath: string,
  storeRoot: string,
  ...baseDirs: string[]
): string | null {
  if (typeof refPath !== "string" || !refPath.trim() || refPath.includes("\0")) {
    return null;
  }
  const trimmed = refPath.trim();
  // Reject absolute paths and explicit parent traversal segments before joining
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed === ".." ||
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)
  ) {
    return null;
  }

  const canonicalRoot = resolveCanonicalStorePath(storeRoot);
  for (const base of baseDirs) {
    const full = resolve(base, trimmed);
    if (!existsSync(full)) continue;
    if (isCanonicalInsideStoreRoot(full, canonicalRoot)) {
      return full;
    }
  }
  return null;
}

/**
 * Resolve a reference path against one or more base directories.
 * Returns the first `resolve(base, refPath)` that exists on disk AND stays
 * canonically inside `baseDirs[0]` (the memory store root), or null.
 */
export function resolveRefPath(refPath: string, ...baseDirs: string[]): string | null {
  if (baseDirs.length === 0) return null;
  return resolveRefPathInStore(refPath, baseDirs[0]!, ...baseDirs);
}
