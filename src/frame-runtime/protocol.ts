/* What the editor and a frame's runtime say to each other: every `doop:*`
   message, in both directions, with the fields it carries. Both sides
   compile against these maps (src/lib/frameBridge.ts sends and listens for
   the editor, commands.ts and the other runtime modules answer), so a
   misspelt name or a renamed field is a type error on the side that got it
   wrong, not a reply that is quietly undefined.

   - FrameRequests: the editor asks, the runtime answers `doop:<name>-result`
     with the request's reqId (frameBridge's `askFrameWindow`).
   - FrameCommands: the editor tells the runtime, nothing comes back.
   - FrameEvents: the runtime tells the editor on its own.
   - RuntimePortMessage: keys, wheels, saves and a mouse's side buttons, which travel over the
     private port (channel.ts), never as window messages.

   Types only: nothing here is in the runtime's bundle. */

import type { Interaction, SideButtonStep } from '../../shared/prototype'
import type {
  ElementInfo,
  ElementMeasure,
  FrameFill,
  GeometryEdit,
  InspectedLayer,
  LayoutDrop,
  PanelEditPhase,
  PickedLayerEdit,
  PlacementOrigin,
  ScannedHotspot,
  StylePatch,
} from '../lib/frameBridge'
import type { DropTarget, FlowPlacement } from '../lib/layers'
import type { TextFormatCommand, TextFormatState } from '../lib/richText'
import type { DrawingHit, HitInfo, HoverHit } from './hit'
import type { ImageCropQuery, ImageCropTarget } from './images'
import type { PathInfo, PathQuery } from './paths'
import type { Rect, Size } from './types'

/** a message with nothing besides its type */
type NoFields = Record<never, never>

/** the editor's layers picked in this frame, one selector or a multi-pick's
 *  list, which tell the runtime how deep in its groups a point lands */
type Picked = { selected?: string | string[] }

/** a request's id, echoed by its reply: frameBridge numbers its own, the prototype player names some */
export type ReqId = number | string

/** Which document a message from the runtime is about: `doc` is the editor's number for the last
 *  one rendered there (0 before the first it numbered), `edits` how many edited documents the
 *  runtime has sent. Every reply and every save carries one. */
export interface DocumentStamp {
  doc: number
  edits: number
}

