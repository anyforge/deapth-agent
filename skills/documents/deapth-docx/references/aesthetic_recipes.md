# Aesthetic Recipes (13 named document styles)

Every recipe below maps a document type to a tested set of fonts, sizes, spacing,
and colors from an authoritative source (IEEE, ACM, APA, MLA, Chicago/Turabian,
Springer LNCS, Nature, HBR, GB/T 9704). **Do not invent formatting values — pick a
recipe and apply its exact values.** In the `docx` npm package these map to
`Document.styles.default` + `run`/`paragraph` options; in raw OOXML they map to
`styles.xml` (`w:docDefaults`, `w:style`) and inline `w:rPr`/`w:pPr`.

Cross-reference: exact font/size/color tables live in `typography_guide.md`
(Western) and `cjk_typography.md` (CJK / 公文). `w:sz` = points × 2 (half-points).

## Recipe index

| # | Recipe | Source | Body font | H1 | Margins | Line spacing | Accent |
|---|--------|--------|-----------|-----|---------|--------------|--------|
| 1 | ModernCorporate | HBR / corporate | Calibri 11pt | Calibri Light 18–20pt | 1" | single | `#2F5496` |
| 2 | AcademicThesis | APA / Turabian | Times New Roman 12pt | 14pt bold (black) | 1" | double | none (black) |
| 3 | ExecutiveBrief | HBR | Aptos/Calibri 11pt | 16pt | 1" | 1.15 | slate `#44546A` |
| 4 | ChineseGovernment (GB/T 9704) | GB/T 9704-2012 | 仿宋_GB2312 三号(16pt) | 小标宋 二号(22pt) | 公文 margin | 28pt fixed | none (black) |
| 5 | MinimalModern | Swiss/grid | Calibri/Arial 10.5pt | light weight 20pt | 1" | 1.2 | single accent bar |
| 6 | IEEE Conference | IEEE | Times 10pt, two-column | 14pt | 0.75" | single | none |
| 7 | ACM sigconf | ACM | Linux Libertine 9pt, two-column | 12pt | 0.75" | single | none |
| 8 | APA 7th | APA Publication Manual | Times New Roman 12pt | 12pt bold centered | 1" | double | none |
| 9 | MLA 9th | MLA Handbook | Times New Roman 12pt | 12pt | 1" | double | none |
| 10 | Chicago/Turabian | CMOS | Times New Roman 12pt | 12pt | 1" | double | none |
| 11 | Springer LNCS | LNCS | Times/Computer Modern 10pt | 12pt | full | single | none |
| 12 | Nature | Nature | 11pt serif | 11pt bold | 1" | single | none |
| 13 | HBR | Harvard Business Review | Georgia/Calibri 10.5pt | 14pt | 1" | 1.15 | `#A81000` |

## Key detail rules (apply within any recipe)

- **Heading OutlineLevel is mandatory**: H1→0, H2→1, H3→2 (else TOC/navigation break).
- **Font contamination**: copied content must strip inline `rPr`/`pPr` (keep only `pStyle` + `t`).
- **CJK 公文** (recipe 4): 标题 小标宋 二号(22pt), 一级标题 黑体 三号(16pt),
  二级标题 楷体_GB2312 三号, 正文 仿宋_GB2312 三号; fixed 28pt line pitch; no color.
  Full spec in `cjk_typography.md` §GB/T 9704.
- **Academic (APA/MLA/Chicago)**: double spacing = `w:spacing w:line="480" w:lineRule="auto"`.
- **Two-column (IEEE/ACM)**: set `w:cols w:num="2"` in `sectPr`; body ≤ 10pt.

> Note: the previous C# sample files (`Samples/*.cs`) that encoded these values
> have been removed in the JS port; the values above are the canonical parameters
> and are kept current here and in the typography guides.
