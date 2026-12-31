import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { DEFAULT_SECTION_PADDING } from '../../../shared/sectionGeometry'
import type { CanvasSection } from '../../../shared/types'
import { useCamera } from '../../lib/camera'
import { useStore } from '../../lib/store'
import type { StageInsets } from '../../lib/viewFit'

type Title = { node: HTMLElement; section: CanvasSection; width: number }
const GAP = 8
const ROW = 28 + GAP

function positionTitles(titles: Title[], zoom: number) {
  const placed = []
  for (const { node, section, width } of titles) {
    const anchor = section.x * zoom
    let x = anchor
    let y = section.y * zoom - Math.max(ROW, 60 - (section.padding ?? DEFAULT_SECTION_PADDING) * zoom)
    for (const other of placed) {
      if (Math.abs(y - other.y) >= ROW || section.x + section.width > other.section.x) continue
      if (other.x - GAP >= anchor) x = Math.min(x, other.x - GAP - width)
    }
    for (const other of placed) {
      if (x < other.x + other.width + GAP && x + width + GAP > other.x) y = Math.min(y, other.y - ROW)
    }
    placed.push({ x, y, width, section })
    node.style.transform = `translate(${x}px,${y}px)`
  }
}

function revealName(input: HTMLInputElement, layer: HTMLElement, insets: StageInsets) {
  const bounds = layer.getBoundingClientRect()
  const field = input.getBoundingClientRect()
  function offset(start: number, end: number, low: number, high: number) {
    return start < low || end > high ? (low + high - start - end) / 2 : 0
  }
  const view = window.visualViewport
  const left = Math.max(bounds.left + insets.left, view?.offsetLeft ?? 0)
  const top = Math.max(bounds.top + insets.top, view?.offsetTop ?? 0)
  const right = Math.min(bounds.right - insets.right, view ? view.offsetLeft + view.width : window.innerWidth)
  const bottom = Math.min(bounds.bottom - insets.bottom, view ? view.offsetTop + view.height : window.innerHeight)
  const dx = offset(field.left, field.right, left, right)
  const dy = offset(field.top, field.bottom, top, bottom)
  if (!dx && !dy) return
  const { x, y, zoom } = useCamera.getState().viewport
  useStore.getState().setViewport({ x: x + dx, y: y + dy, zoom })
}

export function useSectionTitles(sections: readonly CanvasSection[], layer: HTMLElement | null, insets: StageInsets) {
  const container = useRef<HTMLDivElement>(null)
  const reveal = useEffectEvent((input: HTMLInputElement) => {
    if (layer) revealName(input, layer, insets)
  })
  useLayoutEffect(() => {
    const root = container.current
    if (!root || !sections.length) return
    const byNode = new Map<Element, Title>()
    const titles = sections.map((section, index) => {
      const node = root.children[index] as HTMLElement
      const title = { node, section, width: node.offsetWidth }
      byNode.set(node, title)
      return title
    })
    titles.sort(({ section: a }, { section: b }) => b.y - a.y || b.x - a.x || a.width * a.height - b.width * b.height)
    const update = () => positionTitles(titles, useCamera.getState().viewport.zoom)
    const onFocus = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLInputElement) || !target.parentElement) return
      const title = byNode.get(target.parentElement)
      if (!title) return
      // Autofocus runs before ResizeObserver moves the wider field clear of nearby titles.
      title.width = title.node.offsetWidth
      update()
      reveal(target)
    }
    // A phone keyboard can cover the field without resizing the stage.
    const onResize = () => {
      const field = document.activeElement
      if (field instanceof HTMLInputElement && root.contains(field)) reveal(field)
    }
    window.visualViewport?.addEventListener('resize', onResize)
    root.addEventListener('focusin', onFocus)
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) byNode.get(entry.target)!.width = entry.contentRect.width
      update()
    })
    const visibility = new IntersectionObserver((entries) => {
      for (const entry of entries) (entry.target as HTMLElement).inert = !entry.isIntersecting
    })
    for (const { node } of titles) {
      observer.observe(node)
      visibility.observe(node)
    }
    update()
    const unsubscribe = useCamera.subscribe(({ viewport }, previous) => {
      if (viewport.zoom !== previous.viewport.zoom) positionTitles(titles, viewport.zoom)
    })
    return () => {
      window.visualViewport?.removeEventListener('resize', onResize)
      root.removeEventListener('focusin', onFocus)
      unsubscribe()
      observer.disconnect()
      visibility.disconnect()
    }
  }, [sections, layer])
  return container
}
