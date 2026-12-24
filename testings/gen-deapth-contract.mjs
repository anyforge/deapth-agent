#!/usr/bin/env node
// P0-13 Deapth self-owned contract generator: generates docs/deapth-rpc-contract.json from gateway capabilities (implemented set + explicit not-implemented list).
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RPC_METHODS } from '../packages/shared/lib/gateway-events.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const capSrc = readFileSync(resolve(root, 'packages/gateway/gateway/src/capabilities.ts'), 'utf8')
const parseArr = (name) => {
  const m = new RegExp(`export const ${name}: readonly string\\[\\] = \\[([^\\]]*)\\]`, 's').exec(capSrc)
  if (!m) throw new Error(`missing ${name}`)
  return Function(`return [${m[1]}]`)()
}
const methods = parseArr('GATEWAY_SUPPORTED_METHODS').filter((x) => typeof x === 'string').sort()
const events = parseArr('GATEWAY_SUPPORTED_EVENTS').filter((x) => typeof x === 'string').sort()
const supported = new Set(methods)
const unsupported = (RPC_METHODS ?? []).map(String).filter((m) => !supported.has(m)).sort()
const doc = {
  contract_source: 'deapth',
  contract_version: 1,
  description: 'Generated from packages/gateway/gateway/src/capabilities.ts. supported_methods are implemented by gateway; unsupported_methods come from the shared generated contract without gateway support (GUI should treat them as unsupported).',
  supported_methods: methods,
  unsupported_methods: unsupported,
  events,
  counts: { supported: methods.length, unsupported: unsupported.length, events: events.length },
}
const out = resolve(root, 'docs/deapth-rpc-contract.json')
const text = JSON.stringify(doc, null, 2) + '\n'
const check = process.argv.includes('--check')
if (check) {
  if (!existsSync(out) || readFileSync(out, 'utf8') !== text) { console.log('deapth contract out of date — run node testings/gen-deapth-contract.mjs'); process.exit(1) }
  console.log(`deapth contract: supported=${methods.length} unsupported=${unsupported.length} events=${events.length}`)
} else {
  writeFileSync(out, text)
  console.log(`wrote docs/deapth-rpc-contract.json (supported=${methods.length}, unsupported=${unsupported.length}, events=${events.length})`)
}
