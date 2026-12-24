---
name: deapth-docx
license: MIT
metadata:
  version: "2.0.0"
  category: document-processing
  author: MiniMaxAI (JS port)
  sources:
    - "ECMA-376 Office Open XML File Formats"
    - "GB/T 9704-2012 Layout Standard for Official Documents"
    - "IEEE / ACM / APA / MLA / Chicago / Turabian Style Guides"
    - "Springer LNCS / Nature / HBR Document Templates"
description: >
  Professional DOCX document creation, editing, and formatting using pure JavaScript
  (docx npm + adm-zip + OOXML string editing). No .NET SDK or Python required.
  Three pipelines: (A) create new documents from scratch, (B) fill/edit content in existing
  documents, (C) apply template formatting with structural validation gate-check.
  MUST use this skill whenever the user wants to produce, modify, or format a Word document —
  including when they say "write a report", "draft a proposal", "make a contract",
  "fill in this form", "reformat to match this template", or any task whose final output
  is a .docx file. Even if the user doesn't mention "docx" explicitly, if the task
  implies a printable/formal document, use this skill.
triggers:
  - Word
  - docx
  - document
  - 文档
  - Word文档
  - 报告
  - 合同
  - 公文
  - 排版
  - 套模板
---

# deapth-docx

Create, edit, and format DOCX documents in pure JavaScript: **`docx`** (npm, generate new documents) + **`adm-zip`** (read/write the OOXML ZIP package) + **XML string editing** (edit existing documents, preserving the original XML byte-for-byte). No .NET SDK, no Python.

## Dependencies (declared, installed on demand)

```bash
cd scripts && npm install    # installs: docx, adm-zip
```

All scripts are `node scripts/<name>.js`. Verify once per session with `bash scripts/env_check.sh`.

## Quick Start: JS paths

| Need | Command |
|------|---------|
| Create new document | `node scripts/create.js --type report --title "..." --author "..." --out out.docx [--content content.json]` |
| Edit existing (text replace) | `node scripts/edit.js replace-text --input in.docx --output out.docx --find "OLD" --replace "NEW"` |
| Edit existing (fill `{{placeholders}}`) | `node scripts/edit.js fill-placeholders --input in.docx --output out.docx --data '{"key":"value"}'` |
| Consolidate runs | `node scripts/edit.js merge-runs --input in.docx --output out.docx` |
| Preview text | `node scripts/preview.js document.docx` |
| Analyze structure | `node scripts/analyze.js document.docx` |
| Validate (gate-check) | `node scripts/validate.js out.docx [--business]` |
| Diff (verify minimal change) | `node scripts/edit.js diff --before a.docx --after b.docx` |

## Pipeline routing

Route by checking: does the user have an input .docx file?

```
User task
├─ No input file → Pipeline A: CREATE
│   signals: "write", "create", "draft", "generate", "new", "make a report/proposal/memo"
│   → Read references/scenario_a_create.md
│
└─ Has input .docx
    ├─ Replace/fill/modify content → Pipeline B: FILL-EDIT
    │   signals: "fill in", "replace", "update", "change text", "add section", "edit"
    │   → Read references/scenario_b_edit_content.md
    │
    └─ Reformat/apply style/template → Pipeline C: FORMAT-APPLY
        signals: "reformat", "apply template", "restyle", "match this format", "套模板", "排版"
        ├─ Template is pure style (no content) → C-1: OVERLAY (apply styles to source)
        └─ Template has structure (cover/TOC/example sections) → C-2: BASE-REPLACE
            (use template as base, replace example content with user content)
        → Read references/scenario_c_apply_template.md
```

If the request spans multiple pipelines, run them sequentially (e.g., Create then Format-Apply).

## Pre-processing

- Convert `.doc` → `.docx` if needed: `bash scripts/doc_to_docx.sh input.doc output_dir/`
- Preview before editing (avoids reading raw XML): `node scripts/preview.js document.docx`
- Analyze structure for editing scenarios: `node scripts/analyze.js document.docx`

## Scenario A: Create

Read `references/scenario_a_create.md`, `references/typography_guide.md`, and `references/design_principles.md` first. Pick an aesthetic recipe from `references/aesthetic_recipes.md` that matches the document type — do not invent formatting values. For CJK, also read `references/cjk_typography.md`.

- **Simple** (plain text, minimal formatting): `node scripts/create.js --type report --title "..." --out out.docx`
- **Structural** (custom styles, multi-section, TOC, images, complex tables): use the `docx` npm package directly. Read `references/openxml_encyclopedia_part1.md` (structure/styles), `part2.md` (tables/headers/sections), `part3.md` (TOC/fields/track-changes) for the OOXML knowledge the JS code must produce.

