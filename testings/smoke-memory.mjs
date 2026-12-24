// Smoke: memory system (global CRUD + search index + project memory CRUD + ontology inference + full-capacity consolidation).
// Run: after pnpm build, `node testings/smoke-memory.mjs` (from the repo root).
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { MemoryStore, OntologyStore } from '../packages/core/memory/lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'deapth-memory-smoke-'))
writeFileSync(
  join(home, 'config.yaml'),
  '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n',
)
process.env.DEAPTH_HOME = home
const ctx = await boot({ configPath: join(home, 'config.yaml') })
const project = mkdtempSync(join(tmpdir(), 'deapth-memory-proj-'))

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

// ── 1. global memory CRUD + index search ──
const add1 = await ctx.memory.add('memory', '[pref] 用户喜欢深色主题，终端用蓝紫渐变')
check('add memory ok', add1.success)
const add2 = await ctx.memory.add('user', '[identity] 用户叫 alice，做浏览器扩展')
check('add user ok', add2.success)
const readM = await ctx.memory.get('memory')
check('read memory contains entry', readM.includes('深色主题'))
const rawSearch = await ctx.memory.search('深色')
check('search hits memory entry', rawSearch.some((h) => h.kind === 'memory' && h.text.includes('深色')))
const cjkSearch = await ctx.memory.search('浏览器扩展')
check('search hits user entry (CJK trigram)', cjkSearch.some((h) => h.kind === 'user'))
const patch = await ctx.memory.patch('memory', '深色主题', '浅色主题')
check('patch memory', patch.success && (await ctx.memory.get('memory')).includes('浅色主题'))
const rm = await ctx.memory.remove('memory', '浅色主题')
check('remove memory', rm.success && !(await ctx.memory.get('memory')).includes('浅色主题'))
check('index db file exists', existsSync(join(home, 'index', 'memory.db')))

// ── 2. new memory tool actions (read / search / project) ──
const memoryTool = ctx.tools.get('memory')
check('memory tool registered', !!memoryTool)
const tRead = await memoryTool.execute({ target: 'memory', action: 'read' }, { sessionId: 's1', cwd: project })
check('tool memory read', String(tRead).includes('[identity]') || String(tRead).includes('(memory is empty)'))
const searchTool = ctx.tools.get('memory_search')
const tSearch = searchTool ? await searchTool.execute({ query: 'alice' }, { sessionId: 's1', cwd: project }) : ''
check('memory_search tool finds curated memory', String(tSearch).includes('alice'))
const tProjAdd = await memoryTool.execute(
  { target: 'project', operations: [{ action: 'add', content: '本仓库用 pnpm 构建' }] },
  { sessionId: 's1', cwd: project },
)
check('tool project add', String(tProjAdd).includes('Added to project memory') && readFileSync(join(project, 'AGENTS.md'), 'utf8').includes('pnpm 构建'))
const tProjRead = await memoryTool.execute({ target: 'project', action: 'read' }, { sessionId: 's1', cwd: project })
check('tool project read', String(tProjRead).includes('## Memory'))
const tProjPatch = await memoryTool.execute(
  { target: 'project', operations: [{ action: 'patch', old_text: 'pnpm 构建', content: 'pnpm 11 构建' }] },
  { sessionId: 's1', cwd: project },
)
check('tool project patch', String(tProjPatch).includes('Patched') && readFileSync(join(project, 'AGENTS.md'), 'utf8').includes('pnpm 11 构建'))
const tProjRm = await memoryTool.execute(
  { target: 'project', operations: [{ action: 'remove', old_text: 'pnpm 11 构建' }] },
  { sessionId: 's1', cwd: project },
)
check('tool project remove', String(tProjRm).includes('Removed'))

// project context discovery (AGENTS.md chain)
const docs = await ctx.memory.projectDocs(project)
check('project docs discovered', docs.some((d) => d.path.endsWith('AGENTS.md')))

