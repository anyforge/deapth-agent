// GUI soak harness: SOAK_MINUTES=60 node apps/deapth-gui/scripts/soak-gui.mjs
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const minutes = Math.max(0.5, Number(process.env.SOAK_MINUTES || 60))
const intervalMs = 15_000
const home = mkdtempSync(join(tmpdir(), 'deapth-gui-soak-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\napprovals:\n  mode: "off"\n')
const child = spawn(join(root, 'node_modules', '.bin', 'electron'), ['.'], { cwd: root, env: { ...process.env, DEAPTH_HOME: home, DEAPTH_PERF_SELFTEST: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
let out = ''; child.stdout?.on('data', d => { out += d.toString() }); child.stderr?.on('data', d => { out += d.toString() })
const mem = () => { const r = spawnSync('ps', ['-axo', 'rss,command'], { encoding: 'utf8' }).stdout.split('\n').filter(l => l.includes('deapth-gui') || l.includes('Electron')); return Math.round(r.reduce((n, l) => n + Number((l.trim().split(/\s+/)[0] || 0)), 0) / 1024) }
const start = Date.now(); const samples = []; let crashed = false
while (Date.now() - start < minutes * 60_000) {
  await new Promise(r => setTimeout(r, intervalMs))
  if (child.exitCode !== null) { crashed = true; break }
  samples.push(mem())
}
const alive = child.exitCode === null
try { process.kill(-child.pid, 'SIGTERM') } catch { /* ignore */ }
const fatal = /Uncaught Error|ERR_FILE_NOT_FOUND|Unable to load preload/i.test(out)
console.log(`soak ${minutes}m alive=${alive && !crashed} fatal=${fatal} samples=[${samples.join(',')}]MB`)
rmSync(home, { recursive: true, force: true })
process.exit(alive && !crashed && !fatal ? 0 : 1)
