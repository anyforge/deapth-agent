// Smoke test: output redaction + path scope + system-prompt token budget
// Run: node testings/smoke-security.mjs
import { Context } from '../vendor/cordis/lib/index.js'
import { RedactService } from '../packages/core/redact/lib/index.js'
import { PathScopeService, PathScopeError } from '../packages/core/scope/lib/index.js'
import { SystemPromptService } from '../packages/core/system-prompt/lib/index.js'
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
function check(name, cond) {
  if (cond) {
    pass++
    console.log(`  \u2714 ${name}`)
  } else {
    fail++
    console.log(`  \u2716 ${name}`)
  }
}

// ── 1. Output redaction ──
console.log('1) 输出脱敏 redact')
{
  const r = new RedactService(new Context(), {})
  const fakeKey = 'sk-1234567890abcdef'
  const out1 = r.redact(`leaked key: ${fakeKey}`)
  check('fake key 被脱掉', !out1.includes(fakeKey) && out1.includes('«redacted'))

  const out2 = r.redact('password=hunter2secret')
  check('password= 被脱敏', !out2.includes('hunter2secret') && out2.includes('password='))

  const out3 = r.redact('postgres://user:supersecret@db.example.com:5432/mydb')
  check('连接串密码脱敏', out3.includes('postgres://user:***@') && !out3.includes('supersecret'))

  const out4 = r.redact('contact john.doe@example.com for help')
  check('邮箱脱敏', out4.includes('***@example.com') && !out4.includes('john.doe@'))

  const out5 = r.redact('{"apiKey": "abcdef1234567890"}')
  check('JSON apiKey 字段脱敏', out5.includes('"apiKey": "***"') && !out5.includes('abcdef1234567890'))

  const out6 = r.redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def')
  check('JWT + Bearer 脱敏', !out6.includes('eyJhbGciOiJIUzI1NiJ9') && out6.includes('***'))

  const out7 = r.redact('docker login -p dockerpass registry.example.com')
  check('docker login -p 脱敏', !out7.includes('dockerpass'))
}

// ── 2. Path scope ──
console.log('2) 路径安全 scope')
{
  const ws = mkdtempSync(join(tmpdir(), 'deapth-scope-'))
  writeFileSync(join(ws, 'ok.txt'), 'hi')
  const scope = new PathScopeService(new Context(), { workspace: ws })
  check('工作区内路径放行', scope.checkRead('ok.txt').endsWith('ok.txt'))

  let rejected = false
  try {
    scope.checkRead('../etc/passwd')
  } catch (e) {
    rejected = e instanceof PathScopeError
  }
  check('拒绝 ../ 路径穿越', rejected)

  rejected = false
  try {
    scope.checkRead('/etc/passwd')
  } catch (e) {
    rejected = e instanceof PathScopeError
  }
  check('拒绝绝对越界路径', rejected)

  symlinkSync('/tmp', join(ws, 'link'))
  rejected = false
  try {
    scope.checkRead('link/secret')
  } catch (e) {
    rejected = e instanceof PathScopeError
  }
  check('拒绝 symlink 逃逸', rejected)

  rejected = false
  try {
    scope.checkWrite('../evil.sh')
  } catch (e) {
    rejected = e instanceof PathScopeError
  }
  check('write 拒绝越界', rejected)

  rmSync(ws, { recursive: true, force: true })
}

// ── 3. system-prompt token budget ──
console.log('3) system-prompt token 预算')
{
  const ctx = new Context()
  const longDesc = 'x'.repeat(1000)
  ctx.provide('tools', { list: () => Array.from({ length: 50 }, (_, i) => ({ name: `tool${i}`, description: longDesc })) })
  ctx.provide('memory', { buildMemoryContext: async () => 'M'.repeat(20000) })
  ctx.provide('selfImprove', {
    lessons: async () =>
      Array.from({ length: 100 }, (_, i) => ({
        id: `l${i}`,
        text: `lesson ${i} ` + 'y'.repeat(200),
        category: 'general',
        useCount: i,
        createdAt: i,
        related: [],
        source: 'agent',
      })),
  })
  ctx.provide('skills', {
    listMeta: async () =>
      Array.from({ length: 50 }, (_, i) => ({
        name: `skill${i}`,
        category: '',
        id: `skill${i}`,
        dir: '',
        description: longDesc,
        frontmatterName: '',
      })),
  })
  const sp = new SystemPromptService(ctx, {
    budget: {
      toolDescriptionMaxChars: 40,
      toolListMaxChars: 2000,
      skillDescriptionMaxChars: 30,
      skillsListMaxChars: 1000,
      memoryMaxChars: 500,
      lessonsMaxChars: 800,
      lessonsMaxItems: 10,
      totalMaxChars: 6000,
    },
  })
  const prompt = await sp.buildSystemPrompt()
  check('总长 <= totalMaxChars', prompt.length <= 6000)
  check('工具描述被截断（不含 1000 连 x）', !prompt.includes(longDesc))
  check('技能清单只列 name + description', prompt.includes('# Available skills') && prompt.includes('skill1:'))
  check('记忆块被裁剪', !prompt.includes('M'.repeat(600)))
  check('教训 top-N 生效', (prompt.match(/- lesson \d+/g) ?? []).length <= 10)
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exit(1)
