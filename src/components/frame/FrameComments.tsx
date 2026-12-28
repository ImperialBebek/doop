import { type ReactNode, useContext, useEffect } from 'react'
import { createPortal } from 'react-dom'
import type { ElementComment, Frame } from '../../../shared/types'
import { FRAME_COMMENT_SELECTOR, isElementComment, elementCommentPosition } from '../../../shared/comments'
import { elementIdSelector } from '../../../shared/elementId'
import { api, errorMessage, noticeFailure } from '../../lib/api'
import type { FrameSession } from '../../lib/frameSession'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { CommentComposer, CommentPin, CommentThread } from '../CommentPopovers'
import { FramePopoverLayer } from '../FrameLabelLayer'
import { isResidentLimit } from '../TeamAllowance'
import { TextFormatToolbar } from '../TextFormatToolbar'
import type { Composer } from './useFrameSelection'
import { useSessionState } from './useFrameSession'

/* The text formatting bar and the composer are not capped, like the rest of the
   comment UI (CommentPopovers): screen UI the user reads and types in keeps
   its size at every zoom, the way Figma's comment pins do. */
const POPOVER_SCALE = '[transform:scale(calc(1/var(--zoom,1)))_translateY(calc(-100%_-_8px))]'

interface FrameCommentsProps {
  frame: Frame
  session: FrameSession
  openThread: string | null
  composer: Composer | null
  editing: boolean
  onComposed: () => void
}

/** Pins live in frame coordinates. The composer and formatting bar share the Stage's popover layer. */
export function FrameComments({ frame, session, openThread, composer, editing, onComposed }: FrameCommentsProps) {
  const comments = useStore((s) => s.comments).filter((c) => c.frameId === frame.id)
  return (
    <div data-comment-ui className="pointer-events-none absolute inset-0">
      {/* only thread roots get a pin; replies live inside the root's popover */}
      {comments
        .filter((c) => !c.parentId && !c.resolvedAt)
        .map((root) => {
          const replies = comments.filter((r) => r.parentId === root.id).reverse() // store is newest-first
          return (
            <FramePin
              key={root.id}
              session={session}
              thread={[root, ...replies.sort((a, b) => a.at - b.at)]}
              open={openThread === root.id}
            />
          )
        })}
      {editing && <TextFormatBar frame={frame} session={session} />}
      {composer && <ElementComposer frame={frame} session={session} composer={composer} onDone={onComposed} />}
    </div>
  )
}

/** A thread's pin, glued to the element it is about while the document moves that. */
function FramePin({
  session,
  thread,
  open,
}: {
  session: FrameSession
  thread: [ElementComment, ...ElementComment[]]
  open: boolean
}) {
  const t = useT()
  const [root] = thread
  /* ⇧C hides the pins (an open thread stays); the Comment tool shows them. A pin being dragged stays mounted: its
     release listeners live on it */
  const shown = useStore((s) => open || s.viewOptions.comments || s.tool === 'comment' || s.commentDrag?.id === root.id)
  const selector = isElementComment(root) ? elementIdSelector(root.elementId) : null
  useEffect(() => (selector ? session.watch([selector]) : undefined), [session, selector])
  const box = useSessionState(session, (s) => (selector ? s.boxes[selector] : null))
  const pos = selector ? elementCommentPosition(root, box?.rect) : root
  if (!shown || pos?.x === undefined || pos.y === undefined) return null
  return (
    <CommentPin
      thread={thread}
      open={open}
      left={pos.x}
      top={pos.y}
      onToggle={() => useStore.getState().setOpenCommentThread(open ? null : root.id)}
    >
      <CommentThread
        thread={thread}
        onReply={(text, mentions) =>
          api
            .replyComment(root.id, text, mentions)
            .then(() => posthog.capture('element_comment_replied'))
            .catch((err) => {
              /* the wall explains a hit limit; anything else
                           surfaces in the thread so the draft survives */
              if (isResidentLimit(err)) useStore.getState().setLimitWall(true)
              throw err
            })
        }
        onResolve={() => {
          api
            .resolveComment(root.id)
            .then(() => posthog.capture('element_comment_resolved'))
            .catch(noticeFailure(t('stage.resolveFailed')))
          useStore.getState().setOpenCommentThread(null)
        }}
        onRetry={(id) =>
          api.retryComment(id).catch((err) => {
            if (isResidentLimit(err)) useStore.getState().setLimitWall(true)
            else console.error(err)
          })
        }
      />
    </CommentPin>
  )
}

/** The formatting bar over the text being edited. */
function TextFormatBar({ frame, session }: { frame: Frame; session: FrameSession }) {
  const format = useSessionState(session, (s) => s.format)
  const box = useSessionState(session, (s) => (s.active === null ? null : s.boxes[s.active]))
  if (!box) return null
  return (
    <OverFrame frame={frame} at={box.rect}>
      <div className="flex w-fit rounded-control bg-ink p-1 shadow-pop">
        <TextFormatToolbar
          state={format}
          onFormat={(command) => {
            posthog.capture('text_formatted', { command })
            session.tell({ type: 'doop:text-format', command })
          }}
        />
      </div>
    </OverFrame>
  )
}

/** Writes a comment at the point clicked, on the element there or on the frame as a whole. */
function ElementComposer({
  frame,
  session,
  composer: { at, hit },
  onDone,
}: {
  frame: Frame
  session: FrameSession
  composer: Composer
  onDone: () => void
}) {
  const t = useT()
  const box = useSessionState(session, (s) => (hit ? s.boxes[hit.selector] : null))
  const origin = box?.rect ?? hit?.rect ?? at
  return (
    <OverFrame frame={frame} at={at}>
      <CommentComposer
        placeholder={hit ? undefined : t('stage.commentOnFrame')}
        onSubmit={(text, mentions) => {
          /* Keep the clicked point until the element moves. If the
                     element cannot be found in saved HTML, use a frame pin. */
          api
            .addComment(frame.id, {
              selector: hit?.selector ?? FRAME_COMMENT_SELECTOR,
              ...(hit?.elementId ? { elementId: hit.elementId } : {}),
              snippet: hit?.snippet ?? '',
              text,
              mentions,
              x: at.x,
              y: at.y,
              elementOrigin: { x: origin.x, y: origin.y },
            })
            .then(() => posthog.capture('element_comment_created'))
            .catch((err) => {
              /* an @mention past the free tier raises the wall */
              if (isResidentLimit(err)) useStore.getState().setLimitWall(true)
              else useStore.getState().pushNotice(errorMessage(err, t('stage.commentFailed')))
            })
          onDone()
        }}
        onCancel={onDone}
      />
    </OverFrame>
  )
}

/** A popover above a point of the frame. It is drawn in the Stage's layer above its overlays, inside a copy of this
 *  frame's box (and turn), so its frame coords place it as they would in the frame itself. */
function OverFrame({ frame, at, children }: { frame: Frame; at: { x: number; y: number }; children: ReactNode }) {
  const layer = useContext(FramePopoverLayer)
  const popover = (
    <div
      className={cn('pointer-events-auto absolute z-[7] origin-top-left', POPOVER_SCALE)}
      style={{ left: Math.min(Math.max(at.x, 4), Math.max(4, frame.width - 60)), top: Math.max(at.y, 2) }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  )
  if (!layer) return popover
  return createPortal(
    <div
      className="pointer-events-none absolute"
      style={{
        left: frame.x,
        top: frame.y,
        width: frame.width,
        height: frame.height,
        transform: frame.rotation ? `rotate(${frame.rotation}deg)` : undefined,
      }}
    >
      {popover}
    </div>,
    layer,
  )
}
