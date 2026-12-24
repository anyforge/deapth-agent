#!/bin/sh
# Locally build & install Deapth Desktop (macOS / Linux). No Apple Developer ID needed for local use.
# Usage:
#   sh scripts/build-desktop.sh [--mirror auto|cn|global] [--cn] [--global] [--package] [--skip-workspace-build]
#   --package: build native distributable installers (dmg/zip on macOS, AppImage on Linux) instead of local unpacked install
set -eu
CYAN='\033[36m'; GREEN='\033[32m'; YELLOW='\033[33m'; RED='\033[31m'; NC='\033[0m'
say() { printf "${CYAN}→${NC} %s\n" "$1"; }
ok() { printf "${GREEN}✓${NC} %s\n" "$1"; }
warn() { printf "${YELLOW}!${NC} %s\n" "$1" >&2; }
fail() { printf "${RED}✗${NC} %s\n" "$1" >&2; exit 1; }

MIRROR="${DEAPTH_MIRROR:-auto}"
PACKAGE=0
SKIP_WORKSPACE="${DEAPTH_SKIP_WORKSPACE_BUILD:-0}"
DEAPTH_HOME="${DEAPTH_HOME:-$HOME/.deapth}"
while [ $# -gt 0 ]; do
  case "$1" in
    --cn) MIRROR=cn ;;
    --global) MIRROR=global ;;
    --mirror) shift; [ $# -gt 0 ] || fail "--mirror requires auto|cn|global"; MIRROR="$1" ;;
    --mirror=*) MIRROR="${1#*=}" ;;
    --package) PACKAGE=1 ;;
    --skip-workspace-build) SKIP_WORKSPACE=1 ;;
    --help|-h)
      cat <<'EOF'
Build & install Deapth Desktop locally (unsigned; local use does not require Developer ID).

Options:
  --cn                         Use China mirrors (npm/Electron/electron-builder binaries via npmmirror)
  --global                     Force official npm registry
  --mirror <auto|cn|global>    Mirror mode (default auto = keep current config)
  --package                    Build distributable installers instead of installing locally
  --skip-workspace-build       Skip `pnpm build` (use when called right after deapth update/install)
  -h, --help                   Show help
EOF
      exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
  shift
done

case "$MIRROR" in auto|cn|global) ;; *) fail "invalid --mirror: $MIRROR" ;; esac
case "$MIRROR" in
  cn)
    export npm_config_registry="${DEAPTH_NPM_REGISTRY:-https://registry.npmmirror.com}"
    export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
    export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"
    say "Using China mirrors: npm=${npm_config_registry}, electron=${ELECTRON_MIRROR}" ;;
  global)
    export npm_config_registry="${DEAPTH_NPM_REGISTRY:-https://registry.npmjs.org}" ;;
esac
export CSC_IDENTITY_AUTO_DISCOVERY=false
# Do NOT export CSC_LINK/CSC_KEY_PASSWORD as empty strings: electron-builder treats an
# empty CSC_LINK as a certificate path and fails with "not a file". Unset them so a local
# build simply skips code signing (ad-hoc signed after packaging on macOS).
unset CSC_LINK CSC_KEY_PASSWORD APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID

if [ -x "$DEAPTH_HOME/runtime/node/bin/node" ]; then
  export PATH="$DEAPTH_HOME/runtime/node/bin:$DEAPTH_HOME/runtime/bin:$PATH"
  say "Using bundled Node runtime: $DEAPTH_HOME/runtime/node/bin/node"
fi
command -v node >/dev/null 2>&1 || fail "Node.js not found; install Node.js 24+ or run the one-click installer (bundles Node)"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 24 ] || fail "Node $(node -v) is too old; Deapth requires Node >= 24"
if ! command -v pnpm >/dev/null 2>&1 && [ -x "$DEAPTH_HOME/runtime/bin/pnpm" ]; then export PATH="$DEAPTH_HOME/runtime/bin:$PATH"; fi
command -v pnpm >/dev/null 2>&1 || fail "pnpm not found; install pnpm 11 (npm i -g pnpm@11.28.5) or run the one-click installer"
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

if [ ! -d node_modules ]; then
  say "Installing dependencies..." ; pnpm install --frozen-lockfile || pnpm install || fail "pnpm install failed"
fi
if [ "$SKIP_WORKSPACE" != "1" ]; then
  say "Building workspace (pnpm build)..." ; pnpm build || fail "pnpm build failed"
fi
say "Building GUI renderer + Electron (pnpm -F @deapth/deapth-gui build)..."
pnpm -F @deapth/deapth-gui build || fail "GUI build failed"
say "Staging bundled deapth runtime..."
node apps/deapth-gui/scripts/stage-runtime.mjs || fail "stage-runtime failed"

