import { useEffect, useState } from 'react'
import type { SyncKeyInfo } from '../../../shared/api/sync'
import { api, ApiError, errorMessage } from '../../lib/api'
import { AppIcon } from '../ui/brand-mark'
import { ImportStepFooter, ImportStepHeader } from '../ImportSources'
import { posthog } from '../../lib/posthog'
import { Button } from '../ui/button'
import { AlertIcon, CopyIcon, XIcon } from '../ui/icons'
import { Input } from '../ui/input'
import { Field } from '../ui/field'
import { Note } from '../ui/note'
import { Textarea } from '../ui/textarea'
import { useT } from '../../lib/i18n'
import { cn } from '../../lib/utils'
import { errorNoteCls } from './notes'

/* Design sync: mint write-only snippet keys so an app pushes its live screens
   onto this canvas — the import path for products behind SSO/VPN where the
   server-side importer can't go. */
export function SyncKeysSection({ canvasId, onBack }: { canvasId: string; onBack: () => void }) {
  const t = useT()
  const [keys, setKeys] = useState<SyncKeyInfo[] | null>(null)
  const [name, setAppName] = useState('')
  const [busy, setBusy] = useState(false)
  const [copy, setCopy] = useState<{ id: string; status: 'pending' | 'copied' | 'failed' } | null>(null)
  const [error, setError] = useState<string | null>(null)
  /* keys are owner/member-only (durable access) — link-edit visitors get a
     403 and shouldn't see the section at all */
  const [forbidden, setForbidden] = useState(false)

  useEffect(() => {
    api
      .listSyncKeys(canvasId)
      .then(setKeys)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 403) setForbidden(true)
        setKeys([])
      })
  }, [canvasId])

  /* key in the src query string — the one attribute tag managers never strip */
  const snippetFor = (secret: string) =>
    `<script async src="${location.origin}/doop-sync.js?key=${secret}"></` + `script>`

  async function create() {
    if (busy || !name.trim()) return
    setBusy(true)
    setError(null)
    try {
      const key = await api.createSyncKey(canvasId, name.trim())
      setKeys((k) => [key, ...(k ?? [])])
      setAppName('')
      posthog.capture('sync_key_created')
    } catch (e) {
      setError(errorMessage(e, t('canvas.createKeyFailed')))
    }
    setBusy(false)
  }

  /* off the list at once; a key the server did not revoke still works, so it comes back and says so */
  function revoke(key: SyncKeyInfo) {
    setError(null)
    setKeys((k) => k?.filter((x) => x.id !== key.id) ?? null)
    api.deleteSyncKey(canvasId, key.id).catch((e: unknown) => {
      setKeys((k) => (k?.some((x) => x.id === key.id) ? k : [key, ...(k ?? [])]))
      setError(errorMessage(e, t('canvas.revokeKeyFailed')))
    })
  }

  useEffect(() => {
    if (!copy || copy.status === 'pending') return
    const timer = setTimeout(() => setCopy(null), 1500)
    return () => clearTimeout(timer)
  }, [copy])

  async function copySnippet(key: SyncKeyInfo) {
    const attempt = { id: key.id, status: 'pending' } as const
    setCopy(attempt)
    let status: 'copied' | 'failed'
    try {
      await navigator.clipboard.writeText(snippetFor(key.secret))
      status = 'copied'
    } catch {
      status = 'failed'
    }
    // A permission prompt can outlast a newer click, even on the same snippet.
    setCopy((current) => (current === attempt ? { id: key.id, status } : current))
  }

  const failedId = copy?.status === 'failed' ? copy.id : null

  if (forbidden) {
    return (
      <>
        <ImportStepHeader
          icon={<AppIcon brand="live-app" size={40} />}
          title={t('canvas.syncTitle')}
          lede={t('canvas.syncForbidden')}
        />
        <ImportStepFooter onBack={onBack} />
      </>
    )
  }
  return (
    <>
      <ImportStepHeader
        icon={<AppIcon brand="live-app" size={40} />}
        title={t('canvas.syncTitle')}
        lede={t('canvas.syncLede')}
      />
      {(keys ?? []).map((k) => (
        <div key={k.id} className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-body">
            <b className="font-semibold">{k.name}</b>
            <Note className="mr-auto">
              {k.frames
                ? t('canvas.screens', { count: k.frames })
                : k.lastUsedAt
                  ? t('canvas.synced')
                  : t('canvas.neverSynced')}
            </Note>
            <Button
              variant="bare"
              size="icon-sm"
              className="-mr-1.5 hover:bg-accent-ink/10 hover:text-accent-ink"
              title={t('canvas.revokeKey')}
              aria-label={t('canvas.revokeKey')}
              onClick={() => revoke(k)}
            >
              <XIcon size={14} />
            </Button>
          </div>
          <div className="relative">
            <Textarea
              className="resize-none border-line-soft bg-ink/[0.04] py-2 pl-2.5 pr-24 font-mono text-caption/normal text-ink-faint focus:border-line focus:text-ink focus:ring-0 desktop:text-caption/normal [word-break:break-all]"
              readOnly
              rows={4}
              value={snippetFor(k.secret)}
              onFocus={(e) => e.target.select()}
            />
            <Button
              size="sm"
              className={cn(
                'absolute top-3 right-3.5 w-18 gap-1.5 bg-surface px-1',
                failedId === k.id && 'border-accent-ink/30 bg-accent-ink/10 text-accent-ink',
              )}
              aria-live="polite"
              aria-label={failedId === k.id ? t('canvas.copyFailed') : undefined}
              onClick={() => copySnippet(k)}
            >
              {copy?.id === k.id && copy.status === 'copied' ? (
                t('canvas.copiedBang')
              ) : failedId === k.id ? (
                <>
                  <AlertIcon className="size-3.5" />
                  {t('canvas.copyFailedShort')}
                </>
              ) : (
                <>
                  <CopyIcon className="size-3.5" />
                  {t('common.copy')}
                </>
              )}
            </Button>
          </div>
        </div>
      ))}
      <Field className="mt-4" label={t('canvas.appName')} labelVariant="form" htmlFor="sync-app-name">
        <div className="flex gap-2">
          <Input
            id="sync-app-name"
            variant="well"
            className="min-w-0 flex-1"
            placeholder={t('canvas.appNamePlaceholder')}
            value={name}
            disabled={busy}
            onChange={(e) => setAppName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && create()}
          />
          <Button variant="default" size="sm" disabled={busy || !name.trim()} onClick={create}>
            {t('canvas.createKey')}
          </Button>
        </div>
        {error && <p className={errorNoteCls}>{error}</p>}
      </Field>
      <ol className="mt-3 flex flex-col divide-y divide-line-soft rounded-pill border border-line">
        {[
          [t('canvas.syncStep1Title'), t('canvas.syncStep1Detail')],
          [t('canvas.syncStep2Title'), t('canvas.syncStep2Detail')],
          [t('canvas.syncStep3Title'), t('canvas.syncStep3Detail')],
        ].map(([title, detail], i) => (
          <li key={title} className="flex gap-3.5 px-3.5 py-3">
            <span className="font-mono text-caption leading-relaxed text-ink-faint">0{i + 1}</span>
            <span className="min-w-0">
              <b className="block text-copy font-semibold">{title}</b>
              <span className="text-body text-ink-soft">{detail}</span>
            </span>
          </li>
        ))}
      </ol>
      <ImportStepFooter note={t('canvas.syncNote')} onBack={onBack} />
    </>
  )
}
