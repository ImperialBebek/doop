import { useState, type FormEvent } from 'react'
import { formatUserCode, normalizeUserCode } from '../../shared/cliConnect'
import { AuthCard, AuthCardText, AuthScreen } from '../components/ui/screen'
import { Button } from '../components/ui/button'
import { Callout } from '../components/ui/callout'
import { Field } from '../components/ui/field'
import { Input } from '../components/ui/input'
import { ApiError, call } from '../lib/api'
import { useT, type PlainMessageKey } from '../lib/i18n'

type Phase =
  | { kind: 'enter'; error?: PlainMessageKey }
  | { kind: 'checking' }
  /** the code names a CLI that is waiting: the person says yes or no to that machine */
  | { kind: 'confirm'; code: string; name: string; error?: PlainMessageKey }
  | { kind: 'deciding'; code: string; name: string }
  | { kind: 'approved'; name: string }
  | { kind: 'denied' }

/** What a refusal from the device routes says to the person, by its status. */
function refusal(error: unknown): PlainMessageKey {
  const status = error instanceof ApiError ? error.status : undefined
  if (status === 404) return 'auth.cliDeviceUnknown'
  if (status === 429) return 'auth.cliDeviceTooMany'
  return 'auth.cliConnectFailed'
}

/* The approval half of `doop login --device` (shared/cliConnect.ts): the person, signed in,
   types the code their terminal shows, sees which machine it is for, and approves or cancels.
   The code is typed, never taken from the link, so a link sent by someone else cannot lead to
   approving their terminal; and the machine is named before anything is approved. */
export function CliDevice({ email }: { email: string }) {
  const t = useT()
  const [typed, setTyped] = useState('')
  const [phase, setPhase] = useState<Phase>({ kind: 'enter' })

  const check = async (event: FormEvent) => {
    event.preventDefault()
    const code = normalizeUserCode(typed)
    if (!code) return setPhase({ kind: 'enter', error: 'auth.cliDeviceUnknown' })
    setPhase({ kind: 'checking' })
    try {
      const { name } = await call('POST /api/cli/device/check', { body: { user_code: code } })
      setPhase({ kind: 'confirm', code, name })
    } catch (error) {
      setPhase({ kind: 'enter', error: refusal(error) })
    }
  }

  const decide = async (code: string, name: string, approve: boolean) => {
    setPhase({ kind: 'deciding', code, name })
    try {
      await call(`POST /api/cli/device/${approve ? 'approve' : 'deny'}`, { body: { user_code: code } })
      setPhase(approve ? { kind: 'approved', name } : { kind: 'denied' })
    } catch (refused) {
      const error = refusal(refused)
      if (error !== 'auth.cliDeviceUnknown') return setPhase({ kind: 'confirm', code, name, error })
      /* the code is no longer waiting (it expired, or was decided elsewhere): back to typing one */
      setTyped('')
      setPhase({ kind: 'enter', error })
    }
  }

  if (phase.kind === 'approved')
    return (
      <AuthScreen>
        <AuthCard title={t('auth.cliDeviceApprovedTitle')}>
          <AuthCardText>{t('auth.cliDeviceApprovedBody', { name: phase.name })}</AuthCardText>
        </AuthCard>
      </AuthScreen>
    )

  if (phase.kind === 'denied')
    return (
      <AuthScreen>
        <AuthCard title={t('auth.cliDeviceDeniedTitle')}>
          <AuthCardText>{t('auth.cliDeviceDeniedBody')}</AuthCardText>
        </AuthCard>
      </AuthScreen>
    )

  if (phase.kind === 'confirm' || phase.kind === 'deciding') {
    const { code, name } = phase
    const busy = phase.kind === 'deciding'
    return (
      <AuthScreen>
        <AuthCard title={t('auth.cliConnectTitle')}>
          <AuthCardText>{t('auth.cliDeviceConfirmBody', { name, email, code: formatUserCode(code) })}</AuthCardText>
          {phase.kind === 'confirm' && phase.error && <Callout tone="error">{t(phase.error)}</Callout>}
          <Button variant="primary" className="mt-1" disabled={busy} onClick={() => void decide(code, name, true)}>
            {busy ? t('auth.connecting') : t('auth.cliConnectAllow')}
          </Button>
          <Button disabled={busy} onClick={() => void decide(code, name, false)}>
            {t('auth.cliDeviceDeny')}
          </Button>
        </AuthCard>
      </AuthScreen>
    )
  }

  return (
    <AuthScreen>
      <AuthCard as="form" title={t('auth.cliConnectTitle')} onSubmit={(event) => void check(event)}>
        <AuthCardText>{t('auth.cliDeviceEnterBody')}</AuthCardText>
        <Field label={t('auth.cliDeviceCodeLabel')} labelVariant="form" htmlFor="cli-device-code">
          <Input
            id="cli-device-code"
            variant="well"
            inputSize="lg"
            className="font-mono tracking-widest uppercase"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            autoFocus
            placeholder="ABCD-EFGH"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </Field>
        {phase.kind === 'enter' && phase.error && <Callout tone="error">{t(phase.error)}</Callout>}
        <Button type="submit" variant="primary" className="mt-1" disabled={phase.kind === 'checking' || !typed.trim()}>
          {phase.kind === 'checking' ? t('auth.connecting') : t('auth.cliDeviceContinue')}
        </Button>
      </AuthCard>
    </AuthScreen>
  )
}
