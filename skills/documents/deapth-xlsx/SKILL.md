---
name: deapth-xlsx
description: "Open, create, read, analyze, edit, or validate Excel/spreadsheet files (.xlsx, .xlsm, .csv, .tsv). Use when the user asks to create, build, modify, analyze, read, validate, or format any Excel spreadsheet, financial model, pivot table, or tabular data file. Pure JS stack: SheetJS (xlsx npm) for read/write/formula, adm-zip + XML string editing for zero-format-loss edits. Covers: creating new xlsx from scratch, reading and analyzing existing files, editing existing xlsx with zero format loss, formula recalculation and validation, and applying professional financial formatting standards. Triggers on 'spreadsheet', 'Excel', '.xlsx', '.csv', 'pivot table', 'financial model', 'formula', or any request to produce tabular data in Excel format."
license: MIT
metadata:
  version: "2.0"
  category: productivity
  sources:
    - ECMA-376 Office Open XML File Formats
    - SheetJS (xlsx) documentation
---

# Deapth XLSX Skill

Handle the request directly. Do NOT spawn sub-agents. Always write the output file the user requests.

Pure JS stack: **SheetJS (`xlsx` npm)** for read/write/formula and **`adm-zip` + XML string editing** for zero-format-loss edits. No Python.

## Dependencies (declared, installed on demand)

```bash
cd scripts && npm install    # installs: xlsx, adm-zip
```

## Task Routing

| Task | Method | Guide |
|------|--------|-------|
| **READ** — analyze existing data | `xlsx_reader.js` (SheetJS) | `references/read-analyze.md` |
| **CREATE** — new xlsx from scratch | XML template | `references/create.md` + `references/format.md` |
| **EDIT** — modify existing xlsx | XML unpack→edit→pack | `references/edit.md` (+ `format.md` if styling needed) |
| **FIX** — repair broken formulas in existing xlsx | XML unpack→fix `<f>` nodes→pack | `references/fix.md` |
| **VALIDATE** — check formulas | `formula_check.js` | `references/validate.md` |

## READ — Analyze data (read `references/read-analyze.md` first)

Start with `xlsx_reader.js` for structure discovery, then analyze in JS with SheetJS. Never modify the source file.

```bash
node scripts/xlsx_reader.js input.xlsx            # full structure report
node scripts/xlsx_reader.js input.xlsx --sheet Sales
node scripts/xlsx_reader.js input.xlsx --json     # machine-readable
```

**Formatting rule**: When the user specifies decimal places (e.g. "2 decimal places"), apply that format to ALL numeric values — use `.toFixed(2)` on every number. Never output `12875` when `12875.00` is required.

**Aggregation rule**: Always compute sums/means/counts directly from the cell values — never re-derive column values before aggregation.

## CREATE — XML template (read `references/create.md` + `references/format.md`)

Copy `templates/minimal_xlsx/` → edit XML directly → pack with `xlsx_pack.js`. Every derived value MUST be an Excel formula (`<f>SUM(B2:B9)</f>`), never a hardcoded number. Apply font colors per `format.md`.

```bash
# Copy templates/minimal_xlsx/ → edit XML → pack:
node scripts/xlsx_pack.js templates/minimal_xlsx/ output.xlsx
```

## EDIT — XML direct-edit (read `references/edit.md` first)

**CRITICAL — EDIT INTEGRITY RULES:**
1. **NEVER create a new workbook** for edit tasks. Always load the original file.
2. The output MUST contain the **same sheets** as the input (same names, same data).
3. Only modify the specific cells the task asks for — everything else must be untouched.
4. **After saving output.xlsx, verify it**: open with `xlsx_reader.js` and confirm the original sheet names and a sample of original data are present. If verification fails, you wrote the wrong file — fix it before delivering.

Never round-trip an existing file through a full re-serialization (corrupts VBA, pivots, sparklines). Instead: unpack → edit XML strings → repack.

**"Fill cells" / "Add formulas to existing cells" = EDIT task.** If the input file already exists and you are told to fill, update, or add formulas to specific cells, you MUST use the XML edit path. Example — fill B3 with a cross-sheet SUM formula:
```bash
node scripts/xlsx_unpack.js input.xlsx /tmp/xlsx_work/
# Find the target sheet's XML via xl/workbook.xml → xl/_rels/workbook.xml.rels
# Then edit the <c> element to add <f> inside it:
#   <c r="B3"><f>SUM('Sales Data'!D2:D13)</f><v></v></c>
node scripts/xlsx_pack.js /tmp/xlsx_work/ output.xlsx
```

**Add a column** (formulas, numfmt, styles auto-copied from adjacent column):
```bash
node scripts/xlsx_unpack.js input.xlsx /tmp/xlsx_work/
node scripts/xlsx_add_column.js /tmp/xlsx_work/ --col G \
    --sheet "Sheet1" --header "% of Total" \
    --formula '=F{row}/$F$10' --formula-rows 2:9 \
    --total-row 10 --total-formula '=SUM(G2:G9)' --numfmt '0.0%' \
    --border-row 10 --border-style medium
node scripts/xlsx_pack.js /tmp/xlsx_work/ output.xlsx
```
The `--border-row` flag applies a top border to ALL cells in that row (not just the new column).

