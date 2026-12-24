// Smoke: built-in skills inspired by Hermes (port checklist / frontmatter / seed sync / content adaptation / script availability).
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'deapth-skills-port-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
let pass = 0
const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }

// Derive the ported skill inventory from the actual skills/ tree (docs/ was replaced by the VitePress site).
const ported = []
const walkPorted = (dir, category = '') => {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    const full = join(dir, e.name)
    const skillMd = join(full, 'SKILL.md')
    if (existsSync(skillMd)) {
      const fm = readFileSync(skillMd, 'utf8')
      const m = /^---[\s\S]*?^name:\s*["']?([^"'\n]+)["']?\s*$/m.exec(fm)
      const skillName = (m?.[1] ?? e.name).trim()
      // Only the Hermes-ported skills are audited here; Deapth-original deapth-* skills are excluded.
      if (!skillName.startsWith('deapth-')) ported.push([category, skillName])
    } else {
      walkPorted(full, category || e.name)
    }
  }
}
walkPorted(join(root, 'skills'))
const portedNames = [...new Set(ported.map((x) => x[1]))].sort()
console.log(`1) 移植清单（${portedNames.length} 个 Hermes 内置技能）`)
{
  check('ported >= 30 high-value skills', portedNames.length >= 30, portedNames.length)
  const required = ['systematic-debugging', 'test-driven-development', 'github', 'grounded-citations', 'arxiv', 'blocked-page-recovery', 'weekly-review-planning', 'humanizer', 'obsidian', 'youtube-content', 'codebase-inspection', 'simplify-code', 'requesting-code-review', 'meeting-action-items', 'document-to-action-items', 'computer-use']
  const missing = required.filter((n) => !portedNames.includes(n))
  check('key high-value skills present', missing.length === 0, missing)
  // frontmatter all skills valid + unique names (supports <category>/<name>/SKILL.md)
  const skillDirs = []
  const walkSkills = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const sub = join(dir, e.name)
      if (existsSync(join(sub, 'SKILL.md'))) skillDirs.push(sub)
      else walkSkills(sub)
    }
  }
  walkSkills(join(root, 'skills'))
  const names = []
  const bad = []
  const cats = new Set()
  for (const d of skillDirs) {
    const rel = d.slice(join(root, 'skills').length + 1).split(/[\\/]/)
    if (rel.length >= 2) cats.add(rel[0])
    const s = readFileSync(join(d, 'SKILL.md'), 'utf8')
    const m = /^---\n([\s\S]*?)\n---/.exec(s)
    if (!m) { bad.push(`${d}:no-frontmatter`); continue }
    const nm = /^name:\s*(.+)$/m.exec(m[1]); const ds = /^description:\s*(.+)$/m.exec(m[1])
    if (!nm || !ds) { bad.push(`${d}:missing-name-or-description`); continue }
    names.push(nm[1].trim().replace(/^["']|["']$/g, ''))
  }
  check('all builtin skills have valid frontmatter', bad.length === 0, bad)
  check('skill names unique', new Set(names).size === names.length, names.filter((n, i) => names.indexOf(n) !== i))
  check('builtin skills organized into Hermes-style category folders (>= 10 categories)', cats.size >= 10 && ['software-development', 'research', 'creative', 'productivity', 'documents'].every((c) => cats.has(c)), [...cats])
  // adapted ported content has no Hermes leftovers
  const leftovers = []
  for (const [, name] of ported) {
    const d = skillDirs.find((x) => x.endsWith(`${name}`) || x.endsWith(`/${name}`))
    if (!d) { leftovers.push(`${name}:missing-dir`); continue }
    for (const f of readdirSync(d, { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue
      if (!/\.(md|py|sh|json|ya?ml|txt|js|ts)$/i.test(f.name)) continue
      const p = join(f.parentPath ?? f.path ?? d, f.name)
      const txt = readFileSync(p, 'utf8')
      if (/\bhermes\b|HERMES_|~\/\.hermes|web_extract/i.test(txt) && !/PAL_HERMES/.test(txt)) leftovers.push(`${name}/${f.name}`)
    }
  }
  check('ported skills adapted (no Hermes/web_extract leftovers)', leftovers.length === 0, leftovers.slice(0, 10))
}

console.log('2) 启动种子同步 + ctx.skills 加载')
{
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const list = await ctx.skills.list()
  check('sync seeds >= 40 categorized skills into profile home', list.length >= 40 && existsSync(join(home, 'skills', 'software-development', 'systematic-debugging', 'SKILL.md')), list.length)
  check('ported skills visible as category/name via ctx.skills.list', ['software-development/systematic-debugging', 'research/grounded-citations', 'productivity/weekly-review-planning', 'creative/humanizer'].every((n) => list.includes(n)), list.filter((n) => n.includes('debug')))
  const meta = await ctx.skills.resolve('systematic-debugging')
  check('bare skill name resolves to categorized skill + categories() works', meta?.category === 'software-development' && (await ctx.skills.categories()).includes('software-development'))
  const loaded = await ctx.skills.load('systematic-debugging')
  check('ported SKILL.md loads through ctx.skills.load', typeof loaded === 'string' && loaded.includes('Iron Law') && loaded.includes('Root Cause'))
  const github = await ctx.skills.load('github')
  check('ported skill references load (github refs present)', typeof github === 'string' && github.includes('Routing'))
  try { ctx.fiber.dispose() } catch { /* ignore */ }
}

console.log('3) 适配脚本可运行（DEAPTH_HOME 路径）')
{
  const src = join(root, 'skills', 'research', 'grounded-citations', 'scripts', 'sources.py')
  const r = spawnSync('python3', [src, 'add', 'https://example.com/a'], { env: { ...process.env, DEAPTH_HOME: home }, encoding: 'utf8' })
  // if the system has no python3, only verify scripts are adapted (do not count a missing interpreter as an adaptation failure)
  if (r.error?.code === 'ENOENT') {
    check('grounded-citations script adapted (python3 unavailable, static check)', readFileSync(src, 'utf8').includes('DEAPTH_HOME') && !/HERMES_HOME/.test(readFileSync(src, 'utf8')))
  } else {
    check('grounded-citations sources.py runs with DEAPTH_HOME', r.status === 0 && /\[1\]|https:\/\/example\.com\/a/.test(r.stdout), r.stdout + r.stderr)
    check('citation ledger lives under DEAPTH_HOME', existsSync(join(home, 'cache', 'citations', 'ledger.json')))
  }
}

console.log('4) CLI skills 命令看到移植技能')
{
  const bin = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
  const env = { ...process.env, DEAPTH_HOME: home, HOME: home, DEAPTH_LOCALE: 'en' }
  const out = execFileSync(process.execPath, [bin, 'skills', 'list', '--json'], { env, encoding: 'utf8', timeout: 30000 })
  check('deapth skills list includes ported skills (category/name)', /software-development\/systematic-debugging/.test(out) && /research\/grounded-citations/.test(out) && /productivity\/weekly-review-planning/.test(out), out.slice(0, 300))
  const view = execFileSync(process.execPath, [bin, 'skills', 'view', 'test-driven-development'], { env, encoding: 'utf8', timeout: 30000 })
  check('deapth skills view test-driven-development prints SKILL.md', /test-driven|RED|GREEN|REFACTOR/i.test(view), view.slice(0, 120))
}

delete process.env.DEAPTH_APP
rmSync(home, { recursive: true, force: true })
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
