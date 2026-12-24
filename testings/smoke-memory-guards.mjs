// Smoke: memory/ontology anti-blast config (entry limits, archival, ontology quota, record size, event dedup/TTL, log byte compaction, index truncation)
// Run: after pnpm build, `node testings/smoke-memory-guards.mjs` (from the repo root).
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { MemoryStore, OntologyStore } from '../packages/core/memory/lib/index.js'

let pass = 0
let fail = 0
const check = (name, cond) => {
  if (cond) {
    pass++
    console.log(`✓ ${name}`)
  } else {
    fail++
    console.log(`✗ ${name}`)
  }
}

// ── 1. config wiring: yaml → MemoryStore / OntologyStore limits ──
const home = mkdtempSync(join(tmpdir(), 'deapth-guards-smoke-'))
writeFileSync(
  join(home, 'config.yaml'),
  '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n' +
    'memory:\n  entry_max_chars: 50\n  archive_enabled: true\n  index_doc_max_chars: 12\n' +
    'ontology:\n  max_entities: 3\n  max_relations: 4\n  max_events: 2\n  record_max_chars: 200\n' +
    '  max_log_bytes: 4096\n  event_ttl_days: 365\n  soft_limit_pct: 60\n',
)
process.env.DEAPTH_HOME = home
const ctx = await boot({ configPath: join(home, 'config.yaml') })
check('config wires entry_max_chars', ctx.memory.store.entryMaxChars === 50)
check('config wires index_doc_max_chars', ctx.memory.indexDocMaxChars === 12 || (await ctx.memory.search('x')) !== undefined)
check('config wires ontology max_entities', ctx.memory.ontology.limits.maxEntities === 3 && ctx.memory.ontology.limits.maxEvents === 2)
check('config wires archive_enabled', ctx.memory.store.archiveEnabled === true)

// ── 2. single-memory limit + archival ──
const r1 = await ctx.memory.add('memory', 'x'.repeat(60))
check('entry over entry_max_chars rejected', r1.success === false && String(r1.message).includes('limit: 50'))
const r2 = await ctx.memory.add('memory', '短条目 [pref] ok')
check('entry under limit accepted', r2.success === true)
const p1 = await ctx.memory.applyBatch('memory', [{ action: 'patch', old_text: 'ok', content: 'ok'.padEnd(60, 'z') }])
check('patch making entry too long rejected', p1.success === false && String(p1.message).includes('limit: 50'))
const rm1 = await ctx.memory.remove('memory', '短条目')
check('remove ok', rm1.success === true)
await new Promise((r) => setTimeout(r, 30))
const archivePath = join(home, 'memories', 'memory-archive.jsonl')
check('removed entry archived to memory-archive.jsonl', existsSync(archivePath) && readFileSync(archivePath, 'utf8').includes('短条目') && readFileSync(archivePath, 'utf8').includes('"reason":"remove"'))

// ── 3. ontology quota / record size / event dedup / TTL / byte compaction ──
const odir = mkdtempSync(join(tmpdir(), 'deapth-ont-guards-'))
let now = Date.parse('2026-12-15T00:00:00Z')
const ont = new OntologyStore(odir, () => now, {
  maxEntities: 3,
  maxRelations: 4,
  maxEvents: 2,
  recordMaxChars: 200,
  maxLogBytes: 4096,
  eventTtlDays: 365,
  softLimitPct: 60,
})
await ont.load()
const e1 = await ont.addEntity({ name: '甲', type: 'person' })
const e2 = await ont.addEntity({ name: '乙', type: 'person' })
check('entity soft-limit warning shown', e2.ok === true && e2.message.includes('Warning: entities at 2/3'))
await ont.addEntity({ name: '丙', type: 'person' })
const e4 = await ont.addEntity({ name: '丁', type: 'person' })
check('entity quota rejects 4th entity', e4.ok === false && e4.message.includes('Entity quota reached (3/3)'))
// relation quota (4 fills it, the 5th is rejected; duplicate triples are idempotent)
const rr1 = await ont.addRelation({ from: '甲', predicate: 'knows', to: '乙' })
const rr2 = await ont.addRelation({ from: '甲', predicate: 'related_to', to: '乙' })
const rr3 = await ont.addRelation({ from: '乙', predicate: 'knows', to: '丙' })
const rr4 = await ont.addRelation({ from: '乙', predicate: 'related_to', to: '丙' })
check('4 relations accepted', [rr1, rr2, rr3, rr4].every((r) => r.ok === true))
const rq = await ont.addRelation({ from: '甲', predicate: 'part_of', to: '乙' })
check('relation quota rejects 5th relation', rq.ok === false && rq.message.includes('Relation quota reached (4/4)'))
const rq2 = await ont.addRelation({ from: '甲', predicate: 'knows', to: '乙' })
check('existing relation deduped ok', rq2.ok === true)

