// Inline line icons (Lucide-style geometry, currentColor stroke). No external assets.
import type { SVGProps } from 'react'
const base = (p: SVGProps<SVGSVGElement>) => ({ width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, ...p })
export function IconSettings(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)}><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></svg>
}
export function IconCopy(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)}><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
}
export function IconTrace(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)}><circle cx="6" cy="19" r="2.5" /><path d="M8.5 19h9a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" /><circle cx="18" cy="5" r="2.5" /></svg>
}
export function IconPreview(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)}><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M15 3v18" /></svg>
}
export function IconFilter(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)}><path d="M4 6h16M7 12h10M10 18h4" /></svg>
}

export function IconThink(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)} width={16} height={16}><path d="M9 18h6" /><path d="M10 22h4" /><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2V17h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2Z" /></svg>
}
export function IconTool(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)} width={16} height={16}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" /></svg>
}
export function IconRefresh(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)} width={16} height={16}><path d="M21 12a9 9 0 1 1-2.64-6.36" /><polyline points="21 3 21 9 15 9" /></svg>
}
export function IconAgent(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)} width={16} height={16}><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>
}

export function IconExport(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)}><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></svg>
}

export function IconSend(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)} width={15} height={15}><path d="m22 2-7 20-4-9-9-4Z" /><path d="M22 2 11 13" /></svg>
}
export function IconStop(p: SVGProps<SVGSVGElement>) {
  return <svg {...base(p)} width={13} height={13} fill="currentColor" stroke="none"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
}

// Tool-category icons (outline, 14px default) keyed by tool name.
export function ToolIcon({ name, width = 14, height = 14 }: { name: string; width?: number; height?: number }) {
  const n = String(name || '').toLowerCase()
  const common = { width, height, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
  if (/terminal|shell|bash|exec_command|process/.test(n)) return <svg {...common}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3" /><path d="M13 15h4" /></svg>
  if (/execute_code|code|python|kernel|repl/.test(n)) return <svg {...common}><path d="m8 6-6 6 6 6" /><path d="m16 6 6 6-6 6" /><path d="m13.5 4-3 16" /></svg>
  if (/web_?search|web_?fetch|browser|fetch|http|url/.test(n)) return <svg {...common}><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3a14 14 0 0 1 0 18" /><path d="M12 3a14 14 0 0 0 0 18" /></svg>
  if (/read_?file|write_?file|patch|search_?files|file|artifact|filesystem/.test(n)) return <svg {...common}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /><path d="M8 13h8M8 17h6" /></svg>
  if (/memory|remember|ontology|learning/.test(n)) return <svg {...common}><path d="M9 18h6" /><path d="M10 22h4" /><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2V17h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2Z" /></svg>
  if (/cron|schedule|timer|alarm/.test(n)) return <svg {...common}><circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.5 2" /><path d="M5 3 2 6M19 3l3 3" /></svg>
  if (/skill/.test(n)) return <svg {...common}><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1L3.2 9.4l6.1-.9Z" /></svg>
  if (/image|video|audio|voice|speech|music|vision/.test(n)) return <svg {...common}><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="m21 15-5-5-9 9" /></svg>
  if (/subagent|delegate|agent/.test(n)) return <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>
  if (/mcp|plugin|connect/.test(n)) return <svg {...common}><path d="M9 2v6M15 2v6" /><path d="M6 8h12v4a6 6 0 0 1-12 0Z" /><path d="M12 18v4" /></svg>
  return <svg {...common}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" /></svg>
}

export function IconFolder(p: SVGProps<SVGSVGElement>) {
  return <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg>
}
export function IconOpen(p: SVGProps<SVGSVGElement>) {
  return <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}><path d="M14 3h7v7" /><path d="M10 14 21 3" /><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" /></svg>
}
