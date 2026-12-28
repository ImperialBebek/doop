import { useEffect, useRef, useState } from 'react'
import type { Frame } from '../../../shared/types'
import type { HitInfo } from '../../frame-runtime/hit'
import { useCamera } from '../../lib/camera'
import type { LinkTarget } from '../../lib/elementLink'
import { documentRect } from '../../lib/frameBleed'
import type { FrameSession } from '../../lib/frameSession'
import { useT } from '../../lib/i18n'
import { standaloneSelector } from '../../lib/layerEdits'
import { pickedIn, useStore } from '../../lib/store'
import { ElementContextMenu } from '../ElementContextMenu'
import { FrameContextMenu } from '../FrameContextMenu'
import { ContextMenuContent, ContextMenuItem, useContextMenu } from '../ui/context-menu'
import type { useFrameSelection } from './useFrameSelection'

/** The menu of the last right-click: the frame's, or that of the element under it in `html`, not known (undefined)
 *  until the frame has said which. */
type Menu = { on: 'frame'; element?: LinkTarget } | { on: 'element'; html: string; hit?: HitInfo | null }

/* The question is put for as long as the menu is open: a frame can still be on its way to the document it is about. */
const WHILE_OPEN_MS = 60_000

interface MenuOptions {
  frame: Frame
  session: FrameSession
  iframeRef: React.RefObject<HTMLIFrameElement | null>
  selected: boolean
  editing: boolean
  editingShape: boolean
  readOnly: boolean
  selection: Pick<ReturnType<typeof useFrameSelection>, 'dismiss' | 'dropPick'>
}

export function useFrameMenu({
  frame,
  session,
  iframeRef,
  selected,
  editing,
  editingShape,
  readOnly,
  selection,
}: MenuOptions) {
  const t = useT()
  const [menu, setMenu] = useState<Menu>({ on: 'frame' })
  /* What the last right-click was on, and where in screen coordinates: Paste drops the frame there, and the menu's own
     box is not that point once Radix has flipped or shifted it away from a viewport edge. */
  const click = useRef<{ x: number; y: number; on: Menu['on'] }>({ x: 0, y: 0, on: 'frame' })

  /** Ask what is under the right-click, and pick it for the menu to act on. */
  async function findElement(at: { x: number; y: number }, html: string) {
    /* a multi-pick goes along: a right-click inside one of its layers is that layer's, so the pick is kept. A single
       pick is not: the menu targets the layer under the pointer, a cell inside a picked row included */
    const picked = pickedIn(frame.id)
    const turn = session.turn('menu')
    const asked = { ...at, selected: picked.length > 1 ? picked : [] }
    const reply = await session.ask('doop:context-hit', asked, { turn, timeout: WHILE_OPEN_MS })
    const store = useStore.getState()
    const live = store.canvas?.frames.find((f) => f.id === frame.id)
    /* another document has come meanwhile, and the menu says so */
    if (turn.aborted || live?.html !== html) return
    const hit = reply?.hit ?? null
    setMenu({ on: 'element', html, hit })
    /* nothing under the pointer: the pick goes, and its panel with it */
    if (!hit) return store.pickElement(null)
    const kept = pickedIn(frame.id)
    const standalone = standaloneSelector(live)
    const others = store.selectedIds.length > 1
    /* The menu has its target. Outlining it would pick just this shape. */
    if (standalone === hit.selector && others) return
    /* a shape on the canvas is its frame, and a layer inside one (a group's) narrows the selection to that frame, so
       the menu acts on the layer alone */
    if (standalone && others) store.select(frame.id)
    session.note(hit)
    /* a right-click inside a multi-pick keeps the pick, the clicked layer its primary, so the menu's commands act on
       all of it */
    if (kept.length > 1 && kept.includes(hit.selector))
      store.pickElements(frame.id, [...kept.filter((s) => s !== hit.selector), hit.selector])
    else store.setSelectedElement({ frameId: frame.id, selector: hit.selector })
  }

  /* a frame let go of keeps no menu */
  useEffect(() => {
    if (selected) return
    session.cancel('menu')
    const s = useStore.getState()
    if (s.ctxMenu?.frameId === frame.id) s.closeCtxMenu()
  }, [session, selected, frame.id])

  const openMenu = useContextMenu(
    () => {
      if (menu.on === 'frame') return <FrameContextMenu frame={frame} at={click} element={menu.element} />
      const changed = menu.html !== frame.html
      if (menu.hit !== undefined && !changed)
        return <ElementContextMenu frame={frame} selector={menu.hit?.selector ?? null} hit={menu.hit ?? undefined} />
      return (
        <ContextMenuContent>
          <ContextMenuItem disabled>{t(changed ? 'stage.frameChanged' : 'stage.findingElement')}</ContextMenuItem>
        </ContextMenuContent>
      )
    },
    {
      onOpenChange: (open) => {
        const store = useStore.getState()
        if (!open) {
          session.cancel('menu')
          return store.closeCtxMenu()
        }
        /* deferPanel: when this right-click is what selects the frame, the
           Inspector waits until the menu closes — it must not slide in
           underneath the menu the user just opened */
        const alreadySelected = store.selectedIds.includes(frame.id)
        const onElement = click.current.on === 'element'
        /* a right-click inside a group keeps the group, so Delete takes all;
           a shape on the canvas is a frame of the group, whichever menu */
        if (!alreadySelected || (onElement && !standaloneSelector(frame))) store.select(frame.id)
        /* the element menu keeps the pick and its outline until its hit
           answers: a right-click inside a multi-pick keeps it */
        if (onElement) selection.dismiss()
        else selection.dropPick()
        store.openCtxMenu({ frameId: frame.id, deferPanel: !alreadySelected })
      },
    },
  )

  return function onContextMenu(e: React.MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement
    const surface = target.closest('[data-frame-surface]')
    /* the element menu only edits layers; a reader gets the frame
               menu's read-only half (copy, links, export, history) anywhere */
    const on = readOnly || target.closest('[data-frame-title]') ? 'frame' : 'element'
    /* no claim, no menu: not the background's either */
    if (on === 'element' && (!surface || editing || editingShape)) return
    click.current = { x: e.clientX, y: e.clientY, on }
    if (on === 'element') {
      const rect = documentRect(iframeRef.current) ?? surface!.getBoundingClientRect()
      const zoom = useCamera.getState().viewport.zoom
      setMenu({ on, html: frame.html })
      void findElement({ x: (e.clientX - rect.left) / zoom, y: (e.clientY - rect.top) / zoom }, frame.html)
    } else {
      session.endEdit()
      /* the element a reader had picked: its link is offered here, and checked against what the frame shows there */
      const selector = readOnly ? pickedIn(frame.id).at(-1) : undefined
      setMenu({ on, element: selector ? { selector } : undefined })
      if (selector)
        void session.ask('doop:select', { selector }, { turn: session.turn('menu') }).then((reply) => {
          if (reply?.hit) setMenu({ on, element: reply.hit })
        })
    }
    openMenu(e)
  }
}
