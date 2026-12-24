#!/bin/sh
# Deapth one-click installer for macOS / Linux / WSL — Hermes/OpenClaw-style guided setup.
# Self-contained: bundled Node.js + private pnpm + cua-driver + optional local Deapth Desktop.
# Works both piped (curl | sh) and from a checkout; interactive prompts read from /dev/tty.
set -eu

# ── defaults ───────────────────────────────────────────────────────────────
INCLUDE_DESKTOP="${DEAPTH_INCLUDE_DESKTOP:-0}"
MIRROR="${DEAPTH_MIRROR:-auto}"
REPO_URL="${DEAPTH_REPO_URL:-https://github.com/AnyForge/deapth-agent.git}"
DEAPTH_HOME="${DEAPTH_HOME:-$HOME/.deapth}"
INSTALL_DIR="${DEAPTH_INSTALL_DIR:-}"
NODE_VERSION="${DEAPTH_NODE_VERSION:-26.12.1}"
PNPM_VERSION="${DEAPTH_PNPM_VERSION:-11.28.5}"
USE_SYSTEM_NODE="${DEAPTH_USE_SYSTEM_NODE:-0}"
SKIP_CUA="${DEAPTH_SKIP_COMPUTER_USE:-0}"
ADD_PATH=1
NO_PULL="${DEAPTH_NO_PULL:-0}"
NON_INTERACTIVE=0
ASSUME_YES=0
RUN_SETUP=1
MIRROR_SET=0
DESKTOP_SET=0
CUA_SET=0
SETUP_SET=0
VERBOSE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --include-desktop|--desktop) INCLUDE_DESKTOP=1; DESKTOP_SET=1 ;;
    --no-desktop) INCLUDE_DESKTOP=0; DESKTOP_SET=1 ;;
    --cn) MIRROR=cn; MIRROR_SET=1 ;;
    --global) MIRROR=global; MIRROR_SET=1 ;;
    --mirror) shift; [ $# -gt 0 ] || { echo "--mirror requires auto|cn|global" >&2; exit 2; }; MIRROR="$1"; MIRROR_SET=1 ;;
    --mirror=*) MIRROR="${1#*=}"; MIRROR_SET=1 ;;
    --repo-url) shift; [ $# -gt 0 ] || { echo "--repo-url requires URL" >&2; exit 2; }; REPO_URL="$1" ;;
    --install-dir) shift; [ $# -gt 0 ] || { echo "--install-dir requires path" >&2; exit 2; }; INSTALL_DIR="$1" ;;
    --home) shift; [ $# -gt 0 ] || { echo "--home requires path" >&2; exit 2; }; DEAPTH_HOME="$1" ;;
    --node-version) shift; NODE_VERSION="$1" ;;
    --use-system-node) USE_SYSTEM_NODE=1 ;;
    --skip-computer-use|--no-cua) SKIP_CUA=1; CUA_SET=1 ;;
    --include-computer-use) SKIP_CUA=0; CUA_SET=1 ;;
    --no-setup) RUN_SETUP=0; SETUP_SET=1 ;;
    --no-path) ADD_PATH=0 ;;
    --no-pull) NO_PULL=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    --verbose|-v) VERBOSE=1 ;;
    --help|-h)
      cat <<'EOF'
Deapth installer for macOS / Linux / WSL — guided, self-contained

Usage: sh scripts/install.sh [options]

Interactive (default in a terminal):
  Shows a short wizard to choose install location, mirror, desktop build,
  cua-driver (Computer Use) and model provider setup.

Options:
  --include-desktop, --desktop  Build and install Deapth Desktop locally (no Developer ID needed)
  --no-desktop                  Skip desktop build
  --cn                          Use China mirrors (npm/Node/Electron/electron-builder via npmmirror)
  --global                      Force official npm registry and nodejs.org
  --mirror <auto|cn|global>     Mirror mode (default: auto)
  --home <dir>                  DEAPTH_HOME (default ~/.deapth)
  --install-dir <dir>           Source checkout (default $DEAPTH_HOME/app)
  --repo-url <url>              Override git repository URL
  --node-version <ver>          Bundled Node.js version (default 26.12.1)
  --use-system-node             Use system Node >= 24 instead of downloading bundled Node
  --skip-computer-use, --no-cua Do not install cua-driver (Computer Use)
  --include-computer-use        Install cua-driver without prompting
  --no-setup                    Skip the interactive provider/model setup at the end
  --no-path                     Do not modify shell rc PATH settings
  --no-pull                     Skip git pull for an existing checkout
  -y, --yes                     Accept all wizard defaults without prompting
  --non-interactive             Disable prompts (CI / automation)
  -v, --verbose                 Stream build/download output instead of capturing to log
  -h, --help                    Show this help

