#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// cover.js — Render the cover page from tokens.json using pdf-lib.
// Usage: node cover.js --tokens tokens.json --out cover.pdf [--subtitle "..."]

const fs = require("fs");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const W = 595.28, H = 841.89; // A4 portrait (pt)

function hex(h) {
  h = h.replace("#", "");
  return rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
}
function wrapText(text, font, size, maxW) {
  const words = text.split(/\s+/);
  const lines = []; let line = "";
  for (const w of words) {
    const test = line ? line + " " + w : w;
    if (font.widthOfTextAtSize(test, size) > maxW && line) { lines.push(line); line = w; }
    else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

async function render(tokens, out, subtitle) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const t = { ...tokens };
  if (subtitle) t.subtitle = subtitle;

  const fonts = {
    display: await doc.embedFont(StandardFonts[t.font_display]),
    body: await doc.embedFont(StandardFonts[t.font_body]),
    bodyBold: await doc.embedFont(StandardFonts[t.font_body_b]),
  };

  const bg = hex(t.cover_bg), accent = hex(t.accent), light = hex(t.text_light);
  const dark = hex(t.dark), muted = hex(t.muted), pageBg = hex(t.page_bg);
  const pattern = t.cover_pattern || "fullbleed";

  const title = t.title || "Untitled Document";
  const author = t.author || "";
  const date = t.date || "";
  const doctype = (t.doc_type || "document").toUpperCase();

  // Common: full-page background
  page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: bg });

  const drawTitle = (x, y, size, color, maxW, leading = 1.05) => {
    const lines = wrapText(title, fonts.display, size, maxW);
    let cy = y;
    for (const l of lines) { page.drawText(l, { x, y: cy, size, font: fonts.display, color }); cy -= size * leading; }
    return cy;
  };

  if (pattern === "fullbleed" || pattern === "atmospheric") {
    page.drawRectangle({ x: 0, y: H - 4, width: W * 0.35, height: 4, color: accent });
    page.drawRectangle({ x: 48, y: H * 0.18, width: 3, height: H * 0.6, color: accent });
    page.drawText(`${doctype} · ${date}`, { x: 56, y: H - 90, size: 9, font: fonts.body, color: accent });
    drawTitle(56, H * 0.62, 52, light, 520);
    page.drawRectangle({ x: 56, y: H * 0.62 - 30, width: 280, height: 1.5, color: accent });
    page.drawText(author, { x: 56, y: 44, size: 11, font: fonts.body, color: muted });
    page.drawText(date, { x: W - 56, y: 44, size: 11, font: fonts.body, color: muted });
  } else if (pattern === "split") {
    page.drawRectangle({ x: 0, y: 0, width: W * 0.42, height: H, color: bg });
    page.drawRectangle({ x: W * 0.42, y: 0, width: W * 0.58, height: H, color: pageBg });
    page.drawRectangle({ x: W * 0.42 - 1.5, y: 0, width: 3, height: H, color: accent });
    page.drawRectangle({ x: 0, y: H - 4, width: W * 0.42, height: 4, color: accent });
    drawTitle(44, H * 0.6, 32, light, 220);
    page.drawRectangle({ x: 44, y: H * 0.6 - 20, width: 120, height: 1.5, color: accent });
    page.drawText(author, { x: 44, y: H * 0.4, size: 11, font: fonts.body, color: light });
    page.drawText(date, { x: 44, y: H * 0.4 - 16, size: 10, font: fonts.body, color: muted });
    page.drawText(doctype, { x: W - 60, y: 60, size: 9, font: fonts.body, color: muted });
  } else if (pattern === "typographic") {
    page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: pageBg });
    const words = title.split(/\s+/);
    page.drawText(words[0] || "", { x: 60, y: H * 0.55, size: 68, font: fonts.display, color: accent });
    if (words.length > 1) page.drawText(words.slice(1).join(" "), { x: 60, y: H * 0.55 - 64, size: 60, font: fonts.display, color: dark });
    page.drawRectangle({ x: 60, y: H * 0.55 - 110, width: W - 120, height: 1.5, color: accent });
    page.drawText(author, { x: 60, y: H * 0.3, size: 13, font: fonts.body, color: dark });
    page.drawText(date, { x: W - 60, y: H * 0.3, size: 12, font: fonts.body, color: muted });
  } else if (pattern === "minimal") {
    page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: pageBg });
    page.drawRectangle({ x: 0, y: 0, width: 8, height: H, color: accent });
    page.drawText(doctype, { x: 64, y: H * 0.6, size: 9, font: fonts.body, color: accent });
    drawTitle(64, H * 0.52, 60, dark, 460);
    page.drawRectangle({ x: 64, y: H * 0.52 - 60, width: 56, height: 1, color: dark, opacity: 0.2 });
    page.drawText(`${author}${date ? "  ·  " + date : ""}`, { x: 64, y: H * 0.4, size: 10, font: fonts.body, color: muted });
  } else if (pattern === "stripe") {
    page.drawRectangle({ x: 0, y: H * 0.75, width: W, height: H * 0.25, color: accent });
    page.drawRectangle({ x: 0, y: H * 0.3, width: W, height: H * 0.45, color: bg });
    page.drawRectangle({ x: 0, y: 0, width: W, height: H * 0.3, color: pageBg });
    page.drawText(doctype, { x: 64, y: H - 60, size: 11, font: fonts.body, color: dark });
    drawTitle(64, H * 0.66, 56, light, 520);
    page.drawRectangle({ x: 0, y: H * 0.3 - 2, width: W, height: 2, color: accent });
    page.drawText(author, { x: 64, y: H * 0.2, size: 13, font: fonts.body, color: dark });
    page.drawText(date, { x: 64, y: H * 0.2 - 18, size: 11, font: fonts.body, color: muted });
  } else if (pattern === "diagonal" || pattern === "frame" || pattern === "editorial") {
    page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: pageBg });
    page.drawRectangle({ x: 0, y: H - 5, width: W, height: 5, color: accent });
    page.drawText(doctype, { x: 60, y: H - 60, size: 9, font: fonts.body, color: accent });
    drawTitle(60, H * 0.5, 48, dark, 480);
    page.drawRectangle({ x: 60, y: H * 0.5 - 28, width: 60, height: 1.5, color: accent });
    page.drawText(author, { x: 60, y: H * 0.3, size: 12, font: fonts.body, color: dark });
    page.drawText(date, { x: 60, y: H * 0.3 - 16, size: 11, font: fonts.body, color: muted });
  } else if (pattern === "magazine" || pattern === "darkroom") {
    page.drawText(doctype, { x: W / 2, y: H * 0.72, size: 9, font: fonts.body, color: pattern === "magazine" ? dark : light });
    page.drawRectangle({ x: W / 2 - 28, y: H * 0.72 - 14, width: 56, height: 2, color: accent });
    const tl = wrapText(title, fonts.display, 46, 520);
    let cy = H * 0.62;
    for (const l of tl) { page.drawText(l, { x: W / 2 - fonts.display.widthOfTextAtSize(l, 46) / 2, y: cy, size: 46, font: fonts.display, color: pattern === "magazine" ? dark : light }); cy -= 50; }
    page.drawRectangle({ x: W / 2 - 22, y: cy - 10, width: 44, height: 2.5, color: accent });
    page.drawText(author, { x: W / 2, y: H * 0.28, size: 16, font: fonts.display, color: accent });
    page.drawText(date, { x: W / 2, y: H * 0.28 - 18, size: 11, font: fonts.body, color: muted });
  } else if (pattern === "terminal") {
    page.drawRectangle({ x: 0, y: H - 36, width: W, height: 36, color: accent, opacity: 0.12 });
    page.drawText(`SYSTEM_REPORT // ${date}`, { x: 56, y: H - 60, size: 10, font: fonts.body, color: accent });
    drawTitle(56, H * 0.62, 40, light, 480);
    page.drawRectangle({ x: 56, y: H * 0.62 - 24, width: W - 112, height: 2, color: accent });
    page.drawText(author, { x: 56, y: H * 0.3, size: 14, font: fonts.bodyBold, color: light });
    page.drawText(doctype, { x: 56, y: H * 0.3 - 16, size: 10, font: fonts.body, color: accent });
  } else { // poster (default)
    page.drawRectangle({ x: 0, y: 0, width: 52, height: H, color: accent });
    drawTitle(104, H * 0.6, 72, dark, 500);
    page.drawRectangle({ x: 104, y: H * 0.6 - 40, width: 64, height: 2, color: dark });
    page.drawText(author, { x: 104, y: H * 0.3, size: 12, font: fonts.body, color: dark });
    page.drawText(date, { x: 104, y: H * 0.3 - 20, size: 12, font: fonts.body, color: muted });
  }

  fs.writeFileSync(out, await doc.save());
  return { status: "ok", out, pattern };
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const tokensPath = get("--tokens") || "tokens.json";
  const out = get("--out") || "cover.pdf";
  const subtitle = get("--subtitle") || "";

  let tokens;
  try { tokens = JSON.parse(fs.readFileSync(tokensPath, "utf8")); }
  catch (e) { console.error(JSON.stringify({ status: "error", error: `tokens file: ${e.message}` })); process.exit(1); }

  const r = await render(tokens, out, subtitle);
  console.log(JSON.stringify(r));
}

main().catch((e) => { console.error(JSON.stringify({ status: "error", error: e.stack || String(e) })); process.exit(3); });
