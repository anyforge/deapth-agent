// adapted from Hermes: tools/todo_tool.py, tools/clarify_tool.py, tools/web_tools.py
// semantically-equivalent adaptation. No hardcoded credentials: web_extract uses node:fetch, keyless.
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import dns from "node:dns";

import type { ToolExecutionContext, ToolDefinition } from '@deapth/tools'

// ─── shared helpers ────────────────────────────────────────────────────────────────
// adapted from registry.py: tool_error / _bound_error_text (error body capped at 2048 chars)
const MAX_TOOL_ERROR_CHARS = 2048;
const TRUNCATION_MARKER = "… [truncated]";

function boundErrorText(text: string): string {
  if (text.length <= MAX_TOOL_ERROR_CHARS) return text;
  return text.slice(0, MAX_TOOL_ERROR_CHARS - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}
function toolError(message: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ error: boundErrorText(String(message)), ...extra });
}
function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

// ══════════════════════════════════════════════════════════════════════════════
// 1) todo_list — adapted from todo_tool.py (TodoStore semantics equivalent: in-memory, isolated per sessionId)
// ══════════════════════════════════════════════════════════════════════════════
const VALID_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
type Status = (typeof VALID_STATUSES)[number];
const MAX_TODO_CONTENT_CHARS = 4000;
const MAX_TODO_ITEMS = 256;
const _TRUNCATION_MARKER = "… [truncated]";

interface TodoItem {
  id: string;
  content: string;
  status: Status;
  parent?: string;
}
interface TodoStoreState {
  items: TodoItem[];
  revision: number;
}

// one state per session (equivalent to Python's "one TodoStore per AIAgent")
const todoStores = new Map<string, TodoStoreState>();
function getTodoStore(sessionId?: string): TodoStoreState {
  const key = sessionId ?? "__default__";
  let st = todoStores.get(key);
  if (!st) {
    st = { items: [], revision: 0 };
    todoStores.set(key, st);
  }
  return st;
}

function capContent(content: string): string {
  if (content.length > MAX_TODO_CONTENT_CHARS) {
    return content.slice(0, MAX_TODO_CONTENT_CHARS - _TRUNCATION_MARKER.length) + _TRUNCATION_MARKER;
  }
  return content;
}

// adapted from _validate: non-dict placeholder, empty content throws, invalid status falls back to pending, parent==id dropped
function validateItem(item: unknown): TodoItem {
  const rec = asRecord(item);
  if (!rec) return { id: "?", content: "(invalid item)", status: "pending" };
  const id = String(rec.id ?? "").trim() || "?";
  const content = String(rec.content ?? "").trim();
  if (!content) {
    throw new Error(`Todo item '${id}' has empty or missing content. Each item must have a non-empty description.`);
  }
  const rawStatus = String(rec.status ?? "pending").trim().toLowerCase();
  const status: Status = (VALID_STATUSES as readonly string[]).includes(rawStatus)
    ? (rawStatus as Status)
    : "pending";
  const result: TodoItem = { id, content: capContent(content), status };
  const parent = String(rec.parent ?? "").trim();
  if (parent && parent !== id) result.parent = parent;
  return result;
}

// adapted from _dedupe_by_id: same id keeps the last occurrence (ordered by original position)
function dedupeById(todos: unknown[]): unknown[] {
  const lastIndex = new Map<string, number>();
  todos.forEach((item, i) => {
    const key =
      asRecord(item) !== null
        ? String((item as Record<string, unknown>).id ?? "").trim() || "?"
        : `__invalid_${i}`;
    lastIndex.set(key, i);
  });
  return [...lastIndex.values()].sort((a, b) => a - b).map((i) => todos[i]);
}

