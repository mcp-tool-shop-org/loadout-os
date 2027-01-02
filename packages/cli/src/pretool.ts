/**
 * loadout-os hook pre-tool — Claude Code PreToolUse framework (Parts 1 & 2).
 *
 * Implements:
 *   1. PreToolUse stdin schema reader (`tool_name`, `tool_input`, `cwd`, `session_id`)
 *   2. Profile resolution from `~/.ai-loadout/profiles.json` (longest matching prefix of `cwd`,
 *      case- and slash-normalised on Windows; `default` when unmatched; env override
 *      `AI_LOADOUT_PROFILES_PATH`)
 *   3. Cheap read-only pass-through for read-only tools (`Read`, `Glob`, `Grep`, etc.)
 *      and read-only Bash commands (`git status|diff|log|show`, `gh … view|list`, `ls`,
 *      `cat`, `head`, `tail`, `grep`, `rg`, `sed -n`, `sha256sum`, `wc`,
 *      `find` without `-delete`/`-exec`, `loadout-os … --dry-run`), checking every
 *      segment across pipes, `&&`, `||`, `;`, `&`, newlines, subshells, and command
 *      substitutions
 *   4. Typed rule table (`PreToolRule`) with per-profile actions (`block`, `warn`, `off`),
 *      triad metadata (`memory`, `skill`), optional per-profile `note`, and <= 5-line messages
 *   5. Append-only JSONL decision log at `~/.ai-loadout/hook-decisions.jsonl`
 *      (env override `AI_LOADOUT_DECISIONS_LOG`), recording `input_hash` (SHA-256)
 *      and never logging raw command or payload text
 *   6. Modes: `--mode enforce` (default) and `--mode log-only`
 *   7. Failure policy:
 *      - Fail open (`error_open`, exit 0) on any error before a block rule matches
 *        (unreadable stdin, bad profile map, parser crash) and on the warn layer
 *      - Fail closed (`error_closed`, exit 2) once a block rule has matched, even if a
 *        later step errors
 *      - Never emit JSON `permissionDecision: "deny"` together with exit 2 (exit 2 +
 *        stderr only)
 *      - Hard internal timeout (default 300 ms) that fails open and logs `timeout`
 */

import fs, { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, parse, resolve } from "node:path";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";

import { PRETOOL_RULES } from "./pretool-rules.js";
import { READ_ONLY_TOOLS } from "./pretool-constants.js";
import {
  parsePreToolStdin,
  parseBashCommand,
  extractSedWriteTargets,
  sedScriptHasExecuteCommand,
  parseSedArgs,
  isSegmentReadOnly,
  isBashCommandReadOnly,
  isReadOnlyPassThrough,
  type PreToolStdinPayload,
  type CommandRedirection,
  type CommandSegment,
  type ParsedBashCommand,
  type ParsedSedArgs,
} from "./pretool-fast.js";

export {
  READ_ONLY_TOOLS,
  parsePreToolStdin,
  parseBashCommand,
  extractSedWriteTargets,
  sedScriptHasExecuteCommand,
  parseSedArgs,
  isSegmentReadOnly,
  isBashCommandReadOnly,
  isReadOnlyPassThrough,
};
export type {
  PreToolStdinPayload,
  CommandRedirection,
  CommandSegment,
  ParsedBashCommand,
  ParsedSedArgs,
};

// ── Types ─────────────────────────────────────────────────────

export type RuleLayer = "A" | "B";
export type RuleAction = "block" | "warn" | "off";
export type ProfileName = "default" | string;
export type HookMode = "enforce" | "log-only";
export type DecisionOutcome =
  | "allow"
  | "warn"
  | "block"
  | "error_open"
  | "error_closed"
  | "timeout";

export interface RuleConfigOverride {
  action?: Record<string, RuleAction>;
  memory?: Record<string, string>;
  skill?: string;
  note?: Record<string, string>;
}

export interface QuoteGateConfig {
  speakers?: string[];
  namedSpeakers?: string[];
  allowlistSuffixes?: string[];
}

export class ProfileConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProfileConfigError";
    this.code = code;
  }
}

export interface ProfileConfig {
  /** Raw prefix -> profile name mapping from profiles.json. */
  profiles: Record<string, string>;
  /** Configured default memory store path from profiles.json (for global refresh and doctor). */
  defaultStore?: string;
  /** Additional memory store paths configured in profiles.json or env. */
  storePaths: string[];
  /** Profile name -> primary store path mapping from profiles.json. */
  profileStores: Record<string, string>;
  /** Raw project prefix -> store path mapping from profiles.json. */
  projectStores: Record<string, string>;
  /** Configured review replies directory from profiles.json. */
  repliesDir?: string;
  /** Per-rule overrides (`action`, `memory`, `skill`, `note`) keyed by canonical rule id. */
  rules: Record<string, RuleConfigOverride>;
  /** Rule id aliases (`oldId -> newId`) for rule lookups and decision-log reading. */
  ruleAliases: Record<string, string>;
  /** Optional quote-gate configuration (`speakers`, `allowlistSuffixes`). */
  quoteGate?: QuoteGateConfig;
  /** Non-fatal warnings (e.g. unknown keys) recorded while loading profiles.json. */
  warnings: string[];
}

export interface WriteEditItem {
  old_string?: string;
  new_string: string;
}

export interface WritePayload {
  filePath?: string;
  content?: string;
  new_string?: string;
  old_string?: string;
  edits?: WriteEditItem[];
  /** All prose/text fragments written by this tool call (`content`, `new_string`, `edits[].new_string`). */
  texts: string[];
}

export interface RuleMatchInput {
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
  profile: ProfileName;
  parsedCommand?: ParsedBashCommand;
  writePayload?: WritePayload;
  storePaths: string[];
  normalizedStorePaths?: string[];
  repliesDir?: string;
  profileConfig?: ProfileConfig;
  nowMs: number;
  recordNote: (note: string) => void;
}

export interface RuleMatchResult {
  matched: boolean;
  detail?: string;
}

export interface RuleMemoryMap {
  default?: string;
  [profile: string]: string | undefined;
}

export interface PreToolRule {
  id: string;
  layer: RuleLayer;
  tools: readonly string[];
  action: {
    default: RuleAction;
    [profile: string]: RuleAction | undefined;
  };
  memory: RuleMemoryMap | string;
  skill: string;
  /** Required when `skill === "none"`: explains why no skill applies. */
  skillNoneReason?: string;
  /** <= 5-line message string or formatter. */
  message: string | ((res: RuleMatchResult, ctx: RuleMatchInput) => string);
  match: (ctx: RuleMatchInput) => boolean | RuleMatchResult;
}

export interface MatchedRuleRecord {
  id: string;
  layer: RuleLayer;
  action: RuleAction;
}

