/**
 * Token budget dashboard.
 *
 * Shows the physics of the system: what's always loaded, what's on-demand,
 * and how much context you're saving per session.
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { estimateTokens } from "./parser.js";
import { resolveClaudeMd } from "./analyze.js";
import { log, fail, BOLD, DIM, RESET, CYAN, GREEN, YELLOW } from "./console.js";
import { positionalArgs, flagValue, hasFlag } from "./console.js";
import type { RuleIndex } from "./types.js";

function validateParsedRuleIndex(parsed: unknown): RuleIndex {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(
      "INVALID_INDEX",
      "index.json must be a JSON object",
      "Run 'claude-rules validate' to diagnose",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.entries)) {
    fail(
      "INVALID_INDEX",
      "index.json is missing a valid 'entries' array",
      "Run 'claude-rules validate' to diagnose",
    );
  }
  for (let i = 0; i < obj.entries.length; i++) {
    const e = obj.entries[i];
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      fail(
        "INVALID_INDEX",
        `index.json entry[${i}] is null or not an object`,
        "Run 'claude-rules validate' to diagnose",
      );
    }
    const rec = e as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      typeof rec.path !== "string" ||
      typeof rec.priority !== "string" ||
      !Array.isArray(rec.keywords) ||
      typeof rec.tokens_est !== "number" ||
      !Number.isFinite(rec.tokens_est) ||
      typeof rec.lines !== "number" ||
      !Number.isFinite(rec.lines)
    ) {
      fail(
        "INVALID_INDEX",
        `index.json entry[${i}] is missing required fields (id, path, priority, keywords, tokens_est, lines)`,
        "Run 'claude-rules validate' to diagnose",
      );
    }
  }
  if (!obj.budget || typeof obj.budget !== "object" || Array.isArray(obj.budget)) {
    fail(
      "INVALID_INDEX",
      "index.json is missing a valid 'budget' object",
      "Run 'claude-rules validate' to diagnose",
    );
  }
  const budget = obj.budget as Record<string, unknown>;
  if (
    budget.avg_task_load_observed !== undefined &&
    budget.avg_task_load_observed !== null &&
    (typeof budget.avg_task_load_observed !== "number" ||
      !Number.isFinite(budget.avg_task_load_observed))
  ) {
    fail(
      "INVALID_INDEX",
      "index.json budget.avg_task_load_observed must be a number or null",
      "Run 'claude-rules validate' to diagnose",
    );
  }
  if (budget.avg_task_load_observed === undefined) {
    budget.avg_task_load_observed = null;
  }
  return parsed as RuleIndex;
}

// ── CLI command: stats ─────────────────────────────────────────
export async function cmdStats(args: string[]): Promise<void> {
  const jsonMode = hasFlag(args, "--json");
  const lazy = hasFlag(args, "--lazy");
  // RUL-B2: mirror split's --lazy default (.claude/loadout) so stats reports on
  // the directory a lazy split actually wrote to, instead of an empty
  // .claude/rules.
  const rulesDir =
    flagValue(args, "--rules-dir") ?? (lazy ? ".claude/loadout" : ".claude/rules");
  const repoRoot = process.cwd();
  const absRulesDir = resolve(repoRoot, rulesDir);
  const indexPath = join(absRulesDir, "index.json");

  // Check if split has been done
  if (!existsSync(indexPath)) {
    // No split yet — analyze the monolithic file
    const filePath = resolveClaudeMd(positionalArgs(args, ["--rules-dir"]));
    if (!existsSync(filePath)) {
      fail(
        "IO_FILE_NOT_FOUND",
        "No CLAUDE.md or index.json found",
        "Run 'claude-rules analyze' first to see what can be optimized",
      );
    }

    const content = readFileSync(filePath, "utf8");
    const lines = content.split("\n").length;
    const tokens = estimateTokens(content);

    if (jsonMode) {
      console.log(JSON.stringify({
        mode: "monolithic",
        claudeMd: { lines, tokens },
        rules: [],
        budget: { alwaysLoaded: tokens, onDemandTotal: 0, savingsPct: 0 },
      }, null, 2));
      return;
    }

    log("");
    log(`${BOLD}claude-rules stats${RESET}  ${DIM}(monolithic — not yet split)${RESET}`);
    log("");
    log(`  ${BOLD}CLAUDE.md${RESET} (always loaded)`);
    log(`    Lines: ${lines}    Tokens (est): ${tokens}`);
    log("");
    log(`  ${DIM}No rule files found. Run 'claude-rules split' to optimize.${RESET}`);
    log("");
    log(`  ${BOLD}Budget${RESET}`);
    log(`    Always loaded:         ${tokens} tokens`);
    log(`    On-demand total:       0 tokens`);
    log(`    ${YELLOW}Savings vs current:    0%${RESET}`);
    log("");
    return;
  }

  // Parse and validate index shape
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(indexPath, "utf8"));
  } catch {
    fail(
      "INVALID_INDEX",
      "Failed to parse index.json",
      "Run 'claude-rules validate' to diagnose",
    );
  }
  const index = validateParsedRuleIndex(parsed);

  // Read actual CLAUDE.md for current always-loaded cost
  const claudeMdPath = resolveClaudeMd(positionalArgs(args, ["--rules-dir"]));
  let claudeMdTokens = 0;
  let claudeMdLines = 0;
  if (existsSync(claudeMdPath)) {
    const content = readFileSync(claudeMdPath, "utf8");
    claudeMdTokens = estimateTokens(content);
    claudeMdLines = content.split("\n").length;
  }

  // Collect rule stats
  const ruleStats: Array<{ id: string; lines: number; tokens: number; priority: string }> = [];
  let totalOnDemandTokens = 0;
  let totalOnDemandLines = 0;

  for (const rule of index.entries) {
    const absPath = resolve(repoRoot, rule.path);
    let actualTokens = rule.tokens_est;
    let actualLines = rule.lines;

    if (existsSync(absPath)) {
      const content = readFileSync(absPath, "utf8");
      actualTokens = estimateTokens(content);
      actualLines = content.split("\n").length;
    }

    totalOnDemandTokens += actualTokens;
    totalOnDemandLines += actualLines;
    ruleStats.push({ id: rule.id, lines: actualLines, tokens: actualTokens, priority: rule.priority });
  }

  const totalTokens = claudeMdTokens + totalOnDemandTokens;
  const totalKeywords = index.entries.reduce((sum, r) => sum + Math.max(r.keywords.length, 1), 0);
  const weightedTaskLoad =
    totalKeywords > 0
      ? Math.round(
          index.entries.reduce((sum, r, i) => {
            const tokens = ruleStats[i]?.tokens ?? r.tokens_est;
            const weight = Math.max(r.keywords.length, 1) / totalKeywords;
            return sum + tokens * weight;
          }, 0),
        )
      : 0;

  const savingsPct =
    totalTokens > 0
      ? Math.round(((totalOnDemandTokens) / totalTokens) * 100)
      : 0;

  // JSON output mode
  if (jsonMode) {
    console.log(JSON.stringify({
      mode: "split",
      claudeMd: { lines: claudeMdLines, tokens: claudeMdTokens },
      rules: ruleStats,
      budget: {
        alwaysLoaded: claudeMdTokens,
        onDemandTotal: totalOnDemandTokens,
        avgTaskLoadEst: weightedTaskLoad,
        avgTaskLoadObs: index.budget.avg_task_load_observed,
        savingsPct,
      },
    }, null, 2));
    return;
  }

  // Human-readable output
  log("");
  log(`${BOLD}claude-rules stats${RESET}`);
  log("");

  log(`  ${BOLD}CLAUDE.md${RESET} (always loaded)`);
  log(`    Lines: ${claudeMdLines}    Tokens (est): ${claudeMdTokens}`);
  log("");

  if (ruleStats.length > 0) {
    log(`  ${BOLD}Rule files${RESET} (on-demand)`);

    for (const rule of ruleStats) {
      const priorityColor =
        rule.priority === "domain"
          ? CYAN
          : rule.priority === "manual"
            ? DIM
            : GREEN;

      log(
        `    ${rule.id.padEnd(24)} ${String(rule.lines).padStart(4)} lines  ${String(rule.tokens).padStart(5)} tokens  ${priorityColor}${rule.priority}${RESET}`,
      );
    }

    log(`    ${"─".repeat(58)}`);
    log(
      `    ${"Total on-demand".padEnd(24)} ${String(totalOnDemandLines).padStart(4)} lines  ${String(totalOnDemandTokens).padStart(5)} tokens`,
    );
    log("");

    log(`  ${BOLD}Budget${RESET}`);
    log(`    Always loaded:         ${claudeMdTokens} tokens`);
    log(`    On-demand total:       ${totalOnDemandTokens} tokens`);
    log(`    Avg task load (est):   ${weightedTaskLoad} tokens  ${DIM}(keyword-weighted)${RESET}`);
    if (index.budget.avg_task_load_observed !== null) {
      log(`    Avg task load (obs):   ${index.budget.avg_task_load_observed} tokens`);
    }
    log(`    ${GREEN}Savings vs monolithic:   ${savingsPct}%${RESET}`);
  }

  log("");
}
