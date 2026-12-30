import { recordOf } from '../../shared/isRecord'
import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../lib/store'
import { isJobWorker, roleByAgentName } from '../../shared/agents'
import { useRoster } from '../hooks/use-roster'
import { useCanvasLayout } from '../hooks/use-mobile'
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from './ui/sheet'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { CheckIcon, CircleIcon, SparkIcon, XIcon } from './ui/icons'
import { ConnectModal } from './ConnectModal'
import { useT } from '../lib/i18n'

const obHint = 'text-body text-ink-soft'
/* the copy-this-command affordance inside a step */
const obCopy =
  'self-start rounded-row border-line bg-paper-deep px-[9px] py-1 font-mono text-caption font-normal text-ink shadow-none hover:translate-x-0 hover:translate-y-0 hover:border-ink-soft hover:bg-paper-deep hover:shadow-none'

/**
 * Getting-started checklist, whose whole point is getting an agent of their
 * own onto the canvas over MCP. No "next" buttons: each step checks itself
 * off from live canvas state (a real agent joining presence, its first task
 * appearing). Progress persists in localStorage so completed steps stay
 * checked across canvases and sessions.
 */

const LS_KEY = 'doop:onboarding'

interface Progress {
  dismissed?: boolean
  connected?: boolean
  tasked?: boolean
}

function load(): Progress {
  try {
    const saved = recordOf(JSON.parse(localStorage.getItem(LS_KEY) ?? '{}'))
    return { dismissed: saved.dismissed === true, connected: saved.connected === true, tasked: saved.tasked === true }
  } catch {
    return {}
  }
}

function save(p: Progress) {
  localStorage.setItem(LS_KEY, JSON.stringify(p))
}

/** Line the card up under the tools when it fits. The stack changes height
 *  with Layers, the card with progress and language. Docked tools fill the column. */
function alignChecklist(card: HTMLElement | null) {
  const rail = document.querySelector('[data-canvas-tool-rail]')
  if (!card?.parentElement || !rail) return
  const place = () => {
    const gap = card.getBoundingClientRect().top - rail.getBoundingClientRect().bottom
    card.style.left = gap >= 10 ? 'var(--checklist-left)' : 'var(--chrome-left)'
  }
  const observer = new ResizeObserver(place)
  observer.observe(card)
  observer.observe(card.parentElement)
  observer.observe(rail)
  place()
  return () => observer.disconnect()
}

