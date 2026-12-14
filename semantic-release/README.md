<div align="center">

<img alt="" src="../.github/assets/semantic-release.webp" width="270" height="180" />

# semantic-release

[![semantic-release: conventional commits](https://img.shields.io/badge/semantic--release-conventionalcommits-e10079?logo=semantic-release)](https://github.com/semantic-release/semantic-release)

Runs [semantic-release](https://semantic-release.org/) with a locked, known-good
set of packages, so individual release workflows don't have to manage version
pins.

</div>

## Why

The [documented way](https://semantic-release.org/usage/running/) to run
semantic-release in CI is `npx`, and its goals are sound: install the toolchain
fresh at release time only, keep it out of `devDependencies`, and pin versions —
"Pinning semantic-release to an exact version makes your releases even more
deterministic." But the `npx` mechanism has bitten twice:

- **Unpinned, it silently breaks on upstream majors.**
  `npx --package semantic-release --package conventional-changelog-conventionalcommits semantic-release`
  worked until `conventional-changelog-conventionalcommits@10` shipped: its new
  `writerOpts` format doesn't match the `conventional-changelog-writer@8` that
  `semantic-release` pins internally, so the preset and writer fell out of sync
  and release notes came out empty — no error, just missing output.
- **Pinned, it leaks into git hooks.** `npx` exports its `--package` specs to
  child processes as `npm_config_package`, so every process semantic-release
  spawns inherits them — including git hooks fired by `git push`. A hook that
  runs `npx` in no-install mode (e.g. husky's common `npx --no -- commitlint`)
  picks up the leaked _ranged_ specs, which `npx` always re-resolves against the
  registry, and `--no` turns that scheduled install into a hard failure. Bare
  (unpinned) names don't trigger it — the failure appears exactly when you add
  the pins.

This action implements the spirit of the recommendation without `npx`: the
toolchain lives in this directory's `package.json` + `package-lock.json`,
installed with `npm ci` into the action's own path at release time, and the CLI
binary is invoked directly.

## Usage

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0

- uses: actions/setup-node@v7
  with:
    node-version: lts/*

# build / test / lint

- name: Release
  uses: igordanchenko/actions/semantic-release@v1
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

Environment variables set on the step propagate into the action, so provide
whatever semantic-release's authentication needs — such as `GITHUB_TOKEN` — in
`env`.

The locked set is `semantic-release`,
`conventional-changelog-conventionalcommits`, and `@semantic-release/exec`.
Plugins beyond that are installed through `packages` and listed in your release
config as usual. Pin each to at least a major version; the action can only vouch
for its own lockfile:

```yaml
- name: Release
  uses: igordanchenko/actions/semantic-release@v1
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  with:
    packages: semantic-release-slack-bot@4
```

`packages` add to the locked set; they can't replace it. A spec that would swap
out a locked package, such as a different `semantic-release` or preset version,
fails the install step.

`packages` are installed from the action's own directory, so an `.npmrc` in your
repository doesn't apply to them. For a plugin from a private registry,
configure the registry at user level instead, for example with
`actions/setup-node`'s `registry-url` and `scope` inputs, and pass the token as
`NODE_AUTH_TOKEN` in the step's `env`.

## Inputs

| Input               | Default | Description                                                       |
| ------------------- | ------- | ----------------------------------------------------------------- |
| `packages`          | —       | Extra packages to install alongside the locked set (npm specs)    |
| `args`              | —       | Extra CLI arguments passed to semantic-release (e.g. `--dry-run`) |
| `working-directory` | `.`     | Directory to release from                                         |

`args` is split on whitespace as-is: quotes aren't interpreted and wildcards
aren't expanded, so `--branches release/*` reaches semantic-release unchanged
but a value can't contain spaces. Anything more involved belongs in your
semantic-release config.

## Outputs

None.

## Notes

Git hooks are disabled while the release runs (`HUSKY=0`, plus
`core.hooksPath=/dev/null` via `GIT_CONFIG_*` environment variables, which
covers every hook manager uniformly). The setting is appended after any
`GIT_CONFIG_*` entries your workflow already sets, such as commit signing, so
those stay in effect. This is independent of the `npx` leak above:
semantic-release pushes a tag — and a release commit, if the caller adds
`@semantic-release/git` — and in CI those hooks are installed, so the release
commit fires the caller's commit hooks (such as `pre-commit` and `commit-msg`)
and the push fires `pre-push` hooks. Hooks guard local development; by the time
a release job runs, CI has already validated the commits, so re-running them
here only redoes that work or fails the release outright.

Disabling hooks also disables Git LFS's `pre-push` hook, which is what uploads
LFS objects. A release commit that adds LFS-tracked files, for example build
output committed by `@semantic-release/git`, would push pointer files without
their content, so that setup isn't supported.

The action assumes a current LTS Node on `PATH` (run `actions/setup-node` first)
and a full-history checkout (`fetch-depth: 0`), which semantic-release needs to
analyze commits.

"It installs" proves nothing here — the incompatibility above produced empty
release notes with exit code 0. So the lockfile is gated on generated output:
`toolchain.test.js` dry-runs the pinned `semantic-release` binary against a
throwaway git repo holding a `fix:`, a `feat:`, and a breaking change, then
asserts that the computed next version is correct and that the release notes
contain the expected sections and commit subjects — the exact seam that broke.
Renovate updates the whole locked set in a single grouped PR, so the test always
evaluates a coherent candidate set rather than packages bumped in isolation, and
this repo's own releases run through the action itself, so every version is
released by the toolchain it ships.

The locked set needs no install scripts, so `npm ci` runs with
`--strict-allow-scripts`: a toolchain bump that introduces one — the classic
compromised-package signature — fails the install loudly instead of executing
it. On npm without the flag (< 11.16) it degrades to an "Unknown cli config"
warning, and install scripts run as usual. Caller-supplied `packages` are
installed without this restriction — pinning and vetting those remains the
caller's job.

After `npm ci`, the action runs `npm audit signatures` on the locked set,
through [audit-signatures](../audit-signatures) from the same release of this
repository, which works around bad copies cached by the registry's CDN. The
lockfile's integrity hashes already pin tarball contents; this additionally
verifies the registry's signatures over those tarballs and the provenance
attestations that semantic-release and its plugins publish. It runs before the
`packages` install — those are installed `--no-save`, so they're absent from the
lockfile the audit reads, and vouching for them is the caller's job anyway. The
audit relies on the npm registry's signing keys, so mirror registries aren't
supported: a runner configured to install from one fails at this step.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
