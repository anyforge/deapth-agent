/**
 * Project-level memory file (adapted from Codex's AGENTS.md, compatible with Claude Code's CLAUDE.md):
 * place `AGENTS.md` / `CLAUDE.md` in the project dir (or an ancestor), injected into context with the session,
 * with CRUD (read / add / patch / remove) supported via the memory tool `target: 'project'`.
 *
 * Conventions:
 * - discovery order: walk upward from the session cwd, taking the first existing doc at each level (AGENTS.md > CLAUDE.md);
 * - write target: the nearest existing doc in cwd or an ancestor; if none → create `AGENTS.md` in cwd;
 * - add writes the entry as a `- text` list item under the `## Memory` section (appended/created when missing).
 */

import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { withFileLock } from '@deapth/shared/file-lock'
import { dirname, join, resolve } from 'node:path'

export const PROJECT_DOC_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const

export interface ProjectDoc {
  path: string
  dir: string
  name: string
  content: string
}

export interface ProjectMemoryResult {
  ok: boolean
  path?: string
  message: string
  content?: string
}

/** Collect project docs upward from cwd (root→leaf order, one doc per name per level — the first existing). */
export async function discoverProjectDocs(cwd: string, maxDepth = 8): Promise<ProjectDoc[]> {
  const base = resolve(cwd || process.cwd())
  const chain: string[] = []
  let dir = base
  for (let i = 0; i < maxDepth; i++) {
    chain.unshift(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const docs: ProjectDoc[] = []
  for (const d of chain) {
    for (const name of PROJECT_DOC_NAMES) {
      const p = join(d, name)
      try {
        const content = await readFile(p, 'utf8')
        if (content.trim()) {
          docs.push({ path: p, dir: d, name, content })
          break
        }
      } catch {
        /* not present */
      }
    }
  }
  return docs
}

/** Find a writable project-memory file: the nearest existing doc; none → create AGENTS.md in cwd. */
export async function resolveProjectMemoryFile(cwd: string): Promise<{ path: string; exists: boolean }> {
  const base = resolve(cwd || process.cwd())
  let dir = base
  for (let i = 0; i < 8; i++) {
    for (const name of PROJECT_DOC_NAMES) {
      const p = join(dir, name)
      try {
        await access(p)
        return { path: p, exists: true }
      } catch {
        /* keep looking */
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { path: join(base, 'AGENTS.md'), exists: false }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`
  await writeFile(tmp, content, 'utf8')
  await rename(tmp, path)
}

export async function readProjectMemory(cwd: string): Promise<ProjectMemoryResult> {
  const file = await resolveProjectMemoryFile(cwd)
  try {
    const content = await readFile(file.path, 'utf8')
    return { ok: true, path: file.path, message: `Project memory (${file.path})`, content }
  } catch {
    return { ok: true, path: file.path, message: `Project memory file does not exist yet: ${file.path}`, content: '' }
  }
}

/** Append a `- text` entry to the `## Memory` section (create it when missing). Identical existing entries aren't re-added. */
export async function addProjectMemory(cwd: string, text: string): Promise<ProjectMemoryResult> {
  const entry = text.trim().replace(/\s+/g, ' ')
  if (!entry) return { ok: false, message: 'content cannot be empty.' }
  const file = await resolveProjectMemoryFile(cwd)
  return withFileLock(`${file.path}.lock`, async () => {
  let content = ''
  try {
    content = await readFile(file.path, 'utf8')
  } catch {
    content = ''
  }
  const bullet = `- ${entry}`
  if (content.split('\n').some((l) => l.trim() === bullet)) {
    return { ok: true, path: file.path, message: 'Entry already exists in project memory (no duplicate added).' }
  }
  const lines = content ? content.replace(/\n+$/, '').split('\n') : []
  const headingIdx = lines.findIndex((l) => /^##\s+memory\b/i.test(l.trim()))
  if (headingIdx >= 0) {
    // find the last non-empty line within the section, insert the entry after it
    let insertAt = lines.length
    for (let i = headingIdx + 1; i < lines.length; i++) {
      if (/^#{1,6}\s/.test(lines[i]!.trim())) {
        insertAt = i
        break
      }
    }
    let idx = insertAt
    while (idx > headingIdx + 1 && lines[idx - 1]!.trim() === '') idx--
    lines.splice(idx, 0, bullet)
  } else {
    if (lines.length) lines.push('')
    lines.push('## Memory', '', bullet)
  }
  const next = `${lines.join('\n')}\n`
  await writeAtomic(file.path, next)
  return { ok: true, path: file.path, message: `Added to project memory (${file.path}).`, content: next }
  })
}

export async function patchProjectMemory(cwd: string, oldText: string, newText: string): Promise<ProjectMemoryResult> {
  const oldStr = oldText.trim()
  const newStr = newText.trim()
  if (!oldStr) return { ok: false, message: 'old_text cannot be empty.' }
  if (!newStr) return { ok: false, message: 'new_text cannot be empty.' }
  const file = await resolveProjectMemoryFile(cwd)
  return withFileLock(`${file.path}.lock`, async () => {
    let content: string
    try {
      content = await readFile(file.path, 'utf8')
    } catch {
      return { ok: false, message: `Project memory file not found: ${file.path}` }
    }
    const first = content.indexOf(oldStr)
    if (first < 0) return { ok: false, message: `No occurrence of '${oldStr}' in ${file.path}.` }
    if (content.indexOf(oldStr, first + oldStr.length) >= 0) {
      return { ok: false, message: `'${oldStr}' occurs more than once; include more context to make it unique.` }
    }
    const next = content.slice(0, first) + newStr + content.slice(first + oldStr.length)
    await writeAtomic(file.path, next)
    return { ok: true, path: file.path, message: `Patched project memory (${file.path}).`, content: next }
  })
}

export async function removeProjectMemory(cwd: string, oldText: string): Promise<ProjectMemoryResult> {
  const needle = oldText.trim()
  if (!needle) return { ok: false, message: 'old_text cannot be empty.' }
  const file = await resolveProjectMemoryFile(cwd)
  return withFileLock(`${file.path}.lock`, async () => {
    let content: string
    try {
      content = await readFile(file.path, 'utf8')
    } catch {
      return { ok: false, message: `Project memory file not found: ${file.path}` }
    }
    const lines = content.split('\n')
    // prefer whole-line match (list item `- text`), then substring containment
    let idx = lines.findIndex((l) => l.trim() === `- ${needle}` || l.trim() === needle)
    if (idx < 0) idx = lines.findIndex((l) => l.includes(needle))
    if (idx < 0) return { ok: false, message: `No line matching '${needle}' in ${file.path}.` }
    lines.splice(idx, 1)
    const next = lines.join('\n')
    await writeAtomic(file.path, next)
    return { ok: true, path: file.path, message: `Removed from project memory (${file.path}).`, content: next }
  })
}

/** Whole-file overwrite (use cautiously; not directly exposed to the memory tool, for CLI/tests). */
export async function writeProjectMemory(cwd: string, content: string): Promise<ProjectMemoryResult> {
  const file = await resolveProjectMemoryFile(cwd)
  return withFileLock(`${file.path}.lock`, async () => {
    await writeAtomic(file.path, content)
    return { ok: true, path: file.path, message: `Wrote project memory (${file.path}).`, content }
  })
}
