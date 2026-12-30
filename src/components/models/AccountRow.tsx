import type { ComponentProps } from 'react'
import type { ModelAccountStatus } from '../../../shared/api/modelAccounts'
import { isReasoningEffort, reasoningEffortOptions, type ReasoningEffort } from '../../../shared/modelMenu'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { ConnectionRow, ModelSelect } from '../ConnectionTable'
import type { AccountsPage } from './useModelAccounts'

const EFFORT_LABELS: Record<ReasoningEffort, { name: PlainMessageKey; blurb: PlainMessageKey }> = {
  low: { name: 'models.effortLow', blurb: 'models.effortLowBlurb' },
  medium: { name: 'models.effortMedium', blurb: 'models.effortMediumBlurb' },
  high: { name: 'models.effortHigh', blurb: 'models.effortHighBlurb' },
  xhigh: { name: 'models.effortXhigh', blurb: 'models.effortXhighBlurb' },
}

/** A connected account: its model, its switch and its menu. */
export function AccountRow({
  page,
  account,
  name,
  imageOnly = false,
  ...row
}: {
  page: AccountsPage
  account: ModelAccountStatus
  name: string
  /** draws pictures and never runs the agent: no model to pick, and never the default */
  imageOnly?: boolean
} & Pick<ComponentProps<typeof ConnectionRow>, 'mark' | 'sub' | 'tag' | 'menuItems' | 'panel' | 'error'>) {
  const { kind } = account
  return (
    <ConnectionRow
      {...row}
      name={name}
      state={account.enabled ? 'on' : 'off'}
      isDefault={page.isDefault(kind)}
      busy={page.busy}
      model={imageOnly ? null : <AccountModel page={page} account={account} name={name} />}
      onToggle={(on) => void page.toggle(kind, on)}
      canBeDefault={!imageOnly}
      onMakeDefault={() => void page.makeDefault(kind)}
      onDisconnect={() => void page.remove(kind)}
    />
  )
}

function AccountModel({ page, account, name }: { page: AccountsPage; account: ModelAccountStatus; name: string }) {
  const t = useT()
  const { kind } = account
  const models = page.menuFor(kind)
  /* Effort choices can vary by model within the same account. */
  const supported = models.find((m) => m.id === account.model)?.efforts
  const effortOptions = reasoningEffortOptions(account.effort ?? '', supported)
  return (
    <ModelSelect
      name={name}
      models={models}
      model={account.model}
      onModel={(model) => void page.pickModel(kind, model)}
      {...(account.effort && effortOptions.length
        ? {
            effort: account.effort,
            onEffort: (effort: string) => page.pickEffort(kind, effort),
            efforts: effortOptions.map((e) => {
              /* Keep unknown effort IDs visible for server defaults outside the menu. */
              const labels = isReasoningEffort(e.id) ? EFFORT_LABELS[e.id] : undefined
              return {
                id: e.id,
                name: labels ? t(labels.name) : e.name,
                blurb: labels ? t(labels.blurb) : t('models.effortServerDefault'),
              }
            }),
          }
        : {})}
      disabled={page.busy}
    />
  )
}
