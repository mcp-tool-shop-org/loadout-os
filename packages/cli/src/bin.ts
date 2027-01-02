#!/usr/bin/env node

/**
 * Lightweight lazy-loading CLI entrypoint for the bundled `loadout-os` binary
 * (c2947425, 2a8ea15e, 73e0a285, cd576105, b741ab02).
 *
 * Delegates all command parsing, flag validation, and help text to `router.ts`,
 * then dynamically imports ONLY the required chunk per command namespace so
 * hook hot paths (`hook pre-tool`, `hook post-write`, `hook session-start --user-prompt-submit`)
 * stay fast without loading unrelated command modules or rule engines.
 */

import { resolve } from "node:path";

import { RED, RESET, log } from "./console.js";
import { READ_ONLY_TOOLS } from "./pretool-constants.js";
import {
  resolveCliAction,
  parseSessionStartStdin,
  readStdinFast,
  writeUtf8,
  isCanonicalEntrypoint,
  handleEntrypointError,
  assertNeverAction,
  type CliAction,
  type DoctorAction,
  type HookPreToolAction,
} from "./router.js";

/**
 * Zero-heavy-import check for read-only `PreToolUse` pass-through before loading
 * `pretool.js` / `pretool-rules.js` (cd576105). Returns `true` iff the call
 * passed through cleanly and needs no further evaluation.
 */
async function tryPreToolReadOnlyFastPath(
  stdinRaw: string,
  action: HookPreToolAction,
): Promise<boolean> {
  const rawMode = (action.mode ?? "enforce").trim().toLowerCase();
  if (rawMode !== "enforce" && rawMode !== "log-only") {
    // Let runPreTool log `error_open` for invalid modes.
    return false;
  }
  if (!stdinRaw || !stdinRaw.trim()) {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinRaw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }

  const rec = parsed as Record<string, unknown>;
  if (typeof rec.tool_name !== "string" || !rec.tool_name.trim()) {
    return false;
  }
  const toolInput =
    rec.tool_input === undefined || rec.tool_input === null ? {} : rec.tool_input;
  if (typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return false;
  }

  const toolName = rec.tool_name.trim();
  // 1. Read-only non-Bash tools: zero dynamic imports, zero disk I/O
  if (READ_ONLY_TOOLS.has(toolName)) {
    return true;
  }

  // 2. Read-only Bash commands: load ONLY the lightweight `pretool-fast` chunk
  if (toolName === "Bash") {
    const rawCmd =
      typeof (toolInput as Record<string, unknown>).command === "string"
        ? ((toolInput as Record<string, unknown>).command as string)
        : "";
    try {
      const { parseBashCommand, isBashCommandReadOnly } = await import("./pretool-fast.js");
      if (isBashCommandReadOnly(parseBashCommand(rawCmd))) {
        return true;
      }
    } catch {
      // Parser failure must fall through to runPreTool so error_open is logged
      return false;
    }
  }

  return false;
}

function applyDoctorOverrides(
  paths: import("./doctor.js").DoctorPaths,
  action: DoctorAction,
): void {
  if (action.store) paths.store = resolve(action.store);
  if (action.index) paths.index = resolve(action.index);
  if (action.settings) paths.settings = resolve(action.settings);
  if (action.usage) paths.usage = resolve(action.usage);
  if (action.skills) paths.skillsDir = resolve(action.skills);
  if (action.projectIndex) paths.extraIndexes = [resolve(action.projectIndex)];
  if (action.profiles !== undefined) {
    paths.profilesPath = action.profiles.trim() ? resolve(action.profiles) : undefined;
  }
  if (action.memoryWarnBytes !== undefined) {
    paths.memoryWarnBytes = action.memoryWarnBytes;
  }
  if (action.subindexWarnEntries !== undefined) {
    paths.subindexWarnEntries = action.subindexWarnEntries;
  }
}

export interface DispatchAsyncOptions {
  /** Optional stdin override for in-process testing of hook subcommands. */
  stdin?: string;
}

