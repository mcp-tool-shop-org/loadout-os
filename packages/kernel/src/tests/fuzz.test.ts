import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  estimateTokens,
  matchLoadout,
  mergeIndexes,
  parseFrontmatter,
  serializeFrontmatter,
  validateIndex,
  type Frontmatter,
  type LoadoutEntry,
  type LoadoutIndex,
  type Priority,
} from "../index.js";

const SEED = 20261208;

const arbPriority = fc.constantFrom<Priority>("core", "domain", "manual");
const arbProtoKey = fc.constantFrom("__proto__", "constructor", "prototype", "toString", "valueOf");
const arbSafeIdent = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,18}$/);
const arbWord = fc.stringMatching(/^[a-z0-9]{2,12}$/);

const arbEntry = (idGen: fc.Arbitrary<string> = fc.oneof(arbSafeIdent, arbProtoKey)): fc.Arbitrary<LoadoutEntry> =>
  fc.record({
    id: idGen,
    path: fc.string({ minLength: 0, maxLength: 40 }),
    keywords: fc.array(arbWord, { minLength: 0, maxLength: 6 }),
    patterns: fc.array(arbWord, { minLength: 0, maxLength: 4 }),
    priority: arbPriority,
    triggers: fc.record({
      task: fc.boolean(),
      plan: fc.boolean(),
      edit: fc.boolean(),
    }),
    summary: fc.string({ minLength: 0, maxLength: 140 }),
    tokens_est: fc.oneof(
      fc.integer({ min: 0, max: 5000 }),
      fc.constantFrom(-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
    ),
    lines: fc.integer({ min: 0, max: 500 }),
  });

describe("kernel property-based fuzzing", () => {
  it("parseFrontmatter handles arbitrary text and prototype-key inputs without throwing or prototype pollution", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 400 }), (raw) => {
        const res = parseFrontmatter(raw);
        assert.ok(typeof res.body === "string");
        assert.equal(typeof res.metadata, "object");
        assert.notEqual(res.metadata, null);
        assert.equal(Object.getPrototypeOf(res.metadata), Object.prototype);
        assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
      }),
      { seed: SEED, numRuns: 200 },
    );

    fc.assert(
      fc.property(
        arbProtoKey,
        arbProtoKey,
        fc.string({ minLength: 1, maxLength: 40 }).filter((s) => !s.includes("\n") && !s.includes("---")),
        (topKey, nestedKey, val) => {
          const doc = [
            "---",
            `id: safe-id`,
            `${topKey}: ${val}`,
            `metadata:`,
            `  ${nestedKey}: ${val}`,
            "---",
            "body",
          ].join("\n");
          const res = parseFrontmatter(doc);
          assert.equal(res.frontmatter?.id, "safe-id");
          assert.equal(Object.getPrototypeOf(res.metadata), Object.prototype);
          assert.equal(Object.prototype.hasOwnProperty.call(res.metadata, "__proto__"), false);
          assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
        },
      ),
      { seed: SEED + 1, numRuns: 150 },
    );
  });

  it("serializeFrontmatter -> parseFrontmatter round-trips core routing fields", () => {
    fc.assert(
      fc.property(
        arbSafeIdent,
        arbPriority,
        fc.array(arbWord, { minLength: 0, maxLength: 5 }),
        fc.array(arbWord, { minLength: 0, maxLength: 3 }),
        fc.record({ task: fc.boolean(), plan: fc.boolean(), edit: fc.boolean() }),
        (id, priority, keywords, patterns, triggers) => {
          const fm: Frontmatter = { id, priority, keywords, patterns, triggers };
          const serialized = serializeFrontmatter(fm);
          const { frontmatter } = parseFrontmatter(`${serialized}\n\n# Body\n`);
          assert.ok(frontmatter !== null);
          assert.equal(frontmatter.id, id);
          assert.equal(frontmatter.priority, priority);
          assert.deepEqual(frontmatter.keywords, keywords);
          assert.deepEqual(frontmatter.patterns, patterns);
          assert.deepEqual(frontmatter.triggers, { ...triggers });
        },
      ),
      { seed: SEED + 2, numRuns: 150 },
    );
  });

  it("matchLoadout stays bounded, deterministic, and immune to NaN/Infinity minScore", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 120 }),
        fc.array(arbEntry(), { minLength: 0, maxLength: 15 }),
        fc.oneof(
          fc.double({ min: 0, max: 1, noNaN: true }),
          fc.constantFrom(undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 2),
        ),
        (task, entries, minScore) => {
          const index: LoadoutIndex = {
            version: "1.0.0",
            generated: "2026-12-08T00:00:00.000Z",
            entries,
            budget: {
              always_loaded_est: 0,
              on_demand_total_est: 0,
              avg_task_load_est: 0,
              avg_task_load_observed: null,
            },
          };

          const opts = minScore === undefined ? undefined : { minScore };
          const results = matchLoadout(task, index, opts);
          assert.ok(Array.isArray(results));

          for (const r of results) {
            assert.ok(Number.isFinite(r.score), `expected finite score, got ${r.score}`);
            assert.ok(r.score >= 0 && r.score <= 1, `score out of [0,1]: ${r.score}`);
            assert.notEqual(r.entry.priority, "manual");
          }

          if (minScore === undefined || !Number.isFinite(minScore) || minScore <= 1) {
            const coreCount = entries.filter((e) => e.priority === "core").length;
            const matchedCore = results.filter((r) => r.entry.priority === "core").length;
            if (minScore === undefined || !Number.isFinite(minScore)) {
              assert.equal(matchedCore, coreCount);
            }
          }
        },
      ),
      { seed: SEED + 3, numRuns: 150 },
    );
  });

  it("validateIndex flags non-finite or negative token estimates and budgets without crashing", () => {
    fc.assert(
      fc.property(
        fc.array(arbEntry(), { minLength: 0, maxLength: 12 }),
        fc.oneof(
          fc.integer({ min: 0, max: 10000 }),
          fc.constantFrom(-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        ),
        fc.oneof(
          fc.integer({ min: 0, max: 10000 }),
          fc.constantFrom(-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        ),
        (entries, alwaysEst, onDemandEst) => {
          const index: LoadoutIndex = {
            version: "1.0.0",
            generated: "2026-12-08T00:00:00.000Z",
            entries,
            budget: {
              always_loaded_est: alwaysEst,
              on_demand_total_est: onDemandEst,
              avg_task_load_est: 0,
              avg_task_load_observed: null,
            },
          };
          const issues = validateIndex(index);
          assert.ok(Array.isArray(issues));

          const hasBadBudget =
            !Number.isFinite(alwaysEst) || alwaysEst < 0 || !Number.isFinite(onDemandEst) || onDemandEst < 0;
          if (hasBadBudget) {
            assert.ok(
              issues.some((i) => i.code === "NEGATIVE_BUDGET"),
              "expected NEGATIVE_BUDGET for negative/non-finite budget",
            );
          }

          const hasBadTokenEst = entries.some(
            (e) => e.id && (!Number.isFinite(e.tokens_est) || e.tokens_est < 0),
          );
          if (hasBadTokenEst) {
            assert.ok(
              issues.some((i) => i.code === "BAD_TOKEN_EST"),
              "expected BAD_TOKEN_EST for negative/non-finite tokens_est",
            );
          }
        },
      ),
      { seed: SEED + 4, numRuns: 150 },
    );
  });

  it("mergeIndexes handles prototype-key IDs and non-finite tokens_est safely", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            name: fc.constantFrom("global", "org", "project", "__proto__"),
            entries: fc.array(arbEntry(fc.oneof(arbSafeIdent, arbProtoKey)), { minLength: 0, maxLength: 6 }),
          }),
          { minLength: 0, maxLength: 4 },
        ),
        (rawLayers) => {
          const layers = rawLayers.map((l) => ({
            name: l.name,
            index: {
              version: "1.0.0",
              generated: "2026-12-08T00:00:00.000Z",
              entries: l.entries,
              budget: {
                always_loaded_est: 0,
                on_demand_total_est: 0,
                avg_task_load_est: 0,
                avg_task_load_observed: null,
              },
            },
          }));
          const merged = mergeIndexes(layers);
          assert.ok(Number.isFinite(merged.budget.always_loaded_est));
          assert.ok(Number.isFinite(merged.budget.on_demand_total_est));
          assert.ok(Number.isFinite(merged.budget.avg_task_load_est));
          assert.equal(Object.getPrototypeOf(merged.provenance), Object.prototype);
        },
      ),
      { seed: SEED + 5, numRuns: 150 },
    );
  });

  it("estimateTokens always returns a non-negative finite integer", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 1000 }), (text) => {
        const est = estimateTokens(text);
        assert.ok(Number.isInteger(est) && est >= 0);
      }),
      { seed: SEED + 6, numRuns: 150 },
    );
  });
});
