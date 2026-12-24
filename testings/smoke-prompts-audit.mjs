// Smoke: N2 prompt-system audit (model-facing English canonical / capability descriptions match implementation / memory-v2 default prompts English).
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'deapth-prompts-audit-'))
writeFileSync(join(home, 'config.yaml'), '')
process.env.DEAPTH_HOME = home
process.env.DEAPTH_APP = 'deapth-cli'
let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const CJK = /[\u4e00-\u9fff]/
try {
  console.log('1) prompt 源文件模型面文案英文 canonical')
  const compaction = readFileSync(join(root, 'packages/core/compaction/src/index.ts'), 'utf8')
  check('compaction summary marker/system prompt English', compaction.includes('[Conversation summary]') && compaction.includes('Summarize the following conversation') && !compaction.includes('对话历史摘要'))
  const delegate = readFileSync(join(root, 'packages/core/delegate/src/index.ts'), 'utf8')
  check('delegate child prompt tags/markers English', ['<context>', '<images>', '<delegation_instructions>', '[Parent session snapshot (fork)]', '[Subagent stopped]', '[Dispatched ${prepared.length} subagent(s)]', 'delegation is paused'].every((s) => delegate.includes(s)))
  check('delegate old Chinese markers removed', !delegate.includes('委派已暂停') && !delegate.includes('委派策略指令') && !delegate.includes('子代理已停止'))
  const memv2 = readFileSync(join(root, 'packages/core/memory/src/memory-v2.ts'), 'utf8')
  check('memory-v2 default prompts/hints English', ['silent memory observer', 'memory retrieval query planner', 'memory consolidator', 'memory reflector', 'RECENTLY_INJECTED:', 'NO_RELEVANT_MEMORY: matches exist', 'Auto-recalled memory'].every((s) => memv2.includes(s)))
  check('memory-v2 old Chinese prompts/hints removed', !memv2.includes('静默记忆观察员') && !memv2.includes('你是记忆') && !memv2.includes('按预算注入'))
  const acp = readFileSync(join(root, 'packages/acp/acp-client/src/index.ts'), 'utf8')
  check('ACP schema failure marker English', acp.includes('[output_schema validation failed after 1 retry]') && !acp.includes('校验未通过'))

  console.log('2) 组装后的 system prompt：英文 + 能力描述准确 + 无中文')
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(() => {})
  const sp = await ctx.systemPrompt.buildSystemPrompt({ cwd: '/tmp/deapth-prompts-project', projectDir: '/tmp/deapth-prompts-project', sessionId: 'audit' })
  check('system prompt has no CJK', !CJK.test(sp))
  check('memory guidance lists real actions/targets', sp.includes('target=\'project\'') && sp.includes('operations` (add / patch / remove') && /memory_admin` \(actions: status, audit, doctor, rebuild, mode, consolidate, reflect, prune, compact, forget\)/.test(sp))
  check('help guidance accurately describes /model and /tools', sp.includes('`/model` shows the current provider/model') && sp.includes('`/tools` lists registered tools') && !sp.includes('adjust the session'))
  check('truncation marker English (if truncated)', !sp.includes('截断'))

  console.log('3) memory-v2 默认 prompt 文件英文')
  await ctx.memory.memoryStatus?.()
  const pdir = join(home, 'memories', 'prompts')
  const files = readdirSync(pdir).filter((f) => f.endsWith('.md'))
  const bad = files.filter((f) => CJK.test(readFileSync(join(pdir, f), 'utf8')))
  check('default memory prompt files written in English (5 files)', files.length >= 5 && bad.length === 0, { files, bad })
  try { ctx.fiber.dispose() } catch { /* ignore */ }
} finally {
  delete process.env.DEAPTH_APP
  rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
