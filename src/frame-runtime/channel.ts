/* Design scripts share this window and can patch its prototypes. Capture trusted methods and getters
   before those scripts run and keep the editor port private. */

import { captureMethod } from '../lib/captureMethod'
import type { FrameMessage, RuntimePortMessage } from './protocol'

type Getter = (this: unknown) => unknown

export function getter(proto: object, name: string): Getter | undefined {
  const descriptor: { get?: Getter } | undefined = Object.getOwnPropertyDescriptor(proto, name)
  return descriptor?.get
}

export const hasOwn = Object.hasOwn
export const editorWindow = parent
export const apply = Reflect.apply
const portSend = captureMethod(MessagePort.prototype, 'postMessage')
export const readMessageSource = getter(MessageEvent.prototype, 'source')!
export const readMessageData = getter(MessageEvent.prototype, 'data')!
export const readType = getter(Event.prototype, 'type')!
export const readTarget = getter(Event.prototype, 'target')!
/* isTrusted is the event's own, unforgeable property; it is read through
   the prototype getter only where an engine puts it there */
const readTrusted = getter(Event.prototype, 'isTrusted')
export const readNodeType = getter(Node.prototype, 'nodeType')!
export const readEditable = getter(HTMLElement.prototype, 'isContentEditable')!
export const elementMatches = captureMethod(Element.prototype, 'matches')

/** the key fields the relay reads, each through its pinned getter */
export const KEY_FIELDS = ['key', 'code', 'ctrlKey', 'metaKey', 'shiftKey', 'altKey', 'repeat'] as const
export type KeyField = (typeof KEY_FIELDS)[number]
export const keyGetters = {} as Record<KeyField, Getter>
for (const field of KEY_FIELDS) keyGetters[field] = getter(KeyboardEvent.prototype, field)!

/** the port the editor handed over, for life */
export let runtimePort: MessagePort | null = null

/* the first port offered is the one for life: a later message carrying
   one could be answering a design script's forged ready signal */
export function adoptRuntimePort(port: MessagePort): void {
  if (!runtimePort) runtimePort = port
}

/** a message down the port; callers check runtimePort first */
export function sendToEditor(message: RuntimePortMessage): void {
  portSend(runtimePort!, message)
}

/** a reply or an event to the editor's window, where a design's own script
 *  can post as well: so keys and saves never travel this way */
export function postToEditor(message: FrameMessage): void {
  parent.postMessage(message, '*')
}

export function isTrusted(ev: Event): boolean {
  return !!(readTrusted ? apply(readTrusted, ev, []) : ev.isTrusted)
}
