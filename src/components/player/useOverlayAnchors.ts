import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { opensOverlay, overlaySettings, type Interaction } from '../../../shared/prototype'
import { sanitizeRect } from '../../lib/prototypePlayer'
import type { OverlayAnchor, Point } from './entries'
import type { PlayerFlow } from './usePlayerFlow'
import type { ScreenGeometry } from './useScreenLayout'

function stageOrigin(stage: HTMLDivElement): Point {
  const rect = stage.getBoundingClientRect()
  return { x: rect.left - stage.scrollLeft, y: rect.top - stage.scrollTop }
}

function overlayStagePosition(
  source: HTMLDivElement | undefined,
  trigger: Point,
  offset: Point,
  origin: Point,
): Point | undefined {
  const iframe = source?.querySelector('iframe')
  if (!iframe) return undefined
  const r = iframe.getBoundingClientRect()
  const scale = iframe.offsetWidth ? r.width / iframe.offsetWidth : 1
  return {
    x: r.left - origin.x + (trigger.x + offset.x) * scale,
    y: r.top - origin.y + (trigger.y + offset.y) * scale,
  }
}

/** Keeps overlays that open at their trigger beside it, while it scrolls or its screen moves. */
export function useOverlayAnchors(
  stageRef: RefObject<HTMLDivElement | null>,
  { stackRef, overlaysRef, anchorPoints, wrappers, frameById }: PlayerFlow,
  geometryOf: ScreenGeometry['geometryOf'],
) {
  const placementFrame = useRef<number | null>(null)

  function place() {
    const stage = stageRef.current
    if (!stage || !anchorPoints.current.size) return
    const origin = stageOrigin(stage)
    let sourceIsAnimating = false
    for (const { key, anchor, overlay } of overlaysRef.current) {
      const trigger = anchorPoints.current.get(key)
      const wrapper = wrappers.current.get(key)
      if (!anchor || !overlay || !trigger || !wrapper?.querySelector('iframe')) continue
      const source = wrappers.current.get(anchor.senderKey)
      if (!source) continue
      const position = overlayStagePosition(source, trigger, overlay.offset, origin)
      if (!position) continue
      wrapper.style.left = `${position.x}px`
      wrapper.style.top = `${position.y}px`
      sourceIsAnimating ||= source.getAnimations().some(({ playState }) => playState === 'running')
    }
    if (sourceIsAnimating && placementFrame.current === null) {
      placementFrame.current = requestAnimationFrame(() => {
        placementFrame.current = null
        place()
      })
    }
  }

  useLayoutEffect(place)
  useEffect(
    () => () => {
      if (placementFrame.current !== null) cancelAnimationFrame(placementFrame.current)
      placementFrame.current = null
    },
    [],
  )

  /** Where an interaction's overlay is to open; nothing when it does not open at its trigger. */
  function anchorFor(i: Interaction, rawRect: unknown, senderKey: number, id?: number): OverlayAnchor | undefined {
    if (!opensOverlay(i.action)) return undefined
    const settings = overlaySettings(i)
    if (settings.position !== 'anchor') return undefined
    const rect = sanitizeRect(rawRect)
    const stage = stageRef.current
    const base = geometryOf(frameById(stackRef.current.at(-1)!.frameId))
    if (!rect || !stage || !base || !base.scale) return undefined
    const position = overlayStagePosition(wrappers.current.get(senderKey), rect, settings.offset, stageOrigin(stage))
    if (!position) return undefined
    return {
      id: Number.isSafeInteger(id) ? id : undefined,
      senderKey,
      trigger: rect,
      initialBasePoint: { x: (position.x - base.box.left) / base.scale, y: (position.y - base.box.top) / base.scale },
    }
  }

  /** A screen says where a trigger it was asked to track has gone. */
  function moveTrigger(overlayKey: number, senderKey: number, rawRect: unknown) {
    const overlay = overlaysRef.current.find(({ key }) => key === overlayKey)
    if (overlay?.anchor?.senderKey !== senderKey || !anchorPoints.current.has(overlay.key)) return
    const rect = sanitizeRect(rawRect)
    if (!rect) return
    anchorPoints.current.set(overlay.key, rect)
    place()
  }

  return { place, anchorFor, moveTrigger }
}
