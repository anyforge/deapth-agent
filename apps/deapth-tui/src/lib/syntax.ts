import type { Theme } from '../theme.js'

export type Token = [string, string]

interface LangSpec {
  /** Line-comment markers. */
  comments: string[]
  /** Block comment delimiter pairs (C-style, triple quotes, markup comments). */
  block?: Array<[string, string]>
  /** Block string delimiters (Python triple quotes, etc.). */
  blockString?: Array<[string, string]>
  keywords: Set<string>
}

const KW = (s: string) => new Set(s.split(/\s+/).filter(Boolean))

const TS = KW(`
  abstract as async await break case catch class const continue debugger default delete do else enum export extends
  false finally for from function get if implements import in instanceof interface is let new null of package private
  protected public readonly return set static super switch this throw true try type typeof undefined var void while
  with yield
`)

const PY = KW(`
  False None True and as assert async await break class continue def del elif else except finally for from global if
  import in is lambda nonlocal not or pass raise return try while with yield match case
`)

const SH = KW(`
  if then else elif fi for in do done while until case esac function return break continue local export readonly
  declare typeset
`)

const GO = KW(`
  break case chan const continue default defer else fallthrough for func go goto if import interface map package range
  return select struct switch type var nil true false
`)

const RUST = KW(`
  as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut
  pub ref return self Self static struct super trait true type unsafe use where while yield
`)

const SQL = KW(`
  select from where and or not in is null as by group order limit offset insert into values update set delete create
  table drop alter add column primary key foreign references join left right inner outer on distinct union all
  having case when then else end
`)

const C = KW(`
  auto break case char const continue default do double else enum extern float for goto if inline int long register
  restrict return short signed sizeof static struct switch typedef union unsigned void volatile while
`)

const CPP = KW(`
  auto break case char const constexpr continue default delete do double else enum explicit extern false float for
  friend goto if inline int long mutable namespace new nullptr operator private protected public return short signed
  sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile
  while class
`)

const JAVA = KW(`
  abstract assert boolean break byte case catch char class const continue default do double else enum extends final
  finally float for goto if implements import instanceof int interface long native new package private protected
  public return short static strictfp super switch synchronized this throw throws transient try void volatile while
  true false null var record sealed yield
`)

const KOTLIN = KW(`
  as break class continue do else false for fun if in interface is null object package return super this throw true
  try typealias typeof val var when while by catch constructor delegate dynamic field file finally get import init
  param property receiver set where actual abstract annotation companion const crossinline data enum expect external
  final infix inline inner internal lateinit noinline open operator out override private protected public reified
  sealed suspend tailrec vararg
`)

const CSHARP = KW(`
  abstract as base bool break byte case catch char checked class const continue decimal default delegate do double
  else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is
  lock long namespace new null object operator out override params private protected public readonly ref return sbyte
  sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe
  ushort using virtual void volatile while async await var record
`)

const SWIFT = KW(`
  associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private
  protocol public static struct subscript typealias var break case continue default defer do else fallthrough for
  guard if in repeat return switch where while as Any catch false is nil rethrows super self Self throw throws true
  try
`)

const PHP = KW(`
  abstract and array as break callable case catch class clone const continue declare default die do echo else elseif
  empty enddeclare endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function
  global goto if implements include include_once instanceof insteadof interface isset list match namespace new or
  print private protected public readonly require require_once return static switch throw trait try unset use var
  while xor yield true false null
`)

const RUBY = KW(`
  alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo
  rescue retry return self super then true undef unless until when while yield require require_relative attr_reader
  attr_writer attr_accessor
`)

const CSS = KW(`
  important media supports keyframes font-face import charset from to and not only screen print all
`)

const HTML = KW(`DOCTYPE html head body script style div span a p img ul ol li table tr td th form input button`)

const TOML = KW(`true false inf nan`)

const DOCKER = KW(`
  FROM RUN CMD LABEL EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL
  MAINTAINER AS
`)

const LUA = KW(`
  and break do else elseif end false for function goto if in local nil not or repeat return then true until while
`)

