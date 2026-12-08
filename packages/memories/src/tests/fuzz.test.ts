import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  extractKeywords,
  nameToId,
  normalizeSubindexFilename,
  parseMemoryMd,
  parseSplitRules,
  resolveRefPath,
  SplitError,
} from "../index.js";

const SEED = 20261208;

describe("memories property-based fuzzing", () => {
  it("parseMemoryMd never throws on arbitrary markdown/text inputs", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 500 }), (content) => {
        const res = parseMemoryMd(content);
        assert.ok(Array.isArray(res.sections));
        assert.ok(Array.isArray(res.refs));
        for (const s of res.sections) {
          assert.ok(s.level >= 1 && s.level <= 6);
          assert.ok(s.startLine <= s.endLine);
        }
        for (const r of res.refs) {
          assert.equal(typeof r.name, "string");
          assert.equal(typeof r.path, "string");
          assert.ok(r.line >= 0);
        }
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  it("nameToId and extractKeywords remain deterministic and bounded on arbitrary strings", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 120 }),
        fc.string({ minLength: 0, maxLength: 300 }),
        (title, body) => {
          const id1 = nameToId(title);
          const id2 = nameToId(title);
          assert.equal(id1, id2);
          assert.equal(typeof id1, "string");

          const kws = extractKeywords(title, body);
          assert.ok(Array.isArray(kws));
          assert.equal(new Set(kws).size, kws.length);
        },
      ),
      { seed: SEED + 1, numRuns: 150 },
    );
  });

  it("parseSplitRules accepts valid rule configs and throws SplitError on arbitrary malformed inputs", () => {
    fc.assert(
      fc.property(fc.anything(), (raw) => {
        try {
          const cfg = parseSplitRules(raw);
          assert.ok(Array.isArray(cfg.rules));
          assert.ok(cfg.rules.length > 0);
        } catch (err) {
          assert.ok(err instanceof SplitError, `expected SplitError, got ${String(err)}`);
        }
      }),
      { seed: SEED + 2, numRuns: 200 },
    );
  });

  it("normalizeSubindexFilename and resolveRefPath handle arbitrary path inputs safely", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 80 }), (rawName) => {
        try {
          const out = normalizeSubindexFilename(rawName);
          assert.ok(/^index-.+\.md$/i.test(out));
        } catch (err) {
          assert.ok(err instanceof SplitError);
        }

        const resolved = resolveRefPath(rawName, ".");
        assert.ok(resolved === null || typeof resolved === "string");
      }),
      { seed: SEED + 3, numRuns: 150 },
    );
  });
});
