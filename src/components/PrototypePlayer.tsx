import type { SectionDestination } from '../../shared/prototype'
import { useEffect, useRef, useState } from 'react'
import { defaultOverlay } from '../../shared/prototype'
import type { FrameMessage } from '../frame-runtime/protocol'
import { usePlayerFullScreen } from '../hooks/use-player-full-screen'
import { useT } from '../lib/i18n'
import { posthog } from '../lib/posthog'
import { fitScale, overlayPlacement, transitionFrames, type StageBox } from '../lib/prototypePlayer'
import { cn } from '../lib/utils'
import { CommentThreadLayer } from './FrameLabelLayer'
import type { Entry } from './player/entries'
import { Pager } from './player/Pager'
import { PlayerBar } from './player/PlayerBar'
import { ProtoScreen } from './player/ProtoScreen'
import { useNotice } from './player/useNotice'
import { useOverlayAnchors } from './player/useOverlayAnchors'
import { usePlayerActions } from './player/usePlayerActions'
import { usePlayerComments } from './player/usePlayerComments'
import { usePlayerFlow } from './player/usePlayerFlow'
import { usePlayerKeys } from './player/usePlayerKeys'
import { useScreenLayout } from './player/useScreenLayout'

/* a hair of the frame's own canvas around an overlay, so its edge reads */
const OVERLAY_FIT = 0.94

