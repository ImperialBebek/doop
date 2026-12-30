import { cn } from '@/lib/utils'
import { useT } from '../../lib/i18n'
import { Button } from '../ui/button'
import { Dot } from '../ui/dot'
import { Input } from '../ui/input'
import { maActions, maInput, maSteps, maToggle, maWaiting, rowBtn } from './accountStyles'
import type { BrowserSignIn } from './useBrowserSignIn'

export function WaitingLine({ className, children }: { className?: string; children: string }) {
  return (
    <p className={cn(maWaiting, className)}>
      <Dot className="animate-[arrival-pulse_1.6s_ease-in-out_infinite] bg-brand" /> {children}
    </p>
  )
}

/** What a person does while signed-in elsewhere is awaited: nothing, or paste the address they ended on. */
export function BrowserSignInSteps({
  signIn,
  busy,
  host,
  example,
}: {
  signIn: BrowserSignIn
  busy: boolean
  /** where the provider sends them back to */
  host: string
  example: string
}) {
  const t = useT()
  const reopen = (
    <Button asChild variant="ghost" className={rowBtn}>
      <a href={signIn.url} target="_blank" rel="noreferrer noopener">
        {t('models.reopenSignIn')}
      </a>
    </Button>
  )
  if (signIn.waiting)
    return (
      <>
        <WaitingLine className="mt-0">{t('models.waitingOtherTab')}</WaitingLine>
        <div className={maActions}>
          {reopen}
          <Button variant="bare" size="sm" className={cn(maToggle, 'mt-0 underline')} onClick={signIn.pasteInstead}>
            {t('models.pasteRedirectInstead')}
          </Button>
        </div>
      </>
    )
  return (
    <>
      <ol className={maSteps}>
        <li>{t('models.pasteStep1')}</li>
        <li>
          {t('models.pasteStep2Before')}
          <code>{host}</code>
          {t('models.pasteStep2Middle')}
          <b>{t('models.pasteStep2Bold')}</b>
          {t('models.pasteStep2After')}
        </li>
        <li>{t('models.pasteStep3')}</li>
      </ol>
      <Input
        className={maInput}
        value={signIn.redirect}
        onChange={(e) => signIn.setRedirect(e.target.value)}
        placeholder={example}
        autoFocus
        spellCheck={false}
      />
      <div className={maActions}>
        <Button
          variant="primary"
          className={rowBtn}
          onClick={() => void signIn.finish()}
          disabled={busy || !signIn.redirect.trim()}
        >
          {busy ? t('models.connecting') : t('models.finishConnecting')}
        </Button>
        {reopen}
      </div>
    </>
  )
}
