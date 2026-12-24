// Smoke: config v2 grouped layout / default-value templates / legacy normalization / config migrate / CLI dotted-key compatibility.
// Run: after pnpm build, `node testings/smoke-config-v2.mjs` (repo root).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, configWarnings, CONFIG_VERSION, CONFIG_GROUPS, toCanonicalConfig } from '../packages/boot/app-boot/lib/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const examplePath = join(root, 'config.example.yaml')
let pass = 0
const failures = []
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) }
}

console.log('1) config.example.yaml v2 布局 + 默认值')
{
  const raw = readFileSync(examplePath, 'utf8')
  const top = [...raw.matchAll(/^([a-z_][a-z0-9_]*):/gm)].map((m) => m[1])
  const expected = ['_config_version', ...CONFIG_GROUPS.map((g) => g.key), 'computer_use']
  check('top-level order = _config_version → model → agent → tools → security → memory → runtime → system_prompt → computer_use', JSON.stringify(top) === JSON.stringify(expected), top)
  check('_config_version: 2', /^_config_version:\s*2\s*$/m.test(raw))
  check('model defaults displayed (base_url/api_key/key_env/timeouts/retries)', /^  base_url:/m.test(raw) && /^  api_key:/m.test(raw) && /^  key_env:/m.test(raw) && /^  timeouts:/m.test(raw) && /streaming_idle_timeout_seconds:\s*120/.test(raw) && /^  retries:/m.test(raw))
  check('English-only comments (no Chinese) on model/timeouts', raw.includes('total request timeout') && raw.includes('streaming idle timeout') && !/[\u4e00-\u9fff]/.test(raw))
  check('runtime.i18n default en', /runtime:/m.test(raw) && /i18n:\n\s+locale:\s*"en"/.test(raw))
  const cfg = await loadConfig(examplePath)
  check('example normalizes: model/model + id/model timeouts → llm', cfg.model?.model === 'gpt-4o-mini' && cfg.llm?.streaming_idle_timeout_seconds === 120 && cfg.llm?.api_timeout_seconds === 300 && cfg.llm?.max_retries === 3, { model: cfg.model?.model, llm: cfg.llm })
  check('example normalizes: tools/security/memory/runtime subgroups', cfg.terminal?.timeout === 180 && cfg.browser?.auto_launch === true && cfg.approvals?.timeout === 300 && cfg.skills?.market?.providers?.skillhub?.enabled === true && cfg.logging?.retain === 14 && cfg.i18n?.locale === 'en' && typeof cfg.model_providers === 'object')
  check('example has no legacy flat top-level sections left', !/^llm:/m.test(raw) && !/^tool_output:/m.test(raw) && !/^sandbox:/m.test(raw) && !/^logging:/m.test(raw))
  check('toCanonicalConfig round-trip preserves normalized values', (() => { const c = toCanonicalConfig(cfg); const c2 = toCanonicalConfig(cfg); return c._config_version === CONFIG_VERSION && c.model?.timeouts?.streaming_idle_timeout_seconds === 120 && JSON.stringify(Object.keys(c)) === JSON.stringify(Object.keys(c2)) })())
}

console.log('2) legacy v1 兼容归一化 + config migrate')
{
  const home = mkdtempSync(join(tmpdir(), 'deapth-cfg-v2-'))
  const cfgPath = join(home, 'config.yaml')
  writeFileSync(cfgPath, `_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\nllm:\n  streaming_idle_timeout_seconds: 77\n  max_retries: 5\nterminal:\n  timeout: 42\ni18n:\n  locale: zh\nskills:\n  auto_load: [demo]\n`)
  const cfg = await loadConfig(cfgPath)
  check('legacy flat loads + warning', cfg.model?.model === 'deepseek-chat' && cfg.llm?.streaming_idle_timeout_seconds === 77 && configWarnings.some((w) => w.includes('legacy flat')), configWarnings)
  const env = { ...process.env, DEAPTH_HOME: home, HOME: home, DEAPTH_LOCALE: 'en' }
  const bin = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')
  const out = execFileSync(process.execPath, [bin, 'config', 'migrate'], { env, encoding: 'utf8' })
  check('config migrate exits + reports update', /updated|migrated/i.test(out), out.trim())
  const raw2 = readFileSync(cfgPath, 'utf8')
  check('migrated file is v2 grouped', /^_config_version:\s*2\s*$/m.test(raw2) && /^model:/m.test(raw2) && /^  timeouts:/m.test(raw2) && !/^llm:/m.test(raw2) && /^runtime:/m.test(raw2) && /^  i18n:/m.test(raw2))
  check('migrated file has backup', readdirSync(home).some((f) => f.startsWith('config.yaml.bak-')))
  const cfg2 = await loadConfig(cfgPath)
  check('migrated values preserved', cfg2.model?.model === 'deepseek-chat' && cfg2.llm?.streaming_idle_timeout_seconds === 77 && cfg2.llm?.max_retries === 5 && cfg2.terminal?.timeout === 42 && cfg2.i18n?.locale === 'zh' && cfg2.skills?.auto_load?.[0] === 'demo', cfg2)
  const got = execFileSync(process.execPath, [bin, 'config', 'get', 'i18n.locale'], { env, encoding: 'utf8' }).trim()
  check('CLI config get aliases legacy key on v2 (i18n.locale → runtime.i18n.locale)', got === 'zh', got)
  execFileSync(process.execPath, [bin, 'config', 'set', 'i18n.locale', 'en'], { env, encoding: 'utf8' })
  const raw3 = readFileSync(cfgPath, 'utf8')
  check('CLI config set writes canonical nested path', /runtime:/m.test(raw3) && /  i18n:\n\s+locale:\s*en/.test(raw3) && !/^i18n:/m.test(raw3))
  const got2 = execFileSync(process.execPath, [bin, 'config', 'get', 'i18n.locale'], { env, encoding: 'utf8' }).trim()
  check('CLI config get reads updated locale', got2 === 'en', got2)
  rmSync(home, { recursive: true, force: true })
}

const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
