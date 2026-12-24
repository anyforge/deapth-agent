#!/usr/bin/env node
/**
 * N0 privacy/wording audit: scans the repo for personal paths/emails/credential shapes/banned words (project names are provided via a local private denylist/env, not written into the repo).
 * Usage: node testings/audit-privacy.mjs [--json]
 * Private term sources: env var DEAPTH_PRIVACY_DENY (comma-separated) or ~/.deapth/audit-denylist.txt (one per line).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const json = process.argv.includes('--json')
const TEXT_EXT = new Set(['.ts', '.tsx', '.mjs', '.js', '.jsx', '.json', '.md', '.yaml', '.yml', '.html', '.css', '.py', '.sh', '.txt', '.toml'])
const SKIP_DIRS = new Set(['node_modules', 'lib', '.git', 'vendor', '.DS_Store'])
const ALLOW_USERS = new Set(['alice', 'bob', 'example', 'user', 'runner', 'shared', 'app', 'dev', 'test', 'x', 'me'])
const findings = []

// local private denylist (not committed)
const denyTerms = []
const denyFile = join(homedir(), '.deapth', 'audit-denylist.txt')
if (existsSync(denyFile)) {
  for (const line of readFileSync(denyFile, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (t && !t.startsWith('#')) denyTerms.push(t)
  }
}
for (const t of String(process.env.DEAPTH_PRIVACY_DENY ?? '').split(',')) if (t.trim()) denyTerms.push(t.trim())

const patterns = [
  { id: 'user-home-path', re: /\/(?:Users|home)\/([A-Za-z0-9._-]+)(?:\/[^\s"'`)]*)?/g, check: (m) => !ALLOW_USERS.has(m[1]) && !m[1].startsWith('.') },
  { id: 'windows-user-path', re: /[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)/g, check: (m) => !ALLOW_USERS.has(m[1]) },
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, check: (m) => !/@(?:(?:[A-Za-z0-9-]+\.)?example\.(?:com|org)|example\.local|company\.com|cocoon-ai\.com)$/i.test(m[0]) && !/^(?:you|your|name|email|git|deapth|user|test|foo|bar)@/i.test(m[0]) },
  { id: 'secret-key', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, check: (m) => !/(?:test|fake|dummy|example|placeholder|redacted|\.\.\.)/i.test(m[0]) },
  { id: 'bearer-token', re: /Bearer\s+([A-Za-z0-9._~+/=-]{24,})/g, check: (m) => !/\[REDACTED\]|xxxx|placeholder|fake|test|dummy/i.test(m[0]) },
  { id: 'wording', re: /\u5bf9\u9f50|\u8f6c\u8bd1/g, check: () => true },
]
if (denyTerms.length) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = denyTerms.map((t) => /^[A-Za-z0-9_ -]+$/.test(t) ? `(?<![A-Za-z0-9_])${esc(t)}(?![A-Za-z0-9_])` : esc(t))
  patterns.push({ id: 'denylist', re: new RegExp(parts.join('|'), 'gi'), check: () => true })
}

function termHit(name, term) {
  const low = name.toLowerCase(); const t = term.toLowerCase()
  if (/^[a-z0-9_ -]+$/.test(t)) return new RegExp(`(?:^|[^a-z0-9_])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_])`, 'i').test(low)
  return low.includes(t)
}
function scanFile(file) {
  const relPath = relative(root, file)
  const smoke = /^(?:scripts|testings)\/smoke-/.test(relPath)
  const txt = readFileSync(file, 'utf8')
  const lines = txt.split(/\r?\n/)
  for (const pat of patterns) {
    if (smoke && (pat.id === 'secret-key' || pat.id === 'bearer-token' || pat.id === 'email')) continue
    pat.re.lastIndex = 0
    for (let i = 0; i < lines.length; i++) {
      pat.re.lastIndex = 0
      let m
      while ((m = pat.re.exec(lines[i])) !== null) {
        if (pat.check(m)) findings.push({ file: relative(root, file), line: i + 1, rule: pat.id, match: m[0].slice(0, 120) })
        if (m.index === pat.re.lastIndex) pat.re.lastIndex++
      }
    }
  }
}
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') && e.name !== '.env') continue
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      // file names are also checked against the denylist/personal terms
      for (const term of denyTerms) if (termHit(e.name, term)) findings.push({ file: relative(root, join(dir, e.name)), line: 0, rule: 'filename-denylist', match: e.name })
      walk(join(dir, e.name))
    } else {
      if (/^audit-[a-z-]+\.mjs$/.test(e.name)) continue
      if (e.name === 'LICENSE' || e.name === 'NOTICE' || /^LICENSE\./i.test(e.name)) continue
      if (!TEXT_EXT.has(extname(e.name).toLowerCase())) continue
      for (const term of denyTerms) if (termHit(e.name, term)) findings.push({ file: relative(root, join(dir, e.name)), line: 0, rule: 'filename-denylist', match: e.name })
      scanFile(join(dir, e.name))
    }
  }
}
for (const target of ['packages', 'apps', 'scripts', 'testings', 'docs', 'skills', 'config.example.yaml', 'README.md']) {
  const p = join(root, target)
  if (!existsSync(p)) continue
  if (statSync(p).isDirectory()) walk(p)
  else if (TEXT_EXT.has(extname(p).toLowerCase())) scanFile(p)
}
if (json) console.log(JSON.stringify({ findings, denyTerms: denyTerms.length }, null, 2))
else {
  console.log(`privacy audit: ${findings.length} finding(s)${denyTerms.length ? `; denylist terms: ${denyTerms.length}` : '; denylist: not configured (set DEAPTH_PRIVACY_DENY or ~/.deapth/audit-denylist.txt)'}`)
  for (const f of findings.slice(0, 120)) console.log(`  [${f.rule}] ${f.file}:${f.line} ${f.match}`)
  if (findings.length > 120) console.log(`  … ${findings.length - 120} more`)
}
process.exit(findings.length ? 1 : 0)
