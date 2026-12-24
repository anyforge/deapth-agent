/**
 * Skill curator (`ctx.curator`): merge duplicate skills + absorbed_into semantics + category aggregation.
 * Adapted from the deterministic parts of Hermes `agent/curator.py` (not the LLM orchestration):
 *
 * - prefix clustering (`findClusters`): duplicate skills sharing a first word / domain keyword are grouped → "merge candidates".
 * - absorb (`absorb`): archive a skill into `.archive/` and record `absorbed_into=<umbrella>` (forward record).
 * - prune (`prune`): target-less archiving (stale/useless), `into=''` is an explicit prune.
 * - never hard-delete, only archive (recoverable): curator.py's hard rule "archive, never delete".
 * - restore (`restore`): restore from `.archive/`.
 *
 * Content merging (distilling content into the umbrella's SKILL.md / references/) is done by the upper-layer LLM via
 * `skill_manage` (curator.py's division of labor: the LLM does patch/create/write_file, this service only does
 * deterministic archiving + forward records, aligned with the `absorbed_into` semantics of `skill_manage action=delete`).
 */

import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { Context, Service } from '@deapth/cordis'
import { SkillsService, type SkillMeta } from '@deapth/skills'

/** A prefix cluster (a duplicate-skill merge candidate). */
export interface SkillCluster {
  /** Cluster key: shared first word / domain keyword (e.g. `pr`, `gateway`, `hermes-config`). */
  key: string
  /** Member skill qualified names (sorted). */
  members: string[]
  /** Suggested umbrella (shortest basename = broadest, heuristic, LLM-overridable). */
  suggestedUmbrella: string
  size: number
}

/** Archive record: the on-disk form of absorbed_into semantics. */
export interface AbsorptionRecord {
  /** Qualified name of the absorbed skill. */
  name: string
  /** Qualified name of the umbrella absorbing it (`''` = target-less prune). */
  into: string
  reason: string
  /** Archive time (ISO 8601). */
  archivedAt: string
  /** Original path relative to the skill root (for restore). */
  originalDir: string
  /** Directory name under `.archive/` (for restore). */
  archivedDir: string
}

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true } catch { return false }
}

/** First-word cluster key: `pr-triage-salvage` → `pr` (per curator.py's PREFIX CLUSTERS). */
function firstToken(id: string): string {
  return id.split(/[-_.]/).filter(Boolean)[0]?.toLowerCase() ?? id.toLowerCase()
}

/** Suggest umbrella: shortest basename first (shorter names are usually more "class-level"), ties by name. */
function pickUmbrella(members: string[]): string {
  return [...members].sort((a, b) => basename(a).length - basename(b).length || a.localeCompare(b))[0]
}

export class CuratorService extends Service {
  static inject = ['skills'] as const

  constructor(ctx: Context) {
    super(ctx, 'curator')
  }

  private get skills(): SkillsService {
    return this.ctx.skills
  }

  private get root(): string {
    return this.skills.root
  }

  private get archiveRoot(): string {
    return join(this.root, '.archive')
  }

  private get manifestPath(): string {
    return join(this.archiveRoot, 'absorbed.json')
  }

  /** Prefix-cluster merge candidates: `{key, members, suggestedUmbrella}`, by member count descending. */
  async findClusters(minSize = 2): Promise<SkillCluster[]> {
    const metas = await this.skills.listMeta()
    const groups = new Map<string, string[]>()
    for (const m of metas) {
      const key = firstToken(m.id)
      const arr = groups.get(key) ?? []
      arr.push(m.name)
      groups.set(key, arr)
    }
    const clusters: SkillCluster[] = []
    for (const [key, members] of groups) {
      if (members.length < minSize) continue
      const sorted = members.sort()
      clusters.push({ key, members: sorted, suggestedUmbrella: pickUmbrella(sorted), size: sorted.length })
    }
    return clusters.sort((a, b) => b.size - a.size || a.key.localeCompare(b.key))
  }

  /** Merge: archive `name` and record `absorbed_into=<into>` (the umbrella must already exist, per curator.py's hard rule). */
  async absorb(name: string, into: string, reason = ''): Promise<AbsorptionRecord> {
    const src = await this.skills.resolve(name)
    if (!src) throw new Error(`Skill '${name}' not found.`)
    if (into === src.name || into === src.id) {
      throw new Error(`absorbed_into='${into}' cannot equal the skill being absorbed.`)
    }
    const target = await this.skills.resolve(into)
    if (!target) throw new Error(`absorbed_into='${into}' does not exist. Create or patch the umbrella skill first.`)
    return this.archive(src, target.name, reason)
  }

