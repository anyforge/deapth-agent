// Stage a minimal standalone deapth runtime for packaging into Resources/deapth.
// Usage: node apps/deapth-gui/scripts/stage-runtime.mjs
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const out = join(root, 'apps/deapth-gui/build/deapth')
if (existsSync(out)) rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
for (const rel of ['scripts', 'packages', 'apps/deapth-cli', 'vendor', 'node_modules']) {
  const src = join(root, rel); if (!existsSync(src)) continue
  cpSync(src, join(out, rel), { recursive: true, dereference: false, verbatimSymlinks: true })
}
cpSync(join(root, 'package.json'), join(out, 'package.json'))
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
writeFileSync(join(out, 'version.json'), JSON.stringify({ version }, null, 2) + '\n')
console.log(`[stage-runtime] staged deapth ${version} -> ${out}`)
