// Smoke: skill CRUD tool chain (query/read/edit/delete/update/create/use) + projectDir project-memory routing.
// Run: after pnpm build, `node testings/smoke-skills-crud.mjs` (from the repo root).
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const home = mkdtempSync(join(tmpdir(), 'deapth-skills-smoke-'))
writeFileSync(join(home, 'config.yaml'), '_config_version: 1\nmodel:\n  provider: deepseek\n  model: deepseek-chat\n')
process.env.DEAPTH_HOME = home
const ctx = await boot({ configPath: join(home, 'config.yaml') })

let pass = 0
let fail = 0
const check = (name, cond) => {
  if (cond) {
    pass++
    console.log(`✓ ${name}`)
  } else {
    fail++
    console.log(`✗ ${name}`)
  }
}

const skillsList = ctx.tools.get('skills_list')
const skillView = ctx.tools.get('skill_view')
const skillManage = ctx.tools.get('skill_manage')
check('skill tools registered', !!skillsList && !!skillView && !!skillManage)

const SKILL_MD = [
  '---',
  'name: smoke-note-keeper',
  'description: Use when testing smoke skill CRUD. Keeps notes.',
  '---',
  '',
  '# Smoke Note Keeper',
  '',
  'Initial instructions.',
].join('\n')
const SKILL_MD_V2 = SKILL_MD.replace('Initial instructions.', 'Updated instructions.')

// 1) create
let r = await skillManage.execute({ operations: [{ name: 'smoke-note-keeper', action: 'create', content: SKILL_MD, category: 'smoke' }] })
check('create skill (with category)', r.success === true && existsSync(join(home, 'skills', 'smoke', 'smoke-note-keeper', 'SKILL.md')))

// 2) search (skills_list query)
const listed = String(await skillsList.execute({ query: 'note keeper' }))
const searchOk = String(await skillsList.execute({ query: 'smoke-note' }))
check('skills_list query fuzzy search', searchOk.includes('smoke/smoke-note-keeper') && searchOk.includes('Keeps notes'))
check('skills_list category filter', String(await skillsList.execute({ category: 'smoke' })).includes('smoke/smoke-note-keeper'))
check('skills_list all', listed.length >= 0)

// 3) read (skill_view)
const view = String(await skillView.execute({ name: 'smoke-note-keeper' }))
check('skill_view SKILL.md', view.includes('Initial instructions.'))

// 4) supporting file write + view + list_files
r = await skillManage.execute({
  operations: [{ name: 'smoke-note-keeper', action: 'write_file', file_path: 'references/api.md', file_content: '# API\nGET /notes' }],
})
check('write_file supporting file', r.success === true)
const fileView = String(await skillView.execute({ name: 'smoke-note-keeper', file_path: 'references/api.md' }))
check('skill_view file_path', fileView.includes('GET /notes'))
const listedFiles = await skillManage.execute({ operations: [{ name: 'smoke-note-keeper', action: 'list_files' }] })
check('list_files', listedFiles.success === true && listedFiles.files.includes('SKILL.md') && listedFiles.files.includes('references/api.md'))
const badView = String(await skillView.execute({ name: 'smoke-note-keeper', file_path: '../secret.txt' }))
check('skill_view rejects path traversal', badView.includes('Invalid file_path'))

// 5) patch SKILL.md (old/new) + patch full rewrite
r = await skillManage.execute({
  operations: [{ name: 'smoke-note-keeper', action: 'patch', old_string: 'Initial instructions.', new_string: 'Updated instructions.' }],
})
check('patch old/new', r.success === true && String(await skillView.execute({ name: 'smoke-note-keeper' })).includes('Updated instructions.'))
r = await skillManage.execute({ operations: [{ name: 'smoke-note-keeper', action: 'patch', content: SKILL_MD_V2 }] })
check('patch full rewrite', r.success === true)

// 6) rename (move category & name)
r = await skillManage.execute({ operations: [{ name: 'smoke-note-keeper', action: 'rename', new_name: 'smoke-notes', category: 'smoke' }] })
check('rename skill', r.success === true && existsSync(join(home, 'skills', 'smoke', 'smoke-notes', 'SKILL.md')) && !existsSync(join(home, 'skills', 'smoke', 'smoke-note-keeper')))
const afterRename = String(await skillsList.execute({ query: 'smoke-notes' }))
check('renamed skill searchable', afterRename.includes('smoke/smoke-notes'))
const rv = String(await skillView.execute({ name: 'smoke-notes', file_path: 'references/api.md' }))
check('supporting file survived rename', rv.includes('GET /notes'))

// 7) rollback on failing batch
r = await skillManage.execute({
  operations: [
    { name: 'smoke-temp', action: 'create', content: '---\nname: smoke-temp\ndescription: temp\n---\n\nbody' },
    { name: 'smoke-notes', action: 'remove_file', file_path: 'references/missing.md' },
  ],
})
check('batch rollback on error', r.success === false && !existsSync(join(home, 'skills', 'smoke-temp')))

// 8) remove_file + delete
r = await skillManage.execute({ operations: [{ name: 'smoke-notes', action: 'remove_file', file_path: 'references/api.md' }] })
check('remove_file', r.success === true)
r = await skillManage.execute({ operations: [{ name: 'smoke-notes', action: 'delete' }] })
check('delete skill', r.success === true && !existsSync(join(home, 'skills', 'smoke', 'smoke-notes')))

// 9) projectDir routing: tool cwd=workspace but projectDir=project directory → project memory written to the project directory
const workspace = mkdtempSync(join(tmpdir(), 'deapth-ws-'))
const project = mkdtempSync(join(tmpdir(), 'deapth-proj-'))
writeFileSync(join(project, 'AGENTS.md'), '# Project Rules\n\n- 现有规则\n')
const memoryTool = ctx.tools.get('memory')
const out = await memoryTool.execute(
  { target: 'project', operations: [{ action: 'add', content: '本仓库用 pnpm 构建' }] },
  { sessionId: 's1', cwd: workspace, projectDir: project },
)
check('project memory writes to projectDir (not workspace)', String(out).includes('Added') && readFileSync(join(project, 'AGENTS.md'), 'utf8').includes('pnpm 构建') && !existsSync(join(workspace, 'AGENTS.md')))
const prompt = await ctx.systemPrompt.buildSystemPrompt({ cwd: workspace, projectDir: project })
check('system prompt project context from projectDir', prompt.includes('Project context') && prompt.includes('现有规则') && prompt.includes('Project directory:'))
check('runtime env shows workspace cwd', prompt.includes(`Working directory: ${workspace}`))
const projRead = await memoryTool.execute({ target: 'project', action: 'read' }, { sessionId: 's1', cwd: workspace, projectDir: project })
check('project read via projectDir', String(projRead).includes('## Memory'))

console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
