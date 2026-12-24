# Skills

Skills are directories containing a `SKILL.md` with YAML frontmatter, optionally with scripts, templates and references. They load on demand.

## Layout

```
skills/
├── <skill-name>/SKILL.md
├── <skill-name>/references/...
└── <category>/<skill-name>/SKILL.md
```

`SKILL.md` requires frontmatter with `name` and `description`.

## CLI CRUD

```bash
deapth skills list
deapth skills view <name>
deapth skills create <name> --description "..." --body "..."
deapth skills search <query>
deapth skills uninstall <name>
deapth skills list-files <name>
deapth skills write-file <name> scripts/run.sh "..."
deapth skills remove-file <name> scripts/run.sh
deapth skills manage '<json>'   # create/patch/write_file/remove_file/rename/delete/list_files
```

`skills manage` runs under a file lock, is atomic and rolls back on failure.

## GUI CRUD

**Workbench → Skills**:

- **Upload skill ZIP**:
  - single skill (`SKILL.md` at root or `my-skill/SKILL.md`);
  - multiple flat skills (`skill-a/SKILL.md`, `skill-b/SKILL.md`);
  - category layout (`category/skill/SKILL.md`);
  - optional category for single/flat zips;
  - safe unzip (size/file count/path traversal), frontmatter/name validation;
  - duplicate rejection (inside zip, against installed skills, existing target); atomic write;
- **Online search**:
  - built-in and custom sources with enable/disable; New source reuses a built-in protocol with custom base URL/token env;
  - results grouped by source in a scrollable container;
  - Install into Uncategorized / Existing category / New category; Installed badge via dedupe;
- **Installed**: category card grid, Delete-only.

## Market sources

Built-in: SkillHub, ModelScope, ClawHub (default on), QwenPaw, skills.sh (default off), GitHub (install-only). CLI:

```bash
deapth skills sources
deapth skills search pdf --source skillhub,modelscope
deapth skills install skillhub:pdf
deapth skills info skillhub:pdf
deapth skills update --all
```

## Project-local skills

With `skills.project_discovery: true`, trusted roots in `states/skills-trust.json` are listed under category `project`; manage with `deapth skills trust <path>`.

## Settings

`skills.create_dir`, `skills.auto_load`, `skills.write_approval`, `skills.ledger`, `skills.project_discovery` (startup-time; restart gateway after changes — Workbench shows a **Restart required** banner).