export interface FrameRequests {
  /** the element summary the Design panel shows */
  'doop:inspect': { send: { selector: string }; reply: { info: ElementInfo | null } }
  /** the same for each of these layers, without the locked ones */
  'doop:inspect-layers': { send: { selectors: string[] }; reply: { layers: InspectedLayer[] } }
  /** the frame's own fill: what its root paints */
  'doop:root-fill': { send: NoFields; reply: { fill: FrameFill | null } }
  /** computed values, a text run's own where asked (what ⌥⌘C copies) */
  'doop:computed': {
    send: { selector: string; properties: string[]; fromTextRun: boolean }
    reply: { values: Record<string, string> | null }
  }
  /** every pending save sent; answered over the private port, after those saves */
  'doop:settle': { send: NoFields; reply: NoFields }
  /** Read the cascade without modifying the live layer or scheduling a save. */
  'doop:style-priority': {
    send: { selector: string; instanceId: string; part: string; name: string; value: string }
    reply: { important: boolean | null }
  }
  'doop:part-preview': {
    send: { targets: PickedLayerEdit[]; phase: PanelEditPhase }
    reply: { info?: ElementInfo | null; patches?: StylePatch[] }
  }
  'doop:style': {
    send: { selector: string; styles: StylePatch; uniformText: boolean }
    reply: { ok: boolean; info: ElementInfo | null }
  }
  'doop:replace-image': {
    send: { selector: string; image: NonNullable<ElementInfo['image']>; url: string }
    reply: { ok: boolean; info: ElementInfo | null }
  }
  'doop:nudge': { send: { selectors: string[]; dx: number; dy: number }; reply: { ok: boolean } }
  /** a Design panel edit across every picked layer, read back per layer except on begin and preview */
  'doop:design-selection': {
    send: { targets: PickedLayerEdit[]; phase: PanelEditPhase }
    reply: { layers?: InspectedLayer[] }
  }
  'doop:geometry': { send: { selector: string; edit: GeometryEdit }; reply: { ok: boolean; info: ElementInfo | null } }
  /** a scrub previewed locally, then saved once or put back */
  'doop:style-gesture': {
    send: { selector: string; phase: 'begin' | 'commit' | 'cancel'; followers: string[] }
    reply: { info: ElementInfo | null }
  }
  /** Show this document, the editor's number `doc`, around a text that is open. `basis` is the runtime's last edit in it:
   *  without a later one, made outside that text, it is `outdated` and not shown, since it would take that edit back. */
  'doop:html': { send: { html: string; doc?: number; basis?: number }; reply: { outdated?: true } }
  /** with `selectors`, whole layers (answered with their selectors afterwards); without, the edited text's selection */
  'doop:text-format': {
    send: { command: TextFormatCommand; selectors?: string[] }
    reply: { selectors: string[] | null }
  }
  /** a wheel over a cover laid on the frame: the document scrolls as if it had it */
  'doop:scroll-by': { send: { dx: number; dy: number }; reply: NoFields }
  /** the Layers panel's rename; `elementId` stamps the id the saved document gave it, null takes it off */
  'doop:rename': {
    send: { selector: string; name: string | null; elementId?: string | null }
    reply: { ok: boolean }
  }
  'doop:visibility': { send: { selector: string; hidden: boolean }; reply: { ok: boolean } }
  'doop:lock': { send: { selector: string; locked: boolean }; reply: { ok: boolean } }
  /** what a click at (x, y) picks; `grouped` picks a group as a whole */
  'doop:probe': { send: { x: number; y: number; grouped?: boolean } & Picked; reply: { hit: HitInfo | null } }
  'doop:link-hit': { send: { x: number; y: number }; reply: { href: string | null } }
  /** a double-click: the layer one level into a picked group */
  'doop:enter-group': { send: { x: number; y: number } & Picked; reply: { hit: HitInfo | null } }
  'doop:context-hit': { send: { x: number; y: number } & Picked; reply: { hit: HitInfo | null } }
  'doop:drawing-hit': {
    send: { x: number; y: number; standalone?: boolean } & Picked
    reply: { hit: DrawingHit | null }
  }
  'doop:move-hit': { send: { x: number; y: number } & Picked; reply: { hit: HitInfo | null } }
  'doop:placement-origin': { send: NoFields; reply: { origin: PlacementOrigin } }
  'doop:layer-placement': { send: { selector: string; target: DropTarget }; reply: { styles: FlowPlacement | null } }
  /** where a drop at (x, y) puts the layer; `at` is where a drag draws its copy */
  'doop:move-target': {
    send: { selector: string; x: number; y: number; at?: Rect }
    reply: { result: { free: boolean; drop: LayoutDrop | null } }
  }
  /** the editable path at a selector, or under a point */
  'doop:path': { send: PathQuery; reply: { hit: PathInfo | null } }
  /** the path editor draws its own copy: the original stays laid out, unpainted (null: painted again) */
  'doop:path-editing': { send: { selector: string | null }; reply: NoFields }
  /** the image crop target at a selector or under a double-click point */
  'doop:image-crop-target': { send: ImageCropQuery; reply: { hit: ImageCropTarget | null } }
  /** the crop editor draws its own copy: hide the underlying image/background while cropping */
  'doop:crop-editing': { send: { selector: string | null; kind?: 'img' | 'background' }; reply: NoFields }
  'doop:drawing-moving': { send: { selector: string | null }; reply: NoFields }
  /** `text`: the Text tool's hover, text layers only */
  'doop:hover': { send: { x: number; y: number; text?: boolean } & Picked; reply: { hit: HoverHit | null } }
  'doop:measure': {
    send: { selector: string; x: number; y: number; selected: string[] }
    reply: { measure: ElementMeasure | null }
  }
  /** the element behind a selector, as a click on it would pick it */
  'doop:select': { send: { selector: string }; reply: { hit: HitInfo | null } }
  /** where a selector's element is now, and its path: comment pins, outlines of a pick */
  'doop:locate': {
    send: { selector: string }
    reply: {
      selector: string
      path: string | null
      tag: string | null
      rect: Rect | null
      sizable: boolean
      rotation: number
      box: Size | null
      locked: boolean
    }
  }
  /** the live document with what an image export needs captured in; null when it could not be read */
  'doop:snapshot': { send: NoFields; reply: { html: string | null } }
  /** two current animation frames after the editor stopped moving the camera */
  'doop:zoom-ready': { send: { since: number; timeout: number }; reply: NoFields }
  /** answered once the document shown is painted, which its head scripts can hold back */
  'doop:painted': { send: NoFields; reply: NoFields }
  /** the prototype player's switch; answered once it has taken */
  'doop:proto': { send: { on: boolean; hints?: boolean }; reply: { on: boolean } }
  /** a key offered to the screen's own key interactions */
  'doop:proto-key': { send: { key: string }; reply: { handled: boolean } }
  'doop:proto-scan': { send: NoFields; reply: { items: ScannedHotspot[] } }
}

interface FrameCommands {
  /** carries the private port (channel.ts) in its transfer list */
  'doop:runtime-port': NoFields
  /** ⌘Y: draw the document as outlines */
  'doop:outlines': { on: boolean }
  /** the canvas zooms: hold the design's animations still (hold.ts) */
  'doop:hold': { on: boolean }
  /** the margin the iframe grew by, which the body is inset by */
  'doop:bleed': { px: number }
  /** the canvas tool's cursor, worn over the document */
  'doop:cursor': { cursor: string }
  /** text editing on or off; on at a point starts there with its text selected */
  /** `caret`: put the caret at the point rather than select the whole text */
  'doop:edit': { on: boolean; x?: number; y?: number; caret?: boolean; protectInstances?: boolean }
  /** a ⌘-clicked #link: scroll to the element it names */
  'doop:anchor': { id: string }
  /** the player's missed click: flash where the hotspots are */
  'doop:proto-hotspots': NoFields
  'doop:proto-track-anchor': { anchorId: number; overlayKey: number } | { anchorId: null }
  /** session replay inside the frame (replay.ts) */
  'doop:replay': { generation: number; options: Record<string, unknown> | null; url: string; snapshot: boolean }
}

