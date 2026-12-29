/**
 * MEMORY.md parser.
 *
 * Parses MEMORY.md structure:
 * - Sections delimited by ## headings
 * - Memory references: "Name — description → `path`" or "Name → `path`"
 * - Inline entries: "Name — description" (no path)
 *
 * The arrow format is: Name — description → `path`
 * But MEMORY.md uses the actual format from our file, so we parse both:
 *   - Markdown links: [text](url)
 *   - Arrow references: Name — desc → `path`
 *   - Bullet + arrow: "- Name — desc → path"
 */

import type { MemorySection, MemoryRef } from "./types.js";
import { nameToId } from "./index-gen.js";

// Match: "Name — description → `path`" with optional bullet prefix (linear O(n) scanner, no polynomial regex)
function matchArrowRef(line: string): [string, string, string] | null {
  let start = 0;
  if (
    (line.startsWith("-") || line.startsWith("*")) &&
    line.length > 1 &&
    /\s/.test(line[1])
  ) {
    start = 2;
    while (start < line.length && /\s/.test(line[start])) start++;
  }
  const rest = line.slice(start).trimEnd();
  const arrowIdx = rest.lastIndexOf("→");
  if (arrowIdx <= 0) return null;
  if (!/\s/.test(rest[arrowIdx - 1])) return null;
  const afterArrow = rest.slice(arrowIdx + 1);
  if (!afterArrow || !/^\s/.test(afterArrow[0])) return null;
  const rhs = afterArrow.trim();
  if (!rhs) return null;
  const unquoted =
    rhs.startsWith("`") && rhs.endsWith("`") && rhs.length >= 2
      ? rhs.slice(1, -1)
      : rhs.replace(/^`|`$/g, "");
  if (!unquoted || /[\s`]/.test(unquoted)) return null;
  const nameDesc = rest.slice(0, arrowIdx).trimEnd();
  if (!nameDesc) return null;
  return [line, nameDesc, unquoted];
}

// Match inline code path at end: `memory/foo.md`
const INLINE_PATH_RE = /`(memory\/[^\s`]+|[^\s`]+\.md)`/;

// Match a bullet whose FIRST token is a Markdown link to a .md file, optionally
// bolded and optionally led by a short status marker, in EITHER order relative
// to the bold wrapper: "- [Title](file.md) — hook", "- **[Title](dir/file.md)** — hook",
// "- **⭐ [Title](file.md)** — hook", "- ⭐ **[Title](file.md)** — hook". This is the
// index format Claude Code's own memory instructions prescribe.
//
// The link-text group accepts one level of nested `[...]` (e.g.
// "[Loop [v2]](loop.md)") and text with no alphanumerics at all (e.g.
// "[—](loop.md)") via the `(?:[^\[\]]|\[[^\[\]]*\])+` alternation.
//
// `#` is deliberately excluded from the path capture (`[^)#\s]+`), and any
// fragment is consumed separately by the optional `(?:#[^)\s]*)?` group. This
// means:
//   - "notes.txt#sec.md" is NOT treated as a `.md` link: the path capture stops
//     at the `#`, leaving "notes.txt" — which doesn't end in ".md" — so the
//     whole regex fails to match (correctly rejecting the wrong-extension file).
//   - "loop.md#sec" resolves cleanly to path "loop.md" with the "#sec" fragment
//     discarded, so trailing hook text like "→ verify" is never mistaken for an
//     arrow-ref target reached through the fragment.
const LINK_REF_RE =
  /^[-*]\s+(?:\*\*)?(?:[^[\]\w\s*]{1,4}\s*)?(?:\*\*)?\[((?:[^[\]]|\[[^[\]]*\])+)\]\(([^)#\s]+\.md)(?:#[^)\s]*)?\)(?:\*\*)?(.*)$/;

/**
 * Is `path` a genuine relative topic ref (not a prose path-citation)?
 *
 * MEM-001: the inline-path branch used to treat ANY backticked path token
 * anywhere in a line as a ref, turning prose like
 *   "- Memory files: see `memory/index.json`"  or
 *   "Full frame in `.../memory/user_profile.md`" into junk kebab ids.
 * A real ref points at a relative topic file. Reject:
 *   - absolute paths with a drive letter (C:/…, F:\…)
 *   - POSIX-absolute paths (leading /)
 *   - glob patterns (contain *)
 */
function isRelativeTopicPath(path: string): boolean {
  if (!path) return false;
  if (path.includes("\0")) return false; // null byte
  if (path.includes("*")) return false; // glob
  if (path.startsWith("/")) return false; // posix-absolute
  if (/^[a-zA-Z]:[\\/]/.test(path)) return false; // drive-letter absolute
  if (/^\\\\/.test(path)) return false; // UNC
  if (path === ".." || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(path)) return false; // parent traversal
  return true;
}

/**
 * Parse MEMORY.md content into sections and references.
 */
export function parseMemoryMd(content: string): {
  sections: MemorySection[];
  refs: MemoryRef[];
} {
  const lines = content.split("\n");
  const sections: MemorySection[] = [];
  const allRefs: MemoryRef[] = [];

  let currentSection: MemorySection | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Heading detection
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)/);
    if (headingMatch) {
      // Close previous section
      if (currentSection) {
        currentSection.endLine = i - 1;
        sections.push(currentSection);
      }

      currentSection = {
        heading: headingMatch[2].trim(),
        level: headingMatch[1].length,
        entries: [],
        startLine: i,
        endLine: i,
      };
      continue;
    }

    // Skip empty lines and lines that look like plain prose
    if (!trimmed) continue;

    // Try to parse a memory reference (works with or without bullet prefix)
    const ref = parseRefLine(trimmed, i);
    if (ref) {
      allRefs.push(ref);
      if (currentSection) {
        currentSection.entries.push(ref);
      }
    }
  }

  // Close last section
  if (currentSection) {
    currentSection.endLine = lines.length - 1;
    sections.push(currentSection);
  }

  return { sections, refs: allRefs };
}

/**
 * Parse a single line into a MemoryRef, or null if it doesn't match.
 *
 * Supported formats:
 *   - "- AI Loadout — routing core (v1.0.3) → `memory/ai-loadout.md`"
 *   - "- AI Loadout — routing core → memory/ai-loadout.md"
 *   - "- Hard Rules — Don't Delete, CI Fix Protocol → `memory/hard-rules.md`"
 *   - "- [Docs as you go](Feedback/feedback_docs_as_you_go.md) — update docs after each merge"
 */
function parseRefLine(line: string, lineNum: number): MemoryRef | null {
  // Strip leading bullet if present
  const stripped = line.replace(/^[-*]\s+/, "").trim();
  if (!stripped) return null;

  const arrowMatch = matchArrowRef(line);
  const linkMatch = line.match(LINK_REF_RE);
  const hasBacktickedArrowTarget =
    arrowMatch !== null && line.trimEnd().endsWith("`" + arrowMatch[2] + "`");

  // Markdown-link entries: "- [Title](file.md) — hook".
  //
  // MEM-B12 / #20 / #22: for a bullet whose first token is a Markdown link to a
  // relative .md file, the link branch normally wins. The arrow branch is only
  // allowed to override the link when the line has a BACKTICKED arrow target
  // AND either:
  //   (a) that target itself looks like a genuine `.md` topic path (the
  //       MEM-B12 shape: `- [Old](old.md) Topic — desc → \`memory/topic.md\``), or
  //   (b) the text after the link does NOT start with a hook separator
  //       (—, --, -, :), meaning there's no real hook description riding
  //       along with the link, so the arrow is more likely the real ref.
  // Without this, a line like "- [Loop](loop.md) — teach → `verify`" — whose
  // hook text just happens to END with a backticked, non-.md token — would
  // wrongly lose its link ref and report MISSING_TOPIC_FILE: verify (#22).
  const arrowTargetLooksLikeMdPath = arrowMatch !== null && /\.md$/i.test(arrowMatch[2]);
  const linkTrailingText = linkMatch ? linkMatch[3].trim() : "";
  const trailingStartsWithHookSep = /^(?:—|--|-|:)/.test(linkTrailingText);
  const arrowOverridesLink =
    hasBacktickedArrowTarget && (arrowTargetLooksLikeMdPath || !trailingStartsWithHookSep);
  const effectiveLinkMatch = arrowOverridesLink ? null : linkMatch;
  if (effectiveLinkMatch) {
    const [, text, path, rest] = effectiveLinkMatch;
    if (isRelativeTopicPath(path) && !/^[a-z][a-z0-9+.-]*:/i.test(path)) {
      const split = splitNameDesc(text);
      const name = split.name;
      const after = rest.trim().replace(/^(?:—|--|-|:)\s*/, "").trim();
      const description = after || split.description;
      // #22: a genuine Markdown-link match is already a strong, unambiguous
      // signal (unlike the inline-path/arrow branches below, which have to
      // defend against prose citations). Don't additionally reject entries
      // whose derived kebab id would be empty or dashy (e.g. link text with
      // no alphanumerics, like "[—](loop.md)") — the name is still useful.
      return { name, description, path, line: lineNum };
    }
  }

  // Try arrow pattern (handles lines with no leading link, or with a backticked arrow target)
  if (arrowMatch) {
    const [, nameDesc, path] = arrowMatch;
    if (isRelativeTopicPath(path)) {
      const { name, description } = splitNameDesc(nameDesc);
      return { name, description, path, line: lineNum };
    }
  }

  // Try inline path pattern (backtick path anywhere in line).
  //
  // MEM-001: this branch is the source of the junk-index defect. It used to
  // accept ANY line containing a backticked `memory/…`/`*.md` token, which
  // swept up prose citations ("Memory files: see `memory/index.json`",
  // "Full frame in `…/memory/user_profile.md`", "See also: … `memory/x.md` …").
  // Gate it: a genuine list entry is a BULLET line with an arrow ( → ), whose
  // captured path is a relative topic ref, and whose derived kebab id is a
  // clean, non-empty token (not starting/ending with '-'). The three junk
  // shapes all fail "bullet + arrow"; absolute/glob paths fail the path check.
  const isBullet = /^[-*]\s+/.test(line);
  const hasArrow = line.includes(" → ");
  if (isBullet && hasArrow) {
    const pathMatch = stripped.match(INLINE_PATH_RE);
    if (pathMatch) {
      const path = pathMatch[1];
      if (isRelativeTopicPath(path)) {
        // Everything before the path reference is name + description
        const pathIdx = stripped.indexOf("`" + path);
        if (pathIdx !== -1) {
          const beforePath = stripped.slice(0, pathIdx).trim();
          // Remove trailing arrow if present
          const cleaned = (
            beforePath.endsWith("→") ? beforePath.slice(0, -1) : beforePath
          ).trim();
          if (cleaned) {
            const { name, description } = splitNameDesc(cleaned);
            const id = nameToId(name);
            // Reject junk kebab ids: empty, or leading/trailing dash.
            if (id && !id.startsWith("-") && !id.endsWith("-")) {
              return { name, description, path, line: lineNum };
            }
          }
        }
      }
    }
  }

  return null;
}

/**
 * Split "Name — description" into { name, description }.
 * Uses em-dash (—) or double-hyphen (--) as separator.
 */
function splitNameDesc(text: string): { name: string; description: string } {
  // Try em-dash first
  const emIdx = text.indexOf("—");
  if (emIdx !== -1) {
    return {
      name: text.slice(0, emIdx).trim(),
      description: text.slice(emIdx + 1).trim(),
    };
  }

  // Try double-hyphen
  const hhIdx = text.indexOf("--");
  if (hhIdx !== -1) {
    return {
      name: text.slice(0, hhIdx).trim(),
      description: text.slice(hhIdx + 2).trim(),
    };
  }

  // No separator — entire text is the name
  return { name: text.trim(), description: "" };
}
