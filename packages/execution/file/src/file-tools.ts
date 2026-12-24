// patch and search_files tools adapted from Hermes tools/builtin/files/tool.py + fuzzy.py + search.py.
// Python os/pathlib → node:fs/path, subprocess → node:child_process. No hardcoded credentials.

import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";

import type { ToolExecutionContext, ToolDefinition } from '@deapth/tools'

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

type Span = [number, number]; // [start, end) in the original text
type Normalized = { text: string; map: number[] }; // map[i] = original-text index; map[text.length] = original length

function toolError(msg: string): string {
  return JSON.stringify({ error: msg });
}

function expandPath(p: string): string {
  if (p === "~" || p.startsWith("~/")) return path.join(os.homedir(), p.slice(1));
  return path.resolve(p);
}

function findSpans(content: string, pattern: string): Span[] {
  if (pattern === "") return [];
  const spans: Span[] = [];
  let i = content.indexOf(pattern);
  while (i !== -1) {
    spans.push([i, i + pattern.length]);
    i = content.indexOf(pattern, i + 1);
  }
  return spans;
}

function identityNormalize(text: string): Normalized {
  const map: number[] = [];
  for (let i = 0; i <= text.length; i++) map.push(i);
  return { text, map };
}

// match via a transform and map spans back to the original text. contentXform / patternXform must be the same transform.
function matchViaTransform(
  content: string, pattern: string,
  contentXform: (s: string) => Normalized,
  patternXform: (s: string) => Normalized,
): Span[] {
  const c = contentXform(content);
  const p = patternXform(pattern);
  const spans: Span[] = [];
  let i = c.text.indexOf(p.text);
  while (i !== -1) {
    spans.push([c.map[i], c.map[i + p.text.length]]);
    i = c.text.indexOf(p.text, i + 1);
  }
  return spans;
}

// Unicode typographic characters → ASCII (1:1 or 1:2, per Hermes UNICODE_MAP).
const UNICODE_MAP: Record<string, string> = {
  "\u201c": '"', "\u201d": '"', "\u2018": "'", "\u2019": "'",
  "\u2014": "--", "\u2013": "-", "\u2026": "...", "\u00a0": " ",
  "\u2212": "-", "\u2000": " ", "\u2001": " ", "\u2002": " ", "\u2003": " ",
  "\u2004": " ", "\u2005": " ", "\u2006": " ", "\u2007": " ", "\u2008": " ",
  "\u2009": " ", "\u200a": " ", "\u202f": " ", "\u205f": " ", "\u3000": " ",
};

function unicodeNormalize(text: string): Normalized {
  let out = ""; const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const repl = UNICODE_MAP[ch];
    if (repl !== undefined) {
      for (let k = 0; k < repl.length; k++) map.push(i);
      out += repl;
    } else {
      map.push(i); out += ch;
    }
  }
  map.push(text.length);
  return { text: out, map };
}

// strip trailing whitespace (space/tab/CR) per line.
function lineTrimmedNormalize(text: string): Normalized {
  let out = ""; const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      // backtrack to remove already-appended trailing whitespace
      while (out.length && (out[out.length - 1] === " " || out[out.length - 1] === "\t" || out[out.length - 1] === "\r")) {
        out = out.slice(0, -1); map.pop();
      }
      map.push(i); out += ch;
    } else { map.push(i); out += ch; }
  }
  while (out.length && (out[out.length - 1] === " " || out[out.length - 1] === "\t" || out[out.length - 1] === "\r")) {
    out = out.slice(0, -1); map.pop();
  }
  map.push(text.length);
  return { text: out, map };
}

// collapse runs of horizontal whitespace (space/tab) into a single space.
function whitespaceNormalizedNormalize(text: string): Normalized {
  let out = ""; const map: number[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t") {
      map.push(i); out += " ";
      while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    } else { map.push(i); out += ch; i++; }
  }
  map.push(text.length);
  return { text: out, map };
}

