# Plugin API & Permissions Reference

Deapth plugins expose an extension API via `apply(ctx, config)`. Every registration returns a disposer; sensitive APIs require matching manifest `permissions`.

## Lifecycle & manifest

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "kind": "standalone",
  "entry": "index.mjs",
  "permissions": ["tools", "web", "slash"],
  "description": "Example plugin"
}
```

```js
export const name = 'my-plugin'
export const inject = ['tools', 'web']
export function apply(ctx, config) { /* register...; optional cleanup */ }
```

- `kind: "model-provider"` defaults on; others require `plugins.enabled`; `plugins.disabled` wins;
- `apply` may return a cleanup function; registrations also return disposers;
- a failing plugin is isolated and logged without affecting others/core.

## Permission → API matrix

| Permission | API | Purpose |
| --- | --- | --- |
| `tools` | register tool | Tool definition (name/description/schema/execute) |
| `hooks` | register hook | Lifecycle hooks |
| `prompts` | register system prompt section | Inject prompt blocks (id/content/order/condition/budget) |
| `slash` | register slash command | Slash commands |
| `cli` | register CLI command | CLI subcommands |
| `skills` | register skill / skill provider | External skill roots / dynamic providers |
| `web` | register search/fetch provider | Web providers |
| `browser` | register browser provider | Browser backends |
| `media` | register image/video gen provider | Media generation |
| `llm` | register model adapter/provider | Model providers |
| `memory` | register memory provider/backend | Memory extensions |
| `plan` | register plan provider | Plan mode |
| `delegation` | register delegation provider | Subagent delegation |
| `cron` | register cron provider | External/hybrid scheduling |
| `approval` | register policy provider | Approval policy |
| `context` | register context engine | Compaction/trim/request assembly |
| `mcp` | register MCP server | MCP integration |
| `observability` | register hook/sink | Observability |
| `terminal` | register terminal backend | Terminal execution |
| `oauth` | register OAuth flow | Auth flows |
| `vault` | register vault provider | Credentials vault |
| `secrets` | register secret provider | Secret resolution |
| `channels` | register channel adapter | Messaging channels |
| `storage` | session store backend | Session storage |
| `computer-use` | register computer use provider | Desktop control |
| `ui` | register TUI widget | TUI widgets |
| `lsp` | register LSP provider | Language servers |

## Tool example

```js
export const name = 'weather-plugin'
export const inject = ['tools']

export function apply(ctx) {
  const dispose = ctx.tools.register({
    name: 'weather_lookup',
    description: 'Look up current weather for a city.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: 'City name' } },
      required: ['city'],
      additionalProperties: false,
    },
    async execute(args) {
      return JSON.stringify({ city: String(args?.city ?? ''), condition: 'sunny', temperature_c: 23 })
    },
  })
  return () => dispose?.()
}
```

## Capabilities & debugging

Plugins can also declare simple capabilities (`registerSimplePluginCapability(kind, value)`) discoverable via `pluginCapabilities()`. Validate and inspect with:

```bash
deapth plugins list
deapth plugins validate ~/.deapth/plugins/my-plugin
```

Check `~/.deapth/logs/deapth-<app>.log` for `[plugin-loader]` entries; restart the gateway after code changes or re-upload in Desktop → Plugins.
