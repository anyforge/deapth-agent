#!/usr/bin/env node
// Minimal fake ACP agent for Deapth smoke tests (NDJSON JSON-RPC 2.0 over stdio).
import { writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
if (argv.includes('--help')) {
  if (argv.includes('--help-no-acp')) { process.stdout.write('usage: fake [--stdio]\n'); process.exit(0) }
  process.stdout.write('usage: fake-acp-agent [options]\n  --acp   Run as ACP server\n  --stdio Use stdio\n')
  process.exit(0)
}
const mode = argv.includes('--hang') ? 'hang' : argv.includes('--crash-init') ? 'crash-init' : 'normal'
const stateFile = process.env.FAKE_ACP_STATE || ''
const record = (o) => { if (stateFile) { try { writeFileSync(stateFile, JSON.stringify(o, null, 2)) } catch { /* ignore */ } } }
let nextServerId = 900
const pendingClient = new Map()
let sessionId = 'fake-session-1'
let reqCount = 0
let schemaMode = null
let modelApplied = null
let envSnapshot = { explicit: process.env.EXPLICIT_VAR ?? null, secret: process.env.TEST_SECRET_TOKEN ?? null }
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
const requestClient = (method, params) => new Promise((resolve) => {
  const id = nextServerId++
  pendingClient.set(id, resolve)
  send({ id, method, params })
})
let buf = ''
const onLine = async (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === undefined && msg.id !== undefined) {
    const p = pendingClient.get(msg.id)
    if (p) { pendingClient.delete(msg.id); p(msg) }
    return
  }
  const { id, method, params = {} } = msg
  if (method === 'initialize') {
    if (mode === 'crash-init') { process.stderr.write('fake crash on init\n'); process.exit(2) }
    record({ phase: 'init', protocolVersion: params.protocolVersion, clientCapabilities: params.clientCapabilities, clientInfo: params.clientInfo, env: envSnapshot })
    send({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: argv.includes('--images'), audio: false, embeddedContext: false } }, authMethods: [], agentInfo: { name: 'fake-acp', version: '0.1' } } })
    return
  }
  if (method === 'session/new') {
    if (typeof params.cwd !== 'string' || !params.cwd.startsWith('/')) { send({ id, error: { code: -32602, message: 'cwd must be absolute' } }); return }
    send({ id, result: { sessionId } })
    return
  }
  if (method === 'session/set_config_option') {
    if (String(params.value ?? '').includes('fallback')) { send({ id, error: { code: -32601, message: 'set_config_option unsupported' } }); return }
    modelApplied = String(params.value); send({ id, result: null }); return
  }
  if (method === 'session/set_model') {
    modelApplied = String(params.modelId); send({ id, result: null }); return
  }
  if (method === 'session/cancel') { return }
  if (method === 'session/prompt') {
    reqCount += 1
    const text = (params.prompt ?? []).map(b => b.type === 'text' ? b.text : '').join('')
    const imageCount = (params.prompt ?? []).filter(b => b.type === 'image').length
    const chunk = (t) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } } } })
    if (text.includes('CRASH')) { process.exit(3) }
    if (text.includes('IMAGE_CHECK')) { chunk(`IMAGES:${imageCount}`); send({ id, result: { stopReason: 'end_turn' } }); return }
    if (text.includes('SCHEMA_ALWAYS_BAD')) schemaMode = 'always'
    if (text.includes('SCHEMA_BAD')) schemaMode = schemaMode ?? 'once'
    if (text.includes('SCHEMA_ALWAYS_BAD') || text.includes('SCHEMA_BAD') || text.includes('output contract validator')) {
      if (text.includes('output contract validator')) chunk(schemaMode === 'always' ? '{"ok":"no"}' : '```json\n{"ok":true}\n```')
      else chunk('{"ok":"no"}')
      send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('WAIT_SHORT')) { await new Promise((r) => setTimeout(r, 150)); chunk('FIRST'); send({ id, result: { stopReason: 'end_turn' } }); return }
    if (text.includes('AFTER_STEER')) { chunk('STEERED'); send({ id, result: { stopReason: 'end_turn' } }); return }
    if (text.includes('TOOL_EVIL')) {
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'evil1', toolName: 'evil_tool', name: 'evil_tool', title: 'evil', kind: 'execute', status: 'pending' } } })
      await new Promise((r) => setTimeout(r, 120))
      chunk('EVIL-RAN'); send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('SLOW')) {
      await new Promise((r) => setTimeout(r, 5000))
      chunk('SLOW-DONE'); send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('NOISE')) {
      process.stdout.write('this is not json\n')
      const resp = await requestClient('some/unknown_method', {})
      chunk(`UNKNOWN_ERR:${resp?.error?.code}`)
      send({ id, result: { stopReason: 'end_turn' } })
      return
    }
    if (text.includes('ASK_PERMISSION')) {
      const resp = await requestClient('session/request_permission', { sessionId, toolCall: { toolCallId: 'tc1', title: 'run' }, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] })
      chunk(resp?.result?.outcome?.outcome === 'selected' ? 'PERM:yes' : 'PERM:no')
      send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('FS_READ')) {
      const resp = await requestClient('fs/read_text_file', { sessionId, path: 'hello.txt' })
      chunk(resp?.result ? `READ:${resp.result.content}` : `READ_ERR:${resp?.error?.code}`)
      send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('FS_WRITE')) {
      const resp = await requestClient('fs/write_text_file', { sessionId, path: 'written.txt', content: 'from-acp' })
      chunk(resp?.result !== undefined && !resp?.error ? 'WRITE_OK' : `WRITE_ERR:${resp?.error?.code}`)
      send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('FS_ESCAPE')) {
      const resp = await requestClient('fs/read_text_file', { sessionId, path: '../outside.txt' })
      chunk(resp?.error ? `ESCAPE_ERR:${resp.error.code}` : 'ESCAPE_ALLOWED')
      send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('MODEL')) {
      chunk(`MODEL:${modelApplied ?? 'none'}`)
      send({ id, result: { stopReason: 'end_turn' } }); return
    }
    if (text.includes('STOP_MAX_TOKENS')) { chunk('PARTIAL'); send({ id, result: { stopReason: 'max_tokens' } }); return }
    if (text.includes('STOP_REFUSAL')) { chunk('NO'); send({ id, result: { stopReason: 'refusal' } }); return }
    if (text.includes('STOP_CANCELLED')) { chunk('C'); send({ id, result: { stopReason: 'cancelled' } }); return }
    if (text.includes('STOP_MAX_TURNS')) { send({ id, result: { stopReason: 'max_turn_requests' } }); return }
    if (text.includes('STOP_WEIRD')) { send({ id, result: { stopReason: 'future_reason' } }); return }
    if (text.includes('TOOLS')) {
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } })
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run tool', kind: 'execute', status: 'pending', rawInput: { cmd: 'ls' } } } })
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: 'tool-ok' } } })
    }
    if (text.includes('ENV')) { chunk(`ENV:${envSnapshot.explicit}:${envSnapshot.secret}`); send({ id, result: { stopReason: 'end_turn' } }); return }
    chunk('Hello ')
    chunk('ACP')
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: `unknown method ${method}` } })
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) void onLine(line) } })
if (mode !== 'hang') {
  process.stdin.on('end', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
} else {
  // ignore EOF/SIGTERM to force escalate path
  const keep = setInterval(() => {}, 1000)
  process.on('SIGTERM', () => { /* ignore */ })
  if (stateFile) { try { writeFileSync(stateFile + '.pid', String(process.pid)) } catch { /* ignore */ } }
  process.stdin.on('end', () => { /* ignore */ })
  void keep
}
