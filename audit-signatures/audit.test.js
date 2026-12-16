const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  audit,
  attestationsUrl,
  checkKeys,
  classify,
  describeResponse,
  isIncomplete,
  readCached,
  writeSummary,
} = require("./audit.js");

// npm's output for the two failures a bad cached attestations document causes, as printed by npm 10 and npm 11
const SPEC = "@vitest/istanbul-lib-report@2.1.2";
const INCOMPLETE = [
  "npm error code EMISSINGSIGNATUREKEY",
  `npm error ${SPEC} has attestations but no corresponding public key(s) can be found`,
  "npm error A complete log of this run can be found in: /home/runner/.npm/_logs/debug-0.log",
].join("\n");
const OK_BODY = [
  "npm error code FETCH_ERROR",
  "npm error errno FETCH_ERROR",
  "npm error invalid json response body at https://registry.npmjs.org/-/npm/v1/attestations/@oxlint%2fbinding-linux-x64-gnu@1.95.0 reason: Unexpected token 'O', \"OK",
  'npm error " is not valid JSON',
].join("\n");

// failures that must never trigger a fallback
const UNKNOWN_KEY = [
  "npm error code EMISSINGSIGNATUREKEY",
  "npm error foo@1.0.0 has attestations with keyid: SHA256:abc but no corresponding public key can be found",
].join("\n");
const INVALID_SIGNATURE = [
  "audited 10 packages in 1s",
  "1 package has an invalid registry signature:",
  "foo@1.0.0 (https://registry.npmjs.org/)",
  "Someone might have tampered with this package since it was published on the registry!",
].join("\n");
const INVALID_ATTESTATIONS = [
  "audited 453 packages in 4s",
  "",
  "452 packages have verified registry signatures",
  "",
  "121 packages have verified attestations",
  "",
  "2 packages have invalid attestations:",
  "",
  "@octokit/core@7.0.8 (https://registry.npmjs.org/)",
  "foo@1.0.0 (https://registry.npmjs.org/)",
  "",
  "Someone might have tampered with these packages since they were published on the registry!",
].join("\n");
const INTEGRITY = "npm error code EINTEGRITY\nnpm error sha512-abc integrity checksum failed when using sha512";

const PASSED = "audited 10 packages in 1s\n\n10 packages have verified registry signatures";

const attestation = (predicateType, keyid = "") => ({
  predicateType,
  bundle: { dsseEnvelope: { signatures: [{ keyid, sig: "x" }] } },
});
const PROVENANCE = attestation("https://slsa.dev/provenance/v1");
const PUBLISH = attestation("https://github.com/npm/attestation/tree/main/specs/publish/v0.1", "SHA256:new");
const PUBLISH_ROTATED = attestation("https://github.com/npm/attestation/tree/main/specs/publish/v0.1", "SHA256:gone");
const STALE_DOC = { attestations: [PROVENANCE] };

const TUF_KEYS = {
  keys: [
    {
      keyId: "SHA256:new",
      keyUsage: "npm:signatures",
      publicKey: { rawBytes: "NEW", validFor: { start: "2025-01-13" } },
    },
    {
      keyId: "SHA256:old",
      keyUsage: "npm:signatures",
      publicKey: { rawBytes: "OLD", validFor: { start: "1999-01-01", end: "2025-01-29T00:00:00.000Z" } },
    },
  ],
};
const API_KEYS = {
  keys: [
    { keyid: "SHA256:new", key: "NEW", expires: null },
    { keyid: "SHA256:old", key: "OLD", expires: "2025-01-29T00:00:00.000Z" },
  ],
};
const EVIL_KEYS = { keys: [{ keyid: "SHA256:evil", key: "EVIL", expires: null }] };

const COM = "https://registry.npmjs.com/";
const YARN = "https://registry.yarnpkg.com/";

