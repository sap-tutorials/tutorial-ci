import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { assertSha, pinWorkflow, referenceErrors, renderCallers, CI_REPOSITORY } from "./workflow-pins.js";
import { listTargetRepos } from "./list-target-repos.js";

export function createGithubApi() {
  const execute = promisify(execFile);
  return async (method, endpoint, body) => {
    if (!endpoint.startsWith("repos/sap-tutorials/") && !endpoint.startsWith("orgs/sap-tutorials/")) throw new Error("GitHub target outside sap-tutorials");
    const args = ["api", "--hostname", "github.com", endpoint, "--method", method];
    if (body) args.push("--input", "-");
    try {
      if (body) {
        mkdirSync(".quiet-logs/api-inputs", { recursive: true });
        const inputFile = join(".quiet-logs/api-inputs", createHash("sha256").update(method + endpoint + JSON.stringify(body)).digest("hex") + ".json");
        writeFileSync(inputFile, JSON.stringify(body));
        args.splice(args.length - 1, 1, inputFile);
      }
      const { stdout } = await execute("gh", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (error) {
      const status = Number((error.stderr ?? "").match(/HTTP (\d+)/)?.[1]);
      const safe = new Error(method + " " + endpoint + " failed" + (status ? " (HTTP " + status + ")" : ""));
      safe.status = status; throw safe;
    }
  };
}
async function optional(api, endpoint) {
  try { return await api("GET", endpoint); }
  catch (error) { if (error.status === 404) return null; throw error; }
}
const verifiedReleases = new WeakMap();
export async function validateCentralRelease(ciRef, api) {
  assertSha(ciRef, "ci_ref");
  let releases = verifiedReleases.get(api);
  if (!releases) { releases = new Map(); verifiedReleases.set(api, releases); }
  if (!releases.has(ciRef)) releases.set(ciRef, (async () => {
    const prefix = "repos/" + CI_REPOSITORY + "/";
    const commit = await api("GET", prefix + "git/commits/" + ciRef);
    if (commit.sha !== ciRef) throw new Error("Central release commit mismatch");
    const files = [".github/workflows/tutorial-pr-checks.yml", ".github/workflows/post-results.yml",
      "scripts/post-comment.js", "scripts/normalize-findings.js", "checker/action.yml", "checker/cli.js"];
    for (const path of files) {
      const file = await api("GET", prefix + "contents/" + path + "?ref=" + ciRef);
      if (file.type !== "file" || file.encoding !== "base64") throw new Error("Missing central release file: " + path);
      const source = Buffer.from(file.content, "base64").toString("utf8");
      if (path.startsWith(".github/workflows/")) {
        const workflow = parse(source);
        const input = workflow?.on?.workflow_call?.inputs?.ci_ref;
        if (input?.required !== true || input.type !== "string" || referenceErrors(source).length) {
          throw new Error("Central release lacks the immutable ci_ref contract: " + path);
        }
        const steps = Object.values(workflow.jobs ?? {}).flatMap(job => job.steps ?? []);
        if (steps.some(step => step.run?.includes('node _ci/scripts/check-links.js'))) {
          files.push('scripts/check-links.js', 'config/links.json');
        }
        if (!steps.some(step => step.with?.repository === CI_REPOSITORY && step.with.ref === "$" + "{{ inputs.ci_ref }}" && step.with.path === "_ci" && step["continue-on-error"] !== true)) {
          throw new Error("Central release lacks a required immutable helper checkout: " + path);
        }
        if (path.endsWith("tutorial-pr-checks.yml") && !steps.some(step => step.uses === "./_ci/checker")) throw new Error("Central release lacks the local checker");
        if (path.endsWith("post-results.yml") && !steps.some(step => step.run?.includes("node _ci/scripts/post-comment.js"))) throw new Error("Central release lacks the native comment helper");
      }
    }
    return ciRef;
  })());
  return releases.get(ciRef);
}
export async function planRepository(repo, { api, ciRef, pins, root, installCallers = false }) {
  if (!/^sap-tutorials\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo) || repo.toLowerCase() === CI_REPOSITORY) throw new Error("Invalid consumer repository");
  assertSha(ciRef, "ci_ref"); assertSha(pins.tutorialActions, "tutorialActions");
  await validateCentralRelease(ciRef, api);
  const prefix = "repos/" + repo + "/";
  const metadata = await api("GET", "repos/" + repo);
  if (metadata.archived || metadata.disabled) throw new Error("Repository is not writable: " + repo);
  const base = metadata.default_branch;
  if (typeof base !== "string" || !base) throw new Error("Default branch is unavailable");
  const head = await api("GET", prefix + "git/ref/heads/" + encodeURIComponent(base));
  const baseSha = assertSha(head.object.sha, "base revision");
  const commit = await api("GET", prefix + "git/commits/" + baseSha);
  const rootTree = await api("GET", prefix + "git/trees/" + commit.tree.sha);
  const github = rootTree.tree.find(entry => entry.path === ".github" && entry.type === "tree");
  let files = [];
  if (github) {
    const tree = await api("GET", prefix + "git/trees/" + github.sha);
    const workflows = tree.tree.find(entry => entry.path === "workflows" && entry.type === "tree");
    if (workflows) files = (await api("GET", prefix + "git/trees/" + workflows.sha)).tree;
  }
  const changes = [];
  const present = new Set();
  for (const file of files.filter(entry => /\.ya?ml$/.test(entry.path))) {
    if (file.type !== "blob" || !["100644", "100755"].includes(file.mode)) throw new Error("Unsupported workflow file: " + file.path);
    const path = ".github/workflows/" + file.path; present.add(path);
    const blob = await api("GET", prefix + "git/blobs/" + file.sha);
    if (blob.encoding !== "base64") throw new Error("Unexpected workflow blob encoding");
    const before = Buffer.from(blob.content, "base64").toString("utf8");
    const result = pinWorkflow(before, { ciRef, tutorialActionsRef: pins.tutorialActions, actions: pins.actions });
    if (result.changes) changes.push({ path, mode: file.mode, before, after: result.source, changedReferences: result.changes });
  }
  if (installCallers) {
    for (const [path, source] of Object.entries(renderCallers(root, ciRef))) {
      if (!present.has(path)) changes.push({ path, mode: "100644", before: null, after: source, changedReferences: 1 });
    }
  }
  const fingerprint = createHash("sha256").update(JSON.stringify(changes.map(change => [change.path, change.before, change.after]))).digest("hex").slice(0, 8);
  return { repo, base, baseSha, baseTree: commit.tree.sha, ciRef, changes, branch: "ci/pin-workflows-" + ciRef.slice(0, 12) + "-" + fingerprint };
}
export async function applyRepositoryPlan(plan, api) {
  if (!plan.changes.length) return { repo: plan.repo, status: "unchanged" };
  if (plan.changes.some(change => !change.path.startsWith(".github/workflows/"))) throw new Error("Unrelated file in rollout plan");
  await validateCentralRelease(plan.ciRef, api);
  const prefix = "repos/" + plan.repo + "/";
  const current = await api("GET", prefix + "git/ref/heads/" + encodeURIComponent(plan.base));
  if (current.object.sha !== plan.baseSha) throw new Error("Default branch moved; replan before writing");
  const existing = await optional(api, prefix + "git/ref/heads/" + encodeURIComponent(plan.branch));
  if (!existing) {
    // Tree + commit are built before creating a branch: caller files become visible atomically.
    const tree = await api("POST", prefix + "git/trees", { base_tree: plan.baseTree,
      tree: plan.changes.map(change => ({ path: change.path, mode: change.mode, type: "blob", content: change.after })) });
    const commit = await api("POST", prefix + "git/commits", { message: "ci: pin shared workflow revisions (tutorial-ci#15)", tree: tree.sha, parents: [plan.baseSha] });
    await api("POST", prefix + "git/refs", { ref: "refs/heads/" + plan.branch, sha: commit.sha });
  }
  const comparison = await api("GET", prefix + "compare/" + encodeURIComponent(plan.base) + "..." + encodeURIComponent(plan.branch));
  const allowed = new Set(plan.changes.map(change => change.path));
  if (comparison.files.length !== allowed.size || comparison.files.some(file => !allowed.has(file.filename))) throw new Error("Feature branch contains unrelated or missing changes");
  for (const change of plan.changes) {
    const file = await api("GET", prefix + "contents/" + change.path + "?ref=" + encodeURIComponent(plan.branch));
    if (Buffer.from(file.content, "base64").toString("utf8") !== change.after) throw new Error("Feature branch verification failed: " + change.path);
  }
  const open = await api("GET", prefix + "pulls?state=open&head=sap-tutorials:" + encodeURIComponent(plan.branch) + "&base=" + encodeURIComponent(plan.base));
  const pr = open[0] ?? await api("POST", prefix + "pulls", { head: plan.branch, base: plan.base,
    title: "ci: pin shared workflow revisions", body: "Pin maintained workflow references to reviewed full commits and bind reusable-workflow helpers to the same ci_ref. Preserve existing events, permissions, secrets, inputs, and unrelated files.\n\nCentral follow-up: https://github.com/sap-tutorials/tutorial-ci/issues/15\n\nCentral revision: " + plan.ciRef + "\n\nValidation: source-aware YAML pinning and feature-branch byte/file-scope verification. No default-branch writes, CircleCI cleanup, or approval claims are performed by this rollout." });
  return { repo: plan.repo, status: "pull-request", url: pr.html_url, base: plan.base, branch: plan.branch,
    files: plan.changes.map(change => change.path), ciRef: plan.ciRef };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = flag => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
  try {
    const ciRef = assertSha(value("--ci-ref"), "--ci-ref");
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const pins = JSON.parse(readFileSync(join(root, "config/workflow-pins.json"), "utf8"));
    const only = (value("--only") ?? "").split(",").map(repo => repo.trim()).filter(Boolean);
    const repos = value("--repos-file") ? JSON.parse(readFileSync(value("--repos-file"), "utf8")) : await listTargetRepos({ only });
    if (!Array.isArray(repos) || repos.some(repo => typeof repo !== "string")) throw new Error("Invalid repository list");
    const api = createGithubApi();
    const plans = [];
    for (const repo of [...new Set(repos)]) {
      if (only.length && !only.includes(repo) && !only.includes(repo.split("/")[1])) continue;
      plans.push(await planRepository(repo, { api, ciRef, pins, root, installCallers: args.includes("--install-callers") }));
    }
    mkdirSync(".quiet-logs", { recursive: true });
    writeFileSync(".quiet-logs/workflow-rollout-plans.json", JSON.stringify(plans, null, 2));
    console.log("Prepared " + plans.length + " repositories; " + plans.filter(plan => plan.changes.length).length + " need pin updates.");
    if (args.includes("--apply")) {
      const results = [];
      for (const plan of plans) {
        results.push(await applyRepositoryPlan(plan, api));
        writeFileSync(".quiet-logs/workflow-rollout-results.json", JSON.stringify(results, null, 2));
        console.log(JSON.stringify(results[results.length - 1]));
      }
    } else console.log("Dry run: no GitHub writes performed.");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
