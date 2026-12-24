// Smoke: file-level checkpoint/rollback, verify status, prompt.background/btw, command.*, cli.exec, session.* extensions, MCP OAuth/set_api_key
// Run: after pnpm build, `node testings/smoke-rollback-session.mjs`
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { boot } from '../packages/boot/app-boot/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 6000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await fn()) return true; await sleep(60) }
  return false
}

const home = mkdtempSync(join(tmpdir(), 'deapth-rollback-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n  base_url: http://127.0.0.1:1/v1\n  api_key: dummy\nllm:\n  max_retries: 1\n  retry_base_delay_ms: 50\n  retry_max_delay_ms: 100\n  auto_recovery_cycles: 0\ncron:\n  tick_interval_seconds: 3600\n')
process.env.DEAPTH_HOME = home
const ctx = await boot({ configPath: join(home, 'config.yaml') })
const gw = ctx.gateway
const frames = []
gw.setSink((line) => { try { frames.push(JSON.parse(line)) } catch { /* ignore */ } })
let rid = 1000
const rpc = async (method, params = {}) => {
  frames.length = 0
  const id = ++rid
  await gw.dispatch({ jsonrpc: '2.0', id, method, params })
  return frames.find((f) => f.id === id)
}

console.log('1) 文件级 checkpoint / rollback.list|diff|restore')
const proj = mkdtempSync(join(tmpdir(), 'deapth-rb-proj-'))
mkdirSync(join(proj, 'sub'), { recursive: true })
writeFileSync(join(proj, 'a.txt'), 'v1\n')
writeFileSync(join(proj, 'sub', 'b.txt'), 'b1\n')
const wsResp = await rpc('workspace.create', { id: 'rbproj', title: 'Rollback Project', projectDir: proj })
check('workspace.create with projectDir', wsResp?.result?.ok === true, wsResp)
const sresp = await rpc('session.create', { workspaceId: 'rbproj' })
const sid = sresp?.result?.session_id
check('session.create in workspace', !!sid)
const snapCwd = ctx.sessions.get(sid).header.projectDir ?? proj
const cp = ctx.checkpoint.snapshotFiles(sid, snapCwd)
check('file checkpoint created', !!cp?.id && cp.files === 2, cp)
check('dedupe identical snapshot', ctx.checkpoint.snapshotFiles(sid, snapCwd)?.deduped === true)
await sleep(25)
writeFileSync(join(proj, 'a.txt'), 'v2\n')
writeFileSync(join(proj, 'c.txt'), 'new\n')
let resp = await rpc('rollback.list', { session_id: sid })
check('rollback.list returns checkpoint', resp?.result?.enabled === true && resp.result.checkpoints.some((c) => c.hash === cp.id), resp?.result)
resp = await rpc('rollback.diff', { session_id: sid, hash: cp.id })
check('rollback.diff detects modified+added', resp?.result?.modified?.includes('a.txt') && resp.result.added?.includes('c.txt') && resp.result.diff.includes('-v1') && resp.result.diff.includes('+v2'), resp?.result)
// safe restore: a.txt was modified after the checkpoint → skip; is c.txt also kept? c.txt is new (mtime > createdAt) → safe also skips
resp = await rpc('rollback.restore', { session_id: sid, hash: cp.id })
check('safe restore skips user-edited files', resp?.result?.success === true && resp.result.skipped_user_edits.includes('a.txt') && readFileSync(join(proj, 'a.txt'), 'utf8') === 'v2\n', resp?.result)
resp = await rpc('rollback.restore', { session_id: sid, hash: cp.id, all: true })
check('restore all reverts file & removes added file', resp?.result?.success === true && readFileSync(join(proj, 'a.txt'), 'utf8') === 'v1\n' && !existsSync(join(proj, 'c.txt')) && resp.result.restored_files.includes('a.txt'), resp?.result)
resp = await rpc('rollback.diff', { session_id: sid, hash: 'nope' })
check('rollback.diff unknown hash reports error', resp?.result?.ok === false)
resp = await rpc('verification.status', { session_id: sid })
check('verification.status returns structured state', resp?.result?.verification && typeof resp.result.verification.status === 'string', resp?.result)

console.log('2) prompt.background / btw + background.complete')
frames.length = 0
const bgId = ++rid
await gw.dispatch({ jsonrpc: '2.0', id: bgId, method: 'prompt.background', params: { session_id: sid, prompt: 'say hi in background' } })
const bgRes = frames.find((f) => f.id === bgId)?.result
check('prompt.background returns task_id', !!bgRes?.task_id && bgRes.status === 'started', bgRes)
const sawBgDone = await waitFor(() => frames.some((f) => f?.params?.type === 'background.complete' && f.params.payload?.task_id === bgRes?.task_id), 8000)
check('background.complete event emitted', sawBgDone)
const bgDone = frames.find((f) => f?.params?.type === 'background.complete')
check('background.complete has status', ['completed', 'failed'].includes(bgDone?.params?.payload?.status), bgDone?.params?.payload)

console.log('3) command.resolve / observe / dispatch + cli.exec')
resp = await rpc('command.resolve', { input: '/help' })
check('command.resolve known builtin', resp?.result?.found === true && resp.result.name === 'help', resp?.result)
resp = await rpc('command.resolve', { input: '/nonexistent-xyz' })
check('command.resolve unknown', resp?.result?.found === false, resp?.result)
resp = await rpc('command.observe', { input: '/cron list' })
check('command.observe', resp?.result?.observed === true && resp.result.name === 'cron')
resp = await rpc('command.dispatch', { session_id: sid, input: '/help' })
check('command.dispatch runs slash command', resp?.result?.ok === true && typeof resp.result.output === 'string' && resp.result.output.length > 0, resp?.result)
resp = await rpc('cli.exec', { argv: ['--version'] })
check('cli.exec --version works', resp?.result?.blocked === false && resp.result.code === 0 && String(resp.result.output).trim().length > 0, resp?.result)
resp = await rpc('cli.exec', { argv: ['tui'] })
check('cli.exec blocks interactive command', resp?.result?.blocked === true && !!resp.result.hint)

console.log('4) session.branch / export / save / cwd.set / hidden / redirect')
const live = ctx.sessions.get(sid)
live.append('user/message', { content: 'branch-source-line' })
live.append('assistant/message', { content: 'branch-answer-line' })
resp = await rpc('session.branch', { session_id: sid })
const branchId = resp?.result?.session_id
check('session.branch creates child with copied events', resp?.result?.ok === true && branchId && branchId !== sid && resp.result.messages >= 2 && resp.result.parent_session === sid, resp?.result && { ...resp.result, events: undefined })
const branchLive = ctx.sessions.get(branchId)
check('branch child transcript copied', branchLive?.events()?.some((e) => e.data?.content === 'branch-source-line'))
resp = await rpc('session.export', { session_id: sid })
check('session.export markdown transcript', resp?.result?.content?.includes('branch-source-line') && resp.result.content.includes('branch-answer-line'), resp?.result?.format)
resp = await rpc('session.save', { session_id: sid })
check('session.save writes file', resp?.result?.saved === true && existsSync(resp.result.path) && readFileSync(resp.result.path, 'utf8').includes('branch-answer-line'))
const newCwd = mkdtempSync(join(tmpdir(), 'deapth-cwd-new-'))
resp = await rpc('session.cwd.set', { session_id: sid, cwd: newCwd })
check('session.cwd.set updates header', resp?.result?.ok === true && ctx.sessions.get(sid).header.cwd === newCwd, ctx.sessions.get(sid).header.cwd)
resp = await rpc('session.set_hidden', { session_id: sid, value: true })
check('session.set_hidden persists meta', resp?.result?.hidden === true && existsSync(join(home, 'sessions', 'meta.json')) && JSON.parse(readFileSync(join(home, 'sessions', 'meta.json'), 'utf8'))[sid]?.hidden === true)
resp = await rpc('session.redirect', { session_id: sid, message: 'queued redirect' })
check('session.redirect queues interrupt message', resp?.result?.redirected === true, resp?.result)

console.log('5) MCP set_api_key + PKCE OAuth（本地假授权服务器）')
{
  const base = 'http://127.0.0.1:0'
  const server = createServer((req, res) => {
    const port = server.address().port
    const origin = `http://127.0.0.1:${port}`
    res.setHeader('content-type', 'application/json')
    if (req.url === '/.well-known/oauth-protected-resource') return res.end(JSON.stringify({ authorization_servers: [origin] }))
    if (req.url === '/.well-known/oauth-authorization-server') {
      return res.end(JSON.stringify({ authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` }))
    }
    if (req.url === '/register') return res.end(JSON.stringify({ client_id: 'client-123' }))
    if (req.url === '/token') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => res.end(JSON.stringify({ access_token: 'tok-abc', token_type: 'Bearer', refresh_token: 'ref-1', expires_in: 3600, _echo: body.includes('code_verifier=') })))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const mcpDir = join(home, 'mcp')
  mkdirSync(mcpDir, { recursive: true })
  writeFileSync(join(mcpDir, 'servers.json'), JSON.stringify({ demo: { url: `http://127.0.0.1:${port}/mcp`, enabled: true } }))
  resp = await rpc('mcp.servers.set_api_key', { name: 'demo', api_key: 'secret123' })
  check('mcp.servers.set_api_key writes .env + config header', resp?.result?.ok === true && readFileSync(join(home, '.env'), 'utf8').includes('MCP_DEMO_API_KEY=secret123'), resp?.result)
  const cfgAfter = JSON.parse(readFileSync(join(mcpDir, 'servers.json'), 'utf8')).demo
  check('server config references env placeholder', String(cfgAfter.headers?.Authorization ?? '').includes('${MCP_DEMO_API_KEY}'), cfgAfter.headers)
  resp = await rpc('mcp.servers.oauth.start', { name: 'demo', redirect_uri: 'http://127.0.0.1:9/cb' })
  check('oauth.start returns pending flow + auth_url', resp?.result?.ok === true && resp.result.status === 'pending' && String(resp.result.auth_url).includes('code_challenge='), resp?.result)
  const flowId = resp.result.flow_id
  resp = await rpc('mcp.servers.oauth.poll', { flow_id: flowId })
  check('oauth.poll before callback → pending', resp?.result?.status === 'pending')
  resp = await rpc('mcp.servers.oauth.callback', { flow_id: flowId, code: 'auth-code-1' })
  check('oauth.callback stores code', resp?.result?.ok === true && resp.result.status === 'code_received', resp?.result)
  resp = await rpc('mcp.servers.oauth.poll', { flow_id: flowId })
  check('oauth.poll exchanges token → approved', resp?.result?.ok === true && resp.result.status === 'approved', resp?.result)
  const tokens = JSON.parse(readFileSync(join(mcpDir, 'oauth-tokens.json'), 'utf8'))
  check('oauth tokens persisted', tokens.demo?.access_token === 'tok-abc')
  resp = await rpc('mcp.servers.oauth.cancel', { flow_id: 'nope' })
  check('oauth.cancel unknown flow → error', resp?.result?.ok === false)
  server.close()
}

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
