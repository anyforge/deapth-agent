import { Box, stringWidth, Text } from '@deapth/ink'
import { completionGroup } from '../lib/completionGroups.js'
import { useStore } from '@nanostores/react'
import type { ReactNode } from 'react'

import { useGateway } from '../app/gatewayContext.js'
import type { AppOverlaysProps } from '../app/interfaces.js'
import { $overlayState, hasFloatingPanel, patchOverlayState } from '../app/overlayStore.js'
import { $uiSessionId, $uiTheme } from '../app/uiStore.js'
import { NATIVE_MODE } from '../config/env.js'

import { ActiveSessionSwitcher } from './activeSessionSwitcher.js'
import { FloatBox } from './appChrome.js'
import { GradientGlyph, GradientText } from './gradientRule.js'
import { BillingOverlay } from './billingOverlay.js'
import { SecretPrompt, SudoPrompt, VaultCodePrompt, VaultSaveLoginPrompt, VaultUnlockPrompt } from './maskedPrompt.js'
import { ModelPicker } from './modelPicker.js'
import { OverlayHint } from './overlayControls.js'
import { listRowStyle } from './overlayPrimitives.js'
import { PetPicker } from './petPicker.js'
import { PluginsHub } from './pluginsHub.js'
import { ApprovalPrompt, ClarifyPrompt, ConfirmPrompt } from './prompts.js'
import { RewindBrowse } from './rewindBrowse.js'
import { SkillsHub } from './skillsHub.js'
import { SubscriptionOverlay } from './subscriptionOverlay.js'
import { WidgetGrid, type WidgetGridWidget } from './widgetGrid.js'

const COMPLETION_WINDOW = 16

/**
 * A prompt hosted in a single-cell WidgetGrid with the classic 1-cell padding.
 * The inner full-width column restores the horizontal stretch the old plain
 * padded Box gave its child, so rendering is identical; routing through the
 * grid makes the prompt zone a layout-engine surface like the desktop app's
 * pane shell.
 */
function PromptCell({ children, cols, id }: { children: ReactNode; cols: number; id: string }) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <WidgetGrid
        cols={cols}
        columns={1}
        gap={0}
        paddingX={1}
        paddingY={1}
        rowGap={0}
        widgets={[
          {
            children: (
              <Box flexDirection="column" width="100%">
                {children}
              </Box>
            ),
            id
          }
        ]}
      />
    </Box>
  )
}

