/**
 * Lightweight, zero-heavy-dependency PreToolUse fast-path parser & read-only gate (cd576105, 49ac5dbd).
 *
 * Intentionally has ZERO imports from `node:fs`, `node:crypto`, `node:os`,
 * `pretool.ts`, or `pretool-rules.ts` so esbuild emits a tiny standalone chunk
 * for read-only Bash pass-throughs without pulling in the full policy rule engine.
 */

import { READ_ONLY_TOOLS } from "./pretool-constants.js";

export interface PreToolStdinPayload {
  tool_name: string;
  tool_input: Record<string, unknown>;
  cwd?: string;
  session_id?: string;
  hook_event_name?: string;
  tool_use_id?: string;
}

export interface CommandRedirection {
  op: string;
  target: string;
}

export interface CommandSegment {
  /** Unquoted command and argument tokens (after stripping leading VAR=val assignments and redirections). */
  tokens: string[];
  /** Raw token strings before unquoting. */
  rawTokens: string[];
  /** Leading environment variable assignments (`VAR=val`). */
  envAssignments: string[];
  /** Redirections present in this segment (`>`, `>>`, `<`, `<<`, etc.). */
  redirections: CommandRedirection[];
  /** Raw text of this segment. */
  raw: string;
  /** True when extracted from a subshell `(...)`, `{ ...; }`, `$(...)`, or backticks. */
  inSubshell: boolean;
}

export interface ParsedBashCommand {
  raw: string;
  segments: CommandSegment[];
  hasOutputRedirection: boolean;
  hasHeredoc: boolean;
  hasUnclosedQuote: boolean;
  heredocBodies: string[];
}

export interface ParsedSedArgs {
  hasQuiet: boolean;
  hasInPlace: boolean;
  hasFile: boolean;
  hasExplicitExprOrFile: boolean;
  hasUnknownOption: boolean;
  hasMissingOptionArg: boolean;
  scripts: string[];
  targetFiles: string[];
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show"]);
const READ_ONLY_GH_VERBS = new Set(["view", "list"]);
const READ_ONLY_BARE_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "sha256sum",
  "wc",
]);
const FORBIDDEN_FIND_FLAGS = new Set([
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

const OUTPUT_REDIRECT_OPS = new Set([
  ">",
  ">>",
  ">|",
  "&>",
  "&>>",
  "<>",
  "1>",
  "1>>",
  "2>",
  "2>>",
  ">&",
]);

const SAFE_SED_SHORT_FLAGS = new Set(["n", "E", "r", "u", "z", "s"]);
const SAFE_SED_LONG_FLAGS = new Set([
  "--quiet",
  "--silent",
  "--regexp-extended",
  "--unbuffered",
  "--null-data",
  "--separate",
]);

// ── Stdin Schema Parser ───────────────────────────────────────

/**
 * Parse and validate a Claude Code `PreToolUse` stdin payload.
 * Requires a JSON object with a non-empty string `tool_name` and an object `tool_input`.
 */
export function parsePreToolStdin(rawStdin: string): PreToolStdinPayload {
  if (!rawStdin || !rawStdin.trim()) {
    throw new Error("Empty PreToolUse stdin payload");
  }
  const parsed: unknown = JSON.parse(rawStdin);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("PreToolUse stdin payload is not a JSON object");
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.tool_name !== "string" || !rec.tool_name.trim()) {
    throw new Error("PreToolUse stdin payload missing string 'tool_name'");
  }
  const toolInput =
    rec.tool_input === undefined || rec.tool_input === null
      ? {}
      : rec.tool_input;
  if (typeof toolInput !== "object" || Array.isArray(toolInput)) {
    throw new Error("PreToolUse stdin payload 'tool_input' must be an object");
  }

  return {
    tool_name: rec.tool_name.trim(),
    tool_input: toolInput as Record<string, unknown>,
    cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
    session_id: typeof rec.session_id === "string" ? rec.session_id : undefined,
    hook_event_name:
      typeof rec.hook_event_name === "string" ? rec.hook_event_name : undefined,
    tool_use_id:
      typeof rec.tool_use_id === "string" ? rec.tool_use_id : undefined,
  };
}

// ── Bash Command Parser ───────────────────────────────────────

// The word, nesting and heredoc scanners must consume the same span.
// Decoded characters are literal data, never shell syntax to tokenize again.
function ansiEnd(src: string, start: number): number {
  for (let i = start; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "'") return i;
  }
  return -1;
}

