#!/usr/bin/env node

/**
 * loadout-os — synchronous library dispatcher adapter over `router.ts` (2a8ea15e, 73e0a285).
 *
 * Preserves the synchronous `dispatch(args)` SDK contract while sharing 100% of
 * command resolution, flag validation, help text, and canonical symlink entrypoint
 * checking with the shipped lazy-loading `bin.ts` binary.
 */

import { resolve } from "node:path";

import { RED, RESET, log } from "./console.js";
import {
  resolveCliAction,
  parseSessionStartStdin,
  getVersion,
  topLevelHelp,
  isCanonicalEntrypoint,
  handleEntrypointError,
  assertNeverAction,
  type CliAction,
  type DoctorAction,
} from "./router.js";

import {
  memoriesIndex,
  memoriesValidate,
  memoriesStats,
  memoriesHealth,
  memoriesSyncSummaries,
  memoriesPlace,
  memoriesMove,
  memoriesSplit,
  rulesAnalyze,
  rulesValidate,
  rulesStats,
  rulesSplit,
  kernelResolve,
  kernelExplain,
  kernelUsage,
  kernelDead,
  kernelOverlaps,
  kernelBudget,
  kernelValidate,
} from "./commands.js";

import { runDoctor, printDoctor, defaultDoctorPaths, type DoctorPaths } from "./doctor.js";
import { buildReport, printReport } from "./report.js";
import {
  runHookTest,
  printHookTest,
  defaultHookPath,
  runSessionStart,
  runPostWrite,
  writeUtf8Stdout,
  readHookStdin,
} from "./hook.js";
import { runPreTool } from "./pretool.js";
import { dispatchRefresh } from "./refresh.js";
import { interceptHelp } from "./help.js";

export { getVersion, topLevelHelp };

function applyDoctorOverrides(paths: DoctorPaths, action: DoctorAction): void {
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

/**
 * Pure dispatcher: routes argv (minus node/script) via `resolveCliAction`.
 * Exported so SDK callers and tests can drive routing without spawning a process.
 * Returns a Promise only for async subcommands (`rules split`).
 */
export function dispatch(args: string[]): void | Promise<void> {
  const action: CliAction = resolveCliAction(args);

  switch (action.kind) {
    case "print":
      log(action.text);
      return;

    case "help":
      interceptHelp(action.key, action.args);
      return;

    case "memories": {
      const sub = action.sub;
      switch (sub) {
        case "index":
          return memoriesIndex(action.args);
        case "validate":
          return memoriesValidate(action.args);
        case "stats":
          return memoriesStats(action.args);
        case "health":
          return memoriesHealth(action.args);
        case "sync-summaries":
          return memoriesSyncSummaries(action.args);
        case "place":
          return memoriesPlace(action.args);
        case "move":
          return memoriesMove(action.args);
        case "split":
          return memoriesSplit(action.args);
        default:
          return assertNeverAction(sub);
      }
    }

    case "rules": {
      const sub = action.sub;
      switch (sub) {
        case "analyze":
          return rulesAnalyze(action.args);
        case "validate":
          return rulesValidate(action.args);
        case "stats":
          return rulesStats(action.args);
        case "split":
          return rulesSplit(action.args);
        default:
          return assertNeverAction(sub);
      }
    }

    case "doctor": {
      const paths = defaultDoctorPaths(resolve(action.repoRoot));
      applyDoctorOverrides(paths, action);
      const result = runDoctor(paths);
      if (action.json) {
        log(JSON.stringify(result, null, 2));
      } else {
        printDoctor(result, paths);
      }
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }

    case "report": {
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
      if (!result.ok) {
        process.exitCode = 2;
      }
      return;
    }

    case "hook-test": {
      const result = runHookTest({
        prompt: action.prompt,
        hookPath: defaultHookPath(resolve(action.repoRoot)),
      });
      if (action.json) {
        log(JSON.stringify(result, null, 2));
      } else {
        printHookTest(action.prompt || "(default sample prompt)", result);
      }
      if (!result.ran) {
        process.exitCode = 1;
      }
      return;
    }

    case "hook-session-start": {
      const stdinRaw = readHookStdin();
      const { payloadCwd, isPromptSubmitPayload } = parseSessionStartStdin(stdinRaw);
      const res = runSessionStart({
        project: action.project,
        store: action.store,
        profilesPath: action.profilesPath,
        cwd: payloadCwd,
        userPromptSubmit: action.userPromptSubmitFlag || isPromptSubmitPayload,
        preCompact: action.preCompact,
        maxLines: action.maxLines,
        maxBytes: action.maxBytes,
        staleAfterMin: action.staleAfterMin,
      });
      if (action.json) {
        log(JSON.stringify(res, null, 2));
      } else if (res.output) {
        writeUtf8Stdout(res.output);
      }
      return;
    }

    case "hook-post-write": {
      const stdinRaw = readHookStdin();
      const res = runPostWrite({
        project: action.project,
        store: action.store,
        profilesPath: action.profilesPath,
        filePath: action.filePath,
        stdinJson: stdinRaw,
        fixSummaries: action.fixSummaries,
        snapshotRepo: action.snapshotRepo,
        mirrorRepo: action.mirrorRepo,
        gitTimeoutMs: action.gitTimeoutMs,
      });
      if (res.exitCode !== 0) {
        if (res.stderr) {
          process.stderr.write(Buffer.from(res.stderr, "utf-8"));
        }
        process.exitCode = 2;
      }
      return;
    }

    case "hook-pre-tool": {
      const stdinRaw = readHookStdin();
      const res = runPreTool({
        stdinJson: stdinRaw,
        mode: action.mode,
        profilesPath: action.profilesPath,
        logPath: action.logPath,
        timeoutMs: action.timeoutMs,
        nowMs: action.nowMs,
      });
      if (res.stdout) {
        writeUtf8Stdout(res.stdout);
      }
      if (res.stderr) {
        process.stderr.write(Buffer.from(res.stderr, "utf-8"));
      }
      if (res.exitCode !== 0) {
        process.exitCode = res.exitCode;
      }
      return;
    }

    case "refresh":
      return dispatchRefresh(action.args);

    case "kernel": {
      const verb = action.verb;
      switch (verb) {
        case "resolve":
          return kernelResolve(action.args);
        case "explain":
          return kernelExplain(action.args);
        case "usage":
          return kernelUsage(action.args);
        case "dead":
          return kernelDead(action.args);
        case "overlaps":
          return kernelOverlaps(action.args);
        case "budget":
          return kernelBudget(action.args);
        case "validate":
          return kernelValidate(action.args);
        default:
          return assertNeverAction(verb);
      }
    }

    default:
      return assertNeverAction(action);
  }
}

if (isCanonicalEntrypoint(import.meta.url)) {
  try {
    const result = dispatch(process.argv.slice(2));
    if (result) {
      result.catch(handleEntrypointError);
    }
  } catch (err) {
    handleEntrypointError(err);
  }
}
