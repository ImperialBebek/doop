import { useLayoutEffect, useState, type RefObject } from 'react'
import type { Frame } from '../../../shared/types'
import {
  readProtoScaling,
  saveProtoScaling,
  screenLayout,
  type ProtoScaling,
  type StageBox,
} from '../../lib/prototypePlayer'

/** The width a vertical scrollbar takes inside `host`: 0 where scrollbars overlay the content. */
function scrollbarWidth(host: HTMLElement): number {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:absolute;visibility:hidden;overflow:scroll;width:100px;height:100px'
  host.append(probe)
  const width = probe.offsetWidth - probe.clientWidth
  probe.remove()
  return width
}

/** How large screens are drawn in the space between the player's bar and its pager. */
export function useScreenLayout(stageRef: RefObject<HTMLDivElement | null>) {
  /* Measure the space available to screens after the shell has taken its share. */
  const [viewport, setViewport] = useState<{ w: number; h: number } | null>(null)
  /* what a vertical scrollbar takes from a scrolling screen's width (0 where
     scrollbars overlay the content) */
  const [scrollbar, setScrollbar] = useState(0)
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = () => setViewport({ w: stage.clientWidth, h: stage.clientHeight })
    setScrollbar(scrollbarWidth(stage))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [stageRef])

  const [scaling, setScalingState] = useState(readProtoScaling)
  const setScaling = (next: ProtoScaling) => {
    saveProtoScaling(next)
    setScalingState(next)
  }

  const stage = viewport ?? { w: 0, h: 0 }
  const layoutOf = (frame: Frame) => screenLayout(frame, stage, scaling, scrollbar)

  /** Where a base screen is drawn on the stage; null until the stage is measured. */
  function geometryOf(frame: Frame | undefined): { box: StageBox; scale: number } | null {
    if (!frame || !viewport) return null
    const layout = layoutOf(frame)
    const width = Math.round(layout.width * layout.scale)
    const height = Math.round(layout.height * layout.scale)
    const centred = !layout.scrolls
    const left = centred ? (viewport.w - width) / 2 : Math.max(0, (viewport.w - width) / 2)
    const top = centred ? (viewport.h - height) / 2 : Math.max(0, (viewport.h - height) / 2)
    return { box: { left, top, width, height }, scale: layout.scale }
  }

  return { measured: !!viewport, stage, scaling, setScaling, layoutOf, geometryOf }
}

export type ScreenGeometry = ReturnType<typeof useScreenLayout>
