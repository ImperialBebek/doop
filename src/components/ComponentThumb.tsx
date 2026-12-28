import { useEffect, useMemo, useRef, useState } from 'react'
import { MAX_PREVIEW_SIDE, PREVIEW_SIZE_MESSAGE } from '../../shared/components'
import type { ComponentPreview } from '../../shared/api/components'
import { useStore } from '../lib/store'

/** A short fingerprint of a string, to key a refetch on content rather than identity. */
function stamp(text: string): string {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
  return (hash >>> 0).toString(36)
}

// A nested component can change without advancing its parent's revision.
// Only mounted cards recheck. The server reuses images for unaffected sheets.
export function usePreviewStamp(): string {
  const tokens = useStore((s) => s.canvas?.tokens)
  const themes = useStore((s) => s.canvas?.tokenThemes)
  const components = useStore((s) => s.canvas?.components)
  return useMemo(
    () => stamp(JSON.stringify([tokens, themes, components?.map((c) => [c.id, c.rev, c.updatedAt])])),
    [tokens, themes, components],
  )
}

// One observer for the panel, import dialog and workspace library. scrollMargin
// includes a card ahead in nested scroll containers on browsers supporting it.
const cards = new WeakMap<Element, (visible: boolean) => void>()
let observer: IntersectionObserver | undefined
function observe(card: Element, show: (visible: boolean) => void) {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) cards.get(entry.target)?.(entry.isIntersecting)
    },
    { scrollMargin: '180px 0px' },
  )
  cards.set(card, show)
  observer.observe(card)
  return () => {
    observer?.unobserve(card)
    cards.delete(card)
  }
}

/** The size a preview sheet reported it laid out at, or null for any other message.
 *  A script in the component could post one too, so a size is bounded as the
 *  agents' render is. */
function reportedSize(data: unknown): { width: number; height: number } | null {
  if (typeof data !== 'object' || data === null) return null
  const { type, width, height } = data as Record<string, unknown>
  if (type !== PREVIEW_SIZE_MESSAGE || typeof width !== 'number' || typeof height !== 'number') return null
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  return { width: Math.min(width, MAX_PREVIEW_SIDE), height: Math.min(height, MAX_PREVIEW_SIDE) }
}

interface CardProps {
  title: string
  sheetKey: string
  load: () => Promise<ComponentPreview>
  height?: number
}

/** Keep the card's space and drag target as the list scrolls. Only nearby
 * cards fetch a preview or mount a live document. */
export function ComponentThumb({ height = 96, ...props }: CardProps) {
  const box = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (box.current) return observe(box.current, setVisible)
  }, [])
  return (
    <div ref={box} className="relative w-full overflow-hidden rounded-row bg-paper-deep shadow-ring" style={{ height }}>
      {visible && <CardPreview key={props.sheetKey} {...props} height={height} />}
    </div>
  )
}

function CardPreview({ title, sheetKey, load, height = 96 }: CardProps) {
  const [preview, setPreview] = useState<ComponentPreview>()
  const loader = useRef(load)
  useEffect(() => {
    let live = true
    loader
      .current()
      .then((next) => {
        if (live) setPreview(next)
      })
      .catch(console.error)
    return () => {
      live = false
    }
  }, [])
  if (!preview) return <div data-component-thumb="loading" className="size-full animate-pulse bg-surface" />
  if ('image' in preview)
    return (
      <div data-component-thumb="ready" className="size-full">
        <img
          className="pointer-events-none size-full object-contain"
          draggable={false}
          src={preview.image}
          alt={title}
        />
      </div>
    )
  return <LiveSheet title={title} sheetKey={sheetKey} height={height} loaded={preview} />
}

/** First view, or no stored image. Fit the sandboxed sheet as images and fonts arrive. */
function LiveSheet({
  title,
  sheetKey,
  height,
  loaded,
}: {
  title: string
  sheetKey: string
  height: number
  loaded: Extract<ComponentPreview, { html: string }>
}) {
  const [measured, setMeasured] = useState<{ width: number; height: number } | null>(null)
  /* the panel is resizable, so the sheet scales to the card it is in */
  const box = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [boxWidth, setBoxWidth] = useState(0)
  useEffect(() => {
    if (!box.current) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBoxWidth(entry.contentRect.width)
    })
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [])
  /* only the iframe showing now is heard: each sheet has an iframe of its own, so a
     report from one this thumb replaced comes from another window */
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const shown = frame.current
      const size = reportedSize(event.data)
      if (!size || !shown || event.source !== shown.contentWindow) return
      setMeasured(size)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  const ready = !!measured && boxWidth > 0
  const sheetWidth = Math.max(loaded.width, measured?.width ?? 0)
  const sheetHeight = Math.max(loaded.height, measured?.height ?? 0)
  const scale = boxWidth > 0 ? Math.min(boxWidth / sheetWidth, height / sheetHeight) : 1
  return (
    <div ref={box} className="size-full" data-component-thumb={ready ? 'ready' : 'loading'}>
      {boxWidth > 0 && (
        <iframe
          ref={frame}
          data-sheet-key={sheetKey}
          title={title}
          sandbox="allow-scripts"
          srcDoc={loaded.html}
          tabIndex={-1}
          className="pointer-events-none absolute top-1/2 left-1/2 origin-center border-0 bg-surface"
          style={{
            width: sheetWidth,
            height: sheetHeight,
            transform: `translate(-50%, -50%) scale(${scale})`,
          }}
        />
      )}
    </div>
  )
}