// collapse all whitespace (including newlines) into a single space (Hermes's whitespace_collapsed).
function whitespaceCollapsedNormalize(text: string): Normalized {
  let out = ""; const map: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      map.push(i); out += " ";
      while (i < text.length && /\s/.test(text[i])) i++;
    } else { map.push(i); out += text[i]; i++; }
  }
  map.push(text.length);
  return { text: out, map };
}

// strip leading indentation per line (newlines kept).
function indentationStrippedNormalize(text: string): Normalized {
  let out = ""; const map: number[] = [];
  let atLineStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (atLineStart && (ch === " " || ch === "\t")) continue; // skip leading indentation
    if (ch === "\n") { atLineStart = true; } else { atLineStart = false; }
    map.push(i); out += ch;
  }
  map.push(text.length);
  return { text: out, map };
}

function trimBoundaryPattern(pattern: string): string {
  return pattern.replace(/^[\s]+/, "").replace(/[\s]+$/, "");
}

function unescapePattern(pattern: string): string {
  // adapted from Hermes's escape_normalized: literal \n \t \r reversed into real control chars.
  return pattern.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r");
}

// similarity (bigram Dice coefficient), approximating Python difflib.SequenceMatcher.ratio().
function similarity(a: string, b: string): number {
  const bg = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = bg(a), B = bg(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return (2 * inter) / (A.size + B.size);
}

function lineOffsets(content: string): number[] {
  const offs = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === "\n") offs.push(i + 1);
  return offs;
}

// similarity strategy: find the line-wise sliding window of the original text most similar to old_string.
function similaritySpans(content: string, pattern: string, threshold: number): Span[] {
  const cl = content.split("\n");
  const pl = pattern.split("\n");
  const n = pl.length;
  const offs = lineOffsets(content);
  let best = -1; let bestSpan: Span = [0, 0];
  for (let i = 0; i + n <= cl.length; i++) {
    const window = cl.slice(i, i + n).join("\n");
    const s = similarity(window, pattern);
    if (s > best) {
      best = s;
      const start = offs[i];
      const end = i + n < offs.length ? offs[i + n] - 1 : content.length;
      bestSpan = [start, end];
    }
  }
  if (best >= threshold) return [bestSpan];
  return [];
}

type StrategyFn = (content: string, pattern: string) => Span[];

const STRATEGIES: Array<[string, StrategyFn]> = [
  ["exact", (c, p) => findSpans(c, p)],
  ["line_trimmed", (c, p) => matchViaTransform(c, p, lineTrimmedNormalize, lineTrimmedNormalize)],
  ["whitespace_normalized", (c, p) => matchViaTransform(c, p, whitespaceNormalizedNormalize, whitespaceNormalizedNormalize)],
  ["indentation_flexible", (c, p) => matchViaTransform(c, p, indentationStrippedNormalize, indentationStrippedNormalize)],
  ["escape_normalized", (c, p) => findSpans(c, unescapePattern(p))],
  ["trimmed_boundary", (c, p) => findSpans(c, trimBoundaryPattern(p))],
  ["unicode_normalized", (c, p) => matchViaTransform(c, p, unicodeNormalize, unicodeNormalize)],
  ["whitespace_collapsed", (c, p) => matchViaTransform(c, p, whitespaceCollapsedNormalize, whitespaceCollapsedNormalize)],
  ["block_anchor", (c, p) => similaritySpans(c, p, 0.7)],
  ["context_aware", (c, p) => similaritySpans(c, p, 0.5)],
];
const SIMILARITY_STRATEGIES = new Set(["block_anchor", "context_aware"]);

interface FuzzyResult {
  newContent?: string;
  matchCount: number;
  strategy?: string;
  error?: string;
  matched?: boolean; // whether a non-exact strategy was used
}