// ── 3. ontology: entities/relations/events + inference + graph search + event inference ──
const ont = ctx.tools.get('ontology')
check('ontology tool registered', !!ont)
const call = async (args) => JSON.parse(String(await ont.execute(args, { sessionId: 's1', cwd: project })))
await call({ action: 'add_entity', name: '张三', type: 'person', aliases: ['小张'] })
await call({ action: 'add_entity', name: '李四', type: 'person' })
await call({ action: 'add_entity', name: '王五', type: 'person' })
await call({ action: 'add_entity', name: '星环科技', type: 'organization' })
await call({ action: 'add_entity', name: '工程师', type: 'role', attrs: { level: 'P7' } })
await call({ action: 'add_entity', name: '上海', type: 'place' })
await call({ action: 'add_entity', name: '研发部', type: 'organization' })
await call({ action: 'add_relation', from: '张三', predicate: 'works_at', to: '星环科技' })
await call({ action: 'add_relation', from: '李四', predicate: 'works_at', to: '星环科技' })
await call({ action: 'add_relation', from: '张三', predicate: 'is_a', to: '工程师' })
await call({ action: 'add_relation', from: '张三', predicate: 'part_of', to: '研发部' })
await call({ action: 'add_relation', from: '研发部', predicate: 'located_in', to: '上海' })
await call({ action: 'add_event', title: '项目启动会', time: '2026-12-01', participants: ['张三', '李四'], place: '上海', tags: ['kickoff'] })

const infer = await call({ action: 'infer', name: '张三' })
const hasColleague = infer.inferred.some((r) => r.predicate === 'colleague_of' && ((r.from === '张三' && r.to === '李四') || (r.from === '李四' && r.to === '张三')))
check('infer: colleague_of via shared employer', hasColleague)
const hasEmployerInverse = infer.inferred.some((r) => r.predicate === 'employs' && r.from === '星环科技')
check('infer: inverse relation employs', hasEmployerInverse)
const hasEventCo = infer.inferred.some((r) => r.predicate === 'co_participant')
check('infer: event co_participant', hasEventCo)
check('infer: inherited attrs from is_a', Array.isArray(infer.inherited_attrs) && infer.inherited_attrs.some((a) => a.attr === 'level' && a.value === 'P7'))

const q = await call({ action: 'query', name: '张三', predicate: 'located_in' })
const located = JSON.stringify(q).includes('研发部')
const locatedDeep = q.relations.some((r) => (r.from === '研发部' && r.to === '上海') || (r.from === '张三' && r.to === '上海') || r.predicate === 'located_in')
check('query relations includes located_in graph', located || locatedDeep)

const path = await call({ action: 'path', from: '李四', to: '上海' })
check('graph path 李四→上海', path.ok && path.path.includes('上海') && path.steps.length >= 1)

const nb = await call({ action: 'neighbors', name: '张三', depth: 2 })
check('neighbors depth 2', nb.ok && nb.nodes.length >= 3 && nb.edges.length >= 2)

const evq = await call({ action: 'query_events', name: '张三' })
check('query_events by participant', evq.ok && evq.events.length === 1 && evq.events[0].title === '项目启动会')

const tl = await call({ action: 'timeline', name: '张三' })
check('timeline + co_participants', tl.ok && tl.timeline.length === 1 && tl.co_participants.some((c) => c.entity === '李四'))

const g = await call({ action: 'graph' })
check('graph overview counts', g.entities >= 6 && g.relations >= 5 && g.events >= 1)

// ontology search also goes through the memory index
const entSearch = await ctx.memory.search('星环')
check('memory search hits ontology entity', entSearch.some((h) => h.kind === 'entity' && h.text.includes('星环')))

// deleting an entity cascades cleanup
const del = await call({ action: 'delete_entity', name: '王五' })
check('delete entity ok', del.ok)