Environment: DEAPTH_HOME, DEAPTH_REPO_URL, DEAPTH_INSTALL_DIR, DEAPTH_MIRROR, DEAPTH_INCLUDE_DESKTOP=1,
  DEAPTH_NODE_VERSION, DEAPTH_PNPM_VERSION, DEAPTH_USE_SYSTEM_NODE=1, DEAPTH_SKIP_COMPUTER_USE=1,
  DEAPTH_REPO_ROOT, DEAPTH_NPM_REGISTRY, DEAPTH_NODE_MIRROR, ELECTRON_MIRROR,
  ELECTRON_BUILDER_BINARIES_MIRROR, DEAPTH_CUA_DRIVER_URL, DEAPTH_GITHUB_MIRROR.
EOF
      exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

case "$MIRROR" in auto|cn|global) ;; *) echo "invalid --mirror: $MIRROR (use auto|cn|global)" >&2; exit 2 ;; esac
if [ "$ASSUME_YES" = "1" ] || [ "$NON_INTERACTIVE" = "1" ]; then RUN_SETUP=0; fi

# ── presentation ───────────────────────────────────────────────────────────
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_DIM=$(printf '\033[2m'); C_BOLD=$(printf '\033[1m'); C_CYAN=$(printf '\033[36m'); C_GREEN=$(printf '\033[32m'); C_YELLOW=$(printf '\033[33m'); C_RED=$(printf '\033[31m'); C_MAG=$(printf '\033[35m'); C_NC=$(printf '\033[0m')
else
  C_DIM=''; C_BOLD=''; C_CYAN=''; C_GREEN=''; C_YELLOW=''; C_RED=''; C_MAG=''; C_NC=''
fi
STEP_N=0; STEPS_TOTAL=7; STAGE_START="" ; LOG=""
log_append() { [ -n "$LOG" ] && printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$1" >> "$LOG" 2>/dev/null || true; }
say() { printf '%s\n' "${C_CYAN}→${C_NC} $1"; log_append "$1"; }
ok() { printf '%s\n' "${C_GREEN}✓${C_NC} $1"; log_append "OK $1"; }
warn() { printf '%s\n' "${C_YELLOW}!${C_NC} $1" >&2; log_append "WARN $1"; }
fail() {
  printf '\n%s\n\n' "${C_RED}✗ ${1}${C_NC}" >&2
  if [ -n "$LOG" ] && [ -f "$LOG" ]; then
    printf '%s\n' "${C_DIM}Last log lines ($LOG):${C_NC}" >&2
    tail -n 20 "$LOG" | sed 's/^/  /' >&2 || true
    printf '%s\n' "${C_DIM}Full install log: $LOG${C_NC}" >&2
  fi
  exit 1
}
banner() {
  printf '\n'
  printf '%s\n' "${C_MAG} ██████╗ ███████╗ █████╗ ██████╗ ████████╗██╗  ██╗${C_NC}"
  printf '%s\n' "${C_MAG} ██╔══██╗██╔════╝██╔══██╗██╔══██╗╚══██╔══╝██║  ██║${C_NC}"
  printf '%s\n' "${C_MAG} ██║  ██║█████╗  ███████║██████╔╝   ██║   ███████║${C_NC}"
  printf '%s\n' "${C_MAG} ██║  ██║██╔══╝  ██╔══██║██╔═══╝    ██║   ██╔══██║${C_NC}"
  printf '%s\n' "${C_MAG} ██████╔╝███████╗██║  ██║██║        ██║   ██║  ██║${C_NC}"
  printf '%s\n' "${C_MAG} ╚═════╝ ╚══════╝╚═╝  ╚═╝╚═╝        ╚═╝   ╚═╝  ╚═╝${C_NC}"
  printf '  %s\n' "${C_BOLD}Local-first self-improve AI agent${C_NC}"
  printf '  %s\n\n' "${C_DIM}The more human craft, the more intelligence you get · installer${C_NC}"
}
step() {
  STEP_N=$((STEP_N + 1))
  STAGE_START=$(date +%s)
  printf '\n%s\n' "${C_BOLD}[$STEP_N/$STEPS_TOTAL]${C_NC} ${C_BOLD}$1${C_NC}"
  log_append "== [$STEP_N/$STEPS_TOTAL] $1"
}
step_done() {
  local end=$(date +%s); local d=$((end - STAGE_START))
  ok "$1 ${C_DIM}(${d}s)${C_NC}"
}
run_logged() { # desc cmd...
  local desc="$1"; shift
  log_append "+ $*"
  local tmp="$RUNTIME_DIR/.step-out.$$"
  local rc=0
  if [ "$VERBOSE" = "1" ]; then
    "$@" > "$tmp" 2>&1 || rc=$?
    cat "$tmp" >> "$LOG"; cat "$tmp"
    rm -f "$tmp"
    if [ "$rc" -ne 0 ]; then fail "$desc failed (exit $rc)"; fi
    return 0
  fi
  ( "$@" > "$tmp" 2>&1 ) &
  local pid=$!
  local spin='|/-\\'; local i=0
  if [ -t 1 ]; then
    while kill -0 "$pid" 2>/dev/null; do
      i=$(( (i + 1) % 4 ))
      ch=$(printf '%s' "$spin" | cut -c$((i + 1)))
      printf '\r  %s%s %s…%s' "${C_DIM}" "$ch" "$desc" "${C_NC}"
      sleep 0.2
    done
    printf '\r%*s\r' 60 ''
  fi
  wait "$pid" || rc=$?
  cat "$tmp" >> "$LOG" 2>/dev/null || true
  rm -f "$tmp"
  if [ "$rc" -ne 0 ]; then fail "$desc failed (exit $rc)"; fi
}
has_tty() { if exec 3<>/dev/tty 2>/dev/null; then exec 3>&-; exec 3<&-; return 0; else return 1; fi; }
ask() { # prompt default  → prints answer
  local prompt="$1" def="${2:-}" ans=""
  printf '%s' "$prompt" >/dev/tty
  IFS= read -r ans < /dev/tty || ans=""
  [ -n "$ans" ] && printf '%s' "$ans" || printf '%s' "$def"
}
ask_yn() { # prompt default(y|n) → returns 0 yes,1 no
  local prompt="$1" def="${2:-n}" ans=""
  local hint="[y/N]"; [ "$def" = "y" ] && hint="[Y/n]"
  ans=$(ask "$prompt $hint: " "")
  ans=$(printf '%s' "$ans" | tr '[:upper:]' '[:lower:]')
  [ -z "$ans" ] && ans="$def"
  case "$ans" in y|yes|1|true) return 0 ;; *) return 1 ;; esac
}