const ANSI_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r",
  t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
};

function decodeAnsiWord(word: string): string {
  return word.replace(/\\([0-7]{1,3}|x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|c[^\n]|.)/g,
    (raw, code: string) => {
      if (code[0] === "c" && code.length === 2) return String.fromCharCode(code.charCodeAt(1) & 31);
      if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 255);
      if (code.length === 1) return ANSI_ESCAPES[code] ?? raw;
      const point = parseInt(code.slice(1), 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
    }).split("\0", 1)[0];
}

function unquoteToken(raw: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else out += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
          i++;
        } else {
          out += ch;
        }
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === "$" && raw[i + 1] === "$") {
      // Paired `$$` is the PID special parameter, never `$` + ANSI-C `$'...'` or `$"..."`.
      out += "$$";
      i++;
    } else if (ch === "$" && raw[i + 1] === "'") {
      const end = ansiEnd(raw, i + 2);
      out += decodeAnsiWord(raw.slice(i + 2, end < 0 ? raw.length : end));
      if (end < 0) break;
      i = end;
    } else if (ch === "$" && raw[i + 1] === '"') {
      // Locale-quoted string `$"..."` drops its leading `$` and parses like `"..."`.
      inDouble = true;
      i++;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "\\" && i + 1 < raw.length) {
      out += raw[++i];
    } else {
      out += ch;
    }
  }
  return out;
}

function extractHeredocs(raw: string): {
  strippedCommand: string;
  heredocBodies: string[];
  hasHeredoc: boolean;
} {
  if (!raw.includes("<<")) {
    return {
      strippedCommand: raw,
      heredocBodies: [],
      hasHeredoc: false,
    };
  }

  const lines = raw.split(/\r?\n/);
  const keptLines: string[] = [];
  const heredocBodies: string[] = [];
  let hasHeredoc = false;

  let i = 0;
  let continuingAnsi = false;
  while (i < lines.length) {
    const line = lines[i];
    keptLines.push(line);

    const delims: string[] = [];
    let inSingle = false;
    let inDouble = false;
    const doubleQuoteStack: boolean[] = [];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (!continuingAnsi && !inSingle && !inDouble && ch === "$" && line[c + 1] === "$") {
        c++;
        continue;
      }
      if (continuingAnsi || (!inSingle && !inDouble && ch === "$" && line[c + 1] === "'")) {
        const end = ansiEnd(line, continuingAnsi ? c : c + 2);
        continuingAnsi = end < 0;
        if (continuingAnsi) break;
        c = end;
        continue;
      }
      if (ch === "\\" && !inSingle && c + 1 < line.length) {
        c++;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === "$" && line[c + 1] === "(" && !inSingle) {
        doubleQuoteStack.push(inDouble);
        inDouble = false;
        c++;
        continue;
      }
      if (ch === ")" && !inSingle && !inDouble && doubleQuoteStack.length > 0) {
        inDouble = doubleQuoteStack.pop()!;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble && ch === "<" && line[c + 1] === "<") {
        if (line[c + 2] === "<") {
          hasHeredoc = true;
          c += 2;
          continue;
        }
        hasHeredoc = true;
        let rest = line.slice(c + 2);
        if (rest.startsWith("-")) rest = rest.slice(1);
        rest = rest.trimStart();
        const m = rest.match(/^(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_\\-]+))/);
        if (m) {
          const rawDelim = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\/g, "");
          if (rawDelim) delims.push(rawDelim);
        }
        c += 1;
      }
    }

    i++;
    for (const delim of delims) {
      const bodyLines: string[] = [];
      while (i < lines.length) {
        const bodyLine = lines[i];
        i++;
        if (bodyLine.trim() === delim) {
          break;
        }
        bodyLines.push(bodyLine);
      }
      heredocBodies.push(bodyLines.join("\n"));
    }
  }

  return {
    strippedCommand: keptLines.join("\n"),
    heredocBodies,
    hasHeredoc,
  };
}

