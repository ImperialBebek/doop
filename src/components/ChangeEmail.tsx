import { useState } from 'react'
import { authClient } from '../lib/auth'
import { posthog } from '../lib/posthog'
import { refusalText } from '../lib/emailChange'
import { useT } from '../lib/i18n'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Field } from './ui/field'
import { Note } from './ui/note'
import { Modal, ModalActions, ModalLede, ModalTitle } from './ui/modal'

/** Settings → Your account: starts a change of sign-in email through
 *  better-auth's `POST /api/auth/change-email`, with the password
 *  server/accounts/emailChange.ts asks for. Nothing changes yet: the first link goes to
 *  `currentEmail`, which must be verified, and the links make the change. */
export function ChangeEmailDialog({
  currentEmail,
  onClose,
  onSent,
}: {
  currentEmail: string
  onClose: () => void
  onSent: () => void
}) {
  const t = useT()
  const [newEmail, setNewEmail] = useState('')
  const [password, setPassword] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function send() {
    setSending(true)
    setError(null)
    const address = newEmail.trim()
    /* $fetch, as the client's changeEmail has no password field. A request
       that never got an answer rejects; it must not leave the dialog stuck. */
    const { error: refused } = await authClient
      .$fetch('/change-email', { method: 'POST', body: { newEmail: address, password } })
      .catch(() => ({ error: { message: '' } }))
    setSending(false)
    /* better-fetch spreads the server's JSON into the error (its code, the
       allowed domains) but types only the message */
    if (refused) return setError(refusalText(t, refused) ?? (refused.message || t('account.emailChangeFailed')))
    posthog.capture('account_email_change_requested')
    onSent()
  }

  return (
    <Modal size="sm" onClose={() => !sending && onClose()}>
      <ModalTitle>{t('account.emailChangeTitle')}</ModalTitle>
      <ModalLede>{t('account.emailChangeLede', { email: currentEmail })}</ModalLede>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <Field className="mt-5" label={t('account.newEmailLabel')} labelVariant="form" htmlFor="change-email-address">
          <Input
            id="change-email-address"
            variant="well"
            type="email"
            autoComplete="email"
            autoFocus
            value={newEmail}
            onChange={(e) => {
              setNewEmail(e.target.value)
              setError(null)
            }}
          />
        </Field>
        <Field
          className="mt-4"
          label={t('account.emailChangePasswordLabel')}
          labelVariant="form"
          htmlFor="change-email-password"
        >
          <Input
            id="change-email-password"
            variant="well"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value)
              setError(null)
            }}
          />
        </Field>
        {error && (
          <Note tone="error" className="mt-3 block">
            {error}
          </Note>
        )}
        <ModalActions>
          <Button type="button" variant="ghost" disabled={sending} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={sending || !newEmail.trim() || !password}>
            {sending ? t('account.emailChangeSending') : t('account.emailChangeSend')}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}
