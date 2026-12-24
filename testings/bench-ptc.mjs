// Benchmark: native repeated read_file tool round-trips vs execute_code PTC (serial / read-only concurrency).
// Note: uses "model-visible tool result character count" as a token proxy (chars/4 is a rough estimate, not a real tokenizer); no LLM calls, reproducible offline.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { boot } from '../packages/boot/app-boot/lib/index.js'

const N = Number(process.env.PTC_BENCH_FILES || 30)
const LINES = Number(process.env.PTC_BENCH_LINES || 120)
const writeDoc = process.argv.includes('--write')
const home = mkdtempSync(join(tmpdir(), 'deapth-ptc-bench-'))
const work = join(home, 'work')
mkdirSync(join(work, 'files'), { recursive: true })
writeFileSync(join(home, 'config.yaml'), `_config_version: 1\napprovals:\n  mode: "off"\ncode_execution:\n  timeout: 60\n  max_tool_calls: 200\n  max_parallel_tool_calls: 4\n  persistent_kernel: true\n`)
const names = []
let expectedHits = 0
let totalBytes = 0
for (let i = 0; i < N; i++) {
  const name = `files/f${i}.txt`
  names.push(name)
  const lines = []
  for (let j = 0; j < LINES; j++) {
    const hit = j % 17 === i % 17
    if (hit) expectedHits++
    lines.push(`${hit ? 'NEEDLE' : 'filler'} file=${i} line=${j} payload=${'x'.repeat(40)}`)
  }
  writeFileSync(join(work, name), lines.join('\n') + '\n')
}
process.env.DEAPTH_HOME = home; process.env.DEAPTH_APP = 'deapth-cli'
let ctx
try {
  ctx = await boot({ configPath: join(home, 'config.yaml') })
  ctx.gateway?.setSink?.(()=>{})
  const ctxObj = { sessionId: 'ptc-bench', cwd: work }
  const toolSvc = ctx.tools
  const exTool = toolSvc.get('execute_code')

  // 1) Native-style: one read_file tool result per file (all results enter the model context)
  let nativeChars = 0
  const tNative0 = performance.now()
  let nativeOk = true
  for (let i = 0; i < names.length; i++) {
    const rs = await toolSvc.execute([{ id: `n${i}`, name: 'read_file', args: { path: names[i] } }], ctxObj)
    const r = rs[0]
    if (!r || r.isError) nativeOk = false
    nativeChars += String(r?.content ?? '').length
  }
  const nativeMs = performance.now() - tNative0

  // PTC warmup (builds the persistent kernel; not counted in measurements)
  await exTool.execute({ code: `console.log('warm')` }, ctxObj)

  const runPtc = async (parallel) => {
    const code = parallel
      ? `await (async () => {\nconst names = ${JSON.stringify(names)}
let total = 0; let hits = 0
for (let i = 0; i < names.length; i += 4) {
  const batch = names.slice(i, i + 4)
  const rs = await Promise.all(batch.map((path) => tools.read_file({ path })))
  for (const r of rs) {
    total += r.total_lines
    for (const line of r.content.split(String.fromCharCode(10))) if (line.includes('NEEDLE')) hits++
  }
}
console.log(JSON.stringify({ total, hits }))\n})()`
      : `await (async () => {\nconst names = ${JSON.stringify(names)}
let total = 0; let hits = 0
for (const path of names) {
  const r = await tools.read_file({ path })
  total += r.total_lines
  for (const line of r.content.split(String.fromCharCode(10))) if (line.includes('NEEDLE')) hits++
}
console.log(JSON.stringify({ total, hits }))\n})()`
    const t0 = performance.now()
    const raw = await exTool.execute({ code }, ctxObj)
    const ms = performance.now() - t0
    const parsed = JSON.parse(String(raw))
    const out = (() => { try { return JSON.parse(String(parsed.output).trim()) } catch { return null } })()
    return {
      mode: parallel ? 'ptc-parallel' : 'ptc-sequential',
      wallMs: ms,
      visibleChars: String(raw).length,
      nestedCalls: parsed.tool_calls_made,
      maxParallel: parsed.max_parallel_tool_calls,
      status: parsed.status,
      correct: parsed.status === 'success' && out?.total === N * LINES && out?.hits === expectedHits,
      outputChars: String(parsed.output ?? '').length,
      kernelReused: parsed.kernel_reused,
    }
  }
  const ptcSeq = await runPtc(false)
  const ptcPar = await runPtc(true)

  const estTokens = (chars) => Math.ceil(chars / 4)
  const reductionPct = (chars) => ((1 - chars / nativeChars) * 100).toFixed(1)
  const rows = [
    { mode: 'native (N read_file results)', wallMs: nativeMs, visibleChars: nativeChars, nestedCalls: N, maxParallel: 1, correct: nativeOk, visibleResults: N },
    { mode: ptcSeq.mode, ...ptcSeq, visibleResults: 1 },
    { mode: ptcPar.mode, ...ptcPar, visibleResults: 1 },
  ]
  console.log(`dataset: files=${N} lines=${LINES} expectedHits=${expectedHits} node=${process.version} platform=${process.platform}`)
  console.log('mode | wall_ms | model_visible_chars | ~tokens(chars/4) | reduction_vs_native | nested_calls | max_parallel | model_visible_results | correct')
  for (const r of rows) {
    console.log(`${r.mode} | ${r.wallMs.toFixed(1)} | ${r.visibleChars} | ~${estTokens(r.visibleChars)} | ${r.mode === 'native (N read_file results)' ? '-' : reductionPct(r.visibleChars) + '%'} | ${r.nestedCalls} | ${r.maxParallel} | ${r.visibleResults} | ${r.correct}`)
  }
  if (writeDoc) {
    const md = `# PTC benchmark（v1.29.0）

离线可复现基准：\`testings/bench-ptc.mjs\`（无 LLM 调用）。
- 数据集：${N} 个文件，每个 ${LINES} 行（约 ${Math.round(totalBytes / 1024)} KB 合成文本），每文件含 NEEDLE 行；期望 hit=${expectedHits}。
- Native 口径：模型逐个调用 \`read_file\`，${N} 个工具结果全部进入模型上下文。
- PTC 口径：一次 \`execute_code\` 调用，脚本内通过 \`tools.read_file\` 读取并在程序内过滤；仅最终 stdout 与 execute_code JSON 结果回到模型；持久 kernel 已 warmup。
- Token 代理：\`chars/4\` 仅粗略估算，未用真实 tokenizer；wall time 为单机单次测量，仅用于量级对比。
- 环境：node ${process.version} / ${process.platform} / ${new Date().toISOString()}

| mode | wall ms | 模型可见字符 | ~tokens(chars/4) | 相对 native 降低 | 嵌套调用 | 最大并发 | 模型可见工具结果数 | 正确性 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
${rows.map((r) => `| ${r.mode} | ${r.wallMs.toFixed(1)} | ${r.visibleChars} | ~${estTokens(r.visibleChars)} | ${r.mode === 'native (N read_file results)' ? '-' : reductionPct(r.visibleChars) + '%'} | ${r.nestedCalls} | ${r.maxParallel} | ${r.visibleResults} | ${r.correct ? 'OK' : 'FAIL'} |`).join('\n')}

结论：在“多文件读取 + 程序内过滤”类任务上，PTC 把 ${N} 个中间工具结果（${nativeChars} 字符）压成 1 个 execute_code 结果（约 ${ptcSeq.visibleChars}–${ptcPar.visibleChars} 字符），模型可见上下文降低约 ${Math.min(Number(reductionPct(ptcSeq.visibleChars)), Number(reductionPct(ptcPar.visibleChars))).toFixed(1)}%–${Math.max(Number(reductionPct(ptcSeq.visibleChars)), Number(reductionPct(ptcPar.visibleChars))).toFixed(1)}%；嵌套只读并发可降低墙钟时间（本次 parallel ${ptcPar.wallMs.toFixed(1)}ms vs sequential ${ptcSeq.wallMs.toFixed(1)}ms）。
`
    writeFileSync(join(process.cwd(), 'docs', 'ptc-bench.md'), md)
    console.log('wrote docs/ptc-bench.md')
  }
} finally {
  try { ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
