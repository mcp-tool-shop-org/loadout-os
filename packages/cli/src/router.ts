/**
 * Zero-heavy-dependency shared CLI command router, help text, and canonical
 * entrypoint guard for `loadout-os` (2a8ea15e, 73e0a285).
 *
 * Intentionally imports NOTHING from `commands.ts`, `doctor.ts`, `report.ts`,
 * `refresh.ts`, `hook.ts`, `pretool.ts`, `@mcptoolshop/claude-memories`, or
 * `@mcptoolshop/claude-rules` so esbuild keeps the bundled `dist/loadout-os.js`
 * entry slim and hook hot paths never parse heavy modules.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

import {
  BOLD,
  DIM,
  RED,
  RESET,
  CliError,
  hasFlag,
  flagValue,
} from "./console.js";

// ── Canonical Entrypoint Guard (73e0a285) ─────────────────────

/**
 * Determine whether the current module (`metaUrl`) is being executed directly
 * as the process entrypoint — resolving POSIX / npm `.bin` symlinks via
 * `realpathSync` and folding case on Windows so symlinked global or `npx`
 * invocations never exit silently.
 */
export function isCanonicalEntrypoint(
  metaUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) return false;
  try {
    const modPath = realpathSync(fileURLToPath(metaUrl));
    const runPath = realpathSync(resolve(argv1));
    return process.platform === "win32"
      ? modPath.toLowerCase() === runPath.toLowerCase()
      : modPath === runPath;
  } catch {
    return false;
  }
}

/**
 * Render and exit for a top-level uncaught CLI error (shared by `bin.ts` and `cli.ts`).
 */
