import { test, expect, vi } from "vitest";
import { isTargetRepo, EXCLUDED_REPOS, isWritableRepo, listTargetRepos } from "../scripts/list-target-repos.js";

// Enumeration keys off tutorial CONTENT (a `tutorials/` dir), not CircleCI —
// the orb is being removed and is not a reliable signal. isTargetRepo (orb)
// is retained for reference; hasTutorialsDir hits the GitHub API so is
// exercised live by the rollout dry-run rather than here.
test("repo referencing the tutorial-checker orb is a target", () => {
  expect(isTargetRepo("orbs:\n  x: saptutorials/tutorial-checker@1.0.0\n")).toBe(true);
});
test("repo with no orb reference is not a target", () => {
  expect(isTargetRepo("version: 2.1\njobs: {}\n")).toBe(false);
});
test("missing circleci config is not a target", () => {
  expect(isTargetRepo(null)).toBe(false);
});

test("tooling/template/infra repos are excluded from rollout", () => {
  for (const name of ["tutorial-ci", "tutorial-checker", "tutorial-checker-orb",
                      "tutorial-actions", "repository-template", "tutorial-repo-template",
                      "tutorial-repo-Contribution-template", ".github"]) {
    expect(EXCLUDED_REPOS.has(name)).toBe(true);
  }
});
test("a normal content repo is not in the exclude set", () => {
  expect(EXCLUDED_REPOS.has("btp-foundation")).toBe(false);
  expect(EXCLUDED_REPOS.has("btp-foundation-Contribution")).toBe(false);
});

test("isWritableRepo excludes archived, disabled, and malformed entries", () => {
  expect(isWritableRepo({ full_name: "sap-tutorials/btp-foundation", archived: false, disabled: false })).toBe(true);
  expect(isWritableRepo({ full_name: "sap-tutorials/developer-advocates-Contribution", archived: true, disabled: false })).toBe(false);
  expect(isWritableRepo({ full_name: "sap-tutorials/disabled-repo", archived: false, disabled: true })).toBe(false);
  expect(isWritableRepo({ full_name: "", archived: false, disabled: false })).toBe(false);
  expect(isWritableRepo(null)).toBe(false);
});

test("listTargetRepos skips archived and disabled repos without probing content", async () => {
  const isContent = vi.fn(() => true);
  const fetchPage = vi.fn((page) =>
    page === 1
      ? [
          { full_name: "sap-tutorials/developer-advocates", archived: false, disabled: false },
          { full_name: "sap-tutorials/developer-advocates-Contribution", archived: true, disabled: false },
          { full_name: "sap-tutorials/meta-tutorials-Contribution", archived: true, disabled: false },
          { full_name: "sap-tutorials/disabled-repo", archived: false, disabled: true },
        ]
      : []
  );

  const targets = await listTargetRepos({ fetchPage, isContent });
  expect(targets).toEqual(["sap-tutorials/developer-advocates"]);
  expect(isContent).toHaveBeenCalledTimes(1);
  expect(isContent).toHaveBeenCalledWith("developer-advocates");
});

test("listTargetRepos paginates using raw page size even when archived repos are skipped", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    full_name: `sap-tutorials/repo-${i}`,
    archived: i < 5,
    disabled: false,
  }));
  const page2 = [
    { full_name: "sap-tutorials/page2-active", archived: false, disabled: false },
  ];
  const fetchPage = vi.fn((page) => (page === 1 ? page1 : page === 2 ? page2 : []));
  const isContent = vi.fn((name) => name === "page2-active");

  const targets = await listTargetRepos({ fetchPage, isContent });
  expect(fetchPage).toHaveBeenCalledTimes(2);
  expect(targets).toEqual(["sap-tutorials/page2-active"]);
});
