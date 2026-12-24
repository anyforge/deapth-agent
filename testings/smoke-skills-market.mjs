// Smoke: skill market (mock HTTP three adapters + safe zip + multi-skill packages + provenance/update + tool/CLI service layer).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const req = createRequire(join(process.cwd(), 'packages/core/skills/package.json'))
const { zipSync, strToU8 } = req('fflate')

let pass = 0, fail = 0
const check = (name, cond, extra) => { if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) } }

let version = '1.0.0'
let mdText = '---\nname: mock-skill\ndescription: Mock skill for market smoke\n---\n\nVersion one body.\n'
const singleZip = () => zipSync({
  'SKILL.md': strToU8(mdText),
  'references/note.md': strToU8('note v' + version),
})
const multiZip = () => zipSync({
  'repo-main/alpha/SKILL.md': strToU8('---\nname: alpha-skill\ndescription: Alpha skill\n---\n\nalpha'),
  'repo-main/alpha/ref.txt': strToU8('a'),
  'repo-main/beta/SKILL.md': strToU8('---\nname: beta-skill\ndescription: Beta skill\n---\n\nbeta'),
})

const server = createServer((r, res) => {
  const u = new URL(r.url ?? '/', 'http://127.0.0.1')
  const json = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (u.pathname === '/api/skills') {
    return json({ code: 0, data: { total: 1, skills: [{ slug: 'mock-skill', name: 'Mock Skill', description: 'mock desc', version, downloads: 123, ownerName: 'tester', category: 'test' }] } })
  }
  if (u.pathname === '/api/v1/skills/mock-skill') {
    return json({ data: { slug: 'mock-skill', name: 'Mock Skill', description: 'mock desc', ownerName: 'tester', homepage: 'https://example.test/mock-skill', latestVersion: { version }, files: ['SKILL.md', 'references/note.md'] } })
  }
  if (u.pathname === '/api/v1/download') {
    // if the client pins an old version, return old content (to verify update must request the latest version)
    const reqVersion = u.searchParams.get('version')
    const savedVersion = mdText
    if (reqVersion && reqVersion === '1.0.0' && u.searchParams.get('slug') === 'mock-skill') {
      mdText = '---\nname: mock-skill\ndescription: Mock skill for market smoke\n---\n\nVersion one body.\n'
    }
    if (u.searchParams.get('slug') === 'unsafe') {
      res.writeHead(200, { 'content-type': 'application/zip' }); return res.end(Buffer.from(zipSync({ '../evil.txt': strToU8('x'), 'SKILL.md': strToU8(mdText) })))
    }
    if (u.searchParams.get('slug') === 'multi') {
      res.writeHead(200, { 'content-type': 'application/zip' }); return res.end(Buffer.from(multiZip()))
    }
    const resp = Buffer.from(singleZip())
    mdText = savedVersion
    res.writeHead(200, { 'content-type': 'application/zip' }); return res.end(resp)
  }
  if (u.pathname === '/openapi/v1/skills') {
    return json({ success: true, data: { total: 1, skills: [{ id: '@mock/ms-skill', display_name: 'MS Skill', description: 'modelscope mock', downloads: 55, developer: 'mock', category: 'test', last_modified: '2026-01-01' }] } })
  }
  if (u.pathname === '/api/v1/search') {
    return json({ results: [{ displayName: 'Claw Mock', slug: 'claw-mock', summary: 'claw mock', ownerHandle: 'mockowner', downloads: 7, install: { reference: 'mockowner/claw-mock' } }] })
  }
  if (u.pathname === '/api/v1/skills/claw-mock/file') {
    res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('---\nname: claw-mock\ndescription: claw mock\n---\n\nbody')
  }
  if (u.pathname === '/api/v1/skills/claw-mock') {
    return json({ skill: { displayName: 'Claw Mock', summary: 'claw mock' }, latestVersion: { version: '0.2.0' }, owner: { handle: 'mockowner' } })
  }
  if (u.pathname === '/broken') {
    res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"boom"}')
  }
  json({ error: 'not found' }, 404)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
const addr = server.address()
const base = `http://127.0.0.1:${addr.port}`

const home = mkdtempSync(join(tmpdir(), 'deapth-skills-market-smoke-'))
writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: x
  model: y
skills:
  market:
    enabled: true
    timeout_ms: 5000
    cache_ttl_seconds: 0
    max_results: 5
    providers:
      skillhub:
        enabled: true
        base_url: "${base}"
      modelscope:
        enabled: true
        base_url: "${base}"
      clawhub:
        enabled: true
        base_url: "${base}"
      qwenpaw:
        enabled: false
      skills_sh:
        enabled: false
    install:
      max_package_bytes: 1048576
      max_uncompressed_bytes: 2097152
      max_files: 50
`)
process.env.DEAPTH_HOME = home
const { boot } = await import('../packages/boot/app-boot/lib/index.js')
const { safeUnzip, resolveMarketLimits } = await import('../packages/core/skills/lib/index.js')
const ctx = await boot({ configPath: join(home, 'config.yaml') })
ctx.gateway.setSink?.(() => {})

console.log('1) 来源与搜索（本地默认 / 显式 source / 单源失败隔离）')
{
  const sources = ctx.skills.marketSources()
  check('default providers: skillhub/modelscope/clawhub enabled', ['skillhub', 'modelscope', 'clawhub'].every((id) => sources.find((s) => s.id === id)?.enabled === true), sources)
  check('optional providers qwenpaw/skills_sh disabled', sources.find((s) => s.id === 'qwenpaw')?.enabled === false && sources.find((s) => s.id === 'skills_sh')?.enabled === false)
  const local = await ctx.skills.search('pdf')
  check('local search returns bundled skills without network', local.some((h) => h.name.includes('deapth-pdf')))
  const res = await ctx.skills.marketSearch('pdf', { sources: ['skillhub', 'modelscope', 'clawhub'] })
  check('remote search returns hits from 3 providers', res.hits.filter((h) => h.source === 'skillhub').length >= 1 && res.hits.some((h) => h.source === 'modelscope') && res.hits.some((h) => h.source === 'clawhub'), res)
  check('skillhub mapping fields', res.hits.find((h) => h.source === 'skillhub')?.id === 'mock-skill' && res.hits.find((h) => h.source === 'skillhub')?.downloads === 123)
  const detail = await ctx.skills.marketDetail('skillhub', 'mock-skill')
  check('detail returns skillMd + files', detail.skillMd?.includes('Mock skill') === true && detail.files?.length === 2, detail)
  const claw = await ctx.skills.marketDetail('clawhub', 'mockowner/claw-mock')
  check('clawhub detail reads SKILL.md with owner', claw.skillMd?.includes('claw-mock') === true && claw.version === '0.2.0', claw)
}

console.log('2) 安装 / 多技能包 / provenance / update')
{
  const r = await ctx.skills.marketInstall('skillhub:mock-skill')
  check('market install writes skill + provenance', r.installed.length === 1 && existsSync(join(home, 'skills', 'mock-skill', 'SKILL.md')) && existsSync(join(home, 'skills', '.market-meta', 'mock-skill.json')), r)
  const tool = ctx.tools.get('skill_market')
  check('skill_market tool registered', Boolean(tool))
  const t = await tool.execute({ action: 'search', query: 'pdf', source: 'skillhub' })
  check('skill_market search returns JSON hits', String(t).includes('mock-skill'), String(t).slice(0, 120))
  // version update
  version = '1.1.0'; mdText = '---\nname: mock-skill\ndescription: Mock skill for market smoke\n---\n\nVersion two body.\n'
  const up = await ctx.skills.marketUpdate({ names: ['mock-skill'] })
  check('update replaces skill from new package', up.updated.length === 1 && readFileSync(join(home, 'skills', 'mock-skill', 'SKILL.md'), 'utf8').includes('Version two'), up)
  appendFileSync(join(home, 'skills', 'mock-skill', 'SKILL.md'), '\n# local edit\n')
  version = '1.2.0'; mdText = '---\nname: mock-skill\ndescription: Mock skill for market smoke\n---\n\nVersion three body.\n'
  const skip = await ctx.skills.marketUpdate({ names: ['mock-skill'] })
  check('update refuses locally-modified SKILL.md without force', skip.skipped.some((x) => x.name === 'mock-skill' && x.reason.includes('modified')))
  const forced = await ctx.skills.marketUpdate({ names: ['mock-skill'], force: true })
  check('update --force overwrites local edit', forced.updated.length === 1 && readFileSync(join(home, 'skills', 'mock-skill', 'SKILL.md'), 'utf8').includes('Version three'))
  // in-package upgrade
  version = '0.1.0'; mdText = '---\nname: pdf\ndescription: pdf skill\n---\n\npdf body\n'
  const np = await ctx.skills.marketInstall('skillhub:pdf')
  check('new package id installs under frontmatter name', np.installed[0]?.name === 'pdf' && existsSync(join(home, 'skills', 'pdf', 'SKILL.md')))
  version = '0.2.0'; mdText = '---\nname: pdf\ndescription: pdf skill\n---\n\npdf body v2\n'
  const up2 = await ctx.skills.marketUpdate({ names: ['pdf'] })
  check('update detects frontmatter name change of package without changing skill dir', up2.updated.length === 1 && up2.updated[0]?.name === 'pdf' && readFileSync(join(home, 'skills', 'pdf', 'SKILL.md'), 'utf8').includes('v2'), up2)
  // multi-skill package
  const err = await ctx.skills.marketInstall('skillhub:multi').catch((e) => String(e?.message ?? e))
  check('multi-skill package without --skill/--all errors with candidates', typeof err === 'string' && err.includes('alpha') && err.includes('beta'), err)
  const one = await ctx.skills.marketInstall('skillhub:multi', { skill: 'alpha' })
  check('--skill installs only selected skill', one.installed.length === 1 && one.installed[0]?.name === 'alpha-skill' && !existsSync(join(home, 'skills', 'beta-skill')))
  const both = await ctx.skills.marketInstall('skillhub:multi', { all: true, force: true })
  check('--all installs all skills in pack', both.installed.length === 2 && existsSync(join(home, 'skills', 'alpha-skill', 'ref.txt')) && existsSync(join(home, 'skills', 'beta-skill', 'SKILL.md')), both)
  const un = await ctx.skills.marketInstall('skillhub:mock-skill', { force: true })
  check('force overwrite updates same skill', un.installed.length === 1)
}

console.log('3) 安全校验（zip 路径穿越 / 限制 / 无效包）')
{
  const limits = resolveMarketLimits({ timeoutMs: 5000, install: { maxFiles: 3, maxUncompressedBytes: 100, maxPackageBytes: 10000 } })
  const evil = zipSync({ '../evil.txt': strToU8('x'), 'SKILL.md': strToU8(mdText) })
  const e1 = (() => { try { safeUnzip(evil, limits); return '' } catch (e) { return String(e?.message ?? String(e)) } })()
  check('safeUnzip rejects ../ traversal', e1.includes('traversal'), e1)
  const abs = zipSync({ '/abs.txt': strToU8('x') })
  const e2 = (() => { try { safeUnzip(abs, limits); return '' } catch (e) { return String(e?.message ?? String(e)) } })()
  check('safeUnzip rejects absolute path', e2.includes('absolute'), e2)
  const many = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, strToU8('x')]))
  const e3 = (() => { try { safeUnzip(zipSync(many), limits); return '' } catch (e) { return String(e?.message ?? String(e)) } })()
  check('safeUnzip enforces maxFiles', e3.includes('too many'), e3)
  const big = zipSync({ 'SKILL.md': strToU8('x'.repeat(2000)) })
  const e4 = (() => { try { safeUnzip(big, limits); return '' } catch (e) { return String(e?.message ?? String(e)) } })()
  check('safeUnzip enforces uncompressed size', e4.includes('uncompressed'), e4)
  const unsafeErr = await ctx.skills.marketInstall('skillhub:unsafe').catch((e) => String(e?.message ?? e))
  check('market install rejects unsafe zip', typeof unsafeErr === 'string' && unsafeErr.includes('traversal'), unsafeErr)
  const badErr = await ctx.skills.marketInstall('skillhub:no-such').catch((e) => String(e?.message ?? e))
  check('invalid package / missing skill errors', typeof badErr === 'string' && badErr.length > 0)
}

console.log('4) 单源失败隔离 / CLI 对应服务')
{
  // configure a bad clawhub base URL: other sources still succeed
  const home2 = mkdtempSync(join(tmpdir(), 'deapth-skills-market-bad-'))
  writeFileSync(join(home2, 'config.yaml'), `_config_version: 1
model: { provider: x, model: y }
skills:
  market:
    enabled: true
    timeout_ms: 2000
    providers:
      skillhub: { enabled: true, base_url: "${base}" }
      modelscope: { enabled: true, base_url: "http://127.0.0.1:1" }
      clawhub: { enabled: true, base_url: "${base}/broken" }
`)
  const ctx2 = await boot({ configPath: join(home2, 'config.yaml') })
  const r = await ctx2.skills.marketSearch('pdf', { sources: ['skillhub', 'modelscope', 'clawhub'] })
  check('one provider failure isolated, others still return hits', r.hits.some((h) => h.source === 'skillhub') && r.errors.length === 2, r)
}

console.log(`\n${pass}/${pass + fail} passed`)
server.close()
process.exit(fail ? 1 : 0)
