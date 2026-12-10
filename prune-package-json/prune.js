const fs = require("node:fs");

// Dev-phase fields with no business in a published artifact. `scripts` is not in this list — it gets allowlist
// treatment below so lifecycle scripts npm still needs can survive. Deleting a field that doesn't exist is a no-op, so
// this list can stay liberal: each project just ignores the entries it lacks.
const DEFAULT_PRUNE_FIELDS = (
  "devDependencies packageManager devEngines volta overrides resolutions pnpm workspaces eslintConfig eslintIgnore " +
  "prettier stylelint xo standard jest ava nyc tsd babel browserslist size-limit husky lint-staged nano-staged " +
  "simple-git-hooks pre-commit commitlint release"
).split(" ");

// Scripts npm itself may still run after this step: during `npm publish` (prepublishOnly, prepack, postpack, publish,
// postpublish) or on the consumer's machine at install time (preinstall, install, postinstall). `prepare` is
// deliberately absent — its dominant use ("prepare": "husky") is dev-phase, and registry consumers never run it; keep
// it back with `keep: scripts.prepare`.
const DEFAULT_KEEP_SCRIPTS = [
  // Install time, on the consumer's machine.
  ..."preinstall install postinstall".split(" "),
  // Publish time, during `npm publish`.
  ..."prepublishOnly prepack postpack publish postpublish".split(" "),
];

function parsePaths(input) {
  return input.split(/[\s,]+/).filter(Boolean);
}

const prune = parsePaths(process.env.PRUNE ?? "");
const keep = new Set(parsePaths(process.env.KEEP ?? ""));

const src = fs.readFileSync("package.json", "utf8");
const pkg = JSON.parse(src);

// Script names may themselves contain dots (`test.unit`, `lint.fix`), so a `scripts.` path splits only once: everything
// after the prefix is the script name. This mirrors how `keep` reads `scripts.` paths below. Other paths split on every
// dot.
const SCRIPTS_PREFIX = "scripts.";

function splitPath(path) {
  if (path.startsWith(SCRIPTS_PREFIX)) {
    return ["scripts", path.slice(SCRIPTS_PREFIX.length)];
  }
  return path.split(".");
}

// Paths address object fields only; an array is a value, not a container. Deleting an array element leaves a hole that
// JSON writes as `null`, and an array's `length` is an own property that can't be deleted at all, so `files.0` and
// `files.length` are no-ops like any other missing path.
function isFieldContainer(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Only own properties count as fields. Otherwise inherited names would match: `constructor` would be reported as
// deleted without anything changing, and `__proto__.<name>` would walk onto Object.prototype and delete the built-in. A
// literal "__proto__" key in the manifest is still reachable: JSON.parse creates it as an own property.
function hasField(node, key) {
  return isFieldContainer(node) && Object.hasOwn(node, key);
}

const deleted = [];

function remove(path) {
  const keys = splitPath(path);
  let node = pkg;
  for (const key of keys.slice(0, -1)) {
    if (!hasField(node, key)) {
      return;
    }
    node = node[key];
  }
  const last = keys.at(-1);
  if (hasField(node, last)) {
    delete node[last];
    deleted.push(path);
  }
}

for (const field of DEFAULT_PRUNE_FIELDS) {
  if (!keep.has(field)) {
    remove(field);
  }
}

// The allowlist pass below only ever deletes, so an explicit `prune` path can never be resurrected by `keep`: delete
// wins by construction.
for (const path of prune) {
  remove(path);
}

if (!keep.has("scripts") && pkg.scripts) {
  const survivors = new Set(DEFAULT_KEEP_SCRIPTS);
  for (const path of keep) {
    if (path.startsWith(SCRIPTS_PREFIX)) {
      survivors.add(path.slice(SCRIPTS_PREFIX.length));
    }
  }
  for (const key of Object.keys(pkg.scripts)) {
    if (!survivors.has(key)) {
      remove(`${SCRIPTS_PREFIX}${key}`);
    }
  }
}

// An empty `scripts` object is dead weight in the published manifest, so it goes once nothing is left in it — whether
// the allowlist emptied it, explicit `prune` paths did (even under `keep: scripts`), or it arrived empty. The one
// exception is an object that arrived empty under `keep: scripts`, which asked for scripts to be left untouched. When
// no individual script was deleted, the removal is logged as `scripts` so the summary still matches the file.
const prunedScripts = deleted.some((path) => path.startsWith(SCRIPTS_PREFIX));
if (isFieldContainer(pkg.scripts) && Object.keys(pkg.scripts).length === 0 && (prunedScripts || !keep.has("scripts"))) {
  delete pkg.scripts;
  if (!prunedScripts) {
    deleted.push("scripts");
  }
}

// Preserve the existing indentation, line endings, and trailing newline, as `npm pkg` does. JSON.stringify escapes
// newlines inside strings, so every "\n" in its output is structural and safe to convert to CRLF.
const indent = src.match(/^[ \t]+/m)?.[0] ?? "  ";
const json = JSON.stringify(pkg, null, indent) + (src.endsWith("\n") ? "\n" : "");
fs.writeFileSync("package.json", src.includes("\r\n") ? json.replaceAll("\n", "\r\n") : json);

// When every script was removed the whole `scripts` object is gone, so report it as a single `scripts` (like any other
// whole-field deletion) instead of one noisy line per script. A surviving `pkg.scripts` means only some went, so the
// per-script entries stay — that's the accurate picture.
function collapseWholeScripts(paths) {
  const firstScript = paths.findIndex((path) => path.startsWith(SCRIPTS_PREFIX));
  if (firstScript === -1) {
    return paths;
  }
  const collapsed = paths.filter((path) => !path.startsWith(SCRIPTS_PREFIX));
  collapsed.splice(firstScript, 0, "scripts");
  return collapsed;
}

const reported = pkg.scripts ? deleted : collapseWholeScripts(deleted);

console.log(
  reported.length ? `prune-package-json: deleted ${reported.join(", ")}` : "prune-package-json: nothing to delete",
);
