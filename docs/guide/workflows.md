# Workflow Recipes

Copy-paste recipes for real work. The core idea is simple: **the more human craft you put in, the more intelligence you get** — write clear context, skills, tool boundaries and acceptance criteria, and the agent reproduces results reliably.

## 1. Research → cited brief

Prepare `web` (`web_search` / `web_fetch`), `file`, optional `browser`; install a research/citations skill; require links for every fact.

```text
Research <topic> developments in the last 30 days.
1. List 3-5 search queries and actually search;
2. Use only openable sources, output "claim → evidence link";
3. Mark uncertain claims as "unverified";
4. Write ~/workspace/report.md and include a source list.
```

Desktop renders sources/file changes with vertical lists and open/copy actions; use Done summary and Trace to verify steps.

## 2. Code reading & refactor

```bash
deapth --in /path/to/project run "Read README and layout, locate <module>, propose a plan and wait for confirmation"
```

After confirmation:

```text
Apply the plan: restate impact first, use patch for precise edits, run tests and paste failures, summarize with a diff.
```

Use `smart` approval mode, `--checkpoints` for destructive edits, and workspace `projectDir` to pin cwd.

## 3. Document / spreadsheet batch processing

```text
Read all xlsx files in <dir>, merge by order id, compute amount = unit_price * qty * (1 - discount), write merged.xlsx and a one-line summary.
```

Use file tools, `code_execution`, or an `xlsx` skill; write large outputs to disk instead of flooding context.

## 4. Browser automation & preview

Enable the `browser` toolset (`browser_exec` over CDP) or open the Desktop **Preview** pane; use Vault/Secrets for credentials and avoid secrets in prompts. Desktop control is available via Computer Use (`cua-driver`, optional local dependency).

## 5. Multi-step / multi-day work: Workspace + Memory + Cron

1. Isolate projects/topics with Workspaces;
2. Store durable facts in `memory`/`user` (card editing in Workbench → Memory), short-lived context in `transient`;
3. Schedule with Cron:

```text
Every day at 9:00 summarize project progress from recent sessions/file changes into daily.md; if nothing changed, say so briefly.
```

Pin skills/toolsets/workdir/model in the Cron form; inspect results via Recent executions → View result (modal + Copy).

## 6. Parallel research with subagents

```text
Use delegation to analyze three options A/B/C in parallel; each subagent returns pros/cons/cost/risks; summarize a comparison table and recommend one.
```

Tune Delegation concurrency/timeouts/depth/summary budget; observe subagent activity in the transcript and Trace.

## 7. Profile isolation: work / personal / research

Profiles isolate config, skills, MCP, plugins, memory and sessions. Create one with persona blocks (Identity / Soul / Rules / Tools) and copy assets from default or another profile; toggle Skills/MCP/Plugins per profile in Profiles → Configure.

## 8. Voice

Pick a local or cloud provider in Voice settings; click the composer microphone to record → stop → transcribe → fill. Test TTS in Voice or via `text_to_speech`. Local STT needs `whisper` CLI on PATH; local TTS uses `say` (macOS) or `espeak` (Linux).

## 9. GUI customization

Appearance themes + accent + font sizes + density; Glass effect with 4–32px blur; Chat background image with adjustable opacity; theme JSON import/export for team sharing.

## 10. Acceptance checklist

- Ask the agent to run tests/checks and paste results before finishing;
- Enable `agent.verify_on_stop` for verification before stop;
- Require "change summary + verification command + result" for important edits;
- On failure, inspect Trace to distinguish model, tool, permission and network causes.
