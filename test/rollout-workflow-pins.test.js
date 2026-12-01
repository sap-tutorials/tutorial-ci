import { test, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { planRepository, applyRepositoryPlan, validateCentralRelease } from "../scripts/rollout-workflow-pins.js";
const sha = "a".repeat(40), base = "b".repeat(40);
const before = "jobs:\n  checks:\n    uses: sap-tutorials/tutorial-ci/.github/workflows/tutorial-pr-checks.yml@v1\n    permissions: {contents: read}\n    secrets: inherit\n";
const config = { ciRef: sha, pins: { tutorialActions: "c".repeat(40), actions: {} }, root: "." };
function releaseApi(handler) {
  return vi.fn(async (method, endpoint, body) => {
    const prefix = "repos/sap-tutorials/tutorial-ci/";
    if (endpoint.startsWith(prefix)) {
      expect(method).toBe("GET");
      if (endpoint.includes("git/commits/")) return { sha };
      const path = endpoint.slice((prefix + "contents/").length).split("?")[0];
      return { type: "file", encoding: "base64", content: readFileSync(new URL("../" + path, import.meta.url)).toString("base64") };
    }
    return handler(method, endpoint, body);
  });
}
function planningApi(source = before) {
  return releaseApi(async (method, endpoint) => {
    expect(method).toBe("GET");
    if (endpoint === "repos/sap-tutorials/example") return { default_branch: "master" };
    if (endpoint.includes("git/ref/heads/")) return { object: { sha: base } };
    if (endpoint.includes("git/commits/")) return { tree: { sha: "root" } };
    if (endpoint.endsWith("git/trees/root")) return { tree: [{ path: ".github", type: "tree", sha: "github" }] };
    if (endpoint.endsWith("git/trees/github")) return { tree: [{ path: "workflows", type: "tree", sha: "workflows" }] };
    if (endpoint.endsWith("git/trees/workflows")) return { tree: [{ path: "tutorial-pr-checks.yml", type: "blob", mode: "100755", sha: "source" }] };
    if (endpoint.includes("git/blobs/")) return { encoding: "base64", content: Buffer.from(source).toString("base64") };
    throw new Error("Unexpected request: " + endpoint);
  });
}
test("read-only planning retains master defaults and file modes", async () => {
  const api = planningApi();
  const plan = await planRepository("sap-tutorials/example", { ...config, api });
  expect(plan.base).toBe("master");
  expect(plan.changes[0].mode).toBe("100755");
  expect(plan.changes[0].after).toContain("ci_ref: " + sha);
  expect(api.mock.calls.every(call => call[0] === "GET")).toBe(true);
  expect(plan.changes.every(change => change.path.startsWith(".github/workflows/"))).toBe(true);
});
test("an already pinned caller is skipped", async () => {
  const plan = await planRepository("sap-tutorials/example", { ...config, api: planningApi(before) });
  const again = await planRepository("sap-tutorials/example", { ...config, api: planningApi(plan.changes[0].after) });
  expect(again.changes).toEqual([]);
});
test("API read errors abort planning instead of looking like missing files", async () => {
  const api = vi.fn(async () => { throw Object.assign(new Error("unauthorized"), { status: 401 }); });
  await expect(planRepository("sap-tutorials/example", { ...config, api })).rejects.toThrow("unauthorized");
});
test("commit failure leaves caller files invisible: no feature ref or PR is written", async () => {
  const plan = await planRepository("sap-tutorials/example", { ...config, api: planningApi() });
  const api = releaseApi(async (method, endpoint) => {
    if (method === "GET" && endpoint.endsWith("heads/master")) return { object: { sha: base } };
    if (method === "GET") throw Object.assign(new Error("missing"), { status: 404 });
    if (endpoint.endsWith("git/trees")) return { sha: "tree" };
    throw new Error("commit failed");
  });
  await expect(applyRepositoryPlan(plan, api)).rejects.toThrow("commit failed");
  expect(api.mock.calls.some(call => call[1].endsWith("git/refs") || call[1].endsWith("pulls"))).toBe(false);
  expect(api.mock.calls.find(call => call[0] === "POST")[2].tree[0].path).toBe(".github/workflows/tutorial-pr-checks.yml");
});
test("default branch movement aborts before any write", async () => {
  const plan = await planRepository("sap-tutorials/example", { ...config, api: planningApi() });
  const api = releaseApi(async () => ({ object: { sha: "d".repeat(40) } }));
  await expect(applyRepositoryPlan(plan, api)).rejects.toThrow(/moved/);
  expect(api.mock.calls.filter(call => call[1].startsWith("repos/sap-tutorials/example/"))).toHaveLength(1);
});
test("existing branches with unrelated changes are rejected", async () => {
  const plan = await planRepository("sap-tutorials/example", { ...config, api: planningApi() });
  const api = releaseApi(async (method, endpoint) => endpoint.includes("compare/")
    ? { files: [{ filename: "README.md" }] } : { object: { sha: base } });
  await expect(applyRepositoryPlan(plan, api)).rejects.toThrow(/unrelated/);
  expect(api.mock.calls.every(call => call[0] === "GET")).toBe(true);
});
test("successful rollout creates an atomic branch and reuses the verified open PR", async () => {
  const plan = await planRepository("sap-tutorials/example", { ...config, api: planningApi() });
  let branchExists = false, pull;
  const api = releaseApi(async (method, endpoint, body) => {
    if (endpoint.endsWith("heads/master")) return { object: { sha: base } };
    if (endpoint.includes("git/ref/heads/")) {
      if (!branchExists) throw Object.assign(new Error("missing"), { status: 404 });
      return { object: { sha: "d".repeat(40) } };
    }
    if (endpoint.endsWith("git/trees")) {
      expect(body.base_tree).toBe(plan.baseTree);
      expect(body.tree).toEqual(plan.changes.map(change => ({ path: change.path, mode: change.mode, type: "blob", content: change.after })));
      return { sha: "new-tree" };
    }
    if (endpoint.endsWith("git/commits")) {
      expect(body.parents).toEqual([base]);
      expect(body.tree).toBe("new-tree");
      return { sha: "d".repeat(40) };
    }
    if (endpoint.endsWith("git/refs")) {
      expect(body).toEqual({ ref: "refs/heads/" + plan.branch, sha: "d".repeat(40) });
      branchExists = true; return {};
    }
    if (endpoint.includes("compare/")) return { files: plan.changes.map(change => ({ filename: change.path })) };
    if (endpoint.includes("contents/")) return { content: Buffer.from(plan.changes[0].after).toString("base64") };
    if (endpoint.includes("pulls?")) return pull ? [pull] : [];
    if (endpoint.endsWith("pulls") && method === "POST") {
      expect(body.base).toBe("master"); expect(body.head).toBe(plan.branch);
      pull = { html_url: "https://github.com/sap-tutorials/example/pull/1" }; return pull;
    }
    throw new Error("Unexpected request: " + endpoint);
  });
  const first = await applyRepositoryPlan(plan, api);
  const writes = api.mock.calls.filter(call => call[0] === "POST");
  expect(writes.map(call => call[1].split("/").pop())).toEqual(["trees", "commits", "refs", "pulls"]);
  api.mockClear();
  expect(await applyRepositoryPlan(plan, api)).toEqual(first);
  expect(api.mock.calls.every(call => call[0] === "GET")).toBe(true);
});
test("an old release without ci_ref is rejected before consumer reads or writes", async () => {
  const api = vi.fn(async (method, endpoint) => {
    expect(method).toBe("GET");
    expect(endpoint).toContain("repos/sap-tutorials/tutorial-ci/");
    if (endpoint.includes("git/commits/")) return { sha };
    return { type: "file", encoding: "base64", content: Buffer.from("on:\n  workflow_call:\njobs: {}\n").toString("base64") };
  });
  await expect(planRepository("sap-tutorials/example", { ...config, api })).rejects.toThrow(/ci_ref contract/);
});
test("release preflight is cached for the same API client and commit", async () => {
  const api = releaseApi(() => { throw new Error("Unexpected consumer call"); });
  expect(await validateCentralRelease(sha, api)).toBe(sha);
  const count = api.mock.calls.length;
  await validateCentralRelease(sha, api);
  expect(api.mock.calls.length).toBe(count);
});
