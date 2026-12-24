# Plugins

Deapth plugins are standalone Node ESM directories extending tools, model providers, web providers, approval policies, slash commands, skill providers or channels. There are **Gateway plugins** and **UI plugins**.

## Layout & manifest

Gateway plugin at `~/.deapth/plugins/<name>/` with `plugin.json` (or `plugin.yaml`/`plugin.yml`) and an entry (`index.mjs` / `index.js` / `index.cjs` or `manifest.entry`). UI plugins live at `~/.deapth/plugins/ui/<id>/` and require `plugin.json`.

Enable rules: `plugins.disabled` wins; `kind: "model-provider"` defaults on; other plugins require explicit `plugins.enabled`.

## CRUD (GUI)

**Workbench → Plugins**:

- Config: `plugins.enabled`, `plugins.disabled`, `plugins.clone_timeout_seconds`;
- **Upload plugin ZIP**: single plugin, flat multiple plugins, UI plugin under `ui/<id>/`; manifest/entry validation, duplicate rejection, atomic write;
- **Search online plugins**: GitHub repository search with installable cards; downloads zipball and uses the same validation/install path; scrollable results;
- **Installed cards**: gateway plugins (name/version/description/kind/entry/contributes + Delete) and UI plugins (id/version/permissions/contributes + Preview/Delete).

## CRUD (CLI)

```bash
deapth plugins list
deapth plugins validate <path>
deapth plugins install <path|git|zip>
deapth plugins remove <name>
deapth plugins enable <name>
deapth plugins disable <name>
deapth plugins search <query>
deapth plugins update
```

## Config

`plugins.enabled`, `plugins.disabled` (startup-time), `plugins.clone_timeout_seconds` (used live as plugin download timeout).

See [Plugin Development](/plugins/development) for the tutorial and [Plugin API & Permissions](/plugins/api) for the full API/permission matrix.
