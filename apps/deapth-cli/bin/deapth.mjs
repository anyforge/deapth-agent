#!/usr/bin/env node
// deapth CLI entry (run via the node_modules/.bin/deapth symlink after install).
// Compiled output is lib/types/index.js (tsc -b output); this script only loads and runs main().
import { appLogger, redactLogString } from '@deapth/shared/logging'
import { main } from '../lib/types/index.js'

if (!process.env.DEAPTH_APP) process.env.DEAPTH_APP = 'deapth-cli'
const log = appLogger('deapth-cli')
const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : (argv[0] ?? '(interactive)')
log.info('cli.start', { component: 'cli', command: cmd, argv0: cmd, argc: argv.length, cwd: process.cwd() })
const t0 = Date.now()

try {
  process.exitCode = await main()
  log.info('cli.exit', { component: 'cli', command: cmd, code: process.exitCode ?? 0, duration_ms: Date.now() - t0 })
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error)
  process.stderr.write(`deapth: ${msg}\n`)
  log.error('cli.fatal', { component: 'cli', command: cmd, error: redactLogString(msg) }, error)
  process.exitCode = 1
}
