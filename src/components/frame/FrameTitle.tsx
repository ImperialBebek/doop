import { useContext } from 'react'
import { createPortal } from 'react-dom'
import { rotatedBounds } from '../../../shared/frameRotation'
import type { Frame, Presence } from '../../../shared/types'
import { sizeLabel } from '../../lib/elementResize'
import { isGithubFrame, isGithubPlaceholder } from '../../lib/github'
import { useT } from '../../lib/i18n'
import type { State } from '../../lib/store'
import { isSyncedFrame } from '../../lib/sync'
import { cn } from '../../lib/utils'
import { AgentIcon } from '../AgentIcon'
import { FrameApprovalBadge } from '../FrameApproval'
import { FrameLabelLayer } from '../FrameLabelLayer'
import { EditIcon, GithubIcon, LockIcon, SyncIcon } from '../ui/icons'
import { Tooltip } from '../ui/tooltip'

/* screen px between a frame's name and its top edge, at every zoom */
const LABEL_GAP = 6

/** The world y of the lowest point a frame reaches, turned or not. */
function badgeBottom(frame: Frame): number {
  const b = rotatedBounds(frame, frame.rotation ?? 0)
  return b.y + b.height
}

const EDITOR_CHIP =
  'inline-flex items-center gap-1 rounded-full px-[7px] py-0.5 text-micro font-semibold text-white animate-[chip-in_0.25s_ease] @max-[180px]/title:px-[4px] @max-[180px]/title:py-[3px]'
/* a frame narrower on screen than a chip's words keeps only its icon, so
   neighbouring frames' chips never run into each other */
const EDITOR_CHIP_TEXT = '@max-[180px]/title:hidden'

export function FrameSizeBadge({ frame }: { frame: Frame }) {
  const labelLayer = useContext(FrameLabelLayer)
  if (!labelLayer) return null
  return createPortal(
    <div
      data-frame-size=""
      /* screen px, under the frame's bottom edge and centred on it,
                   the way an element's size badge sits */
      className="pointer-events-none absolute whitespace-nowrap rounded-tag bg-[rgb(60,130,246)] px-2 py-1 text-label font-medium text-white tabular-nums"
      style={{
        left: `calc(var(--vx, 0px) + ${frame.x + frame.width / 2}px * var(--zoom, 1))`,
        /* under the box the turned frame covers, so a turn never
                     leaves the badge across the frame */
        top: `calc(var(--vy, 0px) + ${badgeBottom(frame)}px * var(--zoom, 1))`,
        transform: `translate(-50%, ${LABEL_GAP + 4}px)`,
      }}
    >
      {sizeLabel(frame)}
    </div>,
    labelLayer,
  )
}

interface FrameTitleProps {
  frame: Frame
  editors: Presence[]
  stream: State['streams'][string] | undefined
  stack?: number
  cursor?: string
  onPointerDown: React.PointerEventHandler<HTMLDivElement>
  onHover: (hovered: boolean) => void
}

export function FrameTitle({ frame, editors, stream, stack, cursor, onPointerDown, onHover }: FrameTitleProps) {
  const t = useT()
  return (
    <div
      /* the Stage reads this off the press target */
      data-frame-locked={frame.locked ? '' : undefined}
      data-frame-title=""
      /* inside the frame's box, so the name stacks with its own frame:
               a frame added later covers it, an earlier one never does. It is
               counter-scaled from its bottom-left corner to screen px, so it
               sits a fixed gap above the frame's top-left corner and, its box
               pre-widened by the zoom, never runs past the frame's right edge.
               Below 180px on screen (a container query on that width) the
               editor chips drop their words and move to the front, so on a
               zoomed-out canvas it is the name and badges that get cut off */
      className="@container/title pointer-events-auto absolute bottom-full left-0 flex origin-bottom-left cursor-default select-none items-center gap-2 overflow-hidden whitespace-nowrap text-label/4.5 font-semibold text-ink-soft"
      style={{
        width: 'calc(100% * var(--zoom, 1))',
        transform: `scale(calc(1 / var(--zoom, 1))) translateY(-${LABEL_GAP}px)`,
        cursor,
        /* the frame's place in the stack, while its wrapper gives it up */
        zIndex: stack,
      }}
      onPointerDown={onPointerDown}
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      {frame.locked && (
        <Tooltip label={t('stage.lockedTip')} side="top" align="start">
          <span className="flex shrink-0 items-center text-ink-faint">
            <LockIcon width={11} height={11} />
          </span>
        </Tooltip>
      )}
      {isSyncedFrame(frame.html) && (
        <Tooltip label={t('stage.syncedTip')} side="top" align="start">
          <span className="flex shrink-0 items-center text-brand">
            <SyncIcon width={11} height={11} />
          </span>
        </Tooltip>
      )}
      {isGithubFrame(frame.html) && (
        <Tooltip
          label={isGithubPlaceholder(frame.html) ? t('stage.githubPlaceholderTip') : t('stage.githubImportedTip')}
          side="top"
          align="start"
        >
          <span
            className={cn(
              'flex shrink-0 items-center',
              isGithubPlaceholder(frame.html) ? 'text-ink-faint' : 'text-brand',
            )}
          >
            <GithubIcon width={11} height={11} />
          </span>
        </Tooltip>
      )}
      <span className="min-w-0 truncate desktop:[[data-hide-frame-names]_&]:hidden">{frame.name}</span>
      <FrameApprovalBadge frame={frame} />
      <span className="flex shrink-0 gap-1 @max-[180px]/title:order-first">
        {stream && (
          <span
            className={EDITOR_CHIP}
            style={{ background: stream.color }}
            title={t('stage.isDesigning', { name: stream.name })}
          >
            <AgentIcon name={stream.name} size={9} color="#fff" />
            <span className={EDITOR_CHIP_TEXT}>
              {t('stage.isDesigning', { name: stream.name })}
              <span className="after:content-['…'] after:[animation:ellipsis_1.2s_steps(4)_infinite]" />
            </span>
          </span>
        )}
        {editors
          .filter((p) => p.name !== stream?.name)
          .map((p) => (
            <span key={p.clientId} className={EDITOR_CHIP} style={{ background: p.color }} title={p.name}>
              {p.kind === 'agent' ? (
                <AgentIcon name={p.name} brand={p.brand} size={9} color="#fff" />
              ) : (
                <EditIcon size={9} />
              )}
              <span className={EDITOR_CHIP_TEXT}>{p.name}</span>
            </span>
          ))}
      </span>
    </div>
  )
}
