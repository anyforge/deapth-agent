#!/usr/bin/env bash
# deapth-docx Quick Environment Check (pure JS stack).
# Run BEFORE any deapth-docx operation; use setup.sh for initial install.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATUS="READY"

echo "=== deapth-docx Environment Check ==="
echo ""

# Critical: Node.js >= 18
if ! command -v node &>/dev/null; then
  printf "[FAIL]    %-12s not found (install Node.js 18+)\n" "node"
  STATUS="NOT READY"
else
  ver=$(node --version | tr -d 'v'); major="${ver%%.*}"
  if [ "$major" -ge 18 ] 2>/dev/null; then
    printf "[OK]      %-12s %s\n" "node" "$(node --version)"
  else
    printf "[FAIL]    %-12s %s (requires >= 18)\n" "node" "$(node --version)"
    STATUS="NOT READY"
  fi
fi

# Critical: npm
command -v npm &>/dev/null && printf "[OK]      %-12s %s\n" "npm" "$(npm --version)" || { printf "[FAIL]    %-12s not found\n" "npm"; STATUS="NOT READY"; }

# Runtime deps: docx + adm-zip
if node -e "require('$SCRIPT_DIR/node_modules/docx')" 2>/dev/null; then
  printf "[OK]      %-12s installed\n" "docx"
else
  printf "[FAIL]    %-12s not installed (run: cd scripts && npm install)\n" "docx"
  STATUS="NOT READY"
fi
if node -e "require('$SCRIPT_DIR/node_modules/adm-zip')" 2>/dev/null; then
  printf "[OK]      %-12s installed\n" "adm-zip"
else
  printf "[FAIL]    %-12s not installed (run: cd scripts && npm install)\n" "adm-zip"
  STATUS="NOT READY"
fi

# Optional
command -v pandoc &>/dev/null && printf "[OK]      %-12s (preview)\n" "pandoc" || printf "[WARN]    %-12s not found (preview.js fallback used)\n" "pandoc"
command -v soffice &>/dev/null && printf "[OK]      %-12s (.doc conversion)\n" "soffice" || printf "[WARN]    %-12s not found (.doc conversion unavailable)\n" "soffice"

echo ""
if [ "$STATUS" = "READY" ]; then
  echo "Status: READY"
else
  echo "Status: NOT READY"
  echo "Run: bash scripts/setup.sh"
  exit 1
fi