VERSION=$(node -p "require('./package.json').version")
OS="$(uname -s)"
cd apps/deapth-gui
# Private npm cache for the one-off electron-builder npx: never depend on the user's global
# npm metadata cache (a stale cache + ~/.npmrc prefer-offline=true makes
# `npx electron-builder@latest` fail with ETARGET although the registry has the version).
export npm_config_cache="$DEAPTH_HOME/runtime/.npm-cache"
export npm_config_prefer_offline=false
export npm_config_prefer_online=true
BUILDER="npx --yes electron-builder@latest --config electron-builder.config.cjs"

say "Packaging Deapth Desktop locally (unsigned; Developer ID not required for local build)..."
if [ "$PACKAGE" = "1" ]; then
  case "$OS" in
    Darwin) $BUILDER --mac dmg zip --publish never || fail "electron-builder (macOS) failed" ;;
    Linux) $BUILDER --linux AppImage --publish never || fail "electron-builder (Linux) failed" ;;
    *) fail "Unsupported OS for POSIX build script: $OS (use scripts/build-desktop.ps1 on Windows)" ;;
  esac
  ok "Installers built in $ROOT/apps/deapth-gui/release"
  ls -lh release 2>/dev/null || true
  exit 0
fi

case "$OS" in
  Darwin)
    $BUILDER --mac --dir --publish never || fail "electron-builder (macOS --dir) failed"
    APP_BUILT=$(find release -maxdepth 3 -type d -name 'Deapth.app' | head -1)
    [ -n "$APP_BUILT" ] || fail "Deapth.app not found under apps/deapth-gui/release"
    DEST_DIR="$HOME/Applications"; DEST="$DEST_DIR/Deapth.app"
    mkdir -p "$DEST_DIR"
    rm -rf "$DEST"; cp -R "$APP_BUILT" "$DEST"
    # Ad-hoc sign so macOS TCC has a local bundle signature (no Developer ID).
    if command -v codesign >/dev/null 2>&1; then
      codesign --force --deep --sign - "$DEST" >/dev/null 2>&1 || warn "ad-hoc codesign failed (app still runs locally)"
    fi
    xattr -dr com.apple.quarantine "$DEST" >/dev/null 2>&1 || true
    mkdir -p "$DEAPTH_HOME/bin"
    cat > "$DEAPTH_HOME/bin/deapth-desktop" <<EOF
#!/bin/sh
open -a "$DEST" "\$@"
EOF
    chmod +x "$DEAPTH_HOME/bin/deapth-desktop"
    mkdir -p "$DEAPTH_HOME"
    printf '{"platform":"darwin","path":"%s","version":"%s","mode":"local","installed_at":"%s"}\n' "$DEST" "$VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DEAPTH_HOME/desktop-installed.json"
    ok "Deapth Desktop $VERSION installed to $DEST"
    say "Launch with: open -a \"$DEST\"  (or: deapth-desktop)" ;;
  Linux)
    $BUILDER --linux --dir --publish never || fail "electron-builder (Linux --dir) failed"
    UNPACKED=$(find release -maxdepth 2 -type d -name 'linux-unpacked' | head -1)
    [ -n "$UNPACKED" ] || fail "linux-unpacked not found under apps/deapth-gui/release"
    DEST="$HOME/.local/opt/deapth-desktop"
    rm -rf "$DEST"; mkdir -p "$(dirname "$DEST")"; cp -R "$UNPACKED" "$DEST"
    BIN=$(find "$DEST" -maxdepth 1 -type f -perm -111 ! -name '*.so' ! -name 'chrome-sandbox' | head -1)
    [ -n "$BIN" ] || BIN=$(find "$DEST" -maxdepth 1 -type f -name 'deapth' | head -1)
    [ -n "$BIN" ] || fail "Desktop executable not found in $DEST"
    chmod +x "$BIN"
    mkdir -p "$HOME/.local/bin"
    ln -sf "$BIN" "$HOME/.local/bin/deapth-desktop"
    mkdir -p "$HOME/.local/share/applications"
    cat > "$HOME/.local/share/applications/deapth.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Deapth
Comment=Local-first self-improve AI agent
Exec="$BIN" %U
Icon=$DEST/resources/app.asar.unpacked/icon.png
Categories=Development;Utility;
Terminal=false
EOF
    mkdir -p "$DEAPTH_HOME"
    printf '{"platform":"linux","path":"%s","bin":"%s","version":"%s","mode":"local","installed_at":"%s"}\n' "$DEST" "$BIN" "$VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DEAPTH_HOME/desktop-installed.json"
    ok "Deapth Desktop $VERSION installed to $DEST"
    say "Launch with: $HOME/.local/bin/deapth-desktop (ensure ~/.local/bin is in PATH)" ;;
  *) fail "Unsupported OS: $OS (use scripts/build-desktop.ps1 on Windows)" ;;
esac
