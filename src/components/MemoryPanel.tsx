import { useEffect, useState } from 'react'
import type { GuidelineDoc } from '../../shared/types'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { api, noticeFailure } from '../lib/api'
import { timeAgo } from '../lib/time'
import { Switch } from './ui/switch'
import { TrashIcon } from './ui/icons'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { PanelBody } from './ui/panel'
import { ListHint, ListItem, ListMeta, ListRow, ListSection, ListSummary, ListTitle } from './ui/list'
import { MarkdownBlock, Modal, ModalActions, ModalLede, ModalSpacer, ModalTitle } from './ui/modal'
import { ConfirmDialog } from './ui/alert-dialog'
import { getLocale, t as translate, useT } from '@/lib/i18n'

const MAX_GUIDELINE_CHARS = 24_000
const MAX_TITLE_CHARS = 80
/* Timestamp/author line under a modal heading. */
const meta = 'mt-1.5 text-caption text-ink-faint'
const errorText = 'mt-2.5 text-body text-accent-ink'
const modalHead = 'flex flex-wrap items-baseline gap-2.5'

/** Pretty display name: explicit title, else the prettified slug. */
function guideTitle(doc: Pick<GuidelineDoc, 'name' | 'title'>): string {
  return doc.title ?? doc.name.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function summarize(markdown: string): string {
  for (const raw of markdown.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim()
    if (line) return line.length > 90 ? line.slice(0, 87) + '…' : line
  }
  return ''
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/* stable empty list, so a canvas without memory does not re-render the tab on every store update */
const NO_DOCS: readonly GuidelineDoc[] = []

/** Style guides and captured decisions for the canvas. */
export function MemoryPanel() {
  const canvasId = useStore((s) => s.canvas?.id)
  const docs = useStore((s) => s.canvas?.guidelines ?? NO_DOCS)
  const decisions = useStore((s) => s.decisions)
  const captureEnabled = useStore((s) => s.canvas?.decisionCaptureEnabled !== false)
  const [savingCapture, setSavingCapture] = useState(false)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const deleting = decisions.find((d) => d.id === deleteId)
  /* view and comment links read Memory; they do not curate it */
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  /** slug of the open guide, '' = create a new one, null = closed */
  const [openGuide, setOpenGuide] = useState<string | null>(null)
  const t = useT()

  if (!canvasId) return null

  const empty = docs.length === 0 && decisions.length === 0

  return (
    <PanelBody className="flex flex-col py-2">
      {empty && (
        <div className="border-b border-line-soft px-4 py-3.5">
          <p className="text-body font-semibold text-ink">{t('panels.memoryIntro')}</p>
          <ul className="mt-2.5 flex flex-col gap-2 pl-4">
            <li className="text-label leading-normal text-ink-soft">
              <b>{t('panels.memoryRules')}</b> {t('panels.memoryIntroRules')}
            </li>
            <li className="text-label leading-normal text-ink-soft">
              <b>{t('panels.memoryDecisions')}</b> {t('panels.memoryIntroDecisions')}
            </li>
          </ul>
        </div>
      )}

      <ListSection>
        <span>{t('panels.memoryRules')}</span>
        {!readOnly && (
          <Button
            variant="solid"
            size="sm"
            className="flex-none text-caption font-semibold"
            onClick={() => setOpenGuide('')}
          >
            {t('panels.memoryNew')}
          </Button>
        )}
      </ListSection>
      {docs.length === 0 && <ListHint>{t('panels.memoryRulesHint')}</ListHint>}
      {docs.map((d) => (
        <ListRow key={d.name} onClick={() => setOpenGuide(d.name)}>
          <ListTitle>{guideTitle(d)}</ListTitle>
          <ListSummary>{summarize(d.markdown)}</ListSummary>
          <ListMeta>
            {d.updatedBy} · {timeAgo(d.updatedAt)}
          </ListMeta>
        </ListRow>
      ))}

      {(!readOnly || decisions.length > 0) && (
        <>
          <ListSection>
            <span>{t('panels.memoryDecisions')}</span>
          </ListSection>
          {!readOnly && (
            <ListItem className="gap-1">
              <label className="flex items-center justify-between gap-2 text-body font-medium text-ink">
                {t('panels.memoryCapture')}
                <Switch
                  size="sm"
                  checked={captureEnabled}
                  disabled={savingCapture}
                  onCheckedChange={(enabled) => {
                    setSavingCapture(true)
                    void api
                      .setDecisionCapture(canvasId, enabled)
                      .catch(noticeFailure(t('panels.memoryCaptureFailed')))
                      .finally(() => setSavingCapture(false))
                  }}
                />
              </label>
              <ListMeta>{t('panels.memoryCaptureHint')}</ListMeta>
            </ListItem>
          )}
          {decisions.map((d) => (
            <ListItem key={d.id} title={d.summary ? `${d.from}: “${d.text}”` : undefined}>
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 text-body wrap-anywhere text-ink">{d.summary ?? `“${d.text}”`}</span>
                {!readOnly && (
                  <Button
                    variant="bare"
                    size="icon-sm"
                    className="hover:text-accent-ink"
                    title={t('panels.memoryDeleteDecision')}
                    aria-label={t('panels.memoryDeleteDecision')}
                    onClick={() => setDeleteId(d.id)}
                  >
                    <TrashIcon size="rail" />
                  </Button>
                )}
              </div>
              <ListMeta>
                {d.from}
                {d.agentName ? ` → ${d.agentName}` : ''} · {timeAgo(d.at)}
              </ListMeta>
            </ListItem>
          ))}
        </>
      )}

      {deleting && !readOnly && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleteId(null)
          }}
          title={t('panels.memoryDeleteDecisionTitle')}
          description={
            <>
              <span className="mb-2 line-clamp-3 wrap-anywhere">“{deleting.summary ?? deleting.text}”</span>
              {t('panels.memoryDeleteDecisionHint')}
            </>
          }
          confirmLabel={t('panels.memoryDeleteDecision')}
          destructive
          onConfirm={() => {
            void api.deleteDecision(canvasId, deleting.id).catch(noticeFailure(t('panels.memoryDeleteDecisionFailed')))
          }}
        />
      )}

      {openGuide !== null && (
        <GuideModal canvasId={canvasId} name={openGuide || null} onClose={() => setOpenGuide(null)} />
      )}
    </PanelBody>
  )
}

