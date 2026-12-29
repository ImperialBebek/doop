import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore as useDraftStore } from 'zustand'
import type { Frame } from '../../shared/types'
import { api } from '../lib/api'
import { editorSession, type EditorSession } from '../lib/editorSession'
import { beginFrameSave } from '../lib/frameSaves'
import { recordUpdate, trackSave } from '../lib/history'
import { t } from '../lib/i18n'
import { frameHtmlReady } from '../lib/pages'
import { useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'

/* Rewriting the textarea for a large frame can cost 25ms per streamed chunk. */
const HTML_PULL_MS = 250

/* A second save of the same frame must reach the server after the first,
   even if the Inspector closed and reopened while the first was in flight. */
const writes = new Map<string, Promise<void>>()

function submit(session: EditorSession, id: string, change: { html: string; state: 'dirty' }, finish: () => void) {
  const { htmlDrafts } = session
  const { html: value } = change
  async function save() {
    try {
      const before = useStore.getState().canvas?.frames.find((f) => f.id === id)?.html
      if (!session.disposed && before !== undefined && frameHtmlReady(useStore.getState(), id))
        recordUpdate(id, { html: before }, { html: value })
      const prior = writes.get(id)
      if (prior) await api.updateFrame(id, { html: value }, undefined, prior)
      else await api.updateFrame(id, { html: value })
      if (htmlDrafts.getState()[id] !== change) return
      const saved = { state: 'saved' as const }
      htmlDrafts.setState({ [id]: saved })
      window.setTimeout(() => {
        if (htmlDrafts.getState()[id] !== saved) return
        const { [id]: _expired, ...rest } = htmlDrafts.getState()
        htmlDrafts.setState(rest, true)
      }, 1500)
    } catch (err) {
      /* a newer draft is saved in its place, unless the person has left and there are no drafts any more */
      if (htmlDrafts.getState()[id] !== change && !session.disposed) return
      const { canvasId } = session
      tellEditFailed(t('inspector.saveFailed'), { error: err, frameId: id, canvasId, shown: !session.disposed })
    } finally {
      finish()
    }
  }

  const pending = save().finally(() => {
    if (writes.get(id) === pending) writes.delete(id)
  })
  writes.set(id, pending)
  trackSave(pending, session)
}

export function useFrameHtmlEditor({ id, html }: Frame) {
  const session = editorSession()
  const { htmlDrafts } = session
  const edit = useDraftStore(htmlDrafts, (drafts) => drafts[id])
  const htmlReady = useStore((s) => frameHtmlReady(s, id))
  const [editing, setEditing] = useState(false)
  const initial = edit?.state === 'dirty' ? edit.html : html
  const [draft, setDraft] = useState(initial)
  const [source, setSource] = useState({ id, htmlReady })
  const lastPull = useRef(0)
  const queued = useRef<{ flush: () => void; cancel: () => void } | null>(null)

  /* A page can arrive while the field has focus. Never edit its placeholder. */
  if (source.id !== id || source.htmlReady !== htmlReady) {
    setSource({ id, htmlReady })
    setDraft(initial)
  }

  /* Focus defers remote changes until blur. A failed or pending draft also
     survives closing the Inspector and returning to the same frame. */
  useEffect(() => {
    if (!htmlReady || editing || edit?.state === 'dirty' || html === draft) return
    const pull = () => {
      lastPull.current = performance.now()
      setDraft(html)
    }
    const wait = lastPull.current + HTML_PULL_MS - performance.now()
    if (wait <= 0) return pull()
    const timer = window.setTimeout(pull, wait)
    return () => window.clearTimeout(timer)
  }, [id, html, draft, editing, edit, htmlReady])

  /* Hand off the old draft before the next frame can reuse the timer, and
     before CanvasPage tears down the room on navigation. */
  useLayoutEffect(() => () => queued.current?.flush(), [id, session])

  function onHtmlChange(value: string) {
    if (session.disposed || !frameHtmlReady(useStore.getState(), id)) return
    queued.current?.cancel()
    const finish = beginFrameSave(id)
    const change = { html: value, state: 'dirty' as const }
    htmlDrafts.setState({ [id]: change })
    setDraft(value)

    function flush() {
      window.clearTimeout(timer)
      queued.current = null
      submit(session, id, change, finish)
    }
    const timer = window.setTimeout(flush, 700)
    queued.current = {
      flush,
      cancel: () => {
        window.clearTimeout(timer)
        finish()
      },
    }
  }

  return { draft, htmlReady, saveState: edit?.state ?? 'idle', onHtmlChange, setEditing }
}
