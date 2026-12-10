// Reads `size-limit --json` output on stdin and prints the byte count of the
// entry named by $ENTRY.
const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));

// size-limit reports each entry under its `name`. Unset, the name is the entry's file list: the `path` itself for a
// single file, or the expanded files joined with ", " for a glob, array, or directory path. So matching on `name`
// covers a single-file `path` and an explicit `name`, while a multi-file entry needs an explicit `name` to be matched
// reliably.
const matches = data.filter((e) => e.name === process.env.ENTRY);

// Entries measuring the same file with different `import` selectors share that default name. Taking the first could
// put a tree-shaken subset on the badge instead of the full bundle, so an ambiguous match fails rather than guesses.
if (matches.length > 1) {
  console.error(
    `::error::bundle-size: ${matches.length} size-limit entries are named "${process.env.ENTRY}"; ` +
      "give the one to record a unique `name` and set `entry` to it",
  );
  process.exit(1);
}

const entry = matches[0];
if (!entry || typeof entry.size !== "number") {
  const names = data.map((e) => `"${e.name}"`).join(", ") || "none";
  console.error(`::error::bundle-size: no size-limit entry matching "${process.env.ENTRY}" (available: ${names})`);
  process.exit(1);
}

process.stdout.write(String(entry.size));
