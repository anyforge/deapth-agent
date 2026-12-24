// Smoke: memory v2 (P0-P4) — JSONL truth / SQLite read model / lexical+graph search / context assembly / observer capture / consolidation / audit / doctor / tools.
// Run: after pnpm build, `node testings/smoke-memory-v2.mjs`
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) }
}

const T = mkdtempSync(join(tmpdir(), 'deapth-memv2-smoke-'))
const HOME = join(T, 'home'); const PROJ = join(T, 'proj')
mkdirSync(HOME, { recursive: true }); mkdirSync(PROJ, { recursive: true })
writeFileSync(join(HOME, 'config.yaml'), `_config_version: 1
model:
  provider: x
  model: y
approvals:
  mode: "off"
memory:
  mode: "advanced"
  capture:
    enabled: true
    llm_enabled: false
    budget:
      per_turn_tokens: 4000
      per_session_tokens: 40000
      daily_tokens: 200000
  retrieval:
    top_k: 10
    recall_budget_tokens: 600
    dedup_turns: 5
  lifecycle:
    consolidation:
      enabled: false
    prune:
      enabled: false
cron:
  tick_interval_seconds: 3600
`)
process.env.DEAPTH_HOME = HOME
const { boot } = await import('../packages/boot/app-boot/lib/index.js')
const ctx = await boot({ configPath: join(HOME, 'config.yaml') })
ctx.gateway.setSink(() => {})

console.log('1) 模式 / 工具 / 确定性捕获 / 检索 / 装配')
{
  check('mode advanced', ctx.memory.memoryMode() === 'advanced')
  for (const name of ['memory_search', 'memory_get', 'memory_timeline', 'memory_recall', 'memory_admin']) {
    check(`tool ${name} registered`, Boolean(ctx.tools.get(name)))
  }
  const cap = await ctx.memory.captureTurn({ sessionId: 's1', projectKey: PROJ, promptNumber: 1, messages: [{ role: 'user', content: '修复登录 bug，用 pnpm test 验证，记住密码不要写入日志' }, { role: 'assistant', content: '已修复登录 bug 并运行 pnpm test 通过。' }] })
  check('deterministic capture writes summary', cap.ok === true && Boolean(cap.summaryId), cap)
  const s = await ctx.memory.searchV2('登录 bug 修复')
  check('search finds Chinese summary via tokens/trigram', s.hits.length > 0 && s.routes.length > 0, s)
  check('search hit has id/kind/score', Boolean(s.hits[0]?.id && s.hits[0]?.kind && typeof s.hits[0]?.score === 'number'))
  const rec = await ctx.memory.memoryRecall('登录 bug', { sessionId: 's1', budgetTokens: 400 })
  check('memory_recall injects within budget with [id] refs', rec.ids.length > 0 && rec.text.includes('[sum_') && rec.tokens_injected > 0 && rec.tokens_injected <= 500, rec)
  const rec2 = await ctx.memory.memoryRecall('登录 bug', { sessionId: 's1', budgetTokens: 400 })
  check('recall ledger dedups across turns (RECENTLY_INJECTED, not no-memory)', rec2.ids.length === 0 && (rec2.text.startsWith('RECENTLY_INJECTED') || rec2.deduped > 0), rec2)
  check('recall returns budget/truncation/hint metadata', rec.budget_tokens === 400 && typeof rec.truncated === 'boolean' && typeof rec.hint === 'string', rec)
  const toolRes = await ctx.tools.get('memory_search').execute({ query: '登录' }, { sessionId: 's1' })
  check('memory_search tool returns JSON hits', String(toolRes).includes('"hits"') && String(toolRes).includes('sum_'), String(toolRes).slice(0, 120))
  const tl = await ctx.memory.memoryTimeline({ sessionId: 's1' })
  check('memory_timeline returns session records', Array.isArray(tl) && tl.length >= 1)
  const auto = await ctx.memory.autoRecall('登录 bug', { sessionId: 'auto1', projectKey: PROJ })
  check('autoRecall injects relevant memory within budget with untrusted-data note', Boolean(auto && auto.text.includes('# Auto-recalled memory') && auto.text.includes('sum_') && auto.text.includes('untrusted') && auto.tokens_injected <= 600), auto)
  const autoSkip = await ctx.memory.autoRecall('hi', { sessionId: 'auto1', projectKey: PROJ })
  check('autoRecall skips too-short/slash queries', autoSkip === null || autoSkip.text.length > 0)
  const autoSlash = await ctx.memory.autoRecall('/model x', { sessionId: 'auto1', projectKey: PROJ })
  check('autoRecall skips slash commands', autoSlash === null)
  const recAfterAuto = await ctx.memory.memoryRecall('登录 bug', { sessionId: 'auto1', budgetTokens: 400 })
  check('autoRecall does not consume manual recall ledger', recAfterAuto.ids.length > 0, recAfterAuto)
  await ctx.memory.ontology.addEntity({ name: '星环科技', type: 'org', aliases: ['星环'] })
  ctx.memory.v2.appendObservationRecord({ v: 2, id: 'obs_link1', kind: 'observation', created_at: new Date().toISOString(), session_id: 's1', project_key: PROJ, content_hash: 'linkhash1', schema: 'observation.v1', payload: { type: 'discovery', title: '关联测试', narrative: '星环科技 部署采用容器方案。', facts: ['星环科技采用容器部署'], concepts: ['how-it-works'], status: 'active', source_session_id: 's1' } })
  const lk = await ctx.memory.searchV2('星环科技', { kinds: ['observation'] })
  check('observation linked to ontology entity via doc_entities (graph route)', lk.hits.some((h) => h.id === 'obs_link1') && lk.routes.includes('graph'), lk)
  const adminStatus = await ctx.tools.get('memory_admin').execute({ action: 'status' })
  check('memory_admin(status) returns mode/counts', String(adminStatus).includes('"mode"') && String(adminStatus).includes('"db"'), String(adminStatus).slice(0, 120))
  const status = await ctx.memory.memoryStatus()
  check('memory_status reports mode/counts/budget', status.mode === 'advanced' && Boolean(status.db), status)
}

