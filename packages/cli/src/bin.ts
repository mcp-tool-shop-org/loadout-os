#!/usr/bin/env node

/**
 * Lightweight lazy-loading CLI entrypoint for the bundled `loadout-os` binary (c2947425).
 *
 * Uses dynamic `import()` for every command namespace so hook hot paths
 * (`hook pre-tool`, `hook post-write`, `hook session-start --user-prompt-submit`)
 * load ONLY their required split chunk and avoid parsing `commands`, `doctor`,
 * `report`, `refresh`, `@mcptoolshop/claude-memories`, or `@mcptoolshop/claude-rules`.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

import {
  BOLD,
  DIM,
  RESET,
  RED,
  log,
  hasFlag,
  flagValue,
  CliError,
} from "./console.js";

function readStdinFast(): string {
  try {
    if (process.stdin.isTTY || process.env.NODE_TEST_CONTEXT === "child-v8") return "";
    return readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

function writeUtf8(text: string): void {
  if (!text) return;
  process.stdout.write(Buffer.from(text, "utf-8"));
}

function wantsHelpFlag(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

function getVersionFast(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf-8"));
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function topLevelHelpFast(): string {
  return `
${BOLD}loadout-os${RESET} v${getVersionFast()} — unified Knowledge OS CLI

${BOLD}Namespaces (wrapped library surfaces):${RESET}
  loadout-os memories <index|validate|stats|health|sync-summaries|place|move|split> <MEMORY.md>
  loadout-os rules    <analyze|validate|stats|split> [CLAUDE.md]

${BOLD}Flat verbs (knowledge router / kernel):${RESET}
  loadout-os resolve                 Resolve layered loadouts (global → org → project → session)
  loadout-os explain <entry-id>      Explain how an entry resolved across layers
  loadout-os usage <jsonl>           Usage summary from the event log
  loadout-os dead <index> <jsonl>    Entries never loaded
  loadout-os overlaps <index>        Keyword routing ambiguities
  loadout-os budget <index> [jsonl]  Token budget breakdown
  loadout-os validate <index>        Validate index STRUCTURE (kernel)

${BOLD}Rituals:${RESET}
  loadout-os doctor [--json]                       Read-only health screen
  loadout-os report [--index <p>] [--jsonl <p>]    Observability over usage.jsonl
  loadout-os hook test [--prompt "<text>"]         Drive the runtime hook on a sample prompt
  loadout-os hook session-start [--project <r>]    SessionStart board injection & stale warning
  loadout-os hook pre-compact [--project <r>]      PreCompact board staleness check
  loadout-os hook post-write [--project <r>]       PostToolUse Write/Edit validator & project refresh
  loadout-os hook pre-tool [--mode enforce|log-only] PreToolUse Layer A/B guard & decision logger
  loadout-os refresh [--store <d>] [--dest <p>] [--project <r>] [--dry-run]   Index Freshness Ritual

${BOLD}Options:${RESET}
  --json       Machine-readable output (doctor/report/most verbs)
  --help       Show this help (or per-namespace: 'loadout-os memories --help')
  --version    Show version

${BOLD}Examples:${RESET}
  loadout-os memories validate ~/.claude/projects/my-project/memory/MEMORY.md
  loadout-os rules analyze .claude/CLAUDE.md
  loadout-os validate ~/.ai-loadout/index.json
  loadout-os doctor
  loadout-os report --json
  loadout-os hook test --prompt "scaffold a new game"
`;
}

function memoriesHelpFast(): string {
  return `
${BOLD}loadout-os memories${RESET} — wraps @mcptoolshop/claude-memories

  loadout-os memories index <MEMORY.md> [--id-source title|name] [--lazy] [--json]
  loadout-os memories validate <MEMORY.md> [--id-source title|name] [--max-lines <n>] [--max-bytes <n>] [--json]
  loadout-os memories stats <MEMORY.md> [--id-source title|name] [--json]
  loadout-os memories health [path] [--json]
  loadout-os memories sync-summaries <MEMORY.md> [--fix] [--json]
  loadout-os memories place <topic.md> <index> [--store <dir>] [--into <index>] [--json]
  loadout-os memories move <topic.md> <index> [--store <dir>] [--into <index>] [--json]
  loadout-os memories split [<MEMORY.md>] --by <rules.json> [--store <dir>] [--dry-run] [--json]
`;
}

function rulesHelpFast(): string {
  return `
${BOLD}loadout-os rules${RESET} — wraps @mcptoolshop/claude-rules

  loadout-os rules analyze <CLAUDE.md> [--rules-dir <dir>] [--json]
  loadout-os rules validate [--rules-dir <dir>] [--lazy] [--repo-root <dir>] [--json]
  loadout-os rules stats <CLAUDE.md> [--rules-dir <dir>] [--json]
  loadout-os rules split [CLAUDE.md] [--yes] [--dry-run]   (interactive — passes through to claude-rules)
`;
}

async function maybeInterceptHelp(key: string, args: string[]): Promise<boolean> {
  if (!wantsHelpFlag(args)) return false;
  const { interceptHelp } = await import("./help.js");
  return interceptHelp(key, args);
}

async function dispatchHookAsync(args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub && (await maybeInterceptHelp(`hook ${sub}`, rest))) return;
  if (await maybeInterceptHelp("hook test", args)) return;

  switch (sub) {
    case "pre-tool": {
      const { runPreTool } = await import("./pretool.js");
      const stdinRaw = readStdinFast();
      const mode = flagValue(rest, "mode");
      const profilesPath = flagValue(rest, "profiles");
      const logPath = flagValue(rest, "log");
      const timeoutRaw = flagValue(rest, "timeout-ms");
      const nowRaw = flagValue(rest, "now");
      const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
      let nowMs: number | undefined;
      if (nowRaw !== undefined) {
        const parsedNum = Number(nowRaw);
        const parsedDate = Date.parse(nowRaw);
        nowMs = Number.isFinite(parsedNum)
          ? parsedNum
          : Number.isFinite(parsedDate)
            ? parsedDate
            : undefined;
      }

      const res = runPreTool({
        stdinJson: stdinRaw,
        mode,
        profilesPath,
        logPath,
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
        nowMs,
      });

      if (res.stdout) writeUtf8(res.stdout);
      if (res.stderr) process.stderr.write(Buffer.from(res.stderr, "utf-8"));
      if (res.exitCode !== 0) process.exitCode = res.exitCode;
      return;
    }

    case "post-write": {
      const stdinRaw = readStdinFast();
      const project = flagValue(rest, "project");
      const store = flagValue(rest, "store");
      const filePath = flagValue(rest, "file");
      const snapshotRepo = flagValue(rest, "snapshot-repo");
      const mirrorRepo = flagValue(rest, "mirror-repo");
      const timeoutRaw = flagValue(rest, "timeout-ms");
      const gitTimeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;

      const postOpts = {
        project,
        store,
        filePath,
        stdinJson: stdinRaw,
        fixSummaries: hasFlag(rest, "fix"),
        snapshotRepo,
        mirrorRepo,
        gitTimeoutMs: Number.isFinite(gitTimeoutMs) ? gitTimeoutMs : undefined,
      };

      // Fast outside-store early exit: never load `hook.ts` / `refresh.ts` / `claude-memories`
      const { resolvePostWriteContext } = await import("./hook-fast.js");
      const ctx = resolvePostWriteContext(postOpts);
      if (!ctx.matchedStore || !ctx.storeDir) {
        return;
      }

      const { runPostWrite } = await import("./hook.js");
      const res = runPostWrite(postOpts);
      if (res.exitCode !== 0) {
        if (res.stderr) process.stderr.write(Buffer.from(res.stderr, "utf-8"));
        process.exitCode = 2;
      }
      return;
    }

    case "session-start":
    case "pre-compact": {
      const stdinRaw = readStdinFast();
      let payloadCwd: string | undefined;
      let isPromptSubmitPayload = false;
      if (stdinRaw.trim()) {
        try {
          const parsed = JSON.parse(stdinRaw) as Record<string, unknown>;
          if (typeof parsed.cwd === "string" && parsed.cwd) {
            payloadCwd = parsed.cwd;
          }
          if (parsed.hook_event_name === "UserPromptSubmit") {
            isPromptSubmitPayload = true;
          }
        } catch {
          // ignore non-JSON stdin
        }
      }
      const project = flagValue(rest, "project");
      const store = flagValue(rest, "store");
      const maxLinesRaw = flagValue(rest, "max-lines");
      const maxBytesRaw = flagValue(rest, "max-bytes");
      const staleMinRaw = flagValue(rest, "stale-after-min");
      const maxLines = maxLinesRaw !== undefined ? Number(maxLinesRaw) : undefined;
      const maxBytes = maxBytesRaw !== undefined ? Number(maxBytesRaw) : undefined;
      const staleAfterMin = staleMinRaw !== undefined ? Number(staleMinRaw) : undefined;
      const userPromptSubmit = hasFlag(rest, "user-prompt-submit") || isPromptSubmitPayload;

      const ssOpts = {
        project,
        store,
        cwd: payloadCwd,
        userPromptSubmit,
        preCompact: sub === "pre-compact",
        maxLines: Number.isFinite(maxLines) ? maxLines : undefined,
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined,
        staleAfterMin: Number.isFinite(staleAfterMin) ? staleAfterMin : undefined,
      };

      // Slim UserPromptSubmit hot path: load only `hook-fast.ts` (zero `refresh.ts` import)
      let res;
      if (userPromptSubmit) {
        const { runUserPromptSubmitFast } = await import("./hook-fast.js");
        res = runUserPromptSubmitFast(ssOpts);
      } else {
        const { runSessionStart } = await import("./hook.js");
        res = runSessionStart(ssOpts);
      }

      if (hasFlag(rest, "json")) {
        log(JSON.stringify(res, null, 2));
      } else if (res.output) {
        writeUtf8(res.output);
      }
      return;
    }

    case "test": {
      const { runHookTest, printHookTest, defaultHookPath } = await import("./hook.js");
      const prompt = flagValue(rest, "prompt") ?? "";
      const repoRoot = flagValue(rest, "repo-root") ?? process.cwd();
      const result = runHookTest({
        prompt,
        hookPath: defaultHookPath(resolve(repoRoot)),
      });
      if (hasFlag(rest, "json")) {
        log(JSON.stringify(result, null, 2));
      } else {
        printHookTest(prompt || "(default sample prompt)", result);
      }
      if (!result.ran) process.exitCode = 1;
      return;
    }

    default:
      throw new CliError(
        "UNKNOWN_COMMAND",
        `Unknown hook subcommand: ${sub ?? "(none)"}`,
        "Expected one of: test, session-start, pre-compact, post-write, pre-tool.",
      );
  }
}

export async function dispatchAsync(args: string[]): Promise<void> {
  if (hasFlag(args, "version") && args[0] !== "memories" && args[0] !== "rules") {
    log(getVersionFast());
    return;
  }

  const firstIsCmd = args.length > 0 && !args[0].startsWith("-");
  if (args.length === 0 || (hasFlag(args, "help") && !firstIsCmd)) {
    log(topLevelHelpFast());
    return;
  }

  const cmd = args[0];
  const rest = args.slice(1);

  if (
    cmd !== "memories" &&
    cmd !== "rules" &&
    cmd !== "hook" &&
    (await maybeInterceptHelp(cmd, rest))
  ) {
    return;
  }

  switch (cmd) {
    case "hook":
      return dispatchHookAsync(rest);

    case "memories": {
      const firstIsSub = rest.length > 0 && !rest[0].startsWith("-");
      if (rest.length === 0 || (hasFlag(rest, "help") && !firstIsSub)) {
        log(memoriesHelpFast());
        return;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);
      if (await maybeInterceptHelp(`memories ${sub}`, subRest)) return;
      const cmds = await import("./commands.js");
      switch (sub) {
        case "index":
          return cmds.memoriesIndex(subRest);
        case "validate":
          return cmds.memoriesValidate(subRest);
        case "stats":
          return cmds.memoriesStats(subRest);
        case "health":
          return cmds.memoriesHealth(subRest);
        case "sync-summaries":
          return cmds.memoriesSyncSummaries(subRest);
        case "place":
          return cmds.memoriesPlace(subRest);
        case "move":
          return cmds.memoriesMove(subRest);
        case "split":
          return cmds.memoriesSplit(subRest);
        default:
          throw new CliError(
            "UNKNOWN_COMMAND",
            `Unknown memories subcommand: ${sub}`,
            "Expected one of: index, validate, stats, health, sync-summaries, place, move, split. Run 'loadout-os memories --help'.",
          );
      }
    }

    case "rules": {
      const firstIsSub = rest.length > 0 && !rest[0].startsWith("-");
      if (rest.length === 0 || (hasFlag(rest, "help") && !firstIsSub)) {
        log(rulesHelpFast());
        return;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);
      if (await maybeInterceptHelp(`rules ${sub}`, subRest)) return;
      const cmds = await import("./commands.js");
      switch (sub) {
        case "analyze":
          return cmds.rulesAnalyze(subRest);
        case "validate":
          return cmds.rulesValidate(subRest);
        case "stats":
          return cmds.rulesStats(subRest);
        case "split":
          return cmds.rulesSplit(subRest);
        default:
          throw new CliError(
            "UNKNOWN_COMMAND",
            `Unknown rules subcommand: ${sub}`,
            "Expected one of: analyze, validate, stats, split. Run 'loadout-os rules --help'.",
          );
      }
    }

    case "doctor": {
      const { runDoctor, printDoctor, defaultDoctorPaths } = await import("./doctor.js");
      const repoRoot = flagValue(rest, "repo-root") ?? process.cwd();
      const paths = defaultDoctorPaths(resolve(repoRoot));
      const store = flagValue(rest, "store");
      const index = flagValue(rest, "index");
      const settings = flagValue(rest, "settings");
      const usage = flagValue(rest, "usage");
      const skills = flagValue(rest, "skills");
      const projectIndex = flagValue(rest, "project-index");
      const profiles = flagValue(rest, "profiles");
      const memoryWarnBytesRaw = flagValue(rest, "memory-warn-bytes");
      const subindexWarnEntriesRaw = flagValue(rest, "subindex-warn-entries");
      if (store) paths.store = resolve(store);
      if (index) paths.index = resolve(index);
      if (settings) paths.settings = resolve(settings);
      if (usage) paths.usage = resolve(usage);
      if (skills) paths.skillsDir = resolve(skills);
      if (projectIndex) paths.extraIndexes = [resolve(projectIndex)];
      if (profiles !== undefined) {
        paths.profilesPath = profiles.trim() ? resolve(profiles) : undefined;
      }
      if (memoryWarnBytesRaw !== undefined) {
        const n = Number(memoryWarnBytesRaw);
        if (!Number.isFinite(n) || n <= 0) {
          throw new CliError(
            "INVALID_FLAG_VALUE",
            `Invalid --memory-warn-bytes "${memoryWarnBytesRaw}": expected a positive number`,
            "Pass a positive byte threshold, e.g. --memory-warn-bytes 14640",
          );
        }
        paths.memoryWarnBytes = n;
      }
      if (subindexWarnEntriesRaw !== undefined) {
        const n = Number(subindexWarnEntriesRaw);
        if (!Number.isFinite(n) || n <= 0) {
          throw new CliError(
            "INVALID_FLAG_VALUE",
            `Invalid --subindex-warn-entries "${subindexWarnEntriesRaw}": expected a positive number`,
            "Pass a positive entry threshold, e.g. --subindex-warn-entries 60",
          );
        }
        paths.subindexWarnEntries = n;
      }
      const result = runDoctor(paths);
      if (hasFlag(rest, "json")) log(JSON.stringify(result, null, 2));
      else printDoctor(result, paths);
      if (!result.ok) process.exitCode = 1;
      return;
    }

    case "report": {
      const { buildReport, printReport } = await import("./report.js");
      const home = homedir();
      const indexPath = resolve(flagValue(rest, "index") ?? join(home, ".ai-loadout", "index.json"));
      const usagePath = resolve(flagValue(rest, "jsonl") ?? join(home, ".ai-loadout", "usage.jsonl"));
      const result = buildReport(indexPath, usagePath);
      if (hasFlag(rest, "json")) {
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
      return dispatchRefresh(rest);
    }

    case "resolve":
    case "explain":
    case "usage":
    case "dead":
    case "overlaps":
    case "budget":
    case "validate": {
      const cmds = await import("./commands.js");
      switch (cmd) {
        case "resolve":
          return cmds.kernelResolve(rest);
        case "explain":
          return cmds.kernelExplain(rest);
        case "usage":
          return cmds.kernelUsage(rest);
        case "dead":
          return cmds.kernelDead(rest);
        case "overlaps":
          return cmds.kernelOverlaps(rest);
        case "budget":
          return cmds.kernelBudget(rest);
        case "validate":
          return cmds.kernelValidate(rest);
      }
      return;
    }

    default:
      throw new CliError(
        "UNKNOWN_COMMAND",
        `Unknown command: ${cmd}`,
        "Run 'loadout-os --help' for the command tree.",
      );
  }
}

function isEntrypoint(): boolean {
  try {
    return process.argv[1] === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  dispatchAsync(process.argv.slice(2)).catch((err) => {
    if (err instanceof CliError) {
      console.error(`${RED}✗ [${err.code}]${RESET} ${err.message}`);
      if (err.hint) console.error(`  ${DIM}${err.hint}${RESET}`);
      process.exit(err.exitCode);
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${RED}✗ [RUNTIME_FATAL]${RESET} ${message}`);
    process.exit(1);
  });
}
