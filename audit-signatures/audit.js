const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The registry npm uses by default, served through a CDN that can hold a bad copy of an attestations document for up
// to a year (`cache-control: public, max-age=31557600`): either an incomplete one cached before npm added the publish
// attestation, or a plain-text "OK" body.
const NPM_REGISTRY = "https://registry.npmjs.org/";

// Other hostnames for the same registry, tried in order once registry.npmjs.org fails. They're usually served
// uncached, though both have been seen serving a cached copy of some documents too.
const FALLBACK_REGISTRIES = ["https://registry.npmjs.com/", "https://registry.yarnpkg.com/"];

// npm fetches the registry's signing keys through Sigstore's TUF repository, which verifies them, and keeps the result
// here. It exists only for registry.npmjs.org: for any other hostname npm uses the registry's own keys endpoint
// unverified, so the keys npm used against a fallback hostname are checked against this file.
const TUF_KEYS_FILE = path.join("_tuf", "tuf-repo-cdn.sigstore.dev", "targets", "registry.npmjs.org%2Fkeys.json");

const ATTESTATIONS_PATH = "-/npm/v1/attestations/";
const KEYS_PATH = "-/npm/v1/keys";

// Recognizes npm's messages for the two failures a bad cached attestations document causes, and nothing else. Every
// other failure, such as an invalid or missing signature or an integrity mismatch, is reported as is, without a fallback.
function classify(output) {
  // pacote throws this when no attestation in the document is signed by a key the registry lists. A document cached
  // before npm added the publish attestation has no key-signed attestation at all, but an attestation signed only by
  // an unknown or rotated key produces the same message, so `isIncomplete` tells them apart from the document itself.
  const incomplete = output.match(
    /^npm (?:error|ERR!) (\S+@\S+) has attestations but no corresponding public key\(s\) can be found$/m,
  );
  if (incomplete) {
    return { kind: "incomplete", spec: incomplete[1] };
  }

  // the response wasn't JSON at all, e.g. a cached plain-text "OK"
  const invalid = output.match(
    /invalid json response body at (https?:\/\/\S+?\/-\/npm\/v1\/attestations\/\S+) reason:/,
  );
  if (invalid) {
    return { kind: "invalid-body", url: invalid[1] };
  }

  return null;
}

// The packages npm lists under "1 package has an invalid attestation:" (or "N packages have invalid attestations:"),
// as `<spec> (<registry>)` lines. That's a real failure, which may mean tampering, but the CDN copy npm verified is
// still worth a record, in case it's a bad copy of another kind. Only npm's own hostnames are kept: the CDN problem is
// theirs, and another registry's URL, which npm prints as configured, may hold credentials.
function invalidAttestations(output) {
  const list = output.match(
    /^\d+ packages? ha(?:s an invalid attestation|ve invalid attestations):\r?\n(?:\r?\n)?((?:\S+@\S+ \(https?:\/\/\S+\)(?:\r?\n|$))+)/m,
  );
  const npmRegistries = [NPM_REGISTRY, ...FALLBACK_REGISTRIES];
  return [...(list?.[1] ?? "").matchAll(/^(\S+@\S+) \((https?:\/\/\S+)\)\r?$/gm)]
    .map(([, spec, registry]) => ({ spec, registry: normalizeRegistry(registry) }))
    .filter(({ registry }) => npmRegistries.includes(registry))
    .map(({ spec, registry }) => ({ spec, url: attestationsUrl(registry, spec) }));
}

// Whether an attestations document is one cached before npm added the publish attestation: it has attestations, and
// none of them is signed with a key (the publish attestation is the only key-signed one; provenance is keyless).
function isIncomplete(document) {
  const attestations = document?.attestations;
  return (
    Array.isArray(attestations) &&
    attestations.length > 0 &&
    attestations.every((a) => !a?.bundle?.dsseEnvelope?.signatures?.[0]?.keyid)
  );
}

// A registry URL the way npm uses it: normalized, and ending in a slash, which npm adds before appending a path like
// `-/npm/v1/attestations/`, so `https://registry.npmjs.org` and `https://host/npm` (no slash) match npm's requests.
function normalizeRegistry(url) {
  try {
    const { href } = new URL(url);
    return href.endsWith("/") ? href : `${href}/`;
  } catch {
    return url;
  }
}

// The attestations URL npm requests for a name@version: a scoped name's slash is encoded as %2f, which the CDN caches
// separately from a literal slash.
function attestationsUrl(registry, spec) {
  return registry + ATTESTATIONS_PATH + spec.replace("/", "%2f");
}