# ── banner + interactive wizard ────────────────────────────────────────────
banner
OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
ARCH_NAME="$(uname -m 2>/dev/null || echo unknown)"
INTERACTIVE=0
if [ "$NON_INTERACTIVE" = "0" ] && [ "$ASSUME_YES" = "0" ] && has_tty; then INTERACTIVE=1; fi
printf '%s\n' "${C_DIM}Detected:${C_NC} ${OS_NAME} ${ARCH_NAME} · shell ${SHELL:-/bin/sh} · HOME ${HOME}"
printf '%s\n' "${C_DIM}Defaults are safe — press Enter to accept, or type your choice.${C_NC}"

if [ "$INTERACTIVE" = "1" ]; then
  printf '\n%s\n' "${C_BOLD}Quick setup${C_NC} ${C_DIM}(answer a few questions; Esc/Ctrl+C cancels)${C_NC}"
  new_home=$(ask "  Install location (DEAPTH_HOME) [${DEAPTH_HOME}]: " "$DEAPTH_HOME")
  DEAPTH_HOME="${new_home%/}"
  if [ "$MIRROR_SET" = "0" ]; then
    printf '\n  %s\n' "Download mirrors:"
    printf '    %s  Auto — keep existing npm/Electron config, Node from nodejs.org\n' "1)"
    printf '    %s  China — npmmirror for npm / Node / Electron / electron-builder\n' "2)"
    printf '    %s  Global — official npm registry + nodejs.org\n' "3)"
    m=$(ask "  Choose mirror [1-3] [1]: " "1")
    case "$m" in 2|cn|china) MIRROR=cn ;; 3|global) MIRROR=global ;; *) MIRROR=auto ;; esac
  fi
  if [ "$DESKTOP_SET" = "0" ]; then
    def_desk="n"
    if [ "$OS_NAME" = "Darwin" ]; then def_desk="y"; elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then def_desk="y"; fi
    printf '\n  %s\n' "Deapth Desktop (Electron GUI) can be built locally — no Developer ID/signing cert needed."
    if ask_yn "  Build & install Deapth Desktop locally now?" "$def_desk"; then INCLUDE_DESKTOP=1; else INCLUDE_DESKTOP=0; fi
  fi
  if [ "$CUA_SET" = "0" ]; then
    printf '\n  %s\n' "cua-driver adds background Computer Use (screenshots, mouse, keyboard without stealing focus)."
    if ask_yn "  Install optional cua-driver (Computer Use)?" "y"; then SKIP_CUA=0; else SKIP_CUA=1; fi
  fi
  if [ "$SETUP_SET" = "0" ]; then
    printf '\n  %s\n' "After install we can open the provider wizard (DeepSeek / OpenAI / OpenRouter / custom) and store your API key in .env."
    if ask_yn "  Configure model provider & API key now?" "y"; then RUN_SETUP=1; else RUN_SETUP=0; fi
  fi
  printf '\n%s\n' "${C_BOLD}Plan${C_NC}"
  printf '  %s %s\n' "Install to:   " "$DEAPTH_HOME (source: ${INSTALL_DIR:-$DEAPTH_HOME/app})"
  printf '  %s %s\n' "Mirrors:      " "$MIRROR"
  printf '  %s %s\n' "Desktop:      " "$([ "$INCLUDE_DESKTOP" = "1" ] && echo 'build locally' || echo 'skip (build later: sh scripts/build-desktop.sh)')"
  printf '  %s %s\n' "cua-driver:   " "$([ "$SKIP_CUA" = "1" ] && echo 'skip' || echo 'install')"
  printf '  %s %s\n' "Provider:     " "$([ "$RUN_SETUP" = "1" ] && echo 'configure interactively at the end' || echo 'configure later: deapth setup')"
  if ! ask_yn "  Proceed with installation?" "y"; then printf 'Cancelled.\n'; exit 0; fi
