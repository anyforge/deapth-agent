import { spawn } from 'node:child_process'
interface Req { command: string; cwd: string; timeoutMs: number; maxBuffer: number; env?: Record<string, string | undefined> }
function runLocal(req: Req, signal?: AbortSignal): Promise<{ stdout: string; stderr: string; exitCode?: number }> {
  return new Promise((resolve, reject) => {
    const shell = process.env.SHELL || (process.platform === 'win32' ? 'cmd.exe' : '/bin/sh')
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', req.command] : ['-c', req.command]
    const child = spawn(shell, args, { cwd: req.cwd, env: { ...process.env, ...(req.env ?? {}) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''; let err = ''; let bytes = 0; let done = false
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); try { signal?.removeEventListener('abort', onAbort) } catch { /* ignore */ } fn() }
    const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch { /* ignore */ } setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 1000).unref?.(); finish(() => reject(new Error(`terminal command timed out after ${req.timeoutMs}ms`))) }, req.timeoutMs); timer.unref?.()
    const onAbort = () => { try { child.kill('SIGTERM') } catch { /* ignore */ } finish(() => reject(new Error('terminal command aborted'))) }
    if (signal) { if (signal.aborted) { onAbort(); return } signal.addEventListener('abort', onAbort, { once: true }) }
    const cap = (s: string, chunk: string) => { bytes += Buffer.byteLength(chunk); if (bytes > req.maxBuffer) { try { child.kill('SIGKILL') } catch { /* ignore */ } return s } return s + chunk }
    child.stdout.on('data', (d: Buffer) => { out = cap(out, d.toString('utf8')) })
    child.stderr.on('data', (d: Buffer) => { err = cap(err, d.toString('utf8')) })
    child.on('error', (e) => finish(() => reject(e)))
    child.on('close', (code) => finish(() => resolve({ stdout: out, stderr: err, ...(typeof code === 'number' ? { exitCode: code } : {}) })))
  })
}
export function register(api: { registerTerminalBackend(p: Record<string, unknown>): () => void }): void {
  api.registerTerminalBackend({ id: 'local', name: 'Local shell', available: () => true, execute: (req: Req, signal?: AbortSignal) => runLocal(req, signal) })
}
