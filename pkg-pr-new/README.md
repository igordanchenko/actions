<div align="center">

<img alt="" src="../.github/assets/pkg-pr-new.webp" width="180" height="180" />

# pkg-pr-new

[![semantic-release: conventional commits](https://img.shields.io/badge/semantic--release-conventionalcommits-e10079?logo=semantic-release)](https://github.com/semantic-release/semantic-release)

Publishes [pkg.pr.new](https://github.com/stackblitz-labs/pkg.pr.new) preview
packages with a `pkg-pr-new` version pinned in this action's lockfile.

</div>

## Why

The usual way to publish previews is `npx --yes -- pkg-pr-new publish` with no
version. Each run downloads whatever version is newest on npm, and Renovate
can't see or pin it because its managers don't parse `run:` steps. A bad or
compromised release would run immediately in every pull request's CI, with the
job's token, and nothing in the repository would change to show it.

Pinning it as a `devDependency` doesn't fit either: `pkg-pr-new` only works
inside GitHub Actions, so it would be a dependency that nobody can run locally,
installed on every developer's machine for nothing.

This action keeps the version in one place instead: `pkg-pr-new` is pinned in
this directory's `package.json` + `package-lock.json`, installed with `npm ci`
into the action's own path, and its binary is invoked directly rather than
through `npx` (for the reasons in
[`semantic-release/README.md`](../semantic-release/README.md#why)). Renovate
bumps the pin here, and consumers pick it up through their regular
`igordanchenko/actions` updates.

## Requirements

- The [pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) is installed
  on the repository. `pkg-pr-new` authenticates through it and the Actions
  environment, so the action takes no token.
- `actions/checkout`, `actions/setup-node`, and your build step run before this
  action.
- If you use [`prune-package-json`](../prune-package-json), it runs before this
  action, so previews match what `npm publish` would ship.

## Usage

```yaml
- uses: actions/checkout@v7

- uses: actions/setup-node@v7
  with:
    node-version: lts/*

- run: npm ci

- run: npm run build

- name: Publish preview
  uses: igordanchenko/actions/pkg-pr-new@v1
```

## Inputs

| Input               | Default | Description                                        |
| ------------------- | ------- | -------------------------------------------------- |
| `template`          | `false` | Let `pkg-pr-new` generate StackBlitz templates     |
| `args`              | —       | Extra CLI arguments passed to `pkg-pr-new publish` |
| `working-directory` | `.`     | Directory to publish from                          |

`args` is split on whitespace as-is: quotes aren't interpreted and wildcards
aren't expanded, so `./packages/*` reaches `pkg-pr-new` unchanged but a value
can't contain spaces.

By default the action passes `--no-template`, so `pkg-pr-new` publishes the
packages without generating StackBlitz templates. Set `template: true` to drop
the flag: `pkg-pr-new` then generates its default template, or templates from
the directories you pass as `--template` patterns in `args`.

```yaml
- name: Publish preview
  uses: igordanchenko/actions/pkg-pr-new@v1
  with:
    template: true
    args: --template ./examples/*
```

## Outputs

None.

## Notes

`pkg-pr-new` needs no install scripts, so `npm ci` runs with
`--strict-allow-scripts`: a bump that introduces one fails the install instead
of executing it. After the install, `npm audit signatures` verifies the npm
registry's signature over the locked tarball. It runs through
[audit-signatures](../audit-signatures) from the same release of this
repository, which works around bad copies cached by the registry's CDN.
`pkg-pr-new` publishes no provenance attestations, so the check covers
signatures only. It relies on the npm registry's signing keys, so mirror
registries aren't supported.

`pkg-pr-new` prints its own `::notice::` annotation with debug info; that comes
from the tool, not from this action.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
