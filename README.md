# tutorial-ci

Central, org-maintained **PR content checks** for SAP tutorial repos in the
`sap-tutorials` org. Replaces the legacy CircleCI `tutorial-checker` orb.

Checks are **notify-only** — they surface issues as inline PR annotations and a
single summary comment, and never block a merge — **with one exception**:
**structural errors** that make a tutorial unpublishable (no YAML frontmatter,
or a file that parses to **0 steps**) fail the check so authors fix them at PR
time instead of merging a tutorial the publish pipeline rejects and a full
rebuild silently skips.

## What it checks

- **Markdown lint** (markdownlint-cli2)
- **Spelling** (cspell, notice-only — uses a committed SAP-terminology dictionary in
  `config/sap-dictionary.txt`)
- **Links** (owned Node.js checker; advisory notices)
- **Secrets** (gitleaks, with SAP-specific patterns)
- **SAP content rules** (frontmatter/step/validation contract — added by the
  content-checker in `checker/`)

## Adopting it in a repo

Callers are rendered from `caller-template/*.yml.template` with a reviewed full commit SHA. The renderer writes that SHA both in the reusable workflow reference and its required `ci_ref` input. Checks, configuration, scripts, and the local checker therefore use the same reviewed release.

Do not copy the template placeholders directly into a content repository. Set `CI_REF` to the reviewed tutorial-ci commit and use the rollout planner:

```bash
node scripts/rollout-workflow-pins.js --ci-ref "$CI_REF" --only sap-tutorials/example
node scripts/rollout-workflow-pins.js --ci-ref "$CI_REF" --only sap-tutorials/example --apply
```

The default is a read-only plan. `--apply` opens feature-branch PRs; it never commits directly to a default branch or merges a PR. Existing events, permissions, inherited secrets, custom inputs, file modes, and unrelated files are retained. Each repository update is an atomic Git tree/commit, followed by file-scope and byte verification. API errors abort rather than appearing as missing files.

Before consumer planning or writes, the tool verifies the central SHA resolves to a commit containing both immutable `ci_ref` workflow contracts and their required helpers. Old releases and annotated tag objects are rejected.

Use `--repos-file` with an explicit JSON array of full repository names for a reviewed target list, including repository templates or label-only repositories. `--install-callers` explicitly adds missing checks/comment callers; ordinary hardening only updates existing files. The rollout also pins existing labeling and other supported Action references from `config/workflow-pins.json`.

The manual `rollout.yml` workflow defaults to dry-run. Scheduled runs only report drift. It uses its own workflow SHA unless an operator supplies a reviewed `ci_ref`. It performs pin-only PR updates and no CircleCI removal. Tooling repositories are excluded from content adoption.

