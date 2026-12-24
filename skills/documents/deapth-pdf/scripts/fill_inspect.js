#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// fill_inspect.js — Inspect form fields in an existing PDF (pdf-lib).
// Usage: node fill_inspect.js --input form.pdf [--out fields.json]

const fs = require("fs");
const { PDFDocument } = require("pdf-lib");

function fieldType(field) {
  const c = field.constructor.name;
  if (c === "PDFTextField") return "text";
  if (c === "PDFCheckBox") return "checkbox";
  if (c === "PDFRadioGroup") return "radio";
  if (c === "PDFDropdown") return "dropdown";
  if (c === "PDFOptionList") return "listbox";
  if (c === "PDFSignature") return "signature";
  return "unknown";
}

async function inspect(pdfPath) {
  let doc;
  try { doc = await PDFDocument.load(fs.readFileSync(pdfPath)); }
  catch (e) { return { status: "error", error: String(e) }; }

  const form = doc.getForm();
  const fields = [];
  for (const f of form.getFields()) {
    const entry = { name: f.getName(), type: fieldType(f) };
    try {
      if (entry.type === "checkbox") entry.checked_value = f.getOnValue()?.toString?.() || "/Yes";
      if (entry.type === "dropdown" || entry.type === "listbox") entry.choices = f.getOptions();
      if (entry.type === "radio") entry.radio_values = f.getOptions();
      if (entry.type === "text") entry.value = f.getText?.() || undefined;
    } catch {}
    fields.push(entry);
  }

  return {
    status: "ok",
    has_fields: fields.length > 0,
    field_count: fields.length,
    fields,
    note: fields.length ? undefined : "This PDF has no fillable form fields.",
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const input = get("--input"), out = get("--out");
  if (!input) { console.log("Usage: fill_inspect.js --input form.pdf [--out fields.json]"); process.exit(1); }
  if (!fs.existsSync(input)) { console.error(JSON.stringify({ status: "error", error: `File not found: ${input}` })); process.exit(1); }

  const result = await inspect(input);
  const output = JSON.stringify(result, null, 2);
  if (out) fs.writeFileSync(out, output + "\n");
  console.log(output);

  if (result.status === "ok" && result.has_fields) {
    console.error(`\n── Fields in ${input} ──────────────────────────────`);
    for (const f of result.fields) {
      const val = f.value ? `  = ${f.value}` : "";
      const extra = f.choices ? `  [${f.choices.slice(0, 4).join(", ")}${f.choices.length > 4 ? "…" : ""}]` : f.radio_values ? `  ${JSON.stringify(f.radio_values)}` : "";
      console.error(`  ${(f.type).padEnd(12)}  ${f.name}${val}${extra}`);
    }
    console.error("");
  }
}

main().catch((e) => { console.error(JSON.stringify({ status: "error", error: e.stack || String(e) })); process.exit(3); });
