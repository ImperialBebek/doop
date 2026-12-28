import { useCallback, useEffect, useRef, useState } from 'react'
import { authClient } from '../lib/auth'
import { api } from '../lib/api'
import type { NotificationSettings } from '../../shared/notifications'
import { AVATAR_ACCEPT, MAX_AVATAR_BYTES, avatarUrl } from '../../shared/avatar'
import { colorFor } from '../../shared/types'
import { posthog } from '../lib/posthog'
import { useT, type PlainMessageKey, type Translate } from '../lib/i18n'
import { Avatar } from './ui/avatar'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Badge } from './ui/badge'
import { Note } from './ui/note'
import { Checkbox } from './ui/checkbox'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from './ui/card'
import { OnboardingSurvey } from './OnboardingSurvey'
import { answerLabelKeys } from '../lib/onboardingOptions'
import type { OnboardingAnswers, OnboardingProfile } from '../../shared/onboarding'
import { DeleteAccountCard } from './DeleteAccount'
import { ChangeEmailDialog } from './ChangeEmail'
import { accountHasPassword } from '../lib/accountPassword'
import { useMe } from '../lib/me'
import {
  landingMessage,
  readEmailChangeLanding,
  withoutEmailChangeLanding,
  type EmailChangeLanding,
} from '../lib/emailChange'

/* settings fields are a fixed column on desktop and full width on a phone */

/* A message kept in state: our own as a key, translated where it renders so a
   language switch reaches it too; the server's as the text it sent. */
type Notice = { key: PlainMessageKey } | { text: string }

function noticeText(t: Translate, notice: Notice): string {
  return 'key' in notice ? t(notice.key) : notice.text
}

/* the line under the email: a change just asked for, or where one of its links landed */
type EmailNote = { sentTo: string } | { landing: EmailChangeLanding }

function EmailChangeNote({ note }: { note: EmailNote }) {
  const t = useT()
  if ('sentTo' in note) return <Note tone="success">{t('account.emailChangeSent', { email: note.sentTo })}</Note>
  const { key, failed } = landingMessage(note.landing)
  return <Note tone={failed ? 'error' : 'success'}>{t(key)}</Note>
}

/** The email row's way to a change, or the line saying why there is none.
 *  `hasPassword` and `available` (the server can mail its links) are null
 *  while they load. */
function EmailChangeOffer({
  hasPassword,
  available,
  verified,
  onOpen,
}: {
  hasPassword: boolean | null
  available: boolean | null
  verified: boolean
  onOpen: () => void
}) {
  const t = useT()
  if (hasPassword === false) return <Note>{t('account.emailFromProvider')}</Note>
  if (hasPassword === null || available === null) return null
  if (!available) return <Note>{t('account.emailChangeNeedsMail')}</Note>
  if (!verified) return <Note>{t('account.emailChangeVerifyFirst')}</Note>
  return (
    <Button size="sm" onClick={onOpen}>
      {t('account.changeEmail')}
    </Button>
  )
}

/** The server's message when it sent one, else our own fallback. */
function errorNotice(message: string | undefined, fallback: PlainMessageKey): Notice {
  return message ? { text: message } : { key: fallback }
}

function OnboardingSettings() {
  const t = useT()
  /* the onboarding questionnaire's answers: shown as a line, redone in the same modal */
  const [onboarding, setOnboarding] = useState<OnboardingProfile | null>()
  const [redoing, setRedoing] = useState(false)
  const surveySession = useRef(0)
  const [onboardingSaved, setOnboardingSaved] = useState(false)
  useEffect(() => {
    let live = true
    api
      .onboarding()
      .then(({ profile }) => live && setOnboarding(profile))
      .catch(console.error)
    return () => {
      live = false
    }
  }, [])
  async function saveOnboarding(answers: OnboardingAnswers) {
    const session = surveySession.current
    const { profile } = await api.saveOnboarding(answers)
    // A dismissed save can finish after the person starts editing again.
    if (session !== surveySession.current) return
    setOnboarding(profile)
    setRedoing(false)
    setOnboardingSaved(true)
  }
  const onboardingLine = onboarding ? answerLabelKeys(onboarding).map((key) => t(key)) : []

  // Only a successful read can distinguish an unanswered survey from a missing response.
  if (onboarding === undefined) return null
  return (
    <>
      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('onboarding.aboutTitle')}</CardTitle>
          <CardDescription>{t('onboarding.aboutDescription')}</CardDescription>
        </CardHeader>
        <CardRow
          label={t('onboarding.aboutRow')}
          action={
            <Button
              size="sm"
              onClick={() => {
                surveySession.current++
                setRedoing(true)
              }}
            >
              {t('onboarding.aboutUpdate')}
            </Button>
          }
        >
          <span className="text-body text-ink-soft">
            {onboardingLine.length ? onboardingLine.join(' · ') : t('onboarding.aboutUnanswered')}
          </span>
          {onboardingSaved && <Note tone="success">{t('onboarding.aboutSaved')}</Note>}
        </CardRow>
      </SettingsCard>
      {redoing && (
        <OnboardingSurvey
          initial={onboarding ?? undefined}
          onDone={saveOnboarding}
          onDismiss={() => setRedoing(false)}
        />
      )}
    </>
  )
}

