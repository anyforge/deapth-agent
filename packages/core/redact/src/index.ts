/**
 * @deapth/redact — output redaction service
 *
 * Adapted from the core patterns (regex + pattern library) of Hermes `agent/redact.py`:
 *   - vendor API key prefixes (sk- / ghp_ / AIza / AKIA / glpat- / ...)
 *   - ENV / config / JSON / repr assignment fields (`KEY=value`, `"apiKey": "..."`)
 *   - database connection strings / URL userinfo / bare tokens / JWT / Telegram tokens / PEM private keys
 *   - command-line secret flags (`--password=...`, `--token ...`, `docker login -p ...`)
 *   - Authorization / X-Api-Key request headers
 *   - PII: emails + E.164 phone numbers
 *
 * Semantics (adapted from Hermes): credentials never enter context/logs/sessions. Short tokens are fully masked; vendor-prefix keys
 * use a non-reusable sentinel `«redacted:…»` (no write-back-able head/tail chars, preventing the model from writing a truncated form back into config).
 */

import { Context, Service } from '@deapth/cordis'

export interface RedactConfig {
  /** Whether redaction is enabled (default true, safe default, adapted from Hermes `security.redact_secrets`). */
  enabled?: boolean
  /** Whether to redact PII (emails/phones, default true). */
  redactPii?: boolean
}

// ---------------------------------------------------------------------------
// pattern library (extensible: id + kind + source)
// ---------------------------------------------------------------------------

export type RedactionKind =
  | 'api-key'
  | 'token'
  | 'password'
  | 'connection-string'
  | 'email'
  | 'phone'
  | 'jwt'
  | 'private-key'

export interface RedactionPattern {
  id: string
  kind: RedactionKind
  description: string
  /** Raw regex fragment (the body of a prefix pattern, without guards). */
  source: string
}

