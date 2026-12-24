// pre-GUI acceptance: CLI subprocess, TUI pure logic/prompts, core Gateway/AgentLoop end-to-end, version/doc consistency.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const home = mkdtempSync(join(tmpdir(), 'deapth-accept-'))
writeFileSync(join(home, 'config.yaml'), `_config_version: 1\nmodel:\n  provider: "default"\n  model: "default"\napprovals:\n  mode: "off"\n`)
const cli = join(root, 'apps/deapth-cli/bin/deapth.mjs')
const baseEnv = { ...process.env, HOME: process.env.HOME || homedir(), DEAPTH_HOME: home, DEAPTH_APP: 'deapth-cli', DEAPTH_LOG_LEVEL: 'error' }
delete baseEnv.DEAPTH_PROFILE

let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 700)}` : ''}`) } }
const runCli = (args, opts = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env: { ...baseEnv, ...(opts.env ?? {}) }, encoding: 'utf8', timeout: opts.timeout ?? 40_000, input: opts.input })
let ctx
try {
  console.log('1) CLI 子进程')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  let r = runCli(['--version'])
  check('deapth --version matches package.json', r.status === 0 && String(r.stdout).trim() === `deapth ${pkg.version}`, { out: r.stdout.trim(), err: r.stderr.slice(0, 120) })
  r = runCli(['--help'])
  check('deapth --help exits 0 and lists core commands', r.status === 0 && /chat|tui|sessions|skills|config|doctor/i.test(r.stdout), r.stdout.slice(0, 200))
  r = runCli(['config', 'get', 'model.model'])
  check('deapth config get returns value', r.status === 0 && r.stdout.trim().length > 0, { out: r.stdout.trim(), err: r.stderr.slice(0, 120) })
  r = runCli(['hooks', 'list', '--json'])
  let hooksDoc = null; try { hooksDoc = JSON.parse(r.stdout) } catch {}
  check('deapth hooks list --json valid', r.status === 0 && Array.isArray(hooksDoc?.hooks), { status: r.status, out: r.stdout.slice(0, 120) })
  r = runCli(['skills', 'list'])
  check('deapth skills list exits 0', r.status === 0 && /skill/i.test(r.stdout + r.stderr), { status: r.status, out: (r.stdout + r.stderr).slice(0, 200) })
  r = runCli(['sessions', 'list', '--json'])
  check('deapth sessions list --json exits 0', r.status === 0, { status: r.status, err: r.stderr.slice(0, 160) })
  r = runCli(['doctor'])
  check('deapth doctor exits 0', r.status === 0, { status: r.status, out: (r.stdout + r.stderr).slice(-300) })
  r = runCli(['__definitely_unknown_command__'])
  check('unknown CLI command exits nonzero', r.status !== 0, { status: r.status })
  r = runCli(['chat', '--help'])
  check('deapth chat --help documents --resume/--continue', r.status === 0 && /resume/i.test(r.stdout) && /continue/i.test(r.stdout), r.stdout.slice(0, 200))

  console.log('2) TUI 纯逻辑与提示')
  const { sortCompletionItems, completionGroup } = await import('../apps/deapth-tui/lib/lib/completionGroups.js')
  const sample = [
    { display: '/tools memory', text: '/tools memory', kind: 'tool', meta: 'x' },
    { display: '/unknown', text: '/unknown', kind: 'weird', meta: 'x' },
    { display: '/mcp foo', text: '/mcp foo', kind: 'mcp', meta: 'x' },
    { display: '/skill-x', text: '/skill-x', kind: 'skill', meta: 'x' },
    { display: '/help', text: '/help', kind: 'command', meta: 'x' },
    { display: '/clear', text: '/clear', kind: 'command', meta: 'x' },
  ]
  const sorted = sortCompletionItems(sample)
  const order = sorted.map(i => completionGroup(i).key)
  check('TUI completion groups sort command→help→skill→mcp→tool→other', JSON.stringify(order) === JSON.stringify(['command', 'help', 'skill', 'mcp', 'tool', 'other']), order)
  check('TUI completion unknown kind falls back to 其他', completionGroup(sample[1]).label === '其他' && completionGroup(sample[1]).icon === '[~]', completionGroup(sample[1]))
  const icons = ['command', 'help', 'skill', 'mcp', 'tool', 'widget', 'arg', 'other'].map(k => completionGroup({ text: '/x', display: '/x', kind: k }).icon)
  check('TUI completion icons are ASCII width-stable', icons.every(i => /^\[[>?*@#+~:]\]$/.test(i)), icons)
  const { loopLine } = await import('../apps/deapth-tui/lib/app/loopStatus.js')
  check('TUI loopLine hidden when no loop', loopLine(null) === null && loopLine({ status: 'stopped' }) === null)
  check('TUI loopLine active has glyph/label', loopLine({ status: 'active', mode: 'self_paced', ticks_fired: 1, next_due_at: Date.now() / 1000 + 60 })?.glyph === '↻')
  const { mergeAgentRoster } = await import('../apps/deapth-tui/lib/app/agentRoster.js')
  const merged = mergeAgentRoster([], { subagents: [{ subagent_id: 's1', status: 'completed', goal: 'done', depth: 0 }], delegations: [] })
  check('TUI agent roster preserves completed snapshot status', merged[0]?.status === 'completed', merged[0])
  const mergedRun = mergeAgentRoster([], { subagents: [{ subagent_id: 's2', status: 'running', goal: 'run', depth: 0 }], delegations: [] })
  check('TUI agent roster keeps running snapshot status', mergedRun[0]?.status === 'running', mergedRun[0])
  const layoutSrc = readFileSync(join(root, 'apps/deapth-tui/src/components/agentsPanel.tsx'), 'utf8')
  check('TUI agent hint uses Ctrl+T and hides when inactive', /Ctrl\+T for dashboard/.test(layoutSrc) && /active === 0\) return null/.test(layoutSrc) && !/press t for dashboard/.test(layoutSrc))
  const overlaysSrc = readFileSync(join(root, 'apps/deapth-tui/src/components/appOverlays.tsx'), 'utf8')
  check('TUI slash panel renders group headers', /completionGroup\(item\)/.test(overlaysSrc) && /row\.kind === 'header'/.test(overlaysSrc))
  const skillSrc = readFileSync(join(root, 'skills/autonomous-ai-agents/computer-use/SKILL.md'), 'utf8')
  check('computer-use skill matches Deapth (no fake computer_use tool)', !/You have a `computer_use` tool/.test(skillSrc) && /does \*\*not\*\* register/.test(skillSrc) && /cua-driver/.test(skillSrc))

  console.log('3) 核心 Gateway / AgentLoop 端到端')
  const { boot } = await import('../packages/boot/app-boot/lib/index.js')
  const { LlmAdapter } = await import('../packages/llm/llm/lib/index.js')
  ctx = await boot({ configPath: join(home, 'config.yaml') })
  const frames = []; ctx.gateway.setSink(l => { try { frames.push(JSON.parse(l)) } catch {} })
  let rid = 0
  const rpc = async (method, params) => { const id = ++rid; await ctx.gateway.dispatch({ jsonrpc: '2.0', id, method, params }); return frames.find(f => f.id === id) }
  let captured = null
  const adapter = new LlmAdapter(); adapter.stream = async function* (o) { captured = o; yield { type: 'text-delta', text: 'accept-ok' }; yield { type: 'finish', reason: 'stop' } }
  ctx.llm.registerAdapter(['default'], adapter)
  const work = join(home, 'work'); mkdirSync(work, { recursive: true })
  let rr = await rpc('session.create', { source: 'desktop', request_id: 'accept-c', projectDir: work, cwd: work })
  const sid = rr?.result?.session_id
  check('core session.create returns id', Boolean(sid), rr)
  rr = await rpc('gateway.capabilities', {})
  const caps = rr?.result
  check('core capabilities expose methods/events/unsupported contract', Array.isArray(caps?.methods) && caps.methods.includes('prompt.submit') && Array.isArray(caps?.unsupported_methods) && caps.contract_source === 'deapth', caps?.counts)
  rr = await rpc('config.schema', {})
  check('core config.schema returns FieldSpecs', Array.isArray(rr?.result?.fields) && rr.result.fields.length >= 10, rr?.result?.fields?.length)
  rr = await rpc('slash.exec', { command: '/help', session_id: sid })
  check('core /help returns command list', typeof rr?.result?.output === 'string' && rr.result.output.length > 10, rr?.result?.output?.slice?.(0, 80))
  rr = await rpc('prompt.submit', { session_id: sid, text: 'acceptance ping' })
  check('core prompt.submit returns started', rr?.result?.status === 'started' || rr?.result?.admitted === true, rr?.result)
  const end = Date.now() + 4000
  while (Date.now() < end && !frames.some(f => f.method === 'event' && f.params?.type === 'message.complete' && f.params?.session_id === sid)) await new Promise(r => setTimeout(r, 25))
  const assistant = frames.filter(f => f.method === 'event' && (f.params?.type === 'message.complete' || f.params?.type === 'assistant.message') && f.params?.session_id === sid)
  check('core mock turn emits message.complete with text', assistant.some(f => String(f.params?.payload?.text ?? f.params?.payload?.content ?? '').includes('accept-ok')), assistant.slice(-1))
  check('core mock adapter received system+user messages', Array.isArray(captured?.messages) && captured.messages.some(m => m.role === 'system') && captured.messages.some(m => m.role === 'user' && String(m.content).includes('acceptance ping')))
  rr = await rpc('session.info', { session_id: sid })
  check('core session.info exposes artifact_dir', Boolean(rr?.result?.artifact_dir), rr?.result)
  rr = await rpc('artifact.upload.begin', { session_id: sid, name: 'acc.txt', mime: 'text/plain', max_bytes: 16 })
  const uploadId = rr?.result?.upload_id
  rr = await rpc('artifact.upload.chunk', { upload_id: uploadId, offset: 0, data_base64: Buffer.from('ok').toString('base64') })
  rr = await rpc('artifact.upload.complete', { upload_id: uploadId })
  check('core artifact chunk upload roundtrip', rr?.result?.ok === true && existsSync(rr.result.path) && readFileSync(rr.result.path, 'utf8') === 'ok', rr?.result)

  console.log('4) 版本 / 文档 / 契约一致性')
  if (existsSync(join(root, 'docs/pre-gui-audit.md'))) {
    const doc = readFileSync(join(root, 'docs/pre-gui-audit.md'), 'utf8')
    check('docs/pre-gui-audit.md has no unchecked boxes', !/^- \[ \]/m.test(doc))
  } else {
    check('VitePress docs site is present', existsSync(join(root, 'docs/index.md')) && existsSync(join(root, 'docs/.vitepress/config.ts')) && existsSync(join(root, 'docs/zh/index.md')))
  }
  if (existsSync(join(root, 'docs/deapth-rpc-contract.json'))) {
    const contract = JSON.parse(readFileSync(join(root, 'docs/deapth-rpc-contract.json'), 'utf8'))
    check('Deapth contract doc has supported+unsupported lists', contract.contract_source === 'deapth' && contract.supported_methods.length > 150 && contract.unsupported_methods.length > 100, contract.counts)
  }
  const files = ['package.json', 'apps/deapth-cli/package.json', 'apps/deapth-tui/package.json']
  check('all package versions consistent', files.every(f => JSON.parse(readFileSync(join(root, f), 'utf8')).version === pkg.version), files.map(f => JSON.parse(readFileSync(join(root, f), 'utf8')).version))
  check('source VERSION constants match package version', readFileSync(join(root, 'apps/deapth-cli/src/index.ts'), 'utf8').includes(`VERSION = '${pkg.version}'`) && readFileSync(join(root, 'packages/gateway/gateway/src/index.ts'), 'utf8').includes(`DEAPTH_APP_VERSION = '${pkg.version}'`))
} finally {
  try { ctx?.fiber?.dispose?.() } catch {}
  rmSync(home, { recursive: true, force: true })
}
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${failures.length ? 'ACCEPTANCE FAILED' : 'ACCEPTANCE OK'}: ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
