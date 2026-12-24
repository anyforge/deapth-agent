#!/bin/sh
# Install the optional cua-driver (trycua/cua) into ~/.deapth/runtime/cua-driver and link ~/.deapth/bin/cua-driver.
# Usage: sh scripts/install-cua-driver.sh [--version X] [--cn] [--url URL] [--force]
set -eu
CYAN='\033[36m'; GREEN='\033[32m'; YELLOW='\033[33m'; RED='\033[31m'; NC='\033[0m'
say() { printf "${CYAN}→${NC} %s\n" "$1"; }
ok() { printf "${GREEN}✓${NC} %s\n" "$1"; }
warn() { printf "${YELLOW}!${NC} %s\n" "$1" >&2; }
fail() { printf "${RED}✗${NC} %s\n" "$1" >&2; exit 1; }

DEAPTH_HOME="${DEAPTH_HOME:-$HOME/.deapth}"
VERSION="${DEAPTH_CUA_VERSION:-0.52.0}"
BASE="${DEAPTH_CUA_DRIVER_BASE_URL:-https://github.com/trycua/cua/releases/download}"
CUSTOM_URL="${DEAPTH_CUA_DRIVER_URL:-}"
FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) shift; [ $# -gt 0 ] || fail "--version requires value"; VERSION="$1" ;;
    --version=*) VERSION="${1#*=}" ;;
    --url) shift; [ $# -gt 0 ] || fail "--url requires value"; CUSTOM_URL="$1" ;;
    --url=*) CUSTOM_URL="${1#*=}" ;;
    --cn) : ;;
    --force) FORCE=1 ;;
    --help|-h) echo "Usage: sh scripts/install-cua-driver.sh [--version X] [--cn] [--url URL] [--force]"; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
  shift
done

DEST="$DEAPTH_HOME/runtime/cua-driver"
BIN="$DEST/cua-driver"
if [ -x "$BIN" ] && [ "$FORCE" != "1" ]; then ok "cua-driver already installed at $BIN ($($BIN --version 2>/dev/null | head -1 || echo v$VERSION))"; exit 0; fi

OS="$(uname -s)"; ARCH="$(uname -m)"
case "$OS" in
  Darwin) SLUG="darwin-universal"; EXT="tar.gz" ;;
  Linux)
    case "$ARCH" in
      arm64|aarch64) SLUG="linux-arm64-binary" ;;
      x86_64|amd64) SLUG="linux-x86_64-binary" ;;
      *) fail "unsupported Linux arch for cua-driver: $ARCH" ;;
    esac
    EXT="tar.gz" ;;
  *) fail "unsupported OS for cua-driver: $OS (use scripts/install-cua-driver.ps1 on Windows)" ;;
esac

if [ -n "$CUSTOM_URL" ]; then
  URL="$CUSTOM_URL"
else
  URL="$BASE/cua-driver-rs-v$VERSION/cua-driver-rs-$VERSION-$SLUG.$EXT"
  if [ -n "${DEAPTH_GITHUB_MIRROR:-}" ]; then URL="${DEAPTH_GITHUB_MIRROR%/}/$URL"; fi
fi
say "Downloading cua-driver v$VERSION: $URL"
TMP="$DEAPTH_HOME/runtime/.cua-tmp.$$"
rm -rf "$TMP"; mkdir -p "$TMP"
if command -v curl >/dev/null 2>&1; then
  curl -fL --retry 2 --connect-timeout 10 -o "$TMP/cua-driver.$EXT" "$URL" || fail "download failed. In restricted networks set DEAPTH_CUA_DRIVER_URL to a reachable URL/asset mirror."
elif command -v wget >/dev/null 2>&1; then
  wget -O "$TMP/cua-driver.$EXT" "$URL" || fail "download failed"
else
  fail "curl or wget not found"
fi

say "Extracting..."
tar -xzf "$TMP/cua-driver.$EXT" -C "$TMP" || fail "extract failed"
APP_FOUND=$(find "$TMP" -type d -name 'CuaDriver.app' 2>/dev/null | head -1)
if [ "$OS" = "Darwin" ] && [ -n "$APP_FOUND" ]; then
  # macOS TCC permissions attach to the signed CuaDriver.app bundle identity (com.trycua.driver), not a bare binary.
  rm -rf "$DEST"; mkdir -p "$DEST" "$DEAPTH_HOME/bin"
  cp -R "$APP_FOUND" "$DEST/CuaDriver.app"
  BIN="$DEST/CuaDriver.app/Contents/MacOS/cua-driver"
  [ -x "$BIN" ] || { rm -rf "$TMP"; fail "cua-driver executable not found inside CuaDriver.app"; }
  mkdir -p "$DEAPTH_HOME/bin"
  ln -sf "$BIN" "$DEAPTH_HOME/bin/cua-driver"
  LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  [ -x "$LSREG" ] && "$LSREG" -f "$DEST/CuaDriver.app" >/dev/null 2>&1 || true
  say "Installed signed app bundle: $DEST/CuaDriver.app (LaunchServices registered)"
else
  FOUND=$(find "$TMP" -type f \( -name 'cua-driver' -o -name 'cua-driver-*' \) ! -name '*.tar.gz' ! -name '*.zip' -perm -111 2>/dev/null | head -1)
  [ -n "$FOUND" ] || FOUND=$(find "$TMP" -type f \( -name 'cua-driver' -o -name 'cua-driver-rs' \) ! -name '*.tar.gz' ! -name '*.zip' 2>/dev/null | head -1)
  [ -n "$FOUND" ] || { rm -rf "$TMP"; fail "cua-driver executable not found in archive"; }
  mkdir -p "$DEST" "$DEAPTH_HOME/bin"
  cp "$FOUND" "$BIN"; chmod +x "$BIN"
  ln -sf "$BIN" "$DEAPTH_HOME/bin/cua-driver"
fi
rm -rf "$TMP"
"$BIN" --version >/dev/null 2>&1 || warn "cua-driver installed but --version check failed (may need system permissions)"
mkdir -p "$DEAPTH_HOME/runtime"
printf '{"skipped":false,"updated_at":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DEAPTH_HOME/runtime/cua-driver-preference.json"
cat > "$DEAPTH_HOME/runtime/cua-driver.json" <<EOF
{"name":"cua-driver","version":"$VERSION","path":"$BIN","installed_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
EOF
ok "cua-driver v$VERSION installed: $BIN → $DEAPTH_HOME/bin/cua-driver"
warn "Grant OS permissions (macOS Accessibility/Screen Recording; Windows UIAccess if needed) before using computer_use."