// Stores `body` for `url` in `cache` the way npm's HTTP cache (cacache) does: content addressed by its sha512, and an
// index bucket named after the sha256 of the request key holding "<sha1 of the JSON>\t<JSON>" lines.
function writeCached(cache, url, body) {
  const root = path.join(cache, "_cacache");
  const segments = (hex) => [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)];
  const data = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const digest = crypto.createHash("sha512").update(data).digest();

  const content = path.join(root, "content-v2", "sha512", ...segments(digest.toString("hex")));
  fs.mkdirSync(path.dirname(content), { recursive: true });
  fs.writeFileSync(content, data);

  const key = `make-fetch-happen:request-cache:${url}`;
  const json = JSON.stringify({ key, integrity: `sha512-${digest.toString("base64")}`, time: 0, size: data.length });
  const bucket = path.join(root, "index-v5", ...segments(crypto.createHash("sha256").update(key).digest("hex")));
  fs.mkdirSync(path.dirname(bucket), { recursive: true });
  fs.appendFileSync(bucket, `\n${crypto.createHash("sha1").update(json).digest("hex")}\t${json}`);
}

describe("audit-signatures/audit.js classify", () => {
  test("recognizes npm's message for an incomplete attestations document", () => {
    assert.deepEqual(classify(INCOMPLETE), { kind: "incomplete", spec: SPEC });
  });

  test("recognizes a non-JSON attestations document", () => {
    assert.deepEqual(classify(OK_BODY), {
      kind: "invalid-body",
      url: "https://registry.npmjs.org/-/npm/v1/attestations/@oxlint%2fbinding-linux-x64-gnu@1.95.0",
    });
  });

  test("recognizes npm 9's error prefix", () => {
    assert.equal(classify(INCOMPLETE.replaceAll("npm error", "npm ERR!")).kind, "incomplete");
  });

  test("ignores an attestation signed by an unknown key", () => {
    assert.equal(classify(UNKNOWN_KEY), null);
  });

  test("ignores invalid signatures, integrity failures, and other invalid JSON", () => {
    assert.equal(classify(INVALID_SIGNATURE), null);
    assert.equal(classify(INTEGRITY), null);
    assert.equal(classify("npm error invalid json response body at https://registry.npmjs.org/foo reason: x"), null);
  });
});

describe("audit-signatures/audit.js isIncomplete", () => {
  test("is true for keyless attestations only", () => {
    assert.equal(isIncomplete(STALE_DOC), true);
  });

  test("is false when any attestation is signed with a key, known or not", () => {
    assert.equal(isIncomplete({ attestations: [PUBLISH, PROVENANCE] }), false);
    assert.equal(isIncomplete({ attestations: [PUBLISH_ROTATED, PROVENANCE] }), false);
  });

  test("is false for anything that isn't a list of attestations", () => {
    assert.equal(isIncomplete(null), false);
    assert.equal(isIncomplete({}), false);
    assert.equal(isIncomplete({ attestations: [] }), false);
  });
});

describe("audit-signatures/audit.js attestationsUrl", () => {
  test("encodes a scoped name's slash the way npm does", () => {
    assert.equal(
      attestationsUrl(COM, "@scope/name@1.0.0"),
      "https://registry.npmjs.com/-/npm/v1/attestations/@scope%2fname@1.0.0",
    );
    assert.equal(
      attestationsUrl("https://registry.npmjs.org/", "name@1.0.0"),
      "https://registry.npmjs.org/-/npm/v1/attestations/name@1.0.0",
    );
  });
});

