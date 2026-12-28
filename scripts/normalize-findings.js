import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * @typedef {{ category: string, file: string, line: number, severity: string, rule: string, message: string }} Finding
 */

/**
 * Normalize raw tool outputs into a unified Finding[].
 * @param {{ markdownlint: any[], gitleaks: any[], lychee: any, content?: any[], cspell?: any[] }} inputs
 * @returns {Finding[]}
 */
export function normalizeFindings({ markdownlint = [], gitleaks = [], lychee = {}, content = [], cspell = [] }) {
  const findings = [];

  // markdownlint-cli2 JSON output: array of { fileName, lineNumber, ruleNames, ruleDescription, ... }
  for (const entry of markdownlint) {
    findings.push({
      category: "markdown",
      file: entry.fileName,
      line: entry.lineNumber,
      severity: "warning",
      rule: Array.isArray(entry.ruleNames) ? entry.ruleNames[0] : entry.ruleNames,
      message: entry.ruleDescription,
    });
  }

  // gitleaks JSON report: array of { File, StartLine, RuleID, Description, ... }
  for (const entry of gitleaks) {
    findings.push({
      category: "secrets",
      file: entry.File,
      line: entry.StartLine,
      severity: "warning",
      rule: entry.RuleID,
      message: entry.Description,
    });
  }

  // Link report (compatible with legacy Lychee): { fail_map: { file: [{ url, status, line? }] } }
  const failMap = lychee?.fail_map ?? {};
  for (const [file, failures] of Object.entries(failMap)) {
    for (const failure of failures) {
      findings.push({
        category: "links",
        file,
        line: failure.line ?? 0,
        severity: "notice",
        rule: "broken-link",
        message: `${failure.url} — ${failure.status}`,
      });
    }
  }

  // cspell (shaped) output: array of { file, line, word, suggestions? }
  // Notify-only at notice severity — spelling is advisory and never blocks merge.
  for (const entry of cspell) {
    const suggestions = Array.isArray(entry.suggestions) ? entry.suggestions.filter(Boolean) : [];
    const hint = suggestions.length ? ` — did you mean ${suggestions.slice(0, 3).join(", ")}?` : "";
    findings.push({
      category: "spelling",
      file: entry.file,
      line: entry.line ?? 0,
      severity: "notice",
      rule: "unknown-word",
      message: `Unknown word "${entry.word}"${hint}`,
    });
  }

  // Pre-normalized content findings — pass through unchanged
  for (const f of content) {
    findings.push(f);
  }

  return findings;
}

