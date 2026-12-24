#!/usr/bin/env node
// Minimal fake MCP stdio server (NDJSON JSON-RPC 2.0) for Deapth smoke tests.
let buf = ''
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
const onLine = (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '0.1' } } })
    return
  }
  if (msg.method === 'tools/list') {
    send({ id: msg.id, result: { tools: [{ name: 'echo', description: 'echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } })
    return
  }
  if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {}
    send({ id: msg.id, result: { content: [{ type: 'text', text: `MCP:${String(args.text ?? '')}` }] } })
    return
  }
  send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } })
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) onLine(line) } })
process.stdin.on('end', () => process.exit(0))
