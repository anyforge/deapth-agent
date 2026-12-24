#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// preview.js — Extract readable text from a .docx for inspection (adm-zip).
// Usage: node preview.js document.docx
// Exit: 0 success, 1 missing dep / file error.

const fs = require("fs");
function die(msg, code = 1) { console.error(msg); process.exit(code); }

function main() {
  const input = process.argv[2];
  if (!input) die("Usage: preview.js <file.docx>");
  if (!fs.existsSync(input)) die(`File not found: ${input}`);

  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }

  const z = new AdmZip(input);
  const e = z.getEntry("word/document.xml");
  if (!e) die("Not a valid .docx (missing word/document.xml)");

  const xml = e.getData().toString("utf8");

  // Extract paragraphs: split on </w:p>, pull <w:t> text from each.
  const paras = xml.split(/<\/w:p>/).map((p) => {
    const texts = [];
    const re = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
    let m;
    while ((m = re.exec(p))) texts.push(m[1]);
    const s = texts.join("").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    return s;
  }).filter((s) => s.trim() !== "");

  const words = paras.join(" ").split(/\s+/).filter(Boolean).length;
  const bytes = fs.statSync(input).size;

  console.log(`=== DOCX Preview: ${require("path").basename(input)} ===`);
  console.log(`File size: ${(bytes / 1024).toFixed(1)} KB`);
  console.log(`Paragraphs: ${paras.length}, Words: ~${words}`);
  console.log("---");
  console.log(paras.join("\n"));
}

main();
