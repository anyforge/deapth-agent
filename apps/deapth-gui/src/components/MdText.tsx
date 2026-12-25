// Lightweight markdown renderer: fenced code (theme tokens), GFM tables, headings, lists, quotes, links, inline marks.
import type { ReactNode } from 'react'
import { IconCopy, IconFolder } from './Icons'

const KW = 'const|let|var|function|return|if|else|for|while|import|from|export|class|interface|type|async|await|new|try|catch|finally|throw|switch|case|break|continue|default|extends|implements|public|private|readonly|enum|def|elif|lambda|None|True|False|and|or|not|in|is|with|as|pass|yield|match|when|struct|impl|fn|pub|mut|use|mod|self|null|undefined|true|false|this|super|static|void'

function highlightCode(code: string): ReactNode[] {
  const rx = new RegExp(`(\\/\\/[^\\n]*|#[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`|\\b\\d+(?:\\.\\d+)?\\b|\\b(?:${KW})\\b)`, 'g')
  const out: ReactNode[] = []; let pos = 0; let i = 0; let m: RegExpExecArray | null
  while ((m = rx.exec(code))) {
    if (m.index > pos) out.push(code.slice(pos, m.index))
    const tok = m[0]
    const cls = tok.startsWith('//') || tok.startsWith('#') || tok.startsWith('/*') ? 'tok-c'
      : tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`') ? 'tok-s'
      : /^\d/.test(tok) ? 'tok-n' : 'tok-k'
    out.push(<span className={cls} key={i++}>{tok}</span>)
    pos = m.index + tok.length
  }
  if (pos < code.length) out.push(code.slice(pos))
  return out
}

