// Smoke: D3 ACP server (@deapth/acp-server + deapth acp CLI)
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '../packages/boot/app-boot/lib/index.js'
import { LlmAdapter } from '../packages/llm/llm/lib/index.js'
import { AcpConnection } from '../packages/acp/acp/lib/index.js'

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra.slice(0, 500) : JSON.stringify(extra).slice(0, 500)}` : ''}`) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms))])
const allText = (messages) => (messages ?? []).map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).join('\n')

const HOME = mkdtempSync(join(tmpdir(), 'deapth-acp-server-'))
const WORK = mkdtempSync(join(tmpdir(), 'deapth-acp-srv-work-'))
const HOME_CLI = mkdtempSync(join(tmpdir(), 'deapth-acp-cli-'))
const ADD = mkdtempSync(join(tmpdir(), 'deapth-acp-add-'))
const FAKE_MCP = fileURLToPath(new URL('./helpers/fake-mcp-server.mjs', import.meta.url))
writeFileSync(join(WORK, 'note.txt'), 'note')
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
const conf = (extra = '') => `_config_version: 1
model:
  provider: deepseek
  model: deepseek-chat
cron:
  tick_interval_seconds: 3600
approvals:
  mode: manual
  timeout: 1
${extra}`
writeFileSync(join(HOME, 'config.yaml'), conf())
writeFileSync(join(HOME_CLI, 'config.yaml'), conf())

