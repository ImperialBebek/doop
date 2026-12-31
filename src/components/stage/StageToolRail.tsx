import type { ReactNode } from 'react'
import { useCanvasLayout } from '../../hooks/use-mobile'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { chordHint } from '../../lib/actions/chords'
import { MOD_KEY } from '../../lib/keys'
import { roleOf, toolAllowed, useStore } from '../../lib/store'
import { isCreationTool, TOOLS, type Tool } from '../../lib/tools'
import { cn } from '../../lib/utils'
import type { useCanvasDrawing } from '../CanvasDrawing'
import {
  BoxIcon,
  CircleIcon,
  CommentIcon,
  CursorIcon,
  EditModeIcon,
  FrameIcon,
  HandIcon,
  PrototypeModeIcon,
  SectionIcon,
  TextIcon,
  VectorIcon,
  ZoomInIcon,
} from '../ui/icons'
import { Pressable } from '../ui/pressable'
import { Toolbar, ToolbarButton, ToolbarDivider, ToolbarHighlight } from '../ui/toolbar'
import { Tooltip } from '../ui/tooltip'

type PathDrawing = Pick<ReturnType<typeof useCanvasDrawing>, 'pathActive' | 'canFinishPath' | 'finish' | 'cancel'>

const TOOL_ICONS: Record<Tool, ReactNode> = {
  select: <CursorIcon />,
  hand: <HandIcon />,
  zoom: <ZoomInIcon />,
  comment: <CommentIcon />,
  rectangle: <BoxIcon />,
  circle: <CircleIcon />,
  path: <VectorIcon />,
  text: <TextIcon />,
  frame: <FrameIcon />,
  section: <SectionIcon />,
}

/** The tool rail: a vertical island to the right of the Layers panel on desktop
 *  (the page sets --rail-left and --chrome-top), the same island
 *  on its side, centred 8px off the bottom, on phones and tablets: the zoom
 *  pill, the working-now line and the access banner stack from its 48px top. */
export function StageToolRail({
  drawing,
  pageLoading,
  docked,
  hidden,
  panelShortcuts,
}: {
  drawing: PathDrawing
  pageLoading: boolean
  docked: boolean
  hidden: boolean
  panelShortcuts?: ReactNode
}) {
  const t = useT()
  const isPhone = useCanvasLayout() === 'phone'
  const tool = useStore((s) => s.tool)
  const setTool = useStore((s) => s.setTool)
  /* view links get Select and Hand, comment links add the Comment tool */
  const role = useStore(roleOf)
  return (
    <div
      className={cn(
        'absolute bottom-[calc(8px+env(safe-area-inset-bottom))] left-1/2 z-[35] -translate-x-1/2',
        'desktop:pointer-events-none desktop:top-[var(--chrome-top,0px)] desktop:bottom-0 desktop:left-[var(--rail-left,14px)] desktop:w-10 desktop:translate-x-0',
        hidden && 'hidden',
      )}
    >
      {!pageLoading && isCreationTool(tool) && <DrawingHint tool={tool} drawing={drawing} docked={docked} />}
      {/* Constrain the stack to the canvas, leaving the hint outside the scroller.
          The padding gives the floating islands room to cast their shadows. */}
      <div
        className={cn(
          'desktop:h-full desktop:overflow-y-auto desktop:[scrollbar-width:none]',
          !docked && 'desktop:-mx-10 desktop:scroll-py-4 desktop:px-10 desktop:py-2.5',
        )}
      >
        <div
          data-canvas-tool-rail
          className={cn('flex flex-col [&>*]:pointer-events-auto', docked ? 'min-h-full' : 'gap-2.5')}
        >
          {panelShortcuts}
          <Toolbar
            aria-label={t('stage.canvasTools')}
            inert={pageLoading}
            aria-orientation={isPhone ? 'horizontal' : 'vertical'}
            className={cn(
              'shrink-0 phone:h-10 desktop:w-10 desktop:flex-col',
              pageLoading && 'opacity-40',
              docked &&
                'desktop:grow desktop:rounded-none desktop:border-r desktop:border-line-soft desktop:shadow-none',
            )}
          >
            {/* one fill slides between tools; the buttons themselves stay
              transparent so the pill is the only thing that moves */}
            <ToolbarHighlight activeKey={tool} />
            {TOOLS.filter((entry) => entry.id !== 'comment' && entry.id !== 'zoom' && toolAllowed(entry.id, role)).map(
              (entry) => (
                <Tooltip
                  key={entry.id}
                  label={t('stage.toolTooltip', { label: t(entry.label), key: chordHint(entry) })}
                  side="right"
                >
                  <ToolbarButton
                    aria-label={t(entry.label)}
                    aria-pressed={tool === entry.id}
                    className="z-[1] hover:bg-transparent aria-pressed:text-ink"
                    onClick={() => setTool(entry.id)}
                  >
                    {TOOL_ICONS[entry.id]}
                  </ToolbarButton>
                </Tooltip>
              ),
            )}
            <ToolbarDivider className="desktop:mx-0 desktop:my-1 desktop:h-px desktop:w-[18px]" />
            <ModeSwitch canComment={toolAllowed('comment', role)} />
          </Toolbar>
        </div>
      </div>
    </div>
  )
}

