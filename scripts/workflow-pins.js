import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument, isScalar } from "yaml";

export const CI_REPOSITORY = "sap-tutorials/tutorial-ci";
export const CI_PLACEHOLDER = "__TUTORIAL_CI_SHA__";
export const FULL_SHA = /^[0-9a-f]{40}$/;
const REMOTE_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;
const LOCAL = /^\.\/[^@\s]+$/;
const DOCKER = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
const CI_WORKFLOW = /^sap-tutorials\/tutorial-ci\/\.github\/workflows\/(?:tutorial-pr-checks|post-results)\.yml@/i;

export function assertSha(value, name = "revision") {
  if (typeof value !== "string" || !FULL_SHA.test(value)) throw new Error(name + " must be a full lowercase commit SHA");
  return value;
}
export function renderCallerTemplate(source, ciRef) {
  assertSha(ciRef, "ci_ref");
  const rendered = source.replaceAll(CI_PLACEHOLDER, ciRef);
  if (/__[A-Z_]+__/.test(rendered)) throw new Error("Unresolved caller template placeholder");
  const errors = referenceErrors(rendered);
  if (errors.length) throw new Error(errors.join("; "));
  return rendered;
}
export function renderCallers(root, ciRef) {
  return Object.fromEntries(["tutorial-pr-checks", "tutorial-pr-comment"].map(name => [
    ".github/workflows/" + name + ".yml",
    renderCallerTemplate(readFileSync(join(root, "caller-template", name + ".yml.template"), "utf8"), ciRef),
  ]));
}
function objects(data, inspect) {
  for (const [name, job] of Object.entries(data?.jobs ?? {})) {
    inspect(job, ["jobs", name]);
    if (Array.isArray(job?.steps)) job.steps.forEach((step, index) => inspect(step, ["jobs", name, "steps", index]));
  }
  if (data?.runs?.using === "composite" && Array.isArray(data.runs.steps)) {
    data.runs.steps.forEach((step, index) => inspect(step, ["runs", "steps", index]));
  }
}
export function referenceErrors(source) {
  const document = parseDocument(source);
  if (document.errors.length) return document.errors.map(error => error.message);
  let data;
  try { data = document.toJS(); } catch (error) { return [error.message]; }
  const errors = [];
  objects(data, (object, path) => {
    if (!object || !Object.hasOwn(object, "uses")) return;
    const value = object.uses;
    if (typeof value !== "string" || !(REMOTE_PIN.test(value) || LOCAL.test(value) || DOCKER.test(value))) {
      errors.push(path.join(".") + ".uses must be immutable: " + JSON.stringify(value));
    }
    if (typeof value === "string" && CI_WORKFLOW.test(value)) {
      if (!FULL_SHA.test(object.with?.ci_ref ?? "") || object.with.ci_ref !== value.split("@")[1]) {
        errors.push(path.join(".") + ".with.ci_ref must equal the workflow commit SHA");
      }
    }
    if (object.with?.repository?.toLowerCase() === CI_REPOSITORY &&
        !(FULL_SHA.test(object.with.ref ?? "") || object.with.ref === "$" + "{{ inputs.ci_ref }}")) {
      errors.push(path.join(".") + ".with.ref must use the reviewed central revision");
    }
  });
  return errors;
}
/** Maintained shared workflows use owned code and the GitHub platform's pinned Actions. */
export function externalActionErrors(source) {
  const document = parseDocument(source);
  if (document.errors.length) return [];
  const errors = [];
  objects(document.toJS(), (object, path) => {
    const value = object?.uses;
    if (typeof value !== 'string' || LOCAL.test(value)) return;
    if (!['actions', 'sap-tutorials'].includes(value.split('/')[0].toLowerCase())) {
      errors.push(path.join('.') + '.uses must use owned code or a GitHub platform Action: ' + value);
    }
  });
  return errors;
}

/** Update real uses fields only; preserve caller triggers, permissions, secrets and inputs. */
export function pinWorkflow(source, { ciRef, tutorialActionsRef, actions }) {
  assertSha(ciRef, "ci_ref"); assertSha(tutorialActionsRef, "tutorialActionsRef");
  const document = parseDocument(source);
  if (document.errors.length) throw new Error(document.errors.map(error => error.message).join("; "));
  const data = document.toJS();
  let changes = 0;
  objects(data, (object, path) => {
    if (typeof object?.uses !== "string") return;
    const old = object.uses;
    let replacement, comment;
    const isCaller = CI_WORKFLOW.test(old);
    if (isCaller || /^sap-tutorials\/tutorial-ci\/checker@/i.test(old)) {
      replacement = old.split("@")[0] + "@" + ciRef; comment = "reviewed release";
    } else if (/^sap-tutorials\/tutorial-actions@/i.test(old)) {
      replacement = "sap-tutorials/tutorial-actions@" + tutorialActionsRef; comment = "reviewed main commit";
    } else if (actions[old]) {
      assertSha(actions[old], old); replacement = old.split("@")[0] + "@" + actions[old]; comment = old.split("@")[1];
    }
    if (replacement && replacement !== old) {
      const node = document.getIn([...path, "uses"], true);
      if (!isScalar(node)) throw new Error("Aliased uses requires manual review: " + path.join("."));
      node.value = replacement; node.comment = " " + comment; changes++;
    }
    if (isCaller && object.with?.ci_ref !== ciRef) {
      document.setIn([...path, "with", "ci_ref"], ciRef); changes++;
    }
  });
  if (!changes) {
    const errors = referenceErrors(source);
    if (errors.length) throw new Error(errors.join("; "));
    return { source, changes: 0 };
  }
  const after = document.toString({ lineWidth: 0 });
  const errors = referenceErrors(after);
  if (errors.length) throw new Error(errors.join("; "));
  return { source: after, changes };
}
