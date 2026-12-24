#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// palette.js — Infer design tokens from document metadata (pure JS).
// Usage: node palette.js --title "AI Trends" --type report --out tokens.json
//        node palette.js --meta meta.json --out tokens.json
// Outputs tokens.json consumed by cover.js / body.js / merge.js.

const fs = require("fs");

// ── Palette library ─────────────────────────────────────────────────────────
const PALETTES = {
  report:     { cover_bg: "#1B2A38", accent: "#3B6D8A", accent_lt: "#E6EFF5", text_light: "#EDE9E2", page_bg: "#FAFAF8", dark: "#1A1E24", body_text: "#2C2C30", muted: "#7A7A84", cover_pattern: "fullbleed", mood: "authoritative" },
  proposal:   { cover_bg: "#22272E", accent: "#4E6070", accent_lt: "#EAECEE", text_light: "#EDE9E2", page_bg: "#FAFAF7", dark: "#18191E", body_text: "#28282E", muted: "#7A7870", cover_pattern: "split", mood: "confident" },
  resume:     { cover_bg: "#FFFFFF", accent: "#1C3557", accent_lt: "#E8EEF5", text_light: "#FFFFFF", page_bg: "#FFFFFF", dark: "#111111", body_text: "#222222", muted: "#888888", cover_pattern: "typographic", mood: "clean" },
  portfolio:  { cover_bg: "#191C20", accent: "#6A7A88", accent_lt: "#EAECEE", text_light: "#EDE9E4", page_bg: "#F8F8F8", dark: "#18191E", body_text: "#28282E", muted: "#8A8A96", cover_pattern: "atmospheric", mood: "expressive" },
  academic:   { cover_bg: "#F5F4F0", accent: "#2A436A", accent_lt: "#E6EBF4", text_light: "#FFFFFF", page_bg: "#F5F4F0", dark: "#1A1A28", body_text: "#1E1E2A", muted: "#686877", cover_pattern: "typographic", mood: "scholarly" },
  general:    { cover_bg: "#1F2329", accent: "#4A6070", accent_lt: "#E6EAEC", text_light: "#EEEBE5", page_bg: "#F8F6F2", dark: "#1A1A1A", body_text: "#2C2C2C", muted: "#888888", cover_pattern: "fullbleed", mood: "neutral" },
  minimal:    { cover_bg: "#F7F6F4", accent: "#4A4A4A", accent_lt: "#EBEBEA", text_light: "#F7F6F4", page_bg: "#F7F6F4", dark: "#111111", body_text: "#222222", muted: "#999999", cover_pattern: "minimal", mood: "restrained" },
  stripe:     { cover_bg: "#1E222A", accent: "#4A5568", accent_lt: "#EAECEE", text_light: "#FFFFFF", page_bg: "#F8F8F7", dark: "#0E1117", body_text: "#262630", muted: "#888898", cover_pattern: "stripe", mood: "bold" },
  diagonal:   { cover_bg: "#1A2535", accent: "#3D5A72", accent_lt: "#E4EBF0", text_light: "#EEF0F5", page_bg: "#F8FAFC", dark: "#0F1A2A", body_text: "#1E2C3A", muted: "#7A8A96", cover_pattern: "diagonal", mood: "dynamic" },
  frame:      { cover_bg: "#F5F2EC", accent: "#5C4A38", accent_lt: "#EAE5DE", text_light: "#F5F2EC", page_bg: "#F5F2EC", dark: "#2A1E14", body_text: "#2C2018", muted: "#9A8A78", cover_pattern: "frame", mood: "classical" },
  editorial:  { cover_bg: "#FFFFFF", accent: "#7A2B36", accent_lt: "#EEE4E5", text_light: "#FFFFFF", page_bg: "#FFFFFF", dark: "#0A0A0A", body_text: "#1A1A1A", muted: "#777777", cover_pattern: "editorial", mood: "editorial" },
  magazine:   { cover_bg: "#F0EEE9", accent: "#1C3557", accent_lt: "#E4EBF3", text_light: "#FFFFFF", page_bg: "#F0EEE9", dark: "#0D1A2B", body_text: "#2A2A2A", muted: "#888888", cover_pattern: "magazine", mood: "magazine" },
  darkroom:   { cover_bg: "#151C27", accent: "#3D5A7A", accent_lt: "#E2EBF2", text_light: "#EDE9E2", page_bg: "#F7F7F5", dark: "#0A1018", body_text: "#2C2C2C", muted: "#8A9AB0", cover_pattern: "darkroom", mood: "darkroom" },
  terminal:   { cover_bg: "#0D1117", accent: "#3D7A5C", accent_lt: "#E2EEE8", text_light: "#E6EDF3", page_bg: "#F8F8F6", dark: "#010409", body_text: "#2C2C2C", muted: "#5A7A6A", cover_pattern: "terminal", mood: "terminal" },
  poster:     { cover_bg: "#FFFFFF", accent: "#0A0A0A", accent_lt: "#EBEBEA", text_light: "#FFFFFF", page_bg: "#FFFFFF", dark: "#0A0A0A", body_text: "#1A1A1A", muted: "#888888", cover_pattern: "poster", mood: "poster" },
};

