import { defineConfig } from 'tsdown'
import { globSync } from 'node:fs'

// compile lib/types/index.js → lib/index.js for vendor/* (cordis ecosystem) + packages/*/* (deapth core services)
// exclude packages/vendor/* (@deapth/ink and other TUI deps, built separately in stage 2, not part of the boot build chain)
const workspacePackages = globSync(
  ['vendor/*/package.json', 'packages/*/*/package.json'],
  { cwd: import.meta.dirname },
)
  .map((p) => p.replace('/package.json', ''))
  .filter((p) => !p.startsWith('packages/vendor/'))

export default defineConfig({
  workspace: workspacePackages,
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
