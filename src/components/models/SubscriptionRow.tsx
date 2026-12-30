import type { ReactNode } from 'react'
import { useT } from '../../lib/i18n'
import { AvailableRow, FieldError } from '../ConnectionTable'
import { Button } from '../ui/button'
import { AccountRow } from './AccountRow'
import { rowBtn } from './accountStyles'
import type { SignInKind } from './useBrowserSignIn'
import type { AccountsPage } from './useModelAccounts'

/** A plan the person signs in to: offered, connected, or signed out by its provider and signed in again in place. */
export function SubscriptionRow({
  page,
  kind,
  mark,
  name,
  short,
  detail,
  signedOut,
  signIn,
  steps,
}: {
  page: AccountsPage
  kind: SignInKind
  mark: ReactNode
  name: string
  short: string
  /** whose plan, or which one, after the short line */
  detail: string | undefined
  signedOut: string
  signIn: { active: boolean; start: () => Promise<unknown>; cancel: () => void }
  /** what shows under the row while signing in */
  steps: ReactNode
}) {
  const t = useT()
  const account = page.accountOf(kind)
  const error = page.errorFor(kind)
  const start = (label: string, className?: string) => (
    <Button size="sm" className={className} onClick={() => void signIn.start()} disabled={page.busy}>
      {label}
    </Button>
  )
  const cancel = (className?: string) => (
    <Button size="sm" variant="ghost" className={className} onClick={signIn.cancel}>
      {t('common.cancel')}
    </Button>
  )
  if (!account)
    return (
      <AvailableRow
        mark={mark}
        name={name}
        sub={short}
        action={signIn.active ? cancel() : start(t('models.connect'))}
        panel={
          <>
            {signIn.active && steps}
            <FieldError>{error}</FieldError>
          </>
        }
        open={signIn.active || !!error}
      />
    )
  const reconnect = signIn.active ? (
    <>
      {steps}
      {cancel('mt-3')}
    </>
  ) : (
    start(t('models.reconnect'), rowBtn)
  )
  return (
    <AccountRow
      page={page}
      account={account}
      mark={mark}
      name={name}
      sub={
        account.signedOut ? (
          <span className="text-accent-ink">{signedOut}</span>
        ) : detail ? (
          `${short} · ${detail}`
        ) : (
          short
        )
      }
      panel={account.signedOut ? reconnect : undefined}
      error={error}
    />
  )
}
