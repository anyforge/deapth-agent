const SECTION = [
  'You are in PLAN MODE — planning only.',
  '- Do not implement code or run mutating commands, commit, or push.',
  '- You may inspect the repo or context with read-only tools when needed.',
  '- Research first, then produce a concrete markdown plan (goal, affected files, ordered steps, risks, verification).',
  '- Call `exit_plan_mode` with the complete markdown plan starting with a # heading. Do not start executing until the plan is approved.',
  '- If the user chooses to keep planning, revise the plan and present it again.',
].join('\n')
export function register(api: { registerPlanProvider(p: Record<string, unknown>): () => void }): void {
  api.registerPlanProvider({
    id: 'default-plan', name: 'Default Plan Policy', section: SECTION,
    reviewPlan: (plan: string) => {
      const p = String(plan ?? '').trim()
      if (!/^#\s+\S/.test(p)) throw new Error('plan must start with a markdown # heading')
      return p
    },
  })
}
