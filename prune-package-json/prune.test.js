const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "prune.js");

// Runs prune.js against a fixture manifest in a temp directory and returns the logged summary plus the resulting file,
// raw and parsed. `pkg` may be a string to control formatting exactly; PRUNE/KEEP are unset unless given in `env`.
function run(pkg, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-test-"));
  const file = path.join(dir, "package.json");
  fs.writeFileSync(file, typeof pkg === "string" ? pkg : JSON.stringify(pkg, null, 2) + "\n");

  const childEnv = { ...process.env };
  delete childEnv.PRUNE;
  delete childEnv.KEEP;
  Object.assign(childEnv, env);

  const log = execFileSync(process.execPath, [SCRIPT], { cwd: dir, env: childEnv }).toString().trim();
  const src = fs.readFileSync(file, "utf8");
  return { log, src, pkg: JSON.parse(src) };
}

// Runs prune.js in a temp directory holding `contents` as package.json (or no package.json when `contents` is null)
// and returns the exit status and stderr, for runs expected to fail.
function runFailing(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-test-"));
  if (contents !== null) {
    fs.writeFileSync(path.join(dir, "package.json"), contents);
  }
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
  return { status, stderr: stderr.trim() };
}

describe("prune-package-json/prune.js", () => {
  test("defaults: prunes dev-phase fields and scripts, spares the rest", () => {
    const { log, pkg } = run({
      name: "test-pkg",
      version: "1.0.0",
      files: ["dist"],
      publishConfig: { access: "public" },
      engines: { node: ">=18" },
      scripts: {
        build: "tsc",
        test: "vitest",
        lint: "eslint .",
        prepare: "husky",
        postinstall: "node setup.js",
        prepack: "npm run build",
      },
      devDependencies: { typescript: "^5.0.0" },
      prettier: {},
      "size-limit": [{ path: "dist/index.js" }],
      "lint-staged": {},
      devEngines: { packageManager: { name: "npm" } },
    });

    assert.deepEqual(pkg, {
      name: "test-pkg",
      version: "1.0.0",
      files: ["dist"],
      publishConfig: { access: "public" },
      engines: { node: ">=18" },
      scripts: { postinstall: "node setup.js", prepack: "npm run build" },
    });
    assert.equal(
      log,
      "prune-package-json: deleted devDependencies, devEngines, prettier, " +
        "size-limit, lint-staged, scripts.build, scripts.test, scripts.lint, scripts.prepare",
    );
  });

  // The release step runs after this action and still reads these, so they stay off the default list (see the README's
  // "What stays" section).
  test("leaves fields the release step reads untouched", () => {
    const fields = {
      release: { branches: ["main"] },
      packageManager: "yarn@4.5.0",
      volta: { node: "24.0.0" },
      workspaces: ["packages/*"],
    };
    const { log, pkg } = run({ name: "t", version: "1.0.0", ...fields });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0", ...fields });
    assert.equal(log, "prune-package-json: nothing to delete");
  });

  // Left off the allowlist on purpose (see the README's Scripts section): under semantic-release these would rerun
  // tests and builds, push mid-release, or call scripts that are already pruned.
  test("prunes the version scripts and prepublish by default", () => {
    const { log, pkg } = run({
      name: "t",
      version: "1.0.0",
      scripts: {
        preversion: "npm test",
        version: "npm run build && git add -A dist",
        postversion: "git push && git push --tags",
        prepublish: "npm run build",
        prepack: "tsc",
      },
    });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0", scripts: { prepack: "tsc" } });
    assert.equal(
      log,
      "prune-package-json: deleted scripts.preversion, scripts.version, scripts.postversion, scripts.prepublish",
    );
  });

  test("keep spares default fields and scripts; prune deletes extras (comma-separated)", () => {
    const { pkg } = run(
      {
        name: "t",
        version: "1.0.0",
        custom: true,
        browserslist: ["defaults"],
        prettier: {},
        scripts: { build: "tsc", prepare: "husky", postinstall: "patch-package" },
      },
      { PRUNE: "scripts.postinstall,custom", KEEP: "scripts.prepare,browserslist" },
    );

    assert.deepEqual(pkg, {
      name: "t",
      version: "1.0.0",
      browserslist: ["defaults"],
      scripts: { prepare: "husky" },
    });
  });

  test("a dotted keep path into a default field spares only that part", () => {
    const { log, pkg } = run(
      {
        name: "t",
        version: "1.0.0",
        pnpm: { patchedDependencies: { a: "patches/a.patch" }, overrides: { b: "1" } },
        jest: { coverageThreshold: { global: { lines: 90 }, perFile: true }, testEnvironment: "node" },
      },
      { KEEP: "pnpm.patchedDependencies jest.coverageThreshold.global" },
    );

    assert.deepEqual(pkg, {
      name: "t",
      version: "1.0.0",
      pnpm: { patchedDependencies: { a: "patches/a.patch" } },
      jest: { coverageThreshold: { global: { lines: 90 } } },
    });
    assert.equal(
      log,
      "prune-package-json: deleted pnpm.overrides, jest.coverageThreshold.perFile, jest.testEnvironment",
    );
  });

  test("a default field with nothing left to keep goes whole", () => {
    const { log, pkg } = run(
      { name: "t", pnpm: { overrides: { b: "1" } }, jest: { verbose: true }, nyc: { all: true } },
      { KEEP: "pnpm.patchedDependencies jest.verbose", PRUNE: "jest.verbose" },
    );

    assert.deepEqual(pkg, { name: "t" });
    assert.equal(log, "prune-package-json: deleted pnpm, jest, nyc");
  });

  test("a kept path inside a pruned parent doesn't count", () => {
    const { log, pkg } = run({ name: "t", pnpm: { a: { b: 1, c: 2 }, d: 3 } }, { KEEP: "pnpm.a.b", PRUNE: "pnpm.a" });

    assert.deepEqual(pkg, { name: "t" });
    assert.equal(log, "prune-package-json: deleted pnpm");
  });

  test("keep: scripts leaves all scripts untouched", () => {
    const scripts = { build: "tsc", prepare: "husky" };
    const { pkg } = run({ name: "t", version: "1.0.0", prettier: {}, scripts }, { KEEP: "scripts" });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0", scripts });
  });

  test("prune: scripts.x wins over keep: scripts.x", () => {
    const { pkg } = run(
      { name: "t", version: "1.0.0", scripts: { prepare: "husky" } },
      { PRUNE: "scripts.prepare", KEEP: "scripts.prepare" },
    );

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
  });

  test("removes the scripts object once every script is pruned", () => {
    const { pkg } = run({ name: "t", version: "1.0.0", scripts: { build: "tsc" } });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
  });

  test("an empty scripts object is removed and reported", () => {
    const { log, pkg } = run({ name: "t", version: "1.0.0", scripts: {} });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
    assert.equal(log, "prune-package-json: deleted scripts");
  });

  test("keep: scripts leaves an empty scripts object untouched", () => {
    const { log, pkg } = run({ name: "t", version: "1.0.0", scripts: {} }, { KEEP: "scripts" });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0", scripts: {} });
    assert.equal(log, "prune-package-json: nothing to delete");
  });

  test("keep: scripts still removes the scripts object once prune empties it", () => {
    const { log, pkg } = run(
      { name: "t", version: "1.0.0", scripts: { lint: "eslint ." } },
      { PRUNE: "scripts.lint", KEEP: "scripts" },
    );

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
    assert.equal(log, "prune-package-json: deleted scripts");
  });

  test("collapses the summary to a single scripts entry when the whole object goes", () => {
    const { log, pkg } = run({
      name: "t",
      version: "1.0.0",
      devDependencies: { typescript: "^5.0.0" },
      scripts: { build: "tsc", test: "vitest", lint: "eslint ." },
    });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
    assert.equal(log, "prune-package-json: deleted devDependencies, scripts");
  });

  test("preserves indentation and missing trailing newline; reports nothing to delete", () => {
    const fixture = '{\n\t"name": "t",\n\t"version": "1.0.0",\n\t"scripts": {\n\t\t"postinstall": "x"\n\t}\n}';
    const { log, src } = run(fixture);

    assert.equal(src, fixture);
    assert.equal(log, "prune-package-json: nothing to delete");
  });

  test("a single-line manifest stays on one line", () => {
    const { src } = run('{"name":"t","devDependencies":{"a":"1"},"files":["dist"]}\n');

    assert.equal(src, '{"name":"t","files":["dist"]}\n');
  });

  test("preserves CRLF line endings", () => {
    const fixture = '{\r\n  "name": "t",\r\n  "devDependencies": {\r\n    "a": "1"\r\n  },\r\n  "x": "a\\nb"\r\n}\r\n';
    const { src } = run(fixture);

    assert.equal(src, '{\r\n  "name": "t",\r\n  "x": "a\\nb"\r\n}\r\n');
  });

  test("a leading byte order mark is accepted and dropped", () => {
    const { src } = run('\uFEFF{\n  "name": "t",\n  "devDependencies": {}\n}\n');

    assert.equal(src, '{\n  "name": "t"\n}\n');
  });

  test("an unreadable, invalid, or non-object manifest fails with an error annotation", () => {
    const cases = [
      [null, /^::error::prune-package-json: can't read package\.json \(ENOENT\)$/],
      ['{ "name": ', /^::error::prune-package-json: package\.json is not valid JSON \(.+\)$/],
      ["[]", /^::error::prune-package-json: package\.json must contain a JSON object$/],
    ];
    for (const [contents, expected] of cases) {
      const { status, stderr } = runFailing(contents);

      assert.equal(status, 1);
      assert.match(stderr, expected);
    }
  });

  test("dotted script names are pruned by the allowlist", () => {
    const { log, pkg } = run({
      name: "t",
      version: "1.0.0",
      scripts: { test: "vitest", "test.unit": "vitest unit", "lint.fix": "eslint --fix ." },
    });

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
    assert.equal(log, "prune-package-json: deleted scripts");
  });

  test("dotted script names work with prune and keep", () => {
    const { log, pkg } = run(
      {
        name: "t",
        version: "1.0.0",
        scripts: { test: "vitest", "test.unit": "vitest unit", "lint.fix": "eslint --fix ." },
      },
      { PRUNE: "scripts.test.unit", KEEP: "scripts.test scripts.test.unit scripts.lint.fix" },
    );

    assert.deepEqual(pkg, {
      name: "t",
      version: "1.0.0",
      scripts: { test: "vitest", "lint.fix": "eslint --fix ." },
    });
    assert.equal(log, "prune-package-json: deleted scripts.test.unit");
  });

  test("prune reaches nested paths; missing paths are a silent no-op", () => {
    const { log, pkg } = run(
      { name: "t", version: "1.0.0", config: { port: 8080, host: "h" } },
      { PRUNE: "config.port missing.deep.path" },
    );

    assert.deepEqual(pkg, { name: "t", version: "1.0.0", config: { host: "h" } });
    assert.equal(log, "prune-package-json: deleted config.port");
  });

  test("inherited properties are not fields", () => {
    const { log, pkg } = run(
      { name: "t", version: "1.0.0" },
      { PRUNE: "constructor toString __proto__.hasOwnProperty name.length" },
    );

    assert.deepEqual(pkg, { name: "t", version: "1.0.0" });
    assert.equal(log, "prune-package-json: nothing to delete");
  });

  test("arrays are values, not containers: index and length paths are no-ops", () => {
    const { log, pkg } = run(
      { name: "t", version: "1.0.0", files: ["a", "b"], config: { list: [{ x: 1 }] } },
      { PRUNE: "files.0 files.length config.list.0.x" },
    );

    assert.deepEqual(pkg, { name: "t", version: "1.0.0", files: ["a", "b"], config: { list: [{ x: 1 }] } });
    assert.equal(log, "prune-package-json: nothing to delete");
  });

  test("a literal __proto__ key in the manifest can still be pruned", () => {
    const { log, src } = run('{\n  "name": "t",\n  "__proto__": {\n    "a": 1,\n    "b": 2\n  }\n}\n', {
      PRUNE: "__proto__.a",
    });

    assert.equal(src, '{\n  "name": "t",\n  "__proto__": {\n    "b": 2\n  }\n}\n');
    assert.equal(log, "prune-package-json: deleted __proto__.a");
  });
});