export function PromptZone({
  cols,
  onApprovalChoice,
  onApprovalTell,
  onClarifyCancel,
  onClarifyQuestionAnswer,
  onSecretSubmit,
  onSudoSubmit,
  onVaultCodeSubmit,
  onVaultSaveLoginSubmit,
  onVaultUnlockSubmit
}: Pick<
  AppOverlaysProps,
  | 'cols'
  | 'onApprovalChoice'
  | 'onApprovalTell'
  | 'onClarifyCancel'
  | 'onClarifyQuestionAnswer'
  | 'onSecretSubmit'
  | 'onSudoSubmit'
  | 'onVaultCodeSubmit'
  | 'onVaultSaveLoginSubmit'
  | 'onVaultUnlockSubmit'
>) {
  const overlay = useStore($overlayState)
  const theme = useStore($uiTheme)

  if (overlay.pluginOverlay) {
    return (
      <PromptCell cols={cols} id={`plugin-${overlay.pluginOverlay.id}`}>
        <Box flexDirection="column">
          {overlay.pluginOverlay.title ? <Text bold color={theme.color.accent}>{overlay.pluginOverlay.title}</Text> : null}
          {overlay.pluginOverlay.lines.map((line, i) => <Text key={i} wrap="truncate-end">{line || ' '}</Text>)}
          <Text color={theme.color.muted}>Esc close</Text>
        </Box>
      </PromptCell>
    )
  }

  if (overlay.approval) {
    return (
      <PromptCell cols={cols} id="approval">
        <ApprovalPrompt
          cols={cols}
          onChoice={onApprovalChoice}
          onTell={onApprovalTell}
          req={overlay.approval}
          t={theme}
        />
      </PromptCell>
    )
  }

  if (overlay.billing) {
    const current = overlay.billing

    const onPatch = (next: Partial<typeof current>) =>
      patchOverlayState(prev => (prev.billing ? { ...prev, billing: { ...prev.billing, ...next } } : prev))

    const onClose = () => patchOverlayState({ billing: null })

    return (
      <PromptCell cols={cols} id="billing">
        <BillingOverlay onClose={onClose} onPatch={onPatch} overlay={current} t={theme} />
      </PromptCell>
    )
  }

  if (overlay.subscription) {
    const current = overlay.subscription

    const onPatch = (next: Partial<typeof current>) =>
      patchOverlayState(prev =>
        prev.subscription ? { ...prev, subscription: { ...prev.subscription, ...next } } : prev
      )

    const onClose = () => patchOverlayState({ subscription: null })

    return (
      <PromptCell cols={cols} id="subscription">
        <SubscriptionOverlay onClose={onClose} onPatch={onPatch} overlay={current} t={theme} />
      </PromptCell>
    )
  }

  if (overlay.rewind) {
    const req = overlay.rewind
    const close = () => patchOverlayState({ rewind: null })

    const closeThen =
      <A,>(fn: (arg: A) => void) =>
      (arg: A) => {
        close()
        fn(arg)
      }

    return (
      <Box flexDirection="column" flexShrink={0} paddingX={1}>
        <RewindBrowse
          cols={cols}
          native={NATIVE_MODE}
          onBack={close}
          onClose={close}
          onEdit={closeThen(req.onEdit)}
          onFork={closeThen(req.onFork)}
          onPaste={closeThen(req.onPaste)}
          onType={closeThen(req.onType)}
          req={req}
          t={theme}
        />
      </Box>
    )
  }

  if (overlay.confirm) {
    const req = overlay.confirm

    const onConfirm = () => {
      patchOverlayState({ confirm: null })
      req.onConfirm()
    }

    const onCancel = () => patchOverlayState({ confirm: null })

    return (
      <PromptCell cols={cols} id="confirm">
        <ConfirmPrompt onCancel={onCancel} onConfirm={onConfirm} req={req} t={theme} />
      </PromptCell>
    )
  }

  if (overlay.clarify) {
    return (
      <PromptCell cols={cols} id="clarify">
        <ClarifyPrompt
          cols={cols}
          onCancel={onClarifyCancel}
          onQuestionAnswer={onClarifyQuestionAnswer}
          req={overlay.clarify}
          t={theme}
        />
      </PromptCell>
    )
  }

  if (overlay.sudo) {
    return (
      <PromptCell cols={cols} id="sudo">
        <SudoPrompt cols={cols} onSubmit={onSudoSubmit} t={theme} />
      </PromptCell>
    )
  }

  if (overlay.secret) {
    return (
      <PromptCell cols={cols} id="secret">
        <SecretPrompt
          cols={cols}
          envVar={overlay.secret.envVar}
          onSubmit={onSecretSubmit}
          prompt={overlay.secret.prompt}
          t={theme}
        />
      </PromptCell>
    )
  }

  if (overlay.vaultUnlock) {
    return (
      <PromptCell cols={cols} id="vault-unlock">
        <VaultUnlockPrompt
          cols={cols}
          displayName={overlay.vaultUnlock.displayName}
          onSubmit={onVaultUnlockSubmit}
          t={theme}
        />
      </PromptCell>
    )
  }

  if (overlay.vaultSaveLogin) {
    return (
      <PromptCell cols={cols} id="vault-save-login">
        <VaultSaveLoginPrompt
          cols={cols}
          onReady={onVaultSaveLoginSubmit}
          site={overlay.vaultSaveLogin.site}
          t={theme}
        />
      </PromptCell>
    )
  }

  if (overlay.vaultCode) {
    return (
      <PromptCell cols={cols} id="vault-code">
        <VaultCodePrompt
          cols={cols}
          hint={overlay.vaultCode.hint}
          onSubmit={onVaultCodeSubmit}
          site={overlay.vaultCode.site}
          t={theme}
        />
      </PromptCell>
    )
  }

  return null
}

