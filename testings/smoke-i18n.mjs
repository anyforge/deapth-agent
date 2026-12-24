// Smoke: i18n default English / config locale parsing (v1/v2) / complete dictionaries / CLI default English with zh switch retained.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createI18n, loadLocale } from '../packages/core/i18n/lib/index.js'
import { DEFAULT_LOCALE } from '../apps/deapth-tui/lib/i18n/runtime.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let pass = 0
const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }

console.log('1) 默认英文 + locale 解析')
{
  check('core createI18n() defaults en', createI18n().locale === 'en')
  check('unknown locale normalizes to en', createI18n('fr-FR').locale === 'en' && createI18n('zh-CN').locale === 'zh')
  check('TUI DEFAULT_LOCALE en', DEFAULT_LOCALE === 'en')
  const dir = mkdtempSync(join(tmpdir(), 'deapth-i18n-'))
  check('loadLocale missing config → en', loadLocale(join(dir, 'nope.yaml')) === 'en')
  writeFileSync(join(dir, 'legacy.yaml'), 'i18n:\n  locale: zh\n')
  writeFileSync(join(dir, 'v2.yaml'), '_config_version: 2\nruntime:\n  i18n:\n    locale: zh\n')
  writeFileSync(join(dir, 'legacy-display.yaml'), 'display:\n  language: zh\n')
  check('loadLocale reads legacy i18n.locale', loadLocale(join(dir, 'legacy.yaml')) === 'zh')
  check('loadLocale reads v2 runtime.i18n.locale', loadLocale(join(dir, 'v2.yaml')) === 'zh')
  check('loadLocale reads legacy display.language', loadLocale(join(dir, 'legacy-display.yaml')) === 'zh')
  check('DEAPTH_LOCALE overrides config', loadLocale(join(dir, 'v2.yaml'), { DEAPTH_LOCALE: 'en' }) === 'en')
  rmSync(dir, { recursive: true, force: true })
}

console.log('2) 字典 en/zh 键集合完整借鉴')
{
  const keyRe = /^\s*'([^']+)'\s*:/gm
  const enSrc = readFileSync(join(root, 'packages/core/i18n/src/locales/en.ts'), 'utf8')
  const zhSrc = readFileSync(join(root, 'packages/core/i18n/src/locales/zh.ts'), 'utf8')
  const enKeys = new Set([...enSrc.matchAll(keyRe)].map((m) => m[1]))
  const zhKeys = new Set([...zhSrc.matchAll(keyRe)].map((m) => m[1]))
  const missingZh = [...enKeys].filter((k) => !zhKeys.has(k))
  const missingEn = [...zhKeys].filter((k) => !enKeys.has(k))
  check('zh covers all en keys', missingZh.length === 0, missingZh)
  check('en covers all zh keys', missingEn.length === 0, missingEn)
  check('new gateway/CLI keys exist in both', ['cli.cleanupDryRun', 'gw.side.process_done', 'gw.sandbox.usage'].every((k) => enKeys.has(k) && zhKeys.has(k)))
}

console.log('3) CLI 默认英文 + zh 切换')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-i18n-cli-'))
  const env = { ...process.env, DEAPTH_HOME: home, HOME: home }
  delete env.DEAPTH_LOCALE
  delete env.DEAPTH_APP
  const bin = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
  const run = (args, extra = {}) => execFileSync(process.execPath, [bin, ...args], { env: { ...env, ...extra }, encoding: 'utf8' })
  const migrated = run(['config', 'migrate'])
  check('CLI default output is English', /Configuration updated/i.test(migrated) && !/[\u4e00-\u9fff]/.test(migrated), migrated.trim())
  const loc0 = run(['locale'])
  check('CLI default locale = en', loc0.trim() === 'locale: en', loc0.trim())
  const rawCfg = readFileSync(join(home, 'config.yaml'), 'utf8')
  check('default config template locale en (runtime.i18n)', /runtime:/m.test(rawCfg) && /i18n:\n\s+locale:\s*['"]?en/.test(rawCfg))
  run(['locale', 'zh'])
  check('deapth locale zh switches + persists', run(['locale']).includes('zh') && run(['config', 'get', 'i18n.locale']).trim() === 'zh')
  check('zh message catalog used when locale zh', /已切换为|语言已切换/.test(run(['locale', 'zh'])), run(['locale', 'zh']))
  run(['locale', 'en'])
  check('deapth locale en restores English', run(['locale']).trim() === 'locale: en')
  rmSync(home, { recursive: true, force: true })
}

const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
