const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "verify-lock.js");

const LOCKFILE = {
  name: "fixture",
  lockfileVersion: 3,
  packages: {
    "": { name: "fixture", dependencies: { "semantic-release": "25.0.9" } },
    "node_modules/semantic-release": { version: "25.0.9" },
    "node_modules/semantic-release/node_modules/@semantic-release/release-notes-generator": { version: "14.1.1" },
    "node_modules/conventional-changelog-writer": { version: "8.4.0" },
    "node_modules/@esbuild/other-platform": { version: "0.25.0", optional: true },
    "node_modules/workspace-link": { resolved: "../somewhere", link: true },
  },
};

// Builds a temp directory holding `lockfile` as package-lock.json and the given installed packages (lockfile path →
// version), runs verify-lock.js in it, and returns the exit status and stderr.
function run(installed, lockfile = LOCKFILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-lock-test-"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(lockfile));
  for (const [packagePath, version] of Object.entries(installed)) {
    fs.mkdirSync(path.join(dir, packagePath), { recursive: true });
    fs.writeFileSync(path.join(dir, packagePath, "package.json"), JSON.stringify({ version }));
  }
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
  return { status, stderr: stderr.trim() };
}

const AS_LOCKED = {
  "node_modules/semantic-release": "25.0.9",
  "node_modules/semantic-release/node_modules/@semantic-release/release-notes-generator": "14.1.1",
  "node_modules/conventional-changelog-writer": "8.4.0",
};

describe("semantic-release/verify-lock.js", () => {
  test("passes silently when every locked package is as locked and extras were only added", () => {
    const { status, stderr } = run({ ...AS_LOCKED, "node_modules/@semantic-release/git": "10.0.1" });

    assert.equal(status, 0);
    assert.equal(stderr, "");
  });

  test("ignores optional packages that were never installed and workspace links", () => {
    const { status } = run(AS_LOCKED);

    assert.equal(status, 0);
  });

  test("fails on a top-level package moved to another version, even within its declared range", () => {
    const { status, stderr } = run({ ...AS_LOCKED, "node_modules/conventional-changelog-writer": "8.0.0" });

    assert.equal(status, 1);
    assert.equal(
      stderr,
      "::error::semantic-release: packages must not replace the locked toolchain (1 locked package changed)\n" +
        "  conventional-changelog-writer: locked 8.4.0, installed 8.0.0",
    );
  });

  test("lists direct dependencies first, then the packages they displaced", () => {
    const { status, stderr } = run({
      "node_modules/semantic-release": "24.2.9",
      "node_modules/conventional-changelog-writer": "8.4.0",
    });

    assert.equal(status, 1);
    assert.equal(
      stderr,
      "::error::semantic-release: packages must not replace the locked toolchain (2 locked packages changed)\n" +
        "  semantic-release: locked 25.0.9, installed 24.2.9\n" +
        "  semantic-release/node_modules/@semantic-release/release-notes-generator: locked 14.1.1, installed nothing",
    );
  });

  test("lists at most 10 changes and counts the rest", () => {
    const packages = { "": { name: "fixture", dependencies: { "pkg-11": "1.0.0" } } };
    for (let i = 0; i < 12; i++) {
      packages[`node_modules/pkg-${String(i).padStart(2, "0")}`] = { version: "1.0.0" };
    }
    const { status, stderr } = run({}, { lockfileVersion: 3, packages });
    const lines = stderr.split("\n");

    assert.equal(status, 1);
    assert.match(lines[0], /\(12 locked packages changed\)$/);
    assert.equal(lines[1], "  pkg-11: locked 1.0.0, installed nothing");
    assert.equal(lines.length, 12);
    assert.equal(lines.at(-1), "  …and 2 more");
  });

  test("reports a locked package that is no longer installed", () => {
    const { status, stderr } = run({ "node_modules/semantic-release": "25.0.9" });

    assert.equal(status, 1);
    assert.match(stderr, /\(2 locked packages changed\)/);
    assert.match(stderr, /conventional-changelog-writer: locked 8\.4\.0, installed nothing/);
  });
});
