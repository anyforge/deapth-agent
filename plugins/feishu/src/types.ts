export interface InboundMessage {
  channel: string
  conversationId: string
  conversationType: 'dm' | 'group'
  messageId: string
  senderId: string
  senderName?: string
  text: string
  mentionsBot?: boolean
  threadId?: string
  attachments?: Array<{ kind: 'image' | 'file' | 'audio' | 'video'; path?: string; name?: string; mime?: string }>
  raw?: unknown
}
export interface ChannelAdapter {
  name: string
  start(onMessage: (msg: InboundMessage) => Promise<void> | void): Promise<void> | void
  stop(): Promise<void> | void
  send(conversationId: string, content: { text: string; files?: string[]; replyTo?: string; threadId?: string }, msg?: InboundMessage): Promise<void>
  sendApproval?(conversationId: string, req: Record<string, unknown>, decide: (choice: string) => void): Promise<void>
  askClarify?(conversationId: string, shown: Array<Record<string, unknown>>, msg: InboundMessage): Promise<{ outcome: string; answers?: Record<string, unknown> }>
}
