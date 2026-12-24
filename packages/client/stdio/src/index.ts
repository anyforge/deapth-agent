/**
 * stdio debug client (JSON-RPC over stdio, line-delimited).
 * Adapted from a similar implementation's stdio bridge transport: read stdin lines → dispatch → write stdout lines.
 * Plain-text lines are treated as user messages; JSON lines as JSON-RPC 2.0 (chat / list_tools / ping).
 */

import { createInterface } from 'node:readline'
import { boot } from '@deapth/app-boot'
import { Session } from '@deapth/session-store'
import { SESSION_FORMAT_VERSION, SessionId } from '@deapth/session'
import type { SessionHeader } from '@deapth/session'
// import tools/agent-loop to load the `ctx.tools` / `ctx.agentLoop` module augmentations
import '@deapth/tools'
import '@deapth/agent-loop'
// import slash to load the `ctx.slash` module augmentation (/learn /compress /skills + /skill-name)
import '@deapth/slash'

interface RpcRequest {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: Record<string, unknown>
}

async function main(): Promise<void> {
  const ctx = await boot()

  // persistent session (reused across turns)
  const id = SessionId(`stdio-${Date.now()}`)
  const header: SessionHeader = { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false }
  const session = new Session(id, header)
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)

  // write one line to stdout; exit silently on client disconnect (EPIPE) instead of throwing an uncaught exception.
  const write = (text: string) => {
    try {
      process.stdout.write(text)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0)
      throw error
    }
  }

  const respond = (msg: RpcRequest, result: unknown) => {
    write(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result }) + '\n')
  }

  // JSON-RPC 2.0 error response: the error goes in the `error` field (with code/message), not `result.error`.
  const respondError = (msg: RpcRequest | null, code: number, message: string) => {
    write(JSON.stringify({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } }) + '\n')
  }

  const handle = async (msg: RpcRequest): Promise<void> => {
    switch (msg.method) {
      case 'ping':
        respond(msg, { pong: true })
        return
      case 'list_tools':
        respond(msg, { tools: ctx.tools.list().map((t) => ({ name: t.name, description: t.description })) })
        return
      case 'chat':
        respond(msg, { content: await ctx.agentLoop.run(session, String(msg.params?.content ?? '')) })
        return
      default:
        respondError(msg, -32601, `unknown method: ${msg.method}`)
    }
  }

  const rl = createInterface({ input: process.stdin })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let msg: RpcRequest | null = null
    try {
      msg = JSON.parse(trimmed) as RpcRequest
    } catch {
      msg = null // not JSON, treat as a plain-text user message
    }
    if (msg && typeof msg.method === 'string') {
      try {
        await handle(msg)
      } catch (error) {
        // handle threw (e.g. chat's agentLoop.run failed) → return a JSON-RPC error, never fall through to plain text and run again
        respondError(msg, -32603, String(error))
      }
      continue
    }
    // plain-text line (including JSON lacking a method): lines starting with '/' go through slash.resolve first, triggering skill loading/compaction/learning instead of a direct agentLoop.run
    let reply: string | null = null
    if (trimmed.startsWith('/')) {
      const resolution = await ctx.slash.resolve(trimmed)
      if (resolution) reply = await ctx.slash.execute(resolution, session)
    }
    if (reply === null) {
      reply = await ctx.agentLoop.run(session, trimmed)
    }
    write(reply + '\n')
  }

  // EOF: clean up the session (triggers session/disposed → close lock handle) + release the fiber
  detach()
  ctx.fiber.dispose()
}

await main()
