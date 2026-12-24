#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// shared_strings_builder.js — Generate a valid xl/sharedStrings.xml from a list of strings.
//
// Usage:
//   node shared_strings_builder.js "Revenue" "Cost" "Gross Profit" > sharedStrings.xml
//   node shared_strings_builder.js --file strings.txt > sharedStrings.xml
//   node shared_strings_builder.js --index "Revenue" "Cost"

const fs = require("fs");

const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const SST_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function escapeText(s) {
  const escaped = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return { escaped, preserve: s !== s.trim() };
}

function buildXml(strings) {
  const n = strings.length;
  const lines = [HEADER, `<sst xmlns="${SST_NS}" count="${n}" uniqueCount="${n}">`];
  strings.forEach((s, i) => {
    const { escaped, preserve } = escapeText(s);
    lines.push(preserve
      ? `  <si><t xml:space="preserve">${escaped}</t></si>  <!-- index ${i} -->`
      : `  <si><t>${escaped}</t></si>  <!-- index ${i} -->`);
  });
  lines.push("</sst>");
  return lines.join("\n") + "\n";
}

function buildIndexTable(strings) {
  const lines = ["Index  String", "-".repeat(50)];
  strings.forEach((s, i) => lines.push(`${String(i).padEnd(6)}  ${JSON.stringify(s)}`));
  lines.push("", `Total: ${strings.length} unique strings. Use these indices in <c t="s"><v>N</v></c> cells.`);
  return lines.join("\n") + "\n";
}

function dedupe(strings) {
  const seen = new Set(); const out = [];
  for (const s of strings) if (!seen.has(s)) { seen.add(s); out.push(s); }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const fileFlag = argv.indexOf("--file");
  const indexFlag = argv.includes("--index");
  let raw = [];

  if (fileFlag >= 0) {
    const p = argv[fileFlag + 1];
    if (!p || !fs.existsSync(p)) { console.error(`ERROR: File not found: ${p}`); process.exit(1); }
    raw = fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => l.replace(/\r$/, ""));
  } else {
    raw = argv.filter((a) => !a.startsWith("--"));
  }

  if (!raw.length) {
    console.error('ERROR: No strings provided.\nUsage: shared_strings_builder.js "S1" "S2" ...  |  --file strings.txt');
    process.exit(1);
  }

  const strings = dedupe(raw);
  if (strings.length < raw.length) console.error(`Note: ${raw.length - strings.length} duplicate(s) removed.`);

  console.log(indexFlag ? buildIndexTable(strings) : buildXml(strings));
}

main();
