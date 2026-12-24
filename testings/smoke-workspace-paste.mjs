// Smoke: workspace artifact area + long-text paste persisted reference + session id inspired by Hermes (local-<64hex>) + deletion cleanup.
// Run: after pnpm build, `node testings/smoke-workspace-paste.mjs` (from the repo root).
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { sessionLabel } from '../apps/deapth-tui/lib/lib/sessionLabel.js'
import { nextPasteChipLabel, stagePastes, takePastes } from '../apps/deapth-tui/lib/app/pasteStore.js'

const SCRIPT = fileURLToPath(import.meta.url)
const isServe = process.argv.includes('--serve')
const home = isServe && process.env.SMOKE_HOME ? process.env.SMOKE_HOME : mkdtempSync(join(tmpdir(), 'deapth-workspace-paste-smoke-'))
if (!isServe) {
  writeFileSync(join(home, 'config.yaml'), '_config_version: 1\npaste:\n  max_inline_chars: 1234\n')
  process.env.SMOKE_HOME = home
}
process.env.DEAPTH_HOME = home

if (isServe) {
  const ctx = await boot({ configPath: join(home, 'config.yaml') })
  await ctx.gateway.serve()
  ctx.fiber.dispose()
  process.exit(0)
}

// ---- 1) TUI paste chip / stage semantics (pure function) ----
const chip = nextPasteChipLabel()
assert.match(chip, /^\[Pasted #\d+\]$/, 'paste chip 形如 [Pasted #N]')
const pasteBody = 'line1\nline2\nline3'
stagePastes(`${chip} tail`, `${pasteBody} tail`, [
  { kind: 'paste', label: chip, text: pasteBody, path: join(home, 'workspace', 'x', 'pastes', 'paste-1.txt') },
])
const staged = takePastes(`${pasteBody} tail`)
assert.ok(staged, 'stagePastes 可配对 chip 与粘贴正文')
assert.equal(staged.pastes[0].text, pasteBody, 'stagePastes 保留正文')
assert.ok(staged.pastes[0].path?.includes('/workspace/'), 'stagePastes 带 workspace 路径')

// ---- 2) start a gateway child process and go over JSON-RPC ----
const child = spawn(process.execPath, [SCRIPT, '--serve'], { env: process.env })
const frames = []
const rl = createInterface({ input: child.stdout })
let nextId = 1
const pending = new Map()
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  frames.push(msg)
  if (msg.id !== null && msg.id !== undefined) {
    pending.get(msg.id)?.(msg)
    pending.delete(msg.id)
  }
})
const waitReady = new Promise((resolve) => {
  const check = () => {
    if (frames.some((f) => f.method === 'event' && f.params?.type === 'gateway.ready')) resolve()
    else setTimeout(check, 10)
  }
  check()
})
await waitReady
const call = (method, params = {}) => {
  const id = nextId++
  const p = new Promise((resolve) => pending.set(id, resolve))
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return p
}
const result = async (method, params) => {
  const frame = await call(method, params)
  assert.ok(!frame.error, `${method} 不应报错: ${JSON.stringify(frame.error)}`)
  return frame.result
}

// ~/.deapth/workspace is initialized by HOME_DIRS
assert.ok(existsSync(join(home, 'workspace')), 'boot 初始化 ~/.deapth/workspace')

// config threshold passthrough
const cfg = await result('config.get', { key: 'full' })
assert.equal(cfg.config?.paste?.max_inline_chars, 1234, 'config.get full 带 paste.max_inline_chars')

// new session id = local-<64 hex>; events and display label
const created = await result('session.create', {})
const sid = created.session_id
assert.match(sid, /^local-[0-9a-f]{64}$/, `session id 是 local-<64hex>，实际 ${sid}`)
assert.equal(sessionLabel(sid), sid.slice('local-'.length, 'local-'.length + 8), 'banner label = local- 前 8 hex')