function findMatchingParen(src: string, startAfterOpen: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let atWordStart = true;
  for (let i = startAfterOpen; i < src.length; i++) {
    const ch = src[i];
    if (!inSingle && !inDouble && ch === "$" && src[i + 1] === "$") {
      // Paired `$$` is the PID parameter; consume both `$` so `$$'...'` cannot desync as ANSI-C.
      atWordStart = false;
      i++;
      continue;
    }
    if (!inSingle && !inDouble && ch === "$" && src[i + 1] === "'") {
      const end = ansiEnd(src, i + 2);
      if (end < 0) return -1;
      atWordStart = false;
      i = end;
      continue;
    }
    if (!inSingle && !inDouble && ch === "#" && atWordStart) {
      // Skip Bash comments inside `$(...)` up to the newline so `# )` cannot close the substitution.
      const nlIdx = src.indexOf("\n", i);
      if (nlIdx === -1) return -1;
      i = nlIdx;
      atWordStart = true;
      continue;
    }
    if (ch === "\\" && !inSingle && i + 1 < src.length) {
      atWordStart = false;
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      atWordStart = false;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      atWordStart = false;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(") {
        depth++;
        atWordStart = true;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) return i;
        atWordStart = false;
      } else {
        atWordStart =
          ch === " " ||
          ch === "\t" ||
          ch === "\n" ||
          ch === "\r" ||
          ch === ";" ||
          ch === "&" ||
          ch === "|";
      }
    }
  }
  return -1;
}

function buildCommandSegment(
  rawSegment: string,
  rawTokens: string[],
  inSubshell: boolean,
): CommandSegment {
  const tokens: string[] = [];
  const envAssignments: string[] = [];
  const redirections: CommandRedirection[] = [];

  let i = 0;
  while (i < rawTokens.length) {
    const rt = rawTokens[i];

    if (
      OUTPUT_REDIRECT_OPS.has(rt) ||
      rt === "<" ||
      rt === "<<" ||
      rt === "<<-" ||
      rt === "<<<" ||
      rt === "<&"
    ) {
      const targetRaw = i + 1 < rawTokens.length ? rawTokens[i + 1] : "";
      redirections.push({ op: rt, target: unquoteToken(targetRaw) });
      i += targetRaw ? 2 : 1;
      continue;
    }

    const attachedMatch = rt.match(/^([12]?>{1,2}|&>{1,2}|[12]?>&|<|<<-?|<<<)(.+)$/);
    if (attachedMatch) {
      redirections.push({
        op: attachedMatch[1],
        target: unquoteToken(attachedMatch[2]),
      });
      i++;
      continue;
    }

    const unquoted = unquoteToken(rt);

    if (
      tokens.length === 0 &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(unquoted) &&
      !rt.startsWith("'") &&
      !rt.startsWith('"')
    ) {
      envAssignments.push(unquoted);
      i++;
      continue;
    }

    tokens.push(unquoted);
    i++;
  }

  return {
    tokens,
    rawTokens,
    envAssignments,
    redirections,
    raw: rawSegment.trim(),
    inSubshell,
  };
}

/**
 * Parse a Bash command string into segments, tokens, redirections, subshells, and heredocs.
 */
