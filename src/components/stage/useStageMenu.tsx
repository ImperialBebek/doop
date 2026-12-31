import { useRef } from 'react'
import { hasElementClip, pasteLayersOnCanvas } from '../../lib/elementClipboard'
import { hasFrameClip, pasteFrameAtScreen } from '../../lib/frameClipboard'
import { useT } from '../../lib/i18n'
import { MOD_KEY } from '../../lib/keys'
import { hasSectionClip, pasteSections } from '../../lib/sectionClipboard'
import { ContextMenuContent, ContextMenuItem, useContextMenu } from '../ui/context-menu'
import { MenuHint } from '../ui/menu'

/** The empty canvas's menu: Paste where the right-click landed, New frame. Answers the stage's
 *  `onContextMenu`; both items are edits, so a reader gets no menu. */
export function useStageMenu({
  canvasId,
  readOnly,
  onAddFrame,
}: {
  canvasId: string | undefined
  readOnly: boolean
  onAddFrame: () => void
}) {
  const t = useT()
  /* where the background menu opened, so Paste drops the frame there */
  const bgAt = useRef({ x: 0, y: 0 })
  const openMenu = useContextMenu(
    () =>
      canvasId && (
        <ContextMenuContent>
          <PasteItem
            onSelect={() => {
              if (hasSectionClip()) pasteSections(bgAt.current)
              else if (hasElementClip()) pasteLayersOnCanvas(canvasId, bgAt.current)
              else pasteFrameAtScreen(canvasId, bgAt.current.x, bgAt.current.y)
            }}
          />
          <ContextMenuItem onSelect={onAddFrame}>{t('stage.newFrame')}</ContextMenuItem>
        </ContextMenuContent>
      ),
  )
  return (e: React.MouseEvent<HTMLElement>) => {
    /* the empty canvas's own menu, on the paper alone: a frame claims its
       right-clicks first, and the overlays over the paper have none */
    const isBackground = e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('world')
    if (!isBackground || readOnly) return
    /* Paste at the original click even when the menu shifts to fit the screen. */
    bgAt.current = { x: e.clientX, y: e.clientY }
    openMenu(e)
  }
}

/** The empty canvas's Paste, drawn when its menu opens: whether there is a
 *  frame or layer to paste is read then, as the Stage is not drawn again on a copy. */
function PasteItem({ onSelect }: { onSelect: () => void }) {
  const t = useT()
  return (
    <ContextMenuItem disabled={!hasSectionClip() && !hasFrameClip() && !hasElementClip()} onSelect={onSelect}>
      {t('stage.paste')}
      <MenuHint>{MOD_KEY}V</MenuHint>
    </ContextMenuItem>
  )
}
