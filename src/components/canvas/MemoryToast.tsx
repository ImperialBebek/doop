import { useEffect, useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { BrainIcon } from '../ui/icons'

const DECISION_SHOWN_MS = 6000

function openMemory() {
  useStore.getState().setPanelTab('memory')
  useStore.getState().setAgentsOpen(true)
}

/** Says beside the side panel that a decision was just saved to Memory. */
export function MemoryToast({ isPhone }: { isPhone: boolean }) {
  const t = useT()
  const [decision, dismissDecision] = useDecisionToast()

  return (
    <div
      className={cn(
        'pointer-events-none absolute z-30 flex flex-col items-end gap-2 transition-[right] duration-150 [&>*]:pointer-events-auto',
        isPhone ? 'top-[56px] right-2 left-2' : 'top-3.5 right-[var(--chrome-right)]',
      )}
    >
      {decision && (
        <Button
          variant="bare"
          className="max-w-full items-center gap-2.5 whitespace-normal rounded-card bg-surface px-3.5 py-2.5 text-left font-normal shadow-pop transition-shadow hover:bg-surface hover:shadow-ring-hover sm:max-w-[320px] [&_svg]:text-ink-soft"
          title={t('canvas.openMemory')}
          onClick={() => {
            openMemory()
            dismissDecision()
          }}
        >
          <BrainIcon className="size-4" />
          <span>
            <b className="block text-body font-medium text-ink">{t('canvas.savedToMemory')}</b>
            <span className="mt-[1px] block text-label text-ink-soft">{decision}</span>
          </span>
        </Button>
      )}
    </div>
  )
}

/* Only decisions captured after this page loaded count, so the ones `init` brings stay silent. */
function useDecisionToast(): [string | null, () => void] {
  const latestDecision = useStore((s) => s.decisions[0])
  const [decisionToast, setDecisionToast] = useState<string | null>(null)
  const loadedAt = useRef(0)
  const lastDecision = useRef<{ id: string; at: number } | null>(null)
  useEffect(() => {
    /* Deleting the newest decision reveals an older one. Don't toast it as a new save. */
    if (!loadedAt.current) loadedAt.current = Date.now()
    const previous = lastDecision.current
    lastDecision.current = latestDecision ?? null
    if (
      !latestDecision ||
      latestDecision.at <= loadedAt.current ||
      (previous && latestDecision.id !== previous.id && latestDecision.at <= previous.at)
    ) {
      setDecisionToast(null)
      return
    }
    const line = latestDecision.summary ?? latestDecision.text
    setDecisionToast(line.length > 64 ? line.slice(0, 61) + '…' : line)
    const timer = window.setTimeout(() => setDecisionToast(null), DECISION_SHOWN_MS)
    return () => window.clearTimeout(timer)
  }, [latestDecision])
  return [decisionToast, () => setDecisionToast(null)]
}
