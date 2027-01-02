import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");

const SITES = [
  "site",
  "packages/kernel/site",
  "packages/memories/site",
  "packages/rules/site",
] as const;

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  assert.match(clean, /^[0-9a-f]{6}$/i, `Expected 6-digit hex color, got ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match && match[1], `Missing CSS block for selector: ${selector}`);
  return match[1];
}

function parseCustomProps(block: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    props[match[1]!] = match[2]!.trim();
  }
  return props;
}

function parseSemverTuple(versionRange: string | undefined, label: string): [number, number, number] {
  assert.ok(versionRange, `Missing version range for ${label}`);
  const match = versionRange.trim().match(/^(?:\^|~|>=)?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/);
  assert.ok(match, `Invalid semver floor range for ${label}: ${versionRange}`);
  return [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
  ];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function assertSemverAtLeast(
  actual: string | undefined,
  minimum: string,
  label: string,
): void {
  const actualTuple = parseSemverTuple(actual, label);
  const minTuple = parseSemverTuple(minimum, `${label} minimum`);
  assert.ok(
    compareSemver(actualTuple, minTuple) >= 0,
    `${label} version ${actual} is below minimum safe floor ${minimum}`,
  );
}

describe("sites-a11y: Starlight palettes, site configs, lockfile overrides, and CI governance", () => {
  for (const siteDir of SITES) {
    it(`${siteDir}/src/styles/starlight-custom.css passes WCAG 2.2 AA dark and light contrast`, () => {
      const css = readFileSync(
        resolve(REPO_ROOT, siteDir, "src/styles/starlight-custom.css"),
        "utf-8",
      );

      const dark = parseCustomProps(extractBlock(css, ":root:not([data-theme='light'])"));
      const light = parseCustomProps(extractBlock(css, ":root[data-theme='light']"));

      for (const req of [
        "--sl-color-bg",
        "--sl-color-bg-sidebar",
        "--sl-color-bg-nav",
        "--sl-color-white",
        "--sl-color-text",
        "--sl-color-gray-3",
        "--sl-color-accent-low",
        "--sl-color-accent",
        "--sl-color-accent-high",
        "--sl-color-text-accent",
      ]) {
        assert.ok(dark[req], `${siteDir} dark block missing ${req}`);
        assert.ok(light[req], `${siteDir} light block missing ${req}`);
      }

      for (const bgKey of ["--sl-color-bg", "--sl-color-bg-sidebar", "--sl-color-bg-nav"]) {
        for (const fgKey of [
          "--sl-color-white",
          "--sl-color-text",
          "--sl-color-gray-3",
          "--sl-color-accent",
          "--sl-color-accent-high",
          "--sl-color-text-accent",
        ]) {
          const ratio = contrastRatio(dark[fgKey]!, dark[bgKey]!);
          assert.ok(
            ratio >= 4.5,
            `${siteDir} dark ${fgKey} (${dark[fgKey]}) on ${bgKey} (${dark[bgKey]}) = ${ratio.toFixed(2)}:1 < 4.5:1`,
          );
        }
      }

      const darkChip = contrastRatio(dark["--sl-color-accent-high"]!, dark["--sl-color-accent-low"]!);
      assert.ok(darkChip >= 4.5, `${siteDir} dark accent chip contrast ${darkChip.toFixed(2)}:1 < 4.5:1`);

      for (const bgKey of ["--sl-color-bg", "--sl-color-bg-sidebar", "--sl-color-bg-nav"]) {
        for (const fgKey of [
          "--sl-color-white",
          "--sl-color-text",
          "--sl-color-gray-1",
          "--sl-color-gray-2",
          "--sl-color-gray-3",
          "--sl-color-accent",
          "--sl-color-accent-high",
          "--sl-color-text-accent",
        ]) {
          assert.ok(light[fgKey], `${siteDir} light block missing ${fgKey}`);
          const ratio = contrastRatio(light[fgKey]!, light[bgKey]!);
          assert.ok(
            ratio >= 4.5,
            `${siteDir} light ${fgKey} (${light[fgKey]}) on ${bgKey} (${light[bgKey]}) = ${ratio.toFixed(2)}:1 < 4.5:1`,
          );
        }
      }

      const lightChip = contrastRatio(light["--sl-color-accent-high"]!, light["--sl-color-accent-low"]!);
      assert.ok(lightChip >= 4.5, `${siteDir} light accent chip contrast ${lightChip.toFixed(2)}:1 < 4.5:1`);

      const darkCopy = extractBlock(css, ":root .expressive-code .copy button");
      assert.match(darkCopy, /opacity\s*:\s*1\s*;/);
      const darkBorder = darkCopy.match(/border\s*:\s*1px\s+solid\s+(#[0-9a-f]{6})\s*;/i);
      assert.ok(darkBorder?.[1], `${siteDir} missing hex border on dark copy button`);
      assert.ok(
        contrastRatio(darkBorder[1], dark["--sl-color-bg"]!) >= 3,
        `${siteDir} dark copy button border < 3:1`,
      );

      const lightCopy = extractBlock(css, ":root[data-theme='light'] .expressive-code .copy button");
      assert.match(lightCopy, /opacity\s*:\s*1\s*;/);
      const lightBorder = lightCopy.match(/border\s*:\s*1px\s+solid\s+(#[0-9a-f]{6})\s*;/i);
      assert.ok(lightBorder?.[1], `${siteDir} missing hex border on light copy button`);
      assert.ok(
        contrastRatio(lightBorder[1], light["--sl-color-bg"]!) >= 3,
        `${siteDir} light copy button border < 3:1 on bg`,
      );
      assert.ok(
        contrastRatio(lightBorder[1], light["--sl-color-bg-sidebar"]!) >= 3,
        `${siteDir} light copy button border < 3:1 on sidebar`,
      );
    });

    it(`${siteDir}/package.json meets minimum @mcptoolshop/site-theme, Node engine, and security override floors`, () => {
      const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, siteDir, "package.json"), "utf-8")) as {
        engines?: { node?: string };
        dependencies?: Record<string, string>;
        overrides?: Record<string, string>;
      };
      assert.ok(pkg.engines?.node, `${siteDir} package.json missing engines.node`);
      assertSemverAtLeast(pkg.dependencies?.["@mcptoolshop/site-theme"], "2.4.1", `${siteDir} @mcptoolshop/site-theme`);
      assertSemverAtLeast(pkg.dependencies?.["astro"], "7.3.3", `${siteDir} astro`);
      assertSemverAtLeast(pkg.dependencies?.["@astrojs/starlight"], "0.42.1", `${siteDir} @astrojs/starlight`);
      assertSemverAtLeast(pkg.overrides?.["postcss-selector-parser"], "7.2.1", `${siteDir} postcss-selector-parser`);
      assertSemverAtLeast(pkg.overrides?.["css-what"], "8.1.0", `${siteDir} css-what`);
      assertSemverAtLeast(pkg.overrides?.["domutils"], "4.1.2", `${siteDir} domutils`);
      assertSemverAtLeast(pkg.overrides?.["js-yaml"], "4.3.3", `${siteDir} js-yaml`);
      assertSemverAtLeast(pkg.overrides?.["semver"], "7.8.6", `${siteDir} semver`);
    });
  }

  it("semver floor helper allows higher minor/patch versions and rejects downgrades", () => {
    assert.doesNotThrow(() => assertSemverAtLeast("^0.43.0", "0.42.1", "starlight minor bump"));
    assert.doesNotThrow(() => assertSemverAtLeast("^7.4.14", "7.3.3", "astro minor bump"));
    assert.doesNotThrow(() => assertSemverAtLeast("^2.4.2", "2.4.1", "site-theme patch bump"));
    assert.throws(() => assertSemverAtLeast("^0.42.0", "0.42.1", "starlight downgrade"));
    assert.throws(() => assertSemverAtLeast("^7.3.2", "7.3.3", "astro downgrade"));
    assert.throws(() => assertSemverAtLeast("^2.3.9", "2.4.1", "site-theme downgrade"));
    assert.throws(() => assertSemverAtLeast(undefined, "2.4.1", "missing package"));
  });

  it("site/astro.config.mjs sets empty logo alt so title is announced once", () => {
    const astroCfg = readFileSync(resolve(REPO_ROOT, "site/astro.config.mjs"), "utf-8");
    const logoBlock = astroCfg.match(/logo\s*:\s*\{([^}]*)\}/);
    assert.ok(logoBlock?.[1], "Missing logo block in site/astro.config.mjs");
    assert.match(logoBlock[1], /alt\s*:\s*['"]['"]/);
    assert.match(logoBlock[1], /replacesTitle\s*:\s*false/);
  });

  it("packages/kernel/site/src/site-config.ts API entries use signature and description", () => {
    const siteCfg = readFileSync(
      resolve(REPO_ROOT, "packages/kernel/site/src/site-config.ts"),
      "utf-8",
    );
    const apisBlock = siteCfg.match(/apis\s*:\s*\[([\s\S]*?)\n\s*\],/);
    assert.ok(apisBlock?.[1], "Missing apis array in packages/kernel/site/src/site-config.ts");

    // Extract top-level object literals while skipping quoted strings (descriptions may contain braces).
    const src = apisBlock[1];
    const entries: string[] = [];
    let depth = 0;
    let start = -1;
    let quote: string | null = null;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i]!;
      if (quote) {
        if (ch === "\\") {
          i++;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start >= 0) {
          entries.push(src.slice(start + 1, i));
          start = -1;
        }
      }
    }

    assert.equal(entries.length, 6, "Expected 6 API entries");
    for (const body of entries) {
      assert.match(body, /\bsignature\s*:/);
      assert.match(body, /\bdescription\s*:/);
      assert.doesNotMatch(body, /\bname\s*:/);
      assert.doesNotMatch(body, /\bdesc\s*:/);
    }
  });

  it(".github/workflows/ci.yml isolates npm audit, builds all 4 sites on PRs, and preserves Pages jobs", () => {
    const ci = readFileSync(resolve(REPO_ROOT, ".github/workflows/ci.yml"), "utf-8");
    assert.match(ci, /^\s{2}audit:/m, "Expected isolated audit job in ci.yml");
    const buildJob = ci.slice(ci.indexOf("  build-and-test:"), ci.indexOf("  codecov:"));
    assert.doesNotMatch(buildJob, /npm audit/, "build-and-test job must not run blocking inline npm audit");
    assert.match(ci, /run:\s*npm audit --audit-level=moderate\s*$/m);
    for (const siteDir of SITES) {
      const escaped = siteDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(ci, new RegExp(`run:\\s*npm audit --audit-level=moderate --prefix ${escaped}\\s*$`, "m"));
    }
    const sitePrJob = ci.slice(ci.indexOf("  build-site-pr:"), ci.indexOf("  build-pages:"));
    for (const siteDir of SITES) {
      assert.ok(sitePrJob.includes(siteDir), `build-site-pr must build nested site ${siteDir}`);
    }
    assert.match(ci, /^\s{2}build-pages:/m);
    assert.match(ci, /^\s{2}deploy-pages:/m);
  });

  it(".github/dependabot.yml covers github-actions and all 5 npm directories with grouped weekly updates", () => {
    const dependabot = readFileSync(resolve(REPO_ROOT, ".github/dependabot.yml"), "utf-8");
    const limitMatches = dependabot.match(/open-pull-requests-limit:\s*5/g) ?? [];
    assert.equal(limitMatches.length, 6, "Expected 6 update configs with open-pull-requests-limit: 5");
    const intervalMatches = dependabot.match(/interval:\s*"weekly"/g) ?? [];
    assert.equal(intervalMatches.length, 6, "Expected 6 weekly schedules");
    const groupMatches = dependabot.match(/minor-and-patch:/g) ?? [];
    assert.equal(groupMatches.length, 6, "Expected 6 minor-and-patch update groups");
    const astroGroupMatches = dependabot.match(/^\s+astro:$/gm) ?? [];
    assert.equal(astroGroupMatches.length, 4, "Expected 4 coupled astro groups across site directories");
    const tailwindGroupMatches = dependabot.match(/^\s+tailwindcss:$/gm) ?? [];
    assert.equal(tailwindGroupMatches.length, 4, "Expected 4 coupled tailwindcss groups across site directories");
    assert.match(dependabot, /^\s+eslint:$/m, "Expected coupled eslint group in root npm updates");
    assert.match(dependabot, /^\s+vitest:$/m, "Expected coupled vitest group in root npm updates");
    for (const expectedDir of [
      'directory: "/"',
      'directory: "/site"',
      'directory: "/packages/kernel/site"',
      'directory: "/packages/memories/site"',
      'directory: "/packages/rules/site"',
    ]) {
      assert.ok(dependabot.includes(expectedDir), `Missing dependabot entry for ${expectedDir}`);
    }
  });
});