type Mode = 'read' | 'edit' | 'history'

/** One design guide in a modal: read, edit (title + markdown), version
 *  history with restore, delete. name = null opens in create mode. */
function GuideModal({ canvasId, name, onClose }: { canvasId: string; name: string | null; onClose: () => void }) {
  const doc = useStore((s) => s.canvas?.guidelines?.find((d) => d.name === name) ?? null)
  const creating = name === null
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const [mode, setMode] = useState<Mode>('read')
  const [titleDraft, setTitleDraft] = useState('')
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const t = useT()

  async function save(slug: string, markdown: string, title?: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.setGuideline(canvasId, slug, markdown, title)
      if (markdown.trim() && !creating) setMode('read')
      else onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : t('panels.memorySaveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const editing = creating || mode === 'edit'

  return (
    <Modal size="xl" onClose={() => !busy && onClose()}>
      <>
        {editing ? (
          <>
            <ModalTitle className="sr-only">
              {creating ? t('panels.memoryNewRule') : t('panels.memoryEditRule')}
            </ModalTitle>
            <Input
              variant="well"
              inputSize="lg"
              className="font-display font-semibold desktop:text-heading"
              autoFocus={creating}
              placeholder={t('panels.memoryNamePlaceholder')}
              value={titleDraft}
              maxLength={MAX_TITLE_CHARS}
              disabled={busy}
              onChange={(e) => setTitleDraft(e.target.value)}
            />
            <div className={meta}>
              {t('panels.memoryId')} {creating ? slugify(titleDraft) || '…' : doc?.name}
            </div>
            <Textarea
              className="mt-3 min-h-[38dvh] resize-y rounded-card bg-surface px-4 py-3.5 font-mono leading-relaxed focus:ring-0 sm:min-h-[46vh] desktop:text-body"
              autoFocus={!creating}
              placeholder={t('panels.memoryRulePlaceholder')}
              value={draft}
              maxLength={MAX_GUIDELINE_CHARS}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
            />
            {error && <p className={errorText}>{error}</p>}
            <ModalActions className="items-center">
              <span className={meta}>
                {draft.length.toLocaleString(getLocale())} / {MAX_GUIDELINE_CHARS.toLocaleString(getLocale())}
              </span>
              <ModalSpacer />
              <Button variant="ghost" disabled={busy} onClick={() => (creating ? onClose() : setMode('read'))}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={busy || !draft.trim() || (creating && !slugify(titleDraft))}
                onClick={() =>
                  creating
                    ? save(slugify(titleDraft), draft, titleDraft.trim())
                    : save(doc!.name, draft, titleDraft.trim() || undefined)
                }
              >
                {busy ? t('panels.memorySaving') : t('common.save')}
              </Button>
            </ModalActions>
          </>
        ) : !doc ? (
          /* deleted while open (possibly by someone else) */
          <>
            <ModalTitle className="sr-only">{t('panels.memoryRule')}</ModalTitle>
            <ModalLede>{t('panels.memoryGuideGone')}</ModalLede>
            <ModalActions>
              <Button variant="ghost" onClick={onClose}>
                {t('common.close')}
              </Button>
            </ModalActions>
          </>
        ) : mode === 'history' ? (
          <GuideHistory
            canvasId={canvasId}
            doc={doc}
            busy={busy}
            onRestore={(markdown) => save(doc.name, markdown)}
            onBack={() => setMode('read')}
          />
        ) : (
          <>
            <div className={modalHead}>
              <ModalTitle>{guideTitle(doc)}</ModalTitle>
              <Badge tone="outline" className="rounded-full px-2 py-px">
                {doc.name}
              </Badge>
            </div>
            <div className={meta}>
              {t('panels.memoryEditedBy', {
                name: doc.updatedBy,
                date: new Date(doc.updatedAt).toLocaleString(getLocale()),
              })}
            </div>
            <MarkdownBlock>{doc.markdown}</MarkdownBlock>
            {error && <p className={errorText}>{error}</p>}
            <ModalActions>
              {!readOnly && (
                <Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  {t('common.delete')}
                </Button>
              )}
              <ConfirmDialog
                open={confirmDelete}
                onOpenChange={setConfirmDelete}
                title={t('panels.memoryDeleteTitle', { title: guideTitle(doc) })}
                description={t('panels.memoryDeleteDescription')}
                confirmLabel={t('panels.memoryDeleteConfirm')}
                destructive
                onConfirm={() => save(doc.name, '')}
              />
              <ModalSpacer />
              <Button variant="ghost" disabled={busy} onClick={onClose}>
                {t('common.close')}
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setMode('history')}>
                {t('panels.memoryHistory')}
              </Button>
              {!readOnly && (
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    setTitleDraft(guideTitle(doc))
                    setDraft(doc.markdown)
                    setError(null)
                    setMode('edit')
                  }}
                >
                  {t('panels.memoryEdit')}
                </Button>
              )}
            </ModalActions>
          </>
        )}
      </>
    </Modal>
  )
}

