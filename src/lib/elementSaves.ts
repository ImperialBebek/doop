import { api, madeSave } from './api'
import { beginFrameSave } from './frameSaves'
import { beginLocalEdit } from './localEdits'
import { isConflict } from './history/entries'
import { isLeaving } from './leaving'
import { lacksChange, takeTurn } from './saveTurns'
import { useStore } from './store'

/** One element of a frame, by its `data-doop-id`. */
export interface FrameElement {
  frameId: string
  id: string
  /** where it stands in the frame as read at `version`, until the server has given it the id */
  unnamed?: { selector: string; version: number }
  /** the last of its saves that wait to be sent, which says all that those before it do */
  unsent?: ElementSave
}

export interface ElementSave {
  /** what it says now, its own tag included; missing when it is only given its id */
  html?: string
  /** what it said before */
  was?: string
  /** Called when it said something else by then, and says this now. Without it, nothing is written there. */
  replaced?: () => void
}

/** Save one element of a frame. Rejects with a 409 when it is not there as expected any more: the server then has
 *  written nothing. */
export async function saveElement(element: FrameElement, change: ElementSave = {}): Promise<void> {
  const { frameId } = element
  const html = useStore.getState().canvas?.frames.find((frame) => frame.id === frameId)?.html
  const made = { ...madeSave(frameId), turn: takeTurn(frameId, false) }
  const { turn } = made
  const settled = beginLocalEdit(frameId)
  const finish = change.html === undefined ? undefined : beginFrameSave(frameId)
  const versions: number[] = []
  const unsent = (element.unsent = { ...change, was: element.unsent?.was ?? change.was })
  try {
    await turn.ready
    if (element.unsent !== unsent) return
    element.unsent = undefined
    /* A change the server has not got, or may not have, goes along in the document. Where the text stands there counts
       only once all changes made before it are in. */
    turn.whole = lacksChange(frameId) || (!!element.unnamed && turn.isUncertain())
    const { updatedAt } = turn.whole
      ? await api.updateFrame(frameId, { html }, undefined, undefined, made)
      : await saveAlone(element, unsent)
    element.unnamed = undefined
    versions.push(updatedAt)
    turn.done('saved')
  } catch (error) {
    if (!isConflict(error)) turn.done('failed')
    throw error
  } finally {
    turn.done()
    finish?.()
    settled(...versions)
  }
}

async function saveAlone({ frameId, id, unnamed }: FrameElement, { html, was, replaced }: ElementSave) {
  const save = (was?: string) => api.saveElement(frameId, id, { html, was, at: unnamed })
  /* a page that is left hears no answer */
  if (!replaced || isLeaving()) return save(replaced ? undefined : was)
  try {
    return await save(was)
  } catch (error) {
    if (was === undefined || !isConflict(error)) throw error
    const saved = await save()
    replaced()
    return saved
  }
}
