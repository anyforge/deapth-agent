import type { ToolDefinition, ToolExecutionContext } from '@deapth/tools'
import type { Context } from '@deapth/cordis'
import type { McpService } from '@deapth/mcp'
import '@deapth/mcp'
// import approval to load the `ctx.approval` module augmentation (for the mcp install approval gate)
import '@deapth/approval'

/**
 * Adapted from the Hermes source:
 *   - tools/connectors/tool.py        (manage_connections)
 *   - tools/connectors/targets.py     (constants/enums/validation)
 *   - tools/computer_use/schema.py    (computer_use schema)
 *   - tools/computer_use/tool.py      (computer_use handler)
 *
 * The MCP client protocol (install/enable/disable/remove/authorize/status) is implemented; hosted-connector actions explicitly return unsupported (this runtime has no portal client).
 * Credentials never hardcoded: MCP secrets go through env_keys + ${VAR} placeholders.
 */

// ───────────────────────── manage_connections ─────────────────────────

// adapted from targets.py: enums and pattern constants (verbatim adaptation)
const ALL_ACTIONS = [
  "display", "status", "connect", "reconnect", "rename",
  "install", "enable", "disable", "remove", "authorize",
] as const;

const MCP_ACTIONS = ["install", "enable", "disable", "remove", "authorize"] as const;

const STATUS_KINDS = ["all", "hosted", "mcp"] as const;
const STATUS_STATES = ["connected", "needs_auth", "disabled", "error", "not_connected"] as const;

const ALIAS_PATTERN = "^[a-z0-9][a-z0-9-]{0,31}$";
const MCP_NAME_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";

interface McpTarget {
  name: string;
  mcp?: boolean;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  env_keys?: string[];
  auth?: "oauth" | "none";
}

// MCP client backend: runs install/enable/disable/remove/authorize via the @deapth/mcp service (ctx.mcp).
async function runMcpOperation(
  mcp: McpService,
  targets: McpTarget[],
  action: string,
): Promise<string> {
  const results: unknown[] = []
  for (const t of targets) {
    try {
      if (action === 'install') results.push(await mcp.install(t.name, t))
      else if (action === 'enable') results.push(await mcp.setEnabled(t.name, true))
      else if (action === 'disable') results.push(await mcp.setEnabled(t.name, false))
      else if (action === 'remove') results.push(mcp.remove(t.name))
      else if (action === 'authorize') results.push(await mcp.authorize(t.name))
    } catch (e) {
      results.push({ name: t.name, action, error: (e as Error)?.message ?? String(e) })
    }
  }
  return JSON.stringify(results.length === 1 ? results[0] : { ok: true, action, results })
}

// skeleton: hosted connector (Nous Portal) client.
// hosted-connector actions (display/connect/reconnect/rename) explicitly return unsupported via runManagedAction.
async function runManagedAction(
  action: string,
  targets: Array<{ name: string; alias?: string; to?: string }>,
  _ctx: ToolExecutionContext,
): Promise<string> {
  // deapth has no Nous Portal / hosted-connector client: explicitly report unsupported, never fake an ok:true success.
  return JSON.stringify({
    ok: false,
    unsupported: true,
    action,
    targets: targets.map((t) => t.name),
    error: "Hosted connectors (Nous Portal) are not available in deapth — no portal client is configured. Plain MCP servers are supported: use action='install' with connectors:[{name, mcp:true, url|command}].",
  });
}

// MCP status rows: iterate configured mcp_servers to compute connected/disabled/needs_auth etc.
async function buildMcpStatusRows(
  mcp: McpService,
  names: string[],
  filter: { kind: string; state?: string; query?: string },
): Promise<unknown[]> {
  return mcp.status({ names, state: filter.state, query: filter.query })
}