/** Known vendor API-key prefixes (a precise adapted subset of Hermes `_PREFIX_PATTERNS`). */
export const PREFIX_PATTERNS: RedactionPattern[] = [
  { id: 'sk-generic', kind: 'api-key', description: 'OpenAI/通用 sk- 密钥', source: 'sk-[A-Za-z0-9_-](?:\\.?[A-Za-z0-9_-]){9,}' },
  { id: 'ctx7', kind: 'api-key', description: 'Context7 API key', source: 'ctx7sk-[A-Za-z0-9_-]{10,}' },
  { id: 'github-pat-classic', kind: 'token', description: 'GitHub PAT (classic)', source: 'ghp_[A-Za-z0-9]{10,}' },
  { id: 'github-pat-fg', kind: 'token', description: 'GitHub PAT (fine-grained)', source: 'github_pat_[A-Za-z0-9_]{10,}' },
  { id: 'github-oauth', kind: 'token', description: 'GitHub OAuth token', source: 'gho_[A-Za-z0-9]{10,}' },
  { id: 'github-user', kind: 'token', description: 'GitHub user-to-server token', source: 'ghu_[A-Za-z0-9]{10,}' },
  { id: 'github-server', kind: 'token', description: 'GitHub server-to-server token', source: 'ghs_[A-Za-z0-9]{10,}' },
  { id: 'github-refresh', kind: 'token', description: 'GitHub refresh token', source: 'ghr_[A-Za-z0-9]{10,}' },
  { id: 'slack-app', kind: 'token', description: 'Slack app-level token', source: 'xapp-\\d+-[A-Za-z0-9-]{10,}' },
  { id: 'slack-xox', kind: 'token', description: 'Slack bot/app/user token', source: 'xox[baprs]-[A-Za-z0-9-]{10,}' },
  { id: 'google-api', kind: 'api-key', description: 'Google API key', source: 'AIza[A-Za-z0-9_-]{30,}' },
  { id: 'google-oauth-secret', kind: 'token', description: 'Google OAuth client secret', source: 'GOCSPX-[A-Za-z0-9_-]{8,}' },
  { id: 'google-oauth-access', kind: 'token', description: 'Google OAuth access token', source: 'ya29\\.(?:[a-z]\\.)?[A-Za-z0-9_-]{20,}' },
  { id: 'google-gemini', kind: 'token', description: 'Google Gemini auth key', source: 'AQ\\.[A-Za-z0-9_-]{40,}' },
  { id: 'google-refresh', kind: 'token', description: 'Google OAuth refresh token', source: '1//0[A-Za-z0-9_-]{20,}' },
  { id: 'perplexity', kind: 'api-key', description: 'Perplexity API key', source: 'pplx-[A-Za-z0-9]{10,}' },
  { id: 'fal', kind: 'api-key', description: 'Fal.ai key', source: 'fal_[A-Za-z0-9_-]{10,}' },
  { id: 'firecrawl', kind: 'api-key', description: 'Firecrawl key', source: 'fc-[A-Za-z0-9]{10,}' },
  { id: 'browserbase', kind: 'api-key', description: 'BrowserBase key', source: 'bb_live_[A-Za-z0-9_-]{10,}' },
  { id: 'codex-encrypted', kind: 'token', description: 'Codex encrypted token', source: 'gAAAA[A-Za-z0-9_=-]{20,}' },
  { id: 'aws-access-key', kind: 'api-key', description: 'AWS Access Key ID', source: 'AKIA[A-Z0-9]{16}' },
  { id: 'stripe-live', kind: 'api-key', description: 'Stripe secret key (live)', source: 'sk_live_[A-Za-z0-9]{10,}' },
  { id: 'stripe-test', kind: 'api-key', description: 'Stripe secret key (test)', source: 'sk_test_[A-Za-z0-9]{10,}' },
  { id: 'stripe-restricted', kind: 'api-key', description: 'Stripe restricted key', source: 'rk_live_[A-Za-z0-9]{10,}' },
  { id: 'sendgrid', kind: 'api-key', description: 'SendGrid API key', source: 'SG\\.[A-Za-z0-9_-]{22,}\\.[A-Za-z0-9_-]{10,}' },
  { id: 'huggingface', kind: 'token', description: 'HuggingFace token', source: 'hf_[A-Za-z0-9]{10,}' },
  { id: 'replicate', kind: 'token', description: 'Replicate API token', source: 'r8_[A-Za-z0-9]{10,}' },
  { id: 'npm', kind: 'token', description: 'npm access token', source: 'npm_[A-Za-z0-9]{10,}' },
  { id: 'pypi', kind: 'token', description: 'PyPI API token', source: 'pypi-[A-Za-z0-9_-]{10,}' },
  { id: 'digitalocean-pat', kind: 'token', description: 'DigitalOcean PAT', source: 'dop_v1_[A-Za-z0-9]{10,}' },
  { id: 'digitalocean-oauth', kind: 'token', description: 'DigitalOcean OAuth', source: 'doo_v1_[A-Za-z0-9]{10,}' },
  { id: 'elevenlabs', kind: 'api-key', description: 'ElevenLabs TTS key', source: 'sk_[A-Za-z0-9_]{10,}' },
  { id: 'tavily', kind: 'api-key', description: 'Tavily key', source: 'tvly-(?:[A-Za-z0-9]{1,8}-){0,3}[A-Za-z0-9]{10,}' },
  { id: 'exa', kind: 'api-key', description: 'Exa search API key', source: 'exa_[A-Za-z0-9]{10,}' },
  { id: 'groq', kind: 'api-key', description: 'Groq Cloud API key', source: 'gsk_[A-Za-z0-9]{10,}' },
  { id: 'matrix', kind: 'token', description: 'Matrix access token', source: 'syt_[A-Za-z0-9]{10,}' },
  { id: 'retaindb', kind: 'api-key', description: 'RetainDB API key', source: 'retaindb_[A-Za-z0-9]{10,}' },
  { id: 'hindsight', kind: 'api-key', description: 'Hindsight API key', source: 'hsk-[A-Za-z0-9]{10,}' },
  { id: 'mem0', kind: 'api-key', description: 'Mem0 Platform API key', source: 'mem0_[A-Za-z0-9]{10,}' },
  { id: 'byterover', kind: 'api-key', description: 'ByteRover API key', source: 'brv_[A-Za-z0-9]{10,}' },
  { id: 'xai', kind: 'api-key', description: 'xAI (Grok) API key', source: 'xai-[A-Za-z0-9]{30,}' },
  { id: 'notion', kind: 'token', description: 'Notion internal integration token', source: 'ntn_[A-Za-z0-9]{10,}' },
  { id: 'fireworks', kind: 'api-key', description: 'Fireworks AI API key', source: 'fw-[A-Za-z0-9]{30,}' },
  { id: 'fireworks-2', kind: 'api-key', description: 'Fireworks AI API key', source: 'fw_[A-Za-z0-9]{30,}' },
  { id: 'fireworks-project', kind: 'api-key', description: 'Fireworks AI project key', source: 'fpk_[A-Za-z0-9]{30,}' },
  { id: 'gitlab-pat', kind: 'token', description: 'GitLab personal access token', source: 'glpat-[A-Za-z0-9_\\-]{10,}' },
  { id: 'gitlab-oauth', kind: 'token', description: 'GitLab OAuth secret', source: 'gloas-[A-Za-z0-9_\\-]{10,}' },
  { id: 'gitlab-deploy', kind: 'token', description: 'GitLab deploy token', source: 'gldt-[A-Za-z0-9_\\-]{10,}' },
  { id: 'gitlab-runner', kind: 'token', description: 'GitLab runner auth token', source: 'glrt-[A-Za-z0-9_.\\-]{10,}' },
  { id: 'gitlab-cicd', kind: 'token', description: 'GitLab CI/CD job token', source: 'glcbt-[A-Za-z0-9_\\-]{10,}' },
  { id: 'gitlab-trigger', kind: 'token', description: 'GitLab pipeline trigger token', source: 'glptt-[A-Za-z0-9_\\-]{10,}' },
  { id: 'grafana-sa', kind: 'token', description: 'Grafana service-account token', source: 'glsa_[A-Za-z0-9]{10,}(?:_[A-Fa-f0-9]{8})?' },
  { id: 'langfuse-pk', kind: 'api-key', description: 'Langfuse public key', source: 'pk-lf-[A-Za-z0-9\\-]{8,}' },
]

