<div align="center">

<img alt="" src="../.github/assets/audit-signatures.webp" width="180" height="180" />

# audit-signatures

[![semantic-release: conventional commits](https://img.shields.io/badge/semantic--release-conventionalcommits-e10079?logo=semantic-release)](https://github.com/semantic-release/semantic-release)

Runs `npm audit signatures`, and when the npm registry's CDN serves a bad copy
of an attestations document, verifies against the registry's other hostnames
instead.

</div>

## Why

`npm audit signatures` fetches each package's attestations from
`https://registry.npmjs.org/-/npm/v1/attestations/<name>@<version>`. Those
documents are served through a CDN with
`cache-control: public, max-age=31557600`, so a CDN location that caches a bad
copy keeps serving it for up to a year. Two kinds of bad copy fail CI jobs:

- **An incomplete document.** npm adds the publish attestation to a version's
  document after publishing, sometimes hours later. A copy cached before then
  has only the provenance attestation. npm 10 fails on it with
  `EMISSINGSIGNATUREKEY ... has attestations but no corresponding public key(s) can be found`.
  npm 11 and later accept it, but then verify only the provenance attestation.
- **A plain-text `OK` body.** Every npm version fails on it with
  `FETCH_ERROR invalid json response body at .../-/npm/v1/attestations/...`.

Which copy a job gets depends on the CDN location its runner reaches, so the
same lockfile passes on some runners and fails on others. Neither a query string
nor `Cache-Control: no-cache` gets past the cached copy, and requests from one
runner keep reaching the same location, so retrying the command gets the same
copy. Re-running the job sometimes helps, by landing on another runner, but not
when the bad copy is cached at many locations. See
[npm/cli#10300](https://github.com/npm/cli/issues/10300) and
[npm/cli#10368](https://github.com/npm/cli/issues/10368).

The same registry also answers at `registry.npmjs.com` and
`registry.yarnpkg.com`, which are usually served uncached and return the
complete document.

## How it works

1. Run `npm audit signatures`. When it passes, which is most runs, that's all.
2. When it fails, look at the error. Only the two failures above continue to the
   next step. Any other failure, such as an invalid or missing signature, an
   integrity mismatch, or an attestation signed by a key npm doesn't know, fails
   the step as is. npm reports an attestation signed by an unknown or rotated
   key with the same message as an incomplete document, so for that message the
   action reads the document npm received from npm's cache, and continues only
   if it really has no key-signed attestation. When npm reports an invalid
   attestation, the step fails too, but for a package from one of npm's own
   hostnames the action first fetches its document and logs its CDN headers, the
   same record as in the next step, in case the copy npm verified was a bad one
   of another kind.
3. Fetch the bad document again from the runner and log the CDN headers
   (`cf-ray`, `cf-cache-status`, `age`, `last-modified`, `content-type`) and
   what the body contains, as a record of the bad copy.
4. Fall back to `registry.npmjs.com`, then to `registry.yarnpkg.com`. npm
   verifies the registry's signing keys through Sigstore's TUF repository only
   for `registry.npmjs.org`; for other hostnames it trusts the registry's own
   `/-/npm/v1/keys` endpoint. So every key npm used against a fallback hostname,
   read from npm's cache after the audit, must be one of the keys npm verified
   through TUF during the first attempt, with the same key bytes and no later
   expiry. If not, the step fails even though the audit passed. A hostname whose
   keys endpoint already serves other keys beforehand is skipped.
5. Fail when every hostname serves a bad copy.

The fallback changes only where the documents come from. The audit against a
fallback hostname verifies every signature and attestation in full, with keys
that match the TUF-verified ones.

Each attempt uses a fresh npm cache in the runner's temp directory, so the
documents and keys the action reads from npm's cache come from that attempt
alone. A bad document npm fetched once stays fresh in its cache for a year, so
keeping the audit out of the workflow's npm cache also stops
`actions/setup-node`'s cache from saving a bad copy and restoring it in later
runs.

Before each attempt, the action audits a single package, `proc-log@5.0.0`, with
that attempt's fresh cache. This works around a race that makes npm report an
invalid attestation for a random package now and then, mostly on npm 10
([sigstore/sigstore-js#1752](https://github.com/sigstore/sigstore-js/issues/1752)).
npm 10 starts a fresh cache with an outdated copy of Sigstore's trusted root, so
the first attestation checks, up to 20 at once, each download the current one
and overwrite the cached file while the others read it. A check that reads it
half-written fails. Auditing one package first runs one check, which leaves the
current trusted root in the cache, so the real audit has nothing to download.
The package is only listed in a temporary `node_modules`, not installed, and its
output isn't logged, since it may include the registry's URL. If it fails, the
action logs it and audits as before.

## Requirements

- The project is installed (`npm ci`) before this action.
- The configured registry is `https://registry.npmjs.org/`. With any other
  registry, such as a mirror, the action runs the audit once and reports the
  result as is, with no fallback. That registry's URL may hold a token, as in
  `https://token@host/` or a path like Gemfury's
  `https://npm-proxy.fury.io/<token>/<user>/`, so the action's own log messages,
  job summary, and output never include it. npm's output, which the action
  passes through to the log as is, may include it, as plain
  `npm audit signatures` would.
- Public packages only, for the fallback. npm sends a
  `//registry.npmjs.org/:_authToken` only to `registry.npmjs.org`, so private
  packages fail on the fallback hostnames with an authorization error, which the
  action reports as a real failure. Projects with private packages still get the
  regular audit against `registry.npmjs.org`.
- `node` and `npm` on `PATH`, from `actions/setup-node`. Unlike the other
  actions in this repository, this one is meant for every job that runs the
  audit, including CI matrix jobs on older Node versions: it supports Node 22
  (npm 10) and later, on Linux, macOS, and Windows runners.

## Usage

Replace `run: npm audit signatures` with the action:

```yaml
- uses: actions/checkout@v7

- uses: actions/setup-node@v7
  with:
    node-version: lts/*

- run: npm ci

- name: Audit signatures
  uses: igordanchenko/actions/audit-signatures@v1
```

## Inputs

| Input               | Default | Description                               |
| ------------------- | ------- | ----------------------------------------- |
| `working-directory` | `.`     | Directory containing the project to audit |

## Outputs

| Output     | Description                                                            |
| ---------- | ---------------------------------------------------------------------- |
| `registry` | The registry that verified the signatures; empty when the audit failed |

`registry` is `https://registry.npmjs.org/`, unless the action fell back to
another hostname. It's also empty when another registry is configured.

## Notes

When the first attempt doesn't simply pass, the action adds a table of its
attempts to the job summary, so a run that recovered still shows that the CDN
served a bad copy. For each bad copy, and for the first package with an invalid
attestation, the table names the package npm failed on and the CDN location that
served it, such as `(PDX)`. npm stops at the first document it can't use, so
other packages may have bad copies too. The log has the full CDN headers.

npm writes its debug logs to a directory next to the temporary caches, which is
kept, so the "complete log" path npm prints on a failure still exists for the
rest of the job.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
