#!/usr/bin/env bash
# make.sh — deapth-pdf unified CLI (pure JS: pdf-lib + pdfjs-dist).
# Usage: bash make.sh <command> [options]
#
# Commands:
#   check                  Verify dependencies (node + pdf-lib + pdfjs-dist)
#   fix                    npm install runtime deps
#   run --title T --type TYPE [--content content.json] [--out out.pdf] ...
#   fill --input f.pdf [--out filled.pdf] [--values '{...}'] [--inspect]
#   reformat --input doc.md --title T --type TYPE --out out.pdf
#   demo                   Build a sample PDF
#
# Document types: report proposal resume portfolio academic general minimal
#   stripe diagonal frame editorial magazine darkroom terminal poster

set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="node"

red()    { printf '\033[0;31m%s\033[0m\n' "$*"; }
green()  { printf '\033[0;32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[0;33m%s\033[0m\n' "$*"; }
bold()   { printf '\033[1m%s\033[0m\n' "$*"; }

cmd_check() {
  bold "Checking dependencies..."
  local ok=true
  if command -v node &>/dev/null; then green "  ✓ node $(node --version)"; else red "  ✗ node not found"; ok=false; fi
  if node -e "require('$SCRIPTS/node_modules/pdf-lib')" 2>/dev/null; then green "  ✓ pdf-lib"; else yellow "  ⚠ pdf-lib not installed (run: make.sh fix)"; ok=false; fi
  if node -e "require('$SCRIPTS/node_modules/pdfjs-dist/legacy/build/pdf.js')" 2>/dev/null; then green "  ✓ pdfjs-dist"; else yellow "  ⚠ pdfjs-dist not installed (run: make.sh fix)"; ok=false; fi
  $ok && green "\nAll dependencies satisfied." && exit 0 || { yellow "\nRun: bash make.sh fix"; exit 2; }
}

cmd_fix() {
  bold "Installing runtime deps..."
  (cd "$SCRIPTS" && npm install --no-audit --no-fund) && green "  ✓ pdf-lib + pdfjs-dist installed" || red "  npm install failed"
}

cmd_run() {
  local title="Untitled Document" type="general" author="" date="" subtitle=""
  local accent="" cover_bg="" content_file="" out="output.pdf"
  local workdir; workdir="$(mktemp -d)"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --title) title="$2"; shift 2 ;; --type) type="$2"; shift 2 ;;
      --author) author="$2"; shift 2 ;; --date) date="$2"; shift 2 ;;
      --subtitle) subtitle="$2"; shift 2 ;; --accent) accent="$2"; shift 2 ;;
      --cover-bg) cover_bg="$2"; shift 2 ;; --content) content_file="$2"; shift 2 ;;
      --out) out="$2"; shift 2 ;; *) echo "Unknown option: $1"; exit 1 ;;
    esac
  done

  bold "Building: $title  (type=$type)"
  echo "  Output: $out"

  echo ""; bold "Step 1/4  Generating design tokens..."
  local accent_args=()
  [[ -n "$accent" ]] && accent_args+=(--accent "$accent")
  [[ -n "$cover_bg" ]] && accent_args+=(--cover-bg "$cover_bg")
  $NODE "$SCRIPTS/palette.js" --title "$title" --type "$type" --author "$author" --date "$date" --out "$workdir/tokens.json" "${accent_args[@]:-}"

  echo ""; bold "Step 2/4  Rendering cover..."
  local sub_args=()
  [[ -n "$subtitle" ]] && sub_args+=(--subtitle "$subtitle")
  $NODE "$SCRIPTS/cover.js" --tokens "$workdir/tokens.json" --out "$workdir/cover.pdf" "${sub_args[@]:-}"
  green "  ✓ Cover rendered"

  echo ""; bold "Step 3/4  Rendering body pages..."
  if [[ -z "$content_file" ]]; then
    cat > "$workdir/content.json" <<'JSON'
[
  {"type":"h1","text":"Document Body"},
  {"type":"body","text":"Replace this with your content.json file using --content path/to/content.json"},
  {"type":"body","text":"See the content.json schema in SKILL.md for block types: h1, h2, h3, body, bullet, numbered, callout, table, code, divider, caption, pagebreak, spacer, bibliography, image."}
]
JSON
    content_file="$workdir/content.json"; yellow "  No content file provided — using placeholder body."
  fi
  $NODE "$SCRIPTS/body.js" --tokens "$workdir/tokens.json" --content "$content_file" --out "$workdir/body.pdf"
  green "  ✓ Body rendered"

  echo ""; bold "Step 4/4  Merging and QA..."
  $NODE "$SCRIPTS/merge.js" --cover "$workdir/cover.pdf" --body "$workdir/body.pdf" --out "$out" --title "$title"
  rm -rf "$workdir"
}