export async function dispatchAsync(
  args: string[],
  opts?: DispatchAsyncOptions,
): Promise<void> {
  const action: CliAction = resolveCliAction(args);

  switch (action.kind) {
    case "print":
      log(action.text);
      return;

    case "help": {
      const { interceptHelp } = await import("./help.js");
      if (interceptHelp(action.key, action.args)) return;
      // Fallback when a flag-less help key wasn't registered (preserve unknown-cmd parity)
      return;
    }

    case "hook-pre-tool": {
      const stdinRaw = opts?.stdin ?? readStdinFast();
      if (await tryPreToolReadOnlyFastPath(stdinRaw, action)) {
        return;
      }

      const { runPreTool } = await import("./pretool.js");
      const res = runPreTool({
        stdinJson: stdinRaw,
        mode: action.mode,
        profilesPath: action.profilesPath,
        logPath: action.logPath,
        timeoutMs: action.timeoutMs,
        nowMs: action.nowMs,
      });

      if (res.stdout) writeUtf8(res.stdout);
      if (res.stderr) process.stderr.write(Buffer.from(res.stderr, "utf-8"));
      if (res.exitCode !== 0) process.exitCode = res.exitCode;
      return;
    }

    case "hook-post-write": {
      const stdinRaw = opts?.stdin ?? readStdinFast();
      const postOpts = {
        project: action.project,
        store: action.store,
        profilesPath: action.profilesPath,
        filePath: action.filePath,
        stdinJson: stdinRaw,
        fixSummaries: action.fixSummaries,
        snapshotRepo: action.snapshotRepo,
        mirrorRepo: action.mirrorRepo,
        gitTimeoutMs: action.gitTimeoutMs,
      };

      // Fast outside-store early exit & corrupt-index fail-closed (never loads refresh.ts)
      const { resolvePostWriteContext } = await import("./hook-fast.js");
      const ctx = resolvePostWriteContext(postOpts);
      if (ctx.indexError) {
        process.stderr.write(Buffer.from(`[loadout-os post-write] ${ctx.indexError}\n`, "utf-8"));
        process.exitCode = 2;
        return;
      }
      if (!ctx.matchedStore || !ctx.storeDir) {
        return;
      }

      // Pass pre-resolved context so resolvePostWriteContext runs only ONCE (2a8ea15e)
      const { runPostWrite } = await import("./hook.js");
      const res = runPostWrite(postOpts, ctx);
      if (res.exitCode !== 0) {
        if (res.stderr) process.stderr.write(Buffer.from(res.stderr, "utf-8"));
        process.exitCode = 2;
      }
      return;
    }

    case "hook-session-start": {
      const stdinRaw = opts?.stdin ?? readStdinFast();
      const { payloadCwd, isPromptSubmitPayload } = parseSessionStartStdin(stdinRaw);
      const userPromptSubmit = action.userPromptSubmitFlag || isPromptSubmitPayload;
      const ssOpts = {
        project: action.project,
        store: action.store,
        profilesPath: action.profilesPath,
        cwd: payloadCwd,
        userPromptSubmit,
        preCompact: action.preCompact,
        maxLines: action.maxLines,
        maxBytes: action.maxBytes,
        staleAfterMin: action.staleAfterMin,
      };

      const res = userPromptSubmit
        ? (await import("./hook-fast.js")).runUserPromptSubmitFast(ssOpts)
        : (await import("./hook.js")).runSessionStart(ssOpts);

      if (action.json) {
        log(JSON.stringify(res, null, 2));
      } else if (res.output) {
        writeUtf8(res.output);
      }
      return;
    }

    case "hook-test": {
      const { runHookTest, printHookTest, defaultHookPath } = await import("./hook.js");
      const result = runHookTest({
        prompt: action.prompt,
        hookPath: defaultHookPath(resolve(action.repoRoot)),
      });
      if (action.json) {
        log(JSON.stringify(result, null, 2));
      } else {
        printHookTest(action.prompt || "(default sample prompt)", result);
      }
      if (!result.ran) process.exitCode = 1;
      return;
    }

    case "memories": {
      const cmds = await import("./commands.js");
      const sub = action.sub;
      switch (sub) {
        case "index":
          return cmds.memoriesIndex(action.args);
        case "validate":
          return cmds.memoriesValidate(action.args);
        case "stats":
          return cmds.memoriesStats(action.args);
        case "health":
          return cmds.memoriesHealth(action.args);
        case "sync-summaries":
          return cmds.memoriesSyncSummaries(action.args);
        case "place":
          return cmds.memoriesPlace(action.args);
        case "move":
          return cmds.memoriesMove(action.args);
        case "split":
          return cmds.memoriesSplit(action.args);
        default:
          return assertNeverAction(sub);
      }
    }

    case "rules": {
      const cmds = await import("./commands.js");
      const sub = action.sub;
      switch (sub) {
        case "analyze":
          return cmds.rulesAnalyze(action.args);
        case "validate":
          return cmds.rulesValidate(action.args);
        case "stats":
          return cmds.rulesStats(action.args);
        case "split":
          return cmds.rulesSplit(action.args);
        default:
          return assertNeverAction(sub);
      }
    }

    case "doctor": {
      const { runDoctor, printDoctor, defaultDoctorPaths } = await import("./doctor.js");
      const paths = defaultDoctorPaths(resolve(action.repoRoot));
      applyDoctorOverrides(paths, action);
      const result = runDoctor(paths);
      if (action.json) log(JSON.stringify(result, null, 2));
      else printDoctor(result, paths);
      if (!result.ok) process.exitCode = 1;
      return;
    }

    case "report": {
      const { buildReport, printReport } = await import("./report.js");
      const result = buildReport(action.indexPath, action.usagePath);
      if (action.json) {
        log(JSON.stringify(result, null, 2));
      } else if (!result.ok && result.error) {
        log();
        log(`  ${RED}✗ [${result.error.code}]${RESET} ${result.error.message}`);
        log();
      } else {
        printReport(result);
      }
      if (!result.ok) process.exitCode = 2;
      return;
    }

    case "refresh": {
      const { dispatchRefresh } = await import("./refresh.js");
      return dispatchRefresh(action.args);
    }

    case "kernel": {
      const cmds = await import("./commands.js");
      const verb = action.verb;
      switch (verb) {
        case "resolve":
          return cmds.kernelResolve(action.args);
        case "explain":
          return cmds.kernelExplain(action.args);
        case "usage":
          return cmds.kernelUsage(action.args);
        case "dead":
          return cmds.kernelDead(action.args);
        case "overlaps":
          return cmds.kernelOverlaps(action.args);
        case "budget":
          return cmds.kernelBudget(action.args);
        case "validate":
          return cmds.kernelValidate(action.args);
        default:
          return assertNeverAction(verb);
      }
    }

    default:
      return assertNeverAction(action);
  }
}

if (isCanonicalEntrypoint(import.meta.url)) {
  dispatchAsync(process.argv.slice(2)).catch(handleEntrypointError);
}
