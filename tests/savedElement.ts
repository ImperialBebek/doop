import type { HTTPRequest } from 'puppeteer-core'
import { editElement } from '../shared/elementEdit'
import { stampElementId } from '../shared/elementIds'
import type { Frame } from '../shared/types'

/** What the editor sends to save one element (server/canvas/routes/frameElements.ts). */
export interface ElementSave {
  html?: string
  was?: string
  at?: { selector: string; version: number }
}

/** The frame's HTML once a save of one element is in it; undefined when the server refuses it. */
export function withElement(source: string, element: string, { html, was, at }: ElementSave): string | undefined {
  const edit = html === undefined ? undefined : editElement(source, { element, html, was })
  if (edit?.ok) return edit.html
  if (edit?.left === 'same') return source
  if (!at || (edit && edit.left !== 'gone')) return undefined
  const stamped = stampElementId(source, at.selector, { id: element })
  if (stamped?.id !== element) return undefined
  return html === undefined ? stamped.html : withElement(stamped.html, element, { html, was })
}

/** For a test that is the page's backend: the frame as the server has it once it has answered a save of one element;
 *  undefined for any other request. */
export function savedElement(frames: Frame[], request: HTTPRequest): Frame | undefined {
  const [, frameId, element = ''] =
    /^\/api\/frames\/([^/]+)\/elements\/([^/]+)$/.exec(new URL(request.url()).pathname) ?? []
  const frame = frames.find(({ id }) => id === frameId)
  if (!frame) return undefined
  const save = JSON.parse(request.postData()!) as ElementSave
  const html = withElement(frame.html, element, save)
  if (html === undefined) throw new Error(`Element ${element} was not saved: ${request.postData()}`)
  return { ...frame, html }
}