// The package spec an attestations URL is for, such as `@scope/name@1.2.3`.
function specFromUrl(url) {
  const at = url.indexOf(ATTESTATIONS_PATH);
  return at === -1 ? null : decodeURIComponent(url.slice(at + ATTESTATIONS_PATH.length));
}

// Reads the body npm stored for `url` in its HTTP cache (`<cache>/_cacache`, the cacache format: an index bucket named
// after the SHA-256 of the request key, holding JSON entries that point to content by integrity). Returns null when
// there's no entry. Reading what npm itself received matters: a request made here may reach a different CDN location
// and get a different copy.
function readCached(cache, url) {
  const root = path.join(cache, "_cacache");
  const key = `make-fetch-happen:request-cache:${url}`;
  const segments = (hex) => [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)];

  let lines;
  try {
    const hash = crypto.createHash("sha256").update(key).digest("hex");
    lines = fs.readFileSync(path.join(root, "index-v5", ...segments(hash)), "utf8").split("\n");
  } catch {
    return null;
  }

  // each line is "<sha1 of the JSON>\t<JSON>"; the last valid entry for the key wins, and one without integrity marks
  // the entry deleted
  let entry = null;
  for (const line of lines) {
    const tab = line.indexOf("\t");
    const json = line.slice(tab + 1);
    if (tab === -1 || crypto.createHash("sha1").update(json).digest("hex") !== line.slice(0, tab)) {
      continue;
    }
    try {
      const parsed = JSON.parse(json);
      if (parsed.key === key) {
        entry = parsed;
      }
    } catch {
      // a corrupt line is skipped, as cacache does
    }
  }
  if (!entry?.integrity) {
    return null;
  }

  const [algorithm, digest] = entry.integrity.split(/\s+/)[0].split(/-(.*)/s);
  try {
    const hex = Buffer.from(digest, "base64").toString("hex");
    return fs.readFileSync(path.join(root, "content-v2", algorithm, ...segments(hex)));
  } catch {
    return null;
  }
}

