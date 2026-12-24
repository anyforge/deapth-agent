// Smoke: Profile template export/import (strip/version/rollback) + enterprise isolated profile (isolated independent data root) +
// cross-profile shared model credential pool (explicit mutual opt-in / audit / provider match / never persisted).
// Run: after pnpm build, `node testings/smoke-profile-sharing.mjs`
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const cli = join(root, 'apps', 'deapth-cli', 'bin', 'deapth.mjs')

let pass = 0, fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`) }
}

const home = mkdtempSync(join(root, '.apx-pf-home-'))
const isoParent = mkdtempSync(join(root, '.apx-pf-iso-'))
const isoHomeFake = mkdtempSync(join(root, '.apx-pf-fakehome-'))
const baseEnv = { ...process.env }
delete baseEnv.DEAPTH_HOME; delete baseEnv.DEAPTH_PROFILE; delete baseEnv.DEAPTH_WORKSPACE; delete baseEnv.DEAPTH_YOLO_MODE
const env = (extra = {}) => ({ ...baseEnv, DEAPTH_HOME: home, ...extra })
const runCli = (args, opts = {}) => spawnSync(process.execPath, [cli, ...args], { env: opts.env ?? env(), encoding: 'utf8', timeout: 60000, cwd: opts.cwd ?? root })

// ---- base config (with various sensitive fields for strip verification) ----
writeFileSync(join(home, 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  base_url: http://127.0.0.1:9/v1
  api_key: SECRET_DEFAULT_MODEL_KEY
model_providers:
  otherp:
    base_url: http://127.0.0.1:9/v1
    api_key: SECRET_PROVIDER_KEY
credentials:
  share_with: [someone]
platforms:
  feishu:
    extra:
      home_channel: test-only
channels:
  enabled: true
gateway:
  host: 127.0.0.1
cron:
  tick_interval_seconds: 3600
`)
writeFileSync(join(home, '.env'), 'SECRET_ENV_FILE_VALUE=1\n')
mkdirSync(join(home, 'memories'), { recursive: true })
writeFileSync(join(home, 'memories', 'MEMORY.md'), 'SECRET_MEMORY_MARKER')
mkdirSync(join(home, 'sessions', 'local-old-sess'), { recursive: true })
writeFileSync(join(home, 'sessions', 'local-old-sess', 'header.json'), JSON.stringify({ version: 1, id: 'local-old-sess', createdAt: 1, isSeeded: false, workspaceId: 'default', profileId: 'default' }))