interface FrameEvents {
  /** the runtime runs; the editor answers with the private port */
  'doop:frame-ready': NoFields
  /** the document's look changed outside a render: what was measured is stale */
  'doop:frame-updated': NoFields
  /** the document animates: a zoom holds it still (hold.ts) */
  'doop:animates': NoFields
  /** the selected run inside an edited element changed */
  'doop:text-selection': NoFields
  /** which formats the edited text's selection wears */
  'doop:text-state': { state: TextFormatState }
  /** the element being edited, or null. A newer document was shown when it is the `same` one, which can stand somewhere
   *  else by now, and when it is `gone`, closed since nobody can say which it is there */
  'doop:active': { hit: HitInfo | null; same?: true; gone?: true }
  /** Escape while editing text */
  'doop:edit-esc': NoFields
  /** Escape the document did not take */
  'doop:esc': NoFields
  /** a right-click in the document, in design px */
  'doop:context-menu': { x: number; y: number }
  /** the margin the document wants drawn outside its box */
  'doop:bleed-want': { px: number }
  /** a prototype trigger fired; `press` reverts on release */
  'doop:proto-action': { interaction: Interaction; press: boolean; rect: Rect; anchorId?: number }
  'doop:proto-anchor': { overlayKey: number; rect: Rect }
  'doop:proto-release': NoFields
  /** a wheel no box of a playing screen could take, in px: the player's to scroll */
  'doop:proto-wheel': { deltaX: number; deltaY: number }
}

/** Messages of a map, each `{ type, ...fields }`, with whatever else every one carries. */
type MessagesOf<Map, Fields, Extra = NoFields> = {
  [K in keyof Map]: { type: K } & Extra & Fields[K & keyof Fields]
}[keyof Map]

type Sends = { [K in keyof FrameRequests]: FrameRequests[K]['send'] }
type Replies = { [K in keyof FrameRequests as `${K}-result`]: FrameRequests[K]['reply'] }

export type FrameRequestType = keyof FrameRequests

/** what the editor posts to a frame's window */
export type EditorMessage =
  | MessagesOf<FrameRequests, Sends, { reqId?: ReqId }>
  | MessagesOf<FrameCommands, FrameCommands>

/** what a frame's runtime posts to the editor's window */
export type FrameMessage =
  | MessagesOf<Replies, Replies, { reqId?: ReqId; about?: DocumentStamp }>
  | MessagesOf<FrameEvents, FrameEvents>

export type EditorMessageOf<T extends EditorMessage['type']> = Extract<EditorMessage, { type: T }>
type FrameMessageOf<T extends FrameMessage['type']> = Extract<FrameMessage, { type: T }>

/** a request's reply, as the editor receives it */
export type FrameReply<K extends FrameRequestType> = FrameMessageOf<`${K}-result`> & { about?: DocumentStamp }

/** a key the runtime relays from its own document */
interface KeyRelay {
  event: 'keydown' | 'keyup'
  key: string
  code: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  repeat: boolean
}

/** a wheel the runtime relays while its text is edited, in design px */
interface WheelRelay {
  event: 'wheel'
  x: number
  y: number
  deltaX: number
  deltaY: number
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}

/** a text opened for typing that had no `data-doop-id`: the one it has from now on, and the selector of where it stands
 *  in the document as it is saved, counted from the body */
export interface NamedText {
  id: string
  selector: string
}

/** the open text as it is saved, its own tag included, and as the editor knew it until then */
export interface TextMarkup {
  id: string
  html: string
  was: string
}

/** what travels over the private port */
export type RuntimePortMessage =
  | KeyRelay
  | WheelRelay
  | { event: 'edit-click' }
  /** the edited document, which its stamp counts; `discrete` keeps it out of a typing run. `text` is there when nothing
   *  but the open text changed: that is then saved by itself */
  | { event: 'edited'; html: string; discrete: boolean; text?: TextMarkup; about: DocumentStamp }
  /** one of the runtime's edits too */
  | ({ event: 'text-named'; about: DocumentStamp } & NamedText)
  /** a mouse's Back or Forward button let go over a playing screen: the player's step, not the browser's */
  | { event: 'prototype-fullscreen' }
  | { event: 'side-button'; direction: SideButtonStep }
  /** `doop:settle` answered, after the saves it waited for */
  | { event: 'settled'; reqId: ReqId | undefined }
