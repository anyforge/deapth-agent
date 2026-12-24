/**
 * Config schema / normalization / migration (single source of truth).
 *
 * The user file (v2, recommended) is grouped logically:
 *   _config_version → model → agent → tools → security → memory → runtime → system_prompt
 *   (optional extra top-level sections such as computer_use follow the standard groups)
 * On load it's expanded into the internal legacy flat structure (each service keeps reading config.model / config.llm / ...),
 * and legacy v1 flat configs are still read compatibly (auto-normalized in memory, no fields dropped).
 */

export const CONFIG_VERSION = 2

export interface ConfigGroupMeta {
  key: string
  title: string
  titleEn: string
  description: string
}

/** Top-level order (shared by config.example.yaml and UI display). */
export const CONFIG_GROUPS: readonly ConfigGroupMeta[] = [
  { key: 'model', title: '模型', titleEn: 'MODEL', description: '主模型、多 provider、fallback、凭证池、超时与重试' },
  { key: 'agent', title: '智能体与编排', titleEn: 'AGENT & ORCHESTRATION', description: 'agent loop、压缩、规划、自我改进、斜杠命令、子代理/ACP/工作流' },
  { key: 'tools', title: '工具与执行', titleEn: 'TOOLS & EXECUTION', description: '工具并行/输出预算/循环防护、终端、代码执行、浏览器、网页、MCP、粘贴附件' },
  { key: 'security', title: '安全', titleEn: 'SECURITY', description: '脱敏、sandbox、审批门控' },
  { key: 'memory', title: '记忆与知识', titleEn: 'MEMORY & KNOWLEDGE', description: '持久记忆、本体、技能、上下文引擎、数据库' },
  { key: 'runtime', title: '运行时与界面', titleEn: 'RUNTIME & UI', description: '日志、i18n、主题、展示、工作区、cron、插件、进程限制' },
  { key: 'system_prompt', title: '系统提示词', titleEn: 'SYSTEM PROMPT', description: '系统提示词组装与预算' },
]

/** Subsections within v2 groups to split back into the legacy top level (and their target legacy key). */
const GROUP_SUBSECTIONS: Record<string, Record<string, string>> = {
  model: { providers: 'model_providers', fallback: 'fallback', credential_pool: 'credential_pool' },
  agent: { compression: 'compression', slash: 'slash', plan: 'plan', self_improve: 'self_improve', delegation: 'delegation', acp: 'acp', workflow: 'workflow' },
  tools: { output: 'tool_output', loop_guardrails: 'tool_loop_guardrails', terminal: 'terminal', code_execution: 'code_execution', browser: 'browser', web: 'web', mcp: 'mcp', paste: 'paste', attachments: 'attachments' },
  security: { sandbox: 'sandbox', approvals: 'approvals' },
  memory: { skills: 'skills', context: 'context', database: 'database' },
  runtime: { logging: 'logging', i18n: 'i18n', theme: 'theme', display: 'display', workspace: 'workspace', cron: 'cron', plugins: 'plugins' },
}

/** Return undefined when not an object (array/scalar/null). */
function obj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function clone<T>(v: T): T {
  return structuredClone(v)
}

/** Split the v2 group's timeout/retry fields back into legacy llm. */
function splitModelLimits(m: Record<string, unknown>, out: Record<string, unknown>): void {
  const timeouts = obj(m.timeouts)
  const retries = obj(m.retries)
  if (!timeouts && !retries) return
  out.llm = { ...(obj(out.llm) ?? {}), ...(timeouts ?? {}), ...(retries ?? {}) }
  delete m.timeouts
  delete m.retries
}

export interface NormalizeResult {
  config: Record<string, unknown>
  warnings: string[]
  migrated: boolean
}

/**
 * Any config shape → legacy flat DeapthConfig.
 * - v2 groups (subsections within model/agent/tools/security/memory/runtime) are auto-flattened;
 * - legacy v1 flat configs are kept as-is (only a deprecation warning);
 * - on same-name field conflict, the v2 group value wins, with a warning.
 */