else
  if [ "$ASSUME_YES" = "0" ] && [ "$NON_INTERACTIVE" = "0" ]; then
    printf '%s\n' "${C_DIM}No TTY detected — running non-interactive with defaults.${C_NC}"
  fi
fi

DEAPTH_HOME="${DEAPTH_HOME%/}"
INSTALL_DIR="${INSTALL_DIR:-$DEAPTH_HOME/app}"
RUNTIME_DIR="$DEAPTH_HOME/runtime"
NODE_DIR="$RUNTIME_DIR/node"
PNPM_DIR="$RUNTIME_DIR/pnpm"
RUNTIME_BIN="$RUNTIME_DIR/bin"
DEAPTH_BIN_DIR="$DEAPTH_HOME/bin"
mkdir -p "$DEAPTH_HOME/logs" "$RUNTIME_DIR" "$DEAPTH_BIN_DIR" "$RUNTIME_BIN"
LOG="$DEAPTH_HOME/logs/install.log"
: > "$LOG"
log_append "Deapth installer started $(date -u +%Y-%m-%dT%H:%M:%SZ) OS=$OS_NAME ARCH=$ARCH_NAME MIRROR=$MIRROR DESKTOP=$INCLUDE_DESKTOP SKIP_CUA=$SKIP_CUA"

# total steps (base 7 + optional)
[ "$SKIP_CUA" = "0" ] && STEPS_TOTAL=$((STEPS_TOTAL + 1))
[ "$INCLUDE_DESKTOP" = "1" ] && STEPS_TOTAL=$((STEPS_TOTAL + 1))
[ "$RUN_SETUP" = "1" ] && STEPS_TOTAL=$((STEPS_TOTAL + 1))

# ── mirrors ────────────────────────────────────────────────────────────────
NODE_BASE_DEFAULT='https://nodejs.org/dist'
case "$MIRROR" in
  cn)
    export npm_config_registry="${DEAPTH_NPM_REGISTRY:-https://registry.npmmirror.com}"
    export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
    export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"
    NODE_BASE_DEFAULT='https://npmmirror.com/mirrors/node' ;;
  global)
    export npm_config_registry="${DEAPTH_NPM_REGISTRY:-https://registry.npmjs.org}"
    NODE_BASE_DEFAULT='https://nodejs.org/dist' ;;
  auto) : ;;
esac
NODE_BASE="${DEAPTH_NODE_MIRROR:-$NODE_BASE_DEFAULT}"

fetch() { # url output
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 20 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$2" "$1"
  else
    return 1
  fi
}

