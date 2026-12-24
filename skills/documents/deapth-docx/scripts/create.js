#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// create.js — Create a new .docx from scratch using the `docx` npm package.
//
// Usage:
//   node create.js --type report --title "Quarterly Review" --author "Finance" --out out.docx
//   node create.js --type academic --title "Thesis" --content content.json --out thesis.docx
//
// content.json (see references/scenario_a_create.md):
//   {
//     "title": "...", "author": "...", "subtitle": "...",
//     "sections": [
//       { "heading": "Executive Summary", "level": 1,
//         "content": [
//           { "type": "paragraph", "text": "..." },
//           { "type": "table", "headers": ["A","B"], "rows": [["1","2"]] },
//           { "type": "list", "style": "bullet", "items": ["x", "y"] },
//           { "type": "image", "path": "charts.png", "width": 400 },
//           { "type": "pageBreak" }
//         ] }
//     ]
//   }
//
// Exit codes: 0 success, 1 bad args / missing dep, 2 write error.

const fs = require("fs");
const path = require("path");

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

// ---- CLI arg parsing ----------------------------------------------------------
function parseArgs(argv) {
  const a = { type: "report", title: "", author: "", subtitle: "", content: "", out: "output.docx" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    switch (k) {
      case "--type": a.type = v; i++; break;
      case "--title": a.title = v; i++; break;
      case "--author": a.author = v; i++; break;
      case "--subtitle": a.subtitle = v; i++; break;
      case "--content": a.content = v; i++; break;
      case "--out": a.out = v; i++; break;
      case "--page-size": a.pageSize = v; i++; break;
      case "--margins": a.margins = v; i++; break;
      default: die(`Unknown option: ${k}`);
    }
  }
  return a;
}

// ---- Page setup defaults per document type ------------------------------------
const PAGE_SIZES = {
  a4: { width: 11906, height: 16838 },
  letter: { width: 12240, height: 15840 },
  legal: { width: 12240, height: 20160 },
  a3: { width: 23812, height: 33676 },
};
const MARGINS = {
  standard: { top: 1440, right: 1440, bottom: 1440, left: 1440 },
  narrow: { top: 720, right: 720, bottom: 720, left: 720 },
  wide: { top: 1440, right: 2160, bottom: 1440, left: 2160 },
};
const TYPE_DEFAULTS = {
  report: { pageSize: "a4", margins: "standard", font: "Calibri", size: 22 },
  letter: { pageSize: "letter", margins: "standard", font: "Calibri", size: 22 },
  memo: { pageSize: "letter", margins: "narrow", font: "Arial", size: 22 },
  academic: { pageSize: "letter", margins: "standard", font: "Times New Roman", size: 24 },
};

// ---- Build the document -------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));

  let docx;
  try { ({ Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell,
          WidthType, ImageRun, AlignmentType, PageBreak } = require("docx")); }
  catch { die("Missing dependency. Run: npm install docx adm-zip  (in scripts/)", 1); }

  const t = TYPE_DEFAULTS[args.type] || TYPE_DEFAULTS.report;
  const page = PAGE_SIZES[args.pageSize || t.pageSize] || PAGE_SIZES[t.pageSize];
  const mg = MARGINS[args.margins || t.margins] || MARGINS[t.margins];

  let cfg = { title: args.title, author: args.author, subtitle: args.subtitle, sections: [] };
  if (args.content) {
    if (!fs.existsSync(args.content)) die(`Content file not found: ${args.content}`);
    const loaded = JSON.parse(fs.readFileSync(args.content, "utf8"));
    cfg = Object.assign(cfg, loaded);
  }

  const children = [];

  // Title block
  if (cfg.title) {
    children.push(new Paragraph({
      text: cfg.title,
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
    }));
  }
  if (cfg.subtitle) {
    children.push(new Paragraph({
      children: [new TextRun({ text: cfg.subtitle, italics: true, color: "666666" })],
      alignment: AlignmentType.CENTER,
      spacing: { after: 200 },
    }));
  }
  if (cfg.author) {
    children.push(new Paragraph({
      children: [new TextRun({ text: cfg.author, color: "666666" })],
      alignment: AlignmentType.CENTER,
      spacing: { after: 300 },
    }));
  }

  const headingFor = (level) =>
    [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
     HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6][
       Math.min(Math.max((level || 1) - 1, 0), 5)];

  for (const section of cfg.sections || []) {
    if (section.heading) {
      children.push(new Paragraph({ text: section.heading, heading: headingFor(section.level) }));
    }
    for (const block of section.content || []) {
      switch (block.type) {
        case "paragraph":
          children.push(new Paragraph({ text: block.text || "" }));
          break;
        case "table": {
          const rows = [];
          if (block.headers && block.headers.length) {
            rows.push(new TableRow({
              children: block.headers.map(h =>
                new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: h, bold: true })] })] })),
            }));
          }
          for (const r of block.rows || []) {
            rows.push(new TableRow({
              children: (r || []).map(c =>
                new TableCell({ children: [new Paragraph({ text: String(c) })] })),
            }));
          }
          if (rows.length) {
            children.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows }));
          }
          break;
        }
        case "list": {
          const numbered = block.style === "number";
          (block.items || []).forEach((item, idx) => {
            children.push(new Paragraph({
              text: numbered ? `${idx + 1}. ${item}` : `\u2022 ${item}`,
              bullet: numbered ? undefined : { level: 0 },
            }));
          });
          break;
        }
        case "image": {
          const p = block.path || block.src;
          if (p && fs.existsSync(p)) {
            children.push(new Paragraph({
              children: [new ImageRun({
                data: fs.readFileSync(p),
                transformation: { width: block.width || 400, height: block.height || undefined },
              })],
            }));
          }
          break;
        }
        case "pageBreak":
          children.push(new Paragraph({ children: [new PageBreak()] }));
          break;
        default:
          children.push(new Paragraph({ text: block.text || "" }));
      }
    }
  }

  if (!children.length) {
    children.push(new Paragraph({ text: "Document body. Provide --content content.json for real content." }));
  }

  const doc = new Document({
    creator: cfg.author || "",
    title: cfg.title || "",
    sections: [{
      properties: {
        page: { size: { width: page.width, height: page.height },
                margin: { top: mg.top, right: mg.right, bottom: mg.bottom, left: mg.left } },
      },
      children,
    }],
  });

  const buf = await Packer.toBuffer(doc);
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, buf);
  console.log(JSON.stringify({ status: "ok", out: args.out, size_kb: Math.round(buf.length / 1024) }));
}

main().catch((e) => die(`ERROR: ${e.stack || e}`, 2));
