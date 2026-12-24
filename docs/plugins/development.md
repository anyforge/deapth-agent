# Plugin Development Tutorial

Build an Deapth gateway plugin from scratch: register a custom tool, then optionally register web search providers or other extensions.

## 1. Create directory and manifest

```bash
mkdir -p ~/.deapth/plugins/hello-plugin
```

`~/.deapth/plugins/hello-plugin/plugin.json`:

```json
{
  "name": "hello-plugin",
  "version": "0.1.0",
  "kind": "standalone",
  "entry": "index.mjs",
  "description": "A simple hello tool plugin for Deapth"
}
```

## 2. Entry module

`~/.deapth/plugins/hello-plugin/index.mjs`:

```js
export const name = 'hello-plugin'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const disposeTool = ctx.tools.register({
    name: 'hello_world',
    description: 'Return a friendly greeting. Use this to verify that the plugin is loaded.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Name to greet' } },
      additionalProperties: false,
    },
    async execute(args = {}) {
      const who = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'Deapth'
      return JSON.stringify({ ok: true, message: `Hello, ${who}!` })
    },
  })
  return () => { disposeTool?.() }
}
```

Plugins receive APIs through `ctx` (`tools`, `web`, `llm`, `approval`, `skills`, channels, etc.); declare `inject` and clean up disposers.

## 3. Enable and restart

`~/.deapth/config.yaml`:

```yaml
plugins:
  enabled:
    - hello-plugin
  disabled: []
```

Restart the gateway (Desktop: Gateways → Restart gateway). You can also upload the plugin folder as ZIP in **Workbench → Plugins**.

## 4. Optional: Web search provider

```js
export const name = 'my-search'
export const inject = ['web']

export function apply(ctx) {
  return ctx.web.registerSearchProvider({
    id: 'my-search',
    title: 'My Search',
    available: () => true,
    ready: () => true,
    async search(req) {
      const res = await fetch(`https://example.com/search?q=${encodeURIComponent(req.query)}`)
      const data = await res.json()
      return { sources: (data.items ?? []).map((it) => ({ url: String(it.url ?? ''), title: String(it.title ?? ''), snippet: String(it.snippet ?? '') })) }
    },
  })
}
```

Common extension points: `ctx.tools.register`, `ctx.web.registerSearchProvider / registerFetchProvider`, `ctx.llm.registerAdapter`, `ctx.approval.registerPolicyProvider`, `ctx.skills.registerSkillProvider`, `ctx.channels.registerAdapter`, plus plugin contribution APIs gated by manifest `permissions`.

## 5. Troubleshooting

- Plugin not loaded: check `plugins.enabled` contains manifest name or directory name; inspect `~/.deapth/logs/deapth-<app>.log`; ensure entry is importable ESM;
- Plugin errors are isolated per plugin;
- `duplicate tool`: tool names are global; choose unique names;
- Changed code: restart gateway or delete/re-upload;
- UI plugins: `~/.deapth/plugins/ui/<id>/plugin.json`, previewed in a sandboxed iframe.

## 6. Publish

Zip the plugin directory (manifest + entry + required files) for upload, or push to GitHub so users can search and install it via Plugins → Search online plugins. Plugins are plain Node ESM and need no Deapth build step.