// workspace/default/artifacts unified artifact area (shared by sessions in the same workspace)
const wsDir = join(home, 'workspace', 'default')
const artifactsDir = join(wsDir, 'artifacts')
assert.ok(existsSync(artifactsDir), 'workspace/default/artifacts 由 bootWorkspaceRegistry 初始化')

// paste persisted + reference (<workspace artifacts>/pastes/<sessionTag>-paste-N.txt)
const longText = Array.from({ length: 40 }, (_, i) => `pasted line ${i + 1}`).join('\n')
const collapsed = await result('paste.collapse', { text: longText, session_id: sid })
assert.match(collapsed.placeholder, /^\[Pasted #1\]$/, 'paste.collapse 返回 [Pasted #N] 引用')
assert.equal(collapsed.lines, 40, 'lines 正确')
assert.ok(collapsed.path.startsWith(join(artifactsDir, 'pastes') + '/'), '粘贴文件落在 workspace artifacts/pastes/')
assert.match(collapsed.path.split('/').pop(), new RegExp(`^${sid.replace(/^local-/, '').slice(-8)}-paste-1\\.txt$`), '粘贴文件名带会话标签防跨会话覆盖')
assert.equal(readFileSync(collapsed.path, 'utf8'), longText, '粘贴文件内容 = 粘贴正文')
const readBack = await result('paste.read', { path: collapsed.path })
assert.equal(readBack.text, longText, 'paste.read 读回正文（按需展开）')

// second paste in the same session increments the number
const collapsed2 = await result('paste.collapse', { text: 'second paste', session_id: sid })
assert.match(collapsed2.placeholder, /^\[Pasted #2\]$/, '第二次粘贴编号递增到 #2')
assert.notEqual(collapsed2.path, collapsed.path, '两次粘贴不会互相覆盖')

// legacy session-* id compatibility: hand-craft an old jsonl session; session.resume can read it
const legacyId = 'session-1734000000000-abcd1234'
const legacyDir = join(home, 'sessions', legacyId)
mkdirSync(legacyDir, { recursive: true })
writeFileSync(join(legacyDir, 'header.json'), JSON.stringify({
  version: 1,
  id: legacyId,
  createdAt: Date.now() - 1000,
  isSeeded: false,
}))
const legacyEvent = {
  seq: 0,
  timestamp: Date.now() - 1000,
  type: 'user/message',
  data: { content: 'legacy hello' },
}
writeFileSync(join(legacyDir, 'session.jsonl'), JSON.stringify(legacyEvent) + '\n')
const resumed = await result('session.resume', { session_id: legacyId })
assert.equal(resumed.session_id, legacyId, '旧 session-* id 可 resume')
assert.ok(resumed.messages?.some((m) => m.role === 'user' && m.text === 'legacy hello'), '旧 jsonl 事件可读')
assert.ok(existsSync(join(home, 'sessions', legacyId, 'header.json')), '旧会话 header 仍在')
const resumedHeader = JSON.parse(readFileSync(join(home, 'sessions', legacyId, 'header.json'), 'utf8'))
assert.equal(resumedHeader.workspaceId, 'default', '旧会话恢复时归入 profile default workspace')

// history recovery details: thinking / images / tool error+context+duration+images preserved via transcriptFromEvents
const richId = 'session-1734000000001-abcd5678'
const richDir = join(home, 'sessions', richId)
mkdirSync(richDir, { recursive: true })
writeFileSync(join(richDir, 'header.json'), JSON.stringify({ version: 1, id: richId, createdAt: Date.now() - 900, isSeeded: false }))
const richImg = join(artifactsDir, 'uploads', 'abcd5678-img.png')
mkdirSync(join(artifactsDir, 'uploads'), { recursive: true })
writeFileSync(richImg, 'png')
const richEvents = [
  { seq: 0, timestamp: Date.now() - 800, startedAt: Date.now() - 800, type: 'user/message', data: { content: 'look', images: [richImg] } },
  { seq: 1, timestamp: Date.now() - 790, startedAt: Date.now() - 790, finishedAt: Date.now() - 780, type: 'assistant/thinking', data: { content: 'let me think' } },
  { seq: 2, timestamp: Date.now() - 780, startedAt: Date.now() - 780, finishedAt: Date.now() - 770, type: 'tool/result', data: { id: 't1', name: 'read_file', content: 'boom', isError: true, args: { file_path: '/tmp/a.txt' }, images: [richImg] } },
  { seq: 3, timestamp: Date.now() - 760, startedAt: Date.now() - 760, finishedAt: Date.now() - 750, type: 'assistant/message', data: { content: 'done' } },
]
writeFileSync(join(richDir, 'session.jsonl'), richEvents.map(e => JSON.stringify(e)).join('\n') + '\n')
const rich = await result('session.resume', { session_id: richId })
const rUser = rich.messages?.find((m) => m.role === 'user')
const rAsst = rich.messages?.find((m) => m.role === 'assistant')
const rTool = rich.messages?.find((m) => m.role === 'tool')
assert.deepEqual(rUser?.images, [richImg], '历史恢复保留 user images')
assert.equal(rAsst?.thinking, 'let me think', '历史恢复保留 assistant thinking')
assert.equal(rTool?.is_error, true, '历史恢复保留 tool error 标记')
assert.equal(rTool?.context, '/tmp/a.txt', '历史恢复从 args 提取 tool context')
assert.deepEqual(rTool?.images, [richImg], '历史恢复保留 tool images')
assert.ok(typeof rTool?.duration_ms === 'number' && rTool.duration_ms > 0, '历史恢复保留 tool duration')

// delete session: clean up sessions/<sid>/, and delete associated artifacts tagged with this session (pastes/uploads/browser); unrelated artifacts retained
const keepFile = join(artifactsDir, 'uploads', 'ffffffff-other.txt')
const browserDir = join(artifactsDir, 'browser', sid)
mkdirSync(browserDir, { recursive: true })
writeFileSync(join(browserDir, 'shot.png'), 'shot')
writeFileSync(keepFile, 'keep')
const deleted = await result('session.delete', { session_id: sid })
assert.equal(deleted.deleted, sid, 'session.delete 回显被删 id')
assert.ok(!existsSync(join(home, 'sessions', sid)), '删会话清理 sessions/<sid>/')
assert.ok(!existsSync(collapsed.path), '删会话清理带本会话标签的 paste 产物')
assert.ok(!existsSync(collapsed2.path), '删会话清理第二次 paste 产物')
assert.ok(!existsSync(browserDir), '删会话清理 artifacts/browser/<sessionId>')
assert.ok(existsSync(keepFile), '不删除其它会话的产物')

// TUI canonical path session.mutate delete must also really delete (previously only returned applied without deleting)
const del2 = await result('session.create', {})
const sid2 = del2.session_id
const del2Artifact = join(artifactsDir, 'pastes', `${sid2.replace(/^local-/, '').slice(-8)}-note.txt`)
mkdirSync(join(artifactsDir, 'pastes'), { recursive: true })
writeFileSync(del2Artifact, 'note')
const mut = await result('session.mutate', { operation: 'delete', session_id: sid2 })
assert.equal(mut.result?.status, 'deleted', 'session.mutate delete 返回 deleted')
assert.ok(!existsSync(join(home, 'sessions', sid2)), 'session.mutate delete 删除落盘会话')
assert.ok(!existsSync(del2Artifact), 'session.mutate delete 清理关联产物')

child.stdin.end()
await new Promise((resolve) => child.once('exit', resolve))
rl.close()
rmSync(home, { recursive: true, force: true })
console.log('SMOKE WORKSPACE/PASTE/SESSION-ID OK')
process.exit(0)
