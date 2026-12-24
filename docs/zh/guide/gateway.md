# 桌面端与网关

Deapth Desktop 不直接对话模型，而是连接本地或远程 **Deapth Gateway**。理解两者关系对稳定使用、升级和排障很重要。

## 启动时发生什么

桌面端启动流程：

1. 读取当前 Profile 的 `gateway/runtime.json`（包含 PID、WebSocket URL、ticket、`app_version` 等）；
2. **真实健康探测**：不是只看 PID，而是发起 WebSocket 握手并调用 `gateway.capabilities`，校验协议与版本；
3. 根据结果决定：
   - **没有网关** → 桌面用 `ELECTRON_RUN_AS_NODE` 启动 `scripts/serve-gateway.mjs`，拿到 grant 后再探测确认；
   - **已有同版本健康网关** → 直接复用，不启动第二个；
   - **PTY 存活但握手失败/卡死** → 校验进程命令确实是 Deapth gateway 后 SIGTERM，超时后 SIGKILL，再启动新网关；
   - **旧版本网关（桌面刚更新）** → 优雅停掉旧网关并启动新版本网关；
   - **更新版本网关（网关/runtime 单独更新过且协议兼容）** → 复用，状态栏会同时显示 gateway 版本与 Desktop 版本；
   - **runtime 与桌面版本不匹配且需要启动** → 给出明确错误，不静默失败。

## 所有权与退出

- 桌面端只停止**自己启动的**网关子进程；
- 如果复用的是外部网关（例如 `deapth gateway run` 或 TUI 启动的），桌面退出不会杀掉它；
- 下次启动桌面会重新探测并复用。

## 单方面重启

### 网关被单独重启 / 崩溃

- 桌面端 WebSocket `onClose` 触发指数退避重连；
- 重连时主进程重新获取 grant：自己的子进程死掉 → 自动重新 spawn；外部网关重启 → 读取新的 `runtime.json` 并探测复用；
- 自己启动的子进程还活着但握手无响应 → 桌面端停止并重启它。

### 桌面端单独重启

- 现有健康网关会被探测后复用，不会为了重启桌面而断开网关。

### 手动重启

Gateways 页 → Local gateway 卡片 → **Restart gateway**：

- 停止当前自有或已校验的外部本地网关；
- 清除缓存，renderer 关闭连接后自动重连并拉起新网关。

## 单方面更新

### 桌面端更新

- 新桌面版本启动时发现旧版本网关 → 自动接管重启新网关；
- 新启动的网关会再次探测，`app_version` 必须与桌面版本一致，否则停止并报错。

### 网关/runtime 单独更新

- 如果网关比桌面新且协议兼容 → 桌面复用新网关（不强杀）；
- 如果新网关不健康 → 停止并重启；
- 只有 runtime 较新、网关未启动且桌面版本较旧时 → 明确提示版本不匹配。

## 远程网关

Gateways 页支持配置远程网关：

- `ws://`（仅 loopback）或 `wss://`（非 loopback 强制）；
- ticket 必填，存储使用 Electron `safeStorage` 加密，不显示明文；
- 新建远程网关会先执行 **Probe connection**：真实 WebSocket 握手 + `gateway.capabilities` 查询版本，探测失败不会保存；
- 卡片显示 URL、ticket 状态、版本号（探测/连接获取）。

## 状态栏与诊断

- 左下状态栏显示当前网关类型（local/remote）和 `gateway vX`；
- About & Diagnostics 提供复制诊断信息、运行 `deapth-cli doctor --json`、系统权限入口；
- 日志位于 `~/.deapth/logs/`。
