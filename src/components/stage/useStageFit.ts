import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { MAX_ZOOM, MIN_ZOOM } from '../../lib/layoutZoom'
import { currentPageCanvas } from '../../lib/pages'
import { pageSections } from '../../lib/sectionEdits'
import { selectedSections } from '../../lib/sections'
import { useStore } from '../../lib/store'
import { fitBox, fitColumnStart, type StageInsets, type WorldBox } from '../../lib/viewFit'

/** Fits frames into the part of the stage that the panels leave open. */
export function useStageFit(ref: RefObject<HTMLDivElement | null>, insets: StageInsets) {
  const setViewport = useStore((s) => s.setViewport)
  /* read by the fit callbacks, which outlive a render */
  const insetsRef = useRef(insets)
  /* Opening a panel changes the available viewport. Refit after layout settles. */
  const refitRef = useRef<(() => void) | null>(null)
  const sizeRef = useRef({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    const size = { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 }
    const changed =
      (Object.keys(insets) as (keyof StageInsets)[]).some((k) => insets[k] !== insetsRef.current[k]) ||
      size.width !== sizeRef.current.width ||
      size.height !== sizeRef.current.height
    insetsRef.current = insets
    sizeRef.current = size
    const refit = refitRef.current
    refitRef.current = null
    if (refit && changed) refit()
  })
  useLayoutEffect(
    () =>
      useStore.subscribe((s, prev) => {
        if (s.canvas?.id !== prev.canvas?.id || s.activePageId !== prev.activePageId) refitRef.current = null
      }),
    [],
  )

  /* the camera that fits a world box into the open part of the stage */
  const fitView = useCallback(
    (el: HTMLElement, box: WorldBox, maxZoom: number) =>
      fitBox(box, { width: el.clientWidth, height: el.clientHeight }, insetsRef.current, {
        min: MIN_ZOOM,
        max: Math.min(MAX_ZOOM, maxZoom),
      }),
    [],
  )

  /** Fits one frame, and once more if a panel that opens with it changes the room left. */
  const fitFrame = useCallback(
    (frame: WorldBox) => {
      const refit = () => {
        if (ref.current) setViewport(fitView(ref.current, frame, 1))
      }
      refit()
      refitRef.current = refit
    },
    [ref, setViewport, fitView],
  )

  /* fit a set of frames (with their name labels above) into the open part
     of the view; an empty set resets to the origin at 100% */
  const fitFrames = useCallback(
    (frames: WorldBox[], entering = false) => {
      const el = ref.current
      if (!el) return
      if (!frames.length) {
        const { left, top } = insetsRef.current
        setViewport({ x: left + 80, y: top + 80, zoom: 1 })
        return
      }
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let columnLeft = -Infinity
      let columnRight = Infinity
      for (const f of frames) {
        const right = f.x + f.width
        minX = Math.min(minX, f.x)
        minY = Math.min(minY, f.y - 30)
        maxX = Math.max(maxX, right)
        maxY = Math.max(maxY, f.y + f.height)
        if (entering) {
          columnLeft = Math.max(columnLeft, f.x)
          columnRight = Math.min(columnRight, right)
        }
      }
      const box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      const start =
        entering && columnLeft < columnRight
          ? fitColumnStart(box, { width: el.clientWidth, height: el.clientHeight }, insetsRef.current, {
              min: MIN_ZOOM,
              max: 1,
            })
          : null
      setViewport(start ?? fitView(el, box, 1.25))
    },
    [ref, setViewport, fitView],
  )

  const fit = useCallback(() => {
    const c = currentPageCanvas()
    if (c) fitFrames([...c.frames, ...(pageSections(useStore.getState()) ?? [])])
  }, [fitFrames])

  /* zoom to the selected frames — with nothing selected there is nothing to
     fit, so the view stays put */
  const fitSelection = useCallback(() => {
    const state = useStore.getState()
    const sections = selectedSections(state)
    if (sections.length) return fitFrames(sections)
    const { selectedIds } = state
    const frames = currentPageCanvas()?.frames.filter((f) => selectedIds.includes(f.id)) ?? []
    if (frames.length) fitFrames(frames)
  }, [fitFrames])

  return { insetsRef, fitView, fitFrame, fitFrames, fit, fitSelection }
}

export type StageFit = ReturnType<typeof useStageFit>
