#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// style_audit.js — Financial-formatting compliance checker for .xlsx (adm-zip + regex).
//
// Usage:
//   node style_audit.js input.xlsx [--json] [--summary]
//   node style_audit.js /tmp/xlsx_work/  (unpacked directory)
//
// Checks: style-system integrity, color-role violations, year-format, percent-value,
// style index out-of-range, fills[0]/fills[1] presence.
// Exit: 0 no violations, 1 violations / unreadable.

const fs = require("fs");
const path = require("path");
function die(msg, code = 1) { console.error(msg); process.exit(code); }

const BLUE_RGB = "000000ff", BLACK_RGB = "00000000", GREEN_RGB = "00008000";
const PERCENT_FMT_IDS = new Set([9, 10, 165, 170]);
const COMMA_FMT_IDS = new Set([3, 4, 167, 168]);
const TAG = (local) => `(?:[\\w]+:)?${local}\\b`;

function getAttr(attrs, name) { const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs); return m ? m[1] : undefined; }

function parseStyles(xml) {
  const numFmts = {};
  const numFmtsElem = xml.match(new RegExp(`<${TAG("numFmts")}([^>]*)>([\\s\\S]*?)<\\/${TAG("numFmts")}>`));
  let numFmtsDeclared = 0;
  if (numFmtsElem) {
    numFmtsDeclared = parseInt(getAttr(numFmtsElem[1], "count") || "0", 10);
    for (const m of numFmtsElem[2].matchAll(new RegExp(`<${TAG("numFmt")}([^>]*)/?>`))) {
      const id = parseInt(getAttr(m[1], "numFmtId") || "0", 10);
      numFmts[id] = getAttr(m[1], "formatCode") || "";
    }
  }

  const fonts = [];
  const fontsElem = xml.match(new RegExp(`<${TAG("fonts")}([^>]*)>([\\s\\S]*?)<\\/${TAG("fonts")}>`));
  let fontsDeclared = 0;
  if (fontsElem) {
    fontsDeclared = parseInt(getAttr(fontsElem[1], "count") || "0", 10);
    for (const m of fontsElem[2].matchAll(new RegExp(`<${TAG("font")}>([\\s\\S]*?)<\\/${TAG("font")}>`, "g"))) {
      const body = m[1];
      const color = body.match(new RegExp(`<${TAG("color")}([^>]*)/?>`));
      fonts.push({ rgb: color ? (getAttr(color[1], "rgb") || "").toLowerCase() : "", theme: color ? getAttr(color[1], "theme") : undefined, bold: /<b\/>|<b\b/.test(body) });
    }
  }

  const fills = [];
  const fillsElem = xml.match(new RegExp(`<${TAG("fills")}([^>]*)>([\\s\\S]*?)<\\/${TAG("fills")}>`));
  let fillsDeclared = 0;
  if (fillsElem) {
    fillsDeclared = parseInt(getAttr(fillsElem[1], "count") || "0", 10);
    for (const m of fillsElem[2].matchAll(new RegExp(`<${TAG("fill")}>([\\s\\S]*?)<\\/${TAG("fill")}>`, "g"))) {
      const pf = m[1].match(new RegExp(`<${TAG("patternFill")}([^>]*)/?>`));
      fills.push({ patternType: pf ? (getAttr(pf[1], "patternType") || "") : "" });
    }
  }

  const xfs = [];
  const xfsElem = xml.match(new RegExp(`<${TAG("cellXfs")}([^>]*)>([\\s\\S]*?)<\\/${TAG("cellXfs")}>`));
  let xfsDeclared = 0;
  if (xfsElem) {
    xfsDeclared = parseInt(getAttr(xfsElem[1], "count") || "0", 10);
    for (const m of xfsElem[2].matchAll(new RegExp(`<${TAG("xf")}([^>]*)/?>`))) {
      xfs.push({ numFmtId: parseInt(getAttr(m[1], "numFmtId") || "0", 10), fontId: parseInt(getAttr(m[1], "fontId") || "0", 10),
        fillId: parseInt(getAttr(m[1], "fillId") || "0", 10), borderId: parseInt(getAttr(m[1], "borderId") || "0", 10) });
    }
  }

  return { numFmts, numFmtsDeclared, numFmtsActual: Object.keys(numFmts).length, fonts, fontsDeclared, fontsActual: fonts.length,
    fills, fillsDeclared, fillsActual: fills.length, xfs, xfsDeclared, xfsActual: xfs.length };
}

