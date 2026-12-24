#!/usr/bin/env bash
# deapth-docx Environment Setup — pure JS stack (Node.js + npm).
# Installs the skill's runtime deps (docx, adm-zip) locally in scripts/.
# Optional tools (pandoc, LibreOffice) are detected but not required.
# License: MIT
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; NC='\033[0m'
log()  { echo -e "${GREEN}[OK]${NC}    $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC}  $*"; }
fail() { echo -e "${RED}[FAIL]${NC}  $*"; }

echo "=== deapth-docx setup (Node.js) ==="

# Node.js >= 18 (required)
if command -v node &>/dev/null; then
  ver=$(node --version | tr -d 'v')
  major="${ver%%.*}"
  if [ "$major" -ge 18 ] 2>/dev/null; then
    log "node $(node --version)"
  else
    fail "node $(node --version) found but < 18 required. Install from https://nodejs.org"
    exit 1
  fi
else
  fail "node not found. Install Node.js 18+ from https://nodejs.org"
  exit 1
fi

# npm
if command -v npm &>/dev/null; then log "npm $(npm --version)"; else fail "npm not found"; exit 1; fi

# Install runtime deps into scripts/ (skill-local node_modules)
if [ -f "$SCRIPT_DIR/package.json" ]; then
  (cd "$SCRIPT_DIR" && npm install --no-audit --no-fund 2>/dev/null) \
    && log "runtime deps installed (docx, adm-zip)" \
    || warn "npm install failed — run: (cd '$SCRIPT_DIR' && npm install)"
else
  warn "scripts/package.json missing"
fi

# Optional: pandoc (preview) / soffice (.doc conversion)
command -v pandoc  &>/dev/null && log "pandoc (optional preview)" || warn "pandoc not found (optional)"
command -v soffice &>/dev/null && log "soffice (optional .doc→.docx)" || warn "soffice not found (optional)"

chmod +x "$SCRIPT_DIR"/*.js 2>/dev/null || true
log "setup complete"
