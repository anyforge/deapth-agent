# MCP 服务器

Deapth 支持标准 MCP（Model Context Protocol）服务器，可把外部工具以 `mcp_<server>_<tool>` 的形式注册到工具系统。

## 支持的传输与鉴权

- **本地 / stdio**：`command`、`args`、`cwd`、`env`、`env_keys`；
- **远程 / HTTP / SSE**：`url`、`headers`；
- **鉴权**：
  - `auth: "oauth"`（OAuth 2.1 PKCE 流程）或 `"none"`；
  - `headers.Authorization: "Bearer ..."`；
  - `X-API-Key` / `api_key` / `token` / `auth: {type, token}`；
  - 明文 token 在 GUI 导入时会自动写入 Profile `.env`（例如 `MCP_<NAME>_TOKEN`），配置里只保存 `${VAR}` 占位符。

## GUI 新建（粘贴 JSON）

Workbench → MCP Servers → **New MCP server · paste JSON**，解析器支持：

1. 标准多服务器：
```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"]
    }
  }
}
```
2. 单个服务器对象：
```json
{
  "name": "remote-tool",
  "type": "http",
  "url": "https://host/mcp",
  "headers": { "Authorization": "Bearer sk-..." }
}
```
3. 服务器数组：
```json
[
  { "name": "a", "command": "uvx", "args": ["mcp-server-git"] },
  { "name": "b", "url": "https://host/mcp", "auth": "oauth" }
]
```

`Parse & preview` 会显示识别到的 name / kind / auth / endpoint；`Install MCP server(s)` 会做重名校验、全部校验通过后逐个安装，失败回滚。

## 已有 MCP 卡片

每个卡片显示：
- 状态圆点 + 状态（connected / not connected / needs auth / error / disabled）；
- endpoint 或 command；
- transport、auth 类型、工具数量、enabled/disabled；
- **Test**：真实探测并显示工具数与前几个工具名；
- **Enable / Disable**；
- **Delete**。

## MCP 设置（超时与重试）

Workbench → MCP settings（写入 `config.yaml mcp.*`，热生效）：

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `mcp.discovery_timeout` | tools/list 探测超时（秒） | 10 |
| `mcp.connect_timeout` | initialize 连接握手超时（秒） | 30 |
| `mcp.call_timeout` | tools/call 调用超时（秒） | 跟随 connect_timeout |
| `mcp.retry_attempts` | 连接/探测失败重试次数 | 0 |
| `mcp.retry_delay_ms` | 重试间隔（毫秒） | 500 |

这些值由 `McpService.updateConfig` 热应用；`probe` 按 retry 配置重试，`callTool` 使用独立 call_timeout。

## CLI 管理

```bash
deapth mcp list
deapth mcp get <name>
deapth mcp test <name>
deapth mcp install <name> <target>
deapth mcp remove <name>
deapth mcp enable <name>
deapth mcp disable <name>
deapth mcp login <name>
deapth mcp logout <name>
```

## 存储

MCP 服务器存储在 `~/.deapth/mcp/servers.json`（按 Profile 独立）。修改/启停后对应 Profile 重启网关生效。
