export type ComposerMenu = 'approval' | 'model' | 'reasoning' | null
export interface ModelOption { provider: string; model: string }

export const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export function ComposerMenus(props: {
  menu: ComposerMenu
  approvalMode: string
  reasoning: string
  modelProvider: string
  modelName: string
  modelOptions: ModelOption[]
  onApproval: (m: string) => void
  onReasoning: (r: string) => void
  onModel: (o: ModelOption) => void
}) {
  const { menu, approvalMode, reasoning, modelProvider, modelName, modelOptions, onApproval, onReasoning, onModel } = props
  if (!menu) return null
  const approvals: Array<[string, string]> = [
    ['manual', 'Ask before sensitive actions (manual)'],
    ['smart', 'Smart approval (model-assisted; default)'],
    ['off', 'Off (no approval prompts)'],
  ]
  const levels = [...REASONING_LEVELS]
  return (
    <div className={`composer-menu menu-${menu}`}>
      <div className="menu-title">{menu === 'approval' ? 'Approval mode' : menu === 'reasoning' ? 'Reasoning effort' : 'Model'}</div>
      {menu === 'approval' && approvals.map(([m, desc]) => (
        <button key={m} className={`menu-option ${approvalMode === m ? 'active' : ''}`} onClick={() => onApproval(m)}>
          <span className="menu-check">{approvalMode === m ? '✓' : ''}</span>
          <span className="menu-option-text"><b>{m}</b><small>{desc}</small></span>
        </button>
      ))}
      {menu === 'reasoning' && levels.map(lv => (
        <button key={lv} className={`menu-option ${reasoning === lv ? 'active' : ''}`} onClick={() => onReasoning(lv)}>
          <span className="menu-check">{reasoning === lv ? '✓' : ''}</span>
          <span className="menu-option-text"><b>{lv}</b></span>
        </button>
      ))}
      {menu === 'model' && (modelOptions.length === 0
        ? <div className="menu-empty">No configured providers/models</div>
        : modelOptions.map((opt, oi) => {
            const active = modelProvider === opt.provider && modelName === opt.model
            return (
              <button key={`${opt.provider}:${opt.model}:${oi}`} className={`menu-option ${active ? 'active' : ''}`} onClick={() => onModel(opt)}>
                <span className="menu-check">{active ? '✓' : ''}</span>
                <span className="menu-option-text"><b>{opt.model}</b><small>{opt.provider}</small></span>
              </button>
            )
          }))}
    </div>
  )
}
