// The default lists live in their own module so `defaults.test.js` can check them against the README, which documents
// both. Keep the README in sync when editing either list; the test fails otherwise.

// Dev-phase fields with no business in a published artifact. `scripts` is not in this list — it gets allowlist
// treatment so lifecycle scripts npm still needs can survive. Deleting a field that doesn't exist is a no-op, so this
// list can stay liberal: each project just ignores the entries it lacks.
const DEFAULT_PRUNE_FIELDS = (
  "devDependencies packageManager devEngines volta overrides resolutions pnpm workspaces eslintConfig eslintIgnore " +
  "prettier stylelint xo standard jest ava nyc tsd babel browserslist size-limit husky lint-staged nano-staged " +
  "simple-git-hooks pre-commit commitlint release"
).split(" ");

// Scripts npm itself may still run after pruning: during `npm publish` (prepublishOnly, prepack, postpack, publish,
// postpublish) or on the consumer's machine at install time (preinstall, install, postinstall). `prepare` is
// deliberately absent — its dominant use ("prepare": "husky") is dev-phase, and registry consumers never run it; keep
// it back with `keep: scripts.prepare`. The `npm version` scripts and the legacy `prepublish` are absent on purpose
// too; the README's Scripts section explains why.
const DEFAULT_KEEP_SCRIPTS = [
  // Install time, on the consumer's machine.
  ..."preinstall install postinstall".split(" "),
  // Publish time, during `npm publish`.
  ..."prepublishOnly prepack postpack publish postpublish".split(" "),
];

module.exports = { DEFAULT_PRUNE_FIELDS, DEFAULT_KEEP_SCRIPTS };