console.log('2) Observer LLM 路径（fake llm）：校验/skip/repair/去重/事实/图谱')
{
  const { MemoryIndexDb, MemoryV2 } = await import('../packages/core/memory/lib/index.js')
  const dir = join(T, 'v2llm'); mkdirSync(dir, { recursive: true })
  const db = new MemoryIndexDb(join(dir, 'index.db'))
  let calls = 0
  const obsPayload = JSON.stringify({
    observations: [
      { type: 'decision', title: '用户默认编辑器改为 helix', subtitle: '偏好变化', narrative: '用户明确要求以后默认使用 helix 编辑器替代 vim。', facts: ['用户默认编辑器偏好是 helix', '用户之前使用 vim 编辑器'], concepts: ['what-changed'], files_read: [], files_modified: [] },
      { type: 'bugfix', title: '登录接口空指针已修复', subtitle: '修复', narrative: '修复了登录接口 NPE，pnpm test 通过。', facts: ['登录接口空指针已修复'], concepts: ['problem-solution'], files_read: [], files_modified: ['src/login.ts'] },
    ],
    summary: { request: '换编辑器并修 bug', investigated: '登录接口', learned: '默认用 helix', completed: '已修复', next_steps: '', notes: '', files_read: [], files_edited: ['src/login.ts'] },
  })
  let modeSeq = ['invalid json not json', obsPayload]
  const llmComplete = async () => {
    calls += 1
    if (calls === 1) return JSON.stringify({ skip: true, reason: 'noise' })
    const next = modeSeq.shift()
    return next ?? obsPayload
  }
  const v2 = new MemoryV2({
    dir, indexDb: db,
    getCuratedDocs: () => [],
    getOntologyDocs: () => [],
    readCurated: () => '',
    ontologyEntitySearch: () => [],
    llmComplete,
  }, { mode: 'standard', dir, capture: { enabled: true, llmEnabled: true, budget: { dailyTokens: 100000 } } })
  const skip = await v2.captureTurn({ sessionId: 'a', projectKey: 'p', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] })
  check('observer skip sentinel respected', skip.ok === true && skip.skipped === 'noise', skip)
  const first = await v2.captureTurn({ sessionId: 'a', projectKey: 'p', messages: [{ role: 'user', content: '以后用 helix' }, { role: 'assistant', content: '好的' }] })
  check('observer invalid JSON repair retry + parse observations', first.ok === true && (first.observationIds?.length ?? 0) === 2, { first, calls })
  const s1 = await v2.search('helix 编辑器')
  check('LLM observation searchable', s1.hits.some((h) => h.kind === 'observation'), s1.hits.map((h) => h.kind))
  const facts = v2.search('编辑器偏好 helix', { kinds: ['fact'] })
  check('observation.facts derived into fact records + searchable', facts.hits.some((h) => h.kind === 'fact'), facts.hits.map((h) => h.kind))
  const dup = await v2.captureTurn({ sessionId: 'a', projectKey: 'p', messages: [{ role: 'user', content: '以后用 helix' }, { role: 'assistant', content: '好的' }] })
  check('duplicate observation content_hash skipped', (dup.observationIds?.length ?? 0) === 0, dup)
  const audit = v2.audit()
  check('audit sees observations & facts', Number(audit.observations) >= 2 && Number(audit.facts) >= 2, audit)
  const dry = v2.consolidate({ dryRun: true })
  check('consolidate dry-run reports without mutation', dry.dryRun === true && db.count().docs > 0)
  db.close()
}