export function parseBashCommand(
  rawCommand: string,
  inSubshell: boolean = false,
): ParsedBashCommand {
  if (typeof rawCommand !== "string") {
    throw new Error("Bash command must be a string");
  }

  const { strippedCommand, heredocBodies, hasHeredoc } = extractHeredocs(rawCommand);
  const segments: CommandSegment[] = [];
  const subCommandsToParse: string[] = [];

  let currentTokens: string[] = [];
  let currentToken = "";
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;
  let subshellDepth = 0;
  let hasUnclosedQuote = false;
  let hasOutputRedirection = false;

  const flushToken = () => {
    if (currentToken.length > 0) {
      currentTokens.push(currentToken);
      currentToken = "";
    }
  };

  const flushSegment = (endIdx: number, segSubshell: boolean) => {
    flushToken();
    const rawSeg = strippedCommand.slice(segStart, endIdx);
    if (currentTokens.length > 0) {
      const seg = buildCommandSegment(
        rawSeg,
        currentTokens,
        inSubshell || segSubshell || subshellDepth > 0,
      );
      for (const r of seg.redirections) {
        if (OUTPUT_REDIRECT_OPS.has(r.op) || r.op.includes(">")) {
          hasOutputRedirection = true;
        }
      }
      segments.push(seg);
      currentTokens = [];
    }
    segStart = endIdx;
  };

  const s = strippedCommand;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    if (inSingle) {
      currentToken += ch;
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && i + 1 < s.length) {
        currentToken += ch + s[i + 1];
        i += 2;
        continue;
      }
      if (ch === "$" && s[i + 1] === "(") {
        const closeIdx = findMatchingParen(s, i + 2);
        if (closeIdx === -1) {
          hasUnclosedQuote = true;
          currentToken += ch;
          i++;
          continue;
        }
        const inner = s.slice(i + 2, closeIdx);
        subCommandsToParse.push(inner);
        currentToken += s.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
      if (ch === "`") {
        const closeBacktick = s.indexOf("`", i + 1);
        if (closeBacktick === -1) {
          hasUnclosedQuote = true;
          currentToken += ch;
          i++;
          continue;
        }
        const inner = s.slice(i + 1, closeBacktick);
        subCommandsToParse.push(inner);
        currentToken += s.slice(i, closeBacktick + 1);
        i = closeBacktick + 1;
        continue;
      }
      currentToken += ch;
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 < s.length) {
        if (s[i + 1] === "\n") {
          i += 2;
          continue;
        }
        currentToken += ch + s[i + 1];
        i += 2;
        continue;
      }
      currentToken += ch;
      i++;
      continue;
    }

    if (ch === "$" && s[i + 1] === "$") {
      // Paired `$$` is the PID parameter; consume atomically so `$$'...'` stays plain single-quoted.
      currentToken += "$$";
      i += 2;
      continue;
    }

    if (ch === "$" && s[i + 1] === "'") {
      const end = ansiEnd(s, i + 2);
      if (end < 0) hasUnclosedQuote = true;
      const next = end < 0 ? s.length : end + 1;
      currentToken += s.slice(i, next);
      i = next;
      continue;
    }

    if (ch === "#" && currentToken.length === 0) {
      const nlIdx = s.indexOf("\n", i);
      if (nlIdx === -1) break;
      i = nlIdx;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      currentToken += ch;
      i++;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      currentToken += ch;
      i++;
      continue;
    }

    if (
      (ch === "$" || ch === "<" || ch === ">") &&
      s[i + 1] === "(" &&
      (ch === "$" || currentToken.length === 0)
    ) {
      const closeIdx = findMatchingParen(s, i + 2);
      if (closeIdx === -1) {
        hasUnclosedQuote = true;
        currentToken += ch;
        i++;
        continue;
      }
      const inner = s.slice(i + 2, closeIdx);
      subCommandsToParse.push(inner);
      currentToken += s.slice(i, closeIdx + 1);
      i = closeIdx + 1;
      continue;
    }

    if (ch === "`") {
      const closeBacktick = s.indexOf("`", i + 1);
      if (closeBacktick === -1) {
        hasUnclosedQuote = true;
        currentToken += ch;
        i++;
        continue;
      }
      const inner = s.slice(i + 1, closeBacktick);
      subCommandsToParse.push(inner);
      currentToken += s.slice(i, closeBacktick + 1);
      i = closeBacktick + 1;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      i++;
      continue;
    }

    if (ch === ";" || ch === "\n") {
      flushSegment(i, false);
      segStart = i + 1;
      i++;
      continue;
    }

    if (ch === "(") {
      flushSegment(i, false);
      subshellDepth++;
      segStart = i + 1;
      i++;
      continue;
    }
    if (ch === ")") {
      flushSegment(i, true);
      if (subshellDepth > 0) subshellDepth--;
      segStart = i + 1;
      i++;
      continue;
    }

    if ((ch === "{" || ch === "}") && currentToken.length === 0) {
      const nextCh = s[i + 1];
      if (!nextCh || /\s|;|\n|\)/.test(nextCh)) {
        flushSegment(i, ch === "}");
        if (ch === "{") subshellDepth++;
        else if (subshellDepth > 0) subshellDepth--;
        segStart = i + 1;
        i++;
        continue;
      }
    }

    if (ch === "|") {
      flushSegment(i, false);
      if (s[i + 1] === "|" || s[i + 1] === "&") {
        i += 2;
      } else {
        i += 1;
      }
      segStart = i;
      continue;
    }

    if (ch === "&") {
      if (s[i + 1] === "&") {
        flushSegment(i, false);
        i += 2;
        segStart = i;
        continue;
      }
      if (s[i + 1] === ">") {
        flushToken();
        if (s[i + 2] === ">") {
          currentTokens.push("&>>");
          i += 3;
        } else {
          currentTokens.push("&>");
          i += 2;
        }
        continue;
      }
      flushSegment(i, false);
      i += 1;
      segStart = i;
      continue;
    }

    if (ch === ">" || ch === "<") {
      let fdPrefix = "";
      if ((currentToken === "1" || currentToken === "2") && ch === ">") {
        fdPrefix = currentToken;
        currentToken = "";
      } else {
        flushToken();
      }

      if (ch === ">") {
        if (s[i + 1] === ">") {
          currentTokens.push(`${fdPrefix}>>`);
          i += 2;
        } else if (s[i + 1] === "|") {
          currentTokens.push(`${fdPrefix}>|`);
          i += 2;
        } else if (s[i + 1] === "&") {
          let targetFd = "";
          let j = i + 2;
          while (j < s.length && /[0-9-]/.test(s[j])) {
            targetFd += s[j];
            j++;
          }
          currentTokens.push(`${fdPrefix}>&`);
          if (targetFd) currentTokens.push(targetFd);
          i = j;
        } else {
          currentTokens.push(`${fdPrefix}>`);
          i += 1;
        }
        continue;
      } else {
        if (s[i + 1] === "<" && s[i + 2] === "<") {
          currentTokens.push("<<<");
          i += 3;
        } else if (s[i + 1] === "<" && s[i + 2] === "-") {
          currentTokens.push("<<-");
          i += 3;
        } else if (s[i + 1] === "<") {
          currentTokens.push("<<");
          i += 2;
        } else if (s[i + 1] === ">") {
          currentTokens.push("<>");
          i += 2;
        } else if (s[i + 1] === "&") {
          currentTokens.push("<&");
          i += 2;
        } else {
          currentTokens.push("<");
          i += 1;
        }
        continue;
      }
    }

    currentToken += ch;
    i++;
  }

  flushSegment(s.length, false);

  if (inSingle || inDouble || subshellDepth !== 0) {
    hasUnclosedQuote = true;
  }

  for (const sub of subCommandsToParse) {
    const subParsed = parseBashCommand(sub, true);
    if (subParsed.hasOutputRedirection) hasOutputRedirection = true;
    if (subParsed.hasHeredoc) {
      heredocBodies.push(...subParsed.heredocBodies);
    }
    if (subParsed.hasUnclosedQuote) hasUnclosedQuote = true;
    if (subParsed.segments.length === 0) {
      segments.push({
        tokens: [],
        rawTokens: [],
        envAssignments: [],
        redirections: [],
        raw: sub,
        inSubshell: true,
      });
    } else {
      segments.push(...subParsed.segments);
    }
  }

  return {
    raw: rawCommand,
    segments,
    hasOutputRedirection,
    hasHeredoc: hasHeredoc || heredocBodies.length > 0,
    hasUnclosedQuote,
    heredocBodies,
  };
}

