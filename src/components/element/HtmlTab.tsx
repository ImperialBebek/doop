import { useEffect, useMemo, useRef, useState } from 'react'
import type { Frame } from '../../../shared/types'
import { componentContextOf } from '../../lib/components'
import { followPicks } from '../../lib/followPicks'
import { useT } from '../../lib/i18n'
import { replaceLayerHtml } from '../../lib/layerEdits'
import { elementHtml } from '../../lib/layers'
import { useStore } from '../../lib/store'
import { tellEditFailed } from '../../lib/tellEditFailed'
import { Textarea } from '../ui/textarea'

const HTML_SAVE_DELAY_MS = 700

export function HtmlTab({ frame, selector, readOnly }: { frame: Frame; selector: string; readOnly: boolean }) {
  const t = useT()
  const source = useMemo(() => elementHtml(frame.html, selector) ?? '', [frame.html, selector])
  const [draft, setDraft] = useState(source)
  const [typing, setTyping] = useState(false)
  /* the save waiting for the typing to pause; flushed when the editor goes
     away so a quick switch to another row neither loses nor delays the edit */
  const pendingSave = useRef<{ timer: number; run: () => void } | null>(null)
  /* the document `selector` is a path in: this goes away once somebody else's version has the layer elsewhere */
  const shownHtml = useRef(frame.html)
  useEffect(() => {
    shownHtml.current = frame.html
  }, [frame.html])
  useEffect(
    () => () => {
      if (!pendingSave.current) return
      window.clearTimeout(pendingSave.current.timer)
      pendingSave.current.run()
    },
    [],
  )
  /* remote html changes replace the draft unless the person is typing */
  const [seen, setSeen] = useState(source)
  if (seen !== source) {
    setSeen(source)
    if (!typing) setDraft(source)
  }

  function onChange(value: string) {
    setDraft(value)
    if (pendingSave.current) window.clearTimeout(pendingSave.current.timer)
    const run = () => {
      pendingSave.current = null
      const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id) ?? frame
      const canvas = useStore.getState().canvas
      const [layer] =
        live.html === shownHtml.current ? [selector] : followPicks(shownHtml.current, live.html, [selector])
      if (!layer) return tellEditFailed(t('stage.editNotSaved'), { frameId: frame.id })
      if (canvas?.propertyWriter && componentContextOf(live.html, layer, canvas.components ?? [])?.kind === 'instance')
        return
      replaceLayerHtml(live, layer, value)
    }
    pendingSave.current = { timer: window.setTimeout(run, HTML_SAVE_DELAY_MS), run }
  }

  return (
    <Textarea
      variant="code"
      className="min-h-[320px] flex-1"
      value={draft}
      readOnly={readOnly}
      spellCheck={false}
      onFocus={() => setTyping(true)}
      onBlur={() => setTyping(false)}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}
