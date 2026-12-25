/**
 * Minimal RFC 6455 WebSocket server (node:http + node:crypto, zero dependencies).
 *
 * Why hand-roll it: Node 26's global `WebSocket` is a client, there's no `node:websocket` server module,
 * and no built-in `WebSocketServer`; the `ws` library isn't in the dependency tree. The gateway only needs
 * "single client + text frames + ping/pong + a one-shot ticket subprotocol handshake", so a ~160-line implementation is enough and controllable.
 *
 * Handshake (adapted from Hermes tui_gateway):
 *   - the client dials with the subprotocols `[<protocol>, <ticketPrefix><ticket>]`;
 *   - the server validates protocol + ticket then replies 101, echoing `<protocol>` as the negotiated subprotocol;
 *   - a bad ticket gets a 401 and disconnects.
 *
 * Frames: client frames masked, server frames unmasked; text(0x1) carries JSON-RPC, also supporting
 * close(0x8)/ping(0x9)/pong(0xA) and fragmentation (continuation 0x0).
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { Socket } from 'node:net'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_BUFFER_BYTES = 8 * 1024 * 1024
const MAX_WS_MESSAGE_BYTES = 4 * 1024 * 1024

export interface WsSocket {
  send(text: string): void
  close(code?: number, reason?: string): void
  ping(): void
}

export interface GatewayWsHandle {
  port: number
  url: string
  close(): Promise<void>
}

export interface StartWsOptions {
  /** host to listen on (the local gateway is fixed to 127.0.0.1). */
  host: string
  /** Port; 0 = system-assigned (ephemeral). */
  port: number
  /** Upgrade path. */
  path: string
  /** Negotiated subprotocol name (echoed to the client). */
  protocol: string
  /** The valid ticket subprotocol (`<ticketPrefix><ticket>`), a single long-lived value for the gateway's lifetime. */
  ticket: string
  /** Optional ticket validator (expiry/revocation); replaces exact-equality when provided. */
  validateTicket?: (requested: string[]) => boolean
  /** Optional TLS (required WSS off loopback). */
  tls?: { cert: string | Buffer; key: string | Buffer }
  /** Called once after the handshake passes, with a socket usable for send/close/ping (meta carries the client-provided tickets). */
  onConnection: (socket: WsSocket, meta?: { tickets: string[] }) => void
  /** Each complete text frame. */
  onFrame: (socket: WsSocket, text: string) => void
  /** Connection closed. */
  onClose: (socket: WsSocket) => void
  /** Log callback when the handshake is rejected (bad ticket / bad path). */
  onReject?: (reason: string) => void
  /** Ordinary non-upgrade HTTP requests (e.g. the /artifact media channel); returns 404 when unset. */
  httpHandler?: (req: IncomingMessage, res: ServerResponse) => void
  /** HTTP CONNECT tunnel handler (preview proxy raw TCP bridge); return true when it handled the socket. */
  connectHandler?: (req: IncomingMessage, socket: Socket, head: Buffer) => boolean
  /** Full binary frame (opcode 2) callback. */
  onBinary?: (socket: WsSocket, data: Buffer) => void
}

/** Compute Sec-WebSocket-Accept. */
export function acceptKey(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

/** Encode one server→client frame (unmasked). */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer

  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }

  header[0] = 0x80 | opcode

  return Buffer.concat([header, payload])
}

interface DecodedFrame {
  fin: boolean
  opcode: number
  payload: Buffer
}

/** Decode as many complete frames as possible from the client byte stream. Returns { frames, consumed }. */
function decodeFrames(buf: Buffer): { frames: DecodedFrame[]; consumed: number } {
  const frames: DecodedFrame[] = []
  let offset = 0

  while (offset + 2 <= buf.length) {
    const b0 = buf[offset]!
    const b1 = buf[offset + 1]!
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let headerLen = 2

    if (len === 126) {
      if (offset + 4 > buf.length) break
      len = buf.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (len === 127) {
      if (offset + 10 > buf.length) break
      const big = buf.readBigUInt64BE(offset + 2)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        offset += 10
        continue
      }
      len = Number(big)
      headerLen = 10
    }

    const maskLen = masked ? 4 : 0

    if (offset + headerLen + maskLen + len > buf.length) break

    let payload = buf.subarray(offset + headerLen + maskLen, offset + headerLen + maskLen + len)

    if (masked) {
      const mask = buf.subarray(offset + headerLen, offset + headerLen + 4)
      const out = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) out[i] = payload[i]! ^ mask[i & 3]!
      payload = out
    }

    frames.push({ fin, opcode, payload })
    offset += headerLen + maskLen + len
  }

  return { frames, consumed: offset }
}

