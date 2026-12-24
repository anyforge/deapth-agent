#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// xlsx_pack.js — Pack a working directory back into a valid .xlsx (adm-zip).
// Validates XML well-formedness before packing.
//
// Usage: node xlsx_pack.js <source_dir> <output.xlsx>

const fs = require("fs");
const path = require("path");

function die(msg, code = 1) { console.error(msg); process.exit(code); }

function isWellFormed(xml) {
  // Basic tag-balance check without a full XML parser.
  const tags = [];
  const re = /<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;
  let m;
  const voidTags = new Set();
  while ((m = re.exec(xml))) {
    const [, close, name, , selfClose] = m;
    if (name.startsWith("?") || name.startsWith("!")) continue;
    if (selfClose) continue;
    if (close) {
      const top = tags.pop();
      if (top !== name) return false;
    } else {
      tags.push(name);
    }
  }
  return tags.length === 0;
}

function main() {
  const [srcDir, out] = process.argv.slice(2);
  if (!srcDir || !out) die("Usage: xlsx_pack.js <source_dir> <output.xlsx>");

  if (!fs.existsSync(srcDir)) die(`ERROR: Directory not found: ${srcDir}`);
  if (!fs.existsSync(path.join(srcDir, "[Content_Types].xml"))) {
    die(`ERROR: Missing [Content_Types].xml in ${srcDir} — required at the root of every valid xlsx package.`);
  }

  console.log("Validating XML files...");
  const bad = [];
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      if (fs.statSync(fp).isDirectory()) { walk(fp); continue; }
      if (f.endsWith(".xml") || f.endsWith(".rels")) {
        const raw = fs.readFileSync(fp, "utf8");
        if (!isWellFormed(raw)) bad.push(path.relative(srcDir, fp));
      }
    }
  };
  walk(srcDir);

  if (bad.length) {
    console.error("ERROR: The following files have XML parse errors:");
    for (const b of bad) console.error(`  ${b}`);
    die("\nFix all XML errors before packing. A malformed xlsx cannot be opened by Excel or LibreOffice.");
  }
  console.log("✓ All XML files are well-formed");

  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }

  const z = new AdmZip();
  let fileCount = 0;
  const addWalk = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      if (fs.statSync(fp).isDirectory()) { addWalk(fp); continue; }
      const arcname = path.relative(srcDir, fp).split(path.sep).join("/");
      z.addLocalFile(fp, path.dirname(arcname) === "." ? "" : path.dirname(arcname));
      fileCount++;
    }
  };
  addWalk(srcDir);
  z.writeZip(out);

  const size = fs.statSync(out).size;
  console.log(`Packed ${fileCount} files → '${out}' (${size.toLocaleString()} bytes)`);
  console.log("\nNext step: validate formulas:");
  console.log(`  node scripts/formula_check.js ${out}`);
}

main();