# ── 1. prerequisites ───────────────────────────────────────────────────────
step "Checking prerequisites"
command -v git >/dev/null 2>&1 || fail "git not found — install git (macOS: xcode-select --install / brew install git; Debian/Ubuntu: sudo apt install git)"
if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then fail "curl or wget is required for downloading Node.js"; fi
ok "git $(git --version | awk '{print $3}')"
ok "download tool: $(command -v curl >/dev/null 2>&1 && echo curl || echo wget)"
AVAIL_KB=$(df -Pk "$DEAPTH_HOME" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -gt 0 ] 2>/dev/null; then
  AVAIL_MB=$((AVAIL_KB / 1024))
  if [ "$AVAIL_MB" -lt 600 ]; then warn "Low disk space (~${AVAIL_MB} MB free); Deapth + Node + desktop build may need ~1.5 GB"; else ok "disk space: ~${AVAIL_MB} MB free"; fi
fi
step_done "Prerequisites ready"

# ── 2. bundled Node ────────────────────────────────────────────────────────
step "Preparing Node.js runtime"
NODE_EXE=""; BUNDLED_NODE=1
if [ -x "$NODE_DIR/bin/node" ] && [ "$("$NODE_DIR/bin/node" -v 2>/dev/null || true)" = "v$NODE_VERSION" ]; then
  NODE_EXE="$NODE_DIR/bin/node"; BUNDLED_NODE=1
  ok "Using existing bundled Node v$NODE_VERSION"
elif [ "$USE_SYSTEM_NODE" = "1" ]; then
  command -v node >/dev/null 2>&1 || fail "--use-system-node set but node not found"
  NODE_EXE="$(command -v node)"; BUNDLED_NODE=0
  MAJOR=$("$NODE_EXE" -p 'process.versions.node.split(".")[0]')
  [ "$MAJOR" -ge 24 ] || fail "System Node $("$NODE_EXE" -v) is too old; Deapth requires >= 24"
  ok "Using system Node $("$NODE_EXE" -v)"
else
  case "$OS_NAME" in Darwin) NODE_OS="darwin"; NODE_EXT="tar.gz" ;; Linux) NODE_OS="linux"; NODE_EXT="tar.xz" ;; *) fail "Unsupported OS for bundled Node: $OS_NAME" ;; esac
  case "$ARCH_NAME" in arm64|aarch64) NODE_ARCH="arm64" ;; x86_64|amd64) NODE_ARCH="x64" ;; *) fail "Unsupported CPU architecture: $ARCH_NAME" ;; esac
  NODE_FILE="node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH.$NODE_EXT"
  NODE_URL="$NODE_BASE/v$NODE_VERSION/$NODE_FILE"
  TMP="$RUNTIME_DIR/.node-tmp.$$"
  rm -rf "$TMP"; mkdir -p "$TMP"
  say "Downloading bundled Node.js v$NODE_VERSION ($NODE_OS-$NODE_ARCH)"
  say "${C_DIM}$NODE_URL${C_NC}"
  fetch "$NODE_URL" "$TMP/$NODE_FILE" >> "$LOG" 2>&1 || fail "Node download failed. Retry with --cn (npmmirror) or set DEAPTH_NODE_MIRROR to a reachable mirror."
  if fetch "$NODE_BASE/v$NODE_VERSION/SHASUMS256.txt" "$TMP/SHASUMS256.txt" >/dev/null 2>&1; then
    EXPECTED=$(awk -v f="$NODE_FILE" '$2==f {print $1}' "$TMP/SHASUMS256.txt" | head -1)
    if [ -n "$EXPECTED" ]; then
      if command -v sha256sum >/dev/null 2>&1; then ACTUAL=$(sha256sum "$TMP/$NODE_FILE" | awk '{print $1}')
      elif command -v shasum >/dev/null 2>&1; then ACTUAL=$(shasum -a 256 "$TMP/$NODE_FILE" | awk '{print $1}')
      else ACTUAL=""; fi
      if [ -n "$ACTUAL" ] && [ "$ACTUAL" != "$EXPECTED" ]; then rm -rf "$TMP"; fail "Node checksum mismatch (expected $EXPECTED, got $ACTUAL)"; fi
      [ -n "$ACTUAL" ] && ok "SHA256 verified"
    fi
  fi
  tar -xf "$TMP/$NODE_FILE" -C "$TMP" >> "$LOG" 2>&1 || { rm -rf "$TMP"; fail "Node archive extract failed (need tar with xz support)"; }
  TOP="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -1)"
  [ -n "$TOP" ] || { rm -rf "$TMP"; fail "unexpected Node archive layout"; }
  rm -rf "$NODE_DIR"; mv "$TOP" "$NODE_DIR"; rm -rf "$TMP"
  chmod +x "$NODE_DIR/bin/node" 2>/dev/null || true
  [ -x "$NODE_DIR/bin/node" ] || fail "bundled Node executable missing: $NODE_DIR/bin/node"
  NODE_EXE="$NODE_DIR/bin/node"; BUNDLED_NODE=1
  printf '%s\n' "$NODE_VERSION" > "$NODE_DIR/.version"
  ok "Bundled Node $("$NODE_EXE" -v) → $NODE_DIR"
