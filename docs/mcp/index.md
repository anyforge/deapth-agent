# MCP Servers

Deapth supports standard MCP servers and registers their tools as `mcp_<server>_<tool>`.

## Transports & auth

- Local/stdio: `command`, `args`, `cwd`, `env`, `env_keys`;
- Remote HTTP/SSE: `url`, `headers`;
- Auth: `auth: "oauth" | "none"`, `Authorization: Bearer ...`, `X-API-Key` / `api_key` / `token` / `auth: {type, token}`. Plaintext tokens imported in GUI become profile `.env` secrets (`MCP_<NAME>_TOKEN`) with `${VAR}` placeholders in config.

## GUI JSON import

**Workbench → MCP Servers → New MCP server · paste JSON** accepts:

1. `{"mcpServers": {"filesystem": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"]}}}`;
2. single object: `{"name":"remote-tool","type":"http","url":"https://host/mcp","headers":{"Authorization":"Bearer ..."}}`;
3. array of servers.

`Parse & preview` shows name/kind/auth/endpoint; `Install MCP server(s)` validates duplicates and installs atomically with rollback.

## Existing MCP cards

Show status, endpoint/command, transport, auth, tool count, enabled state; actions Test (real probe + tool names), Enable/Disable, Delete.

## MCP settings (hot)

| Field | Meaning | Default |
| --- | --- | --- |
| `mcp.discovery_timeout` | tools/list probe timeout (s) | 10 |
| `mcp.connect_timeout` | initialize timeout (s) | 30 |
| `mcp.call_timeout` | tools/call timeout (s) | follows connect timeout |
| `mcp.retry_attempts` | connect/probe retry count | 0 |
| `mcp.retry_delay_ms` | retry delay | 500 |

Applied via `McpService.updateConfig`; probe retries accordingly; `callTool` uses its own timeout.

## CLI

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

Stored per profile in `~/.deapth/mcp/servers.json`.