// adapted from _sanitize_parents: drop dangling parents, break cycles
function sanitizeParents(items: TodoItem[]): void {
  const byId = new Map(items.map((it) => [it.id, it]));
  for (const item of items) {
    if (item.parent && !byId.has(item.parent)) delete item.parent;
  }
  for (const item of items) {
    const walked = new Set<string>([item.id]);
    let node: TodoItem | undefined = item;
    while (node?.parent) {
      if (walked.has(node.parent)) {
        delete byId.get(node.parent)?.parent;
        break;
      }
      node = byId.get(node.parent);
      if (node) walked.add(node.id);
    }
  }
}

// adapted from _normalize_order: move in_progress before an earlier pending (no-op with parent nesting or non-single in_progress)
function normalizeOrder(items: TodoItem[]): TodoItem[] {
  const statuses = items.map((it) => it.status);
  if (items.some((it) => it.parent) || !statuses.includes("in_progress")) return items;
  const activeIndex = statuses.indexOf("in_progress");
  if (!statuses.slice(0, activeIndex).includes("pending")) return items;
  const normalized = [...items];
  normalized.splice(statuses.indexOf("pending"), 0, normalized.splice(activeIndex, 1)[0]);
  return normalized;
}

function freshItems(todos: unknown[]): TodoItem[] {
  return normalizeOrder(dedupeById(todos).map(validateItem));
}

// adapted from write(): merge=false replaces wholesale; merge=true updates/adds by id; invalid input rolls back wholesale
function writeTodos(st: TodoStoreState, todos: unknown[], merge: boolean): TodoItem[] {
  const before = JSON.parse(JSON.stringify(st.items)) as TodoItem[];
  try {
    if (merge) {
      const existing = new Map(st.items.map((it) => [it.id, it]));
      for (const t of dedupeById(todos)) {
        const rec = asRecord(t);
        if (!rec) continue;
        const itemId = String(rec.id ?? "").trim();
        if (!itemId) continue; // can't merge without an id
        const cur = existing.get(itemId);
        if (!cur) {
          const validated = validateItem(t);
          existing.set(validated.id, validated);
          st.items.push(validated);
          continue;
        }
        if (rec.content) cur.content = capContent(String(rec.content).trim());
        if (rec.status && (VALID_STATUSES as readonly string[]).includes(String(rec.status).trim().toLowerCase())) {
          cur.status = String(rec.status).trim().toLowerCase() as Status;
        }
        if ("parent" in rec) {
          const parent = String(rec.parent ?? "").trim();
          if (parent) cur.parent = parent;
          else delete cur.parent;
        }
      }
      const rebuilt = st.items.map((it) => existing.get(it.id) ?? it);
      st.items = normalizeOrder(rebuilt);
    } else {
      st.items = freshItems(todos);
    }
  } catch (e) {
    st.items = before; // a rejected write leaves no half-built list
    throw e;
  }
  st.items.splice(MAX_TODO_ITEMS); // keep the priority head
  sanitizeParents(st.items);
  if (JSON.stringify(st.items) !== JSON.stringify(before)) st.revision += 1;
  return JSON.parse(JSON.stringify(st.items));
}

function todoListExecute(args: unknown, context: ToolExecutionContext): string {
  const st = getTodoStore(context.sessionId);
  const rec = asRecord(args) ?? {};
  const todos = rec.todos;

  let items: TodoItem[];
  if (todos === undefined || todos === null) {
    items = JSON.parse(JSON.stringify(st.items));
  } else {
    if (!Array.isArray(todos)) return toolError(`todos must be a list, got ${typeof todos}`);
    try {
      items = writeTodos(st, todos, rec.merge === true);
    } catch (e) {
      return toolError(String(e instanceof Error ? e.message : e));
    }
  }
  const summary: Record<string, number> = { total: items.length };
  for (const s of VALID_STATUSES) summary[s] = items.filter((i) => i.status === s).length;
  return JSON.stringify({ todos: items, revision: st.revision, summary });
}

