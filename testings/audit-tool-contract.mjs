#!/usr/bin/env node
/** N0/N3 tool contract matrix: outputs testings/baselines/tools-contract.json (--write) + validates description/params/default/required. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const json = process.argv.includes('--json')
const write = process.argv.includes('--write')
const home = mkdtempSync(join(tmpdir(), 'deapth-audit-contract-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
const issues = []
const cjk = /[\u4e00-\u9fff]/
try {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const rows = []
  const collectNested = (toolName, schema, path, seen = new Set()) => {
    const out = []
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || seen.has(schema)) return out
    seen.add(schema)
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, v] of Object.entries(schema.properties)) {
        if (!v || typeof v !== 'object') { out.push(`${path}.${k}: non-object schema`); continue }
        if (typeof v.description !== 'string' || !v.description.trim()) out.push(`${path}.${k}: missing description`)
        out.push(...collectNested(toolName, v, `${path}.${k}`, seen))
      }
    }
    if (schema.items) {
      if (Array.isArray(schema.items)) out.push(`${path}[]: tuple items are not supported`)
      else if (typeof schema.items === 'object') {
        if (schema.items.type && schema.items.type !== 'object' && typeof schema.items.description !== 'string') out.push(`${path}[]: missing items description`)
        out.push(...collectNested(toolName, schema.items, `${path}[]`, seen))
      }
    }
    for (const key of ['oneOf', 'anyOf', 'allOf']) {
      if (Array.isArray(schema[key])) schema[key].forEach((sub, i) => out.push(...collectNested(toolName, sub, `${path}.${key}[${i}]`, seen)))
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') out.push(...collectNested(toolName, schema.additionalProperties, `${path}.additionalProperties`, seen))
    return out
  }
  for (const t of ctx.tools.list()) {
    const props = t.parameters?.properties ?? {}
    const params = Object.entries(props).map(([name, v]) => {
      const p = (v && typeof v === 'object' ? v : {})
      const type = Array.isArray(p) ? '' : (p.type ?? (p.oneOf ? 'oneOf' : p.enum ? 'enum' : ''))
      return { name, type, required: (t.parameters?.required ?? []).includes(name), hasDescription: typeof p.description === 'string' && p.description.trim().length > 0, default: p.default }
    })
    const flags = []
    if (typeof t.description !== 'string' || t.description.trim().length < 10) flags.push('desc-short')
    if (cjk.test(JSON.stringify({ d: t.description, p: t.parameters }))) flags.push('cjk')
    if (/\bTODO\b|\bFIXME\b/i.test(JSON.stringify({ d: t.description, p: t.parameters }))) flags.push('placeholder')
    if (!(t.parameters?.type === 'object')) flags.push('params-not-object')
    if (params.some((p) => !p.hasDescription)) flags.push('param-missing-desc')
    for (const req of t.parameters?.required ?? []) if (!(req in props)) flags.push(`required-missing:${req}`)
    const nestedIssues = collectNested(t.name, t.parameters, t.name)
    if (nestedIssues.length) flags.push(...nestedIssues)
    if (flags.length) issues.push({ tool: t.name, flags })
    rows.push({ name: t.name, descriptionChars: typeof t.description === 'string' ? t.description.length : 0, serialOnly: t.serialOnly === true, params, flags })
  }
  if (write) writeFileSync(join(root, 'testings', 'baselines', 'tools-contract.json'), JSON.stringify({ generatedAt: new Date().toISOString(), toolCount: rows.length, tools: rows }, null, 2) + '\n')
  try { ctx.fiber.dispose() } catch { /* ignore */ }
  if (json) process.stdout.write(JSON.stringify({ toolCount: rows.length, issues, tools: rows }, null, 2) + '\n')
  else {
    console.log(`tool contract audit: tools=${rows.length} issues=${issues.length}`)
    for (const r of rows) console.log(`  ${r.name}: ${r.params.length} param(s)${r.flags.length ? ` [${r.flags.join(',')}]` : ''}`)
  }
  process.exitCode = issues.length ? 1 : 0
} finally {
  delete process.env.DEAPTH_APP
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
}