cmd_fill() {
  local input="" out="" values="" data_file="" inspect_only=false
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --input) input="$2"; shift 2 ;; --out) out="$2"; shift 2 ;;
      --values) values="$2"; shift 2 ;; --data) data_file="$2"; shift 2 ;;
      --inspect) inspect_only=true; shift ;; *) echo "Unknown option: $1"; exit 1 ;;
    esac
  done
  [[ -z "$input" ]] && { echo "Usage: make.sh fill --input form.pdf [--out filled.pdf] [--values '{...}'] [--inspect]"; exit 1; }

  if $inspect_only || { [[ -z "$out" && -z "$values" && -z "$data_file" ]]; }; then
    $NODE "$SCRIPTS/fill_inspect.js" --input "$input"; return
  fi
  local val_args=()
  [[ -n "$values" ]] && val_args+=(--values "$values")
  [[ -n "$data_file" ]] && val_args+=(--data "$data_file")
  $NODE "$SCRIPTS/fill_write.js" --input "$input" --out "$out" "${val_args[@]:-}"
}

cmd_reformat() {
  local input="" title="Reformatted Document" type="general" author="" date="" out="output.pdf" subtitle=""
  local tmpdir; tmpdir="$(mktemp -d)"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --input) input="$2"; shift 2 ;; --title) title="$2"; shift 2 ;; --type) type="$2"; shift 2 ;;
      --author) author="$2"; shift 2 ;; --date) date="$2"; shift 2 ;; --subtitle) subtitle="$2"; shift 2 ;;
      --out) out="$2"; shift 2 ;; *) echo "Unknown option: $1"; exit 1 ;;
    esac
  done
  [[ -z "$input" ]] && { echo "Usage: make.sh reformat --input source.md --title T --type TYPE --out output.pdf"; exit 1; }

  bold "Parsing: $input"
  $NODE "$SCRIPTS/reformat_parse.js" --input "$input" --out "$tmpdir/content.json"
  green "  ✓ Parsed to content.json"

  local sub_args=()
  [[ -n "$subtitle" ]] && sub_args=(--subtitle "$subtitle")
  cmd_run --title "$title" --type "$type" --author "$author" --date "$date" --content "$tmpdir/content.json" --out "$out" "${sub_args[@]:-}"
  rm -rf "$tmpdir"
}

cmd_demo() {
  local tmpdir; tmpdir="$(mktemp -d)"
  cat > "$tmpdir/content.json" <<'JSON'
[
  {"type":"h1","text":"Executive Summary"},
  {"type":"body","text":"This document was generated by deapth-pdf — a skill for creating visually polished PDFs. Every design decision is rooted in the document type and content."},
  {"type":"callout","text":"Key insight: design tokens flow from palette.js through every renderer, keeping cover and body visually consistent."},
  {"type":"h1","text":"How It Works"},
  {"type":"h2","text":"The Token Pipeline"},
  {"type":"numbered","text":"palette.js generates color tokens, font selection, and the cover pattern"},
  {"type":"numbered","text":"cover.js draws the cover PDF using pdf-lib"},
  {"type":"numbered","text":"body.js builds inner pages from content.json using pdf-lib"},
  {"type":"numbered","text":"merge.js combines cover + body and runs final QA"},
  {"type":"h2","text":"Cover Patterns"},
  {"type":"table","headers":["Pattern","Document type","Visual character"],"rows":[
    ["fullbleed","report, general","Deep background · accent bar"],
    ["split","proposal","Left dark panel · right panel"],
    ["typographic","resume, academic","Oversized display type"],
    ["minimal","minimal","White + single accent bar"],
    ["terminal","terminal","Near-black · monospace"],
    ["poster","poster","White · thick sidebar · oversized title"]
  ]},
  {"type":"pagebreak"},
  {"type":"h1","text":"Design Principles"},
  {"type":"body","text":"The aesthetic system is documented in design/design.md. The core rule: every design decision must be rooted in the document content and purpose."},
  {"type":"callout","text":"A PDF passes the quality bar when a designer would not be embarrassed to hand it to a client."},
  {"type":"pagebreak"},
  {"type":"bibliography","title":"References","items":[
    {"id":"1","text":"Bringhurst, R. (2004). The Elements of Typographic Style (3rd ed.). Hartley & Marks."},
    {"id":"2","text":"Cairo, A. (2016). The Truthful Art: Data, Charts, and Maps for Communication. New Riders."}
  ]}
]
JSON
  cmd_run --title "deapth-pdf demo" --type "report" --author "deapth-pdf skill" --date "$(date '+%B %Y')" --subtitle "A demonstration of the token-based design pipeline" --content "$tmpdir/content.json" --out "demo.pdf"
  rm -rf "$tmpdir"
}

main() {
  [[ $# -lt 1 ]] && {
    bold "deapth-pdf — make.sh (pure JS)"
    echo ""; echo "Commands: check | fix | run | fill | reformat | demo"; exit 0;
  }
  case "$1" in
    check) cmd_check ;; fix) cmd_fix ;; run) shift; cmd_run "$@" ;;
    fill) shift; cmd_fill "$@" ;; reformat) shift; cmd_reformat "$@" ;; demo) cmd_demo ;;
    *) echo "Unknown command: $1"; exit 1 ;;
  esac
}

main "$@"