describe("audit-signatures/audit.js readCached", () => {
  const cache = () => fs.mkdtempSync(path.join(os.tmpdir(), "audit-signatures-cache-"));
  const url = "https://registry.npmjs.org/-/npm/v1/keys";

  test("reads a stored body back", () => {
    const dir = cache();
    writeCached(dir, url, API_KEYS);
    assert.deepEqual(JSON.parse(readCached(dir, url)), API_KEYS);
  });

  test("returns the latest entry for a key", () => {
    const dir = cache();
    writeCached(dir, url, "first");
    writeCached(dir, url, "second");
    assert.equal(readCached(dir, url).toString(), "second");
  });

  test("skips a line whose checksum doesn't match", () => {
    const dir = cache();
    writeCached(dir, url, "good");
    const key = `make-fetch-happen:request-cache:${url}`;
    const hash = crypto.createHash("sha256").update(key).digest("hex");
    const bucket = path.join(dir, "_cacache", "index-v5", hash.slice(0, 2), hash.slice(2, 4), hash.slice(4));
    fs.appendFileSync(bucket, `\n${"0".repeat(40)}\t${JSON.stringify({ key, integrity: "sha512-AAAA" })}`);
    assert.equal(readCached(dir, url).toString(), "good");
  });

  test("returns null without an entry", () => {
    assert.equal(readCached(cache(), url), null);
  });
});

describe("audit-signatures/audit.js checkKeys", () => {
  test("accepts keys that match the TUF-verified ones", () => {
    assert.equal(checkKeys(TUF_KEYS, API_KEYS), null);
    assert.equal(checkKeys(TUF_KEYS, { keys: [API_KEYS.keys[0]] }), null);
  });

  test("rejects an unknown key ID", () => {
    assert.match(checkKeys(TUF_KEYS, EVIL_KEYS), /SHA256:evil/);
  });

  test("rejects a known key ID with different key bytes", () => {
    assert.match(checkKeys(TUF_KEYS, { keys: [{ keyid: "SHA256:new", key: "EVIL", expires: null }] }), /SHA256:new/);
  });

  test("rejects an expiry later than the verified one", () => {
    assert.match(checkKeys(TUF_KEYS, { keys: [{ keyid: "SHA256:old", key: "OLD", expires: null }] }), /expires later/);
    assert.match(
      checkKeys(TUF_KEYS, { keys: [{ keyid: "SHA256:old", key: "OLD", expires: "2030-01-01T00:00:00.000Z" }] }),
      /expires later/,
    );
  });

  test("accepts an expiry earlier than the verified one", () => {
    assert.equal(checkKeys(TUF_KEYS, { keys: [{ keyid: "SHA256:old", key: "OLD", expires: "2024-01-01" }] }), null);
  });

  test("rejects empty or missing key lists", () => {
    assert.match(checkKeys(TUF_KEYS, { keys: [] }), /no keys/);
    assert.match(checkKeys({ keys: [] }, API_KEYS), /empty/);
    assert.match(checkKeys(TUF_KEYS, null), /no keys/);
  });
});

describe("audit-signatures/audit.js describeResponse", () => {
  test("lists the attestation types and CDN headers", async () => {
    const response = new Response(JSON.stringify(STALE_DOC), {
      headers: { "cf-ray": "abc-SJC", "cf-cache-status": "HIT", age: "277276" },
    });
    const line = await describeResponse(response);
    assert.match(line, /cf-ray abc-SJC/);
    assert.match(line, /cf-cache-status HIT/);
    assert.match(line, /age 277276/);
    assert.match(line, /provenance\/v1$/);
  });

  test("shows the start of a body that isn't JSON", async () => {
    assert.match(await describeResponse(new Response("OK\r\n")), /not JSON \(4 bytes: "OK\\r\\n"\)$/);
  });

  test("tells JSON without attestations apart from a body that isn't JSON", async () => {
    assert.match(await describeResponse(new Response('{"error":"x"}')), /JSON without an attestations list$/);
    assert.match(await describeResponse(new Response('{"attestations":[]}')), /no attestations$/);
  });
});