CLI options: `--type` (report|letter|memo|academic), `--title`, `--author`, `--subtitle`, `--page-size` (a4|letter|legal|a3), `--margins` (standard|narrow|wide), `--content content.json`.

Then run the **validation pipeline** (below).

## Scenario B: Edit / Fill

Read `references/scenario_b_edit_content.md` first. Preview → analyze → edit → validate.

- **Simple** (text replacement, placeholder fill): `node scripts/edit.js` subcommands.
- **Structural** (add/reorganize sections, modify styles, manipulate tables, insert images): unpack with adm-zip and edit `word/document.xml` directly. Read `references/openxml_element_order.md` first.

```bash
node scripts/edit.js replace-text --input in.docx --output out.docx --find "OLD" --replace "NEW"
node scripts/edit.js fill-placeholders --input in.docx --output out.docx --data '{"name":"John"}'
```

Then run the **validation pipeline** and diff to verify minimal changes:
```bash
node scripts/edit.js diff --before in.docx --after out.docx
```

## Scenario C: Apply Template

Read `references/scenario_c_apply_template.md` first. Preview and analyze both source and template.

**C-1 Overlay** (template is pure style): inject the template's `styles.xml` (and fonts/theme) into the source package via adm-zip.

**C-2 Base-Replace** (template has structure): use the template as the output base (copy its package), then replace its body content with the user's content — this preserves all sections, headers/footers, and `titlePg` settings automatically.

For complex template operations (multi-template merge, per-section headers/footers, style merging), edit the OOXML directly — see Critical Rules below for required patterns.

Run the **validation pipeline**, then the **hard gate-check**:
```bash
node scripts/validate.js out.docx
```
Gate-check is a **hard requirement**. Do NOT deliver until it passes. If it fails: diagnose, fix, re-run.

Also diff to verify content preservation: `node scripts/edit.js diff --before source.docx --after out.docx`

## Validation pipeline

Run after every write operation. For Scenario C the full pipeline is **mandatory**; for A/B it is **recommended** (skip only if the operation was trivially simple).

```bash
node scripts/edit.js merge-runs --input doc.docx --output doc.docx   # 1. consolidate runs
node scripts/validate.js doc.docx                                    # 2. structural + business rules
node scripts/preview.js doc.docx                                     # 3. final preview
```

If validation reports element-order errors, fix the XML ordering and re-run. If it still fails, fall back to manual checks: preview + verify font contamination=0, table count correct, drawing count correct, sectPr count correct.

## Critical rules

These prevent file corruption — OpenXML is strict about element ordering. (Stack-agnostic; apply regardless of `docx` npm vs. raw XML.)

**Element order** (properties always first):

| Parent | Order |
|--------|-------|
| `w:p`  | `pPr` → runs |
| `w:r`  | `rPr` → `t`/`br`/`tab` |
| `w:tbl`| `tblPr` → `tblGrid` → `tr` |
| `w:tr` | `trPr` → `tc` |
| `w:tc` | `tcPr` → `p` (min 1 `<w:p/>`) |
| `w:body` | block content → `sectPr` (LAST child) |

**Direct format contamination:** When copying content from a source document, inline `rPr` (fonts, color) and `pPr` (borders, shading, spacing) override template styles. Always strip direct formatting — keep only `pStyle` reference and `t` text. Clean tables too (including `pPr/rPr` inside cells).

**Track changes:** `<w:del>` uses `<w:delText>`, never `<w:t>`. `<w:ins>` uses `<w:t>`, never `<w:delText>`.

**Font size:** `w:sz` = points × 2 (12pt → `sz="24"`). Margins/spacing in DXA (1 inch = 1440, 1cm ≈ 567).

**Heading styles MUST have OutlineLevel:** When defining heading styles (Heading1, ThesisH1, etc.), always include `<w:outlineLvl w:val="N"/>` in `pPr` (H1→0, H2→1, H3→2). Without this, Word sees them as plain styled text — TOC and navigation pane won't work. (In `docx` npm: set `outlineLevel` on the paragraph.)

**Multi-template merge:** When given multiple template files (font, heading, breaks), read `references/scenario_c_apply_template.md` section "Multi-Template Merge" FIRST. Key rules:
- Merge styles from all templates into one styles.xml. Structure (sections/breaks) comes from the breaks template.
- Each content paragraph must appear exactly ONCE — never duplicate when inserting section breaks.
- NEVER insert empty/blank paragraphs as padding or section separators. Output paragraph count must equal input. Use section break properties (`w:sectPr` inside `w:pPr`) and style spacing (`w:spacing` before/after) for visual separation.
- Insert oddPage section breaks before EVERY chapter heading, not just the first. Even if a chapter has dual-column content, it MUST start with oddPage; use a second continuous break after the heading for column switching.
- Dual-column chapters need THREE section breaks: (1) oddPage in preceding para's pPr, (2) continuous+cols=2 in the chapter HEADING's pPr, (3) continuous+cols=1 in the last body para's pPr to revert.
- Copy `titlePg` settings from the breaks template for EACH section. Abstract and TOC sections typically need `titlePg=true`.

