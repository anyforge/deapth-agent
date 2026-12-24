// Gateway entrypoint: boot the kernel -> ctx.gateway.serve() main loop.
//   stdio (default, used by CLI): `node scripts/serve-gateway.mjs`
//   WebSocket (used by TUI): `node scripts/serve-gateway.mjs --ws [--grant-file <path>]`
// Run from the repo root after `pnpm build`.
// CLI/TUI ultimately use `deapth serve`; this script remains the low-level debug entry.
import { boot } from '../packages/boot/app-boot/lib/index.js'

if (!process.env.DEAPTH_APP) process.env.DEAPTH_APP = 'deapth-gateway'

const ctx = await boot()

const args = process.argv.slice(2)
const ws = args.includes('--ws')
const grantFileIdx = args.indexOf('--grant-file')
const grantFile = grantFileIdx >= 0 ? args[grantFileIdx + 1] : undefined

if (ws) {
  const handle = await ctx.gateway.serveWs(grantFile ? { grantFile } : {})
  // serveWs returns immediately; wait for the WS server to close (process exit signal)
  // before disposing ctx, otherwise ctx becomes inactive and TUI access reports inactive context.
  await new Promise((resolve) => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
  await handle?.close?.()
} else {
  await ctx.gateway.serve()
}

ctx.fiber.dispose()
