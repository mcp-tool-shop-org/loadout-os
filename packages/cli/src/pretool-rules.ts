/**
 * Pre-tool rule table — Layer A hard blocks and Layer B soft reminders.
 *
 * Rules:
 *   1. unreviewed-merge   | warn-only | confirms a recorded review pass matches PR head
 *   2. quote-gate         | Layer A   | blocks verbatim quoting of configured speakers
 *   3. memory-shell-write | Layer A   | blocks direct shell writes into memory stores
 *   4. future-stamp       | Layer A   | blocks tool-stamped timestamps > 5 min ahead of OS clock
 *   5. release-reminder   | Layer B   | reminds before publish / release / tag push
 *
 * Per-profile actions, memory ids, skills, and extra notes are configured in
 * `~/.ai-loadout/profiles.json` (`AI_LOADOUT_PROFILES_PATH`). Shipped defaults carry
 * only `default` actions and neutral messages with no hard-coded profile names or memory ids.
 */

import fs, {
  closeSync,
  existsSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultRepliesDir,
  formatMemorySuffix,
  normalizePreToolPath,
  prenormalizeStorePaths,
  resolveRuleMemory,
  type PreToolRule,
  type RuleMatchInput,
  type RuleMatchResult,
} from "./pretool.js";
import {
  extractSedWriteTargets,
  parseBashCommand,
  parseSedArgs,
  sedScriptHasExecuteCommand,
  type CommandSegment,
} from "./pretool-fast.js";

const HOMEDIR_SLASH = homedir().replace(/\\/g, "/");

// ════════════════════════════════════════════════════════════════
// Rule 1: unreviewed-merge (warn-only across all profiles)
// ════════════════════════════════════════════════════════════════

function isExecutableNamed(token: string, expectedName: string): boolean {
  const norm = token.replace(/\\/g, "/").toLowerCase();
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  const stripped = base.replace(/\.(?:ps1|sh|cmd|bat|exe|mjs|cjs|js|py)$/i, "");
  return stripped === expectedName.toLowerCase();
}

