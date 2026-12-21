import { test, expect } from "vitest";
import { runChecks } from "../index.js";
import { pathRules } from "../rules/paths.js";
const pth = (name) => runChecks("---\ntitle: X\n---\n# X\n", name, pathRules).map((f) => f.rule);

test("uppercase in the slug path is flagged", () => {
  expect(pth("tutorials/MyTutorial/MyTutorial.md")).toContain("path-uppercase-slug");
});

test("markdown outside tutorials/<slug>/ is flagged", () => {
  expect(pth("readme-extra.md")).toContain("path-wrong-location");
});

test("known repo & AI agent metadata files are skipped with zero findings", () => {
  for (const name of [
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    ".claude/skills/sap-tutorial-author/SKILL.md",
    ".claude/skills/sap-tutorial-quiz-and-grading/SKILL.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
  ]) {
    expect(runChecks("# Agent guidance\n### Section\nbody\n", name)).toEqual([]);
  }
});

test("files under tutorials/ are still checked even if named AGENTS.md or README.md", () => {
  expect(runChecks("# Not a valid tutorial\n", "tutorials/my-slug/README.md").some((f) => f.rule === "structure-no-frontmatter")).toBe(true);
});
