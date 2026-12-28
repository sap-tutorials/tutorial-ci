import { test, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { assertSha, pinWorkflow, referenceErrors, externalActionErrors, renderCallerTemplate } from "../scripts/workflow-pins.js";
import { checkWorkflowPins } from "../scripts/check-workflow-pins.js";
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

test("repository workflows and caller templates enforce narrow permissions, SHA pins, scoped App tokens, and gitleaks SHA-256 verification (F-08, F-11)", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  expect(checkWorkflowPins(root).errors).toEqual([]);

  const workflowFiles = readdirSync(join(root, ".github/workflows"))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => ({ name: f, doc: parse(readFileSync(join(root, ".github/workflows", f), "utf8")) }));

  const templateFiles = ["tutorial-pr-checks", "tutorial-pr-comment"].map((name) => {
    const raw = readFileSync(join(root, "caller-template", `${name}.yml.template`), "utf8");
    return { name: `${name}.yml.template`, doc: parse(renderCallerTemplate(raw, sha)) };
  });

  for (const { name, doc } of [...workflowFiles, ...templateFiles]) {
    expect(doc.permissions, `${name} missing top-level permissions`).toBeDefined();
    expect(typeof doc.permissions).toBe("object");
    for (const val of Object.values(doc.permissions)) {
      expect(val, `${name} top-level permission must not grant write`).toBe("read");
    }
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      expect(job.permissions, `${name} job ${jobName} missing job-level permissions`).toBeDefined();
      for (const val of Object.values(job.permissions)) {
        expect(val, `${name} job ${jobName} must not grant write on GITHUB_TOKEN`).toBe("read");
      }
    }
  }

  // F-08: post-results.yml App token must be repo-scoped and narrowly permissioned.
  const postResults = parse(readFileSync(join(root, ".github/workflows/post-results.yml"), "utf8"));
  const mintStep = postResults.jobs["post-comment"].steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/create-github-app-token@"),
  );
  expect(mintStep).toBeDefined();
  expect(mintStep.with.owner).toBe("${{ steps.meta.outputs.owner }}");
  expect(mintStep.with.repositories).toBe("${{ steps.meta.outputs.repo_name }}");
  expect(mintStep.with["permission-issues"]).toBe("write");
  expect(mintStep.with["permission-pull-requests"]).toBe("write");
  expect(mintStep.with["permission-contents"]).toBeUndefined();
  expect(mintStep.with["permission-workflows"]).toBeUndefined();

  // F-11: rollout.yml App token must explicitly declare permission-* inputs.
  const rollout = parse(readFileSync(join(root, ".github/workflows/rollout.yml"), "utf8"));
  const rolloutMint = rollout.jobs.rollout.steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/create-github-app-token@"),
  );
  expect(rolloutMint).toBeDefined();
  const permKeys = Object.keys(rolloutMint.with ?? {}).filter((k) => k.startsWith("permission-"));
  expect(permKeys.length).toBeGreaterThan(0);

  // F-11: tutorial-pr-checks.yml must verify gitleaks SHA-256 before extraction.
  const prChecks = parse(readFileSync(join(root, ".github/workflows/tutorial-pr-checks.yml"), "utf8"));
  const gitleaksStep = prChecks.jobs.checks.steps.find((s) => s.name === "Install gitleaks");
  expect(gitleaksStep).toBeDefined();
  expect(gitleaksStep.run).toMatch(/GITLEAKS_SHA256=[0-9a-f]{64}/);
  expect(gitleaksStep.run).toContain("sha256sum -c -");
  expect(gitleaksStep.run).not.toMatch(/curl[^\n]*\|\s*tar/);
});