/** What the drawing tool in hand does, and a path's Finish and Cancel. */
function DrawingHint({ tool, drawing, docked }: { tool: Tool; drawing: PathDrawing; docked: boolean }) {
  const t = useT()
  return (
    <div
      data-drawing-hint
      className={cn(
        'pointer-events-auto absolute bottom-full left-1/2 mb-2 flex w-max max-w-[min(340px,90vw)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-pill bg-surface px-3 py-2 text-center text-label text-ink-soft shadow-pop desktop:top-0 desktop:bottom-auto desktop:left-full desktop:mb-0 desktop:ml-2.5 desktop:translate-x-0 desktop:justify-start desktop:text-left',
        !docked && 'desktop:mt-2.5',
      )}
    >
      <span>
        {tool === 'path'
          ? t('stage.hintPath')
          : tool === 'text'
            ? t('stage.hintText', { mod: MOD_KEY })
            : tool === 'circle'
              ? t('stage.hintCircle')
              : tool === 'section'
                ? t('stage.hintSection')
                : t('stage.hintShape')}
      </span>
      {drawing.pathActive && (
        <>
          <Pressable
            layout="inline"
            focus="ring"
            className="font-semibold text-brand disabled:opacity-40"
            disabled={!drawing.canFinishPath}
            onClick={drawing.finish}
          >
            {t('stage.finishPath')}
          </Pressable>
          <Pressable layout="inline" focus="ring" onClick={drawing.cancel}>
            {t('common.cancel')}
          </Pressable>
        </>
      )}
    </div>
  )
}

type Mode = 'edit' | 'prototype' | 'comment'

const MODES: { id: Mode; label: PlainMessageKey; icon: ReactNode }[] = [
  { id: 'edit', label: 'stage.modeEdit', icon: <EditModeIcon /> },
  { id: 'prototype', label: 'stage.modePrototype', icon: <PrototypeModeIcon /> },
  { id: 'comment', label: 'stage.modeComment', icon: <CommentIcon /> },
]

/** Use one tab stop for the mode group and keep mode selection separate from tool highlighting. */
function ModeSwitch({ canComment }: { canComment: boolean }) {
  const t = useT()
  const mode = useStore((s): Mode => (s.tool === 'comment' ? 'comment' : s.prototypeMode ? 'prototype' : 'edit'))
  const pick = (next: Mode) => {
    const s = useStore.getState()
    if (next === 'comment') return s.setTool('comment')
    s.setPrototypeMode(next === 'prototype')
    if (s.tool === 'comment') s.setTool('select')
  }
  const modes = MODES.filter((m) => m.id !== 'comment' || canComment)
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step =
      e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    e.preventDefault()
    /* only the visible radios: the phone strip hides Edit and Prototype */
    const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')].filter((r) => r.offsetParent)
    const at = radios.indexOf(document.activeElement as HTMLElement)
    const next = radios[(at + step + radios.length) % radios.length]
    next?.focus()
    next?.click()
  }
  return (
    <div
      role="radiogroup"
      aria-label={t('stage.canvasMode')}
      className="flex items-center gap-0.5 desktop:flex-col"
      onKeyDown={onKeyDown}
    >
      {modes.map((m) => (
        <Tooltip key={m.id} label={t(m.label)} side="right">
          <ToolbarButton
            role="radio"
            aria-label={t(m.label)}
            aria-checked={mode === m.id}
            tabIndex={mode === m.id ? 0 : -1}
            className={cn(
              'aria-checked:bg-surface aria-checked:text-ink aria-checked:shadow-ring',
              m.id !== 'comment' && 'max-sm:hidden',
            )}
            onClick={() => pick(m.id)}
          >
            {m.icon}
          </ToolbarButton>
        </Tooltip>
      ))}
    </div>
  )
}
