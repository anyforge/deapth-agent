# Workspaces & Profiles

**Workspaces** manage task spaces and artifacts; **Profiles** manage identity and isolated data roots.

## Workspaces

- Independent workspace directory (`workspace/<id>`), `artifacts/`, session list;
- Switch from sidebar/header;
- Create, rename, use, remove (non-destructive);
- Optionally bind a real project directory (`projectDir`) as default cwd/project context.

```bash
deapth workspace list
deapth workspace new "Research"
deapth workspace use research
deapth workspace show
deapth workspace rename <id> "New Name"
deapth workspace bind-project <id> /path/to/project
deapth workspace remove <id>
```

Desktop **Workbench → Workspaces**: reload, existing list (Use/Rename/Remove), new workspace form.

## Profiles

Each profile has its own `config.yaml`, `skills/`, `mcp/`, `plugins/`, `persona/`, `memories/`, `sessions/`. `default` lives directly in `~/.deapth`; others under `~/.deapth/profiles/<name>/`; active profile in `profiles/active.json` or `DEAPTH_PROFILE`.

```bash
deapth profile list
deapth profile use work
deapth profile create research --persona "A careful research assistant"
deapth profile show work
deapth profile rename research research-2
deapth profile delete old-profile
```

Desktop **Workbench → Profiles**:

- Reload, profile cards (Configure / Switch / Rename / Delete);
- **New profile**:
  - Profile name;
  - **Copy assets from**: copies `config.yaml`, `skills`, `mcp`, `plugins`, `persona` from `default` or another profile (not sessions/logs/states);
  - Persona blocks: **Identity / Soul / Rules / Tools**, each with hints and placeholders;
  - Saved to `persona/persona.md`.

### Per-profile configuration

Configure panel toggles:

- **Skills**: enabled live in `skills/`, disabled moved to `skills-disabled/`;
- **MCP servers**: writes `enabled` in that profile's `mcp/servers.json`;
- **Plugins**: writes `plugins.enabled / plugins.disabled` in that profile's `config.yaml`.

> Changes to the active profile require gateway restart; switching profiles requires restarting Desktop so the gateway binds to the new home.
