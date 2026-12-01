import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { referenceErrors, externalActionErrors, renderCallerTemplate } from "./workflow-pins.js";

export function checkWorkflowPins(root) {
  const files = readdirSync(join(root, ".github/workflows")).filter(name => /\.ya?ml$/.test(name)).map(name => ".github/workflows/" + name);
  files.push("checker/action.yml");
  const templates = ["tutorial-pr-checks", "tutorial-pr-comment"].map(name => "caller-template/" + name + ".yml.template");
  const errors = [];
  for (const file of [...files, ...templates]) {
    try {
      let source = readFileSync(join(root, file), "utf8");
      if (templates.includes(file)) source = renderCallerTemplate(source, "a".repeat(40));
      errors.push(...[...referenceErrors(source), ...externalActionErrors(source)].map(error => file + ": " + error));
    } catch (error) { errors.push(file + ": " + error.message); }
  }
  return { files: [...files, ...templates], errors };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkWorkflowPins(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  if (result.errors.length) { console.error(result.errors.join("\n")); process.exitCode = 1; }
  else console.log("Workflow pin guard passed (" + result.files.length + " workflows, composite actions, and rendered templates).");
}