function readCachedJson(cache, url) {
  const body = readCached(cache, url);
  if (body === null) {
    return null;
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

// Returns why `apiKeys` (the body of a registry's /-/npm/v1/keys) can't be trusted, or null when every key it lists is
// one of the TUF-verified keys in `tufKeys`, with the same key bytes and an expiry no later than the verified one.
function checkKeys(tufKeys, apiKeys) {
  const trusted = Array.isArray(tufKeys?.keys) ? tufKeys.keys : [];
  const served = Array.isArray(apiKeys?.keys) ? apiKeys.keys : [];
  if (trusted.length === 0) {
    return "the TUF-verified key list is empty";
  }
  if (served.length === 0) {
    return "the registry returned no keys";
  }

  for (const key of served) {
    const matches = trusted.filter((t) => t.keyId === key.keyid && t.publicKey?.rawBytes === key.key);
    if (matches.length === 0) {
      return `key ${key.keyid} is not in the TUF-verified key list`;
    }
    // npm treats a key as valid until `expires`, so a served key may expire earlier than the verified one but not later
    const expiryOk = matches.some((t) => {
      const end = t.publicKey?.validFor?.end;
      return !end || (key.expires != null && Date.parse(key.expires) <= Date.parse(end));
    });
    if (!expiryOk) {
      return `key ${key.keyid} expires later than the TUF-verified key (${key.expires ?? "never"})`;
    }
  }
  return null;
}

// One line describing a fetched attestations document: what a bad cached copy looks like and where it came from.
async function describeResponse(response) {
  const header = (name) => response.headers.get(name) ?? "-";
  const body = await response.text();

  let content;
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    content = `not JSON (${body.length} bytes: ${JSON.stringify(body.slice(0, 20))})`;
  }
  if (json !== undefined) {
    const types = Array.isArray(json?.attestations)
      ? json.attestations.map((a) => String(a?.predicateType).split("/").slice(-2).join("/"))
      : null;
    content = types === null ? "JSON without an attestations list" : types.join(", ") || "no attestations";
  }

  return [
    `HTTP ${response.status}`,
    `cf-ray ${header("cf-ray")}`,
    `cf-cache-status ${header("cf-cache-status")}`,
    `age ${header("age")}`,
    `last-modified ${header("last-modified")}`,
    `content-type ${header("content-type")}`,
    content,
  ].join(" | ");
}

// Runs npm and returns its exit status and output, with stdout kept apart for commands whose output is a value.
function runNpm(args, cwd) {
  const options = { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
  // npm is a .cmd shim on Windows, which only a shell can start. Every argument is generated here (fixed flags, URLs,
  // and a temp path), so quoting each one is enough. The command name stays unquoted: started as "npm", cmd.exe
  // resolves the shim's own location (%~dp0) against the working directory, and the shim then looks for npm in the
  // project's node_modules.
  const { status, stdout, stderr, error } =
    process.platform === "win32"
      ? spawnSync(["npm", ...args.map((arg) => `"${arg}"`)].join(" "), { ...options, shell: true })
      : spawnSync("npm", args, options);
  if (error) {
    throw error;
  }
  return { status: status ?? 1, stdout: stdout ?? "", stderr: stderr ?? "" };
}

// The warm-up package needs attestations (otherwise npm never fetches the trusted root), a small packument, and a
// version over a year old, so no CDN location can still hold an incomplete attestations document. proc-log is the npm
// CLI team's own, and npm 10 bundles it.
const WARM_UP_PACKAGE = { name: "proc-log", version: "5.0.0" };

// `npm audit signatures` reads only the name and version from node_modules, so the package needn't be installed.
function createWarmUpProject(dir) {
  const { name, version } = WARM_UP_PACKAGE;
  fs.mkdirSync(path.join(dir, "node_modules", name), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "audit-signatures-warm-up",
      version: "0.0.0",
      private: true,
      dependencies: { [name]: version },
    }),
  );
  fs.writeFileSync(path.join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
}

// The `npm audit signatures` arguments every audit here uses. --color=false keeps npm's messages free of escape codes,
// so `classify` sees them as printed, even when npm_config_color=always is set.
function auditArgs(cache, logsDir, registry) {
  const args = [
    "audit",
    "signatures",
    `--cache=${cache}`,
    `--logs-dir=${logsDir}`,
    "--no-update-notifier",
    "--color=false",
  ];
  if (registry) {
    args.push(`--registry=${registry}`);
  }
  return args;
}

// Audits the warm-up project in `dir`, out of reach of the audited project's .npmrc, so the registry, if any, is passed
// explicitly.
function runWarmUp(run, dir, cache, logsDir, registry) {
  createWarmUpProject(dir);
  const { status, stdout, stderr } = run(auditArgs(cache, logsDir, registry), dir);
  return { status, output: `${stdout}${stderr}` };
}

async function audit({
  cwd = process.cwd(),
  tmpDir = os.tmpdir(),
  run = runNpm,
  fetch = globalThis.fetch,
  log = console.log,
  logError = console.error,
  // retried, since on Windows an antivirus or indexing scan can briefly hold the fresh cache files (EBUSY/EPERM)
  remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
} = {}) {
  const base = fs.mkdtempSync(path.join(tmpDir, "audit-signatures-"));
  // npm writes its debug logs into the cache by default; keep them outside it, so the "complete log" path npm prints on
  // a failure still exists after the caches are removed
  const logsDir = `${base}-logs`;
  const attempts = [];
  let caches = 0;
  // as npm prints it, once known; null when npm can't print it
  let configuredRegistry = null;

  // npm 10 seeds a fresh cache with an outdated trusted root, so its concurrent attestation checks each fetch the current
  // one and overwrite the file while others read it; a check that reads it half-written reports an invalid attestation
  // (sigstore/sigstore-js#1752). Auditing one package first fetches it with a single check. Best effort; the output
  // isn't logged, since it may include the configured registry's URL.
  const warmUp = (cache, registry) => {
    let problem;
    try {
      const { status } = runWarmUp(run, path.join(base, "warm-up"), cache, logsDir, registry);
      problem = status === 0 ? null : `npm exited ${status}`;
    } catch (error) {
      problem = error.message;
    }
    log(
      problem
        ? `audit-signatures: couldn't fetch Sigstore's trusted root ahead of the audit (${problem})`
        : "audit-signatures: fetched Sigstore's trusted root ahead of the audit",
    );
  };

  // Runs `npm audit signatures` with a fresh cache per attempt, so what's read from the cache afterwards comes from that
  // attempt alone. A bad document npm fetched once stays in its cache as fresh for a year, so keeping the audit out of
  // the workflow's npm cache (which actions/setup-node may save) also stops it from carrying a bad copy into later runs.
  // `registry` labels the attempt and builds the URLs read from its cache; the configured registry is used as is, while
  // a fallback hostname is passed to npm
  const attempt = (registry, { fallback = false } = {}) => {
    const cache = path.join(base, `cache-${++caches}`);
    warmUp(cache, fallback ? registry : configuredRegistry);
    const args = auditArgs(cache, logsDir, fallback ? registry : null);
    log(`audit-signatures: npm ${args.join(" ")}`);
    const { status, stdout, stderr } = run(args, cwd);
    const output = `${stdout}${stderr}`;
    log(output.trimEnd());
    return { status, output, cache };
  };

  // Logs what the CDN serves for `url` now, and returns the CDN location that served it (the `cf-ray` suffix, such as
  // PDX), or null.
  const probe = async (url) => {
    try {
      log(`audit-signatures: fetching ${url} again from this runner:`);
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      log(`audit-signatures:   ${await describeResponse(response)}`);
      return response.headers.get("cf-ray")?.match(/-([A-Z]{3})$/)?.[1] ?? null;
    } catch (error) {
      log(`audit-signatures:   could not fetch it again (${error.message})`);
      return null;
    }
  };

  // Returns the bad-document failure an attempt hit, or null when it passed or failed for any other reason.
  const record = async (registry, result) => {
    if (result.status === 0) {
      attempts.push({ registry, result: "passed" });
      return null;
    }
    const failure = classify(result.output);
    // a body that isn't JSON from another host, such as a scoped package's own registry, which --registry doesn't
    // change, isn't the npm CDN's problem: it's a plain failure
    if (failure?.kind === "invalid-body" && !failure.url.startsWith(registry)) {
      attempts.push({ registry, result: "failed" });
      return null;
    }
    if (failure?.kind === "incomplete") {
      failure.url = attestationsUrl(registry, failure.spec);
      // only the document npm received can tell an incomplete copy from an attestation signed by a key npm doesn't
      // know; without it, the failure counts as a real one
      if (!isIncomplete(readCachedJson(result.cache, failure.url))) {
        logError(
          `::error::audit-signatures: ${failure.spec} failed key verification, and the attestations npm received ` +
            "aren't an incomplete cached copy, so this isn't the CDN problem the action works around",
        );
        attempts.push({ registry, result: "failed" });
        return null;
      }
    }
    if (!failure) {
      const invalid = invalidAttestations(result.output);
      if (invalid.length === 0) {
        attempts.push({ registry, result: "failed" });
        return null;
      }
      // a real failure, so no fallback: only the record of what the CDN serves for the first few
      const document = { kind: "invalid-attestation", spec: invalid[0].spec, url: invalid[0].url };
      attempts.push({ registry, result: "failed", document });
      for (const [i, { spec, url }] of invalid.slice(0, 5).entries()) {
        log(
          `audit-signatures: npm reports an invalid attestation for ${spec}, which isn't a failure the action recovers from`,
        );
        const edge = await probe(url);
        if (i === 0) {
          document.edge = edge;
        }
      }
      return null;
    }
    log(`audit-signatures: ${registry} served a bad attestations document (${failure.kind}): ${failure.url}`);
    // npm stops at the first document it can't use, so this is the one package it failed on, not every bad copy
    const document = { kind: failure.kind, spec: failure.spec ?? specFromUrl(failure.url), url: failure.url };
    attempts.push({ registry, result: "bad attestations document", document });
    document.edge = await probe(failure.url);
    return failure;
  };

  // npm caches the TUF-verified keys only when it can reach Sigstore's TUF repository
  const readTufKeys = (cache) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(cache, TUF_KEYS_FILE), "utf8"));
    } catch {
      return null;
    }
  };

  try {
    // npm prints the registry as configured, so `https://registry.npmjs.org` (no trailing slash) is the same registry
    const config = run(["config", "get", "registry", "--no-update-notifier"], cwd);
    configuredRegistry = (config.status === 0 && config.stdout.trim()) || null;

    // npm's own message, such as a warning about the project's config, never includes the registry URL
    if (config.stderr.trim()) {
      log(config.stderr.trimEnd());
    }

    // The fallback is only for registry.npmjs.org, whose CDN the action works around. Any other registry gets one
    // audit whose result stands, and the action's own messages, summary and output never include its URL; npm's
    // output, passed through as is, may. npm refuses to print a URL with a password in it ("The registry option is
    // protected"), but prints a token as is when it's the URL's username or part of its path, as with Gemfury's
    // `https://npm-proxy.fury.io/<token>/<user>/`.
    if (!configuredRegistry || normalizeRegistry(configuredRegistry) !== NPM_REGISTRY) {
      log(
        configuredRegistry
          ? "audit-signatures: another registry is configured, so there's no fallback to try"
          : "audit-signatures: npm can't print the configured registry, so there's no fallback to try",
      );
      const { status } = attempt(null);
      attempts.push({ registry: "configured registry", result: status === 0 ? "passed" : "failed" });
      return { status, registry: null, attempts };
    }

    // no retry against the same registry: a job reaches the same CDN location for every request, and that location
    // serves the same bad copy until it expires
    let result = attempt(NPM_REGISTRY);
    let failure = await record(NPM_REGISTRY, result);
    if (result.status === 0) {
      return { status: 0, registry: NPM_REGISTRY, attempts };
    }
    if (!failure) {
      return { status: result.status, registry: null, attempts };
    }

    const tufKeys = readTufKeys(result.cache);
    if (!tufKeys) {
      logError("::error::audit-signatures: npm couldn't fetch the TUF-verified keys, so there's no fallback to try");
      return { status: result.status, registry: null, attempts };
    }

    for (const registry of FALLBACK_REGISTRIES) {
      // a quick check before running the audit, to skip a hostname that serves other keys. Node's fetch doesn't use
      // npm's proxy settings, so on a runner that only gets out through a proxy it can't connect; the hostname is then
      // tried anyway, since the check that counts is the one on the keys npm itself used, after the audit
      let response;
      try {
        response = await fetch(registry + KEYS_PATH, { signal: AbortSignal.timeout(15_000) });
      } catch (error) {
        log(`audit-signatures: couldn't fetch ${registry}'s keys from here (${error.message}); trying it anyway`);
      }
      if (response) {
        let problem;
        try {
          problem = response.ok ? checkKeys(tufKeys, await response.json()) : `HTTP ${response.status}`;
        } catch (error) {
          problem = error.message;
        }
        if (problem) {
          log(`audit-signatures: skipping ${registry}: can't trust its keys (${problem})`);
          attempts.push({ registry, result: `skipped: ${problem}` });
          continue;
        }
      }

      log(
        response
          ? `audit-signatures: ${registry} serves the TUF-verified keys; falling back to it`
          : `audit-signatures: falling back to ${registry}`,
      );
      result = attempt(registry, { fallback: true });
      failure = await record(registry, result);
      if (result.status === 0) {
        // the check that counts: the keys npm itself fetched and verified against during this attempt
        const used = checkKeys(tufKeys, readCachedJson(result.cache, registry + KEYS_PATH));
        if (used) {
          logError(`::error::audit-signatures: the keys npm used with ${registry} can't be trusted (${used})`);
          attempts[attempts.length - 1].result = `failed: ${used}`;
          return { status: 1, registry: null, attempts };
        }
        return { status: 0, registry, attempts };
      }
      if (!failure) {
        return { status: result.status, registry: null, attempts };
      }
    }

    logError("::error::audit-signatures: every registry served a bad attestations document");
    return { status: result.status, registry: null, attempts };
  } finally {
    // the audit's result stands even if the temp caches can't be removed; the runner discards its temp dir anyway
    try {
      remove(base);
    } catch (error) {
      log(`audit-signatures: couldn't remove ${base} (${error.code ?? error.message})`);
    }
  }
}

