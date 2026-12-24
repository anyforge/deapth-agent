#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// body.js — Render inner-page PDF from tokens.json + content.json using pdf-lib.
// Usage: node body.js --tokens tokens.json --content content.json --out body.pdf
//
// Block types: h1 h2 h3 body bullet numbered callout table image figure code
// math chart flowchart bibliography divider caption pagebreak spacer.
// math/chart/flowchart render as graceful text fallback (no matplotlib in JS).

const fs = require("fs");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const W = 595.28, H = 841.89;

function hex(h) {
  h = h.replace("#", "");
  return rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
}

// Split text into segments [{text, bold, italic, mono}]
function tokenize(text) {
  const segs = [];
  const re = /<(\/?)(b|i|font)([^>]*)>/g;
  let last = 0, m, bold = false, italic = false, mono = false;
  const push = (t) => { if (t) segs.push({ text: t, bold, italic, mono }); };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index));
    const [full, close, tag, attrs] = m;
    if (tag === "b") bold = !close;
    else if (tag === "i") italic = !close;
    else if (tag === "font") { mono = !close && /Courier/i.test(attrs); if (close) mono = false; }
    last = m.index + full.length;
  }
  push(text.slice(last));
  return segs.filter((s) => s.text.length);
}

async function render(tokens, content, out) {
  const doc = await PDFDocument.create();
  const fonts = {
    display: await doc.embedFont(StandardFonts[tokens.font_display]),
    body: await doc.embedFont(StandardFonts[tokens.font_body]),
    bodyBold: await doc.embedFont(StandardFonts[tokens.font_body_b]),
    mono: await doc.embedFont(StandardFonts.Courier),
    monoBold: await doc.embedFont(StandardFonts.CourierBold),
  };

  const accent = hex(tokens.accent), accentLt = hex(tokens.accent_lt), muted = hex(tokens.muted), dark = hex(tokens.dark), bodyText = hex(tokens.body_text);
  const ML = tokens.margin_left, MR = tokens.margin_right, MT = tokens.margin_top, MB = tokens.margin_bottom;
  const usable = W - ML - MR;
  const S = { h1: tokens.size_h1, h2: tokens.size_h2, h3: tokens.size_h3, body: tokens.size_body, cap: tokens.size_caption, meta: tokens.size_meta };

  let page, y;
  let figureN = 0, numberedN = 0;

  const decorate = (p, n) => {
    p.drawRectangle({ x: ML, y: H - MT + 8, width: usable, height: 1.5, color: accent });
    p.drawText(tokens.title.toUpperCase(), { x: ML, y: H - MT + 14, size: S.meta, font: fonts.body, color: muted });
    p.drawText(tokens.date || "", { x: W - MR, y: H - MT + 14, size: S.meta, font: fonts.body, color: muted });
    p.drawRectangle({ x: ML, y: MB - 10, width: usable, height: 0.5, color: rgb(0.85, 0.85, 0.85) });
    p.drawText(tokens.author || "", { x: ML, y: MB - 24, size: S.meta, font: fonts.body, color: muted });
    p.drawText(String(n), { x: W - MR, y: MB - 24, size: S.meta, font: fonts.body, color: muted });
  };

  let pageNo = 0;
  const newPage = () => {
    page = doc.addPage([W, H]);
    pageNo++;
    decorate(page, pageNo);
    y = H - MT - 30;
  };
  newPage();

  const ensure = (needed) => { if (y - needed < MB + 10) newPage(); };

  const drawRich = (text, size, baseFont, color, lineGap, maxW) => {
    const segs = tokenize(text);
    const words = [];
    for (const s of segs) for (const w of s.text.split(/\s+/)) words.push({ ...s, text: w });
    let line = [], x = ML, lineY = y;
    const flush = () => {
      if (!line.length) return;
      let cx = x;
      for (const w of line) {
        const f = w.mono ? fonts.mono : w.bold ? fonts.bodyBold : w.italic ? fonts.body : baseFont;
        page.drawText(w.text, { x: cx, y: lineY, size, font: f, color });
        cx += f.widthOfTextAtSize(w.text + " ", size);
      }
      lineY -= lineGap;
      line = [];
    };
    for (const w of words) {
      const f = w.mono ? fonts.mono : w.bold ? fonts.bodyBold : baseFont;
      const testW = f.widthOfTextAtSize((line.length ? line.map((l) => l.text).join(" ") + " " : "") + w.text, size);
      if (x + testW > W - MR && line.length) { flush(); }
      line.push(w);
    }
    flush();
    return lineY - (lineGap - lineGap); // consumed height = y - lineY + lineGap
  };

  const para = (text, size, font, color, lineGap, maxW) => {
    const segs = tokenize(text);
    const words = [];
    for (const s of segs) for (const w of s.text.split(/\s+/)) words.push({ ...s, text: w });
    let line = "", startY = y;
    const widthOf = (l) => { let w = 0; for (const s of tokenize(l)) { const f = s.mono ? fonts.mono : s.bold ? fonts.bodyBold : s.italic ? fonts.body : font; w += f.widthOfTextAtSize(s.text, size); } return w; };
    for (const w of words) {
      const test = line ? line + " " + w.text : w.text;
      const testSegs = tokenize(test);
      let wsum = 0;
      for (const s of testSegs) { const f = s.mono ? fonts.mono : s.bold ? fonts.bodyBold : s.italic ? fonts.body : font; wsum += f.widthOfTextAtSize(s.text, size); }
      if (wsum > maxW && line) { drawRich(line, size, font, color, lineGap, maxW); y -= lineGap; line = w.text; }
      else line = test;
    }
    if (line) { drawRich(line, size, font, color, lineGap, maxW); y -= lineGap; }
    return startY - y;
  };

  const blockHandlers = {
    h1(item) { ensure(40); page.drawRectangle({ x: ML, y: y - S.h1 - 6, width: usable, height: 1.2, color: accent }); page.drawText(item.text, { x: ML, y: y - S.h1, size: S.h1, font: fonts.display, color: dark }); y -= S.h1 * 1.3 + tokens.section_gap; },
    h2(item) { ensure(30); page.drawText(item.text, { x: ML, y: y - S.h2, size: S.h2, font: fonts.display, color: dark }); y -= S.h2 * 1.4 + 18; },
    h3(item) { ensure(24); page.drawText(item.text, { x: ML, y: y - S.h3, size: S.h3, font: fonts.bodyBold, color: dark }); y -= S.h3 * 1.5 + 12; },
    body(item) { ensure(S.line_gap); y -= para(item.text || "", S.body, fonts.body, bodyText, tokens.line_gap, usable) + tokens.para_gap; },
    bullet(item) { ensure(S.line_gap); page.drawText("\u2022", { x: ML, y: y - S.body, size: S.body, font: fonts.body, color: bodyText }); y -= para(item.text || "", S.body, fonts.body, bodyText, tokens.line_gap - 1, usable - 14) + 4; },
    numbered(item) { ensure(S.line_gap); numberedN++; page.drawText(`${numberedN}.`, { x: ML, y: y - S.body, size: S.body, font: fonts.body, color: bodyText }); y -= para(item.text || "", S.body, fonts.body, bodyText, tokens.line_gap - 1, usable - 22) + 4; },
    callout(item) { ensure(50); page.drawRectangle({ x: ML, y: y - 30, width: usable, height: 30, color: accentLt }); page.drawRectangle({ x: ML, y: y - 30, width: 4, height: 30, color: accent }); page.drawText((item.text || "").replace(/<[^>]+>/g, ""), { x: ML + 18, y: y - 18, size: S.body + 0.5, font: fonts.bodyBold, color: dark, maxWidth: usable - 36 }); y -= 38; },
    table(item) {
      const headers = item.headers || [], rows = item.rows || [];
      const ncol = headers.length || (rows[0] ? rows[0].length : 0);
      const colW = (item.col_widths && item.col_widths.length === ncol) ? item.col_widths.map((f) => usable * f) : Array(ncol).fill(usable / ncol);
      const rh = 20;
      const totalH = (headers.length ? rh : 0) + rows.length * rh;
      ensure(totalH);
      let ty = y;
      if (headers.length) {
        page.drawRectangle({ x: ML, y: ty - rh, width: usable, height: rh, color: accent });
        let cx = ML;
        headers.forEach((h, i) => { page.drawText(String(h), { x: cx + 6, y: ty - rh + 6, size: 9.5, font: fonts.bodyBold, color: rgb(1, 1, 1) }); cx += colW[i]; });
        ty -= rh;
      }
      rows.forEach((r, ri) => {
        if (ri % 2 === 1) page.drawRectangle({ x: ML, y: ty - rh, width: usable, height: rh, color: accentLt });
        let cx = ML;
        (r || []).forEach((c, i) => { page.drawText(String(c), { x: cx + 6, y: ty - rh + 6, size: 9.5, font: fonts.body, color: bodyText }); cx += colW[i]; });
        ty -= rh;
      });
      y = ty - 12;
    },
    image(item) {
      const p = item.path || item.src;
      if (!p || !fs.existsSync(p)) { page.drawText(`[Image not found: ${p}]`, { x: ML, y: y - 12, size: S.cap, font: fonts.body, color: muted }); y -= 16; return; }
      const bytes = fs.readFileSync(p);
      let img;
      try { img = /\.png$/i.test(p) ? doc.embedPng(bytes) : doc.embedJpg(bytes); } catch { img = null; }
      // embedPng/embedJpg are async — handled via await below
      blockHandlers._imageAsync = { p, item };
      y -= 12;
    },
    figure(item) { figureN++; const cap = item.caption ? `Figure ${figureN}: ${item.caption}` : `Figure ${figureN}`; blockHandlers.image({ ...item, caption: cap }); },
    code(item) { ensure(30); const lines = (item.text || "").split("\n"); page.drawRectangle({ x: ML, y: y - lines.length * 12.5 - 10, width: usable, height: lines.length * 12.5 + 10, color: accentLt }); page.drawRectangle({ x: ML, y: y - lines.length * 12.5 - 10, width: 3, height: lines.length * 12.5 + 10, color: accent }); lines.forEach((l, i) => page.drawText(l, { x: ML + 14, y: y - 8 - i * 12.5, size: 8.5, font: fonts.mono, color: bodyText })); y -= lines.length * 12.5 + 18; },
    math(item) { ensure(20); page.drawText(`  ${item.text || ""}`, { x: ML + 14, y: y - 9, size: 9, font: fonts.mono, color: bodyText }); y -= 20; },
    chart() { page.drawText("[chart: render via a JS chart lib or pre-rendered image — not available in pdf-lib]", { x: ML, y: y - 12, size: S.cap, font: fonts.body, color: muted }); y -= 18; },
    flowchart() { page.drawText("[flowchart: render via a JS diagram lib or pre-rendered image]", { x: ML, y: y - 12, size: S.cap, font: fonts.body, color: muted }); y -= 18; },
    bibliography(item) {
      const heading = item.title !== undefined ? item.title : "References";
      if (heading) { blockHandlers.h1({ text: heading }); }
      for (const ref of item.items || []) {
        ensure(20);
        page.drawText(`[${ref.id || ""}]`, { x: ML, y: y - 9, size: 8.5, font: fonts.bodyBold, color: dark });
        const h = para(ref.text || "", 9, fonts.body, bodyText, 14, usable - 28);
        y -= 4;
      }
    },
    divider() { page.drawRectangle({ x: ML, y: y - 2, width: usable, height: 1.2, color: accent }); y -= 14; },
    caption(item) { page.drawText(item.text || "", { x: ML, y: y - 12, size: S.cap, font: fonts.body, color: muted, maxWidth: usable }); y -= 16; },
    pagebreak() { newPage(); },
    spacer(item) { y -= item.pt || 12; },
  };

  // First pass: handle async images (pdf-lib embed is async)
  const asyncImages = [];
  for (const item of content) {
    if (item.type === "image" || item.type === "figure") {
      const p = item.path || item.src;
      if (p && fs.existsSync(p)) asyncImages.push(p);
    }
  }
  const imageCache = {};
  for (const p of asyncImages) {
    try { const bytes = fs.readFileSync(p); imageCache[p] = /\.png$/i.test(p) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes); } catch {}
  }

  for (const item of content) {
    const kind = item.type || "body";
    if (["h1", "h2", "h3", "body", "bullet", "callout", "table", "image", "figure", "code", "math", "chart", "flowchart", "bibliography", "divider", "caption", "pagebreak", "spacer"].includes(kind)) numberedN = 0;

    if (kind === "image" || kind === "figure") {
      const p = item.path || item.src;
      if (kind === "figure") { figureN++; }
      const cap = kind === "figure" ? (item.caption ? `Figure ${figureN}: ${item.caption}` : `Figure ${figureN}`) : item.caption;
      const img = imageCache[p];
      if (img) {
        const targetW = usable * 0.88;
        const scale = Math.min(1, targetW / img.width);
        const w = img.width * scale, h = img.height * scale;
        ensure(h + 20);
        page.drawImage(img, { x: ML + (usable - w) / 2, y: y - h, width: w, height: h });
        y -= h + 8;
        if (cap) { page.drawText(cap, { x: ML, y: y - 12, size: S.cap, font: fonts.body, color: muted, maxWidth: usable }); y -= 16; }
      } else {
        page.drawText(`[Image not found: ${p}]`, { x: ML, y: y - 12, size: S.cap, font: fonts.body, color: muted });
        y -= 16;
      }
      continue;
    }

    if (blockHandlers[kind]) blockHandlers[kind](item);
    else blockHandlers.body({ text: String(item.text || "") });
  }

  fs.writeFileSync(out, await doc.save());
  return { status: "ok", out, pages: pageNo, size_kb: Math.round(fs.statSync(out).size / 1024) };
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const tokensPath = get("--tokens") || "tokens.json";
  const contentPath = get("--content") || "content.json";
  const out = get("--out") || "body.pdf";

  if (!fs.existsSync(tokensPath)) { console.error(JSON.stringify({ status: "error", error: `File not found: ${tokensPath}` })); process.exit(1); }
  if (!fs.existsSync(contentPath)) { console.error(JSON.stringify({ status: "error", error: `File not found: ${contentPath}` })); process.exit(1); }

  const tokens = JSON.parse(fs.readFileSync(tokensPath, "utf8"));
  const content = JSON.parse(fs.readFileSync(contentPath, "utf8"));
  const r = await render(tokens, content, out);
  console.log(JSON.stringify(r));
}

main().catch((e) => { console.error(JSON.stringify({ status: "error", error: e.stack || String(e) })); process.exit(3); });
