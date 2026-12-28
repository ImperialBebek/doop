import { useEffect, useState } from 'react'
import { AuthCard, AuthCardText, AuthScreen } from '../components/ui/screen'
import { Button } from '../components/ui/button'
import { Callout } from '../components/ui/callout'
import { ApiError, call } from '../lib/api'
import { useT, type PlainMessageKey } from '../lib/i18n'

/** A failure we describe ourselves (`key`), in the language active when it is shown, or one the
 *  browser described (`text`). */
type Failure = { key: PlainMessageKey } | { text: string }

function failureOf(err: unknown, refused: PlainMessageKey, fallback: PlainMessageKey): Failure {
  if (err instanceof ApiError) return { key: refused }
  return err instanceof Error ? { text: err.message } : { key: fallback }
}

export function OAuthConsent({ email }: { email: string }) {
  const t = useT()
  /* the authorize request, signed by the server, which opened this page with it as its
     query; the server reads the client from it and records the answer against it */
  const oauthQuery = location.search.replace(/^\?/, '')
  const [client, setClient] = useState<{ name: string } | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    call('GET /api/mcp-consent', { query: { oauth_query: oauthQuery }, signal: controller.signal })
      .then(setClient)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(failureOf(err, 'auth.consentExpired', 'auth.consentLoadFailed'))
      })
    return () => controller.abort()
  }, [oauthQuery])

  async function respond(accept: boolean) {
    setBusy(true)
    setError(null)
    try {
      const { redirectURI } = await call('POST /api/mcp-consent', { body: { accept, oauth_query: oauthQuery } })
      location.assign(redirectURI)
    } catch (err) {
      setError(failureOf(err, 'auth.consentFinishFailedRetry', 'auth.consentFinishFailed'))
      setBusy(false)
    }
  }

  return (
    <AuthScreen>
      <AuthCard title={client ? t('auth.consentTitle', { name: client.name }) : t('auth.consentTitleGeneric')}>
        <AuthCardText className="break-all">{t('auth.consentSignedInAs', { email })}</AuthCardText>
        <AuthCardText>{t('auth.consentScope')}</AuthCardText>
        {error && <Callout tone="error">{'key' in error ? t(error.key) : error.text}</Callout>}
        <div className="flex justify-end gap-2">
          <Button disabled={!client || busy} onClick={() => void respond(false)}>
            {t('common.cancel')}
          </Button>
          <Button variant="solid" disabled={!client || busy} onClick={() => void respond(true)}>
            {busy ? t('auth.connecting') : t('auth.connect')}
          </Button>
        </div>
      </AuthCard>
    </AuthScreen>
  )
}