export interface UnreviewedMergeHit {
  detail: string;
  headSha?: string;
  repo?: string;
  prNumber?: string;
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function extractMergeHitFromSegment(seg: CommandSegment): UnreviewedMergeHit | null {
  if (seg.tokens.length === 0) return null;

  // 1. Check if any token invokes `gatemerge` (directly or via pwsh/bash/sh/node wrapper)
  let gatemergeIdx = -1;
  for (let i = 0; i < seg.tokens.length; i++) {
    if (isExecutableNamed(seg.tokens[i], "gatemerge")) {
      gatemergeIdx = i;
      break;
    }
  }
  if (gatemergeIdx !== -1) {
    const after = seg.tokens.slice(gatemergeIdx + 1);
    let headSha: string | undefined;
    let repo: string | undefined;
    let prNumber: string | undefined;
    const positional: string[] = [];

    for (let i = 0; i < after.length; i++) {
      const a = after[i];
      if (
        (a === "--head" || a === "-Head" || a === "--match-head-commit") &&
        after[i + 1]
      ) {
        const val = after[++i];
        if (HEX_SHA_RE.test(val)) headSha = val.toLowerCase();
      } else if (a.startsWith("--head=") || a.startsWith("--match-head-commit=")) {
        const val = a.slice(a.indexOf("=") + 1);
        if (HEX_SHA_RE.test(val)) headSha = val.toLowerCase();
      } else if ((a === "--repo" || a === "-Repo" || a === "-R") && after[i + 1]) {
        repo = after[++i];
      } else if (a.startsWith("--repo=")) {
        repo = a.slice("--repo=".length);
      } else if ((a === "--pr" || a === "-Pr") && after[i + 1]) {
        prNumber = after[++i].replace(/^#/, "");
      } else if (a.startsWith("--pr=")) {
        prNumber = a.slice("--pr=".length).replace(/^#/, "");
      } else if (!a.startsWith("-")) {
        positional.push(a);
      }
    }

    // `gatemerge.sh <owner/repo> <pr> <expected-head-prefix>`
    if (!repo && positional.length >= 1 && !/^\d+$/.test(positional[0])) {
      repo = positional[0];
    }
    if (!prNumber) {
      const prTok = positional.find((t) => /^#?\d+$/.test(t));
      if (prTok) prNumber = prTok.replace(/^#/, "");
    }
    if (!headSha) {
      if (positional.length >= 3 && HEX_SHA_RE.test(positional[2])) {
        headSha = positional[2].toLowerCase();
      } else {
        const hexTok = positional.find((t) => /^[0-9a-f]{7,40}$/i.test(t) && !/^\d+$/.test(t));
        if (hexTok) headSha = hexTok.toLowerCase();
      }
    }
    return { detail: seg.raw || seg.tokens[gatemergeIdx], headSha, repo, prNumber };
  }

  // 2. Check `gh [flags] pr merge ...`
  if (isExecutableNamed(seg.tokens[0], "gh")) {
    const args = seg.tokens.slice(1);
    let idx = 0;
    let repo: string | undefined;
    while (idx < args.length) {
      const a = args[idx];
      if ((a === "-R" || a === "--repo") && args[idx + 1]) {
        repo = args[idx + 1];
        idx += 2;
      } else if (a.startsWith("--repo=")) {
        repo = a.slice("--repo=".length);
        idx += 1;
      } else if (a.startsWith("-R") && a.length > 2) {
        repo = a.slice(2);
        idx += 1;
      } else if (a === "--hostname") {
        idx += 2;
      } else if (a.startsWith("-")) {
        idx += 1;
      } else {
        break;
      }
    }
    if (args[idx] === "pr" && args[idx + 1] === "merge") {
      let headSha: string | undefined;
      let prNumber: string | undefined;
      for (let i = idx + 2; i < args.length; i++) {
        const a = args[i];
        if (
          (a === "--match-head-commit" || a === "--head") &&
          args[i + 1]
        ) {
          const val = args[++i];
          if (HEX_SHA_RE.test(val)) headSha = val.toLowerCase();
        } else if (a.startsWith("--match-head-commit=") || a.startsWith("--head=")) {
          const val = a.slice(a.indexOf("=") + 1);
          if (HEX_SHA_RE.test(val)) headSha = val.toLowerCase();
        } else if ((a === "-R" || a === "--repo") && args[i + 1]) {
          repo = args[++i];
        } else if (a.startsWith("--repo=")) {
          repo = a.slice("--repo=".length);
        } else if (a.startsWith("-R") && a.length > 2) {
          repo = a.slice(2);
        } else if (
          a === "-t" ||
          a === "--subject" ||
          a === "-b" ||
          a === "--body" ||
          a === "-F" ||
          a === "--body-file" ||
          a === "-A" ||
          a === "--author-email"
        ) {
          i++;
        } else if (!a.startsWith("-")) {
          const urlMatch = a.match(/(?:^|\/)([^/]+)\/([^/]+)\/pull\/(\d+)(?:$|\/|\?)/i);
          if (urlMatch) {
            if (!repo) repo = `${urlMatch[1]}/${urlMatch[2]}`;
            if (!prNumber) prNumber = urlMatch[3];
          } else if (/^#?\d+$/.test(a) && !prNumber) {
            prNumber = a.replace(/^#/, "");
          }
        }
      }
      return { detail: seg.raw || "gh pr merge", headSha, repo, prNumber };
    }
  }

  return null;
}

/**
 * Scan `repliesDir` for any `.md` review reply whose first line names the same
 * repository and PR number (`#<pr>`) and contains `PASS at <head8>` matching `headSha`
 * (comparing at least 7–8 leading hex chars).
 */
export function hasReviewPassAtHead(
  repliesDir: string | undefined,
  headSha: string,
  repo?: string,
  prNumber?: string,
): boolean {
  if (!repliesDir || !repliesDir.trim()) return false;
  const cleanHead = headSha.trim().toLowerCase();
  if (!HEX_SHA_RE.test(cleanHead)) return false;
  const head8 = cleanHead.slice(0, 8);

  const repoShort = (repo ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\.git$/i, "")
    .split("/")
    .filter(Boolean)
    .pop()
    ?.toLowerCase();
  const cleanPr = (prNumber ?? "").trim().replace(/^#/, "");
  if (!repoShort || !/^\d+$/.test(cleanPr)) {
    return false;
  }

  let entries: string[];
  try {
    entries = readdirSync(repliesDir);
  } catch {
    return false;
  }

  const escapedRepo = repoShort.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const repoRe = new RegExp(`(?:^|[^a-z0-9_-])${escapedRepo}(?:$|[^a-z0-9_-])`, "i");
  const prRe = new RegExp(`(?:#|\\bPR\\s*#?)${cleanPr}\\b`, "i");
  const head7 = head8.slice(0, 7);

  const mdNames = entries.filter((name) => name.endsWith(".md"));
  if (mdNames.length === 0) return false;

  // Partition candidates into filename-hint priority tiers so matching or
  // newest-mtime replies are opened first without scanning older unrelated files.
  const tier0: string[] = [];
  const tier1: string[] = [];
  const tier2: string[] = [];
  for (const name of mdNames) {
    const lower = name.toLowerCase();
    const hasRepo = lower.includes(repoShort);
    const hasPr = new RegExp(`(?:^|[^0-9])${cleanPr}(?:$|[^0-9])`).test(lower);
    const hasHead = head7.length >= 7 && lower.includes(head7);
    if ((hasRepo && hasPr) || hasHead) {
      tier0.push(name);
    } else if (hasRepo || hasPr) {
      tier1.push(name);
    } else {
      tier2.push(name);
    }
  }

  const sortNewestFirst = (names: string[]): string[] => {
    if (names.length <= 1) return names;
    const withMtime = names.map((name) => {
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(join(repliesDir, name)).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { name, mtimeMs };
    });
    withMtime.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name.localeCompare(a.name);
    });
    return withMtime.map((x) => x.name);
  };

  const buf = Buffer.allocUnsafe(256);
  for (const tier of [tier0, tier1, tier2]) {
    if (tier.length === 0) continue;
    const ordered = sortNewestFirst(tier);
    for (const name of ordered) {
      const fullPath = join(repliesDir, name);
      let fd: number | null = null;
      try {
        fd = fs.openSync(fullPath, "r");
        const bytesRead = readSync(fd, buf, 0, 256, 0);
        if (bytesRead <= 0) continue;
        const headText = buf.subarray(0, bytesRead).toString("utf-8");
        const nlIdx = headText.indexOf("\n");
        const firstLine = (nlIdx === -1 ? headText : headText.slice(0, nlIdx)).trim();
        const m = firstLine.match(/\bPASS\s+at\s+([0-9a-f]{7,40})\b/i);
        if (m && m[1]) {
          const replySha = m[1].toLowerCase();
          const cmpLen = Math.min(8, head8.length, replySha.length);
          if (
            cmpLen >= 7 &&
            replySha.slice(0, cmpLen) === head8.slice(0, cmpLen) &&
            repoRe.test(firstLine) &&
            prRe.test(firstLine)
          ) {
            return true;
          }
        }
      } catch {
        /* ignore unreadable file */
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
  return false;
}

export function matchUnreviewedMerge(ctx: RuleMatchInput): RuleMatchResult {
  const rawCmd =
    typeof ctx.toolInput.command === "string" ? ctx.toolInput.command : "";
  if (rawCmd && !/merge/i.test(rawCmd)) {
    return { matched: false };
  }

  const repliesDir = ctx.repliesDir ?? defaultRepliesDir();
  const segments = ctx.parsedCommand?.segments ?? [];
  for (const seg of segments) {
    const hit = extractMergeHitFromSegment(seg);
    if (hit) {
      const effectiveRepo =
        hit.repo ??
        (ctx.cwd
          ? normalizePreToolPath(ctx.cwd).split("/").filter(Boolean).pop()
          : undefined);
      if (
        repliesDir &&
        hit.headSha &&
        hasReviewPassAtHead(repliesDir, hit.headSha, effectiveRepo, hit.prNumber)
      ) {
        return { matched: false };
      }
      return { matched: true, detail: hit.detail };
    }
  }

  return { matched: false };
}

export const UNREVIEWED_MERGE_RULE: PreToolRule = {
  id: "unreviewed-merge",
  layer: "A",
  tools: ["Bash"],
  action: {
    default: "warn",
  },
  memory: {},
  skill: "none",
  skillNoneReason:
    "Merge verification is enforced inline unless a review skill is configured in profiles.json.",
  message: (_res, ctx) => {
    const memId = resolveRuleMemory(UNREVIEWED_MERGE_RULE, ctx.profile, ctx.profileConfig);
    const memSuffix = formatMemorySuffix(memId);
    return [
      `[unreviewed-merge] REMINDER: Confirm a recorded review pass matches the exact PR head commit before merging${memSuffix}.`,
      "Pass `--match-head-commit <head8>` (or `gatemerge <repo> <pr> <head8>`) with a matching `PASS at <head8>` reply to suppress.",
    ].join("\n");
  },
  match: matchUnreviewedMerge,
};

// ════════════════════════════════════════════════════════════════
// Rule 2: quote-gate (Layer A — configurable speaker quote guard)
// ════════════════════════════════════════════════════════════════

/**
 * Files that legitimately contain the patterns because they document or test them
 * (loadout-os's own quote-gate rule/test files; additional suffixes come from profiles.json).
 */
export const QUOTE_GATE_ALLOWLIST_SUFFIXES: readonly string[] = [
  "packages/cli/src/pretool-rules.ts",
  "packages/cli/src/tests/pretool.test.ts",
];

/**
 * Shipped default speaker list for speech-verb attributions: pronouns and generic role nouns only,
 * with no personal names. Additional speakers come from `quoteGate.speakers` in `profiles.json`.
 */
export const DEFAULT_QUOTE_GATE_SPEAKERS: readonly string[] = [
  "He",
  "She",
  "They",
  "the User",
];

/**
 * Shipped default named-speaker list for name-only quote-gate branches (P1 possessive-words,
 * P1 word-block, P2 possessive speech-noun, P2 line-start, P2 dated): empty by default.
 * Configured names come from `quoteGate.namedSpeakers` in `profiles.json`.
 */
export const DEFAULT_QUOTE_GATE_NAMED_SPEAKERS: readonly string[] = [];

const PUBLISHING_CMD =
  /\bgit\s+(commit|tag|notes)\b|\bgh\s+(pr|issue|release|gist)\b/i;

const P1_QUICK_RE = /\b(?:words|block)\b/i;

// Negation in the 70-char run-up
const NEGATION = new RegExp(
  String.raw`\b(?:never|not|no|don'?t|do\s+not|forbid\w*|void|stop|without|instead\s+of` +
    String.raw`|rather\s+than|avoid\w*|quoting|quote|paraphrase\w*)\b`,
  "i",
);

// P3 - emphasised markdown block quote
const P3_SOURCE = String.raw`^\s*>\s*\*{1,2}[\"\u201c]`;
const P3_RE = new RegExp(P3_SOURCE, "gm");

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledQuoteGatePatterns {
  p1Re: RegExp | null;
  attributionRe: RegExp | null;
}

const QUOTE_GATE_PATTERN_CACHE = new Map<string, CompiledQuoteGatePatterns>();

export function compileQuoteGatePatterns(
  speakers: readonly string[] = DEFAULT_QUOTE_GATE_SPEAKERS,
  namedSpeakers: readonly string[] = DEFAULT_QUOTE_GATE_NAMED_SPEAKERS,
): CompiledQuoteGatePatterns {
  const cleanedSpeakers = speakers.map((s) => s.trim()).filter(Boolean);
  const cleanedNamed = namedSpeakers.map((s) => s.trim()).filter(Boolean);
  const cacheKey = `${cleanedSpeakers.join("\0")}\x01${cleanedNamed.join("\0")}`;
  const cached = QUOTE_GATE_PATTERN_CACHE.get(cacheKey);
  if (cached) return cached;

  const subjectSet = new Set<string>();
  const pronounPossessiveSet = new Set<string>();
  const namedSpeakerSet = new Set<string>();

  for (const raw of cleanedSpeakers) {
    const stem = raw.replace(/^the\s+/i, "").trim();
    if (!stem) continue;
    const lower = stem.toLowerCase();
    if (lower === "he") {
      subjectSet.add("He");
      pronounPossessiveSet.add("His");
    } else if (lower === "his") {
      pronounPossessiveSet.add("His");
    } else if (lower === "she") {
      subjectSet.add("She");
      pronounPossessiveSet.add("Her");
    } else if (lower === "her") {
      pronounPossessiveSet.add("Her");
    } else if (lower === "they") {
      subjectSet.add("They");
      pronounPossessiveSet.add("Their");
    } else if (lower === "their") {
      pronounPossessiveSet.add("Their");
    } else {
      subjectSet.add(escapeRegexLiteral(stem));
    }
  }

  for (const raw of cleanedNamed) {
    const stem = raw.replace(/^the\s+/i, "").trim();
    if (!stem) continue;
    namedSpeakerSet.add(escapeRegexLiteral(stem));
  }

  const allSubjects = [...subjectSet];
  const pronounPossessives = [...pronounPossessiveSet];
  const namedStems = [...namedSpeakerSet];

  const p1Parts: string[] = [];
  if (pronounPossessives.length > 0) {
    p1Parts.push(String.raw`\b(?:${pronounPossessives.join("|")})\s+words`);
  }
  if (namedStems.length > 0) {
    const namedAlt = namedStems.join("|");
    p1Parts.push(String.raw`\b(?:${namedAlt})'s\s+words`);
    p1Parts.push(String.raw`\b${namedStems[0]}'?s?-word\s+block`);
  }
  const p1Re = p1Parts.length > 0 ? new RegExp(p1Parts.join("|"), "gi") : null;

  const attrParts: string[] = [];
  if (allSubjects.length > 0) {
    attrParts.push(
      String.raw`(?:the\s+)?\b(?:${allSubjects.join("|")})` +
        String.raw`\s+(?:said|replied|answered|asked|corrected|ruled|objected` +
        String.raw`|challenged|directed|wrote|added|noted|told|put\s+it` +
        String.raw`|cut\s+it\s+off|pushed\s+back|framed\s+it|called\s+it)`,
    );
  }

  const possBranches: string[] = [];
  if (pronounPossessives.length > 0) {
    possBranches.push(String.raw`\b(?:${pronounPossessives.join("|")})`);
  }
  if (namedStems.length > 0) {
    possBranches.push(String.raw`\b(?:${namedStems.join("|")})`);
  }
  if (possBranches.length > 0) {
    attrParts.push(
      String.raw`(?:${possBranches.join("|")})'?s?\s+` +
        String.raw`(?:words|reply|answer|verdict|correction|phrasing|directive` +
        String.raw`|live\s+word|own\s+rule|point|question)\s*[:\u2014-]`,
    );
  }

  if (namedStems.length > 0) {
    const namedAlt = namedStems.join("|");
    attrParts.push(
      String.raw`(?:^|\n)\s*(?:\*\*)?(?:The\s+)?\b(?:${namedAlt})(?:\*\*)?\s*:`,
    );
    attrParts.push(
      String.raw`\(?\s*(?:\*\*)?(?:The\s+)?\b(?:${namedAlt})\s*[,(]?\s*` +
        String.raw`(?:20\d\d-\d\d-\d\d|\d\d-\d\d)\b[^\"\u201c\n:]{0,40}?\)?(?:\*\*)?\s*[:\u2014-]?` +
        String.raw`\s*(?:\*{1,2})?\s*(?=[\"\u201c][^\s\"\u201d])`,
    );
  }

  const attributionRe =
    attrParts.length > 0 ? new RegExp(attrParts.join("|"), "gim") : null;

  const compiled = { p1Re, attributionRe };
  QUOTE_GATE_PATTERN_CACHE.set(cacheKey, compiled);
  return compiled;
}

const FIRST_PERSON =
  /\b(?:I|I'?m|I'?ve|I'?ll|I'?d|my|me|myself|mine|we|we'?re|we'?ve|our|us|let'?s)\b/i;

const OPEN_QUOTE = /["\u201c]/;

export interface QuoteViolation {
  rule: "P1" | "P2" | "P3";
  line: string;
}

export function quotedSpanAfter(
  text: string,
  pos: number,
  window: number = 80,
): string | null {
  const len = text.length;
  const limit = Math.min(len, pos + window);
  let openIdx = -1;
  for (let i = Math.max(0, pos); i < limit; i++) {
    const code = text.charCodeAt(i);
    if (code === 34 || code === 0x201c) {
      openIdx = i;
      break;
    }
  }
  if (openIdx === -1) return null;
  const start = openIdx + 1;
  for (let i = start; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 34 || code === 0x201c || code === 0x201d) {
      return text.slice(start, i);
    }
  }
  return null;
}

export function isSpeechSpan(span: string): boolean {
  if (FIRST_PERSON.test(span)) return true;
  const words = span.trim().split(/\s+/).filter(Boolean);
  return words.length > 6;
}

function lineOf(text: string, pos: number): string {
  const start = pos <= 0 ? 0 : text.lastIndexOf("\n", pos - 1) + 1;
  const end = text.indexOf("\n", pos);
  return text
    .slice(start, end !== -1 ? end : text.length)
    .trim()
    .slice(0, 150);
}

export function findQuoteViolations(
  text: string,
  speakers: readonly string[] = DEFAULT_QUOTE_GATE_SPEAKERS,
  namedSpeakers: readonly string[] = DEFAULT_QUOTE_GATE_NAMED_SPEAKERS,
): QuoteViolation[] {
  if (!text) return [];
  const { p1Re, attributionRe } = compileQuoteGatePatterns(speakers, namedSpeakers);
  const hits: QuoteViolation[] = [];

  if (p1Re && P1_QUICK_RE.test(text)) {
    p1Re.lastIndex = 0;
    for (const m of text.matchAll(p1Re)) {
      const start = m.index ?? 0;
      const runUp = text.slice(Math.max(0, start - 70), start);
      if (NEGATION.test(runUp)) continue;
      hits.push({ rule: "P1", line: lineOf(text, start) });
    }
  }

  if (OPEN_QUOTE.test(text)) {
    if (attributionRe) {
      attributionRe.lastIndex = 0;
      for (const m of text.matchAll(attributionRe)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        const span = quotedSpanAfter(text, end);
        if (span && isSpeechSpan(span)) {
          hits.push({ rule: "P2", line: lineOf(text, start) });
        }
      }
    }

    if (text.includes(">")) {
      P3_RE.lastIndex = 0;
      for (const m of text.matchAll(P3_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        const span = quotedSpanAfter(text, end - 1);
        if (span && FIRST_PERSON.test(span)) {
          hits.push({ rule: "P3", line: lineOf(text, start) });
        }
      }
    }
  }

  if (hits.length === 0) return [];

  const seen = new Set<string>();
  const out: QuoteViolation[] = [];
  for (const h of hits) {
    if (seen.has(h.line)) continue;
    seen.add(h.line);
    out.push(h);
  }
  return out;
}

function allQuoteGateAllowlistSuffixes(extraSuffixes?: readonly string[]): string[] {
  const out = QUOTE_GATE_ALLOWLIST_SUFFIXES.map((s) => s.toLowerCase());
  if (extraSuffixes) {
    for (const s of extraSuffixes) {
      const norm = s.trim().replace(/\\/g, "/").toLowerCase();
      if (norm) out.push(norm);
    }
  }
  return out;
}

export function isQuoteGateAllowlisted(
  filePath?: string,
  extraSuffixes?: readonly string[],
): boolean {
  if (!filePath) return false;
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  return allQuoteGateAllowlistSuffixes(extraSuffixes).some((s) => norm.endsWith(s));
}

export function bashTargetsQuoteGateAllowlisted(
  cmd: string,
  extraSuffixes?: readonly string[],
): boolean {
  const norm = cmd.replace(/\\/g, "/").toLowerCase();
  return allQuoteGateAllowlistSuffixes(extraSuffixes).some((s) => norm.includes(s));
}

export function quoteTextsFromTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  extraAllowlistSuffixes?: readonly string[],
): string[] {
  if (toolName === "Write") {
    return [typeof toolInput.content === "string" ? toolInput.content : ""];
  }
  if (toolName === "Edit") {
    return [typeof toolInput.new_string === "string" ? toolInput.new_string : ""];
  }
  if (toolName === "MultiEdit") {
    const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [];
    const out: string[] = [];
    for (const item of edits) {
      if (item && typeof item === "object") {
        const ns = (item as Record<string, unknown>).new_string;
        if (typeof ns === "string") out.push(ns);
      }
    }
    return out;
  }
  if (toolName === "Bash") {
    const cmd = typeof toolInput.command === "string" ? toolInput.command : "";
    if (!PUBLISHING_CMD.test(cmd) || bashTargetsQuoteGateAllowlisted(cmd, extraAllowlistSuffixes)) {
      return [];
    }
    // Unescape `\"` inside `git commit -m "... \"...\" ..."`
    return [cmd.replace(/\\"/g, '"')];
  }
  return [];
}

export function matchQuoteGate(ctx: RuleMatchInput): RuleMatchResult {
  const extraAllowlist = ctx.profileConfig?.quoteGate?.allowlistSuffixes;
  const filePath =
    ctx.writePayload?.filePath ??
    (typeof ctx.toolInput.file_path === "string" ? ctx.toolInput.file_path : undefined);
  if (isQuoteGateAllowlisted(filePath, extraAllowlist)) {
    return { matched: false };
  }

  const speakers = ctx.profileConfig?.quoteGate?.speakers ?? DEFAULT_QUOTE_GATE_SPEAKERS;
  const namedSpeakers =
    ctx.profileConfig?.quoteGate?.namedSpeakers ?? DEFAULT_QUOTE_GATE_NAMED_SPEAKERS;
  const texts = quoteTextsFromTool(ctx.toolName, ctx.toolInput, extraAllowlist);
  const violations: QuoteViolation[] = [];
  for (const t of texts) {
    violations.push(...findQuoteViolations(t, speakers, namedSpeakers));
  }

  if (violations.length === 0) {
    return { matched: false };
  }

  const first = violations[0];
  return {
    matched: true,
    detail: `[${first.rule}] ${first.line}`,
  };
}

export const QUOTE_GATE_RULE: PreToolRule = {
  id: "quote-gate",
  layer: "A",
  tools: ["Write", "Edit", "MultiEdit", "Bash"],
  action: {
    default: "block",
  },
  memory: {},
  skill: "none",
  skillNoneReason:
    "Verbatim-quote guard enforced at write/commit time; no procedural skill workflow applies.",
  message: (res, ctx) => {
    const memId = resolveRuleMemory(QUOTE_GATE_RULE, ctx.profile, ctx.profileConfig);
    const memSuffix = formatMemorySuffix(memId);
    return [
      `[quote-gate] BLOCKED: Never reproduce a configured speaker's words verbatim in any artifact${memSuffix}.`,
      `  ${res.detail ?? "[P1/P2/P3] quote violation"}`,
      'THE FIX: Write the decision or outcome ("They chose X because Y"), never the verbatim utterance.',
      "Carve-outs: present-tense trigger phrases (<=6 words), labelled speaker-authored specs, plain non-emphasised block quotes.",
    ].join("\n");
  },
  match: matchQuoteGate,
};

// ════════════════════════════════════════════════════════════════
// Rule 3: memory-shell-write (Layer A)
// ════════════════════════════════════════════════════════════════

const CLAUDE_PROJECT_MEMORY_RE =
  /(?:^|[\s'"`=:(/\\~])(?:\.claude\/projects\/[^/\s'"]+\/memory)(?:$|\/|[\s'"`):;])/i;

function expandEnvHomeInText(s: string): string {
  return s
    .replace(/%USERPROFILE%/gi, HOMEDIR_SLASH)
    .replace(/\$\{?USERPROFILE\}?/g, HOMEDIR_SLASH)
    .replace(/\$\{?HOME\}?/g, HOMEDIR_SLASH)
    .replace(/(^|[\s'"`=:(])~\//g, `$1${HOMEDIR_SLASH}/`);
}

function resolveCandidateWithCwd(
  candidatePath: string,
  effectiveCwd?: string,
): string {
  const normCandidate = normalizePreToolPath(candidatePath);
  if (!normCandidate) return "";
  // Already absolute (POSIX `/` or Windows `x:/`)
  if (normCandidate.startsWith("/") || /^[a-zA-Z]:\//.test(normCandidate)) {
    return posix.normalize(normCandidate);
  }
  if (!effectiveCwd) return normCandidate;
  const normCwd = normalizePreToolPath(effectiveCwd);
  if (!normCwd) return normCandidate;
  return posix.normalize(`${normCwd}/${normCandidate}`);
}

function matchesStoreNorm(normCandidate: string, normStores: string[]): boolean {
  if (!normCandidate) return false;
  const lower = normCandidate.toLowerCase();
  if (/\/\.claude\/projects\/[^/]+\/memory(?:$|\/)/i.test(lower)) {
    return true;
  }
  for (const normStore of normStores) {
    if (lower === normStore || lower.startsWith(normStore + "/")) {
      return true;
    }
  }
  return false;
}

/**
 * True if `candidatePath` is inside `~/.claude/projects/<slug>/memory/**`
 * or inside any configured store path from `profiles.json` / `storePaths`
 * (resolving relative candidates against `effectiveCwd` when provided — #25 P2.6).
 */
export function isMemoryStorePath(
  candidatePath: string,
  storePaths: string[],
  effectiveCwd?: string,
  prenormalizedStores?: string[],
): boolean {
  if (!candidatePath || !candidatePath.trim()) return false;
  const trimmed = candidatePath.trim();

  // #25 P2.9: A sed substitution expression `s/.../.../` or `s|...|...|` is not a file path
  if (/^s[/|#@!,;]/i.test(trimmed)) {
    return false;
  }

  const expanded = expandEnvHomeInText(trimmed).replace(/\\/g, "/").replace(/\/+/g, "/");
  if (CLAUDE_PROJECT_MEMORY_RE.test(expanded)) {
    return true;
  }

  const normStores = prenormalizedStores ?? prenormalizeStorePaths(storePaths);
  const directNorm = normalizePreToolPath(trimmed);
  if (matchesStoreNorm(directNorm, normStores)) {
    return true;
  }

  if (effectiveCwd) {
    const resolvedNorm = resolveCandidateWithCwd(trimmed, effectiveCwd);
    if (matchesStoreNorm(resolvedNorm, normStores)) {
      return true;
    }
  }

  return false;
}

/**
 * True if arbitrary script text (e.g. a `python -c` or heredoc body) mentions
 * a memory store path (or writes to a relative file while `effectiveCwd` is inside a store — #25 P2.6, P2.8).
 */
export function textMentionsMemoryStorePath(
  text: string,
  storePaths: string[],
  effectiveCwd?: string,
  prenormalizedStores?: string[],
): boolean {
  if (!text) return false;
  const slashText = expandEnvHomeInText(text)
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
  if (CLAUDE_PROJECT_MEMORY_RE.test(slashText)) {
    return true;
  }
  const normStores = prenormalizedStores ?? prenormalizeStorePaths(storePaths);
  const lowerText = slashText.toLowerCase();
  for (const normStore of normStores) {
    if (normStore.length >= 4 && lowerText.includes(normStore)) {
      return true;
    }
    // Also match MSYS form `/e/...` if normStore is `e:/...`
    if (/^[a-z]:\//.test(normStore)) {
      const msysStore = `/${normStore[0]}/${normStore.slice(3)}`;
      if (lowerText.includes(msysStore)) return true;
    }
  }

  // #25 P2.6: If `effectiveCwd` is itself inside a memory store, check whether quoted literals
  // in the script reference relative store files (e.g. `'BOARD.md'`, `'MEMORY.md'`, `'./foo.md'`)
  if (
    effectiveCwd &&
    isMemoryStorePath(effectiveCwd, storePaths, undefined, normStores)
  ) {
    const quotedLiterals = text.matchAll(/['"]([^'"\n]{1,200})['"]/g);
    for (const m of quotedLiterals) {
      const lit = (m[1] ?? "").trim();
      if (!lit || /^[waxr+b]+$/i.test(lit) || lit === "utf-8" || lit === "utf8") {
        continue;
      }
      if (
        /(?:\.(?:md|json|yaml|yml|txt|bak)$|^(?:BOARD|MEMORY|index)\b|^\.\.?\/)/i.test(
          lit,
        )
      ) {
        const resolved = resolveCandidateWithCwd(lit, effectiveCwd);
        if (matchesStoreNorm(resolved, normStores)) {
          return true;
        }
      }
    }
  }

  return false;
}

// #25 P2.5: Expanded Python/Node write calls including nested parens inside `open(...)`,
// `shutil.copy|move`, `os.replace|remove|unlink|rename`, `Path.unlink|rename|replace|write_bytes|write_text`,
// and `fs.unlink|unlinkSync|copyFile|copyFileSync|rename|renameSync|rm|rmSync|truncate|truncateSync`.
// #28 FN-1: Content inside `open(...)` before the mode argument may itself contain up to two levels of
// nested parens (e.g. `open(str(Path('<store>/MEMORY.md')), 'w')`).
// #28 FN-2: The `open(...)` content and the comma/mode-string run-up are allowed to span `\r\n` so a
// multi-line call (e.g. a heredoc or `-c` string broken across lines) is still matched.
// #28 FN-4: `Path(...).open('w')` (and other receiver-style `.open(<mode>)` calls where the mode is the
// first and only argument, i.e. no leading filename arg / comma) is matched via a dedicated alternative.
const INLINE_SCRIPT_WRITE_CALL_RE =
  /\bopen\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\)){1,240}?,\s*(?:mode\s*=\s*)?['"](?:[wax+]|r\+[b]*)[b+]*['"]|\.\s*open\s*\(\s*(?:mode\s*=\s*)?['"](?:[wax+]|r\+[b]*)[b+]*['"]|\.(?:write_text|write_bytes|unlink|rename|replace)\s*\(|\bshutil\s*\.\s*(?:copy|copy2|copyfile|copytree|move|rmtree)\s*\(|\bos\s*\.\s*(?:replace|remove|unlink|rename|renames)\s*\(|\b(?:fs|fsp|fsPromises)\s*\.\s*(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlink|unlinkSync|copyFile|copyFileSync|cp|cpSync|rename|renameSync|rm|rmSync|truncate|truncateSync)\s*\(|\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlinkSync|copyFileSync|renameSync|rmSync)\s*\(/i;

const POWERSHELL_WRITE_RE =
  /\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|Rename-Item|New-Item|Clear-Content|sc|ac|ri|del|erase)\b|\[System\.IO\.File\]\s*::\s*(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|Copy|Move|Delete|Replace)/i;

// #25 P2.7: Added `restore`, `switch`, `apply`, `am`, `cherry-pick`, `pull`
const GIT_STORE_WRITE_SUBCOMMANDS = new Set([
  "commit",
  "checkout",
  "reset",
  "revert",
  "clean",
  "rm",
  "mv",
  "merge",
  "rebase",
  "stash",
  "restore",
  "switch",
  "apply",
  "am",
  "cherry-pick",
  "pull",
]);

const MUTATING_FIND_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fls",
  "-fprintf",
]);

/**
 * Unwrap leading command wrappers (`env`, `command`, `nohup`, `nice`, `time`, `xargs`)
 * so wrapped commands like `env rm <store>/x` or `xargs rm <store>/x` are inspected (#25 P2.4).
 */
function unwrapSegmentTokens(
  tokens: string[],
  rawTokens: string[],
): { tokens: string[]; rawTokens: string[]; usedXargs: boolean } {
  let idx = 0;
  let usedXargs = false;

  while (idx < tokens.length) {
    const t = tokens[idx];
    if (isExecutableNamed(t, "env")) {
      idx++;
      while (idx < tokens.length) {
        const a = tokens[idx];
        if (a === "-u" || a === "--unset" || a === "-C" || a === "--chdir" || a === "-S") {
          idx += 2;
        } else if (a.startsWith("-")) {
          idx++;
        } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
          idx++;
        } else {
          break;
        }
      }
      continue;
    }
    if (
      isExecutableNamed(t, "command") ||
      isExecutableNamed(t, "nohup") ||
      isExecutableNamed(t, "time")
    ) {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        idx++;
      }
      continue;
    }
    if (isExecutableNamed(t, "nice")) {
      idx++;
      while (idx < tokens.length) {
        if (tokens[idx] === "-n" || tokens[idx] === "--adjustment") {
          idx += 2;
        } else if (tokens[idx].startsWith("-")) {
          idx++;
        } else {
          break;
        }
      }
      continue;
    }
    if (isExecutableNamed(t, "xargs")) {
      usedXargs = true;
      idx++;
      while (idx < tokens.length) {
        const a = tokens[idx];
        if (
          a === "-I" ||
          a === "-L" ||
          a === "-n" ||
          a === "-P" ||
          a === "-s" ||
          a === "-a" ||
          a === "--arg-file" ||
          a === "-d" ||
          a === "--delimiter"
        ) {
          idx += 2;
        } else if (a.startsWith("-")) {
          idx++;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }

  return {
    tokens: tokens.slice(idx),
    rawTokens: rawTokens.slice(idx),
    usedXargs,
  };
}

function extractSedTargetFilesAndWriteTargets(args: string[]): {
  hasInPlace: boolean;
  hasExecute: boolean;
  hasUnknownOption: boolean;
  hasMissingOptionArg: boolean;
  candidates: string[];
} {
  const parsed = parseSedArgs(args);
  let hasExecute = false;
  const targetFiles = [...parsed.targetFiles];

  for (const sc of parsed.scripts) {
    if (sedScriptHasExecuteCommand(sc)) {
      hasExecute = true;
    }
    for (const wt of extractSedWriteTargets(sc)) {
      if (wt && wt !== "<sed-w>") {
        targetFiles.push(wt);
      }
    }
  }

  return {
    hasInPlace: parsed.hasInPlace,
    hasExecute,
    hasUnknownOption: parsed.hasUnknownOption,
    hasMissingOptionArg: parsed.hasMissingOptionArg,
    candidates: targetFiles,
  };
}

interface CwdTracker {
  current: string;
  previous: string;
  stack: string[];
}

function advanceCwdTracker(
  seg: CommandSegment,
  tracker: CwdTracker,
  _initialCwd: string,
): void {
  if (seg.tokens.length === 0) return;
  const cmd = seg.tokens[0];
  if (cmd === "popd") {
    // #28 FN-8: Real bash/`popd` on an empty directory stack errors ("directory stack empty") and
    // leaves the current directory unchanged — it must NOT reset the tracked cwd back to the
    // original start directory (`cd <store>; popd; rm BOARD.md` still runs `rm` inside the store).
    if (tracker.stack.length === 0) {
      return;
    }
    tracker.previous = tracker.current;
    tracker.current = tracker.stack.pop()!;
    return;
  }
  if (cmd === "cd") {
    if (seg.tokens.length === 1 || seg.tokens[1] === "~") {
      tracker.previous = tracker.current;
      tracker.current = HOMEDIR_SLASH;
      return;
    }
    if (seg.tokens[1] === "-") {
      const prev = tracker.previous;
      tracker.previous = tracker.current;
      tracker.current = prev;
      return;
    }
    const targetDir = seg.tokens[1];
    const rawTargetDir = seg.rawTokens[1];
    const candidate =
      rawTargetDir && /^[A-Za-z]:\\/.test(rawTargetDir) ? rawTargetDir : targetDir;
    const resolved = resolveCandidateWithCwd(candidate, tracker.current);
    if (resolved) {
      tracker.previous = tracker.current;
      tracker.current = resolved;
    }
    return;
  }
  if (cmd === "pushd" && seg.tokens.length >= 2) {
    const targetDir = seg.tokens[1];
    const rawTargetDir = seg.rawTokens[1];
    const candidate =
      rawTargetDir && /^[A-Za-z]:\\/.test(rawTargetDir) ? rawTargetDir : targetDir;
    const resolved = resolveCandidateWithCwd(candidate, tracker.current);
    if (resolved) {
      tracker.stack.push(tracker.current);
      tracker.previous = tracker.current;
      tracker.current = resolved;
    }
  }
}

const INLINE_WRITE_CALL_GLOBAL_RE = new RegExp(
  INLINE_SCRIPT_WRITE_CALL_RE.source,
  "gi",
);

/**
 * FP-MSW-1: Inspect inline Python/Node script text that mentions a store path and
 * contains write API calls. Returns `false` only when every write call in the script
 * has an explicit string-literal write target and none of those targets is a memory store.
 */
function inlineScriptWritesToStore(
  scriptText: string,
  isStore: (p: string) => boolean,
  mentionsStore: (t: string) => boolean,
): boolean {
  if (!mentionsStore(scriptText) || !INLINE_SCRIPT_WRITE_CALL_RE.test(scriptText)) {
    return false;
  }

  INLINE_WRITE_CALL_GLOBAL_RE.lastIndex = 0;
  let inspectedCount = 0;

  for (const m of scriptText.matchAll(INLINE_WRITE_CALL_GLOBAL_RE)) {
    inspectedCount++;
    const matchText = m[0];
    const startIdx = m.index ?? 0;

    // 1. `open(<arg1>, <write-mode>)`
    if (/^open\b/i.test(matchText)) {
      // #28 FN-1: Allow up to two levels of wrapper calls (e.g. `open(str(Path('<path>')), 'w')`)
      // between `open(` and the string-literal path argument.
      const openLit = matchText.match(
        /^open\s*\(\s*(?:(?:str|Path|os\.fspath)\s*\(\s*){0,2}(['"])([^'"\n]+)\1\s*\)*\s*,/i,
      );
      if (!openLit) return true;
      const target = openLit[2]!;
      if (isStore(target) || mentionsStore(target)) return true;
      continue;
    }

    // 2. `.write_text(`, `.write_bytes(`, `.unlink(`, `.rename(`, `.replace(`
    if (matchText.startsWith(".")) {
      const before = scriptText.slice(Math.max(0, startIdx - 240), startIdx);
      const recvMatch = before.match(/\bPath\s*\(\s*(['"])([^'"\n]+)\1\s*\)\s*$/);
      if (!recvMatch) return true;
      const recvTarget = recvMatch[2]!;
      if (isStore(recvTarget) || mentionsStore(recvTarget)) return true;
      if (/^\.(?:rename|replace)\s*\(/i.test(matchText)) {
        const after = scriptText.slice(
          startIdx + matchText.length,
          startIdx + matchText.length + 240,
        );
        const dstMatch = after.match(/^\s*(?:Path\s*\(\s*)?(['"])([^'"\n]+)\1/);
        if (!dstMatch) return true;
        const dstTarget = dstMatch[2]!;
        if (isStore(dstTarget) || mentionsStore(dstTarget)) return true;
      }
      continue;
    }

    const afterCall = scriptText.slice(
      startIdx + matchText.length,
      startIdx + matchText.length + 400,
    );

    // 3. Copy calls (`shutil.copy*`, `fs.copyFile*`, `fs.cp*`): 1st arg is read (src), 2nd arg is write (dst)
    if (
      /^(?:shutil\s*\.\s*(?:copy|copy2|copyfile|copytree)|(?:(?:fs|fsp|fsPromises)\s*\.\s*)?(?:copyFile|copyFileSync|cp|cpSync))\s*\($/i.test(
        matchText,
      )
    ) {
      const twoArg = afterCall.match(
        /^\s*(['"])([^'"\n]+)\1\s*,\s*(['"])([^'"\n]+)\3/,
      );
      if (!twoArg) return true;
      const dstTarget = twoArg[4]!;
      if (isStore(dstTarget) || mentionsStore(dstTarget)) return true;
      continue;
    }

    // 4. Move / rename / replace calls (`shutil.move`, `os.replace|rename|renames`, `fs.rename*`): mutates both src and dst
    if (
      /^(?:shutil\s*\.\s*move|os\s*\.\s*(?:replace|rename|renames)|(?:(?:fs|fsp|fsPromises)\s*\.\s*)?(?:rename|renameSync))\s*\($/i.test(
        matchText,
      )
    ) {
      const twoArg = afterCall.match(
        /^\s*(['"])([^'"\n]+)\1\s*,\s*(['"])([^'"\n]+)\3/,
      );
      if (!twoArg) return true;
      const srcTarget = twoArg[2]!;
      const dstTarget = twoArg[4]!;
      if (
        isStore(srcTarget) ||
        mentionsStore(srcTarget) ||
        isStore(dstTarget) ||
        mentionsStore(dstTarget)
      ) {
        return true;
      }
      continue;
    }

    // 5. Single-target write/delete calls (`shutil.rmtree`, `os.remove|unlink`, `fs.writeFile*`, `fs.unlink*`, `fs.rm*`, `fs.truncate*`, etc.)
    const oneArg = afterCall.match(/^\s*(['"])([^'"\n]+)\1/);
    if (!oneArg) return true;
    const target = oneArg[2]!;
    if (isStore(target) || mentionsStore(target)) return true;
  }

  return inspectedCount === 0;
}

// #28 FN-5: `dump` removed — a script that "dumps" data can just as plausibly write/overwrite its
// target as read it, so an unverifiable (missing on-disk) script named e.g. `dump.py` is no longer
// presumed read-only by name alone.
const READONLY_SCRIPT_NAME_RE =
  /(?:^|[/\\_-])(?:count|check|validate|lint|inspect|verify|analyze|report|stats|list|show|scan|audit|read|get|find|search|parse|diff|status|health)(?:$|[_.-])/i;
const MUTATING_SCRIPT_NAME_RE =
  /(?:^|[/\\_-])(?:mutate|write|edit|delete|remove|rm|patch|update|overwrite|wipe|clean|clear|truncate|modify|rewrite|fix|create|add|insert|append|drop|reset|mv|move|copy|cp)(?:$|[_.-])/i;

/**
 * FP-MSW-2 & #28 FN-3/FN-5: Determine whether a script file invocation (`python <script> <store>` or
 * `node <script> <store>`) is read-only.
 *
 * On-disk script content is always inspected first and wins over `--check` / `--dry-run` / `--read-only`
 * flags (#28 FN-3: `python mutate.py --check <store>/BOARD.md` must not be waved through on the flag
 * alone). When the script cannot be read from disk, a name that matches the mutating-verb list is never
 * treated as read-only — even with one of those flags present — and only otherwise do the flags grant
 * read-only status. Failing all of that, an unverifiable script defaults to "not read-only" (block)
 * unless its name unambiguously matches the read-only-verb list (#28 FN-5).
 */
function isReadOnlyScriptInvocation(
  scriptArg: string,
  allArgs: string[],
  effectiveCwd: string,
): boolean {
  const resolvedScript = isAbsolute(scriptArg)
    ? scriptArg
    : resolve(effectiveCwd || process.cwd(), scriptArg);
  if (existsSync(resolvedScript)) {
    try {
      const content = readFileSync(resolvedScript, "utf-8");
      return !INLINE_SCRIPT_WRITE_CALL_RE.test(content);
    } catch {
      /* fall through to name/flag heuristics */
    }
  }

  const base = scriptArg.replace(/\\/g, "/").split("/").pop() ?? "";
  if (MUTATING_SCRIPT_NAME_RE.test(base)) {
    return false;
  }

  if (
    allArgs.includes("--dry-run") ||
    allArgs.includes("--check") ||
    allArgs.includes("--read-only")
  ) {
    return true;
  }

  return READONLY_SCRIPT_NAME_RE.test(base);
}

const POWERSHELL_NON_COPY_WRITE_RE =
  /\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Rename-Item|New-Item|Clear-Content|sc|ac|ri|del|erase)\b|\[System\.IO\.File\]\s*::\s*(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|Move|Delete|Replace)/i;

/**
 * #28 FN-7: Scan `$name = '<literal>'` / `$name = "<literal>"` assignments anywhere in the script and
 * return a map of lower-cased variable name -> last-assigned string literal, so a destination like
 * `Copy-Item src.txt $dest` can be resolved back to the store path `$dest` was assigned.
 */
function extractPowershellVarAssignments(psText: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of psText.matchAll(/\$([A-Za-z_]\w*)\s*=\s*(['"])([^'"\n]+)\2/g)) {
    map.set(m[1]!.toLowerCase(), m[3]!);
  }
  return map;
}

/**
 * #28 FN-7: Resolve a (possibly quoted) token to its literal value, substituting a bare `$varName`
 * reference with its last-assigned string literal from `varMap` when known. Leaves the token
 * unresolved (as-is) when it is not a simple `$varName` or no matching assignment was found, so
 * unverifiable variables keep their prior (non-blocking) behavior.
 */
function resolvePowershellValue(token: string, varMap: Map<string, string>): string {
  const stripped = token.replace(/^['"]|['"]$/g, "");
  const varMatch = stripped.match(/^\$([A-Za-z_]\w*)$/);
  if (varMatch) {
    return varMap.get(varMatch[1]!.toLowerCase()) ?? stripped;
  }
  return stripped;
}

/**
 * FP-MSW-3 & #28 FN-6/FN-7: Inspect PowerShell script text for writes to a memory store while allowing
 * `Copy-Item` / `[System.IO.File]::Copy` from a memory store to a non-store destination.
 */
function powershellScriptWritesToStore(
  psText: string,
  isStore: (p: string) => boolean,
  mentionsStore: (t: string) => boolean,
): boolean {
  if (!mentionsStore(psText)) return false;
  if (!POWERSHELL_WRITE_RE.test(psText) && !/(?:^|[^-])>{1,2}\s*\S/.test(psText)) {
    return false;
  }

  const varMap = extractPowershellVarAssignments(psText);

  // #28 FN-6: Split into `;`/newline-separated pipeline chains first, then into `|`-separated stages
  // within each chain, so a mutating cmdlet fed via pipeline (e.g. `Get-Item '<store>/x' | Remove-Item`)
  // can still be matched against the store mention carried by an earlier stage of the SAME chain.
  const chains = psText
    .split(/[\r\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const chain of chains) {
    const chainMentionsStore = mentionsStore(chain);
    const stages = chain
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);

    for (const stmt of stages) {
      // 1. Check redirection `>` / `>>` in this stage
      for (const rm of stmt.matchAll(/(?:^|[^-])>{1,2}\s*(['"]?[^'"\s;|]+['"]?)/g)) {
        const target = (rm[1] ?? "").replace(/^['"]|['"]$/g, "");
        if (!target || isStore(target) || mentionsStore(target)) {
          return true;
        }
      }

      // 2. Check non-copy mutating cmdlets / .NET calls
      if (POWERSHELL_NON_COPY_WRITE_RE.test(stmt)) {
        if (mentionsStore(stmt)) return true;
        const withoutEnvVars = stmt.replace(/\$env:[A-Za-z_]\w*/gi, "");
        if (/\$[A-Za-z_]\w*/.test(withoutEnvVars)) return true;

        // #28 FN-6: A bare mutating cmdlet with no explicit positional target (relying on the
        // object piped in from an earlier stage, e.g. `... | Remove-Item`) inherits the store
        // mention of its pipeline chain. Skip common value-taking parameters (e.g. `-ErrorAction
        // SilentlyContinue`) so their option values are not mistaken for a positional path target.
        const cmdletMatch = stmt.match(POWERSHELL_NON_COPY_WRITE_RE);
        const restAfterCmdlet = cmdletMatch
          ? stmt.slice((cmdletMatch.index ?? 0) + cmdletMatch[0].length).trim()
          : "";
        const restTokens = restAfterCmdlet.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
        const positionalAfterCmdlet: string[] = [];
        for (let i = 0; i < restTokens.length; i++) {
          const tok = restTokens[i]!;
          if (
            /^-(?:ErrorAction|WarningAction|InformationAction|Encoding|Filter|Include|Exclude|OutVariable|PipelineVariable|ea|wa)$/i.test(
              tok,
            )
          ) {
            i++;
          } else if (tok.startsWith("-")) {
            continue;
          } else {
            positionalAfterCmdlet.push(tok);
          }
        }
        if (positionalAfterCmdlet.length === 0 && chainMentionsStore) {
          return true;
        }
      }

      // 3. Check `Copy-Item` (allow when copying FROM store TO an explicit non-store destination)
      if (/\bCopy-Item\b/i.test(stmt)) {
        const destNamed = stmt.match(
          /(?:^|\s)-(?:Destination|Dest)\s+(['"][^'"]+['"]|\S+)/i,
        );
        if (destNamed) {
          // #28 FN-7: Resolve a `-Destination $var` reference back to its assigned literal;
          // block if it resolves to a store OR still contains an unresolved non-env `$variable`.
          const dest = resolvePowershellValue(destNamed[1]!, varMap);
          const destNoEnv = dest.replace(/\$env:[A-Za-z_]\w*/gi, "");
          if (isStore(dest) || mentionsStore(dest) || /\$[A-Za-z_]\w*/.test(destNoEnv)) {
            return true;
          }
          continue;
        }
        const tokens = stmt.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
        const copyIdx = tokens.findIndex((t) => /^Copy-Item$/i.test(t));
        const pathArgs: string[] = [];
        for (let i = copyIdx + 1; i < tokens.length; i++) {
          const tok = tokens[i]!;
          if (/^-(?:Path|LiteralPath)$/i.test(tok)) {
            if (tokens[i + 1]) pathArgs.push(tokens[++i]!.replace(/^['"]|['"]$/g, ""));
          } else if (/^-(?:Filter|Include|Exclude|ErrorAction|WarningAction)$/i.test(tok)) {
            i++;
          } else if (tok.startsWith("-")) {
            continue;
          } else {
            pathArgs.push(tok.replace(/^['"]|['"]$/g, ""));
          }
        }
        if (pathArgs.length < 2) return true;
        // #28 FN-7: Resolve a positional `Copy-Item src $dest` destination back to its assigned literal;
        // block if it resolves to a store OR still contains an unresolved non-env `$variable`.
        const dest = resolvePowershellValue(pathArgs[pathArgs.length - 1]!, varMap);
        const destNoEnv = dest.replace(/\$env:[A-Za-z_]\w*/gi, "");
        if (isStore(dest) || mentionsStore(dest) || /\$[A-Za-z_]\w*/.test(destNoEnv)) {
          return true;
        }
        continue;
      }

      // 4. Check `[System.IO.File]::Copy(src, dst)`
      if (/\[System\.IO\.File\]\s*::\s*Copy\b/i.test(stmt)) {
        const m = stmt.match(
          /\[System\.IO\.File\]\s*::\s*Copy\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*(['"])([^'"\n]+)\3/i,
        );
        if (!m) return true;
        const dst = resolvePowershellValue(m[4]!, varMap);
        const dstNoEnv = dst.replace(/\$env:[A-Za-z_]\w*/gi, "");
        if (isStore(dst) || mentionsStore(dst) || /\$[A-Za-z_]\w*/.test(dstNoEnv)) {
          return true;
        }
        continue;
      }
    }
  }

  return false;
}

const LOADOUT_CLI_SUBCOMMANDS = new Set([
  "memories",
  "rules",
  "doctor",
  "refresh",
  "report",
  "hook",
  "resolve",
  "explain",
  "usage",
  "dead",
  "overlaps",
  "budget",
  "validate",
  "index",
  "stats",
  "health",
  "sync-summaries",
  "place",
  "move",
  "split",
]);

let VERIFIED_CLI_ENTRYPOINTS_CACHE: Set<string> | null = null;

function normCanonicalPath(p: string): string {
  const slash = p.replace(/\\/g, "/");
  return process.platform === "win32" ? slash.toLowerCase() : slash;
}

/**
 * Resolve the canonical on-disk paths of the installed `loadout-os` and
 * `claude-memories` CLI entrypoints relative to this module's install location.
 */
function getVerifiedCliEntrypoints(): Set<string> {
  if (VERIFIED_CLI_ENTRYPOINTS_CACHE) return VERIFIED_CLI_ENTRYPOINTS_CACHE;
  const verified = new Set<string>();
  const addIfExists = (candidate: string) => {
    try {
      if (existsSync(candidate)) {
        verified.add(normCanonicalPath(realpathSync(candidate)));
      }
    } catch {
      /* ignore unresolvable candidate */
    }
  };

  try {
    const hereDir = dirname(fileURLToPath(import.meta.url));
    // Walk up 0..3 levels to locate the @mcptoolshop/loadout-os package root
    // (covers src/, dist/, dist/chunks/).
    let cliPkgRoot: string | null = null;
    let probe = hereDir;
    for (let depth = 0; depth < 4; depth++) {
      const pkgJsonPath = join(probe, "package.json");
      if (existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as { name?: string };
          if (pkg.name === "@mcptoolshop/loadout-os") {
            cliPkgRoot = probe;
            break;
          }
        } catch {
          /* ignore */
        }
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }

    if (cliPkgRoot) {
      addIfExists(join(cliPkgRoot, "dist", "loadout-os.js"));
      addIfExists(join(cliPkgRoot, "dist", "cli.js"));
      addIfExists(join(cliPkgRoot, "dist", "bin.js"));
      addIfExists(join(cliPkgRoot, "src", "cli.ts"));
      addIfExists(join(cliPkgRoot, "src", "bin.ts"));
      // Monorepo sibling package (@mcptoolshop/claude-memories)
      addIfExists(join(cliPkgRoot, "..", "memories", "dist", "cli.js"));
      addIfExists(join(cliPkgRoot, "..", "memories", "src", "cli.ts"));
      // Installed node_modules sibling or nested claude-memories
      addIfExists(join(cliPkgRoot, "..", "claude-memories", "dist", "cli.js"));
      addIfExists(
        join(cliPkgRoot, "node_modules", "@mcptoolshop", "claude-memories", "dist", "cli.js"),
      );
    }
  } catch {
    /* fail closed: empty verified set */
  }

  VERIFIED_CLI_ENTRYPOINTS_CACHE = verified;
  return verified;
}

/**
 * Verify that `node <scriptArg> [subcommand]` points to a real, canonical,
 * installed `loadout-os` or `claude-memories` CLI entrypoint.
 * Fails closed when the script does not exist or cannot be resolved via `realpathSync`.
 */
function isVerifiedNodeCliInvocation(
  scriptArg: string,
  subcommand: string | undefined,
  effectiveCwd: string,
): boolean {
  if (!scriptArg) return false;
  let candidate = scriptArg.trim();
  if (!candidate) return false;
  if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    candidate = join(homedir(), candidate.slice(2));
  }
  const absPath = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(effectiveCwd || process.cwd(), candidate);

  let canonicalScript: string;
  try {
    canonicalScript = normCanonicalPath(realpathSync(absPath));
  } catch {
    // Nonexistent or unresolvable script path: fail closed (no exemption).
    return false;
  }

  const verified = getVerifiedCliEntrypoints();
  if (!verified.has(canonicalScript)) {
    return false;
  }

  // For generic `cli.{js,mjs,cjs,ts}` basenames, require a recognized CLI subcommand.
  if (/(?:^|\/)cli\.[cm]?[jt]s$/i.test(canonicalScript)) {
    return Boolean(
      subcommand &&
        (LOADOUT_CLI_SUBCOMMANDS.has(subcommand) ||
          subcommand === "--help" ||
          subcommand === "-h" ||
          subcommand === "--version"),
    );
  }
  return true;
}

/**
 * Verify that a direct `loadout-os` or `claude-memories` command invocation is
 * either a bare PATH executable (never `.sh`, `.py`, `.js`, `.mjs`, `.cjs`, `.ps1`, `.bat`)
 * or a path-qualified executable whose canonical `realpathSync` target is in
 * `getVerifiedCliEntrypoints()` (49ac5dbd). Fails closed on any error.
 */
function isVerifiedDirectCliInvocation(cmd0: string, effectiveCwd: string): boolean {
  const trimmed = cmd0.trim();
  if (!trimmed) return false;

  const hasPathSep =
    trimmed.includes("/") || trimmed.includes("\\") || trimmed.startsWith("~");

  if (!hasPathSep) {
    const lower = trimmed.toLowerCase();
    if (lower === "loadout-os" || lower === "claude-memories") {
      return true;
    }
    if (
      process.platform === "win32" &&
      (lower === "loadout-os.cmd" ||
        lower === "loadout-os.exe" ||
        lower === "claude-memories.cmd" ||
        lower === "claude-memories.exe")
    ) {
      return true;
    }
    return false;
  }

  let candidate = trimmed;
  if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    candidate = join(homedir(), candidate.slice(2));
  }
  const absPath = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(effectiveCwd || process.cwd(), candidate);

  try {
    const canonical = normCanonicalPath(realpathSync(absPath));
    return getVerifiedCliEntrypoints().has(canonical);
  } catch {
    return false;
  }
}

function checkSegmentMemoryShellWrite(
  seg: CommandSegment,
  fullRawCommand: string,
  heredocBodies: string[],
  storePaths: string[],
  effectiveCwd: string,
  normStores: string[],
): string | null {
  const isStore = (p: string) =>
    isMemoryStorePath(p, storePaths, effectiveCwd, normStores);
  const mentionsStore = (t: string) =>
    textMentionsMemoryStorePath(t, storePaths, effectiveCwd, normStores);

  // 1. Check output redirections `>` / `>>` / `&>` / `>|` on any segment
  for (const r of seg.redirections) {
    if (r.op.includes(">") && isStore(r.target)) {
      return `redirection ${r.op} ${r.target}`;
    }
  }

  if (seg.tokens.length === 0) return null;

  const unwrapped = unwrapSegmentTokens(seg.tokens, seg.rawTokens);
  if (unwrapped.tokens.length === 0) return null;

  const cmd0 = unwrapped.tokens[0];
  const args = unwrapped.tokens.slice(1);
  const rawArgs = unwrapped.rawTokens.slice(1);

  // Allowed: verified `loadout-os` / `claude-memories` invocation, or `node <verified-cli-entrypoint>` (49ac5dbd)
  if (
    isVerifiedDirectCliInvocation(cmd0, effectiveCwd) ||
    (isExecutableNamed(cmd0, "node") &&
      args[0] &&
      isVerifiedNodeCliInvocation(args[0], args[1], effectiveCwd))
  ) {
    return null;
  }

  // Block spoofed/unverified scripts named `loadout-os.*` or `claude-memories.*` targeting a store (49ac5dbd)
  if (
    isExecutableNamed(cmd0, "loadout-os") ||
    isExecutableNamed(cmd0, "claude-memories")
  ) {
    for (const tok of [...args, ...rawArgs]) {
      if (isStore(tok) || mentionsStore(tok)) {
        return `unverified CLI spoof ${cmd0} targeting memory store (${tok})`;
      }
    }
  }

  // #25 P2.4: Shell wrappers (`bash -c "..."`, `sh -c "..."`, `zsh -c "..."`, `dash -c "..."`, `ksh -c "..."`)
  if (
    isExecutableNamed(cmd0, "bash") ||
    isExecutableNamed(cmd0, "sh") ||
    isExecutableNamed(cmd0, "zsh") ||
    isExecutableNamed(cmd0, "dash") ||
    isExecutableNamed(cmd0, "ksh")
  ) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if ((a === "-c" || (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("c"))) && args[i + 1]) {
        const innerScript = args[i + 1];
        const innerParsed = parseBashCommand(innerScript, true);
        const innerTracker: CwdTracker = {
          current: effectiveCwd,
          previous: effectiveCwd,
          stack: [],
        };
        for (const innerSeg of innerParsed.segments) {
          advanceCwdTracker(innerSeg, innerTracker, effectiveCwd);
          const innerHit = checkSegmentMemoryShellWrite(
            innerSeg,
            innerScript,
            innerParsed.heredocBodies,
            storePaths,
            innerTracker.current,
            normStores,
          );
          if (innerHit) return `${cmd0} -c (${innerHit})`;
        }
      }
    }
  }

  // #25 P2.4 & FP-MSW-3: PowerShell (`pwsh`, `powershell`) targeting a memory store path
  if (isExecutableNamed(cmd0, "pwsh") || isExecutableNamed(cmd0, "powershell")) {
    const segHeredocs = seg.redirections.some((r) => r.op.includes("<<"))
      ? heredocBodies
      : [];
    const psText = [...args, ...segHeredocs].join("\n");
    if (powershellScriptWritesToStore(psText, isStore, mentionsStore)) {
      return `${cmd0} write to memory store`;
    }
  }

  // #25 P2.4: `find <store> ... -delete|-exec`
  if (isExecutableNamed(cmd0, "find")) {
    const hasMutatingFlag = args.some((a) => MUTATING_FIND_FLAGS.has(a));
    if (hasMutatingFlag) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith("-") && (isStore(a) || (rawArgs[i] && isStore(rawArgs[i])))) {
          return `find ${a} (mutating flag)`;
        }
      }
      // `find` with no path arg defaults to `.` (`effectiveCwd`)
      if (isStore(".")) {
        return `find . (mutating flag in store cwd)`;
      }
    }
  }

  // 2. `tee` targeting a memory store path
  if (isExecutableNamed(cmd0, "tee")) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!a.startsWith("-") && (isStore(a) || (rawArgs[i] && isStore(rawArgs[i])))) {
        return `tee ${a}`;
      }
    }
  }

  // 3. `sed -i` / `--in-place`, `sed` with `w`/`W <store-file>` (with or without space), or GNU `sed` execute (`e`) referencing a store (#25 P2.9, 520de402),
  //    plus fail-closed blocking on unknown/abbreviated flags or missing option arguments targeting a memory store (a53b5de8).
  if (isExecutableNamed(cmd0, "sed")) {
    const { hasInPlace, hasExecute, hasUnknownOption, hasMissingOptionArg, candidates } =
      extractSedTargetFilesAndWriteTargets(args);
    const rawExtracted = extractSedTargetFilesAndWriteTargets(rawArgs);
    const allCandidates = [...candidates, ...rawExtracted.candidates];
    const hasFlagUncertainty =
      hasUnknownOption ||
      hasMissingOptionArg ||
      rawExtracted.hasUnknownOption ||
      rawExtracted.hasMissingOptionArg;
    if (hasFlagUncertainty) {
      if (
        allCandidates.some((c) => isStore(c)) ||
        args.some((a) => !a.startsWith("-") && isStore(a)) ||
        rawArgs.some((a) => !a.startsWith("-") && isStore(a)) ||
        mentionsStore(fullRawCommand)
      ) {
        return `sed (unknown/abbreviated flag or missing option argument referencing memory store)`;
      }
    }
    if (hasInPlace || hasExecute || rawExtracted.hasExecute || allCandidates.length > 0) {
      for (const c of allCandidates) {
        if (isStore(c)) {
          return `sed ${hasInPlace ? "-i " : ""}${c}`;
        }
      }
      if ((hasExecute || rawExtracted.hasExecute) && mentionsStore(fullRawCommand)) {
        return `sed execute command referencing memory store`;
      }
      if (hasInPlace && unwrapped.usedXargs && mentionsStore(fullRawCommand)) {
        return `xargs sed -i (store pipeline)`;
      }
    }
  }

  // 4. `rm`, `touch`, `mv`, `cp`, `truncate`, `dd` targeting a memory store path
  if (
    isExecutableNamed(cmd0, "rm") ||
    isExecutableNamed(cmd0, "touch") ||
    isExecutableNamed(cmd0, "mv") ||
    isExecutableNamed(cmd0, "truncate")
  ) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!a.startsWith("-") && (isStore(a) || (rawArgs[i] && isStore(rawArgs[i])))) {
        return `${cmd0} ${a}`;
      }
    }
    // #25 P2.4: `find <store> | xargs rm` where store path was in upstream pipeline segment
    if (unwrapped.usedXargs && mentionsStore(fullRawCommand)) {
      return `xargs ${cmd0} (store pipeline)`;
    }
  }

  if (isExecutableNamed(cmd0, "dd")) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith("of=") && isStore(a.slice(3))) {
        return `dd ${a}`;
      }
      if (rawArgs[i]?.startsWith("of=") && isStore(rawArgs[i].slice(3))) {
        return `dd ${rawArgs[i]}`;
      }
    }
  }

  if (isExecutableNamed(cmd0, "cp")) {
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-t" || a === "--target-directory") {
        const targetDir = args[i + 1];
        if (targetDir && isStore(targetDir)) {
          return `cp -t ${targetDir}`;
        }
        i++;
        continue;
      }
      if (a.startsWith("--target-directory=")) {
        const targetDir = a.slice("--target-directory=".length);
        if (isStore(targetDir)) {
          return `cp ${a}`;
        }
        continue;
      }
      if (!a.startsWith("-")) {
        positional.push(a);
        if (rawArgs[i] && !rawArgs[i].startsWith("-")) {
          positional.push(rawArgs[i]);
        }
      }
    }
    if (positional.length >= 2) {
      const lastArg = args.filter((x) => !x.startsWith("-")).pop();
      const lastRawArg = rawArgs.filter((x) => !x.startsWith("-")).pop();
      if ((lastArg && isStore(lastArg)) || (lastRawArg && isStore(lastRawArg))) {
        return `cp -> ${lastArg ?? lastRawArg}`;
      }
    }
  }

  // 5. `git -C <store> commit|checkout|reset|restore|switch|apply|am|cherry-pick|pull` (#25 P2.7)
  if (isExecutableNamed(cmd0, "git")) {
    let idx = 0;
    const gitDirs: string[] = [];
    while (idx < args.length) {
      const a = args[idx];
      if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
        if (args[idx + 1]) gitDirs.push(args[idx + 1]);
        if (rawArgs[idx + 1]) gitDirs.push(rawArgs[idx + 1]);
        idx += 2;
      } else if (a.startsWith("--git-dir=")) {
        gitDirs.push(a.slice("--git-dir=".length));
        idx += 1;
      } else if (a.startsWith("--work-tree=")) {
        gitDirs.push(a.slice("--work-tree=".length));
        idx += 1;
      } else if (a === "-c") {
        idx += 2;
      } else if (a.startsWith("-")) {
        idx += 1;
      } else {
        break;
      }
    }
    const sub = args[idx];
    if (sub && GIT_STORE_WRITE_SUBCOMMANDS.has(sub)) {
      if (gitDirs.length > 0) {
        if (gitDirs.some((d) => isStore(d))) {
          return `git -C <store> ${sub}`;
        }
      } else if (isStore(".")) {
        return `git ${sub} (in store cwd)`;
      }
    }
  }

  // 6. `python` / `python3` / `py` / `node` (#25 P2.5, P2.6, P2.8, FP-MSW-1, FP-MSW-2)
  if (
    isExecutableNamed(cmd0, "python") ||
    isExecutableNamed(cmd0, "python3") ||
    isExecutableNamed(cmd0, "py") ||
    isExecutableNamed(cmd0, "node")
  ) {
    // Check if running a script file passed a store path as an argument (`python x.py <store>/BOARD.md`)
    const hasInlineFlag = args.some(
      (a) =>
        a === "-c" ||
        a === "-e" ||
        a === "--eval" ||
        a === "-" ||
        (a.startsWith("-") && !a.startsWith("--") && (a.slice(1).includes("c") || a.slice(1).includes("e"))),
    );
    const segHeredocs =
      seg.redirections.some((r) => r.op.includes("<<")) || args.includes("-")
        ? heredocBodies
        : [];
    if (!hasInlineFlag && segHeredocs.length === 0) {
      const nonFlagArgs = args.filter((a) => !a.startsWith("-"));
      const rawNonFlagArgs = rawArgs.filter((a) => !a.startsWith("-"));
      if (nonFlagArgs.length >= 2) {
        const scriptArg = nonFlagArgs[0]!;
        if (!isReadOnlyScriptInvocation(scriptArg, args, effectiveCwd)) {
          for (const a of [...nonFlagArgs.slice(1), ...rawNonFlagArgs.slice(1)]) {
            if (isStore(a) || mentionsStore(a)) {
              return `${cmd0} script targeting memory store (${a})`;
            }
          }
        }
      }
    }

    const combinedScript = [
      seg.raw,
      ...args,
      ...rawArgs,
      ...segHeredocs,
    ].join("\n");
    if (inlineScriptWritesToStore(combinedScript, isStore, mentionsStore)) {
      return `${cmd0} inline/heredoc write to memory store`;
    }
  }

  return null;
}

export function matchMemoryShellWrite(ctx: RuleMatchInput): RuleMatchResult {
  const parsed = ctx.parsedCommand;
  const rawCmd =
    typeof ctx.toolInput.command === "string" ? ctx.toolInput.command : "";
  const heredocBodies = parsed?.heredocBodies ?? [];
  const normStores =
    ctx.normalizedStorePaths ?? prenormalizeStorePaths(ctx.storePaths);

  if (parsed) {
    const tracker: CwdTracker = {
      current: ctx.cwd,
      previous: ctx.cwd,
      stack: [],
    };
    for (const seg of parsed.segments) {
      // #25 P2.6 & FP-MSW-4: Track `cd`, `pushd`, and `popd` across segments
      advanceCwdTracker(seg, tracker, ctx.cwd);

      const hit = checkSegmentMemoryShellWrite(
        seg,
        rawCmd,
        heredocBodies,
        ctx.storePaths,
        tracker.current,
        normStores,
      );
      if (hit) {
        return { matched: true, detail: hit };
      }
    }
  }

  return { matched: false };
}

export const MEMORY_SHELL_WRITE_RULE: PreToolRule = {
  id: "memory-shell-write",
  layer: "A",
  tools: ["Bash"],
  action: {
    default: "block",
  },
  memory: {},
  skill: "none",
  skillNoneReason:
    "Direct shell writes to memory stores are blocked; configure a skill in profiles.json if needed.",
  message: (res, ctx) => {
    const memId = resolveRuleMemory(MEMORY_SHELL_WRITE_RULE, ctx.profile, ctx.profileConfig);
    const memSuffix = formatMemorySuffix(memId);
    return [
      `[memory-shell-write] BLOCKED: Direct shell write into a memory store path is forbidden${memSuffix}.`,
      `  Matched: ${res.detail ?? "shell write targeting memory store"}`,
      "Use `loadout-os memories place|move|sync-summaries` or structured Write/Edit tools instead.",
    ].join("\n");
  },
  match: matchMemoryShellWrite,
};

// ════════════════════════════════════════════════════════════════
// Rule 4: future-stamp (Layer A)
// ════════════════════════════════════════════════════════════════

const FIVE_MINUTES_MS = 5 * 60 * 1000;

export function isStoreOrBoardFile(
  filePath: string | undefined,
  storePaths: string[],
  effectiveCwd?: string,
  prenormalizedStores?: string[],
): boolean {
  if (!filePath || !filePath.trim()) return false;
  // FP-FS-3: Only files inside a memory store are subject to future-stamp; non-store `*board.md` files are ignored.
  return isMemoryStorePath(filePath, storePaths, effectiveCwd, prenormalizedStores);
}

function isValidYmdHms(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Compute the UTC offset in milliseconds (local - UTC) for `America/New_York`
 * at a given year and approximate UTC timestamp using US DST rules
 * (2nd Sunday in March 02:00 EST = 07:00 UTC to 1st Sunday in November 02:00 EDT = 06:00 UTC).
 */
function americaNewYorkOffsetMs(year: number, approxUtcMs: number): number {
  const march1Dow = new Date(Date.UTC(year, 2, 1)).getUTCDay();
  const secondSundayMarch = 8 + ((7 - march1Dow) % 7);
  const dstStartUtc = Date.UTC(year, 2, secondSundayMarch, 7, 0, 0, 0);

  const nov1Dow = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstSundayNov = 1 + ((7 - nov1Dow) % 7);
  const dstEndUtc = Date.UTC(year, 10, firstSundayNov, 6, 0, 0, 0);

  return approxUtcMs >= dstStartUtc && approxUtcMs < dstEndUtc
    ? -4 * 3_600_000 // EDT (UTC-4)
    : -5 * 3_600_000; // EST (UTC-5)
}

/**
 * Resolve a zone token (`ET`, `EST`, `EDT`, `UTC`, `Z`, `±HH:MM`, `±HHMM`, or undefined -> `ET`)
 * to its UTC offset in milliseconds (local - UTC) at the given wall-clock year and UTC guess.
 */
function resolveZoneOffsetMs(
  zoneRaw: string | undefined,
  year: number,
  utcGuessMs: number,
): number | null {
  const z = (zoneRaw ?? "ET").trim().toUpperCase();
  if (!z || z === "ET") {
    const offsetWithEdtGuess = americaNewYorkOffsetMs(
      year,
      utcGuessMs + 4 * 3_600_000,
    );
    return offsetWithEdtGuess;
  }
  if (z === "EST") return -5 * 3_600_000;
  if (z === "EDT") return -4 * 3_600_000;
  if (z === "UTC" || z === "Z") return 0;

  const offMatch = z.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (offMatch) {
    const sign = offMatch[1] === "+" ? 1 : -1;
    const offH = Number(offMatch[2]);
    const offM = Number(offMatch[3]);
    if (offH <= 23 && offM <= 59) {
      return sign * (offH * 60 + offM) * 60_000;
    }
  }
  return null;
}

function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  zoneRaw?: string,
): number | null {
  const utcWall = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const offsetMs = resolveZoneOffsetMs(zoneRaw, year, utcWall);
  if (offsetMs === null) return null;
  return utcWall - offsetMs;
}

function calendarDateInZone(
  epochMs: number,
  zoneRaw?: string,
): { year: number; month: number; day: number } {
  const approxYear = new Date(epochMs).getUTCFullYear();
  const z = (zoneRaw ?? "ET").trim().toUpperCase();
  const offsetMs =
    !z || z === "ET"
      ? americaNewYorkOffsetMs(approxYear, epochMs)
      : (resolveZoneOffsetMs(zoneRaw, approxYear, epochMs) ??
        americaNewYorkOffsetMs(approxYear, epochMs));
  const shifted = new Date(epochMs + offsetMs);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/**
 * Parse a leading tool-stamped timestamp in `rawValue` and ignore any trailing text after it.
 * Accepts at the start of the value (with optional leading `~`):
 *   - `YYYY-MM-DD HH:MM` (plus optional `:SS` and optional zone `ET`, `EST`, `EDT`, `UTC`, `Z`, or `±HH:MM`);
 *   - ISO 8601 with a `T` (`YYYY-MM-DDTHH:MM...` with optional zone);
 *   - time-only `~HH:MM` (with optional zone, defaulting to `ET`) or `HH:MM <zone>`, anchored to the
 *     nearest calendar day (`yesterday`, `today`, `tomorrow`) within ±12h of `nowMs` (#25 P3.11, P3.13);
 *   - a bare `YYYY-MM-DD` (compared at start of day `00:00:00.000 ET` so same-day bare dates pass — #25 P3.13).
 * `ET` (and omitted zones) mean `America/New_York` (handling EST/EDT).
 * Returns `null` if the string has no valid leading timestamp.
 */
export function parseToolStampedTime(
  rawValue: string,
  nowMs: number,
): number | null {
  let s = rawValue.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  } else if (s.startsWith('"') || s.startsWith("'")) {
    s = s.slice(1).trim();
  }
  if (!s) return null;

  // Form 1: Leading ISO 8601 with `T` (`2026-11-08T23:59:00Z — ...`, `~2026-11-08T15:03:00-05:00`)
  const isoMatch = s.match(
    /^~?\s*(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*(Z|UTC|ET|EST|EDT|[+-]\d{2}:?\d{2}))?(?=$|[\s.,;()[\]\u2013\u2014"'-])/i,
  );
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
    const fracStr = isoMatch[7] ? isoMatch[7].slice(0, 3).padEnd(3, "0") : "0";
    const ms = Number(fracStr);
    const zone = isoMatch[8];
    if (!isValidYmdHms(year, month, day, hour, minute, second)) {
      return null;
    }
    return zonedWallTimeToUtcMs(year, month, day, hour, minute, second, ms, zone);
  }

  // Form 2: Leading `YYYY-MM-DD HH:MM` (`2026-11-08 15:03 ET (clock-checked)...`, `2026-11-08 ~15:05 ET. Cutover: ...`)
  const ymdHmMatch = s.match(
    /^~?\s*(\d{4})-(\d{2})-(\d{2})\s+~?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(ET|EST|EDT|UTC|Z|[+-]\d{2}:?\d{2}))?(?=$|[\s.,;()[\]\u2013\u2014"'-])/i,
  );
  if (ymdHmMatch) {
    const year = Number(ymdHmMatch[1]);
    const month = Number(ymdHmMatch[2]);
    const day = Number(ymdHmMatch[3]);
    const hour = Number(ymdHmMatch[4]);
    const minute = Number(ymdHmMatch[5]);
    const second = ymdHmMatch[6] !== undefined ? Number(ymdHmMatch[6]) : 0;
    const zone = ymdHmMatch[7];
    if (!isValidYmdHms(year, month, day, hour, minute, second)) {
      return null;
    }
    return zonedWallTimeToUtcMs(year, month, day, hour, minute, second, 0, zone);
  }

  // Form 3: Leading time-only `~15:05 ET` / `~19:30` / `15:05 ET` (#25 P3.11 & P3.13 midnight wrap)
  // Requires either a leading `~` or an explicit zone token so bare ratios/numbers in headings aren't misread.
  const hmOnlyMatch = s.match(
    /^(?:(~)\s*(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(ET|EST|EDT|UTC|Z|[+-]\d{2}:?\d{2}))?|(\d{1,2}):(\d{2})(?::(\d{2}))?\s+(ET|EST|EDT|UTC|Z|[+-]\d{2}:?\d{2}))(?=$|[\s.,;()[\]\u2013\u2014"'-])/i,
  );
  if (hmOnlyMatch) {
    const hasTilde = Boolean(hmOnlyMatch[1]);
    const hour = Number(hasTilde ? hmOnlyMatch[2] : hmOnlyMatch[6]);
    const minute = Number(hasTilde ? hmOnlyMatch[3] : hmOnlyMatch[7]);
    const secStr = hasTilde ? hmOnlyMatch[4] : hmOnlyMatch[8];
    const second = secStr !== undefined ? Number(secStr) : 0;
    const zone = (hasTilde ? hmOnlyMatch[5] : hmOnlyMatch[9]) ?? "ET";
    const { year, month, day } = calendarDateInZone(nowMs, zone);
    if (!isValidYmdHms(year, month, day, hour, minute, second)) {
      return null;
    }
    const todayMs = zonedWallTimeToUtcMs(year, month, day, hour, minute, second, 0, zone);
    if (todayMs === null) return null;

    // #25 P3.13 & FP-FS-1: Handle midnight wrap only when `todayMs` appears in the far future
    // because the stamp is from just before midnight (`prevMs` within 6h in the past).
    // Never wrap an earlier same-day time (`todayMs <= nowMs`) forward to tomorrow (`nextDate`).
    if (nowMs > 0) {
      const prevDate = new Date(Date.UTC(year, month - 1, day - 1));
      const prevMs = zonedWallTimeToUtcMs(
        prevDate.getUTCFullYear(),
        prevDate.getUTCMonth() + 1,
        prevDate.getUTCDate(),
        hour,
        minute,
        second,
        0,
        zone,
      );
      if (
        prevMs !== null &&
        todayMs > nowMs + 12 * 3_600_000 &&
        nowMs - prevMs >= 0 &&
        nowMs - prevMs <= 6 * 3_600_000
      ) {
        return prevMs;
      }
    }
    return todayMs;
  }

  // Form 4: Leading bare `YYYY-MM-DD` (#25 P3.13: compare start of day `00:00:00.000 ET` so same-day bare dates pass)
  const ymdOnlyMatch = s.match(
    /^~?\s*(\d{4})-(\d{2})-(\d{2})(?![T\s]+~?\s*\d{1,2}:\d{2})(?=$|[\s.,;()[\]\u2013\u2014"'-])/,
  );
  if (ymdOnlyMatch) {
    const year = Number(ymdOnlyMatch[1]);
    const month = Number(ymdOnlyMatch[2]);
    const day = Number(ymdOnlyMatch[3]);
    if (!isValidYmdHms(year, month, day, 0, 0, 0)) {
      return null;
    }
    return zonedWallTimeToUtcMs(year, month, day, 0, 0, 0, 0, "ET");
  }

  return null;
}

interface ExtractedStampField {
  field: string;
  rawValue: string;
}

// #25 P3.11: Match both bold `**Last updated:**` and non-bold `Last updated:`
const LAST_UPDATED_RE =
  /^\s*(?:[-*>]\s*)?(?:\*\*Last updated(?::\*\*|\*\*:)|Last updated:)\s*(.+?)\s*$/gim;

const HEADING_LINE_RE = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$/gm;
const UPDATED_TOKEN_RE = /\bupdated\b(?::\*\*|\*\*:|:)?[ \t]+/gi;

// #25 P3.12: Heading `updated` stamps must carry a time component (`YYYY-MM-DD HH:MM`, `YYYY-MM-DDTHH:MM`, or `~HH:MM` / `HH:MM <zone>`),
// preventing false positives on prose headings like `### Milestones — updated 2026-12-01 schedule`.
const HEADING_TIME_STAMP_RE =
  /^~?\s*(?:\d{4}-\d{2}-\d{2}(?:T|\s+~?\s*)\d{1,2}:\d{2}|~\s*\d{1,2}:\d{2}|\d{1,2}:\d{2}(?::\d{2})?\s+(?:ET|EST|EDT|UTC|Z|[+-]\d{2}:?\d{2}))/i;

const FM_FIELD_RE = /^\s*(created_at|modified|verified_at)\s*:\s*(.+?)\s*$/gm;
const FENCED_CODE_BLOCK_RE = /^[ \t]*(?:`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]*(?:`{3,}|~{3,})[ \t]*$/gm;
const LEADING_YAML_FRONTMATTER_RE = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function extractToolStampedFields(text: string): ExtractedStampField[] {
  const out: ExtractedStampField[] = [];
  if (!text) return out;

  // FP-FS-2: Strip fenced code blocks (` ```...``` ` / `~~~...~~~`) so YAML/markdown examples in the body are not treated as live stamps.
  const unfenced =
    text.includes("```") || text.includes("~~~")
      ? text.replace(FENCED_CODE_BLOCK_RE, "")
      : text;

  const hasUpdatedWord = /updated/i.test(unfenced);

  if (hasUpdatedWord) {
    LAST_UPDATED_RE.lastIndex = 0;
    for (const m of unfenced.matchAll(LAST_UPDATED_RE)) {
      const val = (m[1] ?? "").trim();
      if (val) {
        out.push({ field: "Last updated", rawValue: val });
      }
    }

    if (unfenced.includes("#")) {
      HEADING_LINE_RE.lastIndex = 0;
      for (const hm of unfenced.matchAll(HEADING_LINE_RE)) {
        const headingBody = hm[1] ?? "";
        if (!/updated/i.test(headingBody)) continue;
        UPDATED_TOKEN_RE.lastIndex = 0;
        for (const um of headingBody.matchAll(UPDATED_TOKEN_RE)) {
          const idx = (um.index ?? 0) + um[0].length;
          const afterUpdated = headingBody.slice(idx).trim();
          if (
            afterUpdated &&
            HEADING_TIME_STAMP_RE.test(afterUpdated) &&
            parseToolStampedTime(afterUpdated, 0) !== null
          ) {
            out.push({ field: "heading updated", rawValue: afterUpdated });
            break;
          }
        }
      }
    }
  }

  if (/(?:created_at|modified|verified_at)\s*:/.test(unfenced)) {
    // FP-FS-2: When the payload starts with a `--- ... ---` frontmatter block, restrict frontmatter keys to that block.
    const fmBlockMatch = unfenced.match(LEADING_YAML_FRONTMATTER_RE);
    const fmTargetText = fmBlockMatch ? fmBlockMatch[1]! : unfenced;
    FM_FIELD_RE.lastIndex = 0;
    for (const m of fmTargetText.matchAll(FM_FIELD_RE)) {
      const key = m[1];
      const val = (m[2] ?? "").trim();
      if (key && val) {
        out.push({ field: key, rawValue: val });
      }
    }
  }

  return out;
}

/**
 * #25 P3.10: When an `Edit` or `MultiEdit` replaces only the time substring
 * (e.g. `old_string: "15:03 ET"` -> `new_string: "23:59 ET"`), reconstruct the edited
 * line(s) from the on-disk target file before extracting tool-stamped fields.
 */
function reconstructEditedLinesFromDisk(
  filePath: string,
  cwd: string,
  toolName: string,
  oldString?: string,
  newString?: string,
  edits?: Array<{ old_string?: string; new_string: string }>,
): string[] {
  if (toolName !== "Edit" && toolName !== "MultiEdit") return [];
  const resolvedPath = isAbsolute(filePath)
    ? filePath
    : resolve(cwd || process.cwd(), filePath);
  if (!existsSync(resolvedPath)) return [];

  let fileContent: string;
  try {
    fileContent = readFileSync(resolvedPath, "utf-8");
  } catch {
    return [];
  }

  const editList: Array<{ old_string?: string; new_string: string }> = [];
  if (toolName === "Edit" && typeof oldString === "string" && typeof newString === "string") {
    editList.push({ old_string: oldString, new_string: newString });
  } else if (toolName === "MultiEdit" && edits) {
    editList.push(...edits);
  }

  const reconstructedSnippets: string[] = [];

  // Single-edit fast path: scan directly without copying the full file buffer.
  if (editList.length === 1) {
    const ed = editList[0]!;
    if (ed.old_string && ed.new_string) {
      const pos = fileContent.indexOf(ed.old_string);
      if (pos !== -1) {
        const lineStart = pos <= 0 ? 0 : fileContent.lastIndexOf("\n", pos - 1) + 1;
        const matchEnd = pos + ed.old_string.length;
        const lineEndIdx = fileContent.indexOf("\n", matchEnd);
        const lineEnd = lineEndIdx === -1 ? fileContent.length : lineEndIdx;
        reconstructedSnippets.push(
          fileContent.slice(lineStart, pos) +
            ed.new_string +
            fileContent.slice(matchEnd, lineEnd),
        );
      }
    }
    return reconstructedSnippets;
  }

  // MultiEdit path: split into lines once and mutate only affected lines in place,
  // avoiding O(edits * fileSize) full-file string concatenation.
  const lines = fileContent.split("\n");
  for (const ed of editList) {
    if (!ed.old_string || !ed.new_string) continue;
    if (!ed.old_string.includes("\n")) {
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li]!;
        const localPos = line.indexOf(ed.old_string);
        if (localPos !== -1) {
          const updated =
            line.slice(0, localPos) +
            ed.new_string +
            line.slice(localPos + ed.old_string.length);
          reconstructedSnippets.push(updated);
          if (ed.new_string.includes("\n")) {
            lines.splice(li, 1, ...updated.split("\n"));
          } else {
            lines[li] = updated;
          }
          break;
        }
      }
    } else {
      const oldParts = ed.old_string.split("\n");
      const k = oldParts.length;
      for (let li = 0; li <= lines.length - k; li++) {
        if (!lines[li]!.endsWith(oldParts[0]!)) continue;
        if (!lines[li + k - 1]!.startsWith(oldParts[k - 1]!)) continue;
        let middleMatches = true;
        for (let m = 1; m < k - 1; m++) {
          if (lines[li + m] !== oldParts[m]) {
            middleMatches = false;
            break;
          }
        }
        if (middleMatches) {
          const prefix = lines[li]!.slice(0, lines[li]!.length - oldParts[0]!.length);
          const suffix = lines[li + k - 1]!.slice(oldParts[k - 1]!.length);
          const replaced = prefix + ed.new_string + suffix;
          reconstructedSnippets.push(replaced);
          lines.splice(li, k, ...replaced.split("\n"));
          break;
        }
      }
    }
  }

  return reconstructedSnippets;
}

export function matchFutureStamp(ctx: RuleMatchInput): RuleMatchResult {
  const wp = ctx.writePayload;
  const filePath =
    wp?.filePath ??
    (typeof ctx.toolInput.file_path === "string"
      ? ctx.toolInput.file_path
      : undefined);

  if (
    !isStoreOrBoardFile(
      filePath,
      ctx.storePaths,
      ctx.cwd,
      ctx.normalizedStorePaths,
    )
  ) {
    return { matched: false };
  }

  const texts = [...(wp?.texts ?? [])];
  if (filePath && (ctx.toolName === "Edit" || ctx.toolName === "MultiEdit")) {
    const reconstructed = reconstructEditedLinesFromDisk(
      filePath,
      ctx.cwd,
      ctx.toolName,
      wp?.old_string,
      wp?.new_string,
      wp?.edits,
    );
    for (const r of reconstructed) {
      if (!texts.includes(r)) texts.push(r);
    }
  }

  const maxAllowedMs = ctx.nowMs + FIVE_MINUTES_MS;

  for (const text of texts) {
    const fields = extractToolStampedFields(text);
    for (const item of fields) {
      const parsedMs = parseToolStampedTime(item.rawValue, ctx.nowMs);
      if (parsedMs === null) {
        // #25 P4.14: Hash the unparseable value instead of recording raw text in `notes`
        const valHash = createHash("sha256")
          .update(item.rawValue, "utf-8")
          .digest("hex")
          .slice(0, 12);
        ctx.recordNote(
          `unparseable_timestamp:${item.field}=sha256:${valHash}(len=${item.rawValue.length})`,
        );
        continue;
      }
      if (parsedMs > maxAllowedMs) {
        return {
          matched: true,
          detail: `${item.field}: ${item.rawValue}`,
        };
      }
    }
  }

  return { matched: false };
}

export const FUTURE_STAMP_RULE: PreToolRule = {
  id: "future-stamp",
  layer: "A",
  tools: ["Write", "Edit", "MultiEdit"],
  action: {
    default: "block",
  },
  memory: {},
  skill: "none",
  skillNoneReason:
    "Future-dated timestamps are blocked at write time; configure a skill in profiles.json if needed.",
  message: (res, ctx) => {
    const memId = resolveRuleMemory(FUTURE_STAMP_RULE, ctx.profile, ctx.profileConfig);
    const memSuffix = formatMemorySuffix(memId);
    return [
      `[future-stamp] BLOCKED: Tool-stamped field is more than 5 minutes ahead of the OS clock${memSuffix}.`,
      `  Field: ${res.detail ?? "future timestamp"}`,
      "Stamp times from the real OS clock or let `loadout-os` stamp them.",
    ].join("\n");
  },
  match: matchFutureStamp,
};

// ════════════════════════════════════════════════════════════════
// Rule 5: release-reminder (Layer B — soft warn only)
// ════════════════════════════════════════════════════════════════

function segmentMatchesReleaseReminder(seg: CommandSegment): string | null {
  if (seg.tokens.length === 0) return null;
  const cmd0 = seg.tokens[0];
  const args = seg.tokens.slice(1);

  // `npm publish` (excluding `--dry-run`)
  if (isExecutableNamed(cmd0, "npm")) {
    if (args.includes("publish") && !args.includes("--dry-run")) {
      return seg.raw || "npm publish";
    }
  }

  // `gh release create`
  if (isExecutableNamed(cmd0, "gh")) {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx];
      if (a === "-R" || a === "--repo" || a === "--hostname") {
        idx += 2;
      } else if (a.startsWith("-")) {
        idx += 1;
      } else {
        break;
      }
    }
    if (args[idx] === "release" && args[idx + 1] === "create") {
      return seg.raw || "gh release create";
    }
  }

  // `git push --tags` (or `git push <remote> --tags`)
  if (isExecutableNamed(cmd0, "git")) {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx];
      if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") {
        idx += 2;
      } else if (a.startsWith("-")) {
        idx += 1;
      } else {
        break;
      }
    }
    if (
      args[idx] === "push" &&
      args.slice(idx + 1).includes("--tags") &&
      !args.includes("--dry-run") &&
      !args.includes("-n")
    ) {
      return seg.raw || "git push --tags";
    }
  }

  return null;
}

export function matchReleaseReminder(ctx: RuleMatchInput): RuleMatchResult {
  const rawCmd =
    typeof ctx.toolInput.command === "string" ? ctx.toolInput.command : "";
  if (rawCmd && !/\b(?:publish|release|push)\b/i.test(rawCmd)) {
    return { matched: false };
  }

  const segments = ctx.parsedCommand?.segments ?? [];
  for (const seg of segments) {
    const hit = segmentMatchesReleaseReminder(seg);
    if (hit) {
      return { matched: true, detail: hit };
    }
  }
  return { matched: false };
}

export const RELEASE_REMINDER_RULE: PreToolRule = {
  id: "release-reminder",
  layer: "B",
  tools: ["Bash"],
  action: {
    default: "warn",
  },
  memory: {},
  skill: "none",
  skillNoneReason:
    "Release reminders emit an inline warning unless a release checklist skill is configured in profiles.json.",
  message: (res, ctx) => {
    const memId = resolveRuleMemory(RELEASE_REMINDER_RULE, ctx.profile, ctx.profileConfig);
    const memSuffix = formatMemorySuffix(memId);
    return [
      `[release-reminder] REMINDER: Confirm release readiness and required checks before publishing or tagging a release${memSuffix}.`,
      `  Command: ${res.detail ?? "publish/release"}`,
    ].join("\n");
  },
  match: matchReleaseReminder,
};

// ════════════════════════════════════════════════════════════════
// Exported Rule Table
// ════════════════════════════════════════════════════════════════

export const PRETOOL_RULES: readonly PreToolRule[] = [
  UNREVIEWED_MERGE_RULE,
  QUOTE_GATE_RULE,
  MEMORY_SHELL_WRITE_RULE,
  FUTURE_STAMP_RULE,
  RELEASE_REMINDER_RULE,
];
