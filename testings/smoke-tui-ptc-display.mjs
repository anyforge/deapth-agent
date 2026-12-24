// Smoke: Phase 3.5 TUI execute_code result display formatting + gateway tool.complete summary.
import { formatToolResultForDisplay } from '../apps/deapth-tui/lib/lib/toolResult.js'
import { summarizeExecuteCodeResult } from '../packages/gateway/gateway/lib/index.js'

let pass = 0; const failures = []
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`  ✓ ${name}`) } else { failures.push(name); console.log(`  ✗ ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`) } }
const parseMaybe = (text) => { try { return JSON.parse(text) } catch { return null } }

console.log('1) execute_code 成功结果：嵌套调用 / 并发 / kernel / spill 路径')
const log = [
  { tool: 'read_file', ok: true, duration_ms: 12 },
  { tool: 'search_files', ok: true, duration_ms: 34 },
  { tool: 'terminal', ok: false, duration_ms: 8 },
]
const payload = {
  status: 'success', output: 'HELLO\nWORLD', exit_code: 0, duration_seconds: 0.42,
  tool_calls_made: 3, max_parallel_tool_calls: 2, ptc: true,
  tool_call_log: log,
  kernel_reused: true, kernel_reset: false, kernel_id: 'k_abc',
  stdout_truncated: true, stdout_bytes_total: 99999, stdout_bytes_omitted: 12345,
  stdout_spill_path: '/tmp/deapth/states/cache/exec/stdout-abc123.txt',
  warning: 'execute_code output was truncated ... FULL output saved ...',
}
const raw = JSON.stringify(payload)
const view = formatToolResultForDisplay('execute_code', raw)
check('returns display view', Boolean(view && view.text && view.summary), view)
check('head shows status/duration/calls/concurrency/kernel', /success · 0\.42s · 3 nested calls · concurrency 2 · kernel reused/.test(String(view?.text)), view?.text?.split('\n')[0])
check('spill path + omitted bytes', String(view?.text).includes('spill: /tmp/deapth/states/cache/exec/stdout-abc123.txt (+12345 bytes omitted inline)'))
check('nested call log formatted with ticks and ms', String(view?.text).includes('↳ read_file ✓ 12ms') && String(view?.text).includes('↳ search_files ✓ 34ms') && String(view?.text).includes('↳ terminal ✗ 8ms'))
check('output block shown', String(view?.text).includes('output:\nHELLO\nWORLD'))
check('summary compact for trail line', view?.summary === '3 nested calls · full output saved · ∥ 2', view?.summary)
check('warning line hidden when spill path present', !String(view?.text).includes('warning:'))

console.log('2) 超时/错误/hint/reset/fallback')
const timeout = formatToolResultForDisplay('execute_code', JSON.stringify({
  status: 'timeout', output: '', duration_seconds: 1.0, error: 'script timed out after 1s',
  hint: 'The persistent kernel was killed after timeout/cancellation; in-memory state is gone.',
  kernel_state_lost: true, kernel_reused: true, kernel_id: 'k_x',
}))
check('timeout view shows state lost + error + hint', Boolean(timeout?.text) && /timeout · 1\.00s · state lost/.test(timeout.text) && timeout.text.includes('error: script timed out after 1s') && timeout.text.includes('hint: The persistent kernel was killed'), timeout?.text)
check('timeout summary', timeout?.summary === 'timeout', timeout?.summary)
const reset = formatToolResultForDisplay('execute_code', JSON.stringify({
  status: 'success', output: 'ok', duration_seconds: 0.1, kernel_reset: true, kernel_reused: false,
}))
check('reset shown', /kernel reset/.test(String(reset?.text)) && reset?.summary === 'ok', reset)
const fallback = formatToolResultForDisplay('execute_code', JSON.stringify({
  status: 'success', output: 'ok', duration_seconds: 0.1, kernel_fallback: true, kernel_error: 'static import',
}))
check('one-shot fallback shown', /one-shot fallback/.test(String(fallback?.text)) && fallback?.summary === 'ok', fallback)
const warnView = formatToolResultForDisplay('execute_code', JSON.stringify({
  status: 'error', output: 'oops', error: 'boom', warning: 'truncated without spill', tool_calls_made: 1,
}))
check('warning shown when no spill path', Boolean(warnView?.text) && /warning: truncated without spill/.test(warnView.text) && warnView.text.includes('nested calls: 1 (per-call log unavailable)'), warnView?.text)

console.log('3) 长列表/长输出截断 + 非目标工具不处理')
const many = Array.from({ length: 14 }, (_, i) => ({ tool: 'read_file', ok: true, duration_ms: i + 1 }))
const manyView = formatToolResultForDisplay('execute_code', JSON.stringify({ status: 'success', output: 'x'.repeat(9000), duration_seconds: 0.1, tool_calls_made: 14, tool_call_log: many }))
check('nested log caps at 10 + more', String(manyView?.text).includes('… +4 more') && !String(manyView?.text).includes('read_file ✓ 11ms'), manyView?.text?.slice(0, 500))
check('long output preview capped', String(manyView?.text).includes('output preview truncated in TUI'))
check('non-execute_code returns null', formatToolResultForDisplay('read_file', raw) === null)
check('invalid JSON returns null', formatToolResultForDisplay('execute_code', 'not json') === null)
check('missing status returns null', formatToolResultForDisplay('execute_code', JSON.stringify({ output: 'x' })) === null)

console.log('4) gateway tool.complete 摘要')
check('gateway summary for success + spill', summarizeExecuteCodeResult(raw) === '3 nested calls · output spilled', summarizeExecuteCodeResult(raw))
check('gateway summary timeout state lost', summarizeExecuteCodeResult(JSON.stringify({ status: 'timeout', tool_calls_made: 0, kernel_state_lost: true })) === 'state lost · timeout', summarizeExecuteCodeResult(JSON.stringify({ status: 'timeout', tool_calls_made: 0, kernel_state_lost: true })))
check('gateway summary reset', summarizeExecuteCodeResult(JSON.stringify({ status: 'success', kernel_reset: true })) === 'kernel reset', summarizeExecuteCodeResult(JSON.stringify({ status: 'success', kernel_reset: true })))
check('gateway summary non-JSON -> undefined', summarizeExecuteCodeResult('oops') === undefined)

const total = pass + failures.length
console.log(`${failures.length ? '✗' : '✓'} ${pass}/${total} passed`)
process.exit(failures.length ? 1 : 0)