export interface DecisionLogEntry {
  ts: string;
  profile: string;
  session: string;
  tool: string;
  mode: HookMode;
  evaluated: string[];
  matched: MatchedRuleRecord[];
  outcome: DecisionOutcome;
  latency_ms: number;
  input_hash: string;
  notes?: string[];
}

export interface PreToolOptions {
  /** Raw stdin JSON string. */
  stdinJson?: string;
  /** Mode: `"enforce"` (default) or `"log-only"`. */
  mode?: string;
  /** Override path to `profiles.json` (defaults to `AI_LOADOUT_PROFILES_PATH` or `~/.ai-loadout/profiles.json`). */
  profilesPath?: string;
  /** Override path to `hook-decisions.jsonl` (defaults to `AI_LOADOUT_DECISIONS_LOG` or `~/.ai-loadout/hook-decisions.jsonl`). */
  logPath?: string;
  /** Additional store paths (merged with default `~/.claude/projects/<project>/memory` and profile map stores). */
  storePaths?: string[];
  /** Override review replies directory (defaults to `profiles.json` `repliesDir` or `AI_LOADOUT_REPLIES_DIR`; unset when neither is configured). */
  repliesDir?: string;
  /** Custom rule table override for tests (defaults to `PRETOOL_RULES`). */
  rules?: readonly PreToolRule[];
  /** Hard internal timeout in milliseconds (default 300 ms). */
  timeoutMs?: number;
  /** Deterministic clock override in epoch ms. */
  nowMs?: number;
  /** Test hook: custom bash parser to simulate parser crashes. */
  bashParser?: (cmd: string) => ParsedBashCommand;
  /** Test hook: custom log writer to simulate post-match log errors. */
  logWriter?: (logPath: string, entry: DecisionLogEntry) => void;
  /** Test hook: simulate wall-clock elapsed ms per step to trigger internal timeout deterministically. */
  simulatedElapsedMs?: number;
}

export interface PreToolResult {
  exitCode: 0 | 2;
  stdout: string;
  stderr: string;
  passThrough: boolean;
  profile: string;
  outcome: DecisionOutcome | "pass_through";
  logEntry?: DecisionLogEntry;
}

// ── Constants ─────────────────────────────────────────────────

export const DEFAULT_PRETOOL_TIMEOUT_MS = 300;

// ── Default Paths ─────────────────────────────────────────────

const HOMEDIR_SLASH = homedir().replace(/\\/g, "/");

export function defaultProfilesPath(): string {
  const envPath = process.env.AI_LOADOUT_PROFILES_PATH?.trim();
  if (envPath) return resolve(envPath);
  return join(homedir(), ".ai-loadout", "profiles.json");
}

export function defaultDecisionLogPath(): string {
  const envPath = process.env.AI_LOADOUT_DECISIONS_LOG?.trim();
  if (envPath) return resolve(envPath);
  return join(homedir(), ".ai-loadout", "hook-decisions.jsonl");
}

export function defaultRepliesDir(): string | undefined {
  const envPath = process.env.AI_LOADOUT_REPLIES_DIR?.trim();
  if (envPath) return resolve(envPath);
  return undefined;
}

// ── Path Normalization & Profile Resolution ───────────────────

export interface NormalizePreToolPathOptions {
  /** Override host platform (`process.platform` by default). MSYS `/<drive>/...` conversion runs only on `win32`. */
  platform?: NodeJS.Platform;
}

/**
 * Normalize a path for prefix comparison:
 * - Strips surrounding quotes (`"..."` or `'...'`)
 * - Converts `\` to `/` and collapses duplicate slashes
 * - Strips Windows extended-length prefixes (`\\?\`, `//?/`)
 * - Expands leading `~`, `%USERPROFILE%`, `$USERPROFILE`, `${USERPROFILE}`, `$HOME`, `${HOME}`
 * - Converts MSYS `/e/...` drive prefixes to `e:/...` on `win32`
 * - Folds case to lowercase on `win32` or whenever a drive-letter prefix is present
 * - Strips trailing slashes (keeping `"/"` for POSIX root)
 */
