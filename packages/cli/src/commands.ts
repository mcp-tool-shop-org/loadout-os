/**
 * Thin print layers over the three wrapped libraries.
 *
 * loadout-os OWNS this rendering (the wrapped packages expose pure functions;
 * their own CLIs keep their own formatting). We deliberately do NOT shell out to
 * the legacy bins — we call the library exports directly so the unified surface
 * is one process, one arg parser, one error shape.
 *
 * Namespaced surfaces (memories/rules) wrap a package; flat verbs wrap the
 * kernel. The flat `validate <index>` is the KERNEL validator (index-structure)
 * — distinct from `memories validate` / `rules validate`, which is exactly why
 * the kernel one is flat and the others are namespaced.
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  statSync,
  copyFileSync,
  rmSync,
  mkdtempSync,
} from "node:fs";
import { resolve, dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

// memories
import {
  analyzeMemoryMd,
  generateIndex as generateMemoryIndex,
  validateMemory,
  validateMemoryIndex,
  generateStats,
  formatStats,
  syncSummaries,
  placeOrMoveEntry,
  splitMemoryStore,
  loadSplitRulesFile,
  SplitError,
} from "@mcptoolshop/claude-memories";

// rules
import {
  analyzeFile,
  validateRules,
  resolveClaudeMd,
  resolveMemoryMd,
  generateRuleFile,
  generateIndex as generateRulesIndex,
  generateClaudeMd,
  resolveSplitProjectRoot,
  mergeRetainedCoreSections,
  estimateTokens,
  loadSignals,
  type SplitProposal,
  type RuleIndex,
} from "@mcptoolshop/claude-rules";

// kernel
import {
  validateIndex,
  resolveLoadout,
  explainEntry,
  readUsage,
  readUsageWithStats,
  summarizeUsage,
  summaryToJSON,
  findDeadEntries,
  findKeywordOverlaps,
  analyzeBudget,
  type LoadoutIndex,
} from "@mcptoolshop/ai-loadout";

import {
  BOLD,
  DIM,
  RESET,
  GREEN,
  RED,
  YELLOW,
  CYAN,
  log,
  ok,
  warn,
  info,
  fail,
  hasFlag,
  flagValue as flag,
  positionalArgs,
} from "./console.js";
import { parseIdSourceFlag } from "./refresh.js";

// ── Shared loaders ─────────────────────────────────────────────

function requireFile(path: string, what: string): string {
  const abs = resolve(path);
  if (!existsSync(abs)) {
    fail("FILE_NOT_FOUND", `${what} not found: ${path}`);
  }
  try {
    if (!statSync(abs).isFile()) {
      fail("NOT_A_FILE", `Not a file: ${path}`, `Point at a ${what} file, not a directory.`);
    }
  } catch {
    fail("FILE_NOT_FOUND", `${what} not found: ${path}`);
  }
  return abs;
}

function loadKernelIndex(path: string): LoadoutIndex {
  const abs = requireFile(path, "index");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf-8"));
  } catch (e) {
    fail("PARSE_ERROR", `Failed to parse index: ${path}`, (e as Error).message);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as LoadoutIndex).entries)
  ) {
    fail(
      "INVALID_INDEX",
      `File is valid JSON but not a loadout index: ${path}`,
      "Expected an object with an 'entries' array. Run 'loadout-os validate <index>' for details.",
    );
  }
  return parsed as LoadoutIndex;
}

// ══════════════════════════════════════════════════════════════
// memories <index|validate|stats|health|sync-summaries|place|move|split>
// ══════════════════════════════════════════════════════════════

const MEMORIES_VALUE_FLAGS = new Set([
  "max-lines",
  "max-bytes",
  "id-source",
  "store",
  "into",
  "by",
]);

function memoriesPositionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const flagName = a.slice(2);
      if (MEMORIES_VALUE_FLAGS.has(flagName) && i + 1 < args.length && !args[i + 1].startsWith("--")) {
        i++;
      }
      continue;
    }
    out.push(a);
  }
  return out;
}

function memoriesPath(args: string[]): string {
  const pos = memoriesPositionalArgs(args);
  if (pos.length === 0) {
    fail(
      "MISSING_ARG",
      "A path to MEMORY.md is required",
      "Usage: loadout-os memories <index|validate|stats|health|sync-summaries> <MEMORY.md>",
    );
  }
  return requireFile(pos[0], "MEMORY.md");
}

export function memoriesIndex(args: string[]): void {
  const file = memoriesPath(args);
  const json = hasFlag(args, "json");
  const lazyLoad = hasFlag(args, "lazy");
  const idSource = parseIdSourceFlag(args);

  const analysis = analyzeMemoryMd(file);
  const index = generateMemoryIndex(analysis, { lazyLoad, idSource });
  const issues = validateMemoryIndex(index);

  if (json) {
    log(JSON.stringify({ index, issues, missingFiles: analysis.missingFiles }, null, 2));
    return;
  }

  log(`\n${BOLD}Memory index${RESET} from ${file}\n`);
  ok(`${index.entries.length} entries`);
  if (analysis.missingFiles.length > 0) {
    warn(`${analysis.missingFiles.length} unresolved ref(s) skipped — run \`memories validate\` for detail`);
  }
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  for (const i of errors) warn(`[${i.code}] ${i.message}`);
  for (const i of warnings) info(`[${i.code}] ${i.message}`);
  log(`\n${BOLD}Budget:${RESET}`);
  log(`  Always loaded:   ${index.budget.always_loaded_est.toLocaleString()} tokens`);
  log(`  On-demand total: ${index.budget.on_demand_total_est.toLocaleString()} tokens`);
  log(`  Avg task load:   ${index.budget.avg_task_load_est.toLocaleString()} tokens`);
  if (lazyLoad) info("Lazy loading enabled");
  log("");
}

export function memoriesValidate(args: string[]): void {
  const file = memoriesPath(args);
  const json = hasFlag(args, "json");
  const idSource = parseIdSourceFlag(args);
  const maxLinesStr = flag(args, "max-lines");
  const maxBytesStr = flag(args, "max-bytes");
  const maxLines = maxLinesStr !== undefined ? Number(maxLinesStr) : undefined;
  const maxBytes = maxBytesStr !== undefined ? Number(maxBytesStr) : undefined;

  const analysis = analyzeMemoryMd(file);
  const memoryIssues = validateMemory(analysis, {
    ...(Number.isFinite(maxLines) ? { maxLines } : {}),
    ...(Number.isFinite(maxBytes) ? { maxBytes } : {}),
    ...(idSource ? { idSource } : {}),
  });
  const index = generateMemoryIndex(analysis, { idSource });
  const indexIssues = validateMemoryIndex(index);
  const all = [...memoryIssues, ...indexIssues];
  const errors = all.filter((i) => i.severity === "error");
  const warnings = all.filter((i) => i.severity === "warning");

  if (json) {
    log(
      JSON.stringify(
        { valid: errors.length === 0, errors: errors.length, warnings: warnings.length, issues: all },
        null,
        2,
      ),
    );
    if (errors.length > 0) fail("VALIDATION_FAILED", `${errors.length} error(s)`, undefined, 1);
    return;
  }

  log(`\n${BOLD}Validating${RESET} ${file}\n`);
  if (errors.length > 0) {
    log(`${RED}${BOLD}Errors:${RESET}`);
    for (const i of errors) {
      log(`  ${RED}✗${RESET} [${i.code}] ${i.message}`);
      if (i.hint) log(`    ${DIM}${i.hint}${RESET}`);
    }
  }
  if (warnings.length > 0) {
    log(`${YELLOW}${BOLD}Warnings:${RESET}`);
    for (const i of warnings) {
      log(`  ${YELLOW}!${RESET} [${i.code}] ${i.message}`);
      if (i.hint) log(`    ${DIM}${i.hint}${RESET}`);
    }
  }
  if (all.length === 0) ok("No issues found");
  log(`\n  ${errors.length} errors, ${warnings.length} warnings\n`);
  if (errors.length > 0) fail("VALIDATION_FAILED", `${errors.length} error(s)`, undefined, 1);
}

export function memoriesStats(args: string[]): void {
  const file = memoriesPath(args);
  const json = hasFlag(args, "json");
  const idSource = parseIdSourceFlag(args);
  const analysis = analyzeMemoryMd(file);
  const index = generateMemoryIndex(analysis, { idSource });
  const stats = generateStats(analysis, index);
  if (json) {
    log(JSON.stringify(stats, null, 2));
    return;
  }
  log("");
  log(formatStats(stats));
  log("");
}

export function memoriesHealth(args: string[]): void {
  parseIdSourceFlag(args);
  const json = hasFlag(args, "json");
  const nodeMajor = parseInt(process.version.slice(1), 10);
  const nodeOk = nodeMajor >= 20;
  const pos = memoriesPositionalArgs(args);

  const checked: { label: string; path: string; found: boolean }[] = [];
  if (pos.length > 0) {
    const abs = resolve(pos[0]);
    checked.push({ label: "given path", path: abs, found: existsSync(abs) });
  } else {
    for (const c of ["MEMORY.md", ".claude/MEMORY.md"]) {
      const abs = resolve(c);
      checked.push({ label: c, path: abs, found: existsSync(abs) });
    }
  }
  const found = checked.some((c) => c.found);

  if (json) {
    log(JSON.stringify({ nodeVersion: process.version, nodeOk, checked, found }, null, 2));
    if (!nodeOk) fail("NODE_TOO_OLD", `Node ${process.version} < 20`, undefined, 1);
    return;
  }

  log(`\n${BOLD}loadout-os memories health${RESET}`);
  log(`  Node.js: ${process.version} ${nodeOk ? `${GREEN}(OK)${RESET}` : `${RED}(requires >=20)${RESET}`}`);
  log(`  Platform: ${process.platform} ${process.arch}`);
  log(`\n${BOLD}MEMORY.md detection:${RESET}`);
  for (const c of checked) {
    if (c.found) ok(`${c.label} → ${c.path}`);
    else info(`${c.label} — not found`);
  }
  if (!found) warn("No MEMORY.md detected. Provide a path when running commands.");
  log("");
  if (!nodeOk) fail("NODE_TOO_OLD", `Node ${process.version} < 20`, undefined, 1);
}

export function memoriesSyncSummaries(args: string[]): void {
  parseIdSourceFlag(args);
  const file = memoriesPath(args);
  const fix = hasFlag(args, "fix");
  const json = hasFlag(args, "json");

  const result = syncSummaries(file, { fix });

  if (json) {
    log(JSON.stringify(result, null, 2));
    if (!fix && result.changes.length > 0) {
      fail("STALE_SUMMARIES", `${result.changes.length} stale summary line(s)`, undefined, 1);
    }
    return;
  }

  log(`\n${BOLD}loadout-os memories sync-summaries${RESET} ${DIM}(${file})${RESET}\n`);
  if (result.changes.length === 0) {
    ok("All index bullet summaries match their frontmatter descriptions.");
    log("");
    return;
  }

  for (const c of result.changes) {
    if (fix) {
      ok(`${c.indexFile}:${c.line} synced (${c.refPath})`);
    } else {
      warn(`${c.indexFile}:${c.line} stale summary for ${c.refPath}`);
    }
  }
  log("");
  if (!fix) {
    fail(
      "STALE_SUMMARIES",
      `${result.changes.length} stale summary line(s) found`,
      "Re-run with --fix to rewrite index bullets from frontmatter descriptions.",
      1,
    );
  }
}

function memoriesPlaceOrMove(args: string[], action: "place" | "move"): void {
  parseIdSourceFlag(args);
  const json = hasFlag(args, "json");
  const storeOpt = flag(args, "store");
  const intoOpt = flag(args, "into");

  const pos = memoriesPositionalArgs(args);

  if (pos.length < 1 || (!intoOpt && pos.length < 2)) {
    fail(
      "MISSING_ARG",
      `Usage: loadout-os memories ${action} <file> <index> [--store <dir>]`,
      `Provide the topic file and target index (e.g. 'main' or 'index-archive.md').`,
    );
  }

  const rawTopic = pos[0];
  const targetIndex = intoOpt ?? pos[1];
  const resolvedTopicMaybe = resolve(rawTopic);
  const storeDir = storeOpt
    ? resolve(storeOpt)
    : existsSync(resolvedTopicMaybe)
      ? dirname(resolvedTopicMaybe)
      : process.cwd();

  try {
    const res = placeOrMoveEntry({
      storeDir,
      topicFile: rawTopic,
      targetIndex,
      action,
    });
    if (json) {
      log(JSON.stringify(res, null, 2));
      return;
    }
    log(`\n${BOLD}loadout-os memories ${action}${RESET}\n`);
    if (res.removedFrom.length > 0) {
      info(`Removed previous reference from: ${res.removedFrom.join(", ")}`);
    }
    ok(`${action === "move" ? "Moved" : "Placed"} ${res.topicFile} → ${res.targetIndex}`);
    log(`  ${DIM}${res.bullet}${RESET}\n`);
  } catch (err) {
    fail(
      "PLACE_MOVE_FAILED",
      err instanceof Error ? err.message : String(err),
      undefined,
      1,
    );
  }
}

export function memoriesPlace(args: string[]): void {
  memoriesPlaceOrMove(args, "place");
}

export function memoriesMove(args: string[]): void {
  memoriesPlaceOrMove(args, "move");
}

export function memoriesSplit(args: string[]): void {
  const idSource = parseIdSourceFlag(args);
  const json = hasFlag(args, "json");
  const dryRun = hasFlag(args, "dry-run");
  const storeOpt = flag(args, "store");
  const byOpt = flag(args, "by");

  if (!byOpt) {
    fail(
      "MISSING_ARG",
      "Usage: loadout-os memories split [<MEMORY.md>] --by <rules.json> [--store <dir>] [--dry-run]",
      "Provide a split rules JSON file via --by <rules.json>.",
    );
  }

  const pos = memoriesPositionalArgs(args);
  let targetMemoryMd: string;
  if (pos.length > 0) {
    const candidate = resolve(pos[0]);
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      targetMemoryMd = requireFile(join(candidate, "MEMORY.md"), "MEMORY.md");
    } else {
      targetMemoryMd = requireFile(pos[0], "MEMORY.md");
    }
  } else if (storeOpt) {
    targetMemoryMd = requireFile(join(resolve(storeOpt), "MEMORY.md"), "MEMORY.md");
  } else if (existsSync(resolve("MEMORY.md"))) {
    targetMemoryMd = requireFile("MEMORY.md", "MEMORY.md");
  } else if (existsSync(resolve(".claude/MEMORY.md"))) {
    targetMemoryMd = requireFile(".claude/MEMORY.md", "MEMORY.md");
  } else {
    fail(
      "MISSING_ARG",
      "A path to MEMORY.md or --store <dir> is required",
      "Usage: loadout-os memories split [<MEMORY.md>] --by <rules.json> [--store <dir>] [--dry-run]",
    );
  }

  try {
    const rulesConfig = loadSplitRulesFile(byOpt);
    const result = splitMemoryStore(targetMemoryMd, rulesConfig, {
      dryRun,
      idSource,
    });

    if (json) {
      log(JSON.stringify(result, null, 2));
      return;
    }

    log(
      `\n${BOLD}loadout-os memories split${RESET}${dryRun ? ` ${YELLOW}(dry-run)${RESET}` : ""} ${DIM}(${targetMemoryMd})${RESET}\n`,
    );
    ok(
      `Entry count proven unchanged: ${result.beforeEntryCount} → ${result.afterEntryCount} (all priorities preserved)`,
    );
    info(
      `Moved to sub-indexes: ${result.movedEntryCount} · Kept in root: ${result.keptInRootCount}`,
    );
    info(
      `MEMORY.md size: ${result.beforeMemoryMdBytes} B → ${result.afterMemoryMdBytes} B`,
    );
    for (const sub of result.subindexes) {
      ok(
        `${sub.subindex}: ${sub.movedCount} moved (${sub.totalEntries} total${sub.created ? ", new" : ""})`,
      );
    }
    if (dryRun) {
      info("Dry run: no files were written.");
    }
    log("");
  } catch (err) {
    if (err instanceof SplitError) {
      fail(err.code, err.message, err.hint, 1);
    }
    fail(
      "MEMORIES_SPLIT_FAILED",
      err instanceof Error ? err.message : String(err),
      undefined,
      1,
    );
  }
}

// ══════════════════════════════════════════════════════════════
// rules <analyze|validate|stats>   (split → deferred notice)
// ══════════════════════════════════════════════════════════════

export function rulesAnalyze(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length === 0) {
    fail(
      "MISSING_ARG",
      "A path to CLAUDE.md is required",
      "Usage: loadout-os rules analyze <CLAUDE.md> [--rules-dir <dir>]",
    );
  }
  const file = requireFile(pos[0], "CLAUDE.md");
  const rulesDir = flag(args, "rules-dir") ?? ".claude/rules";
  const json = hasFlag(args, "json");

  const report = analyzeFile(file, rulesDir);

  if (json) {
    log(JSON.stringify(report, null, 2));
    return;
  }

  log(`\n${BOLD}Analyzing${RESET} ${file} ${DIM}(${report.totalLines} lines, ~${report.totalTokens} tokens)${RESET}\n`);
  log(`${BOLD}Sections:${RESET} ${report.sections.length}`);
  log(`${BOLD}Keep inline (core):${RESET} ${report.coreCandidate.length}`);
  log(`${BOLD}Proposed extractions:${RESET} ${report.proposals.length}`);
  for (const p of report.proposals) {
    log(`  ${CYAN}${p.suggestedId}${RESET} → ${p.suggestedPath} ${DIM}[${p.suggestedPriority}]${RESET}`);
    log(`    ${DIM}${p.reason}${RESET}`);
  }
  log("");
}

export function rulesValidate(args: string[]): void {
  const json = hasFlag(args, "json");
  const lazy = hasFlag(args, "lazy");
  const rulesDir = flag(args, "rules-dir") ?? (lazy ? ".claude/loadout" : ".claude/rules");
  const repoRoot = flag(args, "repo-root") ?? process.cwd();

  const issues = validateRules(rulesDir, resolve(repoRoot));
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");

  if (json) {
    log(
      JSON.stringify(
        { valid: errors.length === 0, errors: errors.length, warnings: warnings.length, issues },
        null,
        2,
      ),
    );
    if (errors.length > 0) fail("VALIDATION_FAILED", `${errors.length} error(s)`, undefined, 1);
    return;
  }

  log(`\n${BOLD}Validating${RESET} ${rulesDir}/\n`);
  if (issues.length === 0) {
    ok("All rules valid. No issues found.");
    log("");
    return;
  }
  for (const i of errors) {
    log(`  ${RED}error${RESET} [${i.code}] ${i.message}`);
    if (i.hint) log(`      ${DIM}fix: ${i.hint}${RESET}`);
  }
  for (const i of warnings) {
    log(`  ${YELLOW}warn${RESET}  [${i.code}] ${i.message}`);
    if (i.hint) log(`      ${DIM}fix: ${i.hint}${RESET}`);
  }
  log(`\n  ${errors.length} error(s), ${warnings.length} warning(s)\n`);
  if (errors.length > 0) fail("VALIDATION_FAILED", `${errors.length} error(s)`, undefined, 1);
}

export function rulesStats(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length === 0) {
    fail(
      "MISSING_ARG",
      "A path to CLAUDE.md is required",
      "Usage: loadout-os rules stats <CLAUDE.md> [--rules-dir <dir>] [--lazy]",
    );
  }
  const file = requireFile(pos[0], "CLAUDE.md");
  const lazy = hasFlag(args, "lazy");
  const rulesDir = flag(args, "rules-dir") ?? (lazy ? ".claude/loadout" : ".claude/rules");
  const json = hasFlag(args, "json");

  const report = analyzeFile(file, rulesDir);
  const projectRoot = resolveSplitProjectRoot(file);
  const indexPath = resolve(projectRoot, rulesDir, "index.json");

  let splitIndex: RuleIndex | null = null;
  if (existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, "utf8")) as Partial<RuleIndex>;
      if (parsed && Array.isArray(parsed.entries)) {
        splitIndex = parsed as RuleIndex;
      }
    } catch {
      // Malformed index falls back to monolithic analysis
    }
  }

  if (splitIndex) {
    let onDemandTokens = 0;
    for (const entry of splitIndex.entries) {
      const absRulePath = resolve(projectRoot, entry.path);
      if (existsSync(absRulePath)) {
        onDemandTokens += estimateTokens(readFileSync(absRulePath, "utf8"));
      } else if (typeof entry.tokens_est === "number" && Number.isFinite(entry.tokens_est)) {
        onDemandTokens += entry.tokens_est;
      }
    }
    const alwaysLoadedTokens = report.totalTokens;
    const totalTokens = alwaysLoadedTokens + onDemandTokens;
    const savingsPct = totalTokens > 0 ? Math.round((onDemandTokens / totalTokens) * 100) : 0;

    const stats = {
      mode: "split" as const,
      file: report.filePath,
      rulesDir,
      totalLines: report.totalLines,
      totalTokens,
      sections: report.sections.length,
      coreSections: report.coreCandidate.length,
      proposedExtractions: report.proposals.length,
      splitRules: splitIndex.entries.length,
      alwaysLoadedTokens,
      onDemandTokens,
      savingsPercent: savingsPct,
    };

    if (json) {
      log(JSON.stringify(stats, null, 2));
      return;
    }

    log(`\n${BOLD}Rules budget${RESET} for ${report.filePath} ${DIM}(split — ${rulesDir}/)${RESET}\n`);
    log(`  Rule files:      ${stats.splitRules} on-demand`);
    log(`  CLAUDE.md:       ${stats.totalLines} lines, ~${alwaysLoadedTokens} tokens always loaded`);
    log(`  On-demand:       ~${onDemandTokens} tokens`);
    log(`  Total:           ~${totalTokens} tokens`);
    log(`  ${BOLD}Savings:         ${savingsPct}% per session${RESET}`);
    log("");
    return;
  }

  const coreTokens = report.coreCandidate.reduce((s, c) => s + c.tokens_est, 0);
  const extractTokens = report.proposals.reduce((s, p) => s + p.section.tokens_est, 0);
  const savingsPct = report.totalTokens > 0 ? Math.round((extractTokens / report.totalTokens) * 100) : 0;

  const stats = {
    mode: "monolithic" as const,
    file: report.filePath,
    rulesDir,
    totalLines: report.totalLines,
    totalTokens: report.totalTokens,
    sections: report.sections.length,
    coreSections: report.coreCandidate.length,
    proposedExtractions: report.proposals.length,
    alwaysLoadedTokens: coreTokens,
    onDemandTokens: extractTokens,
    savingsPercent: savingsPct,
  };

  if (json) {
    log(JSON.stringify(stats, null, 2));
    return;
  }

  log(`\n${BOLD}Rules budget${RESET} for ${report.filePath}\n`);
  log(`  Sections:        ${stats.sections} (${stats.coreSections} core, ${stats.proposedExtractions} extractable)`);
  log(`  Total:           ${stats.totalLines} lines, ~${stats.totalTokens} tokens`);
  log(`  Always loaded:   ~${coreTokens} tokens`);
  log(`  On-demand:       ~${extractTokens} tokens`);
  log(`  ${BOLD}Savings:         ${savingsPct}% per session${RESET}`);
  log("");
}

function createConfirmer(): { ask: (question: string) => Promise<string>; close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pendingLines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let closed = false;

  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(line.trim());
    } else {
      pendingLines.push(line.trim());
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift()!;
      waiter("");
    }
  });

  return {
    ask(question: string): Promise<string> {
      process.stdout.write(question);
      if (pendingLines.length > 0) return Promise.resolve(pendingLines.shift()!);
      if (closed) return Promise.resolve("");
      return new Promise((res) => {
        waiters.push(res);
      });
    },
    close() {
      rl.close();
    },
  };
}

export async function rulesSplit(args: string[]): Promise<void> {
  await runSplit(args);
}

async function runSplit(args: string[]): Promise<void> {
  const filePath = resolveClaudeMd(positionalArgs(args));
  const lazyLoad = hasFlag(args, "lazy");
  const rulesDir = flag(args, "rules-dir") ?? (lazyLoad ? ".claude/loadout" : ".claude/rules");
  const dryRun = hasFlag(args, "dry-run");
  const yesMode = hasFlag(args, "yes");
  const signals = loadSignals(flag(args, "signals") ?? undefined);

  if (!existsSync(filePath)) {
    fail("FILE_NOT_FOUND", `CLAUDE.md not found: ${filePath}`, "Provide a path to your CLAUDE.md.");
  }

  info(`Analyzing ${CYAN}${filePath}${RESET}`);
  const report = analyzeFile(filePath, rulesDir, signals);
  const claudeProposals = new Set(report.proposals);

  if (hasFlag(args, "memory")) {
    const memoryPath = resolveMemoryMd();
    if (memoryPath) {
      info(`Also analyzing ${CYAN}${memoryPath}${RESET}`);
      report.proposals.push(...analyzeFile(memoryPath, rulesDir, signals).proposals);
    } else {
      warn("No MEMORY.md found. Skipping --memory.");
    }
  }

  if (report.proposals.length === 0) {
    ok("Nothing to split — all sections are already lean enough.");
    return;
  }

  log("");
  log(
    `${BOLD}Found ${report.proposals.length} sections to extract${RESET} ${DIM}(${report.totalLines} lines, ~${report.totalTokens} tokens)${RESET}`,
  );
  log("");

  const accepted: SplitProposal[] = [];
  const declined: SplitProposal[] = [];
  const confirmer = !dryRun && !yesMode ? createConfirmer() : null;
  try {
    for (let i = 0; i < report.proposals.length; i++) {
      const p = report.proposals[i];
      log(`${BOLD}${i + 1}/${report.proposals.length}. "${p.section.heading}"${RESET}`);
      log(`  ${DIM}Lines ${p.section.startLine + 1}-${p.section.endLine} (${p.section.lines} lines, ~${p.section.tokens_est} tokens)${RESET}`);
      log(`  → ${CYAN}${p.suggestedPath}${RESET}`);
      log(`  keywords: [${p.suggestedKeywords.join(", ")}]`);
      if (p.suggestedPatterns.length > 0) log(`  patterns: [${p.suggestedPatterns.join(", ")}]`);
      log(`  priority: ${p.suggestedPriority}`);
      log(`  summary: ${p.suggestedSummary}`);
      log("");

      if (dryRun) {
        info("(dry run — would extract)");
        accepted.push(p);
        log("");
        continue;
      }
      if (yesMode) {
        accepted.push(p);
        ok(`Accepted "${p.section.heading}"`);
        log("");
        continue;
      }

      const answer = (await confirmer!.ask(`  Extract? [${GREEN}Y${RESET}/n/skip] `)).toLowerCase();
      if (answer === "n" || answer === "skip") {
        if (claudeProposals.has(p)) declined.push(p);
        warn(`Skipped "${p.section.heading}"`);
      } else {
        accepted.push(p);
        ok(`Accepted "${p.section.heading}"`);
      }
      log("");
    }
  } finally {
    confirmer?.close();
  }

  if (accepted.length === 0) {
    info("No sections accepted. Nothing to do.");
    return;
  }

  const retainedCore = mergeRetainedCoreSections(report.coreCandidate, declined);
  const coreTokens = retainedCore.reduce((sum, s) => sum + s.tokens_est, 0);
  const index = generateRulesIndex(accepted, coreTokens, lazyLoad, filePath);
  const newClaudeMd = generateClaudeMd(retainedCore, accepted, index, rulesDir, lazyLoad);

  if (dryRun) {
    log(`${BOLD}Dry run complete.${RESET} Would generate:`);
    log(`  ${accepted.length} rule files in ${rulesDir}/`);
    log(`  ${rulesDir}/index.json`);
    log(`  Rewritten ${filePath}`);
    log("");
    log(`${BOLD}New CLAUDE.md preview:${RESET}`);
    log(DIM + "─".repeat(60) + RESET);
    log(newClaudeMd);
    log(DIM + "─".repeat(60) + RESET);
    log("");
    const after = estimateTokens(newClaudeMd);
    log(`${BOLD}Budget:${RESET}`);
    log(`  Before: ${report.totalLines} lines, ~${report.totalTokens} tokens (every session)`);
    log(`  After:  ~${after} tokens always loaded`);
    log(`  Savings: ${report.totalTokens > 0 ? Math.round(((report.totalTokens - after) / report.totalTokens) * 100) : 0}%`);
    return;
  }

  // ── Atomic write phase (staged → backup → copy) ──────────────
  const projectRoot = resolveSplitProjectRoot(filePath);
  const absRulesDir = resolve(projectRoot, rulesDir);
  const writes: { dest: string; content: string }[] = [];
  for (const p of accepted) {
    writes.push({ dest: resolve(projectRoot, p.suggestedPath), content: generateRuleFile(p) });
  }
  writes.push({ dest: resolve(absRulesDir, "index.json"), content: JSON.stringify(index, null, 2) + "\n" });
  writes.push({ dest: filePath, content: newClaudeMd });

  const stagingDir = mkdtempSync(join(tmpdir(), "loadout-os-split-"));
  try {
    for (let i = 0; i < writes.length; i++) {
      writeFileSync(join(stagingDir, `file-${i}`), writes[i].content, "utf8");
    }
    const backupPath = resolve(dirname(filePath), "CLAUDE.md.bak");
    copyFileSync(filePath, backupPath);
    info(`Backed up ${relative(process.cwd(), filePath)} → CLAUDE.md.bak`);

    mkdirSync(absRulesDir, { recursive: true });
    for (const w of writes) mkdirSync(dirname(w.dest), { recursive: true });

    for (let i = 0; i < writes.length; i++) {
      try {
        copyFileSync(join(stagingDir, `file-${i}`), writes[i].dest);
      } catch (copyErr) {
        warn(`Split failed writing ${relative(process.cwd(), writes[i].dest)}. Original CLAUDE.md backed up to CLAUDE.md.bak.`);
        warn(`Error: ${(copyErr as Error).message}`);
        process.exitCode = 1;
        return;
      }
    }

    for (const p of accepted) ok(`${p.suggestedPath}`);
    ok(`${rulesDir}/index.json`);
    ok(`Rewrote ${relative(process.cwd(), filePath)}`);
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }

  const after = estimateTokens(newClaudeMd);
  log("");
  log(`${BOLD}Split complete.${RESET}`);
  log(`  ${accepted.length} rule files created`);
  log(`  Before: ${report.totalLines} lines, ~${report.totalTokens} tokens`);
  log(`  After:  ~${after} tokens always loaded`);
  log(`  Savings: ${report.totalTokens > 0 ? Math.round(((report.totalTokens - after) / report.totalTokens) * 100) : 0}%`);
  log("");
  info("Run 'loadout-os rules validate' to confirm invariants.");
}

// ══════════════════════════════════════════════════════════════
// Flat kernel verbs: resolve | explain | usage | dead | overlaps | budget | validate
// ══════════════════════════════════════════════════════════════

export function kernelResolve(args: string[]): void {
  const json = hasFlag(args, "json");
  const result = resolveLoadout({
    projectRoot: flag(args, "project"),
    globalDir: flag(args, "global"),
    orgPath: flag(args, "org"),
    sessionPath: flag(args, "session"),
    allowProjectOverrideGlobal: hasFlag(args, "allow-project-override-global"),
  });

  if (json) {
    log(
      JSON.stringify(
        {
          layers: result.searched,
          entries: result.merged.entries.map((e) => ({
            id: e.id,
            priority: e.priority,
            tokens: e.tokens_est,
            source: result.merged.provenance[e.id],
          })),
          conflicts: result.merged.conflicts,
          budget: result.merged.budget,
        },
        null,
        2,
      ),
    );
    return;
  }

  log(`\n${BOLD}Layer Discovery${RESET}\n`);
  for (const s of result.searched) {
    if (s.found) ok(`${s.name.padEnd(10)} ${DIM}${s.path}${RESET}`);
    else if (s.malformed) warn(`${s.name.padEnd(10)} ${DIM}${s.path}${RESET} ${YELLOW}(malformed JSON — skipped)${RESET}`);
    else log(`  ${DIM}—${RESET} ${s.name.padEnd(10)} ${DIM}${s.path} (not found)${RESET}`);
  }
  if (result.layers.length === 0) {
    log(`\n  ${YELLOW}No loadout indexes found.${RESET}\n`);
    return;
  }
  log(`\n${BOLD}Resolved Entries${RESET} (${result.merged.entries.length} from ${result.layers.length} layer(s))\n`);
  for (const e of result.merged.entries) {
    const src = result.merged.provenance[e.id] ?? "?";
    log(`  ${e.id.padEnd(30)} ${e.priority.padEnd(8)} ${String(e.tokens_est).padStart(6)}  ${src}`);
  }
  log("");
}

export function kernelExplain(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length === 0) {
    fail("MISSING_ARG", "Usage: loadout-os explain <entry-id>", "Run 'loadout-os resolve' to see entries.");
  }
  const entryId = pos[0];
  const json = hasFlag(args, "json");
  const allowProjectOverrideGlobal = hasFlag(args, "allow-project-override-global");
  const { layers } = resolveLoadout({
    projectRoot: flag(args, "project"),
    globalDir: flag(args, "global"),
    orgPath: flag(args, "org"),
    sessionPath: flag(args, "session"),
    allowProjectOverrideGlobal,
  });
  const explanation = explainEntry(entryId, layers, { allowProjectOverrideGlobal });
  if (!explanation) {
    if (json) {
      log(JSON.stringify({ error: "NOT_FOUND", entryId }, null, 2));
      fail("NOT_FOUND", `Entry "${entryId}" not found in any layer`, undefined, 1);
    }
    fail("NOT_FOUND", `Entry "${entryId}" not found in any layer`, "Run 'loadout-os resolve' to see entries.");
  }
  if (json) {
    log(JSON.stringify(explanation, null, 2));
    return;
  }
  log(`\n${BOLD}Entry Explanation: ${CYAN}${explanation.id}${RESET}\n`);
  log(`  Final layer: ${GREEN}${explanation.finalLayer}${RESET}`);
  log(`  Override chain: ${explanation.overrideChain.join(" → ")}`);
  for (const def of explanation.definitions) {
    const statusTag = def.blocked ? ` ${YELLOW}(blocked)${RESET}` : "";
    log(`  ${def.layer}${statusTag}: ${def.priority}, ${def.tokens} tokens — ${def.summary}`);
  }
  log("");
}

export function kernelUsage(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length < 1) fail("MISSING_ARG", "Usage: loadout-os usage <jsonl>");
  const jsonl = resolve(pos[0]);
  const json = hasFlag(args, "json");
  const { events, skipped } = readUsageWithStats(jsonl);
  if (events.length === 0) {
    if (json) { log("[]"); return; }
    info("No usage events found");
    return;
  }
  const summary = summarizeUsage(events);
  if (json) {
    log(JSON.stringify(summary.map(summaryToJSON), null, 2));
    return;
  }
  if (skipped > 0) warn(`Skipped ${skipped} malformed line(s)`);
  log(`\n${BOLD}Usage Summary${RESET} (${events.length} events)\n`);
  log(`  ${"Entry".padEnd(30)} ${"Loads".padStart(6)} ${"Tokens".padStart(8)}`);
  for (const s of summary) {
    log(`  ${s.entryId.padEnd(30)} ${String(s.loadCount).padStart(6)} ${String(s.totalTokens).padStart(8)}`);
  }
  log("");
}

export function kernelDead(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length < 2) fail("MISSING_ARG", "Usage: loadout-os dead <index> <jsonl>");
  const index = loadKernelIndex(pos[0]);
  const events = readUsage(resolve(pos[1]));
  const dead = findDeadEntries(index, events);
  const json = hasFlag(args, "json");
  if (json) {
    log(JSON.stringify(dead.map((d) => ({ id: d.entry.id, tokens: d.entry.tokens_est, reason: d.reason })), null, 2));
    return;
  }
  if (dead.length === 0) {
    ok("No dead entries — all entries loaded at least once");
    return;
  }
  log(`\n${BOLD}Dead Entries${RESET} (${dead.length} never loaded)\n`);
  let wasted = 0;
  for (const d of dead) {
    warn(`${d.entry.id} (${d.entry.tokens_est} tokens)`);
    wasted += d.entry.tokens_est;
  }
  log(`\n  ${RED}${wasted.toLocaleString()} tokens${RESET} in entries never loaded\n`);
}

export function kernelOverlaps(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length < 1) fail("MISSING_ARG", "Usage: loadout-os overlaps <index>");
  const index = loadKernelIndex(pos[0]);
  const overlaps = findKeywordOverlaps(index);
  const json = hasFlag(args, "json");
  if (json) {
    log(JSON.stringify(overlaps, null, 2));
    return;
  }
  if (overlaps.length === 0) {
    ok("No keyword overlaps — routing is unambiguous");
    return;
  }
  log(`\n${BOLD}Keyword Overlaps${RESET} (${overlaps.length})\n`);
  for (const o of overlaps) log(`  ${YELLOW}${o.keyword}${RESET} → ${o.entries.join(", ")}`);
  log("");
}

export function kernelBudget(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length < 1) fail("MISSING_ARG", "Usage: loadout-os budget <index> [jsonl]");
  const index = loadKernelIndex(pos[0]);
  const usage = pos.length >= 2 ? summarizeUsage(readUsage(resolve(pos[1]))) : undefined;
  const breakdown = analyzeBudget(index, usage);
  const json = hasFlag(args, "json");
  if (json) {
    log(JSON.stringify(breakdown, null, 2));
    return;
  }
  log(`\n${BOLD}Token Budget Breakdown${RESET}\n`);
  log(`  Total:  ${breakdown.totalTokens.toLocaleString()} tokens`);
  log(`  Core:   ${breakdown.coreTokens.toLocaleString()} (${breakdown.coreEntries}) · Domain: ${breakdown.domainTokens.toLocaleString()} (${breakdown.domainEntries}) · Manual: ${breakdown.manualTokens.toLocaleString()} (${breakdown.manualEntries})`);
  if (breakdown.observedAvg !== null) log(`  ${GREEN}Observed avg load:${RESET} ${breakdown.observedAvg.toLocaleString()} tokens/load`);
  log("");
}

export function kernelValidate(args: string[]): void {
  const pos = positionalArgs(args);
  if (pos.length < 1) fail("MISSING_ARG", "Usage: loadout-os validate <index>");
  const index = loadKernelIndex(pos[0]);
  const issues = validateIndex(index);
  const json = hasFlag(args, "json");
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  if (json) {
    log(JSON.stringify({ valid: errors.length === 0, errors: errors.length, warnings: warnings.length, issues }, null, 2));
    if (errors.length > 0) fail("VALIDATION_FAILED", `${errors.length} error(s)`, undefined, 1);
    return;
  }
  if (issues.length === 0) {
    ok(`Index is valid (${index.entries.length} entries)`);
    return;
  }
  log(`\n${BOLD}Validation Results${RESET}\n`);
  for (const i of errors) {
    log(`  ${RED}✗ [${i.code}]${RESET} ${i.message}`);
    if (i.hint) log(`    ${DIM}${i.hint}${RESET}`);
  }
  for (const i of warnings) warn(`[${i.code}] ${i.message}`);
  log(`\n  ${errors.length} error(s), ${warnings.length} warning(s)`);
  if (errors.length > 0) fail("VALIDATION_FAILED", `${errors.length} error(s)`, undefined, 1);
}
