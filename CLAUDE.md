# CLAUDE.md

## What this is

A monorepo of reusable GitHub actions, each in its own top-level directory.
Consumers reference an action by subpath and tag:
`igordanchenko/actions/<action>@v1`. There is no build step or package manager —
actions are consumed directly from the repo tree.

## Actions

- `audit-signatures/` — composite action that runs `npm audit signatures` and,
  only for the two failures a bad CDN-cached attestations document causes, falls
  back to the registry's other hostnames (details in its `README.md`). Every
  other failure must keep failing as is, so don't broaden `classify()`. Before
  each attempt it also audits `proc-log@5.0.0` (`WARM_UP_PACKAGE`, listed in a
  temp `node_modules`, not installed) with the attempt's fresh cache, so npm
  fetches Sigstore's trusted root with a single check, working around a race
  that makes npm 10 report a spurious invalid attestation
  (sigstore/sigstore-js#1752); that warm-up is best effort and never fails the
  audit. `audit.js` reads npm's HTTP cache (`readCached`), an internal format
  the unit tests only imitate, and the warm-up depends on real registry data, so
  CI's `audit-signatures` matrix runs `smoke.js` against real npm on each
  supported Node version and OS. The `semantic-release` and `pkg-pr-new` actions
  call it by sibling path (`$GITHUB_ACTION_PATH/../audit-signatures/audit.js`),
  not `@v1`, so each release uses its own copy; a composite action's `uses: ./…`
  would resolve in the consumer's workspace.
- `bundle-size/` — composite action that runs `size-limit --json`, extracts one
  entry's byte count, and writes a formatted size string (adaptive `B`/`kB`/`MB`
  unit, 3 significant digits, e.g. `"12.3 kB"`) into a `package.json` field so a
  shields.io dynamic badge can read it back from the npm registry. The rationale
  (bundlephobia rate-limiting vs. the registry serving static JSON) is
  documented in `bundle-size/README.md`.
- `pkg-pr-new/` — composite action that runs `pkg-pr-new publish` from a
  lockfile-pinned version, replacing consumers' unpinned
  `npx --yes -- pkg-pr-new publish` steps. Same install pattern as
  `semantic-release/` (`npm ci --strict-allow-scripts` into the action's own
  directory, `npm audit signatures` through `audit-signatures`, direct binary
  invocation), minus the extras: `pkg-pr-new` has no plugins, so there is no
  `packages` input and no lock verification. No token input either —
  `pkg-pr-new` authenticates through its GitHub App and the Actions environment.
  This repo has no App install and nothing to preview, so `ci.yml` smoke-tests a
  bump instead: the locked version installs, passes the signature audit, and
  runs `publish --no-template` with `GITHUB_ACTIONS` unset, which loads it,
  parses arguments, and validates the package manager before refusing to run
  outside Actions. It can't check that `--no-template` is still honored:
  `pkg-pr-new` reads it only after the refusal. Renovate pins it and automerges
  minor and patch bumps once CI passes, overriding the shared preset's manual
  review of `0.x` minors and `0.0.x` patches. That matches the old `npx` steps,
  which ran the latest version unreviewed, plus the smoke test and the preset's
  3-day `minimumReleaseAge`. Majors still need review; revisit if `pkg-pr-new`
  reaches 1.0. `--no-template`, which every consumer passed, is the default;
  `template: true` turns it off.
- `prune-package-json/` — composite action that deletes dev-phase fields
  (`devDependencies`, tool config blocks, etc.) and scripts from `package.json`
  before `npm publish`. Fields are pruned by a maintained default list limited
  to dev-stage fields, by design: the action runs before the release step, so
  anything release tooling still reads (`release`, `packageManager`, `volta`,
  `workspaces`, plus consumer-facing fields) stays off the list. Scripts are
  pruned by an allowlist of the lifecycle scripts npm may still run
  (deliberately excluding `prepare`, whose dominant use — `"prepare": "husky"` —
  is dev-phase). Inputs `prune`/`keep` extend either direction with shared
  dotted-path notation; delete wins on collision. Both default lists live in
  `defaults.js` and are mirrored in the README; `defaults.test.js` fails when
  the two disagree, and its header documents the README layout it parses.
- `semantic-release/` — composite action that runs semantic-release from a
  lockfile-pinned toolchain: `npm ci` into the action's own directory, then
  direct binary invocation (no npx, so pinned specs can't leak into git hooks
  via `npm_config_package`; the incident history is in its `README.md`). The
  locked set is semantic-release + conventionalcommits preset +
  `@semantic-release/exec`; extra plugins arrive via the `packages` input,
  pinned by the caller. Extras may only add packages: `verify-lock.js` then
  compares every `package-lock.json` path to the installed version and fails if
  one changed, even within its declared range. Git hooks are disabled during the
  release (`core.hooksPath=/dev/null` via `GIT_CONFIG_*`). Like `pkg-pr-new/`,
  it carries a `package.json`/`package-lock.json` — the lockfile is the action's
  payload (the version pins consumers delegate to this repo), not build tooling.
  `toolchain.test.js` gates lockfile updates: it dry-runs the pinned binary
  against a fixture git repo and asserts on the generated release notes
  themselves, because the known incompatibility mode (preset vs. internal
  writer) produces empty notes with exit code 0. Renovate bumps the toolchain in
  a single grouped PR (`renovate.json`) so that test always sees a coherent
  candidate set, and `release.yml` releases via `uses: ./semantic-release`, so
  this repo's own releases run the exact toolchain the tests validated.

## Conventions (patterns to follow when adding an action)

- Actions are `composite`. Keep logic inline in the `action.yml` `run:` block
  while it stays small, preferring `node -e` one-liners for JSON/number work
  over adding tool dependencies. When a script outgrows a one-liner, extract it
  to a file next to `action.yml` and invoke it via
  `node "$GITHUB_ACTION_PATH/<script>.js"` (see `prune-package-json/`).
- Extracted scripts carry a zero-dependency `node:test` suite
  (`<script>.test.js` alongside), discovered by `node --test` from the repo
  root. `ci.yml` runs it on PRs, and `release.yml` calls `ci.yml` before
  semantic-release, so a failing test blocks the release. (One exception to
  zero-dependency: `semantic-release/toolchain.test.js` exercises the installed
  toolchain, so CI runs `npm ci` in `semantic-release/` first — the suite skips
  itself when `node_modules` is absent.)
- The supported runtime is a release workflow on current LTS Node — these
  actions are tailored to release workflows, and releases typically run on
  current LTS. That's why CI tracks `lts/*` with no Node version matrix, and why
  scripts can assume modern Node APIs. The exception is `audit-signatures`,
  which consumers run in their CI matrices: it supports Node 22 and later on
  Linux, macOS, and Windows, and has its own matrix job.
- Pass inputs into a bash step via `env:` (uppercased, e.g. `ENTRY`), reference
  as `$ENTRY`; emit outputs to `$GITHUB_OUTPUT` and re-export through the
  top-level `outputs:` block. Start bash steps with `set -euo pipefail`.
- Each action gets its own `README.md` (Why / Usage / Inputs / Outputs); the
  root `README.md` is an index table — keep both in sync.
- Log with plain lines (`echo`/`console.log`), not `::notice::`/`::warning::`.
  The `::…::` workflow commands create page-level annotations that surface on
  the run summary above the step logs, so a routine per-step summary (what got
  pruned, the measured size) would eclipse the actual release step in a release
  run. Reserve `::error::` for genuine failures that should surface prominently
  and exit non-zero (see `bundle-size/extract.js` on no matching entry).
