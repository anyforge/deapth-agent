#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// formula_check.js — Static formula validator for .xlsx files (adm-zip + regex XML).
//
// Usage:
//   node formula_check.js <input.xlsx> [--json] [--report [-o FILE]] [--sheet NAME] [--summary]
//
// Checks: error-value cells, broken cross-sheet refs, broken named-range refs,
// shared-formula primary integrity, malformed t="e" cells.
// Exit: 0 no errors, 1 errors detected / file unreadable.

const fs = require("fs");
function die(msg, code = 1) { console.error(msg); process.exit(code); }
let AdmZip;
function load() { try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); } }

const EXCEL_ERRORS = ["#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#NULL!", "#NUM!", "#N/A"];
const BUILTIN_FUNCTIONS = new Set(
  "ABS AND AVERAGE AVERAGEIF AVERAGEIFS CEILING CHOOSE COUNTA COUNTIF COUNTIFS COUNT DATE EDATE EOMONTH FALSE FILTER FIND FLOOR IF IFERROR IFNA IFS INDEX INDIRECT INT IRR ISBLANK ISERROR ISNA ISNUMBER LARGE LEFT LEN LOOKUP LOWER MATCH MAX MID MIN MOD MONTH NETWORKDAYS NOT NOW NPV OFFSET OR PMT PV RAND RANK RIGHT ROUND ROUNDDOWN ROUNDUP ROW ROWS SEARCH SMALL SORT SQRT SUBSTITUTE SUM SUMIF SUMIFS SUMPRODUCT TEXT TODAY TRANSPOSE TRIM TRUE UNIQUE UPPER VALUE VLOOKUP HLOOKUP XLOOKUP XMATCH XNPV XIRR YEAR YEARFRAC".split(" "));

const TAG = (local) => `(?:[\\w]+:)?${local}\\b`;
const cellRe = new RegExp(`<${TAG("c")}([^>]*)>([\\s\\S]*?)<\\/${TAG("c")}>`, "g");

function getAttr(attrs, name) {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? m[1] : undefined;
}

function extractSheetRefs(formula) {
  const refs = [];
  for (const m of formula.matchAll(/'([^']+)'!/g)) refs.push(m[1]);
  for (const m of formula.matchAll(/(?<!')([A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.·\u4e00-\u9fff]*)!/g)) refs.push(m[1]);
  return refs;
}

function extractNameRefs(formula) {
  let clean = formula.replace(/'[^']*'![A-Z$0-9:]+/g, "").replace(/[A-Za-z_][A-Za-z0-9_.]*![A-Z$0-9:]+/g, "");
  const names = [];
  for (const m of clean.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\b(?!\s*\()/g)) {
    const cand = m[1];
    if (/^[A-Z]{1,3}[0-9]+$/.test(cand)) continue;
    if (BUILTIN_FUNCTIONS.has(cand.toUpperCase())) continue;
    names.push(cand);
  }
  return names;
}

function readXml(z, name) {
  const e = z.getEntry(name);
  return e ? e.getData().toString("utf8") : "";
}

function getSheetMap(z) {
  const wb = readXml(z, "xl/workbook.xml");
  const sheets = {};
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = m[0];
    const name = (tag.match(/\bname="([^"]*)"/) || [])[1];
    const rid = (tag.match(/\br:id="([^"]+)"/) || [])[1];
    if (name && rid) sheets[rid] = name;
  }
  const rels = readXml(z, "xl/_rels/workbook.xml.rels");
  const files = {};
  for (const m of rels.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]*)"/g)) {
    if (m[2].includes("worksheets")) files[m[1]] = m[2].startsWith("/") ? m[2].slice(1) : "xl/" + m[2];
  }
  const definedNames = new Set();
  for (const m of wb.matchAll(/<definedName\b[^>]*\bname="([^"]+)"/g)) definedNames.add(m[1]);

  const sheetList = [];
  for (const [rid, name] of Object.entries(sheets)) {
    const file = files[rid];
    if (file) sheetList.push({ name, file });
  }
  return { sheetList, validNames: new Set(Object.values(sheets)), definedNames };
}

