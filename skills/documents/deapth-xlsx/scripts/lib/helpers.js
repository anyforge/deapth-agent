// SPDX-License-Identifier: MIT
// lib/helpers.js — shared OOXML/SpreadsheetML string helpers for the deapth-xlsx scripts.
// Pure string manipulation (no XML DOM) so the original XML is preserved byte-for-byte
// except for the targeted change.

const fs = require("fs");
const path = require("path");

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

// --- Column index <-> letter -------------------------------------------------
function colNumber(s) {
  let n = 0;
  for (const c of String(s).toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64);
  return n;
}
function colLetter(n) {
  let r = "";
  while (n > 0) { n--; r = String.fromCharCode(65 + (n % 26)) + r; n = Math.floor(n / 26); }
  return r;
}

// --- Formula/range row shifting ----------------------------------------------
// Shift absolute/mixed row references (>= at) by delta. Skips quoted sheet names.
function shiftRefs(text, at, delta) {
  return text.replace(/(\$?)([A-Za-z]{1,3})(\$?)(\d+)/g, (m, dc, col, dr, row) => {
    let r = parseInt(row, 10);
    if (r >= at) r = Math.max(1, r + delta);
    return dc + col + dr + r;
  });
}
function shiftFormula(formula, at, delta) {
  if (typeof formula !== "string") return formula;
  const parts = formula.split(/('[^']*(?:''[^']*)*')/);
  return parts.map((seg, i) => (i % 2 === 1) ? seg : shiftRefs(seg, at, delta)).join("");
}
function shiftSqref(sqref, at, delta) {
  return String(sqref).split(/\s+/).map((part) => {
    if (part.includes(":")) {
      const idx = part.indexOf(":");
      return shiftFormula(part.slice(0, idx), at, delta) + ":" + shiftFormula(part.slice(idx + 1), at, delta);
    }
    return shiftFormula(part, at, delta);
  }).join(" ");
}

// --- Unpacked-dir file access ------------------------------------------------
function read(workDir, rel) {
  return fs.readFileSync(path.join(workDir, rel), "utf8");
}
function write(workDir, rel, content) {
  fs.writeFileSync(path.join(workDir, rel), content, "utf8");
}

// Locate the worksheet XML path for a sheet name (or first sheet if null).
function findSheetFile(workDir, sheetName) {
  const wb = read(workDir, "xl/workbook.xml");
  let rid = null;
  const sheetRe = /<sheet\b[^>]*>/g;
  let m;
  while ((m = sheetRe.exec(wb))) {
    const tag = m[0];
    const name = (tag.match(/\bname="([^"]*)"/) || [])[1];
    if (sheetName == null || name === sheetName) {
      const ridm = tag.match(/\br:id="([^"]+)"/) || tag.match(/\bid="([^"]+)"/);
      if (ridm) { rid = ridm[1]; break; }
    }
  }
  if (rid == null) throw new Error(`Sheet not found: ${sheetName}`);
  const rels = read(workDir, "xl/_rels/workbook.xml.rels");
  const relRe = new RegExp(`<Relationship\\b[^>]*\\bId="${rid}"[^>]*\\bTarget="([^"]*)"`);
  const rm = relRe.exec(rels);
  if (!rm) throw new Error(`Relationship not found: ${rid}`);
  let target = rm[1];
  if (target.startsWith("/")) target = target.slice(1);
  else if (target.startsWith("xl/")) { /* already relative to workDir */ }
  else if (target.startsWith("worksheets/")) target = "xl/" + target;
  else target = "xl/" + target;
  return path.join(workDir, target);
}

// --- Minimal XML pretty-print (safe: only adds inter-element whitespace) -------
function prettyXml(xml) {
  const tokens = xml.replace(/>\s*</g, ">\n<").split("\n");
  let depth = 0;
  const lines = [];
  for (const raw of tokens) {
    const t = raw.trim();
    if (!t) continue;
    const opens = (t.match(/<[^!?/][^>]*>/g) || []).length;
    const closes = (t.match(/<\/[^>]+>/g) || []).length;
    const selfClose = (t.match(/\/>/g) || []).length;
    const net = opens - closes - selfClose;
    lines.push("  ".repeat(Math.max(0, depth)) + t);
    depth += net;
  }
  return lines.join("\n") + "\n";
}

// --- sharedStrings helper ----------------------------------------------------
// Return (index) of an existing string, or append and return new index.
function addSharedString(workDir, text) {
  const ssPath = path.join(workDir, "xl/sharedStrings.xml");
  let ss = fs.readFileSync(ssPath, "utf8");

  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const tRe = /<si>\s*(?:<t[^>]*>([\s\S]*?)<\/t>|([\s\S]*?))<\/si>/g;
  // Simpler: match <si>...</si> blocks
  const siRe = /<si>[\s\S]*?<\/si>/g;
  let idx = 0, m;
  while ((m = siRe.exec(ss))) {
    const block = m[0];
    const t = (block.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
    if (t === text) return idx;
    idx++;
  }

  // Append new <si><t>...</t></si> before </sst>
  const tEl = text === text.trim()
    ? `<t>${esc(text)}</t>`
    : `<t xml:space="preserve">${esc(text)}</t>`;
  const newSi = `<si>${tEl}</si>`;
  ss = ss.replace(/<\/sst>/, `${newSi}</sst>`);
  // Update count / uniqueCount
  ss = ss.replace(/\bcount="(\d+)"/, (m2, c) => `count="${parseInt(c, 10) + 1}"`);
  ss = ss.replace(/\buniqueCount="(\d+)"/, (m2, c) => `uniqueCount="${parseInt(c, 10) + 1}"`);
  fs.writeFileSync(ssPath, ss, "utf8");
  return idx;
}

module.exports = {
  NS, REL_NS, colNumber, colLetter,
  shiftRefs, shiftFormula, shiftSqref,
  read, write, findSheetFile, prettyXml, addSharedString,
};
