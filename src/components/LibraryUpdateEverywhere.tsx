import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { LibraryUpdateReport } from '../../shared/api/components'
import { api, errorMessage } from '../lib/api'
import { trackComponentInteraction } from '../lib/componentEvents'
import { useT } from '../lib/i18n'
import { useStore } from '../lib/store'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'

/**
 * "Update everywhere": pull a library's latest publication into every canvas
 * of the workspace using it. Publishing never does this, so it is its own
 * button behind a confirmation that says how many canvases it reaches and what
 * happens to their approved frames, and it reports what it did.
 * See .context/reference/component-libraries.md.
 */
export function UpdateEverywhereButton({
  canvasId,
  count,
  variant,
  className,
  onNotice,
}: {
  /** the library canvas */
  canvasId: string
  /** canvases on an older version, as the caller last read it */
  count: number
  variant?: 'brand'
  className?: string
  /** where the outcome is said, on a page without the canvas's notices (the Workspace page's toast) */
  onNotice?: (text: string) => void
}) {
  const t = useT()
  const [asking, setAsking] = useState(false)
  const notice = (text: string) => (onNotice ? onNotice(text) : useStore.getState().pushNotice(text))

  const summary = (report: LibraryUpdateReport) => {
    const review = report.canvases.reduce((total, canvas) => total + canvas.approvals_withdrawn, 0)
    if (!report.canvases.length && !report.skipped.length) return t('components.libraryEverywhereNone')
    return [
      t('components.libraryEverywhereDone', { count: report.canvases.length }),
      ...(review ? [t('components.libraryEverywhereReview', { count: review })] : []),
      ...(report.skipped.length ? [t('components.libraryEverywhereSkipped', { count: report.skipped.length })] : []),
    ].join(' · ')
  }

  const update = useMutation({
    mutationFn: () => api.updateLibraryEverywhere(canvasId),
    onSuccess: (report) => notice(summary(report)),
    onError: (error) => notice(errorMessage(error, t('components.libraryEverywhereFailed'))),
  })

  return (
    <>
      <Button
        size="sm"
        variant={variant}
        className={className}
        disabled={update.isPending}
        onClick={() => setAsking(true)}
        data-library-update-everywhere
      >
        {update.isPending ? t('components.libraryUpdating') : t('components.libraryEverywhere')}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('components.libraryEverywhereTitle', { count })}
        description={t('components.libraryEverywhereBody')}
        confirmLabel={t('components.libraryEverywhere')}
        onConfirm={() => {
          trackComponentInteraction('update_everywhere')
          update.mutate()
        }}
      />
    </>
  )
}
