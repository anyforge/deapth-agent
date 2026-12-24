---
name: deapth-pdf
description: >
  Use this skill when visual quality and design identity matter for a PDF.
  CREATE (generate from scratch): "make a PDF", "generate a report", "write a proposal",
  "create a resume", "beautiful PDF", "professional document", "cover page",
  "polished PDF", "client-ready document".
  FILL (complete form fields): "fill in the form", "fill out this PDF",
  "complete the form fields", "write values into PDF", "what fields does this PDF have".
  REFORMAT (apply design to an existing doc): "reformat this document", "apply our style",
  "convert this Markdown/text to PDF", "make this doc look good", "re-style this PDF".
  This skill uses a token-based design system: color, typography, and spacing are derived
  from the document type and flow through every page. The output is print-ready.
  Pure JS stack: pdf-lib (generate/edit/merge/fill forms) + pdfjs-dist (text extraction).
  Prefer this skill when appearance matters, not just when any PDF output is needed.
license: MIT
metadata:
  version: "2.0"
  category: document-generation
---

# deapth-pdf

Three tasks. One skill. Pure JS: **`pdf-lib`** (generate/edit/merge/fill forms) + **`pdfjs-dist`** (read/extract). No Python.

## Read `design/design.md` before any CREATE or REFORMAT work.

## Dependencies (declared, installed on demand)

```bash
cd scripts && npm install    # installs: pdf-lib, pdfjs-dist
```

---

## Route table

| User intent | Route | Scripts used |
|---|---|---|
| Generate a new PDF from scratch | **CREATE** | `palette.js` → `cover.js` → `body.js` → `merge.js` |
| Fill / complete form fields in an existing PDF | **FILL** | `fill_inspect.js` → `fill_write.js` |
| Reformat / re-style an existing document | **REFORMAT** | `reformat_parse.js` → then full CREATE pipeline |

**Rule:** when in doubt between CREATE and REFORMAT, ask whether the user has an existing document to start from. If yes → REFORMAT. If no → CREATE.

---

## Route A: CREATE

Full pipeline — content → design tokens → cover → body → merged PDF.

```bash
bash scripts/make.sh run \
  --title "Q3 Strategy Review" --type proposal \
  --author "Strategy Team" --date "October 2025" \
  --accent "#2D5F8A" \
  --content content.json --out report.pdf
```

**Doc types:** `report` · `proposal` · `resume` · `portfolio` · `academic` · `general` · `minimal` · `stripe` · `diagonal` · `frame` · `editorial` · `magazine` · `darkroom` · `terminal` · `poster`

| Type | Cover pattern | Visual identity |
|---|---|---|
| `report` | `fullbleed` | Dark bg, accent bar, Playfair Display |
| `proposal` | `split` | Left panel + right panel, Syne |
| `resume` | `typographic` | Oversized first-word, DM Serif Display |
| `portfolio` | `atmospheric` | Near-black, accent bar, Fraunces |
| `academic` | `typographic` | Light bg, classical serif, EB Garamond |
| `general` | `fullbleed` | Dark slate, Outfit |
| `minimal` | `minimal` | White + single accent bar, Cormorant Garamond |
| `stripe` | `stripe` | 3 bold horizontal color bands, Barlow Condensed |
| `diagonal` | `diagonal` | Angled cut, dark/light, Montserrat |
| `frame` | `frame` | Inset border + accent rule, Cormorant |
| `editorial` | `editorial` | Accent top bar, all-caps title, Bebas Neue |
| `magazine` | `magazine` | Warm cream bg, centered stack, Playfair Display |
| `darkroom` | `darkroom` | Navy bg, centered stack, Playfair Display |
| `terminal` | `terminal` | Near-black, grid feel, monospace |
| `poster` | `poster` | White, thick sidebar, oversized title |

Cover extras: `--subtitle "text"`, `--accent "#HEX"`, `--cover-bg "#HEX"`.

**Accent color selection guidance:**

You have creative authority over the accent color. Pick it from the document's semantic context — title, industry, purpose, audience — not from generic "safe" choices. The accent appears on section rules, callout bars, table headers, and the cover.

| Context | Suggested accent range |
|---|---|
| Legal / compliance / finance | Deep navy `#1C3A5E`, charcoal `#2E3440`, slate `#3D4C5E` |
| Healthcare / medical | Teal-green `#2A6B5A`, cool green `#3A7D6A` |
| Technology / engineering | Steel blue `#2D5F8A`, indigo `#3D4F8A` |
| Environmental / sustainability | Forest `#2E5E3A`, olive `#4A5E2A` |
| Creative / arts / culture | Burgundy `#6B2A35`, plum `#5A2A6B`, terracotta `#8A3A2A` |
| Academic / research | Deep teal `#2A5A6B`, library blue `#2A4A6B` |
| Corporate / neutral | Slate `#3D4A5A`, graphite `#444C56` |
| Luxury / premium | Warm black `#1A1208`, deep bronze `#4A3820` |

