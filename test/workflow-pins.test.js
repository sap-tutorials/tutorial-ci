import { test, expect } from "vitest";
import { parse } from "yaml";
import { assertSha, pinWorkflow, referenceErrors, externalActionErrors, renderCallerTemplate } from "../scripts/workflow-pins.js";
const sha = "a".repeat(40), labelSha = "b".repeat(40);
const options = { ciRef: sha, tutorialActionsRef: labelSha, actions: { "actions/checkout@v4": "c".repeat(40) } };
test('owned-workflow guard rejects external wrappers even when their commits are pinned', () => {
  expect(externalActionErrors('jobs:\n  x:\n    steps:\n      - uses: lycheeverse/lychee-action@' + sha + '\n')).toHaveLength(1);
  expect(externalActionErrors('jobs:\n  x:\n    steps:\n      - uses: actions/checkout@' + sha + '\n      - uses: ./_ci/checker\n')).toEqual([]);
});

test.each(["v1", "main", "abcdef0", "$" + "{{ github.sha }}", "A".repeat(40), "a".repeat(39)])("rejects nonliteral revision %s", value => {
  expect(() => assertSha(value)).toThrow(/commit SHA/);
});
test("caller rendering binds workflow and helper to the identical commit", () => {
  const source = "jobs:\n  checks:\n    uses: sap-tutorials/tutorial-ci/.github/workflows/tutorial-pr-checks.yml@__TUTORIAL_CI_SHA__\n    with:\n      ci_ref: __TUTORIAL_CI_SHA__\n";
  const result = parse(renderCallerTemplate(source, sha));
  expect(result.jobs.checks.uses).toContain("@" + sha);
  expect(result.jobs.checks.with.ci_ref).toBe(sha);
  expect(() => renderCallerTemplate(source + "unknown: __OTHER_TOKEN__\n", sha)).toThrow(/Unresolved/);
});
test("pinning preserves triggers, permissions, inherited secrets, custom inputs and extra jobs", () => {
  const source = "name: Custom\non:\n  pull_request:\n    paths: [tutorials/**]\njobs:\n  checks:\n    uses: sap-tutorials/tutorial-ci/.github/workflows/tutorial-pr-checks.yml@v1\n    permissions: {contents: read}\n    secrets: inherit\n    with: {custom: retained}\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo unchanged\n";
  const before = parse(source), after = parse(pinWorkflow(source, options).source);
  expect(after.jobs.checks.with).toEqual({ custom: "retained", ci_ref: sha });
  delete before.jobs.checks.uses; delete after.jobs.checks.uses; delete after.jobs.checks.with.ci_ref;
  expect(after).toEqual(before);
});
test("only real uses fields change; shell text and ordinary inputs remain literal", () => {
  const source = "jobs:\n  label:\n    steps:\n      - uses: sap-tutorials/tutorial-actions@main\n        with: {uses: unchanged}\n      - run: |\n          echo 'uses: actions/checkout@v4'\n";
  const after = parse(pinWorkflow(source, options).source);
  expect(after.jobs.label.steps[0].uses).toBe("sap-tutorials/tutorial-actions@" + labelSha);
  expect(after.jobs.label.steps[0].with.uses).toBe("unchanged");
  expect(after.jobs.label.steps[1].run).toContain("actions/checkout@v4");
});
test("pin-only updates are idempotent", () => {
  const source = "jobs:\n  checks:\n    uses: sap-tutorials/tutorial-ci/.github/workflows/post-results.yml@v1\n";
  const first = pinWorkflow(source, options).source;
  expect(pinWorkflow(first, options)).toEqual({ source: first, changes: 0 });
});
test("unknown mutable references abort even when no known replacement is needed", () => {
  const source = "jobs:\n  x:\n    steps:\n      - uses: unknown/action@main\n";
  expect(() => pinWorkflow(source, options)).toThrow(/must be immutable/);
});
test("guard rejects mutable Actions and mismatched helper revisions", () => {
  expect(referenceErrors("jobs:\n  x:\n    steps:\n      - {uses: actions/checkout@v4}\n")).not.toEqual([]);
  expect(referenceErrors("jobs:\n  x:\n    uses: sap-tutorials/tutorial-ci/.github/workflows/post-results.yml@" + sha + "\n    with: {ci_ref: " + labelSha + "}\n")).not.toEqual([]);
  expect(referenceErrors("runs:\n  using: composite\n  steps:\n    - uses: actions/setup-node@v4\n")).not.toEqual([]);
});
test("guard accepts local Actions and Docker digests, ignoring script/comment examples", () => {
  const source = "# uses: owner/action@main\njobs:\n  x:\n    steps:\n      - uses: ./_ci/checker\n      - uses: docker://alpine@sha256:" + "c".repeat(64) + "\n      - run: |\n          echo 'uses: owner/action@main'\n";
  expect(referenceErrors(source)).toEqual([]);
});
