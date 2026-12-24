# Validation Guide (JS structural + business rules)

Replaces the former .NET/XSD gate-check. `node scripts/validate.js` performs
programmatic checks on the OOXML package (via adm-zip + string matching) instead
of XSD schema validation.

## Running validation

```bash
node scripts/validate.js out.docx                 # structural + business rules
node scripts/validate.js out.docx --business      # business rules only
node scripts/validate.js out.docx --json          # machine-readable output
```

## Checks performed

| Area | What it verifies |
|------|------------------|
| Required styles | `Normal`, `Heading1`–`Heading3`, `TableGrid` exist in `styles.xml` |
| Element order | `<w:p>` has `pPr` before runs; `<w:tbl>` has `tblPr` first |
| Heading hierarchy | Heading styles carry `w:outlineLvl` (H1→0, H2→1, H3→2) |
| Track changes | `<w:del>` uses `<w:delText>` (never `<w:t>`), `<w:ins>` uses `<w:t>` |
| sectPr placement | `w:sectPr` is the LAST child of `w:body` |

## What it does NOT cover

- DrawingML/VML/math internals (`a:`, `v:`, `m:` namespaces) — not checked
- Relationship/content-type cross-checking (structural, verify manually via `analyze.js`)
- Visual layout — use `node scripts/preview.js` and open in Word/LibreOffice

## Interpreting failures

| Error type | Cause | Fix |
|------------|-------|-----|
| `missing_style` | A required style is absent | Add the style to `styles.xml` |
| `element_order` | Child elements in wrong order | Reorder per `references/openxml_element_order.md` |
| `heading_no_outline` (warning) | Heading style missing `outlineLvl` | Add `<w:outlineLvl w:val="N"/>` |
| `track_changes` | `<w:del>` contains `<w:t>` | Use `<w:delText>` for deletions |

## Gate-check: Scenario C hard gate

In Scenario C (Apply Template), the output document **MUST** pass `validate.js`
before delivery:

```
1. Apply template  →  output.docx
2. Validate        →  node scripts/validate.js output.docx
3. PASS?           →  Deliver to user
4. FAIL?           →  Fix issues, re-validate, repeat until PASS
```

**This is a hard gate.** A document that fails validation is NOT deliverable,
even if it opens correctly in Word.

## False positives

`validate.js` uses regex matching, so it can flag text that merely *looks* like a
violation inside literal strings. If a check fires on content that is actually
correct, confirm by opening in Word/LibreOffice — a document that opens cleanly
and renders correctly is the final source of truth for anything beyond structural
ordering.