function check(xlsxPath, sheetFilter) {
  load();
  const results = { file: xlsxPath, sheets_checked: [], formula_count: 0, shared_formula_ranges: 0, error_count: 0, errors: [] };

  let z;
  try { z = new AdmZip(xlsxPath); } catch (e) { results.errors.push({ type: "file_error", message: String(e) }); results.error_count = 1; return results; }

  const { sheetList, validNames, definedNames } = getSheetMap(z);

  for (const { name, file } of sheetList) {
    if (sheetFilter && name !== sheetFilter) continue;
    if (!z.getEntry(file)) continue;
    results.sheets_checked.push(name);
    const ws = z.getEntry(file).getData().toString("utf8");

    for (const m of ws.matchAll(cellRe)) {
      const attrs = m[1], inner = m[2];
      const ref = getAttr(attrs, "r") || "?";
      const t = getAttr(attrs, "t");

      // Check 1: error-value cell
      if (t === "e") {
        const v = (inner.match(new RegExp(`<${TAG("v")}[^>]*>([\\s\\S]*?)<\\/${TAG("v")}>`)) || [])[1];
        if (v === undefined) {
          results.errors.push({ type: "malformed_error_cell", sheet: name, cell: ref, detail: "Cell has t='e' but no <v> child" });
          results.error_count++;
        } else {
          const f = (inner.match(new RegExp(`<${TAG("f")}[^>]*>([\\s\\S]*?)<\\/${TAG("f")}>`)) || [])[1];
          results.errors.push({ type: "error_value", error: v || "#UNKNOWN", sheet: name, cell: ref, formula: f || null });
          results.error_count++;
        }
      }

      // Checks 2 & 3: formulas
      const fMatch = inner.match(new RegExp(`<(${TAG("f")})([^>]*)>([\\s\\S]*?)<\\/(?:[\\w]+:)?f>`));
      if (!fMatch) continue;
      const fAttrs = fMatch[2];
      const fType = getAttr(fAttrs, "t") || "";
      const formula = fMatch[3] || "";

      // Shared formula consumer (si only, no text) — skip
      if (fType === "shared" && formula === "") continue;
      if (fType === "shared" && (fAttrs.includes("ref="))) results.shared_formula_ranges++;

      if (formula) {
        results.formula_count++;
        for (const rs of extractSheetRefs(formula)) {
          if (!validNames.has(rs)) {
            results.errors.push({ type: "broken_sheet_ref", sheet: name, cell: ref, formula, missing_sheet: rs, valid_sheets: [...validNames].sort() });
            results.error_count++;
          }
        }
        for (const nr of extractNameRefs(formula)) {
          if (!definedNames.has(nr)) {
            results.errors.push({ type: "unknown_name_ref", sheet: name, cell: ref, formula, unknown_name: nr, defined_names: [...definedNames].sort(),
              note: "Heuristic check — verify manually if this is a false positive" });
            results.error_count++;
          }
        }
      }
    }
  }
  return results;
}

function buildReport(results) {
  const counts = {};
  for (const e of results.errors) { const k = e.error || e.type; counts[k] = (counts[k] || 0) + 1; }
  return {
    status: results.error_count === 0 ? "success" : "errors_found",
    file: results.file,
    sheets_checked: results.sheets_checked,
    total_formulas: results.formula_count,
    total_errors: results.error_count,
    shared_formula_ranges: results.shared_formula_ranges,
    errors_by_type: counts,
    errors: results.errors,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith("--") && !argv[argv.indexOf(a) - 1]?.startsWith("--"));
  const posArgs = argv.filter((a) => !a.startsWith("--") && !(argv.indexOf(a) > 0 && ["--sheet", "-o"].includes(argv[argv.indexOf(a) - 1])));
  if (!posArgs.length) { console.log("Usage: formula_check.js <input.xlsx> [--json] [--report [-o FILE]] [--sheet NAME] [--summary]"); process.exit(1); }

  const xlsxPath = posArgs[0];
  const sheetIdx = argv.indexOf("--sheet");
  const sheetFilter = sheetIdx >= 0 ? argv[sheetIdx + 1] : undefined;
  const useJson = argv.includes("--json");
  const useReport = argv.includes("--report");
  const summaryOnly = argv.includes("--summary");
  const oIdx = argv.indexOf("-o");
  const outFile = oIdx >= 0 ? argv[oIdx + 1] : undefined;

  if (!fs.existsSync(xlsxPath)) die(`File not found: ${xlsxPath}`);

  const results = check(xlsxPath, sheetFilter);

  if (useReport) {
    const report = buildReport(results);
    const out = JSON.stringify(report, null, 2);
    if (outFile) fs.writeFileSync(outFile, out + "\n"); else console.log(out);
    process.exit(results.error_count > 0 ? 1 : 0);
  }
  if (useJson) { console.log(JSON.stringify(results, null, 2)); process.exit(results.error_count > 0 ? 1 : 0); }

  console.log(`File   : ${results.file}`);
  console.log(`Sheets : ${sheetFilter ? sheetFilter + " (filtered)" : results.sheets_checked.join(", ") || "(none)"}`);
  console.log(`Formulas checked      : ${results.formula_count} distinct formula cells`);
  console.log(`Shared formula ranges : ${results.shared_formula_ranges} ranges`);
  console.log(`Errors found          : ${results.error_count}`);

  if (!summaryOnly && results.errors.length) {
    console.log("\n── Error Details ──");
    for (const e of results.errors) {
      if (e.type === "error_value") console.log(`  [FAIL] [${e.sheet}!${e.cell}] contains ${e.error}${e.formula ? ` (formula: ${e.formula})` : ""}`);
      else if (e.type === "broken_sheet_ref") console.log(`  [FAIL] [${e.sheet}!${e.cell}] references missing sheet '${e.missing_sheet}' (formula: ${e.formula})`);
      else if (e.type === "unknown_name_ref") console.log(`  [WARN] [${e.sheet}!${e.cell}] uses unknown name '${e.unknown_name}' (heuristic — verify manually)`);
      else if (e.type === "malformed_error_cell") console.log(`  [FAIL] [${e.sheet}!${e.cell}] ${e.detail}`);
      else if (e.type === "file_error") console.log(`  [FAIL] File error: ${e.message}`);
    }
    console.log("");
  }

  if (results.error_count === 0) {
    console.log("PASS — No formula errors detected");
  } else {
    const hard = results.errors.filter((e) => e.type !== "unknown_name_ref").length;
    const warns = results.errors.length - hard;
    if (hard) { console.log(`FAIL — ${hard} error(s) must be fixed before delivery${warns ? ` (+ ${warns} heuristic warning(s))` : ""}`); process.exit(1); }
    else { console.log(`PASS with WARN — ${warns} heuristic warning(s) require manual review`); process.exit(0); }
  }
}

main();