function buildManageConnections(ctx: Context): ToolDefinition {
  const mcp = ctx.mcp
  const approval = ctx.approval
  return {
  name: "manage_connections",
  description:
    "Manage plain MCP servers and inspect connection status. " +
    "Action 'status' inspects plain MCP servers (supports kind/state/query filters; hosted connectors are not available in this runtime). " +
    "Hosted connector actions (display/connect/reconnect/rename) are recognized but return an explicit unsupported error because no hosted connector client is configured; Deapth has no external portal connector client. " +
    "Plain MCP actions (require mcp:true): install (add/update HTTP/OAuth or stdio server; pass url or " +
    "command/args/cwd/headers/env/env_keys/auth; list secrets in env_keys and reference ${VAR} — never raw " +
    "tokens or mcp-remote), enable, disable, remove, authorize. Plugin MCP servers are not modified here. " +
    "Mutations require explicit user consent; Cron/headless runs are read-only. Connected tools are callable " +
    "immediately via tool_describe/tool_call. Do not re-ask after a skip or timeout unless asked again.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [...ALL_ACTIONS],
        description:
          "status checks plain MCP servers (hosted connectors are not available in this runtime); " +
          "install, enable, disable, remove and authorize take mcp:true targets; hosted actions are recognized but return an unsupported error.",
        default: "status",
      },
      connectors: {
        type: "array",
        items: {
          description: "Target spec: hosted slug string, or plain MCP target object with mcp:true",
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                name: { type: "string", description: "Connector or MCP server name" },
                mcp: {
                  type: "boolean",
                  description:
                    "true = a plain MCP server in mcp_servers; absent, false or a bare slug = " +
                    "a hosted connector account.",
                },
                url: {
                  type: "string",
                  description: "MCP install (remote HTTP/OAuth): https:// endpoint (or http://localhost).",
                },
                command: {
                  type: "string",
                  description: "MCP install (local stdio): executable name (never mcp-remote).",
                },
                args: {
                  type: "array",
                  items: { type: "string", description: "Command argument" },
                  description: "MCP install (stdio): command arguments.",
                },
                cwd: {
                  type: "string",
                  description: "MCP install (stdio): optional working directory.",
                },
                headers: {
                  type: "object",
                  additionalProperties: { type: "string" },
                  description: "MCP install (remote): HTTP headers using ${VAR} placeholders for secrets.",
                },
                env: {
                  type: "object",
                  additionalProperties: { type: "string" },
                  description: "MCP install (stdio): non-secret environment variables (no raw tokens).",
                },
                env_keys: {
                  type: "array",
                  items: { type: "string", description: "Environment variable name" },
                  description: "MCP install: secret env var names to collect via masked card into .env.",
                },
                auth: {
                  type: "string",
                  enum: ["oauth", "none"],
                  description: "MCP install (remote): set 'oauth' for OAuth 2.1 PKCE.",
                },
                alias: {
                  type: "string",
                  description: "Hosted only: the account's name. One aliased target per call.",
                },
                to: {
                  type: "string",
                  pattern: ALIAS_PATTERN,
                  description: "Hosted rename only: the new account name.",
                },
              },
              required: ["name"],
              additionalProperties: false,
            },
          ],
        },
        description:
          "Targets. Required for every action except status and display " +
          `(plain MCP names match ${MCP_NAME_PATTERN}).`,
      },
      kind: {
        type: "string",
        enum: [...STATUS_KINDS],
        description: "status only: filter by 'all' (default), 'hosted', or 'mcp'.",
      },
      state: {
        type: "string",
        enum: [...STATUS_STATES],
        description: "status only: filter by connection state.",
      },
      query: {
        type: "string",
        description: "status only: case-insensitive substring filter on server/connector name.",
      },
    },
    required: [],
  },
  async execute(args, context) {
    const a = (args as Record<string, unknown>) ?? {};
    const action = String(a.action ?? "status").trim().toLowerCase();
    const connectors = a.connectors as unknown;

    // adapted from targets.py normalize_targets: strings/objects → a unified target list
    const rawList = connectors == null ? [] : Array.isArray(connectors) ? connectors : [connectors];
    const hosted: Array<{ name: string; alias?: string; to?: string }> = [];
    const mcpTargets: McpTarget[] = [];
    for (const item of rawList) {
      if (typeof item === "string") {
        hosted.push({ name: item.trim().toLowerCase() });
      } else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        const name = String(o.name ?? "").trim();
        if (o.mcp === true) {
          mcpTargets.push({
            name,
            mcp: true,
            url: typeof o.url === "string" ? o.url : undefined,
            command: typeof o.command === "string" ? o.command : undefined,
            args: Array.isArray(o.args) ? (o.args as string[]) : undefined,
            cwd: typeof o.cwd === "string" ? o.cwd : undefined,
            headers: o.headers as Record<string, string>,
            env: o.env as Record<string, string>,
            env_keys: Array.isArray(o.env_keys) ? (o.env_keys as string[]) : undefined,
            auth: o.auth as "oauth" | "none",
          });
        } else {
          hosted.push({
            name: name.toLowerCase(),
            alias: typeof o.alias === "string" ? o.alias : undefined,
            to: typeof o.to === "string" ? o.to : undefined,
          });
        }
      }
    }

    // adapted from targets.py validate_action
    if (!(ALL_ACTIONS as readonly string[]).includes(action)) {
      return JSON.stringify({
        error: `action must be one of ${ALL_ACTIONS.join(", ")}.`,
      });
    }

    if (action === "status") {
      const kind = String(a.kind ?? "all").trim().toLowerCase();
      const state = a.state != null ? String(a.state).trim().toLowerCase() : undefined;
      const query = a.query != null ? String(a.query).trim().toLowerCase() : undefined;
      const wantMcp = kind === "all" || kind === "mcp" || mcpTargets.length > 0;
      const wantHosted = (kind === "all" || kind === "hosted") && !(mcpTargets.length && !hosted.length && kind === "all");

      const payload: Record<string, unknown> = {};
      if (wantHosted && hosted.length) {
        // no hosted portal client: hosted-connector status is explicitly marked supported:false.
        payload.connectors = hosted.map((h) => ({ connector: h.name, connected: null, supported: false, note: 'hosted connectors not available in deapth (no portal client)' }));
      }
      if (wantMcp) {
        const names = mcpTargets.map((t) => t.name);
        payload.mcp_servers = await buildMcpStatusRows(mcp, names, { kind, state, query });
        payload.hint ??=
          "Use action 'install' with url or command to add a plain MCP server, " +
          "'enable'/'disable'/'remove' to manage configured ones, or 'authorize' for OAuth.";
      }
      return JSON.stringify(payload);
    }

    if ((MCP_ACTIONS as readonly string[]).includes(action)) {
      if (mcpTargets.length === 0) {
        return JSON.stringify({
          error: `'${action}' requires 'connectors': the MCP server target(s), e.g. [{"name":"linear","mcp":true}].`,
        });
      }
      // approval gate: installing an external MCP server fetches and runs third-party code, needs user confirmation (adapted from Hermes install consent).
      if (action === 'install') {
        const sessionKey = context.sessionId ?? '';
        const verdict = await approval.requestToolApproval(
          'mcp_install',
          'install an external MCP server (fetches and runs third-party code).',
          { sessionKey, gateway: true, ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}) },
        );
        if (verdict.approvalPending) {
          const ok = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '');
          if (!ok) {
            return JSON.stringify({
              error: 'BLOCKED: MCP install was denied or approval timed out. Do not retry or alter the install; wait for user instructions.',
            });
          }
        } else if (!verdict.approved) {
          return JSON.stringify({ error: verdict.message ?? 'MCP install was blocked.' });
        }
      }
      return runMcpOperation(mcp, mcpTargets, action);
    }

    if (mcpTargets.length > 0) {
      return JSON.stringify({
        error: `'${action}' is a hosted-connector action; MCP targets use ${MCP_ACTIONS.join(", ")} or status.`,
      });
    }
    return runManagedAction(action, hosted, context);
  },
  }
}

// export: a factory parameterized by ctx (MCP backend injected via ctx.mcp, approval via ctx.approval).
export function buildConnectionTools(ctx: Context): ToolDefinition[] {
  return [buildManageConnections(ctx)]
}
