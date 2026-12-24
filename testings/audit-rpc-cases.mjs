#!/usr/bin/env node
// P1-20 audit: gateway dispatch case labels must not repeat within the same file (duplicate cases shadow the earlier one / create dead branches).
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const files = ['packages/gateway/gateway/src/index.ts', 'packages/gateway/gateway/src/extra-rpc.ts']
let bad = 0
for (const rel of files) {
  const text = readFileSync(resolve(root, rel), 'utf8')
  const seen = new Map()
  const re = /^\s*case\s+['"]([^'"]+)['"]\s*:/gm
  let m
  while ((m = re.exec(text))) {
    const line = text.slice(0, m.index).split('\n').length
    const list = seen.get(m[1]) ?? []
    list.push(line)
    seen.set(m[1], list)
  }
  for (const [name, lines] of seen) {
    if (lines.length > 1) {
      console.log(`✗ duplicate case '${name}' in ${rel}: lines ${lines.join(', ')}`)
      bad += 1
    }
  }
}
if (bad) { console.log(`RPC CASE AUDIT FAILED (${bad})`); process.exit(1) }
console.log('rpc case audit: 0 duplicate case labels')
