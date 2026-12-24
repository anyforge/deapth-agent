/** Skill-market tool: search/view/install/update skills from public marketplaces (SkillHub / ModelScope / ClawHub etc.). */
import type { ToolDefinition } from '@deapth/tools'
import type { Context } from '@deapth/cordis'

export function buildSkillMarketTool(ctx: Context): ToolDefinition {
  return {
    name: 'skill_market',
    description: 'Skill marketplace: search, inspect, install and update public SKILL.md skill packages (default sources: SkillHub / ModelScope / ClawHub; configurable). Install only writes files and never executes skill content; supports source:id install, version, multi-skill package selection and source-tracked updates. Use skills_list / skill_view / skill_manage for locally installed skills.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['sources', 'search', 'detail', 'install', 'update'], description: 'Action: sources lists market sources; search searches (requires query; optional source); detail shows details (source+id); install installs (spec or source+id); update updates (names or all)' },
        query: { type: 'string', description: 'Search query for action=search' },
        source: { type: 'string', description: 'Market source id (skillhub | modelscope | clawhub | qwenpaw | skills_sh); comma-separated for search' },
        id: { type: 'string', description: 'Skill id in the marketplace (e.g. slug, @owner/name, owner/slug)' },
        spec: { type: 'string', description: 'source:id form for action=install (e.g. skillhub:my-skill, modelscope:@owner/name, clawhub:owner/slug)' },
        version: { type: 'string', description: 'Optional version for install' },
        skill: { type: 'string', description: 'Select a single skill when a package contains multiple (directory name or frontmatter name)' },
        all: { type: 'boolean', description: 'Install all skills in a multi-skill package, or update all source-tracked skills for action=update' },
        force: { type: 'boolean', description: 'Overwrite existing skills; for update, allow overwriting locally modified SKILL.md' },
        names: { type: 'array', items: { type: 'string', description: 'Installed skill name' }, description: 'Skill names to update for action=update' },
        limit: { type: 'integer', description: 'Search result limit (default 20, max 50)' },
      },
      required: ['action'],
    },
    execute: async (args: { action: string; query?: string; source?: string; id?: string; spec?: string; version?: string; skill?: string; all?: boolean; force?: boolean; names?: string[]; limit?: number }) => {
      try {
        const skills = ctx.skills
        switch (args.action) {
          case 'sources': return JSON.stringify(skills.marketSources())
          case 'search': return JSON.stringify(await skills.marketSearch(String(args.query ?? ''), {
            ...(args.source ? { sources: String(args.source).split(',').map((s) => s.trim()).filter(Boolean) } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          }))
          case 'detail': {
            if (!args.source || !args.id) return JSON.stringify({ error: 'source and id are required for action=detail' })
            const d = await skills.marketDetail(args.source, args.id)
            return JSON.stringify({ ...d, skillMd: d.skillMd ? d.skillMd.slice(0, 4000) : undefined })
          }
          case 'install': {
            const spec = args.spec || (args.source && args.id ? `${args.source}:${args.id}` : '') || args.id || ''
            if (!spec) return JSON.stringify({ error: 'spec or (source + id) is required for action=install' })
            const r = await skills.marketInstall(spec, {
              ...(args.source ? { source: args.source } : {}),
              ...(args.version ? { version: args.version } : {}),
              ...(args.skill ? { skill: args.skill } : {}),
              all: args.all === true,
              force: args.force === true,
            })
            return JSON.stringify(r)
          }
          case 'update': return JSON.stringify(await skills.marketUpdate({
            ...(args.names?.length ? { names: args.names } : {}),
            all: args.all === true,
            force: args.force === true,
          }))
          default: return JSON.stringify({ error: `unknown action: ${args.action}` })
        }
      } catch (e) { return `skill_market(${args.action}) failed: ${e instanceof Error ? e.message : String(e)}` }
    },
  }
}