/** Known prefix literals (labels for the non-reusable sentinel, longest-match first). */
const PREFIX_LITERALS: string[] = [
  'github_pat_', 'ctx7sk-', 'sk_live_', 'sk_test_', 'rk_live_', 'dop_v1_', 'doo_v1_',
  'pk-lf-', 'gloas-', 'gldt-', 'glrt-', 'glrtr-', 'glcbt-', 'glptt-', 'glft-', 'glimt-',
  'glagent-', 'glsoat-', 'glffct-', 'glwt-', 'glpat-', 'GR1348941', 'bb_live_', 'retaindb_',
  'GOCSPX-', 'xapp-', 'xox', 'AIza', 'ya29.', 'AQ.', '1//0', 'pplx-', 'fal_', 'fc-',
  'gAAAA', 'AKIA', 'SG.', 'hf_', 'r8_', 'npm_', 'pypi-', 'sk_', 'sk-', 'ghp_', 'gho_',
  'ghu_', 'ghs_', 'ghr_', 'tvly-', 'exa_', 'gsk_', 'syt_', 'hsk-', 'mem0_', 'brv_', 'xai-',
  'ntn_', 'fw-', 'fw_', 'fpk_', 'glsa_',
]

// ---------------------------------------------------------------------------
// basic masking
// ---------------------------------------------------------------------------

const DISPLAY_CONTROL_RE = /[\x00-\x1f\x7f\x80-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2064]/g

