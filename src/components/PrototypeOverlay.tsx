import { useEffect, useMemo, useState, type ComponentType, type PointerEvent as ReactPointerEvent } from 'react'
import type { CanvasPageInfo, CanvasSection, Frame } from '../../shared/types'
import { frameSection, sectionBranches } from '../../shared/sectionGeometry'
import { canvasPages, framePageId } from '../../shared/pages'
import { DEFAULT_PROTO_DURATION, sectionAction, targetsFrame, type Interaction } from '../../shared/prototype'
import { screenPx } from '../lib/layoutZoom'
import { useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { useCamera } from '../lib/camera'
import { usePageCanvas } from '../lib/pages'
import { inspectElement, onFrameChange, scanHotspots, type ScannedHotspot } from '../lib/frameBridge'
import { elementInteractions, saveInteractions } from '../lib/prototype'
import { isLayerLocked } from '../lib/layerEdits'
import { layoutBadges, placeNode, type BadgeAnchor, type NodeSpot, type Rect } from '../lib/protoLabels'
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CloseOverlayIcon,
  ExportIcon,
  FlowStartIcon,
  SectionIcon,
  type IconProps,
} from './ui/icons'
import { t as translate, useT, type PlainMessageKey } from '@/lib/i18n'

/** What a link without a connector says, as Figma's action badges do: a
 *  glyph for the kind of jump, and the place it lands for the tooltip — a
 *  name or URL from the design as `text`, or a word of the editor's own as a
 *  `message` translated on render. A `missing` target wears the failure tint. */
type LinkLabel = { icon: ComponentType<IconProps>; missing?: boolean } & (
  | { text: string }
  | { message: PlainMessageKey }
)

/** A connector-less link's hotspot, waiting for its badge's place. */
type LinkAnchor = BadgeAnchor & {
  icon: ComponentType<IconProps>
  missing: boolean
  key: string
  picked: boolean
}

/* where a hotspot's links leave from: the middle of its right (or left) edge */
function linkStart(from: Rect, toRight = true) {
  return { x: toRight ? from.x + from.width : from.x, y: from.y + from.height / 2 }
}

/* the connector from a hotspot's right (or left) edge into the target frame's
   near side, bent like Figma's prototype noodles; world coordinates */
function connector(from: Rect, to: Rect): { d: string; start: { x: number; y: number } } {
  const toRight = to.x + to.width / 2 >= from.x + from.width / 2
  const start = linkStart(from, toRight)
  const { x: sx, y: sy } = start
  const tx = toRight ? to.x : to.x + to.width
  const ty = to.y + Math.min(80, to.height / 2)
  const bend = Math.max(60, Math.abs(tx - sx) / 3) * (toRight ? 1 : -1)
  return { d: `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`, start }
}

