const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { DEFAULT_PRUNE_FIELDS, DEFAULT_KEEP_SCRIPTS } = require("./defaults.js");

// The README documents both default lists by hand, so they can drift from the code: a field added to `defaults.js` but
// not the README goes undocumented, and one listed only in the README is a promise the action doesn't keep. These tests
// read the names out of the README and fail unless each section lists exactly the names in its default list, each once,
// in any order.
//
// The parsing relies on these README formatting conventions; a test that fails after a README rewrite may mean the
// convention changed, not the list:
//
// - Each list lives in its own `### Fields` / `### Scripts` section, which ends at the next heading of any level or
//   at the end of the file. Fenced code blocks are skipped, so a `#` line inside one doesn't count as a heading.
// - Fields: every default field appears as a backticked name in the section's bullet items
//   (`- **Category** — `a`, `b``), wrapped onto indented continuation lines as needed. Bold category labels are
//   ignored, and so are paragraphs that aren't bullets, which is where fields the action never touches get mentioned.
//   A bullet must not backtick anything other than default field names.
// - Scripts: the allowlist is written out in the section's first paragraph as backticked names inside parentheses,
//   e.g. "(`preinstall`, `install`, `postinstall`)". Only backticks inside parentheses count, so the paragraph can
//   mention other code (`scripts`) outside them, and later paragraphs can discuss scripts off the allowlist
//   (`prepare`, examples) freely.
const README = fs.readFileSync(path.join(__dirname, "README.md"), "utf8").replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "");

// Returns the body of a `### <heading>` section of the README, up to the next heading of any level or the end of file.
function readmeSection(heading) {
  const match = README.match(new RegExp(`^### ${heading}\\n([\\s\\S]*?)(?=^#{1,6} |(?![\\s\\S]))`, "m"));
  assert.ok(match, `README has no "### ${heading}" section`);
  return match[1];
}

function backtickedNames(text) {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

// Asserts both lists hold the same names, ignoring order, and that the README doesn't repeat any.
function assertSameNames(documented, actual) {
  assert.equal(new Set(documented).size, documented.length, `README lists a name twice: ${documented}`);
  assert.deepEqual([...documented].sort(), [...actual].sort());
}

describe("prune-package-json/defaults.js", () => {
  test("README Fields section lists every default prune field", () => {
    const bullets = readmeSection("Fields")
      .split("\n\n")
      .filter((block) => block.startsWith("- "))
      .join("\n");
    const documented = backtickedNames(bullets.replace(/\*\*[^*]+\*\*/g, ""));

    assertSameNames(documented, DEFAULT_PRUNE_FIELDS);
  });

  test("README Scripts section lists every default kept script", () => {
    const firstParagraph = readmeSection("Scripts").trim().split("\n\n")[0];
    const documented = [...firstParagraph.matchAll(/\(([^)]*)\)/g)].flatMap((match) => backtickedNames(match[1]));

    assertSameNames(documented, DEFAULT_KEEP_SCRIPTS);
  });
});