fi
if [ "$BUNDLED_NODE" = "1" ]; then export PATH="$NODE_DIR/bin:$PATH"; else export PATH="$(dirname "$NODE_EXE"):$PATH"; fi
step_done "Node.js ready"

# ── 3. private pnpm ────────────────────────────────────────────────────────
step "Preparing pnpm runtime"
if [ -x "$RUNTIME_BIN/pnpm" ] && [ "$("$RUNTIME_BIN/pnpm" --version 2>/dev/null || true)" = "$PNPM_VERSION" ]; then
  ok "Using existing private pnpm v$PNPM_VERSION"
else
  rm -rf "$PNPM_DIR"; mkdir -p "$PNPM_DIR"
  NPM_CLI=""
  if [ "$BUNDLED_NODE" = "1" ] && [ -f "$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js" ]; then NPM_CLI="$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js"; fi
  say "Installing private pnpm v$PNPM_VERSION"
  if [ -n "$NPM_CLI" ]; then
    if [ -n "${npm_config_registry:-}" ]; then run_logged "pnpm install" "$NODE_EXE" "$NPM_CLI" install --prefix "$PNPM_DIR" "pnpm@$PNPM_VERSION" --no-audit --no-fund --registry "$npm_config_registry"
    else run_logged "pnpm install" "$NODE_EXE" "$NPM_CLI" install --prefix "$PNPM_DIR" "pnpm@$PNPM_VERSION" --no-audit --no-fund; fi
  else
    NPM_BIN="$(command -v npm 2>/dev/null || true)"; [ -n "$NPM_BIN" ] || fail "npm not found to install pnpm"
    if [ -n "${npm_config_registry:-}" ]; then run_logged "pnpm install" "$NPM_BIN" install --prefix "$PNPM_DIR" "pnpm@$PNPM_VERSION" --no-audit --no-fund --registry "$npm_config_registry"
    else run_logged "pnpm install" "$NPM_BIN" install --prefix "$PNPM_DIR" "pnpm@$PNPM_VERSION" --no-audit --no-fund; fi
  fi
  PNPM_JS="$(find "$PNPM_DIR" -type f -path '*/pnpm/bin/pnpm.cjs' 2>/dev/null | head -1)"
  [ -n "$PNPM_JS" ] || fail "pnpm.cjs not found after install"
  cat > "$RUNTIME_BIN/pnpm" <<EOF
#!/bin/sh
exec "$NODE_EXE" "$PNPM_JS" "\$@"
EOF
  chmod +x "$RUNTIME_BIN/pnpm"
  ok "Private pnpm $("$RUNTIME_BIN/pnpm" --version) → $RUNTIME_BIN/pnpm"
fi
export PATH="$RUNTIME_BIN:$PATH"
step_done "pnpm ready"

# ── 4. source checkout ─────────────────────────────────────────────────────
step "Fetching Deapth source"
ROOT="${DEAPTH_REPO_ROOT:-}"
if [ -z "$ROOT" ] && [ -f "./scripts/serve-gateway.mjs" ]; then ROOT="$(pwd)"; fi
if [ -z "$ROOT" ] && [ -f "$0" ] 2>/dev/null; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)"
  if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../scripts/serve-gateway.mjs" ]; then ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"; fi
fi
if [ -z "$ROOT" ]; then
  if [ ! -d "$INSTALL_DIR/.git" ]; then
    say "Cloning $REPO_URL → $INSTALL_DIR"
    mkdir -p "$(dirname "$INSTALL_DIR")"
    run_logged "git clone" git clone "$REPO_URL" "$INSTALL_DIR" || fail "git clone failed. Check network or set DEAPTH_REPO_URL / --repo-url (mirror or proxy)."
  fi
  ROOT="$INSTALL_DIR"
  if [ "$NO_PULL" != "1" ] && [ -d "$ROOT/.git" ]; then
    say "Updating checkout (git pull --ff-only)"
    run_logged "git pull" git -C "$ROOT" pull --ff-only || warn "git pull failed or detached; continuing with current files"
  fi
