// Checks what the action relies on but the unit tests can only imitate, on every Node version and OS CI tests:
// - `readCached` still reads npm's HTTP cache, which is npm's internal format, not a public API. If a new npm changed
//   it, the action would quietly stop recovering (it couldn't confirm a bad copy or check a fallback's keys).
// - The warm-up audit still verifies an attestation, which is what makes npm fetch Sigstore's trusted root. Otherwise
//   npm 10's race would be back, and the action would only log it.
//
// Usage: node smoke.js <installed project dir>
// Runs a real `npm audit signatures` against a registry hostname other than registry.npmjs.org (npm stores those
// hostnames' keys in its HTTP cache, while registry.npmjs.org's come through TUF), then reads back the keys and every
// attestations document npm verified. Then runs the warm-up audit with a fresh cache.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { attestationsUrl, classify, readCached, runNpm, runWarmUp } = require("./audit.js");

// these hostnames can serve the same bad cached copies the action works around, so a second one is tried
const REGISTRIES = ["https://registry.npmjs.com/", "https://registry.yarnpkg.com/"];

class Failure extends Error {}

// every installed copy, as `npm audit signatures` counts them: a version installed at two paths counts twice
function installedSpecs(dir) {
  const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
  const specs = [];
  for (const [location, entry] of Object.entries(lock.packages ?? {})) {
    if (location && entry.version && !entry.link) {
      specs.push(`${entry.name ?? location.split("node_modules/").pop()}@${entry.version}`);
    }
  }
  return specs;
}

// Audits `dir` against `registry` and reads npm's cache back. Returns a summary, or null when the registry served a bad
// copy of an attestations document, which says nothing about the cache format. Any other npm failure, such as a network
// error, is retried on the next hostname (`last` is false) or fails the test.
function check(dir, registry, cache, last) {
  const npm = runNpm(
    ["audit", "signatures", `--cache=${cache}`, `--registry=${registry}`, "--no-update-notifier", "--color=false"],
    dir,
  );
  const output = `${npm.stdout}${npm.stderr}`;
  console.log(output.trimEnd());
  if (npm.status !== 0) {
    if (classify(output)) {
      console.log(`audit-signatures smoke test: ${registry} served a bad attestations document`);
      return null;
    }
    if (last) {
      throw new Failure(`npm audit signatures exited ${npm.status}`);
    }
    console.log(`audit-signatures smoke test: npm audit signatures exited ${npm.status}; trying the next hostname`);
    return null;
  }

  const verified = Number(output.match(/^(\d+) packages? ha(?:s|ve) verified attestations?$/m)?.[1] ?? 0);
  if (verified === 0) {
    throw new Failure("npm verified no attestations, so there's nothing to read back; audit an attested project");
  }

  const keys = readCached(cache, `${registry}-/npm/v1/keys`);
  const keyCount = keys && JSON.parse(keys).keys?.length;
  if (!keyCount) {
    throw new Failure("couldn't read the keys npm used from its cache");
  }

  // an incomplete copy npm 11 accepted still counts: reading it back is what shows the format works
  let read = 0;
  for (const spec of installedSpecs(dir)) {
    const body = readCached(cache, attestationsUrl(registry, spec));
    const document = body && JSON.parse(body);
    if (Array.isArray(document?.attestations) && document.attestations.length > 0) {
      read++;
    }
  }
  if (read !== verified) {
    throw new Failure(`read ${read} attestations documents back from npm's cache, but npm verified ${verified}`);
  }
  return `read ${keyCount} keys and ${read} attestations documents from npm's cache (${registry})`;
}

function checkWarmUp(base) {
  const { status, output } = runWarmUp(
    runNpm,
    path.join(base, "warm-up"),
    path.join(base, "cache-warm-up"),
    path.join(base, "logs"),
    null,
  );
  console.log(output.trimEnd());
  if (status !== 0) {
    throw new Failure(`the warm-up audit exited ${status}`);
  }
  if (!/^1 package has a verified attestation$/m.test(output)) {
    throw new Failure("the warm-up audit verified no attestation, so npm didn't fetch Sigstore's trusted root");
  }
  return "the warm-up audit verified an attestation";
}

const dir = path.resolve(process.argv[2] ?? ".");
const base = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "audit-signatures-smoke-"));

try {
  let summary = null;
  for (const [i, registry] of REGISTRIES.entries()) {
    // a fresh cache per hostname, so nothing from the first attempt is read back in the second
    summary = check(dir, registry, path.join(base, `cache-${i + 1}`), i === REGISTRIES.length - 1);
    if (summary) {
      break;
    }
  }
  // the other matrix jobs still check the format, so a CDN fault here doesn't fail the required check
  console.log(`audit-signatures smoke test: ${summary ?? "skipped, since every hostname served a bad copy"}`);
  console.log(`audit-signatures smoke test: ${checkWarmUp(base)}`);
} catch (error) {
  if (!(error instanceof Failure)) {
    throw error;
  }
  console.error(`::error::audit-signatures smoke test: ${error.message}`);
  process.exitCode = 1;
} finally {
  // as in audit.js: on Windows an antivirus or indexing scan can briefly hold the fresh cache files
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.log(`audit-signatures smoke test: couldn't remove ${base} (${error.code ?? error.message})`);
  }
}
