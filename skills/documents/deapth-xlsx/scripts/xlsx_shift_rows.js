#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// xlsx_shift_rows.js — Shift all row references in an unpacked xlsx after insert/delete rows.
//
// Usage:
//   node xlsx_shift_rows.js <work_dir> insert 5 2   # rows 5+ shift down by 2
//   node xlsx_shift_rows.js <work_dir> delete 8 1   # rows 9+ shift up by 1
//
// Updates: worksheet row/cell refs + formulas, mergeCell, conditionalFormatting,
// dataValidation, dimension, chart ranges, table refs, pivot-cache source ranges.
// Note: named ranges (definedNames) and structured table refs are NOT updated — review manually.

const fs = require("fs");
const path = require("path");
const { shiftFormula, shiftSqref } = require("./lib/helpers.js");

function shiftChartRange(text, at, delta) {
  if (!text.includes("!")) return text;
  const bang = text.indexOf("!");
  return text.slice(0, bang + 1) + shiftFormula(text.slice(bang + 1), at, delta);
}

function shiftRowAttr(xml, at, delta) {
  // <row r="N"> — shift N if >= at
  return xml.replace(/(<row\b[^>]*\br=")(\d+)(")/g, (m, pre, r, post) => {
    const n = parseInt(r, 10);
    if (n >= at) return pre + Math.max(1, n + delta) + post;
    return m;
  });
}

function processWorksheet(xml, at, delta) {
  let changes = 0;
  const count = (n, o) => { if (n !== o) changes++; };

  // dimension / mergeCell / table refs / f ref attr
  xml = xml.replace(/(<dimension\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); count(n, ref); return p + n + q; });
  xml = xml.replace(/(<mergeCell\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); count(n, ref); return p + n + q; });
  xml = xml.replace(/(<f\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); count(n, ref); return p + n + q; });
  xml = xml.replace(/(<conditionalFormatting\b[^>]*\bsqref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); count(n, ref); return p + n + q; });
  xml = xml.replace(/(<dataValidation\b[^>]*\bsqref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); count(n, ref); return p + n + q; });

  // row r attributes
  const before = xml;
  xml = shiftRowAttr(xml, at, delta);
  if (xml !== before) changes++;

  // cell r attributes (A5 -> A6)
  xml = xml.replace(/(<c\b[^>]*\br=")([A-Z]+\d+)(")/g, (m, p, ref, q) => { const n = shiftFormula(ref, at, delta); count(n, ref); return p + n + q; });

  // formula text
  xml = xml.replace(/(<f\b[^>]*>)([\s\S]*?)(<\/f>)/g, (m, open, body, close) => {
    const n = shiftFormula(body, at, delta); count(n, body); return open + n + close;
  });

  return { xml, changes };
}

function processChart(xml, at, delta) {
  let changes = 0;
  const out = xml.replace(/(<(?:[^:>]+:)?f>)([^<]+)(<\/(?:[^:>]+:)?f>)/g, (m, o, inner, c) => {
    const n = shiftChartRange(inner, at, delta);
    if (n !== inner) changes++;
    return o + n + c;
  });
  return { xml: out, changes: changes > 0 ? 1 : 0 };
}

function processTable(xml, at, delta) {
  // root <table ref="...">
  let changes = 0;
  const out = xml.replace(/(<table\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); if (n !== ref) changes++; return p + n + q; });
  return { xml: out, changes };
}

function processPivotCache(xml, at, delta) {
  let changes = 0;
  const out = xml.replace(/(<(?:[^>]+:)?worksheetSource\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => { const n = shiftSqref(ref, at, delta); if (n !== ref) changes++; return p + n + q; });
  return { xml: out, changes };
}

function main() {
  const [workDir, operation, atStr, countStr] = process.argv.slice(2);
  if (!workDir || !operation || !atStr || !countStr) { console.log("Usage: xlsx_shift_rows.js <work_dir> insert|delete <at> <count>"); process.exit(1); }
  const at = parseInt(atStr, 10), count = parseInt(countStr, 10);
  if (!["insert", "delete"].includes(operation)) { console.error(`ERROR: operation must be 'insert' or 'delete', got '${operation}'`); process.exit(1); }
  const delta = operation === "insert" ? count : -count;
  if (!fs.existsSync(workDir)) { console.error(`ERROR: Directory not found: ${workDir}`); process.exit(1); }

  console.log(`Operation : ${operation} ${count} row(s) at row ${at} (delta=${delta >= 0 ? "+" : ""}${delta})`);
  let total = 0;

  const walk = (dir, fn, filter) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir).filter(filter || (() => true)).sort()) {
      const fp = path.join(dir, f);
      const { xml, changes } = fn(fs.readFileSync(fp, "utf8"), at, delta);
      if (changes) { fs.writeFileSync(fp, xml, "utf8"); total += changes; console.log(`  Updated ${changes} reference(s) in ${path.relative(workDir, fp)}`); }
    }
  };

  walk(path.join(workDir, "xl/worksheets"), processWorksheet, (f) => f.endsWith(".xml"));
  walk(path.join(workDir, "xl/charts"), processChart, (f) => f.endsWith(".xml"));
  walk(path.join(workDir, "xl/tables"), processTable, (f) => f.endsWith(".xml"));
  walk(path.join(workDir, "xl/pivotCaches"), processPivotCache, (f) => f.includes("Definition") && f.endsWith(".xml"));

  console.log(`\nTotal changes: ${total}`);
  console.log("\nIMPORTANT: Review named ranges in xl/workbook.xml <definedNames> manually.");
  console.log("           Structured table references (Table[@Col]) are NOT updated.");
  console.log("\nNext: node xlsx_pack.js <work_dir> output.xlsx  &&  node formula_check.js output.xlsx");
}

main();
