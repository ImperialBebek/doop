import { useCallback, useEffect, useState } from 'react'
import type { RunnerProvider } from '../../../shared/agentRunner'
import type { ModelAccountKind, ModelAccounts } from '../../../shared/api/modelAccounts'
import { isLocalProvider } from '../../../shared/localAgent'
import type { ModelOption } from '../../../shared/modelMenu'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { useStore } from '../../lib/store'
import { useAgentCatalogs } from './useAgentModels'

/** The person's model accounts, and every change the page makes to them. */
export function useModelAccounts(onChange?: () => void) {
  const t = useT()
  const [view, setView] = useState<ModelAccounts | null>(null)
  const [busy, setBusy] = useState(false)
  /* why the last change failed, and at which account; null: it applies to the whole pane */
  const [failure, setFailure] = useState<{ text: string; at: ModelAccountKind | null } | null>(null)
  const [changes, setChanges] = useState(0)
  const catalogs = useAgentCatalogs(view?.accounts.map((a) => a.kind) ?? [], changes)

  /* Another settings section can change the connected accounts. */
  const version = useStore((state) => state.allowanceVersion)
  const refresh = useCallback(() => {
    api.modelAccounts().then(setView, () => {})
  }, [])
  useEffect(refresh, [refresh, version])

  /** Shows the accounts as a change left them. */
  function settle(next: ModelAccounts) {
    setView(next)
    setChanges((n) => n + 1)
    setFailure(null)
    onChange?.()
    useStore.getState().allowanceChanged()
  }

  /** Runs one request of the page at a time; false when it failed, with the reason shown at its account. */
  async function attempt(at: ModelAccountKind | null, work: () => Promise<void>): Promise<boolean> {
    setBusy(true)
    setFailure(null)
    try {
      await work()
      return true
    } catch (e) {
      const body = (e as { body?: { error?: string } })?.body
      setFailure({ text: body?.error || (e instanceof Error ? e.message : t('models.failedRetry')), at })
      return false
    } finally {
      setBusy(false)
    }
  }

  async function act(at: ModelAccountKind | null, request: () => Promise<ModelAccounts>, done?: () => void) {
    const ok = await attempt(at, async () => {
      settle(await request())
      done?.()
    })
    if (!ok) refresh()
  }

  const accountOf = (kind: ModelAccountKind) => view?.accounts.find((a) => a.kind === kind)
  /* Fall back to the curated menu until the live catalog arrives. */
  const menuFor = (kind: ModelAccountKind): ModelOption[] => {
    const catalog = catalogs[kind]
    return (accountOf(kind) && catalog?.live ? catalog.models : undefined) ?? view?.menus[kind] ?? []
  }

  return {
    view,
    busy,
    paneError: failure && !failure.at ? failure.text : undefined,
    errorFor: (kind: ModelAccountKind) => (failure?.at === kind ? failure.text : undefined),
    failAt: (at: ModelAccountKind, text: string) => setFailure({ text, at }),
    clearError: () => setFailure(null),
    refresh,
    settle,
    attempt,
    act,
    accountOf,
    menuFor,
    /** the line under a connected account's name: what is wrong with its models, else its own */
    subFor(kind: ModelAccountKind, own: string): string {
      const chosen = menuFor(kind).find((m) => m.id === accountOf(kind)?.model)
      return catalogs[kind]?.error ?? (chosen?.vision === false ? t('models.visionNote') : own)
    },
    isDefault: (provider: RunnerProvider) => view?.default === provider,
    pickModel: (kind: ModelAccountKind, model: string) =>
      act(
        kind,
        () => api.setModelAccount(kind, { model }),
        () => posthog.capture('agent_model_changed', { kind, model }),
      ),
    pickEffort: (kind: ModelAccountKind, effort: string) =>
      act(
        kind,
        () => api.setModelAccount(kind, { effort }),
        () => posthog.capture('agent_effort_changed', { kind, effort }),
      ),
    toggle: (kind: ModelAccountKind, enabled: boolean) =>
      act(
        kind,
        () => api.setModelAccount(kind, { enabled }),
        () => posthog.capture('model_account_toggled', { kind, enabled }),
      ),
    remove: (kind: ModelAccountKind) =>
      act(
        kind,
        () => api.disconnectModelAccount(kind),
        () => posthog.capture('model_account_disconnected', { kind }),
      ),
    makeDefault: (provider: RunnerProvider) =>
      act(
        isLocalProvider(provider) ? null : provider,
        () => api.setDefaultRunner(provider),
        () => posthog.capture('agent_default_changed', { provider }),
      ),
  }
}

export type AccountsPage = ReturnType<typeof useModelAccounts>