process.env.DEAPTH_HOME = HOME
let ctx
let client
let serverAttached
let notifications = []
let llmCalls = []
let mcpToolNameForTest = ''
let permissionMode = 'allow'
let permRequests = []
let toolEventQueue = []
let todoCalls = 0
function registerMock(c) {
  class MockAdapter extends LlmAdapter {
    async *stream(options) {
      const text = allText(options.messages)
      const messages = (options.messages ?? []).map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content.slice(0, 300) : '' }))
      const msgs = options.messages ?? []
      let lastUserIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].role === 'user' && typeof msgs[i].content === 'string') { lastUserIdx = i; break } }
      const lastUser = lastUserIdx >= 0 ? msgs[lastUserIdx].content : ''
      const lastUserImages = lastUserIdx >= 0 ? (msgs[lastUserIdx].images ?? []).map(x => x.path) : []
      const hasTool = lastUserIdx >= 0 && msgs.slice(lastUserIdx + 1).some(m => m.role === 'tool')
      llmCalls.push({ text, lastUser, messages, model: options.model, images: lastUserImages })
      const t = String(lastUser)
      if (t.includes('SLOW-SERVER')) {
        for (let i = 0; i < 30; i++) { if (options.signal?.aborted) return; await sleep(30) }
        yield { type: 'text-delta', text: 'SLOW-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('TOOL_FAIL') && !hasTool) {
        yield { type: 'tool-call', id: 'tf1', name: 'definitely_missing_tool', args: {} }
        yield { type: 'finish', reason: 'tool_calls' }
        return
      }
      if (t.includes('TOOL_FAIL') && hasTool) {
        yield { type: 'text-delta', text: 'TOOL-FAIL-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('PERM_TEST') && !hasTool) {
        yield { type: 'tool-call', id: 'tp1', name: 'terminal', args: { command: 'chmod 777 /tmp/deapth-acp-perm-test' } }
        yield { type: 'finish', reason: 'tool_calls' }
        return
      }
      if (t.includes('PERM_TEST') && hasTool) {
        yield { type: 'text-delta', text: 'PERM-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('PLAN_TEST') && !hasTool) {
        yield { type: 'tool-call', id: 'tplan', name: 'todo_list', args: { todos: [{ id: '1', content: 'one', status: 'pending' }, { id: '2', content: 'two', status: 'in_progress' }, { id: '3', content: 'three', status: 'completed' }, { id: '4', content: 'four', status: 'cancelled' }], merge: false } }
        yield { type: 'finish', reason: 'tool_calls' }
        return
      }
      if (t.includes('PLAN_TEST') && hasTool) {
        yield { type: 'text-delta', text: 'PLAN-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('MCP_TEST') && !hasTool) {
        yield { type: 'tool-call', id: 'tmcp', name: mcpToolNameForTest, args: { text: 'hi' } }
        yield { type: 'finish', reason: 'tool_calls' }
        return
      }
      if (t.includes('MCP_TEST') && hasTool) {
        yield { type: 'text-delta', text: 'MCP-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('TOOL_OK') && !hasTool) {
        yield { type: 'tool-call', id: 't1', name: 'skills_list', args: {} }
        yield { type: 'finish', reason: 'tool_calls' }
        return
      }
      if (t.includes('TOOL_OK') && hasTool) {
        yield { type: 'text-delta', text: 'TOOL-DONE' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('after fork')) {
        yield { type: 'text-delta', text: 'FORK-OK' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (t.includes('after resume')) {
        yield { type: 'text-delta', text: 'RESUME-OK' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield { type: 'text-delta', text: 'Hello ' }
      yield { type: 'text-delta', text: 'ACP-SERVER' }
      yield { type: 'finish', reason: 'stop' }
    }
  }
  c.llm.registerAdapter(['deepseek'], new MockAdapter())
}

function attachClient(c, overrides = {}) {
  const c2s = new PassThrough()
  const s2c = new PassThrough()
  const attached = c.acpServer.attach({ input: c2s, output: s2c }, overrides)
  const conn = new AcpConnection(s2c, c2s, { onProtocolError: () => {} })
  conn.onNotification((method, params) => {
    if (method === 'session/update') {
      notifications.push(params)
      const u = params?.update ?? {}
      if (u.sessionUpdate === 'tool_call') toolEventQueue.push(u)
      if (u.sessionUpdate === 'tool_call_update') toolEventQueue.push(u)
    }
  })
  conn.onRequest('session/request_permission', async (params) => {
    permRequests.push(params)
    if (permissionMode === 'allow') return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
    if (permissionMode === 'reject') return { outcome: { outcome: 'cancelled' } }
    if (permissionMode === 'hold') return new Promise(() => {})
    return { outcome: { outcome: 'cancelled' } }
  })
  conn.start()
  return { conn, attached }
}
const chunksText = (ns) => ns.filter(n => n?.update?.sessionUpdate === 'agent_message_chunk').map(n => n.update.content?.text ?? '').join('')

try {
  ctx = await boot({ configPath: join(HOME, 'config.yaml') })
  registerMock(ctx)
  try {
    ctx.tools.register({
      name: 'todo_list', description: 'fake todo for plan test', parameters: { type: 'object', properties: {} },
      async execute() { todoCalls += 1; return JSON.stringify({ todos: [{ content: 'one', status: 'pending' }, { content: 'two', status: 'in_progress' }, { content: 'three', status: 'completed' }, { content: 'four', status: 'cancelled' }] }) },
    })
  } catch { /* tool may already exist */ }
  const c1 = attachClient(ctx)
  client = c1.conn; serverAttached = c1.attached

  console.log('1) initialize / session/new / prompt 流式文本 + 能力声明')
  {
    const init = await forReq(client.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'fake-client', version: '1' } }))
    check('initialize returns protocolVersion 1 + truthful capabilities (image advertised)', init.protocolVersion === 1 && init.agentCapabilities?.promptCapabilities?.image === true && init.agentCapabilities.promptCapabilities.audio === false && init.agentCapabilities.promptCapabilities.embeddedContext === false && init.agentCapabilities.loadSession === true && init.agentCapabilities.sessionCapabilities?.fork === true, init)
    check('initialize advertises agentInfo', /deapth/i.test(String(init.agentInfo?.name ?? '')), init.agentInfo)
    const auth = await client.request('authenticate', { methodId: 'none' })
    check('authenticate no-op', auth === null || auth === undefined, auth)
    let err = null
    try { await client.request('session/new', { cwd: 'relative/path' }) } catch (e) { err = e }
    check('session/new rejects relative cwd', err?.code === -32602, err?.message)
    err = null
    try { await client.request('session/new', { cwd: WORK, mcpServers: [{ name: 'x' }] }) } catch (e) { err = e }
    check('session/new rejects malformed mcpServers entry (no command/url)', err?.code === -32602 && /command or http url/.test(String(err?.message)), err?.message)
    err = null
    try { await client.request('session/new', { cwd: WORK, additionalDirectories: ['rel/dir'] }) } catch (e) { err = e }
    check('session/new rejects relative additionalDirectories', err?.code === -32602 && /absolute path/.test(String(err?.message)), err?.message)
    err = null
    try { await client.request('session/new', { cwd: WORK, additionalDirectories: [join(WORK, 'no-such-dir')] }) } catch (e) { err = e }
    check('session/new rejects non-accessible additionalDirectories', err?.code === -32602 && /accessible directory/.test(String(err?.message)), err?.message)
    const nsAdd = await client.request('session/new', { cwd: WORK, additionalDirectories: [ADD] })
    const roots = ctx.sandboxPolicy.resolve({ sessionId: nsAdd.sessionId, cwd: WORK, workspaceRoot: WORK }).writableRoots ?? []
    check('session/new registers additionalDirectories as session sandbox roots', roots.some(r => resolve(String(r)) === resolve(realpathSync(ADD))), roots)
    await client.request('session/close', { sessionId: nsAdd.sessionId })
    const rootsAfter = ctx.sandboxPolicy.resolve({ sessionId: nsAdd.sessionId, cwd: WORK, workspaceRoot: WORK }).writableRoots ?? []
    check('session/close clears session additional roots', !rootsAfter.some(r => resolve(String(r)) === resolve(realpathSync(ADD))), rootsAfter)
    const ns = await client.request('session/new', { cwd: WORK, mcpServers: [] })
    check('session/new returns session id', typeof ns.sessionId === 'string' && ns.sessionId.startsWith('acp-'), ns)
    const sid = ns.sessionId
    notifications = []
    const res = await withTimeout(client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hello' }] }), 5000, 'prompt')
    check('prompt returns end_turn', res.stopReason === 'end_turn', res)
    check('streamed agent_message_chunk notifications fold to full text', chunksText(notifications) === 'Hello ACP-SERVER', chunksText(notifications))
    // Keep sid for later use
    c1.sid = sid
    client.sid = sid
  }

  console.log('2) prompt 校验 / 图片与资源块 / 并发 prompt 拒绝')
  {
    const sid = client.sid
    let err = null
    try { await client.request('session/prompt', { sessionId: sid, prompt: [] }) } catch (e) { err = e }
    check('empty prompt rejected', err?.code === -32602, err?.message)
    err = null
    try { await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'image', data: '!!!not-base64', mimeType: 'image/png' }] }) } catch (e) { err = e }
    check('invalid base64 image rejected', err?.code === -32602 && /canonical base64/.test(String(err?.message)), err?.message)
    err = null
    try { await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'image', data: PNG_B64, mimeType: 'image/bmp' }] }) } catch (e) { err = e }
    check('unsupported image mime rejected', err?.code === -32602 && /image\/png/.test(String(err?.message)), err?.message)
    notifications = []; llmCalls = []
    const imgRes = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'image', data: PNG_B64, mimeType: 'image/png' }, { type: 'text', text: 'IMG_PROMPT' }] })
    const imgCall = llmCalls.find(c => c.lastUser.includes('IMG_PROMPT'))
    const savedImage = imgCall?.images?.[0]
    check('image prompt accepted when capability advertised', imgRes.stopReason === 'end_turn' && chunksText(notifications).includes('Hello ACP-SERVER'), imgRes)
    check('image saved to artifact store + passed to agentLoop message.images', !!savedImage && existsSync(savedImage) && savedImage.includes('/uploads/'), { savedImage, images: imgCall?.images })
    // supportsImages=false → capability false + reject
    const cNoImg = attachClient(ctx, { supportsImages: false })
    const initNoImg = await cNoImg.conn.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    check('supportsImages=false advertises image=false', initNoImg.agentCapabilities?.promptCapabilities?.image === false, initNoImg.agentCapabilities)
    const nsNoImg = await cNoImg.conn.request('session/new', { cwd: WORK, mcpServers: [] })
    err = null
    try { await cNoImg.conn.request('session/prompt', { sessionId: nsNoImg.sessionId, prompt: [{ type: 'image', data: PNG_B64, mimeType: 'image/png' }] }) } catch (e) { err = e }
    check('image prompt rejected when capability not advertised', err?.code === -32602 && /not advertised/.test(String(err?.message)), err?.message)
    await cNoImg.conn.close('done'); await cNoImg.attached.close('done')
    err = null
    try { await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'audio', data: 'x', mimeType: 'audio/wav' }] }) } catch (e) { err = e }
    check('audio prompt rejected', err?.code === -32602 && /audio/.test(String(err?.message)))
    err = null
    try { await client.request('session/prompt', { sessionId: 'nope', prompt: [{ type: 'text', text: 'x' }] }) } catch (e) { err = e }
    check('unknown session rejected', err?.code === -32602 && /unknown session/.test(String(err?.message)))

    // resource_link as text
    notifications = []; llmCalls = []
    const linkRes = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'look ' }, { type: 'resource_link', name: 'note.txt', uri: 'file:///note.txt' }] })
    check('resource_link accepted and flattened to bracketed reference', linkRes.stopReason === 'end_turn' && llmCalls.some(c => c.lastUser.includes('[resource_link name="note.txt" uri="file:///note.txt"]')), llmCalls.map(c => c.lastUser))

    // concurrent prompt rejection
    const slowP = client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'SLOW-SERVER' }] })
    await sleep(80)
    err = null
    try { await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'second' }] }) } catch (e) { err = e }
    check('concurrent prompt in same session rejected (-32602)', err?.code === -32602 && /in flight/.test(String(err?.message)), err?.message)
    const slowRes = await slowP
    check('first slow prompt still completes', slowRes.stopReason === 'end_turn')
  }

  console.log('3) 工具调用事件 / 失败 / todo plan')
  {
    const sid = client.sid
    notifications = []; toolEventQueue = []
    const res = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'TOOL_OK' }] })
    check('tool prompt completes', res.stopReason === 'end_turn', res)
    const call = toolEventQueue.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 't1')
    const upd = toolEventQueue.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 't1')
    check('tool_call emitted (kind/search, title, rawInput)', !!call && call.kind === 'read' && call.title.includes('skills_list') && call.status === 'pending', call)
    check('tool_call_update completed with rawOutput', !!upd && upd.status === 'completed' && typeof upd.rawOutput === 'string', upd)
    check('final text chunk after tool round', chunksText(notifications).includes('TOOL-DONE'), chunksText(notifications))

    notifications = []; toolEventQueue = []
    const failRes = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'TOOL_FAIL' }] })
    const failUpd = toolEventQueue.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tf1')
    check('failed tool call maps to failed tool_call_update', failRes.stopReason === 'end_turn' && !!failUpd && failUpd.status === 'failed', failUpd)

    notifications = []; toolEventQueue = []
    const planRes = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'PLAN_TEST' }] })
    const plan = notifications.find(n => n.update?.sessionUpdate === 'plan')
    check('todo_list result mapped to ACP plan entries', planRes.stopReason === 'end_turn' && !!plan && plan.update.entries.length === 4 && plan.update.entries.some(e => e.content === 'two' && e.status === 'in_progress') && plan.update.entries.some(e => e.content === 'three' && e.status === 'completed') && plan.update.entries.some(e => e.content === '[cancelled] four' && e.status === 'completed'), plan?.update?.entries)
  }

  console.log('4) 权限桥（allow / reject / timeout）')
  {
    const sid = client.sid
    for (const [mode, expectStatus, label] of [['allow', 'completed', 'allow'], ['reject', 'failed', 'reject'], ['hold', 'failed', 'timeout→deny']]) {
      permissionMode = mode; permRequests = []; notifications = []; toolEventQueue = []
      const res = await withTimeout(client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'PERM_TEST' }] }), 6000, `perm ${mode}`)
      const req = permRequests[0]
      const upd = toolEventQueue.find(u => String(u.toolCallId ?? '').startsWith('perm-') && u.sessionUpdate === 'tool_call_update')
      check(`permission ${label}: request emitted with options + prompt completes`, res.stopReason === 'end_turn' && chunksText(notifications).includes('PERM-DONE') && !!req && req.options.some(o => o.optionId === 'allow_once') && req.options.some(o => o.optionId === 'deny'), { req: req?.options, text: chunksText(notifications), calls: llmCalls.slice(-2).map(c => c.messages) })
      check(`permission ${label}: permission tool call closed as ${expectStatus}`, upd?.status === expectStatus, upd)
    }
    permissionMode = 'allow'
  }

  console.log('5) 模型切换（set_config_option / legacy set_model）')
  {
    const sid = client.sid
    llmCalls = []
    const r1 = await client.request('session/set_config_option', { sessionId: sid, configId: 'model', value: 'm-switched' })
    check('session/set_config_option model accepted', !!r1 && r1.configOptions?.[0]?.currentValue === 'm-switched', r1)
    await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'after switch' }] })
    check('subsequent prompt uses switched model', llmCalls.some(c => c.model === 'm-switched'), llmCalls.map(c => c.model))
    const r2 = await client.request('session/set_model', { sessionId: sid, modelId: 'm-legacy' })
    llmCalls = []
    await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'after legacy' }] })
    check('legacy session/set_model updates model', r2 === null && llmCalls.some(c => c.model === 'm-legacy'), llmCalls.map(c => c.model))
    let err = null
    try { await client.request('session/set_config_option', { sessionId: sid, configId: 'bogus', value: 'x' }) } catch (e) { err = e }
    check('unsupported config option rejected', err?.code === -32602 && /unsupported config option/.test(String(err?.message)))
  }

  console.log('6) fork / list / cancel / 断开 quiesce / resume from disk')
  {
    const sid = client.sid
    const fork = await client.request('session/fork', { sessionId: sid })
    check('session/fork returns new session id', typeof fork.sessionId === 'string' && fork.sessionId !== sid, fork)
    notifications = []; llmCalls = []
    const fr = await client.request('session/prompt', { sessionId: fork.sessionId, prompt: [{ type: 'text', text: 'after fork' }] })
    check('fork session completed', fr.stopReason === 'end_turn' && chunksText(notifications).includes('FORK-OK'))
    check('fork inherits source history in model context', llmCalls.some(c => c.text.includes('Hello ACP-SERVER') && c.text.includes('after fork')), llmCalls.map(c => c.text.slice(0, 100)))
    const list = await client.request('session/list', {})
    check('session/list lists owned sessions', list.sessions.some(s => s.sessionId === sid) && list.sessions.some(s => s.sessionId === fork.sessionId), list)

    // cancel
    notifications = []
    const ac = client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'SLOW-SERVER' }] })
    await sleep(100)
    client.notify('session/cancel', { sessionId: sid })
    const cancelRes = await withTimeout(ac, 3000, 'cancel')
    check('session/cancel settles prompt as cancelled', cancelRes.stopReason === 'cancelled', cancelRes)

    // disconnect quiesce + resume from disk on new connection
    const slow2 = client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'SLOW-SERVER' }] }).catch(() => null)
    await sleep(80)
    await client.close('test disconnect')
    await serverAttached.close('client gone')
    await sleep(150)
    void slow2
    const c2 = attachClient(ctx)
    notifications = []
    const resumed = await withTimeout(c2.conn.request('session/resume', { sessionId: sid }), 4000, 'resume')
    check('session/resume restores persisted session after disconnect (text + image history replay)', resumed.sessionId === sid && notifications.some(n => n.update?.sessionUpdate === 'agent_message_chunk') && notifications.some(n => n.update?.sessionUpdate === 'user_message_chunk') && notifications.some(n => n.update?.sessionUpdate === 'user_message_chunk' && n.update?.content?.type === 'image'), { resumed, types: notifications.map(n => `${n.update?.sessionUpdate}:${n.update?.content?.type ?? ''}`) })
    llmCalls = []; notifications = []
    const rp = await c2.conn.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'after resume' }] })
    check('resumed session continues conversation with prior history', rp.stopReason === 'end_turn' && llmCalls.some(c => c.text.includes('Hello ACP-SERVER') && c.text.includes('after resume')), llmCalls.map(c => c.text.slice(0, 100)))
    await c2.conn.close('done')
    await c2.attached.close('done')
    client = null
  }

  console.log('6b) per-session mcpServers（install → tool 可调用 → session/delete 清理）')
  {
    const c3 = attachClient(ctx)
    const nsMcp = await c3.conn.request('session/new', { cwd: WORK, mcpServers: [{ name: 'fake', command: process.execPath, args: [FAKE_MCP] }] })
    check('session/new installs per-session MCP server', typeof nsMcp.sessionId === 'string')
    const toolName = ctx.tools.list().map(t => t.name).find(n => n.startsWith(`mcp_acp_`) && n.endsWith('_fake_echo'))
    check('MCP stdio server tools registered with acp-scoped prefix', !!toolName, ctx.tools.list().map(t => t.name).filter(n => n.startsWith('mcp_')))
    mcpToolNameForTest = toolName ?? ''
    notifications = []; toolEventQueue = []; llmCalls = []
    const mr = await c3.conn.request('session/prompt', { sessionId: nsMcp.sessionId, prompt: [{ type: 'text', text: 'MCP_TEST' }] })
    const callMsg = llmCalls.find(c => c.messages.some(m => m.role === 'tool' && String(m.content).includes('MCP:hi')))
    const upd = toolEventQueue.find(u => u.toolCallId === 'tmcp' && u.sessionUpdate === 'tool_call_update')
    check('per-session MCP tool callable from prompt and result returned', mr.stopReason === 'end_turn' && chunksText(notifications).includes('MCP-DONE') && !!callMsg && upd?.status === 'completed' && String(upd.rawOutput).includes('MCP:hi'), { callMsg: !!callMsg, upd })
    await c3.conn.request('session/delete', { sessionId: nsMcp.sessionId })
    await sleep(100)
    check('session/delete removes session-scoped MCP tools + server config', !ctx.tools.list().some(t => t.name === toolName))
    const listAfter = await c3.conn.request('session/list', {})
    check('session/delete removes session from session/list', !listAfter.sessions.some(s => s.sessionId === nsMcp.sessionId), listAfter)
    await c3.conn.close('done'); await c3.attached.close('done')
  }

  console.log('7) CLI `deapth acp`：stdout 纯协议握手')
  {
    const cli = fileURLToPath(new URL('../apps/deapth-cli/bin/deapth.mjs', import.meta.url))
    const child = spawn(process.execPath, [cli, 'acp'], { env: { ...process.env, DEAPTH_HOME: HOME_CLI }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', errOut = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { errOut += d })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'cli-smoke', version: '1' } } }) + '\n')
    const initLine = await withTimeout((async () => {
      for (let i = 0; i < 300; i++) {
        const nl = out.indexOf('\n')
        if (nl >= 0) return out.slice(0, nl)
        if (child.exitCode !== null) throw new Error(`deapth acp exited early code=${child.exitCode} stderr=${errOut.slice(-500)}`)
        await sleep(50)
      }
      throw new Error(`no stdout line; stderr=${errOut.slice(-500)}`)
    })(), 20000, 'cli acp init')
    let initMsg = null
    try { initMsg = JSON.parse(initLine) } catch { /* ignore */ }
    check('deapth acp first stdout line is valid JSON-RPC initialize result (no banner/log pollution)', initMsg?.result?.protocolVersion === 1 && initMsg.result.agentInfo?.name, { initLine: initLine.slice(0, 200), err: errOut.slice(-200) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: WORK, mcpServers: [] } }) + '\n')
    const nsLine = await withTimeout((async () => {
      for (let i = 0; i < 200; i++) {
        const lines = out.trim().split('\n').filter(Boolean)
        if (lines.length >= 2) return lines[1]
        await sleep(30)
      }
      return ''
    })(), 5000, 'cli acp session/new')
    let nsMsg = null
    try { nsMsg = JSON.parse(nsLine) } catch { /* ignore */ }
    check('deapth acp session/new works over stdio', typeof nsMsg?.result?.sessionId === 'string', nsLine.slice(0, 200))
    child.stdin.end()
    const exitCode = await withTimeout(new Promise((res) => child.once('exit', (code) => res(code ?? 0))), 5000, 'cli acp exit')
    check('deapth acp exits cleanly on stdin EOF', exitCode === 0, { exitCode, err: errOut.slice(-300) })
  }
} catch (e) {
  fail++
  console.log('  ✗ fatal:', e?.stack ?? e)
} finally {
  try { if (client) await client.close('cleanup') } catch { /* ignore */ }
  try { if (serverAttached) await serverAttached.close('cleanup') } catch { /* ignore */ }
  try { await ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  for (const h of [HOME, WORK, HOME_CLI, ADD]) { try { rmSync(h, { recursive: true, force: true }) } catch { /* ignore */ } }
}
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)

function forReq(p) { return withTimeout(p, 5000, 'rpc') }
