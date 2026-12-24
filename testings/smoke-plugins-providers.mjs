// plugin provider contract smoke: local mock HTTP verifies tavily search/extract, firecrawl browser create/close, resolver priority and errors.
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { register as registerWeb } from '../plugins/web/lib/providers/tavily.js'
import { register as registerBrowser } from '../plugins/browser/lib/providers/firecrawl.js'
import { listWebSearchProviders, resolveWebProvider, listBrowserProviders, getBrowserProvider } from '../packages/core/tools/lib/index.js'

const calls = []
const server = createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization })
  res.setHeader('content-type', 'application/json')
  if (req.url === '/search') return res.end(JSON.stringify({ results: [{ title: 'T1', url: 'https://ex.com/1', content: 'Desc 1' }] }))
  if (req.url === '/extract') return res.end(JSON.stringify({ results: [{ url: 'https://ex.com/1', title: 'T1', raw_content: 'Full content' }] }))
  if (req.url === '/v2/browser' && req.method === 'POST') return res.end(JSON.stringify({ id: 'bb_1', cdpUrl: 'ws://127.0.0.1:9999/cdp' }))
  if (req.url === '/v2/browser/bb_1' && req.method === 'DELETE') return res.end(JSON.stringify({ ok: true }))
  res.statusCode = 404; res.end('{}')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const base = `http://127.0.0.1:${port}`
process.env.TAVILY_API_KEY = 'test-key'
process.env.TAVILY_BASE_URL = base
process.env.FIRECRAWL_API_KEY = 'fc-key'
process.env.FIRECRAWL_API_URL = base

// 1) provider registration and registry
const regApi = { registerWebSearchProvider: (p) => { listWebSearchProviders(); return () => {} }, registerTool: () => () => {} }
// inject directly into the core registry (equivalent to the plugin API)
const { registerWebSearchProvider, registerBrowserProvider } = await import('../packages/core/tools/lib/index.js')
const webApi = { registerWebSearchProvider: (p) => registerWebSearchProvider(p), registerTool: () => () => {} }
registerWeb(webApi)
const brApi = { registerBrowserProvider: (p) => registerBrowserProvider(p) }
registerBrowser(brApi)
assert.ok(listWebSearchProviders().some((p) => p.name === 'tavily'), 'tavily provider registered')
assert.ok(listBrowserProviders().some((p) => p.name === 'firecrawl'), 'firecrawl browser provider registered')

// 2) resolver: explicit missing/unsupported/available
assert.match(resolveWebProvider('search', { backend: 'nope' }).error ?? '', /not registered/)
assert.equal(resolveWebProvider('search', { search_backend: 'tavily' }).provider?.name, 'tavily')
assert.equal(resolveWebProvider('extract', { extract_backend: 'tavily' }).provider?.name, 'tavily')

// 3) provider.search / extract actually hit local mock HTTP
const tav = getBrowserProvider('firecrawl')
assert.equal(tav.name, 'firecrawl')
const tp = listWebSearchProviders().find((p) => p.name === 'tavily')
const rows = await tp.search('hello', 3, 5000)
assert.deepEqual(rows, [{ title: 'T1', url: 'https://ex.com/1', description: 'Desc 1' }])
const docs = await tp.extract(['https://ex.com/1'], 5000)
assert.equal(docs[0].content, 'Full content')
assert.ok(calls.some((c) => c.url === '/search' && String(c.auth).includes('Bearer test-key')), 'tavily auth header')

// 4) browser provider create/close lifecycle
const bs = await tav.createSession('task-1')
assert.equal(bs.sessionId, 'bb_1'); assert.equal(bs.cdpUrl, 'ws://127.0.0.1:9999/cdp')
const okClose = await tav.closeSession('bb_1')
assert.equal(okClose, true)
assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/v2/browser/bb_1'))

server.close()
console.log(`SMOKE plugins-providers OK (${calls.length} mock HTTP calls)`)
process.exit(0)