export function normalizeConfigShape(raw: Record<string, unknown>): NormalizeResult {
  const out: Record<string, unknown> = clone(raw)
  const warnings: string[] = []
  const declaredVersion = Number(raw._config_version ?? 1)
  let migrated = false
  let groupedLayout = false
  for (const [g, subs] of Object.entries(GROUP_SUBSECTIONS)) {
    const go = obj(raw[g])
    if (go && Object.keys(subs).some((sk) => sk in go)) { groupedLayout = true; break }
  }

  for (const [groupKey, subs] of Object.entries(GROUP_SUBSECTIONS)) {
    const groupRaw = obj(out[groupKey])
    if (!groupRaw) continue
    const group = clone(groupRaw)
    if (groupKey === 'model') splitModelLimits(group, out)
    for (const [subKey, legacyKey] of Object.entries(subs)) {
      if (!(subKey in group)) continue
      const value = group[subKey]
      delete group[subKey]
      if (out[legacyKey] !== undefined && JSON.stringify(out[legacyKey]) !== JSON.stringify(value)) {
        warnings.push(`config: ${groupKey}.${subKey} overrides legacy top-level '${legacyKey}' (v2 group takes precedence)`)
      }
      out[legacyKey] = value
      migrated = true
    }
    // keep the remaining top-level keys inside the group (model main config, agent main config, tools main config, memory main config, runtime main config, etc.)
    out[groupKey] = group
  }

  // canonical: old llm fields kept; new configs go through model.timeouts/retries (already split into out.llm)
  if (declaredVersion < CONFIG_VERSION) {
    if (groupedLayout) warnings.push(`config: v${CONFIG_VERSION} grouped layout detected; normalize to flat in memory (run \`deapth config migrate\`)`)
    else warnings.push(`config: legacy flat layout (v${declaredVersion}); recommended v${CONFIG_VERSION} grouped template (run \`deapth config migrate\`)`)
  }
  out._config_version = CONFIG_VERSION
  return { config: out, warnings, migrated }
}

/** legacy flat → canonical v2 grouping (for `deapth config migrate` to write back). */
export function toCanonicalConfig(flat: Record<string, unknown>): Record<string, unknown> {
  const src = clone(flat)
  const v2: Record<string, unknown> = {}
  v2._config_version = CONFIG_VERSION

  for (const group of CONFIG_GROUPS) {
    const groupKey = group.key
    const subs = GROUP_SUBSECTIONS[groupKey] ?? {}
    const legacyKeys = new Set(Object.values(subs))
    // collect top-level main keys (legacy same-name fields go into the group; e.g. agent/tools/security/memory/runtime/system_prompt)
    const root = src[groupKey]
    // Initialize every group in CONFIG_GROUPS order so generated configs keep the canonical
    // layout (model → agent → tools → security → memory → runtime → system_prompt) even when
    // defaults for a group are supplied via legacy flat subsections later in this function.
    v2[groupKey] = obj(root) ? clone(root) : {}
  }
  const v2Model = (v2.model ?? {}) as Record<string, unknown>
  // model: llm → timeouts/retries; model_providers/fallback/credential_pool → subsections
  const llm = obj(src.llm) ?? {}
  const timeouts: Record<string, unknown> = {}
  const retries: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(llm)) {
    if (k === 'api_timeout_seconds' || k === 'streaming_idle_timeout_seconds' || k === 'idle_timeout_seconds') timeouts[k] = v
    else retries[k] = v
  }
  if (Object.keys(timeouts).length) v2Model.timeouts = { ...(obj(v2Model.timeouts) ?? {}), ...timeouts }
  if (Object.keys(retries).length) v2Model.retries = { ...(obj(v2Model.retries) ?? {}), ...retries }
  for (const [sub, legacyKey] of Object.entries(GROUP_SUBSECTIONS.model)) {
    if (sub === 'providers' || sub === 'fallback' || sub === 'credential_pool') {
      if (src[legacyKey] !== undefined) v2Model[sub] = clone(src[legacyKey])
    }
  }
  v2.model = v2Model

  for (const [groupKey, subs] of Object.entries(GROUP_SUBSECTIONS)) {
    if (groupKey === 'model') continue
    const group = obj(v2[groupKey]) ?? {}
    const legacyRoot = obj(src[groupKey])
    if (legacyRoot) Object.assign(group, clone(legacyRoot))
    for (const [sub, legacyKey] of Object.entries(subs)) {
      if (src[legacyKey] !== undefined) group[sub] = clone(src[legacyKey])
    }
    v2[groupKey] = group
  }
  if (src.system_prompt !== undefined) v2.system_prompt = clone(src.system_prompt)

  // model's top-level main fields merge into model (already handled if legacy had top-level model_providers etc.)
  // clean up legacy keys (top-level keys already collected into groups)
  const consumed = new Set<string>([
    '_config_version', 'model', 'agent', 'tools', 'security', 'memory', 'runtime', 'system_prompt',
    'llm', 'model_providers', 'fallback', 'credential_pool',
    ...Object.values(GROUP_SUBSECTIONS).flatMap((s) => Object.values(s)),
    'command_allowlist',
  ])
  for (const [k, v] of Object.entries(src)) if (!consumed.has(k)) v2[k] = v
  return v2
}
