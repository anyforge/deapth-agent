// Smoke render: mount <Banner> (core branding surface) via @deapth/ink renderSync
// and confirm it emits the DEAPTH wordmark + tagline with no Hermes/Nous/gold residue.
import { renderSync } from '@deapth/ink'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { Banner } from './lib/components/branding.js'
import { DEFAULT_THEME } from './lib/theme.js'

let out = ''
const sink = new PassThrough()
sink.on('data', (chunk: Buffer) => {
  out += chunk.toString()
})
;(sink as unknown as Record<string, unknown>).columns = 80
;(sink as unknown as Record<string, unknown>).rows = 24
;(sink as unknown as Record<string, unknown>).isTTY = true

const inst = renderSync(createElement(Banner, { maxWidth: 80, t: DEFAULT_THEME }), {
  stdout: sink as unknown as NodeJS.WriteStream,
  exitOnCtrlC: false,
  patchConsole: false,
})
inst.unmount()

// ink emits glyphs separated by cursor-forward (\x1b[1C); map those to spaces first
const clean = out
  .replace(/\x1b\[1C/g, ' ')
  .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  .replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/\s+/g, ' ')

console.log('cleaned:', clean)
console.log('raw bytes:', out.length)

const wordmark = /Deapth/.test(clean)
const tagline = /As\s*much\s*human\s*effort,\s*as\s*much\s*intelligence/.test(clean)
const nousResidue = /Nous Research|Digital Gods/i.test(clean)
const hermesResidue = /hermes/i.test(clean)
console.log('wordmark:', wordmark, '| tagline:', tagline, '| nousResidue:', nousResidue, '| hermesResidue:', hermesResidue)

if (!wordmark || !tagline || nousResidue || hermesResidue) {
  console.error('SMOKE RENDER FAIL')
  process.exit(1)
}
console.log('SMOKE RENDER OK')
