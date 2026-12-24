// Smoke: cross-process file locks (memory / project AGENTS.md / ontology / generic lock mutual exclusion + stale reclamation) + cron sqlite execution store
// Run: after pnpm build, `node testings/smoke-file-locks.mjs`
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { withFileLock } from '../packages/shared/lib/file-lock.js'
import { appendExecution, listExecutions } from '../packages/core/cron/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`) }
}
const root = resolve('.')
const modUrl = (rel) => pathToFileURL(join(root, rel)).href
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const runChild = (code, env = {}) => new Promise((res) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', (c) => (out += c))
  child.stderr.on('data', (c) => (err += c))
  child.on('close', (code) => res({ code, out: out.trim(), err: err.trim() }))
})

console.log('1) 通用 withFileLock：跨进程互斥 + stale 回收')
{
  const dir = mkdtempSync(join(tmpdir(), 'deapth-lock-'))
  const counter = join(dir, 'counter.txt')
  writeFileSync(counter, '0')
  const lockPath = join(dir, 'counter.lock')
  const code = `
    import { readFileSync, writeFileSync } from 'node:fs'
    import { withFileLock } from ${JSON.stringify(modUrl('packages/shared/lib/file-lock.js'))}
    await withFileLock(${JSON.stringify(lockPath)}, async () => {
      const n = Number(readFileSync(${JSON.stringify(counter)}, 'utf8'))
      await new Promise((r) => setTimeout(r, 40))
      writeFileSync(${JSON.stringify(counter)}, String(n + 1))
    })
  `
  await Promise.all([runChild(code), runChild(code), runChild(code), runChild(code)])
  check('4 concurrent processes serialize read-modify-write', readFileSync(counter, 'utf8').trim() === '4', readFileSync(counter, 'utf8'))
  check('lock dir released after completion', !existsSync(lockPath))
  // stale: hand-craft a lock dir from 60s ago; withFileLock should reclaim it and succeed
  mkdirSync(lockPath)
  const old = new Date(Date.now() - 60_000)
  utimesSync(lockPath, old, old)
  const got = await withFileLock(lockPath, async () => 'recovered', { staleMs: 10_000 })
  check('stale lock auto-reclaimed', got === 'recovered' && !existsSync(lockPath))
}

console.log('2) 记忆文件锁（MEMORY.md.lock：并发 add 不丢更新）')
{
  const dir = mkdtempSync(join(tmpdir(), 'deapth-memlock-'))
  const code = (i) => `
    import { MemoryStore } from ${JSON.stringify(modUrl('packages/core/memory/lib/index.js'))}
    const s = new MemoryStore(${JSON.stringify(dir)}, { memoryEnabled: true })
    await s.loadFromDisk()
    const r = await s.add('memory', '并发记忆条目-' + ${i})
    if (!r.success) { console.error(JSON.stringify(r)); process.exit(1) }
  `
  const results = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => runChild(code(i))))
  check('all 6 child writers succeeded', results.every((r) => r.code === 0), results.map((r) => r.err))
  const { MemoryStore } = await import(modUrl('packages/core/memory/lib/index.js'))
  const s = new MemoryStore(dir, { memoryEnabled: true })
  await s.loadFromDisk()
  const texts = (await s.entries('memory')).map((e) => e.text).sort()
  check('all 6 entries survived (no lost update)', texts.length === 6 && texts.every((t, i) => t === `并发记忆条目-${i}`), texts)
  check('sidecar lock file cleaned up', !existsSync(join(dir, 'MEMORY.md.lock')))
}

console.log('3) 项目记忆锁（AGENTS.md.lock：并发 add 不丢条目）')
{
  const dir = mkdtempSync(join(tmpdir(), 'deapth-projlock-'))
  const code = (i) => `
    import { addProjectMemory } from ${JSON.stringify(modUrl('packages/core/memory/lib/index.js'))}
    const r = await addProjectMemory(${JSON.stringify(dir)}, '项目规则-' + ${i})
    if (!r.ok) { console.error(r.message); process.exit(1) }
  `
  const results = await Promise.all([0, 1, 2, 3].map((i) => runChild(code(i))))
  check('all 4 project writers succeeded', results.every((r) => r.code === 0), results.map((r) => r.err))
  const content = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
  check('all 4 bullets present in AGENTS.md', [0, 1, 2, 3].every((i) => content.includes(`- 项目规则-${i}`)), content)
}

console.log('4) 本体日志锁（ontology.jsonl.lock：并发 addEntity 不丢实体）')
{
  const dir = mkdtempSync(join(tmpdir(), 'deapth-ontlock-'))
  const code = (i) => `
    import { OntologyStore } from ${JSON.stringify(modUrl('packages/core/memory/lib/index.js'))}
    const o = new OntologyStore(${JSON.stringify(dir)})
    await o.load()
    const r = await o.addEntity({ name: '实体' + ${i}, type: 'thing' })
    if (!r.ok) { console.error(JSON.stringify(r)); process.exit(1) }
  `
  const results = await Promise.all([0, 1, 2, 3].map((i) => runChild(code(i))))
  check('all 4 ontology writers succeeded', results.every((r) => r.code === 0), results.map((r) => r.err))
  const { OntologyStore } = await import(modUrl('packages/core/memory/lib/index.js'))
  const o = new OntologyStore(dir)
  await o.load()
  check('all 4 entities survived replay', o.listEntities().length === 4 && o.listEntities().some((e) => e.name === '实体3'), o.listEntities().map((e) => e.name))
}

console.log('5) cron SQLite 执行库（executions.db）+ 旧 jsonl 迁移 + deliveries.db')
{
  const dir = mkdtempSync(join(tmpdir(), 'deapth-cronsql-'))
  appendExecution(dir, { id: 'e1', jobId: 'j1', jobName: 'job1', trigger: 'schedule', startedAt: 1000, finishedAt: 1100, status: 'ok', outputChars: 5 })
  appendExecution(dir, { id: 'e2', jobId: 'j2', jobName: 'job2', trigger: 'manual', startedAt: 2000, finishedAt: 2100, status: 'error', error: 'boom' })
  check('executions.db created', existsSync(join(dir, 'executions.db')))
  const rows = listExecutions(dir, { limit: 10 })
  check('listExecutions reads sqlite rows (newest first)', rows.length === 2 && rows[0].id === 'e2' && rows[0].error === 'boom' && rows[1].id === 'e1')
  check('filter by jobId', listExecutions(dir, { jobId: 'j1' }).length === 1 && listExecutions(dir, { jobId: 'j1' })[0].status === 'ok')
  // legacy jsonl migration
  const dir2 = mkdtempSync(join(tmpdir(), 'deapth-cronsql-mig-'))
  writeFileSync(join(dir2, 'executions.jsonl'), JSON.stringify({ id: 'legacy1', jobId: 'j9', jobName: 'old', trigger: 'schedule', startedAt: 5, finishedAt: 6, status: 'ok' }) + '\n')
  const migrated = listExecutions(dir2, { limit: 5 })
  check('legacy executions.jsonl migrated to sqlite', migrated.length === 1 && migrated[0].id === 'legacy1' && existsSync(join(dir2, 'executions.jsonl.migrated')))
}

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
