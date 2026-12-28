import { setEngineParsers } from '../../../shared/componentEngine.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { tracedMap } from '../../../shared/frameLift.ts'
import { readStored, type WakeNotice, type WakeTrace } from '../../../shared/frameWake.ts'
import { parseBudget, type ParseLimits } from '../../../shared/parseBudget.ts'
import { verifyCompactRead } from './compactResident.ts'
import { WORKER_THRESHOLD } from './frameThread.ts'
import { packWithDigest } from './viewDigest.ts'

type Input = { canvasId: string; id: string; stored: string; defs: readonly ComponentDef[]; limits: ParseLimits }
const budget = parseBudget()
setEngineParsers(budget.parsers)

// Bound both the reply and the work to validate it after a concurrent edit.
// Larger reads require the entire component snapshot to match.
const MAX_LOOKUPS = 64
const MAX_REF_CHARS = 128

/** Expansion and the optional lossless round trip each have their own
 * parse budget. A short reference can still render a deep component tree. */
export default function prepare({ canvasId, id, stored, defs, limits }: Input) {
  // Report from the server, where the per-process limiter and telemetry live.
  // A repeated broken reference should not generate an unbounded reply.
  const notices = new Map<Exclude<WakeNotice['kind'], 'placeheld'>, string | undefined>()
  const trace: WakeTrace = { spans: [], used: new Set() }
  let lookups: Set<string> | undefined = new Set()
  const {
    html: view,
    upgraded,
    failure,
    lost,
  } = readStored(stored, defs, id, {
    budget,
    limits,
    trace,
    lookup(ref) {
      if (!lookups) return
      if (ref.length > MAX_REF_CHARS || lookups.add(ref).size > MAX_LOOKUPS) lookups = undefined
    },
    notify(_, notice) {
      if (notice.kind !== 'placeheld') notices.set(notice.kind, 'id' in notice ? notice.id : undefined)
    },
  })
  if (view === stored) return { upgraded, notices, lookups }
  const verified = budget.run(() => verifyCompactRead(canvasId, id, stored, view, defs), limits) ?? null
  /* a small frame rests as its source alone (server/canvas/frames/compactResident.ts) */
  const whole = view.length >= WORKER_THRESHOLD && !upgraded && !lost && failure === undefined
  const map = whole ? tracedMap(stored, view, trace) : undefined
  return { view, verified, upgraded, notices, lookups, map: map && packWithDigest(map, view, defs) }
}
