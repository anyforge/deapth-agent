import { parse, parseDocument } from 'yaml'
import { readFile } from 'node:fs/promises'
import { appendFileSync, readFileSync, renameSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { resolveProfileHome, validateProfileName } from './home.ts'
import { normalizeConfigShape } from './config-schema.ts'
import { fileURLToPath } from 'node:url'
import TimerService from '@deapth/cordis-plugin-timer'
import { SessionStoreService, Session as SessionImpl } from '@deapth/session-store'
import { SessionId, SESSION_FORMAT_VERSION } from '@deapth/session'
import type { Session, SessionHeader } from '@deapth/session'
import { JsonlSessionPersistence } from '@deapth/session-persistence-jsonl'
import { SessionQueryService } from '@deapth/session-query'
import { SessionBridge } from '@deapth/session-bridge'
import { LlmRuntime, CredentialPoolAdapter, resolveProtocol } from '@deapth/llm'
import type { LlmAdapter, CredentialPoolStrategy, FallbackProvider } from '@deapth/llm'
import { OpenAiAdapter } from '@deapth/llm-openai'
import { AnthropicAdapter, GeminiAdapter } from '@deapth/llm-native'
import { ToolsService } from '@deapth/tools'
import { RedactService } from '@deapth/redact'
import { PathScopeService, SandboxPolicyService } from '@deapth/scope'
import { PlatformService } from '@deapth/platform'
import { SubprocessService } from '@deapth/execution-subprocess'
import { CompletionQueueService } from '@deapth/completions'
import { ProcessRegistryService } from '@deapth/execution-shell'
import { AgentLoop } from '@deapth/agent-loop'
import { MemoryService } from '@deapth/memory'
import { SystemPromptService } from '@deapth/system-prompt'
import { PlanModeService } from '@deapth/plan'
import { ComputerUseService } from '@deapth/computer-use'
import { SkillsService } from '@deapth/skills'
import { CuratorService } from '@deapth/curator'
import { CompactionService, CheckpointService } from '@deapth/compaction'
import { SlashService } from '@deapth/slash'
import { DelegateService } from '@deapth/delegate'
import { SubagentService } from '@deapth/subagents'
import { WorkerThreadWorkflowEngine } from '@deapth/workflow-worker-thread'
import { AcpClientService } from '@deapth/acp-client'
import { AcpServerService } from '@deapth/acp-server'
import { SelfImproveService } from '@deapth/self-improve'
import { CronService } from '@deapth/cron'
import { McpService } from '@deapth/mcp'
import { RuntimeService } from '@deapth/runtime'
import { I18nService } from '@deapth/i18n'
import { PluginLoaderService } from '@deapth/plugin-loader'
import { ChannelService } from '@deapth/channel-core'
import { BuiltinToolsService, RecallToolsService } from '@deapth/builtin-tools'
import { WebService } from '@deapth/web'
import { WorkspaceRegistryService } from '@deapth/workspace'
import { ApprovalService } from '@deapth/approval'
import { GatewayService } from '@deapth/gateway'
import { PasteService } from '@deapth/paste'
import { selectToolNames } from '@deapth/toolsets'
import { Service } from '@deapth/cordis'
import type { Context, Plugin } from '@deapth/cordis'

/** Configuration for a single model provider (the value of `model_providers`, keyed by name). */
export interface ModelProviderConfig {
  /** OpenAI-compatible endpoint; defaults to the official OpenAI endpoint. */
  base_url?: string
  /** Inline credential (readable; not committed to code). Prefer `key_env` / `api_keys`. */
  api_key?: string
  /** Env variable name to read the credential from (takes precedence over inline api_key). */
  key_env?: string
  /** Credential pool: multiple api_keys (round-robin / failover). Defaults to a single credential from api_key/key_env. */
  api_keys?: string[]
  /** Default model for this provider. */
  model?: string
  /** Sampling temperature (defaults to the model default). */
  temperature?: number
  /** Nucleus sampling top_p (defaults to the model default). */
  top_p?: number
  /** Output token limit (mapped to maxOutputTokens). */
  max_tokens?: number
  /** Reasoning effort (none/minimal/low/medium/high/xhigh/max; clamped per provider/model wire vocabulary before dispatch — see @deapth/llm reasoning.ts). */
  reasoning_effort?: string | null
  /** Per-model reasoning effort overrides for this provider. */
  reasoning_overrides?: Record<string, string>
  /** Extra HTTP headers (default_headers / extra_headers; the latter takes precedence). */
  default_headers?: Record<string, string>
  extra_headers?: Record<string, string>
  /** Extra request body fields (merged into every request JSON). */
  extra_body?: Record<string, unknown>
  /** Wire protocol: auto (default) | openai (chat completions) | anthropic (Messages API) | gemini (Google Generative AI). */
  api_mode?: string
  /** Explicit vision capability (overrides the model-name heuristic). */
  vision?: boolean
  /** Context window in tokens. */
  context_length?: number
  /** Detected/declared per-model capabilities (from model.test / model.detect). */
  model_capabilities?: Record<string, { vision?: boolean; context_length?: number; max_tokens?: number; max_output_tokens?: number }>
}

/** A fallback provider in the failover chain (can override the model; adapted from Hermes fallback_providers entries). */
export interface FallbackChainEntry {
  provider: string
  model?: string
}

/**
 * deapth configuration (`~/.deapth/config.yaml`), shape adapted from Hermes's `cli-config.yaml.example`.
 * Confirmed sections stay strongly typed, unknown sections pass through (`[key: string]: unknown`),
 * consumed section-by-section by the thin translation layer.
 */
export interface DeapthConfig {
  _config_version?: number
  /** Theme (shared by TUI/CLI): light/dark mode / UI preset / code block theme. */
  theme?: {
    /** auto detects terminal background | dark | light */
    mode?: string
    /** deapth-aurora | tokyo-night | catppuccin */
    preset?: string
    /** dracula (dark Classic / light Alucard) */
    code_theme?: string
  }
  /** Primary model: provider routing + model name + credential/endpoint (credential can also come from env `DEAPTH_MODEL_API_KEY`). */
  model?: {
    provider?: string
    model?: string
    /** Hermes-compatible key: `model.default` is synonymous with `model.model`. */
    default?: string
    base_url?: string
    api_key?: string
    /** Credential pool: multiple api_keys (round-robin / failover). */
    api_keys?: string[]
    /** Explicit opt-in: borrow model credentials from these profiles (the source must grant credentials.share_with). */
    shared_credentials_from?: string[]
    /** Env variable name to read the credential from (takes precedence over api_key). */
    key_env?: string
    context_length?: number
    /** Sampling temperature (defaults to the model default). */
    temperature?: number
    /** Nucleus sampling top_p (defaults to the model default). */
    top_p?: number
    /** Output token limit (mapped to maxOutputTokens). */
    max_tokens?: number
    /** Reasoning effort: off/none | minimal | low | medium | high | xhigh/max (default medium; normalized per provider before dispatch). */
    reasoning_effort?: string | null
    /** Per-model reasoning effort overrides (key can be a model name / provider-prefixed; dot/dash interchangeable). */
    reasoning_overrides?: Record<string, string>
    /** Wire protocol: auto (default: provider/base_url detection) | openai | anthropic | gemini. */
    api_mode?: string
    /** Explicit vision capability (overrides the model-name heuristic; used by the adapter and vision tools). */
    vision?: boolean
    /** Per-model detected/declared capabilities (context_length / max_output_tokens / vision). */
    model_capabilities?: Record<string, { vision?: boolean; context_length?: number; max_tokens?: number; max_output_tokens?: number }>
    /** Extra HTTP headers (default_headers and extra_headers are merged, extra wins). */
    default_headers?: Record<string, string>
    extra_headers?: Record<string, string>
    /** Extra request body fields (merged into every request JSON; for provider-specific parameters). */
    extra_body?: Record<string, unknown>
  }
  /** Multiple providers (adapted from the Hermes `providers` section): name → config, one adapter registered per provider. */
  model_providers?: Record<string, ModelProviderConfig>
  /** Fallback failover (adapted from Hermes `fallback_providers` + `fallback` sections). */
  fallback?: {
    /** Fallback provider chain (switched to in order when the primary provider fails). */
    providers?: FallbackChainEntry[]
    /** When a rate-limited primary provider declares an early reset, wait in place if shorter than this many seconds instead of switching (0 disables). */
    min_switch_reset_seconds?: number
  }
  /** Credential pool (adapted from Hermes `credential_pool_strategies`): per-provider multi-credential rotation strategy. */
  credential_pool?: {
    /** provider → rotation strategy (round_robin | fill_first | random | least_used; default fill_first). */
    strategies?: Record<string, string>
    /** provider → extra credentials (merged into that provider's api_keys). */
    providers?: Record<string, { api_keys?: string[] }>
  }
  /** LLM timeout/retry tiers (adapted from Hermes providers.<name>.request_timeout_seconds / stale_timeout_seconds / api_max_retries, unified). */
  llm?: {
    /** Total request timeout (seconds); mapped to AI SDK `timeout.totalMs`; default 300; 0/negative disables. */
    api_timeout_seconds?: number
    /** Streaming idle timeout (seconds): before first token + no new token mid-stream; default 120; <=0 disables. */
    streaming_idle_timeout_seconds?: number
    /** Compatibility alias: same as `streaming_idle_timeout_seconds`. */
    idle_timeout_seconds?: number
    /** Max retries per model call (default 3; >=1, adapted from Hermes `max(int(api_max_retries),1)`). */
    max_retries?: number
    /** Exponential backoff base (milliseconds, default 2000, adapted from Hermes `jittered_backoff(base_delay=2.0)`). */
    retry_base_delay_ms?: number
    /** Exponential backoff cap (milliseconds, default 60000, adapted from Hermes `jittered_backoff(max_delay=60.0)`). */
    retry_max_delay_ms?: number
    /** Credential failure cooldown (seconds, adapted from Hermes `_exhausted_ttl`): brief cooldown on 401, default 300. */
    credential_cooldown_401_seconds?: number
    /** Credential failure cooldown (seconds): 429 rate-limit cooldown, default 3600. */
    credential_cooldown_429_seconds?: number
    /** Credential failure cooldown (seconds): default cooldown for other failures, default 3600. */
    credential_cooldown_default_seconds?: number
    /** Credential failure cooldown (seconds): short cooldown when there is a sole credential, default 60. */
    credential_cooldown_sole_seconds?: number
  }
  /** Tool execution/probing (tools.*): parallel cap + execution timeout + availability probe TTL. */
  tools?: {
    /** Max parallel tool executions (adapted from Hermes `_MAX_TOOL_WORKERS=8`, default 8). */
    max_parallel?: number
    /** Default single-tool execution timeout (seconds, applies when a tool sets no `executionTimeout`, default 300). */
    execution_timeout_seconds?: number
    /** Tool availability probe (check_fn) cache TTL (milliseconds, default 30000). */
    check_fn_ttl_ms?: number
  }
  database?: { journal_mode?: string }
  agent?: { max_turns?: number | null; max_iterations?: number | null; api_max_retries?: number; auto_recovery_cycles?: number; enabled_toolsets?: string[]; disabled_toolsets?: string[]; disabled_tools?: string[]; verify_on_stop?: boolean; /** @deprecated use model.reasoning_effort (this key only exists for legacy config compatibility; already migrated) */ reasoning_effort?: string }
  /** Security (adapted from the Hermes security section): output redaction switch + path scope (directories allowed for read_file/write_file). */
  security?: {
    /** Output redaction (credentials never enter context/logs/sessions; default true). */
    redact_secrets?: boolean
    /** @deprecated legacy path scope config (migrated to workspace/sandbox); kept for compatibility. */
    path_scope?: { workspace?: string; allow?: string[] }
  }
  /** Workspace/filesystem semantics (working context = the Workspace registry within a profile; see docs/workspace-profiles-plan.md). */
  workspace?: {
    /** Default per-session sandbox mode: read-only | workspace-write | danger-full-access (default workspace-write). */
    default_mode?: string
    /** Additional writable roots (physical absolute directories; e.g. a git worktree sharing the .git directory). */
    additional_writable_roots?: string[]
    /** true = reads are also restricted to writable roots (default false: reads unrestricted). */
    restrict_reads?: boolean
  }
  /** Platform-level shell/code sandbox (Seatbelt / bwrap; fail-closed). */
  sandbox?: {
    enabled?: boolean
    backend?: string
    fail_closed?: boolean
    allow_unsandboxed_if_unavailable?: boolean
    network?: string
    escalation?: { enabled?: boolean }
  }
  /** plan mode approval gate (adapted from similar implementations' `PlanModeConfig`). */
  plan?: { section?: string }
  compression?: {
    enabled?: boolean
    threshold?: number
    threshold_tokens?: number | null
    target_ratio?: number
    protect_last_n?: number
    tail_mode?: string
    max_attempts?: number
    checkpoint_required?: boolean
    progress_notices?: boolean
    /** Token estimate ratio: every N characters ≈ 1 token (default 4). */
    chars_per_token?: number
    /** Character cap on the history transcript fed to the summarizer LLM (default 30000). */
    summary_transcript_chars?: number
    /** Fallback truncation character count when summarization fails (default 2000). */
    summary_fallback_chars?: number
  }
  /** Terminal (adapted from the Hermes terminal section, trimmed: excludes container/docker details). */
  terminal?: {
    cwd?: string
    timeout?: number
    /** Foreground command timeout cap (seconds, hard ceiling, default 600). */
    timeout_cap?: number
    env_passthrough?: string[]
    persistent_shell?: boolean
    home_mode?: string
    /** Background process scrollback buffer size in characters (default 200000; consumed by ProcessRegistry). */
    max_output_chars?: number
    /** Number of tail characters returned on completion (default 2000; consumed by ProcessRegistry). */
    completion_output_chars?: number
    /** Default max wait seconds for the wait action (default 1800; consumed by ProcessRegistry). */
    max_wait_seconds?: number
    /** Foreground command output buffer byte cap (default 10485760 = 10 MiB). */
    max_buffer_bytes?: number
    /** Terminal execution backend: local (default) | docker | ssh. */
    backend?: 'local' | 'docker' | 'ssh'
    docker_image?: string
    docker_network?: string
    ssh_host?: string
    ssh_user?: string
    ssh_port?: number
    ssh_remote_dir?: string
  }
  /** Browser (adapted from the Hermes browser section, trimmed): CDP endpoint + backend. */
  browser?: {
    /** CDP WebSocket endpoint (connection target for browser_cdp / browser_exec). */
    cdp_url?: string
    /** Browser backend (e.g. browser-use / browserbase / playwright). */
    backend?: string
    /** Auto-launch a local Chromium when no explicit CDP endpoint is set (default true; adapted from Hermes browser.launcher). */
    auto_launch?: boolean
    /** Browser executable path (defaults to probing the system Chrome/Chromium/Edge). */
    executable_path?: string
    /** Persistent profile directory (defaults to a temporary profile cleared on every launch). */
    user_data_dir?: string
    /** Extra Chromium launch arguments. */
    chromium_args?: string[]
    /** true = show the browser window; defaults to headless. */
    headed?: boolean
    /** Seconds of idleness before the local browser auto-closes (default 120). */
    inactivity_timeout?: number
    /** Local engine: chromium (default) | lightpanda (lightpanda serve per session) */
    engine?: string
    /** Cloud browser provider: ''/auto | local | browser-use | browserbase */
    cloud_provider?: string
    /** true = allow browser_exec local=true to use the user's real profile snapshot (explicit consent; default false) */
    use_real_profile?: boolean
    /** Real profile source directory override (defaults to probing the system Chrome/Chromium/Edge/Brave) */
    real_profile_source?: string
  }
  /** Web search/extraction backend (adapted from the Hermes web section). */
  web?: {
    searchProvider?: string
    fetchProvider?: string
    search?: boolean
    fetch?: boolean
    searchMaxResults?: number
    searchMaxQueries?: number
    searchSummaryMaxChars?: number
    fetchTimeoutMs?: number
    searchTimeoutMs?: number
    fetchMaxOutputChars?: number
    httpFetch?: { maxResponseBytes?: number; maxBodyChars?: number; timeoutMs?: number; maxRedirects?: number; userAgent?: string }
    backend?: string
    search_backend?: string
    extract_backend?: string
    extract_char_limit?: number
    cache_enabled?: boolean
    cache_ttl_minutes?: number
    /** web_search per-request timeout (seconds, default 15; won't hang when the network is down). */
    request_timeout_seconds?: number
  }
  /** Skills (adapted from the Hermes skills section). */
  skills?: {
    create_dir?: string
    auto_load?: string[]
    write_approval?: boolean
    ledger?: boolean
    project_discovery?: boolean
    market?: Record<string, unknown>
  }
  /** Slash commands (adapted from Hermes /learn /compress /skills + skill slash commands). */
  slash?: {
    /** Character cap for /learn's generated SKILL.md description (default 60). */
    desc_limit?: number
  }
  /** Paste (long text is written to workspace paste files). */
  paste?: {
    /** Character threshold for inline paste in the input box; past this it's saved as a paste file under workspaceDir/artifacts/pastes/ (default 2000). */
    max_inline_chars?: number
  }
  /** execute_code settings (adapted from the Hermes code_execution section). */
  code_execution?: {
    mode?: string
    timeout?: number
    /** Per-stream head+tail truncation budget for stdout/stderr (bytes, default 50000 = 50 KB). */
    max_stdout_bytes?: number
    /** Hard cap on the raw output buffer (bytes, default 8388608 = 8 MiB, to prevent OOM). */
    max_buffer_bytes?: number
    kernel_idle_timeout?: number
    max_session_kernels?: number
    /** PTC: max nested tool calls allowed within a single execute_code (default 50). */
    max_tool_calls?: number
    /** PTC: tools the script is allowed to call (defaults to 7 default tools; empty array disables PTC). */
    script_tools?: string[]
    /** PTC: max concurrent read-only tool calls (default 4). */
    max_parallel_tool_calls?: number
    /** Persistent session kernel (default true). */
    persistent_kernel?: boolean
  }
  /** Logging (adapted from the Hermes logging section). */
  logging?: { level?: string; dir?: string; frequency?: string; max_size?: string; max_size_mb?: number; retain?: number; backup_count?: number }
  system_prompt?: { persona?: string; extra_instructions?: string[]; workspace_snapshot?: boolean; budget?: Record<string, number> }
  /** Context engine (adapted from the Hermes context section). */
  context?: { engine?: string }
  tool_output?: {
    max_bytes?: number
    max_lines?: number
    max_line_length?: number
    /** Single tool result character budget (default 100000 = 100k; past it, head+tail truncated and the overflow spilled to disk). */
    max_result_chars?: number
    /** Preview length kept in context from the spillover file (default 2000). */
    spillover_preview_chars?: number
  }
  tool_loop_guardrails?: {
    warnings_enabled?: boolean
    hard_stop_enabled?: boolean
    non_interactive_hard_stop_enabled?: boolean
    warn_after?: { exact_failure?: number; same_tool_failure?: number; idempotent_no_progress?: number }
    hard_stop_after?: { exact_failure?: number; same_tool_failure?: number; idempotent_no_progress?: number }
    loop_caps?: { max_web_searches?: number; max_subagents?: number }
  }
  delegation?: {
    /** delegation.max_iterations: per-turn iteration cap for subagents (null/0/-1 = unlimited). */
    max_iterations?: number | null
    /** delegation.max_concurrent_children: concurrent subagent cap (default 10). */
    max_concurrent_children?: number
    /** delegation.child_timeout_seconds: subagent inactivity timeout in seconds (<=0 disables; minimum 30s when enabled). */
    child_timeout_seconds?: number
    /** delegation.inherit_mcp_toolsets: keep parent MCP toolsets when narrowing the toolset (default true). */
    inherit_mcp_toolsets?: boolean
    /** delegation.max_summary_chars: subagent summary character cap (default 24000; 0 disables). */
    max_summary_chars?: number
    /** delegation.oneshot_max_children: cap on total subagents dispatched per session (default 2; 0 unlimited). */
    oneshot_max_children?: number
    /** delegation.max_spawn_depth: max delegation depth (default 1; 1=children cannot re-delegate, 2=orchestrator children can delegate one more level). */
    max_spawn_depth?: number
    /** delegation.subagent_auto_approve: auto-approve subagent dangerous actions (default false = reject by default when non-interactive, never hang waiting for the parent). */
    subagent_auto_approve?: boolean
    /** delegation.auto_resume: auto-resume interrupted subagents (opt-in, default false). */
    auto_resume?: boolean
    /** delegation.auto_resume_deadline_minutes: minutes after the first interruption within which auto-resume is allowed (default 360). */
    auto_resume_deadline_minutes?: number
    /** delegation.resumable_ttl_hours: hours resumable records are kept (default 48). */
    resumable_ttl_hours?: number
    /** delegation.max_resumable: max resumable records to keep (default 32). */
    max_resumable?: number
    /** delegation.worktree_isolation: give each subagent an isolated git worktree (default false). */
    worktree_isolation?: boolean
  }
  /** ACP subagent provider (external ACP agent CLI used as a subagent; driven via ctx.subprocess). */
  acp?: {
    providers?: Array<{
      id: string
      command: string
      args?: string[]
      cwd?: string
      permission?: 'reject' | 'allow'
      env?: Record<string, string>
      eof_grace_ms?: number
      dispose_grace_ms?: number
      startup_timeout_ms?: number
      fs_read?: boolean
      fs_write?: boolean
      probe_acp?: boolean
      label?: string
    }>
  }
  /** Workflow orchestration (workflow tool + worker_thread engine; ralph disabled by default). */
  workflow?: {
    /** workflow tool switch (default true). */
    enabled?: boolean
    /** Subagent provider (default spawn-in-process). */
    provider?: string
    max_concurrent_agents?: number
    max_total_agents?: number
    max_items_per_call?: number
    sync_timeout_ms?: number
    dispose_grace_ms?: number
    max_result_chars?: number
    /** ralph tool switch (default false, enabled only when explicitly requested). */
    ralph_enabled?: boolean
    ralph_provider?: string
    ralph_max_rounds?: number
    ralph_max_handoff_chars?: number
    ralph_max_result_chars?: number
  }
  /** Persistent memory (adapted from the memory section of Hermes's `config_defaults.py`). */
  memory?: {
    /** Memory provider: builtin (default) or a plugin memory provider name. */
    provider?: string
    memory_enabled?: boolean
    user_profile_enabled?: boolean
    /** Memory writes go through approval gating (requires a matching gate callback injection; fail-open when there is no gate). */
    write_approval?: boolean
    memory_char_limit?: number
    user_char_limit?: number
    /** Transient memory tier. */
    transient?: { enabled?: boolean; ttl_days?: number }
    /** Max characters per memory entry (default 1000; 0 disables). */
    entry_max_chars?: number
    /** Archive curated/deleted/expired entries to memory-archive.jsonl (default true). */
    archive_enabled?: boolean
    /** Max characters of indexed document text (default 2000; 0 disables). */
    index_doc_max_chars?: number
    /** Memory mode: standard (default: deterministic summaries, no LLM cost) | simple (current behavior) | advanced. */
    mode?: string
    prompts_dir?: string
    /** Ontology quotas (memory sub-config; compatible with the legacy top-level ontology). */
    ontology?: Record<string, unknown>
    capture?: Record<string, unknown>
    retrieval?: Record<string, unknown>
    lifecycle?: Record<string, unknown>
    okf?: Record<string, unknown>
  }
  /** Ontology (knowledge graph) quotas and log caps. */
  ontology?: {
    /** Entity cap (default 2000). */
    max_entities?: number
    /** Relation cap (default 5000). */
    max_relations?: number
    /** Event cap (default 1000). */
    max_events?: number
    /** Max characters per record (default 1000; 0 disables). */
    record_max_chars?: number
    /** Max bytes of ontology.jsonl (default 2097152 = 2MB; 0 disables). */
    max_log_bytes?: number
    /** Event retention days (auto-archive and delete by event.time expiry; default 365; 0 disables). */
    event_ttl_days?: number
    /** Auto-compaction minimum line threshold (default 1500). */
    compact_min_lines?: number
    /** Auto-compaction line factor: triggered when log lines > live object count × this value (default 6). */
    compact_line_factor?: number
    /** Quota soft-limit reminder percentage (default 80). */
    soft_limit_pct?: number
  }
  /** Voice (STT/TTS) provider configuration. */
  voice?: {
    mode?: string
    stt_provider?: string
    stt_model?: string
    stt_base_url?: string
    stt_key_env?: string
    stt_language?: string
    tts_provider?: string
    tts_model?: string
    tts_voice?: string
    tts_base_url?: string
    tts_key_env?: string
    auto_speak?: boolean
  }
  /** Computer Use (cua-driver): Windows login autostart (off by default, on-demand) + telemetry switch. */
  computer_use?: {
    autostart?: boolean
    cua_telemetry?: boolean
  }
  /** Self-improvement (adapted from Hermes `auxiliary.background_review` + `learning_graph`): post-turn background review + lesson graph. */
  self_improve?: {
    /** Background review switch (default true). */
    enabled?: boolean
    /** LLM provider for review (defaults to the primary provider). */
    provider?: string
    /** LLM model for review (defaults to the primary model). */
    model?: string
    /** Restraint: max new lessons per review (default 3). */
    max_lessons_per_review?: number
    /** Trigger one automatic background review every N user turns (adapted from Hermes memory.nudge_interval; 0 disables; default 10). */
    nudge_interval?: number
    /** Trigger one skill/lesson review every N tool-call iterations (adapted from Hermes skills.creation_nudge_interval; 0 disables; default 15). */
    creation_nudge_interval?: number
    /** Max total lessons (default 200). */
    max_lessons?: number
    /** Character cap on the transcript submitted for review (default 30000). */
    max_transcript_chars?: number
  }
  runtime?: { nofile_soft_limit?: number; malloc_arena_max?: number }
  /** Internationalization (i18n): UI language. */
  i18n?: { locale?: string }
  attachments?: { storage?: string }
  /** User plugins (adapted from the Hermes plugins section): enabled/disabled lists + install timeout. */
  plugins?: { enabled?: string[]; disabled?: string[]; clone_timeout_seconds?: number }
  /** cron scheduler (adapted from the cron section of the Hermes config). */
  cron?: {
    tick_interval_seconds?: number
    catch_up_missed?: boolean
    script_timeout_seconds?: number
    script_kill_grace_seconds?: number
    /** Catch-up grace window lower bound (seconds, default 120). */
    grace_min_seconds?: number
    /** Catch-up grace window upper bound (seconds, default 7200). */
    grace_max_seconds?: number
    /** One-shot task expiry grace (seconds; past this it's retired as missed, default 120). */
    oneshot_grace_seconds?: number
  }
  /** MCP (adapted from the Hermes mcp section, trimmed): probe/connect timeouts. */
  mcp?: {
    /** tools/list probe timeout (seconds, default 10). */
    discovery_timeout?: number
    /** initialize connect timeout (seconds, default 30). */
    connect_timeout?: number
    /** tools/call invocation timeout (seconds, defaults to connect_timeout). */
    call_timeout?: number
    /** Connect/probe failure retry count (default 0). */
    retry_attempts?: number
    /** Retry interval (milliseconds, default 500). */
    retry_delay_ms?: number
  }
  /** Credential sharing authorization (when this profile is the source, which profiles are explicitly allowed to use its model credentials; '*' = all profiles). */
  credentials?: {
    share_with?: string[]
  }
  /** Approvals (adapted from the Hermes `approvals` section): dangerous command detection + approval gate + YOLO + auto-approve. */
  approvals?: {
    /** manual (always ask a human) | smart (guardian hook; falls back to manual approval when no guardian is registered) | off (= yolo). */
    mode?: string
    /** Approval timeout (seconds); fail-closed when unanswered. */
    timeout?: number
    /** Handling for unattended contexts (cron / single query / platform): deny | approve. */
    cron_mode?: string
    single_query_mode?: string
    unattended_mode?: string
    /** Escalate to a hard stop after this many consecutive guardian rejections (0 disables). */
    denial_breaker_threshold?: number
    /** Command globs that can never be bypassed (not even by yolo / mode=off). */
    deny?: string[]
    approvers?: string[]
    approvers_only?: boolean
    /** auto-approve rules: auto-approve by tool name / command pattern. */
    auto_approve?: { tools?: string[]; command_patterns?: string[] }
    /** Danger command globs permanently allowed (the "always" grant is also written back here). */
    command_allowlist?: string[]
    /** Additional trusted policies for the smart guardian (appended to the guardian system prompt). */
    smart_policy?: string
    /** Guardian auxiliary LLM override (defaults to the primary model). */
    smart_provider?: string
    smart_model?: string
    smart_timeout_seconds?: number
  }
  /** @deprecated legacy location: use approvals.command_allowlist instead (kept as a compatibility fallback). */
  command_allowlist?: string[]
  [key: string]: unknown
}

function appendCredentialAudit(homeDir: string, event: Record<string, unknown>): void {
  try {
    const dir = join(homeDir, 'logs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    appendFileSync(join(dir, 'credential-audit.log'), JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch { /* audit failure never breaks boot */ }
}

function readEnvFileValue(homeDir: string, key: string | undefined): string | undefined {
  if (!key) return undefined
  try {
    const file = join(homeDir, '.env')
    if (!existsSync(file)) return undefined
    for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!m || m[1] !== key) continue
      let v = (m[2] ?? '').trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      return v || undefined
    }
  } catch { /* ignore */ }
  return undefined
}

/**
 * Cross-profile shared model credential pool (explicit opt-in, authorized by both sides):
 * - the consumer opts in explicitly via `model.shared_credentials_from: [src...]`;
 * - the source explicitly authorizes via `credentials.share_with: [consumer...]` (including the current profile or '*');
 * - only keys matching the current primary provider are borrowed (same provider, or the source explicitly configured that provider's model_providers);
 * - an audit entry is written to both sides' `logs/credential-audit.log` (only profile/source/provider/count, never the key value);
 * - borrowed keys are never written back to the consumer's config — they only enter this process's in-memory credential pool; cooldown/rotation state stays isolated per process.
 */
function collectSharedModelCredentials(
  config: DeapthConfig,
  consumerHome: string,
  profileId: string,
  providerName: string,
  profileBase?: string,
): { keys: string[]; baseUrl?: string } {
  const sourcesRaw = config.model?.shared_credentials_from
  const sources = Array.isArray(sourcesRaw) ? sourcesRaw.map((x) => String(x).trim()).filter(Boolean) : []
  if (!sources.length) return { keys: [] }
  let keys: string[] = []
  let baseUrl: string | undefined
  for (const srcName of sources) {
    if (srcName === profileId) continue
    let srcNameValid: string
    try { srcNameValid = validateProfileName(srcName) } catch {
      appendCredentialAudit(consumerHome, { profileId, action: 'denied', reason: 'invalid_name', source: srcName, provider: providerName })
      continue
    }
    let srcHome: string
    try { srcHome = resolveProfileHome(srcNameValid, profileBase).home } catch (e) {
      appendCredentialAudit(consumerHome, { profileId, action: 'not_found', reason: (e as Error)?.message ?? String(e), source: srcNameValid, provider: providerName })
      continue
    }
    if (!existsSync(srcHome)) {
      appendCredentialAudit(consumerHome, { profileId, action: 'not_found', reason: 'source data root missing', source: srcNameValid, provider: providerName })
      continue
    }
    let srcCfg: DeapthConfig = {}
    try {
      const cfgFile = join(srcHome, 'config.yaml')
      if (existsSync(cfgFile)) srcCfg = (parse(readFileSync(cfgFile, 'utf8')) ?? {}) as DeapthConfig
    } catch (e) {
      appendCredentialAudit(consumerHome, { profileId, action: 'denied', reason: `source config unreadable: ${(e as Error)?.message ?? e}`, source: srcNameValid, provider: providerName })
      continue
    }
    const shareWith = Array.isArray(srcCfg.credentials?.share_with) ? srcCfg.credentials!.share_with!.map(String).map((s) => s.trim()) : []
    if (!shareWith.includes(profileId) && !shareWith.includes('*')) {
      appendCredentialAudit(consumerHome, { profileId, action: 'denied', reason: 'source did not grant share_with', source: srcNameValid, provider: providerName })
      continue
    }
    const srcModel = srcCfg.model
    const srcProvider = srcModel?.provider ?? 'default'
    const srcProviderCfg = srcCfg.model_providers?.[providerName]
    if (srcProvider !== providerName && !srcProviderCfg) {
      appendCredentialAudit(consumerHome, { profileId, action: 'provider_mismatch', source: srcNameValid, provider: providerName, sourceProvider: srcProvider })
      continue
    }
    let srcKeys: string[] = []
    let srcBaseUrl: string | undefined
    if (srcProvider === providerName) {
      srcKeys = mergeKeys(srcModel?.api_keys, srcModel?.api_key)
      for (const envName of [srcModel?.key_env]) {
        const v = readEnvFileValue(srcHome, envName) ?? (envName ? process.env[envName] : undefined)
        if (v) srcKeys = mergeKeys(srcKeys, v)
      }
      srcBaseUrl = srcModel?.base_url
    }
    if (srcProviderCfg) {
      srcKeys = mergeKeys(srcKeys, srcProviderCfg.api_keys, srcProviderCfg.api_key)
      for (const envName of [srcProviderCfg.key_env]) {
        const v = readEnvFileValue(srcHome, envName) ?? (envName ? process.env[envName] : undefined)
        if (v) srcKeys = mergeKeys(srcKeys, v)
      }
      srcBaseUrl = srcBaseUrl ?? srcProviderCfg.base_url
    }
    if (!srcKeys.length) {
      appendCredentialAudit(consumerHome, { profileId, action: 'empty', reason: 'source has no credentials for provider', source: srcNameValid, provider: providerName })
      continue
    }
    const fresh = srcKeys.filter((k) => !keys.includes(k))
    keys = mergeKeys(keys, fresh)
    if (!baseUrl && srcBaseUrl) baseUrl = srcBaseUrl
    appendCredentialAudit(consumerHome, { profileId, action: 'borrow', source: srcNameValid, provider: providerName, keyCount: fresh.length })
    appendCredentialAudit(srcHome, { profileId: srcNameValid, action: 'shared_to', consumer: profileId, provider: providerName, keyCount: fresh.length })
  }
  return { keys, ...(baseUrl ? { baseUrl } : {}) }
}

/** Read and parse config.yaml. */
/** Config normalization/migration warnings from the latest loadConfig (consumable by boot/CLI). */
export const configWarnings: string[] = []

export async function loadConfig(configPath: string): Promise<DeapthConfig> {
  let content = ''
  try { content = await readFile(configPath, 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e
  }
  configWarnings.length = 0
  if (!content.trim()) return {}
  const parsed = (parse(content) ?? {}) as Record<string, unknown>
  const norm = normalizeConfigShape(parsed)
  configWarnings.push(...norm.warnings)
  return norm.config as DeapthConfig
}

/** A plugin to be loaded = [plugin class, plugin config]. */
export type PluginSpec = [plugin: Plugin, config?: unknown]

/** Build the channel routing table from config.yaml `platforms.<name>.extra` (account → profile / chat → workspace / permissions). */
export function buildChannelRouting(config: DeapthConfig): Record<string, { default?: Record<string, unknown>; accounts?: Record<string, Record<string, unknown>> }> {
  const out: Record<string, { default?: Record<string, unknown>; accounts?: Record<string, Record<string, unknown>> }> = {}
  const platforms = (config as unknown as { platforms?: Record<string, { extra?: Record<string, unknown> }> }).platforms
  if (!platforms || typeof platforms !== 'object') return out
  const strMap = (v: unknown): Record<string, string> | undefined => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
    const o: Record<string, string> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string' && val.trim()) o[String(k)] = val.trim()
    return Object.keys(o).length ? o : undefined
  }
  const strList = (v: unknown): string[] | undefined => Array.isArray(v) ? v.map(String).filter(Boolean) : undefined
  const mapRouting = (src: Record<string, unknown>): Record<string, unknown> => {
    const r: Record<string, unknown> = {}
    if (typeof src.profile === 'string' && src.profile.trim()) r.profile = src.profile.trim()
    const dw = src.default_workspace ?? src.defaultWorkspace
    if (typeof dw === 'string' && dw.trim()) r.defaultWorkspace = dw.trim()
    const cw = strMap(src.chat_workspaces ?? src.chatWorkspaces)
    if (cw) r.chatWorkspaces = cw
    const au = strList(src.allowed_users ?? src.allowedUsers)
    if (au) r.allowedUsers = au
    const ad = strList(src.admins)
    if (ad) r.admins = ad
    return r
  }
  for (const [name, raw] of Object.entries(platforms)) {
    const extra = (raw && typeof raw === 'object' ? raw.extra : undefined) ?? {}
    if (!extra || typeof extra !== 'object') continue
    const platform: { default?: Record<string, unknown>; accounts?: Record<string, Record<string, unknown>> } = { default: mapRouting(extra as Record<string, unknown>), accounts: {} }
    const accounts = (extra as { accounts?: Array<Record<string, unknown>> }).accounts
    if (Array.isArray(accounts)) {
      for (const acct of accounts) {
        const aname = typeof acct?.name === 'string' ? acct.name.trim() : ''
        if (!aname) continue
        platform.accounts![aname] = mapRouting({ ...(extra as Record<string, unknown>), ...acct })
      }
    }
    out[name] = platform
  }
  return out
}

/**
 * Resolve the session for a cron agent job: reuse a stable id (cron-<jobId>) when
 * continuity/attach_to_session is set, otherwise create a new session each time.
 * The returned session has not been entered yet (the caller does enter/announce/flush/leave).
 */
function cronSessionFor(ctx: Context, job: { id: string; prompt: string; continuity?: boolean; attach_to_session?: boolean; workdir?: string | null; workspace_id?: string | null }): Session {
  const stable = job.continuity || job.attach_to_session
  const id = SessionId(stable ? `cron-${job.id}` : `cron-${job.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  const existing = stable ? ctx.sessions.get(id) : undefined
  if (existing) return existing
  // Inherit the profile and specified workspace (default 'default'); tool cwd/artifact dirs come from the workspace
  let workspaceId: string | undefined
  let profileId: string | undefined
  let projectDir: string | undefined
  let artifactDir: string | undefined
  try {
    const get = (ctx as unknown as { get?: (n: string) => any }).get
    profileId = String(get?.('deapthProfileId') ?? 'default')
    const wr = get?.('workspaceRegistry')
    const ws = wr?.get?.(String(job.workspace_id ?? wr?.defaultWorkspaceId ?? 'default')) ?? wr?.defaultWorkspace
    if (ws) {
      workspaceId = String(ws.id)
      projectDir = String(ws.projectDir)
      artifactDir = String(ws.artifactsDir)
    }
  } catch { /* fall back to old behavior when no resident service */ }
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    cwd: job.workdir ?? projectDir ?? undefined,
    isSeeded: false,
    origin: 'side',
    ...(profileId ? { profileId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(projectDir ? { projectDir } : {}),
    ...(artifactDir ? { artifactDir } : {}),
  }
  return new SessionImpl(id, header)
}

/** Merge credential lists (dedupe, drop empty strings), preserving input order. */
function mergeKeys(...groups: Array<string | undefined | null | (string | undefined | null)[] | undefined>): string[] {
  const out: string[] = []
  const add = (k: string | undefined | null) => {
    if (k && !out.includes(k)) out.push(k)
  }
  for (const group of groups) {
    if (group == null) continue
    if (Array.isArray(group)) for (const k of group) add(k)
    else add(group)
  }
  return out
}

/** Normalize the config credential-pool strategy string to `CredentialPoolStrategy` (unknown values fall back to fill_first). */
function normalizeStrategy(strategy: string | undefined): CredentialPoolStrategy {
  switch (strategy) {
    case 'round_robin':
    case 'random':
    case 'least_used':
      return strategy
    case 'fill_first':
    default:
      return 'fill_first'
  }
}

/**
 * Build the adapter for one provider: single credential → single OpenAiAdapter; multiple credentials → CredentialPoolAdapter.
 * No credential and no endpoint → undefined (not registered). Credentials are never hardcoded: read from config / env.
 */
function buildProviderAdapter(
  cfg: ModelProviderConfig,
  providerName: string,
  strategy: CredentialPoolStrategy,
  timeouts: { apiTimeoutSeconds?: number; idleTimeoutSeconds?: number },
  cooldowns: { cooldown401Ms?: number; cooldown429Ms?: number; cooldownDefaultMs?: number; cooldownSoleMs?: number } = {},
  modelDefaults: ModelProviderConfig = {},
): LlmAdapter | undefined {
  const keys = mergeKeys(cfg.api_keys, cfg.api_key)
  if (cfg.key_env) {
    const env = process.env[cfg.key_env]
    if (env && !keys.includes(env)) keys.push(env)
  }
  const baseURL = cfg.base_url
  if (keys.length === 0 && !baseURL) return undefined
  // Merge model-level default params: provider-level wins; headers merge as default→extra→provider default→provider extra (later wins)
  const headers: Record<string, string> = {
    ...(modelDefaults.default_headers ?? {}),
    ...(modelDefaults.extra_headers ?? {}),
    ...(cfg.default_headers ?? {}),
    ...(cfg.extra_headers ?? {}),
  }
  const extraBody: Record<string, unknown> = {
    ...(modelDefaults.extra_body ?? {}),
    ...(cfg.extra_body ?? {}),
  }
  const reasoningOverrides: Record<string, string> = {
    ...(modelDefaults.reasoning_overrides ?? {}),
    ...(cfg.reasoning_overrides ?? {}),
  }
  // Model capabilities (explicit config / detected metadata) → explicit vision gate + output budget caps.
  const activeModelName = String(cfg.model ?? modelDefaults.model ?? '')
  const caps = (cfg.model_capabilities && activeModelName ? cfg.model_capabilities[activeModelName] : undefined) ?? {}
  const vision = typeof cfg.vision === 'boolean' ? cfg.vision : (typeof caps.vision === 'boolean' ? caps.vision : undefined)
  const maxOutputCap = Number(caps.max_output_tokens ?? caps.max_tokens ?? 0) > 0 ? Number(caps.max_output_tokens ?? caps.max_tokens) : undefined
  const contextLength = Number(cfg.context_length ?? caps.context_length ?? 0) > 0 ? Number(cfg.context_length ?? caps.context_length) : undefined
  // Wire protocol: explicit api_mode wins; otherwise provider/base_url detection (direct Anthropic/Gemini keys vs
  // OpenAI-compatible gateways such as LiteLLM — those stay on the chat-completions wire).
  const protocol = resolveProtocol(providerName, baseURL, cfg.api_mode ?? modelDefaults.api_mode ?? 'auto')
  const params = {
    provider: providerName,
    ...timeouts,
    reasoningEffort: cfg.reasoning_effort ?? modelDefaults.reasoning_effort ?? 'medium',
    ...(Object.keys(reasoningOverrides).length ? { reasoningOverrides } : {}),
    ...(cfg.temperature ?? modelDefaults.temperature) !== undefined ? { temperature: cfg.temperature ?? modelDefaults.temperature } : {},
    ...(cfg.top_p ?? modelDefaults.top_p) !== undefined ? { topP: cfg.top_p ?? modelDefaults.top_p } : {},
    ...(cfg.max_tokens ?? modelDefaults.max_tokens) !== undefined ? { maxTokens: cfg.max_tokens ?? modelDefaults.max_tokens } : {},
    ...(vision !== undefined ? { vision } : {}),
    ...(maxOutputCap !== undefined ? { maxOutputCap } : {}),
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(protocol === 'openai' && Object.keys(extraBody).length ? { extraBody } : {}),
  }
  const create = (apiKey: string): LlmAdapter => protocol === 'anthropic'
    ? new AnthropicAdapter({ apiKey, baseURL, ...params })
    : protocol === 'gemini'
      ? new GeminiAdapter({ apiKey, baseURL, ...params })
      : new OpenAiAdapter({ apiKey, baseURL, ...params })
  const adapters: LlmAdapter[] = keys.map((apiKey) => create(apiKey))
  if (adapters.length === 0) return create('')
  if (adapters.length === 1) return adapters[0]
  return new CredentialPoolAdapter(adapters, strategy, cooldowns)
}


/**
 * Long-lived wiring service (must extend Service): cordis service methods are tracked via the caller's ctx (traceable),
 * while a bare plugin's apply ctx becomes inactive after apply returns — accessing ctx.X from a timer/cron/tool callback
 * then throws `cannot get required service "X" in inactive context`. Service's this.ctx lives as long as the service,
 * so it's safe to use in async callbacks.
 */
class KernelWiringService extends Service {
  static inject = ['cron', 'agentLoop', 'sessions', 'skills', 'checkpoint'] as const
  private readonly userConfig: DeapthConfig

  constructor(ctx: Context, cfg: { userConfig: DeapthConfig }) {
    super(ctx, 'kernelWiring')
    this.userConfig = cfg.userConfig

    this.ctx.cron.setMainModelResolver(() => {
          const al = this.ctx.agentLoop as unknown as { provider?: string; model?: string }
          return { provider: al?.provider, model: al?.model }
        })
        this.ctx.cron.setAgentRunner(async (job, opts) => {
          const session = cronSessionFor(ctx, job)
          const leave = this.ctx.sessions.enter(session)
          try {
            this.ctx.sessions.announce(session)
            // 1) skills preload: put the skill bodies into context (obeyed at execution time)
            let prompt = job.prompt
            const skillNames = Array.isArray(job.skills) ? job.skills : []
            if (skillNames.length) {
              const blocks: string[] = []
              for (const name of skillNames) {
                try {
                  const content = await this.ctx.skills.load(name)
                  if (content) blocks.push(`<skill name="${name}">\n${content}\n</skill>`)
                } catch { /* a single skill failure doesn't matter */ }
              }
              if (blocks.length) prompt = `以下技能内容在执行时必须遵循：\n\n${blocks.join('\n\n')}\n\n---\n\n${prompt}`
            }
            // 2) context_from: reference another task's latest output as context
            const ctxRefs = Array.isArray(job.context_from) ? job.context_from : []
            if (ctxRefs.length) {
              const chunks: string[] = []
              for (const ref of ctxRefs) {
                try {
                  const out = this.ctx.cron.latestOutput(ref)
                  if (out) chunks.push(`<context from_job="${ref}">\n${out.slice(0, 8000)}\n</context>`)
                } catch { /* ignore */ }
              }
              if (chunks.length) prompt = `${chunks.join('\n\n')}\n\n---\n\n${prompt}`
            }
            // 3) enabled_toolsets: narrow the tools visible for this run
            const toolsetNames = Array.isArray(job.enabled_toolsets) && job.enabled_toolsets.length ? job.enabled_toolsets : undefined
            const allowedTools = toolsetNames
              ? selectToolNames(toolsetNames, this.userConfig.agent?.disabled_toolsets ?? [])
              : undefined
            // 4) pinned: lock provider/model per job (doesn't switch with the primary model)
            const pinnedModel = job.pinned && job.model ? String(job.model) : undefined
            const pinnedProvider = job.pinned && job.provider ? String(job.provider) : undefined
            void this.ctx.cron.reportProgress(job.id, 'starting')
            let tokenStageSent = false
            const output = await this.ctx.agentLoop.run(session, prompt, {
              review: false,
              unattended: 'cron',
              onThinking: () => { void this.ctx.cron.reportProgress(job.id, 'thinking') },
              onToken: () => { if (!tokenStageSent) { tokenStageSent = true; void this.ctx.cron.reportProgress(job.id, 'responding') } },
              onToolStart: (call) => { void this.ctx.cron.reportProgress(job.id, `tool: ${call.name}`) },
              ...(opts?.signal ? { signal: opts.signal } : {}),
              ...(allowedTools ? { tools: [...allowedTools] } : {}),
              ...(pinnedModel ? { model: pinnedModel } : {}),
              ...(pinnedProvider ? { provider: pinnedProvider } : {}),
            })
            await this.ctx.sessions.flush(session)
            return { success: true, output }
          } catch (e) {
            const aborted = opts?.signal?.aborted === true
            return { success: false, status: aborted ? 'cancelled' : 'error', error: String((e as Error)?.message ?? e) }
          } finally {
            leave()
          }
        })

    // File-level checkpoint: AgentLoop snapshots the session project dir before mutating tools (for rollback.list/diff/restore)
    this.ctx.agentLoop.setCheckpointHook((session) => {
      try {
        this.ctx.checkpoint.snapshotFiles(String(session.id), session.header?.projectDir ?? session.header?.cwd)
      } catch { /* a snapshot failure never blocks */ }
    })
  }
}

/**
 * Thin translation layer: translates config.yaml into a cordis plugin graph
 * (a plugin list ordered by dependency).
 *
 * deapth's kernel services are statically known (all in this repo), so the plugin graph is
 * expressed as "static plugin class + config"; dynamic module loading of user plugins
 * (`~/.deapth/plugins/`) will be wired into the Loader's entry mechanism once the plugin system lands.
 */
/** YAML snake_case → service config camelCase (supports nested objects; used for memory v2 config). */
function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())] = camelizeKeys(v)
    }
    return out
  }
  return value
}

/** On an "always" approval, append patternKey to config.yaml's approvals.command_allowlist (preserving comments). */
function persistApprovalAllowlistPattern(configFile: string, patternKey: string): void {
  try {
    const raw = readFileSync(configFile, 'utf8')
    const doc = parseDocument(raw)
    const cur = doc.getIn(['approvals', 'command_allowlist'])
    const list = Array.isArray(cur) ? cur : (typeof (cur as { toJSON?: () => unknown } | null)?.toJSON === 'function' ? ((cur as { toJSON: () => unknown }).toJSON() as unknown[]) : [])
    if (list.includes(patternKey)) return
    doc.setIn(['approvals', 'command_allowlist'], [...list, patternKey])
    const tmp = join(dirname(configFile), '.config.yaml.tmp')
    writeFileSync(tmp, String(doc), 'utf8')
    renameSync(tmp, configFile)
  } catch {
    // a write-back failure doesn't affect the permanent approval within the current process
  }
}

/** Locate the bundled official plugin directory (repo/plugins, containing feishu/plugin.yaml). */
function findBundledPluginsDir(): string | undefined {
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let i = 0; i < 10; i++) {
      const candidate = join(dir, 'plugins')
      if (existsSync(join(candidate, 'feishu', 'plugin.yaml')) || existsSync(join(dir, 'scripts', 'serve-gateway.mjs'))) return candidate
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch { /* ignore */ }
  return undefined
}

export function translateConfigToPlugins(config: DeapthConfig, homePath: string, profileId = 'default', profileBasePath?: string): PluginSpec[] {
  const plugins: PluginSpec[] = []
  // CLI per-run overrides (chat/run --base-url/--api-key/--provider/--model/--reasoning/--max-turns):
  // passed via env vars when the CLI spawns the local gateway; affects only this process, never persisted.
  try {
    const raw = process.env.DEAPTH_RUN_MODEL_OVERRIDE
    if (raw) {
      const o = JSON.parse(raw) as { baseUrl?: string; apiKey?: string; provider?: string; model?: string; reasoning_effort?: string; max_turns?: number }
      const m = { ...(config.model ?? {}) } as Record<string, unknown>
      if (o.provider) m.provider = o.provider
      if (o.model) m.model = o.model
      if (o.baseUrl) m.base_url = o.baseUrl
      if (o.apiKey) m.api_key = o.apiKey
      if (o.reasoning_effort) m.reasoning_effort = o.reasoning_effort
      config.model = m as DeapthConfig['model']
      if (o.max_turns) config.agent = { ...(config.agent ?? {}), max_turns: o.max_turns }
    }
  } catch { /* ignore env override parse failures */ }
  // Factory runtime (node/python detection): sandbox spawning node needs the node path; no deps, mounted first.
  plugins.push([RuntimeService])
  // i18n (ctx.i18n): UI language (zh/en); kernel error/prompt text is fixed English canonical.
  plugins.push([I18nService, { locale: config.i18n?.locale }])
  // Base plugin (cordis ecosystem): timer utilities (ctx.timeout/interval/throttle/debounce)
  plugins.push([TimerService])
  // Per-profile Workspace registry (adapted from similar implementations' workspace entity; default workspace auto-initialized)
  plugins.push([WorkspaceRegistryService, { home: homePath, profileId }])
  // Session store (ctx.sessions): event-sourced sessions + enter/announce/flush lifecycle
  plugins.push([SessionStoreService])
  // Persistence: jsonl truth layer + sqlite index layer + bridge (session-store events → disk)
  plugins.push([JsonlSessionPersistence, { root: join(homePath, 'sessions') }])
  plugins.push([SessionQueryService, { path: join(homePath, 'index', 'sessions.db') }])
  plugins.push([SessionBridge])
  // LLM registry (ctx.llm): multi-provider adapters + fallback chain + credential pool
  plugins.push([LlmRuntime])

  const model = config.model
  const provider = model?.provider ?? 'default'
  const modelName = model?.model ?? model?.default ?? 'gpt-4o-mini'
  const strategies = config.credential_pool?.strategies ?? {}

  // Aggregate all providers: the primary model provider (config.model) + the model_providers section.
  // Credential precedence (primary provider): api_keys > api_key > key_env(env) > DEAPTH_MODEL_API_KEY(env).
  const providerConfigs = new Map<string, ModelProviderConfig>()
  for (const [name, cfg] of Object.entries(config.model_providers ?? {})) {
    providerConfigs.set(name, cfg)
  }
  const mainCfg = providerConfigs.get(provider) ?? {}
  const sharedCreds = collectSharedModelCredentials(config, homePath, profileId, provider, profileBasePath)
  providerConfigs.set(provider, {
    ...mainCfg,
    base_url: model?.base_url ?? mainCfg.base_url ?? sharedCreds.baseUrl,
    api_keys: mergeKeys(mainCfg.api_keys, [model?.api_key, mainCfg.api_key], process.env.DEAPTH_MODEL_API_KEY, sharedCreds.keys),
    key_env: model?.key_env ?? mainCfg.key_env,
    model: modelName,
    ...(model?.api_mode ? { api_mode: model.api_mode } : {}),
    ...(typeof model?.vision === 'boolean' ? { vision: model.vision } : {}),
    ...(model?.context_length ? { context_length: model.context_length } : {}),
    ...(model?.model_capabilities ? { model_capabilities: model.model_capabilities } : {}),
  })

  // LLM timeout tiers (seconds): llm.streaming_idle_timeout_seconds (or alias idle_timeout_seconds) → idle;
  // llm.api_timeout_seconds → total request timeout. Passed through to each OpenAiAdapter (adapter default when unset).
  const llmTimeouts = {
    apiTimeoutSeconds: config.llm?.api_timeout_seconds,
    idleTimeoutSeconds: config.llm?.streaming_idle_timeout_seconds ?? config.llm?.idle_timeout_seconds,
  }

  // Credential failure cooldowns (seconds → milliseconds, adapted from Hermes `_exhausted_ttl`); CredentialPoolAdapter default when unset.
  const llmCooldowns = {
    cooldown401Ms: config.llm?.credential_cooldown_401_seconds !== undefined ? config.llm.credential_cooldown_401_seconds * 1000 : undefined,
    cooldown429Ms: config.llm?.credential_cooldown_429_seconds !== undefined ? config.llm.credential_cooldown_429_seconds * 1000 : undefined,
    cooldownDefaultMs: config.llm?.credential_cooldown_default_seconds !== undefined ? config.llm.credential_cooldown_default_seconds * 1000 : undefined,
    cooldownSoleMs: config.llm?.credential_cooldown_sole_seconds !== undefined ? config.llm.credential_cooldown_sole_seconds * 1000 : undefined,
  }

  // Model-level default params (model.*): used as fallback for each provider, provider-level fields win
  const modelDefaults: ModelProviderConfig = {
    ...(model?.temperature !== undefined ? { temperature: model.temperature } : {}),
    ...(model?.top_p !== undefined ? { top_p: model.top_p } : {}),
    ...(model?.max_tokens !== undefined ? { max_tokens: model.max_tokens } : {}),
    // legacy agent.reasoning_effort as a compatibility fallback; model.reasoning_effort wins; neither → default medium (adapted from Hermes)
    reasoning_effort: model?.reasoning_effort ?? config.agent?.reasoning_effort ?? 'medium',
    ...(model?.reasoning_overrides ? { reasoning_overrides: model.reasoning_overrides } : {}),
    ...(model?.default_headers ? { default_headers: model.default_headers } : {}),
    ...(model?.extra_headers ? { extra_headers: model.extra_headers } : {}),
    ...(model?.extra_body ? { extra_body: model.extra_body } : {}),
    ...(model?.api_mode ? { api_mode: model.api_mode } : {}),
    model: modelName,
  }
  const adapters: Array<{ provider: string; adapter: LlmAdapter }> = []
  for (const [name, cfg] of providerConfigs) {
    const adapter = buildProviderAdapter(cfg, name, normalizeStrategy(strategies[name]), llmTimeouts, llmCooldowns, modelDefaults)
    if (adapter) adapters.push({ provider: name, adapter })
  }

  const fallbackChain: FallbackProvider[] = (config.fallback?.providers ?? []).map((f) => ({ provider: f.provider, model: f.model }))
  if (adapters.length > 0) {
    // Adapter registration (must come after LlmRuntime, declares its dependency via inject)
    plugins.push([
      {
        name: 'llm-adapters',
        inject: ['llm'],
        apply: (ctx: Context) => {
          for (const { provider: name, adapter } of adapters) {
            ctx.llm.registerAdapter([name], adapter)
          }
          ctx.llm.setFallbackChain(provider, fallbackChain)
        },
      } as Plugin,
    ])
  }

  // Cross-platform runtime adaptation (ctx.platform): OS/shell/paths/newlines/signals/HOME; depended on by terminal+sandbox+process management
  plugins.push([PlatformService])
  // Subprocess seam (ctx.subprocess: local provider; shared by foreground/background and later LSP/MCP/execute_code) + unified completion queue.
  plugins.push([SubprocessService, { spillDir: join(homePath, 'states', 'cache', 'process-output') }])
  plugins.push([CompletionQueueService, { home: homePath }])
  // Background process registry (ctx.processes, inject subprocess + completions); shared by terminal(background=true)/process_manage.
  plugins.push([ProcessRegistryService, {
    home: homePath,
    spillDir: join(homePath, 'states', 'cache', 'process-output'),
    ...(config.terminal ? {
      maxOutputChars: config.terminal.max_output_chars,
      completionOutputChars: config.terminal.completion_output_chars,
      maxWaitSeconds: config.terminal.max_wait_seconds,
      maxBufferBytes: config.terminal.max_buffer_bytes,
    } : {}),
  }])

  // Output redaction (ctx.redact): credentials never enter context/logs/sessions (adapted from Hermes security.redact_secrets)
  plugins.push([RedactService, { enabled: config.security?.redact_secrets ?? true }])
  // Legacy path scope (ctx.scope, kept for compatibility; new file tools use ctx.sandboxPolicy's session-level policy)
  plugins.push([PathScopeService, {
    workspace: config.security?.path_scope?.workspace ?? process.cwd(),
    allow: [join(homePath, 'workspace'), ...(config.security?.path_scope?.allow ?? [])],
  }])
  // Unified sandbox policy (ctx.sandboxPolicy): session workspace root + read-only/workspace-write/danger-full-access
  plugins.push([SandboxPolicyService, {
    defaultMode: config.workspace?.default_mode ?? 'workspace-write',
    workspaceRoot: config.security?.path_scope?.workspace ?? undefined,
    additionalWritableRoots: [...(config.workspace?.additional_writable_roots ?? []), ...(config.security?.path_scope?.allow ?? [])],
    restrictReads: config.workspace?.restrict_reads === true,
    sandbox: {
      enabled: config.sandbox?.enabled !== false,
      backend: config.sandbox?.backend ?? 'auto',
      failClosed: config.sandbox?.fail_closed !== false,
      allowUnsandboxedIfUnavailable: config.sandbox?.allow_unsandboxed_if_unavailable === true,
      network: config.sandbox?.network ?? 'inherit',
      escalationEnabled: config.sandbox?.escalation?.enabled !== false,
    },
  }])

  // Reference implementation — adapted from the web service: layered search/fetch providers; the built-in anonymous HTTP fetch (http) works out of the box, search needs a provider/key (no keyless fallback)
  const webSp = config.web?.searchProvider ?? config.web?.search_backend ?? config.web?.backend
  const webFp = config.web?.fetchProvider ?? config.web?.extract_backend ?? config.web?.backend
  plugins.push([WebService, {
    ...(webSp ? { searchProvider: webSp } : {}),
    ...(webFp ? { fetchProvider: webFp } : {}),
    ...(config.web?.httpFetch ? { httpFetch: config.web.httpFetch } : {}),
  }])
  // Tool layer: parallel execution + spillover to disk + loop protection (tool_output budget + guardrails mapped from config)
  plugins.push([ToolsService, {
    spilloverDir: join(homePath, 'states', 'cache', 'spillover'),
    // tools.*: parallel cap + default execution timeout + availability probe TTL (adapted from Hermes _MAX_TOOL_WORKERS / tool execution timeout / check_fn TTL)
    maxParallel: config.tools?.max_parallel,
    executionTimeoutSeconds: config.tools?.execution_timeout_seconds,
    checkFnTtlMs: config.tools?.check_fn_ttl_ms,
    maxResultChars: config.tool_output?.max_result_chars,
    spilloverPreviewChars: config.tool_output?.spillover_preview_chars,
    disabledTools: [...(config.agent?.disabled_tools ?? []), ...((config.tools as { disabled_tools?: string[] } | undefined)?.disabled_tools ?? [])],
    toolOutput: config.tool_output ? {
      maxBytes: config.tool_output.max_bytes ?? 50_000,
      maxLines: config.tool_output.max_lines ?? 2_000,
      maxLineLength: config.tool_output.max_line_length ?? 2_000,
    } : undefined,
    guardrails: config.tool_loop_guardrails ? {
      warningsEnabled: config.tool_loop_guardrails.warnings_enabled ?? true,
      hardStopEnabled: config.tool_loop_guardrails.hard_stop_enabled ?? false,
      nonInteractiveHardStopEnabled: config.tool_loop_guardrails.non_interactive_hard_stop_enabled ?? true,
      warnAfter: {
        exactFailure: config.tool_loop_guardrails.warn_after?.exact_failure ?? 2,
        sameToolFailure: config.tool_loop_guardrails.warn_after?.same_tool_failure ?? 3,
        idempotentNoProgress: config.tool_loop_guardrails.warn_after?.idempotent_no_progress ?? 2,
      },
      hardStopAfter: {
        exactFailure: config.tool_loop_guardrails.hard_stop_after?.exact_failure ?? 5,
        sameToolFailure: config.tool_loop_guardrails.hard_stop_after?.same_tool_failure ?? 8,
        idempotentNoProgress: config.tool_loop_guardrails.hard_stop_after?.idempotent_no_progress ?? 5,
      },
      loopCaps: {
        maxWebSearches: config.tool_loop_guardrails.loop_caps?.max_web_searches ?? 50,
        maxSubagents: config.tool_loop_guardrails.loop_caps?.max_subagents ?? 50,
      },
    } : undefined,
  }])
  plugins.push([AgentLoop, {
    provider,
    model: modelName,
    // Hard turn cap: an explicit positive number caps it; explicit null/0/-1 = unlimited; default 500 when unset (Hermes docs default to unlimited with an example value of 500, taken here to prevent runaway)
    maxIterations: (() => {
      const raw = config.agent?.max_turns
      if (raw === undefined) return 500
      return typeof raw === 'number' && raw > 0 ? raw : undefined
    })(),
    iterationBudget: config.agent?.max_iterations && config.agent.max_iterations > 0
      ? config.agent.max_iterations
      : undefined,
    maxRetries: config.llm?.max_retries ?? config.agent?.api_max_retries,
    // Compression retry rounds (adapted from Hermes compression.max_attempts; cap on consecutive ineffective preflight attempts)
    maxCompressionAttempts: config.compression?.max_attempts ?? 3,
    // Exponential backoff (milliseconds): llm.retry_base_delay_ms / llm.retry_max_delay_ms (AgentLoop default 2000/60000 when unset)
    retryBaseDelayMs: config.llm?.retry_base_delay_ms,
    retryMaxDelayMs: config.llm?.retry_max_delay_ms,
    autoRecoveryCycles: config.agent?.auto_recovery_cycles,
    verifyOnStop: config.agent?.verify_on_stop === true,
  }])
  // Plan execution (plan mode approval gate): boolean state + approve method + exit_plan_mode tool
  plugins.push([PlanModeService, config.plan])
  plugins.push([ComputerUseService, undefined])
  // Memory + system prompt + skills + compaction + subagents + self-improvement
  plugins.push([MemoryService, {
    dir: join(homePath, 'memories'),
    indexPath: join(homePath, 'index', 'memory.db'),
    memoryEnabled: config.memory?.memory_enabled ?? true,
    userEnabled: config.memory?.user_profile_enabled ?? true,
    writeApproval: config.memory?.write_approval ?? false,
    memoryCharLimit: config.memory?.memory_char_limit ?? 2200,
    userCharLimit: config.memory?.user_char_limit ?? 1375,
    transientEnabled: config.memory?.transient?.enabled ?? true,
    transientTtlDays: config.memory?.transient?.ttl_days ?? 7,
    entryMaxChars: config.memory?.entry_max_chars ?? 1000,
    archiveEnabled: config.memory?.archive_enabled ?? true,
    indexDocMaxChars: config.memory?.index_doc_max_chars ?? 2000,
    ...(config.memory?.mode ? { mode: config.memory.mode } : {}),
    ...(config.memory?.prompts_dir ? { promptsDir: config.memory.prompts_dir } : {}),
    ...(config.memory?.capture ? { capture: camelizeKeys(config.memory.capture) as Record<string, unknown> } : {}),
    ...(config.memory?.retrieval ? { retrieval: camelizeKeys(config.memory.retrieval) as Record<string, unknown> } : {}),
    ...(config.memory?.lifecycle ? { lifecycle: camelizeKeys(config.memory.lifecycle) as Record<string, unknown> } : {}),
    ...(config.memory?.okf ? { okf: camelizeKeys(config.memory.okf) as Record<string, unknown> } : {}),
    ontology: (() => {
      const ont = (config.memory?.ontology ?? config.ontology) as Record<string, unknown> | undefined
      const inf = (ont?.inference ?? {}) as Record<string, unknown>
      return {
      ...(ont?.archive_keep !== undefined ? { archiveKeep: Number(ont.archive_keep) } : {}),
      ...(inf.forward_steps !== undefined ? { inferForwardSteps: Number(inf.forward_steps) } : {}),
      ...(inf.backward_steps !== undefined ? { inferBackwardSteps: Number(inf.backward_steps) } : {}),
      ...(inf.max_inferred_edges !== undefined ? { maxInferredEdges: Number(inf.max_inferred_edges) } : {}),
      ...(ont?.max_entities !== undefined ? { maxEntities: Number(ont.max_entities) } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.max_relations !== undefined ? { maxRelations: (config.memory?.ontology ?? config.ontology)!.max_relations } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.max_events !== undefined ? { maxEvents: (config.memory?.ontology ?? config.ontology)!.max_events } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.record_max_chars !== undefined ? { recordMaxChars: (config.memory?.ontology ?? config.ontology)!.record_max_chars } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.max_log_bytes !== undefined ? { maxLogBytes: (config.memory?.ontology ?? config.ontology)!.max_log_bytes } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.event_ttl_days !== undefined ? { eventTtlDays: (config.memory?.ontology ?? config.ontology)!.event_ttl_days } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.compact_min_lines !== undefined ? { compactMinLines: (config.memory?.ontology ?? config.ontology)!.compact_min_lines } : {}),
      ...((config.memory?.ontology ?? config.ontology)?.compact_line_factor !== undefined ? { compactLineFactor: (config.memory?.ontology ?? config.ontology)!.compact_line_factor } : {}),
      ...(ont?.soft_limit_pct !== undefined ? { softLimitPct: Number(ont.soft_limit_pct) } : {}),
      }
    })(),
  }])
  const skillsRoot = (() => {
    const raw = String(config.skills?.create_dir ?? '').trim()
    if (!raw) return join(homePath, 'skills')
    if (raw === '~') return homePath
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homePath, raw.slice(2))
    return /^([A-Za-z]:[\\/]|[\\/])/.test(raw) ? raw : join(homePath, raw)
  })()
  plugins.push([SystemPromptService, {
    personaPath: join(homePath, 'persona', 'persona.md'),
    autoLoadSkills: Array.isArray(config.skills?.auto_load) ? config.skills!.auto_load!.map(String).filter(Boolean) : [],
    ...(config.system_prompt?.persona ? { persona: config.system_prompt.persona } : {}),
    ...(config.system_prompt?.extra_instructions ? { extraInstructions: config.system_prompt.extra_instructions } : {}),
    ...(config.system_prompt?.workspace_snapshot !== undefined ? { workspaceSnapshot: config.system_prompt.workspace_snapshot } : {}),
    ...(config.system_prompt?.budget ? { budget: camelizeKeys(config.system_prompt.budget) as Record<string, number> } : {}),
  }])
  plugins.push([SkillsService, { dir: skillsRoot, ledgerEnabled: config.skills?.ledger !== false, ledgerPath: join(homePath, 'states', 'skills-ledger.jsonl'), ...(config.skills?.market ? { market: camelizeKeys(config.skills.market) as Record<string, unknown> } : {}) }])
  // Skill curator (inject skills): category aggregation + merge candidates + absorbed_into archiving (adapted from Hermes agent/curator.py)
  plugins.push([CuratorService])
  // Pre-compaction checkpoint (no inject deps; must be mounted before CompactionService so it can inject 'checkpoint')
  plugins.push([CheckpointService, { dir: join(homePath, 'checkpoints') }])
  plugins.push([CompactionService, {
    provider,
    model: modelName,
    // compression.* → ratio semantics (enabled/threshold/target_ratio/protect_last_n/tail_mode/max_attempts all wired)
    enabled: config.compression?.enabled ?? true,
    threshold: config.compression?.threshold ?? 0.5,
    targetRatio: config.compression?.target_ratio ?? 0.2,
    protectLastN: config.compression?.protect_last_n ?? 20,
    tailMode: config.compression?.tail_mode === 'legacy' ? 'legacy' : 'lean',
    maxAttempts: config.compression?.max_attempts ?? 3,
    checkpointRequired: config.compression?.checkpoint_required ?? false,
    // Prefer explicit config, then the detected per-model capability, then a conservative default.
    contextLength: model?.context_length ?? (model as unknown as { model_capabilities?: Record<string, { context_length?: number }> })?.model_capabilities?.[String(model?.model ?? model?.default ?? '')]?.context_length ?? 128_000,
    // token estimate ratio + summary transcript/fallback char budgets (compression.chars_per_token / summary_transcript_chars / summary_fallback_chars)
    charsPerToken: config.compression?.chars_per_token,
    summaryTranscriptChars: config.compression?.summary_transcript_chars,
    summaryFallbackChars: config.compression?.summary_fallback_chars,
  }])
  // Slash command system (inject skills + compaction + agentLoop): /learn /compress /skills + /skill-name
  plugins.push([SlashService, { descLimit: config.slash?.desc_limit ?? 60 }])
  // Subagent capability seam (ctx.subagents provider registry; the built-in spawn-in-process is registered by delegate)
  plugins.push([SubagentService])
  // ACP subagent provider (external ACP agent CLI; acp.providers[])
  if (config.acp?.providers?.length) {
    plugins.push([AcpClientService, {
      providers: config.acp.providers.map((p) => ({
        id: p.id, command: p.command, ...(p.args ? { args: p.args } : {}), ...(p.cwd ? { cwd: p.cwd } : {}),
        permission: p.permission ?? 'reject', ...(p.env ? { env: p.env } : {}),
        ...(p.eof_grace_ms ? { eofGraceMs: p.eof_grace_ms } : {}),
        ...(p.dispose_grace_ms ? { disposeGraceMs: p.dispose_grace_ms } : {}),
        ...(p.startup_timeout_ms ? { startupTimeoutMs: p.startup_timeout_ms } : {}),
        ...(p.fs_read !== undefined ? { fsRead: p.fs_read } : {}),
        ...(p.fs_write !== undefined ? { fsWrite: p.fs_write } : {}),
        ...(p.probe_acp !== undefined ? { probeAcp: p.probe_acp } : {}),
        ...(p.label ? { label: p.label } : {}),
      })),
    }])
  }
  // Workflow engine (ctx.workflowEngine; worker_thread provider; workflow tool enabled by default, ralph disabled by default)
  plugins.push([WorkerThreadWorkflowEngine, {
    provider: config.workflow?.provider,
    maxConcurrentAgents: config.workflow?.max_concurrent_agents,
    maxTotalAgents: config.workflow?.max_total_agents,
    maxItemsPerCall: config.workflow?.max_items_per_call,
    syncTimeoutMs: config.workflow?.sync_timeout_ms,
    disposeGraceMs: config.workflow?.dispose_grace_ms,
  }])
  // Subagents: concurrency/timeout/toolset inheritance/summary budget/oneshot quota (delegation.* → camelCase mapping)
  plugins.push([DelegateService, {
    cacheDir: join(homePath, 'states', 'cache', 'delegation'),
    maxIterations: config.delegation?.max_iterations && config.delegation.max_iterations > 0
      ? config.delegation.max_iterations
      : undefined,
    maxSpawnDepth: config.delegation?.max_spawn_depth,
    maxConcurrentChildren: config.delegation?.max_concurrent_children,
    childTimeoutSeconds: config.delegation?.child_timeout_seconds,
    inheritMcpToolsets: config.delegation?.inherit_mcp_toolsets,
    maxSummaryChars: config.delegation?.max_summary_chars,
    oneshotMaxChildren: config.delegation?.oneshot_max_children,
    ledgerPath: join(homePath, 'states', 'delegations.jsonl'),
    autoResume: config.delegation?.auto_resume === true,
    autoResumeDeadlineMinutes: config.delegation?.auto_resume_deadline_minutes,
    resumableTtlHours: config.delegation?.resumable_ttl_hours,
    maxResumable: config.delegation?.max_resumable,
    worktreeIsolation: config.delegation?.worktree_isolation === true,
  }])
  plugins.push([SelfImproveService, {
    dir: join(skillsRoot, 'self-improve'),  // lessons stored per skill dir: skills/self-improve/<slug>/SKILL.md
    enabled: config.self_improve?.enabled ?? true,
    // empty string treated as "unset" (empty string in the example = keep the primary provider/model, otherwise routing to adapter-less "" fails immediately)
    provider: config.self_improve?.provider || provider,
    model: config.self_improve?.model || modelName,
    maxLessonsPerReview: config.self_improve?.max_lessons_per_review,
    nudgeInterval: config.self_improve?.nudge_interval,
    creationNudgeInterval: config.self_improve?.creation_nudge_interval,
    maxLessons: config.self_improve?.max_lessons,
    maxTranscriptChars: config.self_improve?.max_transcript_chars,
  }])
  // cron scheduler (tick + schedule parsing + dispatch + catch_up; stored at ~/.deapth/cron/jobs.json)
  plugins.push([CronService, {
    dir: join(homePath, 'cron'),
    tickIntervalSeconds: config.cron?.tick_interval_seconds,
    catchUpMissed: config.cron?.catch_up_missed,
    scriptTimeoutSeconds: config.cron?.script_timeout_seconds,
    scriptKillGraceSeconds: config.cron?.script_kill_grace_seconds,
    // catch-up grace window + one-shot expiry grace (cron.grace_min/max/oneshot_grace_seconds; schedule defaults when unset)
    graceMinSeconds: config.cron?.grace_min_seconds,
    graceMaxSeconds: config.cron?.grace_max_seconds,
    oneshotGraceSeconds: config.cron?.oneshot_grace_seconds,
  }])
  // Long-lived wiring (cron/checkpoint/verify, etc.) is handled by KernelWiringService (Service, ctx stays active)
  plugins.push([KernelWiringService, { userConfig: config }])
  // Approval (dangerous command detection + approval gate + YOLO + auto-approve, snake_case → camelCase mapping)
  plugins.push([ApprovalService, {
    mode: config.approvals?.mode,
    timeout: config.approvals?.timeout,
    cronMode: config.approvals?.cron_mode,
    singleQueryMode: config.approvals?.single_query_mode,
    unattendedMode: config.approvals?.unattended_mode,
    denialBreakerThreshold: config.approvals?.denial_breaker_threshold,
    denyRules: config.approvals?.deny,
    approvers: config.approvals?.approvers,
    approversOnly: config.approvals?.approvers_only,
    autoApprove: config.approvals?.auto_approve ? {
      tools: config.approvals.auto_approve.tools,
      commandPatterns: config.approvals.auto_approve.command_patterns,
    } : undefined,
    commandAllowlist: config.approvals?.command_allowlist ?? config.command_allowlist,
    ipcDir: join(homePath, 'states', 'approvals'),
    onApprovePermanent: (patternKey: string) => persistApprovalAllowlistPattern(join(homePath, 'config.yaml'), patternKey),
    smartPolicy: config.approvals?.smart_policy,
    smartProvider: config.approvals?.smart_provider ?? config.model?.provider,
    smartModel: config.approvals?.smart_model ?? config.model?.model ?? config.model?.default,
    smartTimeoutSeconds: config.approvals?.smart_timeout_seconds,
    subagentAutoApprove: config.delegation?.subagent_auto_approve === true,
  }])
  // MCP system backend (ctx.mcp): servers config store + install/enable/disable/remove + status query + stdio/HTTP client
  plugins.push([McpService, {
    dir: join(homePath, 'mcp'),
    // mcp.* timeouts (config seconds → McpService milliseconds)
    discoveryTimeout: config.mcp?.discovery_timeout !== undefined ? config.mcp.discovery_timeout * 1000 : undefined,
    connectTimeout: config.mcp?.connect_timeout !== undefined ? config.mcp.connect_timeout * 1000 : undefined,
    callTimeout: config.mcp?.call_timeout !== undefined ? config.mcp.call_timeout * 1000 : undefined,
    retryAttempts: config.mcp?.retry_attempts,
    retryDelayMs: config.mcp?.retry_delay_ms,
  }])
  // Built-in tools (terminal/read/write/web_search + memory/skills/delegate exposure), filtered by toolset
  const enabledTools = selectToolNames(
    config.agent?.enabled_toolsets ?? ['deapth-cli'],
    config.agent?.disabled_toolsets ?? [],
  )
  const disabledIndividual = new Set(config.agent?.disabled_tools ?? [])
  const enabledToolList = [...enabledTools].filter((t) => !disabledIndividual.has(t))
  plugins.push([BuiltinToolsService, {
    enabled: enabledToolList,
    web: config.web,
    // code_execution.*: mode/timeout/max_stdout_bytes/max_buffer_bytes (snake_case → camelCase mapping)
    codeExecution: config.code_execution ? {
      mode: config.code_execution.mode,
      timeout: config.code_execution.timeout,
      maxStdoutBytes: config.code_execution.max_stdout_bytes,
      maxBufferBytes: config.code_execution.max_buffer_bytes,
      maxToolCalls: config.code_execution.max_tool_calls,
      scriptTools: config.code_execution.script_tools,
      maxParallelCalls: config.code_execution.max_parallel_tool_calls,
      persistentKernel: config.code_execution.persistent_kernel,
      kernelIdleTimeout: config.code_execution.kernel_idle_timeout,
      maxSessionKernels: config.code_execution.max_session_kernels,
      spillDir: join(homePath, 'states', 'cache', 'exec'),
    } : undefined,
    // terminal.*: timeout/timeout_cap read by the terminal tool; max_output_chars/completion_output_chars/
    // max_wait_seconds/max_buffer_bytes for process_manage scrollback/completion tail/wait cap/foreground output buffer.
    workflow: config.workflow ? {
      enabled: config.workflow.enabled,
      maxResultChars: config.workflow.max_result_chars,
      ralphEnabled: config.workflow.ralph_enabled,
      ralphProvider: config.workflow.ralph_provider,
      ralphMaxRounds: config.workflow.ralph_max_rounds,
      ralphMaxHandoffChars: config.workflow.ralph_max_handoff_chars,
      ralphMaxResultChars: config.workflow.ralph_max_result_chars,
    } : undefined,
    terminal: config.terminal ? {
      timeout: config.terminal.timeout,
      timeoutCap: config.terminal.timeout_cap,
      maxOutputChars: config.terminal.max_output_chars,
      completionOutputChars: config.terminal.completion_output_chars,
      maxWaitSeconds: config.terminal.max_wait_seconds,
      maxBufferBytes: config.terminal.max_buffer_bytes,
    } : undefined,
    browser: config.browser ? {
      cdpUrl: config.browser.cdp_url,
      backend: config.browser.backend,
      ...(config.browser.auto_launch !== undefined ? { autoLaunch: config.browser.auto_launch } : {}),
      ...(config.browser.executable_path ? { executablePath: config.browser.executable_path } : {}),
      ...(config.browser.user_data_dir ? { userDataDir: config.browser.user_data_dir } : {}),
      ...(config.browser.chromium_args ? { chromiumArgs: config.browser.chromium_args } : {}),
      ...(config.browser.headed !== undefined ? { headed: config.browser.headed } : {}),
      ...(config.browser.inactivity_timeout !== undefined ? { inactivityTimeoutSeconds: config.browser.inactivity_timeout } : {}),
      ...(config.browser.engine ? { engine: config.browser.engine } : {}),
      ...(config.browser.cloud_provider ? { cloudProvider: config.browser.cloud_provider } : {}),
      ...(config.browser.use_real_profile !== undefined ? { useRealProfile: config.browser.use_real_profile } : {}),
      ...(config.browser.real_profile_source ? { realProfileSource: config.browser.real_profile_source } : {}),
    } : undefined,
  }])
  // Session recall + skill management (inject sessionQuery + tools)
  plugins.push([RecallToolsService, { skillsDir: skillsRoot, writeApproval: config.skills?.write_approval === true }])
  // Message channel core: cross-platform ChannelService (routing/sessions/serial queue/approval/clarify).
  plugins.push([ChannelService, { workspaceRoot: join(homePath, 'workspace', 'channels'), profileId, routing: buildChannelRouting(config) }])
  // User plugin loader (~/.deapth/plugins/): mounted last, user plugins can inject all kernel services.
  // Adapted from the Hermes plugin directory convention (model-providers/ nested slots + _default_on) + reference implementation's loader entry mechanism.
  plugins.push([PluginLoaderService, {
    dir: join(homePath, 'plugins'),
    enabled: config.plugins?.enabled ?? [],
    disabled: config.plugins?.disabled ?? [],
    memoryProvider: config.memory?.provider,
    entries: (config.plugins as unknown as { entries?: Record<string, unknown> } | undefined)?.entries,
    bundledDir: findBundledPluginsDir(),
  }])
  // Paste/artifact file service (ctx.paste): unified into workspaceDir/artifacts (pastes/uploads/...; session-tagged names prevent overwrite).
  plugins.push([PasteService, {
    workspaceDir: join(homePath, 'workspace'),
    maxInlineChars: config.paste?.max_inline_chars ?? 2000,
  }])
  // gateway (`ctx.gateway`): JSON-RPC 2.0 over stdio (for CLI/TUI use), the outermost transport.
  // Construction is lightweight (only records ctx + output slot); the actual stdio main loop is explicitly started by `ctx.gateway.serve()`.
    // ACP server (exposes Deapth as an ACP agent; used by `deapth acp`; stdout carries only protocol frames)
  plugins.push([AcpServerService, {}])
plugins.push([GatewayService, {}])
  return plugins
}
