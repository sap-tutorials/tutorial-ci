import { test, expect, vi } from "vitest";
import { postComment, validateMetadata } from "../scripts/post-comment.js";
const sha = "a".repeat(40);
const meta = { repo: "sap-tutorials/example", pr_number: 7, head_sha: sha, base_sha: "b".repeat(40) };
const body = "<!-- tutorial-ci-findings -->\nChecks passed";
function apiFor(comments = [], head = sha) {
  return vi.fn(async (path, method = "GET") => {
    if (path.endsWith("/pulls/7")) return { base: { repo: { full_name: meta.repo } }, head: { sha: head } };
    if (method === "GET") return comments;
    return { html_url: "https://github.com/sap-tutorials/example/pull/7#issuecomment-1" };
  });
}
const args = api => ({ meta, expectedRepo: meta.repo, expectedHeadSha: sha, body, api });
test.each([
  { ...meta, repo: "sap-tutorials/other" },
  { ...meta, head_sha: "c".repeat(40) },
  { ...meta, pr_number: "7\nowner=other" },
  { ...meta, pr_number: 0 },
])("invalid artifact metadata is rejected before any GitHub request", async bad => {
  const api = apiFor();
  await expect(postComment({ ...args(api), meta: bad })).rejects.toThrow();
  expect(api).not.toHaveBeenCalled();
});
test("valid fork PR metadata is bound to the caller repository, not the fork", () => {
  expect(validateMetadata(meta, meta.repo, sha)).toMatchObject({ owner: "sap-tutorials", repo_name: "example" });
});
test("results from an older push do not overwrite the current PR comment", async () => {
  const api = apiFor([], "c".repeat(40));
  expect(await postComment(args(api))).toEqual({ status: "skipped-stale-run" });
  expect(api).toHaveBeenCalledTimes(1);
});
test("existing sticky Action comments migrate to the native marker without duplication", async () => {
  const api = apiFor([{ id: 22, user: { type: "Bot" }, body: "<!-- Sticky Pull Request Comment tutorial-ci -->old" }]);
  expect((await postComment(args(api))).status).toBe("updated");
  expect(api).toHaveBeenLastCalledWith("repos/sap-tutorials/example/issues/comments/22", "PATCH", { body });
});
test("human comments are preserved even if they quote a bot marker", async () => {
  const api = apiFor([{ id: 22, user: { type: "User" }, body }]);
  expect((await postComment(args(api))).status).toBe("created");
  expect(api).toHaveBeenLastCalledWith("repos/sap-tutorials/example/issues/7/comments", "POST", { body });
});
test("identical bot results do not create another write; all comment pages are read", async () => {
  const api = apiFor([{ id: 22, user: { type: "Bot" }, body, html_url: "existing" }]);
  expect(await postComment(args(api))).toEqual({ status: "unchanged", url: "existing" });
  expect(api.mock.calls[1][3]).toBe(true);
  expect(api).toHaveBeenCalledTimes(2);
});