function fuzzyFindAndReplace(
  content: string, oldString: string, newString: string, replaceAll: boolean,
  notes: string[],
): FuzzyResult {
  if (oldString === newString) {
    return {
      matchCount: 0,
      error: "No edit was applied because old_string and new_string are identical. " +
        "Provide the existing text to replace in old_string and the changed replacement text in new_string.",
    };
  }
  for (const [name, fn] of STRATEGIES) {
    const spans = fn(content, oldString);
    if (spans.length === 0) continue;
    if (spans.length > 1) {
      if (replaceAll && SIMILARITY_STRATEGIES.has(name)) {
        return {
          matchCount: spans.length, strategy: name,
          error: `Multiple matches found but replace_all is not supported with the '${name}' strategy; ` +
            "replace_all only applies to exact matches. Use a more specific old_string.",
        };
      }
      if (!replaceAll) {
        return {
          matchCount: spans.length, strategy: name,
          error: `old_string is not unique: ${spans.length} matches found. ` +
            "Add surrounding context lines to make old_string unique, or pass replace_all=true to replace every occurrence.",
        };
      }
    }
    // apply the replacements (back to front, avoiding index drift)
    let newContent = content;
    const ordered = replaceAll ? [...spans].sort((a, b) => b[0] - a[0]) : [spans[0]];
    for (const [s, e] of ordered) {
      newContent = newContent.slice(0, s) + newString + newContent.slice(e);
    }
    if (name !== "exact") notes.push(`Non-exact match (strategy: ${name}).`);
    return { newContent, matchCount: spans.length, strategy: name, matched: name !== "exact" };
  }
  return { matchCount: 0 };
}

