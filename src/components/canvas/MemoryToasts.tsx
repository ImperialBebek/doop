import { useEffect, useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { DoopMark } from '../Logo'
import { Button } from '../ui/button'
import { BrainIcon, XIcon } from '../ui/icons'

const DECISION_SHOWN_MS = 6000

function openMemory() {
  useStore.getState().setPanelTab('memory')
  useStore.getState().setAgentsOpen(true)
}

/** Design memory's own toasts, beside the side panel: a suggestion waiting for an answer, and a decision just saved. */
export function MemoryToasts({ isPhone, agentsOpen }: { isPhone: boolean; agentsOpen: boolean }) {
  const t = useT()
  /* a pending Memory suggestion gets its own toast beside the side panel;
     clicking it jumps to the Memory tab, ✕ mutes it for this session */
  const pendingProposal = useStore((s) => s.proposals.find((p) => p.status === 'pending'))
  const memoryShown = useStore((s) => s.panelTab === 'memory') && agentsOpen
  const [mutedProposal, setMutedProposal] = useState<string | null>(null)
  const [decision, dismissDecision] = useDecisionToast()

  return (
    <div
      className={cn(
        'pointer-events-none absolute z-30 flex flex-col items-end gap-2 transition-[right] duration-150 [&>*]:pointer-events-auto',
        isPhone ? 'top-[56px] right-2 left-2' : 'top-3.5 right-[var(--chrome-right)]',
      )}
    >
      {pendingProposal && mutedProposal !== pendingProposal.id && !memoryShown && (
        <div className="flex items-center rounded-pill bg-surface shadow-ring">
          <Button
            variant="bare"
            className="h-8 pr-1 pl-3 text-label font-medium text-ink hover:bg-transparent hover:text-ink"
            onClick={openMemory}
          >
            <DoopMark size={12} /> {t('canvas.memorySuggestionReview')}
          </Button>
          <Button
            variant="bare"
            size="icon-sm"
            className="mr-1 size-6 rounded-row text-ink-faint"
            title={t('canvas.hideForNow')}
            aria-label={t('canvas.hideForNow')}
            onClick={() => setMutedProposal(pendingProposal.id)}
          >
            <XIcon className="size-3" />
          </Button>
        </div>
      )}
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

/* a decision landing in Memory is invisible work — surface it as its own
   memory toast in the same top-right stack. Only decisions captured after
   this page loaded count, so the ws-init batch stays silent. The summarizer
   re-broadcasts the decision with a generalized summary a moment later; the
   upsert re-fires this effect and the toast text swaps in place. */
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
