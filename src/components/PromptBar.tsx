import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { pickedSelectors, useStore, type ComposerSend } from '../lib/store'
import type { Allowance } from '../../shared/api/agentSettings'
import { api } from '../lib/api'
import { posthog } from '../lib/posthog'
import { formatMegabytes } from '../lib/planFeatures'
import { PRO_UPLOAD_BYTES } from '../../shared/billing'
import { uploadImageFrames } from '../lib/frameClipboard'
import { arrivedDeliverable } from '../lib/composerFlight'
import { isResidentLimit, meterText, useAllowance } from './TeamAllowance'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { Note } from './ui/note'
import { Tooltip } from './ui/tooltip'
import { DoopMark } from './Logo'
import { ArrowUpIcon, AttachmentIcon, BookOpenIcon, FrameIcon, XIcon } from './ui/icons'
import { ModelPicker } from './ModelPicker'
import { navigate } from '../lib/navigate'
import { useSkillMenu } from './SkillMenu'
import { currentRunnerPick, useRunnerPick } from '../lib/runnerPick'
import { resolveRunnerPick } from '../../shared/agentRunner'
import { AGENT_ROLES, DEFAULT_ROLE_ID, mentionedRoles } from '../../shared/agents'
import { LayerKindIcon } from './LayerKindIcon'
import { findLayer, layerName, layerTreeOf } from '../lib/layers'
import type { CardScope, CardTarget } from '../../shared/types'
import { exceedsCardTargetLimit, MAX_CARD_TARGETS, scopeFromTargets } from '../../shared/cardScope'
import { lastStep } from '../../shared/elementPath'
import type { LayerKind } from '../lib/layers'
import { t as translate, useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/**
 * The canvas's front door to the resident team: the prompt composer
 * docked to the bottom of the Agents tab. It queues a board card without
 * anyone having to discover the board first; the tasks it starts show up in
 * the list above it.
 *
 * Screenshots and images attach via the paperclip (or a paste into the
 * field); on send they land on the canvas as reference frames and the card
 * carries their ids so the agent looks at them before designing.
 */

const MAX_ATTACHMENTS = 4
/** the scope chip's label is cut here so a long text node never eats the row */
const MAX_SCOPE_LABEL = 24
/** Bottom padding for the scrolling list right above the composer: the scope
 *  chip's row (34px: its 10px top padding and the 24px chip) floats over the
 *  end of that list, and 12px more keeps the last line off the chip's edge. */
export const SCOPE_ROW_CLEARANCE = 'pb-[46px]'
/** the field grows with the draft up to this many lines, then scrolls */
const MAX_COMPOSER_LINES = 6
/** a ⌘/ older than this is ignored by a composer that mounts later */
const FOCUS_REQUEST_TTL_MS = 2000

interface ScopeChip {
  scope: CardScope
  /** what the chip reads: an element's "aside.rail", a frame's name */
  label: string
  kind: LayerKind | 'frame'
}

function clip(text: string): string {
  return text.length > MAX_SCOPE_LABEL ? `${text.slice(0, MAX_SCOPE_LABEL - 1).trimEnd()}…` : text
}

/** How long after a submit a newly created frame still gets the camera. */
const FLY_WINDOW_MS = 3 * 60_000

let cancelPendingFlight: (() => void) | null = null

/**
 * After a submit, the first frame that wasn't on the canvas before gets a
 * camera flight — the deliverable must stream in on-screen, never somewhere
 * off-canvas the user has to go find. A store subscription rather than an
 * effect: the composer lives in a panel tab, and switching tabs (or closing
 * the panel) while the agent works must not cancel the flight. Leaving the
 * canvas does: another canvas's frames are all "new" to this watch, and a
 * flight there would land on something unrelated. A newer submit replaces
 * an older watch. A component's main is not the deliverable: the watch
 * keeps waiting past it rather than pulling the person onto the Components
 * page.
 */
function flyToNextFrame(canvasId: string, extraKnown: string[]) {
  cancelPendingFlight?.()
  const known = new Set([...(useStore.getState().canvas?.frames ?? []).map((f) => f.id), ...extraKnown])
  const unsubscribe = useStore.subscribe((s) => {
    /* null while a canvas loads — only a different canvas ends the watch */
    if (!s.canvas) return
    if (s.canvas.id !== canvasId) return stop()
    const arrived = arrivedDeliverable(s.canvas, known)
    if (!arrived) return
    stop()
    s.requestFlyTo(arrived.id)
  })
  const timer = window.setTimeout(stop, FLY_WINDOW_MS)
  function stop() {
    unsubscribe()
    window.clearTimeout(timer)
    if (cancelPendingFlight === stop) cancelPendingFlight = null
  }
  cancelPendingFlight = stop
}

/** How long the "on it" confirmation stays up after a send. */
const SENT_NOTE_MS = 5000

function setSend(send: ComposerSend | null) {
  useStore.getState().setComposerSend(send)
}

/**
 * The send itself, detached from the component: the composer unmounts with
 * its tab, and a send that fails after the user switched away must still
 * report back when the tab returns. Progress and outcome go to the store;
 * the draft is cleared only once the card is queued, so a failure leaves
 * the text in place for a retry.
 */
async function sendPrompt(args: {
  canvasId: string
  text: string
  files: File[]
  scope: CardScope | undefined
  allowance: Allowance | null
}): Promise<void> {
  const { canvasId, text, files, scope, allowance } = args
  const store = useStore.getState()
  if (store.composerSend?.status === 'busy') return
  /* Check before uploading files when the allowance looks exhausted. Text alone
     can go straight to the server, which can recognise work already in progress
     even when the last free task was just spent. */
  if (files.length && allowance && !allowance.byoModel && allowance.used >= allowance.limit) {
    setSend({ canvasId, status: 'busy' })
    const fresh = await api.agentAllowance().catch(() => null)
    setSend(null)
    if (fresh && !fresh.byoModel && fresh.used >= fresh.limit) {
      store.setLimitWall(true)
      return
    }
  }
  setSend({ canvasId, status: 'busy' })
  try {
    /* attachments first: each becomes a reference frame on the canvas, and
       the card carries the frame ids so the agent views them before
       designing. Known-ids include them so the camera saves its flight for
       the agent's deliverable, not the user's own screenshots. */
    const refFrames = await uploadImageFrames(canvasId, files, { fallbackName: 'Attached image' })
    /* the composer's pick rides on the card, so the task runs on what the
       picker beside the send button shows */
    const runner = currentRunnerPick()
    /* "@copy tighten the hero" goes to the Copywriter, "@copy @a11y …" to
       both in that order; no mention is Doop's */
    const mentioned = mentionedRoles(text, store.canvas?.team ?? AGENT_ROLES).map((role) => role.id)
    const card = await api.addCard(
      canvasId,
      text,
      mentioned.length > 0 ? mentioned : [DEFAULT_ROLE_ID],
      refFrames.map((f) => f.id),
      scope,
      runner,
    )
    if (card.failedAt) throw new Error(card.failureReason || translate('panels.promptSendFailed'))
    if (card.submission === 'existing') {
      setSend(null)
      store.pushNotice(translate(card.endedAt ? 'panels.chatDone' : 'panels.promptAlreadyQueued'))
      return
    }
    posthog.capture('prompt_bar_submitted', {
      retried: card.submission === 'retry',
      attachments: refFrames.length,
      agents: mentioned.length,
      scope: scope ? (scope.selector ? 'element' : 'frame') : 'none',
      targets: scope ? 1 + (scope.additionalTargets?.length ?? 0) : 0,
      runner: runner?.provider ?? 'default',
    })
    flyToNextFrame(
      canvasId,
      refFrames.map((f) => f.id),
    )
    store.setComposerDraft(canvasId, '')
    const sent: ComposerSend = { canvasId, status: 'sent', at: Date.now() }
    setSend(sent)
    window.setTimeout(() => {
      if (useStore.getState().composerSend === sent) setSend(null)
    }, SENT_NOTE_MS)
  } catch (err) {
    if (isResidentLimit(err)) {
      store.setLimitWall(true)
      setSend(null)
    } else {
      console.error(err)
      setSend({
        canvasId,
        status: 'error',
        message: err instanceof Error ? err.message : translate('panels.promptSendFailed'),
        at: Date.now(),
      })
    }
  } finally {
    /* every meter on screen re-reads the allowance, mounted or not */
    useStore.getState().allowanceChanged()
  }
}

/** Size the field to its draft, up to MAX_COMPOSER_LINES. */
function autosize(ta: HTMLTextAreaElement) {
  ta.style.height = 'auto'
  if (!ta.scrollHeight) return // not laid out (hidden, or a DOM without layout)
  const line = parseFloat(getComputedStyle(ta).lineHeight) || 20
  ta.style.height = `${Math.min(ta.scrollHeight, Math.round(line * MAX_COMPOSER_LINES))}px`
}

interface Attachment {
  file: File
  /** object URL for the thumbnail, revoked on removal/submit */
  preview: string
}

export function PromptBar({ canvasId }: { canvasId: string }) {
  const t = useT()
  const selectedIds = useStore((s) => s.selectedIds)
  const selectedElements = useStore((s) => s.selectedElements)
  const selectedId = useStore((s) => s.selectedId)
  const selectedElement = useStore((s) => s.selectedElement)
  /* the scoped frame's name and HTML, never the frames list: a peer's drag step or an agent's chunk into
     another frame makes a new list many times a second, and the layer name below costs a parse of the HTML */
  const frameId = selectedElement?.frameId ?? selectedId
  const frameName = useStore((s) => s.canvas?.frames.find((f) => f.id === frameId)?.name)
  const frameHtml = useStore((s) =>
    selectedElement ? s.canvas?.frames.find((f) => f.id === frameId)?.html : undefined,
  )
  const focusAt = useStore((s) => s.composerFocusAt)
  const text = useStore((s) => s.composerDrafts[canvasId] ?? '')
  const setDraft = useStore((s) => s.setComposerDraft)
  /* this canvas's send only: another canvas's outcome is not ours to show */
  const send = useStore((s) => (s.composerSend?.canvasId === canvasId ? s.composerSend : null))
  const busy = send?.status === 'busy'
  const sent = send?.status === 'sent'
  const sendError = send?.status === 'error' ? send.message : null
  const { allowance } = useAllowance()
  /* the meter names the connection the next task goes to: the composer's pick */
  const runnerStore = useRunnerPick()
  const picked = resolveRunnerPick(runnerStore.runners, runnerStore.stored)
  const pickedProvider = picked?.pick.provider
  /* the selection is the prompt's scope until the chip is dismissed — × or
     Esc drops it entirely, no stepping up to the frame. Keyed on the scope
     so a new selection brings the chip back. */
  const [dismissed, setDismissed] = useState<string | null>(null)
  const chip = useMemo<ScopeChip | null>(() => {
    if (!frameId || frameName === undefined) return null
    const targets: CardTarget[] = selectedIds.filter((id) => id !== frameId).map((id) => ({ frameId: id }))
    if (selectedElement) {
      for (const selector of pickedSelectors({ selectedElement, selectedElements })) {
        targets.push({ frameId, selector })
      }
    } else targets.push({ frameId })
    const scope = scopeFromTargets(targets)!
    if (dismissed === JSON.stringify(scope)) return null
    if (scope.additionalTargets) {
      const label = selectedElement
        ? t('panels.promptSelectionCount', { count: targets.length })
        : t('rail.frameCount', { count: targets.length })
      return { scope, label, kind: selectedElement ? 'box' : 'frame' }
    }
    if (!selectedElement) return { scope, label: frameName, kind: 'frame' }
    const node = findLayer(layerTreeOf({ id: frameId, html: frameHtml ?? '' }), selectedElement.selector)
    return {
      scope,
      label: node ? layerName(node) : lastStep(selectedElement.selector),
      kind: node?.kind ?? 'box',
    }
  }, [frameId, frameName, frameHtml, selectedIds, selectedElement, selectedElements, dismissed, t])
  const [attachments, setAttachments] = useState<Attachment[]>([])
  /* attachment slips (too big, too many) — local and brief, unlike a failed
     send, which the store keeps until the draft changes */
  const [attachError, setAttachError] = useState<string | null>(null)
  /* an image file is being dragged over the composer */
  const [dropping, setDropping] = useState(false)
  const error = attachError ?? sendError
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const skillMenu = useSkillMenu({
    from: { canvasId },
    text,
    setText: (value) => setDraft(canvasId, value),
    inputRef,
    /* the store keeps the draft per canvas, so leaving to add a skill loses nothing */
    offerNew: true,
  })
  const meter = meterText(allowance, t, pickedProvider, picked?.runner.name)

  useLayoutEffect(() => {
    if (inputRef.current) autosize(inputRef.current)
  }, [text])

  /* ⌘/: the page has opened the panel on this tab — take the keyboard. The
     request is a timestamp so a composer mounted later (a tab switch some
     minutes on) does not re-run an old one. */
  useEffect(() => {
    if (focusAt && Date.now() - focusAt < FOCUS_REQUEST_TTL_MS) inputRef.current?.focus()
  }, [focusAt])

  /* previews are object URLs — release whatever is still held on unmount
     (via a ref: an empty-deps cleanup would close over the first render) */
  const attachmentsRef = useRef(attachments)
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])
  useEffect(() => () => attachmentsRef.current.forEach((a) => URL.revokeObjectURL(a.preview)), [])

  function showError(msg: string) {
    setAttachError(msg)
    window.setTimeout(() => setAttachError(null), 5000)
  }

  function addFiles(list: Iterable<File>) {
    const images = [...list].filter((f) => f.type.startsWith('image/'))
    if (!images.length) return
    /* Joining a paid workspace also lifts the limit on personal canvases. Only
       the server knows the current membership, so reject just the absolute cap here. */
    const limit = PRO_UPLOAD_BYTES
    const oversize = images.find((f) => f.size > limit)
    const fitting = images.filter((f) => f.size <= limit)
    const room = MAX_ATTACHMENTS - attachments.length
    if (oversize) showError(t('panels.promptTooBig', { name: oversize.name, size: formatMegabytes(limit) }))
    else if (fitting.length > room) showError(t('panels.promptTooMany', { count: MAX_ATTACHMENTS }))
    const ok = fitting.slice(0, Math.max(0, room))
    if (ok.length)
      setAttachments((cur) => [...cur, ...ok.map((file) => ({ file, preview: URL.createObjectURL(file) }))])
  }

  function removeAttachment(preview: string) {
    URL.revokeObjectURL(preview)
    setAttachments((cur) => cur.filter((a) => a.preview !== preview))
  }

  async function submit(prompt: string) {
    const clean = prompt.trim()
    if (!clean || busy) return
    if (exceedsCardTargetLimit(chip?.scope)) {
      showError(t('panels.promptTooManyTargets', { count: MAX_CARD_TARGETS }))
      return
    }
    const files = attachments.map((a) => a.file)
    await sendPrompt({ canvasId, text: clean, files, scope: chip?.scope, allowance })
    /* the thumbnails go once the card is queued: the files were handed to
       the upload, and a failure keeps the text and the previews for a retry */
    if (useStore.getState().composerDrafts[canvasId] === '') {
      attachments.forEach((a) => URL.revokeObjectURL(a.preview))
      setAttachments([])
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (skillMenu.onKeyDown(e)) return
    if (e.key === 'Escape' && chip) {
      e.preventDefault()
      setDismissed(JSON.stringify(chip.scope))
      return
    }
    /* Enter sends, ⇧Enter breaks the line; an Enter that commits an IME
       composition is neither */
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void submit(text)
    }
  }

  /* dropped images attach like pasted ones; claiming the drag keeps the
     canvas, which listens on the window, from turning it into frames */
  function onDragOver(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = busy ? 'none' : 'copy'
    setDropping(!busy)
  }

  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setDropping(false)
    if (!busy) addFiles(e.dataTransfer.files)
  }

  return (
    <div
      className={cn(
        'relative flex shrink-0 flex-col gap-1.5 border-t border-line-soft bg-surface px-3 pt-2.5 pb-2',
        /* the chip's row above carries the composer's top edge */
        chip && 'border-t-transparent',
        dropping && 'bg-paper-deep',
      )}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* the scope chip floats above the composer over the strip the
          conversation keeps clear at its end (SCOPE_ROW_CLEARANCE), so picking
          an element or a frame moves nothing in the panel: the composer
          grows upward over empty space instead of pushing the chat */}
      {chip && (
        <div
          className={cn(
            'absolute inset-x-0 bottom-full flex border-t border-line-soft bg-surface px-3 pt-2.5',
            dropping && 'bg-paper-deep',
          )}
        >
          <span
            className="flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-row pr-1 pl-2 text-label text-ink-soft shadow-ring"
            title={
              chip.scope.additionalTargets
                ? chip.label
                : chip.kind === 'frame'
                  ? t('panels.promptScopedFrame', { name: chip.label })
                  : t('panels.promptScopedElement', { name: chip.label || t('panels.promptElement') })
            }
          >
            <span className="flex-none text-ink-faint">
              {chip.kind === 'frame' ? <FrameIcon className="size-3.5" /> : <LayerKindIcon kind={chip.kind} />}
            </span>
            <span className="min-w-0 truncate">{clip(chip.label || t('panels.promptElement'))}</span>
            <Button
              variant="bare"
              className="size-4 flex-none justify-center rounded-full p-0 text-ink-faint hover:bg-paper-deep hover:text-ink"
              aria-label={
                chip.scope.additionalTargets
                  ? t('panels.promptRemoveSelectionScope')
                  : chip.kind === 'frame'
                    ? t('panels.promptRemoveFrameScope')
                    : t('panels.promptRemoveElementScope')
              }
              disabled={busy}
              onClick={() => setDismissed(JSON.stringify(chip.scope))}
            >
              <XIcon className="size-3" aria-hidden />
            </Button>
          </span>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {attachments.map((a) => (
            <div key={a.preview} className="relative h-11 w-11 overflow-hidden rounded-row bg-paper shadow-ring">
              <img src={a.preview} alt={a.file.name} className="block h-full w-full object-cover" />
              <Button
                variant="bare"
                className="absolute right-0.5 top-0.5 size-4 justify-center rounded-full bg-black/55 p-0 text-label leading-none text-white hover:bg-black/70 hover:text-white"
                aria-label={t('panels.promptRemoveAttachment', { name: a.file.name })}
                disabled={busy}
                onClick={() => removeAttachment(a.preview)}
              >
                <XIcon size={10} />
              </Button>
            </div>
          ))}
        </div>
      )}
      <form
        className="relative rounded-pill"
        onSubmit={(e) => {
          e.preventDefault()
          void submit(text)
        }}
      >
        <Input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          multiple
          hidden
          className="hidden"
          aria-label={t('panels.promptAttach')}
          onChange={(e) => {
            addFiles(e.target.files ?? [])
            e.target.value = '' // same file can be re-picked after removal
          }}
        />
        {skillMenu.menu}
        <Textarea
          ref={inputRef}
          variant="bare"
          rows={1}
          aria-label={t('panels.promptAria')}
          className="block overflow-y-auto px-0.5 text-body placeholder:text-ink-ghost desktop:text-body"
          value={text}
          disabled={busy}
          placeholder={
            chip
              ? chip.kind === 'frame'
                ? t('panels.promptPlaceholderFrame')
                : t('panels.promptPlaceholderElement')
              : t('panels.promptPlaceholder')
          }
          {...skillMenu.inputProps}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const images = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'))
            if (images.length) {
              e.preventDefault()
              addFiles(images)
            }
          }}
        />
        <div className="mt-2 flex items-center gap-1">
          <Button
            variant="bare"
            size="icon-sm"
            className="size-7 rounded-row text-ink-faint hover:bg-paper-deep hover:text-ink"
            aria-label={t('panels.promptAttach')}
            title={t('panels.promptAttachTitle')}
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            <AttachmentIcon className="size-3.5" />
          </Button>
          <Button
            variant="bare"
            size="icon-sm"
            className="size-7 rounded-row text-ink-faint hover:bg-paper-deep hover:text-ink"
            aria-label={t('skills.menuLabel')}
            title={t('skills.menuButton')}
            disabled={busy}
            /* keep the field's caret: the / goes where the person was typing */
            onMouseDown={(e) => e.preventDefault()}
            onClick={skillMenu.openMenu}
          >
            <BookOpenIcon className="size-3.5" />
          </Button>
          <span className="flex-1" />
          <ModelPicker disabled={busy} />
          {/* the meter rides on the send button; a disabled button takes no
              pointer events, so the span under it is what the tooltip hangs on */}
          <Tooltip label={meter ?? t('panels.promptSendTooltip')} side="top" align="end">
            <span
              className="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink-faint"
              /* while the button is disabled the wrapper takes its tab stop,
                 so the meter can be reached and read without a pointer */
              tabIndex={busy || !text.trim() ? 0 : -1}
              aria-label={meter ?? undefined}
            >
              <Button
                variant="primary"
                size="icon-sm"
                className="size-7 rounded-full"
                type="submit"
                aria-label={t('panels.promptSend')}
                disabled={busy || !text.trim()}
              >
                {busy ? <span aria-hidden>…</span> : <ArrowUpIcon className="size-3.5" strokeWidth={1.6} />}
              </Button>
            </span>
          </Tooltip>
        </div>
      </form>
      {/* the picked connection's sign-in lapsed: whatever is sent fails until it is reconnected */}
      {picked?.runner.signedOut && (
        <div className="flex items-center gap-2">
          <Note tone="error" size="sm" className="min-w-0 text-caption">
            {t('panels.promptSignedOut', { name: picked.runner.name })}
          </Note>
          <Button
            size="inline"
            variant="link"
            className="ml-auto flex-none"
            onClick={() => navigate('/settings?pane=agent')}
          >
            {t('panels.promptReconnect')}
          </Button>
        </div>
      )}
      {(error || sent) && (
        <div className="text-caption">
          {error ? (
            <Note tone="error" size="sm" className="text-caption">
              {error}
            </Note>
          ) : (
            <Note size="sm" className="text-caption text-ink-soft">
              <DoopMark size={11} /> {t('panels.promptSent')}
            </Note>
          )}
        </div>
      )}
    </div>
  )
}