// ── todo_list JSON Schema (field names/types/description adapted verbatim, lines 241-295) ────────
const TODO_SCHEMA: Record<string, unknown> = {
  name: "todo_list",
  description:
    "Track a task list for multi-step work (3+ steps). Use for complex tasks " +
    "with 3+ steps or when the user provides multiple tasks. " +
    "For 'all N items' tasks, enumerate every instance as its own checklist " +
    "item so none are silently dropped. " +
    "Call with no parameters to read the current list.\n" +
    "List order is priority. Only ONE item in_progress at a time. " +
    "Break large phases into subtasks via parent. " +
    "Mark an item completed only after the work is verified done, never " +
    "based on intent. If something fails, cancel it and add a revised " +
    "item. Always returns the full current list.",
  parameters: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        description: "Task items to write.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Stable item id (e.g. '1', '2a')" },
            content: { type: "string", description: "Task description" },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed", "cancelled"],
              description: "Task status; only one item should be in_progress at a time",
            },
            parent: {
              type: "string",
              description:
                "Optional id of another item, making this a nested subtask. Omit for top-level.",
            },
          },
          required: ["id", "content", "status"],
        },
      },
      merge: {
        type: "boolean",
        description:
          "true: update existing items by id, add new ones. " +
          "false: replace the entire list with a fresh plan.",
        default: false,
      },
    },
    required: [],
  },
};

// ══════════════════════════════════════════════════════════════════════════════
// 2) clarify — adapted from clarify_tool.py (1-5 structured questions, UI callback injected by the platform)
// ══════════════════════════════════════════════════════════════════════════════
const MAX_CHOICES = 4;
const MAX_QUESTIONS = 5;
const MAX_CHOICE_CHARS = 8000;
const RECOMMENDED_LABEL = "(Recommended)";
const _UNAVAILABLE = "Clarify tool is not available in this execution context.";
const _SHAPE =
  "Pass questions=[{question, choices?, multi_select?}]; a single question is a one-entry array.";

interface NormalizedQuestion {
  qid: string;
  question: string;
  choices: string[] | null;
  choices_offered: string[] | null;
  multi_select: boolean;
}

// platform-injected UI callback (equivalent to Python kw["callback"])
export interface ClarifyReply {
  answers?: Record<string, unknown>;
  outcome: string;
  notice?: string;
}
let clarifyCallback: ((shown: NormalizedQuestion[], context?: ToolExecutionContext) => ClarifyReply | Promise<ClarifyReply>) | null = null;
/** clarify callback for non-TUI platforms (e.g. channels): routed by ToolExecutionContext. */
let channelClarifyCallback: ((shown: NormalizedQuestion[], context: ToolExecutionContext) => ClarifyReply | Promise<ClarifyReply>) | null = null;
export function setChannelClarifyCallback(cb: ((shown: NormalizedQuestion[], context: ToolExecutionContext) => ClarifyReply | Promise<ClarifyReply>) | null): void { channelClarifyCallback = cb }
export function setClarifyCallback(
  cb: ((shown: NormalizedQuestion[], context?: ToolExecutionContext) => ClarifyReply | Promise<ClarifyReply>) | null,
): void {
  clarifyCallback = cb;
}

// adapted from mark_recommended: append "(Recommended)" to the first choice (single choice untouched; idempotent)
function markRecommended(choices: string[]): string[] {
  const first = (choices[0] ?? "").trim();
  if (choices.length < 2 || first !== stripRecommended(first)) return choices;
  return [`${first} ${RECOMMENDED_LABEL}`, ...choices.slice(1)];
}
function stripRecommended(text: string): string {
  const stripped = String(text).trim();
  if (stripped.toLocaleLowerCase().endsWith(RECOMMENDED_LABEL.toLocaleLowerCase())) {
    return stripped.slice(0, -RECOMMENDED_LABEL.length).trim();
  }
  return stripped;
}

