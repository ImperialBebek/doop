import type { Frame } from '../../../shared/types'
import type { usePlayerFullScreen } from '../../hooks/use-player-full-screen'
import { postToFrame } from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import { prototypePath } from '../../lib/prototype'
import type { ProtoScaling } from '../../lib/prototypePlayer'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { IconButton } from '../ui/icon-button'
import {
  ArrowLeftIcon,
  CommentIcon,
  ExitFullScreenIcon,
  ExportIcon,
  FullScreenIcon,
  HistoryIcon,
  HotspotIcon,
  XIcon,
} from '../ui/icons'
import { FrameMenu, ScalingMenu } from './PlayerMenus'
import { chromeOff, playerBtn } from './playerStyles'
import type { PlayerComments } from './usePlayerComments'
import type { PlayerFlow } from './usePlayerFlow'

/** The bar over the screens: which one shows, Back and Restart, and what the viewer can switch. */
export function PlayerBar({
  flow,
  shownFrame,
  comments,
  fullScreen,
  scaling,
  onScaling,
  hidden,
  onClose,
}: {
  flow: PlayerFlow
  shownFrame: Frame | undefined
  comments: PlayerComments
  fullScreen: ReturnType<typeof usePlayerFullScreen>
  scaling: ProtoScaling
  onScaling: (next: ProtoScaling) => void
  hidden: boolean
  onClose?: () => void
}) {
  const t = useT()
  const canvasId = useStore((s) => s.canvas?.id)
  const currentFrameId = flow.stack.at(-1)!.frameId
  function flashHotspots() {
    for (const win of flow.windows.current.values()) postToFrame(win, { type: 'doop:proto-hotspots' })
  }
  return (
    <div
      className={cn(
        'relative z-10 flex h-10 shrink-0 items-center justify-between gap-2 border-b border-white/10 px-2 text-code-ink',
        hidden && chromeOff,
      )}
      data-proto-bar=""
    >
      <div className="flex min-w-0 items-center gap-1">
        <FrameMenu
          currentId={shownFrame?.id}
          onSection={(section) => flow.openSection(section, 'instant', 0)}
          label={shownFrame?.name ?? t('panels.protoMissing')}
          /* the screen already shown: picking it again only closes an overlay over it */
          onPick={(id) => {
            if (id !== currentFrameId) flow.navigate(id, 'instant', 0)
            else if (flow.overlays.length) flow.closeAllOverlays()
          }}
        />
        <IconButton
          size="sm"
          className={playerBtn}
          aria-label={t('common.back')}
          disabled={flow.stack.length < 2 && !flow.overlays.length}
          onClick={() => flow.back()}
        >
          <ArrowLeftIcon size="rail" />
        </IconButton>
        <IconButton size="sm" className={playerBtn} aria-label={t('panels.protoRestart')} onClick={flow.restart}>
          <HistoryIcon size="rail" />
        </IconButton>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <IconButton size="sm" className={playerBtn} aria-label={t('panels.protoHotspots')} onClick={flashHotspots}>
          <HotspotIcon size="rail" />
        </IconButton>
        {comments.canComment && (
          <IconButton
            size="sm"
            className={cn(playerBtn, comments.on && 'bg-white/15 text-code-ink')}
            aria-label={t('panels.protoComments')}
            aria-pressed={comments.on}
            title={t('panels.protoCommentsTitle')}
            data-proto-comments=""
            onClick={comments.toggle}
          >
            <CommentIcon size="rail" />
          </IconButton>
        )}
        <ScalingMenu scaling={scaling} onChange={onScaling} />
        {fullScreen.available && (
          <IconButton
            size="sm"
            className={playerBtn}
            aria-label={t(fullScreen.on ? 'panels.protoExitFullScreen' : 'panels.protoFullScreen')}
            title={t(fullScreen.on ? 'panels.protoExitFullScreenTitle' : 'panels.protoFullScreenTitle')}
            data-proto-full-screen=""
            onClick={fullScreen.toggle}
          >
            {fullScreen.on ? <ExitFullScreenIcon size="rail" /> : <FullScreenIcon size="rail" />}
          </IconButton>
        )}
        {onClose && canvasId && (
          <IconButton
            size="sm"
            className={playerBtn}
            aria-label={t('panels.protoNewTab')}
            onClick={() => window.open(prototypePath(canvasId, currentFrameId), '_blank', 'noopener')}
          >
            <ExportIcon size="rail" />
          </IconButton>
        )}
        {onClose && (
          <IconButton
            size="sm"
            className={playerBtn}
            aria-label={t('panels.protoExit')}
            title={t('panels.protoExitTitle')}
            onClick={onClose}
          >
            <XIcon size="rail" />
          </IconButton>
        )}
      </div>
    </div>
  )
}
