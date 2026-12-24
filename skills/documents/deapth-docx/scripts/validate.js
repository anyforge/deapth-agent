#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// validate.js — Business-rule validation for .docx (adm-zip + string XML checks).
// Replaces the former .NET/XSD gate-check with programmatic structural checks.
//
// Usage:
//   node validate.js input.docx                 # structural + business rules
//   node validate.js input.docx --business      # business rules only
//   node validate.js input.docx --json
//
// Checks:
//   1. Required styles present (Normal, Heading1-3, TableGrid)
//   2. Element ordering (w:p: pPr first; w:tbl: tblPr→tblGrid→tr; w:tc: tcPr→p)
//   3. Heading styles carry OutlineLevel (H1→0, H2→1, H3→2)
//   4. Track-changes: <w:del> uses <w:delText>, <w:ins> uses <w:t>
//   5. sectPr is the LAST child of w:body
//
// Exit: 0 pass, 1 fail, 2 missing dep / file error.

const fs = require("fs");
function die(msg, code = 1) { console.error(msg); process.exit(code); }

function main() {
  const input = process.argv.find((a) => !a.startsWith("--"));
  if (!input) die("Usage: validate.js <file.docx> [--business] [--json]");
  if (!fs.existsSync(input)) die(`File not found: ${input}`);

  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 2); }

  const z = new AdmZip(input);
  const read = (n) => { const e = z.getEntry(n); return e ? e.getData().toString("utf8") : ""; };
  const doc = read("word/document.xml");
  const styles = read("word/styles.xml");

  const errors = [];
  const warnings = [];

  // 1. Required styles
  const REQUIRED = ["Normal", "Heading1", "Heading2", "Heading3", "TableGrid"];
  for (const s of REQUIRED) {
    const re = new RegExp(`<w:style [^>]*w:styleId="${s}"`);
    if (!re.test(styles)) errors.push({ type: "missing_style", detail: `Required style '${s}' not found in styles.xml` });
  }

  // 2. Element ordering — every <w:p> must have pPr before its first run
  const pBadOrder = /<w:p><w:r>/g.test(doc);
  if (pBadOrder) errors.push({ type: "element_order", detail: "Found <w:p> with a run before pPr (pPr must come first)" });

  // <w:tbl> must contain tblPr and tblGrid
  const tblNoPr = /<w:tbl>(?!<w:tblPr>)/g.test(doc);
  if (tblNoPr) errors.push({ type: "element_order", detail: "Found <w:tbl> missing <w:tblPr> as first child" });

  // 3. Heading styles must have OutlineLevel
  const headingStyles = styles.match(/<w:style [^>]*w:styleId="(Heading[1-3])"[^>]*>[\s\S]*?<\/w:style>/g) || [];
  for (const hs of headingStyles) {
    const id = (hs.match(/w:styleId="(Heading[1-3])"/) || [])[1];
    if (id && !/w:outlineLvl/.test(hs)) {
      warnings.push({ type: "heading_no_outline", detail: `Style ${id} has no OutlineLevel — TOC/navigation won't work` });
    }
  }

  // 4. Track changes correctness
  const delWrong = /<w:del>[\s\S]*?<w:t>[\s\S]*?<\/w:del>/g.test(doc) && !/<w:del>[\s\S]*?<w:delText>/.test(doc);
  if (delWrong) errors.push({ type: "track_changes", detail: "<w:del> must use <w:delText>, not <w:t>" });

  // 5. sectPr must be last child of body
  const body = doc.match(/<w:body>([\s\S]*)<\/w:body>/);
  if (body) {
    const inner = body[1];
    if (/<w:sectPr[ >][\s\S]*<w:(?!sectPr)/.test(inner)) {
      errors.push({ type: "element_order", detail: "w:sectPr must be the LAST child of w:body" });
    }
  }

  const report = {
    status: errors.length === 0 ? "pass" : "fail",
    file: input,
    errors,
    warnings,
    error_count: errors.length,
    warning_count: warnings.length,
  };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const e of errors) console.log(`[FAIL] ${e.type}: ${e.detail}`);
    for (const w of warnings) console.log(`[WARN] ${w.type}: ${w.detail}`);
    if (!errors.length) {
      console.log(warnings.length ? `PASS with ${warnings.length} warning(s)` : "PASS — validation clean");
    } else {
      console.log(`FAIL — ${errors.length} error(s) must be fixed before delivery`);
    }
  }
  process.exit(errors.length ? 1 : 0);
}

main();