function normalizeQuestions(questions: unknown): [NormalizedQuestion[] | null, string | null] {
  if (!Array.isArray(questions) || questions.length === 0) {
    return [null, `questions must be a non-empty array. ${_SHAPE}`];
  }
  if (questions.length > MAX_QUESTIONS) {
    return [null, `questions supports at most ${MAX_QUESTIONS} items.`];
  }
  const normalized: NormalizedQuestion[] = [];
  for (let index = 0; index < questions.length; index++) {
    const item = asRecord(questions[index]);
    if (!item) return [null, `questions[${index}] must be an object. ${_SHAPE}`];
    const text = String(item.question ?? "").trim();
    if (!text) return [null, `questions[${index}].question must be non-empty text.`];
    let choices = item.choices;
    if (choices !== undefined && choices !== null) {
      if (!Array.isArray(choices) || !choices.every((c) => typeof c === "string")) {
        return [null, `questions[${index}].choices must be a list of strings.`];
      }
      for (let pos = 0; pos < choices.length; pos++) {
        const c = choices[pos] as string;
        if (c.trim().length > MAX_CHOICE_CHARS) {
          return [
            null,
            `questions[${index}].choices[${pos}] is ${c.trim().length} characters; the limit is ` +
              `${MAX_CHOICE_CHARS}. Move detail into the question text and resend.`,
          ];
        }
      }
      const cleaned = choices.map((c) => (c as string).trim()).filter((c) => c).slice(0, MAX_CHOICES);
      if (choices.length && cleaned.length === 0) {
        return [
          null,
          `questions[${index}].choices has ${choices.length} entries but all are blank. ` +
            "Send real labels, or omit choices to ask open-ended.",
        ];
      }
      choices = cleaned.length ? cleaned : null;
    } else {
      choices = null;
    }
    const choiceList = (choices as string[] | null) ?? null;
    normalized.push({
      qid: `q${index}`,
      question: text,
      choices: choiceList ? markRecommended([...choiceList]) : null,
      choices_offered: choiceList ? [...choiceList] : null,
      multi_select: Boolean(item.multi_select) && Boolean(choiceList),
    });
  }
  return [normalized, null];
}

// adapted from _clean_answer / _response_status: strip display-layer labels, map back to the original choice
function cleanAnswer(raw: unknown, multi: boolean): unknown {
  if (!multi) return stripRecommended(String(raw ?? ""));
  if (typeof raw === "string") {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    raw = Array.isArray(parsed) ? parsed : [raw];
  }
  if (!Array.isArray(raw)) raw = [raw];
  return (raw as unknown[]).map((i) => stripRecommended(String(i))).filter((s) => s.trim());
}

function resultJson(normalized: NormalizedQuestion[], reply: ClarifyReply, shown?: NormalizedQuestion[]): string {
  const answers = reply.answers ?? {};
  const responses: unknown[] = [];
  normalized.forEach((entry, i) => {
    const seen = (shown ?? normalized)[i];
    const raw = answers[entry.qid];
    let value: unknown = raw !== null && raw !== "" && raw !== undefined ? cleanAnswer(raw, entry.multi_select) : null;
    const status: string = value && (Array.isArray(value) ? value.length : String(value)) ? "answered"
      : entry.qid in answers ? "skipped" : "unanswered";
    const back = new Map<string, string>();
    (seen.choices_offered ?? []).forEach((v, idx) => back.set(v, entry.choices_offered?.[idx] ?? v));
    if (back.size && value) {
      value = Array.isArray(value)
        ? (value as string[]).map((v) => back.get(v) ?? v)
        : back.get(String(value)) ?? value;
    }
    responses.push({
      question: entry.question,
      choices_offered: entry.choices_offered,
      status,
      user_response: value,
    });
  });
  const result: Record<string, unknown> = { responses, outcome: reply.outcome };
  if (reply.notice) result.notice = String(reply.notice);
  return JSON.stringify(result);
}

