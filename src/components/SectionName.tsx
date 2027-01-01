import { memo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { CanvasSection } from '../../shared/types'
import { useT } from '../lib/i18n'
import { isComposingEnter } from '../lib/keys'
import { sectionPaint } from '../lib/sectionPaint'
import { changeSection } from '../lib/sections'
import { useStore } from '../lib/store'
import { SectionIcon } from './ui/icons'
import { Input } from './ui/input'

export const SectionMarker = memo(function SectionMarker({ section }: { section: CanvasSection }) {
  const tokens = useStore((s) => s.canvas?.tokens)
  const fill = sectionPaint(section, tokens).color
  const color = fill && `color-mix(in srgb, ${fill} 60%, var(--ink))`
  return <SectionIcon size="rail" className="flex-none text-ink-faint" style={{ color }} />
})

// iOS needs focus during the menu tap. Radix defers onCloseAutoFocus to a later task.
export function useSectionMenuRename(rename: () => void) {
  const pending = useRef(false)
  return {
    requestRename: () => {
      pending.current = true
    },
    onOpenChange: (open: boolean) => {
      if (!open && pending.current) queueMicrotask(() => flushSync(rename))
    },
    onCloseAutoFocus: (event: Event) => {
      if (!pending.current) return
      pending.current = false
      event.preventDefault()
    },
  }
}

export function SectionName({
  section,
  done,
  sidebar,
}: {
  section: CanvasSection
  done?: () => void
  sidebar?: boolean
}) {
  const t = useT()
  const [draft, setDraft] = useState<{ original: string; value: string } | null>(null)
  return (
    <Input
      data-section-name={done ? '' : undefined}
      aria-label={done ? t('stage.sectionRename') : t('stage.sectionNameField')}
      variant="bare"
      inputSize="auto"
      className={
        sidebar
          ? 'h-6 min-w-0 flex-1 rounded-row bg-surface px-1 shadow-elevation-1-focus desktop:text-label'
          : done
            ? 'mx-2 h-7 w-44 text-inherit'
            : 'h-7 min-w-0 flex-1 truncate rounded-row px-1 font-medium hover:bg-sub focus:bg-surface focus:shadow-elevation-1-focus desktop:text-body phone:min-h-10'
      }
      autoFocus={!!done}
      maxLength={100}
      value={draft?.value ?? section.name}
      onChange={(e) => setDraft({ original: draft?.original ?? section.name, value: e.currentTarget.value })}
      onFocus={(e) => e.currentTarget.select()}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          e.currentTarget.value = section.name
          e.currentTarget.blur()
        }
        if (e.key === 'Enter' && !isComposingEnter(e)) e.currentTarget.blur()
      }}
      onBlur={(e) => {
        const name = e.currentTarget.value.trim()
        if (draft && name && name !== draft.original && name !== section.name) {
          if (section.name === draft.original) changeSection(section, { name })
          else useStore.getState().pushNotice(t('stage.sectionConflict'))
        }
        setDraft(null)
        done?.()
      }}
    />
  )
}
