<div align="center">

<img alt="" src=".github/assets/actions.webp" width="180" height="180" />

# actions

[![semantic-release: conventional commits](https://img.shields.io/badge/semantic--release-conventionalcommits-e10079?logo=semantic-release)](https://github.com/semantic-release/semantic-release)

Reusable GitHub actions.

</div>

| Action                                     | Description                                                       |
| ------------------------------------------ | ----------------------------------------------------------------- |
| [audit-signatures](./audit-signatures)     | Run `npm audit signatures`, working around bad CDN-cached copies  |
| [bundle-size](./bundle-size)               | Record the bundle size in `package.json` for a shields.io badge   |
| [pkg-pr-new](./pkg-pr-new)                 | Publish pkg.pr.new previews with a lockfile-pinned `pkg-pr-new`   |
| [prune-package-json](./prune-package-json) | Delete dev-phase fields from `package.json` before npm publishing |
| [semantic-release](./semantic-release)     | Run `semantic-release` with a locked, known-good set of packages  |
