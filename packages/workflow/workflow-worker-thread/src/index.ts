/**
 * @deapth/workflow-worker-thread — the worker-thread workflow engine provider.
 *
 * Each run executes a model-written orchestration script in a dedicated worker thread's vm context (no fs/network/timers/Node API),
 * `agent()` calls bridge back to the host `ctx.subagents`; cancel/dispose is bounded (force-kill the worker after a grace),
 * results pass strict JSON boundary validation, `workflow/*` events are paired and `workflow/end` fires exactly once.
 */
import { Worker } from 'node:worker_threads'
import { randomBytes } from 'node:crypto'
import { availableParallelism } from 'node:os'
import * as vm from 'node:vm'
import { Context } from '@deapth/cordis'
import '@deapth/subagents'
import WorkflowEngine, { WorkflowError } from '@deapth/workflow'
import type {
  WorkflowAgentEndInfo,
  WorkflowAgentInfo,
  WorkflowAgentOutcome,
  WorkflowMeta,
  WorkflowPhase,
  WorkflowResult,
  WorkflowResultInfo,
  WorkflowRun,
  WorkflowRunId,
  WorkflowRunInfo,
  WorkflowStartRequest,
  WorkflowStopReason,
} from '@deapth/workflow'

export { WorkflowError } from '@deapth/workflow'

export interface WorkflowWorkerConfig {
  provider?: string
  maxConcurrentAgents?: number
  maxTotalAgents?: number
  maxItemsPerCall?: number
  syncTimeoutMs?: number
  disposeGraceMs?: number
}

const DEFAULT_PROVIDER = 'spawn-in-process'
const DEFAULT_MAX_TOTAL_AGENTS = 1000
const DEFAULT_MAX_ITEMS_PER_CALL = 4096
const DEFAULT_SYNC_TIMEOUT_MS = 5000
const DEFAULT_DISPOSE_GRACE_MS = 5000

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Validate and normalize meta (adapted from a similar implementation's `validateMeta`). */
export function validateMeta(value: unknown): WorkflowMeta {
  const violations: string[] = []
  if (!isPlainRecord(value)) throw new WorkflowError('invalid meta: meta must be an object', 'META_INVALID')
  const r = value as Record<string, unknown>
  const known = new Set(['name', 'description', 'whenToUse', 'phases'])
  for (const key of Object.keys(r)) if (!known.has(key)) violations.push(`meta.${key} is not a recognized field (name/description/whenToUse/phases)`)
  if (typeof r.name !== 'string' || r.name.length === 0) violations.push('meta.name must be a non-empty string')
  if (typeof r.description !== 'string' || r.description.length === 0) violations.push('meta.description must be a non-empty string')
  if (r.whenToUse !== undefined && typeof r.whenToUse !== 'string') violations.push('meta.whenToUse must be a string')
  const phases: WorkflowPhase[] = []
  if (r.phases !== undefined) {
    if (!Array.isArray(r.phases)) violations.push('meta.phases must be an array')
    else r.phases.forEach((p, i) => {
      if (!isPlainRecord(p)) { violations.push(`meta.phases[${i}] must be an object`); return }
      const e = p as Record<string, unknown>
      for (const k of Object.keys(e)) if (!['title', 'detail', 'provider', 'model'].includes(k)) violations.push(`meta.phases[${i}].${k} is not a recognized field`)
      if (typeof e.title !== 'string' || e.title.length === 0) violations.push(`meta.phases[${i}].title must be a non-empty string`)
      if (e.detail !== undefined && typeof e.detail !== 'string') violations.push(`meta.phases[${i}].detail must be a string`)
      if (e.provider !== undefined && typeof e.provider !== 'string') violations.push(`meta.phases[${i}].provider must be a string`)
      if (e.model !== undefined && typeof e.model !== 'string') violations.push(`meta.phases[${i}].model must be a string`)
      if (violations.length === 0) {
        phases.push({
          title: e.title as string,
          ...(e.detail !== undefined ? { detail: e.detail as string } : {}),
          ...(e.provider !== undefined ? { provider: e.provider as string } : {}),
          ...(e.model !== undefined ? { model: e.model as string } : {}),
        })
      }
    })
  }
  if (violations.length) throw new WorkflowError(`invalid meta: ${violations.join('; ')}`, 'META_INVALID')
  return {
    name: r.name as string,
    description: r.description as string,
    ...(r.whenToUse !== undefined ? { whenToUse: r.whenToUse as string } : {}),
    ...(r.phases !== undefined ? { phases } : {}),
  }
}

const META_STATEMENT = /^\s*export\s+const\s+meta\b/
function assertBodyParses(body: string, name: string): void {
  if (typeof body !== 'string' || !body.trim()) throw new WorkflowError('workflow script body must be a non-empty string', 'SCRIPT_PARSE')
  if (META_STATEMENT.test(body)) throw new WorkflowError('workflow meta rides the `meta` argument, not the script: remove the `export const meta = {...}` statement from the body', 'SCRIPT_PARSE')
  try {
    void new vm.Script(`(async () => {\n${body}\n})()`, { filename: `workflow:${name}`, lineOffset: -1 })
  } catch (error) {
    throw new WorkflowError(`workflow script does not parse: ${String(error)}`, 'SCRIPT_PARSE', { cause: error })
  }
}

function assertJsonValue(value: unknown, path = '$', seen = new Set<unknown>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new WorkflowError(`${path}: non-finite number is not valid JSON`, 'RESULT_UNSERIALIZABLE')
    return
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new WorkflowError(`${path}: circular reference is not valid JSON`, 'RESULT_UNSERIALIZABLE')
    seen.add(value)
    for (let i = 0; i < value.length; i++) assertJsonValue(value[i], `${path}[${i}]`, seen)
    seen.delete(value)
    return
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    const plain = proto === Object.prototype || proto === null || Boolean(proto && Object.getPrototypeOf(proto) === null && (proto as { constructor?: { name?: string } }).constructor?.name === 'Object')
    if (!plain) throw new WorkflowError(`${path}: non-plain object is not valid JSON`, 'RESULT_UNSERIALIZABLE')
    if (seen.has(value)) throw new WorkflowError(`${path}: circular reference is not valid JSON`, 'RESULT_UNSERIALIZABLE')
    seen.add(value)
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) assertJsonValue(v, `${path}.${k}`, seen)
    seen.delete(value)
    return
  }
  throw new WorkflowError(`${path}: ${typeof value} is not a JSON value`, 'RESULT_UNSERIALIZABLE')
}