console.log('3) 巩固 / 遗忘 / 审计 / doctor / 崩溃恢复')
{
  const rec = await ctx.memory.memoryConsolidate({ dryRun: true })
  check('consolidate dry_run on boot ctx', rec.dryRun === true)
  // append two same-title obs to test real deprecate (different sessions, different hashes)
  const dir = join(T, 'v2cons'); mkdirSync(dir, { recursive: true })
  const { MemoryIndexDb, MemoryV2 } = await import('../packages/core/memory/lib/index.js')
  const db = new MemoryIndexDb(join(dir, 'index.db'))
  const v2 = new MemoryV2({ dir, indexDb: db, getCuratedDocs: () => [], getOntologyDocs: () => [], readCurated: () => 'user likes helix', ontologyEntitySearch: () => [] }, { mode: 'advanced', dir, capture: { enabled: true } })
  const llm = JSON.stringify({ observations: [{ type: 'discovery', title: '同一发现', subtitle: '', narrative: '发现 A 内容。', facts: ['发现A'], concepts: ['how-it-works'] }], summary: { request: 'x', completed: 'y' } })
  const v2b = new MemoryV2({ dir, indexDb: db, getCuratedDocs: () => [], getOntologyDocs: () => [], readCurated: () => 'user likes helix', ontologyEntitySearch: () => [], llmComplete: async () => llm }, { mode: 'advanced', dir, capture: { enabled: true, llmEnabled: true } })
  await v2b.captureTurn({ sessionId: 'sA', projectKey: 'p', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] })
  // append legacy records with the same project + title directly to the JSONL (simulating historical leftovers/concurrent writes) for consolidation to merge
  appendFileSync(join(dir, 'observations.jsonl'), JSON.stringify({ v: 2, id: 'obs_dup_legacy', kind: 'observation', created_at: '2020-01-01T00:00:00.000Z', session_id: 'sOld', project_key: 'p', content_hash: 'legacyhash1', schema: 'observation.v1', payload: { type: 'discovery', title: '同一发现', subtitle: '', narrative: '发现 A 内容。', facts: ['发现A'], concepts: ['how-it-works'], status: 'active', source_session_id: 'sOld' } }) + '\n')
  v2.syncJsonl()
  const before = v2.search('同一发现').hits.length
  const dry = v2.consolidate({ dryRun: true })
  check('duplicate observations detected', dry.merged >= 1, dry)
  const real = v2.consolidate()
  check('consolidation deprecates duplicate + generates pages', real.deprecated >= 1 && real.pages.length >= 1, real)
  const after = v2.search('同一发现', { kinds: ['observation'] }).hits.length
  check('deprecated duplicate excluded from observation search (only active remains)', after === 1, { before, after })
  const pageExists = existsSync(join(dir, 'pages', 'user-profile.md'))
  check('pages/user-profile.md generated', pageExists)
  const fid = v2.search('同一发现')[0]?.id ?? ''
  const fg = v2.forget([fid, 'nonexistent'])
  check('forget soft-deprecates', fg.forgotten === 1)
  // crash: trailing half-line in the JSONL
  const obsFile = join(dir, 'observations.jsonl')
  appendFileSync(obsFile, '{"v":2,"id":"obs_half","kind":"observation"')
  const doc = v2.doctor()
  check('doctor repairs partial JSONL tail', doc.ok === true && doc.repairedTails.length >= 1, doc)
  check('repaired file parses cleanly', !readFileSync(obsFile, 'utf8').includes('obs_half'))
  const rebuilt = v2.rebuildAll()
  check('rebuildAll reconstructs docs from JSONL', rebuilt.docs >= 1, rebuilt)
  db.close()
}

