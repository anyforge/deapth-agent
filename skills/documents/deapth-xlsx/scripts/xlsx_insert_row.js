#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// xlsx_insert_row.js — Insert a new data row into a worksheet in an unpacked xlsx.
//
// Usage:
//   node xlsx_insert_row.js <work_dir> --at 6 --sheet "Budget FY2025" \
//     --text A=Utilities --values B=3000 C=3000 D=3500 E=3500 \
//     --formula 'F=SUM(B{row}:E{row})' --copy-style-from 5
//
// Shifts rows >= at down by 1 (via xlsx_shift_rows.js), then inserts the new row.
// IMPORTANT: locate --at by searching for the label text in the worksheet XML, NOT the
// prompt's row number.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { colNumber, findSheetFile, addSharedString } = require("./lib/helpers.js");

function die(msg, code = 1) { console.error(msg); process.exit(code); }

function parseKv(specs) {
  const out = {};
  for (const spec of specs || []) {
    const i = spec.indexOf("=");
    if (i > 0) out[spec.slice(0, i).toUpperCase()] = spec.slice(i + 1);
  }
  return out;
}

function getRowStyles(wsXml, rowNum) {
  const m = wsXml.match(new RegExp(`<row\\b[^>]*\\br="${rowNum}"[^>]*>([\\s\\S]*?)<\\/row>`));
  if (!m) return {};
  const styles = {};
  for (const c of m[1].matchAll(/<c\b[^>]*\br="([A-Z]+)\d+"[^>]*\bs="(\d+)"/g)) styles[c[1]] = parseInt(c[2], 10);
  for (const c of m[1].matchAll(/<c\b([^>]*)\bs="(\d+)"[^>]*\br="([A-Z]+)\d+"/g)) styles[c[3]] = parseInt(c[2], 10);
  return styles;
}

function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const getMulti = (f) => {
    const i = argv.indexOf(f); if (i < 0) return [];
    const out = []; for (let j = i + 1; j < argv.length && !argv[j].startsWith("--"); j++) out.push(argv[j]);
    return out;
  };
  const workDir = argv.find((a, i) => !a.startsWith("--") && !["--at", "--sheet", "--text", "--values", "--formula", "--copy-style-from"].includes(argv[i - 1]));
  if (!workDir) die("Usage: xlsx_insert_row.js <work_dir> --at N [options]");

  const at = parseInt(get("--at"), 10);
  const sheet = get("--sheet");
  const textCells = parseKv(getMulti("--text"));
  const numCells = parseKv(getMulti("--values"));
  const formulaCells = parseKv(getMulti("--formula"));
  const copyFrom = get("--copy-style-from");

  if (isNaN(at)) die("--at is required");

  // Step 1: shift rows down
  console.log(`Step 1: Shifting rows >= ${at} down by 1...`);
  const script = path.join(__dirname, "xlsx_shift_rows.js");
  execFileSync(process.execPath, [script, workDir, "insert", String(at), "1"], { stdio: "inherit" });

  // Step 2: resolve ws path + reference styles
  const wsAbs = findSheetFile(workDir, sheet);
  let wsXml = fs.readFileSync(wsAbs, "utf8");
  let refStyles = {};
  if (copyFrom) { refStyles = getRowStyles(wsXml, parseInt(copyFrom, 10)); console.log(`Step 2: Copied styles from row ${copyFrom}: ${JSON.stringify(refStyles)}`); }

  // Step 3: add shared strings
  const textIndices = {};
  for (const [col, text] of Object.entries(textCells)) { textIndices[col] = addSharedString(workDir, text); console.log(`  Added shared string: "${text}" → index ${textIndices[col]}`); }

  // Re-read wsXml (sharedStrings write may change nothing in ws, but keep consistent)
  wsXml = fs.readFileSync(wsAbs, "utf8");

  // Step 4: build new row
  const allCols = [...new Set([...Object.keys(textCells), ...Object.keys(numCells), ...Object.keys(formulaCells)])].sort((a, b) => colNumber(a) - colNumber(b));
  let rowCells = "";
  for (const col of allCols) {
    let attrs = ` r="${col}${at}"`;
    if (col in refStyles) attrs += ` s="${refStyles[col]}"`;
    if (col in textCells) rowCells += `<c${attrs} t="s"><v>${textIndices[col]}</v></c>`;
    else if (col in numCells) rowCells += `<c${attrs}><v>${numCells[col]}</v></c>`;
    else if (col in formulaCells) { const f = formulaCells[col].replace(/\{row\}/g, String(at)).replace(/^=/, ""); rowCells += `<c${attrs}><f>${f}</f></c>`; }
  }
  const newRow = `<row r="${at}">${rowCells}</row>`;

  // Step 5: insert row at correct position in sheetData (sorted by row number)
  const sheetDataMatch = wsXml.match(/<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/);
  if (!sheetDataMatch) die("sheetData not found in worksheet");
  let body = sheetDataMatch[1];
  const rows = body.split(/(<row\b[^>]*>[\s\S]*?<\/row>)/).filter((s) => s.trim() !== "");
  let inserted = false;
  const out = [];
  for (const seg of rows) {
    if (!inserted) {
      const r = (seg.match(/<row\b[^>]*\br="(\d+)"/) || [])[1];
      if (r && parseInt(r, 10) > at) { out.push(newRow); inserted = true; }
    }
    out.push(seg);
  }
  if (!inserted) out.push(newRow);
  wsXml = wsXml.replace(/<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/, `<sheetData>${out.join("")}</sheetData>`);

  console.log(`\nStep 3: Inserted row ${at} with ${allCols.length} cells`);

  // Step 6: update dimension (already shifted by shift_rows; ensure width covers new cols)
  wsXml = wsXml.replace(/(<dimension\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => {
    if (ref.includes(":")) {
      const [start, end] = ref.split(":");
      const endCol = (end.match(/^[A-Z]+/) || [""])[0];
      const maxCol = Math.max(colNumber(endCol), ...allCols.map(colNumber));
      const maxLetter = colNumber(endCol) >= maxCol ? endCol : allCols.reduce((a, c) => (colNumber(c) >= colNumber(a) ? c : a), "A");
      if (maxLetter !== endCol) { console.log(`  Dimension: ${ref} → ${start}:${maxLetter}${end.match(/\d+$/)[0]}`); return p + `${start}:${maxLetter}${end.match(/\d+$/)[0]}` + q; }
    }
    return m;
  });

  fs.writeFileSync(wsAbs, wsXml, "utf8");
  console.log(`\nDone. Row ${at} inserted successfully.`);
  console.log(`\nNext: node xlsx_pack.js ${workDir} output.xlsx`);
}

main();
