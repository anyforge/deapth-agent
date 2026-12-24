// Smoke render: mount <MessageFooter> (citation sources + file list) via @deapth/ink renderSync
// and confirm the numbered [1][2] indices + file list render with the URLs/paths present.
import { renderSync } from '@deapth/ink'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { MessageFooter } from './src/components/messageFooter.tsx'
import { DEFAULT_THEME } from './src/theme.ts'

let out = ''
const sink = new PassThrough()
sink.on('data', (chunk: Buffer) => {
  out += chunk.toString()
})
;(sink as unknown as Record<string, unknown>).columns = 80
;(sink as unknown as Record<string, unknown>).rows = 24
;(sink as unknown as Record<string, unknown>).isTTY = true

const inst = renderSync(
  createElement(MessageFooter, {
    t: DEFAULT_THEME,
    sources: ['https://example.com/a', 'https://example.com/b'],
    files: ['/tmp/a.txt', '/tmp/a.txt', '/tmp/b.txt']
  }),
  { stdout: sink as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
)
inst.unmount()

const clean = out
  .replace(/\x1b\[1C/g, ' ')
  .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  .replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/\s+/g, ' ')

console.log('cleaned:', clean)

const hasIndex1 = /\[1\]/.test(clean)
const hasIndex2 = /\[2\]/.test(clean)
const hasSourcesLabel = /Sources/.test(clean)
const hasFilesLabel = /本次修改的文件清单/.test(clean)
const hasPath = /\/tmp\/a\.txt/.test(clean)
const hasUrl = /example\.com\/a/.test(clean)

console.log('idx1:', hasIndex1, '| idx2:', hasIndex2, '| Sources:', hasSourcesLabel, '| 文件清单:', hasFilesLabel, '| path:', hasPath, '| url:', hasUrl)

if (!hasIndex1 || !hasIndex2 || !hasSourcesLabel || !hasFilesLabel || !hasPath || !hasUrl) {
  console.error('SMOKE FOOTER FAIL')
  process.exit(1)
}
console.log('SMOKE FOOTER OK')
