#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// xlsx_reader.js — Structure discovery and data analysis for Excel/CSV files (SheetJS).
//
// Usage:
//   node xlsx_reader.js <file>                 # full structure report
//   node xlsx_reader.js <file> --sheet Sales   # analyze one sheet
//   node xlsx_reader.js <file> --json          # machine-readable output
//   node xlsx_reader.js <file> --quality       # data quality audit only
//
// Supports .xlsx, .xlsm, .csv, .tsv. Never modifies the source file.
// Exit: 0 success, 1 file not found / unsupported / encoding failure.

const fs = require("fs");
const path = require("path");

function die(msg, code = 1) { console.error(`ERROR: ${msg}`); process.exit(code); }
let XLSX;
function load() { try { XLSX = require("xlsx"); } catch { die("Missing dependency. Run: npm install xlsx (in scripts/)", 1); } }

function detectAndLoad(file, sheetFilter) {
  load();
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const ext = path.extname(file).toLowerCase();

  if (ext === ".xlsx" || ext === ".xlsm") {
    const wb = XLSX.readFile(file, { cellDates: false });
    const sheets = {};
    for (const name of wb.SheetNames) {
      if (sheetFilter && name !== sheetFilter) continue;
      sheets[name] = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null });
    }
    return sheets;
  }
  if (ext === ".csv" || ext === ".tsv") {
    const wb = XLSX.readFile(file, { type: "string", raw: true });
    const name = wb.SheetNames[0];
    const ws = wb.Sheets[name];
    return { [path.basename(file, ext)]: XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) };
  }
  if (ext === ".xls") throw new Error(".xls is a legacy binary format not supported. Save as .xlsx and retry.");
  throw new Error(`Unsupported file format: ${ext}. Supported: .xlsx, .xlsm, .csv, .tsv`);
}

// Build a rectangular matrix from array-of-arrays (pad ragged rows).
function toMatrix(aoa) {
  const ncol = Math.max(0, ...aoa.map((r) => (r ? r.length : 0)));
  return aoa.map((r) => {
    const row = (r || []).slice();
    while (row.length < ncol) row.push(null);
    return row;
  });
}

function exploreStructure(sheets) {
  const result = {};
  for (const [name, aoa] of Object.entries(sheets)) {
    const mat = toMatrix(aoa);
    const nrows = mat.length;
    const headers = nrows ? mat[0].map((c, i) => (c == null ? `Column${i + 1}` : String(c))) : [];
    const data = mat.slice(1);

    const nullCounts = {};
    headers.forEach((h, c) => {
      const cnt = data.filter((r) => r[c] == null || r[c] === "").length;
      if (cnt > 0) nullCounts[h] = { count: cnt, pct: Math.round((cnt / Math.max(nrows - 1, 1)) * 1000) / 10 };
    });

    result[name] = {
      shape: { rows: nrows, cols: headers.length },
      columns: headers,
      dtypes: inferDtypes(data, headers),
      null_columns: nullCounts,
      preview: data.slice(0, 5).map((r) => Object.fromEntries(r.map((v, i) => [headers[i], v]))),
    };
  }
  return result;
}

function inferDtypes(data, headers) {
  const dtypes = {};
  headers.forEach((h, c) => {
    const vals = data.map((r) => r[c]).filter((v) => v != null && v !== "");
    if (!vals.length) { dtypes[h] = "empty"; return; }
    const allNum = vals.every((v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))));
    dtypes[h] = allNum ? "number" : "string";
  });
  return dtypes;
}

function auditQuality(sheets) {
  const findings = {};
  for (const [name, aoa] of Object.entries(sheets)) {
    const mat = toMatrix(aoa);
    const headers = mat.length ? mat[0].map((c, i) => (c == null ? `Column${i + 1}` : String(c))) : [];
    const data = mat.slice(1);
    const sf = [];

    // Nulls
    headers.forEach((h, c) => {
      const cnt = data.filter((r) => r[c] == null || r[c] === "").length;
      if (cnt > 0) sf.push({ type: "null_values", column: h, count: cnt, pct: Math.round((cnt / Math.max(data.length, 1)) * 1000) / 10,
        note: `Column '${h}' has ${cnt} null values. If this column contains Excel formulas, nulls may indicate the formula cache was never populated.` });
    });

    // Duplicate rows
    const seen = new Set();
    let dup = 0;
    for (const r of data) { const k = JSON.stringify(r); if (seen.has(k)) dup++; else seen.add(k); }
    if (dup > 0) sf.push({ type: "duplicate_rows", count: dup, note: `${dup} fully duplicate rows found.` });

    // Mixed-type columns
    headers.forEach((h, c) => {
      const vals = data.map((r) => r[c]).filter((v) => v != null && v !== "");
      const convertible = vals.filter((v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)))).length;
      if (convertible > 0 && convertible < vals.length) {
        sf.push({ type: "mixed_type", column: h, convertible_to_numeric: convertible, non_convertible: vals.length - convertible,
          note: `Column '${h}' appears to contain mixed types: ${convertible} numeric, ${vals.length - convertible} not.` });
      }
    });

    // Year columns stored as float
    headers.forEach((h, c) => {
      const lower = String(h).toLowerCase();
      if (!/(year|yr|年)/.test(lower)) return;
      const nums = data.map((r) => Number(r[c])).filter((v) => !isNaN(v));
      if (nums.length && nums.every((v) => v >= 1900 && v <= 2200) && nums.some((v) => !Number.isInteger(v))) {
        sf.push({ type: "year_as_float", column: h, note: `Column '${h}' appears to be a year stored as float (e.g. 2024.0). Convert to clean integer strings.` });
      }
    });

    // Outliers via IQR
    headers.forEach((h, c) => {
      const nums = data.map((r) => Number(r[c])).filter((v) => !isNaN(v)).sort((a, b) => a - b);
      if (nums.length < 4) return;
      const q1 = nums[Math.floor((nums.length - 1) * 0.25)];
      const q3 = nums[Math.floor((nums.length - 1) * 0.75)];
      const iqr = q3 - q1;
      if (iqr === 0) return;
      const out = nums.filter((v) => v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr).length;
      if (out > 0) sf.push({ type: "outliers_iqr", column: h, count: out, note: `Column '${h}' has ${out} potential outlier(s) (outside 1.5×IQR).` });
    });

    findings[name] = sf;
  }
  return findings;
}

