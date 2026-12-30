import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { DOOP_ATTR } from '../../../shared/doopAttrs'
import type { SideButtonStep } from '../../../shared/prototype'
import type { Frame } from '../../../shared/types'
import type { FrameMessage, RuntimePortMessage } from '../../frame-runtime/protocol'
import { onFrameMessage, postToFrame } from '../../lib/frameBridge'
import { useComposedFrame } from '../../lib/frameCompose'
import { FRAME_BOOTSTRAP } from '../../lib/frameRuntime'
import { useT } from '../../lib/i18n'
import { frameHtmlReady } from '../../lib/pages'
import type { ScreenLayout } from '../../lib/prototypePlayer'
import { useStore } from '../../lib/store'
import { showFrames } from '../../lib/ws'
import { PrototypeComments } from '../PrototypeComments'
import { screenHasFocus } from './screenFocus'

let switchRequests = 0

/** One frame's document inside the player: boots the runtime, renders the
 *  frame's live HTML, then switches its prototype triggers on. */
export function ProtoScreen({
  screenKey,
  frame,
  layout,
  interactive,
  takeFocus,
  register,
  onReady,
  onMessage,
  onFullScreen,
  onSideButton,
  commenting,
  onNotice,
}: {
  screenKey: number
  frame: Frame | undefined
  /** the document's size and draw scale; undefined while the frame is gone */
  layout: ScreenLayout | undefined
  interactive: boolean
  /** true once when the overlay closed over this screen held the focus */
  takeFocus: () => boolean
  register: (key: number, win: Window | null) => void
  onReady: (key: number) => void
  onMessage: (data: FrameMessage) => void
  onFullScreen: () => void
  /** a mouse's Back or Forward button let go over this screen */
  onSideButton: (direction: SideButtonStep) => void
  /** the top screen while the viewer comments: clicks pin comments */
  commenting: boolean
  /** a line for the player's own notice, which shows over the player where the canvas's toast cannot */
  onNotice: (message: string) => void
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [booted, setBooted] = useState(false)
  /* each document the runtime has shown: comment pins are located again */
  const [rendered, setRendered] = useState(0)
  const [shown, setShown] = useState(false)
  const latest = useRef({ onReady, onMessage, onFullScreen, onSideButton, register, takeFocus })
  const t = useT()
  useLayoutEffect(() => {
    latest.current = { onReady, onMessage, onFullScreen, onSideButton, register, takeFocus }
  })

  /* the `doop:proto` switch this screen is waiting on, when its reply is
     also the moment the screen should take the focus */
  const focusOnSwitch = useRef<string | null>(null)
  useEffect(() => {
    const key = screenKey
    let first = true
    /* Side buttons can navigate outside the prototype. Accept them over the private runtime port only. */
    let port: MessagePort | null = null
    function onPortMessage(ev: MessageEvent) {
      const relay = ev.data as RuntimePortMessage | undefined
      if (relay?.event === 'prototype-fullscreen') return latest.current.onFullScreen()
      if (relay?.event !== 'side-button') return
      if (relay.direction === 'back' || relay.direction === 'forward') latest.current.onSideButton(relay.direction)
    }
    const screenWindow = () => iframeRef.current?.contentWindow
    const unsubscribe = onFrameMessage(screenWindow, (data) => {
      const win = screenWindow()
      if (!win) return
      if (data.type === 'doop:frame-ready') {
        if (!port) {
          const channel = new MessageChannel()
          channel.port1.onmessage = onPortMessage
          port = channel.port1
          postToFrame(win, { type: 'doop:runtime-port' }, [channel.port2])
        }
        latest.current.register(key, win)
        setBooted(true)
      } else if (data.type === 'doop:html-result') {
        setRendered((n) => n + 1)
        if (!first) return
        first = false
        setShown(true)
        latest.current.onReady(key)
      } else if (data.type === 'doop:proto-result') {
        if (data.reqId === focusOnSwitch.current) {
          focusOnSwitch.current = null
          iframeRef.current?.focus()
        }
      } else latest.current.onMessage(data)
    })
    return () => {
      unsubscribe()
      port?.close()
      latest.current.register(key, null)
    }
  }, [screenKey])

  /* Wait for the page's HTML before showing a screen. */
  const frameId = frame?.id
  const ready = useStore((s) => !frameId || frameHtmlReady(s, frameId))
  useEffect(() => (frameId ? showFrames([frameId]) : undefined), [frameId])
  /* the store holds the frame's source: the canvas's styles are composed in here */
  const { html } = useComposedFrame(frame?.html ?? '')
  useEffect(() => {
    /* every answer counts (see `rendered`), so this one is heard as a message, not awaited */
    if (booted && ready) postToFrame(iframeRef.current?.contentWindow, { type: 'doop:html', html, reqId: 'proto' })
  }, [booted, ready, html])

  useEffect(() => {
    const iframe = iframeRef.current
    if (!shown || !iframe) return
    const reqId = `proto-switch-${++switchRequests}`
    /* Move keyboard focus with the active screen so the old document stops receiving keys. */
    const focused = document.activeElement
    const handed = interactive && latest.current.takeFocus()
    const takesFocus = interactive && (handed || (screenHasFocus() && focused !== iframe))
    focusOnSwitch.current = takesFocus ? reqId : null
    postToFrame(iframe.contentWindow, { type: 'doop:proto', on: interactive, reqId })
  }, [shown, interactive])

  if (!frame || !layout) return <div className="text-body text-code-ink/70">{t('panels.protoDeleted')}</div>

  const { width, height, scale } = layout
  const box: CSSProperties = { width: Math.round(width * scale), height: Math.round(height * scale) }
  return (
    <div className="relative overflow-hidden bg-white" style={box}>
      <iframe
        ref={iframeRef}
        className="block border-none bg-white"
        title={frame.name}
        {...{ [DOOP_ATTR.protoFrame]: frame.id }}
        sandbox="allow-scripts"
        srcDoc={FRAME_BOOTSTRAP}
        style={{ width, height, transform: `scale(${scale})`, transformOrigin: '0 0' }}
      />
      <PrototypeComments
        frame={frame}
        iframeRef={iframeRef}
        scale={scale}
        width={width}
        height={height}
        rendered={rendered}
        commenting={commenting}
        onNotice={onNotice}
      />
    </div>
  )
}
