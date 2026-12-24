# Gateway RPC 协议

Deapth 的 Gateway 采用 `deapth-gateway-v1` 协议：**JSON-RPC 2.0 over WebSocket**（桌面端/远程）或 stdio（CLI/TUI 子进程）。

## 连接与握手

- 本地网关写入 `~/.deapth/gateway/runtime.json`（0600）：`url`、`protocols`、`profile_id`、`instance_id`、`pid`、`started_at`、`app_version`；
- 客户端使用 subprotocol：`deapth-gateway-v1` + `deapth-gateway-ticket.<ticket>`；
- 连接后网关发送 `gateway.ready` 事件；客户端发送 `client.hello` / `gateway.capabilities` 握手；
- `gateway.capabilities` 返回 `methods`、`supported_methods`、`unsupported_methods`、`protocol`、`app_version` 等。

## 事件格式

```json
{ "jsonrpc": "2.0", "method": "event", "params": { "type": "...", "session_id": "...", "seq": 1, "payload": {} } }
```

常见事件：`gateway.ready`、`message.start/delta/complete`、`reasoning.delta`、`tool.start/complete`、`subagent.*`、`approval.request/cancel`、`clarify.request`、`session.usage`、`voice.mode`、`plugins.changed`、`config.changed` 等。

## 主要方法分组

| 分组 | 示例方法 |
| --- | --- |
| 会话 | `session.create/list/resume/info/history/usage/steer/interrupt/close/export/delete` |
| 提示与审批 | `prompt.submit/cancel/history.*`、`approval.respond`、`clarify.respond` |
| 配置 | `config.get/set/patch/show/schema` |
| 模型 | `model.options/model.test/model.capabilities/model.select/model.detect/model.save_key` |
| 记忆 | `memory.list/add/search/update/remove` |
| 技能 | `skills.manage`（list/read/create/update/delete/search/upload_zip/market_search/market_install/market_source_add/market_source_toggle 等）、`skills.reload` |
| MCP | `mcp.servers.list/status/add/remove/test/enable/disable/set_api_key/oauth.*/import_json` |
| 插件 | `plugins.list`、`plugins.manage`（list/delete/upload_zip/search/install_search） |
| 定时任务 | `cron.status/manage/submit/cancel/resume`、`cron.manage action=output/history` |
| 工作区/Profile | `workspace.*`、`profile.list/use/create/delete/rename/detail/configure` |
| 语音 | `voice.status/tts/transcribe/set/toggle` |
| 其他 | `tools.list/configure/show`、`secrets.*`、`secret.get`、`runtime.describe`、`setup.status` |

完整支持列表由运行时 `gateway.capabilities` 返回（桌面端连接时会读取并记录 unsupported methods）。

## 错误与重连

- RPC 错误使用 JSON-RPC `error: { code, message }`；
- 网关崩溃/重启后客户端按指数退避重连；桌面端会重新获取 grant 并探测网关健康与版本；
- 同一 Profile 的网关使用文件锁保证单实例；重复启动会报占用并携带已有 PID/版本。

## 客户端示例

使用 Node WebSocket：

```js
const ws = new WebSocket(grant.url, grant.protocols)
ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'gateway.capabilities', params: {} }) + '\n')
ws.onmessage = (ev) => console.log(String(ev.data))
```
