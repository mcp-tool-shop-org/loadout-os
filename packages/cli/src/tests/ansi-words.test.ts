import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isBashCommandReadOnly, parseBashCommand } from "../pretool-fast.js";

test("ANSI-C words retain their contents and the next command boundary", () => {
  const parsed = parseBashCommand("ls $'it\\'s; ok'; pwd");
  assert.equal(parsed.hasUnclosedQuote, false);
  assert.deepEqual(parsed.segments.map(s => s.tokens), [["ls", "it's; ok"], ["pwd"]]);
  // pwd is outside the fast path's explicit allowlist. The second command counts.
  assert.equal(isBashCommandReadOnly(parsed), false);
  assert.equal(isBashCommandReadOnly(parseBashCommand("ls $'it\\'s'; ls")), true);
  assert.deepEqual(parseBashCommand("ls $'\\141\\x62\\u0063\\U00000064' $'\\cA' $'\\q'").segments[0].tokens,
    ["ls", "abcd", "\x01", "\\q"]);
  assert.equal(parseBashCommand("ls $'unfinished\\'").hasUnclosedQuote, true);
  assert.equal(parseBashCommand("ls $'end\\").hasUnclosedQuote, true);
  assert.deepEqual(parseBashCommand("ls \"$'literal'\"").segments[0].tokens, ["ls", "$'literal'"]);
  assert.deepEqual(parseBashCommand("ls $'a\\\\' $'a\\tb' a$'b'c $''").segments[0].tokens,
    ["ls", "a\\", "a\tb", "abc", ""]);
});

test("nested commands and heredoc detection use the same ANSI-C word boundary", () => {
  const nested = parseBashCommand("echo $(ls $'it\\'s)'; pwd)");
  assert.equal(nested.hasUnclosedQuote, false);
  assert.ok(nested.segments.some(s => s.tokens[0] === "pwd" && s.inSubshell));
  assert.equal(parseBashCommand("echo $(ls $'unfinished)").hasUnclosedQuote, true);
  assert.equal(parseBashCommand("ls $'first\n<<text'").hasHeredoc, false);
  const doc = parseBashCommand("cat $'it\\'s' <<EOF\ntext\nEOF");
  assert.deepEqual(doc.heredocBodies, ["text"]);
  assert.equal(parseBashCommand("ls $'it\\'s << text'").hasHeredoc, false);
});

test("spawned PreToolUse evaluates a quoted fixture target and logs the policy decision", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loadout-word-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "hook-decisions.jsonl");
  const profiles = join(dir, "profiles.json");
  const store = join(dir, "fixture").replaceAll("\\", "/");
  writeFileSync(profiles, JSON.stringify({ profiles: { [dir]: { profile: "docs", store } } }));
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const run = (command: string) => spawnSync(process.execPath, [
    cli, "hook", "pre-tool", "--profiles", profiles, "--log", log,
  ], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir }),
    cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: "" },
  });
  assert.equal(run("ls $'it\\'s'").status, 0);
  assert.equal(existsSync(log), false);
  const denied = run("printf test > $'" + store + "/it\\'s.md'");
  assert.equal(denied.status, 2);
  const decision = JSON.parse(readFileSync(log, "utf8").trim());
  assert.ok(decision.matched.some((m: { id: string }) => m.id === "memory-shell-write"));
  assert.equal(existsSync(join(store, "it's.md")), false);
  console.log("PROOF PreToolUse read=0, protected fixture=2, audit=memory-shell-write");
});
