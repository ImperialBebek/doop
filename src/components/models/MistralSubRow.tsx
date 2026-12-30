import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { AppIcon } from '../ui/brand-mark'
import { BrowserSignInSteps } from './BrowserSignInSteps'
import { SubscriptionRow } from './SubscriptionRow'
import { useBrowserSignIn } from './useBrowserSignIn'
import type { AccountsPage } from './useModelAccounts'

export function MistralSubRow({ page }: { page: AccountsPage }) {
  const t = useT()
  const signIn = useBrowserSignIn(
    page,
    'mistral-sub',
    (redirect) => api.connectMistralSub(redirect),
    () => posthog.capture('model_account_connected', { kind: 'mistral-sub' }),
  )
  const start = () =>
    page.attempt('mistral-sub', async () => {
      const { url, catching } = await api.mistralSubAuthorize()
      signIn.open(url, catching)
      posthog.capture('mistral_sub_connect_started', { flow: catching ? 'loopback' : 'paste' })
    })
  return (
    <SubscriptionRow
      page={page}
      kind="mistral-sub"
      mark={<AppIcon brand="mistral" />}
      name={t('models.mistralSubName')}
      short={t('models.mistralSubShort')}
      detail={page.accountOf('mistral-sub')?.email}
      signedOut={t('models.mistralSubSignedOut')}
      signIn={{ active: signIn.active, start, cancel: signIn.cancel }}
      steps={
        <BrowserSignInSteps
          signIn={signIn}
          busy={page.busy}
          host="localhost:8766"
          example="http://127.0.0.1:8766/callback?code=…"
        />
      }
    />
  )
}