// Adds a table of the attempts to the job summary, only when the first one didn't simply pass, so a recovered run
// still leaves a record of the bad copy (the log has each copy's URL and CDN headers).
function writeSummary(attempts, file) {
  if (!file || (attempts.length === 1 && attempts[0].result === "passed")) {
    return;
  }
  const rows = attempts.map(({ registry, result, document }, i) => {
    if (document) {
      const kind = document.kind.replace("-", " ");
      const spec = document.spec ? `: [\`${document.spec}\`](${document.url})` : "";
      result += ` (${kind})${spec}${document.edge ? ` (${document.edge})` : ""}`;
    }
    return `| ${i + 1} | ${registry} | ${result} |`;
  });
  fs.appendFileSync(
    file,
    ["### npm audit signatures", "", "| Attempt | Registry | Result |", "| --- | --- | --- |", ...rows, ""].join("\n") +
      "\n",
  );
}

if (require.main === module) {
  audit({ tmpDir: process.env.RUNNER_TEMP || os.tmpdir() }).then(
    ({ status, registry, attempts }) => {
      writeSummary(attempts, process.env.GITHUB_STEP_SUMMARY);
      if (registry && process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `registry=${registry}\n`);
      }
      // only after a fallback: the registry the first attempt used is the expected one
      if (registry && registry !== attempts[0]?.registry) {
        console.log(`audit-signatures: verified against ${registry}`);
      }
      process.exitCode = status;
    },
    (error) => {
      console.error(`::error::audit-signatures: ${error.stack ?? error.message}`);
      process.exitCode = 1;
    },
  );
}

module.exports = {
  audit,
  attestationsUrl,
  checkKeys,
  classify,
  describeResponse,
  isIncomplete,
  readCached,
  runNpm,
  runWarmUp,
  writeSummary,
  NPM_REGISTRY,
};
