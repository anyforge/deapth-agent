// G0 smoke: built artifacts exist, Electron app launches with an isolated DEAPTH_HOME, gateway spawns.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const checks = []
const check = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(`${ok ? '✓' : '✗'} ${name}${!ok && detail ? ` — ${detail}` : ''}`) }
check('renderer dist/index.html exists', existsSync(join(root, 'dist/index.html')))
check('electron main compiled', existsSync(join(root, 'dist-electron/main.js')) && existsSync(join(root, 'dist-electron/preload.js')) && existsSync(join(root, 'dist-electron/package.json')))
const electronBin = join(root, 'node_modules', '.bin', 'electron')
check('electron binary installed', existsSync(electronBin))

const home = mkdtempSync(join(tmpdir(), 'deapth-gui-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\napprovals:\n  mode: "off"\n')
const before = spawnSync('pgrep', ['-f', 'serve-gateway.mjs'], { encoding: 'utf8' }).stdout.split(/\s+/).filter(Boolean).length
const child = spawn(electronBin, ['.'], { cwd: root, env: { ...process.env, HOME: process.env.HOME || '', DEAPTH_HOME: home, DEAPTH_GUI_USER_DATA: join(home, 'user-data'), ELECTRON_ENABLE_LOGGING: '1', DEAPTH_PERF_SELFTEST: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
let out = ''
child.stdout?.on('data', d => { out += d.toString() })
child.stderr?.on('data', d => { out += d.toString() })
await new Promise(r => setTimeout(r, 9000))
const alive = child.exitCode === null
check('electron app stays running', alive, `exit=${child.exitCode} ${out.slice(-500)}`)
const after = spawnSync('pgrep', ['-f', 'serve-gateway.mjs'], { encoding: 'utf8' }).stdout.split(/\s+/).filter(Boolean).length
check('local gateway spawned', after > before, `before=${before} after=${after}`)
check('no renderer/preload fatal error', !/Unable to load preload|Uncaught Error|ERR_FILE_NOT_FOUND/i.test(out), out.slice(-500))
for (const line of out.split('\n').filter(l => l.includes('[deapth-perf]'))) console.log('  perf:', line.replace(/^.*\[deapth-perf\]/, '').trim())
const cold = out.match(/cold-start-ms=(\d+)/); check('cold start to interactive < 2500ms', cold ? Number(cold[1]) < 2500 : false, cold ? `${cold[1]}ms` : 'no perf line')
const mem = out.match(/renderer-mem-mb=(\d+)/); check('renderer idle memory < 300MB', mem ? Number(mem[1]) < 300 : false, mem ? `${mem[1]}MB` : 'no perf line')
const inp = out.match(/input-latency-ms=(\d+)/); check('input to display < 50ms', inp ? Number(inp[1]) < 50 : false, inp ? `${inp[1]}ms` : 'no perf line')
const sw = out.match(/session-switch-ms=(\d+)/); check('session switch first paint < 150ms', sw ? Number(sw[1]) < 150 : false, sw ? `${sw[1]}ms` : 'no perf line')
try { process.kill(-child.pid, 'SIGTERM') } catch { /* ignore */ }
await new Promise(r => setTimeout(r, 800))
try { process.kill(-child.pid, 'SIGKILL') } catch { /* ignore */ }
// clean up any gateway child spawned with this DEAPTH_HOME
const ps = spawnSync('pgrep', ['-f', 'serve-gateway.mjs'], { encoding: 'utf8' }).stdout.split(/\s+/).filter(Boolean)
const cur = spawnSync('pgrep', ['-f', 'serve-gateway.mjs'], { encoding: 'utf8' }).stdout.split(/\s+/).filter(Boolean)
for (const pid of cur.slice(before)) { try { process.kill(Number(pid), 'SIGTERM') } catch { /* ignore */ } }
rmSync(home, { recursive: true, force: true })
const failed = checks.filter(c => !c.ok)
console.log(`${failed.length ? '✗' : '✓'} GUI SMOKE ${failed.length ? 'FAILED' : 'OK'}: ${checks.length - failed.length}/${checks.length}`)
process.exit(failed.length ? 1 : 0)