const ALLOWED_SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'oneOf'])
const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
/** Validate the workflow agent schema subset (object-rooted; only type/properties/required/additionalProperties/items/enum/const/oneOf). */
function validateWorkflowSchema(schema: unknown, root = true, path = 'schema'): void {
  if (!isPlainRecord(schema)) throw new WorkflowError(`${path} must be a JSON Schema object`, 'UNSUPPORTED_SCHEMA')
  for (const key of Object.keys(schema)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) throw new WorkflowError(`${path}.${key}: unsupported schema keyword (allowed: type/properties/required/additionalProperties/items/enum/const/oneOf)`, 'UNSUPPORTED_SCHEMA')
  }
  if (root && schema.type !== 'object') throw new WorkflowError('agent opts.schema must be an object-rooted JSON Schema (type: "object")', 'UNSUPPORTED_SCHEMA')
  if (schema.type !== undefined && (typeof schema.type !== 'string' || !ALLOWED_TYPES.has(schema.type))) throw new WorkflowError(`${path}.type: unsupported type`, 'UNSUPPORTED_SCHEMA')
  if (schema.properties !== undefined) {
    if (!isPlainRecord(schema.properties)) throw new WorkflowError(`${path}.properties must be an object`, 'UNSUPPORTED_SCHEMA')
    for (const [k, v] of Object.entries(schema.properties)) validateWorkflowSchema(v, false, `${path}.properties.${k}`)
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((x) => typeof x !== 'string'))) throw new WorkflowError(`${path}.required must be array of strings`, 'UNSUPPORTED_SCHEMA')
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties !== 'boolean') validateWorkflowSchema(schema.additionalProperties, false, `${path}.additionalProperties`)
  }
  if (schema.items !== undefined) validateWorkflowSchema(schema.items, false, `${path}.items`)
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) throw new WorkflowError(`${path}.enum must be an array`, 'UNSUPPORTED_SCHEMA')
  if (schema.oneOf !== undefined) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) throw new WorkflowError(`${path}.oneOf must be a non-empty array`, 'UNSUPPORTED_SCHEMA')
    for (let i = 0; i < schema.oneOf.length; i++) validateWorkflowSchema(schema.oneOf[i], false, `${path}.oneOf[${i}]`)
  }
}

function extractJsonCandidate(text: string): string {
  let raw = (text ?? '').trim()
  if (raw.startsWith('```')) {
    raw = raw.split('\n').slice(1).join('\n')
    if (raw.trimEnd().endsWith('```')) raw = raw.trimEnd().slice(0, -3)
    raw = raw.trim()
  }
  for (const [o, c] of [['{', '}'], ['[', ']']] as const) {
    const s = raw.indexOf(o)
    const e = raw.lastIndexOf(c)
    if (s >= 0 && e > s) {
      const cand = raw.slice(s, e + 1)
      try { JSON.parse(cand); return cand } catch { /* try next */ }
    }
  }
  return raw
}

