import { newInlineData } from '../../shared/inlineData'
import type { NamedText, TextMarkup } from '../frame-runtime/protocol'
import { withUsedFonts } from './customFonts'
import { beginMutation } from './editorMutation'
import { saveElement, type ElementSave, type FrameElement } from './elementSaves'
import type { TextChange } from './frameSession'
import { dropElementSteps, recordElement } from './history'
import { isConflict } from './history/entries'
import { t } from './i18n'
import { rewriteElement, sameBody, sameDocument, sameText, stampElement } from './layers'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { rereadFrame, sendWs } from './ws'

/* Typing in a frame's text. The text is saved by itself, by its `data-doop-id`, so what others change in the rest of
   the frame meanwhile stays, and the frame's runtime shows it around the open text (showDocument in
   src/frame-runtime/edit.ts). A text without an id is given one as it is opened. The runtime says where it stands in the
   document it shows, which means nothing once the frame here is another: the text is then not looked for by anything
   else, and not saved. Which document the runtime shows is the frame's session's to know (./frameSession.ts). */

interface OpenText extends FrameElement {
  /** where it got its id, for a redo (src/lib/history/entries.ts) */
  named?: { selector: string; html: string }
  /** the frame has no such text: nothing more of it is saved */
  lost?: boolean
}

/** The text edit open in a frame, over once its last save has come from the runtime. */
interface TextEdit {
  /** the version the frame's HTML here was read at */
  readAt: number
  text?: OpenText
  /** its last save has been answered */
  saved: Promise<unknown>
  /** the edits begun and not over yet: one can begin while the last save of the one before is on its way */
  open: number
}
const edits = new Map<string, TextEdit>()

const heldFrame = (frameId: string) => useStore.getState().canvas?.frames.find((frame) => frame.id === frameId)

/** Somebody else's version of the frame is on its way here. */
const isUnread = (frameId: string) => !!useStore.getState().pendingFrames[frameId]

/** the frame the server was last told somebody types in here: no agent redesigns it meanwhile (server/canvas/frames/frameRewrite.ts) */
let typingIn: string | null = null
function sayTyping(frameId: string | null) {
  typingIn = frameId
  sendWs({ type: 'typing', frameId })
}

/** A text edit begins in the frame, whose runtime shows it as it is here. Returns what to call once it is over and its
 *  last save has come from the runtime. */
export function beginTextEdit(frameId: string): () => void {
  const readAt = heldFrame(frameId)?.updatedAt ?? 0
  const edit = edits.get(frameId) ?? { readAt, saved: Promise.resolve(), open: 0 }
  edits.set(frameId, Object.assign(edit, { readAt, open: edit.open + 1 }))
  sayTyping(frameId)
  let over = false
  return () => {
    if (over) return
    over = true
    if (--edit.open) return
    edits.delete(frameId)
    void edit.saved.then(() => {
      if (typingIn === frameId && !edits.has(frameId)) sayTyping(null)
    })
  }
}

/** The runtime shows this document, made from this HTML of the frame's. */
export function noteShown(frameId: string, html: string) {
  const edit = edits.get(frameId)
  if (!edit || isUnread(frameId) || heldFrame(frameId)?.html !== html) return
  noteRead(edit, frameId)
  /* the runtime has closed it, or it is there again */
  if (edit.text?.lost) edit.text = undefined
}

function noteRead(edit: TextEdit, frameId: string) {
  if (!isUnread(frameId)) edit.readAt = heldFrame(frameId)?.updatedAt ?? edit.readAt
}

/** The runtime has given the text just opened this id, in the document `shown`. Returns that document with it. */
export function nameText(frameId: string, { id, selector }: NamedText, shown: string): string {
  const stamped = stampElement(shown, selector, id)
  const edit = edits.get(frameId)
  const frame = heldFrame(frameId)
  if (edit && frame) {
    const text: OpenText = { frameId, id }
    edit.text = text
    const { html } = frame
    const named = html === shown ? stamped : sameBody(html, shown) ? stampElement(html, selector, id) : null
    if (named === null) lose(text)
    else {
      noteRead(edit, frameId)
      text.unnamed = { selector, version: edit.readAt }
      text.named = { selector, html }
      useStore.getState().patchFrameLocal(frameId, { html: named })
      save(edit, text)
    }
  }
  return stamped ?? shown
}

