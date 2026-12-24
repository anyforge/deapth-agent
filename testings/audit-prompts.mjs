#!/usr/bin/env node
/** N0 prompt audit: system prompt + all tool descriptions/parameters + key prompt file health checks. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const json = process.argv.includes('--json')
const home = mkdtempSync(join(tmpdir(), 'deapth-audit-prompts-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
const issues = []
const CJK = /[\u4e00-\u9fff]/
// Internal project names come from the local private denylist (never committed), same as audit-privacy.mjs.
const denyTerms = []
const denyFile = join(homedir(), '.deapth', 'audit-denylist.txt')
if (existsSync(denyFile)) {
  for (const line of readFileSync(denyFile, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (t && !t.startsWith('#')) denyTerms.push(t)
  }
}
for (const t of String(process.env.DEAPTH_PRIVACY_DENY ?? '').split(',')) if (t.trim()) denyTerms.push(t.trim())
const internalRef = denyTerms.length
  ? new RegExp(denyTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i')
  : null
const BAD = /\u5bf9\u9f50|\u8f6c\u8bd1|\bTODO\b|\bFIXME\b/
try {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const tools = ctx.tools.list()
  for (const t of tools) {
    const text = JSON.stringify({ d: t.description, p: t.parameters })
    if (typeof t.description !== 'string' || t.description.trim().length < 10) issues.push({ where: `tool:${t.name}`, issue: 'description missing/short' })
    if (CJK.test(text)) issues.push({ where: `tool:${t.name}`, issue: 'CJK in model-facing description/parameters' })
    if (BAD.test(text)) issues.push({ where: `tool:${t.name}`, issue: 'forbidden wording in description/parameters' })
    if (internalRef && internalRef.test(text)) issues.push({ where: `tool:${t.name}`, issue: 'internal project reference in description/parameters' })
    const props = t.parameters?.properties ?? {}
    for (const [k, v] of Object.entries(props)) {
      if (!v || typeof v !== 'object' || typeof v.description !== 'string' || !v.description.trim()) issues.push({ where: `tool:${t.name}.${k}`, issue: 'missing parameter description' })
    }
    for (const req of t.parameters?.required ?? []) if (!(req in props)) issues.push({ where: `tool:${t.name}`, issue: `required '${req}' not in properties` })
  }
  let sysPrompt = ''
  try {
    sysPrompt = await ctx.systemPrompt.buildSystemPrompt({ cwd: '/tmp/deapth-audit-project', projectDir: '/tmp/deapth-audit-project', sessionId: 'audit' })
  } catch (e) { issues.push({ where: 'systemPrompt', issue: `build failed: ${String(e?.message ?? e)}` }) }
  if (!sysPrompt) issues.push({ where: 'systemPrompt', issue: 'empty' })
  if (CJK.test(sysPrompt)) issues.push({ where: 'systemPrompt', issue: 'CJK in model-facing system prompt' })
  if (/\/Users\/(?!alice|bob|example)[A-Za-z0-9._-]+/.test(sysPrompt)) issues.push({ where: 'systemPrompt', issue: 'personal absolute path in prompt' })
  if (internalRef && internalRef.test(sysPrompt)) issues.push({ where: 'systemPrompt', issue: 'internal project reference in prompt' })
  // skill descriptions (listed in the system prompt) must be English canonical
  try {
    const metas = await ctx.skills.listMeta()
    for (const m of metas) {
      if (CJK.test(m.description ?? '')) issues.push({ where: `skill:${m.name}`, issue: 'CJK in skill description (injected into system prompt)' })
      if (typeof m.description !== 'string' || !m.description.trim()) issues.push({ where: `skill:${m.name}`, issue: 'missing skill description' })
    }
  } catch (e) { issues.push({ where: 'skills', issue: `listMeta failed: ${String(e?.message ?? e)}` }) }
  // prompt-bearing source files must exist and not contain placeholder markers
  const promptFiles = [
    'packages/core/system-prompt/src/index.ts', 'packages/core/approval/src/index.ts', 'packages/core/compaction/src/index.ts',
    'packages/core/delegate/src/index.ts', 'packages/core/self-improve/src/index.ts', 'packages/core/memory/src/memory-v2.ts',
    'packages/tools/builtin-tools/src/workflow-tools.ts',
  ]
  for (const rel of promptFiles) {
    const f = join(root, rel)
    if (!existsSync(f)) { issues.push({ where: rel, issue: 'prompt source file missing' }); continue }
    const s = readFileSync(f, 'utf8')
    if (!s.trim()) issues.push({ where: rel, issue: 'prompt source empty' })
    if (/\bTODO\b|\bFIXME\b|placeholder prompt/i.test(s)) issues.push({ where: rel, issue: 'TODO/FIXME/placeholder in prompt source' })
  }
  try { ctx.fiber.dispose() } catch { /* ignore */ }
  const result = { tools: tools.length, systemPromptChars: sysPrompt.length, issues }
  if (json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`prompt audit: tools=${tools.length} systemPromptChars=${sysPrompt.length} issues=${issues.length}`)
    for (const i of issues.slice(0, 100)) console.log(`  [${i.where}] ${i.issue}`)
  }
  process.exit(issues.length ? 1 : 0)
} finally {
  delete process.env.DEAPTH_APP
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
}