**Insert a row** (shifts existing rows, updates SUM formulas, fixes circular refs):
```bash
node scripts/xlsx_unpack.js input.xlsx /tmp/xlsx_work/
# IMPORTANT: Find the correct --at row by searching for the label text
# in the worksheet XML, NOT by using the row number from the prompt.
node scripts/xlsx_insert_row.js /tmp/xlsx_work/ --at 5 \
    --sheet "Budget FY2025" --text A=Utilities \
    --values B=3000 C=3000 D=3500 E=3500 \
    --formula 'F=SUM(B{row}:E{row})' --copy-style-from 4
node scripts/xlsx_pack.js /tmp/xlsx_work/ output.xlsx
```
**Row lookup rule**: When the task says "after row N (Label)", always find the row by searching for "Label" in the worksheet XML (`grep -n "Label" /tmp/xlsx_work/xl/worksheets/sheet*.xml` or check sharedStrings.xml). Use the actual row number + 1 for `--at`. Do NOT call `xlsx_shift_rows.js` separately — `xlsx_insert_row.js` calls it internally.

**Apply row-wide borders** (e.g. accounting line on a TOTAL row):
After running helper scripts, apply borders to ALL cells in the target row. In `xl/styles.xml`, append a new `<border>` with the desired style, then append a new `<xf>` in `<cellXfs>` that clones each cell's existing `<xf>` but sets the new `borderId`. Apply the new style index to every `<c>` in the row via the `s` attribute. **Key rule**: iterate over ALL cells A through the last column, not just newly added cells.

**Manual XML edit** (for anything the helper scripts don't cover):
```bash
node scripts/xlsx_unpack.js input.xlsx /tmp/xlsx_work/
# ... edit XML with the Edit tool (string editing) ...
node scripts/xlsx_pack.js /tmp/xlsx_work/ output.xlsx
```

## FIX — Repair broken formulas (read `references/fix.md` first)

This is an EDIT task. Unpack → fix broken `<f>` nodes → pack. Preserve all original sheets and data.

## VALIDATE — Check formulas (read `references/validate.md` first)

```bash
node scripts/formula_check.js file.xlsx               # static validation
node scripts/formula_check.js file.xlsx --report     # standardized report
node scripts/libreoffice_recalc.js in.xlsx out.xlsx  # dynamic recalculation (Tier 2, needs LibreOffice)
```

## Financial Color Standard

| Cell Role | Font Color | Hex Code |
|-----------|-----------|----------|
| Hard-coded input / assumption | Blue | `0000FF` |
| Formula / computed result | Black | `000000` |
| Cross-sheet reference formula | Green | `00B050` |

## Key Rules

1. **Formula-First**: Every calculated cell MUST use an Excel formula, not a hardcoded number
2. **CREATE → XML template**: Copy minimal template, edit XML directly, pack with `xlsx_pack.js`
3. **EDIT → XML**: Never full re-serialization. Use unpack/edit/pack scripts
4. **Always produce the output file** — this is the #1 priority
5. **Validate before delivery**: `formula_check.js` exit code 0 = safe

## Utility Scripts

```bash
node scripts/xlsx_reader.js input.xlsx                 # structure discovery
node scripts/formula_check.js file.xlsx --json         # formula validation
node scripts/formula_check.js file.xlsx --report      # standardized report
node scripts/xlsx_unpack.js in.xlsx /tmp/work/         # unpack for XML editing
node scripts/xlsx_pack.js /tmp/work/ out.xlsx          # repack after editing
node scripts/xlsx_shift_rows.js /tmp/work/ insert 5 1  # shift rows for insertion
node scripts/xlsx_add_column.js /tmp/work/ --col G ... # add column with formulas
node scripts/xlsx_insert_row.js /tmp/work/ --at 6 ...  # insert row with data
node scripts/style_audit.js file.xlsx                  # financial-format audit
node scripts/shared_strings_builder.js "A" "B"         # build sharedStrings.xml
```

## Supplementary: Hermes-absorbed references

Absorbed from the Hermes Agent skill suite (`microsoft-office`, `excel-author`; MIT / Apache-2.0). These add reference-aware restructuring rules and **banker-grade financial-workbook conventions** (audit: blue/black/green, formulas-over-hardcodes, checks tab, sensitivity tables). The XML direct-edit path above is primary for editing; use SheetJS for building new styled workbooks, and the finance conventions whenever the model must be auditable.

| File | Topic |
|------|-------|
| `references/reference_excel.md` | Styled multi-sheet workbooks, formulas, charts, CSV interop (technique adapted to SheetJS) |
| `references/reference_restructuring.md` | Reference-aware row/column insert/delete rewrite rules and honest limits |
| `references/reference_finance_workbooks.md` | Audit-grade financial modeling: blue/black/green, named ranges, Checks tab, sensitivity tables, checkpoint workflow |