function isBlue(f) { return f.rgb === BLUE_RGB; }
function isBlack(f) { return f.rgb === BLACK_RGB || (f.rgb === "" && f.theme !== undefined); }
function isGreen(f) { return f.rgb === GREEN_RGB; }
function isPercent(id, numFmts) { return PERCENT_FMT_IDS.has(id) || (numFmts[id] || "").includes("%"); }
function isComma(id, numFmts) { return COMMA_FMT_IDS.has(id) || /#,##/.test(numFmts[id] || ""); }
function looksLikeYear(v) { const n = parseFloat(v); return !isNaN(n) && n >= 1900 && n <= 2100; }

function loadSheets(target) {
  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }

  if (fs.statSync(target).isDirectory()) {
    const styles = fs.readFileSync(path.join(target, "xl/styles.xml"), "utf8");
    const wb = fs.readFileSync(path.join(target, "xl/workbook.xml"), "utf8");
    const rels = fs.readFileSync(path.join(target, "xl/_rels/workbook.xml.rels"), "utf8");
    const sheets = [];
    for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
      const tag = m[0];
      const name = (tag.match(/\bname="([^"]*)"/) || [])[1];
      const rid = (tag.match(/\br:id="([^"]+)"/) || [])[1];
      const rel = rels.match(new RegExp(`<Relationship\\b[^>]*\\bId="${rid}"[^>]*\\bTarget="([^"]*)"`));
      if (!rel) continue;
      let f = rel[1].replace(/^\//, "");
      f = f.startsWith("xl/") ? f : "xl/" + f;
      const full = path.join(target, f);
      if (fs.existsSync(full)) sheets.push({ name, xml: fs.readFileSync(full, "utf8") });
    }
    return { styles, sheets };
  }

  const z = new AdmZip(target);
  const styles = z.getEntry("xl/styles.xml").getData().toString("utf8");
  const wb = z.getEntry("xl/workbook.xml").getData().toString("utf8");
  const rels = z.getEntry("xl/_rels/workbook.xml.rels").getData().toString("utf8");
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = m[0];
    const name = (tag.match(/\bname="([^"]*)"/) || [])[1];
    const rid = (tag.match(/\br:id="([^"]+)"/) || [])[1];
    const rel = rels.match(new RegExp(`<Relationship\\b[^>]*\\bId="${rid}"[^>]*\\bTarget="([^"]*)"`));
    if (!rel) continue;
    let f = rel[1].replace(/^\//, "");
    f = f.startsWith("xl/") ? f : "xl/" + f;
    const e = z.getEntry(f);
    if (e) sheets.push({ name, xml: e.getData().toString("utf8") });
  }
  return { styles, sheets };
}