const LANGS: Record<string, LangSpec> = {
  go: { comments: ['//'], block: [['/*', '*/']], keywords: GO },
  json: { comments: [], keywords: KW('true false null') },
  py: { comments: ['#'], blockString: [['"""', '"""'], ["'''", "'''"]], keywords: PY },
  rust: { comments: ['//'], block: [['/*', '*/']], keywords: RUST },
  sh: { comments: ['#'], keywords: SH },
  sql: { comments: ['--'], block: [['/*', '*/']], keywords: SQL },
  ts: { comments: ['//'], block: [['/*', '*/']], keywords: TS },
  yaml: { comments: ['#'], keywords: KW('true false null yes no on off') },
  c: { comments: ['//'], block: [['/*', '*/']], keywords: C },
  cpp: { comments: ['//'], block: [['/*', '*/']], keywords: CPP },
  java: { comments: ['//'], block: [['/*', '*/']], keywords: JAVA },
  kotlin: { comments: ['//'], block: [['/*', '*/']], keywords: KOTLIN },
  csharp: { comments: ['//'], block: [['/*', '*/']], keywords: CSHARP },
  swift: { comments: ['//'], block: [['/*', '*/']], keywords: SWIFT },
  php: { comments: ['//', '#'], block: [['/*', '*/']], keywords: PHP },
  ruby: { comments: ['#'], keywords: RUBY },
  css: { comments: [], block: [['/*', '*/']], keywords: CSS },
  html: { comments: [], block: [['<!--', '-->']], keywords: HTML },
  toml: { comments: ['#'], keywords: TOML },
  dockerfile: { comments: ['#'], keywords: DOCKER },
  lua: { comments: ['--'], block: [['--[[', ']]']], keywords: LUA }
}

const ALIAS: Record<string, string> = {
  bash: 'sh',
  cxx: 'cpp',
  'c++': 'cpp',
  cc: 'c',
  cs: 'csharp',
  docker: 'dockerfile',
  htm: 'html',
  javascript: 'ts',
  js: 'ts',
  jsx: 'ts',
  mjs: 'ts',
  cjs: 'ts',
  kt: 'kotlin',
  kts: 'kotlin',
  mysql: 'sql',
  postgres: 'sql',
  psql: 'sql',
  python: 'py',
  rb: 'ruby',
  rs: 'rust',
  scss: 'css',
  less: 'css',
  shell: 'sh',
  tsx: 'ts',
  typescript: 'ts',
  xml: 'html',
  svg: 'html',
  vue: 'html',
  yml: 'yaml',
  zsh: 'sh'
}

const resolve = (lang: string): LangSpec | null => LANGS[ALIAS[lang] ?? lang] ?? null

export const isHighlightable = (lang: string): boolean => resolve(lang) !== null

const TOKEN_RE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\b\d+(?:\.\d+)?\b|[A-Za-z_$][\w$-]*/g

function highlightPlain(line: string, spec: LangSpec, t: Theme): Token[] {
  const tokens: Token[] = []
  let last = 0

  for (const m of line.matchAll(TOKEN_RE)) {
    const start = m.index ?? 0
    if (start > last) tokens.push(['', line.slice(last, start)])
    const tok = m[0]
    const ch = tok[0]!

    if (ch === '"' || ch === "'" || ch === '`') {
      tokens.push([t.color.syntaxString, tok])
    } else if (ch >= '0' && ch <= '9') {
      tokens.push([t.color.syntaxNumber, tok])
    } else if (spec.keywords.has(tok)) {
      tokens.push([t.color.syntaxKeyword, tok])
    } else if (/^(string|number|boolean|void|any|unknown|never|object|bigint|symbol|int|char|float|double|long|bool)$/.test(tok)) {
      tokens.push([t.color.syntaxType, tok])
    } else if (line.slice(start + tok.length).trimStart().startsWith('(')) {
      tokens.push([t.color.syntaxFunction, tok])
    } else if (/^[A-Z]/.test(tok)) {
      tokens.push([t.color.syntaxType, tok])
    } else {
      tokens.push(['', tok])
    }
    last = start + tok.length
  }

  if (last < line.length) tokens.push(['', line.slice(last)])
  return tokens
}

export function highlightLine(line: string, lang: string, t: Theme): Token[] {
  const spec = resolve(lang)
  if (!spec) return [['', line]]
  const trimmed = line.trimStart()
  if (spec.comments.some((c) => trimmed.startsWith(c))) return [[t.color.syntaxComment, line]]
  return highlightPlain(line, spec, t)
}

