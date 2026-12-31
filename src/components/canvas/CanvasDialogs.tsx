import { useT } from '../../lib/i18n'
import { getIdentity } from '../../lib/identity'
import { useStore } from '../../lib/store'
import { CommandPalette } from '../CommandPalette'
import { ConnectModal } from '../ConnectModal'
import { ExportModal } from '../ExportModal'
import { FrameHistoryModal } from '../FrameHistoryModal'
import { ImportModal } from '../import/ImportModal'
import { LinkDialog } from '../LinkDialog'
import { PresentMode } from '../PresentMode'
import { ShareModal } from '../ShareModal'
import { selectedSection } from '../../lib/sectionEdits'
import { sectionLink } from '../../lib/sectionLink'
import { ShortcutsSheet } from '../ShortcutsSheet'
import { LimitWall } from '../TeamAllowance'
import { RenameSelfModal } from './RenameSelfModal'
import type { CanvasDialogsState } from './useCanvasDialogs'

/** Every dialog the canvas page can open (useCanvasDialogs says which are), the prototype player among them. */
export function CanvasDialogs({
  canvasId,
  readOnly,
  editorReady,
  dialogs: { open, show, openConnect },
  openAgent,
  showToast,
}: {
  canvasId: string
  readOnly: boolean
  editorReady: boolean
  dialogs: CanvasDialogsState
  openAgent: () => void
  showToast: (message: string) => void
}) {
  const t = useT()
  const limitWall = useStore((s) => s.limitWall)
  const select = useStore((s) => s.select)

  return (
    <>
      {open.rename && <RenameSelfModal current={getIdentity().name} onClose={() => show({ rename: false })} />}
      {/* ?connect=1 and ?import=1 can ask for these on any link; only an editor gets them */}
      {open.connect && editorReady && <ConnectModal canvasId={canvasId} onClose={() => show({ connect: false })} />}
      {open.presenting && <PresentMode {...open.presenting} onClose={() => show({ presenting: null })} />}
      {open.palette && (
        <CommandPalette
          onClose={() => show({ palette: false })}
          onAsk={
            readOnly
              ? null
              : (prompt) => {
                  useStore.getState().setComposerDraft(canvasId, prompt)
                  openAgent()
                }
          }
        />
      )}
      {open.shortcuts && <ShortcutsSheet onClose={() => show({ shortcuts: false })} />}
      {open.link && <LinkDialog onClose={() => show({ link: false })} />}
      {open.history && <FrameHistoryModal frame={open.history} onClose={() => show({ history: null })} />}
      {open.share && (
        <CanvasShare
          canvasId={canvasId}
          onClose={() => show({ share: false })}
          onCopied={() => {
            show({ share: false })
            showToast(t('canvas.linkCopied'))
          }}
        />
      )}
      {limitWall && (
        <LimitWall
          canvasId={canvasId}
          onClose={() => useStore.getState().setLimitWall(false)}
          onOpenConnect={() => {
            useStore.getState().setLimitWall(false)
            openConnect()
          }}
        />
      )}
      {open.exporting && (
        <ExportModal
          readOnly={readOnly}
          frames={open.exporting.frames}
          initialSelection={open.exporting.selected}
          onClose={() => show({ exporting: null })}
        />
      )}
      {open.import && editorReady && (
        <ImportModal
          canvasId={canvasId}
          installPass={open.installPass}
          installError={open.installError}
          initialSource={open.importSource}
          onClose={() => show({ import: false, installPass: null })}
          onDone={(frameIds, failedCount) => {
            show({ import: false })
            select(frameIds[0] ?? null)
            const imported = t('canvas.itemsImported', { count: frameIds.length })
            showToast(failedCount ? t('canvas.importedWithFailures', { imported, failed: failedCount }) : imported)
          }}
          onImporting={(frameCount) => {
            show({ import: false })
            showToast(t('canvas.framesImporting', { count: frameCount }))
          }}
          onQueued={(cardCount, runner) => {
            show({ import: false, installPass: null })
            showToast(
              runner.kind === 'plan'
                ? t(runner.online ? 'canvas.cardsQueuedPlan' : 'canvas.cardsQueuedPlanOffline', { count: cardCount })
                : t('canvas.cardsQueued', { count: cardCount }),
            )
          }}
          onConnectAgent={openConnect}
        />
      )}
    </>
  )
}

/* The share modal, which reads the whole canvas only while it is open. */
function CanvasShare({ canvasId, onClose, onCopied }: { canvasId: string; onClose: () => void; onCopied: () => void }) {
  const canvas = useStore((s) => s.canvas)
  const pageId = useStore((s) => s.activePageId)
  const section = useStore((s) => (s.selectedSectionIds.length === 1 ? selectedSection(s) : undefined))
  if (!canvas) return null
  return (
    <ShareModal
      key={canvas.id}
      canvas={canvas}
      section={pageId && section ? { name: section.name, url: sectionLink(canvas.id, pageId, section.id) } : undefined}
      onChange={(patch) => {
        const current = useStore.getState().canvas
        if (current?.id === canvasId) useStore.getState().setCanvas({ ...current, ...patch })
      }}
      onClose={onClose}
      onCopied={onCopied}
    />
  )
}
