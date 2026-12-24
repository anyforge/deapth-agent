#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// xlsx_unpack.js — Unpack an .xlsx into a working directory for XML editing (adm-zip).
// Pretty-prints XML/.rels for readability (only adds inter-element whitespace).
//
// Usage: node xlsx_unpack.js <input.xlsx> <output_dir>

const fs = require("fs");
const path = require("path");
const { prettyXml } = require("./lib/helpers.js");

function die(msg, code = 1) { console.error(msg); process.exit(code); }

function main() {
  const [input, outDir] = process.argv.slice(2);
  if (!input || !outDir) die("Usage: xlsx_unpack.js <input.xlsx> <output_dir>");

  if (!fs.existsSync(input)) die(`ERROR: File not found: ${input}`);
  if (!/\.(xlsx|xlsm)$/i.test(input)) console.error(`WARNING: '${input}' does not have an .xlsx/.xlsm extension`);

  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  let z;
  try { z = new AdmZip(input); } catch (e) { die(`ERROR: '${input}' is not a valid ZIP/xlsx file`); }

  const entries = z.getEntries();
  // Path-traversal guard (zip-slip)
  for (const e of entries) {
    const p = path.resolve(outDir, e.entryName);
    if (!p.startsWith(path.resolve(outDir) + path.sep)) die(`ERROR: Zip entry '${e.entryName}' would escape target directory`);
  }

  z.extractAllTo(outDir, true);

  let xmlCount = 0;
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      if (fs.statSync(fp).isDirectory()) { walk(fp); continue; }
      if (f.endsWith(".xml") || f.endsWith(".rels")) {
        const raw = fs.readFileSync(fp, "utf8");
        fs.writeFileSync(fp, prettyXml(raw), "utf8");
        xmlCount++;
      }
    }
  };
  walk(outDir);

  console.log(`Unpacked '${input}' → '${outDir}'`);
  console.log(`Pretty-printed ${xmlCount} XML/rels files\n`);

  // Key files summary
  const keyFiles = ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml",
                    "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/sharedStrings.xml"];
  console.log("Key files to inspect/edit:");
  for (const f of keyFiles) {
    const full = path.join(outDir, f);
    console.log(fs.existsSync(full) ? `  ${f}  (${fs.statSync(full).size.toLocaleString()} bytes)` : `  ${f}  (not found)`);
  }
  const wsDir = path.join(outDir, "xl/worksheets");
  if (fs.existsSync(wsDir)) {
    console.log("\n  [Worksheets]");
    for (const f of fs.readdirSync(wsDir).filter((x) => x.endsWith(".xml")).sort()) {
      console.log(`    xl/worksheets/${f}`);
    }
  }

  // High-risk content
  const risky = {
    "xl/vbaProject.bin": "VBA macros — DO NOT modify",
    "xl/pivotTables": "Pivot tables — update source ranges carefully if shifting rows",
    "xl/charts": "Charts — update data ranges if shifting rows",
  };
  console.log("\n  [High-risk content:]");
  let found = false;
  for (const [p, warn] of Object.entries(risky)) {
    if (fs.existsSync(path.join(outDir, p))) { console.log(`    ⚠️  ${p} — ${warn}`); found = true; }
  }
  if (!found) console.log("    ✓ None (safe to edit)");
}

main();