export function PrototypePlayer({
  startFrameId,
  startSection,
  onClose,
  syncUrl = false,
}: {
  startFrameId: string
  startSection?: SectionDestination
  onClose?: () => void
  syncUrl?: boolean
}) {
  const t = useT()

  /* one play of the prototype: Present on the canvas, or its own page */
  useEffect(() => {
    posthog.capture('prototype_played', { via: syncUrl ? 'prototype_page' : 'present' })
  }, [syncUrl])

  const stageRef = useRef<HTMLDivElement>(null)
  const [threadLayer, setThreadLayer] = useState<HTMLDivElement | null>(null)
  const [chromeHidden, setChromeHidden] = useState(false)
  const fullScreen = usePlayerFullScreen()
  const comments = usePlayerComments()
  const { notice, flash } = useNotice()
  const { measured, stage, scaling, setScaling, layoutOf, geometryOf } = useScreenLayout(stageRef)
  const flow = usePlayerFlow({ startFrameId, startSection, syncUrl, flash })
  const { frameById, stack, overlays, move, wrappers } = flow
  const anchors = useOverlayAnchors(stageRef, flow, geometryOf)
  const { run, release } = usePlayerActions(flow, anchors.anchorFor)
  const escape = usePlayerKeys({ flow, comments, fullScreen, release, onClose })

  const current = stack.at(-1)!
  const base: { entry: Entry; role: 'from' | 'to' | 'still' }[] = move
    ? [
        { entry: move.from, role: 'from' },
        { entry: move.to, role: 'to' },
      ]
    : [{ entry: current, role: 'still' }]
  const outgoingOnTop = move ? transitionFrames(move.transition, move.back).outgoingOnTop : false
  const shownFrame = frameById((move?.to ?? current).frameId)
  const baseFrame = frameById(current.frameId)
  const baseScale = baseFrame ? layoutOf(baseFrame).scale : 1
  const baseBox = geometryOf(baseFrame)?.box ?? { left: 0, top: 0, width: stage.w, height: stage.h }
  /* an overlay against an edge sits on the part of the screen in view */
  const visibleBase: StageBox = {
    left: Math.max(0, baseBox.left),
    top: Math.max(0, baseBox.top),
    width: Math.min(stage.w, baseBox.left + baseBox.width) - Math.max(0, baseBox.left),
    height: Math.min(stage.h, baseBox.top + baseBox.height) - Math.max(0, baseBox.top),
  }
  const screenProps = (entry: Entry) => ({
    screenKey: entry.key,
    frame: frameById(entry.frameId),
    takeFocus: () => flow.takeFocus(entry.key),
    register: (key: number, win: Window | null) => {
      if (win) flow.windows.current.set(key, win)
      else flow.windows.current.delete(key)
    },
    onFullScreen: () => {
      if (flow.topEntry()?.key === entry.key && fullScreen.available) fullScreen.toggle()
    },
    /* a side button let go over a screen, the covered ones included: a press
       that began before a step can come up on the screen it left */
    onSideButton: flow.sideStep,
    onMessage: (data: FrameMessage) => {
      /* a covered screen is switched off, but an action it sent before the
         switch reached it must not act over the screen on top */
      if (data.type === 'doop:proto-action') {
        if (flow.topEntry()?.key === entry.key) run(data, entry.key)
      } else if (data.type === 'doop:proto-anchor') anchors.moveTrigger(data.overlayKey, entry.key, data.rect)
      else if (data.type === 'doop:proto-release') release()
      /* Consume leftover wheel motion when the screen is larger than the player. */
      else if (data.type === 'doop:proto-wheel') {
        const { deltaX, deltaY } = data
        if (Number.isFinite(deltaX) && Number.isFinite(deltaY))
          wrappers.current.get(entry.key)?.scrollBy(deltaX, deltaY)
      }
      /* Escape with the focus in a screen: the same overlay-first path as a
         key pressed on the player itself */
      else if (data.type === 'doop:esc') escape()
    },
  })

  return (
    <div
      /* below the shell's tab strip, by the --app-inset contract (App.tsx);
         full screen, over it (the strip and the Windows caption buttons) */
      className={cn(
        'fixed inset-x-0 bottom-0 flex flex-col overflow-hidden bg-code',
        fullScreen.on ? 'top-0 z-[960]' : 'top-[var(--app-inset,0px)] z-[80]',
      )}
      role="dialog"
      aria-label={t('panels.protoAria', { name: shownFrame?.name ?? t('panels.protoMissingLower') })}
      /* Hidden controls keep their space so the screen does not jump. */
      onClick={(e) => {
        if (chromeHidden && e.target === e.currentTarget) setChromeHidden(false)
      }}
      data-prototype-player=""
    >
      <CommentThreadLayer.Provider value={threadLayer}>
        <PlayerBar
          flow={flow}
          shownFrame={shownFrame}
          comments={comments}
          fullScreen={fullScreen}
          scaling={scaling}
          onScaling={setScaling}
          hidden={chromeHidden}
          onClose={onClose}
        />
        {/* the screens: everything between the bar and the pager, which never cover them */}
        <div
          ref={stageRef}
          className="relative min-h-0 flex-1 overflow-hidden"
          data-proto-stage=""
          onScroll={anchors.place}
          onClick={(e) => {
            /* only the empty space around the screens: a click in a screen
               stays in its iframe, and comment threads sit in their own layer */
            const target = e.target as HTMLElement
            if (target !== e.currentTarget && !target.hasAttribute('data-proto-screen')) return
            /* a scrollable screen's wrapper: its scrollbars are not empty space */
            const { offsetX, offsetY } = e.nativeEvent
            if (offsetX >= target.clientWidth || offsetY >= target.clientHeight) return
            setChromeHidden((h) => !h)
          }}
        >
          {(measured ? base : []).map(({ entry, role }) => {
            const frame = frameById(entry.frameId)
            const layout = frame ? layoutOf(frame) : undefined
            return (
              <div
                key={entry.key}
                ref={(el) => {
                  if (el) wrappers.current.set(entry.key, el)
                  else wrappers.current.delete(entry.key)
                }}
                className={cn(
                  'absolute inset-0 grid',
                  /* Oversized screens must scroll from the top left or their start becomes unreachable. */
                  layout?.scrolls === false
                    ? 'place-content-center overflow-clip'
                    : scaling === 'auto'
                      ? 'place-items-center-safe overflow-x-clip overflow-y-auto'
                      : 'place-items-center-safe overflow-auto',
                )}
                data-proto-screen={entry.frameId}
                data-proto-role={role}
                onScroll={anchors.place}
                style={{
                  zIndex: role === 'from' ? (outgoingOnTop ? 2 : 1) : role === 'to' ? (outgoingOnTop ? 1 : 2) : 1,
                  /* the incoming screen stays hidden until its document has rendered */
                  visibility: role === 'to' && !move?.ready ? 'hidden' : undefined,
                }}
              >
                <ProtoScreen
                  {...screenProps(entry)}
                  layout={layout}
                  interactive={role !== 'from' && !overlays.length}
                  commenting={comments.on && role === 'still' && !overlays.length}
                  onNotice={flash}
                  onReady={flow.onScreenReady}
                />
              </div>
            )
          })}

          {(measured ? overlays : []).map((entry, index) => {
            const frame = frameById(entry.frameId)
            const settings = entry.overlay ?? defaultOverlay()
            /* a centred overlay fits the player; one placed against the
               screen or its trigger is drawn at the screen's own scale */
            const scale = !frame
              ? 1
              : settings.position === 'center'
                ? Math.min(baseScale, fitScale(frame, { w: stage.w * OVERLAY_FIT, h: stage.h * OVERLAY_FIT }))
                : baseScale
            const size = frame
              ? { width: Math.round(frame.width * scale), height: Math.round(frame.height * scale) }
              : { width: 0, height: 0 }
            const place = frame
              ? overlayPlacement(
                  settings.position,
                  settings.position === 'anchor' ? baseBox : visibleBase,
                  baseScale,
                  size,
                  entry.anchor?.initialBasePoint,
                )
              : null
            return (
              <div
                key={entry.key}
                className={cn('absolute inset-0 z-[5]', !place && 'grid place-items-center')}
                data-proto-layer=""
              >
                {/* behind the overlay, over the rest of the stage: the scrim
                    when it has a backdrop, else a clear layer, so a click
                    outside closes it (when it says so) and never reaches the
                    covered screen */}
                <div
                  className={cn('absolute inset-0', settings.backdrop && 'bg-black/45')}
                  data-proto-scrim=""
                  data-proto-backdrop={settings.backdrop ? '' : undefined}
                  onClick={settings.closeOutside ? flow.closeOverlay : undefined}
                />
                <div
                  ref={(el) => {
                    if (el) wrappers.current.set(entry.key, el)
                    else wrappers.current.delete(entry.key)
                  }}
                  className={cn(place ? 'absolute' : 'relative', 'shadow-pop')}
                  data-proto-overlay={entry.frameId}
                  data-proto-position={settings.position}
                  style={{
                    opacity: flow.readyOverlays.has(entry.key) ? 1 : 0,
                    ...(place ? { left: place.left, top: place.top } : {}),
                  }}
                >
                  <ProtoScreen
                    {...screenProps(entry)}
                    layout={frame ? { width: frame.width, height: frame.height, scale } : undefined}
                    interactive={index === overlays.length - 1}
                    commenting={comments.on && index === overlays.length - 1}
                    onNotice={flash}
                    onReady={() => flow.onOverlayReady(entry)}
                  />
                </div>
              </div>
            )
          })}

          {/* the composer and open threads: above the screens, unclipped by them */}
          <div
            ref={setThreadLayer}
            className="pointer-events-none absolute inset-0 z-[20]"
            data-proto-comment=""
            onKeyDown={(e) => e.stopPropagation()}
          />
          {notice && (
            <div className="absolute bottom-5 left-1/2 z-10 -translate-x-1/2 rounded-pill bg-black/70 px-3 py-1.5 text-body text-code-ink">
              {notice}
            </div>
          )}
        </div>
        <Pager
          frameId={(move?.to ?? current).frameId}
          hidden={chromeHidden}
          onStep={(id) => {
            /* the screen stepped to takes the keys, as one picked from the menu
               does: Enter or Space for the design never press the pager again */
            flow.handFocusOn()
            flow.navigate(id, 'instant', 0)
          }}
        />
      </CommentThreadLayer.Provider>
    </div>
  )
}
