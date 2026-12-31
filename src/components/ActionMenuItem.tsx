import type { ReactNode } from 'react'
import type { Frame } from '../../shared/types'
import { canvasPages, framePageId } from '../../shared/pages'
import { chordHint, firstChord } from '../lib/actions/chords'
import { actionById, isEnabled, runAction } from '../lib/actions/registry'
import { useT, t as translate } from '../lib/i18n'
import { api } from '../lib/api'
import { moveFramesToPage } from '../lib/pageEdits'
import { beginMutation } from '../lib/editorMutation'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from './ui/context-menu'
import { DropdownMenuItem } from './ui/dropdown-menu'
import { MenuHint } from './ui/menu'

/** The chord a registry command is bound to, as a menu row's trailing hint. */
export function ActionHint({ id }: { id: string }) {
  const chord = firstChord(actionById(id).keys)
  return chord ? <MenuHint>{chordHint(chord)}</MenuHint> : null
}

export function ActionMenuItem({
  id,
  label,
  disabled,
  tone,
  dropdown,
}: {
  dropdown?: boolean
  id: string
  label?: ReactNode
  /** greyed for a reason the registry cannot see (a locked layer) */
  disabled?: boolean
  tone?: 'danger'
}) {
  const t = useT()
  const action = actionById(id)
  const Item = dropdown ? DropdownMenuItem : ContextMenuItem
  return (
    <Item tone={tone} disabled={disabled || !isEnabled(action)} onSelect={() => runAction(action)}>
      {label ?? t(action.label)}
      <ActionHint id={id} />
    </Item>
  )
}

/** "Move to page ▸": every other page of the canvas, as Figma lists them.
 *  Locked frames stay where they are; nothing shows on a one-page canvas or
 *  for a reader. */
export function MoveToPageMenu({ frames }: { frames: readonly Frame[] }) {
  const t = useT()
  const canvas = useStore((s) => s.canvas)
  const editable = useStore((s) => canEditOpenCanvas(s))
  if (!canvas || !editable) return null
  const movable = frames.filter((f) => !f.locked)
  const here = new Set(frames.map((f) => framePageId(canvas, f)))
  const pages = canvasPages(canvas).filter((page) => !(here.size === 1 && here.has(page.id)))
  if (canvasPages(canvas).length < 2 || !pages.length) return null
  const move = (pageId: string) => {
    const { current: isCurrent } = beginMutation(canvas.id)
    moveFramesToPage(
      canvas,
      movable.map((f) => f.id),
      pageId,
    ).catch((error: unknown) => {
      const says = t('panels.pagesMoveFailed')
      tellEditFailed(says, { error, canvasId: canvas.id, says, shown: isCurrent() })
    })
  }
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger disabled={!movable.length}>{t('stage.moveToPage')}</ContextMenuSubTrigger>
      <ContextMenuSubContent>
        {pages.map((page) => (
          <ContextMenuItem key={page.id} onSelect={() => move(page.id)}>
            <span className="min-w-0 flex-1 truncate">{page.name}</span>
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  )
}

function setThumbnail(frame: Frame, picked: boolean) {
  const s = useStore.getState()
  const before = s.canvas?.thumbnailFrameId ?? null
  const next = picked ? frame.id : null
  s.setThumbnailLocal(next)
  beginMutation(frame.canvasId).submit(api.setCanvasThumbnail(frame.canvasId, next), {
    rollback() {
      const current = useStore.getState()
      if ((current.canvas?.thumbnailFrameId ?? null) === next) current.setThumbnailLocal(before)
    },
    failure: { what: translate('stage.thumbnailFailed'), frameId: frame.id },
  })
}

export function FrameThumbnailItem({
  frame,
  dropdown,
  sectionStart,
}: {
  frame: Frame
  dropdown?: boolean
  sectionStart?: boolean
}) {
  const t = useT()
  const active = useStore((s) => s.canvas?.thumbnailFrameId === frame.id)
  const Item = dropdown ? DropdownMenuItem : ContextMenuItem
  const label = active ? t('stage.removeThumbnail') : t(sectionStart ? 'stage.startThumbnail' : 'stage.setAsThumbnail')
  return (
    <Item onSelect={() => setThumbnail(frame, !active)}>
      {sectionStart ? (
        <span className="min-w-0">
          {label}
          <span className="block max-w-48 truncate text-caption text-ink-faint" title={frame.name}>
            {frame.name}
          </span>
        </span>
      ) : (
        label
      )}
    </Item>
  )
}