export function normalizePreToolPath(
  rawPath: string,
  opts?: NormalizePreToolPathOptions,
): string {
  const platform = opts?.platform ?? process.platform;
  let p = rawPath.trim();
  if (!p) return "";

  if (
    (p.startsWith('"') && p.endsWith('"')) ||
    (p.startsWith("'") && p.endsWith("'"))
  ) {
    p = p.slice(1, -1).trim();
  }
  p = p.replace(/\\/g, "/");
  if (!p) return "";

  if (p.startsWith("//?/") || p.startsWith("//./")) {
    const rest = p.slice(4);
    p = /^UNC\//i.test(rest) ? "//" + rest.slice(4) : rest;
  }

  // Collapse duplicate slashes (except leading UNC `//`)
  if (p.startsWith("//")) {
    p = "//" + p.slice(2).replace(/\/+/g, "/");
  } else {
    p = p.replace(/\/+/g, "/");
  }

  if (p === "~") {
    p = HOMEDIR_SLASH;
  } else if (p.startsWith("~/")) {
    p = `${HOMEDIR_SLASH}/${p.slice(2)}`.replace(/\/+/g, "/");
  } else {
    const envHomeMatch = p.match(
      /^(?:%USERPROFILE%|\$\{?USERPROFILE\}?|\$\{?HOME\}?)(?:\/(.*))?$/i,
    );
    if (envHomeMatch) {
      const tail = envHomeMatch[1] ?? "";
      p = tail ? `${HOMEDIR_SLASH}/${tail}`.replace(/\/+/g, "/") : HOMEDIR_SLASH;
    }
  }

  const msysMatch = p.match(/^\/([a-zA-Z])(\/.*|$)/);
  if (msysMatch && platform === "win32") {
    const drive = msysMatch[1].toLowerCase();
    const tail = msysMatch[2] || "/";
    p = `${drive}:${tail}`;
  }

  // Case-fold on Windows or for Windows drive-letter paths so cross-platform tests behave identically.
  if (platform === "win32" || /^[a-zA-Z]:/.test(p)) {
    p = p.toLowerCase();
  }

  while (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

const VALID_RULE_ACTIONS = new Set<RuleAction>(["block", "warn", "off"]);

/** Rule IDs that are permanently warn-only (cannot be overridden to `"block"`, though `"off"` is allowed). */
export const WARN_ONLY_RULE_IDS: ReadonlySet<string> = new Set([
  "unreviewed-merge",
  "release-reminder",
]);

const TOP_LEVEL_CONFIG_KEYS = new Set([
  "defaultStore",
  "profiles",
  "rules",
  "ruleAliases",
  "quoteGate",
  "stores",
  "repliesDir",
  "replies_dir",
]);

const PROFILE_ENTRY_KEYS = new Set([
  "profile",
  "store",
  "stores",
  "worktrees",
  "prefixes",
  "repliesDir",
  "replies_dir",
]);

const RULE_OVERRIDE_KEYS = new Set(["action", "memory", "skill", "note"]);
const QUOTE_GATE_KEYS = new Set(["speakers", "namedSpeakers", "allowlistSuffixes"]);

function formatWarnValue(val: unknown): string {
  try {
    const raw = JSON.stringify(val);
    return raw === undefined ? String(val) : raw;
  } catch {
    return String(val);
  }
}

function readSoftStringArray(
  val: unknown,
  context: string,
  warn: (msg: string) => void,
): { valid: boolean; items: string[] } {
  if (!Array.isArray(val)) {
    warn(`Invalid profiles.json '${context}' value (${formatWarnValue(val)}): expected an array of strings; ignoring`);
    return { valid: false, items: [] };
  }
  const out: string[] = [];
  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    if (typeof item !== "string" || !item.trim()) {
      warn(`Invalid profiles.json '${context}[${i}]' value (${formatWarnValue(item)}): expected a non-empty string; skipping`);
      continue;
    }
    out.push(item.trim());
  }
  return { valid: true, items: out };
}

function readSoftStringRecord(
  val: unknown,
  context: string,
  warn: (msg: string) => void,
  allowEmptyValue: boolean = false,
): Record<string, string> | undefined {
  if (!isPlainObject(val)) {
    warn(`Invalid profiles.json '${context}' value (${formatWarnValue(val)}): expected a JSON object; ignoring`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (!k.trim() || typeof v !== "string" || (!allowEmptyValue && !v.trim())) {
      warn(
        `Invalid profiles.json '${context}.${k}' value (${formatWarnValue(v)}): expected a ${allowEmptyValue ? "string" : "non-empty string"}; dropping entry`,
      );
      continue;
    }
    out[k.trim()] = allowEmptyValue ? v.trimEnd() : v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeRuleOverride(
  existing: RuleConfigOverride | undefined,
  incoming: RuleConfigOverride,
  incomingWins: boolean,
): RuleConfigOverride {
  if (!existing) return incoming;
  const mergeMap = <T>(
    a: Record<string, T> | undefined,
    b: Record<string, T> | undefined,
  ): Record<string, T> | undefined => {
    if (!a && !b) return undefined;
    return incomingWins ? { ...(a ?? {}), ...(b ?? {}) } : { ...(b ?? {}), ...(a ?? {}) };
  };
  return {
    ...(existing.action || incoming.action
      ? { action: mergeMap(existing.action, incoming.action) }
      : {}),
    ...(existing.memory || incoming.memory
      ? { memory: mergeMap(existing.memory, incoming.memory) }
      : {}),
    ...(incoming.skill || existing.skill
      ? { skill: incomingWins ? (incoming.skill ?? existing.skill) : (existing.skill ?? incoming.skill) }
      : {}),
    ...(existing.note || incoming.note
      ? { note: mergeMap(existing.note, incoming.note) }
      : {}),
  };
}

interface CachedProfileConfigEntry {
  mtimeMs: number;
  size: number;
  config: ProfileConfig;
}

const MAX_PROFILE_CONFIG_CACHE = 64;
const PROFILE_CONFIG_CACHE = new Map<string, CachedProfileConfigEntry>();

function cloneProfileConfig(cfg: ProfileConfig): ProfileConfig {
  return {
    ...(cfg.defaultStore ? { defaultStore: cfg.defaultStore } : {}),
    profiles: { ...cfg.profiles },
    storePaths: [...cfg.storePaths],
    profileStores: { ...cfg.profileStores },
    projectStores: { ...cfg.projectStores },
    ...(cfg.repliesDir ? { repliesDir: cfg.repliesDir } : {}),
    rules: { ...cfg.rules },
    ruleAliases: { ...cfg.ruleAliases },
    ...(cfg.quoteGate
      ? {
          quoteGate: {
            ...(cfg.quoteGate.speakers ? { speakers: [...cfg.quoteGate.speakers] } : {}),
            ...(cfg.quoteGate.namedSpeakers
              ? { namedSpeakers: [...cfg.quoteGate.namedSpeakers] }
              : {}),
            ...(cfg.quoteGate.allowlistSuffixes
              ? { allowlistSuffixes: [...cfg.quoteGate.allowlistSuffixes] }
              : {}),
          },
        }
      : {}),
    warnings: [...cfg.warnings],
  };
}

/**
 * Load and validate `~/.ai-loadout/profiles.json`.
 * - Caches parsed configs in-process keyed by `(path, mtimeMs, size)` so repeated
 *   invocations avoid re-reading and re-parsing unchanged files.
 * - If the default file does not exist and no explicit override was set, returns an empty config.
 * - If an explicit override path is missing, unreadable, malformed JSON, or not a top-level JSON
 *   object, throws a `ProfileConfigError` so callers fail safely (`error_open` in hook; `fail` in doctor).
 * - Unknown keys and invalidly typed sub-fields or rule/profile overrides are soft-dropped and
 *   recorded in `warnings` (and `opts.onWarning`) without disabling the rest of the config.
 */
export function loadProfileConfig(
  profilesPath?: string,
  opts?: { onWarning?: (msg: string) => void },
): ProfileConfig {
  const explicitOverride = Boolean(
    profilesPath || process.env.AI_LOADOUT_PROFILES_PATH?.trim(),
  );
  const resolvedPath = profilesPath ? resolve(profilesPath) : defaultProfilesPath();
  const cacheKey =
    process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;

  let mtimeMs: number;
  let size: number;
  try {
    const st = statSync(resolvedPath);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch (err) {
    PROFILE_CONFIG_CACHE.delete(cacheKey);
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !explicitOverride) {
      return {
        profiles: {},
        storePaths: [],
        profileStores: {},
        projectStores: {},
        rules: {},
        ruleAliases: {},
        warnings: [],
      };
    }
    throw new ProfileConfigError(
      "PROFILE_CONFIG_NOT_FOUND",
      `Profile config not found at explicit path: ${resolvedPath}`,
    );
  }

  const cached = PROFILE_CONFIG_CACHE.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    if (opts?.onWarning) {
      for (const w of cached.config.warnings) {
        opts.onWarning(w);
      }
    }
    return cloneProfileConfig(cached.config);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(resolvedPath, "utf-8");
  } catch (err) {
    PROFILE_CONFIG_CACHE.delete(cacheKey);
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !explicitOverride) {
      return {
        profiles: {},
        storePaths: [],
        profileStores: {},
        projectStores: {},
        rules: {},
        ruleAliases: {},
        warnings: [],
      };
    }
    throw new ProfileConfigError(
      "PROFILE_CONFIG_NOT_FOUND",
      `Profile config not found at explicit path: ${resolvedPath}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ProfileConfigError(
      "PROFILE_CONFIG_INVALID_JSON",
      `Profile config at ${resolvedPath} is invalid JSON: ${(err as Error).message}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new ProfileConfigError(
      "PROFILE_CONFIG_NOT_OBJECT",
      `Profile config at ${resolvedPath} must be a JSON object`,
    );
  }

  const warnings: string[] = [];
  const warn = (msg: string) => {
    warnings.push(msg);
    opts?.onWarning?.(msg);
  };

  for (const key of Object.keys(parsed)) {
    if (!TOP_LEVEL_CONFIG_KEYS.has(key)) {
      warn(`Unknown top-level key '${key}' in ${resolvedPath}`);
    }
  }

  const profiles: Record<string, string> = {};
  const storePaths: string[] = [];
  const profileStores: Record<string, string> = {};
  const projectStores: Record<string, string> = {};
  let defaultStore: string | undefined;
  let repliesDir: string | undefined;

  if (parsed.defaultStore !== undefined) {
    if (typeof parsed.defaultStore !== "string" || !parsed.defaultStore.trim()) {
      warn(`Invalid profiles.json 'defaultStore' value (${formatWarnValue(parsed.defaultStore)}): expected a non-empty string; ignoring`);
    } else {
      defaultStore = parsed.defaultStore.trim();
      storePaths.push(defaultStore);
    }
  }

  if (parsed.repliesDir !== undefined) {
    if (typeof parsed.repliesDir !== "string" || !parsed.repliesDir.trim()) {
      warn(`Invalid profiles.json 'repliesDir' value (${formatWarnValue(parsed.repliesDir)}): expected a non-empty string; ignoring`);
    } else {
      repliesDir = parsed.repliesDir.trim();
    }
  } else if (parsed.replies_dir !== undefined) {
    if (typeof parsed.replies_dir !== "string" || !parsed.replies_dir.trim()) {
      warn(`Invalid profiles.json 'replies_dir' value (${formatWarnValue(parsed.replies_dir)}): expected a non-empty string; ignoring`);
    } else {
      repliesDir = parsed.replies_dir.trim();
    }
  }

  if (parsed.stores !== undefined) {
    storePaths.push(...readSoftStringArray(parsed.stores, "stores", warn).items);
  }

  if (parsed.profiles !== undefined) {
    if (!isPlainObject(parsed.profiles)) {
      warn(`Invalid profiles.json 'profiles' value (${formatWarnValue(parsed.profiles)}): expected a JSON object; ignoring`);
    } else {
      for (const [prefix, val] of Object.entries(parsed.profiles)) {
        if (typeof val === "string") {
          if (!val.trim()) {
            warn(`Invalid profiles.json 'profiles.${prefix}' value (${formatWarnValue(val)}): expected a non-empty string; dropping entry`);
            continue;
          }
          profiles[prefix] = val.trim();
          continue;
        }
        if (!isPlainObject(val)) {
          warn(`Invalid profiles.json 'profiles.${prefix}' value (${formatWarnValue(val)}): expected a string or object; dropping entry`);
          continue;
        }
        for (const k of Object.keys(val)) {
          if (!PROFILE_ENTRY_KEYS.has(k)) {
            warn(`Unknown key '${k}' in profile entry '${prefix}'`);
          }
        }
        if (typeof val.profile !== "string" || !val.profile.trim()) {
          warn(`Invalid profiles.json 'profiles.${prefix}.profile' value (${formatWarnValue(val.profile)}): expected a non-empty string; dropping entry`);
          continue;
        }
        const profileName = val.profile.trim();
        profiles[prefix] = profileName;
        const entryPrefixes: string[] = [prefix];

        if (val.worktrees !== undefined) {
          for (const pfx of readSoftStringArray(
            val.worktrees,
            `profiles.${prefix}.worktrees`,
            warn,
          ).items) {
            profiles[pfx] = profileName;
            entryPrefixes.push(pfx);
          }
        }
        if (val.prefixes !== undefined) {
          for (const pfx of readSoftStringArray(
            val.prefixes,
            `profiles.${prefix}.prefixes`,
            warn,
          ).items) {
            profiles[pfx] = profileName;
            entryPrefixes.push(pfx);
          }
        }

        const entryRepliesDir = val.repliesDir ?? val.replies_dir;
        if (entryRepliesDir !== undefined) {
          if (typeof entryRepliesDir !== "string" || !entryRepliesDir.trim()) {
            warn(`Invalid profiles.json 'profiles.${prefix}.repliesDir' value (${formatWarnValue(entryRepliesDir)}): expected a non-empty string; ignoring`);
          } else if (!repliesDir) {
            repliesDir = entryRepliesDir.trim();
          }
        }

        if (val.store !== undefined) {
          if (typeof val.store !== "string" || !val.store.trim()) {
            warn(`Invalid profiles.json 'profiles.${prefix}.store' value (${formatWarnValue(val.store)}): expected a non-empty string; ignoring`);
          } else {
            const st = val.store.trim();
            storePaths.push(st);
            if (!profileStores[profileName]) profileStores[profileName] = st;
            for (const pfx of entryPrefixes) {
              projectStores[pfx] = st;
            }
          }
        }

        if (val.stores !== undefined) {
          for (const st of readSoftStringArray(
            val.stores,
            `profiles.${prefix}.stores`,
            warn,
          ).items) {
            storePaths.push(st);
            if (!profileStores[profileName]) profileStores[profileName] = st;
            for (const pfx of entryPrefixes) {
              if (!projectStores[pfx]) projectStores[pfx] = st;
            }
          }
        }
      }
    }
  }

  const ruleAliases =
    parsed.ruleAliases !== undefined
      ? (readSoftStringRecord(parsed.ruleAliases, "ruleAliases", warn) ?? {})
      : {};

  const rules: Record<string, RuleConfigOverride> = {};
  if (parsed.rules !== undefined) {
    if (!isPlainObject(parsed.rules)) {
      warn(`Invalid profiles.json 'rules' value (${formatWarnValue(parsed.rules)}): expected a JSON object; ignoring`);
    } else {
      for (const [rawRuleId, rawOverride] of Object.entries(parsed.rules)) {
        if (!isPlainObject(rawOverride)) {
          warn(`Invalid profiles.json 'rules.${rawRuleId}' value (${formatWarnValue(rawOverride)}): expected a JSON object; dropping rule override`);
          continue;
        }
        const canonicalId = ruleAliases[rawRuleId] ?? rawRuleId;
        for (const k of Object.keys(rawOverride)) {
          if (!RULE_OVERRIDE_KEYS.has(k)) {
            warn(`Unknown key '${k}' in rule '${rawRuleId}'`);
          }
        }

        const override: RuleConfigOverride = {};
        if (rawOverride.action !== undefined) {
          if (!isPlainObject(rawOverride.action)) {
            warn(`Invalid profiles.json 'rules.${rawRuleId}.action' value (${formatWarnValue(rawOverride.action)}): expected a JSON object; ignoring`);
          } else {
            const actionMap: Record<string, RuleAction> = {};
            for (const [prof, act] of Object.entries(rawOverride.action)) {
              if (typeof act !== "string" || !VALID_RULE_ACTIONS.has(act as RuleAction)) {
                warn(
                  `Invalid profiles.json 'rules.${rawRuleId}.action.${prof}' value (${formatWarnValue(act)}): expected 'block', 'warn', or 'off'; dropping invalid override`,
                );
                continue;
              }
              if (act === "block" && WARN_ONLY_RULE_IDS.has(canonicalId)) {
                warn(
                  `Invalid profiles.json 'rules.${canonicalId}.action.${prof}': block is not allowed for a warn-only rule; using warn`,
                );
                actionMap[prof] = "warn";
                continue;
              }
              actionMap[prof] = act as RuleAction;
            }
            if (Object.keys(actionMap).length > 0) {
              override.action = actionMap;
            }
          }
        }

        if (rawOverride.memory !== undefined) {
          const memMap = readSoftStringRecord(
            rawOverride.memory,
            `rules.${rawRuleId}.memory`,
            warn,
          );
          if (memMap) override.memory = memMap;
        }

        if (rawOverride.skill !== undefined) {
          if (typeof rawOverride.skill !== "string" || !rawOverride.skill.trim()) {
            warn(`Invalid profiles.json 'rules.${rawRuleId}.skill' value (${formatWarnValue(rawOverride.skill)}): expected a non-empty string; ignoring`);
          } else {
            override.skill = rawOverride.skill.trim();
          }
        }

        if (rawOverride.note !== undefined) {
          const noteMap = readSoftStringRecord(
            rawOverride.note,
            `rules.${rawRuleId}.note`,
            warn,
            true,
          );
          if (noteMap) override.note = noteMap;
        }

        if (
          override.action !== undefined ||
          override.memory !== undefined ||
          override.skill !== undefined ||
          override.note !== undefined
        ) {
          const isCanonicalKey = canonicalId === rawRuleId;
          rules[canonicalId] = mergeRuleOverride(rules[canonicalId], override, isCanonicalKey);
        }
      }
    }
  }

  let quoteGate: QuoteGateConfig | undefined;
  if (parsed.quoteGate !== undefined) {
    if (!isPlainObject(parsed.quoteGate)) {
      warn(`Invalid profiles.json 'quoteGate' value (${formatWarnValue(parsed.quoteGate)}): expected a JSON object; ignoring`);
    } else {
      for (const k of Object.keys(parsed.quoteGate)) {
        if (!QUOTE_GATE_KEYS.has(k)) {
          warn(`Unknown key '${k}' in quoteGate`);
        }
      }
      const nextGate: QuoteGateConfig = {};
      if (parsed.quoteGate.speakers !== undefined) {
        const res = readSoftStringArray(parsed.quoteGate.speakers, "quoteGate.speakers", warn);
        if (res.valid && (res.items.length > 0 || (parsed.quoteGate.speakers as unknown[]).length === 0)) {
          nextGate.speakers = res.items;
        }
      }
      if (parsed.quoteGate.namedSpeakers !== undefined) {
        const res = readSoftStringArray(parsed.quoteGate.namedSpeakers, "quoteGate.namedSpeakers", warn);
        if (res.valid && (res.items.length > 0 || (parsed.quoteGate.namedSpeakers as unknown[]).length === 0)) {
          nextGate.namedSpeakers = res.items;
        }
      }
      if (parsed.quoteGate.allowlistSuffixes !== undefined) {
        const res = readSoftStringArray(
          parsed.quoteGate.allowlistSuffixes,
          "quoteGate.allowlistSuffixes",
          warn,
        );
        if (res.valid && (res.items.length > 0 || (parsed.quoteGate.allowlistSuffixes as unknown[]).length === 0)) {
          nextGate.allowlistSuffixes = res.items;
        }
      }
      if (
        nextGate.speakers !== undefined ||
        nextGate.namedSpeakers !== undefined ||
        nextGate.allowlistSuffixes !== undefined
      ) {
        quoteGate = nextGate;
      }
    }
  }

  const result: ProfileConfig = {
    ...(defaultStore ? { defaultStore } : {}),
    profiles,
    storePaths,
    profileStores,
    projectStores,
    ...(repliesDir ? { repliesDir } : {}),
    rules,
    ruleAliases,
    ...(quoteGate ? { quoteGate } : {}),
    warnings,
  };
  if (PROFILE_CONFIG_CACHE.size >= MAX_PROFILE_CONFIG_CACHE) {
    PROFILE_CONFIG_CACHE.clear();
  }
  PROFILE_CONFIG_CACHE.set(cacheKey, {
    mtimeMs,
    size,
    config: cloneProfileConfig(result),
  });
  return result;
}

/**
 * Resolve the active profile from `cwd` and a loaded `ProfileConfig`.
 * The longest matching path-boundary prefix wins; returns `"default"` when no prefix matches.
 */
export function resolveProfile(
  cwd: string,
  config: ProfileConfig,
  opts?: NormalizePreToolPathOptions,
): ProfileName {
  const normCwd = normalizePreToolPath(cwd, opts);
  if (!normCwd) return "default";

  let bestProfile: ProfileName = "default";
  let bestLen = -1;

  for (const [rawPrefix, profile] of Object.entries(config.profiles)) {
    const normPrefix = normalizePreToolPath(rawPrefix, opts);
    if (!normPrefix) continue;

    // Compare case-insensitively if either side is case-folded
    const cwdCmp = normCwd.toLowerCase();
    const prefixCmp = normPrefix.toLowerCase();

    const matches =
      cwdCmp === prefixCmp ||
      cwdCmp.startsWith(prefixCmp + "/") ||
      (prefixCmp === "/" && cwdCmp.startsWith("/"));

    if (matches && prefixCmp.length > bestLen) {
      bestLen = prefixCmp.length;
      bestProfile = profile;
    }
  }

  return bestProfile;
}

// ── Stdin Hash ────────────────────────────────────────────────

const LARGE_INPUT_FIELD_THRESHOLD = 4096;

/**
 * Compute a SHA-256 hex digest of the input so the decision log never stores
 * raw commands or payload text. Avoids serializing large Write/Edit file bodies
 * via `JSON.stringify`, falling back to a bounded deterministic digest over
 * keys and head/mid/tail slices when any string field exceeds 4 KiB.
 */
export function hashToolInput(rawInput: string | Record<string, unknown>): string {
  if (typeof rawInput === "string") {
    return createHash("sha256").update(rawInput, "utf-8").digest("hex");
  }
  let hasLargeField = false;
  for (const val of Object.values(rawInput)) {
    if (typeof val === "string" && val.length > LARGE_INPUT_FIELD_THRESHOLD) {
      hasLargeField = true;
      break;
    }
  }
  if (!hasLargeField) {
    return createHash("sha256").update(JSON.stringify(rawInput), "utf-8").digest("hex");
  }
  const h = createHash("sha256");
  const keys = Object.keys(rawInput).sort();
  for (const k of keys) {
    h.update(k, "utf-8").update("\0");
    const v = rawInput[k];
    if (typeof v === "string" && v.length > LARGE_INPUT_FIELD_THRESHOLD) {
      const len = v.length;
      const midStart = Math.max(0, Math.floor(len / 2) - 256);
      h.update(`str:${len}:`);
      h.update(v.slice(0, 1024), "utf-8");
      h.update("\x01");
      h.update(v.slice(midStart, midStart + 512), "utf-8");
      h.update("\x01");
      h.update(v.slice(Math.max(0, len - 1024)), "utf-8");
    } else {
      h.update(JSON.stringify(v) ?? "undefined", "utf-8");
    }
    h.update("\n");
  }
  return h.digest("hex");
}

// ── Write Payload Extraction ──────────────────────────────────

export function extractWritePayload(
  toolName: string,
  toolInput: Record<string, unknown>,
): WritePayload | undefined {
  if (toolName !== "Write" && toolName !== "Edit" && toolName !== "MultiEdit") {
    return undefined;
  }
  const filePath =
    typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
        ? toolInput.path
        : undefined;
  const content =
    typeof toolInput.content === "string" ? toolInput.content : undefined;
  const new_string =
    typeof toolInput.new_string === "string" ? toolInput.new_string : undefined;
  const old_string =
    typeof toolInput.old_string === "string" ? toolInput.old_string : undefined;

  let edits: WriteEditItem[] | undefined;
  if (Array.isArray(toolInput.edits)) {
    edits = [];
    for (const item of toolInput.edits) {
      if (item && typeof item === "object") {
        const e = item as Record<string, unknown>;
        if (typeof e.new_string === "string") {
          edits.push({
            old_string: typeof e.old_string === "string" ? e.old_string : undefined,
            new_string: e.new_string,
          });
        }
      }
    }
  }

  const texts: string[] = [];
  if (content !== undefined) texts.push(content);
  if (new_string !== undefined) texts.push(new_string);
  if (edits) {
    for (const e of edits) texts.push(e.new_string);
  }

  return { filePath, content, new_string, old_string, edits, texts };
}

// ── Rule Evaluation Helpers ───────────────────────────────────

export function resolveCanonicalRuleId(
  ruleId: string,
  aliases?: Record<string, string>,
): string {
  if (!aliases) return ruleId;
  return aliases[ruleId] ?? ruleId;
}

function findRuleOverride(
  ruleId: string,
  profileConfig?: ProfileConfig,
): RuleConfigOverride | undefined {
  if (!profileConfig) return undefined;
  const canonicalId = resolveCanonicalRuleId(ruleId, profileConfig.ruleAliases);
  const direct = profileConfig.rules[canonicalId] ?? profileConfig.rules[ruleId];
  if (direct) return direct;

  for (const [rawKey, override] of Object.entries(profileConfig.rules)) {
    if (resolveCanonicalRuleId(rawKey, profileConfig.ruleAliases) === canonicalId) {
      return override;
    }
  }
  return undefined;
}

export function resolveRuleAction(
  rule: PreToolRule,
  profile: ProfileName,
  profileConfig?: ProfileConfig,
): RuleAction {
  const override = findRuleOverride(rule.id, profileConfig);
  const cfgProfileAction = override?.action?.[profile];
  const cfgDefaultAction = override?.action?.default;
  const profileAction = rule.action[profile];
  const rawAction =
    cfgProfileAction === "block" || cfgProfileAction === "warn" || cfgProfileAction === "off"
      ? cfgProfileAction
      : cfgDefaultAction === "block" || cfgDefaultAction === "warn" || cfgDefaultAction === "off"
        ? cfgDefaultAction
        : profileAction === "block" || profileAction === "warn" || profileAction === "off"
          ? profileAction
          : rule.action.default;
  if (WARN_ONLY_RULE_IDS.has(rule.id) && rawAction === "block") {
    return "warn";
  }
  return rawAction;
}

export function resolveRuleMemory(
  rule: PreToolRule,
  profile: ProfileName,
  profileConfig?: ProfileConfig,
): string {
  const override = findRuleOverride(rule.id, profileConfig);
  const cfgProfileMemory = override?.memory?.[profile];
  if (typeof cfgProfileMemory === "string" && cfgProfileMemory.trim()) {
    return cfgProfileMemory.trim();
  }
  const cfgDefaultMemory = override?.memory?.default;
  if (typeof cfgDefaultMemory === "string" && cfgDefaultMemory.trim()) {
    return cfgDefaultMemory.trim();
  }

  if (typeof rule.memory === "string") {
    return rule.memory.trim();
  }
  const profileMemory = rule.memory[profile];
  if (typeof profileMemory === "string" && profileMemory.trim()) {
    return profileMemory.trim();
  }
  return typeof rule.memory.default === "string" ? rule.memory.default.trim() : "";
}

export function resolveRuleSkill(
  rule: PreToolRule,
  profileConfig?: ProfileConfig,
): string {
  const override = findRuleOverride(rule.id, profileConfig);
  if (typeof override?.skill === "string" && override.skill.trim()) {
    return override.skill.trim();
  }
  return rule.skill;
}

export function resolveRuleNote(
  rule: PreToolRule,
  profile: ProfileName,
  profileConfig?: ProfileConfig,
): string {
  const override = findRuleOverride(rule.id, profileConfig);
  const profileNote = override?.note?.[profile];
  if (typeof profileNote === "string" && profileNote.trim()) {
    return profileNote.trim();
  }
  const defaultNote = override?.note?.default;
  if (typeof defaultNote === "string" && defaultNote.trim()) {
    return defaultNote.trim();
  }
  return "";
}

export function formatMemorySuffix(memoryId: string | undefined): string {
  const trimmed = memoryId?.trim();
  return trimmed ? ` (memory: ${trimmed})` : "";
}

/**
 * Enforce the `<= 5`-line message cap on every rule message (Part 1.4 / §2.3).
 */
export function capRuleMessage(rawMessage: string): string {
  const normalized = rawMessage.replace(/\r\n/g, "\n").trim();
  const lines = normalized.split("\n");
  if (lines.length <= 5) return normalized;
  return lines.slice(0, 5).join("\n");
}

// ── Decision Log ──────────────────────────────────────────────

export function appendDecisionLog(logPath: string, entry: DecisionLogEntry): void {
  const dir = dirname(logPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf-8");
}

/**
 * Read decision-log entries from `logPath`, remapping any legacy rule ids in `evaluated`,
 * `matched`, and `rule_error:<id>` notes through `ruleAliases`.
 */
export function readDecisionLog(
  logPath: string = defaultDecisionLogPath(),
  opts?: {
    ruleAliases?: Record<string, string>;
    profileConfig?: ProfileConfig;
    profilesPath?: string;
  },
): DecisionLogEntry[] {
  if (!existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf-8");
  let aliases = opts?.ruleAliases ?? opts?.profileConfig?.ruleAliases;
  if (!aliases && opts?.profilesPath) {
    aliases = loadProfileConfig(opts.profilesPath).ruleAliases;
  }

  const out: DecisionLogEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as DecisionLogEntry;
      if (!entry || typeof entry !== "object") continue;
      const evaluated = Array.isArray(entry.evaluated)
        ? entry.evaluated.map((id) => resolveCanonicalRuleId(id, aliases))
        : [];
      const matched = Array.isArray(entry.matched)
        ? entry.matched.map((m) => ({
            ...m,
            id: resolveCanonicalRuleId(m.id, aliases),
          }))
        : [];
      const notes = Array.isArray(entry.notes)
        ? entry.notes.map((n) => {
            if (n.startsWith("rule_error:")) {
              const rawId = n.slice("rule_error:".length);
              return `rule_error:${resolveCanonicalRuleId(rawId, aliases)}`;
            }
            return n;
          })
        : undefined;

      out.push({
        ...entry,
        evaluated,
        matched,
        ...(notes ? { notes } : {}),
      });
    } catch {
      /* skip malformed JSONL line */
    }
  }
  return out;
}

// ── Pre-Tool Hook Execution (Parts 1 & 2) ─────────────────────

export interface CollectStorePathsOptions {
  /** Called when `AI_LOADOUT_STORE` is skipped due to overly broad resolution. */
  onWarning?: (msg: string) => void;
}

function checkEnvStoreBreadth(resolvedPath: string): string | null {
  const parsed = parse(resolvedPath);
  if (
    resolvedPath === parsed.root ||
    parsed.base === "" ||
    /^[a-zA-Z]:[\\/]?$/.test(resolvedPath) ||
    resolvedPath === "/"
  ) {
    return "AI_LOADOUT_STORE skipped (filesystem_root): refusing filesystem root as memory store";
  }
  const normTarget = normalizePreToolPath(resolvedPath);
  const normHome = normalizePreToolPath(resolve(homedir()));
  if (normTarget && normHome && normTarget === normHome) {
    return "AI_LOADOUT_STORE skipped (home_dir): refusing home directory as memory store";
  }
  if (existsSync(join(resolvedPath, ".git"))) {
    return "AI_LOADOUT_STORE skipped (repo_root): refusing repository root (.git) as memory store";
  }
  return null;
}

export function collectStorePaths(
  profileConfig: ProfileConfig,
  extraStorePaths?: string[],
  opts?: CollectStorePathsOptions,
): string[] {
  const out = new Set<string>();
  out.add(`${HOMEDIR_SLASH}/.claude/projects/*/memory`);

  for (const p of profileConfig.storePaths) {
    if (p.trim()) out.add(p.trim());
  }
  const envStore = process.env.AI_LOADOUT_STORE?.trim();
  if (envStore) {
    const resolvedEnvStore = resolve(envStore);
    const breadthWarning = checkEnvStoreBreadth(resolvedEnvStore);
    if (breadthWarning) {
      opts?.onWarning?.(breadthWarning);
    } else {
      out.add(resolvedEnvStore);
    }
  }
  if (extraStorePaths) {
    for (const p of extraStorePaths) {
      if (p.trim()) out.add(p.trim());
    }
  }
  return [...out];
}

export function prenormalizeStorePaths(storePaths: string[]): string[] {
  const out: string[] = [];
  for (const sp of storePaths) {
    if (!sp || sp.includes("*")) continue;
    const norm = normalizePreToolPath(sp).toLowerCase();
    if (norm) out.push(norm);
  }
  return out;
}

/**
 * Execute the PreToolUse hook pipeline in-process.
 *
 * Failure policy (Part 2):
 *   - Fail open (`error_open`, exit 0) on any error before a block rule matches
 *     (unreadable stdin, bad profile config, crash in parser) and on the warn layer.
 *   - Fail closed (`error_closed`, exit 2) once a block rule has matched, even if a
 *     later step errors.
 *   - Never emit a JSON `permissionDecision: "deny"` together with exit 2.
 *   - Hard internal timeout (default 300 ms) that fails open and logs `timeout`.
 */
export function runPreTool(opts: PreToolOptions = {}): PreToolResult {
  const startPerf = performance.now();
  const nowMs = opts.nowMs ?? Date.now();
  const writeLog = opts.logWriter ?? appendDecisionLog;

  const envTimeout = Number(process.env.AI_LOADOUT_PRETOOL_TIMEOUT_MS);
  const timeoutMs =
    opts.timeoutMs ??
    (Number.isFinite(envTimeout) && envTimeout > 0
      ? envTimeout
      : DEFAULT_PRETOOL_TIMEOUT_MS);

  const rawStdin = opts.stdinJson ?? "";
  let inputHash = "";
  let parsedToolInput: Record<string, unknown> | undefined;
  let profile: ProfileName = "default";
  let session = "";
  let toolName = "unknown";
  let mode: HookMode = "enforce";
  const evaluated: string[] = [];
  const matched: MatchedRuleRecord[] = [];
  const notes: string[] = [];

  const elapsedMs = (stepMultiplier = 1): number => {
    const realElapsed = performance.now() - startPerf;
    const simulated = (opts.simulatedElapsedMs ?? 0) * stepMultiplier;
    return Math.round((realElapsed + simulated) * 100) / 100;
  };

  const safeWriteLog = (
    outcome: DecisionOutcome,
    latency: number,
  ): { entry: DecisionLogEntry; logFailed: boolean } => {
    if (!inputHash) {
      inputHash = parsedToolInput
        ? hashToolInput(parsedToolInput)
        : hashToolInput(rawStdin);
    }
    const logPath = opts.logPath ? resolve(opts.logPath) : defaultDecisionLogPath();
    const entry: DecisionLogEntry = {
      ts: new Date(nowMs).toISOString(),
      profile,
      session,
      tool: toolName,
      mode,
      evaluated,
      matched,
      outcome,
      latency_ms: latency,
      input_hash: inputHash,
      ...(notes.length > 0 ? { notes } : {}),
    };
    try {
      writeLog(logPath, entry);
      return { entry, logFailed: false };
    } catch {
      return { entry, logFailed: true };
    }
  };

  // ── 1. Validate mode & parse stdin + profile config (Pre-match: fail open) ──
  let payload: PreToolStdinPayload;
  let profileConfig: ProfileConfig;
  let parsedCommand: ParsedBashCommand | undefined;
  let writePayload: WritePayload | undefined;
  let cwd = process.cwd();

  try {
    const rawMode = (opts.mode ?? "enforce").trim().toLowerCase();
    if (rawMode !== "enforce" && rawMode !== "log-only") {
      notes.push("invalid_mode");
      throw new Error(`Invalid mode: ${rawMode}`);
    }
    mode = rawMode;

    payload = parsePreToolStdin(rawStdin);
    parsedToolInput = payload.tool_input;
    toolName = payload.tool_name;
    session = payload.session_id ?? "";
    cwd = payload.cwd && payload.cwd.trim() ? payload.cwd.trim() : process.cwd();

    // ── 2. Read-only tool pass-through (zero disk I/O, before Bash parsing) ──
    if (READ_ONLY_TOOLS.has(toolName)) {
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        passThrough: true,
        profile,
        outcome: "pass_through",
      };
    }

    // ── 3. Parse Bash command (and pass through read-only Bash with zero disk I/O) or extract Write/Edit payload ──
    if (toolName === "Bash") {
      const rawCmd =
        typeof payload.tool_input.command === "string"
          ? payload.tool_input.command
          : "";
      const parser = opts.bashParser ?? parseBashCommand;
      parsedCommand = parser(rawCmd);

      if (isBashCommandReadOnly(parsedCommand)) {
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
          passThrough: true,
          profile,
          outcome: "pass_through",
        };
      }
    } else {
      writePayload = extractWritePayload(toolName, payload.tool_input);
    }

    profileConfig = loadProfileConfig(opts.profilesPath, {
      onWarning: (w) => {
        notes.push(`config_warning:${w}`);
      },
    });
    profile = resolveProfile(cwd, profileConfig);

    // Check internal timeout before matching
    if (elapsedMs(1) > timeoutMs) {
      const { entry } = safeWriteLog("timeout", elapsedMs(1));
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        passThrough: false,
        profile,
        outcome: "timeout",
        logEntry: entry,
      };
    }
  } catch {
    notes.push("pre_match_error");
    const { entry } = safeWriteLog("error_open", elapsedMs(1));
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      passThrough: false,
      profile,
      outcome: "error_open",
      logEntry: entry,
    };
  }

  // ── 4. Evaluate rule table ──────────────────────────────────
  const rules = opts.rules ?? PRETOOL_RULES;
  const storePaths = collectStorePaths(profileConfig, opts.storePaths, {
    onWarning: (w) => {
      notes.push(`config_warning:${w}`);
    },
  });
  const normalizedStorePaths = prenormalizeStorePaths(storePaths);
  const repliesDir =
    opts.repliesDir ?? profileConfig.repliesDir ?? defaultRepliesDir();
  const matchInput: RuleMatchInput = {
    toolName,
    toolInput: payload.tool_input,
    cwd,
    profile,
    parsedCommand,
    writePayload,
    storePaths,
    normalizedStorePaths,
    repliesDir,
    profileConfig,
    nowMs,
    recordNote: (n: string) => {
      notes.push(n);
    },
  };

  let blockMatched = false;
  let hadPostBlockError = false;
  let hadPreBlockError = false;
  let hadWarnError = false;
  const blockMessages: string[] = [];
  const warnMessages: string[] = [];

  for (let idx = 0; idx < rules.length; idx++) {
    const rule = rules[idx];
    if (!rule.tools.includes(toolName)) continue;

    const action = resolveRuleAction(rule, profile, profileConfig);
    if (action === "off") continue;

    // Hard internal timeout check before evaluating each rule (unless a block rule already matched)
    if (!blockMatched && elapsedMs(idx + 2) > timeoutMs) {
      const { entry } = safeWriteLog("timeout", elapsedMs(idx + 2));
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        passThrough: false,
        profile,
        outcome: "timeout",
        logEntry: entry,
      };
    }

    evaluated.push(rule.id);

    try {
      const rawRes = rule.match(matchInput);
      const res: RuleMatchResult =
        typeof rawRes === "boolean" ? { matched: rawRes } : rawRes;

      if (res.matched) {
        matched.push({ id: rule.id, layer: rule.layer, action });
        const rawMsg =
          typeof rule.message === "function"
            ? rule.message(res, matchInput)
            : rule.message;
        const cappedBase = capRuleMessage(rawMsg);
        const noteLine = resolveRuleNote(rule, profile, profileConfig);
        const msg = noteLine ? `${cappedBase}\n${noteLine}` : cappedBase;

        if (action === "block") {
          blockMatched = true;
          blockMessages.push(msg);
        } else if (action === "warn") {
          warnMessages.push(msg);
        }
      }
    } catch {
      notes.push(`rule_error:${rule.id}`);
      if (blockMatched) {
        // Fail closed: a block rule has already matched, so a later error becomes error_closed
        hadPostBlockError = true;
      } else if (action === "warn" || rule.layer === "B") {
        // Fail open on the warn layer
        hadWarnError = true;
      } else {
        // Error before any block rule matched: fail open
        hadPreBlockError = true;
        break;
      }
    }
  }

  // Final timeout check if no block rule matched
  if (!blockMatched && elapsedMs(rules.length + 2) > timeoutMs) {
    const { entry } = safeWriteLog("timeout", elapsedMs(rules.length + 2));
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      passThrough: false,
      profile,
      outcome: "timeout",
      logEntry: entry,
    };
  }

  let outcome: DecisionOutcome;
  if (blockMatched) {
    outcome = hadPostBlockError ? "error_closed" : "block";
  } else if (hadPreBlockError || hadWarnError) {
    outcome = "error_open";
  } else if (warnMessages.length > 0) {
    outcome = "warn";
  } else {
    outcome = "allow";
  }

  const finalLatency = elapsedMs(rules.length + 2);
  const { entry, logFailed } = safeWriteLog(outcome, finalLatency);

  if (logFailed) {
    if (blockMatched) {
      // Fail closed: even if logging fails after a block rule matched, exit 2
      outcome = "error_closed";
      entry.outcome = "error_closed";
    } else {
      // Fail open: logging failed on allow/warn -> error_open, exit 0
      outcome = "error_open";
      entry.outcome = "error_open";
    }
  }

  // ── 5. Mode enforcement & output formatting ─────────────────
  if (mode === "log-only") {
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      passThrough: false,
      profile,
      outcome,
      logEntry: entry,
    };
  }

  if (blockMatched) {
    // Part 2.3: NEVER emit a JSON permissionDecision: "deny" together with exit 2.
    // Emit only exit 2 + stderr message.
    const stderrText =
      (blockMessages.join("\n\n") || "[loadout-os pre-tool] Blocked by policy.") +
      "\n";
    return {
      exitCode: 2,
      stdout: "",
      stderr: stderrText,
      passThrough: false,
      profile,
      outcome,
      logEntry: entry,
    };
  }

  if (outcome === "warn" && warnMessages.length > 0) {
    const stdoutJson = JSON.stringify({
      suppressOutput: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: warnMessages.join("\n\n"),
      },
    });
    return {
      exitCode: 0,
      stdout: stdoutJson,
      stderr: "",
      passThrough: false,
      profile,
      outcome: "warn",
      logEntry: entry,
    };
  }

  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    passThrough: false,
    profile,
    outcome,
    logEntry: entry,
  };
}
