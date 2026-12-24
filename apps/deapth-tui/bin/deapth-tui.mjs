#!/usr/bin/env node
// deapth TUI entry (run via the node_modules/.bin/deapth-tui symlink after install).
// Compiled output lib/entry.js (tsc -b output) is the top-level script: TTY check → render(App) → gateway connect.
import '../lib/entry.js'