function GuideHistory({
  canvasId,
  doc,
  busy,
  onRestore,
  onBack,
}: {
  canvasId: string
  doc: GuidelineDoc
  busy: boolean
  onRestore: (markdown: string) => void
  onBack: () => void
}) {
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const [versions, setVersions] = useState<{ markdown: string; savedAt: number; savedBy: string }[] | null>(null)
  const [previewIdx, setPreviewIdx] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const t = useT()

  useEffect(() => {
    let alive = true
    api
      .guidelineHistory(canvasId, doc.name)
      .then((h) => alive && setVersions(h))
      .catch(
        (e: unknown) =>
          alive &&
          setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : translate('panels.memoryHistoryFailed')),
      )
    return () => {
      alive = false
    }
  }, [canvasId, doc.name])

  const preview = previewIdx !== null ? versions?.[previewIdx] : undefined

  return (
    <>
      <div className={modalHead}>
        <ModalTitle>{t('panels.memoryHistoryTitle', { title: guideTitle(doc) })}</ModalTitle>
      </div>
      {error && <p className={errorText}>{error}</p>}
      {preview ? (
        <>
          <div className={meta}>
            {t(preview.markdown ? 'panels.memorySavedBy' : 'panels.memoryDeletedBy', {
              name: preview.savedBy,
              date: new Date(preview.savedAt).toLocaleString(getLocale()),
            })}
          </div>
          {preview.markdown ? (
            <MarkdownBlock>{preview.markdown}</MarkdownBlock>
          ) : (
            <ModalLede>{t('panels.memoryDeletionVersion')}</ModalLede>
          )}
          <ModalActions>
            <Button variant="ghost" disabled={busy} onClick={() => setPreviewIdx(null)}>
              {t('common.back')}
            </Button>
            <ModalSpacer />
            {!readOnly && (
              <Button
                variant="primary"
                disabled={busy || !preview.markdown || preview.markdown === doc.markdown}
                onClick={() => onRestore(preview.markdown)}
              >
                {busy ? t('panels.memoryRestoring') : t('panels.memoryRestore')}
              </Button>
            )}
          </ModalActions>
        </>
      ) : (
        <>
          <div className="mt-3.5 overflow-hidden rounded-card border border-line bg-surface">
            {versions?.length === 0 && <ModalLede>{t('panels.memoryNoVersions')}</ModalLede>}
            {(versions ?? []).map((v, i) => (
              <ListRow
                key={v.savedAt + v.savedBy}
                className="border-b-0 border-t border-line-soft first:border-t-0"
                onClick={() => setPreviewIdx(i)}
              >
                <ListTitle>
                  {v.markdown === ''
                    ? t('panels.memoryVersionDeleted')
                    : v.markdown === doc.markdown
                      ? t('panels.memoryVersionCurrent')
                      : `v${(versions?.length ?? 0) - i}`}
                </ListTitle>
                <ListSummary>{v.markdown ? summarize(v.markdown) : '—'}</ListSummary>
                <ListMeta>
                  {v.savedBy} · {new Date(v.savedAt).toLocaleString(getLocale())}
                </ListMeta>
              </ListRow>
            ))}
          </div>
          <ModalActions>
            <Button variant="ghost" disabled={busy} onClick={onBack}>
              {t('common.back')}
            </Button>
          </ModalActions>
        </>
      )}
    </>
  )
}
