import type { ModelAccountStatus } from '../../../shared/api/modelAccounts'
import { drawsOnly } from '../../../shared/customProvider'
import { IMAGE_MODELS } from '../../../shared/modelMenu'
import { useT } from '../../lib/i18n'
import { Badge } from '../ui/badge'
import { AppIcon } from '../ui/brand-mark'
import { AccountRow } from './AccountRow'
import type { AccountsPage } from './useModelAccounts'

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return baseUrl
  }
}

/** A provider the person described themselves: a server of their own, or one the menu does not list. */
export function CustomProviderRow({
  page,
  account,
  custom,
  onEdit,
}: {
  page: AccountsPage
  account: ModelAccountStatus
  custom: NonNullable<ModelAccountStatus['custom']>
  onEdit: () => void
}) {
  const t = useT()
  const draws = (custom.imageModels ?? []).flatMap(
    (entry) => IMAGE_MODELS.find((option) => option.id === entry.catalog)?.name ?? [],
  )
  const imageOnly = drawsOnly(custom)
  const host = hostOf(custom.baseUrl)
  /* The saved image model may have disappeared from the catalog. */
  const lede =
    imageOnly && draws.length
      ? t('models.customDraws', { models: draws.join(', ') })
      : draws.length
        ? t('models.customAlsoDraws', { host, models: draws.join(', ') })
        : host
  return (
    <AccountRow
      page={page}
      account={account}
      mark={<AppIcon brand="headless" />}
      name={custom.name}
      sub={imageOnly ? lede : page.subFor(account.kind, lede)}
      tag={imageOnly && <Badge>{t('models.customImagesBadge')}</Badge>}
      imageOnly={imageOnly}
      menuItems={[{ label: t('models.customEdit'), onSelect: onEdit }]}
      error={page.errorFor(account.kind)}
    />
  )
}
