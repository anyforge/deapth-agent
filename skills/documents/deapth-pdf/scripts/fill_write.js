#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// fill_write.js — Write values into PDF form fields (pdf-lib).
// Usage:
//   node fill_write.js --input form.pdf --out filled.pdf --values '{"FirstName":"Jane"}'
//   node fill_write.js --input form.pdf --out filled.pdf --data values.json
//
// Values: text -> string; checkbox -> "true"/"false"; dropdown/radio -> choice value.

const fs = require("fs");
const { PDFDocument } = require("pdf-lib");

function fieldType(field) {
  const c = field.constructor.name;
  if (c === "PDFTextField") return "text";
  if (c === "PDFCheckBox") return "checkbox";
  if (c === "PDFRadioGroup") return "radio";
  if (c === "PDFDropdown") return "dropdown";
  if (c === "PDFOptionList") return "listbox";
  return "unknown";
}

async function fill(pdfPath, outPath, data) {
  let doc;
  try { doc = await PDFDocument.load(fs.readFileSync(pdfPath)); }
  catch (e) { return { status: "error", error: String(e) }; }

  const form = doc.getForm();
  const filled = [], errors = [];

  for (const f of form.getFields()) {
    const name = f.getName();
    if (!(name in data)) continue;
    const value = data[name];
    const type = fieldType(f);
    try {
      if (type === "text") { f.setText(String(value)); filled.push(name); }
      else if (type === "checkbox") { const truthy = String(value).toLowerCase() in { true: 1, "1": 1, yes: 1, on: 1 }; truthy ? f.check() : f.uncheck(); filled.push(name); }
      else if (type === "dropdown" || type === "listbox") { const allowed = f.getOptions(); if (allowed.length && !allowed.includes(String(value))) { errors.push({ field: name, error: `Value '${value}' not in allowed choices: ${allowed}` }); continue; } f.select(String(value)); filled.push(name); }
      else if (type === "radio") { const v = String(value).startsWith("/") ? String(value) : "/" + value; const opts = f.getOptions(); const target = opts.find((o) => o === v) || opts[0]; if (target) f.select(target); filled.push(name); }
      else errors.push({ field: name, error: `Unsupported field type: ${type}` });
    } catch (e) { errors.push({ field: name, error: String(e.message || e) }); }
  }

  const notFound = Object.keys(data).filter((k) => !filled.includes(k) && !errors.some((e) => e.field === k));

  fs.mkdirSync(require("path").dirname(require("path").resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, await doc.save());

  const result = { status: "ok", out: outPath, filled_count: filled.length, filled_fields: filled, size_kb: Math.round(fs.statSync(outPath).size / 1024) };
  if (errors.length) result.validation_errors = errors;
  if (notFound.length) { result.not_found = notFound; result.hint = "Run fill_inspect.js to see all available field names."; }
  return result;
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const input = get("--input"), out = get("--out");
  const dataRaw = get("--data"), values = get("--values");
  if (!input || !out || (!dataRaw && !values)) { console.log("Usage: fill_write.js --input form.pdf --out filled.pdf (--data values.json | --values '{...}')"); process.exit(1); }
  if (!fs.existsSync(input)) { console.error(JSON.stringify({ status: "error", error: `File not found: ${input}` })); process.exit(1); }

  let data;
  try { data = dataRaw ? JSON.parse(fs.readFileSync(dataRaw, "utf8")) : JSON.parse(values); }
  catch (e) { console.error(JSON.stringify({ status: "error", error: `JSON parse error: ${e.message}` })); process.exit(1); }

  const result = await fill(input, out, data);
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "ok") {
    console.error(`\n── Fill complete ───────────────────────────────────────`);
    console.error(`  Output : ${result.out}`);
    console.error(`  Filled : ${result.filled_count} field(s)`);
    if (result.validation_errors) for (const e of result.validation_errors) console.error(`    • ${e.field}: ${e.error}`);
    if (result.not_found) console.error(`  Not found: ${result.not_found}`);
  } else process.exit(3);
}

main().catch((e) => { console.error(JSON.stringify({ status: "error", error: e.stack || String(e) })); process.exit(3); });
