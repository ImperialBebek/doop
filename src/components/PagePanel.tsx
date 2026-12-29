import { useLayoutEffect, type CSSProperties } from 'react'
import { canvasPages } from '../../shared/pages'
import { pageBackground } from '../../shared/pageBackground'
import { useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { setPageBackground } from '../lib/pageEdits'
import { beginMutation } from '../lib/editorMutation'
import { cn } from '../lib/utils'
import { Panel, PanelClose, PanelHeader, type PanelSurface } from './ui/panel'
import { ColorField } from './ui/property-field'
import { PageIcon } from './ui/icons'
import { useT } from '@/lib/i18n'

/** The page's own settings, in the properties slot while nothing is
 *  selected, as Figma's Design panel shows "Page" then: today the canvas
 *  color behind the page's frames. */
export function PagePanel({
  surface = 'floating',
  className,
  style,
}: {
  surface?: PanelSurface
  className?: string
  style?: CSSProperties
}) {
  const t = useT()
  const canvas = useStore((s) => s.canvas)
  const activePageId = useStore((s) => s.activePageId)
  const setOpen = useStore((s) => s.setPagePanelOpen)
  const setPreview = useStore((s) => s.setPageBackgroundPreview)
  const pages = canvas ? canvasPages(canvas) : []
  const page = pages.find((p) => p.id === activePageId) ?? pages[0]
  const background = pageBackground(page)
  // Don't carry a drag preview across pages or a saved background change.
  useLayoutEffect(() => () => setPreview(null), [canvas?.id, page?.id, background, setPreview])
  if (!canvas || !page) return null

  const paint = async (color: string | null) => {
    const { current: isCurrent } = beginMutation(canvas.id)
    try {
      await setPageBackground(canvas, page.id, color)
    } catch (error) {
      const what = t('inspector.pageBackgroundFailed')
      tellEditFailed(what, { error, canvasId: canvas.id, says: what, shown: isCurrent() })
    }
  }

  return (
    <Panel
      surface={surface}
      className={cn(
        surface === 'floating' && 'top-2.5 bottom-3.5 w-[244px] transition-[right] duration-150',
        surface === 'docked' && 'w-[244px] border-l',
        className,
      )}
      style={style}
    >
      <PanelHeader className="pl-2.5">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-label text-ink">
          <PageIcon size="rail" className="flex-none text-ink-faint" />
          <span className="truncate">{page.name}</span>
        </span>
        <PanelClose onClick={() => setOpen(false)} />
      </PanelHeader>
      <section className="border-b border-line-soft px-3 py-2">
        <h3 className="mb-1.5 flex h-5 items-center text-label font-normal text-ink-soft">
          {t('inspector.pageBackground')}
        </h3>
        {/* Protect typed drafts, but let Undo reach the canvas when focus returns to the swatch. */}
        <div
          className="flex"
          onKeyDown={(e) => {
            if (e.target instanceof HTMLInputElement) e.stopPropagation()
          }}
        >
          <ColorField
            key={page.id}
            label={t('inspector.pageBackground')}
            value={background}
            picker={{
              commitOnEnd: true,
              onPreview: (color) => setPreview(color ? { canvasId: canvas.id, pageId: page.id, color } : null),
            }}
            onCommit={(color) => void paint(color)}
          />
        </div>
      </section>
    </Panel>
  )
}
