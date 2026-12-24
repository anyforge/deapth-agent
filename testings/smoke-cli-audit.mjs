// Smoke: CLI wiring audit (full safe-subcommand registry probing + worktree/clipboard/security fix verification).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const bin = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
const home = mkdtempSync(join(tmpdir(), 'deapth-cli-audit-'))
const env = { ...process.env, DEAPTH_HOME: home, HOME: home, DEAPTH_LOCALE: 'en' }
delete env.DEAPTH_APP
let pass = 0
const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const run = (argv, opts = {}) => spawnSync(process.execPath, [bin, ...argv], { cwd: opts.cwd ?? root, env: { ...env, ...(opts.env ?? {}) }, input: opts.input ?? '', encoding: 'utf8', timeout: opts.timeout ?? 8000 })

console.log('1) registry 子命令接线探测（只读/安全子集）')
{
  const src = readFileSync(join(root, 'apps', 'deapth-cli', 'src', 'registry.ts'), 'utf8')
  const blocks = src.split(/\n  \{\n/).slice(1)
  const skipTop = new Set(['chat', 'tui', 'run', 'serve', 'acp', 'console', 'setup', 'install', 'update', 'uninstall', 'migrate', 'repair', 'backup'])
  const skipSubs = new Set(['install', 'remove', 'update', 'uninstall', 'search', 'browse', 'create', 'delete', 'add', 'set', 'edit', 'run', 'cancel', 'clear', 'prune', 'compact', 'reflect', 'consolidate', 'restore', 'absorb', 'init', 'use', 'rename', 'bind-project', 'approval', 'disable', 'enable', 'reload', 'restart', 'start', 'stop', 'login', 'logout', 'trust', 'untrust', 'reset', 'new', 'import', 'export', 'paste', 'write-file', 'remove-file', 'managed', 'web'])
  const skipPairs = new Set(['gateway:run', 'gateway:start', 'gateway:restart', 'gateway:stop', 'gateway:service', 'gateway:attach', 'security:audit'])
  const issues = []
  let tested = 0
  for (const b of blocks) {
    const m = /^\s*name: '([^']+)'/.exec(b)
    if (!m) continue
    const top = m[1]
    if (skipTop.has(top)) continue
    const subs = b.includes('subcommands:') ? [...b.split('subcommands:')[1].matchAll(/\{ name: '([^']+)'/g)].map((x) => x[1]) : []
    const cases = subs.length ? subs.map((s) => [s]) : [[]]
    for (const c of cases) {
      if (c[0] && skipSubs.has(c[0])) continue
      if (skipPairs.has(`${top}:${c[0] ?? ''}`)) continue
      tested += 1
      const r = run([top, ...c], { timeout: 5000 })
      const out = `${r.stdout}\n${r.stderr}`.toLowerCase()
      if (r.error?.code === 'ETIMEDOUT') issues.push(`${top} ${c.join(' ')}: TIMEOUT`)
      else if (/unknown subcommand|not wired|not implemented|stub/.test(out)) issues.push(`${top} ${c.join(' ')}: ${out.slice(0, 120).replace(/\s+/g, ' ')}`)
      else if ((r.status === 0) && !out.trim()) issues.push(`${top} ${c.join(' ')}: rc=0 no output`)
    }
  }
  check(`registry safe subcommands wired (tested ${tested})`, issues.length === 0, issues.slice(0, 10))
  const help = run(['--help'])
  check('deapth --help works', help.status === 0 && /usage:/i.test(help.stdout) && help.stdout.includes('deapth'))
}

console.log('2) worktree list / audit / remove（真实 git worktree）')
{
  const repo = mkdtempSync(join(tmpdir(), 'deapth-wt-repo-'))
  const wt = join(tmpdir(), `deapth-wt-child-${Date.now()}`)
  const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  git(['init', '-q']); git(['config', 'user.email', 'audit@example.com']); git(['config', 'user.name', 'Audit'])
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(['add', 'a.txt']); git(['commit', '-q', '-m', 'init'])
  const add = git(['worktree', 'add', '-q', '-b', 'wt-audit', wt])
  if (add.status !== 0) check('git worktree setup', false, add.stderr)
  else {
    const list = run(['worktree', 'list', '--json'], { cwd: repo })
    const parsed = (() => { try { return JSON.parse(list.stdout) } catch { return null } })()
    check('worktree list --json returns rows incl created worktree', list.status === 0 && parsed?.count >= 2 && parsed.worktrees.some((x) => x.path === realpathSync(wt)), list.stdout || list.stderr)
    const audit = run(['worktree', 'audit'], { cwd: repo })
    check('worktree audit works (lists + stale report)', audit.status === 0 && audit.stdout.includes('git worktrees') && audit.stdout.includes(realpathSync(wt)), audit.stdout || audit.stderr)
    const rm = run(['worktree', 'remove', wt], { cwd: repo })
    check('worktree remove actually removes worktree', rm.status === 0 && !existsSync(wt), rm.stdout + rm.stderr)
    const rmBad = run(['worktree', 'remove'], { cwd: repo })
    check('worktree remove without path returns usage error', rmBad.status === 2 && /usage/.test(rmBad.stderr), rmBad.stderr)
  }
  rmSync(repo, { recursive: true, force: true })
  try { rmSync(wt, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log('3) security audit / clipboard image 不再 not-wired')
{
  const sec = run(['security', 'audit', '--json'])
  let parsed = null
  try { parsed = JSON.parse(sec.stdout) } catch { /* ignore */ }
  check('security audit --json structured + osv offline hint (no not-wired)', sec.status === 0 && parsed && parsed.osv_scan?.status === 'offline' && !/not wired/i.test(sec.stdout), sec.stdout + sec.stderr)
  const secText = run(['security', 'audit'])
  check('security audit text shows offline hint', secText.status === 0 && /pass --online/.test(secText.stdout) && !/not wired/i.test(secText.stdout), secText.stdout)
  const clipOut = join(home, 'clip.png')
  const clip = run(['clipboard', 'image', clipOut])
  const both = clip.stdout + clip.stderr
  check('clipboard image is implemented path (success or explicit platform/empty-clipboard error, never not-implemented)', !/not implemented/i.test(both) && (clip.status === 0 ? existsSync(clipOut) : /clipboard|osascript|xclip|only supported/i.test(both)), both)
}

rmSync(home, { recursive: true, force: true })
const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
