const fs = require("node:fs");

const { DEFAULT_PRUNE_FIELDS, DEFAULT_KEEP_SCRIPTS } = require("./defaults.js");

function parsePaths(input) {
  return input.split(/[\s,]+/).filter(Boolean);
}

const prune = parsePaths(process.env.PRUNE ?? "");
const keep = new Set(parsePaths(process.env.KEEP ?? ""));

function exitWithError(message) {
  console.error(`::error::prune-package-json: ${message}`);
  process.exit(1);
}

let raw;
try {
  raw = fs.readFileSync("package.json", "utf8");
} catch (error) {
  exitWithError(`can't read package.json (${error.code ?? error.message})`);
}

// npm accepts a UTF-8 byte order mark at the start of package.json, but JSON.parse rejects it. Strip it, as `npm pkg`
// does: the rewritten file goes without one.
const src = raw.replace(/^\uFEFF/, "");

let pkg;
try {
  pkg = JSON.parse(src);
} catch (error) {
  exitWithError(`package.json is not valid JSON (${error.message})`);
}
if (!isFieldContainer(pkg)) {
  exitWithError("package.json must contain a JSON object");
}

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

// A dotted `keep` path into a default field spares only that part of it, the way `keep: scripts.prepare` spares one
// script: `keep: pnpm.patchedDependencies` prunes everything else under `pnpm`. Deletes everything in `node` that isn't
// on one of `keptPaths` (each a list of keys, relative to `node`) and returns the deleted paths, relative to `node`. A
// child left empty by its own pruning goes as a whole and is reported as one path.
function pruneAllExcept(node, keptPaths) {
  const pruned = [];
  for (const key of Object.keys(node)) {
    const keptBelow = keptPaths.filter((kept) => kept[0] === key);
    if (keptBelow.some((kept) => kept.length === 1)) {
      continue;
    }
    const child = node[key];
    if (keptBelow.length > 0 && isFieldContainer(child)) {
      const prunedBelow = pruneAllExcept(
        child,
        keptBelow.map((kept) => kept.slice(1)),
      );
      if (Object.keys(child).length > 0) {
        pruned.push(...prunedBelow.map((path) => `${key}.${path}`));
        continue;
      }
    }
    delete node[key];
    pruned.push(key);
  }
  return pruned;
}

// The paths in `keep` that point inside `field`, each split into keys relative to the field. A path that `prune` also
// deletes, itself or through a parent, doesn't count, since delete wins; otherwise the explicit prune would empty the
// field without removing it.
function keptPathsInside(field) {
  return [...keep]
    .filter((path) => path.startsWith(`${field}.`) && !prune.some((pruned) => isSameOrInside(path, pruned)))
    .map((path) => path.slice(field.length + 1).split("."));
}

function isSameOrInside(path, parent) {
  return path === parent || path.startsWith(`${parent}.`);
}

for (const field of DEFAULT_PRUNE_FIELDS) {
  if (keep.has(field)) {
    continue;
  }
  const keptPaths = keptPathsInside(field);
  if (keptPaths.length > 0 && hasField(pkg, field) && isFieldContainer(pkg[field])) {
    const pruned = pruneAllExcept(pkg[field], keptPaths);
    if (Object.keys(pkg[field]).length > 0) {
      deleted.push(...pruned.map((path) => `${field}.${path}`));
      continue;
    }
  }
  // No kept path inside the field, or none that exists: the whole field goes.
  remove(field);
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

// Preserve the existing indentation, line endings, and trailing newline, as `npm pkg` does. Like npm, take the indent
// from the whitespace that starts the line after the opening brace; a file with no line break there, such as a
// single-line manifest, is written back compact. JSON.stringify escapes newlines inside strings, so every "\n" in its
// output is structural and safe to convert to CRLF.
const indent = src.match(/^\s*\{(?:\r?\n)+([ \t]*)/)?.[1] ?? "";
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
