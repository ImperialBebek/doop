import * as actions from '../../server/canvas/actions.ts'
import type { AgentTask } from '../../shared/types.ts'

/* Cards as a person queues and retries them, without the allowance that the route checks in between
   (server/canvas/routes/cards.ts). */

async function submit(canvasId: string, from: string, input: actions.CardSubmission): Promise<AgentTask | undefined> {
  const plan = await actions.planSubmission(canvasId, from, input)
  if (!plan || plan.action === 'existing') return plan?.card
  return (await actions.startSubmission(canvasId, from, plan))?.card
}

export const addQueuedCard = (
  canvasId: string,
  title: string,
  from: string,
  agents?: unknown,
  attachments?: unknown,
  userId = '',
  scope?: unknown,
  runner?: unknown,
) => submit(canvasId, from, { title, agents, attachments, userId, scope, runner })

export const retryCard = (canvasId: string, cardId: string, by: string) => submit(canvasId, by, { retry: cardId })

/** The agent on the card's last stage is done with it. */
export const finishCard = (canvasId: string, cardId: string) =>
  actions.advanceCard(canvasId, cardId, actions.resolveActor({ name: 'Doop', kind: 'agent' }))
