import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  classifyPriority,
  estimateTokens,
  extractKeywords,
  generateSummary,
  headingToId,
  parseSections,
  suggestPatterns,
} from "../index.js";

const SEED = 20261208;

describe("rules property-based fuzzing", () => {
  it("parseSections produces valid non-negative section ranges on arbitrary text", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 600 }), (content) => {
        const sections = parseSections(content);
        assert.ok(Array.isArray(sections));
        for (const sec of sections) {
          assert.ok(sec.startLine >= 0);
          assert.ok(sec.endLine >= sec.startLine);
          assert.ok(Number.isInteger(sec.tokens_est) && sec.tokens_est >= 0);
          assert.ok(sec.lines >= 0);
        }
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  it("headingToId, classifyPriority, extractKeywords, generateSummary, suggestPatterns handle arbitrary headings/bodies", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 100 }),
        fc.string({ minLength: 0, maxLength: 400 }),
        (heading, body) => {
          const id = headingToId(heading);
          assert.ok(id.length > 0);
          assert.ok(/^[a-z0-9-]+$/.test(id));

          const lines = body.split("\n");
          const tokens = estimateTokens(body);
          assert.ok(Number.isInteger(tokens) && tokens >= 0);

          const sec = {
            heading,
            level: 2,
            startLine: 0,
            endLine: lines.length,
            content: body,
            lines: lines.length,
            tokens_est: tokens,
          };

          const priority = classifyPriority(sec);
          assert.ok(priority === "core" || priority === "domain" || priority === "manual");

          const kws = extractKeywords(sec);
          assert.ok(Array.isArray(kws));
          assert.equal(new Set(kws).size, kws.length);

          const summary = generateSummary(sec);
          assert.equal(typeof summary, "string");

          const patterns = suggestPatterns(sec);
          assert.ok(Array.isArray(patterns));
        },
      ),
      { seed: SEED + 1, numRuns: 150 },
    );
  });
});
