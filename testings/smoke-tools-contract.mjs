// Smoke: N3 tool contract (recursive schema descriptions/defaults + fake-param cleanup + description truthfulness + V4A patch-only real execution).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'deapth-tools-contract-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const CJK = /[\u4e00-\u9fff]/
try {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const tools = ctx.tools.list()
  const byName = new Map(tools.map((t) => [t.name, t]))
  const paramNames = (name) => Object.keys(byName.get(name)?.parameters?.properties ?? {})

  console.log('1) 递归 schema 完整性')
  const nestedIssues = []
  const walk = (path, s, seen = new Set()) => {
    if (!s || typeof s !== 'object' || Array.isArray(s) || seen.has(s)) return
    seen.add(s)
    if (s.properties && typeof s.properties === 'object') {
      for (const [k, v] of Object.entries(s.properties)) {
        if (!v || typeof v !== 'object') { nestedIssues.push(`${path}.${k}: non-object`); continue }
        if (typeof v.description !== 'string' || !v.description.trim()) nestedIssues.push(`${path}.${k}: missing desc`)
        walk(`${path}.${k}`, v, seen)
      }
    }
    if (s.items) {
      if (Array.isArray(s.items)) nestedIssues.push(`${path}[]: tuple`)
      else if (typeof s.items === 'object') {
        if (s.items.type && s.items.type !== 'object' && typeof s.items.description !== 'string') nestedIssues.push(`${path}[]: missing items desc`)
        walk(`${path}[]`, s.items, seen)
      }
    }
    for (const k of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(s[k])) s[k].forEach((x, i) => walk(`${path}.${k}[${i}]`, x, seen))
    if (s.additionalProperties && typeof s.additionalProperties === 'object') walk(`${path}.additionalProperties`, s.additionalProperties, seen)
  }
  for (const t of tools) {
    if (t.parameters?.type !== 'object') nestedIssues.push(`${t.name}: params not object`)
    if (CJK.test(JSON.stringify({ d: t.description, p: t.parameters }))) nestedIssues.push(`${t.name}: CJK`)
    for (const req of t.parameters?.required ?? []) if (!(req in (t.parameters?.properties ?? {}))) nestedIssues.push(`${t.name}: required ${req} missing`)
    walk(t.name, t.parameters)
  }
  check('41 tools recursive schema descriptions complete / no CJK', tools.length >= 35 && nestedIssues.length === 0, nestedIssues.slice(0, 10))

  console.log('2) 假参数/死参数已移除；schema 合法形态补齐')
  check('execute_code reset restored (persistent kernel)', paramNames('execute_code').includes('reset') && paramNames('execute_code').includes('escalate'), paramNames('execute_code'))
  check('vision_analyze unimplemented region removed', !paramNames('vision_analyze').includes('region'), paramNames('vision_analyze'))
  check('video_generate unused resolution removed', !paramNames('video_generate').includes('resolution'), paramNames('video_generate'))
  check('memory_recall unused purpose removed', !paramNames('memory_recall').includes('purpose'), paramNames('memory_recall'))
  check('manage_connections dead force removed', !paramNames('manage_connections').includes('force'), paramNames('manage_connections'))
  const ssParams = paramNames('session_search')
  check('session_search unsupported shape params removed', ['query', 'limit', 'session_id', 'role_filter'].every((p) => ssParams.includes(p)) && ['sort', 'detail', 'after', 'before', 'exclude_session_ids', 'around_message_id', 'window', 'profile'].every((p) => !ssParams.includes(p)), ssParams)
  const patchAnyOf = byName.get('patch')?.parameters?.anyOf
  check('patch schema allows V4A patch-only and replace forms', Array.isArray(patchAnyOf) && JSON.stringify(patchAnyOf).includes('patch') && JSON.stringify(patchAnyOf).includes('old_string'), patchAnyOf)
  check('ontology exposes implemented tag filter', paramNames('ontology').includes('tag'))

  console.log('3) 描述与真实行为/tunable 一致')
  const desc = (n) => byName.get(n)?.description ?? ''
  check('vision_analyze desc truthful (vision model analyzes image)', /vision-capable model/.test(desc('vision_analyze')) && !/so you can see it/i.test(desc('vision_analyze')))
  check('image_generate desc truthful (text prompt -> image)', /Generate an image from a text prompt/.test(desc('image_generate')) && !/Edit\/reference/.test(desc('image_generate')))
  check('text_to_speech desc truthful (no chunking / builtin provider claims)', !/split into ordered chunks/.test(desc('text_to_speech')) && !/edge\/openai/.test(desc('text_to_speech')))
  check('video_generate desc truthful (no image_url/reference claims)', !/image_url|reference_image_urls/.test(desc('video_generate')) && /text prompt/.test(desc('video_generate')))
  check('manage_connections desc states hosted unsupported explicitly', /explicit unsupported error/.test(desc('manage_connections')))
  check('session_search desc truthful (only query-based supported)', /not supported in this runtime/.test(desc('session_search')) && !/Five shapes/.test(desc('session_search')))
  check('skills_list desc mentions qualified category/name', /qualified category\/name/.test(desc('skills_list')))

  console.log('4) 行为回归：V4A patch-only / session_search unsupported 显式错误')
  const dir = mkdtempSync(join(tmpdir(), 'deapth-patch-v4a-'))
  writeFileSync(join(dir, 'a.txt'), 'old\n')
  const patchTool = byName.get('patch')
  const out = await patchTool.execute({ patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch' }, { cwd: dir })
  const changed = existsSync(join(dir, 'a.txt')) && readFileSync(join(dir, 'a.txt'), 'utf8') === 'new\n'
  check('patch accepts V4A patch-only call and edits file', changed && /success/.test(String(out)), String(out).slice(0, 200))
  const ss = await byName.get('session_search').execute({}, {})
  check('session_search no-arg returns explicit unsupported error', ss && ss.success === false && /not supported in this runtime/.test(String(ss.message)), ss)
  const ssq = await byName.get('session_search').execute({ query: 'no-such-term-xyz' }, {})
  check('session_search query search still returns structured result', ssq && ssq.success === true && Array.isArray(ssq.results), ssq)
  rmSync(dir, { recursive: true, force: true })
  try { ctx.fiber.dispose() } catch { /* ignore */ }
  check('testings/baselines/tools-contract.json present', existsSync(join(root, 'testings', 'baselines', 'tools-contract.json')))
} finally {
  delete process.env.DEAPTH_APP
  rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