fi
[ -n "$ROOT" ] && [ -f "$ROOT/package.json" ] || fail "Not an Deapth checkout. Run from repo or pass --repo-url / DEAPTH_REPO_ROOT."
cd "$ROOT"
ok "Source: $ROOT"
step_done "Source ready"

# ── 5. install dependencies ────────────────────────────────────────────────
step "Installing dependencies"
run_logged "pnpm install" pnpm install --frozen-lockfile || run_logged "pnpm install" pnpm install || fail "pnpm install failed"
step_done "Dependencies installed"

# ── 6. build ───────────────────────────────────────────────────────────────
step "Building Deapth (CLI · TUI · gateway)"
run_logged "pnpm build" pnpm build || fail "pnpm build failed"
step_done "Build complete"

# ── 7. initialize home + commands ──────────────────────────────────────────
step "Initializing Deapth home and global commands"
run_logged "deapth install" "$NODE_EXE" apps/deapth-cli/bin/deapth.mjs install || fail "deapth install failed"
mkdir -p "$HOME/.local/bin" 2>/dev/null || true
if [ -x "$DEAPTH_BIN_DIR/deapth" ]; then
  ln -sfn "$DEAPTH_BIN_DIR/deapth" "$HOME/.local/bin/deapth" 2>/dev/null || warn "could not link ~/.local/bin/deapth"
else
  mkdir -p "$DEAPTH_BIN_DIR"
  cat > "$DEAPTH_BIN_DIR/deapth" <<EOF
#!/bin/sh
exec "$NODE_EXE" "$ROOT/apps/deapth-cli/bin/deapth.mjs" "\$@"
EOF
  chmod +x "$DEAPTH_BIN_DIR/deapth"
  ln -sfn "$DEAPTH_BIN_DIR/deapth" "$HOME/.local/bin/deapth" 2>/dev/null || true
fi
ok "Global command: $DEAPTH_BIN_DIR/deapth → $HOME/.local/bin/deapth"
step_done "Home initialized"

# ── optional: cua-driver ───────────────────────────────────────────────────
CUA_STATUS="skipped"
if [ "$SKIP_CUA" = "0" ]; then
  step "Installing cua-driver (Computer Use)"
  if DEAPTH_HOME="$DEAPTH_HOME" sh "$ROOT/scripts/install-cua-driver.sh" >> "$LOG" 2>&1; then
    CUA_STATUS="installed"; ok "cua-driver installed → $DEAPTH_HOME/runtime/cua-driver"
  else
    CUA_STATUS="failed"; warn "cua-driver install failed (optional). Retry later: sh scripts/install-cua-driver.sh (log: $LOG)"
  fi
  step_done "cua-driver step finished"
else
  mkdir -p "$DEAPTH_HOME/runtime"
  printf '{"skipped":true,"updated_at":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DEAPTH_HOME/runtime/cua-driver-preference.json"
  printf '\n%s %s\n' "${C_DIM}↷${C_NC}" "Skipped cua-driver (saved preference; install later: deapth computer-use install)"
fi

# ── optional: desktop ──────────────────────────────────────────────────────
DESKTOP_STATUS="skipped"
if [ "$INCLUDE_DESKTOP" = "1" ]; then
  step "Building Deapth Desktop locally"
  if [ "$MIRROR" != "auto" ]; then
    if DEAPTH_HOME="$DEAPTH_HOME" sh scripts/build-desktop.sh --mirror "$MIRROR" >> "$LOG" 2>&1; then DESKTOP_STATUS="installed"; ok "Deapth Desktop installed (no Developer ID needed)"; else DESKTOP_STATUS="failed"; fail "desktop build failed (see log)"; fi
  else
    if DEAPTH_HOME="$DEAPTH_HOME" sh scripts/build-desktop.sh >> "$LOG" 2>&1; then DESKTOP_STATUS="installed"; ok "Deapth Desktop installed (no Developer ID needed)"; else DESKTOP_STATUS="failed"; fail "desktop build failed (see log)"; fi
  fi
  step_done "Desktop ready"
fi