console.log('1) Profile 模板 export（skeleton-only + strip）')
let exported = ''
{
  let r = runCli(['profile', 'create', 'src', '--clone-from', 'default'])
  check('create src profile', r.status === 0, r.stderr)
  // add skill/persona/mcp(with secrets)/cron/memories/sessions to src to verify export scope
  mkdirSync(join(home, 'profiles', 'src', 'skills', 'myskill'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'src', 'skills', 'myskill', 'SKILL.md'), '---\nname: myskill\n---\nSKILL')
  writeFileSync(join(home, 'profiles', 'src', 'persona', 'persona.md'), '# Deapth Persona\n## Identity\n- SOUL-SRC')
  writeFileSync(join(home, 'profiles', 'src', 'mcp', 'servers.json'), JSON.stringify({ s1: { command: 'node', args: ['x'], env: { API_TOKEN: 'SECRET_MCP_TOKEN', PATH: '/usr/bin' }, headers: { Authorization: 'Bearer SECRET_HDR' }, api_key: 'SECRET_MCP_KEY' } }, null, 2))
  mkdirSync(join(home, 'profiles', 'src', 'cron'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'src', 'cron', 'jobs.json'), JSON.stringify([{ id: 'j1', name: 'job1', schedule: '0 9 * * *', prompt: 'hi' }]))
  mkdirSync(join(home, 'profiles', 'src', 'memories'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'src', 'memories', 'MEMORY.md'), 'SECRET_SRC_MEMORY')
  writeFileSync(join(home, 'profiles', 'src', '.env'), 'SECRET_SRC_ENV=1\n')
  // src config contains channel/model credentials
  writeFileSync(join(home, 'profiles', 'src', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: m
  base_url: http://127.0.0.1:9/v1
  api_key: SECRET_SRC_MODEL_KEY
  shared_credentials_from: [team]
credentials:
  share_with: [team]
platforms:
  feishu:
    extra:
      app_secret: SECRET_SRC_FEISHU
`)
  exported = join(home, 'src-template.zip')
  r = runCli(['profile', 'export', 'src', exported])
  check('profile export succeeds', r.status === 0 && existsSync(exported), r.stderr)
  const list = spawnSync('unzip', ['-Z1', exported], { encoding: 'utf8' }).stdout.split(/\r?\n/).filter(Boolean)
  check('export contains manifest + skeleton dirs', list.includes('deapth-profile.json') && list.includes('config.yaml') && list.some((x) => x.startsWith('persona/')) && list.some((x) => x.startsWith('skills/myskill/')) && list.includes('mcp/servers.json') && list.includes('cron/jobs.json'), list)
  check('export excludes .env/sessions/memories/workspaces/gateway', !list.some((x) => /(^|\/)(\.env|sessions|memories|workspace|workspaces\.json|gateway)(\/|$)/.test(x)), list)
  const extract = mkdtempSync(join(tmpdir(), 'deapth-pf-x-'))
  spawnSync('unzip', ['-o', '-q', exported, '-d', extract], { encoding: 'utf8' })
  const manifest = JSON.parse(readFileSync(join(extract, 'deapth-profile.json'), 'utf8'))
  check('manifest has format/version/name', manifest.format === 'deapth-profile-template' && manifest.version === 1 && manifest.name === 'src', manifest)
  const cfgText = readFileSync(join(extract, 'config.yaml'), 'utf8')
  check('exported config strips channels/platforms/gateway/credentials', !cfgText.includes('platforms:') && !cfgText.includes('channels:') && !cfgText.includes('gateway:') && !cfgText.includes('share_with') && !cfgText.includes('shared_credentials_from'), cfgText)
  check('exported config strips model credentials', !cfgText.includes('SECRET_SRC_MODEL_KEY') && !cfgText.includes('SECRET_DEFAULT_MODEL_KEY'), cfgText)
  const mcpText = readFileSync(join(extract, 'mcp', 'servers.json'), 'utf8')
  check('exported mcp strips env secrets/headers/api_key', !mcpText.includes('SECRET_MCP_TOKEN') && !mcpText.includes('SECRET_HDR') && !mcpText.includes('SECRET_MCP_KEY') && mcpText.includes('API_TOKEN'), mcpText)
  check('archive contains no secret markers anywhere', !spawnSync('grep', ['-r', 'SECRET_', extract], { encoding: 'utf8' }).stdout, spawnSync('grep', ['-r', 'SECRET_', extract], { encoding: 'utf8' }).stdout)
  rmSync(extract, { recursive: true, force: true })
}

console.log('2) Profile 模板 import（校验/回滚/strip 非法拒绝）')
{
  let r = runCli(['profile', 'import', 'imported', exported])
  check('profile import succeeds', r.status === 0, r.stderr)
  const dst = join(home, 'profiles', 'imported')
  check('imported profile has skeleton + template content', existsSync(join(dst, 'sessions')) && existsSync(join(dst, 'workspace', 'default', 'artifacts')) && existsSync(join(dst, 'persona', 'persona.md')) && readFileSync(join(dst, 'persona', 'persona.md'), 'utf8').includes('SOUL-SRC') && existsSync(join(dst, 'skills', 'myskill', 'SKILL.md')) && existsSync(join(dst, 'cron', 'jobs.json')) && existsSync(join(dst, 'config.yaml')), r.stdout + r.stderr)
  check('imported profile has no secrets/memories/sessions/.env', !existsSync(join(dst, '.env')) && !existsSync(join(dst, 'memories', 'MEMORY.md')) && !readFileSync(join(dst, 'config.yaml'), 'utf8').includes('SECRET'))

  r = runCli(['profile', 'import', 'imported', exported])
  check('import existing profile fails (no overwrite)', r.status === 1 && (r.stderr + r.stdout).includes('already exists'))

  // construct invalid archives: missing manifest / unsupported version / contains memories / contains channel credentials
  const mkArchive = (name, files) => {
    const dir = mkdtempSync(join(tmpdir(), 'deapth-pf-bad-'))
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), content)
    }
    const out = join(home, `${name}.zip`)
    const z = spawnSync('zip', ['-r', '-q', out, '.'], { cwd: dir, encoding: 'utf8' })
    assert.equal(z.status, 0, z.stderr)
    rmSync(dir, { recursive: true, force: true })
    return out
  }
  const noManifest = mkArchive('no-manifest', { 'config.yaml': '_config_version: 1\n' })
  r = runCli(['profile', 'import', 'bad1', noManifest])
  check('import rejects archive without manifest', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_ARCHIVE_INVALID') && !existsSync(join(home, 'profiles', 'bad1')))

  const badVer = mkArchive('bad-ver', { 'deapth-profile.json': JSON.stringify({ format: 'deapth-profile-template', version: 2, name: 'x' }), 'config.yaml': '_config_version: 1\n' })
  r = runCli(['profile', 'import', 'bad2', badVer])
  check('import rejects unsupported manifest version', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_ARCHIVE_VERSION_UNSUPPORTED'), r.stderr + r.stdout)

  const withMem = mkArchive('with-memories', { 'deapth-profile.json': JSON.stringify({ format: 'deapth-profile-template', version: 1, name: 'x' }), 'config.yaml': '_config_version: 1\n', 'memories/MEMORY.md': 'leak' })
  r = runCli(['profile', 'import', 'bad3', withMem])
  check('import rejects archive with memories/forbidden paths', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_ARCHIVE_FORBIDDEN') && !existsSync(join(home, 'profiles', 'bad3')))

  const withChannel = mkArchive('with-channel', { 'deapth-profile.json': JSON.stringify({ format: 'deapth-profile-template', version: 1, name: 'x' }), 'config.yaml': '_config_version: 1\nplatforms:\n  feishu:\n    extra:\n      app_secret: secret\n' })
  r = runCli(['profile', 'import', 'bad4', withChannel])
  check('import rejects config with channel credentials (strip scan)', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_ARCHIVE_INSECURE') && !existsSync(join(home, 'profiles', 'bad4')), r.stderr + r.stdout)

  const withModelKey = mkArchive('with-model-key', { 'deapth-profile.json': JSON.stringify({ format: 'deapth-profile-template', version: 1, name: 'x' }), 'config.yaml': '_config_version: 1\nmodel:\n  api_key: leaked-key\n' })
  r = runCli(['profile', 'import', 'bad5', withModelKey])
  check('import rejects config with model api_key', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_ARCHIVE_INSECURE') && !existsSync(join(home, 'profiles', 'bad5')))

  // after import, can boot/list workspace normally
  r = runCli(['--profile', 'imported', 'workspace', 'list', '--json'])
  check('imported profile boots and lists default workspace', r.status === 0 && r.stdout.includes('"defaultWorkspaceId": "default"'), r.stdout + r.stderr)
}

console.log('3) 企业隔离 profile（isolated 独立数据根）')
const isoRoot = join(isoParent, 'corp')
let corp = 'corp'
{
  let r = runCli(['profile', 'create', 'corp', '--isolated', '--isolated-root', isoRoot, '--clone-from', 'default'])
  check('create isolated profile succeeds', r.status === 0 && existsSync(join(home, 'profiles', 'corp', 'profile.json')) && existsSync(join(isoRoot, 'workspace', 'default', 'artifacts')), r.stdout + r.stderr)
  const rec = JSON.parse(readFileSync(join(home, 'profiles', 'corp', 'profile.json'), 'utf8'))
  check('isolated record points to custom data root', rec.version === 1 && rec.isolated === true && rec.homeDir === isoRoot, rec)
  check('record dir only holds profile.json (data not duplicated)', readdirSync(join(home, 'profiles', 'corp')).sort().join(',') === 'profile.json', readdirSync(join(home, 'profiles', 'corp')))
  const corpCfg = readFileSync(join(isoRoot, 'config.yaml'), 'utf8')
  check('clone into isolated root strips channel/model keys', !corpCfg.includes('SECRET_DEFAULT_MODEL_KEY') && !corpCfg.includes('platforms:'), corpCfg)

  r = runCli(['profile', 'show', 'corp'])
  check('show reports isolated data root + record', r.status === 0 && r.stdout.includes(isoRoot) && r.stdout.includes('isolated: yes') && r.stdout.includes('profile.json'), r.stdout)
  r = runCli(['profile', 'list'])
  check('list marks isolated profile', r.status === 0 && r.stdout.includes('corp') && r.stdout.includes('isolated'), r.stdout)

  r = runCli(['--profile', 'corp', 'workspace', 'list', '--json'])
  let wsJson = null
  try { wsJson = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('--profile corp uses isolated data root', r.status === 0 && wsJson?.workspaces?.[0]?.workspaceDir?.startsWith(isoRoot), r.stdout)

  // isolated root must be outside base
  r = runCli(['profile', 'create', 'badiso', '--isolated', '--isolated-root', join(home, 'inside-base')])
  check('isolated root inside base rejected', r.status === 1 && (r.stderr + r.stdout).includes('ISOLATED_ROOT_INVALID') && !existsSync(join(home, 'profiles', 'badiso')))
  // non-empty isolated root rejected
  const nonEmpty = join(isoParent, 'nonempty'); mkdirSync(nonEmpty, { recursive: true }); writeFileSync(join(nonEmpty, 'file.txt'), 'x')
  r = runCli(['profile', 'create', 'badiso2', '--isolated', '--isolated-root', nonEmpty])
  check('non-empty isolated root rejected', r.status === 1 && (r.stderr + r.stdout).includes('ISOLATED_ROOT_NOT_EMPTY') && !existsSync(join(home, 'profiles', 'badiso2')))
  // default isolated root at homedir/.deapth-isolated/<name>
  r = runCli(['profile', 'create', 'defiso', '--isolated'], { env: env({ HOME: isoHomeFake }) })
  const defRoot = join(isoHomeFake, '.deapth-isolated', 'defiso')
  check('default isolated root = ~/.deapth-isolated/<name>', r.status === 0 && existsSync(defRoot) && JSON.parse(readFileSync(join(home, 'profiles', 'defiso', 'profile.json'), 'utf8')).homeDir === defRoot, r.stdout + r.stderr)

  // delete protection: busy / requires --yes / safe deletion of record+root
  mkdirSync(join(isoRoot, 'gateway'), { recursive: true })
  writeFileSync(join(isoRoot, 'gateway', 'gateway.lock'), `${process.pid}\ndefault\n`)
  r = runCli(['profile', 'delete', 'corp', '--yes'])
  check('isolated delete refuses busy gateway pid', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_BUSY') && existsSync(isoRoot), r.stderr)
  rmSync(join(isoRoot, 'gateway', 'gateway.lock'), { force: true })
  r = runCli(['profile', 'delete', 'corp'])
  check('delete non-TTY requires --yes', r.status === 1 && (r.stderr + r.stdout).includes('confirmation required') && existsSync(isoRoot), r.stderr + r.stdout)
  r = runCli(['profile', 'delete', 'corp', '--yes'])
  check('isolated delete removes data root + record dir', r.status === 0 && !existsSync(isoRoot) && !existsSync(join(home, 'profiles', 'corp')), r.stderr)
  corp = ''

  // missing data root / corrupted record
  r = runCli(['profile', 'create', 'ghostiso', '--isolated', '--isolated-root', join(isoParent, 'ghost')])
  check('create ghostiso', r.status === 0)
  rmSync(join(isoParent, 'ghost'), { recursive: true, force: true })
  r = runCli(['--profile', 'ghostiso', 'workspace', 'list'])
  check('missing isolated data root errors PROFILE_HOME_MISSING', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_HOME_MISSING'), r.stderr + r.stdout)
  let doc = null
  r = runCli(['doctor', '--json'])
  try { doc = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('doctor flags missing isolated data root', doc && doc.checks.some((c) => c.name === 'profiles' && c.ok === false && String(c.detail).includes('ghostiso')), r.stdout)
  writeFileSync(join(home, 'profiles', 'ghostiso', 'profile.json'), '{ broken')
  r = runCli(['--profile', 'ghostiso', 'workspace', 'list'])
  check('corrupt profile record errors PROFILE_RECORD_INVALID', r.status === 1 && (r.stderr + r.stdout).includes('PROFILE_RECORD_INVALID'), r.stderr + r.stdout)
  runCli(['profile', 'delete', 'ghostiso', '--yes'])
}

console.log('4) 跨 profile 共享模型凭据池（显式 opt-in + 审计 + 隔离）')
{
  // team: source profile; use two model.api_keys + another in .env key_env (verify key_env reading)
  let r = runCli(['profile', 'create', 'team'])
  check('create team', r.status === 0)
  writeFileSync(join(home, 'profiles', 'team', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  base_url: http://127.0.0.1:9/v1
  api_keys: [SECRET_TEAM_KEY_A, SECRET_TEAM_KEY_B]
credentials:
  share_with: [consumer]
`)
  r = runCli(['profile', 'create', 'consumer'])
  check('create consumer', r.status === 0)
  writeFileSync(join(home, 'profiles', 'consumer', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  base_url: http://127.0.0.1:9/v1
  api_key: OWN_CONSUMER_KEY
  shared_credentials_from: [team]
`)
  const bootProbe = (profile, provider = 'testp') => {
    const code = `import { boot } from ${JSON.stringify(join(root, 'packages/boot/app-boot/lib/index.js'))};
const ctx = await boot();
const a = ctx.llm.adapter(${JSON.stringify(provider)});
console.log(JSON.stringify({ providers: ctx.llm.providers(), size: a && 'size' in a ? a.size : (a ? 1 : 0) }));
await ctx.fiber.dispose();`
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: env({ DEAPTH_PROFILE: profile }), encoding: 'utf8', timeout: 30000, cwd: root })
    const line = (res.stdout || '').split('\n').reverse().find((l) => l.trim().startsWith('{'))
    return { res, json: line ? JSON.parse(line) : null }
  }
  let probe = bootProbe('consumer')
  check('consumer boots with own+shared credentials pooled', probe.res.status === 0 && probe.json?.providers?.includes('testp') && probe.json?.size === 3, probe.res.stderr + probe.res.stdout)
  const consumerAudit = join(home, 'profiles', 'consumer', 'logs', 'credential-audit.log')
  const teamAudit = join(home, 'profiles', 'team', 'logs', 'credential-audit.log')
  check('consumer audit records borrow from team', existsSync(consumerAudit) && readFileSync(consumerAudit, 'utf8').includes('"action":"borrow"') && readFileSync(consumerAudit, 'utf8').includes('"source":"team"') && readFileSync(consumerAudit, 'utf8').includes('"keyCount":2'), readFileSync(consumerAudit, 'utf8'))
  check('source audit records shared_to consumer', existsSync(teamAudit) && readFileSync(teamAudit, 'utf8').includes('"action":"shared_to"') && readFileSync(teamAudit, 'utf8').includes('"consumer":"consumer"'), existsSync(teamAudit) ? readFileSync(teamAudit, 'utf8') : '(missing)')
  check('audit logs never contain key values', !readFileSync(consumerAudit, 'utf8').includes('SECRET_TEAM_KEY') && !readFileSync(teamAudit, 'utf8').includes('SECRET_TEAM_KEY'), readFileSync(consumerAudit, 'utf8'))
  const consumerCfgAfter = readFileSync(join(home, 'profiles', 'consumer', 'config.yaml'), 'utf8')
  check('borrowed credentials not written into consumer config', !consumerCfgAfter.includes('SECRET_TEAM_KEY') && consumerCfgAfter.includes('OWN_CONSUMER_KEY'))

  // unauthorized consumer: source share_with does not include snooper → denied, no key
  runCli(['profile', 'create', 'snooper'])
  writeFileSync(join(home, 'profiles', 'snooper', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  shared_credentials_from: [team]
`)
  probe = bootProbe('snooper')
  check('unauthorized consumer gets no credentials', probe.res.status === 0 && probe.json?.size === 0, probe.res.stderr + probe.res.stdout)
  const snoopAudit = join(home, 'profiles', 'snooper', 'logs', 'credential-audit.log')
  check('denied borrow audited in consumer log', existsSync(snoopAudit) && readFileSync(snoopAudit, 'utf8').includes('"action":"denied"') && readFileSync(snoopAudit, 'utf8').includes('"source":"team"'), readFileSync(snoopAudit, 'utf8'))
  check('source not shared with snooper (audit has no snooper shared_to)', !readFileSync(teamAudit, 'utf8').includes('"consumer":"snooper"'))

  // key_env read from source .env + wildcard authorization
  runCli(['profile', 'create', 'team2'])
  writeFileSync(join(home, 'profiles', 'team2', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  base_url: http://127.0.0.1:9/v1
  key_env: TEAM2_KEY_ENV
credentials:
  share_with: ["*"]
`)
  writeFileSync(join(home, 'profiles', 'team2', '.env'), 'TEAM2_KEY_ENV=SECRET_TEAM2_ENV_KEY\n')
  runCli(['profile', 'create', 'consumer2'])
  writeFileSync(join(home, 'profiles', 'consumer2', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  shared_credentials_from: [team2]
`)
  probe = bootProbe('consumer2')
  check('share_with=* + key_env from source .env works', probe.res.status === 0 && probe.json?.providers?.includes('testp') && probe.json?.size === 1, probe.res.stderr + probe.res.stdout)
  check('key_env value not leaked to audit/config', !readFileSync(join(home, 'profiles', 'consumer2', 'logs', 'credential-audit.log'), 'utf8').includes('SECRET_TEAM2_ENV_KEY') && !readFileSync(join(home, 'profiles', 'consumer2', 'config.yaml'), 'utf8').includes('SECRET_TEAM2_ENV_KEY'))

  // provider mismatch: do not borrow and audit provider_mismatch
  runCli(['profile', 'create', 'team3'])
  writeFileSync(join(home, 'profiles', 'team3', 'config.yaml'), `_config_version: 1
model:
  provider: otherp
  model: x
  base_url: http://127.0.0.1:9/v1
  api_key: SECRET_OTHER_PROVIDER_KEY
credentials:
  share_with: [consumer3]
`)
  runCli(['profile', 'create', 'consumer3'])
  writeFileSync(join(home, 'profiles', 'consumer3', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: test-model
  shared_credentials_from: [team3]
`)
  probe = bootProbe('consumer3')
  check('provider mismatch does not borrow credentials', probe.res.status === 0 && probe.json?.size === 0, probe.res.stderr + probe.res.stdout)
  check('provider mismatch audited', readFileSync(join(home, 'profiles', 'consumer3', 'logs', 'credential-audit.log'), 'utf8').includes('"action":"provider_mismatch"'))
  // missing source profile
  writeFileSync(join(home, 'profiles', 'consumer3', 'config.yaml'), `_config_version: 1
model:
  provider: testp
  model: t
  shared_credentials_from: [missingone]
`)
  probe = bootProbe('consumer3')
  check('missing source audited not_found', probe.res.status === 0 && readFileSync(join(home, 'profiles', 'consumer3', 'logs', 'credential-audit.log'), 'utf8').includes('"action":"not_found"') && readFileSync(join(home, 'profiles', 'consumer3', 'logs', 'credential-audit.log'), 'utf8').includes('"source":"missingone"'))
}

rmSync(home, { recursive: true, force: true })
rmSync(isoParent, { recursive: true, force: true })
rmSync(isoHomeFake, { recursive: true, force: true })
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
