import { useLayoutEffect, useRef, useState } from 'react'
import { fitSectionContents, translateSection } from '../../shared/sectionGeometry'
import { sameSection } from '../../shared/sectionWrites'
import type { CanvasSection } from '../../shared/types'
import { colorLibrary, NO_TOKENS } from '../components/element/useTokenFields'
import { sectionPaint, sectionSwatch, sectionToken } from '../lib/sectionPaint'
import { beginSectionPreview, selectedSection } from '../lib/sectionEdits'
import { changeSection, commitSectionMove, type contentsOf } from '../lib/sections'
import { useStore } from '../lib/store'

type Field = 'x' | 'y' | 'width' | 'height' | 'fillOpacity' | 'strokeWidth' | 'borderRadius' | 'padding'
type Move = NonNullable<ReturnType<typeof fitSectionContents>>
type Contents = ReturnType<typeof contentsOf>

function fieldEdit(section: CanvasSection, contents: Contents, key: Field, value: number): Move {
  if (key === 'x' || key === 'y') {
    const delta = value - section[key]
    return translateSection(contents, key === 'x' ? delta : 0, key === 'y' ? delta : 0)
  }
  const after = { ...section, [key]: value }
  if (key === 'padding') {
    const fit = fitSectionContents(contents, after)
    if (fit) return fit
  }
  return { changes: [{ before: section, after }], frames: [] }
}

export function useSectionFields(section: CanvasSection, pageId: string, contents: Contents) {
  const canvasId = useStore((s) => s.canvas?.id)
  const tokens = useStore((s) => s.canvas?.tokens) ?? NO_TOKENS
  const paint = sectionPaint(section, tokens)
  const [paddingRevision, setPaddingRevision] = useState(0)
  const scrubbing = useRef(false)
  const active = useRef<{
    preview: ReturnType<typeof beginSectionPreview>
    move?: Move
  } | null>(null)
  function cancel() {
    active.current?.preview.clear()
    active.current = null
  }
  useLayoutEffect(() => cancel, [section.id, pageId])

  function start() {
    const preview = beginSectionPreview(pageId, cancel)
    active.current = { preview }
  }
  const scrub = {
    onStart() {
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
      scrubbing.current = true
      start()
    },
    onEnd(revert: boolean) {
      scrubbing.current = false
      const move = active.current?.move
      cancel()
      if (move && !revert) commitSectionMove(move)
    },
  }
  function current() {
    const state = useStore.getState()
    return (
      state.canvas?.id === canvasId &&
      state.activePageId === pageId &&
      sameSection(selectedSection(state) ?? null, section)
    )
  }
  function number(key: Field) {
    return (value: number) => {
      if (!current()) return cancel()
      const drag = active.current
      if (scrubbing.current && !drag) return
      const move = fieldEdit(section, contents, key, value)
      if (!drag) {
        if (move === 'conflict') setPaddingRevision((revision) => revision + 1)
        return commitSectionMove(move)
      }
      if (!drag.preview.move(move === 'conflict' ? { changes: [], frames: [] } : move)) return cancel()
      drag.move = move
    }
  }
  function color(key: 'color' | 'stroke') {
    const binding = key === 'color' ? 'colorToken' : 'strokeToken'
    const value = paint[key] ?? null
    function commit(patch: Partial<CanvasSection>) {
      cancel()
      if (current()) changeSection(section, patch)
    }
    function literal(hex: string | null) {
      if (key === 'stroke') return { stroke: hex ?? undefined, strokeToken: undefined }
      return {
        color: hex ?? undefined,
        colorToken: undefined,
        colorTokenOpacity: undefined,
        fillOpacity: section.fillOpacity ?? (hex ? paint.tokenOpacity : undefined),
      }
    }
    return {
      value,
      picker: {
        commitOnEnd: true,
        library: canvasId
          ? colorLibrary(
              { canvasId },
              tokens,
              section[binding],
              key === 'color' ? sectionSwatch(paint.color, section.fillOpacity ?? paint.tokenOpacity ?? 100) : value,
              (name) => {
                const resolved = sectionToken(useStore.getState().canvas?.tokens, name)
                if (!resolved) return
                commit(
                  key === 'color'
                    ? { color: resolved.hex, colorToken: name, colorTokenOpacity: resolved.opacity }
                    : { stroke: resolved.hex, strokeToken: name },
                )
              },
              () => commit(literal(value)),
            )
          : undefined,
        ...(key === 'color' && {
          alpha: paint.fillOpacity / 100,
          onPaint: (hex: string, alpha: number) => commit({ ...literal(hex), fillOpacity: Math.round(alpha * 100) }),
          onAlpha: (alpha: number) => commit({ fillOpacity: Math.round(alpha * 100) }),
        }),
        onPreview(hex: string | null) {
          if (!hex) return cancel()
          if (!active.current) start()
          active.current?.preview.move({ changes: [{ after: { ...section, ...literal(hex) } }], frames: [] })
        },
      },
      onCommit: (hex: string | null) => commit(literal(hex)),
    }
  }
  return { scrub, number, color, paddingRevision }
}