  /** Target-less archiving (stale/useless), `into=''` is an explicit prune (per curator.py's prunings). */
  async prune(name: string, reason = ''): Promise<AbsorptionRecord> {
    const src = await this.skills.resolve(name)
    if (!src) throw new Error(`Skill '${name}' not found.`)
    return this.archive(src, '', reason)
  }

  /** Query where a skill was absorbed into (the read side of `absorbed_into` semantics), returns `null` with no record. */
  async absorbedInto(name: string): Promise<AbsorptionRecord | null> {
    const manifest = await this.loadManifest()
    const norm = name.replace(/\\/g, '/')
    if (manifest[norm]) return manifest[norm]
    const id = basename(norm)
    for (const rec of Object.values(manifest)) if (basename(rec.name) === id) return rec
    return null
  }

  /** List all archive records (sorted by name). */
  async listArchived(): Promise<AbsorptionRecord[]> {
    return Object.values(await this.loadManifest()).sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Restore an archived skill: move it back from `.archive/` to `originalDir`, returning the deleted record on success. */
  async restore(name: string): Promise<AbsorptionRecord | null> {
    const manifest = await this.loadManifest()
    const norm = name.replace(/\\/g, '/')
    let rec: AbsorptionRecord | undefined = manifest[norm]
    if (!rec) {
      const id = basename(norm)
      for (const r of Object.values(manifest)) if (basename(r.name) === id) { rec = r; break }
    }
    if (rec) {
      const from = join(this.archiveRoot, rec.archivedDir)
      const to = join(this.root, rec.originalDir)
      if (!(await exists(from))) {
        throw new Error(`Archived skill '${rec.name}' not found under .archive (expected '${rec.archivedDir}').`)
      }
      await mkdir(dirname(to), { recursive: true })
      await rename(from, to)
      delete manifest[rec.name]
      await this.saveManifest(manifest)
      return rec
    }
    // no-record fallback: guess the archive dir name from the qualified name.
    const guessed = norm.replace(/[/\\]/g, '__')
    const from = join(this.archiveRoot, guessed)
    if (await exists(from)) {
      const to = join(this.root, norm)
      await mkdir(dirname(to), { recursive: true })
      await rename(from, to)
      return { name: norm, into: '', reason: '', archivedAt: '', originalDir: norm, archivedDir: guessed }
    }
    return null
  }

  /** Archive core: move the directory into `.archive/` + persist the absorbed_into record (atomic JSON write). */
  private async archive(meta: SkillMeta, into: string, reason: string): Promise<AbsorptionRecord> {
    await mkdir(this.archiveRoot, { recursive: true })
    const manifest = await this.loadManifest()
    const originalDir = relative(this.root, meta.dir) || meta.id
    const base = meta.name.replace(/[/\\]/g, '__')
    let archivedDir = base
    let n = 2
    while (await exists(join(this.archiveRoot, archivedDir))) archivedDir = `${base}-${n++}`
    await rename(meta.dir, join(this.archiveRoot, archivedDir))
    const record: AbsorptionRecord = {
      name: meta.name,
      into,
      reason,
      archivedAt: new Date().toISOString(),
      originalDir,
      archivedDir,
    }
    manifest[meta.name] = record
    await this.saveManifest(manifest)
    return record
  }

  private async loadManifest(): Promise<Record<string, AbsorptionRecord>> {
    try {
      const data = JSON.parse(await readFile(this.manifestPath, 'utf8'))
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    } catch {
      return {}
    }
  }

  /** Atomic write: write `.tmp` first then rename (per curator.py `atomic_json_write`). */
  private async saveManifest(manifest: Record<string, AbsorptionRecord>): Promise<void> {
    await mkdir(this.archiveRoot, { recursive: true })
    const tmp = `${this.manifestPath}.tmp`
    await writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await rename(tmp, this.manifestPath)
  }
}

export default CuratorService

declare module '@deapth/cordis' {
  interface Context {
    curator: CuratorService
  }
}