/* the short S-bend from a hotspot's node into its badge's left side */
function badgeLead(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const bend = (to.x - from.x) / 2
  return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y}, ${to.x - bend} ${to.y}, ${to.x} ${to.y}`
}

/* the curve from a hotspot further left in a group sharing a badge: one
   cubic noodle, like the connectors, that leaves the node heading up and
   right, peaks at `peak` (above the hotspots between) and comes down into
   the upper part of the badge's left side, just above where the rightmost
   hotspot's curve comes in */
function badgeArc(from: { x: number; y: number }, badge: Rect, peak: number): string {
  const to = { x: badge.x, y: badge.y + badge.height / 3 }
  const span = to.x - from.x
  /* both handles at one height: the curve's middle lands on `peak` */
  const lift = (8 * peak - from.y - to.y) / 6
  return `M ${from.x} ${from.y} C ${from.x + span * 0.2} ${lift}, ${to.x - span * 0.3} ${lift}, ${to.x} ${to.y}`
}

/* Figma's marks in screen px: the action badge's side, its distance from the
   hotspot, how far its middle sits above the hotspot's, the space kept
   between two badges, and the radius of the hollow node links leave from */
const BADGE = 24
const BADGE_GAP = 20
const BADGE_LIFT = 10
const BADGE_SPACE = 4
const NODE = 4.5
/* how far outside the hotspot's right edge the node's middle sits, so it
   clears a label set tight to the box */
const NODE_OFFSET = 6
/* how far above a sharing group the curves from its left hotspots peak, and
   how much higher each further-left one goes */
const ARC_RISE = 10
const ARC_STEP = 6

function worldRect(frame: Frame, rect: Rect): Rect {
  /* clamp into the frame: a hotspot scrolled out of view still anchors on it */
  const x = Math.min(Math.max(rect.x, 0), Math.max(frame.width - 4, 0))
  const y = Math.min(Math.max(rect.y, 0), Math.max(frame.height - 4, 0))
  return {
    x: frame.x + x,
    y: frame.y + y,
    width: Math.max(4, Math.min(rect.width, frame.width - x)),
    height: Math.max(4, Math.min(rect.height, frame.height - y)),
  }
}

/** Which links the stage draws: every one while no frame is in focus, else
 *  only those leaving or entering a frame in focus, as Figma does. */
function showsLink(focus: ReadonlySet<string>, sourceId: string, targetId: string | undefined): boolean {
  return focus.size === 0 || focus.has(sourceId) || (targetId !== undefined && focus.has(targetId))
}

function contains(f: Frame, x: number, y: number) {
  return x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height
}

/** Prototype mode on the stage: every interaction's connector from its
 *  hotspot to the frame it opens, a flag on the page's flow start, and — on
 *  the picked element — a handle to drag onto a frame to wire a navigation. */
export function PrototypeOverlay() {
  const on = useStore((s) => s.prototypeMode)
  const canvas = usePageCanvas()
  const activePageId = useStore((s) => s.activePageId)
  if (!on || !canvas) return null
  const pageId = activePageId ?? canvasPages(canvas)[0]?.id
  const page = canvasPages(canvas).find((p) => p.id === pageId)
  return page ? <Connectors frames={canvas.frames.filter((f) => !f.hidden)} page={page} /> : null
}

function Connectors({ frames, page }: { frames: Frame[]; page: CanvasPageInfo }) {
  const { startFrameId } = page
  const [scans, setScans] = useState<Record<string, ScannedHotspot[]>>({})
  /* the badges and nodes are laid out in JS at their on-screen size (layoutBadges,
     placeNode), which CSS cannot do from --zoom: prototype mode renders this on a zoom */
  const zoom = useCamera((s) => s.viewport.zoom)
  const picked = useStore((s) => s.selectedElement)
  const selectedIds = useStore((s) => s.selectedIds)
  const selectedSections = useStore((s) => s.selectedSectionIds)
  const fullCanvas = useStore((s) => s.canvas)
  const t = useT()

  /* the live documents report their hotspots (script-made ones included);
     each re-reads whenever its frame renders */
  const idsKey = frames.map((f) => f.id).join(' ')
  useEffect(() => {
    let live = true
    const read = (id: string) =>
      scanHotspots(id)
        .then((items) => live && setScans((all) => ({ ...all, [id]: items })))
        .catch(console.error)
    const offs = idsKey
      .split(' ')
      .filter(Boolean)
      .map((id) => {
        void read(id)
        return onFrameChange(id, () => void read(id))
      })
    return () => {
      live = false
      offs.forEach((off) => off())
    }
  }, [idsKey])

  const byId = useMemo(() => new Map((fullCanvas?.frames ?? []).map((f) => [f.id, f])), [fullCanvas])
  const onPage = useMemo(() => new Map(frames.map((f) => [f.id, f])), [frames])

  /* the frames whose links show: a picked element's frame, else the selected
     frames; only frames drawn here count, so selecting a hidden frame or a
     shape without hotspots leaves the whole map up */
  const focus = useMemo(() => {
    if (!picked && selectedSections.length) {
      const branch = sectionBranches(page.sections ?? [], frames, selectedSections)
      return new Set([
        ...branch.frames.map((f) => f.id),
        ...branch.sections.map((s) => sectionAction({ pageId: page.id, sectionId: s.id })),
      ])
    }
    const ids = picked ? [picked.frameId] : selectedIds
    return new Set(ids.filter((id) => onPage.has(id)))
  }, [selectedIds, picked, onPage, selectedSections, page, frames])

  const links = useMemo(() => {
    const out: {
      key: string
      frame: Frame
      box: Rect
      path: ReturnType<typeof connector> | null
      label: LinkLabel | null
      picked: boolean
    }[] = []
    for (const frame of frames) {
      for (const [n, spot] of (scans[frame.id] ?? []).entries()) {
        const box = worldRect(frame, spot.rect)
        const isPicked = picked?.frameId === frame.id && picked.selector === spot.selector
        for (const [m, interaction] of spot.interactions.entries()) {
          const key = `${frame.id}:${n}:${m}`
          const targetId = interaction.section
            ? sectionAction(interaction.section)
            : targetsFrame(interaction)
              ? interaction.target
              : undefined
          if (!showsLink(focus, frame.id, targetId)) continue
          if (interaction.section) {
            const { pageId, sectionId } = interaction.section
            const destination = fullCanvas?.pages?.find((p) => p.id === pageId)
            const section = destination?.sections?.find((s) => s.id === sectionId)
            if (section && pageId === page.id) {
              out.push({ key, frame, box, path: connector(box, section), label: null, picked: isPicked })
            } else {
              const label: LinkLabel =
                section && destination
                  ? { icon: SectionIcon, text: section.name + ' (' + destination.name + ')' }
                  : { icon: SectionIcon, message: 'panels.protoSectionUnavailable', missing: true }
              out.push({ key, frame, box, path: null, label, picked: isPicked })
            }
            continue
          }
          if (!targetsFrame(interaction)) {
            out.push({ key, frame, box, path: null, label: describe(interaction), picked: isPicked })
            continue
          }
          const target = onPage.get(interaction.target)
          if (target) out.push({ key, frame, box, path: connector(box, target), label: null, picked: isPicked })
          else {
            const elsewhere = byId.get(interaction.target)
            const page =
              elsewhere && fullCanvas
                ? canvasPages(fullCanvas).find((p) => p.id === framePageId(fullCanvas, elsewhere))
                : undefined
            out.push({
              key,
              frame,
              box,
              path: null,
              label: elsewhere
                ? { icon: ArrowRightIcon, text: `${elsewhere.name}${page ? ` (${page.name})` : ''}` }
                : { icon: ArrowRightIcon, message: 'panels.protoMissingFrame', missing: true },
              picked: isPicked,
            })
          }
        }
      }
    }
    return out
  }, [frames, scans, onPage, byId, fullCanvas, picked, focus, page.id])

  /* every hotspot drawn, once each: badges and nodes keep clear of them */
  const spots = useMemo(() => [...new Set(links.map((link) => link.box))], [links])

  /* the links without a connector get Figma's action badge beside their
     hotspot, laid out so no two badges overlap */
  const badges = useMemo(() => {
    const anchors: LinkAnchor[] = []
    for (const link of links) {
      if (!link.label) continue
      anchors.push({
        column: link.frame.id,
        text: 'message' in link.label ? t(link.label.message) : link.label.text,
        box: link.box,
        icon: link.label.icon,
        missing: !!link.label.missing,
        key: link.key,
        picked: link.picked,
      })
    }
    return layoutBadges(anchors, spots, {
      size: BADGE / zoom,
      gap: BADGE_GAP / zoom,
      lift: BADGE_LIFT / zoom,
      space: BADGE_SPACE / zoom,
    })
  }, [links, spots, zoom, t])

  const start = startFrameId ? onPage.get(startFrameId) : undefined
  const sourceFrame = picked ? onPage.get(picked.frameId) : undefined
  const stroke = 1.5 / zoom
  const dotted = `${2 / zoom} ${2 / zoom}`
  const nodeOf = (box: Rect) => placeNode(box, spots, { radius: NODE / zoom, offset: NODE_OFFSET / zoom, stroke })
  const node = (at: NodeSpot, key?: string) => (
    <circle
      key={key}
      cx={at.x}
      cy={at.y}
      r={at.r}
      fill="white"
      stroke="currentColor"
      strokeWidth={stroke}
      data-proto-node=""
    />
  )

  return (
    <>
      <svg
        className="pointer-events-none absolute top-0 left-0 z-[6] overflow-visible text-brand"
        width={1}
        height={1}
        data-prototype-overlay=""
      >
        <defs>
          <marker id="proto-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 9 5 L 0 9 z" fill="currentColor" />
          </marker>
        </defs>
        {links.map((link) => (
          <g key={link.key} opacity={link.picked || !picked ? 1 : 0.55}>
            <rect
              x={link.box.x}
              y={link.box.y}
              width={link.box.width}
              height={link.box.height}
              fill="none"
              stroke="currentColor"
              strokeWidth={1 / zoom}
              strokeDasharray={dotted}
              data-proto-hotspot=""
            />
            {link.path && (
              <path
                d={link.path.d}
                fill="none"
                stroke="currentColor"
                strokeWidth={stroke * (link.picked ? 1.6 : 1)}
                markerEnd="url(#proto-arrow)"
                data-proto-connector=""
              />
            )}
            {link.path &&
              /* a connector to the right leaves from the node beside the edge,
                 one to the left from the edge itself */
              node(link.path.start.x > link.box.x ? nodeOf(link.box) : { ...link.path.start, r: NODE / zoom })}
          </g>
        ))}
        {badges.map(({ x, y, anchors }) => {
          const first = anchors[0]!
          const label = first.text
          /* every hotspot sharing the badge has its own node and curve
             into it: the rightmost's a short S-bend, the others' arcs over
             the group (each a little higher than the one to its right), so
             no curve crosses a neighbouring hotspot */
          const lead = anchors.reduce((a, b) => (b.box.x + b.box.width > a.box.x + a.box.width ? b : a))
          const top = Math.min(...anchors.map((a) => a.box.y))
          const size = BADGE / zoom
          const icon = 14 / zoom
          const entry = { x, y: y + size / 2 }
          const byRight = [...anchors].sort((a, b) => b.box.x + b.box.width - (a.box.x + a.box.width))
          return (
            <g
              key={anchors.map((a) => a.key).join(' ')}
              opacity={!picked || anchors.some((a) => a.picked) ? 1 : 0.55}
              className={first.missing ? 'text-accent-ink' : undefined}
              data-proto-label={label}
            >
              {byRight.map((a, rank) => {
                const from = nodeOf(a.box)
                const peak = top - (ARC_RISE + (rank - 1) * ARC_STEP) / zoom
                return (
                  <path
                    key={a.key}
                    d={a === lead ? badgeLead(from, entry) : badgeArc(from, { x, y, width: size, height: size }, peak)}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={stroke}
                    data-proto-leader=""
                  />
                )
              })}
              {anchors.map((a) => node(nodeOf(a.box), a.key))}
              {/* like the rest of the overlay, the badge never takes a click: one
                  near it acts on the design beneath, as in Figma */}
              <g role="img" aria-label={label} data-proto-badge="">
                <title>{label}</title>
                <rect x={x} y={y} width={size} height={size} rx={5 / zoom} fill="currentColor" />
                <first.icon
                  x={x + (size - icon) / 2}
                  y={y + (size - icon) / 2}
                  width={icon}
                  height={icon}
                  color="white"
                  strokeWidth={2}
                />
              </g>
            </g>
          )
        })}
      </svg>
      {start && (
        <div
          className="pointer-events-none absolute z-[7] flex origin-bottom-left items-center gap-1 rounded-tag bg-brand px-1.5 py-0.5 text-caption font-medium text-white"
          style={{ left: start.x, top: start.y, transform: `translateY(-100%) translateY(-6px) scale(${1 / zoom})` }}
          data-flow-start={start.id}
        >
          <FlowStartIcon size={12} /> {t('panels.protoStart')}
        </div>
      )}
      {sourceFrame && picked && !isLayerLocked(sourceFrame, picked.selector) && (
        <ConnectHandle
          key={`${picked.frameId}:${picked.selector}`}
          frame={sourceFrame}
          selector={picked.selector}
          frames={frames}
          page={page}
        />
      )}
    </>
  )
}

function describe(i: Interaction): LinkLabel | null {
  switch (i.action) {
    case 'back':
      return { icon: ArrowLeftIcon, message: 'common.back' }
    case 'close-overlay':
      return { icon: CloseOverlayIcon, message: 'panels.protoCloseOverlay' }
    case 'scroll-to':
      return { icon: ArrowDownIcon, text: i.target ?? '' }
    case 'url':
      return { icon: ExportIcon, text: i.target ?? '' }
    default:
      return null
  }
}

type LinkTarget = { box: Frame | CanvasSection; destination: Pick<Interaction, 'target' | 'section'> }

function ConnectHandle({
  frame,
  selector,
  frames,
  page,
}: {
  frame: Frame
  selector: string
  frames: Frame[]
  page: CanvasPageInfo
}) {
  const [rect, setRect] = useState<Rect | null>(null)
  const [drag, setDrag] = useState<{ x: number; y: number; over: LinkTarget | null } | null>(null)
  const t = useT()

  useEffect(() => {
    let live = true
    const read = () =>
      inspectElement(frame.id, selector)
        .then((info) => live && setRect(info ? info.rect : null))
        .catch(console.error)
    void read()
    const off = onFrameChange(frame.id, () => void read())
    return () => {
      live = false
      off()
    }
  }, [frame.id, selector, frame.updatedAt])

  if (!rect) return null
  const box = worldRect(frame, rect)
  const hx = box.x + box.width
  const hy = box.y + box.height / 2

  function toWorld(clientX: number, clientY: number) {
    const stage = document.querySelector('.stage')?.getBoundingClientRect()
    const vp = useCamera.getState().viewport
    return { x: (clientX - (stage?.left ?? 0) - vp.x) / vp.zoom, y: (clientY - (stage?.top ?? 0) - vp.y) / vp.zoom }
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = toWorld(e.clientX, e.clientY)
    setDrag({ ...p, over: null })
  }
  function destination(clientX: number, clientY: number): LinkTarget | null {
    const { x, y } = toWorld(clientX, clientY)
    const sections = page.sections ?? []
    const title = document
      .elementFromPoint(clientX, clientY)
      ?.closest('[data-section-title]')
      ?.getAttribute('data-section-title')
    const screen = !title && frames.find((f) => contains(f, x, y))
    if (screen) return screen.id === frame.id ? null : { box: screen, destination: { target: screen.id } }
    const box = title ? sections.find((s) => s.id === title) : frameSection({ x, y, width: 0, height: 0 }, sections)
    return box ? { box, destination: { section: { pageId: page.id, sectionId: box.id } } } : null
  }
  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!drag) return
    setDrag({ ...toWorld(e.clientX, e.clientY), over: destination(e.clientX, e.clientY) })
  }
  function onPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (!drag) return
    e.stopPropagation()
    const target = destination(e.clientX, e.clientY)
    setDrag(null)
    if (!target) return
    const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id) ?? frame
    const list = elementInteractions(live.html, selector)
    if (!list) return tellEditFailed(translate('panels.protoScriptElement'), { frameId: frame.id })
    const next: Interaction = {
      trigger: 'click',
      action: 'navigate',
      ...target.destination,
      transition: 'instant',
      duration: DEFAULT_PROTO_DURATION,
    }
    const kept = list.filter((i) => !(i.trigger === 'click' && (i.section || targetsFrame(i))))
    if (saveInteractions(live, selector, [...kept, next]))
      useStore.getState().pushNotice(translate('panels.protoLinked', { name: target.box.name }))
  }

  return (
    <>
      {drag && (
        <svg
          className="pointer-events-none absolute top-0 left-0 z-[8] overflow-visible text-brand"
          width={1}
          height={1}
        >
          {drag.over && (
            <rect
              x={drag.over.box.x}
              y={drag.over.box.y}
              width={drag.over.box.width}
              height={drag.over.box.height}
              fill="currentColor"
              fillOpacity={0.06}
              stroke="currentColor"
              style={{ strokeWidth: screenPx(2) }}
            />
          )}
          <path
            d={connector(box, { x: drag.x, y: drag.y, width: 0, height: 0 }).d}
            fill="none"
            stroke="currentColor"
            style={{ strokeWidth: screenPx(2), strokeDasharray: `${screenPx(6)} ${screenPx(4)}` }}
          />
        </svg>
      )}
      <div
        className="absolute z-[8] cursor-crosshair rounded-full border-2 border-white bg-brand"
        style={{
          left: hx,
          top: hy,
          width: screenPx(14),
          height: screenPx(14),
          borderWidth: screenPx(2),
          transform: 'translate(-50%, -50%)',
        }}
        title={t('panels.protoHandle')}
        aria-label={t('panels.protoHandle')}
        data-proto-handle=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setDrag(null)}
      />
    </>
  )
}