// ── Sed Script & Argument Parsers (49ac5dbd) ──────────────────

function skipSedBracketClass(script: string, startIdx: number): number {
  let i = startIdx + 1;
  const len = script.length;
  if (i < len && script[i] === "^") i++;
  if (i < len && script[i] === "]") i++;
  while (i < len) {
    const ch = script[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (
      ch === "[" &&
      i + 1 < len &&
      (script[i + 1] === ":" || script[i + 1] === "." || script[i + 1] === "=")
    ) {
      const marker = script[i + 1];
      i += 2;
      while (i + 1 < len && !(script[i] === marker && script[i + 1] === "]")) {
        i++;
      }
      if (i + 1 < len) {
        i += 2;
        continue;
      }
    }
    if (ch === "]") {
      return i + 1;
    }
    i++;
  }
  return len;
}

function scanSedRegexSection(
  script: string,
  startIdx: number,
  delim: string,
): { nextIdx: number; closed: boolean } {
  let i = startIdx;
  const len = script.length;
  while (i < len) {
    const ch = script[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[" && delim !== "[") {
      i = skipSedBracketClass(script, i);
      continue;
    }
    if (ch === delim) {
      return { nextIdx: i + 1, closed: true };
    }
    i++;
  }
  return { nextIdx: len, closed: false };
}

function scanSedScript(script: string): {
  writeTargets: string[];
  hasExecute: boolean;
} {
  const writeTargets: string[] = [];
  let hasExecute = false;
  const len = script.length;
  let i = 0;

  while (i < len) {
    while (i < len && /[ \t\r\n;{}]/.test(script[i]!)) {
      i++;
    }
    if (i >= len) break;

    if (script[i] === "#") {
      while (i < len && script[i] !== "\n") i++;
      continue;
    }

    while (i < len) {
      const ch = script[i]!;
      if (/[0-9$,~+! \t]/.test(ch)) {
        i++;
      } else if (ch === "/") {
        const res = scanSedRegexSection(script, i + 1, "/");
        i = res.nextIdx;
        while (i < len && (script[i] === "I" || script[i] === "M")) i++;
      } else if (ch === "\\" && i + 1 < len && script[i + 1] !== "\n") {
        const delim = script[i + 1]!;
        const res = scanSedRegexSection(script, i + 2, delim);
        i = res.nextIdx;
        while (i < len && (script[i] === "I" || script[i] === "M")) i++;
      } else {
        break;
      }
    }

    while (i < len && /[ \t{!]/.test(script[i]!)) {
      i++;
    }
    if (i >= len) break;

    const cmd = script[i]!;
    if (cmd === ";" || cmd === "\n" || cmd === "}") {
      i++;
      continue;
    }

    if (cmd === "s" && i + 1 < len && script[i + 1] !== "\n") {
      const delim = script[i + 1]!;
      const pat = scanSedRegexSection(script, i + 2, delim);
      if (!pat.closed) {
        i = pat.nextIdx;
        break;
      }
      let replIdx = pat.nextIdx;
      let replClosed = false;
      while (replIdx < len) {
        if (script[replIdx] === "\\") {
          replIdx += 2;
          continue;
        }
        if (script[replIdx] === delim) {
          replIdx++;
          replClosed = true;
          break;
        }
        replIdx++;
      }
      i = replIdx;
      if (!replClosed) break;

      while (i < len && script[i] !== ";" && script[i] !== "\n" && script[i] !== "}") {
        const flag = script[i]!;
        if (flag === "w" || flag === "W") {
          const argStart = i + 1;
          let argEnd = argStart;
          while (
            argEnd < len &&
            script[argEnd] !== ";" &&
            script[argEnd] !== "\n" &&
            script[argEnd] !== "}"
          ) {
            argEnd++;
          }
          const target = script.slice(argStart, argEnd).trim();
          writeTargets.push(target || "<sed-w>");
          i = argEnd;
          break;
        }
        if (flag === "e") {
          hasExecute = true;
        }
        i++;
      }
      continue;
    }

    if (cmd === "y" && i + 1 < len && script[i + 1] !== "\n") {
      const delim = script[i + 1]!;
      let pos = i + 2;
      let closedCount = 0;
      while (pos < len && closedCount < 2) {
        if (script[pos] === "\\") {
          pos += 2;
          continue;
        }
        if (script[pos] === delim) {
          closedCount++;
        }
        pos++;
      }
      i = pos;
      continue;
    }

    if (cmd === "w" || cmd === "W") {
      const argStart = i + 1;
      let argEnd = argStart;
      while (
        argEnd < len &&
        script[argEnd] !== ";" &&
        script[argEnd] !== "\n" &&
        script[argEnd] !== "}"
      ) {
        argEnd++;
      }
      const target = script.slice(argStart, argEnd).trim();
      writeTargets.push(target || "<sed-w>");
      i = argEnd;
      continue;
    }

    if (cmd === "e") {
      hasExecute = true;
      while (i < len && script[i] !== "\n" && script[i] !== "}") {
        i++;
      }
      continue;
    }

    if (cmd === "a" || cmd === "i" || cmd === "c") {
      i++;
      while (i < len) {
        if (script[i] === "\\" && i + 1 < len && script[i + 1] === "\n") {
          i += 2;
          continue;
        }
        if (script[i] === "\n") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (
      cmd === "r" ||
      cmd === "R" ||
      cmd === "b" ||
      cmd === "t" ||
      cmd === "T" ||
      cmd === ":"
    ) {
      i++;
      while (i < len && script[i] !== ";" && script[i] !== "\n" && script[i] !== "}") {
        i++;
      }
      continue;
    }

    i++;
    while (i < len && /[0-9 \t]/.test(script[i]!)) {
      i++;
    }
  }

  return { writeTargets, hasExecute };
}

export function extractSedWriteTargets(script: string): string[] {
  return scanSedScript(script).writeTargets;
}

export function sedScriptHasExecuteCommand(script: string): boolean {
  return scanSedScript(script).hasExecute;
}

function sedScriptHasWriteCommand(script: string): boolean {
  return extractSedWriteTargets(script).length > 0;
}

/**
 * Unified GNU/POSIX `sed` argument parser shared by `isSegmentReadOnly` and
 * `extractSedTargetFilesAndWriteTargets` (49ac5dbd).
 *
 * Handles:
 * - `--` end-of-options marker (following tokens are always positional, even if `-`-prefixed)
 * - bare `-` as positional stdin token
 * - combined short-flag clusters left to right (`-ne<script>`, `-ni.bak`, `-nf<file>`, `-En`)
 * - `--expression` / `--expression=`, `--file` / `--file=`, `--in-place` / `--in-place=`
 * - fail-closed tracking of unknown options (`hasUnknownOption`) and missing args (`hasMissingOptionArg`)
 */
export function parseSedArgs(args: string[]): ParsedSedArgs {
  let hasQuiet = false;
  let hasInPlace = false;
  let hasFile = false;
  let hasExplicitExprOrFile = false;
  let hasUnknownOption = false;
  let hasMissingOptionArg = false;
  let endOfOptions = false;

  const scripts: string[] = [];
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (endOfOptions) {
      positional.push(a);
      continue;
    }

    if (a === "--") {
      endOfOptions = true;
      continue;
    }

    if (a === "-" || !a.startsWith("-")) {
      positional.push(a);
      continue;
    }

    if (a.startsWith("--")) {
      if (a === "--quiet" || a === "--silent") {
        hasQuiet = true;
      } else if (SAFE_SED_LONG_FLAGS.has(a)) {
        // Safe read-only GNU long flag
      } else if (a === "--expression") {
        hasExplicitExprOrFile = true;
        if (i + 1 >= args.length) {
          hasMissingOptionArg = true;
        } else {
          scripts.push(args[++i]!);
        }
      } else if (a.startsWith("--expression=")) {
        hasExplicitExprOrFile = true;
        scripts.push(a.slice("--expression=".length));
      } else if (a === "--file") {
        hasFile = true;
        hasExplicitExprOrFile = true;
        if (i + 1 >= args.length) {
          hasMissingOptionArg = true;
        } else {
          i++;
        }
      } else if (a.startsWith("--file=")) {
        hasFile = true;
        hasExplicitExprOrFile = true;
      } else if (a === "--line-length") {
        if (i + 1 >= args.length) {
          hasMissingOptionArg = true;
        } else {
          i++;
        }
      } else if (a.startsWith("--line-length=")) {
        // Known GNU sed wrap-width flag; argument attached after `=`.
      } else if (a === "--in-place" || a.startsWith("--in-place=")) {
        hasInPlace = true;
      } else {
        hasUnknownOption = true;
      }
      continue;
    }

    // Short flag or short-flag cluster (`-n`, `-ne1w/store`, `-ni.bak`, `-nfscript`)
    const cluster = a.slice(1);
    for (let j = 0; j < cluster.length; j++) {
      const ch = cluster[j]!;
      if (ch === "e") {
        hasExplicitExprOrFile = true;
        const attached = cluster.slice(j + 1);
        if (attached.length > 0) {
          scripts.push(attached);
        } else if (i + 1 >= args.length) {
          hasMissingOptionArg = true;
        } else {
          scripts.push(args[++i]!);
        }
        break; // remaining chars belonged to -e
      }
      if (ch === "f") {
        hasFile = true;
        hasExplicitExprOrFile = true;
        const attached = cluster.slice(j + 1);
        if (attached.length === 0) {
          if (i + 1 >= args.length) {
            hasMissingOptionArg = true;
          } else {
            i++;
          }
        }
        break; // remaining chars belonged to -f
      }
      if (ch === "i") {
        hasInPlace = true;
        // Any remaining characters in the cluster are the optional backup suffix
        break;
      }
      if (ch === "l") {
        const attached = cluster.slice(j + 1);
        if (attached.length === 0) {
          if (i + 1 >= args.length) {
            hasMissingOptionArg = true;
          } else {
            i++;
          }
        }
        break; // remaining chars belonged to -l line-length argument
      }
      if (ch === "n") {
        hasQuiet = true;
      } else if (SAFE_SED_SHORT_FLAGS.has(ch)) {
        // Safe read-only boolean short flag
      } else {
        hasUnknownOption = true;
      }
    }
  }

  const targetFiles = hasExplicitExprOrFile ? [...positional] : positional.slice(1);
  if (!hasExplicitExprOrFile && positional.length > 0) {
    scripts.push(positional[0]!);
  }

  return {
    hasQuiet,
    hasInPlace,
    hasFile,
    hasExplicitExprOrFile,
    hasUnknownOption,
    hasMissingOptionArg,
    scripts,
    targetFiles,
  };
}

// ── Read-Only Pass-Through Checks ─────────────────────────────

export function isSegmentReadOnly(seg: CommandSegment): boolean {
  if (seg.tokens.length === 0) return false;
  if (seg.redirections.length > 0) return false;
  if (seg.envAssignments.length > 0) return false;

  const cmd = seg.tokens[0]!;
  const args = seg.tokens.slice(1);

  if (cmd.includes("/") || cmd.includes("\\")) {
    return false;
  }

  if (cmd === "git") {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx]!;
      if (a === "-C") {
        if (idx + 1 >= args.length) return false;
        idx += 2;
      } else if (
        a === "--no-pager" ||
        a === "--paginate" ||
        a === "-p" ||
        a === "--bare" ||
        a.startsWith("--git-dir=") ||
        a.startsWith("--work-tree=")
      ) {
        idx += 1;
      } else {
        break;
      }
    }
    const sub = args[idx];
    if (!sub || !READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
    const rest = args.slice(idx + 1);
    for (const r of rest) {
      if (r === "--output" || r.startsWith("--output=") || r === "--ext-diff") {
        return false;
      }
    }
    return true;
  }

  if (cmd === "gh") {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx]!;
      if (a === "-R" || a === "--repo") {
        if (idx + 1 >= args.length) return false;
        idx += 2;
      } else if (a.startsWith("--repo=")) {
        idx += 1;
      } else {
        break;
      }
    }
    const noun = args[idx];
    const verb = args[idx + 1];
    if (!noun || !verb) return false;
    if (noun === "api" || noun === "auth" || noun.startsWith("-")) return false;
    return READ_ONLY_GH_VERBS.has(verb);
  }

  if (READ_ONLY_BARE_COMMANDS.has(cmd)) {
    if (cmd === "rg") {
      for (const a of args) {
        if (a === "--pre" || a.startsWith("--pre=")) return false;
      }
    }
    return true;
  }

  if (cmd === "sed") {
    const parsedSed = parseSedArgs(args);
    if (
      parsedSed.hasInPlace ||
      parsedSed.hasFile ||
      parsedSed.hasUnknownOption ||
      parsedSed.hasMissingOptionArg ||
      !parsedSed.hasQuiet
    ) {
      return false;
    }
    for (const sc of parsedSed.scripts) {
      if (sedScriptHasWriteCommand(sc) || sedScriptHasExecuteCommand(sc)) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "find") {
    for (const a of args) {
      if (FORBIDDEN_FIND_FLAGS.has(a)) return false;
    }
    return true;
  }

  if (cmd === "loadout-os") {
    return args.includes("--dry-run");
  }

  return false;
}

export function isBashCommandReadOnly(parsed: ParsedBashCommand): boolean {
  if (
    parsed.hasUnclosedQuote ||
    parsed.hasOutputRedirection ||
    parsed.hasHeredoc ||
    parsed.segments.length === 0
  ) {
    return false;
  }
  return parsed.segments.every(isSegmentReadOnly);
}

export function isReadOnlyPassThrough(
  toolName: string,
  parsedCommand?: ParsedBashCommand,
): boolean {
  if (READ_ONLY_TOOLS.has(toolName)) {
    return true;
  }
  if (toolName === "Bash" && parsedCommand) {
    return isBashCommandReadOnly(parsedCommand);
  }
  return false;
}