export function Onboarding({ canvasId }: { canvasId: string }) {
  const t = useT()
  const isPhone = useCanvasLayout() === 'phone'
  const tasks = useStore((s) => s.tasks)
  const presences = useStore((s) => s.presences)
  const [progress, setProgress] = useState<Progress>(load)
  const [copied, setCopied] = useState(false)
  const [showConnect, setShowConnect] = useState(false)

  const roster = useRoster()
  /* live detection — flips only ever go false -> true */
  const live = useMemo(() => {
    /* "connected" means an OUTSIDE agent over MCP — the resident team
       (Doop and the specialists) doesn't count towards the setup steps */
    /* …and neither does a background import, which only looks like one */
    const outside = (name: string) => name !== '' && !roleByAgentName(name, roster) && !isJobWorker(name)
    const agentHere = Object.values(presences).some((p) => p.kind === 'agent' && outside(p.name))
    const agentWorked = tasks.some((t) => outside(t.agentName))
    return { connected: agentHere || agentWorked, tasked: agentWorked }
  }, [tasks, presences, roster])

  /* a step, once seen live, stays done: fold the live signals into the
     stored progress as they light up */
  const next: Progress = {
    ...progress,
    connected: progress.connected || live.connected,
    tasked: progress.tasked || live.tasked,
  }
  if (next.connected !== progress.connected || next.tasked !== progress.tasked) {
    setProgress(next)
  }

  useEffect(() => save(progress), [progress])

  if (progress.dismissed) return null
  const allDone = progress.connected && progress.tasked

  function dismiss() {
    setProgress({ ...progress, dismissed: true })
  }

  function copy(text: string) {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }, console.error)
  }

  /* the same one-line prompt the Connect AI modal hands out: the MCP server
     ships its own instructions on connect, so the prompt only needs to name
     the canvas */
  const prompt = `Work on Doop canvas ${canvasId}. Start with get_guide({ topic: "doop-instructions" }) and follow it.`

  const checklist = (
    <>
      <Step done={!!progress.connected} label={t('canvas.stepConnect')}>
        {!progress.connected && (
          <>
            <p className={obHint}>{t('canvas.stepConnectHint')}</p>
            <Button variant="primary" size="sm" className="mt-0.75 self-start" onClick={() => setShowConnect(true)}>
              {t('canvas.connectAi')}
            </Button>
          </>
        )}
      </Step>

      <Step done={!!progress.tasked} label={t('canvas.stepTask')}>
        {progress.connected && !progress.tasked && (
          <>
            <Button size="sm" className={obCopy} onClick={() => copy(prompt)}>
              {copied ? (
                <>
                  <CheckIcon size={12} />
                  {t('canvas.copiedLower')}
                </>
              ) : (
                t('canvas.copyStarterPrompt')
              )}
            </Button>
            <p className={obHint}>{t('canvas.stepTaskHint')}</p>
          </>
        )}
      </Step>

      {allDone && (
        <div className="flex flex-col gap-2.5 border-t border-line-soft pt-2.5">
          <p className="text-body text-ink-soft">{t('canvas.loopDone')}</p>
          <Button className="self-start" onClick={dismiss}>
            {t('canvas.gotIt')}
          </Button>
        </div>
      )}
    </>
  )

  const connect = showConnect && <ConnectModal canvasId={canvasId} onClose={() => setShowConnect(false)} />

  if (isPhone) {
    const done = [progress.connected, progress.tasked].filter(Boolean).length
    return (
      <>
        {connect}
        <Sheet>
          <SheetTrigger asChild>
            <Button
              variant="ghost"
              /* drawn as the bar's pills are (BarPill): 36px, the pill
                 radius, the ring, the chrome's 12px medium voice */
              className="pointer-events-auto absolute top-3 left-3 z-30 h-9 gap-2 rounded-pill bg-surface px-3 text-label font-medium text-ink shadow-ring hover:bg-surface"
            >
              <SparkIcon size={14} className="text-brand" /> {t('canvas.gettingStarted')}
              <span className="text-caption text-ink-faint tabular-nums">{done}/2</span>
            </Button>
          </SheetTrigger>
          <SheetContent
            side="bottom"
            className="max-h-[min(78svh,620px)] gap-0 overflow-y-auto rounded-t-panel border-line bg-surface p-0 shadow-pop"
          >
            <div className="border-b border-line-soft px-5 py-4 pr-14">
              <SheetTitle className="text-heading font-semibold">{t('canvas.gettingStarted')}</SheetTitle>
              <SheetDescription className="mt-1 text-copy text-ink-soft">
                {t('canvas.gettingStartedDescription')}
              </SheetDescription>
            </div>
            <div className="flex flex-col gap-4 px-5 py-5">{checklist}</div>
            <Button
              variant="link"
              size="sm"
              className="mx-5 mb-5 self-start px-0 text-caption text-ink-faint"
              onClick={dismiss}
            >
              {t('canvas.dismissChecklist')}
            </Button>
          </SheetContent>
        </Sheet>
      </>
    )
  }

  return (
    <aside
      aria-label={t('canvas.gettingStarted')}
      ref={alignChecklist}
      className="pointer-events-auto absolute bottom-3.5 left-[var(--chrome-left,14px)] z-40 flex w-[min(340px,calc(100%-28px))] flex-col gap-3 rounded-panel bg-surface px-5 pt-4 pb-5 shadow-pop"
    >
      <header className="flex items-center justify-between">
        <span className="text-lead font-semibold">{t('canvas.gettingStarted')}</span>
        <IconButton size="sm" className="-mr-1" aria-label={t('canvas.dismiss')} onClick={dismiss}>
          <XIcon size="rail" />
        </IconButton>
      </header>

      {checklist}
      {connect}
    </aside>
  )
}

function Step({ done, label, children }: { done: boolean; label: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      {/* one copy line tall, so the mark centres on the label's first line */}
      <span
        className={cn(
          'flex h-[1lh] w-3.5 flex-none items-center text-copy',
          done ? 'text-success-ink' : 'text-ink-faint',
        )}
      >
        {done ? <CheckIcon size={14} /> : <CircleIcon size={12} />}
      </span>
      {/* the label's line box already leaves room under its text, so it sits
          tighter to its details than they sit to each other */}
      <div className="flex flex-col gap-0.5">
        <span className={cn('text-copy font-medium', done ? 'text-ink-faint line-through decoration-1' : 'text-ink')}>
          {label}
        </span>
        {children && <div className="flex flex-col gap-[5px]">{children}</div>}
      </div>
    </div>
  )
}
