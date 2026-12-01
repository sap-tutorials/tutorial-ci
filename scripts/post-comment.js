import { execFileSync } from "node:child_process";
import { readFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[0-9a-f]{40}$/;
export function validateMetadata(meta, expectedRepo, expectedHeadSha) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(expectedRepo ?? "")) throw new Error("Invalid caller repository");
  if (typeof meta?.repo !== "string" || meta.repo.toLowerCase() !== expectedRepo.toLowerCase()) throw new Error("Artifact repository does not match the caller");
  if (!Number.isSafeInteger(meta.pr_number) || meta.pr_number < 1) throw new Error("Invalid PR number");
  if (!SHA.test(meta.head_sha ?? "") || !SHA.test(meta.base_sha ?? "")) throw new Error("Invalid artifact revision");
  if (!SHA.test(expectedHeadSha ?? "") || meta.head_sha !== expectedHeadSha) throw new Error("Artifact revision does not match the triggering run");
  const [owner, repo_name] = expectedRepo.split("/");
  return { ...meta, repo: expectedRepo, owner, repo_name };
}
export async function postComment({ meta, expectedRepo, expectedHeadSha, body, api }) {
  const validated = validateMetadata(meta, expectedRepo, expectedHeadSha);
  const pr = await api("repos/" + validated.repo + "/pulls/" + validated.pr_number);
  if (pr.base?.repo?.full_name?.toLowerCase() !== validated.repo.toLowerCase()) throw new Error("PR repository mismatch");
  if (pr.head?.sha !== validated.head_sha) return { status: "skipped-stale-run" };
  const endpoint = "repos/" + validated.repo + "/issues/" + validated.pr_number + "/comments";
  const comments = await api(endpoint, "GET", undefined, true);
  const oldMarker = "<!-- Sticky Pull Request Comment tutorial-ci -->";
  const marker = "<!-- tutorial-ci-findings -->";
  const existing = comments.find(comment => comment.user?.type === "Bot" &&
    (comment.body?.includes(marker) || comment.body?.includes(oldMarker)));
  const content = body.includes(marker) ? body : marker + "\n" + body;
  if (existing && existing.body === content) return { status: "unchanged", url: existing.html_url };
  const result = existing
    ? await api("repos/" + validated.repo + "/issues/comments/" + existing.id, "PATCH", { body: content })
    : await api(endpoint, "POST", { body: content });
  return { status: existing ? "updated" : "created", url: result.html_url };
}
function ghApi(endpoint, method = "GET", body, paginate = false) {
  const args = ["api", endpoint, "--method", method];
  if (paginate) args.push("--paginate", "--slurp");
  if (body) args.push("--input", "-");
  const response = JSON.parse(execFileSync("gh", args, { encoding: "utf8", input: body ? JSON.stringify(body) : undefined }));
  return paginate ? response.flat() : response;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const meta = JSON.parse(readFileSync(process.env.PR_META_PATH ?? "_findings/pr-meta.json", "utf8"));
    const expectedRepo = process.env.EXPECTED_REPO;
    const expectedHeadSha = process.env.EXPECTED_HEAD_SHA;
    const validated = validateMetadata(meta, expectedRepo, expectedHeadSha);
    if (process.argv.includes("--validate-only")) {
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
        ["pr_number", "head_sha", "repo", "owner", "repo_name"].map(key => key + "=" + validated[key]).join("\n") + "\n");
      console.log("PR metadata matches the trusted caller and triggering run.");
    } else {
      const result = await postComment({ meta, expectedRepo, expectedHeadSha,
        body: readFileSync(process.env.COMMENT_PATH ?? "comment.md", "utf8"), api: ghApi });
      console.log(JSON.stringify(result));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
