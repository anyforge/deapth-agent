import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface TuiProfileInfo { name: string; base: string; home: string }

/** TUI-side profile resolution consistent with app-boot resolveDeapthHome (DEAPTH_PROFILE / active.json / isolated profile.json homeDir). */
export function resolveTuiProfile(env: NodeJS.ProcessEnv = process.env): TuiProfileInfo {
  const base = resolve(env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'))
  let name = env.DEAPTH_PROFILE?.trim() || ''
  if (!name) {
    try {
      const activeFile = join(base, 'profiles', 'active.json')
      if (existsSync(activeFile)) {
        const raw = readFileSync(activeFile, 'utf8').trim()
        if (raw.startsWith('{')) {
          const doc = JSON.parse(raw) as { profile?: unknown }
          if (typeof doc.profile === 'string' && doc.profile.trim()) name = doc.profile.trim()
        } else if (raw) name = raw
      }
    } catch { /* default */ }
  }
  if (!name || name === 'default') return { name: 'default', base, home: base }
  const recordDir = join(base, 'profiles', name)
  let home = recordDir
  try {
    const recFile = join(recordDir, 'profile.json')
    if (existsSync(recFile)) {
      const rec = JSON.parse(readFileSync(recFile, 'utf8')) as { homeDir?: unknown }
      if (typeof rec?.homeDir === 'string' && rec.homeDir.startsWith('/')) home = resolve(rec.homeDir)
    }
  } catch { /* fallback record dir */ }
  return { name, base, home }
}