**Rule:** choose a color that a thoughtful designer would select for this specific document — not the type's default. Muted, desaturated tones work best; avoid vivid primaries. When in doubt, go darker and more neutral.

**content.json block types:**

| Block | Usage | Key fields |
|---|---|---|
| `h1` | Section heading + accent rule | `text` |
| `h2` | Subsection heading | `text` |
| `h3` | Sub-subsection (bold) | `text` |
| `body` | Justified paragraph; supports `<b>` `<i>` markup | `text` |
| `bullet` | Unordered list item (• prefix) | `text` |
| `numbered` | Ordered list item — counter auto-resets on non-numbered blocks | `text` |
| `callout` | Highlighted insight box with accent left bar | `text` |
| `table` | Data table — accent header, alternating row tints | `headers`, `rows`, `col_widths`?, `caption`? |
| `image` | Embedded image scaled to column width | `path`/`src`, `caption`? |
| `figure` | Image with auto-numbered "Figure N:" caption | `path`/`src`, `caption`? |
| `code` | Monospace code block with accent left border | `text`, `language`? |
| `math` | Display math (text fallback — no LaTeX renderer in JS) | `text`, `label`?, `caption`? |
| `chart` | Chart (text fallback — pre-render as image and use `image` block) | `chart_type`, `labels`, `datasets`, … |
| `flowchart` | Process diagram (text fallback — pre-render as image) | `nodes`, `edges`, … |
| `bibliography` | Numbered reference list with hanging indent | `items` [{id, text}], `title`? |
| `divider` | Accent-colored full-width rule | — |
| `caption` | Small muted label | `text` |
| `pagebreak` | Force a new page | — |
| `spacer` | Vertical whitespace | `pt` (default 12) |

> **charts / flowcharts / math** are not rendered natively in pdf-lib. Generate them as PNG/SVG
> ahead of time and insert via the `image`/`figure` block, or accept the text fallback.

---

## Route B: FILL

Fill form fields in an existing PDF without altering layout or design.

```bash
node scripts/fill_inspect.js --input form.pdf
node scripts/fill_write.js --input form.pdf --out filled.pdf \
  --values '{"FirstName": "Jane", "Agree": "true", "Country": "US"}'
```

| Field type | Value format |
|---|---|
| `text` | Any string |
| `checkbox` | `"true"` or `"false"` |
| `dropdown` | Must match a choice value from inspect output |
| `radio` | Must match a radio value (often starts with `/`) |

Always run `fill_inspect.js` first to get exact field names.

---

## Route C: REFORMAT

Parse an existing document → content.json → CREATE pipeline.

```bash
bash scripts/make.sh reformat \
  --input source.md --title "My Report" --type report --out output.pdf
```

**Supported input formats:** `.md` `.txt` `.pdf` `.json` (PDF text extraction via pdfjs-dist, best-effort).

---

## Environment

```bash
bash scripts/make.sh check   # verify node + pdf-lib + pdfjs-dist
bash scripts/make.sh fix     # npm install runtime deps
bash scripts/make.sh demo    # build a sample PDF
```

| Tool | Used by | Install |
|---|---|---|
| Node.js 18+ | all `.js` scripts | system |
| `pdf-lib` | cover, body, merge, fill | `npm install pdf-lib` (or `make.sh fix`) |
| `pdfjs-dist` | reformat (PDF text extraction) | `npm install pdfjs-dist` (or `make.sh fix`) |

> **CJK note:** pdf-lib standard fonts cover Latin only. For Chinese/Japanese/Korean text,
> embed a CJK TTF via `@pdf-lib/fontkit` (install on demand: `npm install @pdf-lib/fontkit`)
> and use the embedded font in `cover.js`/`body.js`.

## Supplementary: Hermes-absorbed references

Absorbed from the Hermes Agent `pdf` skill (MIT). These add **extraction/OCR, form-building, security, metadata, and manipulation** operations beyond this skill's CREATE/FILL/REFORMAT pipeline. The referenced `scripts/pdf_*.py` helpers belong to the Hermes skill and are NOT bundled here — the value is the technique, pitfall, and verification guidance, which applies to any PDF tooling (here: pdf-lib / pdfjs-dist).

| File | Topic |
|------|-------|
| `references/reference_pdf_operations.md` | Read/extract (text/tables/meta), merge/split/rotate, encrypt/decrypt, watermark/stamp, metadata/attachments, compress + pitfalls |
| `references/reference_forms.md` | Build fillable AcroForms, layout linting, radio-group quirks |
| `references/reference_ocr_extraction.md` | OCR & text extraction routing, scanned-document detection |
| `references/reference_nano_pdf_editing.md` | Natural-language text editing inside existing PDFs (technique) |
