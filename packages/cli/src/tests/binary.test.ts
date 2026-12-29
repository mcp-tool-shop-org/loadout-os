/**
 * Bundled binary (`dist/loadout-os.js`), symlink entrypoint (`73e0a285`),
 * unified async dispatcher (`2a8ea15e`), and read-only PreToolUse chunk
 * isolation (`cd576105`) tests.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { dispatchAsync } from "../bin.js";
import { CliError } from "../console.js";
import { isCanonicalEntrypoint, getVersion } from "../router.js";
import { runRefresh, projectDest } from "../refresh.js";
import { resolvePostWriteContext } from "../hook-fast.js";
import { runPostWrite } from "../hook.js";
import { captureLog } from "./fixtures.js";

const BUNDLED_BIN = resolve(process.cwd(), "dist", "loadout-os.js");
const MODULAR_BIN = resolve(process.cwd(), "dist", "bin.js");
const CHUNKS_DIR = resolve(process.cwd(), "dist", "chunks");

function trySymlinkFile(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, "file");
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "UNKNOWN") {
      return false;
    }
    throw err;
  }
}

describe("73e0a285 + 2a8ea15e + cd576105: shipped binary, symlink entrypoint, and chunk isolation", () => {
  it("isCanonicalEntrypoint matches direct paths, resolves symlinks, and fails closed on missing/broken argv1", () => {
    const root = mkdtempSync(join(tmpdir(), "lo-entry-guard-"));
    try {
      const target = join(root, "script.js");
      writeFileSync(target, "// test\n", "utf-8");
      const metaUrl = pathToFileURL(target).href;

      assert.equal(isCanonicalEntrypoint(metaUrl, target), true);
      assert.equal(isCanonicalEntrypoint(metaUrl, undefined), false);
      assert.equal(isCanonicalEntrypoint(metaUrl, join(root, "missing.js")), false);

      const link = join(root, "symlink-bin.js");
      if (trySymlinkFile(target, link)) {
        assert.equal(isCanonicalEntrypoint(metaUrl, link), true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("dispatchAsync handles --version, --help, namespace help, and structured CliError on unknown commands", async () => {
    const verOut = captureLog(() => {
      // dispatchAsync resolves synchronously for print actions, wait via promise below
    });
    assert.equal(verOut, "");

    const captured: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => captured.push(args.join(" "));
    try {
      await dispatchAsync(["--version"]);
      assert.equal(captured.join("\n").trim(), getVersion());

      captured.length = 0;
      await dispatchAsync(["--help"]);
      assert.match(captured.join("\n"), /loadout-os/);
      assert.match(captured.join("\n"), /Namespaces/);

      captured.length = 0;
      await dispatchAsync(["memories", "--help"]);
      assert.match(captured.join("\n"), /loadout-os memories/);

      captured.length = 0;
      await dispatchAsync(["rules", "--help"]);
      assert.match(captured.join("\n"), /loadout-os rules/);
    } finally {
      console.log = origLog;
    }

    await assert.rejects(
      () => dispatchAsync(["unknown-xyz-cmd"]),
      (err: unknown) => err instanceof CliError && err.code === "UNKNOWN_COMMAND",
    );
    await assert.rejects(
      () => dispatchAsync(["hook", "unknown-sub"]),
      (err: unknown) => err instanceof CliError && err.code === "UNKNOWN_COMMAND",
    );
  });

  it("dist/loadout-os.js executes --version, --help, unknown commands, and symlink invocations cleanly", () => {
    assert.ok(existsSync(BUNDLED_BIN), `Expected bundled binary at ${BUNDLED_BIN}`);
    assert.ok(existsSync(MODULAR_BIN), `Expected modular bin at ${MODULAR_BIN}`);

    const expectedVersion = getVersion();

    // Direct execution of bundled binary
    const directVer = spawnSync(process.execPath, [BUNDLED_BIN, "--version"], {
      encoding: "utf-8",
    });
    assert.equal(directVer.status, 0, `stderr: ${directVer.stderr}`);
    assert.equal(directVer.stdout.trim(), expectedVersion);

    // Unknown command returns non-zero with UNKNOWN_COMMAND on stderr
    const unknownRes = spawnSync(process.execPath, [BUNDLED_BIN, "frobnicate"], {
      encoding: "utf-8",
    });
    assert.notEqual(unknownRes.status, 0);
    assert.match(unknownRes.stderr, /UNKNOWN_COMMAND/);

    // Symlink invocation of BOTH dist/loadout-os.js and dist/bin.js (73e0a285)
    const root = mkdtempSync(join(tmpdir(), "lo-symlink-smoke-"));
    try {
      const bundledLink = join(root, "loadout-os-link.js");
      if (trySymlinkFile(BUNDLED_BIN, bundledLink)) {
        const symVer = spawnSync(process.execPath, [bundledLink, "--version"], {
          encoding: "utf-8",
        });
        assert.equal(symVer.status, 0, `symlinked bundle failed: ${symVer.stderr}`);
        assert.equal(
          symVer.stdout.trim(),
          expectedVersion,
          "symlinked dist/loadout-os.js must NOT exit silently",
        );

        const symErr = spawnSync(process.execPath, [bundledLink, "frobnicate"], {
          encoding: "utf-8",
        });
        assert.notEqual(symErr.status, 0);
        assert.match(symErr.stderr, /UNKNOWN_COMMAND/);
      }

      const modularLink = join(root, "bin-link.js");
      if (trySymlinkFile(MODULAR_BIN, modularLink)) {
        const modVer = spawnSync(process.execPath, [modularLink, "--version"], {
          encoding: "utf-8",
        });
        assert.equal(modVer.status, 0, `symlinked dist/bin.js failed: ${modVer.stderr}`);
        assert.equal(modVer.stdout.trim(), expectedVersion);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cd576105: bundled hook pre-tool passes read-only tools & read-only Bash, and logs error_open on invalid --mode", () => {
    const root = mkdtempSync(join(tmpdir(), "lo-pretool-bin-"));
    try {
      const logPath = join(root, "decisions.jsonl");

      // Read-only tool -> exit 0, empty stdout, no decision log written
      const readRes = spawnSync(process.execPath, [BUNDLED_BIN, "hook", "pre-tool"], {
        input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" } }),
        encoding: "utf-8",
      });
      assert.equal(readRes.status, 0, readRes.stderr);
      assert.equal(readRes.stdout, "");

      // Read-only Bash -> exit 0, empty stdout
      const bashRes = spawnSync(process.execPath, [BUNDLED_BIN, "hook", "pre-tool"], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
        encoding: "utf-8",
      });
      assert.equal(bashRes.status, 0, bashRes.stderr);
      assert.equal(bashRes.stdout, "");

      // Invalid --mode -> falls through to runPreTool and records error_open
      const badModeRes = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "pre-tool", "--mode", "bogus", "--log", logPath],
        {
          input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" } }),
          encoding: "utf-8",
        },
      );
      assert.equal(badModeRes.status, 0, badModeRes.stderr);
      assert.ok(existsSync(logPath), "invalid --mode must fall through and write error_open log");
      const entry = JSON.parse(readFileSync(logPath, "utf-8").trim()) as { outcome?: string };
      assert.equal(entry.outcome, "error_open");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("2a8ea15e + cd576105: esbuild emits isolated pretool-fast and hook-fast chunks without heavy rule/refresh code", () => {
    assert.ok(existsSync(CHUNKS_DIR), `Expected split chunks dir at ${CHUNKS_DIR}`);
    const chunkFiles = readdirSync(CHUNKS_DIR).filter((f) => f.endsWith(".js"));
    assert.ok(chunkFiles.length >= 2, `Expected multiple split chunks, got ${chunkFiles.join(", ")}`);

    const pretoolFastChunk = chunkFiles.find((f) => f.startsWith("pretool-fast-"));
    assert.ok(pretoolFastChunk, `Expected pretool-fast chunk in ${chunkFiles.join(", ")}`);
    const pretoolFastBody = readFileSync(join(CHUNKS_DIR, pretoolFastChunk!), "utf-8");
    assert.equal(
      pretoolFastBody.includes("memory-shell-write"),
      false,
      "pretool-fast chunk must not pull in pretool-rules",
    );

    const hookFastChunk = chunkFiles.find((f) => f.startsWith("hook-fast-"));
    assert.ok(hookFastChunk, `Expected hook-fast chunk in ${chunkFiles.join(", ")}`);
    const hookFastBody = readFileSync(join(CHUNKS_DIR, hookFastChunk!), "utf-8");
    assert.equal(
      hookFastBody.includes("SNAPSHOT_COMMIT_FAILED"),
      false,
      "hook-fast chunk must not pull in refresh.ts",
    );
  });

  it("2a8ea15e: runPostWrite reuses preResolvedCtx without calling resolvePostWriteContext twice", () => {
    const root = mkdtempSync(join(tmpdir(), "lo-postwrite-once-"));
    try {
      const proj = join(root, "proj");
      const store = join(proj, "memory");
      mkdirSync(store, { recursive: true });
      const topic = join(store, "topic.md");
      writeFileSync(topic, "---\nname: Topic\ndescription: A topic\n---\nBody.\n", "utf-8");
      writeFileSync(join(store, "MEMORY.md"), "# Memory\n- [Topic](topic.md) — A topic\n", "utf-8");
      runRefresh({ store, project: proj });

      const ctx = resolvePostWriteContext({ project: proj, filePath: topic });
      assert.equal(ctx.matchedStore, true);
      // Corrupt index after resolving context; passing preResolvedCtx must succeed
      // directly (proving runPostWrite did not re-invoke resolvePostWriteContext).
      writeFileSync(projectDest(proj), "{ corrupt", "utf-8");
      const res = runPostWrite({ project: proj, filePath: topic }, ctx);
      assert.equal(res.matchedStore, true);
      assert.equal(res.exitCode, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