# ── runtime manifest ───────────────────────────────────────────────────────
DEAPTH_VERSION="$(cd "$ROOT" && "$NODE_EXE" -p "require('./package.json').version" 2>/dev/null || echo unknown)"
cat > "$RUNTIME_DIR/manifest.json" <<EOF
{
  "deapth_home": "$DEAPTH_HOME",
  "source_dir": "$ROOT",
  "deapth_version": "$DEAPTH_VERSION",
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "node": { "version": "$NODE_VERSION", "path": "$NODE_EXE", "bundled": $( [ "$BUNDLED_NODE" = "1" ] && echo true || echo false ) },
  "pnpm": { "version": "$PNPM_VERSION", "path": "$RUNTIME_BIN/pnpm" },
  "cua_driver": "$CUA_STATUS",
  "desktop": "$DESKTOP_STATUS"
}
EOF

# ── shell PATH ─────────────────────────────────────────────────────────────
if [ "$ADD_PATH" = "1" ]; then
  LINE='case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$HOME/.deapth/bin:$PATH" ;; esac'
  MARK='# DEAPTH_CLI_PATH'
  case "${SHELL:-/bin/bash}" in
    zsh) FILES="$HOME/.zshrc $HOME/.zprofile" ;;
    fish)
      mkdir -p "$HOME/.config/fish"
      grep -q 'deapth/bin' "$HOME/.config/fish/config.fish" 2>/dev/null || printf '\n# DEAPTH_CLI_PATH\nfish_add_path "$HOME/.local/bin" "$HOME/.deapth/bin"\n' >> "$HOME/.config/fish/config.fish"
      FILES="" ;;
    *) FILES="$HOME/.bashrc $HOME/.profile $HOME/.bash_profile" ;;
  esac
  for f in $FILES; do
    [ -f "$f" ] || [ "$f" = "$HOME/.zshrc" ] || [ "$f" = "$HOME/.bashrc" ] || continue
    grep -q "$MARK" "$f" 2>/dev/null || printf '\n%s\n%s\n' "$MARK" "$LINE" >> "$f" 2>/dev/null || true
  done
fi

# ── optional: provider setup wizard ────────────────────────────────────────
SETUP_STATUS="skipped"
if [ "$RUN_SETUP" = "1" ] && [ "$INTERACTIVE" = "1" ]; then
  step "Connect a model provider"
  DEAPTH_HOME="$DEAPTH_HOME" "$NODE_EXE" apps/deapth-cli/bin/deapth.mjs setup </dev/tty && SETUP_STATUS="completed" || warn "provider setup skipped (run later: deapth setup)"
  step_done "Provider setup finished"
else
  printf '\n%s %s\n' "${C_DIM}↷${C_NC}" "Provider setup skipped (run later: deapth setup)"
fi

# ── final summary ──────────────────────────────────────────────────────────
printf '\n%s\n' "${C_GREEN}${C_BOLD}✓ Deapth ${DEAPTH_VERSION} installed${C_NC}"
printf '%s\n' "${C_DIM}────────────────────────────────────────────────────────${C_NC}"
printf '  %-10s %s\n' "command" "$DEAPTH_BIN_DIR/deapth  (also ~/.local/bin/deapth)"
printf '  %-10s %s\n' "source" "$ROOT"
printf '  %-10s %s\n' "node" "$("$NODE_EXE" -v) bundled at $NODE_DIR"
printf '  %-10s %s\n' "pnpm" "$PNPM_VERSION at $RUNTIME_BIN/pnpm"
printf '  %-10s %s\n' "cua" "$CUA_STATUS ($DEAPTH_HOME/runtime/cua-driver)"
printf '  %-10s %s\n' "desktop" "$DESKTOP_STATUS"
printf '  %-10s %s\n' "data" "$DEAPTH_HOME (config.yaml, .env, skills, plugins, cron, sessions, workspace...)"
printf '  %-10s %s\n' "log" "$LOG"
printf '%s\n' "${C_DIM}────────────────────────────────────────────────────────${C_NC}"
printf '%s\n' "${C_BOLD}Next steps${C_NC}"
printf '  %s\n' "1. Open a new terminal (or: export PATH=\"\$HOME/.local/bin:\$HOME/.deapth/bin:\$PATH\")"
printf '  %s\n' "2. deapth doctor        # verify runtime & provider"
printf '  %s\n' "3. deapth setup         # configure provider/model/API key (if skipped)"
printf '  %s\n' "4. deapth               # chat in the TUI"
if [ "$DESKTOP_STATUS" = "installed" ]; then printf '  %s\n' "5. deapth-desktop       # launch Deapth Desktop"; else printf '  %s\n' "5. sh scripts/build-desktop.sh   # build Deapth Desktop locally"; fi
printf '\n'
