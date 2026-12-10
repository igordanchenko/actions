<div align="center">

<img alt="" src="../.github/assets/prune-package-json.webp" width="180" height="180" />

# prune-package-json

[![semantic-release: conventional commits](https://img.shields.io/badge/semantic--release-conventionalcommits-e10079?logo=semantic-release)](https://github.com/semantic-release/semantic-release)

Deletes dev-phase fields and scripts from `package.json` before publishing to
npm, so the published manifest carries only what consumers need.

</div>

## Why

A typical `package.json` accumulates entries that only matter during
development: `scripts`, `devDependencies`, tool config blocks (`prettier`,
`lint-staged`, `size-limit`, …), dev environment requirements like `devEngines`.
None of them belong in the published artifact. Pruning them per-repo means
maintaining the same delete list in every project, so the list inevitably stays
minimal and drifts.

This action centralizes the list. Deleting a field that doesn't exist is a
no-op, so the defaults can be liberal: each project ignores the entries it
doesn't have, and extending the list here extends it everywhere at once.

The list is deliberately limited to dev-stage fields. This step runs before the
release, so any field the release tooling still reads — semantic-release's
config, package manager pins, workspace definitions — stays, even when it looks
like dev-only metadata. See [What stays](#what-stays).

## Usage

Add a step to your release workflow, after the build and before publishing:

```yaml
- name: Prune package.json
  uses: igordanchenko/actions/prune-package-json@v1
```

To adjust the defaults, list extra paths to delete in `prune` and paths to spare
in `keep` (see [Inputs](#inputs)):

```yaml
- name: Prune package.json
  uses: igordanchenko/actions/prune-package-json@v1
  with:
    prune: scripts.postinstall mocha
    keep: scripts.prepare browserslist
```

## Requirements

The action needs `node` on `PATH` — a given in any workflow that publishes to
npm, since GitHub-hosted runner images bundle Node.js and release workflows run
`actions/setup-node` anyway. No package manager is required: the action edits
`package.json` directly, so it works the same under npm, pnpm, or yarn.

## What gets deleted

### Fields

The default list covers:

- **Dev dependencies and requirements** — `devDependencies`, `devEngines`
- **Dev tool config** — `eslintConfig`, `eslintIgnore`, `prettier`, `stylelint`,
  `xo`, `standard`, `jest`, `ava`, `nyc`, `tsd`, `babel`, `browserslist`,
  `size-limit`, `husky`, `lint-staged`, `nano-staged`, `simple-git-hooks`,
  `pre-commit`, `commitlint`
- **Install-time dependency controls** — `overrides`, `resolutions`, `pnpm`

### What stays

Only dev-stage fields are on the default list: fields nothing after this step
depends on. Everything else stays:

- Fields npm or consumers read — `files`, `publishConfig`, `engines`, `exports`,
  `sideEffects`, and the like.
- Fields the release step still reads, even though consumers never do. The
  release runs after this action, so pruning them would change how it behaves:
  - `release` — semantic-release's config. Without it, semantic-release falls
    back to its default preset, plugins, and branches without any error.
  - `packageManager` and `volta` — Corepack and Volta read these pins on every
    `yarn`, `pnpm`, `node`, or `npm` call, so pruning them can switch the
    publish to a different tool version (a Yarn 4 project falls back to Yarn 1).
  - `workspaces` — read by `npm publish --workspaces` from the root.

You can still drop one of these with `prune`, but only when nothing after this
step depends on it.

### Scripts

Scripts are pruned by allowlist rather than wholesale: every script is deleted
except the ones npm may still run after this step, either during `npm publish`
(`prepublishOnly`, `prepack`, `postpack`, `publish`, `postpublish`) or on the
consumer's machine at install time (`preinstall`, `install`, `postinstall`). If
nothing survives, the empty `scripts` object is removed too.

The allowlist goes by script name only and doesn't look at what a script runs.
If a surviving script calls another one, as in `"prepack": "npm run build"`, the
called script is still deleted and the publish fails with
`Missing script: "build"`. Spare it with `keep: scripts.build`, along with any
scripts it calls in turn and any `prebuild`/`postbuild` hooks it relies on.

`prepare` is deliberately not on the allowlist. Its dominant use
(`"prepare": "husky"`) is dev-phase, and consumers installing from the registry
never run it. Since pruning happens before `npm publish`, a pruned `prepare`
won't fire during the publish either — exactly right for husky, but a package
that builds via `prepare` must spare it with `keep: scripts.prepare`.

The version scripts (`preversion`, `version`, `postversion`) and `prepublish`
are pruned on purpose too. Version scripts are usually written for releasing by
hand, running tests, builds, or `git push`. semantic-release runs `npm version`
after this step, so keeping them would repeat that work or push mid-release, or
fail on the scripts they call, which are already pruned. `prepublish` is the
legacy build hook: npm no longer runs it on publish, and under `pnpm publish`
the typical `"prepublish": "npm run build"` would fail once `build` is pruned.
If you need one of them, for example a `version` script that syncs an embedded
version string, spare it with `keep: scripts.version`.

The allowlisted scripts stay in the published manifest even when they only
matter at publish time — a little dead weight, in exchange for never breaking a
publish-time build. If one of them does dev-phase work (e.g.
`"postinstall": "patch-package"`), force-delete it with
`prune: scripts.postinstall`.

## Inputs

| Input               | Default | Description                                |
| ------------------- | ------- | ------------------------------------------ |
| `prune`             |         | Extra paths to delete beyond the defaults  |
| `keep`              |         | Paths to spare from the default prune list |
| `working-directory` | `.`     | Directory containing the `package.json`    |

`prune` and `keep` take space- or comma-separated paths in the same dotted
notation:

- A plain field name targets a top-level field (e.g. `nyc`), and a dotted path
  targets a nested one (e.g. `scripts.postinstall`).
- Everything after `scripts.` is the script name, so dotted script names work
  as-is (`scripts.test.unit`).
- `keep: scripts` (undotted) leaves all scripts untouched.
- A dotted `keep` path into a default field spares only that part:
  `keep: pnpm.patchedDependencies` prunes the rest of `pnpm`. A field with
  nothing left to keep is deleted whole.
- Paths address object fields only. Array elements aren't addressable, so
  `files.0` is a no-op, like any path that doesn't exist.
- Spaces and commas always separate paths, and outside `scripts.` every dot
  separates keys. So a name containing a space or comma, or a non-script key
  containing a dot (such as a `pnpm.overrides` entry for `foo@1.2.3`), can't be
  addressed.
- When the same path appears in both inputs, delete wins.

## Outputs

None — the step logs what was deleted.

## Notes

The pruned manifest is a working-tree edit meant only for the tarball — don't
commit it back to your repository.

Watch for `@semantic-release/git` in particular: its default `assets` include
`package.json`, so with this action running first, the release commit would
record the pruned manifest. Set `assets` explicitly and leave `package.json`
out, for example:

```json
["@semantic-release/git", { "assets": ["CHANGELOG.md"] }]
```

If you also run [`bundle-size`](../bundle-size), let it record the size before
this step: pruning deletes `devDependencies` and the `size-limit` config it
needs to measure the bundle.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