/**
 * Multi-line highlighting: maintain cross-line block-comment state (/* *\/, <!-- -->, Python triple-quote, Lua --[[ ]]).
 * Returns the token list per line, for per-line code-block rendering in markdown.
 */
function findNextDelimiter(
  text: string,
  from: number,
  spec: LangSpec
): { kind: 'line' | 'block' | 'block-string' | 'template'; idx: number; pair?: [string, string] } | null {
  let i = from
  while (i < text.length) {
    const ch = text[i]!
    // Block string openers (Python triple quotes) must be checked before quote skipping.
    for (const pair of spec.blockString ?? []) {
      if (text.startsWith(pair[0], i)) return { kind: 'block-string', idx: i, pair }
    }
    if (ch === '`') {
      const close = findClosingQuote(text, i + 1, '`')
      if (close < 0) return { kind: 'template', idx: i }
      i = close + 1
      continue
    }
    // Skip quoted strings so `//` inside "http://" is not a comment.
    if (ch === '"' || ch === "'") {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === ch) { j++; break }
        j++
      }
      i = j
      continue
    }
    for (const c of spec.comments) {
      if (text.startsWith(c, i)) return { kind: 'line', idx: i }
    }
    for (const pair of spec.block ?? []) {
      if (text.startsWith(pair[0], i)) return { kind: 'block', idx: i, pair }
    }
    i++
  }
  return null
}

function findClosingQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue }
    if (text[i] === quote) return i
  }
  return -1
}

export function highlightCodeLines(lines: string[], lang: string, t: Theme): Token[][] {
  const spec = resolve(lang)
  if (!spec) return lines.map((l) => [['', l]])
  const out: Token[][] = []
  let openBlock: { pair: [string, string]; color: string } | null = null
  let openTemplate = false

  for (const line of lines) {
    const text = line
    const tokens: Token[] = []
    let pos = 0

    // TS/JS multi-line template string continuation
    if (openTemplate) {
      const close = findClosingQuote(text, 0, '`')
      if (close < 0) {
        tokens.push([t.color.syntaxString, text])
        out.push(tokens)
        continue
      }
      tokens.push([t.color.syntaxString, text.slice(0, close + 1)])
      pos = close + 1
      openTemplate = false
    }

    while (pos < text.length) {
      if (openBlock) {
        const idx = text.indexOf(openBlock.pair[1], pos)
        if (idx < 0) {
          tokens.push([openBlock.color, text.slice(pos)])
          pos = text.length
          break
        }
        const end = idx + openBlock.pair[1].length
        tokens.push([openBlock.color, text.slice(pos, end)])
        pos = end
        openBlock = null
        continue
      }

      if (text[pos] === '`') {
        const close = findClosingQuote(text, pos + 1, '`')
        if (close < 0) {
          tokens.push([t.color.syntaxString, text.slice(pos)])
          openTemplate = true
          pos = text.length
          break
        }
        tokens.push([t.color.syntaxString, text.slice(pos, close + 1)])
        pos = close + 1
        continue
      }

      const delim = findNextDelimiter(text, pos, spec)
      if (!delim) {
        tokens.push(...highlightPlain(text.slice(pos), spec, t))
        break
      }
      if (delim.idx > pos) tokens.push(...highlightPlain(text.slice(pos, delim.idx), spec, t))
      if (delim.kind === 'line') {
        tokens.push([t.color.syntaxComment, text.slice(delim.idx)])
        pos = text.length
        break
      }
      if (delim.kind === 'template') {
        tokens.push([t.color.syntaxString, text.slice(delim.idx)])
        openTemplate = true
        pos = text.length
        break
      }
      const pair = delim.pair!
      const color = delim.kind === 'block-string' ? t.color.syntaxString : t.color.syntaxComment
      const after = delim.idx + pair[0].length
      const closeIdx = text.indexOf(pair[1], after)
      if (closeIdx < 0) {
        tokens.push([color, text.slice(delim.idx)])
        openBlock = { pair, color }
        pos = text.length
        break
      }
      const end = closeIdx + pair[1].length
      tokens.push([color, text.slice(delim.idx, end)])
      pos = end
    }

    if (tokens.length === 0) tokens.push(['', ''])
    out.push(tokens)
  }

  return out
}
