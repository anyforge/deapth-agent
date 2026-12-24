#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// merge.js — Merge cover.pdf + body.pdf → final.pdf with QA checks (pdf-lib).
// Usage: node merge.js --cover cover.pdf --body body.pdf --out final.pdf [--title "..."]

const fs = require("fs");
const { PDFDocument } = require("pdf-lib");

async function merge(coverPath, bodyPath, outPath, title) {
  for (const [p, label] of [[coverPath, "cover"], [bodyPath, "body"]]) {
    if (!fs.existsSync(p)) return { status: "error", error: `${label} file not found: ${p}` };
  }
  const cover = await PDFDocument.load(fs.readFileSync(coverPath));
  const body = await PDFDocument.load(fs.readFileSync(bodyPath));
  const out = await PDFDocument.create();

  const coverPages = await out.copyPages(cover, cover.getPageIndices());
  const bodyPages = await out.copyPages(body, body.getPageIndices());
  for (const p of coverPages) out.addPage(p);
  for (const p of bodyPages) out.addPage(p);

  if (title) { out.setTitle(title); out.setProducer("deapth-pdf (pdf-lib)"); }

  fs.mkdirSync(require("path").dirname(require("path").resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, await out.save());

  const sizeKb = Math.round(fs.statSync(outPath).size / 1024);
  const totalPages = out.getPageCount();
  const warnings = [];
  if (coverPages.length !== 1) warnings.push(`Cover PDF has ${coverPages.length} pages (expected 1)`);
  if (sizeKb < 20) warnings.push(`Output is very small (${sizeKb} KB) — may have blank pages`);
  if (sizeKb > 50000) warnings.push(`Output is very large (${sizeKb} KB) — consider compressing images`);

  const report = { status: "ok", out: outPath, total_pages: totalPages, cover_pages: coverPages.length, body_pages: bodyPages.length, size_kb: sizeKb };
  if (warnings.length) report.warnings = warnings;
  return report;
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const cover = get("--cover"), body = get("--body"), out = get("--out"), title = get("--title") || "";
  if (!cover || !body || !out) { console.log("Usage: merge.js --cover cover.pdf --body body.pdf --out final.pdf [--title T]"); process.exit(1); }

  const r = await merge(cover, body, out, title);
  if (r.status === "error") { console.error(JSON.stringify(r)); process.exit(3); }
  console.log(JSON.stringify(r));
  console.log(`\n── Build complete ──────────────────────────────────────`);
  console.log(`  Output  : ${r.out}`);
  console.log(`  Pages   : ${r.total_pages} (${r.cover_pages} cover + ${r.body_pages} body)`);
  console.log(`  Size    : ${r.size_kb} KB`);
  if (r.warnings) { console.log("  ⚠  Warnings:"); for (const w of r.warnings) console.log(`     • ${w}`); }
  else console.log("  ✓  No issues detected");
}

main().catch((e) => { console.error(JSON.stringify({ status: "error", error: e.stack || String(e) })); process.exit(3); });