**Multi-section headers/footers:** Templates with 10+ sections (e.g., Chinese thesis) have DIFFERENT headers/footers per section (Roman vs Arabic page numbers, different header text per zone). Rules:
- Use C-2 Base-Replace: copy the TEMPLATE as output base, then replace body content. This preserves all sections, headers, footers, and titlePg settings automatically.
- NEVER recreate headers/footers from scratch — copy template header/footer XML byte-for-byte.
- NEVER add formatting (borders, alignment, font size) not present in the template header XML.
- Non-cover sections MUST have header/footer XML files (at least empty header + page number footer).
- See `references/scenario_c_apply_template.md` section "Multi-Section Header/Footer Transfer".

## References

Load as needed — don't load all at once. Pick the most relevant files for the task.

**The OOXML references below are the project's knowledge base ("encyclopedia") — language-agnostic structure/design rules.** When writing `docx`-npm code or raw XML, read the relevant reference first; it prevents common errors. When making aesthetic decisions, read the design-principles and recipe files — they encode tested, harmonious parameter sets from authoritative sources (IEEE, ACM, APA, Nature, etc.), not guesses.

### Scenario guides (read first for each pipeline)

| File | When |
|------|------|
| `references/scenario_a_create.md` | Pipeline A: creating from scratch |
| `references/scenario_b_edit_content.md` | Pipeline B: editing existing content |
| `references/scenario_c_apply_template.md` | Pipeline C: applying template formatting |

### OOXML knowledge base

| File | Topic |
|------|-------|
| `references/openxml_element_order.md` | XML element ordering rules (prevents corruption) |
| `references/openxml_units.md` | Unit conversion: DXA, EMU, half-points, eighth-points |
| `references/openxml_namespaces.md` | Namespace URIs and prefixes |
| `references/openxml_encyclopedia_part1.md` | Document creation, styles, character & paragraph formatting |
| `references/openxml_encyclopedia_part2.md` | Page setup, tables, headers/footers, sections, doc properties |
| `references/openxml_encyclopedia_part3.md` | TOC, footnotes, fields, track changes, comments, images, math, numbering, protection |
| `references/typography_guide.md` | Font pairing, sizes, spacing, page layout, table design, color schemes |
| `references/aesthetic_recipes.md` | 13 named aesthetic recipes (ModernCorporate, AcademicThesis, ChineseGovernment/GB-T-9704, IEEE, ACM sigconf, APA 7th, MLA 9th, Chicago, Springer LNCS, Nature, HBR, …) — exact values from official style guides |
| `references/cjk_typography.md` | CJK fonts, 字号 sizes, RunFonts mapping, GB/T 9704 公文 standard |
| `references/cjk_university_template_guide.md` | Chinese university thesis templates: numeric styleIds (1/2/3 vs Heading1), document zone structure, font expectations, common mistakes |
| `references/design_principles.md` | **Aesthetic foundations**: 6 design principles — teaches WHY, not just WHAT |
| `references/design_good_bad_examples.md` | **Good vs Bad comparisons**: 10 categories of typography mistakes with values and fixes |
| `references/track_changes_guide.md` | Revision marks deep dive |
| `references/troubleshooting.md` | **Symptom-driven fixes**: search by symptom, find the fix |
| `references/validation.md` | Structural/business-rule validation (the JS `validate.js` checks and how to fix failures) |

## Supplementary: Hermes-absorbed references

Absorbed from the Hermes Agent skill suite (`microsoft-office`, `document-to-action-items`; MIT / Apache-2.0). These add review/extraction technique and WordprocessingML detail. The JS (`docx` npm + adm-zip) path is the only executable path — apply the pitfalls/review rules regardless of how you edit.

| File | Topic |
|------|-------|
| `references/reference_word.md` | DOCX create/read/edit/template/`{{token}}`/tracked-changes/comments workflow + pitfalls + verification (technique adapted to the JS stack) |
| `references/reference_revisions_comments.md` | WordprocessingML details for `w:ins`/`w:del` and the 3-part comment system (stack-agnostic) |
| `references/reference_document_to_action_items.md` | Read/analyze technique: extract cited obligations, deadlines, and tasks from documents |