/** The "Your account" pane of /settings: who you are on a canvas, how you
 *  get back into one, and, last, deleting the account. Mostly better-auth's
 *  own account surface. */
export function AccountSettings() {
  const t = useT()
  const { data: session, refetch: refetchSession } = authClient.useSession()
  const user = session?.user
  const photo = avatarUrl(user?.image)

  /* the photo: bytes go to /api/me/avatar, then the session is re-read so
     every face on the page (the account menu included) turns at once */
  const photoInput = useRef<HTMLInputElement>(null)
  const [savingPhoto, setSavingPhoto] = useState(false)
  const [photoNote, setPhotoNote] = useState<Notice | null>(null)
  const [photoError, setPhotoError] = useState<Notice | null>(null)

  /* null while untouched, so the field tracks the session until you type */
  const [draft, setDraft] = useState<string | null>(null)
  const name = draft ?? user?.name ?? ''
  const dirty = name.trim().length > 0 && name.trim() !== (user?.name ?? '')

  const [savingName, setSavingName] = useState(false)
  const [nameNote, setNameNote] = useState<Notice | null>(null)
  const [nameError, setNameError] = useState<Notice | null>(null)

  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [savingPw, setSavingPw] = useState(false)
  const [pwNote, setPwNote] = useState<Notice | null>(null)
  const [pwError, setPwError] = useState<Notice | null>(null)

  const [verifyNote, setVerifyNote] = useState<Notice | null>(null)

  /* changing the sign-in email takes the password and a verified address
     (server/accounts/emailChange.ts), and a server whose links reach a mailbox (`me`);
     null until listAccounts answers */
  const me = useMe(user?.id)
  const [hasPassword, setHasPassword] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    accountHasPassword().then((has) => live && setHasPassword(has), console.error)
    return () => {
      live = false
    }
  }, [])
  const [changingEmail, setChangingEmail] = useState(false)
  const [emailNote, setEmailNote] = useState<EmailNote | null>(() => {
    const landing = readEmailChangeLanding(location.search)
    return landing && { landing }
  })
  /* once read, the landing leaves the address bar, so a reload does not say it again */
  useEffect(() => {
    if (readEmailChangeLanding(location.search))
      history.replaceState(
        history.state,
        '',
        location.pathname + withoutEmailChangeLanding(location.search) + location.hash,
      )
  }, [])

  /* null until the server has answered — the switch renders inert meanwhile */
  const [notify, setNotify] = useState<NotificationSettings | null>(null)
  const [notifyError, setNotifyError] = useState<Notice | null>(null)
  /* one save at a time: two in flight could land out of order and show the older choice */
  const [savingNotify, setSavingNotify] = useState(false)
  const refreshNotify = useCallback(() => {
    api.notificationSettings().then(setNotify, () => {})
  }, [])
  useEffect(refreshNotify, [refreshNotify])

  async function uploadPhoto(file: File) {
    setPhotoNote(null)
    setPhotoError(null)
    if (file.size > MAX_AVATAR_BYTES) return setPhotoError({ key: 'account.photoTooLarge' })
    setSavingPhoto(true)
    try {
      await api.uploadAvatar(file)
      await refetchSession()
      posthog.capture('account_photo_changed')
      setPhotoNote({ key: 'account.photoSaved' })
    } catch (e) {
      setPhotoError(errorNotice(e instanceof Error ? e.message : undefined, 'account.photoSaveFailed'))
    } finally {
      setSavingPhoto(false)
    }
  }

  async function removePhoto() {
    setPhotoNote(null)
    setPhotoError(null)
    setSavingPhoto(true)
    try {
      await api.removeAvatar()
      await refetchSession()
      posthog.capture('account_photo_removed')
      setPhotoNote({ key: 'account.photoRemoved' })
    } catch (e) {
      setPhotoError(errorNotice(e instanceof Error ? e.message : undefined, 'account.photoSaveFailed'))
    } finally {
      setSavingPhoto(false)
    }
  }

  async function saveName() {
    setSavingName(true)
    setNameNote(null)
    setNameError(null)
    const { error } = await authClient.updateUser({ name: name.trim() })
    setSavingName(false)
    if (error) return setNameError(errorNotice(error.message, 'account.nameSaveFailed'))
    posthog.capture('account_name_changed')
    setDraft(null)
    setNameNote({ key: 'account.nameSaved' })
  }

  async function savePassword() {
    setSavingPw(true)
    setPwNote(null)
    setPwError(null)
    /* revoking is the point: a password change you make because you fear a
       device is compromised is useless if that device stays signed in */
    const { error } = await authClient.changePassword({
      currentPassword: current,
      newPassword: next,
      revokeOtherSessions: true,
    })
    setSavingPw(false)
    if (error) return setPwError(errorNotice(error.message, 'account.passwordChangeFailed'))
    posthog.capture('account_password_changed')
    setCurrent('')
    setNext('')
    setPwNote({ key: 'account.passwordUpdated' })
  }

  async function setCommentEmails(on: boolean) {
    if (!notify || savingNotify) return
    setSavingNotify(true)
    setNotify({ ...notify, commentEmails: on })
    setNotifyError(null)
    try {
      setNotify(await api.setNotificationPrefs({ commentEmails: on }))
      posthog.capture('comment_emails_toggled', { on })
    } catch {
      setNotifyError({ key: 'account.notifySaveFailed' })
      refreshNotify()
    } finally {
      setSavingNotify(false)
    }
  }

  async function resendVerification() {
    if (!user?.email) return
    setVerifyNote(null)
    const { error } = await authClient.sendVerificationEmail({ email: user.email })
    setVerifyNote(
      error ? errorNotice(error.message, 'account.verificationSendFailed') : { key: 'account.verificationSent' },
    )
  }

  return (
    <>
      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('account.profileTitle')}</CardTitle>
          <CardDescription>{t('account.profileDescription')}</CardDescription>
        </CardHeader>

        <CardRow
          label={t('account.photoRow')}
          action={
            <>
              <Button size="sm" disabled={savingPhoto} onClick={() => photoInput.current?.click()}>
                {savingPhoto
                  ? t('account.uploadingPhoto')
                  : photo
                    ? t('account.changePhoto')
                    : t('account.uploadPhoto')}
              </Button>
              {photo && (
                <Button size="sm" variant="ghost" disabled={savingPhoto} onClick={removePhoto}>
                  {t('account.removePhoto')}
                </Button>
              )}
            </>
          }
        >
          <Avatar name={user?.name ?? ''} image={photo} color={colorFor(user?.id ?? '')} size={48} />
          <Input
            ref={photoInput}
            type="file"
            accept={AVATAR_ACCEPT}
            aria-label={t('account.choosePhotoAria')}
            className="hidden"
            onChange={(event) => {
              const [file] = event.currentTarget.files ?? []
              event.currentTarget.value = ''
              if (file) void uploadPhoto(file)
            }}
          />
          {photoError ? (
            <Note tone="error">{noticeText(t, photoError)}</Note>
          ) : photoNote ? (
            <Note tone="success">{noticeText(t, photoNote)}</Note>
          ) : (
            <Note>{t('account.photoHint')}</Note>
          )}
        </CardRow>

        <CardRow
          label={t('account.nameRow')}
          action={
            <Button size="sm" disabled={!dirty || savingName} onClick={saveName}>
              {savingName ? t('account.saving') : t('common.save')}
            </Button>
          }
          control={
            <Input
              value={name}
              onChange={(e) => {
                setDraft(e.target.value)
                setNameNote(null)
                setNameError(null)
              }}
              maxLength={60}
              aria-label={t('account.displayNameAria')}
            />
          }
        >
          {nameError ? (
            <Note tone="error">{noticeText(t, nameError)}</Note>
          ) : nameNote ? (
            <Note tone="success">{noticeText(t, nameNote)}</Note>
          ) : dirty ? (
            <Note>{t('account.nameUnsaved')}</Note>
          ) : null}
        </CardRow>

        <CardRow
          label={t('account.emailRow')}
          action={
            <>
              {!user?.emailVerified && (
                <Button size="sm" onClick={resendVerification}>
                  {t('account.resendVerification')}
                </Button>
              )}
              <EmailChangeOffer
                hasPassword={hasPassword}
                available={me ? me.emailChange === true : null}
                verified={!!user?.emailVerified}
                onOpen={() => setChangingEmail(true)}
              />
            </>
          }
        >
          <span className="min-w-0 font-mono text-body [overflow-wrap:anywhere]">{user?.email}</span>
          {user?.emailVerified ? (
            <Badge tone="success">{t('account.verified')}</Badge>
          ) : (
            <Badge>{t('account.unverified')}</Badge>
          )}
          {verifyNote && <Note tone="success">{noticeText(t, verifyNote)}</Note>}
          {emailNote && <EmailChangeNote note={emailNote} />}
        </CardRow>
        {changingEmail && user && (
          <ChangeEmailDialog
            currentEmail={user.email}
            onClose={() => setChangingEmail(false)}
            onSent={() => {
              setChangingEmail(false)
              setEmailNote({ sentTo: user.email })
            }}
          />
        )}
      </SettingsCard>

      {me && !me.impersonating && <OnboardingSettings key={me.id} />}

      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('account.notificationsTitle')}</CardTitle>
          <CardDescription>{t('account.notificationsDescription')}</CardDescription>
        </CardHeader>
        <CardRow label={t('account.commentEmailsRow')}>
          <label className="relative flex cursor-pointer items-center gap-2.5 text-body text-ink">
            <Checkbox
              checked={notify?.commentEmails ?? true}
              disabled={!notify || !notify.emailConfigured || savingNotify}
              onChange={(e) => void setCommentEmails(e.target.checked)}
              aria-label={t('account.commentEmailsAria')}
            />
            <span>{t('account.commentEmailsLabel')}</span>
          </label>
          {notify && !notify.emailConfigured ? (
            <Note>{t('account.emailNotConfigured')}</Note>
          ) : notifyError ? (
            <Note tone="error">{noticeText(t, notifyError)}</Note>
          ) : null}
        </CardRow>
      </SettingsCard>

      <SettingsCard>
        <CardHeader>
          <CardTitle>{t('account.passwordTitle')}</CardTitle>
          <CardDescription>{t('account.passwordDescription')}</CardDescription>
        </CardHeader>
        <CardRow
          label={t('account.currentPassword')}
          control={
            <Input
              type="password"
              value={current}
              onChange={(e) => {
                setCurrent(e.target.value)
                setPwError(null)
              }}
              autoComplete="current-password"
              aria-label={t('account.currentPassword')}
            />
          }
        />
        <CardRow
          label={t('account.newPassword')}
          action={
            <Button size="sm" disabled={savingPw || !current || next.length < 8} onClick={savePassword}>
              {savingPw ? t('account.updatingPassword') : t('account.updatePassword')}
            </Button>
          }
          control={
            <Input
              type="password"
              value={next}
              onChange={(e) => {
                setNext(e.target.value)
                setPwError(null)
              }}
              autoComplete="new-password"
              aria-label={t('account.newPassword')}
            />
          }
        >
          {pwError ? (
            <Note tone="error">{noticeText(t, pwError)}</Note>
          ) : pwNote ? (
            <Note tone="success">{noticeText(t, pwNote)}</Note>
          ) : (
            <Note>{t('account.passwordMinLength')}</Note>
          )}
        </CardRow>
      </SettingsCard>

      <DeleteAccountCard />
    </>
  )
}