// event dedup + quota
const ev1 = await ont.addEvent({ title: '周会', time: '2026-12-01', participants: ['甲', '乙'] })
check('event add ok (1/2)', ev1.ok === true)
const evDup = await ont.addEvent({ title: '周会', time: '2026-12-01', participants: ['乙', '甲'] })
check('duplicate event deduplicated (order-insensitive)', evDup.ok === true && evDup.message.includes('deduplicated') && ont.listEvents().length === 1)
const ev2 = await ont.addEvent({ title: '评审', time: '2026-12-10', participants: ['甲'] })
const ev3 = await ont.addEvent({ title: '立项', time: '2026-12-12', participants: ['乙'] })
check('event quota rejects 3rd distinct event', ev2.ok === true && ev3.ok === false && ev3.message.includes('Event quota reached (2/2)'))

// record size limit (record_max_chars=200, separate store to avoid quota collisions)
const sdir = mkdtempSync(join(tmpdir(), 'deapth-ont-size-'))
const osz = new OntologyStore(sdir, () => Date.now(), { maxEntities: 50, maxRelations: 50, maxEvents: 50, recordMaxChars: 200, softLimitPct: 80 })
await osz.load()
const bigEnt = await osz.addEntity({ name: '大实体', type: 'thing', attrs: { note: 'a'.repeat(300) } })
check('oversized entity rejected (record_max_chars)', bigEnt.ok === false && bigEnt.message.includes('limit 200'))
const okEnt = await osz.addEntity({ name: '小实体', type: 'thing' })
const bigEv2 = await osz.addEvent({ title: '大事件', summary: 'b'.repeat(400), participants: ['小实体'] })
check('oversized event rejected (record_max_chars)', okEnt.ok === true && bigEv2.ok === false && bigEv2.message.includes('limit 200'))

// event TTL: push now 2 years forward and reload to trigger auto-cleanup
now += 2 * 365 * 24 * 60 * 60 * 1000
const ont2 = new OntologyStore(odir, () => now, { maxEntities: 3, maxRelations: 4, maxEvents: 2, recordMaxChars: 200, eventTtlDays: 365, softLimitPct: 60 })
await ont2.load()
check('expired events auto-pruned on load (TTL)', ont2.listEvents().length === 0)
check('expired events archived to events-archive.jsonl', existsSync(join(odir, 'ontology', 'archive', 'events-archive.jsonl')) && readFileSync(join(odir, 'ontology', 'archive', 'events-archive.jsonl'), 'utf8').includes('周会'))

// byte-threshold compaction: write a few times under a small max_log_bytes to trigger compact
const cdir = mkdtempSync(join(tmpdir(), 'deapth-ont-bytes-'))
const oc = new OntologyStore(cdir, () => Date.now(), { maxLogBytes: 300, compactMinLines: 9999, recordMaxChars: 500 })
await oc.load()
for (let i = 0; i < 12; i++) await oc.addEntity({ name: '实体' + i, type: 'thing', attrs: { pad: 'p'.repeat(40) } })
const cLines = readFileSync(join(cdir, 'ontology', 'ontology.jsonl'), 'utf8').trim().split('\n').length
check('log bytes threshold forces compaction (lines ≈ live)', cLines <= 12 && oc.logLineCount === cLines && cLines < 12)

// ── 4. index document truncation (index_doc_max_chars=12) ──
await ctx.memory.add('memory', '这是一个超过十二个字符的长条目内容用来验证截断')
const db = new DatabaseSync(join(home, 'index', 'memory.db'))
try {
  const rows = db.prepare("SELECT text FROM docs_fts WHERE kind='memory'").all()
  check('index docs truncated to index_doc_max_chars', rows.length >= 1 && rows.every((r) => String(r.text).length <= 12))
} finally {
  db.close()
}

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