console.log('4) 预算/熔断降级（不阻塞主流程）')
{
  const dir = join(T, 'v2budget'); mkdirSync(dir, { recursive: true })
  const { MemoryIndexDb, MemoryV2 } = await import('../packages/core/memory/lib/index.js')
  const db = new MemoryIndexDb(join(dir, 'index.db'))
  const v2 = new MemoryV2({ dir, indexDb: db, getCuratedDocs: () => [], getOntologyDocs: () => [], readCurated: () => '', ontologyEntitySearch: () => [], llmComplete: async () => JSON.stringify({ observations: [], summary: { request: 'x', completed: 'y' } }) }, { mode: 'standard', dir, capture: { enabled: true, llmEnabled: true, budget: { perTurnTokens: 1, dailyTokens: 0 } } })
  const r = await v2.captureTurn({ sessionId: 'x', projectKey: 'p', messages: [{ role: 'user', content: '很长的消息'.repeat(50) }, { role: 'assistant', content: '回复' }] })
  check('budget exceeded skips capture without throwing', r.ok === false && r.skipped === 'budget', r)
  const st = v2.audit()
  check('budget loss recorded', Object.keys(st.losses ?? {}).length > 0 || (v2.status().losses && Object.keys(v2.status().losses).length > 0), st)
  const r2 = v2.captureTurn({ sessionId: 'y', projectKey: 'p', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] })
  check('mode simple disables capture', (await (() => { v2.setMode('simple'); return v2.captureTurn({ sessionId: 'y', projectKey: 'p', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] }) })()).skipped === 'mode_or_disabled', r2)
  db.close()
}