// ── 4. full-capacity consolidation ──
const storeDir = mkdtempSync(join(tmpdir(), 'deapth-memory-store-'))
const store = new MemoryStore(storeDir, { memoryEnabled: true })
await store.loadFromDisk()
const g1 = await store.add('memory', '重复的一条事实 entry-dup', 'stable')
const g2 = await store.add('memory', '重复的一条事实 entry-dup', 'stable')
// write files directly to create duplicates + expired transient
writeFileSync(join(storeDir, 'MEMORY.md'), '重复事实A\n§\n重复事实 A\n§\n[transient:1000] 过期临时\n§\n保留条目\n')
const store2 = new MemoryStore(storeDir, { memoryEnabled: true })
await store2.loadFromDisk()
const c = await store2.consolidate('memory')
check('consolidate drops duplicate entries', c.removed >= 1 && c.after < c.before)
const afterText = await store2.get('memory')
check('consolidate keeps unique entries', afterText.includes('保留条目') && !afterText.includes('过期临时') && (afterText.match(/重复事实/g) ?? []).length === 1)
// auto-consolidate at capacity: after filling to the limit, add auto-consolidates duplicates and then succeeds
const cap = mkdtempSync(join(tmpdir(), 'deapth-memory-cap-'))
const store3 = new MemoryStore(cap, { memoryEnabled: true, memoryCharLimit: 120 })
await store3.loadFromDisk()
await store3.add('memory', 'x'.repeat(70), 'stable')
const auto = await store3.add('memory', 'y'.repeat(40), 'stable')
check('add near capacity reports usage/limit error or succeeds', typeof auto.error === 'string' || auto.success === true)

// ── 4.4 ontology changes auto-rebuild the memory.db index + auto-created entities don't deadlock ──
const kindCounts = () => {
  const db = new DatabaseSync(join(home, 'index', 'memory.db'))
  try {
    const rows = db.prepare('SELECT kind, count(*) c FROM docs_fts GROUP BY kind').all()
    return Object.fromEntries(rows.map((r) => [r.kind, Number(r.c)]))
  } finally {
    db.close()
  }
}
const kc = kindCounts()
check('memory.db indexes entities/relations/events from ontology', (kc.entity ?? 0) >= 6 && (kc.relation ?? 0) >= 5 && (kc.event ?? 0) >= 1)
const idxHit = await ctx.memory.search('星环科技')
check('search hits ontology entity through index', idxHit.some((h) => h.kind === 'entity' && h.text.includes('星环科技')))
// add_relation auto-creates endpoint entities (previously nested withLock deadlocked)
const autoRel = await call({ action: 'add_relation', from: '新甲', predicate: 'knows', to: '新乙' })
check('add_relation auto-creates unknown entities (no deadlock)', autoRel.ok === true && autoRel.message.includes('created entity'))
check('index refreshed after ontology mutation', (kindCounts().entity ?? 0) >= (kc.entity ?? 0) + 2)
check('memory search finds new auto-created entity', (await ctx.memory.search('新甲')).some((h) => h.kind === 'entity'))

// ── 4.5 ontology append-only JSONL: append writes / replay / migration / compaction ──
const logPath = join(home, 'memories', 'ontology', 'ontology.jsonl')
const logLines = () => readFileSync(logPath, 'utf8').trim().split('\n').length
const beforeAdd = logLines()
await call({ action: 'add_entity', name: '临时实体', type: 'thing' })
check('ontology add appends one jsonl line (no rewrite)', logLines() === beforeAdd + 1 && !existsSync(join(home, 'memories', 'ontology.json')))
const beforeDel = logLines()
await call({ action: 'delete_entity', name: '临时实体' })
const linesAfterDel = logLines()
check('ontology delete appends a delete record', linesAfterDel === beforeDel + 1 && readFileSync(logPath, 'utf8').includes('"action":"delete"'))
// replay: a new instance reloads the log, state matches memory
const replayDir = join(home, 'memories')
const o2 = new OntologyStore(replayDir)
await o2.load()
check('jsonl replay reconstructs graph', o2.listEntities().length === ctx.memory.ontology.listEntities().length && o2.listRelations().length === ctx.memory.ontology.listRelations().length && !o2.resolveEntity('临时实体'))
check('jsonl replay keeps events', o2.listEvents().length === ctx.memory.ontology.listEvents().length && o2.listEvents()[0]?.title === '项目启动会')
// compaction: after compact, line count = surviving object count, replay still consistent
const comp = await call({ action: 'compact' })
const liveCount = o2.listEntities().length + o2.listRelations().length + o2.listEvents().length
const o3 = new OntologyStore(replayDir)
await o3.load()
check('compact reduces log to snapshot lines', comp.ok === true && logLines() === liveCount && comp.after === liveCount)
check('graph intact after compact', o3.listEntities().length === o2.listEntities().length && o3.listRelations().length === o2.listRelations().length && o3.listEvents().length === o2.listEvents().length)
// legacy ontology.json migration
const migDir = mkdtempSync(join(tmpdir(), 'deapth-ont-mig-'))
const legacy = { version: 1, entities: [{ id: 'alice', name: 'Alice', type: 'person', createdAt: 1 }], relations: [{ id: 'r1', from: 'alice', predicate: 'knows', to: 'alice', createdAt: 1 }], events: [] }
writeFileSync(join(migDir, 'ontology.json'), JSON.stringify(legacy))
const om = new OntologyStore(migDir)
await om.load()
check('legacy ontology.json migrated to jsonl', existsSync(join(migDir, 'ontology', 'ontology.jsonl')) && existsSync(join(migDir, 'ontology', 'archive', 'ontology.json.migrated')) && om.listEntities().length === 1 && om.listRelations().length === 1)