/** The read/write loop of one upgraded connection. */
function handleSocket(
  socket: Socket,
  onFrame: (text: string) => void,
  onClose: () => void,
  onBinary?: (data: Buffer) => void
): WsSocket {
  let buffer = Buffer.alloc(0)
  let fragments: Buffer[] = []
  let fragmentOpcode = 1
  let closed = false

  const finish = () => {
    if (closed) return
    closed = true
    onClose()
  }

  const ws: WsSocket = {
    send(text) {
      if (closed) return
      try {
        socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')))
      } catch {
        // ignore write failures (peer already gone)
      }
    },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      try {
        const payload = Buffer.concat([Buffer.from([(code >> 8) & 0xff, code & 0xff]), Buffer.from(reason, 'utf8')])
        socket.write(encodeFrame(0x8, payload))
        socket.end()
      } catch {
        socket.destroy()
      }
      onClose()
    },
    ping() {
      if (closed) return
      try {
        socket.write(encodeFrame(0x9, Buffer.alloc(0)))
      } catch {
        // ignore
      }
    }
  }

  socket.on('data', chunk => {
    if (closed) return
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    if (buffer.length > MAX_WS_BUFFER_BYTES) {
      try { socket.write(encodeFrame(0x8, Buffer.from([0x03, 0xf1]))) } catch { /* ignore */ }
      try { socket.destroy() } catch { /* ignore */ }
      finish()
      return
    }
    const { frames, consumed } = decodeFrames(buffer)
    buffer = buffer.subarray(consumed)

    for (const frame of frames) {
      if (frame.opcode === 0x8) {
        try {
          socket.write(encodeFrame(0x8, frame.payload.subarray(0, 2)))
        } catch {
          // ignore
        }
        closed = true
        socket.end()
        onClose()
        continue
      }

      if (frame.opcode === 0x9) {
        try {
          socket.write(encodeFrame(0xa, frame.payload))
        } catch {
          // ignore
        }
        continue
      }

      if (frame.opcode === 0xa) {
        continue // pong: ignore
      }

      if (frame.opcode === 0x0 || frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          fragmentOpcode = frame.opcode
          fragments = [frame.payload]
        } else {
          fragments.push(frame.payload)
        }

        const totalFragmentBytes = fragments.reduce((n, b) => n + b.length, 0)
        if (totalFragmentBytes > MAX_WS_MESSAGE_BYTES) {
          try { socket.write(encodeFrame(0x8, Buffer.from([0x03, 0xf1]))) } catch { /* ignore */ }
          try { socket.destroy() } catch { /* ignore */ }
          fragments = []
          finish()
          return
        }
        if (frame.fin) {
          const merged = Buffer.concat(fragments)
          fragments = []
          if (fragmentOpcode === 0x2) { if (merged.length && onBinary) onBinary(merged) }
          else { const whole = merged.toString('utf8'); if (whole) onFrame(whole) }
        }
      }
    }
  })

  socket.on('error', finish)
  socket.on('close', finish)

  return ws
}

/** Start the WebSocket server, returning the listening port and `ws://` URL. */
export function startWsServer(options: StartWsOptions): Promise<GatewayWsHandle> {
  const { host, port, path, protocol, ticket } = options

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    if (options.httpHandler) { try { options.httpHandler(req, res) } catch { res.statusCode = 500; res.end('internal error') } }
    else { res.statusCode = 404; res.end('not found') }
  }
  const server: Server = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, onRequest)
    : createServer(onRequest)
  const upgradedSockets = new Set<Socket>()

  // HTTP CONNECT: raw TCP tunnel for the preview bridge (browser-origin loopback forward against a remote gateway).
  server.on('connect', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (options.connectHandler) {
      try { if (options.connectHandler(req, socket, head)) return } catch { /* fall through */ }
    }
    try { socket.write('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n') } catch { /* ignore */ }
    socket.destroy()
  })

  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const url = req.url ?? ''
    const pathname = url.split('?')[0]

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
    const originAllowed = !origin || origin === 'null'
      || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin)
      || /^(?:tauri|file|vscode-webview|capacitor|app):\/\//i.test(origin)
    if (!originAllowed) {
      options.onReject?.(`origin rejected ${origin}`)
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      try { socket.destroy() } catch { /* ignore */ }
      return
    }
    if (pathname !== path) {
      options.onReject?.(`bad path ${pathname}`)
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    const requested = (req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)

    const hasProtocol = requested.includes(protocol)
    const hasTicket = options.validateTicket ? options.validateTicket(requested) : requested.includes(ticket)

    if (!hasProtocol || !hasTicket) {
      options.onReject?.(`bad ticket/protocol (requested=${requested.join(' ')})`)
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    upgradedSockets.add(socket)
    socket.on('close', () => upgradedSockets.delete(socket))

    const key = req.headers['sec-websocket-key']

    if (typeof key !== 'string' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    const accept = acceptKey(key)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        `Sec-WebSocket-Protocol: ${protocol}\r\n\r\n`
    )

    const ws = handleSocket(
      socket,
      text => options.onFrame(ws, text),
      () => options.onClose(ws),
      data => options.onBinary?.(ws, data)
    )

    options.onConnection(ws, { tickets: requested })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      const actualPort = typeof address === 'object' && address ? address.port : port
      resolve({
        port: actualPort,
        url: `${options.tls ? 'wss' : 'ws'}://${host}:${actualPort}${path}`,
        close: () => new Promise<void>(res => { for (const s of upgradedSockets) { try { s.destroy() } catch { /* ignore */ } } upgradedSockets.clear(); server.close(() => res()) })
      })
    })
  })
}
