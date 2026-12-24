> **Local self-build (recommended, no Developer ID):** `sh scripts/build-desktop.sh` (macOS/Linux) / `powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1` (Windows), or `deapth install --desktop`; `deapth update` rebuilds the local Desktop automatically when `~/.deapth/desktop-installed.json` exists. CI desktop packaging has been removed; this file documents optional signed release builds only.

# Deapth Desktop — Release / Signing / Notarization

## Unsigned local validation
1. `pnpm -F @deapth/deapth-gui build`
2. `npx electron-builder --config apps/deapth-gui/electron-builder.config.cjs --mac --dir` (requires network to fetch Electron/AppImage tooling).
3. Verify `dist/` + `dist-electron/` exist and app launches with a local gateway (`pnpm gui:dev`).

## Signing & notarization (macOS) — requires Apple Developer credentials
- Set `CSC_LINK` + `CSC_KEY_PASSWORD` (Developer ID Application certificate) and `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` in the build environment.
- `npx electron-builder --config apps/deapth-gui/electron-builder.config.cjs --mac dmg zip`.
- Verify: `codesign --verify --deep --strict Deapth.app` and `xcrun stapler validate Deapth.dmg`.
- No certificate is configured in this repository; do not report a build as signed/notarized unless these steps succeed.

## Info.plist permission strings
Defined in `electron-builder.config.cjs` → `mac.extendInfo`:
- NSMicrophoneUsageDescription
- NSScreenCaptureUsageDescription
- NSDocumentsFolderUsageDescription
- NSAppleEventsUsageDescription

## Auto-update
Not enabled yet (P1): configure a signed update feed (e.g. generic/S3) and `publish` in `electron-builder.config.cjs` before enabling. Until then, users update by replacing the app manually.

## Icons / assets
Window/sidebar logo uses `assets/logo.svg` (see README). Production .icns/.ico generation is tracked in docs/deapth-gui-plan.md remaining checklist.


## 未签名/未公证阶段的用户安装说明（当前状态）

本仓库当前**没有 Apple Developer 账号、没有签名证书、没有公证、没有 GitHub Release 仓库**。打包产物是未签名构建，不能宣称已签名/已公证。

### macOS（Gatekeeper）
未签名/未公证的 Deapth.app 首次打开会被 Gatekeeper 拦截（"无法验证开发者"）：
1. Finder → 应用程序 → 右键 **Deapth.app** → **打开** → 再点「打开」；
2. 若仍被隔离，可在终端执行（仅限信任来源的构建）：
   `xattr -dr com.apple.quarantine /Applications/Deapth.app`
3. 校验 SHA-256：`shasum -a 256 Deapth-*.dmg`（发布页同时给出校验值）。

> 这只适用于内部测试/可信分发；正式发布需要 Developer ID 签名 + 公证，步骤见上文。

### Windows（SmartScreen）
未签名 NSIS 安装包会触发 SmartScreen：
1. 更多信息 → **仍要运行**；
2. 校验安装包 SHA-256（PowerShell `Get-FileHash .\Deapth-Setup.exe -Algorithm SHA256`）与发布说明一致；
3. 正式发布需代码签名证书，消除警告。

### Linux（AppImage / tar.gz）
- AppImage：`chmod +x Deapth-*.AppImage && ./Deapth-*.AppImage`；
- 若提示 FUSE 缺失（Ubuntu 24.04 等）：安装 `libfuse2`/`libfuse2t64` 或 `./Deapth-*.AppImage --appimage-extract-and-run`；
- 沙箱报错时可按发行版设置 `chrome-sandbox` 权限或使用 `--no-sandbox`（仅测试环境）；
- tar.gz：解压后运行 `deapth` 可执行文件，校验 SHA-256 与发布说明一致。

### 更新源（GitHub Releases）后续配置
- 当前无公开仓库：About → Updates 的 `owner/name` 留空，点击 Check for updates 会明确提示需要填写仓库；不会请求不存在的地址。
- 仓库建好后，在 Release 发布 tag（如 `v1.96.0`），随后在应用内填入 `owner/name` 即可检查最新 Release 并打开下载页。
- 私有仓库需要额外 token/代理支持（当前未实现）；静默自动安装仍需签名 feed 与 `electron-updater` 配置。


## GitHub Actions three-platform build (recommended after repo upload)
- Workflow: `.github/workflows/deapth-gui-build.yml` (manual `workflow_dispatch` or tag `v*`).
- Matrix: `macos-latest` (dmg/zip), `windows-latest` (nsis), `ubuntu-latest` (AppImage); all unsigned by default (`CSC_IDENTITY_AUTO_DISCOVERY=false`).
- Steps: pnpm install → `pnpm build` → GUI build → `stage-runtime.mjs` (bundled runtime) → macOS GUI smoke → `electron-builder --publish never` → upload `release/` as workflow artifacts.
- No local Mac/Windows/Linux machine is required; real signing/notarization remains optional secrets (`CSC_LINK`/`CSC_KEY_PASSWORD`/`APPLE_ID`/`APPLE_TEAM_ID`/`WIN_CSC_LINK` etc.) and can be added later.
- Note: `smoke-gui.mjs`/`soak-gui.mjs` use POSIX `pgrep`/`kill(-pid)`, so CI runs smoke on macOS only; app code itself is cross-platform.
