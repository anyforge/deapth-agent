/**
 * output_schema structured output (adapted from Hermes `agent/subagents/output_schema.py`):
 * - coerce: accepts an object or JSON string; rejects non-objects / unsupported schemas;
 * - append contract: explicitly requires the final answer to be JSON only (no fence/prose);
 * - validate: extract the JSON candidate + subset JSON-Schema validation (covering common keywords), returning path-carrying errors;
 * - the exactly-once corrective retry is done by the delegate flow, feeding back the error text without re-pasting the schema (the contract is re-appended).
 */
const SUPPORTED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

export interface CoerceResult { schema?: Record<string, unknown>; error?: string }

function typeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function typeMatches(v: unknown, expected: string): boolean {
  const actual = typeOf(v)
  if (expected === 'number') return actual === 'number' || actual === 'integer'
  if (expected === 'integer') return actual === 'integer'
  return actual === expected
}

export function coerceOutputSchema(raw: unknown): CoerceResult {
  if (raw === null || raw === undefined) return {}
  let obj: unknown = raw
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw) } catch { return { error: 'output_schema must be a JSON Schema object, got a non-JSON string.' } }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'output_schema must be a JSON Schema object.' }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: `output_schema must be a JSON Schema object, got ${typeOf(obj)}.` }
  const schema = obj as Record<string, unknown>
  const err = validateSchemaShape(schema, '$')
  if (err) return { error: `output_schema is not a valid supported JSON Schema: ${err}` }
  return { schema }
}

function validateSchemaShape(schema: unknown, path: string): string | null {
  if (typeof schema === 'boolean') return null
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return `${path}: schema must be an object or boolean`
  const s = schema as Record<string, unknown>
  if ('$ref' in s) return `${path}: $ref is not supported in output_schema (inline the schema)`
  if ('type' in s) {
    const t = s.type
    const list = Array.isArray(t) ? t : [t]
    if (!list.length || list.some((x) => typeof x !== 'string' || !SUPPORTED_TYPES.has(x))) return `${path}.type: unsupported type ${JSON.stringify(t)}`
  }
  if ('properties' in s) {
    if (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties)) return `${path}.properties: must be an object`
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
      const e = validateSchemaShape(v, `${path}.properties.${k}`)
      if (e) return e
    }
  }
  if ('required' in s) {
    if (!Array.isArray(s.required) || s.required.some((x) => typeof x !== 'string')) return `${path}.required: must be array of strings`
  }
  if ('items' in s) {
    if (Array.isArray(s.items)) return `${path}.items: tuple items are not supported (use single schema)`
    const e = validateSchemaShape(s.items, `${path}.items`)
    if (e) return e
  }
  if ('additionalProperties' in s && typeof s.additionalProperties !== 'boolean') {
    const e = validateSchemaShape(s.additionalProperties, `${path}.additionalProperties`)
    if (e) return e
  }
  for (const kw of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (kw in s) {
      if (!Array.isArray(s[kw])) return `${path}.${kw}: must be array`
      for (let i = 0; i < (s[kw] as unknown[]).length; i++) {
        const e = validateSchemaShape((s[kw] as unknown[])[i], `${path}.${kw}[${i}]`)
        if (e) return e
      }
    }
  }
  if ('not' in s) {
    const e = validateSchemaShape(s.not, `${path}.not`)
    if (e) return e
  }
  if ('enum' in s && !Array.isArray(s.enum)) return `${path}.enum: must be array`
  return null
}

export function appendOutputContract(base: string | undefined, schema: Record<string, unknown>): string {
  let schemaText: string
  try { schemaText = JSON.stringify(schema, null, 2) } catch { schemaText = String(schema) }
  const block =
    'OUTPUT CONTRACT (machine-validated):\n' +
    'Your FINAL response must be ONLY the JSON value that validates against this JSON Schema — no prose before or after it, ' +
    'no code fence, no explanation. Anything else costs a correction turn and, if it fails again, is reported as schema-invalid.\n' +
    schemaText
  const b = (base ?? '').trimEnd()
  return b ? `${b}\n\n${block}` : block
}

export function extractJsonCandidate(text: string): string {
  let raw = (text ?? '').trim()
  if (raw.startsWith('```')) {
    raw = raw.split('\n').slice(1).join('\n')
    if (raw.trimEnd().endsWith('```')) raw = raw.trimEnd().slice(0, -3)
    raw = raw.trim()
    if (raw.toLowerCase().startsWith('json\n')) raw = raw.split('\n').slice(1).join('\n')
  }
  const spans: Array<{ start: number; candidate: string }> = []
  for (const [opener, closer] of [['{', '}'], ['[', ']']] as const) {
    const start = raw.indexOf(opener)
    const end = raw.lastIndexOf(closer)
    if (start >= 0 && end > start) spans.push({ start, candidate: raw.slice(start, end + 1) })
  }
  spans.sort((a, b) => a.start - b.start)
  for (const s of spans) {
    try { JSON.parse(s.candidate); return s.candidate } catch { /* try next */ }
  }
  return spans[0]?.candidate ?? raw
}

