// Pure formatting helpers (extracted from App.tsx)
export const fmtTime = (ts?: number) => { if (!ts) return ''; const d = new Date(ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
export const fmtDur = (ms: number) => ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`

export const fmtSize = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

export const fmtDateTime = (ts?: number) => { if (!ts) return '—'; const d = new Date(ts); const p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` }
export const fmtTok = (n?: number) => { if (n == null || !Number.isFinite(n)) return '—'; return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)) }

export const fmtSessionTime = (ts?: number) => { if (!ts) return ''; const d = new Date(ts); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` }

export const fmtTokShort = (n?: number) => { if (n == null || !Number.isFinite(n)) return '—'; if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`; return fmtTok(n) }
