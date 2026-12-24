# deapth-pdf

A skill for creating and editing visually polished PDFs. Pure JS stack:
**pdf-lib** (generate/edit/merge/fill forms) + **pdfjs-dist** (text extraction).
Three routes. One design system. Tokens flow from content analysis through every renderer.

## Quick start

```bash
cd scripts && npm install       # install pdf-lib + pdfjs-dist
bash scripts/make.sh check      # verify deps
bash scripts/make.sh demo       # → demo.pdf
```

## Route A: CREATE — generate a new PDF

```bash
bash scripts/make.sh run \
  --title "Q3 Strategy Review" --type proposal \
  --author "Strategy Team" --date "October 2025" \
  --content content.json --out report.pdf
```

`--type`: `report · proposal · resume · portfolio · academic · general · minimal · stripe · diagonal · frame · editorial · magazine · darkroom · terminal · poster`

## Route B: FILL — fill form fields

```bash
node scripts/fill_inspect.js --input form.pdf
node scripts/fill_write.js --input form.pdf --out filled.pdf --values '{"FirstName":"Jane"}'
```

## Route C: REFORMAT — apply design to an existing doc

```bash
bash scripts/make.sh reformat --input source.md --title "Report" --type report --out output.pdf
```

Supported input: `.md` `.txt` `.pdf` `.json`

## Architecture

```
SKILL.md                  ← entry point, route table
design/design.md          ← aesthetic system (read before CREATE/REFORMAT)
scripts/
  make.sh                 ← unified CLI: check / fix / run / fill / reformat / demo
  palette.js              ← metadata → tokens.json
  cover.js                ← tokens.json → cover.pdf        (pdf-lib)
  body.js                 ← tokens.json + content.json → body.pdf  (pdf-lib)
  merge.js                ← cover + body → final.pdf + QA
  fill_inspect.js         ← PDF → field list               (pdf-lib)
  fill_write.js           ← PDF + values → filled PDF      (pdf-lib)
  reformat_parse.js       ← doc → content.json             (pdfjs-dist for .pdf)
```

Design tokens (`tokens.json`) flow from `palette.js` to every renderer — cover and body are always visually consistent.

## Dependencies

| Tool | Used by | Install |
|---|---|---|
| Node.js 18+ | all `.js` scripts | system |
| `pdf-lib` | cover, body, merge, fill | `npm install pdf-lib` |
| `pdfjs-dist` | reformat (PDF text extraction) | `npm install pdfjs-dist` |

> **CJK:** standard pdf-lib fonts are Latin-only; embed a CJK TTF via `@pdf-lib/fontkit` for CJK text.

## License

MIT
