# Quickstart

Get your first conversation and tool call running in five minutes.

## 1. Configure a model

```bash
deapth config set model.provider deepseek
deapth config set model.model deepseek-chat
deapth config set model.base_url https://api.deepseek.com/v1
deapth config set model.key_env DEEPSEEK_API_KEY
```

Put the key in `~/.deapth/.env`:

```bash
DEEPSEEK_API_KEY=sk-xxxx
```

Or use Desktop **Workbench → Models & Providers** to add a provider, detect `/models`, and persist capabilities.

## 2. First conversation

```bash
deapth run "Introduce Deapth Agent in three sentences"
deapth                         # interactive TUI
deapth chat
deapth run -m deepseek-chat --reasoning high "Analyze this repository structure"
```

## 3. Use tools

```bash
deapth run "Read README.md, summarize three highlights, write /tmp/summary.md"
deapth run "Search the latest TypeScript release and cite links"
```

Approvals follow `approvals.mode` (default `smart`); `--yolo` / `--safe-mode` override per session.

## 4. Skills

```bash
deapth skills list
deapth skills view <skill-name>
deapth skills create my-skill --description "My first skill"
deapth skills search pdf --source skillhub,modelscope
deapth skills install skillhub:pdf
```

Desktop **Workbench → Skills** offers ZIP upload, category management, source toggles/custom sources and market install.

## 5. MCP

Paste JSON in Desktop **Workbench → MCP Servers**:

```json
{"mcpServers":{"filesystem":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/path/to/project"]}}}
```

Or via CLI:

```bash
deapth mcp list
deapth mcp test filesystem
```

## 6. Cron

```bash
deapth cron create --name "morning-briefing" --schedule "0 9 * * *" --prompt "Summarize project progress"
deapth cron list
```

Desktop **Workbench → Cron** provides a rich builder, executions and View result.

## 7. Launch Desktop

```bash
deapth gui      # opens the installed Deapth Desktop app
```

Desktop starts/reuses the local gateway. Open the gear icon for Workbench settings.

> Running from a source checkout without the installer? Use `pnpm gui:dev` instead (builds `deapth-gui` and launches Electron).

Next: [Configuration](/guide/configuration) · [Models](/guide/models) · [CLI](/cli/) · [GUI](/gui/).