export function handleEntrypointError(err: unknown): never {
  if (err instanceof CliError) {
    console.error(`${RED}✗ [${err.code}]${RESET} ${err.message}`);
    if (err.hint) console.error(`  ${DIM}${err.hint}${RESET}`);
    process.exit(err.exitCode);
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error(`${RED}✗ [RUNTIME_FATAL]${RESET} ${message}`);
  process.exit(1);
}

// ── Stdin / UTF-8 Helpers ─────────────────────────────────────

export function readStdinFast(): string {
  try {
    if (process.stdin.isTTY || process.env.NODE_TEST_CONTEXT === "child-v8") return "";
    return readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

export function writeUtf8(text: string): void {
  if (!text) return;
  process.stdout.write(Buffer.from(text, "utf-8"));
}

export function wantsHelpFlag(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

// ── Version & Help Text ───────────────────────────────────────

export function getVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf-8"));
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

export function topLevelHelp(): string {
  return `
${BOLD}loadout-os${RESET} v${getVersion()} — unified Knowledge OS CLI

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

export function memoriesHelp(): string {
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

export function rulesHelp(): string {
  return `
${BOLD}loadout-os rules${RESET} — wraps @mcptoolshop/claude-rules

  loadout-os rules analyze <CLAUDE.md> [--rules-dir <dir>] [--json]
  loadout-os rules validate [--rules-dir <dir>] [--lazy] [--repo-root <dir>] [--json]
  loadout-os rules stats <CLAUDE.md> [--rules-dir <dir>] [--json]
  loadout-os rules split [CLAUDE.md] [--yes] [--dry-run]   (interactive — passes through to claude-rules)
`;
}

// ── Typed Action Descriptor Union ─────────────────────────────

export type MemoriesSubcommand =
  | "index"
  | "validate"
  | "stats"
  | "health"
  | "sync-summaries"
  | "place"
  | "move"
  | "split";

export type RulesSubcommand = "analyze" | "validate" | "stats" | "split";

export type KernelVerb =
  | "resolve"
  | "explain"
  | "usage"
  | "dead"
  | "overlaps"
  | "budget"
  | "validate";

export interface DoctorAction {
  kind: "doctor";
  repoRoot: string;
  json: boolean;
  store?: string;
  index?: string;
  settings?: string;
  usage?: string;
  skills?: string;
  projectIndex?: string;
  profiles?: string;
  memoryWarnBytes?: number;
  subindexWarnEntries?: number;
}

export interface ReportAction {
  kind: "report";
  indexPath: string;
  usagePath: string;
  json: boolean;
}

export interface HookPreToolAction {
  kind: "hook-pre-tool";
  mode?: string;
  profilesPath?: string;
  logPath?: string;
  timeoutMs?: number;
  nowMs?: number;
}

export interface HookPostWriteAction {
  kind: "hook-post-write";
  project?: string;
  store?: string;
  profilesPath?: string;
  filePath?: string;
  fixSummaries: boolean;
  snapshotRepo?: string;
  mirrorRepo?: string;
  gitTimeoutMs?: number;
}

export interface HookSessionStartAction {
  kind: "hook-session-start";
  preCompact: boolean;
  project?: string;
  store?: string;
  profilesPath?: string;
  maxLines?: number;
  maxBytes?: number;
  staleAfterMin?: number;
  userPromptSubmitFlag: boolean;
  json: boolean;
}

export interface HookTestAction {
  kind: "hook-test";
  prompt: string;
  repoRoot: string;
  json: boolean;
}

export type CliAction =
  | { kind: "print"; text: string }
  | { kind: "help"; key: string; args: string[] }
  | { kind: "memories"; sub: MemoriesSubcommand; args: string[] }
  | { kind: "rules"; sub: RulesSubcommand; args: string[] }
  | { kind: "kernel"; verb: KernelVerb; args: string[] }
  | { kind: "refresh"; args: string[] }
  | DoctorAction
  | ReportAction
  | HookPreToolAction
  | HookPostWriteAction
  | HookSessionStartAction
  | HookTestAction;

const MEMORIES_SUBS = new Set<MemoriesSubcommand>([
  "index",
  "validate",
  "stats",
  "health",
  "sync-summaries",
  "place",
  "move",
  "split",
]);

const RULES_SUBS = new Set<RulesSubcommand>([
  "analyze",
  "validate",
  "stats",
  "split",
]);

const KERNEL_VERBS = new Set<KernelVerb>([
  "resolve",
  "explain",
  "usage",
  "dead",
  "overlaps",
  "budget",
  "validate",
]);

const HOOK_SUBS = new Set(["pre-tool", "post-write", "session-start", "pre-compact", "test"]);

function resolveHookAction(args: string[]): CliAction {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub && HOOK_SUBS.has(sub) && wantsHelpFlag(rest)) {
    return { kind: "help", key: `hook ${sub}`, args: rest };
  }
  if ((!sub || sub.startsWith("-")) && wantsHelpFlag(args)) {
    return { kind: "help", key: "hook test", args };
  }

  switch (sub) {
    case "pre-tool": {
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
      return {
        kind: "hook-pre-tool",
        mode,
        profilesPath,
        logPath,
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
        nowMs,
      };
    }

    case "post-write": {
      const timeoutRaw = flagValue(rest, "timeout-ms");
      const gitTimeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
      return {
        kind: "hook-post-write",
        project: flagValue(rest, "project"),
        store: flagValue(rest, "store"),
        profilesPath: flagValue(rest, "profiles"),
        filePath: flagValue(rest, "file"),
        fixSummaries: hasFlag(rest, "fix"),
        snapshotRepo: flagValue(rest, "snapshot-repo"),
        mirrorRepo: flagValue(rest, "mirror-repo"),
        gitTimeoutMs: Number.isFinite(gitTimeoutMs) ? gitTimeoutMs : undefined,
      };
    }

    case "session-start":
    case "pre-compact": {
      const maxLinesRaw = flagValue(rest, "max-lines");
      const maxBytesRaw = flagValue(rest, "max-bytes");
      const staleMinRaw = flagValue(rest, "stale-after-min");
      const maxLines = maxLinesRaw !== undefined ? Number(maxLinesRaw) : undefined;
      const maxBytes = maxBytesRaw !== undefined ? Number(maxBytesRaw) : undefined;
      const staleAfterMin = staleMinRaw !== undefined ? Number(staleMinRaw) : undefined;
      return {
        kind: "hook-session-start",
        preCompact: sub === "pre-compact",
        project: flagValue(rest, "project"),
        store: flagValue(rest, "store"),
        profilesPath: flagValue(rest, "profiles"),
        maxLines: Number.isFinite(maxLines) ? maxLines : undefined,
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined,
        staleAfterMin: Number.isFinite(staleAfterMin) ? staleAfterMin : undefined,
        userPromptSubmitFlag: hasFlag(rest, "user-prompt-submit"),
        json: hasFlag(rest, "json"),
      };
    }

    case "test":
      return {
        kind: "hook-test",
        prompt: flagValue(rest, "prompt") ?? "",
        repoRoot: flagValue(rest, "repo-root") ?? process.cwd(),
        json: hasFlag(rest, "json"),
      };

    default:
      throw new CliError(
        "UNKNOWN_COMMAND",
        `Unknown hook subcommand: ${sub ?? "(none)"}`,
        "Expected one of: test, session-start, pre-compact, post-write, pre-tool.",
      );
  }
}

/**
 * Resolve raw CLI argv (minus node/script) into a single typed `CliAction`.
 * Both the synchronous adapter (`cli.ts`) and the lazy-loading async binary
 * adapter (`bin.ts`) execute exclusively from this resolver.
 */
export function resolveCliAction(args: string[]): CliAction {
  if (hasFlag(args, "version") && args[0] !== "memories" && args[0] !== "rules") {
    return { kind: "print", text: getVersion() };
  }

  const firstIsCmd = args.length > 0 && !args[0]!.startsWith("-");
  if (args.length === 0 || (hasFlag(args, "help") && !firstIsCmd)) {
    return { kind: "print", text: topLevelHelp() };
  }

  const cmd = args[0]!;
  const rest = args.slice(1);

  if (cmd === "hook") {
    return resolveHookAction(rest);
  }

  if (cmd === "memories") {
    const firstIsSub = rest.length > 0 && !rest[0]!.startsWith("-");
    if (rest.length === 0 || (hasFlag(rest, "help") && !firstIsSub)) {
      return { kind: "print", text: memoriesHelp() };
    }
    const sub = rest[0]!;
    const subRest = rest.slice(1);
    if (!MEMORIES_SUBS.has(sub as MemoriesSubcommand)) {
      throw new CliError(
        "UNKNOWN_COMMAND",
        `Unknown memories subcommand: ${sub}`,
        "Expected one of: index, validate, stats, health, sync-summaries, place, move, split. Run 'loadout-os memories --help'.",
      );
    }
    if (wantsHelpFlag(subRest)) {
      return { kind: "help", key: `memories ${sub}`, args: subRest };
    }
    return { kind: "memories", sub: sub as MemoriesSubcommand, args: subRest };
  }

  if (cmd === "rules") {
    const firstIsSub = rest.length > 0 && !rest[0]!.startsWith("-");
    if (rest.length === 0 || (hasFlag(rest, "help") && !firstIsSub)) {
      return { kind: "print", text: rulesHelp() };
    }
    const sub = rest[0]!;
    const subRest = rest.slice(1);
    if (!RULES_SUBS.has(sub as RulesSubcommand)) {
      throw new CliError(
        "UNKNOWN_COMMAND",
        `Unknown rules subcommand: ${sub}`,
        "Expected one of: analyze, validate, stats, split. Run 'loadout-os rules --help'.",
      );
    }
    if (wantsHelpFlag(subRest)) {
      return { kind: "help", key: `rules ${sub}`, args: subRest };
    }
    return { kind: "rules", sub: sub as RulesSubcommand, args: subRest };
  }

  const isKnownTopLevel =
    cmd === "doctor" ||
    cmd === "report" ||
    cmd === "refresh" ||
    KERNEL_VERBS.has(cmd as KernelVerb);
  if (isKnownTopLevel && wantsHelpFlag(rest)) {
    return { kind: "help", key: cmd, args: rest };
  }

  if (cmd === "doctor") {
    const memoryWarnBytesRaw = flagValue(rest, "memory-warn-bytes");
    const subindexWarnEntriesRaw = flagValue(rest, "subindex-warn-entries");
    let memoryWarnBytes: number | undefined;
    let subindexWarnEntries: number | undefined;

    if (memoryWarnBytesRaw !== undefined) {
      const n = Number(memoryWarnBytesRaw);
      if (!Number.isFinite(n) || n <= 0) {
        throw new CliError(
          "INVALID_FLAG_VALUE",
          `Invalid --memory-warn-bytes "${memoryWarnBytesRaw}": expected a positive number`,
          "Pass a positive byte threshold, e.g. --memory-warn-bytes 14640",
        );
      }
      memoryWarnBytes = n;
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
      subindexWarnEntries = n;
    }

    return {
      kind: "doctor",
      repoRoot: flagValue(rest, "repo-root") ?? process.cwd(),
      json: hasFlag(rest, "json"),
      store: flagValue(rest, "store"),
      index: flagValue(rest, "index"),
      settings: flagValue(rest, "settings"),
      usage: flagValue(rest, "usage"),
      skills: flagValue(rest, "skills"),
      projectIndex: flagValue(rest, "project-index"),
      profiles: flagValue(rest, "profiles"),
      memoryWarnBytes,
      subindexWarnEntries,
    };
  }

  if (cmd === "report") {
    const home = homedir();
    return {
      kind: "report",
      indexPath: resolve(flagValue(rest, "index") ?? join(home, ".ai-loadout", "index.json")),
      usagePath: resolve(flagValue(rest, "jsonl") ?? join(home, ".ai-loadout", "usage.jsonl")),
      json: hasFlag(rest, "json"),
    };
  }

  if (cmd === "refresh") {
    return { kind: "refresh", args: rest };
  }

  if (KERNEL_VERBS.has(cmd as KernelVerb)) {
    return { kind: "kernel", verb: cmd as KernelVerb, args: rest };
  }

  throw new CliError(
    "UNKNOWN_COMMAND",
    `Unknown command: ${cmd}`,
    "Run 'loadout-os --help' for the command tree.",
  );
}

/**
 * Parse optional `cwd` and `UserPromptSubmit` event marker from hook stdin JSON.
 */
export function parseSessionStartStdin(stdinRaw: string): {
  payloadCwd?: string;
  isPromptSubmitPayload: boolean;
} {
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
  return { payloadCwd, isPromptSubmitPayload };
}

/**
 * Exhaustiveness helper so TypeScript rejects any `CliAction` variant unhandled
 * by either `cli.ts` or `bin.ts`.
 */
export function assertNeverAction(action: never): never {
  throw new CliError("INTERNAL", `Unhandled CLI action: ${JSON.stringify(action)}`);
}
