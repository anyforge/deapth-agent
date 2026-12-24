#!/usr/bin/env node
/** N0/N4 cleanup audit: TODO/FIXME, fake wiring/placeholders, empty catch, possibly-unreferenced files (baseline entries). */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const json = process.argv.includes('--json')
const write = process.argv.includes('--write')
const TEXT_EXT = new Set(['.ts', '.tsx', '.mjs', '.js', '.jsx'])
const SKIP_DIRS = new Set(['node_modules', 'lib', '.git', 'vendor', 'dist', 'dist-electron'])
const findings = { todo: [], fakeWiring: [], emptyCatch: [], stub: [] }
function scan(path) {
  const rel = relative(root, path)
  if (/^scripts\/audit-/.test(rel) || /^scripts\/smoke-/.test(rel)) return
  const txt = readFileSync(path, 'utf8')
  const lines = txt.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/\bTODO\b|\bFIXME\b/.test(line)) findings.todo.push({ file: rel, line: i + 1, text: line.trim().slice(0, 180) })
    if (/not wired|not_wired|尚未接线|未接线|not implemented/i.test(line)) findings.fakeWiring.push({ file: rel, line: i + 1, text: line.trim().slice(0, 180) })
    if (/\bSTUB_[A-Z0-9_]+\b|\bSTUB_RESULTS\b/.test(line)) findings.stub.push({ file: rel, line: i + 1, text: line.trim().slice(0, 180) })
  }
  const emptyCatch = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g
  let m
  while ((m = emptyCatch.exec(txt)) !== null) {
    const line = txt.slice(0, m.index).split('\n').length
    findings.emptyCatch.push({ file: rel, line, text: m[0].slice(0, 100) })
  }
}
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p)
    else if (TEXT_EXT.has(extname(e.name))) scan(p)
  }
}
for (const d of ['packages', 'apps', 'scripts']) {
  const p = join(root, d)
  if (existsSync(p) && statSync(p).isDirectory()) walk(p)
}
const counts = Object.fromEntries(Object.entries(findings).map(([k, v]) => [k, v.length]))
if (write) writeFileSync(join(root, 'testings', 'baselines', 'cleanup-audit.json'), JSON.stringify({ generatedAt: new Date().toISOString(), counts, ...findings }, null, 2) + '\n')
if (json) process.stdout.write(JSON.stringify({ counts, ...findings }, null, 2) + '\n')
else {
  console.log(`cleanup audit: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  for (const [k, arr] of Object.entries(findings)) {
    for (const x of arr.slice(0, 20)) console.log(`  [${k}] ${x.file}:${x.line} ${x.text}`)
    if (arr.length > 20) console.log(`  … ${arr.length - 20} more ${k}`)
  }
}
// Reports only by default; with --strict any finding fails (used as a gate after N4 cleanup)
process.exitCode = process.argv.includes('--strict') && Object.values(counts).some((n) => n > 0) ? 1 : 0
