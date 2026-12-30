import { useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { ModelKeyKind } from '../../../shared/api/modelAccounts'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { AvailableRow, FieldError } from '../ConnectionTable'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Modal, ModalActions, ModalLede, ModalTitle } from '../ui/modal'
import { AccountRow } from './AccountRow'
import { maInput, rowBtn } from './accountStyles'
import type { AccountsPage } from './useModelAccounts'

interface KeyForm {
  page: AccountsPage
  kind: ModelKeyKind
  placeholder: string
  onClose: () => void
}

/** A provider connected by pasting its API key. The page shows one key form at a time, so it holds `open`. */
export function KeyRow({
  title,
  short,
  mark,
  open,
  onOpen,
  ...form
}: KeyForm & { title: string; short: string; mark: ReactNode; open: boolean; onOpen: () => void }) {
  const t = useT()
  const { page, kind, onClose } = form
  const account = page.accountOf(kind)
  function openForm() {
    page.clearError()
    onOpen()
  }
  function cancel() {
    onClose()
    page.clearError()
  }
  if (!account)
    return (
      <AvailableRow
        mark={mark}
        name={title}
        sub={short}
        action={
          open ? (
            <Button size="sm" variant="ghost" onClick={cancel}>
              {t('common.cancel')}
            </Button>
          ) : (
            <Button size="sm" onClick={openForm} disabled={page.busy}>
              {t('models.connect')}
            </Button>
          )
        }
        panel={<NewKeyForm {...form} />}
        open={open}
      />
    )
  return (
    <>
      <AccountRow
        page={page}
        account={account}
        mark={mark}
        name={title}
        sub={page.subFor(kind, short)}
        menuItems={[{ label: t('models.replaceKey'), onSelect: openForm }]}
        error={open ? undefined : page.errorFor(kind)}
      />
      {open && <ReplaceKeyModal {...form} title={title} />}
    </>
  )
}

function useKeyEntry({ page, kind, onClose }: KeyForm) {
  const [apiKey, setApiKey] = useState('')
  return {
    apiKey,
    type(value: string) {
      setApiKey(value)
      page.clearError()
    },
    canSave: !page.busy && !!apiKey.trim(),
    save: () =>
      page.act(
        kind,
        () => api.connectModelKey(kind, apiKey),
        () => {
          onClose()
          posthog.capture('model_account_connected', { kind })
        },
      ),
  }
}

function KeyInput({
  entry,
  className,
  placeholder,
  errorId,
}: {
  entry: ReturnType<typeof useKeyEntry>
  className: string
  placeholder: string
  /** the message under the field, while there is one */
  errorId: string | undefined
}) {
  const t = useT()
  return (
    <Input
      className={cn(maInput, className)}
      value={entry.apiKey}
      onChange={(e) => entry.type(e.target.value)}
      aria-invalid={!!errorId}
      aria-describedby={errorId}
      placeholder={placeholder}
      type="password"
      aria-label={t('models.apiKeyAria')}
      autoFocus
      spellCheck={false}
    />
  )
}

function NewKeyForm(form: KeyForm) {
  const t = useT()
  const { page, kind, placeholder } = form
  const entry = useKeyEntry(form)
  const error = page.errorFor(kind)
  const errorId = `${kind}-key-error`
  return (
    <>
      <p className="text-label/4.5">{t('models.keyStoredNote')}</p>
      <div className="mt-[10px] flex gap-2 max-md:flex-col">
        <KeyInput entry={entry} className="flex-1" placeholder={placeholder} errorId={error ? errorId : undefined} />
        <Button variant="primary" className={rowBtn} onClick={() => void entry.save()} disabled={!entry.canSave}>
          {page.busy ? t('models.saving') : t('models.saveKey')}
        </Button>
      </div>
      <FieldError id={errorId}>{error}</FieldError>
    </>
  )
}

function ReplaceKeyModal({ title, ...form }: KeyForm & { title: string }) {
  const t = useT()
  const { page, kind, placeholder, onClose } = form
  const entry = useKeyEntry(form)
  const error = page.errorFor(kind)
  const errorId = `${kind}-replace-error`
  return (
    <Modal size="sm" onClose={onClose}>
      <ModalTitle>{t('models.replaceKeyTitle', { name: title })}</ModalTitle>
      <ModalLede>{t('models.keyStoredNote')}</ModalLede>
      <KeyInput entry={entry} className="mt-5 w-full" placeholder={placeholder} errorId={error ? errorId : undefined} />
      <FieldError id={errorId}>{error}</FieldError>
      <ModalActions>
        <Button variant="ghost" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" onClick={() => void entry.save()} disabled={!entry.canSave}>
          {page.busy ? t('models.saving') : t('models.replaceKey')}
        </Button>
      </ModalActions>
    </Modal>
  )
}