/** Whether a file is written out in the markup, such as an image dragged in from another page. */
const holdsFile = (markup: string) => newInlineData(markup).length > 0

/** A text says something else now. Returns the frame's HTML without and with that, if it has this text; `whole` when it
 *  can only be saved with its document. */
export function saveText(
  frameId: string,
  { id, html: markup, was }: TextMarkup,
  discrete: boolean,
): TextChange | 'whole' | undefined {
  /* a busy runtime can say it after its edit counts as over */
  const edit = edits.get(frameId)
  const text: OpenText = edit?.text?.id === id ? edit.text : { frameId, id }
  /* the canvas has been left, and only the server has the frame */
  if (!useStore.getState().canvas) return void save(edit, text, { html: markup, was })
  const frame = heldFrame(frameId)
  if (!frame) return
  if (edit) sayTyping(frameId)
  const change = rewriteElement(frame.html, id, markup)
  /* markup the browser reads as something else, such as a link inside a link */
  if (change === 'malformed') return 'whole'
  /* The server puts an address in place of a file (server/canvas/frames/frameAssets.ts): an undo of this text alone would not find it
     as it was sent. */
  if (typeof change === 'object' && (holdsFile(change.before) || holdsFile(change.after))) return 'whole'
  if (edit) edit.text = text
  if (text.lost) return void tellUnsaved(frameId)
  /* the server says whether it is */
  if (change === 'gone') return void save(edit, text, { html: markup })
  const { html, before, after } = change
  if (!sameText(before, after)) {
    if (!sameText(was, before)) tellReplaced()
    recordElement({ frameId, elementId: id, before, after, named: text.named }, discrete)
    useStore.getState().patchFrameLocal(frameId, { html: withUsedFonts(html) })
    save(edit, text, { html: after, was: before })
  }
  return { from: frame.html, to: html }
}

/** Whether a document made in the runtime from `before` may be saved whole. During a text edit the frame can say more by
 *  now, or the runtime show a newer one already, and saving it would take that out again. */
export function takesDocument(frameId: string, before: string | undefined): boolean {
  const frame = heldFrame(frameId)
  if (!frame || !edits.has(frameId)) return true
  sayTyping(frameId)
  /* a font just chosen is linked in the frame before it is in the document shown */
  const isFrame = (html: string) => sameDocument(html, frame.html) || sameDocument(withUsedFonts(html), frame.html)
  if (before !== undefined && !isUnread(frameId) && isFrame(before)) return true
  tellUnsaved(frameId)
  return false
}

function save(edit: TextEdit | undefined, text: OpenText, change?: Omit<ElementSave, 'replaced'>) {
  const mutation = beginMutation()
  const { frameId } = text
  const replaced = () => mutation.current() && tellReplaced()
  const saved = saveElement(text, change && { ...change, replaced }).catch((error: unknown) => {
    if (!isConflict(error)) throw error
    if (!mutation.current()) {
      if (change) throw error
      return
    }
    rereadFrame(frameId)
    lose(text)
    if (change) tellUnsaved(frameId, error)
  })
  if (edit) edit.saved = saved.catch(() => {})
  mutation.submit(saved, { failure: { what: t('inspector.saveFailed'), frameId } })
}

function lose(text: OpenText) {
  text.lost = true
  dropElementSteps(text.frameId, text.id)
}

const tellUnsaved = (frameId: string, error?: unknown) =>
  tellEditFailed(t('stage.editNotSaved'), {
    error,
    frameId,
    canvasId: useStore.getState().canvas?.id,
    says: t('stage.editNotSaved'),
  })
const tellReplaced = () => useStore.getState().pushNotice(t('stage.textReplaced'))