async function clarifyExecute(args: unknown, _context: ToolExecutionContext): Promise<string> {
  const rec = asRecord(args) ?? {};
  const [normalized, error] = normalizeQuestions(rec.questions);
  if (error || !normalized) return toolError(error ?? "Invalid questions.");
  const useChannel = Boolean(channelClarifyCallback && _context?.sessionId?.startsWith('chan-'))
  if (!useChannel && !clarifyCallback) return toolError(_UNAVAILABLE);

  // adapted from prose(): dedupe-rename identical texts, ensuring two choices with identical display/redacted text still map back to their original values
  const prose = (texts: (string | null)[] | null): (string | null)[] | null => {
    if (!texts) return texts;
    const out: string[] = [];
    for (const text of texts) {
      let label = String(text ?? "");
      let n = 1;
      while (out.includes(label)) {
        n += 1;
        label = `${text} (${n})`;
      }
      out.push(label);
    }
    return out;
  };

  const shown: NormalizedQuestion[] = normalized.map((q) => {
    const offered = prose(q.choices_offered) as string[] | null;
    return {
      ...q,
      question: (prose([q.question]) as string[])[0],
      choices_offered: offered,
      choices: offered ? markRecommended([...offered]) : null,
    };
  });

  try {
    const reply = useChannel ? await channelClarifyCallback!(shown, _context) : await clarifyCallback!(shown, _context);
    return resultJson(normalized, reply, shown);
  } catch (exc) {
    return toolError(`Failed to get user input: ${exc instanceof Error ? exc.message : exc}`);
  }
}

// ── clarify JSON Schema (field names/types/description adapted verbatim, lines 159-212) ────────
const CLARIFY_SCHEMA: Record<string, unknown> = {
  name: "clarify",
  description:
    "Ask the user one or more questions when you need a decision or feedback. " +
    "Pass every question in `questions` — a single question is a " +
    "one-entry array, and several INDEPENDENT questions belong in ONE " +
    "call (one form beats a chain of clarify calls; if one answer would " +
    "change another question, ask separately). Per question: " +
    "single-select (put your recommended option FIRST, the UI marks it " +
    "'(Recommended)' and auto-appends an 'Other' free-text row), " +
    "multi-select (multi_select=true), or open-ended (omit choices). " +
    "Options go ONLY in `choices`, never enumerated inside the question " +
    "text (choices render as pickable rows; options written into the " +
    "question are dead prose the user can't click). " +
    "Result: {responses: [...], outcome} in question order. " +
    "Each response has status answered, skipped or unanswered " +
    "(user_response is null unless answered); outcome is submitted, " +
    "cancelled, timed_out or undelivered, with a notice saying why " +
    "when the wait ended without a submit. Prefer deciding " +
    "low-stakes questions yourself; don't use this for dangerous-command " +
    "confirmation (the terminal tool handles that).",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        maxItems: MAX_QUESTIONS,
        description:
          "The question(s). Each: question text (options excluded), " +
          "optional choices (recommended first; omit for free-text), " +
          "optional multi_select. Responses come back in question " +
          "order with the question text echoed.",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "Question text shown to the user (options excluded)" },
            choices: {
              type: "array",
              items: { type: "string", description: "Pickable choice label" },
              description: "Optional pickable labels (recommended option first); omit for free-text",
              maxItems: MAX_CHOICES,
            },
            multi_select: { type: "boolean", description: "true = allow selecting multiple choices (only with choices)" },
          },
          required: ["question"],
        },
      },
    },
    required: ["questions"],
  },
};

// ─── export the ToolDefinition array ───────────────────────────────────────────────
export const toolDefinitions: ToolDefinition[] = [
  {
    name: TODO_SCHEMA.name as string,
    description: TODO_SCHEMA.description as string,
    parameters: TODO_SCHEMA.parameters as Record<string, unknown>,
    execute: todoListExecute,
  },
  {
    name: CLARIFY_SCHEMA.name as string,
    description: CLARIFY_SCHEMA.description as string,
    parameters: CLARIFY_SCHEMA.parameters as Record<string, unknown>,
    execute: clarifyExecute,
    serialOnly: true, // blocks waiting for user input, cannot run concurrently
  },
];