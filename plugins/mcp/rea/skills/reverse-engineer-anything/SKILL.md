---
name: reverse-engineer-anything
description: Use when reverse engineering native binaries, .NET assemblies, Electron/JS apps, Android APKs, firmware or browser activity with REA MCP tools.
---
# Reverse engineer anything (REA)

When the REA MCP server tools are available (`rea` prefix / REA tool names), use them instead of ad-hoc scripts:

1. **Identify the target first** (file type, architecture, packer/protector, languages present) and pick the matching REA module (static JS/.NET/ELF/PE/DEX/firmware).
2. **Inspect before modifying**: list symbols/strings/imports, extract embedded archives/resources, and verify findings before deeper decompilation.
3. **Native decompilation** (Ghidra/Hopper/IDA) requires your local tool; if REA reports the decompiler missing, explain what to install and fall back to static/disassembly inspection via available tools.
4. **Workload discipline**: REA exposes ~170 tools loaded on demand; discover only the modules needed for this target, and keep large outputs summarized in your own notes.
5. **Crash/core-dump triage**: load the core + binary, extract faulting context (registers/backtrace/modules), map to source or symbols when possible, and list reproduction steps.
6. Never run untrusted binaries on the host if a sandboxed analysis environment is available; ask before executing unknown samples.

Return concrete artifacts (paths, extracted strings, offsets, tool outputs summarized) rather than guessing.