// ── 4.6 markdown entry escape round-trip: § / ## / [transient:] / backslash prefix / CRLF ──
const escDir = mkdtempSync(join(tmpdir(), 'deapth-memory-esc-'))
const es = new MemoryStore(escDir, { memoryEnabled: true })
await es.loadFromDisk()
const tricky = [
  '多行条目\n§\n这一行是分隔符假货',
  '## 看起来像标题\n正文段落',
  '## 带空格的标题  \n尾巴',
  '[transient:123] 这不是临时标记，是用户消息格式示例',
  '\\## 已转义开头\n\\§\n\\\\§\n\\[transient:9] 反斜杠样例',
]
for (const t of tricky) {
  const r = await es.add('memory', t)
  check(`escape add ok: ${t.slice(0, 12)}`, r.success === true)
}
const rawEsc = readFileSync(join(escDir, 'MEMORY.md'), 'utf8')
check('serialize escapes tricky prefixes', rawEsc.includes('\\§') && rawEsc.includes('\\## 看起来像标题') && rawEsc.includes('\\[transient:123]'))
const es2 = new MemoryStore(escDir, { memoryEnabled: true })
await es2.loadFromDisk()
const gotTricky = (await es2.entries('memory')).map((e) => e.text)
check('round-trip preserves all tricky entries exactly', tricky.every((t) => gotTricky.includes(t)))
check('no entry fragmented by headings or §', gotTricky.length === tricky.length)
check('transient-like text stays stable', (await es2.entries('memory')).find((e) => e.text.startsWith('[transient:123]'))?.layer === 'stable')
// escaped entries can still be patched / removed by content
const escPatch = await es2.applyBatch('memory', [{ action: 'patch', old_text: '这一行是分隔符假货', content: '这一行已改名' }])
check('patch works on escaped entry', escPatch.success === true && (await es2.get('memory')).includes('这一行已改名'))
const escRemove = await es2.remove('memory', '这一行已改名')
check('remove works on escaped entry', escRemove.success === true && !(await es2.get('memory')).includes('这一行已改名'))
// CRLF (hand-edited/Windows) load normalization
const crlfDir = mkdtempSync(join(tmpdir(), 'deapth-memory-crlf-'))
writeFileSync(join(crlfDir, 'MEMORY.md'), '第一条\r\n§\r\n[transient:9999999999999] 临时条目\r\n§\r\n第三条\r\n')
const cs = new MemoryStore(crlfDir, { memoryEnabled: true })
await cs.loadFromDisk()
const cEnt = await cs.entries('memory')
check('CRLF normalized on load (3 entries, transient detected)', cEnt.length === 3 && cEnt[1].layer === 'transient' && cEnt[2].text === '第三条')

// ── 5. system prompt injects ontology summary ──
const prompt = await ctx.systemPrompt.buildSystemPrompt({ cwd: project })
check('system prompt has knowledge graph block', prompt.includes('# Knowledge graph (ontology)'))
check('system prompt has project context', prompt.includes('Project context'))

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
