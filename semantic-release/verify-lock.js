// Checks that installing the caller's extra `packages` left the locked toolchain untouched. `npm ci` installs exactly
// what package-lock.json lists, and the extras install is `--no-save`, so the lockfile stays the record of what must be
// in node_modules: every path it lists must still hold the locked version. Comparing exact versions rather than
// declared ranges also catches a dependency deep in the tree moved within its range — the preset and writer drifting
// apart that way is how release notes end up empty with exit code 0. Packages the extras add are not in the lockfile,
// so adding is fine; only replacing fails.
//
// Runs from the action's directory, after the extras install.
const fs = require("node:fs");
const path = require("node:path");

// Returns the version installed at a lockfile path such as `node_modules/semantic-release`, or null when nothing is
// installed there.
function readInstalledVersion(packagePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(packagePath, "package.json"), "utf8")).version;
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// Lists the lockfile entries whose installed version no longer matches. Skips the root project, workspace links, and
// optional packages that were never installed (such as dependencies for another platform).
function findChangedPackages(lockfile) {
  const changed = [];
  for (const [packagePath, entry] of Object.entries(lockfile.packages ?? {})) {
    if (packagePath === "" || entry.link) {
      continue;
    }
    const installed = readInstalledVersion(packagePath);
    if (installed === entry.version || (installed === null && entry.optional)) {
      continue;
    }
    changed.push({ name: packagePath.replace(/^node_modules\//, ""), locked: entry.version, installed });
  }
  return changed;
}

// Replacing one package usually moves or drops many others, so the report leads with what the caller most likely
// named: the action's direct dependencies first, then other top-level packages, then nested copies
// (`a/node_modules/b`).
function rankChange(change, directDependencies) {
  if (directDependencies.has(change.name)) {
    return 0;
  }
  return change.name.includes("/node_modules/") ? 2 : 1;
}

function describeChange({ name, locked, installed }) {
  return `  ${name}: locked ${locked}, installed ${installed ?? "nothing"}`;
}

const MAX_LISTED = 10;

const lockfile = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const changed = findChangedPackages(lockfile);

if (changed.length > 0) {
  const directDependencies = new Set(Object.keys(lockfile.packages?.[""]?.dependencies ?? {}));
  const listed = changed
    .toSorted((a, b) => rankChange(a, directDependencies) - rankChange(b, directDependencies))
    .slice(0, MAX_LISTED);
  console.error(
    `::error::semantic-release: packages must not replace the locked toolchain (${changed.length} locked ` +
      `${changed.length === 1 ? "package" : "packages"} changed)`,
  );
  for (const change of listed) {
    console.error(describeChange(change));
  }
  if (changed.length > listed.length) {
    console.error(`  …and ${changed.length - listed.length} more`);
  }
  process.exit(1);
}