// Runs audit() against a scripted npm. Each entry of `steps` is one `npm audit signatures` call, in order: a string for
// npm's output (PASSED exits 0, anything else 1), or an object with that `output` and overrides of what npm stores in
// its --cache, like real npm does:
// - `tuf`: the TUF-verified keys, stored by attempts against registry.npmjs.org (default TUF_KEYS; null for none)
// - `doc`: the attestations document npm received, stored for INCOMPLETE outputs (default STALE_DOC; null for none)
// - `keys`: the keys npm used, stored by passing attempts against a fallback (default API_KEYS; null for none)
// `served` maps a fallback registry to what its keys endpoint returns to this script's own request. The warm-up audit
// (any npm call outside the audited project) isn't a step: it exits with `warmUpStatus`, and `events` records it in
// order with the scripted calls.
async function runAudit(
  steps,
  {
    served = {},
    configured = "https://registry.npmjs.org/\n",
    configStatus = 0,
    configStderr = "",
    remove = undefined,
    unreachable = false,
    warmUpStatus = 0,
  } = {},
) {
  const calls = [];
  const events = [];
  const warmUps = [];
  const fetched = [];
  const lines = [];
  const queue = steps.map((step) => (typeof step === "string" ? { output: step } : step));
  const cwd = process.cwd();

  const run = (args, dir) => {
    if (args[0] === "config") {
      return { status: configStatus, stdout: configStatus === 0 ? configured : "", stderr: configStderr };
    }
    const cache = args.find((arg) => arg.startsWith("--cache=")).slice("--cache=".length);
    if (dir !== cwd) {
      warmUps.push(args);
      events.push(`warm-up ${cache}`);
      // npm's output may name the registry, which the action mustn't log
      return { status: warmUpStatus, stdout: "", stderr: warmUpStatus === 0 ? "" : `npm error ${configured}` };
    }
    calls.push(args);
    const step = queue.shift();
    events.push(`npm ${cache}`);
    assert.notEqual(step, undefined, `unexpected npm call: ${args.join(" ")}`);

    const registry = args.find((arg) => arg.startsWith("--registry="))?.slice("--registry=".length);
    const tuf = "tuf" in step ? step.tuf : TUF_KEYS;
    if (!registry && tuf) {
      const file = path.join(cache, "_tuf", "tuf-repo-cdn.sigstore.dev", "targets", "registry.npmjs.org%2Fkeys.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(tuf));
    }
    const doc = "doc" in step ? step.doc : STALE_DOC;
    if (step.output === INCOMPLETE && doc) {
      // without --registry, npm uses the configured registry, always with a trailing slash
      const primary = new URL(configured.trim()).href.replace(/\/?$/, "/");
      writeCached(cache, attestationsUrl(registry ?? primary, SPEC), doc);
    }
    const keys = "keys" in step ? step.keys : API_KEYS;
    if (registry && step.output === PASSED && keys) {
      writeCached(cache, `${registry}-/npm/v1/keys`, keys);
    }

    const passed = step.output === PASSED;
    return { status: passed ? 0 : 1, stdout: passed ? step.output : "", stderr: passed ? "" : step.output };
  };

  const fetch = async (url) => {
    fetched.push(url);
    if (unreachable && url.endsWith("/-/npm/v1/keys")) {
      throw new TypeError("fetch failed");
    }
    const registry = Object.keys(served).find((r) => url === `${r}-/npm/v1/keys`);
    if (registry) {
      return Response.json(served[registry]);
    }
    return new Response("OK\r\n", { headers: { "cf-ray": "abc-LAX", "cf-cache-status": "HIT" } });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-signatures-test-"));
  const result = await audit({
    cwd,
    tmpDir,
    run,
    fetch,
    log: (line) => lines.push(line),
    logError: (line) => lines.push(line),
    remove,
  });
  // every attempt's cache is removed afterwards
  if (remove) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } else {
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  }
  assert.equal(queue.length, 0, "not every scripted npm call was made");

  const registries = calls.map((args) => args.find((a) => a.startsWith("--registry="))?.slice(11) ?? "default");
  return { ...result, calls, registries, fetched, events, warmUps, log: lines.join("\n") };
}

describe("audit-signatures/audit.js audit", () => {
  test("passes on the first attempt", async () => {
    const r = await runAudit([PASSED]);
    assert.equal(r.status, 0);
    assert.equal(r.registry, "https://registry.npmjs.org/");
    assert.deepEqual(r.registries, ["default"]);
  });

  test("asks npm for output without color codes", async () => {
    const r = await runAudit([OK_BODY, PASSED], { served: { [COM]: API_KEYS } });
    assert.ok(r.calls.every((args) => args.includes("--color=false")));
  });

  test("tries a fallback whose keys can't be fetched from here, as behind a proxy", async () => {
    const r = await runAudit([OK_BODY, PASSED], { unreachable: true });
    assert.equal(r.status, 0);
    assert.equal(r.registry, COM);
    assert.match(
      r.log,
      /couldn't fetch https:\/\/registry\.npmjs\.com\/'s keys from here \(fetch failed\); trying it anyway/,
    );
  });

  test("still checks the keys npm used with a fallback whose keys couldn't be fetched beforehand", async () => {
    const r = await runAudit([OK_BODY, { output: PASSED, keys: EVIL_KEYS }], { unreachable: true });
    assert.equal(r.status, 1);
    assert.equal(r.registry, null);
    assert.match(r.log, /the keys npm used with https:\/\/registry\.npmjs\.com\/ can't be trusted/);
  });

  test("uses a fresh npm cache for every attempt", async () => {
    const r = await runAudit([OK_BODY, PASSED], { served: { [COM]: API_KEYS } });
    const caches = r.calls.map((args) => args.find((a) => a.startsWith("--cache=")).slice("--cache=".length));
    assert.equal(new Set(caches).size, 2);
  });

  test("audits the warm-up project into each attempt's cache before npm runs", async () => {
    const r = await runAudit([OK_BODY, PASSED], { served: { [COM]: API_KEYS } });
    const caches = r.calls.map((args) => args.find((a) => a.startsWith("--cache=")).slice("--cache=".length));
    assert.deepEqual(
      r.events,
      caches.flatMap((cache) => [`warm-up ${cache}`, `npm ${cache}`]),
    );
    assert.match(r.log, /fetched Sigstore's trusted root ahead of the audit/);
  });

  test("warms up against the configured registry, but never logs its URL", async () => {
    const configured = "https://TOKEN123@npm.example.com/\n";
    for (const warmUpStatus of [0, 1]) {
      const r = await runAudit([PASSED], { configured, warmUpStatus });
      assert.ok(r.warmUps[0].includes("--registry=https://TOKEN123@npm.example.com/"));
      assert.doesNotMatch(r.log, /TOKEN123|npm\.example\.com/);
    }
    // npm's own default applies when it can't print the configured registry
    const r = await runAudit([PASSED], { configStatus: 1 });
    assert.ok(!r.warmUps[0].some((arg) => arg.startsWith("--registry=")));
  });

  test("audits as before when the warm-up fails", async () => {
    const r = await runAudit([OK_BODY, PASSED], { served: { [COM]: API_KEYS }, warmUpStatus: 1 });
    assert.equal(r.status, 0);
    assert.equal(r.registry, COM);
    assert.equal(r.calls.length, 2);
    assert.match(r.log, /couldn't fetch Sigstore's trusted root ahead of the audit \(npm exited 1\)/);
  });

  for (const [name, output] of [
    ["an unknown signing key", UNKNOWN_KEY],
    ["an invalid signature", INVALID_SIGNATURE],
    ["an integrity failure", INTEGRITY],
  ]) {
    test(`fails on ${name} without a fallback`, async () => {
      const r = await runAudit([output]);
      assert.equal(r.status, 1);
      assert.equal(r.registry, null);
      assert.deepEqual(r.registries, ["default"]);
      assert.deepEqual(r.fetched, []);
    });
  }

  test("fails without a fallback on an invalid attestation, but records what the CDN serves", async () => {
    const r = await runAudit([INVALID_ATTESTATIONS], { served: { [COM]: API_KEYS } });
    assert.equal(r.status, 1);
    assert.equal(r.registry, null);
    assert.deepEqual(r.registries, ["default"]);
    const octokit = "https://registry.npmjs.org/-/npm/v1/attestations/@octokit%2fcore@7.0.8";
    assert.deepEqual(r.fetched, [octokit, "https://registry.npmjs.org/-/npm/v1/attestations/foo@1.0.0"]);
    assert.match(r.log, /cf-ray abc-LAX/);
    assert.deepEqual(r.attempts, [
      {
        registry: "https://registry.npmjs.org/",
        result: "failed",
        document: { kind: "invalid-attestation", spec: "@octokit/core@7.0.8", url: octokit, edge: "LAX" },
      },
    ]);
  });

  test("doesn't fetch or record an invalid attestation from another registry, whose URL may hold credentials", async () => {
    const output = INVALID_ATTESTATIONS.replace(
      "@octokit/core@7.0.8 (https://registry.npmjs.org/)",
      "@acme/core@1.0.0 (https://ci:SECRET@npm.acme.dev/)",
    );
    const r = await runAudit([output]);
    assert.equal(r.status, 1);
    assert.deepEqual(r.fetched, ["https://registry.npmjs.org/-/npm/v1/attestations/foo@1.0.0"]);
    assert.equal(r.attempts[0].document.spec, "foo@1.0.0");
    assert.doesNotMatch(r.log.replace(output, ""), /SECRET/);
  });

  test("records a single invalid attestation", async () => {
    const r = await runAudit([
      INVALID_ATTESTATIONS.replace(
        "2 packages have invalid attestations",
        "1 package has an invalid attestation",
      ).replace("foo@1.0.0 (https://registry.npmjs.org/)\n", ""),
    ]);
    assert.equal(r.status, 1);
    assert.deepEqual(r.fetched, ["https://registry.npmjs.org/-/npm/v1/attestations/@octokit%2fcore@7.0.8"]);
  });

  test("fails without a fallback when npm's message comes from a key-signed attestation it can't verify", async () => {
    const r = await runAudit([{ output: INCOMPLETE, doc: { attestations: [PUBLISH_ROTATED, PROVENANCE] } }]);
    assert.equal(r.status, 1);
    assert.deepEqual(r.registries, ["default"]);
    assert.match(r.log, /isn't the CDN problem/);
  });

  test("fails without a fallback when npm's copy of the document can't be read", async () => {
    const r = await runAudit([{ output: INCOMPLETE, doc: null }]);
    assert.equal(r.status, 1);
    assert.deepEqual(r.registries, ["default"]);
  });

  test("falls back to registry.npmjs.com right after a bad copy, without a retry", async () => {
    const r = await runAudit([INCOMPLETE, PASSED], { served: { [COM]: API_KEYS } });
    assert.equal(r.status, 0);
    assert.equal(r.registry, COM);
    assert.deepEqual(r.registries, ["default", COM]);
    // the bad document is fetched again for the log, then the fallback's keys are checked
    assert.deepEqual(r.fetched, [attestationsUrl("https://registry.npmjs.org/", SPEC), `${COM}-/npm/v1/keys`]);
    assert.match(r.log, /cf-ray abc-LAX/);
    assert.deepEqual(r.attempts[0].document, {
      kind: "incomplete",
      spec: SPEC,
      url: attestationsUrl("https://registry.npmjs.org/", SPEC),
      edge: "LAX",
    });
  });

  test("records the package from an invalid body's URL", async () => {
    const r = await runAudit([OK_BODY, PASSED], { served: { [COM]: API_KEYS } });
    assert.equal(r.attempts[0].document.spec, "@oxlint/binding-linux-x64-gnu@1.95.0");
    assert.equal(r.attempts[0].document.kind, "invalid-body");
  });

  test("keeps falling back when npm config prints a warning", async () => {
    const r = await runAudit([OK_BODY, PASSED], {
      served: { [COM]: API_KEYS },
      configStderr: 'npm warn Unknown project config "auto-install-peers".\n',
    });
    assert.equal(r.registry, COM);
  });

  test("doesn't fall back when npm couldn't fetch its TUF-verified keys", async () => {
    const r = await runAudit([{ output: OK_BODY, tuf: null }], { served: { [COM]: API_KEYS } });
    assert.equal(r.status, 1);
    assert.deepEqual(r.registries, ["default"]);
    assert.match(r.log, /couldn't fetch the TUF-verified keys/);
  });

  test("skips a fallback whose keys don't match the TUF-verified ones", async () => {
    const r = await runAudit([INCOMPLETE, PASSED], { served: { [COM]: EVIL_KEYS, [YARN]: API_KEYS } });
    assert.equal(r.status, 0);
    assert.equal(r.registry, YARN);
    assert.deepEqual(r.registries, ["default", YARN]);
    assert.match(r.log, /skipping https:\/\/registry\.npmjs\.com\/: can't trust its keys/);
  });

  test("fails when the keys npm used with a fallback don't match, even though the audit passed", async () => {
    const r = await runAudit([OK_BODY, { output: PASSED, keys: EVIL_KEYS }], { served: { [COM]: API_KEYS } });
    assert.equal(r.status, 1);
    assert.equal(r.registry, null);
    assert.match(r.log, /the keys npm used with https:\/\/registry\.npmjs\.com\/ can't be trusted/);
  });

  test("fails when the keys npm used with a fallback can't be read", async () => {
    const r = await runAudit([OK_BODY, { output: PASSED, keys: null }], { served: { [COM]: API_KEYS } });
    assert.equal(r.status, 1);
    assert.equal(r.registry, null);
  });

  test("probes the fallback's own URL when a fallback also serves a bad copy", async () => {
    const r = await runAudit([INCOMPLETE, INCOMPLETE, PASSED], {
      served: { [COM]: API_KEYS, [YARN]: API_KEYS },
    });
    assert.equal(r.registry, YARN);
    assert.ok(r.fetched.includes(attestationsUrl(COM, SPEC)));
  });

  test("stops at a fallback's real failure instead of trying the next registry", async () => {
    const r = await runAudit([OK_BODY, INVALID_SIGNATURE], { served: { [COM]: API_KEYS, [YARN]: API_KEYS } });
    assert.equal(r.status, 1);
    assert.equal(r.registry, null);
    assert.deepEqual(r.registries, ["default", COM]);
  });

  test("fails when every registry serves a bad copy", async () => {
    const r = await runAudit([OK_BODY, INCOMPLETE, INCOMPLETE], {
      served: { [COM]: API_KEYS, [YARN]: API_KEYS },
    });
    assert.equal(r.status, 1);
    assert.equal(r.registry, null);
    assert.match(r.log, /every registry served a bad attestations document/);
  });

  test("treats the npm registry without a trailing slash as the npm registry", async () => {
    const r = await runAudit([OK_BODY, PASSED], {
      served: { [COM]: API_KEYS },
      configured: "https://registry.npmjs.org\n",
    });
    assert.equal(r.status, 0);
    assert.equal(r.registry, COM);
  });

  test("keeps a passing result when the temp caches can't be removed", async () => {
    const r = await runAudit([PASSED], {
      remove: () => {
        throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
      },
    });
    assert.equal(r.status, 0);
    assert.match(r.log, /couldn't remove .* \(EBUSY\)/);
  });

  for (const [name, output, status] of [
    ["passes", PASSED, 0],
    ["serves a bad copy", INCOMPLETE, 1],
  ]) {
    test(`runs once when npm can't print the configured registry and it ${name}`, async () => {
      const r = await runAudit([{ output, doc: null }], {
        configStatus: 1,
        configStderr: "npm error The registry option is protected, and cannot be retrieved in this way\n",
      });
      assert.equal(r.status, status);
      assert.equal(r.registry, null);
      assert.deepEqual(r.registries, ["default"]);
      assert.deepEqual(r.fetched, []);
      assert.deepEqual(r.attempts, [{ registry: "configured registry", result: status === 0 ? "passed" : "failed" }]);
    });
  }

  for (const [name, configured] of [
    ["a mirror", "https://npm.example.com/artifactory/api/npm/npm\n"],
    ["a token as the URL's username", "https://TOKEN123@npm.example.com/\n"],
    ["a token in the URL's path", "https://npm-proxy.fury.io/TOKEN123/acme/\n"],
    ["a token on npm's own hostname", "https://TOKEN123@registry.npmjs.org/\n"],
  ]) {
    for (const [result, output] of [
      ["passes", PASSED],
      ["fails", INCOMPLETE],
    ]) {
      test(`runs once for another registry, ${name}, and never logs or reports its URL when it ${result}`, async () => {
        const r = await runAudit([output], { configured });
        assert.equal(r.status, output === PASSED ? 0 : 1);
        assert.equal(r.registry, null);
        assert.deepEqual(r.registries, ["default"]);
        assert.deepEqual(r.fetched, []);
        assert.deepEqual(r.attempts, [
          { registry: "configured registry", result: output === PASSED ? "passed" : "failed" },
        ]);
        assert.match(r.log, /another registry is configured, so there's no fallback to try/);
        assert.doesNotMatch(r.log, /TOKEN123|npm\.example\.com/);
      });
    }
  }

  test("treats a body that isn't JSON from a scoped package's own registry as a plain failure", async () => {
    const output = OK_BODY.replace(
      "https://registry.npmjs.org/-/npm/v1/attestations/@oxlint%2fbinding-linux-x64-gnu@1.95.0",
      "https://npm.pkg.github.com/-/npm/v1/attestations/@acme%2fcore@1.0.0",
    );
    const r = await runAudit([output], { served: { [COM]: API_KEYS } });
    assert.equal(r.status, 1);
    assert.deepEqual(r.registries, ["default"]);
    assert.deepEqual(r.fetched, []);
    assert.deepEqual(r.attempts, [{ registry: "https://registry.npmjs.org/", result: "failed" }]);
  });
});

describe("audit-signatures/audit.js writeSummary", () => {
  const summarize = (attempts) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-signatures-summary-")), "summary.md");
    fs.writeFileSync(file, "");
    writeSummary(attempts, file);
    return fs.readFileSync(file, "utf8");
  };

  test("writes nothing when the first attempt passed", () => {
    assert.equal(summarize([{ registry: "https://registry.npmjs.org/", result: "passed" }]), "");
  });

  test("tabulates the attempts otherwise, with the package npm failed on and the CDN location", () => {
    const url = attestationsUrl("https://registry.npmjs.org/", SPEC);
    const summary = summarize([
      {
        registry: "https://registry.npmjs.org/",
        result: "bad attestations document",
        document: { kind: "invalid-body", spec: SPEC, url, edge: "PDX" },
      },
      { registry: COM, result: "passed" },
    ]);
    assert.ok(
      summary.includes(
        `| 1 | https://registry.npmjs.org/ | bad attestations document (invalid body): [\`${SPEC}\`](${url}) (PDX) |`,
      ),
    );
    assert.match(summary, /\| 2 \| https:\/\/registry\.npmjs\.com\/ \| passed \|/);
  });

  test("leaves out the CDN location when the document couldn't be fetched again", () => {
    const url = attestationsUrl("https://registry.npmjs.org/", SPEC);
    const summary = summarize([
      {
        registry: "https://registry.npmjs.org/",
        result: "bad attestations document",
        document: { kind: "incomplete", spec: SPEC, url, edge: null },
      },
      { registry: COM, result: "passed" },
    ]);
    assert.ok(summary.includes(`(incomplete): [\`${SPEC}\`](${url}) |`));
  });
});