/** Mask one secret value (shorter than floor → placeholder; otherwise keep head/tail). */
export function maskSecret(
  value: string,
  opts: { head?: number; tail?: number; floor?: number; placeholder?: string } = {},
): string {
  const { head = 6, tail = 4, floor = 18, placeholder = '***' } = opts
  const stripped = value ? value.replace(DISPLAY_CONTROL_RE, '') : value
  if (!stripped) return ''
  return stripped.length < floor ? placeholder : `${stripped.slice(0, head)}...${stripped.slice(-tail)}`
}

/** Non-reusable sentinel: keep only the vendor-prefix label, no write-back-able head/tail chars (adapted from Hermes `_mask_token_nonreusable`). */
function maskPrefixToken(token: string): string {
  const label = PREFIX_LITERALS.filter((p) => token.startsWith(p)).sort((a, b) => b.length - a.length)[0]
  return label ? `«redacted:${label}…»` : '«redacted-secret»'
}

// ---------------------------------------------------------------------------
// compiled regexes
// ---------------------------------------------------------------------------

const PREFIX_RE = new RegExp(
  `(?<![A-Za-z0-9])(${PREFIX_PATTERNS.map((p) => `(?:${p.source})(?![A-Za-z0-9])`).join('|')})`,
  'g',
)

const SECRET_KEYWORD = 'api_?key|key|token|secret|password|passwd|pass|pw|credential|auth'

const ENV_ASSIGN_RE = new RegExp(
  `([A-Za-z0-9_]{0,50}(?:${SECRET_KEYWORD})[A-Za-z0-9_]{0,50})(\\s*=\\s*)(['"]?)(\\S+)\\3`,
  'gi',
)

/** Dotted/hyphenated config keys (`spring.datasource.password=x`, `db-password = x`). */
const CFG_ASSIGN_RE = new RegExp(
  `(?<![A-Za-z0-9_.\\-])([A-Za-z0-9_.\\-]{0,80}(?:${SECRET_KEYWORD})[A-Za-z0-9_.\\-]{0,80})(\\s*=\\s*)(['"]?)([^\\s&'"]+?)\\3(?=[\\s&]|$)`,
  'gi',
)

const JSON_ANY_KEY_RE = /"([A-Za-z0-9_.\-]{1,128})"\s*:\s*"((?:[^"\\\n]|\\.)*)"/g
const JSON_ANY_KEY_ESCAPED_RE = /(\\+)("([A-Za-z0-9_.\-]{1,128})\2")\s*:\s*\2"([^"\\\n]+)\2"/g

const PYTHON_REPR_RE = /'([A-Za-z_][A-Za-z0-9_]*)'\s*:\s*(?:[bB]?'((?:\\.|[^'\\])+)'|[bB]?"((?:\\.|[^"\\])+)")/g

const DB_CONNSTR_RE = /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^:\s]*:)([^@\s]+)(@)/gi
const URL_BARE_TOKEN_RE = /((?:https?|wss?|git|ssh|ftp|ftps|sftp):\/\/)([^\s:@/"']{8,})(@[^\s]+)/gi
const URL_USERINFO_RE = /((?:https?|wss?|ftp):\/\/)([^/\s:@]+):([^/\s@]+)(@)/gi

const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_=-]{4,}){0,2}/g
const TELEGRAM_RE = /(?<![A-Za-z_\d])(bot)?(\d{8,}):([-A-Za-z0-9_]{30,})/g
const PRIVATE_KEY_RE = /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g

const AUTH_HEADER_RE = /((?:authorization|x-api-key|x-auth-token|api[-_]?key)\s*:\s*)(?:Bearer|Basic|Digest|Token)\s+([^\s,;]+)/gi
const GENERIC_HEADER_RE = /((?:authorization|x-api-key|x-auth-token|api[-_]?key|token)\s*:\s*)([^\s,;]+)/gi

