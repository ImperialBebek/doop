import recorderUrl from 'posthog-js/dist/recorder.js?url'
import type record from 'posthog-js/dist/recorder'
import type { serializedNodeWithId } from 'posthog-js/dist/rrweb-types'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { postToFrame } from './frameBridge'

type Recorder = typeof record
type Options = NonNullable<Parameters<Recorder>[0]>

/** Every sandboxed design document: canvas frames and prototype player screens. */
const FRAME_ATTRIBUTES = [DOOP_ATTR.frame, DOOP_ATTR.protoFrame] as const
const FRAME_SELECTOR = FRAME_ATTRIBUTES.map((name) => `iframe[${name}]`).join(', ')
const isFrameElement = (element: unknown): element is HTMLIFrameElement =>
  element instanceof HTMLIFrameElement && element.matches(FRAME_SELECTOR)

/** Replay must rebuild the recorded DOM, not navigate back to our empty
 * bootstrap. These attributes are changed only in snapshots; the live iframe
 * retains its opaque-origin sandbox. The replay sandbox still blocks scripts. */
function prepareFrameNode(node: serializedNodeWithId) {
  if ('attributes' in node && node.tagName === 'iframe' && FRAME_ATTRIBUTES.some((name) => name in node.attributes)) {
    delete node.attributes.srcdoc
    node.attributes.sandbox = 'allow-same-origin'
  }
  if ('childNodes' in node) node.childNodes.forEach(prepareFrameNode)
}

/** PostHog exposes no recorder lifecycle subscription. Adapt its bundled rrweb
 * entrypoint before init, preserving its static methods. This also observes the
 * effective masking options (including remote privacy settings), and checkout
 * snapshots. Keep the real-browser regression test when upgrading posthog-js. */
export function installFrameReplay(
  rrweb = (window as Window & { __PosthogExtensions__?: { rrweb?: { record: Recorder } } }).__PosthogExtensions__
    ?.rrweb,
) {
  if (!rrweb) return
  const original = rrweb.record
  let options: Options | null = null
  let generation = 0
  const frames = () => document.querySelectorAll<HTMLIFrameElement>(FRAME_SELECTOR)
  function send(frame: HTMLIFrameElement, snapshot = false) {
    postToFrame(frame.contentWindow, {
      type: 'doop:replay',
      /* a parked frame (useParkedFrames) is out of sight in the replay as on the canvas: it records nothing, so its
         live changes cost nothing, and records itself afresh once it is back */
      options: frame.closest(`[${DOOP_ATTR.park}]`) ? null : options,
      generation,
      snapshot,
      url: new URL(recorderUrl, location.href).href,
    })
  }
  function broadcast(snapshot = false) {
    frames().forEach((frame) => send(frame, snapshot))
  }
  /* every frame's ready signal, canvas and player alike: its own listener,
     where frameBridge's subscriptions each hear one window */
  window.addEventListener('message', (event: MessageEvent<{ type?: unknown }>) => {
    if (event.data?.type !== 'doop:frame-ready') return
    const frame = Array.from(frames()).find((frame) => frame.contentWindow === event.source)
    if (frame) send(frame)
  })

  rrweb.record = Object.assign((config: Options = {}) => {
    generation++
    const current = generation
    // Copy only serializable capture/privacy options, never callbacks/plugins.
    const child: Options = {}
    const keys = [
      'blockClass',
      'blockSelector',
      'ignoreClass',
      'ignoreSelector',
      'maskTextClass',
      'maskTextSelector',
      'maskAllInputs',
      'maskInputOptions',
      'maskAllElementAttributes',
      'slimDOMOptions',
      'inlineStylesheet',
      'inlineStylesheetBudgetRules',
      'collectFonts',
      'sampling',
      'attributeFilter',
    ] as const
    for (const key of keys) {
      if (config[key] !== undefined) Object.assign(child, { [key]: config[key] })
    }
    // Custom masking functions cannot cross postMessage. Fail closed if added.
    options = config.maskInputFn || config.maskTextFn || config.maskAttributeFn ? null : child
    let stop: ReturnType<Recorder>
    try {
      stop = original({
        ...config,
        emit(event, checkout) {
          if (event.type === 2) prepareFrameNode(event.data.node)
          if (event.type === 3 && event.data.source === 0) {
            event.data.adds.forEach(({ node }) => prepareFrameNode(node))
            for (const mutation of event.data.attributes) {
              const element = original.mirror.getNode(mutation.id)
              if (isFrameElement(element)) {
                delete mutation.attributes.srcdoc
                if ('sandbox' in mutation.attributes) mutation.attributes.sandbox = 'allow-same-origin'
              }
            }
          }
          config.emit?.(event, checkout)
          /* a frame moved in the page (into the park or back, useParkedFrames) is recorded as a new node with no
             document, and its document, never reloaded, does not record itself again unasked: one parked stops
             recording, one back starts again with a full snapshot */
          if (event.type === 3 && event.data.source === 0) {
            for (const { node } of event.data.adds) {
              const element = original.mirror.getNode(node.id)
              if (isFrameElement(element)) queueMicrotask(() => generation === current && send(element, true))
            }
          }
          if (event.type === 2) {
            // Run after rrweb has registered every iframe in its node mirror.
            queueMicrotask(() => {
              if (generation === current) broadcast(true)
            })
          }
        },
      })
    } catch (error) {
      options = null
      broadcast()
      throw error
    }
    if (!stop) options = null
    broadcast()
    if (!stop) return undefined
    return () => {
      stop?.()
      if (generation === current) {
        options = null
        broadcast()
      }
    }
  }, original) as Recorder
}