export function validateOutput(text: string, schema: Record<string, unknown>): { valid: boolean; errors: string[]; parsed?: unknown } {
  const candidate = extractJsonCandidate(text ?? '')
  if (!candidate.trim()) return { valid: false, errors: ['Response was empty — expected a JSON value matching the schema.'] }
  let parsed: unknown
  try { parsed = JSON.parse(candidate) } catch (e) { return { valid: false, errors: [`Response is not valid JSON: ${(e as Error)?.message ?? e}`] } }
  const errors: string[] = []
  validateValue(parsed, schema, '$', errors)
  return { valid: errors.length === 0, errors: errors.slice(0, 10), parsed }
}

function validateValue(value: unknown, schema: unknown, path: string, errors: string[]): void {
  if (errors.length >= 10) return
  if (schema === true || schema === undefined) return
  if (schema === false) { errors.push(`${path}: schema rejects every value`); return }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return
  const s = schema as Record<string, unknown>
  if (typeof s.type === 'string' || Array.isArray(s.type)) {
    const types = Array.isArray(s.type) ? s.type as string[] : [s.type as string]
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${path}: expected ${types.join(' | ')}, got ${typeOf(value)}`)
      return
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: must be one of ${JSON.stringify(s.enum)}`)
  }
  if ('const' in s && JSON.stringify(s.const) !== JSON.stringify(value)) errors.push(`${path}: must equal ${JSON.stringify(s.const)}`)
  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength) errors.push(`${path}: shorter than minLength ${s.minLength}`)
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) errors.push(`${path}: longer than maxLength ${s.maxLength}`)
    if (typeof s.pattern === 'string') { try { if (!new RegExp(s.pattern).test(value)) errors.push(`${path}: does not match pattern ${s.pattern}`) } catch { /* invalid pattern ignored */ } }
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) errors.push(`${path}: ${value} < minimum ${s.minimum}`)
    if (typeof s.maximum === 'number' && value > s.maximum) errors.push(`${path}: ${value} > maximum ${s.maximum}`)
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum) errors.push(`${path}: ${value} <= exclusiveMinimum ${s.exclusiveMinimum}`)
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum) errors.push(`${path}: ${value} >= exclusiveMaximum ${s.exclusiveMaximum}`)
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) errors.push(`${path}: fewer than minItems ${s.minItems}`)
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) errors.push(`${path}: more than maxItems ${s.maxItems}`)
    if (s.items !== undefined) for (let i = 0; i < value.length; i++) validateValue(value[i], s.items, `${path}[${i}]`, errors)
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props = (s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties) ? s.properties : {}) as Record<string, unknown>
    const required = Array.isArray(s.required) ? s.required as string[] : []
    for (const key of required) if (!(key in obj)) errors.push(`${path}.${key}: required property missing`)
    for (const [k, v] of Object.entries(obj)) {
      if (k in props) validateValue(v, props[k], `${path}.${k}`, errors)
      else if (s.additionalProperties === false) errors.push(`${path}.${k}: additional property is not allowed`)
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') validateValue(v, s.additionalProperties, `${path}.${k}`, errors)
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) validateValue(value, sub, path, errors)
  if (Array.isArray(s.anyOf)) {
    const ok = s.anyOf.some((sub) => { const e: string[] = []; validateValue(value, sub, path, e); return e.length === 0 })
    if (!ok) errors.push(`${path}: does not match anyOf`)
  }
  if (Array.isArray(s.oneOf)) {
    const matches = s.oneOf.filter((sub) => { const e: string[] = []; validateValue(value, sub, path, e); return e.length === 0 }).length
    if (matches !== 1) errors.push(`${path}: must match exactly one of oneOf (matched ${matches})`)
  }
  if (s.not !== undefined) {
    const e: string[] = []; validateValue(value, s.not, path, e)
    if (e.length === 0) errors.push(`${path}: must not match the "not" schema`)
  }
}

export function buildRetryMessage(errors: readonly string[]): string {
  const errorBlock = errors.map((e) => `- ${e}`).join('\n')
  return (
    'Your previous final response was rejected by the output contract validator. Validation errors:\n' +
    `${errorBlock}\n\n` +
    'Reply with ONLY the corrected JSON value matching the OUTPUT CONTRACT schema from your task context. No prose, no fence, no explanations.'
  )
}