// pdf-lib standard fonts (embed via StandardFonts; no system font dependency).
// For CJK, embed a TTF via @pdf-lib/fontkit (see SKILL.md).
const FONT_PAIRS = {
  authoritative: { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Playfair Display", body_css: "IBM Plex Sans" },
  confident:     { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Syne", body_css: "Nunito Sans" },
  clean:         { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "DM Serif Display", body_css: "DM Sans" },
  expressive:    { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Fraunces", body_css: "Inter" },
  scholarly:     { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "EB Garamond", body_css: "Source Sans 3" },
  neutral:       { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Outfit", body_css: "Outfit" },
  restrained:    { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Cormorant Garamond", body_css: "Jost" },
  bold:          { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Barlow Condensed", body_css: "Barlow" },
  dynamic:       { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Montserrat", body_css: "Montserrat" },
  classical:     { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Cormorant", body_css: "Crimson Pro" },
  editorial:     { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Bebas Neue", body_css: "Libre Franklin" },
  magazine:      { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Playfair Display", body_css: "EB Garamond" },
  darkroom:      { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Playfair Display", body_css: "EB Garamond" },
  terminal:      { display: "CourierBold", body: "Courier", body_b: "CourierBold", display_css: "Space Mono", body_css: "Space Mono" },
  poster:        { display: "TimesRomanBold", body: "Courier", body_b: "CourierBold", display_css: "Barlow Condensed", body_css: "Courier Prime" },
};

const SYSTEM_FALLBACK = { display: "TimesRomanBold", body: "Helvetica", body_b: "HelveticaBold", display_css: "Georgia", body_css: "Arial" };

function hexToRgb(h) {
  h = h.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function lighten(hex, factor = 0.09) {
  const [r, g, b] = hexToRgb(hex);
  const f = (v) => Math.round(v * factor + 255 * (1 - factor));
  const h = (v) => v.toString(16).padStart(2, "0").toUpperCase();
  return `#${h(f(r))}${h(f(g))}${h(f(b))}`;
}

function buildTokens(title, docType, author = "", date = "", accentOverride = "", coverBgOverride = "") {
  const palette = { ...(PALETTES[docType] || PALETTES.general) };
  const mood = palette.mood;
  const fp = FONT_PAIRS[mood] || SYSTEM_FALLBACK;
  if (accentOverride) { palette.accent = accentOverride; palette.accent_lt = lighten(accentOverride, 0.09); }
  if (coverBgOverride) palette.cover_bg = coverBgOverride;

  return {
    title, author, date, doc_type: docType,
    cover_bg: palette.cover_bg, accent: palette.accent, accent_lt: palette.accent_lt,
    text_light: palette.text_light, page_bg: palette.page_bg, dark: palette.dark,
    body_text: palette.body_text, muted: palette.muted,
    cover_pattern: palette.cover_pattern, mood,
    font_display: fp.display, font_body: fp.body, font_body_b: fp.body_b,
    font_display_css: fp.display_css, font_body_css: fp.body_css,
    size_display: 54, size_h1: 22, size_h2: 15, size_h3: 11.5, size_body: 10.5, size_caption: 8.5, size_meta: 8,
    margin_left: 79, margin_right: 79, margin_top: 79, margin_bottom: 71,
    section_gap: 26, para_gap: 8, line_gap: 17,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  let title = get("--title") || "Untitled Document";
  let type = get("--type") || "general";
  let author = get("--author") || "";
  let date = get("--date") || "";
  const meta = get("--meta");
  const out = get("--out") || "tokens.json";
  const accent = get("--accent") || "";
  const coverBg = get("--cover-bg") || "";

  if (meta) {
    try {
      const m = JSON.parse(fs.readFileSync(meta, "utf8"));
      title = m.title ?? title; type = m.type ?? type; author = m.author ?? author; date = m.date ?? date;
    } catch (e) { console.error(JSON.stringify({ status: "error", error: String(e) })); process.exit(1); }
  }

  const tokens = buildTokens(title, type, author, date, accent, coverBg);
  fs.writeFileSync(out, JSON.stringify(tokens, null, 2));
  console.log(JSON.stringify({ status: "ok", out, mood: tokens.mood, pattern: tokens.cover_pattern, fonts: `${tokens.font_display_css} / ${tokens.font_body_css}` }));
}

main();
