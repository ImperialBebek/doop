import { useState } from 'react'
import { MAX_CANVAS_NAME } from '../../../shared/pages'
import type { CanvasMeta } from '../../../shared/types'
import { api, errorMessage } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Modal, ModalActions, ModalTitle } from '../ui/modal'

/** the canvas's name, changed from its tile: the same PATCH the editor's title uses */
export function RenameCanvasModal({
  canvas,
  onClose,
  onRenamed,
}: {
  canvas: CanvasMeta
  onClose: () => void
  onRenamed: (id: string, name: string) => void
}) {
  const [name, setName] = useState(canvas.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const t = useT()
  const clean = name.trim()

  async function save() {
    if (!clean || busy) return
    if (clean === canvas.name) return onClose()
    setBusy(true)
    setError(null)
    try {
      await api.renameCanvas(canvas.id, clean)
      posthog.capture('canvas_renamed', { source: 'home' })
      onRenamed(canvas.id, clean)
    } catch (caught) {
      setError(errorMessage(caught, t('home.renameFailed')))
      setBusy(false)
    }
  }

  return (
    /* held open while saving, so a late answer never lands on another canvas's modal */
    <Modal size="sm" onClose={() => !busy && onClose()}>
      <ModalTitle>{t('home.renameTitle')}</ModalTitle>
      <Input
        variant="well"
        className="mt-5"
        autoFocus
        onFocus={(event) => event.target.select()}
        value={name}
        maxLength={MAX_CANVAS_NAME}
        disabled={busy}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => event.key === 'Enter' && !event.nativeEvent.isComposing && void save()}
        aria-label={t('home.canvasNameAria')}
      />
      {error && <p className="mt-2 text-label text-accent-ink">{error}</p>}
      <ModalActions>
        <Button onClick={onClose} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" onClick={() => void save()} disabled={busy || !clean}>
          {busy ? t('home.renaming') : t('common.save')}
        </Button>
      </ModalActions>
    </Modal>
  )
}
