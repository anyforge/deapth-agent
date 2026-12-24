#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// libreoffice_recalc.js — Tier-2 dynamic formula recalculation via LibreOffice headless.
// Opens the xlsx with the Calc engine, executes formulas, writes cached <v> values.
//
// Usage:
//   node libreoffice_recalc.js input.xlsx output.xlsx [--timeout 90]
//   node libreoffice_recalc.js --check
// Exit: 0 success, 2 LibreOffice not found, 1 recalculation failed.

const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

function findSoffice() {
  const candidates = [
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "soffice", "libreoffice",
  ];
  for (const c of candidates) {
    try { const r = spawnSync(c, ["--version"], { timeout: 10000 }); if (r.status === 0) return c; } catch {}
  }
  return null;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--check")) {
    const s = findSoffice();
    if (s) { console.log(`LibreOffice available: ${s}`); process.exit(0); }
    console.log("LibreOffice NOT available. Tier 2 dynamic validation requires LibreOffice.\n  macOS: brew install --cask libreoffice\n  Linux: sudo apt-get install -y libreoffice");
    process.exit(2);
  }

  const timeoutIdx = argv.indexOf("--timeout");
  const timeout = timeoutIdx >= 0 ? parseInt(argv[timeoutIdx + 1], 10) : 60;
  const pos = argv.filter((a) => !a.startsWith("--") && !(argv.indexOf(a) > 0 && argv[argv.indexOf(a) - 1] === "--timeout"));
  const [input, output] = pos;
  if (!input || !output) { console.log("Usage: libreoffice_recalc.js <input.xlsx> <output.xlsx> [--timeout 90]"); process.exit(1); }
  if (!fs.existsSync(input)) { console.error(`ERROR: Input file not found: ${input}`); process.exit(1); }

  const soffice = findSoffice();
  if (!soffice) {
    console.log("SKIP (Tier 2 unavailable): LibreOffice not found. Install LibreOffice to enable dynamic formula recalculation.");
    process.exit(2);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xlsx_recalc_"));
  const tmpInput = path.join(tmp, path.basename(input));
  fs.copyFileSync(input, tmpInput);

  const r = spawnSync(soffice, ["--headless", "--norestore", "--infilter=Calc MS Excel 2007 XML", "--convert-to", "xlsx", "--outdir", tmp, tmpInput], { timeout: timeout * 1000 });

  if (r.error) { console.error(`ERROR: LibreOffice binary not executable: ${soffice}`); process.exit(1); }
  if (r.status !== 0) { console.error(`ERROR: LibreOffice exited with code ${r.status}. stderr: ${(r.stderr || "").toString()}`); process.exit(1); }

  const stem = path.basename(tmpInput, path.extname(tmpInput));
  let tmpOutput = path.join(tmp, stem + ".xlsx");
  if (!fs.existsSync(tmpOutput)) {
    const found = fs.readdirSync(tmp).filter((f) => f.endsWith(".xlsx") && f !== path.basename(tmpInput));
    if (found.length) tmpOutput = path.join(tmp, found[0]);
    else { console.error("ERROR: LibreOffice succeeded but output file not found."); process.exit(1); }
  }

  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.copyFileSync(tmpOutput, output);
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`OK: Recalculation complete. Output: ${output}`);
  console.log(`\nNext step: node scripts/formula_check.js ${output}`);
  process.exit(0);
}

main();
