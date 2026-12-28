import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from '../lib/api'
import type { Allowance } from '../../shared/api/agentSettings'
import { posthog } from '../lib/posthog'
import { useStore } from '../lib/store'
import { navigate } from '../lib/navigate'
import { Button } from './ui/button'
import { Pressable } from './ui/pressable'
import { Modal, ModalActions, ModalLede, ModalTitle } from './ui/modal'
import { ACCOUNT_KIND_LABELS } from '../../shared/modelMenu'
import { RUNNER_NAMES, type RunnerProvider } from '../../shared/agentRunner'
import { isCustomProviderKind } from '../../shared/customProvider'
import { isLocalProvider } from '../../shared/localAgent'
import { t as translate, useT, type Translate } from '../lib/i18n'

/**
 * Free-tier metering UI for the resident team: the shared allowance hook,
 * the "n free team tasks left" line, and the wall that appears when they're
 * gone. Server-enforced; this is only the mirror of /api/agent-allowance.
 */

export type { Allowance }

export function useAllowance(): { allowance: Allowance | null; refresh: () => void } {
  const [allowance, setAllowance] = useState<Allowance | null>(null)
  /* re-read whenever a model account is connected or dropped anywhere in the
     app, so every meter on screen agrees without prop-drilling */
  const version = useStore((s) => s.allowanceVersion)
  const refresh = useCallback(() => {
    api.agentAllowance().then(setAllowance, () => {})
  }, [])
  useEffect(refresh, [refresh, version])
  return { allowance, refresh }
}

/** True when this failure is the free tier running out (shows the wall). */
export function isResidentLimit(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403 && err.body.error === 'resident_limit'
}

/** Which of their own accounts the agent runs on, as one line. `name` is
 *  the picked connection's name, which a custom provider's line needs. */
function byoText(allowance: Allowance, t: Translate, provider: RunnerProvider | undefined, name?: string): string {
  const kind = provider ?? allowance.byoKind
  if (kind === 'gemini-cloud') return t('home.meterGeminiCloud')
  if (kind === 'claude-local') return t('home.meterClaudeLocal')
  if (isLocalProvider(kind)) return t('home.meterCliAgent', { agent: RUNNER_NAMES[kind] })
  if (kind === 'chatgpt' || !kind) return t('home.meterChatgpt')
  if (isCustomProviderKind(kind)) {
    const custom = (provider ? name : undefined) ?? allowance.byoName
    return custom ? t('home.meterCustomProvider', { provider: custom }) : t('home.meterCustomProviderUnnamed')
  }
  return t('home.meterProviderKey', { provider: ACCOUNT_KIND_LABELS[kind] })
}

/** The meter as one plain sentence, for a tooltip. A component passes its
 *  own `useT()` translator so the line follows a language switch, and the
 *  composer passes the connection it picked, since that is what its next
 *  task runs on rather than the Settings default. */
export function meterText(
  allowance: Allowance | null,
  t: Translate = translate,
  provider?: RunnerProvider,
  providerName?: string,
): string | null {
  if (!allowance) return null
  if (allowance.byoModel) return byoText(allowance, t, provider, providerName)
  if (allowance.limit <= 0) return t('home.meterNoFreeTier')
  const left = Math.max(0, allowance.limit - allowance.used)
  return left === 0 ? t('home.meterUsedUp') : t('home.meterLeft', { left, count: allowance.limit })
}

export function LimitWall({
  canvasId,
  onClose,
  onOpenConnect,
}: {
  canvasId: string
  onClose: () => void
  onOpenConnect: () => void
}) {
  const { allowance } = useAllowance()
  const t = useT()
  /* "used up" only fits a server that granted free tasks in the first place;
     everywhere else (the default, limit 0) this wall IS the getting-started
     step — while the allowance loads, assume the no-free-tier common case */
  const hadFreeTier = allowance != null && allowance.limit > 0
  useEffect(() => {
    posthog.capture('resident_limit_hit')
  }, [])
  return (
    <Modal size="lg" onClose={onClose}>
      <>
        <ModalTitle>{hadFreeTier ? t('home.wallUsedUpTitle') : t('home.wallConnectTitle')}</ModalTitle>
        <ModalLede>
          {hadFreeTier ? (
            <>
              {t('home.wallUsedUpBefore')} <b>{t('home.wallUsedUpBold')}</b> {t('home.wallUsedUpAfter')}
            </>
          ) : (
            <>
              {t('home.wallConnectBefore')} <b>ChatGPT</b> {t('home.wallConnectAfter')}
            </>
          )}
        </ModalLede>
        {/* the connection itself is an account setting, so this hands off to
            Settings rather than carrying a second copy of the panel */}
        <ModalActions className="justify-start">
          <Button
            variant="primary"
            onClick={() => {
              posthog.capture('resident_limit_connect_clicked')
              /* carry the canvas so Settings can send them straight back */
              navigate(`/settings?pane=agent&from=${encodeURIComponent(`/c/${canvasId}`)}`)
            }}
          >
            {t('home.wallConnectButton')}
          </Button>
        </ModalActions>

        {/* the MCP path is a different mode — an agent you prompt yourself, not
            one that picks up queued tasks — so it hands off instead of inlining
            the setup steps here where they read like a fix for the queued card */}
        <div className="mt-5 border-t border-line pt-4">
          <p className="text-body text-ink-faint">
            {t('home.wallMcp')}{' '}
            <Pressable
              layout="inline"
              focus="ring"
              className="font-medium text-ink underline underline-offset-2"
              onClick={onOpenConnect}
            >
              {t('home.wallMcpLink')}
            </Pressable>
          </p>
        </div>

        <ModalActions>
          <Button onClick={onClose}>{t('common.close')}</Button>
        </ModalActions>
      </>
    </Modal>
  )
}
