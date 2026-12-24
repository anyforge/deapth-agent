#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// reformat_parse.js — Convert an existing document into content.json (hand-off to the CREATE pipeline).
//
// Usage:
//   node reformat_parse.js --input doc.md --out content.json
//   node reformat_parse.js --input old.pdf --out content.json     (pdfjs-dist text extraction)
//   node reformat_parse.js --input data.json --out content.json   (pass-through)
//
// Supported: .md .txt .pdf .json. Exit: 0 success, 1 bad args, 3 parse error.

const fs = require("fs");
const path = require("path");

const VALID_TYPES = new Set(["h1", "h2", "h3", "body", "bullet", "numbered", "callout", "table", "image", "code", "math", "divider", "caption", "pagebreak", "spacer"]);

function mdInline(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/__(.+?)__/g, "<b>$1</b>")
    .replace(/\*(.+?)\*/g, "<i>$1</i>")
    .replace(/_(.+?)_/g, "<i>$1</i>")
    .replace(/`(.+?)`/g, "$1")
    .replace(/\[(.+?)\]\(.+?\)/g, "$1");
}

function parseMarkdown(text) {
  const blocks = [];
  const lines = text.split(/\r?\n/);
  let para = [];
  const flush = () => { const t = para.join(" ").trim(); if (t) blocks.push({ type: "body", text: mdInline(t) }); para = []; };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i], stripped = line.trim();
    if (!stripped) { flush(); i++; continue; }

    const h = stripped.match(/^(#{1,3})\s+(.*)/);
    if (h) { flush(); blocks.push({ type: { 1: "h1", 2: "h2", 3: "h3" }[h[1].length], text: mdInline(h[2]) }); i++; continue; }

    if (stripped.startsWith("$$")) {
      flush();
      let expr = stripped.slice(2).replace(/\$$/, "").trim();
      if (expr) { blocks.push({ type: "math", text: expr }); i++; }
      else { const ml = []; i++; while (i < lines.length && lines[i].trim() !== "$$") { ml.push(lines[i]); i++; } i++; blocks.push({ type: "math", text: ml.join("\n").trim() }); }
      continue;
    }

    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      flush(); const fence = stripped.slice(0, 3); const cl = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) { cl.push(lines[i]); i++; }
      i++; blocks.push({ type: "code", text: cl.join("\n") });
      continue;
    }

    if (stripped.startsWith(">")) { flush(); blocks.push({ type: "callout", text: mdInline(stripped.replace(/^>\s*/, "")) }); i++; continue; }
    if (/^[-*+]\s+/.test(stripped)) { flush(); blocks.push({ type: "bullet", text: mdInline(stripped.replace(/^[-*+]\s+/, "")) }); i++; continue; }
    if (/^\d+\.\s+/.test(stripped)) { flush(); blocks.push({ type: "numbered", text: mdInline(stripped.replace(/^\d+\.\s+/, "")) }); i++; continue; }

    if (stripped.startsWith("|")) {
      flush(); const tableLines = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) { tableLines.push(lines[i].trim()); i++; }
      const dataRows = tableLines.filter((r) => !/^\|[-:| ]+\|$/.test(r));
      const parsed = dataRows.map((r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      if (parsed.length >= 2) blocks.push({ type: "table", headers: parsed[0], rows: parsed.slice(1) });
      else if (parsed.length === 1) blocks.push({ type: "body", text: parsed[0].join(" | ") });
      continue;
    }

    if (/^[-*_]{3,}$/.test(stripped)) { flush(); blocks.push({ type: "spacer", pt: 16 }); i++; continue; }

    para.push(stripped); i++;
  }
  flush();
  return blocks;
}

function parsePlain(text) {
  const blocks = [];
  for (const paraRaw of text.split(/\n{2,}/)) {
    const para = paraRaw.trim();
    if (!para) continue;
    const lines = para.split(/\r?\n/);
    if (lines.length === 1 && para.length < 80 && (para === para.toUpperCase() || /^[A-Z][^.!?]*$/.test(para))) {
      blocks.push({ type: "h1", text: para }); continue;
    }
    if (/^([-•*])\s+/.test(lines[0])) { for (const l of lines) { const t = l.replace(/^[-•*]\s+/, "").trim(); if (t) blocks.push({ type: "bullet", text: t }); } continue; }
    blocks.push({ type: "body", text: lines.join(" ") });
  }
  return blocks;
}

async function parsePdf(pdfPath) {
  let pdfjs;
  try { pdfjs = require("pdfjs-dist/legacy/build/pdf.js"); }
  catch { throw new Error("pdfjs-dist not installed. Run: npm install pdfjs-dist (in scripts/)"); }

  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    pages.push(tc.items.map((it) => it.str).join(" ").trim());
  }
  return parsePlain(pages.join("\n\n"));
}

function validateContentJson(data) {
  const valid = [], warnings = [];
  (Array.isArray(data) ? data : []).forEach((b, i) => {
    if (!b || typeof b !== "object") { warnings.push(`Block ${i}: not an object, skipped`); return; }
    if (b.type && !VALID_TYPES.has(b.type)) warnings.push(`Block ${i}: unknown type '${b.type}', kept as-is`);
    valid.push(b);
  });
  return [valid, warnings];
}

async function parseFile(inputPath) {
  const ext = path.extname(inputPath).toLowerCase();
  if ([".md", ".txt", ".markdown"].includes(ext)) {
    return [parseMarkdown(fs.readFileSync(inputPath, "utf8")), []];
  }
  if (ext === ".pdf") {
    const blocks = await parsePdf(inputPath);
    return [blocks, ["PDF text extraction is best-effort — review content.json before rendering"]];
  }
  if (ext === ".json") {
    const data = JSON.parse(fs.readFileSync(inputPath, "utf8"));
    if (Array.isArray(data)) return validateContentJson(data);
    if (data && Array.isArray(data.content)) return validateContentJson(data.content);
    return [[], ["JSON file does not contain a list of content blocks"]];
  }
  return [[], [`Unsupported file type: ${ext}. Supported: .md .txt .pdf .json`]];
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const input = get("--input"), out = get("--out") || "content.json";
  if (!input) { console.log("Usage: reformat_parse.js --input doc.md --out content.json"); process.exit(1); }
  if (!fs.existsSync(input)) { console.error(JSON.stringify({ status: "error", error: `File not found: ${input}` })); process.exit(1); }

  let blocks, warnings;
  try { [blocks, warnings] = await parseFile(input); }
  catch (e) { console.error(JSON.stringify({ status: "error", error: String(e) })); process.exit(3); }

  if (!blocks.length) { console.error(JSON.stringify({ status: "error", error: "No content blocks extracted", warnings })); process.exit(3); }

  fs.writeFileSync(out, JSON.stringify(blocks, null, 2));
  console.log(JSON.stringify({ status: "ok", out, block_count: blocks.length, warnings }));
}

main().catch((e) => { console.error(JSON.stringify({ status: "error", error: e.stack || String(e) })); process.exit(3); });