export function FloatingOverlays({
  cols,
  compIdx,
  completions,
  nativeMode = false,
  onActiveSessionSelect,
  onActiveSessionClose,
  onModelSelect,
  onNewLiveSession,
  onNewPromptSession,
  onResumeSelect,
  pagerPageSize
}: Pick<
  AppOverlaysProps,
  | 'cols'
  | 'compIdx'
  | 'completions'
  | 'onActiveSessionSelect'
  | 'onActiveSessionClose'
  | 'onModelSelect'
  | 'onNewLiveSession'
  | 'onNewPromptSession'
  | 'onResumeSelect'
  | 'pagerPageSize'
> & { nativeMode?: boolean }) {
  const { gw } = useGateway()
  const overlay = useStore($overlayState)
  const sid = useStore($uiSessionId)
  const theme = useStore($uiTheme)

  const hasAny = hasFloatingPanel(overlay) || completions.length

  if (!hasAny) {
    return null
  }

  // Fixed viewport centered on compIdx — previously the slice end was
  // compIdx + 8 so the dropdown grew from 8 rows to 16 as the user scrolled
  // down, bouncing the height on every keystroke.
  const viewportSize = Math.min(COMPLETION_WINDOW, completions.length)

  const start = Math.max(0, Math.min(compIdx - Math.floor(COMPLETION_WINDOW / 2), completions.length - viewportSize))

  // Every floating panel is a widget in a single-column grid. Panels keep
  // their intrinsic (content-hugging) widths inside full-width cells today;
  // multi-column tiling on wide terminals is a `columns`/track change here,
  // not a rewrite. `maxWidth` hands each panel its cell budget — with one
  // column it never binds, so rendering is identical to the pre-grid layout.
  const widgets: WidgetGridWidget[] = []

  if (overlay.sessions) {
    widgets.push({
      id: 'sessions',
      render: width => (
        <FloatBox color={theme.color.border}>
          <ActiveSessionSwitcher
            currentSessionId={sid}
            gw={gw}
            maxWidth={width}
            onCancel={() => patchOverlayState({ sessions: false })}
            onClose={onActiveSessionClose}
            onNew={onNewLiveSession}
            onNewPrompt={onNewPromptSession}
            onResume={onResumeSelect}
            onSelect={onActiveSessionSelect}
            t={theme}
          />
        </FloatBox>
      )
    })
  }

  if (overlay.modelPicker) {
    const initialRefresh = typeof overlay.modelPicker === 'object' && overlay.modelPicker.refresh === true

    widgets.push({
      id: 'model-picker',
      render: width => (
        <FloatBox color={theme.color.border}>
          <ModelPicker
            gw={gw}
            initialRefresh={initialRefresh}
            maxWidth={width}
            onCancel={() => patchOverlayState({ modelPicker: false })}
            onSelect={onModelSelect}
            sessionId={sid}
            t={theme}
          />
        </FloatBox>
      )
    })
  }

  if (overlay.petPicker) {
    widgets.push({
      id: 'pet-picker',
      render: width => (
        <FloatBox color={theme.color.border}>
          <PetPicker gw={gw} maxWidth={width} onClose={() => patchOverlayState({ petPicker: false })} t={theme} />
        </FloatBox>
      )
    })
  }

  if (overlay.skillsHub) {
    widgets.push({
      id: 'skills-hub',
      render: width => (
        <FloatBox color={theme.color.border}>
          <SkillsHub gw={gw} maxWidth={width} onClose={() => patchOverlayState({ skillsHub: false })} t={theme} />
        </FloatBox>
      )
    })
  }

  if (overlay.pluginsHub) {
    widgets.push({
      id: 'plugins-hub',
      render: width => (
        <FloatBox color={theme.color.border}>
          <PluginsHub gw={gw} maxWidth={width} onClose={() => patchOverlayState({ pluginsHub: false })} t={theme} />
        </FloatBox>
      )
    })
  }

  const pager = overlay.pager

  if (pager) {
    widgets.push({
      id: 'pager',
      render: () => (
        <FloatBox color={theme.color.border}>
          <Box flexDirection="column" paddingX={1} paddingY={1} width={Math.max(28, cols - 6)}>
            {pager.title && (
              <Box justifyContent="center" marginBottom={1}>
                <Text bold color={theme.color.primary}>
                  {pager.title}
                </Text>
              </Box>
            )}

            {pager.lines.slice(pager.offset, pager.offset + pagerPageSize).map((line, i) => (
              <Text key={i}>{line}</Text>
            ))}

            <Box marginTop={1}>
              <OverlayHint t={theme}>
                {pager.offset + pagerPageSize < pager.lines.length
                  ? `↑↓/jk line · Enter/Space/PgDn page · b/PgUp back · g/G top/bottom · Esc/q close (${Math.min(pager.offset + pagerPageSize, pager.lines.length)}/${pager.lines.length})`
                  : `end · ↑↓/jk · b/PgUp back · g top · Esc/q close (${pager.lines.length} lines)`}
              </OverlayHint>
            </Box>
          </Box>
        </FloatBox>
      )
    })
  }

  if (completions.length) {
    widgets.push({
      id: 'completions',
      render: () => {
        const panelW = Math.max(30, cols - 4)
        const innerW = panelW - 2
        const visible = completions.slice(start, start + viewportSize)
        const nameW = Math.max(...visible.map(item => stringWidth(`${completionGroup(item).icon} ${item.display}`))) + 2
        const groupCounts = new Map<string, number>()
        for (const item of completions) { const g = completionGroup(item); groupCounts.set(g.key, (groupCounts.get(g.key) ?? 0) + 1) }
        const rows: Array<{ kind: 'header'; key: string; title: string } | { kind: 'item'; item: (typeof visible)[number]; idx: number }> = []
        let prevKey = ''
        for (const [i, item] of visible.entries()) {
          const g = completionGroup(item)
          if (g.key !== prevKey) {
            rows.push({ kind: 'header', key: `h:${start}:${g.key}`, title: `${g.icon} ${g.label} · ${groupCounts.get(g.key) ?? 0}` })
            prevKey = g.key
          }
          rows.push({ kind: 'item', item, idx: start + i })
        }
        const topRule = `┏${'━'.repeat(Math.max(0, panelW - 2))}┓`
        const bottomRule = `┗${'━'.repeat(Math.max(0, panelW - 2))}┛`

        return (
          <Box alignSelf="flex-start" flexDirection="column" marginTop={1} width={panelW}>
            {/* Slash panel: all four sides use the same gradient bold lines as the input box/welcome panel. */}
            <GradientText bold text={topRule} theme={theme} />
            <Box flexDirection="column" width={panelW}>
              {rows.map(row => {
                if (row.kind === 'header') {
                  return (
                    <Box flexDirection="row" key={row.key} width={panelW}>
                      <GradientGlyph char="┃" col={0} theme={theme} total={1} />
                      <Box flexDirection="row" height={1} overflow="hidden" width={innerW}>
                        <Text color={theme.color.primary}> {'── '}{row.title}{' ──'}</Text>
                      </Box>
                      <GradientGlyph char="┃" col={0} theme={theme} total={1} />
                    </Box>
                  )
                }
                const item = row.item
                const g = completionGroup(item)
                const active = row.idx === compIdx
                const rowStyle = listRowStyle(theme, active)
                const i = row.idx - start

                return (
                  <Box flexDirection="row" key={`${row.idx}:${item.text}:${item.display}:${item.meta ?? ''}`} width={panelW}>
                    <GradientGlyph char="┃" col={Math.max(0, i)} theme={theme} total={Math.max(1, visible.length - 1)} />
                    <Box
                      backgroundColor={rowStyle.backgroundColor}
                      flexDirection="row"
                      height={1}
                      overflow="hidden"
                      width={innerW}
                    >
                      <Box flexShrink={0} width={nameW}>
                        <Text bold color={active ? rowStyle.color : theme.color.label}>
                          {' '}
                          {g.icon} {item.display}
                        </Text>
                      </Box>
                      {item.meta ? (
                        <Text backgroundColor={rowStyle.backgroundColor} color={active ? rowStyle.color : theme.color.statusFg}>
                          {item.meta}
                        </Text>
                      ) : null}
                    </Box>
                    <GradientGlyph char="┃" col={Math.max(0, i)} theme={theme} total={Math.max(1, visible.length - 1)} />
                  </Box>
                )
              })}
            </Box>
            <GradientText bold text={bottomRule} theme={theme} />
          </Box>
        )
      }
    })
  }

  const grid = <WidgetGrid cols={cols} columns={1} gap={0} paddingX={0} paddingY={0} rowGap={0} widgets={widgets} />

  return nativeMode ? (
    <Box alignItems="flex-start" flexDirection="column" marginBottom={1} width="100%">
      {grid}
    </Box>
  ) : (
    <Box alignItems="flex-start" bottom="100%" flexDirection="column" left={0} position="absolute" right={0}>
      {grid}
    </Box>
  )
}