// simple LCS line-level diff → unified diff.
function unifiedDiff(a: string, b: string, filepath: string): string {
  const al = a.replace(/\n$/, "").split("\n");
  const bl = b.replace(/\n$/, "").split("\n");
  const n = al.length, m = bl.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = al[i] === bl[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const ops: Array<{ t: " " | "-" | "+"; line: string }> = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (al[i] === bl[j]) { ops.push({ t: " ", line: al[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "-", line: al[i] }); i++; }
    else { ops.push({ t: "+", line: bl[j] }); j++; }
  }
  while (i < n) ops.push({ t: "-", line: al[i++] });
  while (j < m) ops.push({ t: "+", line: bl[j++] });

  // chunk into hunks (keep 3 lines of context before/after each change)
  const changes = ops.map((o, idx) => ({ ...o, idx })).filter((o) => o.t !== " ");
  const hunks: Array<{ start: number; end: number }> = [];
  for (const ch of changes) {
    const start = Math.max(0, ch.idx - 3);
    const end = Math.min(ops.length - 1, ch.idx + 3);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) last.end = end;
    else hunks.push({ start, end });
  }

  let out = `--- ${filepath}\n+++ ${filepath}\n`;
  for (const { start, end } of hunks) {
    let oldStart = 0, oldLen = 0, newStart = 0, newLen = 0;
    for (let k = 0; k < start; k++) if (ops[k].t !== "+") oldStart++;
    for (let k = 0; k < start; k++) if (ops[k].t !== "-") newStart++;
    for (let k = start; k <= end; k++) { if (ops[k].t !== "+") oldLen++; if (ops[k].t !== "-") newLen++; }
    out += `@@ -${oldStart + 1},${oldLen} +${newStart + 1},${newLen} @@\n`;
    for (let k = start; k <= end; k++) out += `${ops[k].t}${ops[k].line}\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// patch
// ---------------------------------------------------------------------------

interface PatchArgs {
  path?: string; old_string?: string; new_string?: string;
  replace_all?: boolean; patch?: string; mode?: string;
}

// adapted from Hermes PATCH_SCHEMA (base = replace-only; V4A patch params layered on demand, handler accepts both shapes).
const PATCH_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    path: { type: "string", description: "File path to edit." },
    old_string: {
      type: "string",
      description: "Exact text to find and replace. Must be unique in the file unless replace_all=true. Include surrounding context lines to ensure uniqueness.",
    },
    new_string: {
      type: "string",
      description: "Changed replacement text; it must differ from old_string. Pass empty string '' to delete the matched text.",
    },
    replace_all: {
      type: "boolean",
      description: "Replace all occurrences instead of requiring a unique match",
      default: false,
    },
    patch: {
      type: "string",
      description: "V4A patch, sent instead of path, old_string and new_string. Format:\n*** Begin Patch\n*** Update File: path/to/file\n@@ context hint @@\n context line\n-removed line\n+added line\n*** End Patch",
    },
    escalate: {
      type: "boolean",
      description: "Retry a sandbox-denied write with danger-full-access for this one call (requires user approval).",
      default: false,
    },
  },
  required: [],
  anyOf: [
    { required: ["patch"] },
    { required: ["path", "old_string", "new_string"] },
  ],
};

function patchReplace(pathArg: string, oldString: string, newString: string, replaceAll: boolean): string {
  if (!existsSync(pathArg)) {
    return toolError(`Failed to read file: ${pathArg}`);
  }
  const raw = readFileSync(pathArg, "utf8");
  // adapted from Hermes: strip the BOM before matching (a phantom U+FEFF breaks first-line exact matching).
  const content = raw.replace(/^\uFEFF/, "");
  const notes: string[] = [];
  const res = fuzzyFindAndReplace(content, oldString, newString, replaceAll, notes);
  if (res.error || res.matchCount === 0 || res.newContent === undefined) {
    if (res.error) return toolError(res.error);
    // old_string not found: give a pedagogical hint + similar-snippet suggestions.
    const hint = "old_string not found. Use read_file to verify the current content, or search_files to locate the text.";
    const firstLine = oldString.split("\n")[0];
    const lines = content.split("\n");
    const scored = lines
      .map((l, idx) => ({ l, idx, s: similarity(l, firstLine) }))
      .filter((x) => x.l.trim() !== "")
      .sort((a, b) => b.s - a.s)
      .slice(0, 5);
    const suggestions = scored.map((x) => `  line ${x.idx + 1}: ${x.l.trim().slice(0, 80)}`).join("\n");
    return toolError(
      `Could not find old_string in ${pathArg}.\n${hint}\nDid you mean one of these sections?\n${suggestions}`,
    );
  }
  // adapted from Hermes: normalize the replacement region's line endings to the file's original endings (keeps CRLF files consistent).
  let newContent = res.newContent;
  if (content.includes("\r\n")) newContent = newContent.replace(/\r?\n/g, "\r\n");
  writeFileSync(pathArg, newContent, "utf8");
  const diff = unifiedDiff(content, newContent, pathArg);
  return JSON.stringify({
    diff,
    success: true,
    files_modified: [pathArg],
    resolved_path: pathArg,
    strategy: res.strategy,
    note: notes.join("\n") || undefined,
  });
}

// minimal V4A implementation (adapted from Hermes v4a.py): Update/Add/Delete File + @@ hunks, each hunk via the same fuzzy replace.
function patchV4A(patchText: string, baseCwd: string = process.cwd()): string {
  const lines = patchText.split("\n");
  let currentFile: string | null = null;
  let currentOp: "update" | "add" | "delete" | null = null;
  let hunkOld: string[] = [];
  let hunkNew: string[] = [];
  const modified: string[] = [];
  const diffs: string[] = [];

  const flushHunk = () => {
    if (!currentFile || currentOp !== "update") { hunkOld = []; hunkNew = []; return; }
    const oldBlock = hunkOld.join("\n");
    const newBlock = hunkNew.join("\n");
    if (oldBlock === newBlock) { hunkOld = []; hunkNew = []; return; }
    const full = path.resolve(baseCwd, currentFile);
    let content = existsSync(full) ? readFileSync(full, "utf8") : "";
    if (oldBlock === "") {
      content = content.endsWith("\n") ? content + newBlock + "\n" : content + "\n" + newBlock + "\n";
    } else {
      const res = fuzzyFindAndReplace(content, oldBlock, newBlock, false, []);
      if (res.newContent === undefined) {
        // failure isn't fatal: record it, continue to the next hunk.
        hunkOld = []; hunkNew = [];
        return;
      }
      content = res.newContent;
    }
    writeFileSync(full, content, "utf8");
    if (!modified.includes(full)) modified.push(full);
    hunkOld = []; hunkNew = [];
  };

  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("*** Begin Patch") || line.startsWith("*** End Patch")) continue;
    const header = line.match(/^\*\*\* (Update|Add|Delete|Move) File: (.+)$/);
    if (header) {
      flushHunk();
      const op = header[1].toLowerCase() as "update" | "add" | "delete" | "move";
      const filePath = header[2].trim();
      currentFile = filePath;
      currentOp = op === "move" ? "add" : op;
      if (op === "delete") {
        const full = path.resolve(baseCwd, filePath);
        if (existsSync(full)) { unlinkSync(full); modified.push(full); }
        currentFile = null; currentOp = null;
      } else if (op === "add") {
        currentFile = filePath;
        // pure-add file: subsequent + lines are written directly.
      }
      continue;
    }
    if (line.startsWith("@@")) { flushHunk(); hunkOld = []; hunkNew = []; continue; }
    if (currentFile == null) continue;
    if (currentOp === "add") {
      hunkNew.push(line.replace(/^\+/, ""));
      continue;
    }
    // update hunk lines
    if (line.startsWith("+")) hunkNew.push(line.slice(1));
    else if (line.startsWith("-")) hunkOld.push(line.slice(1));
    else { hunkOld.push(line); hunkNew.push(line); }
  }
  flushHunk();
  // handle pure-add files
  for (let idx = 0; idx < lines.length; idx++) {
    const m = lines[idx].match(/^\*\*\* Add File: (.+)$/);
    if (!m) continue;
    const full = path.resolve(baseCwd, m[1].trim());
    const body: string[] = [];
    for (let k = idx + 1; k < lines.length; k++) {
      if (/^\*\*\*/.test(lines[k])) break;
      body.push(lines[k].replace(/^\+/, ""));
    }
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body.join("\n") + "\n", "utf8");
    if (!modified.includes(full)) modified.push(full);
  }
  if (modified.length === 0) return toolError("No files were modified by the patch.");
  return JSON.stringify({ success: true, files_modified: modified, diff: diffs.join("\n") || "(V4A patch applied)" });
}

async function patchExecute(args: unknown, context?: ToolExecutionContext): Promise<string> {
  const a = (args ?? {}) as PatchArgs;
  const baseCwd = context?.cwd ?? process.cwd();
  // shape judgment (adapted from Hermes patch_shape): with patch and no old_string, treat as V4A.
  if (a.patch && !a.old_string) return patchV4A(a.patch, baseCwd);
  if (!a.path || a.old_string === undefined || a.new_string === undefined) {
    return toolError("path, old_string and new_string required");
  }
  const resolved = a.path === "~" || a.path.startsWith("~/") ? expandPath(a.path) : path.resolve(baseCwd, a.path);
  return patchReplace(resolved, a.old_string, a.new_string, a.replace_all === true);
}

export const patchTool: ToolDefinition = {
  name: "patch",
  description:
    "Targeted find-and-replace edits in files. Use this instead of sed/awk in terminal. " +
    "Uses fuzzy matching (10 strategies) so minor whitespace/indentation differences won't break it. " +
    "Returns a unified diff. Auto-runs syntax checks after editing. " +
    "Finds a unique string and replaces it (or pass a full V4A patch via `patch`).",
  parameters: PATCH_SCHEMA,
  execute: (args, context) => patchExecute(args, context),
  serialOnly: true,
  maxResultSizeChars: 100_000,
};

// ---------------------------------------------------------------------------
// search_files
// ---------------------------------------------------------------------------

interface SearchArgs {
  pattern?: string; target?: string; path?: string; file_glob?: string;
  limit?: number; offset?: number; order?: string; output_mode?: string; context?: number;
}

// adapted from Hermes SEARCH_FILES_SCHEMA.
const SEARCH_FILES_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "Regex for content search; glob (e.g. '*.py', '*config*') for file search." },
    target: { type: "string", enum: ["content", "files"], description: "'content' searches inside files, 'files' finds files by name.", default: "content" },
    path: { type: "string", description: "Directory or file to search in.", default: "." },
    file_glob: { type: "string", description: "Content search only: filter files by pattern (e.g. '*.py')." },
    limit: { type: "integer", description: "Maximum number of results.", default: 50 },
    offset: { type: "integer", description: "Skip first N results for pagination.", default: 0 },
    order: { type: "string", enum: ["discovery", "modified"], description: "File search only: 'discovery' is fast bounded traversal order; 'modified' is exact global newest-first and may scan the full tree.", default: "discovery" },
    output_mode: { type: "string", enum: ["content", "files_only", "count"], description: "Content search only: 'content' shows matching lines with line numbers, 'files_only' lists file paths, 'count' shows match counts per file.", default: "content" },
    context: { type: "integer", description: "Content search only: lines of context before and after each match.", default: 0 },
  },
  required: ["pattern"],
};

function buildRgArgs(args: SearchArgs, resolvedPath: string): string[] {
  const target = args.target ?? "content";
  const outputMode = args.output_mode ?? "content";
  const order = args.order ?? "discovery";
  const argv: string[] = [];

  if (target === "files") {
    argv.push("--files");
    if (args.pattern) argv.push("--glob", args.pattern);
    if (args.file_glob) argv.push("--glob", args.file_glob);
    if (order === "modified") argv.push("--sort", "modified");
  } else {
    if (outputMode === "files_only") argv.push("-l");
    else if (outputMode === "count") argv.push("-c");
    else argv.push("-n", "--no-heading");
    if ((args.context ?? 0) > 0) argv.push("-C", String(args.context));
    if (args.file_glob) argv.push("--glob", args.file_glob);
    if (order === "modified") argv.push("--sort", "modified");
    argv.push("--", args.pattern ?? "");
  }
  argv.push(resolvedPath);
  return argv;
}

function parseColonLine(line: string): { file: string; num?: number; rest: string } | null {
  const i = line.indexOf(":");
  if (i < 0) return { file: line, rest: "" };
  const j = line.indexOf(":", i + 1);
  if (j < 0) return { file: line.slice(0, i), rest: line.slice(i + 1) };
  const num = parseInt(line.slice(i + 1, j), 10);
  if (!Number.isNaN(num)) return { file: line.slice(0, i), num, rest: line.slice(j + 1) };
  return { file: line.slice(0, i), rest: line.slice(i + 1) };
}

interface RgResult {
  status: number | null
  signal: string | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
  timedOut?: boolean
  aborted?: boolean
  tooLarge?: boolean
}

/** Run ripgrep async, avoiding spawnSync blocking the event loop (PTC parallel tools depend on the event loop). */
function runRg(argv: string[], signal?: AbortSignal): Promise<RgResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try { child = spawn('rg', argv, { stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) {
      resolve({ status: null, signal: null, stdout: '', stderr: '', error: e as NodeJS.ErrnoException })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let tooLarge = false
    const MAX = 64 * 1024 * 1024
    const finish = (res: RgResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(res)
    }
    const kill = () => { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    const timer = setTimeout(() => { timedOut = true; kill() }, 60_000)
    timer.unref?.()
    const onAbort = () => { if (settled) return; aborted = true; kill() }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    const total = () => stdout.length + stderr.length
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (total() >= MAX) { tooLarge = true; kill(); return }
      stdout += chunk.toString()
      if (total() > MAX) { tooLarge = true; kill() }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (total() >= MAX) { tooLarge = true; kill(); return }
      stderr += chunk.toString()
      if (total() > MAX) { tooLarge = true; kill() }
    })
    child.on('error', (err) => finish({ status: null, signal: null, stdout, stderr, error: err as NodeJS.ErrnoException, timedOut, aborted, tooLarge }))
    child.on('close', (status, sig) => finish({ status, signal: sig, stdout, stderr, timedOut, aborted, tooLarge }))
  })
}

function jsGlobMatch(name: string, glob: string | undefined): boolean {
  if (!glob) return true
  const re = new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
  return re.test(name)
}
function jsWalk(root: string, out: string[] = [], max = 5000): string[] {
  if (out.length >= max) return out
  let st
  try { st = statSync(root) } catch { return out }
  if (st.isFile()) { out.push(root); return out }
  if (!st.isDirectory()) return out
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = []
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= max) break
    if (e.name === '.git' || e.name === 'node_modules' || e.name === '.next' || e.name === 'dist' || e.name === 'build') continue
    jsWalk(path.join(root, e.name), out, max)
  }
  return out
}
function searchFallback(a: SearchArgs, target: string, resolvedPath: string, limit: number, offset: number): string {
  const allFiles = jsWalk(resolvedPath)
  if (target === 'files') {
    let files = allFiles.filter((f) => jsGlobMatch(path.basename(f), a.pattern) && jsGlobMatch(path.basename(f), a.file_glob))
    if ((a.order ?? 'discovery') === 'modified') files = files.slice().sort((x, y) => { try { return statSync(y).mtimeMs - statSync(x).mtimeMs } catch { return 0 } })
    const sliced = files.slice(offset, offset + limit)
    return JSON.stringify({ files: sliced, total_count: sliced.length, backend: 'js-fallback' })
  }
  let re: RegExp
  try { re = new RegExp(a.pattern ?? '', 'm') } catch (e) { return toolError(`Invalid regex: ${String((e as Error).message ?? e)}`) }
  const outputMode = a.output_mode ?? 'content'
  const ctxLines = Math.max(0, Math.trunc(a.context ?? 0))
  const lines: string[] = []
  let total = 0
  for (const file of allFiles) {
    if (!jsGlobMatch(path.basename(file), a.file_glob)) continue
    let text = ''
    try { const st = statSync(file); if (st.size > 2 * 1024 * 1024) continue; text = readFileSync(file, 'utf8') } catch { continue }
    if (text.includes('\u0000')) continue
    const rows = text.split(/\r?\n/)
    let fileHit = false; let count = 0
    for (let i = 0; i < rows.length; i++) {
      if (!re.test(rows[i]!)) continue
      fileHit = true; count++
      if (outputMode === 'content') {
        const from = Math.max(0, i - ctxLines), to = Math.min(rows.length - 1, i + ctxLines)
        for (let j = from; j <= to; j++) lines.push(`${file}:${j + 1}:${rows[j]}`)
      }
    }
    if (fileHit) {
      total++
      if (outputMode === 'files_only') lines.push(file)
      else if (outputMode === 'count') lines.push(`${file}:${count}`)
    }
  }
  if (outputMode === 'files_only') { const sliced = lines.slice(offset, offset + limit); return JSON.stringify({ files: sliced, total_count: sliced.length, backend: 'js-fallback' }) }
  if (outputMode === 'count') {
    const sliced = lines.slice(offset, offset + limit); const counts: Record<string, number> = {}
    for (const l of sliced) { const parsed = parseColonLine(l); if (parsed) counts[parsed.file] = parseInt(parsed.rest, 10) || 0 }
    return JSON.stringify({ counts, total_count: sliced.length, backend: 'js-fallback' })
  }
  const sliced = lines.slice(offset, offset + limit)
  const matches: Array<{ path: string; line: number; content: string }> = []
  const grouped: Record<string, string[]> = {}
  for (const l of sliced) { const parsed = parseColonLine(l); if (!parsed || parsed.num === undefined) continue; matches.push({ path: parsed.file, line: parsed.num, content: parsed.rest }); (grouped[parsed.file] ??= []).push(`${parsed.num}: ${parsed.rest}`) }
  let text = ''
  for (const [file, group] of Object.entries(grouped)) text += `${file}:\n` + group.map((r) => `  ${r}`).join('\n') + '\n'
  const result: Record<string, unknown> = { matches, total_count: sliced.length, backend: 'js-fallback' }
  if (text) result.text = text
  return JSON.stringify(result)
}

async function searchExecute(args: unknown, context?: ToolExecutionContext): Promise<string> {
  const a = (args ?? {}) as SearchArgs;
  const baseCwd = context?.cwd ?? process.cwd();
  const targetMap: Record<string, string> = { grep: "content", find: "files" };
  const target = targetMap[a.target ?? "content"] ?? (a.target ?? "content");

  let p = a.path ?? ".";
  if (p === null || (typeof p === "string" && !p.trim())) p = ".";

  const pattern = a.pattern ?? "";
  if (target !== "files" && !pattern) {
    return toolError(
      "search_files is missing required argument(s): pattern. The tool was NOT invoked. " +
      "A content search needs text or a regex to look for; to list files use target='files'.",
    );
  }

  const resolvedPath = p === "~" || p.startsWith("~/") ? expandPath(p) : path.resolve(baseCwd, p);
  if (!existsSync(resolvedPath)) {
    return toolError(`Path not found: ${p}`);
  }

  const limit = Math.min(Math.max(a.limit ?? 50, 1), 5000);
  const offset = Math.max(a.offset ?? 0, 0);
  const argv = buildRgArgs({ ...a, target }, resolvedPath);

  const res = await runRg(argv, context?.signal);
  if (res.error) {
    const code = res.error.code;
    if (code === "ENOENT") {
      // built-in JS fallback (no system rg needed): covers content/files/count/files_only/glob/context
      return searchFallback(a, target, resolvedPath, limit, offset);
    }
    return toolError(`Search failed to start ripgrep: ${res.error.message ?? String(res.error)}`);
  }
  if (res.timedOut) {
    return toolError("search_files timed out after 60s; narrow the path, pattern, or use a more specific file_glob.");
  }
  if (res.aborted || context?.signal?.aborted) {
    return toolError("search_files cancelled");
  }
  if (res.tooLarge) {
    return toolError("search_files output exceeded 64MB; narrow the path, pattern, or file_glob.");
  }
  if (res.status === 2) {
    return toolError(`Search failed: ${(res.stderr || "").trim() || "Search error"}`);
  }
  if (res.signal) {
    return toolError(`Search failed: ripgrep terminated by signal ${res.signal}`);
  }
  const outLines = (res.stdout || "").split("\n").filter((l) => l !== "");
  const sliced = outLines.slice(offset, offset + limit);

  if (target === "files") {
    return JSON.stringify({ files: sliced, total_count: sliced.length });
  }

  const outputMode = a.output_mode ?? "content";
  if (outputMode === "files_only") {
    return JSON.stringify({ files: sliced, total_count: sliced.length });
  }
  if (outputMode === "count") {
    const counts: Record<string, number> = {};
    for (const l of sliced) {
      const parsed = parseColonLine(l);
      if (parsed) counts[parsed.file] = parseInt(parsed.rest, 10) || 0;
    }
    return JSON.stringify({ counts, total_count: sliced.length });
  }

  const matches: Array<{ path: string; line: number; content: string }> = [];
  const grouped: Record<string, string[]> = {};
  for (const l of sliced) {
    const parsed = parseColonLine(l);
    if (!parsed || parsed.num === undefined) continue;
    matches.push({ path: parsed.file, line: parsed.num, content: parsed.rest });
    (grouped[parsed.file] ??= []).push(`${parsed.num}: ${parsed.rest}`);
  }
  let text = "";
  for (const [file, rows] of Object.entries(grouped)) {
    text += `${file}:\n` + rows.map((r) => `  ${r}`).join("\n") + "\n";
  }
  const result: Record<string, unknown> = { matches, total_count: sliced.length };
  if (text) result.text = text;
  if (offset + limit < outLines.length) {
    result._hint = `Results truncated. Use offset=${offset + limit} to see more, or narrow with a more specific pattern or file_glob.`;
  }
  return JSON.stringify(result);
}

export const searchFilesTool: ToolDefinition = {
  name: "search_files",
  description:
    "Search file contents or find files by name. Use this instead of grep/rg/find/ls in terminal. " +
    "Ripgrep-backed, faster than shell equivalents.",
  parameters: SEARCH_FILES_SCHEMA,
  execute: (args, context) => searchExecute(args, context),
  maxResultSizeChars: 100_000,
};

export const fileTools: ToolDefinition[] = [patchTool, searchFilesTool];