import { useEffect, useState } from 'react'
import { api, errorMessage, paywalledWorkspace } from '../../lib/api'
import { claimNewCanvas } from '../../lib/desktop'
import { canvasNameFromPrompt, draftsCardTitle, type DraftCount } from '../../lib/homePrompt'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { navigate } from '../../lib/navigate'
import { posthog } from '../../lib/posthog'
import { currentRunnerPick } from '../../lib/runnerPick'
import { useStore } from '../../lib/store'
import { isResidentLimit } from '../TeamAllowance'
import { openCanvas } from './openCanvas'
import type { HomeDialogsState } from './useHomeDialogs'

/** The ways Home makes a canvas: empty, from a prompt, or to import into. It is filed in the workspace and folder in
 *  view, when there is one. */
export function useNewCanvas({
  workspaceId,
  folderId,
  show,
  showToast,
}: {
  workspaceId: string | undefined
  /** unset on a folder the person may only look at: the canvas goes to the workspace's top level */
  folderId: string | undefined
  show: HomeDialogsState['show']
  showToast: (message: string) => void
}) {
  /* a prompt or import on its way to a fresh canvas */
  const [starting, setStarting] = useState(false)
  const t = useT()

  function refused(error: unknown, message: PlainMessageKey) {
    const walled = paywalledWorkspace(error)
    if (walled) show({ upgrade: { workspaceId: walled, reason: t('home.reasonAddCanvas') } })
    else showToast(errorMessage(error, t(message)))
  }

  /* inside a workspace view the new canvas is filed there — and a workspace
     without a plan answers with the wall instead */
  async function createCanvas() {
    try {
      const canvas = await api.createCanvas('Untitled canvas', workspaceId, folderId)
      posthog.capture('canvas_created', { workspace: !!workspaceId })
      openCanvas(canvas.id, canvas.name)
    } catch (error) {
      refused(error, 'home.createCanvasFailed')
    }
  }

  /* ⌘N in the desktop app is the New canvas button; claimed again on every
     render, so the key files the canvas in the scope on screen */
  useEffect(() => claimNewCanvas(createCanvas))

  /** The composer: a fresh canvas named after the brief, the brief queued as
   *  its first card, and the canvas opened so the drafts stream in on-screen.
   *  A card that will not queue (an allowance that ran out) still opens the
   *  canvas — the brief is not lost, the wall there explains. */
  async function promptCanvas(text: string, drafts: DraftCount) {
    if (starting) return
    setStarting(true)
    try {
      const canvas = await api.createCanvas(canvasNameFromPrompt(text), workspaceId, folderId)
      try {
        await api.addCard(canvas.id, draftsCardTitle(text, drafts), ['doop'], undefined, undefined, currentRunnerPick())
        posthog.capture('home_prompt_submitted', { drafts, workspace: !!workspaceId })
      } catch (error) {
        /* the brief — with its draft count — rides along as the canvas
           composer's draft so a retry is one click; a toast here would vanish
           with the navigation. An exhausted allowance raises the wall there,
           any other failure shows as the composer's error. */
        const store = useStore.getState()
        store.setComposerDraft(canvas.id, draftsCardTitle(text, drafts))
        if (isResidentLimit(error)) store.setLimitWall(true)
        else {
          console.error(error)
          store.setComposerSend({
            canvasId: canvas.id,
            status: 'error',
            message: errorMessage(error, t('home.briefNotQueued')),
            at: Date.now(),
          })
        }
      }
      openCanvas(canvas.id, canvas.name)
    } catch (error) {
      refused(error, 'home.startCanvasFailed')
    } finally {
      setStarting(false)
    }
  }

  /** Import: the picker opens here; the chosen source lands on a fresh canvas,
   *  which opens straight on that source's screen. */
  async function importInto(source: string) {
    if (starting) return
    setStarting(true)
    try {
      const canvas = await api.createCanvas('Imported design', workspaceId, folderId)
      posthog.capture('canvas_created', { workspace: !!workspaceId, via: 'import', source })
      show({ import: false })
      navigate(`/c/${canvas.id}?import=${encodeURIComponent(source)}`)
    } catch (error) {
      refused(error, 'home.startImportFailed')
    } finally {
      setStarting(false)
    }
  }

  return { starting, createCanvas, promptCanvas, importInto }
}
