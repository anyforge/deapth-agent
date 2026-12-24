# Gateway RPC Protocol

Deapth Gateway uses `deapth-gateway-v1`: **JSON-RPC 2.0 over WebSocket** (Desktop/remote) or stdio (CLI/TUI child).

## Handshake

- Gateway writes `~/.deapth/gateway/runtime.json` (`0600`) with `url`, `protocols`, `profile_id`, `instance_id`, `pid`, `started_at`, `app_version`;
- Subprotocols: `deapth-gateway-v1` + `deapth-gateway-ticket.<ticket>`;
- On connect the gateway sends `gateway.ready`; clients use `client.hello` / `gateway.capabilities`;
- `gateway.capabilities` returns `methods`, `supported_methods`, `unsupported_methods`, `protocol`, `app_version`, etc.

## Events

```json
{ "jsonrpc": "2.0", "method": "event", "params": { "type": "...", "session_id": "...", "seq": 1, "payload": {} } }
```

Events include `gateway.ready`, `message.start/delta/complete`, `reasoning.delta`, `tool.start/complete`, `subagent.*`, `approval.request/cancel`, `clarify.request`, `session.usage`, `voice.mode`, `plugins.changed`, `config.changed`.

## Method groups

| Group | Examples |
| --- | --- |
| Sessions | `session.create/list/resume/info/history/usage/steer/interrupt/close/export/delete` |
| Prompt & approvals | `prompt.submit/cancel/history.*`, `approval.respond`, `clarify.respond` |
| Config | `config.get/set/patch/show/schema` |
| Models | `model.options/test/capabilities/select/detect/save_key` |
| Memory | `memory.list/add/search/update/remove` |
| Skills | `skills.manage` (list/read/create/update/delete/search/upload_zip/market_search/market_install/market_source_add/market_source_toggle), `skills.reload` |
| MCP | `mcp.servers.list/status/add/remove/test/enable/disable/set_api_key/oauth.*/import_json` |
| Plugins | `plugins.list`, `plugins.manage` (list/delete/upload_zip/search/install_search) |
| Cron | `cron.status/manage/submit/cancel/resume` (`manage action=output/history`) |
| Workspaces/Profiles | `workspace.*`, `profile.list/use/create/delete/rename/detail/configure` |
| Voice | `voice.status/tts/transcribe/set/toggle` |
| Other | `tools.list/configure/show`, `secrets.*`, `secret.get`, `runtime.describe`, `setup.status` |

Full supported list is returned by `gateway.capabilities`.

## Errors & reconnect

RPC errors use `error: { code, message }`. On crash/restart clients reconnect with exponential backoff; Desktop re-fetches grant and probes health/version. A per-profile file lock keeps a single gateway instance; duplicates report the existing PID/version.

```js
const ws = new WebSocket(grant.url, grant.protocols)
ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'gateway.capabilities', params: {} }) + '\n')
ws.onmessage = (ev) => console.log(String(ev.data))
```
