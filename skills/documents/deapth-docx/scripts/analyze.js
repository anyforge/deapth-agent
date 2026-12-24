#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// analyze.js — Report the structure of an existing .docx (adm-zip + string XML).
// Usage: node analyze.js document.docx [--json]
// Exit: 0 success, 1 missing dep / file error.

const fs = require("fs");
function die(msg, code = 1) { console.error(msg); process.exit(code); }

function count(xml, re) { const m = xml.match(re); return m ? m.length : 0; }

function main() {
  const input = process.argv[2];
  if (!input) die("Usage: analyze.js <file.docx> [--json]");
  if (!fs.existsSync(input)) die(`File not found: ${input}`);

  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }

  const z = new AdmZip(input);
  const entries = z.getEntries().map((e) => e.entryName);
  const read = (n) => { const e = z.getEntry(n); return e ? e.getData().toString("utf8") : ""; };

  const doc = read("word/document.xml");
  const styles = read("word/styles.xml");

  const sectPr = count(doc, /<w:sectPr[ >]/g);
  const headerParts = entries.filter((n) => /^word\/header\d*\.xml$/.test(n)).length;
  const footerParts = entries.filter((n) => /^word\/footer\d*\.xml$/.test(n)).length;
  const images = entries.filter((n) => /^word\/media\//.test(n)).length;

  const report = {
    status: "ok",
    file: input,
    paragraphs: count(doc, /<w:p[ >]/g),
    tables: count(doc, /<w:tbl>/g),
    sections: sectPr,
    images,
    headers: headerParts,
    footers: footerParts,
    comments: entries.includes("word/comments.xml"),
    // Styles declared vs actually referenced in the document body
    styles_declared: count(styles, /<w:style [^>]*w:type="/g),
    drawings: count(doc, /<w:drawing>/g),
    fields: count(doc, /<w:fldChar /g),
    footnotes: entries.some((n) => /^word\/footnotes\.xml$/.test(n)),
  };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== DOCX Analysis: ${input} ===`);
    console.log(`Paragraphs: ${report.paragraphs}`);
    console.log(`Tables:     ${report.tables}`);
    console.log(`Sections:   ${report.sections}`);
    console.log(`Images:     ${report.images}`);
    console.log(`Headers:    ${report.headers}, Footers: ${report.footers}`);
    console.log(`Drawings:   ${report.drawings}, Fields: ${report.fields}`);
    console.log(`Comments:   ${report.comments}, Footnotes: ${report.footnotes}`);
  }
}

main();