function computeStats(sheets) {
  const stats = {};
  for (const [name, aoa] of Object.entries(sheets)) {
    const mat = toMatrix(aoa);
    const headers = mat.length ? mat[0].map((c, i) => (c == null ? `Column${i + 1}` : String(c))) : [];
    const data = mat.slice(1);
    const s = {};
    headers.forEach((h, c) => {
      const nums = data.map((r) => Number(r[c])).filter((v) => !isNaN(v));
      if (!nums.length) return;
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      s[h] = { count: nums.length, mean: +mean.toFixed(4), min: Math.min(...nums), max: Math.max(...nums) };
    });
    stats[name] = s;
  }
  return stats;
}

function renderReport(file, structure, quality, stats) {
  const lines = [];
  const p = (x) => lines.push(x);
  p("=".repeat(60));
  p(`ANALYSIS REPORT: ${path.basename(file)}`);
  p("=".repeat(60));

  const sheetList = Object.keys(structure);
  const totalRows = sheetList.reduce((a, s) => a + structure[s].shape.rows, 0);
  p(`\nSheets (${sheetList.length}): ${sheetList.join(", ")}`);
  p(`Total rows across all sheets: ${totalRows.toLocaleString()}`);

  for (const [name, info] of Object.entries(structure)) {
    p(`\n${"─".repeat(50)}`);
    p(`Sheet: ${name}`);
    p(`${"─".repeat(50)}`);
    p(`  Size: ${info.shape.rows} rows × ${info.shape.cols} cols`);
    p(`  Columns: ${info.columns.join(", ")}`);
    p("\n  Column types:");
    for (const [col, dt] of Object.entries(info.dtypes)) p(`    ${col}: ${dt}`);
    if (Object.keys(info.null_columns).length) {
      p("\n  Null values:");
      for (const [col, n] of Object.entries(info.null_columns)) p(`    ${col}: ${n.count} nulls (${n.pct}%)`);
    } else p("\n  Null values: none");

    const ss = stats[name] || {};
    const numCols = Object.keys(ss);
    if (numCols.length) {
      p("\n  Numeric column statistics:");
      for (const col of numCols.slice(0, 6)) {
        const c = ss[col];
        p(`    ${col}: count=${c.count}  mean=${c.mean}  min=${c.min}  max=${c.max}`);
      }
      if (numCols.length > 6) p(`    ... and ${numCols.length - 6} more numeric columns`);
    }

    const q = quality[name] || [];
    if (q.length) { p(`\n  Data quality issues (${q.length} found):`); for (const f of q) p(`    [${f.type.toUpperCase()}] ${f.note}`); }
    else p("\n  Data quality: no issues found");
  }

  const issueCount = Object.values(quality).reduce((a, v) => a + v.length, 0);
  p("\n" + "=".repeat(60));
  p(issueCount === 0 ? "RESULT: No data quality issues detected." : `RESULT: ${issueCount} data quality issue(s) found.`);
  p("=".repeat(60));
  return lines.join("\n");
}

function main() {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith("--"));
  if (!file) die("Usage: xlsx_reader.js <file> [--sheet NAME] [--json] [--quality]");

  const sheetIdx = argv.indexOf("--sheet");
  const sheetFilter = sheetIdx >= 0 ? argv[sheetIdx + 1] : undefined;
  const useJson = argv.includes("--json");
  const qualityOnly = argv.includes("--quality");

  let sheets;
  try { sheets = detectAndLoad(file, sheetFilter); }
  catch (e) { die(e.message); }

  const structure = exploreStructure(sheets);
  const quality = auditQuality(sheets);
  const stats = qualityOnly ? {} : computeStats(sheets);

  if (useJson) {
    console.log(JSON.stringify({ file, structure, quality, stats }, null, 2));
  } else {
    console.log(renderReport(file, structure, quality, stats));
  }
}

main();
