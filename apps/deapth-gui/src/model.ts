// Shared renderer domain types (extracted from App.tsx)
export type ThemeId = 'graphite' | 'midnight' | 'paper' | 'terminal'
export interface SessionRow { id: string; empty?: boolean; title?: string; updated_at?: number; started_at?: number; workspaceId?: string; model?: string }
export interface WorkspaceRow { id: string; title?: string; projectDir?: string; workspaceDir?: string }
export interface PendingApproval { prompt_id: string; payload: any }
export interface SlashItem { text: string; display?: string; meta?: string; kind?: string }
export interface PendingClarify { prompt_id: string; questions: Array<{ qid: string; question: string; choices?: string[]; multi_select?: boolean }> }
export interface ChatMsg { role: 'user' | 'assistant'; text: string; ts?: number; attachments?: string[]; review?: string; sources?: string[]; fileChanges?: Array<{ path: string; added?: number; deleted?: number; created?: boolean }>; usage?: { tookMs?: number; tools?: number; firstTokMs?: number; input?: number; output?: number; cache?: number }; summary?: { workedMs: number; thoughtMs: number; tools: number; thinking?: string; interims?: string[]; steps?: Array<{ kind: string; name?: string; text?: string; output?: string; status?: string; durationMs?: number; parallel?: boolean }>; toolList?: Array<{ name: string; status: string; output?: string; durationMs?: number; parallel?: boolean }> } }
export interface TraceEv { seq: number; type: string; ts: number; payload: any; duration?: number }
export interface Activity { id: string; kind: 'tool' | 'thinking' | 'subagent' | 'interim' | 'steer'; name: string; detail: string; status: 'running' | 'done' | 'error'; startedAt: number; endedAt?: number; output?: string; expanded?: boolean }
