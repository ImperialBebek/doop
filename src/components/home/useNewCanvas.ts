import { useEffect } from 'react'
import { useMutation } from '@tanstack/react-query'
import { api, errorMessage, paywalledWorkspace } from '../../lib/api'
import { claimNewCanvas } from '../../lib/desktop'
import { canvasNameFromPrompt, draftsCardTitle, type DraftCount } from '../../lib/homePrompt'
import { useT } from '../../lib/i18n'
import { navigate } from '../../lib/navigate'
import { posthog } from '../../lib/posthog'
import type { Change } from '../../lib/queries'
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
  const t = useT()
  /* each opens its canvas as part of the write, before Home's lists are read again */
  const start = useMutation({
    mutationFn: ({ write }: Change) => write(),
    onError: (error, { failed }) => {
      const walled = paywalledWorkspace(error)
      if (walled) show({ upgrade: { workspaceId: walled, reason: t('home.reasonAddCanvas') } })
      else showToast(errorMessage(error, failed))
    },
  })
  const starting = start.isPending

  /* inside a workspace view the new canvas is filed there — and a workspace
     without a plan answers with the wall instead */
  function createCanvas() {
    if (starting) return
    start.mutate({
      failed: t('home.createCanvasFailed'),
      write: async () => {
        const canvas = await api.createCanvas('Untitled canvas', workspaceId, folderId)
        posthog.capture('canvas_created', { workspace: !!workspaceId })
        openCanvas(canvas.id, canvas.name)
      },
    })
  }

  /* ⌘N in the desktop app is the New canvas button; claimed again on every
     render, so the key files the canvas in the scope on screen */
  useEffect(() => claimNewCanvas(createCanvas))

  /** The composer: a fresh canvas named after the brief, the brief queued as
   *  its first card, and the canvas opened so the drafts stream in on-screen.
   *  A card that will not queue (an allowance that ran out) still opens the
   *  canvas — the brief is not lost, the wall there explains. */
  function promptCanvas(text: string, drafts: DraftCount) {
    if (starting) return
    start.mutate({
      failed: t('home.startCanvasFailed'),
      write: async () => {
        const canvas = await api.createCanvas(canvasNameFromPrompt(text), workspaceId, folderId)
        try {
          await api.addCard(
            canvas.id,
            draftsCardTitle(text, drafts),
            ['doop'],
            undefined,
            undefined,
            currentRunnerPick(),
          )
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
      },
    })
  }

  /** Import: the picker opens here; the chosen source lands on a fresh canvas,
   *  which opens straight on that source's screen. */
  function importInto(source: string) {
    if (starting) return
    start.mutate({
      failed: t('home.startImportFailed'),
      write: async () => {
        const canvas = await api.createCanvas('Imported design', workspaceId, folderId)
        posthog.capture('canvas_created', { workspace: !!workspaceId, via: 'import', source })
        show({ import: false })
        navigate(`/c/${canvas.id}?import=${encodeURIComponent(source)}`)
      },
    })
  }

  return { starting, createCanvas, promptCanvas, importInto }
}