export const shortUrl = (u: string) => u.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '')
export const pathLabel = (p: string) => { const clean = p.replace(/[\\/]+$/, ''); const base = clean.split(/[\\/]/).pop() || clean; return /[\\/]$/.test(p) ? `${base}/` : base }
export const isFileTarget = (h: string) => /^(file:\/\/|~\/|\/(?:Users|home|tmp|var|private|opt|etc|Applications|Library)\/)/.test(h)
const normPath = (h: string) => h.startsWith('file://') ? decodeURIComponent(h.slice(7)) : h
export const isLocalPreviewUrl = (u: string) => { try { const x = new URL(u); return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(x.hostname) } catch { return false } }
const openLinkHref = (href: string) => { if (isLocalPreviewUrl(href)) window.dispatchEvent(new CustomEvent('deapth-open-preview', { detail: { url: href } })); else if (/^https?:\/\//i.test(href)) void window.deapthDesktop?.openExternal(href) }
const copyVal = (value: string, label: string) => { void navigator.clipboard.writeText(value).then(() => window.dispatchEvent(new CustomEvent('deapth:copied', { detail: { label } }))).catch(() => {}) }

export function LinkChip({ href, label }: { href: string; label?: string }) {
  return <span className="md-chip md-link-chip" title={href}>
    <button type="button" className="md-chip-main" onClick={() => openLinkHref(href)}>{label || shortUrl(href)}</button>
    <button type="button" className="md-chip-act" title="Copy URL" onClick={() => copyVal(href, 'URL')}><IconCopy width={13} height={13} /></button>
  </span>
}

export function FileChip({ path, label, openLabel }: { path: string; label?: string; openLabel?: string }) {
  const full = normPath(path)
  return <span className="md-chip md-file-chip" title={full}>
    <button type="button" className="md-chip-main" title={openLabel ? `${openLabel}: ${full}` : full} onClick={() => { if (/[\\/]$/.test(full)) void window.deapthDesktop?.openPath(full); else window.dispatchEvent(new CustomEvent('deapth-open-file-preview', { detail: { path: full } })) }}>{label || pathLabel(full)}</button>
    <button type="button" className="md-chip-act" title="Open containing folder" onClick={() => { void window.deapthDesktop?.showInFolder(full) }}><IconFolder width={15} height={15} /></button>
    <button type="button" className="md-chip-act" title="Copy path" onClick={() => copyVal(full, 'Path')}><IconCopy width={13} height={13} /></button>
  </span>
}

function inlineLine(line: string, key: number): ReactNode {
  const nodes: ReactNode[] = []
  const rx = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s<>)"']+)/g
  let mm: RegExpExecArray | null; let pos = 0; let i = 0
  while ((mm = rx.exec(line))) {
    if (mm.index > pos) nodes.push(line.slice(pos, mm.index))
    const tok = mm[0]
    if (tok.startsWith('**') && tok.endsWith('**')) nodes.push(<strong key={i++}>{tok.slice(2, -2)}</strong>)
    else if (tok.startsWith('`') && tok.endsWith('`')) {
      const inner = tok.slice(1, -1); const tr = inner.trim()
      if (!/\s/.test(tr) && (isFileTarget(tr) || (/^\//.test(tr) && /\.[A-Za-z0-9]{1,10}$/.test(tr)))) nodes.push(<FileChip key={i++} path={normPath(tr)} />)
      else nodes.push(<code key={i++}>{inner}</code>)
    } else if (tok.startsWith('[')) {
      const m2 = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok)
      const label = m2?.[1] ?? tok; const href = m2?.[2] ?? '#'
      if (isFileTarget(href)) nodes.push(<FileChip key={i++} path={normPath(href)} label={label} />)
      else nodes.push(<a key={i++} className="md-link" href={href} title={href} onClick={ev => { ev.preventDefault(); openLinkHref(href) }}>{label}</a>)
    } else if (/^https?:\/\//i.test(tok)) {
      const clean = tok.replace(/[.,;:]+$/, '')
      nodes.push(<LinkChip key={i++} href={clean} />)
      if (clean.length < tok.length) nodes.push(tok.slice(clean.length))
    } else nodes.push(<em key={i++}>{tok.slice(1, -1)}</em>)
    pos = mm.index + tok.length
  }
  if (pos < line.length) nodes.push(line.slice(pos))
  return <span key={key}>{nodes}</span>
}

const splitRow = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
const isTableSep = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-')

export function MdText({ text, hideSourceLines }: { text: string; hideSourceLines?: boolean }) {
  const parts: Array<{ code?: string; lang?: string; body?: string }> = []
  const re = /```([\w-]*)\n([\s\S]*?)```/g
  let last = 0; let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ body: text.slice(last, m.index) })
    parts.push({ code: m[2]!, lang: m[1] || '' }); last = m.index + m[0].length
  }
  if (last < text.length) parts.push({ body: text.slice(last) })
  const renderBody = (body: string) => {
    const lines = body.replace(/\r\n/g, '\n').split('\n')
    const out: ReactNode[] = []; let i = 0
    while (i < lines.length) {
      const raw = lines[i]!; const line = raw.trimEnd()
      if (!line.trim()) { out.push(<div key={`g${i}`} className="md-gap" />); i++; continue }
      // GFM table: header | separator | rows...
      if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
        const header = splitRow(line); const rows: string[][] = []
        let j = i + 2
        while (j < lines.length && lines[j]!.trim().startsWith('|')) { rows.push(splitRow(lines[j]!)); j++ }
        out.push(<div className="md-table-wrap" key={`t${i}`}><table className="md-table"><thead><tr>{header.map((h, hi) => <th key={hi}>{inlineLine(h, hi)}</th>)}</tr></thead><tbody>{rows.map((r, ri) => <tr key={ri}>{header.map((_, ci) => <td key={ci}>{inlineLine(r[ci] ?? '', ci)}</td>)}</tr>)}</tbody></table></div>)
        i = j; continue
      }
      const src = /^(?:来源|Sources?)\s*[:：]\s*(.+)$/i.exec(line)
      if (src && hideSourceLines) { i++; continue }
      if (src) {
        const labeled = [...src[1]!.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)].map(m => ({ label: m[1]!, href: m[2]! }))
        const items = labeled.length ? labeled : src[1]!.split(/\s*[·|]\s*/).map(x => x.trim()).filter(Boolean).map(u => ({ label: shortUrl(u), href: /^https?:\/\//i.test(u) ? u : `https://${u}` }))
        if (items.length > 0) {
          out.push(<details key={i} className="msg-list md-source-details" open={items.length <= 5}><summary>来源 · {items.length}</summary><ul className="msg-list-ul src-list">{items.map((it, ui) => <li key={ui}>{isFileTarget(it.href) ? <FileChip path={normPath(it.href)} label={it.label} /> : <LinkChip href={it.href} label={it.label} />}</li>)}</ul></details>)
          i++; continue
        }
      }
      // A line made purely of markdown links (separated by 、 , · or spaces) → vertical sources/files list.
      const linksInLine = [...line.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)]
      if (linksInLine.length >= 2) {
        const rest = line.replace(/\[[^\]]+\]\([^)\s]+\)/g, '').replace(/[、,，;；·|\s]+/g, '')
        if (!rest) {
          const items = linksInLine.map(m => ({ label: m[1]!, href: m[2]! }))
          const allFiles = items.every(it => isFileTarget(it.href))
          out.push(<details key={i} className="msg-list md-source-details" open={items.length <= 5}><summary>{(allFiles ? '文件更改' : '来源')} · {items.length}</summary><ul className="msg-list-ul src-list">{items.map((it, ui) => <li key={ui}>{isFileTarget(it.href) ? <FileChip path={normPath(it.href)} label={it.label} /> : <LinkChip href={it.href} label={it.label} />}</li>)}</ul></details>)
          i++; continue
        }
      }
      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { out.push(<hr key={i} className="md-hr" />); i++; continue }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line)
      if (heading) { const lvl = heading[1]!.length; const Tag = (`h${Math.min(4, lvl + 1)}`) as 'h2'; out.push(<Tag key={i} className={`md-heading md-h${lvl}`}>{inlineLine(heading[2]!, i)}</Tag>); i++; continue }
      const quote = /^\s*>\s?(.*)$/.exec(line)
      if (quote) { out.push(<blockquote key={i} className="md-quote">{inlineLine(quote[1]!, i)}</blockquote>); i++; continue }
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line)
      if (ul) { out.push(<div key={i} className="md-li md-ul"><span className="md-bullet">•</span><span>{inlineLine(ul[1]!, i)}</span></div>); i++; continue }
      const ol = /^\s*(\d+)[.)]\s+(.*)$/.exec(line)
      if (ol) { out.push(<div key={i} className="md-li md-ol"><span className="md-bullet">{ol[1]}.</span><span>{inlineLine(ol[2]!, i)}</span></div>); i++; continue }
      out.push(<div key={i} className="md-p">{inlineLine(line, i)}</div>); i++
    }
    return out
  }
  return <>{parts.map((p, pi) => p.code !== undefined ? <pre className={`md-code lang-${p.lang || 'text'}`} key={pi}><div className="md-lang">{p.lang || 'code'}</div><code>{highlightCode(p.code)}</code></pre> : <div className="md-body" key={pi}>{renderBody(String(p.body || ''))}</div>)}</>
}
