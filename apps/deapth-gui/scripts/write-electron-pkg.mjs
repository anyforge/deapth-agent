import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron')
mkdirSync(dir, { recursive: true })
writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n')
