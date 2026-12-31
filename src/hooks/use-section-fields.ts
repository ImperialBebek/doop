import { useLayoutEffect, useRef, useState } from 'react'
import { fitSectionContents, translateSection } from '../../shared/sectionGeometry'
import { sameSection } from '../../shared/sectionWrites'
import type { CanvasSection } from '../../shared/types'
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
  function number(key: Field) {
    return (value: number) => {
      const s = useStore.getState()
      if (s.activePageId !== pageId || !sameSection(selectedSection(s) ?? null, section)) return cancel()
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
    return {
      value: section[key] ?? null,
      picker: {
        commitOnEnd: true,
        onPreview(value: string | null) {
          if (!value) return cancel()
          if (!active.current) start()
          active.current?.preview.move({ changes: [{ after: { ...section, [key]: value } }], frames: [] })
        },
      },
      onCommit(value: string | null) {
        cancel()
        changeSection(section, { [key]: value ?? undefined })
      },
    }
  }
  return { scrub, number, color, paddingRevision }
}