const CLI_FLAG_RE = /(--?(?:password|passwd|passphrase|pass|token|api[-_]?key|apikey|client[-_]?secret|access[-_]?key|account[-_]?key|auth[-_]?token|session[-_]?token|secret|bearer|credential)s?)(\s*=\s*|\s+)([^\s"'`]+|"[^"]*"|'[^']*')/gi
const CLI_LOGIN_P_RE = /(\b(?:docker|podman|nerdctl)\s+login\b[^\n;|&]*?\s-p\s*)([^\s]+)/gi

const EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g
const PHONE_RE = /(?<![0-9A-Za-z_.])(\+[1-9]\d{6,14})(?![A-Za-z0-9])/g

const SENSITIVE_QUERY_PARAMS = new Set([
  'access_token', 'refresh_token', 'id_token', 'token', 'api_key', 'apikey',
  'client_secret', 'password', 'auth', 'jwt', 'session', 'secret', 'key',
  'code', 'signature', 'x-amz-signature', 'x-goog-signature', 'sig', 'usertoken',
])
const STRICT_URL_PARAM_RE = /([?#&;])([A-Za-z0-9_.~+%\-]+)=([^#&;\s"'<>]*)/g

// ---------------------------------------------------------------------------
// key-name classification (adapted from Hermes `is_secret_field_name` / `_key_has_secret_keyword`)
// ---------------------------------------------------------------------------

const PYTHON_REPR_SECRET_KEYS = new Set([
  'access_token', 'refresh_token', 'id_token', 'auth_token', 'token', 'api_key', 'apikey',
  'client_secret', 'secret', 'password', 'passwd', 'private_key', 'credential', 'credentials',
  'authorization', 'bearer', 'secret_value', 'raw_secret', 'secret_input', 'key_material',
])

const CREDENTIAL_SUFFIXES = ['apikey', 'api_key', 'token', 'secret', 'password', 'passwd', 'credential', 'credentials']

const KEY_QUALIFIERS = new Set(['secret', 'private', 'signing', 'encryption', 'encrypt', 'master', 'hmac', 'symmetric', 'access'])

const KEY_KEYWORD_RE = /(?:api|auth|access|refresh|session|secret)[ _.\\-]?(?:key|token)|token|secret|passwd|password|pass|pw|credential|auth|key/gi
const PASSWORD_WORD_RE = /passwd|password/gi

const ALL_CAPS_PROSE = new Set([
  'KEYBOARD', 'KEYCHAIN', 'KEYWORD', 'KEYSTORE', 'KEYSIZE', 'PASSPORT', 'PASSAGE', 'PASSENGER',
  'SECRETARY', 'SECRETARIAT', 'TOKENIZER', 'AUTHOR', 'AUTHORITY', 'AUTHORED', 'PASSWORDLESS',
])

function isWordStart(s: string, i: number): boolean {
  if (i === 0) return true
  const prev = s[i - 1]
  const cur = s[i]
  if (!/[A-Za-z]/.test(prev) || (cur === cur.toUpperCase() && prev === prev.toLowerCase())) return true
  return cur === cur.toUpperCase() && prev === prev.toUpperCase() && i + 1 < s.length && /[a-z]/.test(s[i + 1])
}

function isWordEnd(s: string, j: number, allowPlural = true): boolean {
  if (j >= s.length) return true
  const cur = s[j]
  if (!/[A-Za-z]/.test(cur) || (cur === cur.toUpperCase() && /[a-z]/.test(s[j - 1]))) return true
  return allowPlural && /[sS]/.test(cur) && isWordEnd(s, j + 1, false)
}

function keyNameWords(key: string): string[] {
  const spaced = key.replace(/(?<=[a-z0-9])(?=[A-Z])/g, '_')
  return spaced.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
}

/** `…key` field names: a qualifier makes them credentials (`secret_key`/`privateKey`/`signing_key`). */
function isQualifiedKeyName(key: string): boolean {
  const words = keyNameWords(key)
  if (words.length < 2 || words[words.length - 1] !== 'key') return false
  return words.slice(0, -1).some((w) => KEY_QUALIFIERS.has(w))
}

/** Whether a key name is a credential field (adapted from Hermes `is_secret_field_name`). */
export function isSecretFieldName(key: unknown): boolean {
  if (typeof key !== 'string') return false
  const folded = key.toLowerCase()
  if (PYTHON_REPR_SECRET_KEYS.has(folded)) return true
  if (key === key.toUpperCase() && CREDENTIAL_SUFFIXES.some((s) => key.endsWith(s.toUpperCase()))) return true
  if (CREDENTIAL_SUFFIXES.some((s) => folded.endsWith(s))) return true
  return isQualifiedKeyName(key)
}

/** Whether an assignment key contains a credential keyword (word boundary + embedded all-caps + glued env names). */
function keyHasSecretKeyword(key: string): boolean {
  if (/^(PGPASSWORD|MYSQL_PWD|SSHPASS)$/i.test(key)) return true
  for (const m of key.matchAll(KEY_KEYWORD_RE)) {
    if (isWordStart(key, m.index) && isWordEnd(key, m.index + m[0].length)) return true
  }
  for (const m of key.matchAll(PASSWORD_WORD_RE)) {
    if (isWordEnd(key, m.index + m[0].length)) return true
  }
  if (/^[A-Z0-9_]+$/.test(key) && KEY_KEYWORD_RE.test(key) && !ALL_CAPS_PROSE.has(key)) return true
  return false
}

/** Values that are programmatic env refs / variable refs / paths / booleans / already-redacted are skipped. */
function shouldSkipValue(value: string): boolean {
  const v = value.trim()
  if (!v) return true
  if (v === '***' || v.startsWith('«redacted')) return true
  if (/^(os\.(?:getenv|environ)|process\.env|\$ENV\{)/i.test(v)) return true
  if (/^[$<{%]/.test(v)) return true
  if (/^[~/]/.test(v)) return true
  if (/^(true|false|yes|no|on|off|null|none)$/i.test(v)) return true
  if (/^-?\d+$/.test(v)) return true
  return false
}

// ---------------------------------------------------------------------------
// the passes
// ---------------------------------------------------------------------------

function redactPrefixKeys(text: string): string {
  return text.replace(PREFIX_RE, (m) => maskPrefixToken(m))
}

function redactPrivateKeyBlocks(text: string): string {
  if (text.includes('-----BEGIN') && text.includes('-----END')) {
    return text.replace(PRIVATE_KEY_RE, '[REDACTED PRIVATE KEY]')
  }
  return text
}

function redactAssignments(text: string): string {
  // ENV / config assignments (`KEY=value`) — skip URLs containing `://` (query params handled on demand)
  if (text.includes('=') && !text.includes('://')) {
    text = text.replace(ENV_ASSIGN_RE, (m, key: string, sep: string, quote: string, value: string) => {
      if (!keyHasSecretKeyword(key) || shouldSkipValue(value)) return m
      return `${key}${sep}${quote}***${quote}`
    })
    text = text.replace(CFG_ASSIGN_RE, (m, key: string, sep: string, quote: string, value: string) => {
      if (!keyHasSecretKeyword(key) || shouldSkipValue(value)) return m
      return `${key}${sep}${quote}***${quote}`
    })
  }
  // JSON fields (any key, judged by isSecretFieldName) — independent of `=`, runs standalone.
  if (text.includes(':') && text.includes('"')) {
    text = text.replace(JSON_ANY_KEY_RE, (m, key: string, value: string) => {
      if (!isSecretFieldName(key) || shouldSkipValue(value)) return m
      return `"${key}": "***"`
    })
    if (text.includes('\\"')) {
      text = text.replace(JSON_ANY_KEY_ESCAPED_RE, (m, esc: string, _qk: string, key: string, value: string) => {
        if (!isSecretFieldName(key)) return m
        return `${esc}"${key}${esc}": ${esc}"***${esc}"`
      })
    }
  }
  // Python repr fields (single quotes, invisible to the JSON rules).
  if (text.includes(':') && text.includes("'")) {
    text = text.replace(PYTHON_REPR_RE, (m, key: string, singleValue: string | undefined, doubleValue: string | undefined) => {
      if (!isSecretFieldName(key)) return m
      const value = singleValue !== undefined ? singleValue : doubleValue
      if (value !== undefined && shouldSkipValue(value)) return m
      return `'${key}': '***'`
    })
  }
  return text
}

function redactConnectionStrings(text: string): string {
  if (!text.includes('://') && !text.includes('//')) return text
  text = text.replace(DB_CONNSTR_RE, '$1***$3')
  text = text.replace(URL_BARE_TOKEN_RE, '$1***$3')
  text = text.replace(URL_USERINFO_RE, '$1$2:***$4')
  return text
}

function redactHeadersAndTokens(text: string): string {
  if (text.includes(':')) {
    text = text.replace(AUTH_HEADER_RE, '$1***')
    text = text.replace(TELEGRAM_RE, (m, bot: string | undefined, id: string, _body: string) => `${bot ?? ''}${id}:***`)
  }
  return text
}

function redactCliSecrets(text: string): string {
  if (text.includes('--') || text.includes(' -')) {
    text = text.replace(CLI_FLAG_RE, (m, flag: string, sep: string, value: string) => {
      const stripped = value.replace(/^['"]|['"]$/g, '')
      if (!stripped || shouldSkipValue(stripped)) return m
      return `${flag}${sep}***`
    })
    text = text.replace(CLI_LOGIN_P_RE, (m, prefix: string, value: string) => {
      if (shouldSkipValue(value)) return m
      return `${prefix}***`
    })
  }
  return text
}

function redactStrictUrlParams(text: string): string {
  return text.replace(STRICT_URL_PARAM_RE, (m, sep: string, name: string, value: string) => {
    const folded = name.toLowerCase().replace(/-/g, '_')
    if (!SENSITIVE_QUERY_PARAMS.has(folded) && !SENSITIVE_QUERY_PARAMS.has(name.toLowerCase())) return m
    return `${sep}${name}=***`
  })
}

function redactPii(text: string): string {
  text = text.replace(EMAIL_RE, (m) => {
    const at = m.lastIndexOf('@')
    return `***@${m.slice(at + 1)}`
  })
  text = text.replace(PHONE_RE, (m) => `${m.slice(0, 4)}****${m.slice(-4)}`)
  return text
}

// ---------------------------------------------------------------------------
// main entry + Service
// ---------------------------------------------------------------------------

export interface RedactOptions {
  /** force: the safety boundary (persistence/export) additionally enables URL query-param masking. */
  force?: boolean
}

/** Apply all redaction patterns to an arbitrary string (idempotent, safe default). */
export function redactSensitiveText(text: string, opts: RedactOptions = {}): string {
  if (text == null) return text
  if (typeof text !== 'string') text = String(text)
  if (!text) return text
  text = redactPrivateKeyBlocks(text)
  if (PREFIX_LITERALS.some((p) => text.includes(p))) text = redactPrefixKeys(text)
  text = redactAssignments(text)
  text = redactCliSecrets(text)
  text = redactHeadersAndTokens(text)
  text = redactConnectionStrings(text)
  if (text.includes('eyJ')) text = text.replace(JWT_RE, () => '***')
  if (opts.force) text = redactStrictUrlParams(text)
  return text
}

export class RedactService extends Service {
  readonly enabled: boolean
  readonly redactPii: boolean

  constructor(ctx: Context, config: RedactConfig = {}) {
    super(ctx, 'redact')
    this.enabled = config.enabled ?? true
    this.redactPii = config.redactPii ?? true
  }

  /** Redact a text snippet (called at tool-result/log/session boundaries). Credentials never enter context/logs/sessions. */
  redact(text: string, opts: RedactOptions = {}): string {
    if (!this.enabled) return text
    let out = redactSensitiveText(text, opts)
    if (this.redactPii) out = redactPii(out)
    return out
  }
}

export default RedactService

declare module '@deapth/cordis' {
  interface Context {
    redact: RedactService
  }
}