/** The orchestration script's in-worker runtime (a pure JS string; no require/process/fs/network/timers). */
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

class FatalError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code || 'INVALID_ARGUMENT';
    this.__workflowFatal = true;
  }
}
function fatal(message, code) { return new FatalError(message, code); }
function isPlainObject(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function assertJson(value, path, seen) {
  path = path || '$';
  seen = seen || new Set();
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw fatal(path + ': non-finite number is not valid JSON', 'RESULT_UNSERIALIZABLE');
    return;
  }
  if (typeof value === 'undefined') throw fatal(path + ': undefined is not valid JSON (return null instead)', 'RESULT_UNSERIALIZABLE');
  if (Array.isArray(value)) {
    if (seen.has(value)) throw fatal(path + ': circular reference is not valid JSON', 'RESULT_UNSERIALIZABLE');
    seen.add(value);
    for (let i = 0; i < value.length; i++) assertJson(value[i], path + '[' + i + ']', seen);
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    const proto = Object.getPrototypeOf(value);
    const plain = proto === null || proto === Object.prototype || (proto && Object.getPrototypeOf(proto) === null && proto.constructor && proto.constructor.name === 'Object');
    if (!plain) throw fatal(path + ': non-plain object is not valid JSON', 'RESULT_UNSERIALIZABLE');
    if (seen.has(value)) throw fatal(path + ': circular reference is not valid JSON', 'RESULT_UNSERIALIZABLE');
    seen.add(value);
    for (const k of Object.keys(value)) assertJson(value[k], path + '.' + k, seen);
    seen.delete(value);
    return;
  }
  throw fatal(path + ': ' + typeof value + ' is not a JSON value', 'RESULT_UNSERIALIZABLE');
}

const limits = workerData.limits;
let currentPhase;
let nextCallId = 1;
const pending = new Map();
let cancelled = false;

const ALLOWED_SCHEMA_KEYS = new Set(['type','properties','required','additionalProperties','items','enum','const','oneOf']);
const ALLOWED_TYPES = new Set(['object','array','string','number','integer','boolean','null']);
function validateSchema(schema, root, path) {
  path = path || 'schema';
  if (!isPlainObject(schema)) throw fatal(path + ' must be a JSON Schema object', 'UNSUPPORTED_SCHEMA');
  for (const key of Object.keys(schema)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) throw fatal(path + '.' + key + ': unsupported schema keyword (allowed: type/properties/required/additionalProperties/items/enum/const/oneOf)', 'UNSUPPORTED_SCHEMA');
  }
  if (root && schema.type !== 'object') throw fatal('agent opts.schema must be an object-rooted JSON Schema (type: "object")', 'UNSUPPORTED_SCHEMA');
  if (schema.type !== undefined && (typeof schema.type !== 'string' || !ALLOWED_TYPES.has(schema.type))) throw fatal(path + '.type: unsupported type', 'UNSUPPORTED_SCHEMA');
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) throw fatal(path + '.properties must be an object', 'UNSUPPORTED_SCHEMA');
    for (const k of Object.keys(schema.properties)) validateSchema(schema.properties[k], false, path + '.properties.' + k);
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(function(x){ return typeof x !== 'string'; }))) throw fatal(path + '.required must be array of strings', 'UNSUPPORTED_SCHEMA');
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') validateSchema(schema.additionalProperties, false, path + '.additionalProperties');
  if (schema.items !== undefined) validateSchema(schema.items, false, path + '.items');
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) throw fatal(path + '.enum must be an array', 'UNSUPPORTED_SCHEMA');
  if (schema.oneOf !== undefined) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) throw fatal(path + '.oneOf must be a non-empty array', 'UNSUPPORTED_SCHEMA');
    for (let i = 0; i < schema.oneOf.length; i++) validateSchema(schema.oneOf[i], false, path + '.oneOf[' + i + ']');
  }
}

