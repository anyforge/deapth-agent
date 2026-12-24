#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// xlsx_add_column.js — Add a column (formulas, numfmt, styles) to a worksheet in an unpacked xlsx.
//
// Usage:
//   node xlsx_add_column.js <work_dir> --col G --sheet "Budget FY2025" --header "% of Total" \
//     --formula '=F{row}/$F$10' --formula-rows 2:9 \
//     --total-row 10 --total-formula '=SUM(G2:G9)' --numfmt '0.0%' \
//     --border-row 10 --border-style medium
//
// Run on an UNPACKED directory (from xlsx_unpack.js). Repack with xlsx_pack.js.

const fs = require("fs");
const path = require("path");
const { colNumber, colLetter, findSheetFile, addSharedString, read, write } = require("./lib/helpers.js");

function die(msg, code = 1) { console.error(msg); process.exit(code); }

function getCellStyle(wsXml, col, row) {
  const m = wsXml.match(new RegExp(`<c\\b[^>]*\\br="${col}${row}"[^>]*>`));
  if (!m) return 0;
  const s = (m[0].match(/\bs="(\d+)"/) || [])[1];
  return s ? parseInt(s, 10) : 0;
}

function ensureNumfmtStyle(workDir, refStyleIdx, numfmtCode) {
  const stylesPath = path.join(workDir, "xl/styles.xml");
  let st = fs.readFileSync(stylesPath, "utf8");

  // Find or add numFmt
  let numfmtId = null;
  const nfRe = new RegExp(`<numFmt\\b[^>]*\\bnumFmtId="(\\d+)"[^>]*\\bformatCode="${numfmtCode.replace(/"/g, "&quot;")}"`);
  const existing = st.match(nfRe);
  if (existing) numfmtId = parseInt(existing[1], 10);

  if (numfmtId == null) {
    let maxId = 163;
    for (const m of st.matchAll(/<numFmt\b[^>]*\bnumFmtId="(\d+)"/g)) maxId = Math.max(maxId, parseInt(m[1], 10));
    numfmtId = maxId + 1;
    const nf = `<numFmt numFmtId="${numfmtId}" formatCode="${numfmtCode.replace(/"/g, "&quot;")}"/>`;
    if (st.includes("<numFmts")) {
      st = st.replace(/(<numFmts\b[^>]*>)/, (m, open) => open + nf);
      st = st.replace(/(<numFmts\b[^>]*\bcount=")(\d+)(")/, (m, p, c, q) => p + (parseInt(c, 10) + 1) + q);
    } else {
      st = st.replace(/(<styleSheet\b[^>]*>)/, `$1<numFmts count="1">${nf}</numFmts>`);
    }
  }

  // Clone cellXfs entry with new numFmtId
  const xfsMatch = st.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  const xfs = xfsMatch[1];
  const xfList = [...xfs.matchAll(/<xf\b([^>]*)\/?>/g)];
  const refXf = xfList[Math.min(refStyleIdx, xfList.length - 1)];
  if (!refXf) return refStyleIdx;
  const refAttrs = refXf[1];

  // Check existing xf with same ids + our numfmtId
  const refNumFmt = (refAttrs.match(/\bnumFmtId="(\d+)"/) || [])[1];
  const refFont = (refAttrs.match(/\bfontId="(\d+)"/) || [])[1];
  const refFill = (refAttrs.match(/\bfillId="(\d+)"/) || [])[1];
  const refBorder = (refAttrs.match(/\bborderId="(\d+)"/) || [])[1];

  let idx = 0;
  for (const x of xfList) {
    const a = x[1];
    if ((a.match(/\bnumFmtId="(\d+)"/) || [])[1] === String(numfmtId) &&
        (a.match(/\bfontId="(\d+)"/) || [])[1] === refFont &&
        (a.match(/\bfillId="(\d+)"/) || [])[1] === refFill &&
        (a.match(/\bborderId="(\d+)"/) || [])[1] === refBorder) return idx;
    idx++;
  }

  // Build new xf: clone ref attrs, set numFmtId + applyNumberFormat
  let newXf = refAttrs;
  newXf = newXf.replace(/\bnumFmtId="(\d+)"/, `numFmtId="${numfmtId}"`);
  if (!/\bnumFmtId="/.test(newXf)) newXf = `numFmtId="${numfmtId}" ${newXf}`;
  if (/\bapplyNumberFormat="[^"]*"/.test(newXf)) newXf = newXf.replace(/\bapplyNumberFormat="[^"]*"/, 'applyNumberFormat="true"');
  else newXf = newXf.replace(/>$/, '') + ' applyNumberFormat="true"';
  const newXfXml = `<xf ${newXf.trim()}/>`;

  st = st.replace(/<\/cellXfs>/, newXfXml + "</cellXfs>");
  st = st.replace(/(<cellXfs\b[^>]*\bcount=")(\d+)(")/, (m, p, c, q) => p + (parseInt(c, 10) + 1) + q);
  fs.writeFileSync(stylesPath, st, "utf8");
  return xfList.length;
}

function insertCellIntoRow(wsXml, rowNum, cellXml) {
  const rowRe = new RegExp(`(<row\\b[^>]*\\br="${rowNum}"[^>]*>)([\\s\\S]*?)(<\\/row>)`);
  if (!rowRe.test(wsXml)) return wsXml;
  return wsXml.replace(rowRe, (m, open, body, close) => open + body + cellXml + close);
}

function applyBorderToRow(workDir, wsXml, borderRow, borderStyle) {
  // Create a border with top style, clone each cell style in the row to use it.
  const stylesPath = path.join(workDir, "xl/styles.xml");
  let st = fs.readFileSync(stylesPath, "utf8");

  // 1. new border
  const borderXml = `<border><left/><right/><top style="${borderStyle}"/><bottom/><diagonal/></border>`;
  st = st.replace(/<\/borders>/, borderXml + "</borders>");
  st = st.replace(/(<borders\b[^>]*\bcount=")(\d+)(")/, (m, p, c, q) => p + (parseInt(c, 10) + 1) + q);
  const borderCount = parseInt((st.match(/<borders\b[^>]*\bcount="(\d+)"/) || [])[1], 10);
  const newBorderId = borderCount - 1;

  // 2. collect styles used in row
  const rowRe = new RegExp(`<row\\b[^>]*\\br="${borderRow}"[^>]*>([\\s\\S]*?)<\\/row>`);
  const rowBody = (wsXml.match(rowRe) || [])[1] || "";
  const usedStyles = new Set();
  for (const m of rowBody.matchAll(/<c\b[^>]*\bs="(\d+)"/g)) usedStyles.add(parseInt(m[1], 10));

  // 3. clone xf per style with new borderId
  const xfsMatch = st.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  const xfList = [...xfsMatch[1].matchAll(/<xf\b([^>]*)\/?>/g)];
  const remap = {};
  for (const oldS of usedStyles) {
    const refXf = xfList[Math.min(oldS, xfList.length - 1)];
    let attrs = refXf[1];
    attrs = attrs.replace(/\bborderId="(\d+)"/, `borderId="${newBorderId}"`);
    if (!/\bborderId="/.test(attrs)) attrs = `borderId="${newBorderId}" ${attrs}`;
    if (/\bapplyBorder="[^"]*"/.test(attrs)) attrs = attrs.replace(/\bapplyBorder="[^"]*"/, 'applyBorder="true"');
    else attrs = attrs.replace(/>$/, '') + ' applyBorder="true"';
    st = st.replace(/<\/cellXfs>/, `<xf ${attrs.trim()}/></cellXfs>`);
    st = st.replace(/(<cellXfs\b[^>]*\bcount=")(\d+)(")/, (m, p, c, q) => p + (parseInt(c, 10) + 1) + q);
    remap[oldS] = xfList.length;
    xfList.push({ 1: attrs }); // keep length in sync
  }

  // 4. apply remapped styles to cells in the row
  let ws = wsXml.replace(rowRe, (m) => m.replace(/<c\b([^>]*)\bs="(\d+)"/g, (cm, a, s) => {
    return remap[s] !== undefined ? `<c${a} s="${remap[s]}"` : cm;
  }));
  fs.writeFileSync(stylesPath, st, "utf8");
  return ws;
}

function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const workDir = argv.find((a, i) => !a.startsWith("--") && !["--col", "--sheet", "--header", "--formula", "--formula-rows", "--total-row", "--total-formula", "--numfmt", "--border-row", "--border-style"].includes(argv[i - 1]));
  if (!workDir) die("Usage: xlsx_add_column.js <work_dir> --col G [options]");

  const col = (get("--col") || "A").toUpperCase();
  const sheet = get("--sheet");
  const header = get("--header");
  const formula = get("--formula");
  const formulaRows = get("--formula-rows");
  const totalRow = get("--total-row");
  const totalFormula = get("--total-formula");
  const numfmt = get("--numfmt");
  const borderRow = get("--border-row");
  const borderStyle = get("--border-style") || "medium";

  const wsPath = findSheetFile(workDir, sheet);
  const wsAbs = path.isAbsolute(wsPath) ? wsPath : path.join(workDir, wsPath);
  let wsXml = fs.readFileSync(wsAbs, "utf8");
  let changes = 0;

  const prevCol = colNumber(col) > 1 ? colLetter(colNumber(col) - 1) : "A";

  console.log(`Adding column ${col} to ${path.basename(wsAbs)}`);

  // Header
  let headerIdx = null;
  if (header) {
    headerIdx = addSharedString(workDir, header);
    const headerStyle = getCellStyle(wsXml, prevCol, 1);
    wsXml = insertCellIntoRow(wsXml, 1, `<c r="${col}1" s="${headerStyle}" t="s"><v>${headerIdx}</v></c>`);
    changes++;
    console.log(`  ${col}1 = "${header}" (header, style=${headerStyle})`);
  }

  // Data style
  let dataStyle = null;
  if (formula && formulaRows) {
    const startRow = parseInt(formulaRows.split(":")[0], 10);
    dataStyle = numfmt ? ensureNumfmtStyle(workDir, getCellStyle(wsXml, prevCol, startRow), numfmt) : getCellStyle(wsXml, prevCol, startRow);
  }
  let totalStyle = null;
  if (totalRow && numfmt) totalStyle = ensureNumfmtStyle(workDir, getCellStyle(wsXml, prevCol, parseInt(totalRow, 10)), numfmt);

  // Formula cells
  if (formula && formulaRows) {
    const [start, end] = formulaRows.split(":").map((x) => parseInt(x, 10));
    for (let r = start; r <= end; r++) {
      const f = formula.replace(/\{row\}/g, String(r)).replace(/^=/, "");
      const cell = dataStyle != null ? `<c r="${col}${r}" s="${dataStyle}"><f>${f}</f></c>` : `<c r="${col}${r}"><f>${f}</f></c>`;
      wsXml = insertCellIntoRow(wsXml, r, cell);
      changes++;
    }
    console.log(`  ${col}${start}:${col}${end} = formulas (style=${dataStyle})`);
  }

  // Total formula
  if (totalRow && totalFormula) {
    const f = totalFormula.replace(/^=/, "");
    const cell = totalStyle != null ? `<c r="${col}${totalRow}" s="${totalStyle}"><f>${f}</f></c>` : `<c r="${col}${totalRow}"><f>${f}</f></c>`;
    wsXml = insertCellIntoRow(wsXml, parseInt(totalRow, 10), cell);
    changes++;
    console.log(`  ${col}${totalRow} = =${f} (style=${totalStyle})`);
  }

  // Update dimension
  wsXml = wsXml.replace(/(<dimension\b[^>]*\bref=")([^"]*)(")/g, (m, p, ref, q) => {
    if (ref.includes(":")) {
      const [start, end] = ref.split(":");
      const endColStr = (end.match(/^[A-Z]+/) || [""])[0];
      const endRowStr = (end.match(/\d+$/) || [""])[0];
      if (colNumber(col) > colNumber(endColStr)) { console.log(`  Dimension: ${ref} → ${start}:${col}${endRowStr}`); return p + `${start}:${col}${endRowStr}` + q; }
    }
    return m;
  });

  // Extend <cols> to cover new column
  const colsMatch = wsXml.match(/<cols\b[^>]*>([\s\S]*?)<\/cols>/);
  if (colsMatch) {
    const newColNum = colNumber(col);
    const covered = [...colsMatch[1].matchAll(/<col\b([^>]*)\/?>/g)].some((c) => {
      const min = parseInt((c[1].match(/\bmin="(\d+)"/) || [])[1] || "0", 10);
      const max = parseInt((c[1].match(/\bmax="(\d+)"/) || [])[1] || "0", 10);
      return min <= newColNum && newColNum <= max;
    });
    if (!covered) {
      const prevNum = colNumber(prevCol);
      const prevColDef = [...colsMatch[1].matchAll(/<col\b([^>]*)\/?>/g)].find((c) => {
        const min = parseInt((c[1].match(/\bmin="(\d+)"/) || [])[1] || "0", 10);
        const max = parseInt((c[1].match(/\bmax="(\d+)"/) || [])[1] || "0", 10);
        return min <= prevNum && prevNum <= max;
      });
      if (prevColDef) {
        let def = prevColDef[1];
        def = def.replace(/\bmin="(\d+)"/, `min="${newColNum}"`).replace(/\bmax="(\d+)"/, `max="${newColNum}"`);
        wsXml = wsXml.replace(/<\/cols>/, `<col ${def.trim()}/></cols>`);
        console.log(`  Added <col> definition for column ${col}`);
      }
    }
  }

  // Border on whole row
  if (borderRow) wsXml = applyBorderToRow(workDir, wsXml, parseInt(borderRow, 10), borderStyle);

  fs.writeFileSync(wsAbs, wsXml, "utf8");
  console.log(`\nDone. ${changes} cells added.`);
  console.log(`\nNext: node xlsx_pack.js ${workDir} output.xlsx`);
}

main();
