/* Edits on a canvas that did not go through, reported to analytics: refused by the server (a 4xx, which
   src/lib/apiFailures.ts leaves out), never answered, or dropped by the app itself, which no request shows.
   Every one is sent, however often it repeats.

   This module only shapes the report; `src/lib/tellEditFailed.ts` is what an edit calls, and `src/lib/posthog.ts` the
   sink (`onEditFailure`). */

/** The PostHog event a failed edit is sent as. */
export const EDIT_FAILURE_EVENT = 'edit_failed'

export interface EditFailure {
  /** what could not be done, in the app's words and the person's language, without the names in it */
  what: string
  /** why: the server's words or the error's, without the names in it */
  reason?: string
  /** the HTTP status, when the server refused it */
  status?: number
  /** the refused request: its method and its path, with `:id` for each value in it */
  request?: string
  canvas_id?: string
  frame_id?: string
  /** whether the frame was still on the canvas here: a save that comes after the frame was deleted finds none */
  frame_here?: boolean
  /** whether the person was told */
  shown: boolean
}

type Sink = (failure: EditFailure) => void

let sink: Sink | null = null

/** Where reports go. Called once by the analytics module; null takes it away again. */
export function onEditFailure(next: Sink | null): void {
  sink = next
}

const MAX_LENGTH = 200
/* The names of frames, layers and components are quoted in what the app and the server say, each language its own way. A
   name can hold a quote itself, so everything from the first one to the last goes. */
const QUOTED = /[“«"].*[”»"]/s

const withoutNames = (text: string) => text.replace(QUOTED, '“…”').slice(0, MAX_LENGTH)

/** What an error says of itself. An `ApiError` is told by its fields: its module loads the store. */
function readError(error: unknown): Pick<EditFailure, 'reason' | 'status' | 'request'> {
  if (!(error instanceof Error)) return {}
  const { status, request, body } = error as Error & { status?: unknown; request?: unknown; body?: { error?: unknown } }
  if (typeof status !== 'number') return { reason: withoutNames(error.message) }
  return {
    status,
    ...(typeof request === 'string' ? { request } : {}),
    ...(typeof body?.error === 'string' ? { reason: withoutNames(body.error) } : {}),
  }
}

export function reportEditFailure({ what, error, ...where }: Omit<EditFailure, 'reason'> & { error?: unknown }): void {
  try {
    sink?.({ what: withoutNames(what), ...readError(error), ...where })
  } catch {
    /* reporting must never change what becomes of the edit */
  }
}