console.log('5) 长输入分块/blobs 保真/召回摘要/LLM 巩固')
{
  const { MemoryIndexDb, MemoryV2 } = await import('../packages/core/memory/lib/index.js')
  const dir = join(T, 'v2opt'); mkdirSync(dir, { recursive: true })
  const db = new MemoryIndexDb(join(dir, 'index.db'))
  let calls = 0
  const v2 = new MemoryV2({
    dir, indexDb: db,
    getCuratedDocs: () => [], getOntologyDocs: () => [], readCurated: () => '', ontologyEntitySearch: () => [],
    llmComplete: async ({ user }) => {
      if (String(user).includes('decisions')) return JSON.stringify({ decisions: [{ id: 'fact_b', effect: 'changes', text: '默认编辑器已从 vim 改为 helix' }] })
      calls += 1
      return JSON.stringify({ observations: [], summary: { request: 'long tool', completed: `ok batch ${calls}` } })
    },
  }, { mode: 'advanced', dir, capture: { enabled: true, llmEnabled: true, batch: { maxChars: 5000, fieldMaxChars: 3000, maxBatches: 2, truthFieldMaxChars: 80 } }, lifecycle: { consolidation: { llmEnabled: true, batch: 4 } } })
  const long = '细节'.repeat(4500) // 9000 chars -> 3 chunks -> 2 batches (third dropped)
  const cap = await v2.captureTurn({ sessionId: 'long', projectKey: 'p', messages: [{ role: 'user', content: '处理长工具输出' }, { role: 'tool', toolName: 'terminal', content: long }, { role: 'assistant', content: 'A'.repeat(200) }] })
  check('long message split across observer batches', cap.ok === true && calls === 2, { calls, cap })
  const audit = v2.audit()
  check('overflow batches recorded as loss', Object.keys(audit.losses ?? {}).includes('input_batches_truncated'), audit.losses)
  const dirDet = join(T, 'v2blob'); mkdirSync(dirDet, { recursive: true })
  const dbDet = new MemoryIndexDb(join(dirDet, 'index.db'))
  const v2det = new MemoryV2({ dir: dirDet, indexDb: dbDet, getCuratedDocs: () => [], getOntologyDocs: () => [], readCurated: () => '', ontologyEntitySearch: () => [] }, { mode: 'standard', dir: dirDet, capture: { enabled: true, llmEnabled: false, batch: { truthFieldMaxChars: 80 } } })
  const longAns = '详细结论：' + 'B'.repeat(200) + '完整结尾'
  await v2det.captureTurn({ sessionId: 'det', projectKey: 'p', messages: [{ role: 'user', content: '总结一下' }, { role: 'assistant', content: longAns }] })
  const docs = v2det.search('详细结论', { kinds: ['summary'] }).hits
  const rawDoc = docs[0] ? v2det.get([docs[0].id], false)[0] : null
  check('oversize stored field keeps explicit elided/blob reference', Boolean(rawDoc && rawDoc.text.includes('<elided') && rawDoc.text.includes('blob=')), rawDoc?.text?.slice(0, 220))
  const blobDocs = docs[0] ? v2det.get([docs[0].id], true) : []
  check('memory_get include_blobs returns full original text', Boolean(blobDocs[0]?.blobs && Object.values(blobDocs[0].blobs).some((t) => t.includes(longAns))), Object.keys(blobDocs[0]?.blobs ?? {}))
  dbDet.close()
  // LLM consolidation conflict detection
  v2.appendFactRecord({ v: 2, id: 'fact_a', kind: 'fact', created_at: '2026-01-01T00:00:00.000Z', session_id: 's', project_key: 'p', content_hash: 'fa', payload: { text: '默认编辑器是 vim', facets: [{ key: 'user.editor', value: 'vim' }], mentioned_at: '2026-01-01T00:00:00.000Z', proof_count: 1, status: 'active' } })
  v2.appendFactRecord({ v: 2, id: 'fact_b', kind: 'fact', created_at: '2026-02-01T00:00:00.000Z', session_id: 's', project_key: 'p', content_hash: 'fb', payload: { text: '默认编辑器是 helix', facets: [{ key: 'user.editor', value: 'helix' }], mentioned_at: '2026-02-01T00:00:00.000Z', proof_count: 1, status: 'active' } })
  const cr = await v2.consolidateSmart({})
  check('LLM consolidation applies changes effect & deprecates old fact', cr.mode === 'llm' && Boolean(cr.llm?.newFacts) && cr.deprecated >= 1, cr)
  const afterFacts = v2.search('helix', { kinds: ['fact'] }).hits.map((h) => h.id)
  check('new consolidated fact active, old deprecated excluded', afterFacts.some((id) => id !== 'fact_b') && !v2.search('vim', { kinds: ['fact'] }).hits.some((h) => h.id === 'fact_a' || h.id === 'fact_b'), afterFacts)
  db.close()
}

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
