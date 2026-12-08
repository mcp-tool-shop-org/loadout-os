import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  capRuleMessage,
  extractWritePayload,
  flagValue,
  hasFlag,
  hashToolInput,
  isBashCommandReadOnly,
  normalizePreToolPath,
  parseBashCommand,
  parsePreToolStdin,
  positionalArgs,
  resolveProfile,
  type ProfileConfig,
} from "../index.js";

const SEED = 20261208;
const arbProtoKey = fc.constantFrom("__proto__", "constructor", "prototype", "toString");

describe("cli property-based fuzzing", () => {
  it("parsePreToolStdin rejects malformed input and accepts valid object payloads without prototype pollution", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 300 }), (raw) => {
        try {
          const parsed = parsePreToolStdin(raw);
          assert.equal(typeof parsed.tool_name, "string");
          assert.ok(parsed.tool_name.length > 0);
          assert.equal(typeof parsed.tool_input, "object");
          assert.notEqual(parsed.tool_input, null);
        } catch (err) {
          assert.ok(err instanceof Error);
        }
        assert.equal(({} as Record<string, unknown>).polluted, undefined);
      }),
      { seed: SEED, numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
        fc.string({ minLength: 0, maxLength: 80 }),
        arbProtoKey,
        (toolName, cmd, protoKey) => {
          const raw = `{"tool_name":${JSON.stringify(toolName)},"tool_input":{"command":${JSON.stringify(cmd)},${JSON.stringify(protoKey)}:true}}`;
          const parsed = parsePreToolStdin(raw);
          assert.equal(parsed.tool_name, toolName.trim());
          assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
        },
      ),
      { seed: SEED + 1, numRuns: 150 },
    );
  });

  it("parseBashCommand and isBashCommandReadOnly never crash and enforce unsafe-construct barriers", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 300 }), (cmd) => {
        const parsed = parseBashCommand(cmd);
        assert.equal(parsed.raw, cmd);
        assert.ok(Array.isArray(parsed.segments));

        const readOnly = isBashCommandReadOnly(parsed);
        assert.equal(typeof readOnly, "boolean");
        if (
          parsed.segments.length === 0 ||
          parsed.hasOutputRedirection ||
          parsed.hasHeredoc ||
          parsed.hasUnclosedQuote
        ) {
          assert.equal(readOnly, false);
        }
      }),
      { seed: SEED + 2, numRuns: 250 },
    );
  });

  it("normalizePreToolPath, resolveProfile, extractWritePayload, capRuleMessage, and hashToolInput stay safe", () => {
    const cfg: ProfileConfig = {
      profiles: {
        "E:/AI/docs": "docs",
        "E:/AI/docs/sub": "release",
      },
      storePaths: [],
      profileStores: {},
      projectStores: {},
      rules: {},
      ruleAliases: {},
      warnings: [],
    };

    fc.assert(
      fc.property(
        fc.constantFrom("Write", "Edit", "MultiEdit", "Bash"),
        fc.string({ minLength: 0, maxLength: 160 }),
        fc.dictionary(fc.string({ minLength: 1, maxLength: 20 }), fc.jsonValue()),
        (toolName, pathStr, toolInput) => {
          const norm = normalizePreToolPath(pathStr);
          assert.equal(typeof norm, "string");

          const profile = resolveProfile(pathStr, cfg);
          assert.ok(profile === "default" || profile === "docs" || profile === "release");

          const writePayload = extractWritePayload(toolName, toolInput);
          if (toolName === "Bash") {
            assert.equal(writePayload, undefined);
          } else {
            assert.ok(writePayload !== undefined);
            assert.ok(Array.isArray(writePayload.texts));
          }

          const capped = capRuleMessage(pathStr);
          assert.ok(capped.split("\n").length <= 5);

          const hash = hashToolInput(toolInput);
          assert.ok(/^[0-9a-f]{64}$/.test(hash));
        },
      ),
      { seed: SEED + 3, numRuns: 150 },
    );
  });

  it("console flag helpers never crash on arbitrary argv tokens", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 0, maxLength: 40 }), { minLength: 0, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        (argv, flag) => {
          const has = hasFlag(argv, flag);
          assert.equal(typeof has, "boolean");
          const val = flagValue(argv, flag);
          assert.ok(val === undefined || typeof val === "string");
          const pos = positionalArgs(argv);
          assert.ok(Array.isArray(pos));
        },
      ),
      { seed: SEED + 4, numRuns: 150 },
    );
  });
});
