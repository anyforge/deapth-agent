#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// pptx_read.js — Extract text/outline from a .pptx (adm-zip + string XML).
// Replaces `python -m markitdown presentation.pptx` in the JS stack.
//
// Usage:
//   node pptx_read.js deck.pptx              # full text per slide
//   node pptx_read.js deck.pptx --outline    # titles only
//   node pptx_read.js deck.pptx --json       # machine-readable

const fs = require("fs");
function die(msg, code = 1) { console.error(msg); process.exit(code); }

function main() {
  const input = process.argv[2];
  if (!input) die("Usage: pptx_read.js <file.pptx> [--outline] [--json]");
  if (!fs.existsSync(input)) die(`File not found: ${input}`);

  let AdmZip;
  try { AdmZip = require("adm-zip"); } catch { die("Missing dependency. Run: npm install adm-zip (in scripts/)", 1); }

  const z = new AdmZip(input);

  // Slide order from presentation.xml -> sldIdLst -> rId, then rels -> slideN.xml
  const pres = z.getEntry("ppt/presentation.xml").getData().toString("utf8");
  const rels = z.getEntry("ppt/_rels/presentation.xml.rels").getData().toString("utf8");

  const ridToSlide = {};
  for (const m of rels.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]*)"/g)) {
    if (m[2].includes("slide")) ridToSlide[m[1]] = m[2].replace(/^\//, "").replace(/^ppt\//, "ppt/");
  }

  const slides = [];
  for (const m of pres.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)) {
    const rel = ridToSlide[m[1]];
    if (rel) slides.push(rel);
  }

  const extractText = (xml) => {
    const parts = [];
    for (const m of xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)) parts.push(m[1]);
    return parts.map((s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")).join("");
  };

  const outline = [];
  const full = [];
  slides.forEach((rel, i) => {
    const entry = z.getEntry(rel);
    if (!entry) return;
    const xml = entry.getData().toString("utf8");
    const text = extractText(xml);
    // First non-empty text run is treated as the title
    const runs = text.split("\n").filter((s) => s.trim());
    const title = runs[0] || "";
    outline.push({ slide: i + 1, title });
    full.push({ slide: i + 1, title, text });
  });

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ file: input, slide_count: full.length, slides: full }, null, 2));
  } else if (process.argv.includes("--outline")) {
    console.log(`=== Outline: ${input} ===`);
    for (const o of outline) console.log(`  ${o.slide}. ${o.title}`);
  } else {
    console.log(`=== PPTX Text: ${input} ===`);
    for (const s of full) {
      console.log(`\n--- Slide ${s.slide}${s.title ? ": " + s.title : ""} ---`);
      console.log(s.text);
    }
  }
}

main();