function agent(prompt, opts) {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) throw fatal('agent(prompt) requires a non-empty string prompt', 'INVALID_ARGUMENT');
  if (cancelled) throw fatal('workflow run was cancelled', 'CANCELLED');
  const o = opts === undefined ? {} : opts;
  if (!isPlainObject(o)) throw fatal('agent(prompt, opts) opts must be a plain object', 'INVALID_ARGUMENT');
  const allowed = new Set(['label','phase','provider','model','schema']);
  for (const key of Object.keys(o)) {
    if (!allowed.has(key)) throw fatal('agent() unsupported option "' + key + '" (allowed: label/phase/provider/model/schema)', 'UNSUPPORTED_OPTION');
  }
  if (o.label !== undefined && (typeof o.label !== 'string' || o.label.trim().length === 0)) throw fatal('agent opts.label must be a non-empty string', 'INVALID_ARGUMENT');
  if (o.phase !== undefined && (typeof o.phase !== 'string' || o.phase.trim().length === 0)) throw fatal('agent opts.phase must be a non-empty string', 'INVALID_ARGUMENT');
  if (o.provider !== undefined && (typeof o.provider !== 'string' || o.provider.trim().length === 0)) throw fatal('agent opts.provider must be a non-empty string', 'INVALID_ARGUMENT');
  if (o.model !== undefined && (typeof o.model !== 'string' || o.model.trim().length === 0)) throw fatal('agent opts.model must be a non-empty string', 'INVALID_ARGUMENT');
  if (o.schema !== undefined) validateSchema(o.schema, true);
  const callId = nextCallId++;
  return new Promise(function(resolve, reject) {
    pending.set(callId, { resolve: resolve, reject: reject });
    parentPort.postMessage({ type: 'call', callId: callId, prompt: prompt, opts: o });
  });
}

function parallel(thunks) {
  if (!Array.isArray(thunks)) throw fatal('parallel(thunks) requires an array of zero-argument functions', 'INVALID_ARGUMENT');
  if (thunks.length > limits.maxItemsPerCall) throw fatal('parallel() received ' + thunks.length + ' items (cap ' + limits.maxItemsPerCall + ')', 'ITEM_CAP');
  for (const fn of thunks) if (typeof fn !== 'function') throw fatal('parallel(thunks) elements must be functions', 'INVALID_ARGUMENT');
  return Promise.all(thunks.map(function(fn) {
    return Promise.resolve().then(function() { return fn(); }).catch(function(err) {
      if (err && err.__workflowFatal) throw err;
      return null;
    });
  }));
}

function pipeline(items, ...stages) {
  if (!Array.isArray(items)) throw fatal('pipeline(items, ...stages) requires an array of items', 'INVALID_ARGUMENT');
  if (items.length > limits.maxItemsPerCall) throw fatal('pipeline() received ' + items.length + ' items (cap ' + limits.maxItemsPerCall + ')', 'ITEM_CAP');
  if (stages.length === 0) throw fatal('pipeline(items, ...stages) requires at least one stage function', 'INVALID_ARGUMENT');
  for (const stage of stages) if (typeof stage !== 'function') throw fatal('pipeline() stages must be functions', 'INVALID_ARGUMENT');
  return Promise.all(items.map(function(item, index) {
    return (async function() {
      let prev = item;
      for (const stage of stages) {
        try {
          prev = await stage(prev, item, index);
        } catch (err) {
          if (err && err.__workflowFatal) throw err;
          return null;
        }
      }
      return prev;
    })();
  }));
}

function phase(title) {
  if (typeof title !== 'string' || title.trim().length === 0) throw fatal('phase(title) requires a non-empty string', 'INVALID_ARGUMENT');
  currentPhase = title;
  parentPort.postMessage({ type: 'phase', title: title });
}
function logMsg(message) {
  if (typeof message !== 'string') throw fatal('log(message) requires a string', 'INVALID_ARGUMENT');
  parentPort.postMessage({ type: 'log', message: message });
}

parentPort.on('message', function(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'cancel') {
    cancelled = true;
    for (const entry of pending.values()) {
      const err = fatal('workflow run was cancelled', 'CANCELLED');
      try { entry.reject(err); } catch (_) { /* pending promise already settled */ }
    }
    pending.clear();
    return;
  }
  if (msg.type === 'response') {
    const entry = pending.get(msg.callId);
    if (!entry) return;
    pending.delete(msg.callId);
    if (msg.ok) entry.resolve(msg.value);
    else {
      const err = fatal(String(msg.error || 'agent call failed'), msg.code || 'AGENT_RESULT');
      entry.reject(err);
    }
  }
});

function fail(err) {
  try {
    const code = err && err.code ? String(err.code) : 'INVALID_ARGUMENT';
    const message = err && err.message ? String(err.message) : String(err);
    const fatalFlag = !!(err && err.__workflowFatal);
    parentPort.postMessage({ type: 'error', message: message, code: code, fatal: fatalFlag });
  } catch (e) {
    parentPort.postMessage({ type: 'error', message: 'workflow failed', code: 'INVALID_ARGUMENT', fatal: true });
  }
}

