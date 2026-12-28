import { z } from 'zod'
import { exceedsCardTargetLimit, MAX_CARD_TARGETS } from '../cardScope.ts'
import type { AgentTask, TaskFeedback } from '../types.ts'
import { checkedByWrite, filled, orIgnored } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* Work asked of the agents: the cards on a canvas's board, and replies to what an agent did. */

/** The card a request stands for, and what the request did: queued it, started it again, or found
 *  it there already. */
type SubmittedCard = AgentTask & { submission: 'queue' | 'retry' | 'existing' }

/** New for each press of the button: work asked for again is told from a request sent twice. */
const requestId = orIgnored(z.string().min(1).max(100))

const target = z.object({ frameId: z.string(), selector: z.string().optional() })

export const cardRoutes = {
  'POST /api/canvases/:id/cards': {
    body: z.object({
      title: filled('empty title'),
      requestId,
      /** the ids of the agents that take it, in turn */
      agents: checkedByWrite(z.array(z.string()).optional()),
      /** the ids of the image frames that came with the prompt */
      attachments: checkedByWrite(z.array(z.string()).optional()),
      /** what was selected when it was sent */
      scope: checkedByWrite(target.extend({ additionalTargets: z.array(target).optional() }).optional()).refine(
        (scope) => !exceedsCardTargetLimit(scope),
        `Select up to ${MAX_CARD_TARGETS} targets per prompt`,
      ),
      /** the connection and model to run on; without one, the sender's default */
      runner: checkedByWrite(
        z.object({ provider: z.string(), model: z.string().optional(), effort: z.string().optional() }).optional(),
      ),
    }),
    answer: json<SubmittedCard>(),
  },
  'POST /api/canvases/:canvasId/cards/:id/retry': {
    body: z.object({ requestId }),
    answer: json<SubmittedCard>(),
  },
  'POST /api/canvases/:canvasId/cards/:id/done': { answer: json<AgentTask>() },
  'POST /api/canvases/:canvasId/cards/:id/stop': { answer: json<AgentTask>() },

  /* a reply to an agent's finished work, for it to act on */
  'POST /api/tasks/:id/feedback': {
    body: z.object({ text: filled('empty text') }),
    answer: json<TaskFeedback>(),
  },
  'POST /api/feedback/:id/retry': { answer: json<TaskFeedback>() },
} satisfies RouteTable
