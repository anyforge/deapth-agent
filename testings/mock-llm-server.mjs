// OpenAI-compatible mock service for smoke tests (runs as a separate process to avoid blocking spawnSync).
// Usage: node testings/mock-llm-server.mjs <port> <request-log.jsonl>
import http from 'node:http'
import { appendFileSync, writeFileSync } from 'node:fs'

const port = Number(process.argv[2])
const logFile = process.argv[3]
writeFileSync(logFile, '')

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/chat/completions')) {
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { /* ignore */ }
      appendFileSync(logFile, JSON.stringify({
        model: parsed.model,
        tools: (parsed.tools ?? []).map((t) => t.function?.name ?? t.name),
        messages: parsed.messages,
      }) + '\n')
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      send({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: parsed.model ?? 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'PONG' }, finish_reason: null }] })
      send({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: parsed.model ?? 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404); res.end('nf')
  })
})
server.listen(port, '127.0.0.1', () => console.log('READY', server.address().port))
process.on('SIGTERM', () => { server.close(); process.exit(0) })