const sandbox = {
  agent: agent,
  parallel: parallel,
  pipeline: pipeline,
  phase: phase,
  log: logMsg,
  args: workerData.args === undefined ? undefined : JSON.parse(JSON.stringify(workerData.args)),
};
const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
let script;
try {
  script = new vm.Script('(async () => {\n' + workerData.body + '\n})()', { filename: 'workflow:' + workerData.meta.name });
} catch (e) {
  fail(fatal('workflow script does not parse: ' + String(e), 'SCRIPT_PARSE'));
  return;
}
let promise;
try {
  promise = script.runInContext(context, { timeout: limits.syncTimeoutMs });
} catch (e) {
  fail(e);
  return;
}
Promise.resolve(promise).then(function(value) {
  try {
    const out = value === undefined ? null : value;
    assertJson(out, '$');
    if (cancelled) { fail(fatal('workflow run was cancelled', 'CANCELLED')); return; }
    parentPort.postMessage({ type: 'done', value: out });
  } catch (e) { fail(e); }
}, function(err) { fail(err); });
`

interface PendingCall {
  callId: number
  prompt: string
  opts: { label?: string; phase?: string; provider?: string; model?: string; schema?: Record<string, unknown> }
  controller: AbortController
}

class WorkerRun implements WorkflowRun {
  readonly id: WorkflowRunId
  readonly meta: WorkflowMeta
  readonly result: Promise<WorkflowResult>
  private resolveResult!: (r: WorkflowResult) => void
  private settled = false
  private disposed = false
  private cancelRequested = false
  private cancelReason = ''
  private worker: Worker
  private readonly runController = new AbortController()
  private readonly workerExit: Promise<number>
  private agentsStarted = 0
  private readonly activeAgents = new Map<number, WorkflowAgentInfo>()
  private readonly endedAgents = new Set<number>()
  private readonly pending = new Map<number, PendingCall>()
  private active = 0
  private readonly queue: Array<() => void> = []
  private currentPhase?: string
  private forceTimer?: ReturnType<typeof setTimeout>
  private terminated = false

  constructor(
    private readonly ctx: Context,
    private readonly runId: WorkflowRunId,
    private readonly info: WorkflowRunInfo,
    private readonly providerId: string,
    private readonly parentSessionId: string | undefined,
    private readonly allowedTools: readonly string[] | undefined,
    private readonly maxConcurrentAgents: number,
    private readonly maxTotalAgents: number,
    private readonly maxItemsPerCall: number,
    private readonly syncTimeoutMs: number,
    private readonly disposeGraceMs: number,
    script: string,
    args: unknown,
    private readonly hooks: {
      phase: (title: string) => void
      log: (message: string) => void
      agentStart: (a: WorkflowAgentInfo) => void
      agentEnd: (a: WorkflowAgentEndInfo) => void
      settled: (r: WorkflowResult) => void
    },
    signal?: AbortSignal,
  ) {
    this.id = runId
    this.meta = info.meta
    this.result = new Promise<WorkflowResult>((resolve) => { this.resolveResult = resolve })
    const workerData = { body: script, meta: info.meta, ...(args !== undefined ? { args } : {}), limits: { maxItemsPerCall, syncTimeoutMs } }
    this.worker = new Worker(`(function(){\n${WORKER_SOURCE}\n})();`, { eval: true, workerData, env: {}, stdout: false, stderr: false })
    this.workerExit = new Promise<number>((resolve) => { this.worker.once('exit', (code) => resolve(code)) })
    this.worker.on('message', (msg) => { void this.onMessage(msg) })
    this.worker.on('error', (err) => { this.settle('error', undefined, `workflow worker error: ${String((err as Error)?.message ?? err)}`) })
    this.worker.on('exit', (code) => {
      if (!this.settled) {
        if (this.cancelRequested) this.settle('cancelled', undefined, this.cancelReason || 'cancelled')
        else this.settle('error', undefined, `workflow worker exited before returning a result (code ${code})`)
      }
    })
    if (signal) {
      if (signal.aborted) this.cancel('aborted before start')
      else signal.addEventListener('abort', () => this.cancel('aborted'), { once: true })
    }
  }

  cancel(reason = 'cancelled'): void {
    if (this.settled || this.cancelRequested) return
    this.cancelRequested = true
    this.cancelReason = reason
    try { this.runController.abort() } catch { /* ignore */ }
    try { this.worker.postMessage({ type: 'cancel' }) } catch { /* ignore */ }
    for (const call of this.pending.values()) {
      try { call.controller.abort() } catch { /* ignore */ }
    }
    // force-kill the worker after a bounded wait and settle cancelled
    this.forceTimer = setTimeout(() => {
      if (this.settled) return
      for (const agent of this.activeAgents.values()) this.emitAgentEnd(agent, 'cancelled')
      void this.terminateWorker()
      this.settle('cancelled', undefined, reason)
    }, Math.max(1, this.disposeGraceMs))
    this.forceTimer.unref?.()
  }

  async dispose(): Promise<void> {
    if (this.disposed) { await this.result; return }
    this.disposed = true
    if (!this.settled) this.cancel('workflow disposed')
    await this.result
    if (this.forceTimer) clearTimeout(this.forceTimer)
    await this.terminateWorker()
    await Promise.race([this.workerExit, new Promise((r) => setTimeout(r, Math.max(50, this.disposeGraceMs)))])
  }

  private async terminateWorker(): Promise<void> {
    if (this.terminated) return
    this.terminated = true
    try { await this.worker.terminate() } catch { /* ignore */ }
  }

  private emitAgentStart(info: WorkflowAgentInfo): void {
    if (this.endedAgents.has(info.seq)) return
    this.activeAgents.set(info.seq, info)
    try { this.hooks.agentStart(info) } catch { /* ignore */ }
  }

  private emitAgentEnd(info: WorkflowAgentInfo, outcome: WorkflowAgentOutcome): void {
    if (this.endedAgents.has(info.seq)) return
    this.endedAgents.add(info.seq)
    this.activeAgents.delete(info.seq)
    try { this.hooks.agentEnd({ ...info, outcome }) } catch { /* ignore */ }
  }

  private settle(stopReason: WorkflowStopReason, value?: unknown, error?: string): void {
    if (this.settled) return
    this.settled = true
    if (this.forceTimer) clearTimeout(this.forceTimer)
    for (const agent of this.activeAgents.values()) this.emitAgentEnd(agent, 'cancelled')
    const res: WorkflowResult = {
      value: value === undefined ? null : value,
      stopReason,
      ...(error !== undefined ? { error } : {}),
      agentsStarted: this.agentsStarted,
    }
    try { this.hooks.settled(res) } catch { /* ignore */ }
    this.resolveResult(res)
    void this.terminateWorker()
  }

  private async onMessage(msg: any): Promise<void> {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'phase' && typeof msg.title === 'string') {
      this.currentPhase = msg.title
      try { this.hooks.phase(msg.title) } catch { /* ignore */ }
      return
    }
    if (msg.type === 'log' && typeof msg.message === 'string') {
      try { this.hooks.log(msg.message) } catch { /* ignore */ }
      return
    }
    if (msg.type === 'call') {
      const callId = Number(msg.callId)
      const prompt = String(msg.prompt ?? '')
      const opts = (msg.opts && typeof msg.opts === 'object' ? msg.opts : {}) as PendingCall['opts']
      if (this.cancelRequested) {
        this.post({ type: 'response', callId, ok: false, error: 'workflow run was cancelled', code: 'CANCELLED', fatal: true })
        return
      }
      try {
        const value = await this.handleAgent(callId, prompt, opts)
        if (!this.cancelRequested) this.post({ type: 'response', callId, ok: true, value })
        else this.post({ type: 'response', callId, ok: false, error: this.cancelReason || 'cancelled', code: 'CANCELLED', fatal: true })
      } catch (e) {
        const code = e instanceof WorkflowError ? e.code : 'AGENT_RESULT'
        const message = String((e as Error)?.message ?? e)
        this.post({ type: 'response', callId, ok: false, error: message, code, fatal: true })
      }
      return
    }
    if (msg.type === 'done') {
      if (this.cancelRequested) { this.settle('cancelled', undefined, this.cancelReason || 'cancelled'); return }
      try {
        const value = msg.value === undefined ? null : msg.value
        assertJsonValue(value)
        this.settle('completed', value)
      } catch (e) {
        this.settle('error', null, String((e as Error)?.message ?? e))
      }
      return
    }
    if (msg.type === 'error') {
      if (this.cancelRequested) { this.settle('cancelled', undefined, this.cancelReason || 'cancelled'); return }
      const code = typeof msg.code === 'string' ? `${msg.code}: ` : ''
      const message = `${code}${String(msg.message ?? 'workflow failed')}`
      this.settle(msg.code === 'CANCELLED' && this.cancelRequested ? 'cancelled' : 'error', undefined, message)
    }
  }

  private post(msg: Record<string, unknown>): void {
    try { this.worker.postMessage(msg) } catch { /* ignore */ }
  }

  private async acquireSlot(): Promise<void> {
    if (this.active < this.maxConcurrentAgents) { this.active += 1; return }
    await new Promise<void>((resolve) => this.queue.push(resolve))
    this.active += 1
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.queue.shift()
    if (next) next()
  }

  private async handleAgent(callId: number, prompt: string, opts: PendingCall['opts']): Promise<unknown> {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new WorkflowError('agent(prompt) requires a non-empty string prompt', 'INVALID_ARGUMENT')
    const allowed = new Set(['label', 'phase', 'provider', 'model', 'schema'])
    for (const key of Object.keys(opts)) {
      if (!allowed.has(key)) throw new WorkflowError(`agent() unsupported option "${key}" (allowed: label/phase/provider/model/schema)`, 'UNSUPPORTED_OPTION')
    }
    if (opts.schema !== undefined) validateWorkflowSchema(opts.schema)
    if (this.agentsStarted >= this.maxTotalAgents) {
      throw new WorkflowError(`workflow total agent cap reached (${this.maxTotalAgents}); max_total_agents`, 'AGENT_CAP')
    }
    const seq = ++this.agentsStarted
    const label = typeof opts.label === 'string' && opts.label.trim() ? opts.label : prompt.replace(/\s+/g, ' ').slice(0, 48)
    const phase = typeof opts.phase === 'string' && opts.phase.trim() ? opts.phase : this.currentPhase
    const baseInfo: WorkflowAgentInfo = { seq, label, ...(phase ? { phase } : {}), childId: '' }
    const controller = new AbortController()
    const pending: PendingCall = { callId, prompt, opts, controller }
    this.pending.set(callId, pending)
    const onAbort = () => { try { controller.abort() } catch { /* ignore */ } }
    this.runController.signal.addEventListener('abort', onAbort, { once: true })
    let started = false
    let startedInfo: WorkflowAgentInfo | undefined
    const start = (childId: string) => {
      if (started) return
      started = true
      startedInfo = { ...baseInfo, childId }
      this.emitAgentStart(startedInfo)
    }
    await this.acquireSlot()
    try {
      if (this.cancelRequested || controller.signal.aborted) throw new WorkflowError('workflow run was cancelled', 'CANCELLED')
      const provider = this.ctx.subagents.provider(this.providerId)
      let res
      try {
        res = await provider.start({
          ...(this.parentSessionId ? { parentSessionId: this.parentSessionId } : {}),
          goal: label,
          prompt,
          ...(opts.provider ? { provider: opts.provider } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.schema ? { outputSchema: opts.schema } : {}),
          ...(this.allowedTools ? { allowedTools: this.allowedTools } : {}),
          signal: controller.signal,
          meta: { workflow_run_id: this.runId, seq },
          callbacks: {
            onStart: (info: { sessionId: string }) => { start(info.sessionId) },
          },
        })
      } catch (e) {
        if (this.cancelRequested || controller.signal.aborted) {
          if (started && startedInfo) this.emitAgentEnd(startedInfo, 'cancelled')
          throw new WorkflowError('workflow run was cancelled', 'CANCELLED')
        }
        if (started && startedInfo) this.emitAgentEnd(startedInfo, 'failed')
        throw new WorkflowError(`agent start failed: ${String((e as Error)?.message ?? e)}`, 'AGENT_RESULT', { cause: e })
      }
      if (!started) start(res.sessionId ?? `wf-${this.runId}-${seq}`)
      if (this.cancelRequested || controller.signal.aborted) {
        if (startedInfo) this.emitAgentEnd(startedInfo, 'cancelled')
        throw new WorkflowError('workflow run was cancelled', 'CANCELLED')
      }
      if (res.status !== 'completed') {
        if (startedInfo) this.emitAgentEnd(startedInfo, 'failed')
        return null
      }
      if (opts.schema) {
        if (res.schemaValid === false) {
          if (startedInfo) this.emitAgentEnd(startedInfo, 'failed')
          return null
        }
        let parsed: unknown
        try { parsed = JSON.parse(extractJsonCandidate(res.text)) } catch {
          if (startedInfo) this.emitAgentEnd(startedInfo, 'failed')
          return null
        }
        try { assertJsonValue(parsed) } catch {
          if (startedInfo) this.emitAgentEnd(startedInfo, 'failed')
          return null
        }
        if (startedInfo) this.emitAgentEnd(startedInfo, 'completed')
        return parsed
      }
      if (startedInfo) this.emitAgentEnd(startedInfo, 'completed')
      return res.text
    } catch (e) {
      if (e instanceof WorkflowError) {
        if ((e.code === 'CANCELLED' || this.cancelRequested) && startedInfo && !this.endedAgents.has(startedInfo.seq)) this.emitAgentEnd(startedInfo, 'cancelled')
        throw e
      }
      if (startedInfo) this.emitAgentEnd(startedInfo, this.cancelRequested ? 'cancelled' : 'failed')
      throw new WorkflowError(String((e as Error)?.message ?? e), this.cancelRequested ? 'CANCELLED' : 'AGENT_RESULT', { cause: e })
    } finally {
      this.pending.delete(callId)
      this.runController.signal.removeEventListener('abort', onAbort)
      this.releaseSlot()
    }
  }
}

export class WorkerThreadWorkflowEngine extends WorkflowEngine {
  static inject = ['subagents'] as const
  private readonly provider: string
  private readonly maxConcurrentAgents: number
  private readonly maxTotalAgents: number
  private readonly maxItemsPerCall: number
  private readonly syncTimeoutMs: number
  private readonly disposeGraceMs: number
  private readonly activeRuns = new Set<WorkflowRun>()

  constructor(ctx: Context, config: WorkflowWorkerConfig = {}) {
    super(ctx)
    this.provider = config.provider && config.provider.trim() ? config.provider.trim() : DEFAULT_PROVIDER
    this.maxConcurrentAgents = config.maxConcurrentAgents && config.maxConcurrentAgents > 0
      ? Math.trunc(config.maxConcurrentAgents)
      : Math.min(16, Math.max(1, availableParallelism() - 2))
    this.maxTotalAgents = Math.max(1, Math.trunc(config.maxTotalAgents ?? DEFAULT_MAX_TOTAL_AGENTS))
    this.maxItemsPerCall = Math.max(1, Math.trunc(config.maxItemsPerCall ?? DEFAULT_MAX_ITEMS_PER_CALL))
    this.syncTimeoutMs = Math.max(1, Math.trunc(config.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS))
    this.disposeGraceMs = Math.max(1, Math.trunc(config.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS))
    this.ctx.effect(() => () => {
      for (const run of [...this.activeRuns]) {
        try { run.cancel('engine disposed') } catch { /* ignore */ }
        void Promise.resolve(run.dispose()).catch(() => {})
      }
      this.activeRuns.clear()
    })
  }

  start(request: WorkflowStartRequest): WorkflowRun {
    const meta = validateMeta(request?.meta)
    assertBodyParses(String(request?.script ?? ''), meta.name)
    if (request.args !== undefined) {
      try { assertJsonValue(request.args) } catch (e) { throw new WorkflowError(`workflow args must be plain JSON: ${String((e as Error)?.message ?? e)}`, 'INVALID_ARGUMENT') }
    }
    let maxTotalAgents = this.maxTotalAgents
    if (request.maxTotalAgents !== undefined) {
      if (!Number.isSafeInteger(request.maxTotalAgents) || request.maxTotalAgents < 1) throw new WorkflowError('workflow maxTotalAgents must be a positive safe integer', 'INVALID_ARGUMENT')
      if (request.maxTotalAgents > this.maxTotalAgents) throw new WorkflowError(`workflow maxTotalAgents ${request.maxTotalAgents} exceeds the engine ceiling ${this.maxTotalAgents}`, 'INVALID_ARGUMENT')
      maxTotalAgents = request.maxTotalAgents
    }
    const providerId = request.subagentProvider ?? this.provider
    if (!providerId || providerId !== providerId.trim() || !this.ctx.subagents.hasProvider(providerId)) {
      throw new WorkflowError(`no subagent provider registered for "${providerId}"`, 'AGENT_START')
    }
    const id: WorkflowRunId = `wf-${randomBytes(6).toString('hex')}`
    const info: WorkflowRunInfo = { id, meta, ...(request.parentSessionId ? { parentSessionId: request.parentSessionId } : {}) }
    const engine = this
    const hooks = {
      phase: (title: string) => engine.emitWorkflowEvent('workflow/phase', info, title),
      log: (message: string) => engine.emitWorkflowEvent('workflow/log', info, message),
      agentStart: (agent: WorkflowAgentInfo) => engine.emitWorkflowEvent('workflow/agent-start', info, agent),
      agentEnd: (agent: WorkflowAgentEndInfo) => engine.emitWorkflowEvent('workflow/agent-end', info, agent),
      settled: (result: WorkflowResult) => {
        engine.activeRuns.delete(run)
        const resultInfo: WorkflowResultInfo = { stopReason: result.stopReason, ...(result.error !== undefined ? { error: result.error } : {}), agentsStarted: result.agentsStarted }
        engine.emitWorkflowEvent('workflow/end', info, resultInfo)
      },
    }
    const run = new WorkerRun(
      this.ctx, id, info, providerId, request.parentSessionId, request.allowedTools,
      this.maxConcurrentAgents, maxTotalAgents, this.maxItemsPerCall, this.syncTimeoutMs, this.disposeGraceMs,
      String(request.script ?? ''), request.args, hooks, request.signal,
    )
    void run.result.then(() => { this.activeRuns.delete(run) })
    this.activeRuns.add(run)
    this.emitWorkflowEvent('workflow/start', info)
    return run
  }
}

export default WorkerThreadWorkflowEngine