function audit(target) {
  const { styles, sheets } = loadSheets(target);
  const s = parseStyles(styles);
  const violations = [], warnings = [];

  // count integrity
  if (s.fontsDeclared !== s.fontsActual) violations.push({ type: "count_mismatch", element: "fonts", declared: s.fontsDeclared, actual: s.fontsActual, fix: `Update <fonts count="${s.fontsActual}">` });
  if (s.fillsDeclared !== s.fillsActual) violations.push({ type: "count_mismatch", element: "fills", declared: s.fillsDeclared, actual: s.fillsActual, fix: `Update <fills count="${s.fillsActual}">` });
  if (s.xfsDeclared !== s.xfsActual) violations.push({ type: "count_mismatch", element: "cellXfs", declared: s.xfsDeclared, actual: s.xfsActual, fix: `Update <cellXfs count="${s.xfsActual}">` });

  // fills[0]/fills[1]
  if (s.fills.length < 2) violations.push({ type: "missing_required_fills", detail: "fills[0] (none) and fills[1] (gray125) are required by OOXML spec", fix: "Prepend <fill><patternFill patternType='none'/></fill> and <fill><patternFill patternType='gray125'/></fill>" });
  else {
    if (s.fills[0].patternType !== "none") violations.push({ type: "fills_0_corrupted", detail: `fills[0] patternType='${s.fills[0].patternType}', must be 'none'` });
    if (s.fills[1].patternType !== "gray125") violations.push({ type: "fills_1_corrupted", detail: `fills[1] patternType='${s.fills[1].patternType}', must be 'gray125'` });
  }

  // per-cell checks
  let totalCells = 0, formulaCells = 0, inputCells = 0;
  const cellRe = new RegExp(`<${TAG("c")}([^>]*)>([\\s\\S]*?)<\\/${TAG("c")}>`, "g");
  for (const { name, xml } of sheets) {
    for (const m of xml.matchAll(cellRe)) {
      const attrs = m[1], inner = m[2];
      const ref = getAttr(attrs, "r") || "?";
      const sAttr = getAttr(attrs, "s");
      const hasFormula = new RegExp(`<${TAG("f")}[ >]`).test(inner);
      const v = (inner.match(new RegExp(`<${TAG("v")}[^>]*>([\\s\\S]*?)<\\/${TAG("v")}>`)) || [])[1];
      totalCells++;
      if (sAttr == null) continue;
      const sIdx = parseInt(sAttr, 10);
      if (isNaN(sIdx)) continue;

      if (sIdx >= s.xfs.length) {
        violations.push({ type: "style_index_out_of_range", sheet: name, cell: ref, s: sIdx, cellXfs_count: s.xfs.length,
          fix: `s=${sIdx} exceeds cellXfs count=${s.xfs.length}` });
        continue;
      }
      const xf = s.xfs[sIdx];
      if (xf.fontId >= s.fonts.length) { violations.push({ type: "font_index_out_of_range", sheet: name, cell: ref, fontId: xf.fontId, fonts_count: s.fonts.length, fix: `fontId=${xf.fontId} exceeds fonts count=${s.fonts.length}` }); continue; }
      const font = s.fonts[xf.fontId];

      if (hasFormula && isBlue(font)) {
        formulaCells++;
        violations.push({ type: "formula_cell_blue_font", sheet: name, cell: ref, s: sIdx,
          fix: "Formula cells must use black font (formula) or green font (cross-sheet ref)." });
      }
      if (!hasFormula && isBlack(font) && v != null && !font.bold && xf.numFmtId !== 0) {
        if (!isNaN(parseFloat(v))) warnings.push({ type: "numeric_input_may_lack_blue", sheet: name, cell: ref, s: sIdx, value: v, note: "Hardcoded numeric value has black font — if user-editable, use blue-font input style." });
      }
      if (v != null && looksLikeYear(v) && isComma(xf.numFmtId, s.numFmts)) {
        violations.push({ type: "year_with_comma_format", sheet: name, cell: ref, s: sIdx, value: v, numFmtId: xf.numFmtId,
          fix: "Year values must use numFmtId=1 (format '0') to display as 2024 not 2,024." });
      }
      if (v != null && isPercent(xf.numFmtId, s.numFmts)) {
        const pct = parseFloat(v);
        if (!isNaN(pct) && pct > 1.0) warnings.push({ type: "percent_value_gt_1", sheet: name, cell: ref, s: sIdx, value: v, displayed_as: `${(pct * 100).toFixed(0)}%`,
          note: `Value ${v} with percentage format displays as ${(pct * 100).toFixed(0)}%. Store as ${(pct / 100).toFixed(4)} if ${(pct).toFixed(0)}% is intended.` });
      }
      if (hasFormula) formulaCells++; else if (v != null) inputCells++;
    }
  }

  const summary = { total_cells_inspected: totalCells, formula_cells: formulaCells, input_cells: inputCells, violations: violations.length, warnings: warnings.length };
  return { violations, warnings, summary };
}

function main() {
  const argv = process.argv.slice(2);
  const target = argv.find((a) => !a.startsWith("--"));
  if (!target) die("Usage: style_audit.js <input.xlsx | unpacked_dir/> [--json] [--summary]");
  if (!fs.existsSync(target)) die(`File not found: ${target}`);

  const useJson = argv.includes("--json");
  const summaryOnly = argv.includes("--summary");
  const { violations, warnings, summary } = audit(target);

  if (useJson) { console.log(JSON.stringify({ violations, warnings, summary }, null, 2)); process.exit(summary.violations > 0 ? 1 : 0); }

  console.log(`Target     : ${target}`);
  console.log(`Cells      : ${summary.total_cells_inspected} inspected (${summary.formula_cells} formula, ${summary.input_cells} input)`);
  console.log(`Violations : ${summary.violations}`);
  console.log(`Warnings   : ${summary.warnings}`);
  if (!summaryOnly) {
    if (violations.length) { console.log("\n── Violations (must fix) ──"); for (const v of violations) console.log(`  [FAIL] [${v.sheet ? v.sheet + "!" + v.cell : v.element}] ${v.type}${v.fix ? ` — ${v.fix}` : ""}`); }
    if (warnings.length) { console.log("\n── Warnings (review recommended) ──"); for (const w of warnings) console.log(`  [WARN] [${w.sheet}!${w.cell}] ${w.type} — ${w.note}`); }
  }
  console.log("");
  if (summary.violations === 0) console.log(summary.warnings === 0 ? "PASS — Financial formatting is compliant" : `PASS with WARN — ${summary.warnings} warning(s) need review`);
  else { console.log(`FAIL — ${summary.violations} violation(s) must be fixed before delivery`); process.exit(1); }
}

main();
