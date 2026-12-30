import { useEffect, useRef } from 'react'
import { colorFor, type ElementComment } from '../../shared/types'
import { canvasPages } from '../../shared/pages'
import { isCanvasComment, type CanvasComment } from '../../shared/comments'
import { useStore } from '../lib/store'
import { api, noticeFailure } from '../lib/api'
import { getIdentity } from '../lib/identity'
import type { ComposerPlacement } from '../lib/composerPlacement'
import { posthog } from '../lib/posthog'
import { isResidentLimit } from './TeamAllowance'
import { CommentComposer, CommentPin, CommentThread, PIN_SCALE } from './CommentPopovers'
import { cn } from '@/lib/utils'
import { CommentIcon } from './ui/icons'
import { useT } from '../lib/i18n'

/** Where the Comment tool was clicked on empty canvas: a world point on the
 *  active page. `at` makes a second click on the same spot a new request. */
export interface CanvasComposeAt {
  x: number
  y: number
  /** which side of the pin the composer hangs on, and how far to slide it
   *  along x to stay on the stage (src/lib/composerPlacement.ts) */
  placement: ComposerPlacement
  at: number
}

/* the composer hangs off its anchor point and counter-scales from it, so it
   keeps its screen size at every zoom like the pins */
const ANCHOR_SCALE = 'origin-top-left [transform:scale(calc(1/var(--zoom,1)))]'

/* the wall explains a hit limit; anything else is logged */
function reportLimit(err: unknown) {
  if (isResidentLimit(err)) useStore.getState().setLimitWall(true)
  else console.error(err)
}

/** Comments pinned to the canvas itself — a point on the page rather than
 *  an element: their pins on the active page, the thread that is open, and
 *  the composer the Comment tool opens where the canvas was clicked. Lives
 *  in the world layer so pins stay glued to their point as the camera
 *  moves; the pins and popovers counter-scale through `--zoom`. */
export function CanvasComments({
  composeAt,
  onComposeDone,
}: {
  composeAt: CanvasComposeAt | null
  /** the composer posted or was cancelled */
  onComposeDone: () => void
}) {
  const t = useT()
  const canvasId = useStore((s) => s.canvas?.id)
  const pageId = useStore((s) => (s.canvas ? (s.activePageId ?? canvasPages(s.canvas)[0]!.id) : null))
  const all = useStore((s) => s.comments)
  /* only thread roots get a pin; replies live inside the root's popover */
  const roots = all.filter(
    (c): c is CanvasComment => isCanvasComment(c) && c.pageId === pageId && !c.parentId && !c.resolvedAt,
  )
  const openThread = useStore((s) => s.openCommentThreadId)
  /* ⇧C hides the pins (an open thread stays) */
  const pinsShown = useStore((s) => s.viewOptions.comments)
  const rootRef = useRef<HTMLDivElement>(null)
  /* the pin being dragged, by id only: its position is the ghost's own read */
  const draggedId = useStore((s) => s.commentDrag?.id)

  // FrameView stops pointerdown from bubbling to the stage.
  useEffect(() => {
    if (!composeAt) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onComposeDone()
    }
    function onPress(e: PointerEvent) {
      if (rootRef.current?.contains(e.target as Node)) return
      onComposeDone()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPress, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPress, true)
    }
  }, [composeAt, onComposeDone])

  function post(text: string, mentions: string[]) {
    if (!canvasId || !pageId || !composeAt) return
    api
      .addCanvasComment(canvasId, { pageId, x: composeAt.x, y: composeAt.y, text, mentions })
      .then(() => posthog.capture('canvas_comment_created'))
      .catch(reportLimit)
    onComposeDone()
  }

  return (
    /* `data-comment-ui`: the Comment tool's cursor is forced over the whole
       stage except inside the comment UI, which keeps its own cursors */
    <div ref={rootRef} data-comment-ui className="pointer-events-none absolute left-0 top-0 z-[6]">
      {roots.map((c) => {
        const replies = all.filter((r) => r.parentId === c.id).sort((a, b) => a.at - b.at)
        const thread: [ElementComment, ...ElementComment[]] = [c, ...replies]
        const open = openThread === c.id
        /* a pin being dragged stays mounted: its release listeners live on it */
        if (!pinsShown && !open && draggedId !== c.id) return null
        return (
          <CommentPin
            key={c.id}
            thread={thread}
            open={open}
            left={c.x}
            top={c.y}
            onToggle={() => useStore.getState().setOpenCommentThread(open ? null : c.id)}
          >
            <CommentThread
              thread={thread}
              onReply={(text, mentions) =>
                api
                  .replyComment(c.id, text, mentions)
                  .then(() => posthog.capture('element_comment_replied'))
                  .catch((err: unknown) => {
                    /* the wall explains a hit limit; anything else surfaces
                       in the thread so the draft survives */
                    if (isResidentLimit(err)) useStore.getState().setLimitWall(true)
                    throw err
                  })
              }
              onResolve={() => {
                api
                  .resolveComment(c.id)
                  .then(() => posthog.capture('element_comment_resolved'))
                  .catch(noticeFailure(t('stage.resolveFailed')))
                useStore.getState().setOpenCommentThread(null)
              }}
              onRetry={(id) => api.retryComment(id).catch(reportLimit)}
            />
          </CommentPin>
        )
      })}

      <CommentDragGhost />

      {composeAt && canvasId && (
        <div
          className={cn('pointer-events-auto absolute z-[7]', ANCHOR_SCALE)}
          style={{ left: composeAt.x, top: composeAt.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {/* the pin this comment will get, so the point reads before it is posted */}
          <div
            className="absolute grid h-[26px] w-[26px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-pin border-2 border-white text-body text-white shadow-card animate-[chip-in_0.25s_ease]"
            style={{ background: colorFor(getIdentity().name) }}
          >
            <CommentIcon size={14} />
          </div>
          <div
            className={cn('absolute -top-[13px]', composeAt.placement.side === 'left' ? 'right-[20px]' : 'left-[20px]')}
            style={composeAt.placement.shift ? { transform: `translateX(${composeAt.placement.shift}px)` } : undefined}
          >
            <CommentComposer placeholder={t('stage.commentHere')} onSubmit={post} onCancel={onComposeDone} />
          </div>
        </div>
      )}
    </div>
  )
}

/** The ghost of a pin being dragged, from this layer or out of a frame: it
 *  rides the pointer here, above every frame, where no frame surface clips
 *  it. It alone reads the drag's position, so a move renders nothing else. */
function CommentDragGhost() {
  const drag = useStore((s) => s.commentDrag)
  const from = useStore((s) => (drag ? s.comments.find((c) => c.id === drag.id)?.from : undefined))
  if (!drag || from === undefined) return null
  return (
    <div
      data-comment-drag
      className={cn(
        'pointer-events-none absolute z-[8] grid h-[26px] w-[26px] place-items-center rounded-pin border-2 border-white text-body text-white shadow-pop',
        PIN_SCALE,
      )}
      style={{ left: drag.x, top: drag.y, background: colorFor(from) }}
    >
      <CommentIcon size={14} />
    </div>
  )
}