Legacy `@v1` callers retain their old behavior until their migration PR is merged; this hardening does not move that tag. New releases propagate through reviewed SHA update PRs. Reusable workflow GitHub context belongs to the caller, so helpers must never derive their revision from the caller repository SHA or PR artifact data: [GitHub reusable workflow reference](https://docs.github.com/en/actions/reference/reusable-workflows-reference).

## Setup prerequisites (one-time, org/host)

These are required for the cross-repo pipeline to work and were each discovered
the hard way during the first pilot — change any and the pipeline silently degrades:

1. **`tutorial-ci` must be PUBLIC.** Consumer repos (public sources, private
   `-Contribution` repos, and fork PRs with no secrets) all check out this repo's
   `config/` + `scripts/` at runtime; only a public repo is readable by all of
   them without a token. (It holds no secrets — only workflow logic + gitleaks
   detection patterns.)
2. **GitHub App `sap-tutorials-builder`** (`TUTORIALS_APP_ID` /
   `TUTORIALS_APP_PRIVATE_KEY`, org secrets, visibility *all*) must have
   **`contents`, `pull_requests`, `issues`, and `workflows` write**. The comment
   poster and `rollout.yml` mint tokens from it.
3. **Org Actions policy** must allow the reviewed revisions of `actions/*`
   and the first-party reusable workflows/local checker.
   Runtime policy configuration is separate from the SAP approval records tracked below.

Nearly everything is **notify-only**: findings are `warning`/`notice` annotations
plus a sticky comment. The **only** blocking findings are the two structural
`error` rules in `checker/rules/structure.js` (`structure-no-frontmatter`,
`structure-zero-steps`); the final gate step (`scripts/gate-blocking.js`) fails
the PR check when either fires, and fails open on any infra error. To make a
failed check actually prevent merge, mark **Tutorial PR Checks** as a required
status check in branch protection — otherwise it shows as a loud red X.

## Layout

- `.github/workflows/tutorial-pr-checks.yml` — reusable check workflow (`workflow_call`)
- `.github/workflows/post-results.yml` — trusted `workflow_run` comment poster (GitHub App token)
- `.github/workflows/rollout.yml` — installs/updates the caller across content repos
- `config/` — shared markdownlint / cspell / gitleaks / link-check configs
- `scripts/` — findings normalizer, blocking gate, repo enumeration
- `checker/` — SAP content checker (composite action)
- `caller-template/` — the two caller files (checks + comment) synced into each repo

## Licensing

Copyright 2026 SAP SE or an SAP affiliate company and tutorial-ci contributors. Please see our [LICENSE](LICENSE) for copyright and license information. Detailed information including third-party components and their licensing/copyright information is available [via the REUSE tool](https://api.reuse.software/info/github.com/sap-tutorials/tutorial-ci).

## Workflow integrity and maintenance

The Workflow integrity job runs the YAML pin guard and repository tests. The guard covers executable workflows, the checker composite Action, and rendered caller templates. It rejects remote tags/branches, mismatched workflow/helper revisions, and unresolved template tokens. Local Actions and digest-pinned Docker references are supported.

Dependabot proposes weekly GitHub Actions updates. Review the upstream version and commit, then synchronize `config/workflow-pins.json` with the executable workflow/composite Action pins in the same PR. The manifest also pins legacy checkout/stale references in consumer repositories. Run:

```bash
node scripts/check-workflow-pins.js
npx vitest run test/workflow-pins.test.js test/rollout-workflow-pins.test.js test/post-comment.test.js checker/test/body.test.js test/list-target-repos.test.js
```

After merging a reviewed central release, generate a dry-run plan at its full SHA, inspect every target and file change, open the rollout PRs, and verify the deployed default-branch files after review/merge. Repository templates need explicit inclusion because content discovery excludes them.

The comment poster uses the native GitHub API helper `scripts/post-comment.js`, retaining the tutorial-ci comment marker and migrating older sticky Action bot comments. It validates artifact repository/PR/revision metadata against the trusted caller and triggering run before minting a repository-scoped token. Downloaded findings are isolated under `_findings/` from trusted code under `_ci/`; stale runs do not overwrite newer PR results. No extra caller write permissions are introduced.

This is a tooling repository and must not contain a tutorial-content publish notifier. The accidental `notify-tutorials-ims.yml` is removed; the platform notify installer must exclude tutorial-ci.

Maintained shared workflows use owned code and pinned GitHub platform Actions. The guard rejects external marketplace Action wrappers. The org owner accepted first-party sap-tutorials dependencies; the remaining wrapper-removal rollout is tracked in [tutorial-ci#15](https://github.com/sap-tutorials/tutorial-ci/issues/15).

The link checker in `scripts/check-links.js` uses Node built-ins and downloads no executable. It reads changed Markdown directly, checks Markdown/HTML destinations and local files, and produces the existing advisory `ly.json` report shape. `config/links.json` retains the former exclusions, two retries, 20-second request timeout, and accepted 200/206/429 statuses. Requests use no workflow credentials, bind connections to validated public DNS addresses, validate redirects, and discard response bodies. Local targets stay inside the checkout. Configured file/URL/concurrency/runtime limits report incomplete work; private URLs, credentials, placeholders, unsupported schemes, and site routes are skipped. URL fragments are not validated.
