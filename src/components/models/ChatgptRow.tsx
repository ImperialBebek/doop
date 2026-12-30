import type { DeviceFlow } from '../../../shared/api/modelAccounts'
import { useT } from '../../lib/i18n'
import { AppIcon } from '../ui/brand-mark'
import { Button } from '../ui/button'
import { CodeBlock } from '../ui/code-block'
import { maActions, maSteps, maToggle, rowBtn } from './accountStyles'
import { BrowserSignInSteps, WaitingLine } from './BrowserSignInSteps'
import { SubscriptionRow } from './SubscriptionRow'
import { useChatgptSignIn } from './useChatgptSignIn'
import type { AccountsPage } from './useModelAccounts'

/** Provider slugs can differ from the product names shown to users. */
const PLAN_NAMES: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  pro_lite: 'Pro Lite',
  team: 'Business',
  business: 'Business',
  team_business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
}

function planName(plan: string): string {
  const slug = plan.trim().toLowerCase()
  return (
    PLAN_NAMES[slug] ??
    slug
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')
  )
}

export function ChatgptRow({ page }: { page: AccountsPage }) {
  const t = useT()
  const signIn = useChatgptSignIn(page)
  const plan = page.accountOf('chatgpt')?.plan
  return (
    <SubscriptionRow
      page={page}
      kind="chatgpt"
      mark={<AppIcon brand="openai" />}
      name={t('models.chatgptName')}
      short={t('models.chatgptShort')}
      detail={plan ? planName(plan) : undefined}
      signedOut={t('models.chatgptSignedOut')}
      signIn={signIn}
      steps={
        signIn.device ? (
          <DeviceSteps device={signIn.device} busy={page.busy} onBrowser={() => void signIn.useBrowser()} />
        ) : (
          <BrowserSignInSteps
            signIn={signIn.browser}
            busy={page.busy}
            host="localhost:1455"
            example="http://localhost:1455/auth/callback?code=…"
          />
        )
      }
    />
  )
}

function DeviceSteps({ device, busy, onBrowser }: { device: DeviceFlow; busy: boolean; onBrowser: () => void }) {
  const t = useT()
  return (
    <>
      <ol className={maSteps}>
        <li>
          {t('models.deviceStep1Before')}
          <b>{t('models.deviceStep1Bold')}</b>
          {t('models.deviceStep1After')}
        </li>
        <li>
          {t('models.deviceStep2Before')}{' '}
          <a href={device.verificationUrl} target="_blank" rel="noreferrer noopener">
            {device.verificationUrl.replace(/^https:\/\//, '')}
          </a>{' '}
          {t('models.deviceStep2After')}
        </li>
      </ol>
      <CodeBlock text={device.userCode} />
      <WaitingLine>{t('models.waitingApproval')}</WaitingLine>
      <div className={maActions}>
        <Button asChild variant="primary" className={rowBtn}>
          <a href={device.verificationUrl} target="_blank" rel="noreferrer noopener">
            {t('models.openVerificationPage')}
          </a>
        </Button>
      </div>
      <Button variant="bare" size="sm" className={maToggle} onClick={onBrowser} disabled={busy}>
        {t('models.useBrowserSignIn')}
      </Button>
    </>
  )
}
