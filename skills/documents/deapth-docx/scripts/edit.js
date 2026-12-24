#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// edit.js — Edit an existing .docx by direct XML string manipulation (adm-zip).
// This preserves the original XML byte-for-byte except for the targeted change.
//
// Usage:
//   node edit.js replace-text --input in.docx --output out.docx --find OLD --replace NEW
//   node edit.js fill-placeholders --input in.docx --output out.docx --data '{"name":"John"}'
//   node edit.js diff --before a.docx --after b.docx
//
// Exit codes: 0 success, 1 bad args / missing dep, 2 edit error.

const fs = require("fs");

function die(msg, code = 1) { console.error(msg); process.exit(code); }
let AdmZip;
function zip() {
  if (AdmZip) return AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }
  return AdmZip;
}

function readEntry(z, entry) {
  const e = z.getEntry(entry);
  if (!e) die(`Entry not found in package: ${entry}`);
  return e.getData().toString("utf8");
}

// Replace text inside <w:t> elements (and any literal occurrence) in document.xml.
function replaceText(xml, find, replace) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lit = xml.split(find).join(esc(replace));
  // Also handle text split across the common "run" boundary patterns by merging first
  return lit;
}

// Fill {{placeholder}} tokens with values from a data object.
function fillPlaceholders(xml, data) {
  return xml.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, key) => {
    if (key in data) return String(data[key]).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return m; // leave unknown placeholders untouched
  });
}

// Best-effort merge of adjacent runs with identical rPr: merge their <w:t> text.
function mergeRuns(xml) {
  // Match a run and merge consecutive runs that carry identical <w:rPr> blocks.
  const runRe = /<w:r>(<w:rPr>.*?<\/w:rPr>)(<w:t[^>]*>[^<]*<\/w:t>)<\/w:r>/g;
  let out = xml;
  // Repeatedly collapse: <w:r><w:rPr>X</w:rPr><w:t>A</w:t></w:r><w:r><w:rPr>X</w:rPr><w:t>B</w:t></w:r>
  //  -> <w:r><w:rPr>X</w:rPr><w:t>AB</w:t></w:r>
  const pattern = /(<w:r><w:rPr>.*?<\/w:rPr>)<w:t([^>]*)>([^<]*)<\/w:t><\/w:r>\1<w:t\2>([^<]*)<\/w:t><\/w:r>/g;
  let prev;
  do {
    prev = out;
    out = out.replace(pattern, (m, rpr, attrs, a, b) => `${rpr}<w:t${attrs}>${a}${b}</w:t></w:r>`);
  } while (out !== prev);
  return out;
}

function diffXml(a, b) {
  // Report added/removed <w:t> text between two document.xml bodies.
  const txt = (x) => {
    const parts = [];
    const re = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
    let m;
    while ((m = re.exec(x))) parts.push(m[1]);
    return parts;
  };
  const A = txt(a), B = txt(b);
  const removed = A.filter((t) => !B.includes(t));
  const added = B.filter((t) => !A.includes(t));
  return { removed, added, changed: removed.length + added.length };
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };

  if (cmd === "diff") {
    const before = get("--before"), after = get("--after");
    if (!before || !after) die("Usage: edit.js diff --before a.docx --after b.docx");
    const A = zip(); const za = new A(before), zb = new A(after);
    const d = diffXml(readEntry(za, "word/document.xml"), readEntry(zb, "word/document.xml"));
    console.log(JSON.stringify({ status: "ok", ...d }, null, 2));
    return;
  }

  const input = get("--input"), output = get("--output");
  if (!input || !output) die("Usage: edit.js <replace-text|fill-placeholders> --input in.docx --output out.docx [...]");
  if (!fs.existsSync(input)) die(`File not found: ${input}`);

  const A = zip(); const z = new A(input);
  let xml = readEntry(z, "word/document.xml");
  let changed = 0;

  if (cmd === "replace-text") {
    const find = get("--find"), replace = get("--replace");
    if (find == null) die("replace-text requires --find and --replace");
    const before = xml;
    xml = replaceText(xml, find, replace);
    changed = (before !== xml) ? 1 : 0;
  } else if (cmd === "fill-placeholders") {
    const dataRaw = get("--data") || get("--data-file");
    let data = {};
    if (dataRaw) {
      try { data = JSON.parse(fs.existsSync(dataRaw) ? fs.readFileSync(dataRaw, "utf8") : dataRaw); }
      catch (e) { die(`Invalid JSON data: ${e.message}`); }
    }
    const before = xml;
    xml = fillPlaceholders(xml, data);
    changed = (before !== xml) ? 1 : 0;
  } else if (cmd === "merge-runs") {
    const before = xml;
    xml = mergeRuns(xml);
    changed = (before !== xml) ? 1 : 0;
  } else {
    die(`Unknown edit command: ${cmd}`);
  }

  z.updateFile("word/document.xml", Buffer.from(xml, "utf8"));
  z.writeZip(output);
  console.log(JSON.stringify({ status: "ok", out: output, changed }));
}

main();
