import { Context } from '@deapth/cordis'
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'
import { createAppLogger, normalizeAppName } from '@deapth/shared/logging'
import { Loader } from '@deapth/cordis-plugin-loader'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveDeapthHome, resolveDeapthProfileId, resolveProfileBase, assertProfileReady, ensureDeapthHomeDirs, loadEnvFile, syncBuiltinSkills } from './home.ts'
export { resolveDeapthHome, resolveDeapthProfileId, resolveProfileBase, resolveProfileHome, readProfileRecord, assertProfileReady, validateProfileName, PROFILE_NAME_RE, ensureDeapthHomeDirs, loadEnvFile, syncBuiltinSkills, activeProfilePath, readActiveProfile, writeActiveProfile } from './home.ts'
import { configWarnings, loadConfig, translateConfigToPlugins } from './config.ts'
export { normalizeConfigShape, toCanonicalConfig, CONFIG_VERSION, CONFIG_GROUPS } from './config-schema.ts'
export { configWarnings, loadConfig } from './config.ts'

/** deapth install root (repo root, for resolving bundled assets). */
const deapthPath = fileURLToPath(new URL('../../../../', import.meta.url))

export interface BootOptions {
  /** Override the config.yaml path; default `~/.deapth/config.yaml`. */
  configPath?: string
  /** A preset hook the host inserts before the plugin graph is mounted (adapted from a similar implementation's boot `prepare`). */
  prepare?: (ctx: Context) => Promise<void> | void
}

/**
 * Kernel boot entry. Adapted from a similar implementation's `packages/boot/app-boot` boot() sequence:
 * `new Context()` → provide paths → `plugin(Loader)` → thin translation layer mounts the plugin graph → `loader.await()`.
 */
export async function boot(options: BootOptions = {}): Promise<Context> {
  const base = resolveProfileBase()
  const home = resolveDeapthHome()
  const profileId = resolveDeapthProfileId()
  // startup check: a named profile must already exist (never auto-created), otherwise an explicit error + creation hint
  assertProfileReady(home, profileId, base)
  process.env.DEAPTH_HOME = home
  ensureDeapthHomeDirs(home)
  loadEnvFile(home)
  syncBuiltinSkills(home)
  const configPath = options.configPath ?? join(home, 'config.yaml')
  const config = await loadConfig(configPath)

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(dirname(configPath)).href + '/'
  ctx.provide('deapthHomePath', home)
  ctx.provide('deapthProfileId', profileId)
  ctx.provide('deapthPath', deapthPath)

  // diagnostic logs to disk: unified app logs (logs/deapth-<app>.log, JSON Lines + rotation + redact; see @deapth/shared/logging).
  // configured from config.yaml runtime.logging (config.logging after normalize).{level,dir,frequency,max_size,retain}; overridable via DEAPTH_LOG_LEVEL.
  let appLog: ReturnType<typeof createAppLogger> | undefined
  try {
    const lg = (config as unknown as { logging?: { level?: string; dir?: string; frequency?: string; max_size?: string; max_size_mb?: number; retain?: number; backup_count?: number } }).logging ?? {}
    const logsDir = lg.dir?.trim() || join(home, 'logs')
    const levelName = String(process.env.DEAPTH_LOG_LEVEL ?? lg.level ?? 'info').toLowerCase()
    const appName = normalizeAppName(process.env.DEAPTH_APP?.trim() || 'deapth-cli')
    const maxSize = lg.max_size ?? (lg.max_size_mb !== undefined ? `${Number(lg.max_size_mb)}m` : undefined)
    const retain = Math.max(1, Math.min(200, Number(lg.retain ?? lg.backup_count ?? 14)))
    appLog = createAppLogger({ app: appName, home, dir: logsDir, level: levelName, ...(maxSize ? { maxSize } : {}), retain })
    appLog.info('app.start', { component: 'boot', profile: profileId, config: basename(configPath), home })
    const cordisLevel = levelName === 'debug' || levelName === 'trace' ? 3 : levelName === 'warn' ? 1 : levelName === 'error' ? 0 : 2
    ctx.logger.exporter({
      colors: false,
      levels: { default: cordisLevel },
      export: (message) => {
        try {
          const level = message.type === 'error' ? 'error' : message.type === 'warn' ? 'warn' : message.type === 'debug' ? 'debug' : 'info'
          const err = message.args.find((a) => a instanceof Error) as Error | undefined
          const text = message.args.filter((a) => !(a instanceof Error)).map((a) => typeof a === 'string' ? a : String(a)).join(' ')
          appLog![level](text.slice(0, 20000), { component: String(message.name ?? 'core'), sn: message.sn }, err)
        } catch { /* a logging failure never blocks startup */ }
      },
    })
  } catch { /* ignore logging setup failure */ }

  await ctx.plugin(Loader)
  await options.prepare?.(ctx)

  // thin translation layer: config.yaml → cordis plugin graph
  for (const [plugin, pluginConfig] of translateConfigToPlugins(config, home, profileId, base)) {
    await ctx.plugin(plugin, pluginConfig)
  }

  await ctx.loader.await()
  try {
    const termCfg = (config as unknown as { terminal?: { backend?: string; docker_image?: string; docker_network?: string; ssh_host?: string; ssh_user?: string; ssh_port?: number; ssh_remote_dir?: string } }).terminal
    if (termCfg?.backend === 'docker' && termCfg.docker_image) {
      const { registerDockerTerminalBackend } = await import('@deapth/execution-shell')
      registerDockerTerminalBackend({ image: termCfg.docker_image, ...(termCfg.docker_network ? { network: termCfg.docker_network } : {}) })
    } else if (termCfg?.backend === 'ssh' && termCfg.ssh_host) {
      const { registerSshTerminalBackend } = await import('@deapth/execution-shell')
      registerSshTerminalBackend({ host: termCfg.ssh_host, ...(termCfg.ssh_user ? { user: termCfg.ssh_user } : {}), ...(termCfg.ssh_port ? { port: termCfg.ssh_port } : {}), ...(termCfg.ssh_remote_dir ? { remoteDir: termCfg.ssh_remote_dir } : {}) })
    }
  } catch { /* terminal backend selection best effort */ }
  try {
    if (config.skills?.project_discovery !== false) {
      // project-local trusted skill roots (deapth skills trust <path> writes states/skills-trust.json)
      const trustFile = join(home, 'states', 'skills-trust.json')
      if (existsSync(trustFile)) {
        const doc = JSON.parse(readFileSync(trustFile, 'utf8')) as { trusted?: Array<{ path?: string }> }
        for (const item of doc.trusted ?? []) {
          const dir = typeof item?.path === 'string' ? resolve(item.path) : ''
          if (dir && existsSync(dir)) { try { (ctx.skills as unknown as { registerLocalSkillRoot?: (d: string) => unknown }).registerLocalSkillRoot?.(dir) } catch { /* ignore */ } }
        }
      }
    }
  } catch { /* trust registry best effort */ }
  try {
    if (configWarnings.length) appLog?.warn('config.normalization', { component: 'boot', warnings: configWarnings })
    appLog?.info('app.boot_complete', { component: 'boot', home, config: basename(configPath), warnings: configWarnings.length })
    ctx.logger?.info?.('deapth boot complete home=%s config=%s', home, configPath)
  } catch { /* ignore */ }
  return ctx
}
