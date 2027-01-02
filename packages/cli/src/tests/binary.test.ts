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
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { dispatchAsync } from "../bin.js";
import { CliError } from "../console.js";
import { isCanonicalEntrypoint, getVersion } from "../router.js";
import { runRefresh, projectDest } from "../refresh.js";
import { resolvePostWriteContext } from "../hook-fast.js";
import { runPostWrite } from "../hook.js";
import { captureLog, makeSandbox } from "./fixtures.js";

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

  it("52f4bf12: dispatchAsync exercises memories, rules, kernel, doctor, report, refresh, and hook dispatch branches", async () => {
    const sb = makeSandbox({ withCore: true, withUsage: true, withSettingsHook: true, observedAvg: 120 });
    const origLog = console.log;
    const origExitCode = process.exitCode;
    const captureAsync = async (args: string[]): Promise<string> => {
      const lines: string[] = [];
      console.log = (...a: unknown[]) => lines.push(a.join(" "));
      try {
        await dispatchAsync(args);
      } finally {
        console.log = origLog;
      }
      return lines.join("\n");
    };

    try {
      // memories namespace
      assert.equal(JSON.parse(await captureAsync(["memories", "index", sb.memoryMd, "--json"])).index.entries.length >= 1, true);
      assert.equal(typeof JSON.parse(await captureAsync(["memories", "validate", sb.memoryMd, "--json"])).valid, "boolean");
      assert.equal(typeof JSON.parse(await captureAsync(["memories", "stats", sb.memoryMd, "--json"])).totalTokens, "number");
      assert.equal(typeof JSON.parse(await captureAsync(["memories", "health", "--json"])).nodeOk, "boolean");
      assert.equal(typeof JSON.parse(await captureAsync(["memories", "sync-summaries", sb.memoryMd, "--fix", "--json"])).fixed, "boolean");

      // rules namespace
      const claudeMd = join(sb.dir, "CLAUDE.md");
      writeFileSync(
        claudeMd,
        "# Project\n\n## Role\nCore section.\n\n## GitHub Actions Rules\n" +
          "CI minutes are finite and workflows must be paths-gated.\n".repeat(16),
        "utf-8",
      );
      assert.ok(Array.isArray(JSON.parse(await captureAsync(["rules", "analyze", claudeMd, "--json"])).sections));
      assert.equal(typeof JSON.parse(await captureAsync(["rules", "stats", claudeMd, "--json"])).totalLines, "number");
      await captureAsync(["rules", "split", claudeMd, "--dry-run"]);

      // kernel verbs (including explain with default global protection vs --allow-project-override-global)
      const globalDir = join(sb.dir, "layers-global");
      const projectRoot = join(sb.dir, "layers-project");
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(join(projectRoot, ".claude", "loadout"), { recursive: true });
      const mkIdx = (summary: string) =>
        JSON.stringify({
          version: "1.0.0",
          generated: new Date().toISOString(),
          entries: [
            {
              id: "shared-policy",
              path: "policy.md",
              keywords: ["policy"],
              patterns: [],
              priority: "domain",
              summary,
              triggers: { task: true, plan: true, edit: false },
              tokens_est: 50,
              lines: 5,
            },
          ],
          budget: { always_loaded_est: 0, on_demand_total_est: 50, avg_task_load_est: 50, avg_task_load_observed: null },
        });
      writeFileSync(join(globalDir, "index.json"), mkIdx("Global policy"), "utf-8");
      writeFileSync(join(projectRoot, ".claude", "loadout", "index.json"), mkIdx("Project policy"), "utf-8");

      const resolvedOut = JSON.parse(
        await captureAsync(["resolve", "--global", globalDir, "--project", projectRoot, "--json"]),
      ) as { entries: Array<{ id: string; source: string }> };
      assert.equal(resolvedOut.entries[0]?.source, "global");

      const explainDefault = JSON.parse(
        await captureAsync(["explain", "shared-policy", "--global", globalDir, "--project", projectRoot, "--json"]),
      ) as { finalLayer: string; blockedLayers?: string[] };
      assert.equal(explainDefault.finalLayer, "global");
      assert.deepEqual(explainDefault.blockedLayers, ["project"]);

      const explainOptIn = JSON.parse(
        await captureAsync([
          "explain",
          "shared-policy",
          "--global",
          globalDir,
          "--project",
          projectRoot,
          "--allow-project-override-global",
          "--json",
        ]),
      ) as { finalLayer: string; blockedLayers?: string[] };
      assert.equal(explainOptIn.finalLayer, "project");
      assert.equal(explainOptIn.blockedLayers, undefined);

      assert.equal(JSON.parse(await captureAsync(["validate", sb.indexPath, "--json"])).valid, true);
      assert.equal(typeof JSON.parse(await captureAsync(["budget", sb.indexPath, "--json"])).totalTokens, "number");
      assert.ok(Array.isArray(JSON.parse(await captureAsync(["overlaps", sb.indexPath, "--json"]))));
      assert.ok(Array.isArray(JSON.parse(await captureAsync(["dead", sb.indexPath, sb.usagePath, "--json"]))));
      assert.ok(Array.isArray(JSON.parse(await captureAsync(["usage", sb.usagePath, "--json"]))));

      // doctor + report + refresh (--dry-run)
      const doctorOut = JSON.parse(
        await captureAsync([
          "doctor",
          "--store",
          sb.storeDir,
          "--index",
          sb.indexPath,
          "--settings",
          sb.settingsPath,
          "--usage",
          sb.usagePath,
          "--json",
        ]),
      ) as { checks: unknown[] };
      assert.ok(Array.isArray(doctorOut.checks) && doctorOut.checks.length > 0);
      process.exitCode = 0;

      const reportOut = JSON.parse(
        await captureAsync(["report", "--index", sb.indexPath, "--jsonl", sb.usagePath, "--json"]),
      ) as { ok: boolean };
      assert.equal(reportOut.ok, true);

      const reportMissing = JSON.parse(
        await captureAsync(["report", "--index", join(sb.dir, "missing.json"), "--jsonl", sb.usagePath, "--json"]),
      ) as { ok: boolean };
      assert.equal(reportMissing.ok, false);
      assert.equal(process.exitCode, 2);
      process.exitCode = 0;

      const refreshDest = join(sb.dir, "refresh-out.json");
      await captureAsync(["refresh", "--store", sb.storeDir, "--dest", refreshDest, "--dry-run"]);
      assert.equal(existsSync(refreshDest), false);

      // hook session-start (normal + --user-prompt-submit) and hook post-write via bundled binary
      const ssRes = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "session-start", "--store", sb.storeDir, "--json"],
        { input: "{}", encoding: "utf-8" },
      );
      assert.equal(ssRes.status, 0, ssRes.stderr);
      assert.equal(typeof JSON.parse(ssRes.stdout).output, "string");

      const upsRes = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "session-start", "--store", sb.storeDir, "--user-prompt-submit", "--json"],
        { input: "{}", encoding: "utf-8" },
      );
      assert.equal(upsRes.status, 0, upsRes.stderr);
      assert.equal(typeof JSON.parse(upsRes.stdout).output, "string");

      // hook post-write: outside-store fast exit 0 + corrupt-index fail-closed exit 2
      const pwProj = join(sb.dir, "pw-proj");
      mkdirSync(join(pwProj, ".claude", "loadout"), { recursive: true });
      const outsideRes = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "post-write", "--project", pwProj, "--file", join(sb.dir, "unrelated.md")],
        { input: "{}", encoding: "utf-8" },
      );
      assert.equal(outsideRes.status, 0, outsideRes.stderr);

      writeFileSync(join(pwProj, ".claude", "loadout", "index.json"), "{ corrupt", "utf-8");
      const corruptRes = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "post-write", "--project", pwProj, "--file", join(pwProj, "memory", "x.md")],
        { input: "{}", encoding: "utf-8" },
      );
      assert.equal(corruptRes.status, 2, `expected fail-closed exit 2 on corrupt index, got ${corruptRes.status}`);
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
      sb.cleanup();
    }
  });

  it("52f4bf12: dispatchAsync and shipped dist/loadout-os.js cover hook fast paths, matched-store post-write, pre-tool enforcement, session-start/pre-compact, and hook test", async () => {
    const root = mkdtempSync(join(tmpdir(), "lo-bin-hooks-"));
    const origLog = console.log;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    const origExitCode = process.exitCode;

    const runInProc = async (
      args: string[],
      stdin?: string,
    ): Promise<{ logs: string; stdout: string; stderr: string; exitCode: number | string | undefined }> => {
      const logLines: string[] = [];
      let stdoutBuf = "";
      let stderrBuf = "";
      process.exitCode = 0;
      console.log = (...a: unknown[]) => logLines.push(a.join(" "));
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : String(chunk);
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrBuf += Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : String(chunk);
        return true;
      }) as typeof process.stderr.write;
      try {
        await dispatchAsync(args, stdin !== undefined ? { stdin } : undefined);
      } finally {
        console.log = origLog;
        process.stdout.write = origStdoutWrite;
        process.stderr.write = origStderrWrite;
      }
      return { logs: logLines.join("\n"), stdout: stdoutBuf, stderr: stderrBuf, exitCode: process.exitCode };
    };

    try {
      const logPath = join(root, "decisions.jsonl");
      const profilesPath = join(root, "profiles.json");
      const proj = join(root, "proj");
      const store = join(proj, "memory");
      mkdirSync(store, { recursive: true });
      const storePosix = store.replaceAll("\\", "/");
      writeFileSync(
        profilesPath,
        JSON.stringify({
          profiles: { [proj]: { profile: "docs", store: storePosix } },
          rules: { "memory-shell-write": { action: { docs: "block", default: "block" } } },
        }),
        "utf-8",
      );

      // 1. hook pre-tool via dispatchAsync: read-only tool, read-only Bash, invalid payloads, invalid mode, and enforced block
      const roTool = await runInProc(
        ["hook", "pre-tool", "--log", logPath, "--profiles", profilesPath],
        JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" } }),
      );
      assert.equal(roTool.exitCode, 0);
      assert.equal(roTool.stdout, "");
      assert.equal(existsSync(logPath), false);

      const roBash = await runInProc(
        ["hook", "pre-tool", "--log", logPath, "--profiles", profilesPath],
        JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
      );
      assert.equal(roBash.exitCode, 0);
      assert.equal(existsSync(logPath), false);

      // Malformed / edge-case stdin payloads fall through to runPreTool (error_open, exit 0)
      for (const badStdin of ["", "{not-json", "[]", "{}", JSON.stringify({ tool_name: "Bash", tool_input: [] })]) {
        const res = await runInProc(["hook", "pre-tool", "--log", logPath, "--profiles", profilesPath], badStdin);
        assert.equal(res.exitCode, 0);
      }
      assert.ok(existsSync(logPath));

      // Invalid --mode falls through to runPreTool
      const badMode = await runInProc(
        ["hook", "pre-tool", "--mode", "bogus", "--log", logPath, "--profiles", profilesPath],
        JSON.stringify({ tool_name: "Read", tool_input: {} }),
      );
      assert.equal(badMode.exitCode, 0);

      // Enforced block rule -> exitCode 2 + stderr message (in-process AND bundled binary)
      const blockPayload = JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: `printf test > '${storePosix}/BOARD.md'` },
        cwd: proj,
      });
      const blockedInProc = await runInProc(
        ["hook", "pre-tool", "--mode", "enforce", "--log", logPath, "--profiles", profilesPath],
        blockPayload,
      );
      assert.equal(blockedInProc.exitCode, 2);
      assert.ok(blockedInProc.stderr.length > 0);

      const blockedBin = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "pre-tool", "--mode", "enforce", "--log", logPath, "--profiles", profilesPath],
        { input: blockPayload, encoding: "utf-8", env: { ...process.env, NODE_TEST_CONTEXT: "" } },
      );
      assert.equal(blockedBin.status, 2);
      assert.ok(blockedBin.stderr.length > 0);

      // 2. hook post-write via dispatchAsync AND bundled binary: outside-store, matched-store clean refresh, validation failure, corrupt index
      const boardPath = join(store, "BOARD.md");
      writeFileSync(
        boardPath,
        "---\nname: board\ndescription: Project board\npriority: core\nmetadata:\n  loadout_inject: session-start\n---\n# Board\n- Ready\n",
        "utf-8",
      );
      writeFileSync(join(store, "MEMORY.md"), "# Memory\n- [Board](BOARD.md) — Project board\n", "utf-8");
      runRefresh({ store, project: proj });

      // Outside-store early exit
      const outsidePw = await runInProc(
        ["hook", "post-write", "--project", proj, "--file", join(proj, "src", "app.ts")],
        "{}",
      );
      assert.equal(outsidePw.exitCode, 0);

      // Matched-store clean edit -> refreshes project index via bin.ts -> hook.js
      const topicB = join(store, "topic-b.md");
      writeFileSync(topicB, "---\nname: Topic B\ndescription: Second topic\n---\n# Topic B\n", "utf-8");
      writeFileSync(
        join(store, "MEMORY.md"),
        "# Memory\n- [Board](BOARD.md) — Project board\n- [Topic B](topic-b.md) — Second topic\n",
        "utf-8",
      );
      const matchedPw = await runInProc(
        ["hook", "post-write", "--project", proj, "--file", topicB],
        "{}",
      );
      assert.equal(matchedPw.exitCode, 0, matchedPw.stderr);
      const idxAfter = JSON.parse(readFileSync(projectDest(proj), "utf-8")) as { entries: Array<{ id: string }> };
      assert.ok(idxAfter.entries.some((e) => e.id === "topic-b"));

      // Matched-store clean edit via shipped dist/loadout-os.js binary
      const matchedBin = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "post-write", "--project", proj, "--file", topicB],
        { input: "{}", encoding: "utf-8" },
      );
      assert.equal(matchedBin.status, 0, matchedBin.stderr);

      // Matched-store validation error (broken link) -> exitCode 2 + stderr (in-process AND bundled binary)
      writeFileSync(
        join(store, "MEMORY.md"),
        "# Memory\n- [Broken](does-not-exist.md) — Missing file\n",
        "utf-8",
      );
      const invalidPw = await runInProc(
        ["hook", "post-write", "--project", proj, "--file", topicB],
        "{}",
      );
      assert.equal(invalidPw.exitCode, 2);
      assert.match(invalidPw.stderr, /\[loadout-os post-write\]/);

      const invalidBin = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "post-write", "--project", proj, "--file", topicB],
        { input: "{}", encoding: "utf-8" },
      );
      assert.equal(invalidBin.status, 2);
      assert.match(invalidBin.stderr, /\[loadout-os post-write\]/);

      // Restore valid MEMORY.md and test corrupt index fail-closed via dispatchAsync
      writeFileSync(
        join(store, "MEMORY.md"),
        "# Memory\n- [Board](BOARD.md) — Project board\n- [Topic B](topic-b.md) — Second topic\n",
        "utf-8",
      );
      for (const f of readdirSync(dirname(projectDest(proj)))) {
        if (f.endsWith(".bak")) rmSync(join(dirname(projectDest(proj)), f), { force: true });
      }
      writeFileSync(projectDest(proj), "{ corrupt", "utf-8");
      const corruptPw = await runInProc(
        ["hook", "post-write", "--project", proj, "--file", topicB],
        "{}",
      );
      assert.equal(corruptPw.exitCode, 2);
      assert.match(corruptPw.stderr, /\[loadout-os post-write\]/);

      // Restore valid project index for session-start / pre-compact tests
      runRefresh({ store, project: proj });

      // 3. hook session-start & pre-compact via dispatchAsync (text, --json, --user-prompt-submit, stdin prompt payload)
      const ssText = await runInProc(["hook", "session-start", "--project", proj], "{}");
      assert.equal(ssText.exitCode, 0);
      assert.ok(ssText.stdout.includes("BOARD.md"));

      const ssJson = await runInProc(["hook", "session-start", "--project", proj, "--json"], "{}");
      assert.equal(ssJson.exitCode, 0);
      assert.equal(JSON.parse(ssJson.logs).injectedFiles.length, 1);

      const upsFast = await runInProc(
        ["hook", "session-start", "--project", proj, "--user-prompt-submit", "--json"],
        "{}",
      );
      assert.equal(upsFast.exitCode, 0);
      assert.deepEqual(JSON.parse(upsFast.logs).injectedFiles, []);

      const upsFromStdin = await runInProc(
        ["hook", "session-start", "--json"],
        JSON.stringify({ prompt: "hello", cwd: proj }),
      );
      assert.equal(upsFromStdin.exitCode, 0);
      assert.equal(JSON.parse(upsFromStdin.logs).injectedFiles.length, 1);

      const pcRes = await runInProc(["hook", "pre-compact", "--project", proj, "--json"], "{}");
      assert.equal(pcRes.exitCode, 0);

      // 4. hook test via dispatchAsync AND bundled binary (absent hook -> exitCode 1; help dispatch)
      const absentHookJson = await runInProc(["hook", "test", "--repo-root", root, "--json"]);
      assert.equal(absentHookJson.exitCode, 1);
      assert.equal(JSON.parse(absentHookJson.logs).ran, false);

      const absentHookText = await runInProc(["hook", "test", "--repo-root", root]);
      assert.equal(absentHookText.exitCode, 1);

      const absentHookBin = spawnSync(
        process.execPath,
        [BUNDLED_BIN, "hook", "test", "--repo-root", root, "--json"],
        { encoding: "utf-8" },
      );
      assert.equal(absentHookBin.status, 1);
      assert.equal(JSON.parse(absentHookBin.stdout).ran, false);

      // Help interception branch in dispatchAsync
      const helpRes = await runInProc(["hook", "pre-tool", "--help"]);
      assert.equal(helpRes.exitCode, 0);
      assert.ok(helpRes.logs.includes("pre-tool"));
    } finally {
      console.log = origLog;
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
      process.exitCode = origExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