function escapeAnnotationValue(value, isProperty = false) {
  let s = String(value ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  if (isProperty) {
    s = s.replace(/:/g, "%3A").replace(/,/g, "%2C");
  }
  return s;
}

/**
 * Render GitHub Actions workflow commands for each finding.
 * @param {Finding[]} findings
 * @returns {string}
 */
export function renderAnnotations(findings) {
  if (!Array.isArray(findings)) return "";
  return findings
    .map((f) => {
      const level = f.severity === "notice" ? "notice" : f.severity === "error" ? "error" : "warning";
      const file = escapeAnnotationValue(f.file, true);
      const numLine = Number(f.line);
      const line = Number.isFinite(numLine) && numLine >= 0 ? Math.trunc(numLine) : 0;
      const category = escapeAnnotationValue(f.category, true);
      const rule = escapeAnnotationValue(f.rule, true);
      const message = escapeAnnotationValue(f.message, false);
      return `::${level} file=${file},line=${line},title=${category}/${rule}::${message}`;
    })
    .join("\n");
}

/**
 * True when at least one finding is ERROR severity. Drives whether the
 * post-results workflow pings the content repo's assigned team(s). Warnings
 * and notices never trigger a mention (avoid alert fatigue).
 * @param {Finding[]} findings
 * @returns {boolean}
 */
export function hasErrorFinding(findings = []) {
  return Array.isArray(findings) && findings.some((f) => f && f.severity === "error");
}

/**
 * True when at least one finding is BLOCKING. tutorial-ci is notify-only
 * EXCEPT for structural errors (no frontmatter / 0 parsed steps) emitted by
 * checker/rules/structure.js at `error` severity. scripts/gate-blocking.js
 * uses this to fail the PR check; everything else stays advisory.
 * @param {Finding[]} findings
 * @returns {boolean}
 */
export function hasBlockingFinding(findings = []) {
  return Array.isArray(findings) && findings.some((f) => f && f.severity === "error");
}

/**
 * Compile a glob pattern (only `*` is special — matches any run of characters)
 * into an anchored, full-string RegExp. Every other character is treated as a
 * literal (regex metacharacters are escaped). No dependency, no `**`/`?`/char
 * classes — just the one wildcard the allowlist needs.
 *
 *   "devrelations-*" → /^devrelations-.*$/  → matches devrelations-{contribution,production}
 *   "authors"        → /^authors$/          → exact match only
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
  const escaped = String(pattern)
    .split("*")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * True when `slug` matches at least one glob pattern in `allowlist`.
 * An empty/missing/non-array allowlist matches NOTHING (see below).
 * @param {string} slug
 * @param {string[]} allowlist
 * @returns {boolean}
 */
export function matchesAllowlist(slug, allowlist) {
  if (!slug || !Array.isArray(allowlist) || allowlist.length === 0) return false;
  return allowlist.some((pat) => typeof pat === "string" && pat.length > 0 && globToRegExp(pat).test(slug));
}

/**
 * Build `@<org>/<team-slug>` mention strings from the GitHub
 * "List repository teams" API response (GET /repos/{owner}/{repo}/teams),
 * filtered to a configurable glob ALLOWLIST of content-owner team slugs
 * (see config/notify-teams.json). This stops a content-check failure from
 * paging security / monitoring / admin teams that also have repo access.
 *
 * Edge cases (all handled here, never throw):
 *   - zero teams / null / non-array teams  → [] (caller posts with no mention)
 *   - empty / missing / non-array allowlist → [] (MENTION NONE — an
 *       unconfigured allowlist means "no content owners configured"; we fail
 *       SAFE rather than mentioning everyone)
 *   - multiple matching teams              → one mention each
 *   - entries missing a slug               → skipped
 *   - duplicate slugs                      → de-duplicated, order preserved
 *   - slug not matching any glob pattern   → dropped
 *
 * @param {Array<{ slug?: string }>} teams  raw API array
 * @param {string} org                       owner/org login (mention prefix)
 * @param {string[]} [allowlist=[]]          glob patterns; empty → mention none
 * @returns {string[]}
 */
const SAFE_SLUG_TOKEN_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_CATEGORY_RE = /^[A-Za-z0-9-]+$/;
const SAFE_PATH_RE = /^[A-Za-z0-9._/-]+$/;
const SAFE_MENTION_RE = /^@[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function buildTeamMentions(teams, org, allowlist = []) {
  if (!Array.isArray(teams) || typeof org !== "string" || !SAFE_SLUG_TOKEN_RE.test(org)) return [];
  // Empty/missing allowlist → mention NO teams (fail-safe; see config/notify-teams.json).
  if (!Array.isArray(allowlist) || allowlist.length === 0) return [];
  const seen = new Set();
  const mentions = [];
  for (const team of teams) {
    const slug = team && typeof team.slug === "string" ? team.slug.trim() : "";
    if (!slug || !SAFE_SLUG_TOKEN_RE.test(slug) || seen.has(slug)) continue;
    if (!matchesAllowlist(slug, allowlist)) continue;
    seen.add(slug);
    mentions.push(`@${org}/${slug}`);
  }
  return mentions;
}

/**
 * Escape/neutralize untrusted fork-PR markdown, HTML, links, autolinks,
 * @mentions, code-span delimiters, and table pipes before rendering under the
 * sap-tutorials-builder GitHub App identity.
 * @param {unknown} value
 * @param {number} [maxLen=500]
 * @returns {string}
 */
export function escapeMarkdown(value, maxLen = 500) {
  if (value === null || value === undefined) return "";
  let s = String(value)
    .replace(/\r\n|\r|\n|\t/g, " ")
    .replace(/[\x00-\x1F\x7F\u202A-\u202E\u2066-\u2069]/g, "")
    .trim();
  if (s.length > maxLen) {
    s = s.slice(0, maxLen) + "…";
  }
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "&#64;")
    .replace(/`/g, "&#96;")
    .replace(/\|/g, "&#124;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/\(/g, "&#40;")
    .replace(/\)/g, "&#41;")
    .replace(/\b(https?|ftp|javascript|data|vbscript):/gi, "$1&#58;")
    .replace(/\bwww\./gi, "www&#46;");
}

/**
 * Sanitize untrusted finding fields (category, file, line, severity, rule, message)
 * before rendering into a PR summary comment.
 * @param {Partial<Finding>} finding
 */
export function sanitizeFinding(finding) {
  const rawCat = typeof finding?.category === "string" ? finding.category.trim() : "";
  const category = SAFE_CATEGORY_RE.test(rawCat)
    ? rawCat.slice(0, 64)
    : escapeMarkdown(rawCat || "other", 64) || "other";
  const rawFile = typeof finding?.file === "string" ? finding.file.trim() : "";
  const file = escapeMarkdown(rawFile, 200);
  const plainFile =
    rawFile.length > 0 && rawFile.length <= 200 && SAFE_PATH_RE.test(rawFile) && !/\bwww\./i.test(rawFile)
      ? rawFile
      : null;
  const numLine = Number(finding?.line);
  const line = Number.isFinite(numLine) && numLine >= 0 ? Math.trunc(numLine) : 0;
  const severity = finding?.severity === "error" || finding?.severity === "notice" ? finding.severity : "warning";
  const rule = escapeMarkdown(finding?.rule ?? "", 120);
  const message = escapeMarkdown(finding?.message ?? "", 500);
  return { category, file, plainFile, line, severity, rule, message };
}

/**
 * Render a sticky PR comment in markdown.
 * @param {Finding[]} findings
 * @param {{ sha?: string, mentions?: string[] }} [opts]
 *   mentions — optional `@org/team` strings appended to ping the assigned
 *   team(s). Only supply these when an ERROR-severity finding is present;
 *   an empty/omitted list renders no mention (silent for warnings/notices).
 * @returns {string}
 */
export function renderComment(findings, { sha = "", mentions = [] } = {}) {
  const safeFindings = Array.isArray(findings) ? findings : [];
  const safeSha = escapeMarkdown(sha, 64);
  const safeMentions = Array.isArray(mentions)
    ? mentions.filter((m) => typeof m === "string" && SAFE_MENTION_RE.test(m))
    : [];
  const marker = "<!-- tutorial-ci-findings -->";
  const footer = hasBlockingFinding(safeFindings)
    ? `_Checked ${safeSha} • ❌ structural errors block this PR check; other findings are notify-only_`
    : `_Checked ${safeSha} • notify-only, does not block merge_`;
  const mentionLine =
    safeMentions.length > 0
      ? `\n\n⚠️ ${safeMentions.join(" ")} — error-severity issues were found in this PR; please review.`
      : "";

  if (safeFindings.length === 0) {
    return `${marker}\n✅ No issues found\n\n${footer}`;
  }

  // Group sanitized findings by category
  const groups = new Map();
  for (const raw of safeFindings) {
    const f = sanitizeFinding(raw);
    if (!groups.has(f.category)) groups.set(f.category, []);
    groups.get(f.category).push(f);
  }

  const sections = Array.from(groups.entries())
    .map(([cat, items]) => {
      const heading = `### ${cat.charAt(0).toUpperCase() + cat.slice(1)} (${items.length})`;
      const bullets = items
        .map((f) => {
          const loc = f.plainFile ? `\`${f.plainFile}:${f.line}\`` : `<code>${f.file}:${f.line}</code>`;
          return `- ${loc} — ${f.message}`;
        })
        .join("\n");
      return `${heading}\n${bullets}`;
    })
    .join("\n\n");

  return `${marker}\n${sections}${mentionLine}\n\n${footer}`;
}

// CLI shim — only runs when invoked directly, not when imported as a module
if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , mlPath, glPath, lyPath, contentPath, spPath] = process.argv;

  const readJson = (p) => {
    try {
      const text = readFileSync(p, "utf8").trim();
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };

  const markdownlint = readJson(mlPath) ?? [];
  const gitleaks = readJson(glPath) ?? [];
  const lycheeRaw = process.env.LINK_REPORT_READY === 'false' ? {} : (readJson(lyPath) ?? {});
  const content = readJson(contentPath) ?? [];
  const cspell = readJson(spPath) ?? [];

  console.log(JSON.stringify(normalizeFindings({ markdownlint, gitleaks, lychee: lycheeRaw, content, cspell })));
}
